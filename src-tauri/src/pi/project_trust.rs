use super::environment::capture_success;
use crate::ssh::SshConnection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

#[cfg(any(feature = "tauri-app", test))]
mod inspection;
#[cfg(feature = "tauri-app")]
pub use inspection::*;

pub(super) const PRIVATE_FRAME: &[u8] = b"__TAU_PI_TRUST__";
const SSH_CONFIG_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TrustError {
    Mismatch,
    Unsupported,
    Unavailable,
    Unconfirmed,
}

type TrustReply<T> = Result<T, TrustError>;

#[derive(Clone, Debug, Eq, PartialEq)]
enum Location {
    Local(String),
    Remote { folder: String, connection: String },
}

impl Location {
    fn folder(&self) -> &str {
        match self {
            Self::Local(folder) | Self::Remote { folder, .. } => folder,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Observation {
    nonce: String,
    cwd: String,
    session_id: String,
    session_file: Option<String>,
    trusted: bool,
    identity: Option<Value>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct SshConfig {
    digest: [u8; 32],
    executable: PathBuf,
    executable_stamp: SshExecutableStamp,
    destination: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct SshExecutableStamp {
    len: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    unix: (u64, u64, i64, i64),
}

impl SshExecutableStamp {
    fn read(path: &Path) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let info = fs::metadata(path).ok()?;
        Some(Self {
            len: info.len(),
            modified: info.modified().ok()?,
            #[cfg(unix)]
            unix: (info.dev(), info.ino(), info.ctime(), info.ctime_nsec()),
        })
    }
}

impl SshConfig {
    fn read(command: &Command, require_no_forwarding: bool) -> TrustReply<Self> {
        let command = SshConnection::trust_config_command(command);
        let executable = Path::new(command.get_program())
            .canonicalize()
            .map_err(|_| TrustError::Unavailable)?;
        let stamp = SshExecutableStamp::read(&executable).ok_or(TrustError::Unavailable)?;
        let config =
            capture_success(command, SSH_CONFIG_TIMEOUT).map_err(|_| TrustError::Unavailable)?;
        if SshExecutableStamp::read(&executable).as_ref() != Some(&stamp) {
            return Err(TrustError::Mismatch);
        }
        // Some OpenSSH versions report an explicit agent socket even after -a.
        if require_no_forwarding {
            for option in [b"forwardagent".as_slice(), b"forwardx11"] {
                let mut values = config
                    .split(|byte| *byte == b'\n')
                    .filter_map(|line| line.strip_prefix(option)?.strip_prefix(b" "));
                if values.next() != Some(b"no") || values.next().is_some() {
                    return Err(TrustError::Unavailable);
                }
            }
        }
        let mut digest = Sha256::new();
        for line in config.split_inclusive(|byte| *byte == b'\n') {
            let option = line.split(|byte| *byte == b' ').next().unwrap_or_default();
            // The trust connection tightens host-key checking and disables forwarding/TTY.
            if !matches!(
                option,
                b"stricthostkeychecking"
                    | b"requesttty"
                    | b"clearallforwardings"
                    | b"forwardagent"
                    | b"forwardx11"
                    | b"localforward"
                    | b"remoteforward"
                    | b"dynamicforward"
                    | b"batchmode"
                    | b"connecttimeout"
                    | b"connectionattempts"
            ) {
                digest.update(line);
            }
        }
        Ok(Self {
            digest: digest.finalize().into(),
            executable,
            executable_stamp: stamp,
            destination: display_destination(&config).ok_or(TrustError::Unavailable)?,
        })
    }
}

#[derive(Clone)]
pub(super) struct TrustLaunch {
    nonce: String,
    location: Location,
    ssh: Option<SshConfig>,
    observed: Option<Observation>,
    session_revision: u64,
}

impl TrustLaunch {
    pub(super) fn local(command: &mut Command, pi: &Path, folder: String) -> Self {
        let launch = Self::new(Location::Local(folder));
        command
            .env("TAU_PROJECT_TRUST_NONCE", launch.nonce())
            .env("TAU_PROJECT_TRUST_CLI", pi);
        launch
    }

    pub(super) fn remote(raw: String, folder: String) -> Self {
        Self::new(Location::Remote {
            folder,
            connection: raw,
        })
    }

    pub(super) fn capture_ssh_config(&mut self, command: &Command) {
        self.ssh = SshConfig::read(command, false).ok();
    }

    fn new(location: Location) -> Self {
        Self {
            nonce: uuid::Uuid::new_v4().to_string(),
            location,
            ssh: None,
            observed: None,
            session_revision: 0,
        }
    }

    pub(super) fn folder(&self) -> &str {
        self.location.folder()
    }

    pub(super) fn nonce(&self) -> &str {
        &self.nonce
    }

    pub(super) fn observe(&mut self, frame: &[u8]) {
        if frame.len() > 64 * 1024 {
            return;
        }
        let Ok(mut observation) = serde_json::from_slice::<Observation>(frame) else {
            return;
        };
        if observation.nonce != self.nonce || observation.session_id.is_empty() {
            return;
        }
        if let Some(previous) = &self.observed {
            if previous.session_id != observation.session_id
                || previous.session_file != observation.session_file
                || previous.cwd != observation.cwd
                || previous.trusted != observation.trusted
            {
                self.session_revision += 1;
            }
            // Reload and session replacement can update session evidence, not the launch identity.
            observation.identity.clone_from(&previous.identity);
        }
        self.observed = Some(observation);
    }
}

fn display_destination(config: &[u8]) -> Option<String> {
    let config = std::str::from_utf8(config).ok()?;
    let field = |key| {
        config.lines().find_map(|line| {
            let (name, value) = line.split_once(' ')?;
            (name == key
                && !value.is_empty()
                && value.len() <= 255
                && !value
                    .chars()
                    .any(|ch| ch.is_control() || ch.is_whitespace()))
            .then_some(value)
        })
    };
    let user = field("user")?;
    let host = field("hostname")?;
    let port = field("port")?.parse::<u16>().ok()?;
    if port == 0 {
        return None;
    }
    if port == 22 {
        Some(format!("{user}@{host}"))
    } else if host.contains(':') && !host.starts_with('[') {
        Some(format!("{user}@[{host}]:{port}"))
    } else {
        Some(format!("{user}@{host}:{port}"))
    }
}
