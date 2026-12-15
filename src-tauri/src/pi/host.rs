use super::transport::PiEvent;

// Only Tauri consumes observations; the isolated host has no diagnostics sink.
#[cfg_attr(not(feature = "tauri-app"), allow(dead_code))]
#[derive(Clone, Copy)]
pub(super) enum DiagnosticValue<'a> {
    String(&'a str),
    I64(i64),
}

#[cfg_attr(not(feature = "tauri-app"), allow(dead_code))]
pub(super) enum Observation<'a> {
    Process {
        event: &'static str,
        runtime_id: &'a str,
        generation: Option<u64>,
        attributes: &'a [(&'static str, DiagnosticValue<'a>)],
    },
    Reader {
        event: &'static str,
        runtime_id: &'a str,
        generation: u64,
        attributes: &'a [(&'static str, DiagnosticValue<'a>)],
    },
    Started,
    Exited {
        intentional: bool,
    },
    FlushLogs,
}

pub(super) trait Host: Clone + Send + Sync + 'static {
    fn emit(&self, event: PiEvent<'_>);
    fn observe(&self, observation: Observation<'_>);
}

#[cfg(feature = "tauri-app")]
mod tauri_adapter {
    use super::*;
    use crate::telemetry::Telemetry;
    use tauri::{AppHandle, Emitter, Manager, Runtime};

    pub(crate) struct TauriHost<R: Runtime> {
        app: AppHandle<R>,
        span_context: Option<opentelemetry::trace::SpanContext>,
    }

    impl<R: Runtime> Clone for TauriHost<R> {
        fn clone(&self) -> Self {
            Self {
                app: self.app.clone(),
                span_context: self.span_context.clone(),
            }
        }
    }

    impl<R: Runtime> TauriHost<R> {
        pub(crate) fn new(
            app: AppHandle<R>,
            span_context: Option<&opentelemetry::trace::SpanContext>,
        ) -> Self {
            Self {
                app,
                span_context: span_context.cloned(),
            }
        }
    }

    fn attributes(
        values: &[(&'static str, DiagnosticValue<'_>)],
    ) -> Vec<(&'static str, opentelemetry::Value)> {
        values
            .iter()
            .map(|(key, value)| {
                (
                    *key,
                    match value {
                        DiagnosticValue::String(value) => {
                            opentelemetry::Value::String((*value).to_owned().into())
                        }
                        DiagnosticValue::I64(value) => opentelemetry::Value::I64(*value),
                    },
                )
            })
            .collect()
    }

    impl<R: Runtime> Host for TauriHost<R> {
        fn emit(&self, event: PiEvent<'_>) {
            let runtime_id = event.runtime_id;
            let generation = event.generation;
            let kind = event.kind;
            if Emitter::emit(&self.app, "pi-event", event).is_err() {
                self.observe(Observation::Reader {
                    event: "pi.event.emit_failed",
                    runtime_id,
                    generation,
                    attributes: &[("tau.event.kind", DiagnosticValue::String(kind))],
                });
                self.observe(Observation::FlushLogs);
            }
        }

        fn observe(&self, observation: Observation<'_>) {
            let telemetry = self.app.state::<Telemetry>();
            match observation {
                Observation::Process {
                    event,
                    runtime_id,
                    generation,
                    attributes: values,
                } => {
                    telemetry.record_process_lifecycle(
                        event,
                        runtime_id,
                        generation,
                        if event == "pi.process.exited" {
                            None
                        } else {
                            self.span_context.as_ref()
                        },
                        &attributes(values),
                    );
                }
                Observation::Reader {
                    event,
                    runtime_id,
                    generation,
                    attributes: values,
                } => {
                    telemetry.record_reader_event(
                        event,
                        runtime_id,
                        Some(generation),
                        &attributes(values),
                    );
                }
                Observation::Started => telemetry.record_pi_process_start(),
                Observation::Exited { intentional } => {
                    telemetry.record_pi_process_exit(intentional)
                }
                Observation::FlushLogs => telemetry.force_flush_logs(),
            }
        }
    }

    // Embedded SSH and existing native tests can use an unparented observer.
    impl<R: Runtime> Host for AppHandle<R> {
        fn emit(&self, event: PiEvent<'_>) {
            Host::emit(&TauriHost::new(self.clone(), None), event);
        }
        fn observe(&self, observation: Observation<'_>) {
            TauriHost::new(self.clone(), None).observe(observation);
        }
    }
}

#[cfg(feature = "tauri-app")]
pub(super) use tauri_adapter::TauriHost;
