use super::host::{DiagnosticValue, Host, Observation};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Read, Write},
    process::ChildStdin,
    sync::{mpsc, Arc, Mutex},
    thread,
};

pub(super) const MAX_RPC_LINE_BYTES: usize = 64 * 1024 * 1024;
pub(super) const STDERR_TAIL_LINES: usize = 8;
const STDERR_LINE_CHARS: usize = 2048;
const PI_WRITER_QUEUE_CAPACITY: usize = 32;

pub(super) type StderrTail = Arc<Mutex<VecDeque<String>>>;
pub(super) type PiWriter = Arc<Mutex<Option<tokio::sync::mpsc::Sender<PiWriteRequest>>>>;

pub(super) fn writer_queue() -> (PiWriter, tokio::sync::mpsc::Receiver<PiWriteRequest>) {
    let (sender, receiver) = tokio::sync::mpsc::channel(PI_WRITER_QUEUE_CAPACITY);
    (Arc::new(Mutex::new(Some(sender))), receiver)
}
pub(super) struct PiWriteRequest {
    pub(super) line: Vec<u8>,
    pub(super) result: mpsc::SyncSender<std::io::Result<()>>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PiEvent<'a> {
    pub(super) runtime_id: &'a str,
    pub(super) generation: u64,
    pub(super) kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) line: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) message: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) code: Option<i32>,
}
pub(super) fn emit_pi_event<H: Host>(host: &H, event: PiEvent<'_>) {
    host.emit(event);
}

/// Maps an `io::ErrorKind` a Pi stdout/stderr reader can observe to the
/// bounded, reviewed category `tau.reader.error_kind` allows. Never the
/// error's own message, which can include OS-specific detail.
pub(super) fn io_error_kind_category(kind: std::io::ErrorKind) -> &'static str {
    match kind {
        std::io::ErrorKind::BrokenPipe => "broken_pipe",
        std::io::ErrorKind::Interrupted => "interrupted",
        std::io::ErrorKind::UnexpectedEof => "unexpected_eof",
        _ => "other",
    }
}

pub(super) fn line_drop_reason(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() > MAX_RPC_LINE_BYTES {
        return Some("oversized");
    }
    if std::str::from_utf8(bytes).is_err() {
        return Some("invalid_utf8");
    }
    match serde_json::from_slice::<Value>(bytes) {
        Ok(Value::Object(_)) => None,
        _ => Some("malformed"),
    }
}

// Cap allocation before parsing. Never let an oversized line's suffix become
// a new RPC event or expose fragments of a private frame through stderr.
fn read_bounded_line(
    reader: &mut impl BufRead,
    bytes: &mut Vec<u8>,
    limit: usize,
) -> std::io::Result<usize> {
    bytes.clear();
    let len = reader
        .by_ref()
        .take(limit as u64)
        .read_until(b'\n', bytes)?;
    if len == limit && !bytes.ends_with(b"\n") {
        reader.skip_until(b'\n')?;
    }
    Ok(len)
}

pub(super) fn read_rpc_line(
    reader: &mut impl BufRead,
    bytes: &mut Vec<u8>,
    limit: usize,
) -> std::io::Result<usize> {
    // Reserve both CR and LF: a truncated prefix ending in CR must still
    // exceed the limit after trimming. Zero bytes read means EOF, not a blank.
    let len = read_bounded_line(reader, bytes, limit + 2)?;
    if bytes.ends_with(b"\n") {
        bytes.pop();
    }
    if bytes.ends_with(b"\r") {
        bytes.pop();
    }
    Ok(len)
}

fn read_stderr_line<'a>(
    reader: &mut impl BufRead,
    bytes: &'a mut Vec<u8>,
) -> std::io::Result<Option<&'a str>> {
    // Include at least one extra scalar for the truncation marker.
    const LIMIT: usize = (STDERR_LINE_CHARS + 1) * 4;
    let len = read_bounded_line(reader, bytes, LIMIT + 1)?;
    // Validate only the retained prefix. Ignore an incomplete final scalar
    // only when there is evidence the cut itself may have split it.
    bytes.truncate(LIMIT);
    if len == 0 {
        return Ok(None);
    }
    let line = match std::str::from_utf8(bytes) {
        Ok(line) => line,
        Err(error) if len > LIMIT && error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()]).unwrap_or_default()
        }
        Err(error) => return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, error)),
    };
    Ok(Some(line.trim_end_matches(['\n', '\r'])))
}

pub(super) fn spawn_stdin_writer(mut stdin: ChildStdin) -> Result<PiWriter, String> {
    let (writer, mut receiver) = writer_queue();
    thread::Builder::new()
        .name("tau-pi-stdin".into())
        .spawn(move || {
            while let Some(request) = receiver.blocking_recv() {
                let result = stdin.write_all(&request.line).and_then(|_| stdin.flush());
                let failed = result.is_err();
                let _ = request.result.send(result);
                if failed {
                    break;
                }
            }
        })
        .map_err(|_| {
            "Tau could not start the Pi input stream. Reopen the session and try again.".to_string()
        })?;
    Ok(writer)
}
pub(super) fn spawn_stderr_reader<H: Host>(
    app: H,
    runtime_id: String,
    generation: u64,
    stderr: impl std::io::Read + Send + 'static,
    stderr_tail: StderrTail,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut bytes = Vec::new();
        loop {
            match read_stderr_line(&mut reader, &mut bytes) {
                Ok(None) => break,
                Ok(Some(line)) => {
                    if line.is_empty()
                        || line
                            .as_bytes()
                            .starts_with(super::project_trust::PRIVATE_FRAME)
                    {
                        continue;
                    }
                    let line = truncate_stderr_line(line);
                    if let Ok(mut tail) = stderr_tail.lock() {
                        if tail.len() == STDERR_TAIL_LINES {
                            tail.pop_front();
                        }
                        tail.push_back(line.clone());
                    }
                    emit_pi_event(
                        &app,
                        PiEvent {
                            runtime_id: &runtime_id,
                            generation,
                            kind: "stderr",
                            line: None,
                            message: Some(&line),
                            code: None,
                        },
                    );
                }
                Err(error) => {
                    app.observe(Observation::Reader {
                        event: "pi.reader.failed",
                        runtime_id: &runtime_id,
                        generation,
                        attributes: &[(
                            "tau.reader.error_kind",
                            DiagnosticValue::String(io_error_kind_category(error.kind())),
                        )],
                    });
                    app.observe(Observation::FlushLogs);
                    break;
                }
            }
        }
    })
}

fn truncate_stderr_line(line: &str) -> String {
    let mut characters = line.chars();
    let truncated = characters
        .by_ref()
        .take(STDERR_LINE_CHARS)
        .collect::<String>();
    if characters.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    }
}

pub(super) fn pi_exit_message(code: Option<i32>, stderr: &str) -> String {
    let summary = code.map_or_else(
        || "Pi terminated without an exit code.".to_string(),
        |code| format!("Pi exited with status {code}."),
    );
    let stderr = stderr.trim();
    if stderr.is_empty() {
        summary
    } else {
        format!("{summary} {stderr}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retained_prefix_is_bounded_and_rpc_suffix_is_not_a_new_event() {
        let input = std::io::repeat(b'x')
            .take(1024 * 1024)
            .chain(&b"{\"injected\":true}\n{}\r\n[]\nend"[..]);
        let mut reader = BufReader::with_capacity(7, input);
        let mut bytes = Vec::new();
        for expected in [b"xxxx".as_slice(), b"{}\r\n", b"[]\n", b"end", b""] {
            let len = read_bounded_line(&mut reader, &mut bytes, 4).unwrap();
            assert_eq!(len, expected.len());
            assert_eq!(bytes, expected);
        }
    }

    #[test]
    fn rpc_limit_excludes_only_the_line_ending() {
        for end in ["", "\n", "\r\n"] {
            for n in [7, 8, 9, 10, 11] {
                let input = format!("{}{end}", "x".repeat(n));
                let mut reader = input.as_bytes();
                let mut bytes = Vec::new();
                assert_ne!(read_rpc_line(&mut reader, &mut bytes, 8).unwrap(), 0);
                assert_eq!(bytes.len() > 8, n > 8);
                assert!(reader.is_empty());
            }
        }
        let mut reader = b"\n\r\n123456789\rmore\n{}\n".as_slice();
        let mut bytes = Vec::new();
        for expected in [0, 0, 9, 2] {
            assert_ne!(read_rpc_line(&mut reader, &mut bytes, 8).unwrap(), 0);
            assert_eq!(bytes.len(), expected);
        }
        assert_eq!(read_rpc_line(&mut reader, &mut bytes, 8).unwrap(), 0);
    }

    #[test]
    fn long_stderr_stays_utf8_and_private_fragments_are_drained() {
        let mut input = super::super::project_trust::PRIVATE_FRAME.to_vec();
        input.extend("🚲".repeat(STDERR_LINE_CHARS * 2).as_bytes());
        input.extend(format!("\na{}\nnext\r\n", "🚲".repeat(STDERR_LINE_CHARS * 2)).as_bytes());
        input.push(0xff);
        let mut invalid = vec![b'x'; (STDERR_LINE_CHARS + 1) * 4 - 1];
        invalid.push(0xc2);
        assert!(read_stderr_line(&mut invalid.as_slice(), &mut Vec::new()).is_err());
        let mut reader = BufReader::with_capacity(19, input.as_slice());
        let mut bytes = Vec::new();
        let private = read_stderr_line(&mut reader, &mut bytes).unwrap().unwrap();
        assert!(private
            .as_bytes()
            .starts_with(super::super::project_trust::PRIVATE_FRAME));
        let line = read_stderr_line(&mut reader, &mut bytes).unwrap().unwrap();
        assert_eq!(
            truncate_stderr_line(line),
            format!("a{}…", "🚲".repeat(STDERR_LINE_CHARS - 1))
        );
        assert_eq!(
            read_stderr_line(&mut reader, &mut bytes).unwrap(),
            Some("next")
        );
        assert_eq!(
            read_stderr_line(&mut reader, &mut bytes)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
    }
}
