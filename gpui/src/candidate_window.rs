//! In-process window check on a fresh, loopback-only profile. No driver,
//! accessibility permissions, hardware input or production application data.
use crate::{
    Tau,
    bridge::Action,
    workspace::{WorkspaceAction, WorkspaceOperation},
};
use gpui_kit::{Context, EntityInputHandler, Focusable, KeyDownEvent, Keystroke, Window};
use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    Idle,
    Busy,
    Crash,
}

static CHECK: OnceLock<Probe> = OnceLock::new();
const PROMPT: &str = "candidate prompt";
const REPLY: &str = "candidate reply";
pub const TEXT: &str = "Candidate window draft";

pub fn enable(probe: Probe) {
    let _ = CHECK.set(probe);
}

pub fn attach(window: &mut Window, cx: &mut Context<Tau>) {
    let Some(&probe) = CHECK.get() else {
        return;
    };
    let busy = probe == Probe::Busy;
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
                            if probe == Probe::Crash {
                                // Wait for the parent to inspect our direct children and kill us.
                                step = 3;
                                return;
                            }
                            app.editor.update(cx, |editor, cx| {
                                editor.replace_text_in_range(
                                    None,
                                    if busy { PROMPT } else { TEXT },
                                    window,
                                    cx,
                                )
                            });
                            step = 2;
                        }
                        2 if busy
                            && view.draft == PROMPT
                            && app.editor.read(cx).value().as_ref() == PROMPT
                            && view.can_send =>
                        {
                            app.submit(false, window, cx);
                            step = 4;
                            eprintln!("candidate: sent");
                        }
                        2 if !busy
                            && view.draft == TEXT
                            && app.editor.read(cx).value().as_ref() == TEXT =>
                        {
                            eprintln!("candidate: edited");
                            step = 3;
                            // Exercise AppKit termination, not just the menu shortcut.
                            #[cfg(target_os = "macos")]
                            cx.quit();
                            #[cfg(not(target_os = "macos"))]
                            app.request_quit(window, cx);
                        }
                        4 if view.streaming
                            && view.in_progress > 0
                            && view.can_draft
                            && view.draft.is_empty()
                            && app.editor.read(cx).value().is_empty()
                            && matches!(view.messages.as_slice(), [user, assistant]
                                if user.kind == "user" && user.text == PROMPT
                                    && assistant.kind == "assistant"
                                    && !assistant.text.is_empty()) =>
                        {
                            eprintln!("candidate: streaming");
                            app.editor.update(cx, |editor, cx| {
                                editor.replace_text_in_range(None, TEXT, window, cx)
                            });
                            step = 5;
                        }
                        5 if view.streaming
                            && view.in_progress > 0
                            && view.draft == TEXT
                            && app.editor.read(cx).value().as_ref() == TEXT =>
                        {
                            eprintln!("candidate: edited");
                            step = 6;
                            #[cfg(target_os = "macos")]
                            cx.quit();
                            #[cfg(not(target_os = "macos"))]
                            app.request_quit(window, cx);
                        }
                        6 if app.quit_open()
                            && view.streaming
                            && view.in_progress > 0
                            && view.draft == TEXT
                            && app.editor.read(cx).value().as_ref() == TEXT =>
                        {
                            eprintln!("candidate: confirming");
                            let event = KeyDownEvent {
                                keystroke: Keystroke::parse("escape").expect("valid escape key"),
                                is_held: false,
                                prefer_character_input: false,
                            };
                            if app.quit_key(&event, window, cx) {
                                step = 7;
                            }
                        }
                        7 if !app.quit_open()
                            && view.streaming
                            && view.in_progress > 0
                            && view.draft == TEXT
                            && app.editor.read(cx).value().as_ref() == TEXT =>
                        {
                            step = 8;
                            // Release the loopback server only after cancellation is observed.
                            eprintln!("candidate: cancelled");
                        }
                        8 if !view.streaming
                            && view.in_progress == 0
                            && view.can_send
                            && !app.quit_open()
                            && view.draft == TEXT
                            && app.editor.read(cx).value().as_ref() == TEXT
                            && matches!(view.messages.as_slice(), [user, assistant]
                                if user.kind == "user" && user.text == PROMPT
                                    && assistant.kind == "assistant" && assistant.text == REPLY) =>
                        {
                            step = 3;
                            eprintln!("candidate: idle");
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
    if CHECK.get().is_some() {
        eprintln!("candidate: drained");
    }
}
