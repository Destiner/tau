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
    ensure!(
        matches!(
            view.settings.shortlist.as_slice(),
            [model] if model.id == "tau-replay/tau-live" && model.selected
        ) && view.settings.models.iter().any(|model| {
            model.id == "tau-replay/tau-alternate" && model.known && !model.selected
        }),
        "candidate-shortlist-initial"
    );
    let active_model = view.model.clone();
    send(
        &mut host,
        Action::Settings(
            view.settings
                .action(&view.target, "model-toggle")
                .item("tau-replay/tau-alternate"),
        ),
        &view,
        "candidate-shortlist-add",
    )?;
    view = wait(&mut host, &frames, "candidate-shortlist-saved", |view| {
        view.settings.open
            && !view.settings.loading
            && !view.settings.pending
            && !view.settings.dirty
            && shortlist(view)
    })?;
    ensure!(
        view.settings.error.is_empty()
            && view.settings.capability_errors.models.is_empty()
            && view
                .settings
                .operations
                .get("models")
                .is_some_and(|operation| {
                    !operation.pending && !operation.uncertain && operation.error.is_empty()
                })
            && view.model == active_model,
        "candidate-shortlist-saved"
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
    let mut view = wait(&mut host, &frames, "candidate-restored", |view| {
        live(view) && history(view) && view.draft == DRAFT
    })?;
    ensure!(
        view.projects.len() == 1 && view.projects[0].name == "Sample",
        "candidate-restored"
    );
    send(
        &mut host,
        Action::Settings(view.settings.action(&view.target, "open")),
        &view,
        "candidate-shortlist-reopen",
    )?;
    view = wait(&mut host, &frames, "candidate-shortlist-restored", |view| {
        view.settings.open
            && view.settings.native
            && !view.settings.loading
            && !view.settings.pending
            && (!view.settings.version.is_empty() || !view.settings.error.is_empty())
    })?;
    ensure!(
        shortlist(&view)
            && !view.settings.dirty
            && view.settings.error.is_empty()
            && view.settings.capability_errors.models.is_empty()
            && view.model == active_model,
        "candidate-shortlist-restored"
    );
    send(
        &mut host,
        Action::Settings(view.settings.action(&view.target, "escape")),
        &view,
        "candidate-shortlist-reclose",
    )?;
    wait(&mut host, &frames, "candidate-shortlist-closed", |view| {
        live(view) && !view.settings.open && history(view) && view.draft == DRAFT
    })?;
    finish(&mut host, "candidate-refinish")?;
    drop(host);
    Ok(())
}

fn shortlist(view: &View) -> bool {
    matches!(
        view.settings.shortlist.as_slice(),
        [first, second]
            if first.id == "tau-replay/tau-live"
                && second.id == "tau-replay/tau-alternate"
                && first.selected
                && second.selected
    )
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
