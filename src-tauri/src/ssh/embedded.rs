mod identity;
#[cfg(any(test, feature = "ios-ssh-smoke"))]
mod proof;
#[cfg(any(target_os = "ios", test))]
pub(super) mod setup;
#[cfg(test)]
mod tests;

use super::{reusable_destination, SSH_COMMAND_TIMEOUT, SSH_OUTPUT_LIMIT_BYTES};
use russh::{
    client,
    keys::{
        key::PrivateKeyWithHashAlg, ssh_key::Fingerprint, Algorithm, HashAlg, PrivateKey,
        PublicKeyOrCertificate,
    },
    Channel, ChannelMsg, Disconnect, Names, Preferred,
};
use std::{net::Shutdown, sync::Arc, time::Duration};
use tokio::{net::TcpStream, time::timeout};

const CONNECTION_ERROR: &str = "ios_ssh_connection";
const HOST_KEY_ERROR: &str = "ios_ssh_host_key";
const AUTH_ERROR: &str = "ios_ssh_auth";
const EXEC_ERROR: &str = "ios_ssh_exec";
const CLOSE_TIMEOUT: Duration = Duration::from_millis(250);
#[cfg(any(test, feature = "ios-ssh-smoke"))]
const MAX_WRITE_BYTES: usize = 128 * 1024;

pub(super) struct Endpoint {
    host: String,
    user: String,
    port: u16,
    pin: Fingerprint,
}

impl Endpoint {
    pub(super) fn parse(destination: &str, fingerprint: &str) -> Result<Self, &'static str> {
        let destination = reusable_destination(destination).ok_or("ios_ssh_destination")?;
        let user = destination.user.ok_or("ios_ssh_destination")?;
        let pin: Fingerprint = fingerprint.parse().map_err(|_| "ios_ssh_fingerprint")?;
        if pin.algorithm() != HashAlg::Sha256 || pin.to_string() != fingerprint {
            return Err("ios_ssh_fingerprint");
        }
        Ok(Self {
            host: destination.host,
            user,
            port: destination.port.unwrap_or(22),
            pin,
        })
    }

    fn canonical_destination(&self) -> String {
        if self.port == 22 {
            format!("{}@{}", self.user, self.host)
        } else {
            format!("{}@{} -p {}", self.user, self.host, self.port)
        }
    }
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
        Ok(matches!(key, PublicKeyOrCertificate::PublicKey { key, .. }
            if key.algorithm() == Algorithm::Ed25519 && key.fingerprint(HashAlg::Sha256) == self.pin))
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

pub(super) struct ExecChannel {
    channel: Channel<client::Msg>,
    session: client::Handle<VerifyHost>,
    _socket: SocketGuard,
}

pub(super) enum ExecEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Eof,
    Exit(u32),
    Closed,
}

impl ExecChannel {
    pub(super) async fn open(
        endpoint: &Endpoint,
        key: Arc<PrivateKey>,
        command: &str,
    ) -> Result<Self, &'static str> {
        timeout(SSH_COMMAND_TIMEOUT, async {
            let stream = TcpStream::connect((endpoint.host.as_str(), endpoint.port))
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
                ..client::Config::default()
            };
            let mut session = client::connect_stream(
                Arc::new(config),
                stream,
                VerifyHost {
                    pin: endpoint.pin,
                    initial_kex_done: false,
                },
            )
            .await
            .map_err(|error| match error {
                russh::Error::UnknownKey => HOST_KEY_ERROR,
                russh::Error::NoCommonAlgo {
                    kind: russh::AlgorithmKind::Key,
                    ..
                } => HOST_KEY_ERROR,
                _ => CONNECTION_ERROR,
            })?;
            let result = session
                .authenticate_publickey(&endpoint.user, PrivateKeyWithHashAlg::new(key, None))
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

    #[cfg(any(test, feature = "ios-ssh-smoke"))]
    pub(super) async fn write(&self, bytes: &[u8]) -> Result<(), &'static str> {
        if bytes.len() > MAX_WRITE_BYTES {
            return Err(CONNECTION_ERROR);
        }
        timeout(SSH_COMMAND_TIMEOUT, self.channel.data_bytes(bytes.to_vec()))
            .await
            .map_err(|_| CONNECTION_ERROR)?
            .map_err(|_| CONNECTION_ERROR)
    }

    pub(super) async fn next(&mut self) -> Result<ExecEvent, &'static str> {
        loop {
            match self.channel.wait().await {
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

    pub(super) async fn close(self) {
        let _ = timeout(CLOSE_TIMEOUT, async {
            let _ = self.channel.close().await;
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
    #[cfg(test)]
    pub(super) stderr: Vec<u8>,
    pub(super) status: u32,
}

pub(super) async fn run_command(
    endpoint: &Endpoint,
    key: Arc<PrivateKey>,
    command: &str,
) -> Result<CommandOutput, &'static str> {
    let mut exec = ExecChannel::open(endpoint, key, command).await?;
    let result = timeout(SSH_COMMAND_TIMEOUT, async {
        exec.channel.eof().await.map_err(|_| CONNECTION_ERROR)?;
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        let mut status = None;
        loop {
            match exec.next().await? {
                ExecEvent::Stdout(bytes) => stdout.extend_from_slice(&bytes),
                ExecEvent::Stderr(bytes) => stderr.extend_from_slice(&bytes),
                ExecEvent::Exit(code) => status = Some(code),
                ExecEvent::Eof => (),
                ExecEvent::Closed => break,
            }
            if stdout.len() + stderr.len() > SSH_OUTPUT_LIMIT_BYTES {
                return Err(CONNECTION_ERROR);
            }
        }
        Ok(CommandOutput {
            stdout,
            #[cfg(test)]
            stderr,
            status: status.ok_or(CONNECTION_ERROR)?,
        })
    })
    .await;
    exec.close().await;
    result.map_err(|_| CONNECTION_ERROR)?
}
