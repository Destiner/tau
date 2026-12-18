use crate::models::{RemoteDirectoryEntry, RemoteDirectoryListing, SshDestination};
#[cfg(feature = "tauri-app")]
use crate::telemetry::{trace_context::TraceContext, Telemetry};
#[cfg(any(not(target_os = "ios"), test))]
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    env,
    ffi::OsStr,
    net::Ipv6Addr,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
#[cfg(not(target_os = "ios"))]
use std::{
    process::{Output, Stdio},
    sync::mpsc,
    thread,
    time::Instant,
};
#[cfg(feature = "tauri-app")]
use tauri::State;

#[cfg(any(target_os = "ios", all(feature = "tauri-app", test)))]
pub(crate) mod embedded;

const SSH_COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const SSH_OUTPUT_LIMIT_BYTES: usize = 8 * 1024 * 1024;
const SSH_OPTIONS: [&str; 8] = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "StrictHostKeyChecking=accept-new",
];
const REMOTE_PI_KEEPALIVE_OPTIONS: [&str; 4] = [
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
];
const DIRECTORY_MARKER: &[u8] = b"TAU_REMOTE_DIRECTORY";
const DIRECTORY_END_MARKER: &[u8] = b"TAU_REMOTE_END_DIRECTORY";
const SSH_OPTIONS_WITH_ARGUMENTS: [char; 22] = [
    'B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'P', 'p', 'Q', 'R',
    'S', 'W', 'w',
];
const REMOTE_SHELL_LAUNCHER: &str = r#"case "${SHELL##*/}" in csh|tcsh) command='if ( -r ~/.login ) source ~/.login; '"$1"; exec "$SHELL" -i -c "$command" ;; *) exec "$SHELL" -lic "$1" ;; esac"#;

pub struct SshConnection {
    executable: PathBuf,
    arguments: Vec<String>,
    #[cfg(not(target_os = "ios"))]
    connection_string: String,
}

impl SshConnection {
    pub fn parse(connection_string: &str) -> Result<Self, String> {
        Self::parse_with_process_support(connection_string, crate::host_process::SUPPORTED)
    }

    fn parse_with_process_support(
        connection_string: &str,
        supported: bool,
    ) -> Result<Self, String> {
        check_ssh_support(supported)?;
        #[cfg(tau_isolated)]
        if crate::runtime::loopback::enabled() {
            let fixture = crate::runtime::loopback::Loopback::from_env()?;
            if connection_string != "tau-loopback" {
                return Err("Only the isolated loopback destination is enabled.".into());
            }
            return Ok(Self {
                executable: fixture.executable(),
                arguments: vec!["tau-loopback".into()],
                #[cfg(not(target_os = "ios"))]
                connection_string: connection_string.into(),
            });
        }
        let connection_string = connection_string.trim();
        let mut words = ssh_words(connection_string)?;
        if words.is_empty() {
            return Err("Enter an SSH connection string.".into());
        }

        let first = Path::new(&words[0]);
        let starts_with_ssh = first.file_name() == Some(OsStr::new("ssh"));
        let executable = if starts_with_ssh {
            let executable = words.remove(0);
            if executable == "ssh" {
                resolve_ssh_binary()?
            } else {
                let path = PathBuf::from(executable);
                if !path.is_file() {
                    return Err(
                        "The SSH executable in the connection string does not exist.".into(),
                    );
                }
                path
            }
        } else {
            resolve_ssh_binary()?
        };

        let arguments = normalize_ssh_arguments(words)?;

        Ok(Self {
            executable,
            arguments,
            #[cfg(not(target_os = "ios"))]
            connection_string: connection_string.to_string(),
        })
    }

    pub fn command(&self, remote_command: &str) -> Command {
        self.command_with_options(remote_command, &[])
    }

    pub fn pi_command(&self, remote_command: &str) -> Command {
        self.pi_command_with_options(remote_command, &[], &[])
    }

    fn pi_command_with_options(
        &self,
        remote_command: &str,
        enforced: &[&str],
        final_args: &[&str],
    ) -> Command {
        let mut command = Command::new(&self.executable);
        let (destination, options) = self
            .arguments
            .split_last()
            .expect("validated SSH connection arguments");
        command
            .args(enforced)
            .args(REMOTE_PI_KEEPALIVE_OPTIONS)
            .args(options)
            .args(["-S", "none"])
            .args(SSH_OPTIONS)
            .args(final_args)
            .arg(destination)
            .arg(remote_command);
        command
    }

    pub(crate) fn trust_config_command(command: &Command) -> Command {
        // Include the actual command: OpenSSH's Match rules can depend on it.
        let mut config = Command::new(command.get_program());
        config
            .arg("-G")
            .args(command.get_args())
            .env("SSH_ASKPASS_REQUIRE", "never");
        config
    }

    #[cfg(any(feature = "tauri-app", test))]
    pub(crate) fn trust_command(&self, remote_command: &str) -> Command {
        // Keep runtime transport options while suppressing interactive features and forwarding.
        let mut command = self.pi_command_with_options(
            remote_command,
            &[
                "-o",
                "RequestTTY=no",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "ClearAllForwardings=yes",
                "-o",
                "ForwardAgent=no",
                "-o",
                "ForwardX11=no",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ConnectionAttempts=1",
            ],
            // Short flags override earlier settings, including a connection's -A or -Y.
            &["-a", "-x", "-T", "--"],
        );
        command.env("SSH_ASKPASS_REQUIRE", "never");
        command
    }

    fn command_with_options(&self, remote_command: &str, enforced_options: &[&str]) -> Command {
        let mut command = Command::new(&self.executable);
        let (destination, options) = self
            .arguments
            .split_last()
            .expect("validated SSH connection arguments");
        command
            .args(enforced_options)
            .args(options)
            .args(SSH_OPTIONS)
            .arg(destination)
            .arg(remote_command);
        command
    }
}

#[cfg(not(target_os = "ios"))]
pub(crate) fn require_openssh() -> Result<(), String> {
    check_ssh_support(crate::host_process::SUPPORTED)
}

fn check_ssh_support(supported: bool) -> Result<(), String> {
    if !supported {
        return Err("SSH connections are not supported on this device yet.".into());
    }
    Ok(())
}

fn ssh_words(connection_string: &str) -> Result<Vec<String>, String> {
    shell_words::split(connection_string)
        .map_err(|error| format!("Could not parse the SSH connection string: {error}"))
}

pub(crate) fn reusable_destination(connection_string: &str) -> Option<SshDestination> {
    let mut words = ssh_words(connection_string.trim()).ok()?;
    let first = words.first()?;
    if first == "ssh" {
        words.remove(0);
    } else if Path::new(first).file_name() == Some(OsStr::new("ssh")) {
        return None;
    }
    // The normalizer discards the option terminator; recents only accept plain inputs and -p.
    if words.iter().any(|word| word == "--") {
        return None;
    }
    let arguments = normalize_ssh_arguments(words).ok()?;
    let (destination, options) = arguments.split_last()?;
    let port = match options {
        [] => None,
        [flag, value] if flag == "-p" => Some(reusable_port(value)?),
        [flag] => Some(reusable_port(flag.strip_prefix("-p")?)?),
        _ => return None,
    };

    let (user, host) = match destination.split_once('@') {
        Some((user, host)) if plain_ssh_label(user) => (Some(user.to_string()), host),
        Some(_) => return None,
        None => (None, destination.as_str()),
    };
    if host.starts_with('-') || !(plain_ssh_label(host) || ipv6_ssh_host(host)) {
        return None;
    }
    Some(SshDestination {
        host: host.to_string(),
        user,
        port,
    })
}

fn reusable_port(value: &str) -> Option<u16> {
    if !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse::<u16>().ok().filter(|port| *port != 0)
}

fn plain_ssh_label(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn ipv6_ssh_host(host: &str) -> bool {
    let address = match host.split_once('%') {
        Some((address, scope)) if plain_ssh_label(scope) => address,
        Some(_) => return false,
        None => host,
    };
    address.parse::<Ipv6Addr>().is_ok()
}

fn normalize_ssh_arguments(words: Vec<String>) -> Result<Vec<String>, String> {
    let mut options = Vec::new();
    let mut destination = None;
    let mut words = words.into_iter();
    while let Some(word) = words.next() {
        if word == "--" {
            if destination.is_some() {
                return Err("The SSH connection string has more than one destination.".into());
            }
            destination = words.next();
            if words.next().is_some() {
                return Err("The SSH connection string includes a remote command.".into());
            }
            break;
        }
        if let Some(option) = word.strip_prefix('-').filter(|value| !value.is_empty()) {
            if option.starts_with('-') {
                return Err("Use OpenSSH short options in the connection string.".into());
            }
            let mut separate_argument = false;
            for (index, name) in option.char_indices() {
                if SSH_OPTIONS_WITH_ARGUMENTS.contains(&name) {
                    separate_argument = index + name.len_utf8() == option.len();
                    break;
                }
            }
            options.push(word);
            if separate_argument {
                options.push(words.next().ok_or_else(|| {
                    "An SSH option in the connection string is missing its value.".to_string()
                })?);
            }
            continue;
        }
        if destination.replace(word).is_some() {
            return Err("The SSH connection string includes a remote command.".into());
        }
    }

    let destination = destination
        .filter(|destination| !destination.is_empty())
        .ok_or_else(|| "The SSH connection string does not include a destination.".to_string())?;
    options.push(destination);
    Ok(options)
}

#[cfg(all(feature = "tauri-app", not(target_os = "ios")))]
#[tauri::command]
pub async fn probe_remote_project(
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    connection_string: String,
) -> Result<RemoteDirectoryListing, String> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "probe_remote_project"));
    tauri::async_runtime::spawn_blocking(move || inspect_remote_directory(&connection_string, None))
        .await
        .map_err(|error| format!("Could not test the SSH connection: {error}"))?
}

#[cfg(all(feature = "tauri-app", target_os = "ios"))]
#[tauri::command]
pub async fn probe_remote_project(
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    connection_string: String,
    host_fingerprint: String,
) -> Result<RemoteDirectoryListing, &'static str> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "probe_remote_project"));
    embedded::setup::check(&connection_string, &host_fingerprint).await
}

#[cfg(target_os = "ios")]
#[cfg(feature = "tauri-app")]
#[tauri::command]
pub async fn ios_ssh_host(
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    connection_string: String,
) -> Result<embedded::setup::HostTrust, &'static str> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "ios_ssh_host"));
    embedded::setup::host(&connection_string).await
}

#[cfg(target_os = "ios")]
#[cfg(feature = "tauri-app")]
#[tauri::command]
pub async fn ios_ssh_public_key(
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
) -> Result<String, &'static str> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "ios_ssh_public_key"));
    embedded::setup::public_key().await
}

#[cfg(target_os = "ios")]
#[cfg(feature = "tauri-app")]
#[tauri::command]
pub async fn ios_ssh_setup(
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
) -> Result<Option<embedded::setup::Setup>, &'static str> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "ios_ssh_setup"));
    embedded::setup::read_setup()
}

#[cfg(feature = "tauri-app")]
#[tauri::command]
pub async fn list_remote_directories(
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    connection_string: String,
    working_directory: String,
) -> Result<RemoteDirectoryListing, String> {
    let _span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "list_remote_directories"));
    #[cfg(target_os = "ios")]
    {
        embedded::setup::list_directories(&connection_string, &working_directory)
            .await
            .map_err(str::to_owned)
    }
    #[cfg(not(target_os = "ios"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            inspect_remote_directory(&connection_string, Some(&working_directory))
        })
        .await
        .map_err(|error| format!("Could not read the remote directory: {error}"))?
    }
}

#[cfg(not(target_os = "ios"))]
pub(crate) fn inspect_remote_directory(
    connection_string: &str,
    working_directory: Option<&str>,
) -> Result<RemoteDirectoryListing, String> {
    let connection = SshConnection::parse(connection_string)?;
    let command = remote_directory_command(working_directory);
    let output = run_ssh_command(&connection, &command)?;
    parse_directory_listing(&connection.connection_string, &output.stdout)
}

#[cfg(not(target_os = "ios"))]
pub fn run_remote_command(connection_string: &str, remote_command: &str) -> Result<Output, String> {
    run_ssh_command(&SshConnection::parse(connection_string)?, remote_command)
}

#[cfg(not(target_os = "ios"))]
fn run_ssh_command(connection: &SshConnection, remote_command: &str) -> Result<Output, String> {
    let mut command = connection.command(remote_command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = crate::host_process::spawn(&mut command)
        .map_err(|error| format!("Could not start SSH: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "SSH did not expose an output stream.".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "SSH did not expose an error stream.".to_string())?;
    let (stdout_sender, stdout_receiver) = mpsc::channel();
    let (stderr_sender, stderr_receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = stdout_sender.send(read_bounded(stdout, SSH_OUTPUT_LIMIT_BYTES));
    });
    thread::spawn(move || {
        let _ = stderr_sender.send(read_bounded(stderr, SSH_OUTPUT_LIMIT_BYTES));
    });

    let deadline = Instant::now() + SSH_COMMAND_TIMEOUT;
    let status = loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| format!("Could not wait for SSH: {error}"))?
        {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("SSH connection timed out.".into());
        }
        thread::sleep(Duration::from_millis(50));
    };
    let (stdout, stdout_overflow) = receive_ssh_output(&stdout_receiver, deadline)?;
    let (stderr, stderr_overflow) = receive_ssh_output(&stderr_receiver, deadline)?;
    if stdout_overflow || stderr_overflow {
        return Err("The SSH response was too large.".into());
    }
    let output = Output {
        status,
        stdout,
        stderr,
    };

    if output.status.success() {
        Ok(output)
    } else {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if detail.is_empty() {
            format!("SSH exited with {}.", output.status)
        } else {
            format!("SSH connection failed. {}", single_line(&detail))
        })
    }
}

#[cfg(not(target_os = "ios"))]
fn receive_ssh_output(
    receiver: &mpsc::Receiver<std::io::Result<(Vec<u8>, bool)>>,
    deadline: Instant,
) -> Result<(Vec<u8>, bool), String> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .ok_or_else(|| "SSH connection timed out.".to_string())?;
    receiver
        .recv_timeout(remaining)
        .map_err(|error| match error {
            mpsc::RecvTimeoutError::Timeout => "SSH connection timed out.".to_string(),
            mpsc::RecvTimeoutError::Disconnected => "Could not read the SSH response.".to_string(),
        })?
        .map_err(|error| format!("Could not read the SSH response: {error}"))
}

#[cfg(any(not(target_os = "ios"), test))]
fn read_bounded(mut reader: impl Read, limit: usize) -> std::io::Result<(Vec<u8>, bool)> {
    let mut output = Vec::new();
    let mut overflow = false;
    let mut buffer = [0_u8; 8192];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            return Ok((output, overflow));
        }
        let remaining = limit.saturating_sub(output.len());
        output.extend_from_slice(&buffer[..read.min(remaining)]);
        overflow |= read > remaining;
    }
}

fn remote_directory_command(working_directory: Option<&str>) -> String {
    directory_command(working_directory, false)
}

#[cfg(any(target_os = "ios", all(feature = "tauri-app", test)))]
fn remote_home_directory_command() -> String {
    directory_command(None, true)
}

fn directory_command(working_directory: Option<&str>, start_in_home: bool) -> String {
    let inspect = r#"printf '\nTAU_REMOTE_DIRECTORY\000%s\000%s\000' "$(hostname)" "$(pwd -P)" && find -L . ! -name . -prune -type d -print0 && printf 'TAU_REMOTE_END_DIRECTORY\000'"#;
    let script = match working_directory {
        Some(_) => format!("cd \"$1\" && {inspect}"),
        None if start_in_home => format!("cd \"${{HOME:?}}\" && {inspect}"),
        None => inspect.to_string(),
    };
    let mut command = format!("exec /bin/sh -c {} tau", shell_words::quote(&script));
    if let Some(path) = working_directory {
        command.push(' ');
        command.push_str(&shell_words::quote(path));
    }
    command
}

struct DirectoryListingLimits {
    entries: usize,
    expanded_bytes: usize,
}

#[derive(Debug, PartialEq, Eq)]
enum DirectoryListingError {
    NotReported,
    Incomplete,
    TooLarge,
}

#[cfg(any(not(target_os = "ios"), test))]
fn parse_directory_listing(
    connection_string: &str,
    output: &[u8],
) -> Result<RemoteDirectoryListing, String> {
    parse_directory_listing_with_limits(connection_string, output, None).map_err(|error| {
        match error {
            DirectoryListingError::NotReported => {
                "SSH connected, but the remote directory was not reported."
            }
            DirectoryListingError::Incomplete => {
                "SSH connected, but the remote directory list was incomplete."
            }
            DirectoryListingError::TooLarge => "The remote directory listing is too large.",
        }
        .into()
    })
}

fn parse_directory_listing_with_limits(
    connection_string: &str,
    output: &[u8],
    limits: Option<DirectoryListingLimits>,
) -> Result<RemoteDirectoryListing, DirectoryListingError> {
    use DirectoryListingError::{Incomplete, NotReported, TooLarge};

    let mut fields = output.split(|byte| *byte == 0);
    fields
        .find(|field| field.ends_with(DIRECTORY_MARKER))
        .ok_or(NotReported)?;
    let host = fields
        .next()
        .filter(|value| !value.is_empty())
        .unwrap_or(b"Remote");
    let working_directory = fields
        .next()
        .filter(|value| !value.is_empty())
        .ok_or(NotReported)?;
    if limits.as_ref().is_some_and(|limits| {
        host.len() + working_directory.len() + connection_string.len() > limits.expanded_bytes
    }) {
        return Err(TooLarge);
    }
    let host = String::from_utf8_lossy(host);
    let working_directory = String::from_utf8_lossy(working_directory);
    let prefix = if working_directory == "/" {
        ""
    } else {
        &working_directory
    };
    let end = fields
        .clone()
        .position(|field| field == DIRECTORY_END_MARKER)
        .ok_or(Incomplete)?;
    let mut directories = Vec::new();
    let mut expanded_bytes = connection_string.len() + host.len() + working_directory.len();
    if limits
        .as_ref()
        .is_some_and(|limits| expanded_bytes > limits.expanded_bytes)
    {
        return Err(TooLarge);
    }
    let path_prefix_bytes = prefix.len() + 1;
    for field in fields.take(end) {
        let name = field.strip_prefix(b"./").unwrap_or(field);
        if name.is_empty() {
            continue;
        }
        if let Some(limits) = &limits {
            if directories.len() >= limits.entries
                || expanded_bytes + path_prefix_bytes + 2 * name.len() > limits.expanded_bytes
            {
                return Err(TooLarge);
            }
        }
        let name = String::from_utf8_lossy(name);
        if let Some(limits) = &limits {
            // Lossy UTF-8 decoding can expand names, which occur in both fields.
            expanded_bytes += path_prefix_bytes + 2 * name.len();
            if expanded_bytes > limits.expanded_bytes {
                return Err(TooLarge);
            }
        }
        directories.push(RemoteDirectoryEntry {
            path: format!("{prefix}/{name}"),
            name: name.into_owned(),
        });
    }
    directories.sort_by_cached_key(|directory| directory.name.to_lowercase());

    Ok(RemoteDirectoryListing {
        connection_string: connection_string.into(),
        working_directory: working_directory.into_owned(),
        host: host.into_owned(),
        directories,
    })
}

pub fn remote_pi_command(
    working_directory: &str,
    session_path: Option<&str>,
    nonce: &str,
) -> String {
    remote_login_shell_command(&crate::pi_helper::remote_bootstrap(
        working_directory,
        session_path,
        nonce,
    ))
}

pub fn remote_login_shell_command(command: &str) -> String {
    format!(
        "exec /bin/sh -c {} tau {}",
        shell_words::quote(REMOTE_SHELL_LAUNCHER),
        shell_words::quote(command),
    )
}

/// csh interprets neither multiline arguments nor history markers safely.
#[cfg(any(feature = "tauri-app", test))]
pub(crate) fn remote_posix_login_command(script: &str, args: &[&str]) -> String {
    let mut command = format!("exec /bin/sh -c {} tau", shell_words::quote(script));
    for arg in args {
        command.push(' ');
        command.push_str(&shell_words::quote(arg));
    }
    let encoded = command
        .bytes()
        .map(|byte| format!("\\0{byte:03o}"))
        .collect::<String>();
    let decoder = format!("exec /bin/sh -c \"$(printf '%b' '{encoded}')\"");
    remote_login_shell_command(&format!("exec /bin/sh -c {}", shell_words::quote(&decoder)))
}

#[cfg(not(target_os = "ios"))]
fn single_line(value: &str) -> String {
    value
        .replace(['\r', '\n', '\t'], " ")
        .chars()
        .take(2_048)
        .collect()
}

fn resolve_ssh_binary() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("TAU_SSH_PATH").map(PathBuf::from) {
        if path.is_file() {
            return Ok(path);
        }
    }
    if let Some(path) = env::var_os("PATH").and_then(|path| {
        env::split_paths(&path)
            .map(|directory| directory.join("ssh"))
            .find(|path| {
                let Ok(metadata) = path.metadata() else {
                    return false;
                };
                #[cfg(unix)]
                if metadata.permissions().mode() & 0o111 == 0 {
                    return false;
                }
                metadata.is_file()
            })
    }) {
        return Ok(path);
    }
    [
        "/usr/bin/ssh",
        "/usr/local/bin/ssh",
        "/opt/homebrew/bin/ssh",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|path| path.is_file())
    .ok_or_else(|| "Could not find ssh. Install OpenSSH or set TAU_SSH_PATH.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unavailable_ssh_rejects_aliases_and_explicit_executables() {
        let directory = tempfile::tempdir().unwrap();
        let executable = directory.path().join("ssh");
        std::fs::write(&executable, "").unwrap();
        let connection = format!(
            "{} work-box",
            shell_words::quote(executable.to_str().unwrap())
        );

        for input in ["work-box", "ssh work-box", &connection] {
            let error = SshConnection::parse_with_process_support(input, false)
                .err()
                .expect("SSH must be unavailable even with an explicit executable");
            assert!(error.contains("not supported"));
        }

        let desktop = SshConnection::parse_with_process_support(&connection, true).unwrap();
        assert_eq!(desktop.command("pwd").get_program(), executable);
    }

    #[test]
    fn drains_oversized_ssh_output_without_storing_it_all() {
        let (output, overflow) = read_bounded(&b"0123456789"[..], 4).expect("bounded output");
        assert_eq!(output, b"0123");
        assert!(overflow);
    }

    #[test]
    fn reusable_destinations_keep_alias_user_and_explicit_port() {
        let alias = SshDestination {
            host: "Build_Box.internal".into(),
            user: None,
            port: None,
        };
        assert_eq!(
            reusable_destination(" ssh 'Build_Box.internal' "),
            Some(alias.clone())
        );
        assert_eq!(
            reusable_destination("Build_Box.internal"),
            Some(alias.clone())
        );
        let account = SshDestination {
            user: Some("dev.ops".into()),
            ..alias
        };
        assert_eq!(
            reusable_destination("dev.ops@Build_Box.internal"),
            Some(account.clone())
        );
        let explicit = SshDestination {
            port: Some(22),
            ..account.clone()
        };
        assert_ne!(explicit, account);
        for input in [
            "ssh -p 22 dev.ops@Build_Box.internal",
            "ssh -p22 dev.ops@Build_Box.internal",
            "ssh dev.ops@Build_Box.internal -p22",
            "dev.ops@Build_Box.internal -p 0022",
        ] {
            assert_eq!(
                reusable_destination(input),
                Some(explicit.clone()),
                "{input}"
            );
        }
        assert_eq!(reusable_destination("ssh ssh").unwrap().host, "ssh");
        assert_eq!(
            reusable_destination("ssh -p65535 root@2001:db8::1"),
            Some(SshDestination {
                host: "2001:db8::1".into(),
                user: Some("root".into()),
                port: Some(65535),
            }),
        );
        assert_eq!(
            reusable_destination("fe80::1%en0").unwrap().host,
            "fe80::1%en0"
        );
    }

    #[test]
    fn reusable_destinations_skip_advanced_and_ambiguous_inputs() {
        for input in [
            "",
            "ssh",
            "ssh 'host",
            "ssh host uptime",
            "ssh host another-host",
            "/usr/bin/ssh host",
            "./ssh host",
            "ssh -i key host",
            "ssh -J jump host",
            "ssh -o Port=22 host",
            "ssh -l dev host",
            "ssh -v host",
            "ssh -vp22 host",
            "ssh -- host",
            "ssh -- -host",
            "ssh -p host",
            "ssh host -p",
            "ssh host -p0",
            "ssh host -p65536",
            "ssh host -p=22",
            "ssh host -p+22",
            "ssh -p22 host -p23",
            "ssh://dev@host:22",
            "host:22",
            "[2001:db8::1]",
            "dev@-host",
            "dev@@host",
            "@host",
            "dev@",
            "'host name'",
            "'$(hostname)'",
            "'dev;other'@host",
        ] {
            assert_eq!(reusable_destination(input), None, "{input}");
        }
    }

    #[test]
    fn parses_full_and_destination_only_connections() {
        let full = SshConnection::parse("ssh user@example -p 1234").expect("full command");
        assert_eq!(full.arguments, ["-p", "1234", "user@example"]);
        let conventional =
            SshConnection::parse("ssh -p 1234 user@example").expect("conventional command");
        assert_eq!(conventional.arguments, full.arguments);
        let clustered =
            SshConnection::parse("ssh -vp 1234 user@example").expect("clustered options");
        assert_eq!(clustered.arguments, ["-vp", "1234", "user@example"]);

        let destination = SshConnection::parse("user@example").expect("destination");
        assert_eq!(destination.arguments, ["user@example"]);

        for connection in [
            "ssh -i/tmp/id_ed25519 user@example",
            "ssh -F/tmp/ssh_config user@example",
            "ssh -Jjump-host user@example",
            "ssh -vi/tmp/identity-with-fnst user@example",
        ] {
            let parsed = SshConnection::parse(connection).expect("attached option value");
            assert_eq!(parsed.arguments.last().unwrap(), "user@example");
        }

        {
            let error = SshConnection::parse("ssh build-box uptime")
                .err()
                .expect("remote command rejection");
            assert!(error.contains("remote command"));
        }

        {
            let connection = SshConnection::parse(
                "ssh -o ServerAliveInterval=0 -o ServerAliveCountMax=9 -S /tmp/shared.sock -J jump -p 2222 user@example",
            )
            .expect("remote Pi connection");
            let arguments = connection
                .pi_command("remote-pi")
                .get_args()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect::<Vec<_>>();

            assert_eq!(
                &arguments[..4],
                [
                    "-o",
                    "ServerAliveInterval=15",
                    "-o",
                    "ServerAliveCountMax=3",
                ]
            );
            let supplied_socket = arguments
                .windows(2)
                .position(|pair| pair == ["-S", "/tmp/shared.sock"])
                .expect("supplied control socket");
            let disabled_socket = arguments
                .windows(2)
                .position(|pair| pair == ["-S", "none"])
                .expect("disabled control socket");
            assert!(disabled_socket > supplied_socket);
            assert_eq!(arguments.last().map(String::as_str), Some("remote-pi"));
            assert_eq!(
                arguments.get(arguments.len() - 2).map(String::as_str),
                Some("user@example")
            );
            assert!(arguments.windows(2).any(|pair| pair == ["-J", "jump"]));
            assert!(arguments.windows(2).any(|pair| pair == ["-p", "2222"]));

            let connection =
                SshConnection::parse("ssh -p 2222 user@example").expect("short-lived connection");
            let arguments = connection
                .command("true")
                .get_args()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect::<Vec<_>>();

            assert!(!arguments
                .iter()
                .any(|argument| argument == "ServerAliveInterval=15"));
            assert!(!arguments
                .iter()
                .any(|argument| argument == "ServerAliveCountMax=3"));
            assert!(!arguments.windows(2).any(|pair| pair == ["-S", "none"]));
            assert_eq!(&arguments[..2], ["-p", "2222"]);
        }
    }

    #[test]
    fn trust_connection_disables_effective_agent_and_x11_forwarding() {
        if !Path::new("/usr/bin/ssh").is_file() {
            return;
        }
        for flags in ["-A -X", "-AY", "-AXY"] {
            let connection =
                SshConnection::parse(&format!("/usr/bin/ssh -F none {flags} dev@example")).unwrap();
            for (command, enabled) in [
                (connection.pi_command("true"), "yes"),
                (connection.trust_command("true"), "no"),
            ] {
                let config = SshConnection::trust_config_command(&command)
                    .output()
                    .unwrap();
                assert!(config.status.success());
                let config = String::from_utf8(config.stdout).unwrap();
                for option in ["forwardagent", "forwardx11"] {
                    assert!(config
                        .lines()
                        .any(|line| line == format!("{option} {enabled}")));
                }
            }
        }
    }

    #[test]
    fn quotes_remote_paths_and_sessions() {
        let command = remote_pi_command(
            "/home/timur/Project files",
            Some("/home/timur/.pi/session's.jsonl"),
            "",
        );
        assert!(command.contains("/bin/sh -c"));
        assert!(!command.contains('\n'));

        {
            let command = remote_directory_command(Some("/home/timur/Project files"));
            assert!(command.contains("/bin/sh -c"));
            assert!(command.contains("Project files"));
            assert!(command.contains("TAU_REMOTE_DIRECTORY"));
            assert!(command.contains("TAU_REMOTE_END_DIRECTORY"));
        }
    }

    #[test]
    fn supports_csh_remote_login_environments() {
        let shell = Path::new("/bin/csh");
        if !shell.is_file() {
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let output = Command::new(shell)
            .env_clear()
            .env("HOME", home.path())
            .env("PATH", "/usr/bin:/bin")
            .args([
                "-c",
                &remote_login_shell_command("printf tau-remote-shell-ok"),
            ])
            .env("SHELL", shell)
            .output()
            .expect("csh remote shell fixture");
        assert!(output.status.success());
        assert_eq!(output.stdout, b"tau-remote-shell-ok");

        {
            let shell = Path::new("/bin/csh");
            if !shell.is_file() {
                return;
            }
            let directory = tempfile::tempdir().expect("remote directory fixture");
            std::fs::create_dir(directory.path().join("Alpha Project")).expect("remote child");
            let output = Command::new(shell)
                .env_clear()
                .env("HOME", home.path())
                .env("PATH", "/usr/bin:/bin")
                .env("SHELL", shell)
                .args([
                    "-c",
                    &remote_directory_command(Some(
                        directory.path().to_str().expect("UTF-8 fixture path"),
                    )),
                ])
                .output()
                .expect("csh remote directory fixture");
            assert!(output.status.success());
            let listing = parse_directory_listing("ssh build-box", &output.stdout)
                .expect("remote directory listing");
            assert_eq!(listing.directories.len(), 1);
            assert_eq!(listing.directories[0].name, "Alpha Project");
        }
    }

    #[test]
    fn parses_directory_listings_after_login_output() {
        let listing = parse_directory_listing(
            "ssh build-box",
            b"Welcome\nTAU_REMOTE_DIRECTORY\0build-box\0/home/timur\0./beta\0./Alpha Project\0TAU_REMOTE_END_DIRECTORY\0logout banner",
        )
        .expect("directory listing");
        assert_eq!(listing.host, "build-box");
        assert_eq!(listing.working_directory, "/home/timur");
        assert_eq!(listing.directories[0].name, "Alpha Project");
        assert_eq!(listing.directories[0].path, "/home/timur/Alpha Project");
        assert_eq!(listing.directories[1].name, "beta");
    }
}
