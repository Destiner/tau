use super::{
    ownership::{finish_runtime, PiManager},
    process::{stop_process, PiProcess, RuntimeHandle, PI_STOP_GRACE_PERIOD, PI_WRITE_TIMEOUT},
    project_trust::PRIVATE_FRAME,
    transport::{
        emit_pi_event, line_drop_reason, writer_queue, PiEvent, PiWriteRequest, MAX_RPC_LINE_BYTES,
    },
};
use crate::{
    ssh::{
        embedded::{ExecChannel, ExecEvent, ExecReader, ExecWriter},
        remote_pi_command,
    },
    telemetry::Telemetry,
};
use opentelemetry::Value as TelemetryValue;
use std::{
    future::Future,
    io,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Manager, Runtime};
use tokio::{
    sync::{mpsc, oneshot, Notify},
    time::{sleep_until, timeout, Instant},
};

#[derive(Clone, Default)]
pub(super) struct EmbeddedHandle {
    pub(super) finished: Arc<AtomicBool>,
    pub(super) stopping: Arc<AtomicBool>,
    pub(super) close_input: Arc<Notify>,
    pub(super) force_close: Arc<Notify>,
}

pub(super) struct PendingOpen {
    generation: u64,
    // Dropping the reservation cancels DNS, handshake, auth or exec in progress.
    _cancel: oneshot::Sender<()>,
}

const MANAGER_ERROR: &str = "Pi process state is unavailable.";

fn fence_runtime(process: &PiProcess) {
    if let RuntimeHandle::Embedded(handle) = &process.handle {
        handle.stopping.store(true, Ordering::Release);
    }
    process.close_stdin();
}

pub(super) async fn stop(
    manager: &Arc<Mutex<PiManager>>,
    owner_id: &str,
    runtime_id: &str,
) -> Result<Option<u64>, String> {
    let process = {
        let mut current = manager.lock().map_err(|_| MANAGER_ERROR)?;
        current.require_owner(owner_id)?;
        current.opening.remove(runtime_id);
        let Some(process) = current.processes.get(runtime_id).cloned() else {
            return Ok(None);
        };
        fence_runtime(&process);
        process
    };
    let generation = process.generation;
    tauri::async_runtime::spawn_blocking(move || stop_process(&process))
        .await
        .map_err(|_| MANAGER_ERROR)??;
    let mut current = manager.lock().map_err(|_| MANAGER_ERROR)?;
    if current
        .processes
        .get(runtime_id)
        .is_some_and(|process| process.generation == generation)
    {
        current.processes.remove(runtime_id);
    }
    Ok(Some(generation))
}

struct Opening {
    manager: Arc<Mutex<PiManager>>,
    runtime_id: String,
    generation: u64,
    cancelled: oneshot::Receiver<()>,
}

impl Drop for Opening {
    fn drop(&mut self) {
        // Normal installation removes the reservation first. On cancellation,
        // clean up without stalling the async runtime on a manager lock.
        if !self.cancelled.is_terminated() {
            let manager = Arc::clone(&self.manager);
            let id = self.runtime_id.clone();
            let generation = self.generation;
            tauri::async_runtime::spawn_blocking(move || {
                if let Ok(mut current) = manager.lock() {
                    if current
                        .opening
                        .get(&id)
                        .is_some_and(|entry| entry.generation == generation)
                    {
                        current.opening.remove(&id);
                    }
                }
            });
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn start<R: Runtime, F, Fut>(
    app: AppHandle<R>,
    manager: Arc<Mutex<PiManager>>,
    span: Option<opentelemetry::trace::SpanContext>,
    owner_id: String,
    runtime_id: String,
    cwd: String,
    session_path: Option<String>,
    open: F,
) -> Result<u64, String>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<ExecChannel, &'static str>>,
{
    let lock_error = || MANAGER_ERROR.to_string();
    let replaced = || "The remote Pi launch was replaced.".to_string();
    let (mut opening, previous) = {
        let mut current = manager.lock().map_err(|_| lock_error())?;
        current.require_owner(&owner_id)?;
        let previous = current.processes.get(&runtime_id).cloned();
        if let Some(process) = &previous {
            fence_runtime(process);
        }
        current.generation = current.generation.wrapping_add(1).max(1);
        let generation = current.generation;
        let (cancel, cancelled) = oneshot::channel();
        current.opening.insert(
            runtime_id.clone(),
            PendingOpen {
                generation,
                _cancel: cancel,
            },
        );
        (
            Opening {
                manager: Arc::clone(&manager),
                runtime_id: runtime_id.clone(),
                generation,
                cancelled,
            },
            previous,
        )
    };

    let channel = tokio::select! {
        biased;
        _ = &mut opening.cancelled => return Err(replaced()),
        result = async {
            if let Some(process) = previous {
                tauri::async_runtime::spawn_blocking(move || stop_process(&process)).await.map_err(|_| lock_error())??;
            }
            let command = remote_pi_command(&cwd, session_path.as_deref(), &uuid::Uuid::new_v4().to_string());
            open(command).await.map_err(str::to_owned)
        } => result?,
    };
    let generation = opening.generation;
    {
        let mut current = manager.lock().map_err(|_| lock_error())?;
        current.require_owner(&owner_id)?;
        if !current
            .opening
            .get(&runtime_id)
            .is_some_and(|entry| entry.generation == generation)
        {
            // Dropping an unopened or superseded runtime closes its socket.
            return Err(replaced());
        }
        current.opening.remove(&runtime_id);
        let (writer, requests) = writer_queue();
        let handle = EmbeddedHandle::default();
        let process = PiProcess {
            owner_id,
            generation,
            handle: RuntimeHandle::Embedded(handle.clone()),
            writer,
            usable: Arc::new(AtomicBool::new(true)),
            trust: None,
        };
        current
            .processes
            .insert(runtime_id.clone(), process.clone());
        let telemetry = app.state::<Telemetry>();
        telemetry.record_process_lifecycle(
            "pi.process.started",
            &runtime_id,
            Some(generation),
            span.as_ref(),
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
        drop(current);
        tauri::async_runtime::spawn(run(
            app, manager, runtime_id, process, channel, requests, handle,
        ));
        Ok(generation)
    }
}

async fn run<R: Runtime>(
    app: AppHandle<R>,
    manager: Arc<Mutex<PiManager>>,
    runtime_id: String,
    process: PiProcess,
    channel: ExecChannel,
    requests: mpsc::Receiver<PiWriteRequest>,
    handle: EmbeddedHandle,
) {
    let generation = process.generation;
    let (mut reader, writer) = channel.split();
    let result = tokio::select! {
        biased;
        _ = handle.force_close.notified() => None,
        status = read_events(&mut reader, |line| {
            if !process.usable.load(Ordering::Acquire) { return; }
            match line {
                Ok(line) => emit_pi_event(&app, PiEvent {
                    runtime_id: &runtime_id, generation, kind: "rpc", line: Some(line), message: None, code: None,
                }),
                Err(reason) => app.state::<Telemetry>().record_reader_event(
                    "pi.reader.line_dropped", &runtime_id, Some(generation),
                    &[("tau.reader.drop_reason", TelemetryValue::String(reason.into()))],
                ),
            }
        }) => Some(status),
        _ = write_requests(&writer, requests, &process, &handle) => Some(None),
    };
    process.close_stdin();
    let result = if let Some(status) = result {
        tokio::select! {
            biased;
            _ = handle.force_close.notified() => None,
            _ = reader.close(&writer) => status,
        }
    } else {
        drop(reader);
        None
    };
    // Only the local connection is known closed. A remote descendant may survive.
    // Signal completion before trying to reacquire the manager (stop may hold it).
    handle.finished.store(true, Ordering::Release);
    let message = match result {
        Some(0) => None,
        Some(_) => Some("Remote Pi exited. Reconnect to continue."),
        None => Some("The SSH connection to Pi closed. Reconnect to continue."),
    };
    tauri::async_runtime::spawn_blocking(move || {
        finish_runtime(&app, &manager, &runtime_id, generation, result, message);
    });
}

async fn write_requests(
    writer: &ExecWriter,
    mut requests: mpsc::Receiver<PiWriteRequest>,
    process: &PiProcess,
    handle: &EmbeddedHandle,
) {
    let sent = async {
        while let Some(request) = requests.recv().await {
            if !process.usable.load(Ordering::Acquire) {
                break;
            }
            let result = timeout(PI_WRITE_TIMEOUT, writer.write(&request.line)).await;
            let success = matches!(result, Ok(Ok(()))) && process.usable.load(Ordering::Acquire);
            let _ = request.result.send(if success {
                Ok(())
            } else {
                Err(io::ErrorKind::BrokenPipe.into())
            });
            if !success {
                return false;
            }
        }
        true
    };
    let graceful = tokio::select! {
        biased;
        _ = handle.close_input.notified() => true,
        result = sent => result,
    };
    drop(requests);
    if graceful && writer.eof().await.is_ok() {
        // Keep reading until the peer closes, or the manager's grace expires.
        std::future::pending::<()>().await;
    }
}

async fn read_events(
    reader: &mut ExecReader,
    mut emit: impl FnMut(Result<&str, &'static str>),
) -> Option<i32> {
    let mut lines = RpcLines::<MAX_RPC_LINE_BYTES>::default();
    let mut status = None;
    let mut closing = None;
    loop {
        let event = if let Some(deadline) = closing {
            tokio::select! {
                biased;
                _ = sleep_until(deadline) => return None,
                event = reader.next() => event.ok()?,
            }
        } else {
            reader.next().await.ok()?
        };
        match event {
            ExecEvent::Stdout(bytes) => lines.push(&bytes, &mut emit),
            // Drain diagnostics without retaining them or treating them as RPC.
            ExecEvent::Stderr(_) => {}
            ExecEvent::Eof => {
                closing.get_or_insert_with(|| Instant::now() + PI_STOP_GRACE_PERIOD);
            }
            ExecEvent::Exit(code) => {
                status = Some(i32::try_from(code).unwrap_or(i32::MAX));
                closing.get_or_insert_with(|| Instant::now() + PI_STOP_GRACE_PERIOD);
            }
            ExecEvent::Closed => return status,
        }
    }
}

#[derive(Default)]
struct RpcLines<const LIMIT: usize> {
    buffer: Vec<u8>,
    oversized: bool,
}

impl<const LIMIT: usize> RpcLines<LIMIT> {
    fn clear(&mut self) {
        // Warm runtimes should not retain a large transcript response buffer.
        if self.buffer.capacity() > 128 * 1024 {
            self.buffer = Vec::new();
        } else {
            self.buffer.clear();
        }
    }

    fn push(&mut self, mut bytes: &[u8], mut emit: impl FnMut(Result<&str, &'static str>)) {
        while !bytes.is_empty() {
            let end = bytes.iter().position(|byte| *byte == b'\n');
            let fragment = &bytes[..end.unwrap_or(bytes.len())];
            if !self.oversized {
                if self.buffer.len() + fragment.len() > LIMIT + 1 {
                    self.oversized = true;
                    self.clear();
                } else {
                    self.buffer.extend_from_slice(fragment);
                }
            }
            let Some(end) = end else {
                break;
            };
            if self.oversized {
                emit(Err("oversized"));
            } else {
                let line = self.buffer.strip_suffix(b"\r").unwrap_or(&self.buffer);
                if line.len() > LIMIT {
                    emit(Err("oversized"));
                } else if !line.is_empty() && !line.starts_with(PRIVATE_FRAME) {
                    if let Some(reason) = line_drop_reason(line) {
                        emit(Err(reason));
                    } else if let Ok(line) = std::str::from_utf8(line) {
                        emit(Ok(line));
                    }
                }
            }
            self.clear();
            self.oversized = false;
            bytes = &bytes[end + 1..];
        }
    }
}

#[cfg(all(test, unix))]
mod tests;
