use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
};

use anyhow::Result;
use async_channel::{Receiver, Sender, bounded};
use serde::Deserialize;
use serde_json::Value;

use super::bridge::Input;

#[derive(Deserialize)]
pub struct Request {
    pub id: u64,
    command: String,
    args: Value,
}

pub struct Backend {
    pub runtime: Arc<tau_lib::Runtime>,
    queues: Vec<Sender<Request>>,
    threads: Vec<JoinHandle<()>>,
    stopping: Arc<AtomicBool>,
}

fn receive(work: &Receiver<Request>, stopping: &AtomicBool) -> Option<Request> {
    if stopping.load(Ordering::Acquire) {
        return None;
    }
    let request = work.recv_blocking().ok()?;
    (!stopping.load(Ordering::Acquire)).then_some(request)
}

fn publish(out: &Sender<Input>, item: Input) {
    // The reader may hold the Pi ownership lock. Never wait for Bun here.
    // Loss of reliable delivery closes the connection, not just one event.
    if out.try_send(item).is_err() {
        out.close();
    }
}

impl Backend {
    pub fn new(out: Sender<Input>) -> Result<Self> {
        let events = out.clone();
        #[cfg(feature = "candidate")]
        let start = tau_lib::Runtime::candidate;
        #[cfg(not(feature = "candidate"))]
        let start = tau_lib::Runtime::isolated;
        let runtime = Arc::new(
            start(Arc::new(move |event| {
                publish(&events, Input::Event { event });
            }))
            .map_err(anyhow::Error::msg)?,
        );
        let mut backend = Self {
            runtime: runtime.clone(),
            queues: vec![],
            threads: vec![],
            stopping: Arc::new(AtomicBool::new(false)),
        };
        for i in 0..7 {
            let (submit, work) = bounded::<Request>(64);
            let out = out.clone();
            let runtime = runtime.clone();
            let stopping = backend.stopping.clone();
            let task = thread::Builder::new()
                .name(format!("tau-command-{i}"))
                .spawn(move || {
                    while let Some(request) = receive(&work, &stopping) {
                        if out.is_closed() {
                            break;
                        }
                        let result = runtime.invoke(&request.command, request.args);
                        publish(
                            &out,
                            Input::Reply {
                                reply: request.id,
                                ok: result.is_ok(),
                                value: result.unwrap_or_else(|error| error),
                            },
                        );
                    }
                })?;
            backend.queues.push(submit);
            backend.threads.push(task);
        }
        Ok(backend)
    }

    pub fn submit(&self, request: Request) -> bool {
        if self.stopping.load(Ordering::Acquire) {
            return false;
        }
        // FIFO per runtime, independent of storage. A transcript read may
        // block, so its cancellation must never wait behind the read itself.
        let lane = if let Some(id) = request.args["runtimeId"].as_str() {
            let mut hash = DefaultHasher::new();
            id.hash(&mut hash);
            3 + hash.finish() as usize % (self.queues.len() - 3)
        } else if request.command == "agent_settings_request" {
            // Cancellation and close must not queue behind a settings helper.
            2
        } else if request.command == "read_saved_transcript" {
            1
        } else {
            0
        };
        self.queues[lane].try_send(request).is_ok()
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        for queue in &self.queues {
            queue.close();
        }
        self.queues.clear();
        self.runtime.shutdown();
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shutdown_does_not_drain_queued_commands_into_execution() {
        let (submit, work) = bounded(2);
        assert!(
            submit
                .try_send(Request {
                    id: 1,
                    command: "agent_settings_request".into(),
                    args: json!({}),
                })
                .is_ok()
        );
        submit.close();
        assert!(receive(&work, &AtomicBool::new(true)).is_none());
        assert_eq!(work.len(), 1);
        assert!(receive(&work, &AtomicBool::new(false)).is_some());
    }

    #[test]
    fn loss_of_a_protocol_message_fails_the_connection_closed() {
        let (out, input) = bounded(1);
        publish(
            &out,
            Input::Event {
                event: json!({"generation": 1}),
            },
        );
        publish(
            &out,
            Input::Reply {
                reply: 2,
                ok: true,
                value: Value::Null,
            },
        );
        assert!(out.is_closed());
        assert!(matches!(input.try_recv(), Ok(Input::Event { .. })));
        assert!(input.try_recv().is_err());
    }
}
