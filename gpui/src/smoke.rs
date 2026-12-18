use std::{
    thread,
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow, ensure};
use async_channel::{Receiver, TryRecvError};

use crate::attachments::Op;
use crate::bridge::{Action, Host, View};
use crate::files::FilesAction;
use crate::smoke_window::{self, Probe};

const PROMPT: &str = "Smoke prompt";
const REPLY: &str = "Smoke reply [sample](sample.txt)";
const SAMPLE: &str = "trial checkout content";
const DRAFT: &str = "Smoke saved draft";
const PROVIDER: &str = "openai";
const SYNTHETIC_KEY: &str = "tau-smoke-provider-key-synthetic-only";
const TIMEOUT: Duration = Duration::from_secs(15);

// This module is not linked into the installed app. The harness clears the
// environment and supplies a disposable HOME with ordinary Tau/Pi files.
pub(crate) fn start() -> bool {
    if let Ok(window) = probe() {
        return window;
    }
    eprintln!("smoke: failed");
    std::process::exit(1)
}

fn probe() -> Result<bool> {
    use std::{env, path::PathBuf};
    let home = PathBuf::from(env::var_os("HOME").ok_or_else(|| anyhow!("home"))?);
    let root = home.parent().ok_or_else(|| anyhow!("root"))?;
    let mode = env::args().nth(1);
    let expected = (mode.as_deref() != Some("--session")).then(|| home.join("Custom Pi/agent"));
    ensure!(
        home.canonicalize()? == home
            && root
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("tau-gpui-smoke-"))
            && home == root.join("home")
            && env::var_os("PI_CODING_AGENT_DIR").map(PathBuf::from) == expected
            && env::var("PI_OFFLINE").as_deref() == Ok("1")
            && tau_lib::Runtime::desktop_directory().is_ok_and(|dir| dir.starts_with(&home))
            && home.join("Code/Sample/sample.txt").is_file(),
        "fixture"
    );
    match mode.as_deref() {
        Some("--window") => smoke_window::enable(Probe::Idle),
        Some("--busy") => smoke_window::enable(Probe::Busy),
        Some("--crash") => smoke_window::enable(Probe::Crash),
        Some("--session") => {
            run()?;
            eprintln!("smoke: complete");
            return Ok(false);
        }
        _ => anyhow::bail!("fixture"),
    }
    Ok(true)
}

fn run() -> Result<()> {
    let (mut host, frames) = Host::start().map_err(|_| anyhow!("start"))?;
    let mut view = wait(&mut host, &frames, "ready", |view| {
        live(view) && view.messages.len() == 2
    })?;
    ensure!(
        view.projects.len() == 1
            && view.projects[0].name == "Existing project"
            && view.projects[0]
                .sessions
                .iter()
                .any(|s| s.row.selected && s.row.id == "11111111-1111-4111-8111-111111111111")
            && view.messages[0].text == "Earlier prompt"
            && view.messages[1].text == "Earlier reply"
            && view.draft.is_empty(),
        "ready"
    );

    send(
        &mut host,
        Action::Settings(view.settings.action(&view.target, "open")),
        &view,
        "settings-open",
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
        "settings"
    );
    ensure!(
        matches!(
            view.settings.shortlist.as_slice(),
            [model] if model.id == "tau-replay/tau-live" && model.selected
        ) && view.settings.models.iter().any(|model| {
            model.id == "tau-replay/tau-alternate" && model.known && !model.selected
        }),
        "shortlist-initial"
    );
    ensure!(settings(&view), "settings");
    let active_model = view.model.clone();
    send(
        &mut host,
        Action::Settings(
            view.settings
                .action(&view.target, "model-toggle")
                .item("tau-replay/tau-alternate"),
        ),
        &view,
        "shortlist-add",
    )?;
    view = wait(&mut host, &frames, "shortlist-saved", |view| {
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
        "shortlist-saved"
    );
    ensure!(provider(&view, false), "provider-eligible");
    send(
        &mut host,
        Action::Settings(
            view.settings
                .action(&view.target, "provider-key")
                .item(PROVIDER),
        ),
        &view,
        "provider-open",
    )?;
    view = wait(&mut host, &frames, "provider-form", |view| {
        view.settings.provider_form.as_ref().is_some_and(|form| {
            form.provider == PROVIDER && form.kind == "key" && !form.token.is_empty()
        })
    })?;
    let token = view.settings.provider_form.as_ref().unwrap().token.clone();
    send(
        &mut host,
        Action::Settings(
            view.settings
                .action(&view.target, "provider-submit")
                .item(PROVIDER)
                .form_token(&token)
                .value(SYNTHETIC_KEY),
        ),
        &view,
        "provider-submit",
    )?;
    view = wait(&mut host, &frames, "provider-saved", |view| {
        provider(view, true) && view.settings.provider_form.is_none()
    })?;
    ensure!(settings(&view), "provider-saved");
    send(
        &mut host,
        Action::Settings(view.settings.action(&view.target, "escape")),
        &view,
        "settings-close",
    )?;
    view = wait(&mut host, &frames, "models", |v| {
        live(v) && !v.settings.open
    })?;
    view = attach_sample(&mut host, &frames, view)?;
    edit(&mut host, &view, PROMPT, "edit")?;
    view = wait(&mut host, &frames, "edited", |view| {
        live(view) && view.draft == PROMPT
    })?;
    let action = Action::Send {
        target: view.target.clone(),
        attachment_revision: view.attachments.revision.clone(),
        text: PROMPT.into(),
        follow_up: false,
    };
    send(&mut host, action, &view, "submit")?;
    view = wait(&mut host, &frames, "reply", |view| {
        live(view) && history(view) && view.draft.is_empty()
    })?;
    let path = format!("{}/sample.txt", view.project);
    ensure!(
        view.files.enabled && view.attachments.files.is_empty(),
        "sent"
    );
    let open = FilesAction {
        target: view.target.clone(),
        path: path.clone(),
        token: String::new(),
        verb: "open".into(),
    };
    send(&mut host, Action::Files(open), &view, "open-file")?;
    view = wait(&mut host, &frames, "file-preview", |v| {
        v.files
            .preview
            .as_ref()
            .is_some_and(|p| p.status == "text" && p.text == SAMPLE && p.path == path)
    })?;
    let close = FilesAction {
        target: view.target.clone(),
        path,
        token: view.files.preview.as_ref().unwrap().token.clone(),
        verb: "close".into(),
    };
    send(&mut host, Action::Files(close), &view, "close-file")?;
    view = wait(&mut host, &frames, "file-closed", |v| {
        live(v) && v.files.preview.is_none()
    })?;
    view = attach_sample(&mut host, &frames, view)?;
    edit(&mut host, &view, DRAFT, "draft")?;
    wait(&mut host, &frames, "saved", |view| {
        live(view) && history(view) && view.draft == DRAFT
    })?;
    finish(&mut host, "finish")?;
    drop(host);
    drop(frames);

    let (mut host, frames) = Host::start().map_err(|_| anyhow!("restart"))?;
    let mut view = wait(&mut host, &frames, "restored", |view| {
        live(view) && history(view) && view.draft == DRAFT && attached(view)
    })?;
    ensure!(
        view.projects.len() == 1 && view.projects[0].name == "Existing project",
        "restored"
    );
    send(
        &mut host,
        Action::Settings(view.settings.action(&view.target, "open")),
        &view,
        "shortlist-reopen",
    )?;
    view = wait(&mut host, &frames, "shortlist-restored", |view| {
        view.settings.open
            && view.settings.native
            && !view.settings.loading
            && !view.settings.pending
            && (!view.settings.version.is_empty() || !view.settings.error.is_empty())
    })?;
    ensure!(
        shortlist(&view)
            && settings(&view)
            && !view.settings.dirty
            && view.settings.error.is_empty()
            && view.settings.capability_errors.models.is_empty()
            && view.model == active_model,
        "shortlist-restored"
    );
    ensure!(provider(&view, true), "provider-restored");
    eprintln!("smoke: provider-restored");
    for cancelled in [true, false] {
        send(
            &mut host,
            Action::Settings(
                view.settings
                    .action(&view.target, "provider-logout")
                    .item(PROVIDER),
            ),
            &view,
            "provider-remove",
        )?;
        view = wait(&mut host, &frames, "provider-confirmation", |view| {
            view.settings
                .confirmation
                .as_ref()
                .is_some_and(|confirmation| {
                    confirmation.kind == "provider-logout"
                        && confirmation.id == PROVIDER
                        && !confirmation.token.is_empty()
                })
        })?;
        ensure!(provider(&view, true), "provider-confirmation");
        let token = view.settings.confirmation.as_ref().unwrap().token.clone();
        send(
            &mut host,
            Action::Settings(
                view.settings
                    .action(&view.target, if cancelled { "cancel" } else { "confirm" })
                    .value(&token),
            ),
            &view,
            "provider-decision",
        )?;
        view = wait(
            &mut host,
            &frames,
            if cancelled {
                "provider-cancelled"
            } else {
                "provider-removed"
            },
            |view| view.settings.confirmation.is_none() && provider(view, cancelled),
        )?;
        ensure!(settings(&view), "provider-preserved");
    }
    send(
        &mut host,
        Action::Settings(view.settings.action(&view.target, "escape")),
        &view,
        "shortlist-reclose",
    )?;
    wait(&mut host, &frames, "shortlist-closed", |view| {
        live(view) && !view.settings.open && history(view) && view.draft == DRAFT
    })?;
    finish(&mut host, "refinish")?;
    drop(host);
    Ok(())
}

fn attached(view: &View) -> bool {
    matches!(view.attachments.files.as_slice(), [file]
        if !file.pending && file.error.is_empty() && file.name == "sample.txt"
        && file.size == SAMPLE.len() as u64 && file.excerpt == SAMPLE)
}

fn attach_sample(host: &mut Host, frames: &Receiver<View>, view: View) -> Result<View> {
    ensure!(view.attachments.can_attach, "attach");
    let mut action = view.attachments.action(Op::Add, "");
    action.paths.push(format!("{}/sample.txt", view.project));
    send(host, Action::Attachments(action), &view, "attach")?;
    wait(host, frames, "attached", |v| live(v) && attached(v))
}

fn provider(view: &View, configured: bool) -> bool {
    view.settings.open
        && view.settings.provider_management
        && !view.settings.loading
        && !view.settings.pending
        && view.settings.error.is_empty()
        && view.settings.capability_errors.providers.is_empty()
        && view
            .settings
            .operations
            .get("provider:openai")
            .is_none_or(|operation| {
                !operation.pending && !operation.uncertain && operation.error.is_empty()
            })
        && view.settings.providers.iter().any(|provider| {
            provider.id == PROVIDER
                && provider.configured == configured
                && provider.can_logout == configured
                && if configured {
                    provider.status == "apiKey"
                } else {
                    provider.can_use_api_key
                }
        })
}

fn settings(view: &View) -> bool {
    view.settings.open
        && view.settings.native
        && !view.settings.models_locked
        && view.settings.capability_errors.mcps.is_empty()
        && view.settings.capability_errors.providers.is_empty()
        && view.settings.providers.iter().any(|provider| {
            provider.id == "tau-replay"
                && provider.configured
                && provider.status == "apiKey"
                && !provider.can_login
                && !provider.can_use_api_key
                && provider.can_logout
        })
        && view.settings.servers.len() == 2
        && view.settings.servers.iter().all(|server| {
            server.can_toggle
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
        [first, second, user, activity @ .., assistant]
            if first.text == "Earlier prompt"
                && second.text == "Earlier reply"
                && user.kind == "user"
                && user.details.display.as_deref() == Some(PROMPT)
                && assistant.kind == "assistant"
                && assistant.text == REPLY
                && activity.iter().all(|message| message.kind == "tool")
    )
}

fn wait(
    host: &mut Host,
    frames: &Receiver<View>,
    stage: &'static str,
    accept: impl Fn(&View) -> bool,
) -> Result<View> {
    eprintln!("smoke: {stage}");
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
