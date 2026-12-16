use super::*;
use serde_json::json;

const OWNER: &str = "11111111-1111-4111-8111-111111111111";
const OTHER: &str = "22222222-2222-4222-8222-222222222222";
const SETTINGS: &str = "33333333-3333-4333-8333-333333333333";
const REOPENED: &str = "44444444-4444-4444-8444-444444444444";
fn mutation() -> SettingsRequest {
    serde_json::from_value(json!({"kind":"providerLogin", "targetId":"target", "revision":"rev", "provider":"example", "method":"oauth"})).unwrap()
}
fn snapshot() -> serde_json::Value {
    json!({"targetId":"target", "revision":"rev", "version":"1", "providers":[], "models":[], "enabledModels":["legacy/*:high", "missing/model"], "servers":[], "packages":[], "errors":{}})
}
fn assert_error<T>(result: SettingsResult<T>, code: &str) {
    let Err(error) = result else {
        panic!("expected safe error");
    };
    assert_eq!(serde_json::to_value(error).unwrap(), json!({"code":code}));
}
#[test]
fn wire_contract_is_camel_case_and_rejects_unknown_fields() {
    let requests = [
        json!({"kind":"read"}),
        json!({"kind":"setModels", "targetId":"target", "revision":"rev", "models":["a/b"]}),
        json!({"kind":"providerLogin", "targetId":"target", "revision":"rev", "provider":"p", "method":"apiKey", "value":"private-sentinel"}),
        json!({"kind":"providerLogout", "targetId":"target", "revision":"rev", "provider":"p"}),
        json!({"kind":"mcpLogin", "targetId":"target", "revision":"rev", "server":"s"}),
        json!({"kind":"mcpLogout", "targetId":"target", "revision":"rev", "server":"s"}),
        json!({"kind":"setMcpEnabled", "targetId":"target", "revision":"rev", "server":"s", "enabled":true}),
        json!({"kind":"updatePackages", "targetId":"target", "revision":"rev", "packages":["p"]}),
        json!({"kind":"removePackage", "targetId":"target", "revision":"rev", "package":"p"}),
        json!({"kind":"setExtension", "targetId":"target", "revision":"rev", "package":"p", "extension":"e", "enabled":false}),
    ];
    for value in requests {
        let request: SettingsRequest = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(request).unwrap(), value);
        let mut extra = value;
        extra["executable"] = json!("private-sentinel");
        assert!(serde_json::from_value::<SettingsRequest>(extra).is_err());
    }
    assert_eq!(
        serde_json::to_value(SettingsReply::Auth {
            operation_id: "op".into(),
            auth: SettingsAuthState::Working
        })
        .unwrap(),
        json!({"kind":"auth","operationId":"op","auth":{"state":"working"}})
    );
    assert_eq!(READ_TIMEOUT.as_secs(), 15);
    assert_eq!(mutation().timeout().as_secs(), 180);
    let request: SettingsRequest = serde_json::from_value(
        json!({"kind":"updatePackages", "targetId":"t", "revision":"r", "packages":[]}),
    )
    .unwrap();
    assert_eq!(request.timeout().as_secs(), 180);
}
#[test]
fn snapshots_preserve_opaque_legacy_rules_and_bound_catalogue() {
    let value = snapshot();
    let parsed: SettingsSnapshot = serde_json::from_value(value.clone()).unwrap();
    assert!(parsed.valid());
    assert_eq!(serde_json::to_value(parsed).unwrap(), value);
    let mut oversized = value.clone();
    oversized["models"] = json!((0..10_001)
        .map(|i| json!({"key":format!("p/{i}"),"id":i.to_string(),"provider":"p","name":"m"}))
        .collect::<Vec<_>>());
    assert!(!serde_json::from_value::<SettingsSnapshot>(oversized)
        .unwrap()
        .valid());
    let mut invalid = value;
    invalid["errors"]["private-sentinel"] = json!({"code":"failed"});
    assert!(!serde_json::from_value::<SettingsSnapshot>(invalid)
        .unwrap()
        .valid());
}
#[cfg(feature = "tauri-app")]
#[test]
fn public_https_only_and_prompt_schema() {
    assert!(safe_url(
        "https://accounts.vendor.com/oauth?code=private-sentinel"
    ));
    for value in [
        "http://accounts.vendor.com",
        "\nhttps://accounts.vendor.com",
        "https://accounts.vendor.com\r\n",
        "file:///tmp/private-sentinel",
        "javascript:alert(1)",
        "https://localhost/",
        "https://a.local/",
        "https://127.0.0.1/",
        "https://2130706433/",
        "https://[::1]/",
        "https://10.0.0.1/",
        "https://user:private-sentinel@vendor.com",
        "https://vendor.com:8080/",
    ] {
        assert!(!safe_url(value));
    }
    let interaction: SettingsInteraction = serde_json::from_value(
        json!({"id":"p1","kind":"browser","label":"Connect","url":"https://localhost/"}),
    )
    .unwrap();
    assert!(!interaction.valid());
    assert!(serde_json::from_value::<SettingsInteraction>(
        json!({"id":"p1","kind":"input","label":"Key","rawConfig":"private-sentinel"})
    )
    .is_err());
}
#[test]
fn operations_serialize_mutations_and_bind_owners_prompts_and_generations() {
    let state = AgentSettingsState::default();
    let (first, receiver) = state
        .start(OWNER.into(), SETTINGS.into(), 0, &mutation())
        .unwrap_or_else(|_| panic!("start"));
    assert_error(
        state.start(OTHER.into(), REOPENED.into(), 0, &mutation()),
        "conflict",
    );
    assert_error(state.get(OTHER, SETTINGS, &first.id), "conflict");
    assert_error(state.get(OWNER, SETTINGS, OTHER), "conflict");
    assert_error(state.get("not-uuid", SETTINGS, &first.id), "conflict");
    *first.state.lock().unwrap() = SettingsAuthState::Waiting {
        interaction: serde_json::from_value(
            json!({"id":"prompt1","kind":"input","label":"Key","secret":true}),
        )
        .unwrap(),
    };
    assert_error(
        submit_reply(&first, "stale", "private-sentinel".into()),
        "conflict",
    );
    assert!(receiver.try_recv().is_err());
    assert!(submit_reply(&first, "prompt1", "private-sentinel".into()).is_ok());
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&receiver.recv().unwrap()).unwrap(),
        json!({"promptId":"prompt1","value":"private-sentinel"})
    );
    assert_error(
        submit_reply(&first, "prompt1", "private-sentinel".into()),
        "conflict",
    );
    first.finish(Err(SettingsError::cancelled()));
    let (second, _) = state
        .start(OWNER.into(), SETTINGS.into(), 0, &SettingsRequest::Read {})
        .unwrap_or_else(|_| panic!("restart"));
    assert_ne!(first.id, second.id);
    assert_error(state.get(OWNER, SETTINGS, &first.id), "conflict");
    second.finish(Err(SettingsError::cancelled()));
    state.shutdown();
    assert_error(
        state.start(OWNER.into(), SETTINGS.into(), 0, &SettingsRequest::Read {}),
        "cancelled",
    );
}
#[test]
fn an_owner_cannot_recover_private_results_from_an_older_ownership_revision() {
    let pi = PiState::default();
    {
        let mut manager = pi.inner.lock().unwrap();
        manager.ownership_revision = 1;
        manager.ownership = super::super::ownership::PiOwnership::Active {
            owner_id: OWNER.into(),
        };
    }
    let state = AgentSettingsState::default();
    let (op, _) = state
        .start(OWNER.into(), SETTINGS.into(), 1, &mutation())
        .unwrap_or_else(|_| panic!("start"));
    assert!(owned_operation(&state, &pi, OWNER, SETTINGS, &op.id).is_ok());
    assert_error(
        owned_operation(&state, &pi, OTHER, SETTINGS, &op.id),
        "conflict",
    );
    op.finish(Ok(serde_json::from_value(snapshot()).unwrap()));
    pi.inner.lock().unwrap().ownership_revision = 3;
    assert_error(
        owned_operation(&state, &pi, OWNER, SETTINGS, &op.id),
        "cancelled",
    );
    assert_error(closing_operation(&state, &pi, OWNER, SETTINGS), "conflict");
    assert_error(
        state.start(OWNER.into(), SETTINGS.into(), 3, &SettingsRequest::Read {}),
        "conflict",
    );
}

#[test]
fn reopening_settings_preserves_the_claimed_pi_owner_without_reclaiming() {
    let pi = PiState::default();
    {
        let mut manager = pi.inner.lock().unwrap();
        manager.ownership_revision = 7;
        manager.ownership = super::super::ownership::PiOwnership::Active {
            owner_id: OWNER.into(),
        };
    }
    let state = AgentSettingsState::default();
    for settings in [SETTINGS, REOPENED] {
        let revision = owner_revision(&pi, OWNER).unwrap_or_else(|_| panic!("owner"));
        let (op, _) = state
            .start(OWNER.into(), settings.into(), revision, &mutation())
            .unwrap_or_else(|_| panic!("open"));
        assert!(owned_operation(&state, &pi, OWNER, settings, &op.id).is_ok());
        let wrong_settings = if settings == SETTINGS {
            REOPENED
        } else {
            SETTINGS
        };
        assert_error(
            owned_operation(&state, &pi, OWNER, wrong_settings, &op.id),
            "conflict",
        );
        assert_error(closing_operation(&state, &pi, OTHER, settings), "conflict");
        op.finish(Ok(serde_json::from_value(snapshot()).unwrap()));
        assert!(closing_operation(&state, &pi, OWNER, settings).is_ok());
        assert_eq!(owner_revision(&pi, OWNER).unwrap_or_default(), 7);
    }
}

#[test]
fn replacement_fences_poll_reply_cancel_close_and_requests_from_stale_owners() {
    let pi = PiState::default();
    {
        let mut manager = pi.inner.lock().unwrap();
        manager.ownership_revision = 1;
        manager.ownership = super::super::ownership::PiOwnership::Active {
            owner_id: OWNER.into(),
        };
    }
    let state = AgentSettingsState::default();
    let (op, receiver) = state
        .start(OWNER.into(), SETTINGS.into(), 1, &mutation())
        .unwrap_or_else(|_| panic!("start"));
    *op.state.lock().unwrap() = SettingsAuthState::Waiting {
        interaction: serde_json::from_value(json!({"id":"prompt", "kind":"input", "label":"Code"}))
            .unwrap(),
    };
    {
        let mut manager = pi.inner.lock().unwrap();
        manager.ownership_revision = 2;
        manager.ownership = super::super::ownership::PiOwnership::Active {
            owner_id: OTHER.into(),
        };
    }
    // Poll, reply, and cancel all use this gate before accessing the operation.
    assert_error(
        owned_operation(&state, &pi, OWNER, SETTINGS, &op.id),
        "conflict",
    );
    assert_error(
        owned_operation(&state, &pi, OTHER, SETTINGS, &op.id),
        "conflict",
    );
    assert_error(closing_operation(&state, &pi, OWNER, SETTINGS), "conflict");
    assert_error(closing_operation(&state, &pi, OTHER, SETTINGS), "conflict");
    assert_error(owner_revision(&pi, OWNER), "conflict");
    assert!(!op.cancel.load(Ordering::Acquire));
    assert!(receiver.try_recv().is_err());
    op.finish(Err(SettingsError::cancelled()));
    assert_error(
        state.start(OTHER.into(), SETTINGS.into(), 2, &SettingsRequest::Read {}),
        "conflict",
    );
    let (replacement, _) = state
        .start(OTHER.into(), REOPENED.into(), 2, &SettingsRequest::Read {})
        .unwrap_or_else(|_| panic!("replacement"));
    assert!(owned_operation(&state, &pi, OTHER, REOPENED, &replacement.id).is_ok());
    replacement.finish(Err(SettingsError::cancelled()));
}

#[test]
fn both_settings_and_owner_identities_are_validated() {
    let state = AgentSettingsState::default();
    for (owner, settings) in [("invalid", SETTINGS), (OWNER, "invalid")] {
        assert_error(
            state.start(owner.into(), settings.into(), 0, &SettingsRequest::Read {}),
            "conflict",
        );
        assert_error(state.get(owner, settings, OTHER), "conflict");
    }
}

#[test]
fn cancellation_does_not_claim_a_completed_or_terminal_mutation_did_not_write() {
    for completed in [false, true] {
        let state = AgentSettingsState::default();
        let (op, _) = state
            .start(OWNER.into(), SETTINGS.into(), 0, &mutation())
            .unwrap_or_else(|_| panic!("start"));
        op.terminal_received.store(true, Ordering::Release);
        if completed {
            op.finish(Ok(serde_json::from_value(snapshot()).unwrap()));
        }
        op.cancel();
        assert_error(cancellation_result(&op), "unconfirmed");
        if !completed {
            op.finish(Err(SettingsError::cancelled()));
        }
        op.wait();
        assert_error(cancellation_result(&op), "unconfirmed");
    }
}

#[test]
fn terminal_frames_fence_callback_prompts_before_worker_teardown() {
    for terminal in [
        json!({"kind":"snapshot", "snapshot":snapshot()}).to_string(),
        json!({"kind":"error", "error":{"code":"failed"}}).to_string(),
        "private-sentinel".into(),
    ] {
        let state = AgentSettingsState::default();
        let (op, receiver) = state
            .start(OWNER.into(), SETTINGS.into(), 0, &mutation())
            .unwrap_or_else(|_| panic!("start"));
        *op.state.lock().unwrap() = SettingsAuthState::Waiting {
            interaction: serde_json::from_value(
                json!({"id":"manual", "kind":"input", "label":"Code", "secret":true}),
            )
            .unwrap(),
        };
        let (send, frames) = mpsc::sync_channel(1);
        read_frames(
            format!("{terminal}\n").as_bytes(),
            send,
            &op.io_stop,
            Some(&op),
        );
        assert!(op.terminal_received.load(Ordering::Acquire));
        assert!(matches!(
            *op.state.lock().unwrap(),
            SettingsAuthState::Working
        ));
        assert_error(
            submit_reply(&op, "manual", "private-sentinel".into()),
            "conflict",
        );
        assert!(receiver.try_recv().is_err());
        assert!(frames.try_recv().is_ok());
        op.finish(Err(SettingsError::failed()));
    }
}

#[test]
fn notifications_cannot_accept_answers_and_dropped_waits_cancel() {
    let state = AgentSettingsState::default();
    let (op, receiver) = state
        .start(OWNER.into(), SETTINGS.into(), 0, &mutation())
        .unwrap_or_else(|_| panic!("start"));
    for kind in ["browser", "message"] {
        *op.state.lock().unwrap() = SettingsAuthState::Waiting {
            interaction: serde_json::from_value(json!({"id":"notice", "kind":kind, "label":"Continue", "url":"https://accounts.vendor.com"})).unwrap(),
        };
        assert_error(
            submit_reply(&op, "notice", "private-sentinel".into()),
            "conflict",
        );
    }
    assert!(receiver.try_recv().is_err());
    drop(CancelOnDrop(op.clone()));
    assert!(op.cancel.load(Ordering::Acquire));
    op.finish(Err(SettingsError::cancelled()));
}

#[test]
fn real_global_extensions_projection_is_allowed_but_credentials_are_not() {
    let mut value = snapshot();
    value["packages"] = json!([{"id":"global", "name":"Global extensions", "source":"global:extensions", "kind":"local", "installed":true, "pinned":false, "extensions":[{"id":"extension", "name":"Example", "enabled":true}]}]);
    let parsed: SettingsSnapshot = serde_json::from_value(value.clone()).unwrap();
    assert!(parsed.valid());
    for field in ["apiKey", "accessToken", "credentials", "rawConfig"] {
        let mut denied = value.clone();
        denied["packages"][0][field] = json!("private-sentinel");
        assert!(serde_json::from_value::<SettingsSnapshot>(denied).is_err());
    }
}

#[test]
fn private_invalid_child_output_is_only_a_fixed_error() {
    for bytes in [
        b"private-sentinel\n".to_vec(),
        b"{\"kind\":\"error\",\"error\":{\"code\":\"private-sentinel\"}}\n".to_vec(),
        vec![b'x'; OUTPUT_LIMIT + 1],
    ] {
        let (send, receive) = mpsc::sync_channel(1);
        read_frames(bytes.as_slice(), send, &AtomicBool::new(false), None);
        let Err(error) = receive.recv().unwrap() else {
            panic!("accepted private output");
        };
        let encoded = serde_json::to_string(&error).unwrap();
        assert_eq!(encoded, "{\"code\":\"failed\"}");
        assert!(!encoded.contains("private-sentinel"));
    }
}

#[cfg(unix)]
fn fake(script: &str) -> Command {
    use std::os::unix::process::CommandExt;
    let mut command = Command::new("/bin/sh");
    command
        .args(["-c", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    // Force backpressure in the oversized-frame test even on hosts with large pipes.
    #[cfg(target_os = "linux")]
    unsafe {
        // Only async-signal-safe fcntl and errno access between fork and exec.
        command.pre_exec(|| {
            if libc::fcntl(libc::STDOUT_FILENO, libc::F_SETPIPE_SZ, 4096) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command
}
#[cfg(unix)]
#[test]
fn fake_helper_timeout_cancellation_and_owner_replacement_reap_children() {
    for mode in ["timeout", "cancel", "replace"] {
        let state = AgentSettingsState::default();
        let (op, receiver) = state
            .start(OWNER.into(), SETTINGS.into(), 0, &SettingsRequest::Read {})
            .unwrap_or_else(|_| panic!("start"));
        let temp = tempfile::tempdir().unwrap();
        let pid_file = temp.path().join("pid");
        let script = format!(
            "echo $$ > {}; read -r request; sleep 30",
            shell_words::quote(pid_file.to_str().unwrap())
        );
        let owned = Arc::new(AtomicBool::new(true));
        let worker_owned = owned.clone();
        let worker_op = op.clone();
        let deadline = Instant::now()
            + if mode == "timeout" {
                Duration::from_millis(150)
            } else {
                Duration::from_secs(3)
            };
        let worker = thread::spawn(move || {
            run_child(
                fake(&script),
                b"{\"kind\":\"read\"}\n".to_vec(),
                receiver,
                &worker_op,
                deadline,
                false,
                || worker_owned.load(Ordering::Acquire),
            )
        });
        let started = Instant::now();
        while !pid_file.exists() {
            assert!(started.elapsed() < Duration::from_secs(2));
            thread::sleep(POLL);
        }
        if mode == "cancel" {
            op.cancel();
        }
        if mode == "replace" {
            owned.store(false, Ordering::Release);
        }
        assert_error(
            worker.join().unwrap(),
            if mode == "timeout" {
                "timeout"
            } else {
                "cancelled"
            },
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        let pid: i32 = std::fs::read_to_string(pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        op.finish(Err(SettingsError::cancelled()));
    }
}
#[cfg(all(unix, feature = "tauri-app"))]
#[test]
fn fake_auth_helper_has_private_interaction_and_terminal_snapshot_only() {
    let state = AgentSettingsState::default();
    let (op, receiver) = state
        .start(OWNER.into(), SETTINGS.into(), 0, &mutation())
        .unwrap_or_else(|_| panic!("start"));
    let terminal = json!({"kind":"snapshot", "snapshot":snapshot()}).to_string();
    let browser = json!({"kind":"interaction", "interaction":{"id":"browser1", "kind":"browser", "label":"Continue", "url":"https://accounts.vendor.com/oauth"}}).to_string();
    let script = format!("read -r request; printf '%s\\n' {}; printf '%s\\n' '{{\"kind\":\"interaction\",\"interaction\":{{\"id\":\"prompt1\",\"kind\":\"input\",\"label\":\"Key\",\"secret\":true}}}}'; read -r reply; printf '%s\\n' {}; printf private-sentinel >&2; sleep 30", shell_words::quote(&browser), shell_words::quote(&terminal));
    let worker_op = op.clone();
    let worker = thread::spawn(move || {
        run_child(
            fake(&script),
            b"{}\n".to_vec(),
            receiver,
            &worker_op,
            Instant::now() + Duration::from_secs(3),
            true,
            || true,
        )
    });
    let start = Instant::now();
    loop {
        if matches!(&*op.state.lock().unwrap(), SettingsAuthState::Waiting { interaction } if interaction.id == "prompt1")
        {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(2));
        thread::sleep(POLL);
    }
    let current = serde_json::to_value(op.state.lock().unwrap().clone()).unwrap();
    assert_eq!(
        current["interaction"]["url"],
        "https://accounts.vendor.com/oauth"
    );
    assert!(submit_reply(&op, "prompt1", "private-sentinel".into()).is_ok());
    let result = worker
        .join()
        .unwrap()
        .unwrap_or_else(|_| panic!("snapshot"));
    assert_eq!(serde_json::to_value(&result).unwrap(), snapshot());
    assert!(!serde_json::to_string(&result)
        .unwrap()
        .contains("private-sentinel"));
    op.finish(Ok(result));
}
#[cfg(unix)]
#[test]
fn shutdown_reaps_live_workers_and_clears_private_interactions() {
    let state = AgentSettingsState::default();
    let (op, receiver) = state
        .start(OWNER.into(), SETTINGS.into(), 0, &mutation())
        .unwrap_or_else(|_| panic!("start"));
    let worker_op = op.clone();
    let worker = thread::spawn(move || {
        let command = fake("read -r request; printf '%s\\n' '{\"kind\":\"interaction\",\"interaction\":{\"id\":\"prompt1\",\"kind\":\"input\",\"label\":\"Key\",\"secret\":true}}'; read -r reply; sleep 30");
        let result = run_child(
            command,
            b"{}\n".to_vec(),
            receiver,
            &worker_op,
            Instant::now() + Duration::from_secs(3),
            true,
            || true,
        );
        worker_op.finish(result);
    });
    let start = Instant::now();
    while !matches!(*op.state.lock().unwrap(), SettingsAuthState::Waiting { .. }) {
        assert!(start.elapsed() < Duration::from_secs(2));
        thread::sleep(POLL);
    }
    state.shutdown();
    worker.join().unwrap();
    assert!(op.done());
    assert!(state.inner.lock().unwrap().operations.is_empty());
    assert_eq!(
        serde_json::to_value(op.state.lock().unwrap().clone()).unwrap(),
        json!({"state":"error", "error":{"code":"cancelled"}})
    );
}

#[cfg(unix)]
#[test]
fn private_pipe_workers_stop_even_when_another_process_retains_the_peer() {
    use std::os::unix::net::UnixStream;
    for writing in [false, true] {
        let state = AgentSettingsState::default();
        let (op, _) = state
            .start(OWNER.into(), SETTINGS.into(), 0, &SettingsRequest::Read {})
            .unwrap_or_else(|_| panic!("start"));
        let (mut pipe, peer) = UnixStream::pair().unwrap();
        nonblocking(&pipe).unwrap_or_else(|_| panic!("nonblocking"));
        if writing {
            let fill = [0u8; 4096];
            loop {
                match pipe.write(&fill) {
                    Ok(_) => (),
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(_) => panic!("fill"),
                }
            }
        }
        let worker_op = op.clone();
        let (send, receive) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut pipe = PrivatePipe {
                pipe,
                op: worker_op,
            };
            if writing {
                assert!(pipe.write_all(b"private-sentinel").is_err());
            } else {
                assert_eq!(pipe.read(&mut [0u8; 1]).unwrap(), 0);
            }
            send.send(()).unwrap();
        });
        thread::sleep(POLL * 2);
        assert!(receive.try_recv().is_err());
        op.io_stop.store(true, Ordering::Release);
        receive.recv_timeout(Duration::from_secs(1)).unwrap();
        worker.join().unwrap();
        drop(peer);
        op.finish(Err(SettingsError::cancelled()));
    }
}

#[cfg(unix)]
#[test]
fn read_request_rejects_unexpected_prompt_without_waiting_for_auth_deadline() {
    let state = AgentSettingsState::default();
    let (op, receiver) = state
        .start(OWNER.into(), SETTINGS.into(), 0, &SettingsRequest::Read {})
        .unwrap_or_else(|_| panic!("start"));
    let started = Instant::now();
    let result = run_child(fake("read -r request; printf '%s\\n' '{\"kind\":\"interaction\",\"interaction\":{\"id\":\"prompt\",\"kind\":\"input\",\"label\":\"Key\"}}'; sleep 30"), b"{}\n".to_vec(), receiver, &op, Instant::now() + Duration::from_secs(3), false, || true);
    assert_error(result, "failed");
    assert!(started.elapsed() < Duration::from_secs(2));
    op.finish(Err(SettingsError::failed()));
}

#[cfg(unix)]
#[test]
fn fake_helper_oversized_output_and_snapshot_schema_fail_safely() {
    for script in ["read -r request; head -c 8388609 /dev/zero; sleep 30", "read -r request; printf '%s\\n' '{\"kind\":\"snapshot\",\"snapshot\":{\"secret\":\"private-sentinel\"}}'; sleep 30"] {
        let state = AgentSettingsState::default();
        let (op, receiver) = state.start(OWNER.into(), SETTINGS.into(), 0, &SettingsRequest::Read {}).unwrap_or_else(|_| panic!("start"));
        let result = run_child(fake(script), b"{}\n".to_vec(), receiver, &op, Instant::now() + Duration::from_secs(3), false, || true);
        assert_error(result, "failed");
        op.finish(Err(SettingsError::failed()));
    }
}
