use gpui_kit::{
    AnyElement, Context, FocusHandle, FontWeight, KeyDownEvent, MouseButton, Role, TestSupportExt,
    Window, base::FocusTrapElement, div, prelude::*, px, rgb,
};

use crate::{
    Tau,
    theme::{Size, Theme, Tone},
    tooltip::Hint,
};

#[derive(Default)]
struct QuitRequest {
    session_count: Option<usize>,
}

impl QuitRequest {
    fn request(&mut self, in_progress: usize, send_pending: bool) -> bool {
        if self.session_count.is_some() {
            return false;
        }
        let count = in_progress.max(usize::from(send_pending));
        if count == 0 {
            return true;
        }
        self.session_count = Some(count);
        false
    }

    fn description(&self) -> String {
        match self.session_count {
            Some(1) => "One session is still in progress.".into(),
            Some(count) => format!("{count} sessions are still in progress."),
            None => String::new(),
        }
    }
}

pub struct QuitUi {
    request: QuitRequest,
    modal: FocusHandle,
    confirm: FocusHandle,
    cancel: FocusHandle,
    return_focus: Option<FocusHandle>,
    return_target: String,
    return_feedback: bool,
}

impl QuitUi {
    pub fn new(window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let entity = cx.weak_entity();
        window.on_window_should_close(cx, move |window, cx| {
            entity
                .update(cx, |this, cx| this.allow_window_close(window, cx))
                .unwrap_or(true)
        });
        Self {
            request: QuitRequest::default(),
            modal: cx.focus_handle(),
            confirm: cx.focus_handle(),
            cancel: cx.focus_handle(),
            return_focus: None,
            return_target: String::new(),
            return_feedback: false,
        }
    }
}

impl Tau {
    pub fn quit_open(&self) -> bool {
        self.quit_ui.request.session_count.is_some()
    }

    fn allow_window_close(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let was_open = self.quit_open();
        // Dispatch acknowledgement can lag the first send. Never mistake that
        // interval for an idle app, including a newly created session.
        let pending = self.host.is_some() && self.pending_send > self.view.ack;
        let allowed = self.quit_ui.request.request(self.view.in_progress, pending);
        if !allowed && !was_open {
            self.quit_ui.return_focus = window.focused(cx);
            self.quit_ui.return_target = self.view.target.clone();
            self.quit_ui.return_feedback = self.feedback_modal_open();
            self.queue_ui.hide_preview();
            self.hints.dismiss();
            self.quit_ui.confirm.focus(window, cx);
            cx.notify();
        }
        allowed
    }

    pub fn request_quit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.allow_window_close(window, cx) {
            cx.quit();
        }
    }

    fn cancel_quit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.quit_ui.request.session_count = None;
        let focus = self.quit_ui.return_focus.take();
        let same_context = self.quit_ui.return_target == self.view.target
            && self.quit_ui.return_feedback == self.feedback_modal_open();
        if let Some(focus) = focus.filter(|focus| same_context && focus.is_rendered(window)) {
            focus.focus(window, cx);
        } else if !self.feedback_modal_open() && self.picker.is_none() {
            self.focus_editor(window, cx);
        }
        cx.notify();
    }

    // Run after other focus reconciliation. The guard owns the topmost layer.
    pub fn sync_quit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.quit_open() && !self.quit_ui.modal.contains_focused(window, cx) {
            self.quit_ui.confirm.focus(window, cx);
        }
    }

    pub fn quit_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let key = &event.keystroke;
        let shortcut = key.modifiers.secondary(cx)
            && key.modifiers.number_of_modifiers() == 1
            && matches!(key.key.as_str(), "q" | "w");
        if !self.quit_open() && !shortcut {
            return false;
        }
        if !event.is_held {
            if shortcut {
                // Repeated quit requests must never become confirmation.
                self.request_quit(window, cx);
            } else {
                match key.key.as_str() {
                    "escape" => self.cancel_quit(window, cx),
                    "tab" => {
                        if self.quit_ui.cancel.is_focused(window) {
                            self.quit_ui.confirm.focus(window, cx);
                        } else {
                            self.quit_ui.cancel.focus(window, cx);
                        }
                    }
                    "enter"
                        if key.modifiers.secondary(cx)
                            || self.quit_ui.confirm.is_focused(window) =>
                    {
                        cx.quit()
                    }
                    "space" if self.quit_ui.confirm.is_focused(window) => cx.quit(),
                    "enter" | "space" if self.quit_ui.cancel.is_focused(window) => {
                        self.cancel_quit(window, cx);
                    }
                    _ => {}
                }
            }
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn quit_overlay(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.quit_open() {
            return None;
        }
        let cancel = theme
            .action("quit-cancel", "Cancel", Tone::Secondary, Size::Md, false)
            .on_click(cx.listener(|this, _, window, cx| this.cancel_quit(window, cx)));
        let cancel = self.hints.attach(
            cancel,
            "quit-cancel",
            self.quit_ui.cancel.clone(),
            Hint::new("Cancel"),
            window,
            cx,
        );
        let confirm = theme
            .action("quit-confirm", "Quit", Tone::Primary, Size::Md, false)
            .on_click(cx.listener(|_, _, _, cx| cx.quit()));
        let confirm = self.hints.attach(
            confirm,
            "quit-confirm",
            self.quit_ui.confirm.clone(),
            Hint::new("Quit").shortcut("⌘↵", "Ctrl+Enter"),
            window,
            cx,
        );
        Some(
            theme
                .modal(window)
                .id("quit-confirmation-overlay")
                .test_support()
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(
                    div()
                        .id("quit-confirmation")
                        .test_support()
                        .role(Role::AlertDialog)
                        .aria_label("Quit Tau?")
                        .focus_trap("quit-confirmation", &self.quit_ui.modal)
                        .tab_stop(false)
                        .w_full()
                        .max_w(px(360.))
                        .max_h_full()
                        .flex()
                        .flex_col()
                        .p(px(16.))
                        .rounded(px(8.))
                        .bg(rgb(theme.raised))
                        .text_color(rgb(theme.text))
                        .border_1()
                        .border_color(theme.border)
                        .shadow(vec![theme.strong_shadow()])
                        .child(
                            div()
                                .text_size(px(12.))
                                .line_height(px(15.))
                                .font_weight(FontWeight::MEDIUM)
                                .child("Quit Tau?"),
                        )
                        .child(
                            div()
                                .mt(px(8.))
                                .text_size(px(11.))
                                .line_height(px(15.95))
                                .text_color(rgb(theme.muted))
                                .child(self.quit_ui.request.description()),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_shrink_0()
                                .justify_end()
                                .gap(px(8.))
                                .mt(px(16.))
                                .child(cancel)
                                .child(confirm),
                        ),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::QuitRequest;

    #[test]
    fn idle_close_does_not_show_confirmation() {
        let mut state = QuitRequest::default();
        assert!(state.request(0, false));
        assert_eq!(state.session_count, None);
    }

    #[test]
    fn background_and_queued_sessions_are_counted() {
        let mut state = QuitRequest::default();
        assert!(!state.request(3, false));
        assert_eq!(state.description(), "3 sessions are still in progress.");
    }

    #[test]
    fn unacknowledged_first_submit_is_not_idle() {
        let mut state = QuitRequest::default();
        assert!(!state.request(0, true));
        assert_eq!(state.description(), "One session is still in progress.");
    }

    #[test]
    fn repeated_requests_never_confirm_or_replace_snapshot() {
        let mut state = QuitRequest::default();
        assert!(!state.request(2, false));
        assert!(!state.request(0, false));
        assert_eq!(state.session_count, Some(2));
        state.session_count = None;
        assert!(state.request(0, false));
    }
}
