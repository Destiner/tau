use super::*;
use crate::{
    pi::ownership::{claim_pi_frontend_inner, send_pi_to_state, PiState},
    ssh::embedded::tests::{Fixture, RuntimeReply, Script, Seen, CWD, EXEC_EVENTS},
};
use serde_json::{json, Value};
use std::{
    env, fs,
    os::unix::fs::{symlink, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{test::MockRuntime, Listener};
use tokio::process::Command;

const WATCHDOG: Duration = Duration::from_secs(12);
const OWNER: &str = "embedded-pi-test-owner";
const RUNTIME: &str = "embedded-pi-test-runtime";

fn installed(name: &str) -> PathBuf {
    env::split_paths(&env::var_os("PATH").expect("PATH with installed Pi and Node"))
        .map(|directory| directory.join(name))
        .find(|path| {
            path.metadata().is_ok_and(|metadata| {
                metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
            })
        })
        .unwrap_or_else(|| panic!("install {name} and put it on PATH to run the real Pi gate"))
        .canonicalize()
        .unwrap()
}

struct Managed {
    app: tauri::App<MockRuntime>,
    manager: Arc<Mutex<PiManager>>,
    events: mpsc::UnboundedReceiver<Value>,
    _root: tempfile::TempDir,
}

impl Managed {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let app = tauri::test::mock_builder()
            .manage(PiState::default())
            .manage(Telemetry::for_test(root.path().join("telemetry")))
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock Tauri app");
        let (sender, events) = mpsc::unbounded_channel();
        app.listen("pi-event", move |event| {
            let _ =
                sender.send(serde_json::from_str(event.payload()).expect("serialized Pi event"));
        });
        let manager = Arc::clone(&app.state::<PiState>().inner);
        claim_pi_frontend_inner(&manager, OWNER.into(), 0).expect("claim Pi owner");
        Self {
            app,
            manager,
            events,
            _root: root,
        }
    }

    fn launch(
        &self,
        peer: &Fixture,
        owner: &str,
        runtime: &str,
        cwd: &str,
    ) -> impl Future<Output = Result<u64, String>> + use<> {
        let endpoint = peer.endpoint();
        let key = Arc::clone(&peer.key);
        start(
            self.app.handle().clone(),
            Arc::clone(&self.manager),
            None,
            owner.into(),
            runtime.into(),
            cwd.into(),
            None,
            |command| async move { ExecChannel::open(&endpoint, key, &command).await },
        )
    }

    async fn start(&mut self, peer: &Fixture, owner: &str, runtime: &str, cwd: &str) -> u64 {
        let generation = timeout(WATCHDOG, self.launch(peer, owner, runtime, cwd))
            .await
            .expect("embedded Pi launch timed out")
            .expect("start managed embedded Pi");
        self.event(runtime, generation, "started").await;
        generation
    }

    fn send(
        &self,
        owner: &str,
        runtime: &str,
        request: Value,
    ) -> impl Future<Output = Result<(), String>> + use<> {
        let generation = self
            .manager
            .lock()
            .unwrap()
            .processes
            .get(runtime)
            .map_or(0, |process| process.generation);
        let app = self.app.handle().clone();
        let owner = owner.to_owned();
        let runtime = runtime.to_owned();
        async move {
            timeout(
                WATCHDOG,
                tokio::task::spawn_blocking(move || {
                    send_pi_to_state(
                        &app.state::<PiState>(),
                        &owner,
                        runtime,
                        generation,
                        request,
                    )
                }),
            )
            .await
            .expect("managed write timed out")
            .unwrap()
        }
    }

    async fn event(&mut self, runtime: &str, generation: u64, kind: &str) -> Value {
        let event = timeout(WATCHDOG, self.events.recv())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {kind} on {runtime}"))
            .expect("Pi event listener closed");
        assert_eq!(event["runtimeId"], runtime);
        assert_eq!(event["generation"], generation);
        assert_eq!(event["kind"], kind);
        event
    }

    async fn exit(&mut self, generation: u64, code: Option<i32>, message: Option<&str>) {
        let event = self.event(RUNTIME, generation, "exited").await;
        assert_eq!(event.get("code").cloned(), code.map(|code| json!(code)));
        assert_eq!(
            event.get("message").cloned(),
            message.map(|message| json!(message))
        );
        assert!(!self.manager.lock().unwrap().processes.contains_key(RUNTIME));
    }

    async fn stop(&self, owner: &str, runtime: &str) {
        timeout(WATCHDOG, stop(&self.manager, owner, runtime))
            .await
            .expect("managed stop timed out")
            .expect("stop managed embedded Pi");
        assert!(!self.manager.lock().unwrap().processes.contains_key(runtime));
    }
}

async fn peer_ended(peer: &mut Fixture, tail: impl IntoIterator<Item = Seen>) {
    let mut expected = Vec::from(EXEC_EVENTS);
    expected.extend(tail);
    assert_eq!(peer.ended().await, expected);
}

async fn echo(
    managed: &mut Managed,
    owner: &str,
    runtime: &str,
    generation: u64,
    request: Value,
) -> Seen {
    let line = request.to_string();
    managed.send(owner, runtime, request).await.unwrap();
    let event = managed.event(runtime, generation, "rpc").await;
    assert_eq!(event["line"].as_str().map(str::len), Some(line.len()));
    assert!(
        event["line"].as_str() == Some(line.as_str()),
        "echo changed the RPC bytes"
    );
    Seen::Request(line)
}

#[tokio::test]
async fn sends_a_large_request_and_reuses_the_same_runtime() {
    let mut peer = Fixture::start(Script::Runtime(RuntimeReply::Echo)).await;
    let mut managed = Managed::new();
    let generation = managed.start(&peer, OWNER, RUNTIME, CWD).await;
    assert!(crate::pi::ownership::queue_pi_request(
        &managed.manager,
        OWNER,
        RUNTIME,
        generation + 1,
        json!({"type": "extension_ui_response", "value": "stale-chunk"}),
    )
    .is_err());
    // Cross both the writer chunk size and the peer's initial SSH receive window.
    let large = json!({"type": "prompt", "id": "large", "message": "π".repeat(2 * 1024 * 1024)});
    let large = echo(&mut managed, OWNER, RUNTIME, generation, large).await;
    let small = echo(
        &mut managed,
        OWNER,
        RUNTIME,
        generation,
        json!({"type": "get_state", "id": "after-large"}),
    )
    .await;
    managed.stop(OWNER, RUNTIME).await;
    peer_ended(&mut peer, [large, small, Seen::InputEof]).await;
}

#[tokio::test]
async fn emits_only_complete_public_stdout_frames_in_order() {
    let mut peer = Fixture::start(Script::Runtime(RuntimeReply::Frames)).await;
    let mut managed = Managed::new();
    let generation = managed.start(&peer, OWNER, RUNTIME, CWD).await;
    for line in [
        r#"{"type":"fixture","text":"é"}"#,
        r#"{"type":"fixture","text":"second"}"#,
    ] {
        assert_eq!(
            managed.event(RUNTIME, generation, "rpc").await["line"],
            line
        );
    }
    managed.exit(generation, Some(0), None).await;
    peer_ended(&mut peer, []).await;
    assert!(managed.events.try_recv().is_err());
}

#[test]
fn oversized_stdout_does_not_consume_the_next_record() {
    let mut framer = RpcLines::<8>::default();
    let mut seen = Vec::new();
    for fragment in [b"123456789".as_slice(), b"more\n{\"ok\":1}\r\n"] {
        framer.push(fragment, |line| seen.push(line.map(str::to_owned)));
    }
    assert_eq!(seen, [Err("oversized"), Ok(r#"{"ok":1}"#.into())]);
}

const CONNECTION_CLOSED: &str = "The SSH connection to Pi closed. Reconnect to continue.";

#[tokio::test]
async fn reports_eof_without_exit_status_as_a_connection_loss() {
    let mut peer = Fixture::start(Script::Runtime(RuntimeReply::Eof)).await;
    let mut managed = Managed::new();
    let generation = managed.start(&peer, OWNER, RUNTIME, CWD).await;
    managed
        .exit(generation, None, Some(CONNECTION_CLOSED))
        .await;
    peer_ended(&mut peer, []).await;
    assert!(managed
        .send(OWNER, RUNTIME, json!({"type": "get_state"}))
        .await
        .is_err());
}

#[tokio::test]
async fn reports_nonzero_exit_without_forwarding_diagnostics() {
    let mut peer = Fixture::start(Script::Runtime(RuntimeReply::Nonzero)).await;
    let mut managed = Managed::new();
    let generation = managed.start(&peer, OWNER, RUNTIME, CWD).await;
    managed
        .exit(
            generation,
            Some(23),
            Some("Remote Pi exited. Reconnect to continue."),
        )
        .await;
    peer_ended(&mut peer, []).await;
}

#[tokio::test]
async fn ends_the_managed_runtime_when_the_peer_rekeys() {
    let mut peer = Fixture::start(Script::Runtime(RuntimeReply::Rekey)).await;
    let mut managed = Managed::new();
    let generation = managed.start(&peer, OWNER, RUNTIME, CWD).await;
    managed
        .send(
            OWNER,
            RUNTIME,
            json!({"type": "get_state", "id": "trigger-rekey"}),
        )
        .await
        .unwrap();
    managed
        .exit(generation, None, Some(CONNECTION_CLOSED))
        .await;
    peer_ended(&mut peer, []).await;
}

#[tokio::test]
async fn replacing_the_owner_cancels_a_pending_exec_and_allows_a_fresh_runtime() {
    const NEW_OWNER: &str = "replacement-owner";
    let mut stalled = Fixture::start(Script::Runtime(RuntimeReply::HoldOpen)).await;
    let mut replacement = Fixture::start(Script::Runtime(RuntimeReply::Echo)).await;
    let mut managed = Managed::new();
    let mut opening = Box::pin(managed.launch(&stalled, OWNER, RUNTIME, CWD));
    for expected in EXEC_EVENTS {
        let seen = tokio::select! {
            result = &mut opening => panic!("exec completed before SSH confirmation: {result:?}"),
            seen = stalled.next_seen() => seen,
        };
        assert_eq!(seen, expected);
    }
    let (revision, abandoned_generation) = {
        let current = managed.manager.lock().unwrap();
        assert!(current.opening.contains_key(RUNTIME));
        assert!(current.processes.is_empty());
        (current.ownership_revision, current.generation)
    };
    let claim = claim_pi_frontend_inner(&managed.manager, NEW_OWNER.into(), revision).unwrap();
    assert!(claim.replacement);
    assert!(claim.stopped.is_empty());
    assert!(timeout(WATCHDOG, opening)
        .await
        .expect("stale exec was not cancelled")
        .is_err());
    assert!(stalled.ended().await.is_empty());
    {
        let current = managed.manager.lock().unwrap();
        assert!(current.opening.is_empty());
        assert!(current.processes.is_empty());
    }
    assert!(managed.events.try_recv().is_err());

    let generation = managed.start(&replacement, NEW_OWNER, RUNTIME, CWD).await;
    assert_ne!(generation, abandoned_generation);
    let request = json!({"type": "get_state", "id": "replacement"});
    assert!(managed.send(OWNER, RUNTIME, request.clone()).await.is_err());
    let seen = echo(&mut managed, NEW_OWNER, RUNTIME, generation, request).await;
    managed.stop(NEW_OWNER, RUNTIME).await;
    peer_ended(&mut replacement, [seen, Seen::InputEof]).await;
}

#[tokio::test]
async fn stop_fences_an_exec_before_it_publishes_a_generation() {
    let mut peer = Fixture::start(Script::Runtime(RuntimeReply::HoldOpen)).await;
    let managed = Managed::new();
    let mut opening = Box::pin(managed.launch(&peer, OWNER, RUNTIME, CWD));
    for expected in EXEC_EVENTS {
        let seen = tokio::select! {
            result = &mut opening => panic!("exec completed before SSH confirmation: {result:?}"),
            seen = peer.next_seen() => seen,
        };
        assert_eq!(seen, expected);
    }
    assert_eq!(stop(&managed.manager, OWNER, RUNTIME).await.unwrap(), None);
    assert!(timeout(WATCHDOG, opening).await.unwrap().is_err());
    assert!(peer.ended().await.is_empty());
    assert!(managed.manager.lock().unwrap().opening.is_empty());
}

#[tokio::test]
async fn force_stopping_an_unresponsive_runtime_leaves_the_other_runtime_live() {
    const OTHER: &str = "other-runtime";
    let mut stalled = Fixture::start(Script::Runtime(RuntimeReply::Stall)).await;
    let mut healthy = Fixture::start(Script::Runtime(RuntimeReply::Echo)).await;
    let mut managed = Managed::new();
    let stalled_generation = managed.start(&stalled, OWNER, RUNTIME, CWD).await;
    let healthy_generation = managed.start(&healthy, OWNER, OTHER, CWD).await;
    assert_ne!(stalled_generation, healthy_generation);

    let request = json!({"type": "get_state", "id": "before-stop"});
    managed.send(OWNER, RUNTIME, request.clone()).await.unwrap();
    managed.stop(OWNER, RUNTIME).await;
    peer_ended(
        &mut stalled,
        [Seen::Request(request.to_string()), Seen::InputEof],
    )
    .await;
    assert!(managed.send(OWNER, RUNTIME, request).await.is_err());

    let seen = echo(
        &mut managed,
        OWNER,
        OTHER,
        healthy_generation,
        json!({"type": "get_state", "id": "still-live"}),
    )
    .await;
    managed.stop(OWNER, OTHER).await;
    peer_ended(&mut healthy, [seen, Seen::InputEof]).await;
}

#[tokio::test]
async fn a_blocked_write_fails_and_releases_the_managed_runtime() {
    let mut peer = Fixture::start(Script::Runtime(RuntimeReply::BlockWrites)).await;
    let mut managed = Managed::new();
    let generation = managed.start(&peer, OWNER, RUNTIME, CWD).await;
    let request = json!({"type": "get_state", "id": "blocked"});
    let send = managed.send(OWNER, RUNTIME, request.clone());
    let (result, ()) = tokio::join!(
        send,
        managed.exit(generation, None, Some(CONNECTION_CLOSED))
    );
    assert!(result.is_err(), "zero-window write unexpectedly succeeded");
    assert!(managed.send(OWNER, RUNTIME, request).await.is_err());
    let seen = peer.ended().await;
    let tail = seen.strip_prefix(EXEC_EVENTS.as_slice()).unwrap();
    // The caller or writer may time out first. Neither may transmit the request.
    assert!(
        matches!(tail, [] | [Seen::InputEof]),
        "unexpected peer events: {seen:?}"
    );
}

#[tokio::test]
#[ignore = "requires installed Pi and Node on PATH; uses a local SSH peer"]
async fn embedded_session_real_pi() {
    let root = tempfile::tempdir().unwrap();
    let root_path = root.path().canonicalize().unwrap();
    let project = root_path.join("Project 'with spaces' $(not-a-command)");
    let home = root_path.join("home");
    let agent = root_path.join("agent");
    let bin = root_path.join("bin");
    for dir in [&project, &home, &agent, &bin] {
        fs::create_dir(dir).unwrap();
    }
    for name in ["pi", "node"] {
        symlink(installed(name), bin.join(name)).unwrap();
    }
    let shell = bin.join("bash");
    // Exercise the production login-shell launcher without sourcing any machine or user profiles.
    fs::write(
        &shell,
        "#!/bin/sh\nexec /bin/bash --noprofile --norc \"$@\"\n",
    )
    .unwrap();
    fs::set_permissions(&shell, PermissionsExt::from_mode(0o700)).unwrap();
    let path = env::join_paths([bin.as_path(), Path::new("/usr/bin"), Path::new("/bin")]).unwrap();
    let agent_dir = agent.clone();
    let mut fixture = Fixture::start(Script::Process(Arc::new(move |remote_command| {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", remote_command])
            .current_dir(&home)
            .env_clear()
            .env("HOME", &home)
            .env("TMPDIR", &home)
            .env("PI_CODING_AGENT_DIR", &agent_dir)
            .env("PATH", &path)
            .env("SHELL", &shell);
        command
    })))
    .await;

    let mut managed = Managed::new();
    let generation = managed
        .start(&fixture, OWNER, RUNTIME, project.to_str().unwrap())
        .await;
    let response = timeout(WATCHDOG, async {
        let id = uuid::Uuid::new_v4().to_string();
        managed
            .send(OWNER, RUNTIME, json!({"type": "get_state", "id": id}))
            .await
            .expect("send get_state through the managed writer");
        loop {
            let event = managed.event(RUNTIME, generation, "rpc").await;
            let line: Value = serde_json::from_str(event["line"].as_str().unwrap()).unwrap();
            if line["type"] == "response" && line["id"] == id {
                break line;
            }
        }
    })
    .await
    .expect("real Pi did not answer the correlated get_state");
    assert_eq!(response["command"], "get_state");
    assert_eq!(response["success"], true);
    let data = &response["data"];
    let session_id = uuid::Uuid::parse_str(data["sessionId"].as_str().expect("Pi session ID"))
        .expect("Pi session UUID");
    assert!(!session_id.is_nil());
    assert_eq!(data["isStreaming"], false);
    let session_file = Path::new(data["sessionFile"].as_str().expect("Pi session file"));
    assert!(session_file.starts_with(agent.join("sessions")));

    managed.stop(OWNER, RUNTIME).await;
    peer_ended(&mut fixture, [Seen::InputEof, Seen::ProcessExit(0)]).await;
}
