use super::host::TauriHost;
use super::*;
use crate::telemetry::{trace_context::TraceContext, Telemetry};
use opentelemetry::Value as TelemetryValue;
use ownership::StoppedRuntime;
use tauri::{AppHandle, Runtime, State};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipCommandError {
    kind: &'static str,
    message: String,
}
#[tauri::command]
pub fn read_pi_frontend_revision(
    state: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
) -> Result<u64, String> {
    let _command_span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "read_pi_frontend_revision"));
    let manager = state
        .inner
        .lock()
        .map_err(|_| "Pi process state is unavailable.".to_string())?;
    if matches!(manager.ownership, PiOwnership::ShuttingDown) {
        return Err("Tau is shutting down.".into());
    }
    Ok(manager.ownership_revision)
}

#[tauri::command]
pub async fn claim_pi_frontend(
    state: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    expected_revision: u64,
) -> Result<(), OwnershipCommandError> {
    let command_span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "claim_pi_frontend"));
    validate_owner_id(&owner_id).map_err(|message| OwnershipCommandError {
        kind: "retryable",
        message,
    })?;
    let inner = Arc::clone(&state.inner);
    let result = tauri::async_runtime::spawn_blocking(move || {
        claim_pi_frontend_inner(&inner, owner_id, expected_revision)
    })
    .await
    .map_err(|_| OwnershipCommandError {
        kind: "retryable",
        message: "Tau could not prepare the Pi runtime. Try again.".into(),
    })?;

    match result {
        Ok(outcome) => {
            record_ownership_cleanup(&telemetry, command_span.as_ref(), &outcome.stopped);
            telemetry.record_ownership_event(
                if outcome.replacement {
                    "replacement"
                } else {
                    "initial"
                },
                "success",
                outcome.stopped.len(),
                command_span.as_ref().map(|span| span.span_context()),
            );
            Ok(())
        }
        Err(failure) => {
            record_ownership_cleanup(&telemetry, command_span.as_ref(), &failure.stopped);
            telemetry.record_ownership_event(
                "replacement",
                if failure.kind == "conflict" {
                    "rejected"
                } else {
                    "cleanup_failed"
                },
                failure.stopped.len(),
                command_span.as_ref().map(|span| span.span_context()),
            );
            Err(OwnershipCommandError {
                kind: failure.kind,
                message: failure.message,
            })
        }
    }
}

fn record_ownership_cleanup(
    telemetry: &Telemetry,
    command_span: Option<&crate::telemetry::CommandSpan>,
    stopped: &[StoppedRuntime],
) {
    let span_context = command_span.map(|span| span.span_context());
    for runtime in stopped {
        telemetry.record_process_lifecycle(
            "pi.process.stopped",
            &runtime.runtime_id,
            Some(runtime.generation),
            span_context.as_ref(),
            &[(
                "tau.process.stop_reason",
                TelemetryValue::String("ownership_replaced".into()),
            )],
        );
        telemetry.record_pi_process_exit(true);
    }
    if !stopped.is_empty() {
        telemetry.force_flush_logs();
        telemetry.force_flush_metrics();
    }
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn start_pi(
    app: AppHandle,
    state: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    runtime_id: String,
    project_path: String,
    session_path: Option<String>,
) -> Result<u64, String> {
    let command_span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "start_pi"));
    let span_context = command_span.as_ref().map(|span| span.span_context());

    start_pi_with(
        TauriHost::new(app, span_context.as_ref()),
        &state,
        owner_id,
        runtime_id,
        project_path,
        session_path,
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_pi_remote(
    app: AppHandle,
    state: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    runtime_id: String,
    connection_string: String,
    working_directory: String,
    session_path: Option<String>,
) -> Result<u64, String> {
    validate_runtime_id(&runtime_id)?;
    let command_span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "start_pi_remote"));
    let span_context = command_span.as_ref().map(|span| span.span_context());
    #[cfg(target_os = "ios")]
    {
        use crate::ssh::embedded::{setup, ExecChannel};
        setup::validate_remote_paths(&working_directory, session_path.as_deref())?;
        embedded::start(
            app,
            Arc::clone(&state.inner),
            span_context,
            owner_id,
            runtime_id,
            working_directory,
            session_path,
            |command| async move {
                let endpoint = setup::resolve_endpoint(&connection_string)?;
                let key = Arc::new(setup::load_identity().await?);
                ExecChannel::open(&endpoint, key, &command).await
            },
        )
        .await
    }
    #[cfg(not(target_os = "ios"))]
    {
        let inner = Arc::clone(&state.inner);
        let probe_owner = owner_id.clone();
        let (command, trust) = tauri::async_runtime::spawn_blocking(move || {
            prepare_remote_pi(
                &inner,
                &probe_owner,
                connection_string,
                working_directory,
                session_path,
            )
        })
        .await
        .map_err(|_| "Tau could not prepare the remote Pi runtime. Try again.".to_string())??;

        spawn_command(
            TauriHost::new(app, span_context.as_ref()),
            &state,
            owner_id,
            runtime_id,
            command,
            Some(trust),
        )
    }
}
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn send_pi(
    state: State<'_, PiState>,
    owner_id: String,
    runtime_id: String,
    generation: u64,
    request: Value,
) -> Result<(), String> {
    let inner = Arc::clone(&state.inner);
    tauri::async_runtime::spawn_blocking(move || {
        let (process, acknowledgement) =
            ownership::queue_pi_request(&inner, &owner_id, &runtime_id, generation, request)?;
        process::wait_for_pi_write(&process, acknowledgement, process::PI_WRITE_TIMEOUT)
    })
    .await
    .map_err(|_| {
        "The Pi input stream is unavailable. Reopen the session and try again.".to_string()
    })?
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
pub async fn send_pi<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, PiState>,
    owner_id: String,
    runtime_id: String,
    generation: u64,
    request: Value,
) -> Result<(), String> {
    let inner = Arc::clone(&state.inner);
    tauri::async_runtime::spawn_blocking(move || {
        send_pi_with(&app, &inner, &owner_id, &runtime_id, generation, request)
    })
    .await
    .map_err(|_| {
        "The Pi input stream is unavailable. Reopen the session and try again.".to_string()
    })?
}
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn stop_pi(
    state: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    runtime_id: String,
) -> Result<(), String> {
    let command_span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "stop_pi"));
    let generation = embedded::stop(&state.inner, &owner_id, &runtime_id).await?;
    record_explicit_stop(&telemetry, command_span.as_ref(), &runtime_id, generation);
    Ok(())
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
pub fn stop_pi(
    state: State<'_, PiState>,
    telemetry: State<'_, Telemetry>,
    telemetry_context: Option<TraceContext>,
    owner_id: String,
    runtime_id: String,
) -> Result<(), String> {
    let command_span = telemetry_context
        .as_ref()
        .and_then(|context| telemetry.start_command_span(context, "stop_pi"));
    let stopped_generation = stop_pi_with(&state, &owner_id, &runtime_id)?;
    record_explicit_stop(
        &telemetry,
        command_span.as_ref(),
        &runtime_id,
        stopped_generation,
    );
    Ok(())
}

fn record_explicit_stop(
    telemetry: &Telemetry,
    command_span: Option<&crate::telemetry::CommandSpan>,
    runtime_id: &str,
    generation: Option<u64>,
) {
    if let Some(generation) = generation {
        let span_context = command_span.map(|span| span.span_context());
        telemetry.record_process_lifecycle(
            "pi.process.stopped",
            runtime_id,
            Some(generation),
            span_context.as_ref(),
            &[(
                "tau.process.stop_reason",
                TelemetryValue::String("explicit_stop".into()),
            )],
        );
        telemetry.record_pi_process_exit(true);
    }
}
