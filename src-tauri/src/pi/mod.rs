#[cfg(any(desktop, not(feature = "tauri-app")))]
pub(crate) mod agent_settings;
#[cfg(any(target_os = "ios", all(feature = "tauri-app", test)))]
mod embedded;
mod environment;
mod host;
mod ownership;
mod process;
pub(crate) mod project_trust;
#[cfg(feature = "tauri-app")]
mod tauri_commands;
mod transport;
#[cfg(feature = "tauri-app")]
pub use tauri_commands::*;
#[cfg(not(feature = "tauri-app"))]
mod runtime_host;
#[cfg(not(feature = "tauri-app"))]
pub(crate) use runtime_host::RuntimeHost;

#[cfg(not(target_os = "ios"))]
use crate::ssh::{remote_pi_command, SshConnection};
use environment::{
    configure_child_path, configure_session_arguments, resolve_node_binary, validate_runtime_id,
    validate_start_paths,
};
#[cfg(not(target_os = "ios"))]
use ownership::stop_runtime_process;
use ownership::{claim_pi_frontend_inner, spawn_command, validate_owner_id, PiOwnership};
use serde_json::Value;
#[cfg(not(dev))]
use std::path::PathBuf;
#[cfg(not(target_os = "ios"))]
use std::sync::atomic::Ordering;
use std::{process::Command, sync::Arc};
#[cfg(not(target_os = "ios"))]
use transport::{emit_pi_event, PiEvent};

pub(crate) use environment::login_shell_pi_agent_dir;
pub use environment::resolve_pi_binary;
pub use ownership::PiState;

#[cfg(all(test, feature = "tauri-app"))]
use {environment::*, ownership::*, process::*, transport::*};
#[cfg(all(test, feature = "tauri-app"))]
mod tests;

pub(crate) fn require_local_pi() -> Result<(), String> {
    if !crate::host_process::SUPPORTED {
        return Err("Local Pi projects are not supported on this device.".into());
    }
    Ok(())
}

fn start_pi_with<H: host::Host>(
    app: H,
    state: &PiState,
    owner_id: String,
    runtime_id: String,
    project_path: String,
    session_path: Option<String>,
) -> Result<u64, String> {
    require_local_pi()?;
    validate_runtime_id(&runtime_id)?;
    validate_start_paths(&project_path, session_path.as_deref())?;
    #[cfg(all(unix, not(feature = "tauri-app")))]
    if let Some(candidate) = crate::Candidate::current() {
        let mut command = candidate.pi_command()?;
        let helper = crate::pi_helper::provision(crate::profile::current()?.data_dir())?;
        command
            .args(["--mode", "rpc", "--extension"])
            .arg(helper)
            .current_dir(&project_path);
        configure_session_arguments(
            &mut command,
            Some(&crate::storage::default_session_dir(&project_path)?),
            session_path.as_deref(),
        );
        let trust =
            project_trust::TrustLaunch::local(&mut command, candidate.entry(), project_path);
        return spawn_command(app, state, owner_id, runtime_id, command, Some(trust));
    }
    let resolved_pi_path = resolve_pi_binary();
    app.observe(host::Observation::Process {
        event: "pi.process.resolved",
        runtime_id: &runtime_id,
        generation: None,
        attributes: &[(
            "tau.process.resolution",
            host::DiagnosticValue::String(if resolved_pi_path.is_some() {
                "found"
            } else {
                "not_found"
            }),
        )],
    });
    let pi_path = resolved_pi_path
        .ok_or_else(|| "Could not find pi. Install it or set TAU_PI_PATH.".to_string())?;
    let node_path = resolve_node_binary();
    let mut executable_paths = vec![pi_path.as_path()];
    if let Some(path) = node_path.as_deref() {
        executable_paths.push(path);
    }
    let mut command = Command::new(&pi_path);
    // A terminal launching regular Tau may itself belong to a GPUI session.
    command
        .env_remove("TAU_GPUI_RUNTIME")
        .env_remove("TAU_GPUI_NATIVE_PARENT");
    configure_child_path(&mut command, &executable_paths)?;
    let helper_path = crate::pi_helper::provision(crate::profile::current()?.data_dir())?;
    command
        .args(["--mode", "rpc", "--extension"])
        .arg(helper_path)
        .current_dir(&project_path);
    #[cfg(dev)]
    let session_dir = Some(crate::storage::default_session_dir(&project_path)?);
    #[cfg(not(dev))]
    let session_dir: Option<PathBuf> = None;
    configure_session_arguments(
        &mut command,
        session_dir.as_deref(),
        session_path.as_deref(),
    );
    let trust = project_trust::TrustLaunch::local(&mut command, &pi_path, project_path);
    spawn_command(app, state, owner_id, runtime_id, command, Some(trust))
}
#[cfg(not(target_os = "ios"))]
fn prepare_remote_pi(
    manager: &std::sync::Mutex<ownership::PiManager>,
    owner_id: &str,
    connection_string: String,
    working_directory: String,
    session_path: Option<String>,
) -> Result<(Command, project_trust::TrustLaunch), String> {
    let connection = SshConnection::parse(&connection_string)?;
    let mut trust = project_trust::TrustLaunch::remote(connection_string, working_directory);
    let command = connection.pi_command(&remote_pi_command(
        trust.folder(),
        session_path.as_deref(),
        trust.nonce(),
    ));
    manager
        .lock()
        .map_err(|_| "Pi process state is unavailable.".to_string())?
        .require_owner(owner_id)?;
    trust.capture_ssh_config(&command);
    Ok((command, trust))
}

#[cfg(not(target_os = "ios"))]
fn send_pi_with<H: host::Host>(
    app: &H,
    inner: &std::sync::Mutex<ownership::PiManager>,
    owner_id: &str,
    runtime_id: &str,
    generation: u64,
    request: Value,
) -> Result<(), String> {
    let result = (|| {
        let (process, acknowledgement) =
            ownership::queue_pi_request(inner, owner_id, runtime_id, generation, request)?;
        process::wait_for_pi_write(&process, acknowledgement, process::PI_WRITE_TIMEOUT)
    })();
    if result.is_err() {
        let failed_generation = inner.lock().ok().and_then(|manager| {
            manager.require_owner(owner_id).ok()?;
            manager.processes.get(runtime_id).and_then(|process| {
                (matches!(process.handle, process::RuntimeHandle::Child(_))
                    && process.owner_id == owner_id
                    && process.generation == generation
                    && !process.usable.load(Ordering::Acquire))
                .then_some(process.generation)
            })
        });
        if let Some(generation) = failed_generation {
            emit_pi_event(
                app,
                PiEvent {
                    runtime_id,
                    generation,
                    kind: "exited",
                    line: None,
                    message: None,
                    code: Some(1),
                },
            );
        }
    }
    result
}

#[cfg(not(target_os = "ios"))]
fn stop_pi_with(state: &PiState, owner_id: &str, runtime_id: &str) -> Result<Option<u64>, String> {
    let mut manager = state
        .inner
        .lock()
        .map_err(|_| "Pi process state is unavailable.".to_string())?;
    manager.require_owner(owner_id)?;
    let generation = manager
        .processes
        .get(runtime_id)
        .filter(|process| process.owner_id == owner_id)
        .map(|process| process.generation);
    stop_runtime_process(&mut manager, runtime_id)?;
    Ok(generation)
}
