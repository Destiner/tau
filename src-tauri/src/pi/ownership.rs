use super::process::{
    queue_pi_line, spawn_child, stop_all_processes, stop_process, stop_processes, wait_for_child,
    PiProcess, RuntimeHandle,
};
#[cfg(test)]
use super::process::{wait_for_pi_write, PI_WRITE_TIMEOUT};
use super::transport::{
    emit_pi_event, io_error_kind_category, line_drop_reason, pi_exit_message, spawn_stderr_reader,
    PiEvent, StderrTail, MAX_RPC_LINE_BYTES, STDERR_TAIL_LINES,
};
use crate::telemetry::Telemetry;
use opentelemetry::Value as TelemetryValue;
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    io::{BufRead, BufReader},
    process::{Child, Command},
    sync::{atomic::AtomicBool, Arc, Mutex},
    thread,
};
use tauri::{AppHandle, Manager, Runtime};

#[derive(Default)]
pub struct PiState {
    pub(super) inner: Arc<Mutex<PiManager>>,
}

impl PiState {
    pub fn shutdown(&self) {
        let processes = self
            .inner
            .lock()
            .map(|mut manager| {
                manager.ownership = PiOwnership::ShuttingDown;
                #[cfg(any(target_os = "ios", test))]
                manager.opening.clear();
                manager
                    .processes
                    .drain()
                    .map(|(_, process)| process)
                    .collect()
            })
            .unwrap_or_default();
        stop_all_processes(processes);
    }
}

impl Drop for PiState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Default)]
pub(super) struct PiManager {
    pub(super) ownership_revision: u64,
    pub(super) ownership: PiOwnership,
    pub(super) generation: u64,
    pub(super) processes: HashMap<String, PiProcess>,
    #[cfg(any(target_os = "ios", test))]
    pub(super) opening: HashMap<String, super::embedded::PendingOpen>,
}

#[derive(Default)]
pub(super) enum PiOwnership {
    #[default]
    Unclaimed,
    Claiming {
        owner_id: String,
        expected_revision: u64,
    },
    Active {
        owner_id: String,
    },
    ShuttingDown,
}

impl PiManager {
    pub(super) fn require_owner(&self, owner_id: &str) -> Result<(), String> {
        match &self.ownership {
            PiOwnership::Active {
                owner_id: active_owner,
            } if active_owner == owner_id => Ok(()),
            PiOwnership::ShuttingDown => Err("Tau is shutting down.".into()),
            _ => Err(
                "This Tau window no longer owns the Pi runtime. Reload Tau and try again.".into(),
            ),
        }
    }
}
pub(super) struct PiReaderContext<R: Runtime> {
    pub(super) app: AppHandle<R>,
    pub(super) manager: Arc<Mutex<PiManager>>,
    pub(super) child: Arc<Mutex<Child>>,
    pub(super) runtime_id: String,
    pub(super) generation: u64,
}

#[derive(Debug)]
pub(super) struct StoppedRuntime {
    pub(super) runtime_id: String,
    pub(super) generation: u64,
}

#[derive(Debug)]
pub(super) struct ClaimOutcome {
    pub(super) stopped: Vec<StoppedRuntime>,
    pub(super) replacement: bool,
}

#[derive(Debug)]
pub(super) struct ClaimFailure {
    pub(super) kind: &'static str,
    pub(super) message: String,
    pub(super) stopped: Vec<StoppedRuntime>,
}
pub(super) fn claim_pi_frontend_inner(
    inner: &Arc<Mutex<PiManager>>,
    owner_id: String,
    expected_revision: u64,
) -> Result<ClaimOutcome, ClaimFailure> {
    let mut manager = inner.lock().map_err(|_| ClaimFailure {
        kind: "retryable",
        message: "Pi process state is unavailable.".into(),
        stopped: Vec::new(),
    })?;
    let replacement;
    match &manager.ownership {
        PiOwnership::Active {
            owner_id: active_owner,
        } if active_owner == &owner_id => {
            return Ok(ClaimOutcome {
                stopped: Vec::new(),
                replacement: false,
            });
        }
        PiOwnership::Claiming {
            owner_id: claiming_owner,
            expected_revision: claiming_revision,
        } if claiming_owner == &owner_id && *claiming_revision == expected_revision => {
            replacement = true;
        }
        PiOwnership::ShuttingDown => {
            return Err(ClaimFailure {
                kind: "retryable",
                message: "Tau is shutting down.".into(),
                stopped: Vec::new(),
            });
        }
        _ => {
            if expected_revision != manager.ownership_revision {
                return Err(ClaimFailure {
                    kind: "conflict",
                    message:
                        "Another Tau window already owns the Pi runtime. Reload Tau and try again."
                            .into(),
                    stopped: Vec::new(),
                });
            }
            replacement = !matches!(manager.ownership, PiOwnership::Unclaimed);
            manager.ownership_revision =
                manager
                    .ownership_revision
                    .checked_add(1)
                    .ok_or_else(|| ClaimFailure {
                        kind: "retryable",
                        message: "Tau could not advance Pi ownership. Restart Tau.".into(),
                        stopped: Vec::new(),
                    })?;
            manager.ownership = PiOwnership::Claiming {
                owner_id: owner_id.clone(),
                expected_revision,
            };
        }
    }

    let stopped =
        stop_stale_processes(&mut manager).map_err(|(message, stopped)| ClaimFailure {
            kind: "retryable",
            message,
            stopped,
        })?;
    manager.ownership = PiOwnership::Active { owner_id };
    Ok(ClaimOutcome {
        stopped,
        replacement,
    })
}

pub(super) fn validate_owner_id(owner_id: &str) -> Result<(), String> {
    if owner_id.is_empty() || owner_id.len() > 128 {
        return Err("Tau supplied an invalid frontend owner id.".into());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn spawn_command<R: Runtime>(
    app: AppHandle<R>,
    state: &PiState,
    telemetry: &Telemetry,
    span_context: Option<&opentelemetry::trace::SpanContext>,
    owner_id: String,
    runtime_id: String,
    mut command: Command,
    trust: Option<super::project_trust::TrustLaunch>,
) -> Result<u64, String> {
    let mut manager = state
        .inner
        .lock()
        .map_err(|_| "Pi process state is unavailable.".to_string())?;
    manager.require_owner(&owner_id)?;
    let replaced_generation = manager.processes.get(&runtime_id).map(|p| p.generation);
    stop_runtime_process(&mut manager, &runtime_id)?;
    if let Some(generation) = replaced_generation {
        telemetry.record_process_lifecycle(
            "pi.process.stopped",
            &runtime_id,
            Some(generation),
            span_context,
            &[(
                "tau.process.stop_reason",
                TelemetryValue::String("replaced".into()),
            )],
        );
        telemetry.record_pi_process_exit(true);
    }
    manager.generation = manager.generation.wrapping_add(1).max(1);
    let generation = manager.generation;

    let (child, writer, stdout, stderr) = spawn_child(&mut command)?;
    let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_LINES)));

    manager.processes.insert(
        runtime_id.clone(),
        PiProcess {
            owner_id,
            generation,
            handle: RuntimeHandle::Child(Arc::clone(&child)),
            writer,
            usable: Arc::new(AtomicBool::new(true)),
            trust,
        },
    );

    let reader_context = PiReaderContext {
        app: app.clone(),
        manager: Arc::clone(&state.inner),
        child,
        runtime_id: runtime_id.clone(),
        generation,
    };
    let stderr_reader = spawn_stderr_reader(
        app.clone(),
        runtime_id.clone(),
        generation,
        stderr,
        Arc::clone(&stderr_tail),
    );
    spawn_stdout_reader(reader_context, stdout, stderr_tail, stderr_reader);
    telemetry.record_process_lifecycle(
        "pi.process.started",
        &runtime_id,
        Some(generation),
        span_context,
        &[],
    );
    telemetry.record_pi_process_start();
    emit_pi_event(
        &app,
        PiEvent {
            runtime_id: &runtime_id,
            generation,
            kind: "started",
            line: None,
            message: None,
            code: None,
        },
    );
    Ok(generation)
}

pub(super) fn stop_runtime_process(
    manager: &mut PiManager,
    runtime_id: &str,
) -> Result<(), String> {
    #[cfg(any(target_os = "ios", test))]
    manager.opening.remove(runtime_id);
    let Some(process) = manager.processes.remove(runtime_id) else {
        return Ok(());
    };
    if let Err(error) = stop_process(&process) {
        manager.processes.insert(runtime_id.to_string(), process);
        return Err(error);
    }
    Ok(())
}

pub(super) fn stop_stale_processes(
    manager: &mut PiManager,
) -> Result<Vec<StoppedRuntime>, (String, Vec<StoppedRuntime>)> {
    #[cfg(any(target_os = "ios", test))]
    manager.opening.clear();
    let runtimes = manager
        .processes
        .iter()
        .map(|(id, process)| (id.clone(), process.clone()))
        .collect::<Vec<_>>();
    let processes = runtimes
        .iter()
        .map(|(_, process)| process)
        .collect::<Vec<_>>();
    let results = stop_processes(&processes);
    let mut first_error = None;
    let mut stopped = Vec::new();
    for ((runtime_id, process), result) in runtimes.into_iter().zip(results) {
        match result {
            Ok(()) => {
                manager.processes.remove(&runtime_id);
                stopped.push(StoppedRuntime {
                    runtime_id,
                    generation: process.generation,
                });
            }
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    match first_error {
        Some(error) => Err((error, stopped)),
        None => Ok(stopped),
    }
}
pub(super) fn spawn_stdout_reader<R: Runtime>(
    context: PiReaderContext<R>,
    stdout: impl std::io::Read + Send + 'static,
    stderr_tail: StderrTail,
    stderr_reader: thread::JoinHandle<()>,
) {
    thread::spawn(move || {
        let PiReaderContext {
            app,
            manager,
            child,
            runtime_id,
            generation,
        } = context;
        let mut reader = BufReader::new(stdout);
        let mut bytes = Vec::new();
        loop {
            bytes.clear();
            match reader.read_until(b'\n', &mut bytes) {
                Ok(0) => break,
                Ok(_) => {
                    if bytes.last() == Some(&b'\n') {
                        bytes.pop();
                    }
                    if bytes.last() == Some(&b'\r') {
                        bytes.pop();
                    }
                    if bytes.is_empty() {
                        continue;
                    }
                    if let Some(frame) = bytes.strip_prefix(super::project_trust::PRIVATE_FRAME) {
                        if let Ok(mut current) = manager.lock() {
                            if let Some(trust) = current
                                .processes
                                .get_mut(&runtime_id)
                                .filter(|process| process.generation == generation)
                                .and_then(|process| process.trust.as_mut())
                            {
                                trust.observe(frame);
                            }
                        }
                        continue;
                    }
                    if let Some(reason) = line_drop_reason(&bytes) {
                        app.state::<Telemetry>().record_reader_event(
                            "pi.reader.line_dropped",
                            &runtime_id,
                            Some(generation),
                            &[(
                                "tau.reader.drop_reason",
                                TelemetryValue::String(reason.into()),
                            )],
                        );
                        continue;
                    }
                    let line = String::from_utf8_lossy(&bytes);
                    emit_pi_event(
                        &app,
                        PiEvent {
                            runtime_id: &runtime_id,
                            generation,
                            kind: "rpc",
                            line: Some(&line),
                            message: None,
                            code: None,
                        },
                    );
                }
                Err(error) => {
                    let message = error.to_string();
                    let telemetry = app.state::<Telemetry>();
                    telemetry.record_reader_event(
                        "pi.reader.failed",
                        &runtime_id,
                        Some(generation),
                        &[(
                            "tau.reader.error_kind",
                            TelemetryValue::String(io_error_kind_category(error.kind()).into()),
                        )],
                    );
                    telemetry.force_flush_logs();
                    emit_pi_event(
                        &app,
                        PiEvent {
                            runtime_id: &runtime_id,
                            generation,
                            kind: "error",
                            line: None,
                            message: Some(&message),
                            code: None,
                        },
                    );
                    break;
                }
            }
        }

        let status = wait_for_child(&child);
        // Descendants may inherit stderr after Pi exits. The tail is
        // best-effort, so they must not delay process cleanup or failure UI.
        drop(stderr_reader);
        let code = status.as_ref().and_then(|status| status.code());
        let succeeded = status.as_ref().is_some_and(|status| status.success());
        let stderr = stderr_tail
            .lock()
            .map(|tail| tail.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default();
        let message = (!succeeded).then(|| pi_exit_message(code, &stderr));
        finish_runtime(
            &app,
            &manager,
            &runtime_id,
            generation,
            code,
            message.as_deref(),
        );
    });
}

pub(super) fn finish_runtime<R: Runtime>(
    app: &AppHandle<R>,
    manager: &Mutex<PiManager>,
    runtime_id: &str,
    generation: u64,
    code: Option<i32>,
    message: Option<&str>,
) {
    {
        let Ok(mut current) = manager.lock() else {
            return;
        };
        if !current
            .processes
            .get(runtime_id)
            .is_some_and(|process| process.generation == generation)
        {
            return;
        }
        if let Some(process) = current.processes.remove(runtime_id) {
            process.close_stdin();
            #[cfg(any(target_os = "ios", test))]
            if let RuntimeHandle::Embedded(handle) = &process.handle {
                if handle.stopping.load(std::sync::atomic::Ordering::Acquire) {
                    return;
                }
            }
        }
        emit_pi_event(
            app,
            PiEvent {
                runtime_id,
                generation,
                kind: "exited",
                line: None,
                message,
                code,
            },
        );
    }
    let exit_attributes: Vec<(&'static str, TelemetryValue)> = code
        .map(|code| vec![("tau.process.exit_code", TelemetryValue::I64(code as i64))])
        .unwrap_or_default();
    let telemetry = app.state::<Telemetry>();
    telemetry.record_process_lifecycle(
        "pi.process.exited",
        runtime_id,
        Some(generation),
        None,
        &exit_attributes,
    );
    telemetry.record_pi_process_exit(false);
    telemetry.force_flush_logs();
}

#[cfg(test)]
pub(super) fn send_pi_to_state(
    state: &PiState,
    owner_id: &str,
    runtime_id: String,
    generation: u64,
    request: Value,
) -> Result<(), String> {
    let (process, acknowledgement) =
        queue_pi_request(&state.inner, owner_id, &runtime_id, generation, request)?;
    wait_for_pi_write(&process, acknowledgement, PI_WRITE_TIMEOUT)
}

type Acknowledgement = std::sync::mpsc::Receiver<std::io::Result<()>>;

pub(super) fn queue_pi_request(
    inner: &Mutex<PiManager>,
    owner_id: &str,
    runtime_id: &str,
    generation: u64,
    request: Value,
) -> Result<(PiProcess, Acknowledgement), String> {
    let mut line = serde_json::to_vec(&request)
        .map_err(|error| format!("Could not encode the Pi request: {error}"))?;
    if line.len() > MAX_RPC_LINE_BYTES {
        return Err("The Pi request is too large.".into());
    }
    line.push(b'\n');

    let (process, acknowledgement) = {
        let manager = inner
            .lock()
            .map_err(|_| "Pi process state is unavailable.".to_string())?;
        manager.require_owner(owner_id)?;
        let process = manager
            .processes
            .get(runtime_id)
            .filter(|process| process.owner_id == owner_id && process.generation == generation)
            .cloned()
            .ok_or_else(|| {
                "The selected Pi runtime is not running. Reopen the session and try again."
                    .to_string()
            })?;
        // Admission is atomic with replacement; only the nonblocking enqueue holds
        // the manager lock, never the pipe write or acknowledgement wait.
        let acknowledgement = queue_pi_line(&process, line)?;
        (process, acknowledgement)
    };
    Ok((process, acknowledgement))
}
