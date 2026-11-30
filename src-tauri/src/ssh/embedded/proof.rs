use super::{Endpoint, ExecChannel, ExecEvent, EXEC_ERROR};
use crate::ssh::remote_pi_command;
use russh::keys::PrivateKey;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;
use uuid::Uuid;

const PI_ERROR: &str = "ios_ssh_pi";
const PROOF_TIMEOUT: Duration = Duration::from_secs(8);
const PROOF_OUTPUT_LIMIT: usize = 512 * 1024;

pub(super) async fn check_pi(
    endpoint: &Endpoint,
    key: Arc<PrivateKey>,
    directory: &str,
) -> Result<(), &'static str> {
    let nonce = Uuid::new_v4().to_string();
    let id = Uuid::new_v4().to_string();
    let command = remote_pi_command(directory, None, &nonce);
    let mut channel = ExecChannel::open(endpoint, key, &command)
        .await
        .map_err(|error| if error == EXEC_ERROR { PI_ERROR } else { error })?;
    let result = timeout(PROOF_TIMEOUT, exchange(&mut channel, &id)).await;
    channel.close().await;
    result.map_err(|_| PI_ERROR)?
}

async fn exchange(channel: &mut ExecChannel, id: &str) -> Result<(), &'static str> {
    let request = format!("{}\n", json!({"type": "get_state", "id": id}));
    channel
        .write(request.as_bytes())
        .await
        .map_err(|_| PI_ERROR)?;
    let mut received = 0;
    let mut line = Vec::new();
    loop {
        let chunk = match channel.next().await.map_err(|_| PI_ERROR)? {
            ExecEvent::Stdout(chunk) => chunk,
            ExecEvent::Stderr(chunk) => {
                received += chunk.len();
                if received > PROOF_OUTPUT_LIMIT {
                    return Err(PI_ERROR);
                }
                continue;
            }
            ExecEvent::Exit(_) | ExecEvent::Eof | ExecEvent::Closed => return Err(PI_ERROR),
        };
        received += chunk.len();
        if received > PROOF_OUTPUT_LIMIT {
            return Err(PI_ERROR);
        }
        for segment in chunk.split_inclusive(|&byte| byte == b'\n') {
            line.extend_from_slice(segment);
            if segment.ends_with(b"\n") {
                if let Ok(reply) = serde_json::from_slice::<Value>(&line) {
                    if reply["type"] == "response"
                        && reply["command"] == "get_state"
                        && reply["id"] == id
                    {
                        let state = &reply["data"];
                        return if reply["success"] == true
                            && state["sessionId"].as_str().is_some_and(|id| !id.is_empty())
                            && state["isStreaming"].is_boolean()
                            && state["messageCount"].as_u64().is_some()
                        {
                            Ok(())
                        } else {
                            Err(PI_ERROR)
                        };
                    }
                }
                line.clear();
            }
        }
    }
}
