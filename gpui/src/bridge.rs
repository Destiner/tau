use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Stdio},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use async_channel::{Receiver, Sender, bounded};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    backend::{Backend, Request},
    drafts::{Draft, Journal},
    recovery_file::RecoveryFile,
};

// A display projection, not a second implementation of the Pi protocol.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub workspace: crate::workspace::WorkspaceView,
    pub remote: crate::remote::RemoteView,
    pub settings: crate::settings::SettingsView,
    pub attachments: crate::attachments::AttachmentsView,
    pub files: crate::files::FilesView,
    pub ack: u64,
    pub drafts: Vec<Draft>,
    pub owner: String,
    pub target: String,
    pub project: String,
    pub title: String,
    pub projects: Vec<Project>,
    pub projects_disabled: bool,
    pub archived: Option<Vec<ArchiveGroup>>,
    pub messages: Arc<Vec<Arc<Message>>>,
    pub draft: String,
    pub loading: bool,
    pub empty: bool,
    pub can_draft: bool,
    pub can_send: bool,
    pub streaming: bool,
    pub activity: Option<String>,
    pub queue: Queue,
    pub queue_feedback: String,
    pub failed_drafts: Vec<String>,
    pub can_restore_draft: bool,
    pub queue_busy: bool,
    pub can_stop: bool,
    pub model: String,
    pub effort: String,
    pub models: Vec<Choice>,
    pub efforts: Vec<Choice>,
    pub settings_disabled: bool,
    pub prompt: Option<crate::extension::ExtensionView>,
    pub disconnected: bool,
    pub ready: bool,
    pub in_progress: usize,
    pub projects_state: crate::projects::ProjectsView,
    pub header: crate::header::HeaderView,
    pub composer: crate::composer::ComposerView,
    pub compacting: bool,
    pub choices: crate::picker::ChoicesView,
    pub feedback_state: crate::feedback::FeedbackView,
}

#[derive(Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Queue {
    pub steering: Vec<String>,
    pub follow_up: Vec<String>,
}

#[derive(Deserialize)]
pub struct Project {
    pub id: String,
    pub location: String,
    pub name: String,
    pub collapsed: bool,
    pub sessions: Vec<Session>,
}

#[derive(Deserialize)]
pub struct ArchiveGroup {
    pub label: String,
    pub items: Vec<ArchivedSession>,
}

#[derive(Deserialize)]
pub struct ArchivedSession {
    pub project: String,
    pub meta: String,
    #[serde(flatten)]
    pub row: Row,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub can_archive: bool,
    pub unread: bool,
    pub indicator: String,
    #[serde(flatten)]
    pub row: Row,
}

#[derive(Deserialize)]
pub struct Row {
    pub id: String,
    pub title: String,
    pub selected: bool,
    pub age: String,
    pub elapsed: String,
    pub status: String,
}

#[derive(Deserialize, PartialEq)]
pub struct Message {
    pub id: String,
    pub kind: String,
    pub text: String,
    pub details: crate::transcript::Details,
}

#[derive(Deserialize)]
pub struct Choice {
    pub value: String,
    pub label: String,
}

#[derive(Serialize, Clone, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Workspace(crate::workspace::WorkspaceAction),
    Remote(crate::remote::RemoteAction),
    Settings(crate::settings::SettingsAction),
    Attachments(crate::attachments::AttachmentsAction),
    Files(crate::files::FilesAction),
    AdvanceGate,
    Projects {
        target: String,
        path: String,
        verb: String,
        value: String,
        token: String,
    },
    Header {
        target: String,
        name: String,
    },
    Composer {
        target: String,
        operation: String,
        text: String,
        command: Option<String>,
        follow_up: bool,
    },
    Feedback {
        target: String,
        incident: u64,
        operation: String,
    },
    Extension {
        target: String,
        dialog: String,
        edit: bool,
        value: Value,
    },
    LoadHistory {
        target: String,
        id: String,
    },
    ArchiveActive {
        target: String,
    },
    HoldSessions {
        hold: bool,
    },
    ShowArchive {
        show: bool,
    },
    SetUnread {
        project: String,
        session: String,
        unread: bool,
    },
    Archive {
        project: String,
        session: String,
    },
    Unarchive {
        project: String,
        session: String,
    },
    SelectArchived {
        project: String,
        session: String,
    },
    Select {
        project: String,
        session: String,
    },
    ActivateProject {
        project: String,
    },
    Toggle {
        project: String,
    },
    New {
        project: String,
    },
    Edit {
        owner: String,
        text: String,
        after_send: bool,
    },
    Send {
        target: String,
        attachment_revision: String,
        text: String,
        follow_up: bool,
    },
    Stop {
        target: String,
    },
    DismissQueue {
        target: String,
    },
    RestoreQueueDraft {
        target: String,
        index: usize,
        text: String,
    },
    ClearQueue {
        target: String,
    },
    Retry {
        target: String,
    },
    Answer {
        target: String,
        dialog: String,
        value: Option<String>,
    },
    Model {
        target: String,
        value: String,
    },
    Effort {
        target: String,
        value: String,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Input {
    Action {
        action: Action,
        id: u64,
    },
    Restore {
        restore: Arc<Vec<Draft>>,
    },
    Ping {
        ping: bool,
    },
    Drain {
        drain: u64,
    },
    #[serde(skip)]
    Save(Arc<Vec<Draft>>),
    Reply {
        reply: u64,
        ok: bool,
        value: Value,
    },
    Event {
        event: Value,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Output {
    Pong,
    Drained { ack: u64, drafts: Vec<Draft> },
    Invoke(Request),
    View { keep: usize, value: Box<View> },
}

#[derive(Default)]
struct Transcript {
    target: String,
    messages: Arc<Vec<Arc<Message>>>,
}

impl Transcript {
    fn merge(&mut self, keep: usize, view: &mut View) -> bool {
        if keep > self.messages.len() || (keep > 0 && self.target != view.target) {
            return false;
        }
        if keep == self.messages.len() && view.messages.is_empty() {
            view.messages = self.messages.clone();
        } else {
            if keep > 0 {
                let mut messages = self.messages[..keep].to_vec();
                messages.extend(view.messages.iter().cloned());
                view.messages = Arc::new(messages);
            }
            self.messages = view.messages.clone();
        }
        self.target.clone_from(&view.target);
        true
    }
}

const MAX_FRAME: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
struct Packet {
    seq: u64,
    #[serde(flatten)]
    message: Output,
}

#[derive(Serialize)]
struct Outbound<'a> {
    seq: u64,
    #[serde(flatten)]
    message: &'a Input,
}

#[derive(Default)]
struct Sequence {
    seq: u64,
    ack: u64,
    invoke: u64,
    pongs: u64,
    drained: bool,
}

impl Sequence {
    fn accept(&mut self, frame: &Packet, sent: u64, pings: u64) -> bool {
        if self.drained || frame.seq != self.seq + 1 {
            return false;
        }
        self.seq = frame.seq;
        match &frame.message {
            Output::View { value, .. } if (self.ack..=sent).contains(&value.ack) => {
                self.ack = value.ack
            }
            Output::Invoke(request) if request.id == self.invoke + 1 => self.invoke = request.id,
            Output::Pong if self.pongs < pings => self.pongs += 1,
            Output::Drained { ack, .. } if *ack == sent => self.drained = true,
            _ => return false,
        }
        true
    }
}

// read_until alone would allow a broken peer to grow an unterminated frame
// without bound. EOF in the middle of even valid JSON is not a commit.
fn next_frame(reader: &mut impl BufRead, buffer: &mut Vec<u8>) -> Option<Packet> {
    buffer.clear();
    reader
        .take(MAX_FRAME as u64)
        .read_until(b'\n', buffer)
        .ok()?;
    if buffer.last() != Some(&b'\n') {
        return None;
    }
    serde_json::from_slice(buffer).ok()
}

#[derive(Default)]
struct Health {
    sent: AtomicU64,
    pings: AtomicU64,
    pongs: AtomicU64,
    ready: AtomicBool,
    draining: AtomicBool,
    final_drafts: OnceLock<Vec<Draft>>,
}

type Vault = (Arc<RecoveryFile>, Journal);

pub struct Host {
    child: Child,
    commands: Sender<Input>,
    threads: Vec<thread::JoinHandle<()>>,
    vault: Option<Vault>,
    // Hold the profile lease until the final checkpoint and all invocations
    // finish, including across a failed startup or a blocked writer.
    _runtime: Option<Arc<tau_lib::Runtime>>,
    health: Arc<Health>,
    pub sent: u64,
    finished: bool,
}

impl Host {
    pub fn start() -> Result<(Self, Receiver<View>)> {
        let (commands, rx) = bounded::<Input>(256);
        #[cfg(feature = "app")]
        let mut command = {
            let exe = std::env::current_exe()?;
            let bin = exe.parent().context("Missing application folder")?;
            let resources = bin.parent().context("Missing bundle")?.join("Resources");
            let mut command = std::process::Command::new(bin.join("bun"));
            command
                .env_clear()
                .env("TAU_GPUI_RUNTIME", "app")
                .env("TAU_GPUI_NATIVE_PARENT", std::process::id().to_string())
                .current_dir(resources)
                .args(["--no-env-file", "--no-install", "host.js"]);
            command
        };
        #[cfg(not(feature = "app"))]
        let mut command = {
            let mut command = std::process::Command::new("bun");
            command.current_dir(env!("CARGO_MANIFEST_DIR")).args([
                "--no-env-file",
                "--no-install",
                "host.ts",
            ]);
            command
        };
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(feature = "app")]
        let backend = Some(Backend::new(commands.clone())?);
        #[cfg(not(feature = "app"))]
        let backend = match std::env::var_os("TAU_GPUI_RUNTIME") {
            None => {
                if let Ok(scenario) = std::env::var("TAU_GPUI_SCENARIO") {
                    command.arg(scenario);
                }
                None
            }
            Some(mode) if mode == "isolated" && std::env::var_os("TAU_GPUI_SCENARIO").is_none() => {
                Some(Backend::new(commands.clone())?)
            }
            _ => anyhow::bail!("Invalid runtime configuration"),
        };
        let runtime = backend.as_ref().map(|backend| backend.runtime.clone());
        let file = runtime
            .as_ref()
            .map(|rt| RecoveryFile::open(&rt.recovery_directory()).map(Arc::new))
            .transpose()?;
        let restore = Arc::new(match &file {
            Some(file) => file.load()?,
            None => Vec::new(),
        });
        let vault = file
            .as_ref()
            .map(|file| (file.clone(), Journal::new(restore.clone())));
        commands
            .try_send(Input::Restore { restore })
            .map_err(|_| anyhow::anyhow!("Recovery channel unavailable"))?;
        #[cfg(target_os = "linux")]
        tau_lib::Runtime::bind_child_lifetime(&mut command);
        let mut child = command
            .spawn()
            .context("Could not start the Bun session host")?;
        let mut input = child.stdin.take().context("No session input pipe")?;
        let output = child.stdout.take().context("No session output pipe")?;
        let (tx, frames) = bounded(1);
        let health = Arc::new(Health::default());
        let mut host = Self {
            child,
            commands: commands.clone(),
            threads: vec![],
            vault,
            _runtime: runtime,
            health: health.clone(),
            sent: 0,
            finished: false,
        };
        let writer = commands.clone();
        host.threads
            .push(
                thread::Builder::new()
                    .name("session-writer".into())
                    .spawn(move || {
                        let mut seq = 0;
                        while let Ok(message) = rx.recv_blocking() {
                            if writer.is_closed() {
                                break;
                            }
                            // A submission must be recoverable as uncertain *before* Bun
                            // can deliver it, even if no acknowledgement ever arrives.
                            if let Input::Save(records) = &message {
                                if !file.as_ref().is_some_and(|file| file.save(records).is_ok()) {
                                    break;
                                }
                                continue;
                            }
                            seq += 1;
                            let Ok(mut line) = serde_json::to_vec(&Outbound {
                                seq,
                                message: &message,
                            }) else {
                                break;
                            };
                            if line.len() >= MAX_FRAME {
                                break;
                            }
                            line.push(b'\n');
                            if input.write_all(&line).is_err() {
                                break;
                            }
                        }
                        writer.close();
                    })?,
            );
        let reader = commands.clone();
        let watch = tx.clone();
        let events = health.clone();
        host.threads
            .push(
                thread::Builder::new()
                    .name("session-reader".into())
                    .spawn(move || {
                        let mut transcript = Transcript::default();
                        let mut input = BufReader::new(output);
                        let mut line = Vec::new();
                        let mut sequence = Sequence::default();
                        while let Some(frame) = next_frame(&mut input, &mut line) {
                            if reader.is_closed()
                                || !sequence.accept(
                                    &frame,
                                    events.sent.load(Ordering::Acquire),
                                    events.pings.load(Ordering::Acquire),
                                )
                            {
                                break;
                            }
                            match frame.message {
                                Output::Drained { drafts, .. } => {
                                    if events.draining.load(Ordering::Acquire) {
                                        let _ = events.final_drafts.set(drafts);
                                    }
                                    break;
                                }
                                Output::Invoke(request) => {
                                    if !backend.as_ref().is_some_and(|b| b.submit(request)) {
                                        break;
                                    }
                                }
                                Output::Pong => {
                                    events.pongs.store(sequence.pongs, Ordering::Release)
                                }
                                Output::View { keep, mut value } => {
                                    if events.draining.load(Ordering::Acquire) {
                                        continue;
                                    }
                                    if !transcript.merge(keep, &mut value)
                                        || (tx.force_send(*value).is_err()
                                            && !events.draining.load(Ordering::Acquire))
                                    {
                                        break;
                                    }
                                    events.ready.store(true, Ordering::Release);
                                }
                            }
                        }
                        reader.close();
                        tx.close();
                    })?,
            );
        // Independent of both pipes: a blocked writer or lost backend event
        // must surface without requiring any more user input.
        host.threads.push(
            thread::Builder::new()
                .name("session-heartbeat".into())
                .spawn(move || {
                    let start = Instant::now();
                    while !commands.is_closed()
                        && (!watch.is_closed() || health.draining.load(Ordering::Acquire))
                    {
                        thread::park_timeout(Duration::from_millis(500));
                        let sent = health.pings.fetch_add(1, Ordering::Release);
                        if sent.saturating_sub(health.pongs.load(Ordering::Acquire)) >= 12
                            || (!health.ready.load(Ordering::Acquire)
                                && start.elapsed() >= Duration::from_secs(25))
                            || commands.try_send(Input::Ping { ping: true }).is_err()
                        {
                            break;
                        }
                    }
                    commands.close();
                    watch.close();
                })?,
        );
        Ok((host, frames))
    }

    pub fn checkpoint(&mut self, view: &View) -> bool {
        if let Some((_, journal)) = &mut self.vault
            && let Some(records) = journal.project(view)
        {
            return self.commands.try_send(Input::Save(records)).is_ok();
        }
        true
    }

    pub fn send(&mut self, action: Action, view: &View) -> bool {
        let id = self.sent + 1;
        if let Some((_, journal)) = &mut self.vault
            && !journal.record(id, &action, view)
        {
            return false;
        }
        if !self.checkpoint(view) {
            return false;
        }
        self.health.sent.store(id, Ordering::Release);
        if self
            .commands
            .try_send(Input::Action { action, id })
            .is_err()
        {
            return false;
        }
        self.sent = id;
        true
    }

    pub fn cancel(&mut self) {
        self.commands.close();
        let _ = self.child.kill();
        for task in &self.threads {
            task.thread().unpark();
        }
    }

    #[cfg(feature = "app")]
    pub fn drain_requested(&self) -> bool {
        self.health.draining.load(Ordering::Acquire)
    }

    pub fn begin_drain(&self) {
        if self.vault.is_some() && self.health.ready.load(Ordering::Acquire) {
            self.health.draining.store(true, Ordering::Release);
        }
    }

    pub fn finish(&mut self) -> bool {
        if self.finished {
            return true;
        }
        self.finished = true;
        // The terminal frame acknowledges the last action after local writes.
        // Keep both pipes alive for backend requests and replies until then.
        let mut drained = true;
        if self.health.draining.load(Ordering::Acquire) {
            drained = false;
            if self
                .commands
                .try_send(Input::Drain { drain: self.sent })
                .is_ok()
            {
                let deadline = Instant::now() + Duration::from_secs(3);
                while Instant::now() < deadline {
                    match self.child.try_wait() {
                        // A clean exit can precede the reader consuming buffered stdout.
                        Ok(Some(status)) if !status.success() => break,
                        Ok(Some(_)) if self.health.final_drafts.get().is_some() => {
                            drained = true;
                            break;
                        }
                        Ok(Some(_)) if self.commands.is_closed() => {
                            drained = self.health.final_drafts.get().is_some();
                            break;
                        }
                        Err(_) => break,
                        Ok(_) => thread::sleep(Duration::from_millis(10)),
                    }
                }
            }
        }
        self.cancel();
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.threads.iter().any(|t| !t.is_finished())
            || !matches!(self.child.try_wait(), Ok(Some(_)))
        {
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let joined = self.threads.drain(..).all(|thread| thread.join().is_ok());
        if drained
            && let Some(drafts) = self.health.final_drafts.get()
            && let Some((_, journal)) = &mut self.vault
        {
            journal.project(&View {
                ack: self.sent,
                drafts: drafts.clone(),
                ..Default::default()
            });
        }
        let saved = self
            .vault
            .as_ref()
            .is_none_or(|(file, journal)| !journal.dirty || file.save(&journal.records()).is_ok());
        drained && joined && saved
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.begin_drain();
        self.finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(target: &str, texts: &[&str]) -> View {
        View {
            target: target.into(),
            messages: Arc::new(
                texts
                    .iter()
                    .map(|text| {
                        Arc::new(Message {
                            id: text.to_string(),
                            kind: "assistant".into(),
                            text: text.to_string(),
                            details: Default::default(),
                        })
                    })
                    .collect(),
            ),
            ..View::default()
        }
    }

    #[test]
    fn protocol_fences_missing_duplicate_and_stale_delivery() {
        let ping = |seq| Packet {
            seq,
            message: Output::Pong,
        };
        let view = |seq, ack| Packet {
            seq,
            message: Output::View {
                keep: 0,
                value: Box::new(View {
                    ack,
                    ..Default::default()
                }),
            },
        };
        let mut seq = Sequence::default();
        assert!(!seq.accept(&ping(2), 0, 1));
        assert!(seq.accept(&ping(1), 0, 1));
        assert!(!seq.accept(&ping(1), 0, 1));
        assert!(seq.accept(&view(2, 3), 3, 1));
        assert!(!seq.accept(&view(3, 2), 4, 1));
        assert!(!seq.accept(&view(4, 5), 4, 1));
        assert!(!seq.accept(&ping(5), 4, 1));
        let invoke = |seq, id| {
            next_frame(&mut format!(r#"{{"seq":{seq},"kind":"invoke","command":"load_workspace","args":{{}},"id":{id}}}
"#).as_bytes(), &mut Vec::new()).unwrap()
        };
        let mut seq = Sequence::default();
        assert!(seq.accept(&invoke(1, 1), 0, 0));
        assert!(!seq.accept(&invoke(2, 1), 0, 0));
        assert!(!seq.accept(&invoke(3, 3), 0, 0));
    }

    #[test]
    fn terminal_frame_must_cover_the_last_action_and_end_the_stream() {
        let frame = |seq, ack| Packet {
            seq,
            message: Output::Drained {
                ack,
                drafts: vec![],
            },
        };
        assert!(!Sequence::default().accept(&frame(1, 1), 2, 0));
        assert!(!Sequence::default().accept(&frame(1, 3), 2, 0));
        let mut sequence = Sequence::default();
        assert!(sequence.accept(&frame(1, 2), 2, 0));
        assert!(!sequence.accept(&frame(2, 2), 2, 0));
        assert!(!sequence.accept(
            &Packet {
                seq: 2,
                message: Output::Pong
            },
            2,
            1
        ));
    }

    #[test]
    fn malformed_truncated_or_oversized_frames_end_the_stream() {
        for input in [
            b"{\n".as_slice(),
            br#"{"seq":1,"kind":"pong"}"#,
            b"\xff\n",
            b"true\n",
        ] {
            assert!(next_frame(&mut &input[..], &mut Vec::new()).is_none());
        }
        let mut storage = Vec::new();
        let mut oversized = std::io::BufReader::new(std::io::repeat(b'x'));
        assert!(next_frame(&mut oversized, &mut storage).is_none());
        assert_eq!(storage.len(), MAX_FRAME);
    }

    #[test]
    fn streaming_updates_keep_the_prefix_even_when_the_ui_skips_a_frame() {
        let mut transcript = Transcript::default();
        let mut first = frame("a", &["start", "part"]);
        assert!(transcript.merge(0, &mut first));
        let mut delta = frame("a", &["partial"]);
        assert!(transcript.merge(1, &mut delta));
        let mut latest = frame("a", &["end"]);
        assert!(transcript.merge(2, &mut latest));
        assert_eq!(latest.messages.len(), 3);
        assert!(Arc::ptr_eq(&first.messages[0], &latest.messages[0]));
        assert_eq!(first.messages[1].text, "part");
        assert_eq!(latest.messages[1].text, "partial");
        let mut edit = frame("a", &[]);
        assert!(transcript.merge(3, &mut edit));
        assert!(Arc::ptr_eq(&latest.messages, &edit.messages));
        let mut shortened = frame("a", &[]);
        assert!(transcript.merge(1, &mut shortened));
        assert_eq!(shortened.messages.len(), 1);
    }

    #[test]
    fn invalid_or_cross_generation_prefixes_are_never_reused() {
        let mut transcript = Transcript::default();
        assert!(transcript.merge(0, &mut frame("a:1", &["private"])));
        assert!(!transcript.merge(2, &mut frame("a:1", &[])));
        assert!(!transcript.merge(1, &mut frame("a:2", &[])));
        assert!(!transcript.merge(1, &mut frame("b:1", &[])));
        let mut blank = frame("b:1", &[]);
        assert!(transcript.merge(0, &mut blank));
        assert!(blank.messages.is_empty());
    }
}
