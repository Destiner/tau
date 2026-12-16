use std::{
    thread,
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow, ensure};
use async_channel::{Receiver, TryRecvError};

use crate::{
    bridge::{Action, Host, View},
    workspace::{WorkspaceAction, WorkspaceOperation},
};

const PROMPT: &str = "candidate prompt";
const REPLY: &str = "candidate reply";
const DRAFT: &str = "candidate saved draft";
const TIMEOUT: Duration = Duration::from_secs(15);

pub(crate) fn run() -> Result<()> {
    let (mut host, frames) = Host::start().map_err(|_| anyhow!("candidate-start"))?;
    let mut view = wait(&mut host, &frames, "candidate-choice", |view| {
        view.ready && view.workspace.mode == "choose" && !view.workspace.busy
    })?;
    ensure!(
        view.workspace.native
            && view.workspace.first_run
            && !view.workspace.disabled
            && view.workspace.error.is_empty()
            && view.workspace.choices.len() == 1,
        "candidate-choice"
    );
    let choice = view
        .workspace
        .choices
        .first()
        .ok_or_else(|| anyhow!("candidate-choice"))?;
    ensure!(choice.name == "Sample", "candidate-choice");
    let action = Action::Workspace(WorkspaceAction {
        target: view.target.clone(),
        operation: WorkspaceOperation::Choose,
        token: view.workspace.token.clone(),
        path: choice.path.clone(),
        value: String::new(),
    });
    send(&mut host, action, &view, "candidate-choose")?;
    view = wait(&mut host, &frames, "candidate-ready", live)?;
    ensure!(
        view.projects.len() == 1
            && view.projects[0].name == "Sample"
            && view.messages.is_empty()
            && view.draft.is_empty(),
        "candidate-ready"
    );

    send(
        &mut host,
        Action::Settings(view.settings.action(&view.target, "open")),
        &view,
        "candidate-settings-open",
    )?;
    view = wait(&mut host, &frames, "settings", |v| {
        v.settings.open
            && v.settings.native
            && !v.settings.loading
            && !v.settings.pending
            && (!v.settings.version.is_empty() || !v.settings.error.is_empty())
    })?;
    ensure!(
        view.settings.error.is_empty()
            && view.settings.shortlist.len() == 1
            && !view.settings.sandbox_controls,
        "candidate-settings"
    );
    send(
        &mut host,
        Action::Settings(view.settings.action(&view.target, "escape")),
        &view,
        "candidate-settings-close",
    )?;
    view = wait(&mut host, &frames, "models", |v| {
        live(v) && !v.settings.open
    })?;
    edit(&mut host, &view, PROMPT, "candidate-edit")?;
    view = wait(&mut host, &frames, "candidate-edited", |view| {
        live(view) && view.draft == PROMPT
    })?;
    let action = Action::Send {
        target: view.target.clone(),
        attachment_revision: view.attachments.revision.clone(),
        text: PROMPT.into(),
        follow_up: false,
    };
    send(&mut host, action, &view, "candidate-submit")?;
    view = wait(&mut host, &frames, "candidate-reply", |view| {
        live(view) && history(view) && view.draft.is_empty()
    })?;
    edit(&mut host, &view, DRAFT, "candidate-draft")?;
    wait(&mut host, &frames, "candidate-saved", |view| {
        live(view) && history(view) && view.draft == DRAFT
    })?;
    finish(&mut host, "candidate-finish")?;
    drop(host);
    drop(frames);

    let (mut host, frames) = Host::start().map_err(|_| anyhow!("candidate-restart"))?;
    let view = wait(&mut host, &frames, "candidate-restored", |view| {
        live(view) && history(view) && view.draft == DRAFT
    })?;
    ensure!(
        view.projects.len() == 1 && view.projects[0].name == "Sample",
        "candidate-restored"
    );
    finish(&mut host, "candidate-refinish")?;
    drop(host);
    Ok(())
}

fn live(view: &View) -> bool {
    view.ready
        && !view.loading
        && !view.disconnected
        && !view.streaming
        && !view.compacting
        && view.can_draft
        && view.can_send
        && !view.owner.is_empty()
        && !view.target.is_empty()
        && !view.model.is_empty()
        && !view.models.is_empty()
        && view.workspace.mode.is_empty()
        && view.prompt.is_none()
}

fn history(view: &View) -> bool {
    matches!(
        view.messages.as_slice(),
        [user, assistant]
            if user.kind == "user"
                && user.text == PROMPT
                && assistant.kind == "assistant"
                && assistant.text == REPLY
    )
}

fn wait(
    host: &mut Host,
    frames: &Receiver<View>,
    stage: &'static str,
    accept: impl Fn(&View) -> bool,
) -> Result<View> {
    eprintln!("candidate: {stage}");
    let deadline = Instant::now() + TIMEOUT;
    while Instant::now() < deadline {
        match frames.try_recv() {
            Ok(view) => {
                eprintln!(
                    "candidate: state {} {} {} {} {} {} {} {} {} {} {} {} {} {}",
                    view.ack,
                    view.projects.len(),
                    view.messages.len(),
                    view.models.len(),
                    view.ready as u8,
                    view.loading as u8,
                    view.can_draft as u8,
                    view.can_send as u8,
                    view.streaming as u8,
                    view.disconnected as u8,
                    view.feedback_state.incident.is_some() as u8,
                    view.workspace.error.is_empty() as u8,
                    view.workspace.mode.is_empty() as u8,
                    view.draft.is_empty() as u8
                );
                ensure!(host.checkpoint(&view), stage);
                ensure!(!view.disconnected, stage);
                if view.ack >= host.sent && accept(&view) {
                    return Ok(view);
                }
            }
            Err(TryRecvError::Empty) => thread::sleep(Duration::from_millis(10)),
            Err(TryRecvError::Closed) => return Err(anyhow!(stage)),
        }
    }
    Err(anyhow!(stage))
}

fn send(host: &mut Host, action: Action, view: &View, stage: &'static str) -> Result<()> {
    ensure!(host.send(action, view), stage);
    Ok(())
}

fn edit(host: &mut Host, view: &View, text: &str, stage: &'static str) -> Result<()> {
    send(
        host,
        Action::Edit {
            owner: view.owner.clone(),
            text: text.into(),
            after_send: false,
        },
        view,
        stage,
    )
}

fn finish(host: &mut Host, stage: &'static str) -> Result<()> {
    host.begin_drain();
    ensure!(host.finish(), stage);
    Ok(())
}
