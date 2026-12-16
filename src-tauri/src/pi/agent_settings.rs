//! Private, desktop-only settings transport. Helper output never enters session events.
#[cfg(all(feature = "gpui-app", not(feature = "tauri-app"), not(tau_isolated)))]
mod browser;
#[cfg(not(feature = "tauri-app"))]
mod dispatch;
#[cfg(tau_isolated)]
mod isolated;
#[cfg(test)]
mod tests;
use super::{environment, PiState};
#[cfg(not(tau_isolated))]
use crate::storage;
#[cfg(feature = "tauri-app")]
use crate::telemetry::{trace_context::TraceContext, Telemetry};
#[cfg(tau_isolated)]
use isolated::prepare_command;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
#[cfg(feature = "tauri-app")]
use tauri::State;

const OUTPUT_LIMIT: usize = 8 * 1024 * 1024;
const INPUT_LIMIT: usize = 1024 * 1024;
#[cfg(any(not(tau_isolated), test))]
const AUTH_VALUE_LIMIT: usize = 32 * 1024;
const POLL: Duration = Duration::from_millis(10);
const READ_TIMEOUT: Duration = Duration::from_secs(15);
const AUTH_TIMEOUT: Duration = Duration::from_secs(180);
const PACKAGE_TIMEOUT: Duration = Duration::from_secs(180);
const HELPER: &str = include_str!("../../pi-extensions/agent-settings.mjs");

type SettingsResult<T> = Result<T, SettingsError>;

macro_rules! string_enum {
    ($name:ident { $($variant:ident),+ $(,)? }) => {
        #[derive(Clone, Deserialize, Serialize)]
        #[serde(rename_all = "camelCase")]
        pub enum $name { $($variant),+ }
    };
}
string_enum!(ErrorCode {
    Unavailable,
    Unsupported,
    InvalidConfig,
    Conflict,
    Timeout,
    Cancelled,
    Failed,
    Unconfirmed
});
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsError {
    code: ErrorCode,
}
impl SettingsError {
    fn failed() -> Self {
        Self {
            code: ErrorCode::Failed,
        }
    }
    fn conflict() -> Self {
        Self {
            code: ErrorCode::Conflict,
        }
    }
    fn cancelled() -> Self {
        Self {
            code: ErrorCode::Cancelled,
        }
    }
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SettingsRequest {
    Read {},
    SetModels {
        target_id: String,
        revision: String,
        models: Vec<String>,
    },
    ProviderLogin {
        target_id: String,
        revision: String,
        provider: String,
        method: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<String>,
    },
    ProviderLogout {
        target_id: String,
        revision: String,
        provider: String,
    },
    McpLogin {
        target_id: String,
        revision: String,
        server: String,
    },
    McpLogout {
        target_id: String,
        revision: String,
        server: String,
    },
    SetMcpEnabled {
        target_id: String,
        revision: String,
        server: String,
        enabled: bool,
    },
    UpdatePackages {
        target_id: String,
        revision: String,
        packages: Vec<String>,
    },
    RemovePackage {
        target_id: String,
        revision: String,
        package: String,
    },
    SetExtension {
        target_id: String,
        revision: String,
        package: String,
        extension: String,
        enabled: bool,
    },
}
impl SettingsRequest {
    fn login(&self) -> bool {
        matches!(self, Self::ProviderLogin { .. } | Self::McpLogin { .. })
    }
    fn mutation(&self) -> bool {
        !matches!(self, Self::Read { .. })
    }
    fn timeout(&self) -> Duration {
        if self.login() {
            AUTH_TIMEOUT
        } else if matches!(
            self,
            Self::UpdatePackages { .. } | Self::RemovePackage { .. } | Self::SetExtension { .. }
        ) {
            PACKAGE_TIMEOUT
        } else {
            READ_TIMEOUT
        }
    }
}
string_enum!(ProviderStatus {
    None,
    ApiKey,
    Oauth,
    External,
    Unknown
});
string_enum!(MethodKind { ApiKey, Oauth });
string_enum!(Transport {
    Stdio,
    Http,
    Unknown
});
string_enum!(ServerAuth {
    Oauth,
    Provider,
    External,
    None,
    Unsupported
});
string_enum!(ServerStatus {
    Stored,
    None,
    Unknown
});
string_enum!(PackageKind { Npm, Git, Local });
string_enum!(InteractionKind {
    Browser,
    Input,
    Select,
    Message
});
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsMethod {
    id: String,
    label: String,
    kind: MethodKind,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsProvider {
    id: String,
    name: String,
    status: ProviderStatus,
    methods: Vec<SettingsMethod>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsModel {
    key: String,
    id: String,
    provider: String,
    name: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsServer {
    id: String,
    name: String,
    transport: Transport,
    enabled: bool,
    auth: ServerAuth,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider: Option<String>,
    status: ServerStatus,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsExtension {
    id: String,
    name: String,
    enabled: bool,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsPackage {
    id: String,
    name: String,
    source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    kind: PackageKind,
    installed: bool,
    pinned: bool,
    extensions: Vec<SettingsExtension>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsSnapshot {
    target_id: String,
    revision: String,
    version: String,
    providers: Vec<SettingsProvider>,
    models: Vec<SettingsModel>,
    enabled_models: Vec<String>,
    servers: Vec<SettingsServer>,
    packages: Vec<SettingsPackage>,
    errors: BTreeMap<String, SettingsError>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsOption {
    value: String,
    label: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsInteraction {
    id: String,
    kind: InteractionKind,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<Vec<SettingsOption>>,
}
#[derive(Clone, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum SettingsAuthState {
    Working,
    Waiting { interaction: SettingsInteraction },
    Done { snapshot: SettingsSnapshot },
    Error { error: SettingsError },
}
#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SettingsReply {
    Snapshot {
        snapshot: SettingsSnapshot,
    },
    Auth {
        operation_id: String,
        auth: SettingsAuthState,
    },
    Error {
        error: SettingsError,
    },
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Frame {
    Snapshot { snapshot: SettingsSnapshot },
    Interaction { interaction: SettingsInteraction },
    Error { error: SettingsError },
}

fn text(value: &str, max: usize) -> bool {
    value.len() <= max && !value.chars().any(char::is_control)
}
fn identity(value: &str) -> bool {
    !value.is_empty() && text(value, 4096)
}
fn operation_id(value: &str) -> bool {
    value.len() == 36 && uuid::Uuid::parse_str(value).is_ok()
}
fn unique<'a>(values: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .all(|value| identity(value) && seen.insert(value))
}
impl SettingsSnapshot {
    fn valid(&self) -> bool {
        identity(&self.target_id) && identity(&self.revision) && text(&self.version, 256)
            && self.providers.len() <= 1000 && self.models.len() <= 10_000
            && self.enabled_models.len() <= 10_000 && self.servers.len() <= 1000 && self.packages.len() <= 1000
            && unique(self.providers.iter().map(|v| v.id.as_str()))
            && unique(self.models.iter().map(|v| v.key.as_str()))
            && unique(self.servers.iter().map(|v| v.id.as_str()))
            && unique(self.packages.iter().map(|v| v.id.as_str()))
            && self.providers.iter().all(|v| text(&v.name, 1024) && v.methods.len() <= 32
                && unique(v.methods.iter().map(|m| m.id.as_str())) && v.methods.iter().all(|m| text(&m.label, 1024)))
            && self.models.iter().all(|v| identity(&v.id) && identity(&v.provider) && text(&v.name, 1024))
            // Legacy scope rules are opaque: never canonicalize or discard them here.
            && self.enabled_models.iter().all(|v| text(v, 4096))
            && self.servers.iter().all(|v| text(&v.name, 1024) && v.provider.as_ref().is_none_or(|v| identity(v)))
            && self.packages.iter().all(|v| text(&v.name, 1024) && text(&v.source, 4096)
                && v.version.as_ref().is_none_or(|v| text(v, 256)) && v.extensions.len() <= 10_000
                && unique(v.extensions.iter().map(|e| e.id.as_str())) && v.extensions.iter().all(|e| text(&e.name, 1024)))
            && self.errors.keys().all(|key| matches!(key.as_str(), "providers" | "models" | "scope" | "mcp" | "packages"))
    }
}
#[cfg(not(tau_isolated))]
fn safe_url(value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    if !text(value, 8192)
        || value.trim() != value
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some_and(|p| p != 443)
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    // Browser interactions may only target public DNS names; IP literals are unnecessary for account login.
    host.contains('.')
        && host.parse::<std::net::IpAddr>().is_err()
        && !host.contains(':')
        && ![
            "localhost",
            "local",
            "internal",
            "test",
            "invalid",
            "example",
            "home",
            "lan",
        ]
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")))
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}
#[cfg(tau_isolated)]
fn safe_url(_: &str) -> bool {
    false
}
impl SettingsInteraction {
    fn valid(&self) -> bool {
        identity(&self.id)
            && text(&self.label, 4096)
            && self.url.as_ref().is_none_or(|url| safe_url(url))
            && (!matches!(self.kind, InteractionKind::Browser) || self.url.is_some())
            && self.options.as_ref().is_none_or(|options| {
                options.len() <= 100
                    && unique(options.iter().map(|o| o.value.as_str()))
                    && options.iter().all(|o| text(&o.label, 1024))
            })
            && (!matches!(self.kind, InteractionKind::Select)
                || self.options.as_ref().is_some_and(|v| !v.is_empty()))
    }
}

struct Operation {
    id: String,
    owner_id: String,
    cancel: AtomicBool,
    io_stop: AtomicBool,
    terminal_received: AtomicBool,
    state: Mutex<SettingsAuthState>,
    // Keep the sender alive until teardown, even for non-interactive requests.
    #[cfg_attr(all(tau_isolated, not(test)), allow(dead_code))]
    replies: mpsc::SyncSender<Vec<u8>>,
    finished: (Mutex<bool>, Condvar),
    mutation: bool,
    ownership_revision: u64,
    deadline: Instant,
}
impl Operation {
    fn cancel(&self) {
        self.cancel.store(true, Ordering::Release);
    }
    fn finish(&self, result: SettingsResult<SettingsSnapshot>) {
        if let Ok(mut state) = self.state.lock() {
            *state = match result {
                Ok(snapshot) => SettingsAuthState::Done { snapshot },
                Err(error) => SettingsAuthState::Error { error },
            };
        }
        if let Ok(mut finished) = self.finished.0.lock() {
            *finished = true;
            self.finished.1.notify_all();
        }
    }
    fn wait(&self) {
        if let Ok(finished) = self.finished.0.lock() {
            let _ = self.finished.1.wait_timeout_while(
                finished,
                self.deadline.saturating_duration_since(Instant::now()) + Duration::from_secs(2),
                |done| !*done,
            );
        }
    }
    fn done(&self) -> bool {
        self.finished.0.lock().map(|v| *v).unwrap_or(false)
    }
}
struct CancelOnDrop(Arc<Operation>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if !self.0.done() {
            self.0.cancel();
        }
    }
}
#[cfg(not(feature = "tauri-app"))]
const CLOSED_SETTINGS_LIMIT: usize = 1024;

#[derive(Default)]
struct Manager {
    operations: HashMap<String, Arc<Operation>>,
    #[cfg(not(feature = "tauri-app"))]
    closed_settings: HashSet<(String, u64, String)>,
    shutdown: bool,
}
#[derive(Default)]
pub struct AgentSettingsState {
    inner: Mutex<Manager>,
}
impl AgentSettingsState {
    pub fn shutdown(&self) {
        let operations = self
            .inner
            .lock()
            .map(|mut manager| {
                manager.shutdown = true;
                manager
                    .operations
                    .drain()
                    .map(|(_, op)| op)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for op in &operations {
            op.cancel();
        }
        for op in operations {
            op.wait();
        }
    }
    fn get(&self, owner: &str, settings: &str, id: &str) -> SettingsResult<Arc<Operation>> {
        if !operation_id(owner) || !operation_id(settings) || !operation_id(id) {
            return Err(SettingsError::conflict());
        }
        self.inner
            .lock()
            .map_err(|_| SettingsError::failed())?
            .operations
            .get(settings)
            .filter(|op| op.owner_id == owner && op.id == id)
            .cloned()
            .ok_or_else(SettingsError::conflict)
    }
    fn start(
        &self,
        owner: String,
        settings: String,
        ownership_revision: u64,
        request: &SettingsRequest,
    ) -> SettingsResult<(Arc<Operation>, mpsc::Receiver<Vec<u8>>)> {
        if !operation_id(&owner) || !operation_id(&settings) {
            return Err(SettingsError::conflict());
        }
        let mut manager = self.inner.lock().map_err(|_| SettingsError::failed())?;
        if manager.shutdown {
            return Err(SettingsError::cancelled());
        }
        #[cfg(not(feature = "tauri-app"))]
        if manager.closed_settings.len() >= CLOSED_SETTINGS_LIMIT
            || manager.closed_settings.contains(&(
                owner.clone(),
                ownership_revision,
                settings.clone(),
            ))
        {
            return Err(SettingsError::cancelled());
        }
        if manager.operations.get(&settings).is_some_and(|op| {
            !op.done() || op.owner_id != owner || op.ownership_revision != ownership_revision
        }) || (request.mutation()
            && manager
                .operations
                .values()
                .any(|op| op.mutation && !op.done()))
        {
            return Err(SettingsError::conflict());
        }
        manager
            .operations
            .retain(|id, op| id == &settings || !op.done());
        if !manager.operations.contains_key(&settings) && manager.operations.len() >= 8 {
            return Err(SettingsError::conflict());
        }
        let (replies, receiver) = mpsc::sync_channel(1);
        let op = Arc::new(Operation {
            id: uuid::Uuid::new_v4().to_string(),
            owner_id: owner,
            cancel: AtomicBool::new(false),
            io_stop: AtomicBool::new(false),
            terminal_received: AtomicBool::new(false),
            state: Mutex::new(SettingsAuthState::Working),
            replies,
            finished: (Mutex::new(false), Condvar::new()),
            mutation: request.mutation(),
            ownership_revision,
            deadline: Instant::now() + request.timeout(),
        });
        manager.operations.insert(settings, op.clone());
        Ok((op, receiver))
    }
}
impl Drop for AgentSettingsState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn owner_revision(pi: &PiState, owner: &str) -> SettingsResult<u64> {
    if !operation_id(owner) {
        return Err(SettingsError::conflict());
    }
    let manager = pi.inner.lock().map_err(|_| SettingsError::failed())?;
    manager
        .require_owner(owner)
        .map_err(|_| SettingsError::conflict())?;
    Ok(manager.ownership_revision)
}
fn owned_operation(
    state: &AgentSettingsState,
    pi: &PiState,
    owner: &str,
    settings: &str,
    id: &str,
) -> SettingsResult<Arc<Operation>> {
    let revision = owner_revision(pi, owner)?;
    let op = state.get(owner, settings, id)?;
    if op.ownership_revision != revision || op.cancel.load(Ordering::Acquire) {
        return Err(SettingsError::cancelled());
    }
    Ok(op)
}

fn active(pi: &Arc<Mutex<super::ownership::PiManager>>, owner: &str, revision: u64) -> bool {
    pi.lock().is_ok_and(|manager| {
        manager.ownership_revision == revision && manager.require_owner(owner).is_ok()
    })
}

#[cfg(not(tau_isolated))]
fn prepare_command() -> SettingsResult<(Command, tempfile::TempDir)> {
    let unavailable = || SettingsError {
        code: ErrorCode::Unavailable,
    };
    // Node executes preloads before the helper can validate its own installation.
    if std::env::var_os("NODE_OPTIONS").is_some_and(|v| !v.is_empty()) {
        return Err(SettingsError {
            code: ErrorCode::Unsupported,
        });
    }
    let launcher = environment::resolve_pi_binary().ok_or_else(unavailable)?;
    let node = environment::resolve_node_binary().ok_or_else(unavailable)?;
    let agent_dir = storage::pi_agent_dir().map_err(|_| unavailable())?;
    if !agent_dir.is_absolute() {
        return Err(unavailable());
    }
    let cwd = tempfile::Builder::new()
        .prefix("tau-agent-settings-")
        .tempdir()
        .map_err(|_| unavailable())?;
    let mut command = helper_command(cwd.path(), &node, &launcher, &agent_dir)?;
    environment::configure_child_path(&mut command, &[&node, &launcher])
        .map_err(|_| unavailable())?;
    Ok((command, cwd))
}

fn helper_command(
    cwd: &std::path::Path,
    node: &std::path::Path,
    launcher: &std::path::Path,
    agent_dir: &std::path::Path,
) -> SettingsResult<Command> {
    let helper = cwd.join("agent-settings.mjs");
    std::fs::write(&helper, HELPER).map_err(|_| SettingsError {
        code: ErrorCode::Unavailable,
    })?;
    let mut command = Command::new(node);
    #[cfg(tau_isolated)]
    command.env_clear();
    command.arg(helper).arg(launcher).arg(node).current_dir(cwd);
    command.env("PI_CODING_AGENT_DIR", agent_dir);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    Ok(command)
}

fn begin_request(
    state: &AgentSettingsState,
    pi: &PiState,
    owner_id: &str,
    settings_id: &str,
    request: &SettingsRequest,
) -> SettingsResult<Arc<Operation>> {
    let revision = owner_revision(pi, owner_id)?;
    let mut bytes = serde_json::to_vec(request).map_err(|_| SettingsError::failed())?;
    if bytes.len() > INPUT_LIMIT {
        return Err(SettingsError::failed());
    }
    bytes.push(b'\n');
    let (op, receiver) = state.start(
        owner_id.to_owned(),
        settings_id.to_owned(),
        revision,
        request,
    )?;
    let worker_op = op.clone();
    let manager = pi.inner.clone();
    let login = request.login();
    let deadline = op.deadline;
    let worker_owner = owner_id.to_owned();
    thread::Builder::new()
        .spawn(move || {
            let result = prepare_command().and_then(|(command, _cwd)| {
                run_child(
                    command,
                    bytes,
                    receiver,
                    &worker_op,
                    deadline,
                    login,
                    || active(&manager, &worker_owner, revision),
                )
            });
            worker_op.finish(result);
        })
        .map_err(|_| {
            op.finish(Err(SettingsError::failed()));
            SettingsError::failed()
        })?;
    Ok(op)
}

fn terminal_reply(
    state: &AgentSettingsState,
    pi: &PiState,
    owner_id: &str,
    settings_id: &str,
    op: &Operation,
) -> SettingsReply {
    if owned_operation(state, pi, owner_id, settings_id, &op.id).is_err() {
        return SettingsReply::Error {
            error: SettingsError::cancelled(),
        };
    }
    let terminal = op.state.lock().map(|state| state.clone());
    match terminal {
        Ok(SettingsAuthState::Done { snapshot }) => SettingsReply::Snapshot { snapshot },
        Ok(SettingsAuthState::Error { error }) => SettingsReply::Error { error },
        _ => {
            op.cancel();
            SettingsReply::Error {
                error: SettingsError {
                    code: ErrorCode::Timeout,
                },
            }
        }
    }
}

fn stop_child(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

enum PipeInterest {
    Read,
    Write,
}

trait WaitForPipe {
    fn wait_ready(&self, interest: PipeInterest) -> std::io::Result<()>;
}

#[cfg(unix)]
impl<T: std::os::fd::AsRawFd> WaitForPipe for T {
    fn wait_ready(&self, interest: PipeInterest) -> std::io::Result<()> {
        let mut fd = libc::pollfd {
            fd: self.as_raw_fd(),
            events: match interest {
                PipeInterest::Read => libc::POLLIN,
                PipeInterest::Write => libc::POLLOUT,
            },
            revents: 0,
        };
        // Wake on progress, not one sleep per pipe buffer. Bound the wait so
        // cancellation still works if a descendant holds the other end open.
        if unsafe { libc::poll(&mut fd, 1, POLL.as_millis() as i32) } < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
        Ok(())
    }
}

#[cfg(not(unix))]
impl<T> WaitForPipe for T {
    fn wait_ready(&self, _: PipeInterest) -> std::io::Result<()> {
        thread::sleep(POLL);
        Ok(())
    }
}

// Escaped descendants must not keep private pipe workers alive during teardown.
struct PrivatePipe<T> {
    pipe: T,
    op: Arc<Operation>,
}
impl<T: Read + WaitForPipe> Read for PrivatePipe<T> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if self.op.io_stop.load(Ordering::Acquire) {
                return Ok(0);
            }
            match self.pipe.read(buf) {
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    self.pipe.wait_ready(PipeInterest::Read)?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                result => return result,
            }
        }
    }
}
impl<T: Write + WaitForPipe> Write for PrivatePipe<T> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        loop {
            if self.op.io_stop.load(Ordering::Acquire) {
                return Err(std::io::ErrorKind::BrokenPipe.into());
            }
            match self.pipe.write(buf) {
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    self.pipe.wait_ready(PipeInterest::Write)?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                result => return result,
            }
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.pipe.flush()
    }
}
#[cfg(unix)]
fn nonblocking(pipe: &impl std::os::fd::AsRawFd) -> SettingsResult<()> {
    let fd = pipe.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
        return Err(SettingsError::failed());
    }
    Ok(())
}

// A capped reader never allocates a complete unbounded child line.
fn read_frames(
    reader: impl Read,
    sender: mpsc::SyncSender<SettingsResult<Frame>>,
    cancel: &AtomicBool,
    operation: Option<&Operation>,
) {
    let mut reader = BufReader::new(reader);
    let mut total = 0usize;
    loop {
        let mut line = Vec::new();
        let read = reader
            .by_ref()
            .take((OUTPUT_LIMIT.saturating_sub(total) + 1) as u64)
            .read_until(b'\n', &mut line);
        total = total.saturating_add(line.len());
        let frame = if read.is_err() || total > OUTPUT_LIMIT || line.last() != Some(&b'\n') {
            Err(SettingsError::failed())
        } else {
            serde_json::from_slice::<Frame>(&line)
                .map_err(|_| SettingsError::failed())
                .and_then(|frame| {
                    let valid = match &frame {
                        Frame::Snapshot { snapshot } => snapshot.valid(),
                        Frame::Interaction { interaction } => interaction.valid(),
                        Frame::Error { .. } => true,
                    };
                    if valid {
                        Ok(frame)
                    } else {
                        Err(SettingsError::failed())
                    }
                })
        };
        let terminal = !matches!(frame, Ok(Frame::Interaction { .. }));
        if terminal {
            if let Some(op) = operation {
                if let Ok(mut state) = op.state.lock() {
                    op.terminal_received.store(true, Ordering::Release);
                    *state = SettingsAuthState::Working;
                }
            }
        }
        let mut pending = frame;
        loop {
            if cancel.load(Ordering::Acquire) {
                return;
            }
            match sender.try_send(pending) {
                Ok(()) => break,
                Err(mpsc::TrySendError::Full(value)) => {
                    pending = value;
                    thread::sleep(POLL);
                }
                Err(mpsc::TrySendError::Disconnected(_)) => return,
            }
        }
        if terminal {
            return;
        }
    }
}

fn run_child(
    mut command: Command,
    request: Vec<u8>,
    receiver: mpsc::Receiver<Vec<u8>>,
    op: &Arc<Operation>,
    deadline: Instant,
    login: bool,
    still_owned: impl Fn() -> bool,
) -> SettingsResult<SettingsSnapshot> {
    if op.cancel.load(Ordering::Acquire) || !still_owned() {
        return Err(SettingsError::cancelled());
    }
    if Instant::now() >= deadline {
        return Err(SettingsError {
            code: ErrorCode::Timeout,
        });
    }
    let mut child = command.spawn().map_err(|_| SettingsError {
        code: ErrorCode::Unavailable,
    })?;
    let Some(stdout) = child.stdout.take() else {
        stop_child(&mut child);
        return Err(SettingsError::failed());
    };
    let Some(stdin) = child.stdin.take() else {
        stop_child(&mut child);
        return Err(SettingsError::failed());
    };
    #[cfg(unix)]
    if nonblocking(&stdout)
        .and_then(|()| nonblocking(&stdin))
        .is_err()
    {
        stop_child(&mut child);
        return Err(SettingsError::failed());
    }
    let stdout = PrivatePipe {
        pipe: stdout,
        op: op.clone(),
    };
    let mut stdin = PrivatePipe {
        pipe: stdin,
        op: op.clone(),
    };
    let (sender, frames) = mpsc::sync_channel(1);
    let reading_op = op.clone();
    let reader = match thread::Builder::new()
        .spawn(move || read_frames(stdout, sender, &reading_op.io_stop, Some(&reading_op)))
    {
        Ok(reader) => reader,
        Err(_) => {
            stop_child(&mut child);
            return Err(SettingsError::failed());
        }
    };
    let writing_op = op.clone();
    let writer = thread::Builder::new().spawn(move || {
        let mut next = request;
        loop {
            if stdin.write_all(&next).and_then(|_| stdin.flush()).is_err() {
                return;
            }
            loop {
                if writing_op.io_stop.load(Ordering::Acquire) {
                    return;
                }
                match receiver.recv_timeout(POLL) {
                    Ok(value) => {
                        next = value;
                        break;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => (),
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
            }
        }
    });
    let writer = match writer {
        Ok(writer) => writer,
        Err(_) => {
            op.io_stop.store(true, Ordering::Release);
            stop_child(&mut child);
            #[cfg(unix)]
            let _ = reader.join();
            return Err(SettingsError::failed());
        }
    };
    let mut prompts = HashSet::new();
    let mut browser_url = None;
    let result = loop {
        if op.cancel.load(Ordering::Acquire) || !still_owned() {
            break Err(SettingsError::cancelled());
        }
        if Instant::now() >= deadline {
            break Err(SettingsError {
                code: ErrorCode::Timeout,
            });
        }
        match frames.recv_timeout(POLL) {
            Ok(Ok(Frame::Snapshot { snapshot })) => break Ok(snapshot),
            Ok(Ok(Frame::Error { error })) | Ok(Err(error)) => break Err(error),
            Ok(Ok(Frame::Interaction { mut interaction })) if login => {
                if !prompts.insert(interaction.id.clone()) {
                    break Err(SettingsError::failed());
                }
                if matches!(interaction.kind, InteractionKind::Browser) {
                    browser_url.clone_from(&interaction.url);
                } else if interaction.url.is_none() {
                    // Browser notification and manual-code prompt can arrive in the same poll interval.
                    interaction.url.clone_from(&browser_url);
                }
                if let Ok(mut state) = op.state.lock() {
                    if !op.terminal_received.load(Ordering::Acquire) {
                        *state = SettingsAuthState::Waiting { interaction };
                    }
                }
            }
            Ok(Ok(Frame::Interaction { .. })) => break Err(SettingsError::failed()),
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(mpsc::RecvTimeoutError::Disconnected) => break Err(SettingsError::failed()),
        }
    };
    op.io_stop.store(true, Ordering::Release);
    stop_child(&mut child);
    // Kill the entire helper group before joining: descendants must not retain private pipes.
    #[cfg(unix)]
    {
        let _ = reader.join();
        let _ = writer.join();
    }
    #[cfg(not(unix))]
    {
        drop(reader);
        drop(writer);
    }
    if op.cancel.load(Ordering::Acquire) || !still_owned() {
        Err(SettingsError::cancelled())
    } else {
        result
    }
}

#[cfg(feature = "tauri-app")]
#[tauri::command]
pub async fn agent_settings_request(
    state: State<'_, AgentSettingsState>,
    pi: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    settings_id: String,
    request: SettingsRequest,
) -> SettingsResult<SettingsReply> {
    Ok(async {
        let _span = telemetry_context
            .as_ref()
            .and_then(|c| telemetry.start_command_span(c, "agent_settings_request"));
        let login = request.login();
        let op = match begin_request(&state, &pi, &owner_id, &settings_id, &request) {
            Ok(value) => value,
            Err(error) => return SettingsReply::Error { error },
        };
        if login {
            return SettingsReply::Auth {
                operation_id: op.id.clone(),
                auth: SettingsAuthState::Working,
            };
        }
        let _cancel_on_drop = CancelOnDrop(op.clone());
        let waiting = op.clone();
        if tauri::async_runtime::spawn_blocking(move || waiting.wait())
            .await
            .is_err()
        {
            op.cancel();
            return SettingsReply::Error {
                error: SettingsError::failed(),
            };
        }
        terminal_reply(&state, &pi, &owner_id, &settings_id, &op)
    }
    .await)
}

#[cfg(feature = "tauri-app")]
#[tauri::command]
pub fn agent_settings_auth_poll(
    state: State<'_, AgentSettingsState>,
    pi: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    settings_id: String,
    operation_id: String,
) -> SettingsAuthState {
    let _span = telemetry_context
        .as_ref()
        .and_then(|c| telemetry.start_command_span(c, "agent_settings_auth_poll"));
    poll_auth(&state, &pi, &owner_id, &settings_id, &operation_id)
}
#[cfg(not(tau_isolated))]
fn poll_auth(
    state: &AgentSettingsState,
    pi: &PiState,
    owner: &str,
    settings: &str,
    id: &str,
) -> SettingsAuthState {
    let result = (|| {
        let op = owned_operation(state, pi, owner, settings, id)?;
        let value = op
            .state
            .lock()
            .map_err(|_| SettingsError::failed())?
            .clone();
        Ok(value)
    })();
    result.unwrap_or_else(|error| SettingsAuthState::Error { error })
}

#[cfg(feature = "tauri-app")]
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn agent_settings_auth_reply(
    state: State<'_, AgentSettingsState>,
    pi: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    settings_id: String,
    operation_id: String,
    prompt_id: String,
    value: String,
) -> SettingsResult<()> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|c| telemetry.start_command_span(c, "agent_settings_auth_reply"));
    let op = owned_operation(&state, &pi, &owner_id, &settings_id, &operation_id)?;
    submit_reply(&op, &prompt_id, value)
}

#[cfg(any(not(tau_isolated), test))]
fn submit_reply(op: &Operation, prompt_id: &str, value: String) -> SettingsResult<()> {
    let mut state = op.state.lock().map_err(|_| SettingsError::failed())?;
    let SettingsAuthState::Waiting { interaction } = &*state else {
        return Err(SettingsError::conflict());
    };
    if interaction.id != prompt_id
        || value.len() > AUTH_VALUE_LIMIT
        || op.cancel.load(Ordering::Acquire)
        || op.terminal_received.load(Ordering::Acquire)
        || Instant::now() >= op.deadline
        || !matches!(
            interaction.kind,
            InteractionKind::Input | InteractionKind::Select
        )
        || interaction
            .options
            .as_ref()
            .is_some_and(|options| !options.iter().any(|option| option.value == value))
    {
        return Err(SettingsError::conflict());
    }
    let mut bytes =
        serde_json::to_vec(&serde_json::json!({ "promptId": prompt_id, "value": value }))
            .map_err(|_| SettingsError::failed())?;
    bytes.push(b'\n');
    op.replies
        .try_send(bytes)
        .map_err(|_| SettingsError::conflict())?;
    *state = SettingsAuthState::Working;
    Ok(())
}
#[cfg(feature = "tauri-app")]
#[tauri::command]
pub async fn agent_settings_cancel(
    state: State<'_, AgentSettingsState>,
    pi: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    settings_id: String,
    operation_id: String,
) -> SettingsResult<()> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|c| telemetry.start_command_span(c, "agent_settings_cancel"));
    let op = owned_operation(&state, &pi, &owner_id, &settings_id, &operation_id)?;
    op.cancel();
    let waiting = op.clone();
    tauri::async_runtime::spawn_blocking(move || waiting.wait())
        .await
        .map_err(|_| SettingsError::failed())?;
    cancellation_result(&op)
}
fn cancellation_result(op: &Operation) -> SettingsResult<()> {
    // Stopping the helper cannot prove that a mutation did not already write.
    if op.mutation || !op.done() {
        return Err(SettingsError {
            code: ErrorCode::Unconfirmed,
        });
    }
    Ok(())
}

fn remove_finished(
    state: &AgentSettingsState,
    settings_id: &str,
    op: &Operation,
) -> SettingsResult<()> {
    let mut manager = state.inner.lock().map_err(|_| SettingsError::failed())?;
    if manager
        .operations
        .get(settings_id)
        .is_some_and(|current| current.id == op.id && current.done())
    {
        manager.operations.remove(settings_id);
    }
    Ok(())
}

fn closing_operation(
    state: &AgentSettingsState,
    pi: &PiState,
    owner: &str,
    settings: &str,
) -> SettingsResult<Option<Arc<Operation>>> {
    let revision = owner_revision(pi, owner)?;
    if !operation_id(settings) {
        return Err(SettingsError::conflict());
    }
    let manager = state.inner.lock().map_err(|_| SettingsError::failed())?;
    let op = manager.operations.get(settings);
    if op.is_some_and(|op| op.owner_id != owner || op.ownership_revision != revision) {
        return Err(SettingsError::conflict());
    }
    let op = op.cloned();
    #[cfg(not(feature = "tauri-app"))]
    {
        let mut manager = manager;
        let key = (owner.to_owned(), revision, settings.to_owned());
        // Never evict a tombstone: a queued request can arrive arbitrarily late.
        if manager.closed_settings.len() < CLOSED_SETTINGS_LIMIT {
            manager.closed_settings.insert(key);
        }
    }
    Ok(op)
}

#[cfg(feature = "tauri-app")]
#[tauri::command]
pub async fn agent_settings_close(
    state: State<'_, AgentSettingsState>,
    pi: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    settings_id: String,
) -> SettingsResult<()> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|c| telemetry.start_command_span(c, "agent_settings_close"));
    let op = closing_operation(&state, &pi, &owner_id, &settings_id)?;
    if let Some(op) = op {
        op.cancel();
        let waiting = op.clone();
        tauri::async_runtime::spawn_blocking(move || waiting.wait())
            .await
            .map_err(|_| SettingsError::failed())?;
        remove_finished(&state, &settings_id, &op)?;
    }
    Ok(())
}
