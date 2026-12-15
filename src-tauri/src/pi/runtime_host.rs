use super::{host::Host, *};
use serde::Deserialize;
use serde_json::json;

#[derive(Clone)]
struct CallbackHost {
    emit: Arc<dyn Fn(Value) + Send + Sync>,
}

impl Host for CallbackHost {
    fn emit(&self, event: PiEvent<'_>) {
        if let Ok(value) = serde_json::to_value(event) {
            (self.emit)(value);
        }
    }

    fn observe(&self, _: host::Observation<'_>) {}
}

/// Synchronous entry points for callers already running on background workers.
/// No Tokio runtime, Tauri application, or alternate child manager is required.
pub(crate) struct RuntimeHost {
    state: PiState,
    host: CallbackHost,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimArgs {
    owner_id: String,
    expected_revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeArgs {
    owner_id: String,
    runtime_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartArgs {
    owner_id: String,
    runtime_id: String,
    project_path: String,
    session_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteArgs {
    owner_id: String,
    runtime_id: String,
    connection_string: String,
    working_directory: String,
    session_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendArgs {
    owner_id: String,
    runtime_id: String,
    generation: u64,
    request: Value,
}

fn arguments<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, Value> {
    serde_json::from_value(value)
        .map_err(|error| Value::String(format!("Invalid Pi command arguments: {error}")))
}

impl RuntimeHost {
    pub(crate) fn new(emit: Arc<dyn Fn(Value) + Send + Sync>) -> Self {
        Self {
            state: PiState::default(),
            host: CallbackHost { emit },
        }
    }

    pub(crate) fn invoke(&self, command: &str, args: Value) -> Result<Value, Value> {
        match command {
            "read_pi_frontend_revision" => {
                let manager = self
                    .state
                    .inner
                    .lock()
                    .map_err(|_| Value::String("Pi process state is unavailable.".into()))?;
                if matches!(manager.ownership, PiOwnership::ShuttingDown) {
                    return Err(Value::String("Tau is shutting down.".into()));
                }
                Ok(json!(manager.ownership_revision))
            }
            "claim_pi_frontend" => {
                let args: ClaimArgs = arguments(args)?;
                validate_owner_id(&args.owner_id)
                    .map_err(|message| json!({"kind": "retryable", "message": message}))?;
                match claim_pi_frontend_inner(
                    &self.state.inner,
                    args.owner_id,
                    args.expected_revision,
                ) {
                    Ok(outcome) => {
                        self.observe_cleanup(&outcome.stopped);
                        let _ = outcome.replacement;
                        Ok(Value::Null)
                    }
                    Err(failure) => {
                        self.observe_cleanup(&failure.stopped);
                        Err(json!({"kind": failure.kind, "message": failure.message}))
                    }
                }
            }
            "start_pi" => {
                let args: StartArgs = arguments(args)?;
                start_pi_with(
                    self.host.clone(),
                    &self.state,
                    args.owner_id,
                    args.runtime_id,
                    args.project_path,
                    args.session_path,
                )
                .map(|generation| json!(generation))
                .map_err(Value::String)
            }
            "start_pi_remote" => {
                let args: RemoteArgs = arguments(args)?;
                validate_runtime_id(&args.runtime_id).map_err(Value::String)?;
                let (command, trust) = prepare_remote_pi(
                    &self.state.inner,
                    &args.owner_id,
                    args.connection_string,
                    args.working_directory,
                    args.session_path,
                )
                .map_err(Value::String)?;
                spawn_command(
                    self.host.clone(),
                    &self.state,
                    args.owner_id,
                    args.runtime_id,
                    command,
                    Some(trust),
                )
                .map(|generation| json!(generation))
                .map_err(Value::String)
            }
            "send_pi" => {
                let args: SendArgs = arguments(args)?;
                send_pi_with(
                    &self.host,
                    &self.state.inner,
                    &args.owner_id,
                    &args.runtime_id,
                    args.generation,
                    args.request,
                )
                .map_err(Value::String)?;
                Ok(Value::Null)
            }
            "stop_pi" => {
                let args: RuntimeArgs = arguments(args)?;
                stop_pi_with(&self.state, &args.owner_id, &args.runtime_id)
                    .map_err(Value::String)?;
                Ok(Value::Null)
            }
            _ => Err(Value::String(format!("Unknown Pi command: {command}"))),
        }
    }

    fn observe_cleanup(&self, stopped: &[ownership::StoppedRuntime]) {
        for runtime in stopped {
            self.host.observe(host::Observation::Process {
                event: "pi.process.stopped",
                runtime_id: &runtime.runtime_id,
                generation: Some(runtime.generation),
                attributes: &[(
                    "tau.process.stop_reason",
                    host::DiagnosticValue::String("ownership_replaced"),
                )],
            });
            self.host
                .observe(host::Observation::Exited { intentional: true });
        }
    }

    pub(crate) fn shutdown(&self) {
        self.state.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ownership_commands_preserve_revision_conflicts_and_shutdown() {
        let host = RuntimeHost::new(Arc::new(|_| panic!("ownership must not emit Pi events")));
        assert_eq!(
            host.invoke("read_pi_frontend_revision", json!({})),
            Ok(json!(0))
        );
        assert_eq!(
            host.invoke(
                "claim_pi_frontend",
                json!({"ownerId":"a", "expectedRevision":0})
            ),
            Ok(Value::Null)
        );
        assert_eq!(
            host.invoke("read_pi_frontend_revision", json!({})),
            Ok(json!(1))
        );
        let conflict = host
            .invoke(
                "claim_pi_frontend",
                json!({"ownerId":"b", "expectedRevision":0}),
            )
            .unwrap_err();
        assert_eq!(conflict["kind"], "conflict");
        assert_eq!(
            host.invoke(
                "claim_pi_frontend",
                json!({"ownerId":"a", "expectedRevision":0})
            ),
            Ok(Value::Null)
        );
        host.shutdown();
        assert!(host.invoke("read_pi_frontend_revision", json!({})).is_err());
        let failure = host
            .invoke(
                "claim_pi_frontend",
                json!({"ownerId":"a", "expectedRevision":1}),
            )
            .unwrap_err();
        assert_eq!(failure["kind"], "retryable");
    }

    #[test]
    fn callbacks_receive_only_bridge_events() {
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = Arc::clone(&events);
        let host = RuntimeHost::new(Arc::new(move |event| recorded.lock().unwrap().push(event)));
        host.host.emit(PiEvent {
            runtime_id: "r",
            generation: 7,
            kind: "rpc",
            line: Some("{}"),
            message: None,
            code: None,
        });
        assert_eq!(
            *events.lock().unwrap(),
            vec![json!({"kind":"rpc", "generation":7, "runtimeId":"r", "line":"{}"})]
        );
    }

    #[cfg(unix)]
    #[test]
    fn worker_host_round_trips_shared_child_transport_and_fences_stale_requests() {
        let (sender, events) = std::sync::mpsc::channel();
        let host = RuntimeHost::new(Arc::new(move |event| {
            let _ = sender.send(event);
        }));
        host.invoke(
            "claim_pi_frontend",
            json!({"ownerId":"a", "expectedRevision":0}),
        )
        .unwrap();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "printf '__TAU_PI_TRUST__{}\\n'; while IFS= read -r line; do printf '%s\\n' \"$line\"; done"]);
        let generation = spawn_command(
            host.host.clone(),
            &host.state,
            "a".into(),
            "r".into(),
            command,
            None,
        )
        .unwrap();
        let started = events
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        assert_eq!(started["kind"], "started");
        assert!(host.invoke("send_pi", json!({"ownerId":"a", "runtimeId":"r", "generation":generation + 1, "request":{"type":"get_state"}})).is_err());
        host.invoke("send_pi", json!({"ownerId":"a", "runtimeId":"r", "generation":generation, "request":{"type":"get_state"}})).unwrap();
        let rpc = events
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        assert_eq!(rpc["kind"], "rpc");
        assert_eq!(rpc["generation"], generation);
        assert_eq!(
            serde_json::from_str::<Value>(rpc["line"].as_str().unwrap()).unwrap(),
            json!({"type":"get_state"})
        );
        assert!(host
            .invoke("stop_pi", json!({"ownerId":"stale", "runtimeId":"r"}))
            .is_err());
        host.invoke("stop_pi", json!({"ownerId":"a", "runtimeId":"r"}))
            .unwrap();
        assert!(host.state.inner.lock().unwrap().processes.is_empty());
        host.shutdown();
    }

    #[test]
    fn invoke_and_shutdown_are_safe_from_workers_without_tokio() {
        let host = Arc::new(RuntimeHost::new(Arc::new(|_| {})));
        let workers: Vec<_> = (0..4)
            .map(|_| {
                let host = Arc::clone(&host);
                std::thread::spawn(move || {
                    let _ = host.invoke("read_pi_frontend_revision", json!({}));
                    host.shutdown();
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        assert!(host.invoke("read_pi_frontend_revision", json!({})).is_err());
    }
}
