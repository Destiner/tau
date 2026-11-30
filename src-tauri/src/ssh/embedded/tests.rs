use super::{run_command, Endpoint, ExecChannel, ExecEvent, SocketGuard};
use russh::keys::ssh_key::{private::Ed25519Keypair, HashAlg, PrivateKey, PublicKey};
use russh::{server, Channel, ChannelId};
use std::{net::Ipv4Addr, sync::Arc, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::mpsc,
    task::JoinHandle,
    time::timeout,
};

#[cfg(unix)]
use {
    russh::ChannelMsg,
    std::{io, process::Stdio},
    tokio::{
        io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
        process::{Child, Command},
    },
};

pub(super) const USER: &str = "fixture";
const COMMAND: &str = "fixture command";
pub(crate) const CWD: &str = "/fixture/Project 'with spaces' $(not-a-command)";
const WATCHDOG: Duration = Duration::from_secs(5);

fn random_key() -> PrivateKey {
    let mut seed = zeroize::Zeroizing::new([0; 32]);
    getrandom::fill(&mut *seed).unwrap();
    PrivateKey::from(Ed25519Keypair::from_seed(&seed))
}

#[derive(Clone, Copy)]
pub(crate) enum RuntimeReply {
    Echo,
    Frames,
    Eof,
    Nonzero,
    Rekey,
    Stall,
    BlockWrites,
    HoldOpen,
}

#[cfg(unix)]
type ProcessCommand = Arc<dyn Fn(&str) -> Command + Send + Sync>;

#[derive(Clone)]
pub(crate) enum Script {
    Command,
    OversizedCommand,
    Echo,
    Rekey,
    Runtime(RuntimeReply),
    #[cfg(unix)]
    Directory(String),
    #[cfg(unix)]
    Settings {
        command: String,
        agent_dir: std::path::PathBuf,
    },
    #[cfg(unix)]
    Process(ProcessCommand),
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Seen {
    Connected,
    AuthOffered,
    Authenticated,
    Exec,
    /// A complete runtime stdin line, without its newline.
    Request(String),
    InputEof,
    #[cfg(unix)]
    ProcessExit(u32),
    Closed,
}

pub(crate) const EXEC_EVENTS: [Seen; 4] = [
    Seen::Connected,
    Seen::AuthOffered,
    Seen::Authenticated,
    Seen::Exec,
];

pub(crate) struct Fixture {
    port: u16,
    pub(super) pin: String,
    pub(crate) key: Arc<PrivateKey>,
    seen: mpsc::UnboundedReceiver<Seen>,
    server: JoinHandle<()>,
}

impl Fixture {
    pub(crate) async fn start(script: Script) -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let key = Arc::new(random_key());
        let authorized = key.public_key().clone();
        let host = random_key();
        let pin = host.fingerprint(HashAlg::Sha256).to_string();
        let defaults = server::Config::default();
        let limits = match script {
            // Only the traffic after the exec request exceeds this write limit.
            Script::Rekey | Script::Runtime(RuntimeReply::Rekey) => {
                russh::Limits::new(4096, 1 << 30, Duration::from_secs(3600))
            }
            _ => defaults.limits,
        };
        // With no initial credit, the client cannot send data that would trigger a window update.
        let window_size = if matches!(script, Script::Runtime(RuntimeReply::BlockWrites)) {
            0
        } else {
            defaults.window_size
        };
        let config = Arc::new(server::Config {
            keys: vec![host],
            auth_rejection_time: Duration::ZERO,
            auth_rejection_time_initial: Some(Duration::ZERO),
            inactivity_timeout: None,
            limits,
            window_size,
            ..defaults
        });
        let (send, seen) = mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                let socket = socket.into_std().unwrap();
                // run_stream owns a detached task; aborting the fixture must also close its socket.
                let _socket = SocketGuard(socket.try_clone().unwrap());
                let socket = TcpStream::from_std(socket).unwrap();
                send.send(Seen::Connected).unwrap();
                let handler = Handler {
                    script: script.clone(),
                    authorized: authorized.clone(),
                    seen: send.clone(),
                    input: Vec::new(),
                    executing: None,
                    #[cfg(unix)]
                    process_channel: None,
                    #[cfg(unix)]
                    process_task: None,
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

    pub(super) fn destination(&self, user: &str) -> String {
        format!("ssh -p {} {user}@127.0.0.1", self.port)
    }

    pub(crate) fn endpoint(&self) -> Endpoint {
        Endpoint::parse(&self.destination(USER), &self.pin).unwrap()
    }

    pub(crate) async fn next_seen(&mut self) -> Seen {
        timeout(WATCHDOG, self.seen.recv())
            .await
            .expect("timed out waiting for SSH fixture event")
            .expect("SSH fixture stopped unexpectedly")
    }

    pub(crate) async fn ended(&mut self) -> Vec<Seen> {
        timeout(WATCHDOG, async {
            let mut events = Vec::new();
            loop {
                let event = self
                    .seen
                    .recv()
                    .await
                    .expect("SSH fixture stopped unexpectedly");
                if event == Seen::Closed {
                    return events;
                }
                events.push(event);
            }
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
    #[cfg(unix)]
    process_channel: Option<Channel<server::Msg>>,
    #[cfg(unix)]
    process_task: Option<JoinHandle<()>>,
}

#[cfg(unix)]
impl Drop for Handler {
    fn drop(&mut self) {
        if let Some(task) = &self.process_task {
            task.abort();
        }
    }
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

fn send_runtime_frames(
    session: &mut server::Session,
    channel: ChannelId,
) -> Result<(), russh::Error> {
    session.data(channel, b"{\"type\":\"fixture\",\"text\":\"\xc3".as_slice())?;
    session.extended_data(channel, 1, b"{\"type\":\"stderr\"}\n".as_slice())?;
    session.data(
        channel,
        b"\xa9\"}\n__TAU_PI_TRUST__{\"type\":\"private\"}\n{\"type\":\"fixture\",\"text\":\"second\"}\r\n"
            .as_slice(),
    )?;
    finish(session, channel, 0)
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
        #[cfg(unix)]
        if matches!(&self.script, Script::Process(_)) {
            assert!(self.process_channel.replace(_channel).is_none());
        }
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
            Script::Runtime(_) => assert_pi_command(command),
            #[cfg(unix)]
            Script::Process(_) => (),
            #[cfg(unix)]
            Script::Directory(expected)
            | Script::Settings {
                command: expected, ..
            } => {
                assert!(command == expected)
            }
            _ => assert_eq!(command, COMMAND),
        }
        assert!(self.executing.replace(channel).is_none());
        self.seen.send(Seen::Exec).unwrap();
        if matches!(self.script, Script::Runtime(RuntimeReply::HoldOpen)) {
            return Ok(());
        }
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
            Script::Runtime(RuntimeReply::Frames) => send_runtime_frames(session, channel),
            Script::Runtime(RuntimeReply::Eof) => {
                session.data(channel, br#"{"type":"without-newline"}"#.as_slice())?;
                session.eof(channel)
            }
            Script::Runtime(RuntimeReply::Nonzero) => {
                session.extended_data(channel, 1, b"pi: fixture diagnostic\n".as_slice())?;
                finish(session, channel, 23)
            }
            #[cfg(unix)]
            Script::Process(build) => {
                let mut command = build(command);
                let channel = self.process_channel.take().unwrap();
                let seen = self.seen.clone();
                self.process_task = Some(tokio::spawn(async move {
                    bridge_process(&mut command, channel, seen).await;
                }));
                Ok(())
            }
            #[cfg(unix)]
            Script::Directory(_) | Script::Settings { .. } => {
                let mut process = std::process::Command::new("/bin/sh");
                process
                    .args(["-c", command])
                    .env_clear()
                    .env("PATH", "/usr/bin:/bin");
                if let Script::Settings { agent_dir, .. } = &self.script {
                    process
                        .env("SHELL", "/bin/sh")
                        .env("HOME", agent_dir)
                        .env("PI_CODING_AGENT_DIR", agent_dir);
                }
                let output = process.output().unwrap();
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
            Script::Rekey | Script::Runtime(RuntimeReply::Rekey) => {
                session.data(channel, vec![b'r'; 8192])
            }
            #[cfg(unix)]
            Script::Process(_) => Ok(()), // The channel reader owns forwarding for this script.
            Script::Runtime(mode @ (RuntimeReply::Echo | RuntimeReply::Stall)) => {
                for fragment in bytes.split_inclusive(|&byte| byte == b'\n') {
                    if let Some(line_end) = fragment.strip_suffix(b"\n") {
                        self.input.extend_from_slice(line_end);
                        let line = String::from_utf8(std::mem::take(&mut self.input)).unwrap();
                        self.seen.send(Seen::Request(line)).unwrap();
                    } else {
                        self.input.extend_from_slice(fragment);
                    }
                }
                if matches!(mode, RuntimeReply::Echo) {
                    session.data(channel, bytes.to_vec())?;
                }
                Ok(())
            }
            _ => panic!("unexpected fixture stdin"),
        }
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        match self.script {
            Script::Runtime(RuntimeReply::Echo) => {
                self.seen.send(Seen::InputEof).unwrap();
                finish(session, channel, 0)
            }
            Script::Runtime(RuntimeReply::Stall | RuntimeReply::BlockWrites) => {
                self.seen.send(Seen::InputEof).unwrap();
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

#[cfg(unix)]
struct ProcessGroup(Child);

#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0.id() {
            // The login shell may still be preparing the helper when the test fails.
            unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
        }
    }
}

#[cfg(unix)]
async fn bridge_process(
    command: &mut Command,
    channel: Channel<server::Msg>,
    seen: mpsc::UnboundedSender<Seen>,
) {
    const PROCESS_TIMEOUT: Duration = Duration::from_secs(30);
    let (mut reader, writer) = channel.split();
    let result = timeout(PROCESS_TIMEOUT, async {
        let mut child = ProcessGroup(
            command
                .process_group(0)
                .kill_on_drop(true)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()?,
        );
        let mut stdin = child.0.stdin.take().unwrap();
        let stdout = child.0.stdout.take().unwrap();
        let stderr = child.0.stderr.take().unwrap();
        let input = async {
            while let Some(message) = reader.wait().await {
                match message {
                    ChannelMsg::Data { data } => {
                        if let Err(error) = stdin.write_all(&data).await {
                            if error.kind() == io::ErrorKind::BrokenPipe {
                                break;
                            }
                            return Err(error);
                        }
                    }
                    ChannelMsg::Eof => {
                        let _ = seen.send(Seen::InputEof);
                        break;
                    }
                    ChannelMsg::Close => return Err(io::ErrorKind::ConnectionAborted.into()),
                    _ => (),
                }
            }
            Ok(())
        };
        let output = async {
            tokio::try_join!(
                forward_output(stdout, &writer, false),
                forward_output(stderr, &writer, true),
            )?;
            Ok::<(), io::Error>(())
        };
        tokio::pin!(output);
        tokio::select! {
            result = input => {
                result?;
                drop(stdin);
                output.await?;
            }
            result = &mut output => result?,
        }
        child.0.wait().await
    })
    .await;
    let status = match result {
        Ok(Ok(status)) => status.code().unwrap_or(255) as u32,
        Ok(Err(error)) => {
            eprintln!("SSH fixture process bridge failed: {}", error.kind());
            255
        }
        Err(_) => {
            eprintln!("SSH fixture process bridge timed out");
            255
        }
    };
    let _ = seen.send(Seen::ProcessExit(status));
    let _ = timeout(WATCHDOG, async {
        writer.eof().await?;
        writer.exit_status(status).await?;
        writer.close().await
    })
    .await;
}

#[cfg(unix)]
async fn forward_output(
    mut input: impl AsyncRead + Unpin,
    writer: &russh::ChannelWriteHalf<server::Msg>,
    stderr: bool,
) -> io::Result<()> {
    let mut bytes = [0; 8192];
    loop {
        let count = input.read(&mut bytes).await?;
        if count == 0 {
            return Ok(());
        }
        let chunk = bytes[..count].to_vec();
        if stderr {
            writer.extended_data_bytes(1, chunk).await
        } else {
            writer.data_bytes(chunk).await
        }
        .map_err(|_| io::ErrorKind::BrokenPipe)?;
    }
}

fn assert_pi_command(command: &str) {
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
    let session_path = match &bootstrap[8..] {
        [] => None,
        [flag, path] if flag == "--session" => Some(path.as_str()),
        _ => panic!("unexpected Pi bootstrap arguments"),
    };
    assert_eq!(bootstrap[6], CWD);
    assert!(!bootstrap[7].is_empty());
    assert!(command == super::super::remote_pi_command(CWD, session_path, &bootstrap[7]));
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
    let (mut reader, writer) = ExecChannel::open(&server.endpoint(), server.key.clone(), COMMAND)
        .await
        .unwrap()
        .split();
    for request in [
        b"first request\n".as_slice(),
        b"second request\n".as_slice(),
    ] {
        // No input is pending, so there should be no transport event even after
        // the deadline used by one-shot commands. Then keep using the same channel.
        tokio::time::pause();
        let idle = timeout(
            super::SSH_COMMAND_TIMEOUT + Duration::from_secs(1),
            reader.next(),
        )
        .await;
        tokio::time::resume();
        assert!(idle.is_err(), "quiet channel reported a transport event");

        writer.write(request).await.unwrap();
        timeout(WATCHDOG, async {
            let mut stdout = Vec::new();
            let mut stderr = Vec::new();
            while stdout.len() < request.len() || stderr.len() < b"diagnostic\n".len() {
                match reader.next().await.unwrap() {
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
    reader.close(&writer).await;
    assert_eq!(server.ended().await, EXEC_EVENTS);
}

#[tokio::test]
async fn closes_when_peer_initiates_rekey() {
    let mut server = Fixture::start(Script::Rekey).await;
    let (mut reader, writer) = ExecChannel::open(&server.endpoint(), server.key.clone(), COMMAND)
        .await
        .unwrap()
        .split();
    writer.write(b"trigger rekey\n").await.unwrap();
    // The peer never sends EOF, exit status, or close; only the client should end the session.
    assert_eq!(server.ended().await, EXEC_EVENTS);
    timeout(WATCHDOG, async {
        loop {
            match reader.next().await {
                Ok(ExecEvent::Stdout(_)) => (),
                Ok(ExecEvent::Closed) | Err(_) => break,
                _ => panic!("unexpected channel event during rekey"),
            }
        }
    })
    .await
    .expect("channel remained open after rekey");
    reader.close(&writer).await;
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
