//! In-process window check on a fresh, loopback-only profile. No driver,
//! accessibility permissions, hardware input or production application data.
use crate::Tau;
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
const PROMPT: &str = "Smoke prompt";
const REPLY: &str = "Smoke reply";
pub const TEXT: &str = "Smoke window draft";

pub fn enable(probe: Probe) {
    let _ = CHECK.set(probe);
}

pub fn attach(window: &mut Window, cx: &mut Context<Tau>) {
    let Some(&probe) = CHECK.get() else {
        return;
    };
    let busy = probe == Probe::Busy;
    window.on_next_frame(|_, _| eprintln!("smoke: frame"));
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
                            && view.projects.len() == 1
                            && view.projects[0].name == "Existing project"
                            && view.messages.is_empty() =>
                        {
                            step = 1;
                            eprintln!("smoke: project");
                        }
                        1 if view.workspace.mode.is_empty()
                            && view.can_send
                            && view.can_draft
                            && window.is_window_active()
                            && app.editor.read(cx).focus_handle(cx).is_focused(window) =>
                        {
                            eprintln!("smoke: focused");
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
                            eprintln!("smoke: sent");
                        }
                        2 if !busy
                            && view.draft == TEXT
                            && app.editor.read(cx).value().as_ref() == TEXT =>
                        {
                            eprintln!("smoke: edited");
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
                            eprintln!("smoke: streaming");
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
                            eprintln!("smoke: edited");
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
                            eprintln!("smoke: confirming");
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
                            eprintln!("smoke: cancelled");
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
                            eprintln!("smoke: idle");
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
        eprintln!("smoke: timeout");
        std::process::exit(1);
    })
    .detach();
}

pub fn drained() {
    if CHECK.get().is_some() {
        eprintln!("smoke: drained");
    }
}
