mod identity;
#[cfg(any(target_os = "ios", test))]
pub(crate) mod setup;
#[cfg(test)]
pub(crate) mod tests;

use super::{reusable_destination, SSH_COMMAND_TIMEOUT, SSH_OUTPUT_LIMIT_BYTES};
use russh::{
    client,
    keys::{
        key::PrivateKeyWithHashAlg, ssh_key::Fingerprint, Algorithm, HashAlg, PrivateKey,
        PublicKeyOrCertificate,
    },
    Channel, ChannelMsg, Disconnect, Names, Preferred,
};
use std::{
    net::{Ipv6Addr, Shutdown},
    sync::Arc,
    time::Duration,
};
use tokio::{net::TcpStream, time::timeout};

const CONNECTION_ERROR: &str = "ios_ssh_connection";
const HOST_KEY_ERROR: &str = "ios_ssh_host_key";
const AUTH_ERROR: &str = "ios_ssh_auth";
const EXEC_ERROR: &str = "ios_ssh_exec";
const CLOSE_TIMEOUT: Duration = Duration::from_millis(250);
const WRITE_CHUNK_BYTES: usize = 128 * 1024;

pub(crate) struct Endpoint {
    destination: Destination,
    pin: Fingerprint,
}

pub(super) struct Destination {
    host: String,
    user: String,
    port: u16,
}

fn parse_pin(fingerprint: &str) -> Result<Fingerprint, &'static str> {
    let pin: Fingerprint = fingerprint.parse().map_err(|_| "ios_ssh_fingerprint")?;
    if pin.algorithm() != HashAlg::Sha256 || pin.to_string() != fingerprint {
        return Err("ios_ssh_fingerprint");
    }
    Ok(pin)
}

impl Destination {
    fn parse(input: &str) -> Result<Self, &'static str> {
        let destination = reusable_destination(input).ok_or("ios_ssh_destination")?;
        Ok(Self {
            host: destination.host,
            user: destination.user.ok_or("ios_ssh_destination")?,
            port: destination.port.unwrap_or(22),
        })
    }

    fn host_id(&self) -> String {
        let (host, scope) = self.host.split_once('%').unwrap_or((&self.host, ""));
        if let Ok(ip) = host.parse::<Ipv6Addr>() {
            if scope.is_empty() {
                format!("[{ip}]:{}", self.port)
            } else {
                format!("[{ip}%{scope}]:{}", self.port)
            }
        } else {
            format!("{}:{}", host.to_ascii_lowercase(), self.port)
        }
    }

    fn canonical_destination(&self) -> String {
        if self.port == 22 {
            format!("{}@{}", self.user, self.host)
        } else {
            format!("{}@{} -p {}", self.user, self.host, self.port)
        }
    }
}

impl Endpoint {
    #[cfg(test)]
    pub(crate) fn parse(destination: &str, fingerprint: &str) -> Result<Self, &'static str> {
        Ok(Self {
            destination: Destination::parse(destination)?,
            pin: parse_pin(fingerprint)?,
        })
    }

    fn canonical_destination(&self) -> String {
        self.destination.canonical_destination()
    }
}

fn ed25519_fingerprint(key: &PublicKeyOrCertificate) -> Option<Fingerprint> {
    match key {
        PublicKeyOrCertificate::PublicKey { key, .. } if key.algorithm() == Algorithm::Ed25519 => {
            Some(key.fingerprint(HashAlg::Sha256))
        }
        _ => None,
    }
}

struct DiscoverHost(Option<tokio::sync::oneshot::Sender<Fingerprint>>);

impl client::Handler for DiscoverHost {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(match (self.0.take(), ed25519_fingerprint(key)) {
            (Some(sender), Some(fingerprint)) => sender.send(fingerprint).is_ok(),
            _ => false,
        })
    }
}

async fn discover_host(destination: &Destination) -> Result<Fingerprint, &'static str> {
    timeout(SSH_COMMAND_TIMEOUT, async {
        let (sender, mut fingerprint) = tokio::sync::oneshot::channel();
        // Keep the session only long enough to finish key exchange; never request auth.
        let (_session, _socket) = connect(destination, DiscoverHost(Some(sender))).await?;
        fingerprint.try_recv().map_err(|_| HOST_KEY_ERROR)
    })
    .await
    .map_err(|_| CONNECTION_ERROR)?
}

struct VerifyHost {
    pin: Fingerprint,
    initial_kex_done: bool,
}

impl client::Handler for VerifyHost {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(ed25519_fingerprint(key) == Some(self.pin))
    }

    async fn kex_done(
        &mut self,
        _: Option<&[u8]>,
        _: &Names,
        _: &mut client::Session,
    ) -> Result<(), Self::Error> {
        // Russh 0.65.4 only invokes check_server_key for the initial exchange.
        if std::mem::replace(&mut self.initial_kex_done, true) {
            return Err(russh::Error::UnknownKey);
        }
        Ok(())
    }
}

// The russh task owns the stream even during handshake. Shut down the socket on
// cancellation or timeout, including before connect_stream yields a handle.
struct SocketGuard(std::net::TcpStream);

impl Drop for SocketGuard {
    fn drop(&mut self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

async fn connect<H: client::Handler<Error = russh::Error> + Send + 'static>(
    destination: &Destination,
    handler: H,
) -> Result<(client::Handle<H>, SocketGuard), &'static str> {
    let stream = TcpStream::connect((destination.host.as_str(), destination.port))
        .await
        .and_then(TcpStream::into_std)
        .map_err(|_| CONNECTION_ERROR)?;
    let socket = SocketGuard(stream.try_clone().map_err(|_| CONNECTION_ERROR)?);
    let stream = TcpStream::from_std(stream).map_err(|_| CONNECTION_ERROR)?;
    let config = client::Config {
        preferred: Preferred {
            key: [Algorithm::Ed25519].as_slice().into(),
            host_key_certificates: Default::default(),
            ..Preferred::default()
        },
        channel_buffer_size: 8,
        window_size: 256 * 1024,
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..client::Config::default()
    };
    let session = client::connect_stream(Arc::new(config), stream, handler)
        .await
        .map_err(|error| match error {
            russh::Error::UnknownKey => HOST_KEY_ERROR,
            russh::Error::NoCommonAlgo {
                kind: russh::AlgorithmKind::Key,
                ..
            } => HOST_KEY_ERROR,
            _ => CONNECTION_ERROR,
        })?;
    Ok((session, socket))
}

pub(crate) struct ExecChannel {
    channel: Channel<client::Msg>,
    session: client::Handle<VerifyHost>,
    _socket: SocketGuard,
}

pub(crate) enum ExecEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Eof,
    Exit(u32),
    Closed,
}

impl ExecChannel {
    pub(crate) async fn open(
        endpoint: &Endpoint,
        key: Arc<PrivateKey>,
        command: &str,
    ) -> Result<Self, &'static str> {
        timeout(SSH_COMMAND_TIMEOUT, async {
            let (mut session, socket) = connect(
                &endpoint.destination,
                VerifyHost {
                    pin: endpoint.pin,
                    initial_kex_done: false,
                },
            )
            .await?;
            let result = session
                .authenticate_publickey(
                    &endpoint.destination.user,
                    PrivateKeyWithHashAlg::new(key, None),
                )
                .await
                .map_err(|_| CONNECTION_ERROR)?;
            if !result.success() {
                return Err(AUTH_ERROR);
            }
            let mut channel = session
                .channel_open_session()
                .await
                .map_err(|_| EXEC_ERROR)?;
            channel.exec(true, command).await.map_err(|_| EXEC_ERROR)?;
            loop {
                match channel.wait().await {
                    Some(ChannelMsg::Success) => break,
                    Some(ChannelMsg::WindowAdjusted { .. }) => (),
                    _ => return Err(EXEC_ERROR),
                }
            }
            Ok(Self {
                channel,
                session,
                _socket: socket,
            })
        })
        .await
        .map_err(|_| CONNECTION_ERROR)?
    }

    pub(crate) fn split(self) -> (ExecReader, ExecWriter) {
        let (reader, writer) = self.channel.split();
        (
            ExecReader {
                reader,
                session: self.session,
                _socket: self._socket,
            },
            ExecWriter(writer),
        )
    }
}

pub(crate) struct ExecWriter(russh::ChannelWriteHalf<client::Msg>);

impl ExecWriter {
    pub(crate) async fn write(&self, bytes: &[u8]) -> Result<(), &'static str> {
        for chunk in bytes.chunks(WRITE_CHUNK_BYTES) {
            self.0
                .data_bytes(chunk.to_vec())
                .await
                .map_err(|_| CONNECTION_ERROR)?;
        }
        Ok(())
    }

    pub(crate) async fn eof(&self) -> Result<(), &'static str> {
        self.0.eof().await.map_err(|_| CONNECTION_ERROR)
    }
}

pub(crate) struct ExecReader {
    reader: russh::ChannelReadHalf,
    session: client::Handle<VerifyHost>,
    _socket: SocketGuard,
}

impl ExecReader {
    pub(crate) async fn next(&mut self) -> Result<ExecEvent, &'static str> {
        loop {
            match self.reader.wait().await {
                Some(ChannelMsg::Data { data }) => return Ok(ExecEvent::Stdout(data.to_vec())),
                Some(ChannelMsg::ExtendedData { data, ext: 1 }) => {
                    return Ok(ExecEvent::Stderr(data.to_vec()));
                }
                Some(ChannelMsg::Eof) => return Ok(ExecEvent::Eof),
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    return Ok(ExecEvent::Exit(exit_status));
                }
                Some(ChannelMsg::Close) => return Ok(ExecEvent::Closed),
                Some(ChannelMsg::ExitSignal { .. }) | None => return Err(CONNECTION_ERROR),
                _ => (),
            }
        }
    }

    pub(crate) async fn close(self, writer: &ExecWriter) {
        let _ = timeout(CLOSE_TIMEOUT, async {
            let _ = writer.0.close().await;
            if self
                .session
                .disconnect(Disconnect::ByApplication, "", "")
                .await
                .is_ok()
            {
                // Give russh a bounded opportunity to flush close and disconnect.
                let _ = self.session.await;
            }
        })
        .await;
    }
}

pub(super) struct CommandOutput {
    pub(super) stdout: Vec<u8>,
    pub(super) status: u32,
}

pub(super) async fn run_command(
    endpoint: &Endpoint,
    key: Arc<PrivateKey>,
    command: &str,
) -> Result<CommandOutput, &'static str> {
    let (mut reader, writer) = ExecChannel::open(endpoint, key, command).await?.split();
    let result = timeout(SSH_COMMAND_TIMEOUT, async {
        writer.eof().await?;
        let mut stdout = Vec::new();
        let mut stderr_bytes = 0;
        let mut status = None;
        loop {
            match reader.next().await? {
                ExecEvent::Stdout(bytes) => stdout.extend_from_slice(&bytes),
                ExecEvent::Stderr(bytes) => stderr_bytes += bytes.len(),
                ExecEvent::Exit(code) => status = Some(code),
                ExecEvent::Eof => (),
                ExecEvent::Closed => break,
            }
            if stdout.len() + stderr_bytes > SSH_OUTPUT_LIMIT_BYTES {
                return Err(CONNECTION_ERROR);
            }
        }
        Ok(CommandOutput {
            stdout,
            status: status.ok_or(CONNECTION_ERROR)?,
        })
    })
    .await;
    reader.close(&writer).await;
    result.map_err(|_| CONNECTION_ERROR)?
}
