use super::{proof, run_command, Endpoint, ExecChannel, ExecEvent};
use russh::keys::ssh_key::{private::Ed25519Keypair, HashAlg, PrivateKey, PublicKey};
use russh::{server, Channel, ChannelId};
use serde_json::{json, Value};
use std::{net::Ipv4Addr, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::mpsc, task::JoinHandle, time::timeout};

const USER: &str = "fixture";
const COMMAND: &str = "fixture command";
const CWD: &str = "/fixture/Project 'with spaces' $(not-a-command)";
const WATCHDOG: Duration = Duration::from_secs(5);

fn random_key() -> PrivateKey {
    let mut seed = zeroize::Zeroizing::new([0; 32]);
    getrandom::fill(&mut *seed).unwrap();
    PrivateKey::from(Ed25519Keypair::from_seed(&seed))
}

#[derive(Clone, Copy)]
enum ProofReply {
    Good,
    WrongId,
    WrongCommand,
    Failed,
    EmptyState,
    PartialEof,
    MissingPi,
    Stall,
    Oversized,
}

#[derive(Clone)]
enum Script {
    Command,
    OversizedCommand,
    Echo,
    Rekey,
    Proof(ProofReply),
    #[cfg(unix)]
    Directory(String),
}

#[derive(Debug, PartialEq, Eq)]
enum Seen {
    Connected,
    AuthOffered,
    Authenticated,
    Exec,
    Request(String),
    Closed,
}

const EXEC_EVENTS: [Seen; 4] = [
    Seen::Connected,
    Seen::AuthOffered,
    Seen::Authenticated,
    Seen::Exec,
];

struct Fixture {
    port: u16,
    pin: String,
    key: Arc<PrivateKey>,
    seen: mpsc::UnboundedReceiver<Seen>,
    server: JoinHandle<()>,
}

impl Fixture {
    async fn start(script: Script) -> Self {
        Self::start_with_retry(script.clone(), script).await
    }

    async fn start_with_retry(first: Script, retry: Script) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let key = Arc::new(random_key());
        let authorized = key.public_key().clone();
        let host = random_key();
        let pin = host.fingerprint(HashAlg::Sha256).to_string();
        let limits = match first {
            // Only the traffic after the exec request exceeds this write limit.
            Script::Rekey => russh::Limits::new(4096, 1 << 30, Duration::from_secs(3600)),
            _ => russh::Limits::default(),
        };
        let config = Arc::new(server::Config {
            keys: vec![host],
            auth_rejection_time: Duration::ZERO,
            auth_rejection_time_initial: Some(Duration::ZERO),
            inactivity_timeout: None,
            limits,
            ..Default::default()
        });
        let (send, seen) = mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            let mut first = Some(first);
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                send.send(Seen::Connected).unwrap();
                let handler = Handler {
                    script: first.take().unwrap_or_else(|| retry.clone()),
                    authorized: authorized.clone(),
                    seen: send.clone(),
                    input: Vec::new(),
                    executing: None,
                };
                if let Ok(running) = server::run_stream(config.clone(), socket, handler).await {
                    // Pin rejection and rekey policy may terminate the SSH session with an error.
                    let _ = running.await;
                }
                send.send(Seen::Closed).unwrap();
            }
        });
        Fixture {
            port,
            pin,
            key,
            seen,
            server,
        }
    }

    fn destination(&self, user: &str) -> String {
        format!("ssh -p {} {user}@127.0.0.1", self.port)
    }

    fn endpoint(&self) -> Endpoint {
        Endpoint::parse(&self.destination(USER), &self.pin).unwrap()
    }

    async fn ended(&mut self) -> Vec<Seen> {
        timeout(WATCHDOG, async {
            let mut events = Vec::new();
            while let Some(event) = self.seen.recv().await {
                if event == Seen::Closed {
                    return events;
                }
                events.push(event);
            }
            panic!("SSH fixture stopped unexpectedly");
        })
        .await
        .expect("client did not tear down the SSH connection")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

struct Handler {
    script: Script,
    authorized: PublicKey,
    seen: mpsc::UnboundedSender<Seen>,
    input: Vec<u8>,
    executing: Option<ChannelId>,
}

fn finish(
    session: &mut server::Session,
    channel: ChannelId,
    status: u32,
) -> Result<(), russh::Error> {
    session.eof(channel)?;
    session.exit_status_request(channel, status)?;
    session.close(channel)
}

fn response(id: &Value, success: bool, state: Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(&json!({
        "type": "response", "id": id, "command": "get_state", "success": success, "data": state,
    }))
    .unwrap();
    bytes.push(b'\n');
    bytes
}

fn state() -> Value {
    json!({
        "sessionId": "fixture-session",
        "sessionFile": "/fixture/session.jsonl",
        "thinkingLevel": "off",
        "isStreaming": false,
        "isCompacting": false,
        "steeringMode": "one-at-a-time",
        "followUpMode": "one-at-a-time",
        "autoCompactionEnabled": true,
        "messageCount": 0,
        "pendingMessageCount": 0,
    })
}

fn send_oversized_output(
    session: &mut server::Session,
    channel: ChannelId,
) -> Result<(), russh::Error> {
    const CHUNK: &[u8] = &[b'x'; 32 * 1024];
    for _ in 0..288 {
        session.data(channel, CHUNK)?;
    }
    Ok(())
}

fn reply_to_proof(
    case: ProofReply,
    id: &Value,
    session: &mut server::Session,
    channel: ChannelId,
) -> Result<(), russh::Error> {
    match case {
        ProofReply::Good => {
            let reply = response(id, true, state());
            // The startup event and first half of the response share a write; stderr
            // then arrives before the rest of the response while stdin is still open.
            let split = reply.len() / 2;
            let startup = b"{\"type\":\"startup\"}\n";
            session.data(channel, [startup.as_slice(), &reply[..split]].concat())?;
            session.extended_data(channel, 1, b"fixture diagnostic\n".as_slice())?;
            session.data(channel, reply[split..].to_vec())
        }
        ProofReply::WrongId => {
            session.data(channel, response(&json!("wrong-id"), true, state()))?;
            finish(session, channel, 0)
        }
        ProofReply::WrongCommand => {
            let mut reply: Value = serde_json::from_slice(&response(id, true, state())).unwrap();
            reply["command"] = json!("get_messages");
            let mut bytes = serde_json::to_vec(&reply).unwrap();
            bytes.push(b'\n');
            session.data(channel, bytes)?;
            finish(session, channel, 0)
        }
        ProofReply::Failed => {
            // A matching success on stderr is not a protocol response.
            session.extended_data(channel, 1, response(id, true, state()))?;
            session.data(channel, response(id, false, state()))?;
            finish(session, channel, 0)
        }
        ProofReply::EmptyState => {
            session.data(channel, response(id, true, json!({})))?;
            finish(session, channel, 0)
        }
        ProofReply::PartialEof => {
            let mut reply = response(id, true, state());
            reply.pop();
            session.data(channel, reply)?;
            finish(session, channel, 0)
        }
        ProofReply::Stall => session.data(channel, b"{\"type\":\"startup\"}\n".as_slice()),
        ProofReply::Oversized => send_oversized_output(session, channel),
        ProofReply::MissingPi => panic!("stdin reached a process that failed to launch"),
    }
}

impl server::Handler for Handler {
    type Error = russh::Error;

    async fn auth_publickey_offered(
        &mut self,
        _user: &str,
        _offer: server::PublicKeyOffer<'_>,
    ) -> Result<server::Auth, Self::Error> {
        self.seen.send(Seen::AuthOffered).unwrap();
        Ok(server::Auth::Accept)
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<server::Auth, Self::Error> {
        if user == USER && key.public_key == &self.authorized {
            self.seen.send(Seen::Authenticated).unwrap();
            Ok(server::Auth::Accept)
        } else {
            Ok(server::Auth::reject())
        }
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        let command = std::str::from_utf8(data).unwrap();
        match &self.script {
            Script::Proof(_) => assert_pi_command(command),
            #[cfg(unix)]
            Script::Directory(expected) => assert!(command == expected),
            _ => assert_eq!(command, COMMAND),
        }
        assert!(self.executing.replace(channel).is_none());
        self.seen.send(Seen::Exec).unwrap();
        session.channel_success(channel)?;
        match &self.script {
            Script::Command => {
                session.data(channel, b"fixture stdout\n".as_slice())?;
                session.extended_data(channel, 1, b"fixture stderr\n".as_slice())?;
                finish(session, channel, 23)
            }
            Script::OversizedCommand => {
                send_oversized_output(session, channel)?;
                finish(session, channel, 0)
            }
            Script::Proof(ProofReply::MissingPi) => {
                session.extended_data(channel, 1, b"pi: not found\n".as_slice())?;
                finish(session, channel, 127)
            }
            #[cfg(unix)]
            Script::Directory(expected) => {
                let output = std::process::Command::new("/bin/sh")
                    .args(["-c", expected])
                    .env_clear()
                    .env("PATH", "/usr/bin:/bin")
                    .output()
                    .unwrap();
                if !output.stdout.is_empty() {
                    session.data(channel, output.stdout)?;
                }
                if !output.stderr.is_empty() {
                    session.extended_data(channel, 1, output.stderr)?;
                }
                finish(session, channel, output.status.code().unwrap() as u32)
            }
            _ => Ok(()),
        }
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        bytes: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(self.executing, Some(channel));
        match self.script {
            Script::Echo => {
                session.extended_data(channel, 1, b"diagnostic\n".as_slice())?;
                session.data(channel, bytes.to_vec())
            }
            Script::Rekey => session.data(channel, vec![b'r'; 8192]),
            Script::Proof(ProofReply::MissingPi) => Ok(()),
            Script::Proof(case) => {
                self.input.extend_from_slice(bytes);
                if let Some(line) = self.input.strip_suffix(b"\n") {
                    let request: Value = serde_json::from_slice(line).unwrap();
                    assert_eq!(request["type"], "get_state");
                    assert!(request["id"].as_str().is_some_and(|id| !id.is_empty()));
                    self.seen
                        .send(Seen::Request(request["id"].as_str().unwrap().into()))
                        .unwrap();
                    self.input.clear();
                    reply_to_proof(case, &request["id"], session, channel)?;
                }
                Ok(())
            }
            _ => panic!("unexpected fixture stdin"),
        }
    }
}

fn assert_pi_command(command: &str) {
    // The proof peer simulates Pi. pi_helper's bootstrap tests exercise real shell
    // execution, helper installation, path quoting, and preservation of RPC stdin.
    let words = shell_words::split(command).unwrap();
    assert_eq!(words.len(), 6);
    let wrapper = shell_words::split(&words[5]).unwrap();
    let decoder = &wrapper[3];
    let encoded = decoder
        .strip_prefix("exec /bin/sh -c \"$(printf '%b' '")
        .and_then(|value| value.strip_suffix("')\""))
        .expect("expected POSIX bootstrap decoder");
    let decoded = encoded
        .split("\\0")
        .skip(1)
        .map(|octal| u8::from_str_radix(octal, 8).unwrap())
        .collect::<Vec<_>>();
    let bootstrap = shell_words::split(std::str::from_utf8(&decoded).unwrap()).unwrap();
    assert_eq!(bootstrap.len(), 8);
    assert_eq!(bootstrap[6], CWD);
    assert!(!bootstrap[7].is_empty());
    assert!(command == super::super::remote_pi_command(CWD, None, &bootstrap[7]));
}

#[test]
fn rejects_unsupported_ssh_destinations_and_bad_pins() {
    let pin = random_key().fingerprint(HashAlg::Sha256).to_string();
    for input in [
        "localhost",
        "ssh localhost",
        "/usr/bin/ssh fixture@localhost",
        "ssh -F none fixture@localhost",
        "ssh -i key fixture@localhost",
        "ssh -o StrictHostKeyChecking=no fixture@localhost",
        "ssh -p 0 fixture@localhost",
        "ssh -p 65536 fixture@localhost",
        "ssh -p invalid fixture@localhost",
        "ssh fixture@localhost true",
    ] {
        assert_eq!(
            Endpoint::parse(input, &pin).err(),
            Some("ios_ssh_destination"),
            "{input}"
        );
    }
    for invalid in ["", "MD5:fixture", "SHA256:not-a-sha256-fingerprint"] {
        assert_eq!(
            Endpoint::parse("fixture@localhost", invalid).err(),
            Some("ios_ssh_fingerprint")
        );
    }
}

#[tokio::test]
async fn verifies_the_host_before_auth_and_never_learns_a_changed_pin() {
    let mut server = Fixture::start(Script::Command).await;
    let mut changed_port = Fixture::start(Script::Command).await;
    let endpoint = Endpoint::parse(&changed_port.destination(USER), &server.pin).unwrap();
    assert_eq!(
        run_command(&endpoint, changed_port.key.clone(), COMMAND)
            .await
            .err(),
        Some("ios_ssh_host_key")
    );
    assert_eq!(changed_port.ended().await, [Seen::Connected]);

    let wrong_pin = Endpoint::parse(&server.destination(USER), &changed_port.pin).unwrap();
    assert_eq!(
        run_command(&wrong_pin, server.key.clone(), COMMAND)
            .await
            .err(),
        Some("ios_ssh_host_key")
    );
    assert_eq!(server.ended().await, [Seen::Connected]);

    let output = run_command(&server.endpoint(), server.key.clone(), COMMAND)
        .await
        .unwrap();
    assert_eq!(output.stdout, b"fixture stdout\n");
    assert_eq!(output.stderr, b"fixture stderr\n");
    assert_eq!(output.status, 23);
    assert_eq!(server.ended().await, EXEC_EVENTS);
}

#[tokio::test]
async fn rejects_oversized_command_output_and_closes_the_connection() {
    let mut server = Fixture::start(Script::OversizedCommand).await;
    assert!(timeout(
        WATCHDOG,
        run_command(&server.endpoint(), server.key.clone(), COMMAND)
    )
    .await
    .expect("command did not stop on oversized stdout")
    .is_err());
    assert_eq!(server.ended().await, EXEC_EVENTS);
}

#[tokio::test]
async fn rejects_wrong_client_key_and_edited_user_without_executing() {
    let mut server = Fixture::start(Script::Command).await;
    let wrong_user = Endpoint::parse(&server.destination("other"), &server.pin).unwrap();
    for (endpoint, key) in [
        (server.endpoint(), Arc::new(random_key())),
        (wrong_user, server.key.clone()),
    ] {
        assert_eq!(
            run_command(&endpoint, key, COMMAND).await.err(),
            Some("ios_ssh_auth")
        );
        let seen = server.ended().await;
        assert_eq!(seen.first(), Some(&Seen::Connected));
        assert!(seen.contains(&Seen::AuthOffered));
        assert!(seen[1..].iter().all(|event| *event == Seen::AuthOffered));
    }
}

#[tokio::test]
async fn exchanges_multiple_writes_over_one_exec_channel() {
    let mut server = Fixture::start(Script::Echo).await;
    let mut channel = ExecChannel::open(&server.endpoint(), server.key.clone(), COMMAND)
        .await
        .unwrap();
    for request in [
        b"first request\n".as_slice(),
        b"second request\n".as_slice(),
    ] {
        // No input is pending, so there should be no transport event even after
        // the deadline used by one-shot commands. Then keep using the same channel.
        tokio::time::pause();
        let idle = timeout(
            super::SSH_COMMAND_TIMEOUT + Duration::from_secs(1),
            channel.next(),
        )
        .await;
        tokio::time::resume();
        assert!(idle.is_err(), "quiet channel reported a transport event");

        channel.write(request).await.unwrap();
        timeout(WATCHDOG, async {
            let mut stdout = Vec::new();
            let mut stderr = Vec::new();
            while stdout.len() < request.len() || stderr.len() < b"diagnostic\n".len() {
                match channel.next().await.unwrap() {
                    ExecEvent::Stdout(bytes) => stdout.extend_from_slice(&bytes),
                    ExecEvent::Stderr(bytes) => stderr.extend_from_slice(&bytes),
                    _ => panic!("channel terminated before the echo"),
                }
            }
            assert_eq!(stdout, request);
            assert_eq!(stderr, b"diagnostic\n");
        })
        .await
        .unwrap();
    }
    channel.close().await;
    assert_eq!(server.ended().await, EXEC_EVENTS);
}

#[tokio::test]
async fn closes_when_peer_initiates_rekey() {
    let mut server = Fixture::start(Script::Rekey).await;
    let mut channel = ExecChannel::open(&server.endpoint(), server.key.clone(), COMMAND)
        .await
        .unwrap();
    channel.write(b"trigger rekey\n").await.unwrap();
    // The peer never sends EOF, exit status, or close; only the client should end the session.
    assert_eq!(server.ended().await, EXEC_EVENTS);
    timeout(WATCHDOG, async {
        loop {
            match channel.next().await {
                Ok(ExecEvent::Stdout(_)) => (),
                Ok(ExecEvent::Closed) | Err(_) => break,
                _ => panic!("unexpected channel event during rekey"),
            }
        }
    })
    .await
    .expect("channel remained open after rekey");
    channel.close().await;
}

#[cfg(unix)]
#[tokio::test]
async fn runs_the_directory_probe_with_quoted_paths_and_reports_missing_directories() {
    use super::super::{parse_directory_listing, remote_directory_command};
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("Project 'with spaces' $(not-a-command)");
    std::fs::create_dir_all(project.join("Child project")).unwrap();
    let command = remote_directory_command(project.to_str());
    let mut server = Fixture::start(Script::Directory(command.clone())).await;
    let output = run_command(&server.endpoint(), server.key.clone(), &command)
        .await
        .unwrap();
    assert_eq!(output.status, 0);
    let listing = parse_directory_listing(&server.destination(USER), &output.stdout).unwrap();
    assert_eq!(
        listing.working_directory,
        project.canonicalize().unwrap().to_str().unwrap()
    );
    assert_eq!(listing.directories.len(), 1);
    assert_eq!(listing.directories[0].name, "Child project");
    server.ended().await;

    let missing = project.join("Missing directory");
    let command = remote_directory_command(missing.to_str());
    let mut server = Fixture::start(Script::Directory(command.clone())).await;
    let output = run_command(&server.endpoint(), server.key.clone(), &command)
        .await
        .unwrap();
    assert_ne!(output.status, 0);
    assert!(parse_directory_listing(&server.destination(USER), &output.stdout).is_err());
    server.ended().await;
}

async fn run_proof(server: &Fixture) -> Result<(), &'static str> {
    timeout(
        Duration::from_secs(20),
        proof::check_pi(&server.endpoint(), server.key.clone(), CWD),
    )
    .await
    .expect("Pi proof did not enforce its bounds")
}

fn proof_request(seen: &[Seen]) -> &str {
    let Some([Seen::Request(id)]) = seen.strip_prefix(EXEC_EVENTS.as_slice()) else {
        panic!("expected exactly one exec and one get_state on this connection");
    };
    id
}

#[tokio::test]
async fn proof_correlates_fragmented_stdout_and_retries_with_a_fresh_request() {
    let mut server = Fixture::start_with_retry(
        Script::Proof(ProofReply::WrongId),
        Script::Proof(ProofReply::Good),
    )
    .await;
    assert_eq!(run_proof(&server).await, Err("ios_ssh_pi"));
    let first = server.ended().await;
    assert!(server.seen.try_recv().is_err(), "unexpected replay");
    assert_eq!(run_proof(&server).await, Ok(()));
    let second = server.ended().await;
    assert_ne!(proof_request(&first), proof_request(&second));
}

#[tokio::test]
async fn proof_rejects_uncorrelated_failed_empty_and_incomplete_replies() {
    for reply in [
        ProofReply::WrongCommand,
        ProofReply::Failed,
        ProofReply::EmptyState,
        ProofReply::PartialEof,
    ] {
        let mut server = Fixture::start(Script::Proof(reply)).await;
        assert_eq!(run_proof(&server).await, Err("ios_ssh_pi"));
        proof_request(&server.ended().await);
    }
}

#[tokio::test]
async fn proof_reports_missing_pi() {
    let mut server = Fixture::start(Script::Proof(ProofReply::MissingPi)).await;
    assert_eq!(run_proof(&server).await, Err("ios_ssh_pi"));
    assert_eq!(server.ended().await, EXEC_EVENTS);
}

#[tokio::test]
async fn proof_bounds_oversized_and_stalled_output_and_tears_down() {
    let mut oversized = Fixture::start(Script::Proof(ProofReply::Oversized)).await;
    assert_eq!(
        timeout(WATCHDOG, run_proof(&oversized))
            .await
            .expect("proof did not stop on oversized stdout"),
        Err("ios_ssh_pi")
    );
    proof_request(&oversized.ended().await);

    let mut stalled = Fixture::start(Script::Proof(ProofReply::Stall)).await;
    assert_eq!(run_proof(&stalled).await, Err("ios_ssh_pi"));
    proof_request(&stalled.ended().await);
}

#[tokio::test]
async fn cancelling_an_in_flight_proof_tears_down_without_replay() {
    let mut server = Fixture::start(Script::Proof(ProofReply::Stall)).await;
    let endpoint = server.endpoint();
    let mut proof = Box::pin(proof::check_pi(&endpoint, server.key.clone(), CWD));
    let mut seen = Vec::new();
    timeout(WATCHDOG, async {
        loop {
            let event = tokio::select! {
                result = &mut proof => panic!("proof returned before cancellation: {result:?}"),
                event = server.seen.recv() => event.expect("fixture stopped"),
            };
            let requested = matches!(&event, Seen::Request(_));
            seen.push(event);
            if requested {
                break;
            }
        }
    })
    .await
    .expect("proof did not send get_state");
    proof_request(&seen);
    drop(proof);
    assert!(server.ended().await.is_empty());
    assert!(server.seen.try_recv().is_err(), "unexpected replay");
}
