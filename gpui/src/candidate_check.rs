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

pub(crate) fn run(shared: bool) -> Result<()> {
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
    if shared {
        ensure!(shared_settings(&view), "candidate-shared-settings");
    }
    let initial_settings = view.settings.clone();
    let initial_draft = view.draft.clone();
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
    if shared {
        view = wait(&mut host, &frames, "candidate-shared-settings", |view| {
            shared_settings(view)
                && same_models(&view.settings, &initial_settings)
                && view.draft == initial_draft
                && view.model == active_model
        })?;
    } else {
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
    }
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
        live(view) && history(view, shared) && view.draft.is_empty()
    })?;
    edit(&mut host, &view, DRAFT, "candidate-draft")?;
    wait(&mut host, &frames, "candidate-saved", |view| {
        live(view) && history(view, shared) && view.draft == DRAFT
    })?;
    finish(&mut host, "candidate-finish")?;
    drop(host);
    drop(frames);

    let (mut host, frames) = Host::start().map_err(|_| anyhow!("candidate-restart"))?;
    let mut view = wait(&mut host, &frames, "candidate-restored", |view| {
        live(view) && history(view, shared) && view.draft == DRAFT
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
        (if shared {
            shared_settings(&view) && same_models(&view.settings, &initial_settings)
        } else {
            shortlist(&view)
        }) && !view.settings.dirty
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
        live(view) && !view.settings.open && history(view, shared) && view.draft == DRAFT
    })?;
    finish(&mut host, "candidate-refinish")?;
    drop(host);
    Ok(())
}

fn shared_settings(view: &View) -> bool {
    view.settings.open
        && view.settings.native
        && view.settings.shared_pi
        && view.settings.models_locked
        && !view.settings.loading
        && !view.settings.pending
        && !view.settings.dirty
        && !view.settings.can_save
        && view.settings.error.is_empty()
        && view.settings.capability_errors.models.is_empty()
        && view.settings.capability_errors.mcps.is_empty()
        && !view.settings.operations.contains_key("models")
        && view
            .settings
            .models
            .iter()
            .chain(&view.settings.shortlist)
            .all(|model| !model.can_move_up && !model.can_move_down)
        && matches!(
            view.settings.shortlist.as_slice(),
            [model] if model.id == "tau-replay/tau-live" && model.known && model.selected
        )
        && view.settings.capability_errors.providers.is_empty()
        && view.settings.providers.iter().any(|provider| {
            provider.id == "tau-replay"
                && provider.configured
                && provider.status == "apiKey"
                && !provider.can_login
                && !provider.can_logout
        })
        && view.settings.servers.len() == 2
        && view.settings.servers.iter().all(|server| {
            !server.can_toggle
                && !server.can_login
                && !server.can_logout
                && match server.id.as_str() {
                    "trial" => {
                        server.enabled && server.auth == "oauth" && server.status == "stored"
                    }
                    "disabled" => !server.enabled,
                    _ => false,
                }
        })
}

fn same_models(
    left: &crate::settings::SettingsView,
    right: &crate::settings::SettingsView,
) -> bool {
    left.models.len() == right.models.len()
        && left.shortlist.len() == right.shortlist.len()
        && left
            .models
            .iter()
            .chain(&left.shortlist)
            .zip(right.models.iter().chain(&right.shortlist))
            .all(|(left, right)| {
                left.id == right.id
                    && left.name == right.name
                    && left.provider == right.provider
                    && left.selected == right.selected
                    && left.known == right.known
                    && left.can_move_up == right.can_move_up
                    && left.can_move_down == right.can_move_down
            })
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

fn history(view: &View, shared: bool) -> bool {
    if shared {
        return matches!(
            view.messages.as_slice(),
            [user, activity @ .., assistant]
                if user.kind == "user"
                    && user.text == PROMPT
                    && assistant.kind == "assistant"
                    && assistant.text == REPLY
                    && activity.iter().all(|message| message.kind == "tool")
        );
    }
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
