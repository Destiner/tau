use super::*;

#[cfg(unix)]
#[test]
fn remote_start_checks_ownership_before_the_probe_and_again_before_spawn() {
    let _lock = ENVIRONMENT_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let fixture = NativePiFixture::new(None);
    let (app, _) = fixture.app_and_events();
    let handle = app.handle().clone();
    let state = handle.state::<PiState>();
    let telemetry = handle.state::<Telemetry>();
    claim_for_test(&state, "owner-a");

    let ssh = fixture._root.path().join("ssh");
    let calls = fixture._root.path().join("ssh-calls");
    std::fs::write(
        &ssh,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$1\" >> {}\nprintf 'user dev\\nhostname example\\nport 22\\n'\n",
            shell_words::quote(calls.to_str().unwrap()),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();
    let prepare = |owner| {
        prepare_remote_pi(
            &state.inner,
            owner,
            format!("{} example", shell_words::quote(ssh.to_str().unwrap())),
            "/workspace".into(),
            None,
        )
    };
    assert!(matches!(prepare("stale"), Err(error) if error.contains("no longer owns")));
    assert!(!calls.exists());

    let (command, trust) = prepare("owner-a").expect("probe for current owner");
    assert_eq!(std::fs::read_to_string(&calls).unwrap(), "-G\n");
    claim_pi_frontend_inner(&state.inner, "owner-b".into(), 1).expect("replace frontend owner");
    assert!(spawn_command(
        handle.clone(),
        &state,
        &telemetry,
        None,
        "owner-a".into(),
        "runtime-a".into(),
        command,
        Some(trust),
    )
    .unwrap_err()
    .contains("no longer owns"));
    assert!(state.inner.lock().unwrap().processes.is_empty());
    assert_eq!(std::fs::read_to_string(&calls).unwrap(), "-G\n");
}

#[test]
fn frontend_takeover_stops_stale_runtime_before_replacement_starts() {
    let _lock = ENVIRONMENT_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let fixture = NativePiFixture::new(None);
    let (app, events) = fixture.app_and_events();
    let handle = app.handle().clone();
    let state = handle.state::<PiState>();
    let telemetry = handle.state::<Telemetry>();
    claim_for_test(&state, "owner-a");

    let first_generation = start_pi_with(
        handle.clone(),
        &state,
        &telemetry,
        None,
        "owner-a".into(),
        "runtime-a".into(),
        fixture.project_string(),
        Some(fixture.session_string()),
    )
    .expect("start first frontend runtime");
    expect_outer_event(&events, "started", first_generation);
    let old_child =
        Arc::clone(state.inner.lock().expect("Pi manager").processes["runtime-a"].child());

    let outcome =
        claim_pi_frontend_inner(&state.inner, "owner-b".into(), 1).expect("replace frontend owner");
    record_ownership_cleanup(&telemetry, None, &outcome.stopped);
    telemetry.record_ownership_event("replacement", "success", outcome.stopped.len(), None);
    assert!(old_child
        .lock()
        .expect("old child")
        .try_wait()
        .expect("old child status")
        .is_some());
    assert!(state.inner.lock().expect("Pi manager").processes.is_empty());

    let second_generation = start_pi_with(
        handle.clone(),
        &state,
        &telemetry,
        None,
        "owner-b".into(),
        "runtime-b".into(),
        fixture.project_string(),
        Some(fixture.session_string()),
    )
    .expect("start replacement frontend runtime");
    assert!(second_generation > first_generation);
    let deadline = Instant::now() + EVENT_TIMEOUT;
    loop {
        let event = events
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .expect("replacement started event");
        if event["generation"] == first_generation {
            assert_eq!(event["kind"], "stderr");
            continue;
        }
        assert_eq!(event["generation"], second_generation);
        assert_eq!(event["kind"], "started");
        break;
    }
    assert!(send_pi_to_state(
        &state,
        "owner-a",
        "runtime-b".into(),
        second_generation,
        json!({"id": "stale", "type": "get_state"}),
    )
    .expect_err("stale owner must be fenced")
    .contains("no longer owns"));
    assert!(state
        .inner
        .lock()
        .expect("Pi manager")
        .processes
        .contains_key("runtime-b"));
    state.shutdown();
}

#[test]
fn request_admission_requires_owner_and_exact_runtime_generation() {
    let state = PiState::default();
    claim_for_test(&state, "owner-a");
    let process = eof_process(7);
    let (sender, mut requests) = tokio::sync::mpsc::channel(1);
    *process.writer.lock().unwrap() = Some(sender);
    state
        .inner
        .lock()
        .unwrap()
        .processes
        .insert("runtime".into(), process.clone());
    for (owner, generation) in [("owner-a", 6), ("owner-a", 8), ("stale", 7)] {
        assert!(queue_pi_request(
            &state.inner,
            owner,
            "runtime",
            generation,
            json!({"type": "get_state"})
        )
        .is_err());
        assert!(requests.try_recv().is_err());
        assert!(process.usable.load(Ordering::Acquire));
    }
    let (queued, acknowledgement) = queue_pi_request(
        &state.inner,
        "owner-a",
        "runtime",
        7,
        json!({"type": "extension_ui_response", "value": "chunk"}),
    )
    .unwrap();
    let request = requests.try_recv().unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&request.line).unwrap()["value"],
        "chunk"
    );
    request.result.send(Ok(())).unwrap();
    wait_for_pi_write(&queued, acknowledgement, Duration::from_millis(100)).unwrap();
    state.shutdown();
}

#[test]
fn delayed_old_writer_failure_cannot_poison_replacement_or_accept_stale_chunks() {
    let state = PiState::default();
    claim_for_test(&state, "owner-a");
    let old = eof_process(1);
    let (sender, mut requests) = tokio::sync::mpsc::channel(1);
    *old.writer.lock().unwrap() = Some(sender);
    state
        .inner
        .lock()
        .unwrap()
        .processes
        .insert("runtime".into(), old.clone());
    let (queued, acknowledgement) = queue_pi_request(
        &state.inner,
        "owner-a",
        "runtime",
        1,
        json!({"type": "extension_ui_response", "value": "old-chunk"}),
    )
    .unwrap();
    let pending = requests.try_recv().unwrap();
    let replacement = eof_process(2);
    {
        let mut manager = state.inner.lock().unwrap();
        stop_runtime_process(&mut manager, "runtime").unwrap();
        manager
            .processes
            .insert("runtime".into(), replacement.clone());
    }
    assert!(queue_pi_line(&old, b"stale\n".to_vec()).is_err());
    assert!(queue_pi_request(
        &state.inner,
        "owner-a",
        "runtime",
        1,
        json!({"type": "get_state"})
    )
    .is_err());
    pending
        .result
        .send(Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe)))
        .unwrap();
    assert!(wait_for_pi_write(&queued, acknowledgement, Duration::from_millis(100)).is_err());
    assert!(replacement.usable.load(Ordering::Acquire));
    send_pi_to_state(
        &state,
        "owner-a",
        "runtime".into(),
        2,
        json!({"type": "get_state"}),
    )
    .unwrap();
    state.shutdown();
}

#[test]
fn frontend_takeover_retries_kill_after_child_lock_contention() {
    let state = PiState::default();
    claim_pi_frontend_inner(&state.inner, "owner-a".into(), 0).expect("first claim");
    let process = sleeping_process(1);
    let child = Arc::clone(process.child());
    state
        .inner
        .lock()
        .expect("Pi manager")
        .processes
        .insert("runtime-a".into(), process);
    let (locked_sender, locked_receiver) = mpsc::channel();
    let holder = thread::spawn(move || {
        let _guard = child.lock().expect("child lock");
        locked_sender.send(()).expect("report child lock");
        thread::sleep(PI_STOP_GRACE_PERIOD + Duration::from_millis(50));
    });
    locked_receiver.recv().expect("wait for child lock");

    claim_pi_frontend_inner(&state.inner, "owner-b".into(), 1)
        .expect("takeover after child lock contention");

    holder.join().expect("child lock holder");
    assert!(state.inner.lock().expect("Pi manager").processes.is_empty());
}

#[test]
fn delayed_claim_cannot_roll_back_current_ownership() {
    let state = PiState::default();
    claim_pi_frontend_inner(&state.inner, "owner-a".into(), 0).expect("first claim");
    claim_pi_frontend_inner(&state.inner, "owner-b".into(), 1).expect("second claim");

    let error = claim_pi_frontend_inner(&state.inner, "owner-a".into(), 0)
        .expect_err("old revision must be rejected");
    assert_eq!(error.kind, "conflict");
    assert!(error.message.contains("already owns"));
    let manager = state.inner.lock().expect("Pi manager");
    assert!(manager.require_owner("owner-b").is_ok());
    assert!(manager.require_owner("owner-a").is_err());
}

#[test]
fn frontend_takeover_delivers_eof_to_every_stale_runtime() {
    let state = PiState::default();
    claim_for_test(&state, "owner-a");
    let first = eof_process(1);
    let second = eof_process(2);
    {
        let mut manager = state.inner.lock().expect("Pi manager");
        manager.processes.insert("first".into(), first.clone());
        manager.processes.insert("second".into(), second.clone());
    }

    let outcome =
        claim_pi_frontend_inner(&state.inner, "owner-b".into(), 1).expect("take over after EOF");

    assert_eq!(outcome.stopped.len(), 2);
    assert_clean_exit(&first);
    assert_clean_exit(&second);
    assert!(state.inner.lock().expect("Pi manager").processes.is_empty());
}

#[test]
fn failed_takeover_retains_only_children_that_could_not_be_stopped() {
    let mut manager = PiManager::default();
    let responsive = eof_process(1);
    let locked = sleeping_process(2);
    manager
        .processes
        .insert("responsive".into(), responsive.clone());
    manager.processes.insert("locked".into(), locked.clone());
    let guard = locked.child().lock().expect("hold child lock");

    let (_, stopped) = stop_stale_processes(&mut manager).expect_err("locked child times out");

    assert_eq!(stopped.len(), 1);
    assert_eq!(stopped[0].runtime_id, "responsive");
    assert_clean_exit(&responsive);
    assert_eq!(manager.processes.len(), 1);
    assert!(manager.processes.contains_key("locked"));
    drop(guard);
    stop_stale_processes(&mut manager).expect("retry cleanup");
    assert!(manager.processes.is_empty());
}

#[test]
fn app_shutdown_delivers_eof_to_all_managed_children() {
    let state = PiState::default();
    let processes = [eof_process(1), eof_process(2)];
    {
        let mut manager = state.inner.lock().expect("Pi manager");
        for (index, process) in processes.iter().enumerate() {
            manager.processes.insert(index.to_string(), process.clone());
        }
    }

    state.shutdown();

    for process in &processes {
        assert_clean_exit(process);
    }
    let manager = state.inner.lock().expect("Pi manager");
    assert!(matches!(manager.ownership, PiOwnership::ShuttingDown));
    assert!(manager.processes.is_empty());
}

#[test]
fn app_shutdown_does_not_wait_for_an_in_flight_write_acknowledgement() {
    let state = Arc::new(PiState::default());
    claim_for_test(&state, "owner-a");
    let process = sleeping_process(1);
    let (sender, mut requests) = tokio::sync::mpsc::channel(1);
    *process.writer.lock().expect("writer lock") = Some(sender);
    state
        .inner
        .lock()
        .expect("Pi manager")
        .processes
        .insert("runtime-a".into(), process.clone());
    let sending_state = Arc::clone(&state);
    let sending = thread::spawn(move || {
        send_pi_to_state(
            &sending_state,
            "owner-a",
            "runtime-a".into(),
            1,
            json!({"type": "get_state"}),
        )
    });
    let pending = tauri::async_runtime::block_on(async {
        tokio::time::timeout(PI_WRITE_TIMEOUT, requests.recv()).await
    })
    .expect("write did not reach the queue")
    .expect("write awaiting acknowledgement");
    let started = Instant::now();

    state.shutdown();

    assert!(started.elapsed() < PI_STOP_TIMEOUT);
    assert!(process
        .child()
        .lock()
        .expect("child lock")
        .try_wait()
        .expect("child status")
        .is_some());
    drop(pending);
    assert!(sending.join().expect("sending thread").is_err());
}

#[test]
fn app_shutdown_uses_one_grace_period_for_unresponsive_children() {
    let state = PiState::default();
    let processes = (0..4).map(sleeping_process).collect::<Vec<_>>();
    {
        let mut manager = state.inner.lock().expect("Pi manager");
        for (index, process) in processes.iter().enumerate() {
            manager.processes.insert(index.to_string(), process.clone());
        }
    }
    let started = Instant::now();

    state.shutdown();

    assert!(started.elapsed() >= PI_STOP_GRACE_PERIOD);
    assert!(started.elapsed() < PI_STOP_TIMEOUT);
    for process in &processes {
        let status = process
            .child()
            .lock()
            .expect("child lock")
            .try_wait()
            .expect("child status")
            .expect("child reaped");
        assert!(!status.success());
    }
}

#[test]
fn stopping_one_runtime_keeps_other_processes() {
    let mut manager = PiManager::default();
    let first = eof_process(1);
    manager.processes.insert("first".into(), first.clone());
    manager
        .processes
        .insert("second".into(), sleeping_process(2));

    stop_runtime_process(&mut manager, "first").expect("stop first runtime");

    assert_clean_exit(&first);
    assert!(!manager.processes.contains_key("first"));
    let second = &manager.processes["second"];
    assert!(second.usable.load(Ordering::Acquire));
    assert!(second
        .child()
        .lock()
        .expect("second child")
        .try_wait()
        .expect("second status")
        .is_none());
    let processes = manager
        .processes
        .drain()
        .map(|(_, process)| process)
        .collect();
    stop_all_processes(processes);
    assert!(manager.processes.is_empty());
}
