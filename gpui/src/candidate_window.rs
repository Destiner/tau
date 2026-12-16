//! In-process window check on a fresh, loopback-only profile. No driver,
//! accessibility permissions, hardware input or production application data.
use crate::{
    Tau,
    bridge::Action,
    workspace::{WorkspaceAction, WorkspaceOperation},
};
use gpui_kit::{Context, EntityInputHandler, Focusable, Window};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

static CHECK: AtomicBool = AtomicBool::new(false);
pub const TEXT: &str = "Candidate window draft";

pub fn enable() {
    CHECK.store(true, Ordering::Relaxed);
}

pub fn attach(window: &mut Window, cx: &mut Context<Tau>) {
    if !CHECK.load(Ordering::Relaxed) {
        return;
    }
    cx.activate(true);
    window.activate_window();
    window.on_next_frame(|_, _| eprintln!("candidate: frame"));
    cx.spawn_in(window, async move |this, cx| {
        let start = Instant::now();
        let mut step = 0;
        while start.elapsed() < Duration::from_secs(25) {
            cx.background_executor()
                .timer(Duration::from_millis(75))
                .await;
            if this
                .update_in(cx, |app, window, cx| {
                    let view = &app.view;
                    match step {
                        0 if view.ready
                            && view.workspace.mode == "choose"
                            && !view.workspace.busy
                            && view.workspace.choices.len() == 1
                            && view.workspace.choices[0].name == "Sample" =>
                        {
                            let action = WorkspaceAction {
                                target: view.target.clone(),
                                operation: WorkspaceOperation::Choose,
                                token: view.workspace.token.clone(),
                                path: view.workspace.choices[0].path.clone(),
                                value: String::new(),
                            };
                            app.dispatch(Action::Workspace(action), cx);
                            step = 1;
                            eprintln!("candidate: project");
                        }
                        1 if view.workspace.mode.is_empty()
                            && view.can_send
                            && view.can_draft
                            && window.is_window_active()
                            && app.editor.read(cx).focus_handle(cx).is_focused(window) =>
                        {
                            eprintln!("candidate: focused");
                            app.editor.update(cx, |editor, cx| {
                                editor.replace_text_in_range(None, TEXT, window, cx)
                            });
                            step = 2;
                        }
                        2 if view.draft == TEXT && app.editor.read(cx).value().as_ref() == TEXT => {
                            eprintln!("candidate: edited");
                            step = 3;
                            // Exercise AppKit termination, not just the menu shortcut.
                            #[cfg(target_os = "macos")]
                            cx.quit();
                            #[cfg(not(target_os = "macos"))]
                            app.request_quit(window, cx);
                        }
                        _ => {}
                    }
                })
                .is_err()
            {
                return;
            }
        }
        eprintln!("candidate: timeout");
        std::process::exit(1);
    })
    .detach();
}

pub fn drained() {
    if CHECK.load(Ordering::Relaxed) {
        eprintln!("candidate: drained");
    }
}
