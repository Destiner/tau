use gpui_kit::{
    AnyElement, Context, FocusHandle, FontWeight, KeyDownEvent, MouseButton, Role, TestSupportExt,
    Window, base::FocusTrapElement, div, prelude::*, px, rgb,
};

use crate::{
    Tau,
    bridge::Action,
    theme::{Size, Theme, Tone},
    tooltip::Hint,
    workspace::WorkspaceOperation,
};

#[derive(Default)]
struct PendingDispatch {
    epoch: u64,
    sequence: u64,
}

impl PendingDispatch {
    fn pending(&self, epoch: u64, ack: u64) -> bool {
        self.epoch == epoch && self.sequence > ack
    }
}

fn requires_ack(action: &Action) -> bool {
    match action {
        Action::Workspace(action) => action.operation != WorkspaceOperation::Edit,
        Action::Settings(_) => true,
        _ => false,
    }
}

#[derive(Default)]
struct QuitRequest {
    session_count: Option<usize>,
    settings_at_risk: bool,
    operation_pending: bool,
}

impl QuitRequest {
    fn request(&mut self, in_progress: usize, send_pending: bool) -> bool {
        if self.session_count.is_some() {
            return false;
        }
        let count = in_progress.max(usize::from(send_pending));
        if count == 0 && !self.settings_at_risk && !self.operation_pending {
            return true;
        }
        self.session_count = Some(count);
        false
    }

    fn description(&self) -> String {
        match self.session_count {
            Some(1) => "One session is still in progress.".into(),
            Some(0) => String::new(),
            Some(count) => format!("{count} sessions are still in progress."),
            None => String::new(),
        }
    }
}

pub struct QuitUi {
    request: QuitRequest,
    dispatch: PendingDispatch,
    modal: FocusHandle,
    confirm: FocusHandle,
    cancel: FocusHandle,
    return_focus: Option<FocusHandle>,
    return_target: String,
    return_feedback: bool,
    return_settings: String,
    return_workspace: String,
    return_remote: String,
    return_feature: bool,
}

impl QuitUi {
    pub fn new(window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let entity = cx.weak_entity();
        window.on_window_should_close(cx, move |window, cx| {
            // Keep the last window alive until the final saves are confirmed.
            entity
                .update(cx, |this, cx| this.request_quit(window, cx))
                .is_err()
        });
        Self {
            request: QuitRequest::default(),
            dispatch: PendingDispatch::default(),
            modal: cx.focus_handle(),
            confirm: cx.focus_handle(),
            cancel: cx.focus_handle(),
            return_focus: None,
            return_target: String::new(),
            return_feedback: false,
            return_settings: String::new(),
            return_workspace: String::new(),
            return_remote: String::new(),
            return_feature: false,
        }
    }
}

impl Tau {
    pub fn quit_open(&self) -> bool {
        self.quit_ui.request.session_count.is_some()
    }

    // Call immediately before dispatch moves the action into the host. A failed
    // send disconnects the host, so it cannot leave a phantom pending operation.
    pub fn track_quit_action(&mut self, action: &Action) {
        if self.host_phase == crate::HostPhase::Running
            && requires_ack(action)
            && let Some(host) = &self.host
        {
            self.quit_ui.dispatch = PendingDispatch {
                epoch: self.host_epoch,
                sequence: host.sent.saturating_add(1),
            };
        }
    }

    pub fn quit_dispatch_pending(&self) -> bool {
        self.quit_dispatch_pending_at(self.view.ack)
    }

    pub fn quit_dispatch_pending_at(&self, ack: u64) -> bool {
        self.host.is_some() && self.quit_ui.dispatch.pending(self.host_epoch, ack)
    }

    fn quit_operation_pending(&self) -> bool {
        let unacknowledged = self
            .host
            .as_ref()
            .is_some_and(|host| host.sent > self.view.ack);
        self.quit_dispatch_pending()
            || self.view.workspace.busy
            || (self.workspace_open() && unacknowledged)
            || self.view.settings.quit_pending()
            || (self.view.settings.open && unacknowledged)
    }

    fn confirm_quit(&mut self, cx: &mut Context<Self>) {
        // Recheck live state: a previously idle operation may now be pending.
        if self.quit_open() && !self.quit_operation_pending() {
            self.quit_ui.request = QuitRequest::default();
            self.shutdown_host(true, cx);
        }
    }

    fn allow_window_close(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let was_open = self.quit_open();
        if !was_open {
            self.quit_ui.request.settings_at_risk =
                self.view.settings.quit_at_risk() || self.host_phase == crate::HostPhase::Unsafe;
            self.quit_ui.request.operation_pending = self.quit_operation_pending();
        }
        // Dispatch acknowledgement can lag the first send. Never mistake that
        // interval for an idle app, including a newly created session.
        let pending = self.host.is_some() && self.pending_send > self.view.ack;
        let allowed = self.quit_ui.request.request(self.view.in_progress, pending);
        if !allowed && !was_open {
            self.quit_ui.return_focus = window.focused(cx);
            self.quit_ui.return_target = self.view.target.clone();
            self.quit_ui.return_feedback = self.feedback_modal_open();
            self.quit_ui.return_settings = self.view.settings.token.clone();
            self.quit_ui.return_workspace = self.view.workspace.token.clone();
            self.quit_ui.return_remote = self.view.remote.token.clone();
            self.quit_ui.return_feature = self.feature_modal();
            self.queue_ui.hide_preview();
            self.hints.dismiss();
            if self.quit_ui.request.settings_at_risk || self.quit_operation_pending() {
                self.quit_ui.cancel.focus(window, cx);
            } else {
                self.quit_ui.confirm.focus(window, cx);
            }
            cx.notify();
        }
        allowed
    }

    pub fn request_quit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.allow_window_close(window, cx) {
            self.shutdown_host(true, cx);
        }
    }

    fn cancel_quit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(feature = "app")]
        {
            self.updates.restart = false;
        }
        self.quit_ui.request = QuitRequest::default();
        let focus = self.quit_ui.return_focus.take();
        let same_context = self.quit_ui.return_target == self.view.target
            && self.quit_ui.return_feedback == self.feedback_modal_open()
            && self.quit_ui.return_settings == self.view.settings.token
            && self.quit_ui.return_workspace == self.view.workspace.token
            && self.quit_ui.return_remote == self.view.remote.token
            && self.quit_ui.return_feature == self.feature_modal();
        if let Some(focus) = focus.filter(|focus| {
            same_context
                && (focus.is_rendered(window)
                    || self.settings_open() && self.settings_owns_focus(focus))
        }) {
            focus.focus(window, cx);
        } else if self.settings_open() {
            self.restore_settings_focus(window, cx);
        } else if self.workspace_open() {
            self.restore_workspace_focus(window, cx);
        } else if !self.feedback_modal_open() && self.picker.is_none() && !self.feature_modal() {
            self.focus_editor(window, cx);
        }
        cx.notify();
    }

    // Run after other focus reconciliation. The guard owns the topmost layer.
    pub fn sync_quit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.quit_open()
            && (!self.quit_ui.modal.contains_focused(window, cx)
                || (self.quit_operation_pending() && self.quit_ui.confirm.is_focused(window)))
        {
            if self.quit_operation_pending() || self.quit_ui.request.settings_at_risk {
                self.quit_ui.cancel.focus(window, cx);
            } else {
                self.quit_ui.confirm.focus(window, cx);
            }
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
                        if self.quit_ui.cancel.is_focused(window) && !self.quit_operation_pending()
                        {
                            self.quit_ui.confirm.focus(window, cx);
                        } else {
                            self.quit_ui.cancel.focus(window, cx);
                        }
                    }
                    "enter"
                        if key.modifiers.secondary(cx)
                            || self.quit_ui.confirm.is_focused(window) =>
                    {
                        self.confirm_quit(cx)
                    }
                    "space" if self.quit_ui.confirm.is_focused(window) => self.confirm_quit(cx),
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
        let pending = self.quit_operation_pending();
        let unsafe_exit = self.host_phase == crate::HostPhase::Unsafe;
        #[cfg(feature = "app")]
        let restart = self.updates.restart;
        #[cfg(not(feature = "app"))]
        let restart = false;
        let title = if restart {
            "Restart Tau to update?"
        } else {
            "Quit Tau?"
        };
        let confirm_label = if restart {
            "Restart"
        } else if unsafe_exit {
            "Quit Anyway"
        } else {
            "Quit"
        };
        let confirm = theme
            .action(
                "quit-confirm",
                confirm_label,
                Tone::Primary,
                Size::Md,
                pending,
            )
            .on_click(cx.listener(|this, _, _, cx| this.confirm_quit(cx)));
        let mut description = self.quit_ui.request.description();
        let qualification = if unsafe_exit {
            "Tau could not confirm the last save. Quitting may discard unsaved work."
        } else if pending {
            "An operation is still pending. Wait for it to finish before quitting."
        } else if self.view.settings.provider_form.is_some() {
            "Quitting will cancel sign-in. A change already sent to Pi may still finish."
        } else if self.view.settings.quit_at_risk() {
            "Settings have unsaved changes or unresolved failures. Quitting may discard changes. Cancel to review them."
        } else if self.quit_ui.request.operation_pending {
            "The operation has finished. You can quit now."
        } else {
            ""
        };
        if !description.is_empty() && !qualification.is_empty() {
            description.push(' ');
        }
        description.push_str(qualification);
        let confirm = self.hints.attach(
            confirm,
            "quit-confirm",
            self.quit_ui.confirm.clone(),
            Hint::new(confirm_label).shortcut("⌘↵", "Ctrl+Enter"),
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
                        .aria_label(title)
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
                                .child(title),
                        )
                        .child(
                            div()
                                .mt(px(8.))
                                .text_size(px(11.))
                                .line_height(px(15.95))
                                .text_color(rgb(theme.muted))
                                .child(description),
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
    use super::{PendingDispatch, QuitRequest, requires_ack};
    use crate::{
        bridge::Action,
        workspace::{WorkspaceAction, WorkspaceOperation},
    };

    fn workspace(operation: WorkspaceOperation) -> Action {
        Action::Workspace(WorkspaceAction {
            target: "synthetic-target".into(),
            operation,
            token: "synthetic-token".into(),
            path: String::new(),
            value: String::new(),
        })
    }

    #[test]
    fn workspace_actions_are_guarded_before_the_first_view() {
        for operation in [
            WorkspaceOperation::Open,
            WorkspaceOperation::Remove,
            WorkspaceOperation::Confirm,
            WorkspaceOperation::Choose,
            WorkspaceOperation::Retry,
            WorkspaceOperation::Close,
        ] {
            assert!(requires_ack(&workspace(operation)));
        }
        assert!(!requires_ack(&workspace(WorkspaceOperation::Edit)));
        assert!(requires_ack(&Action::Settings(Default::default())));
    }

    #[test]
    fn local_draft_edits_do_not_force_confirmation() {
        assert!(!requires_ack(&Action::Edit {
            owner: "synthetic-owner".into(),
            text: String::new(),
            after_send: false,
        }));
    }

    #[test]
    fn pending_dispatch_waits_for_ack_but_not_a_replacement_host() {
        let pending = PendingDispatch {
            epoch: 4,
            sequence: 8,
        };
        assert!(pending.pending(4, 7));
        assert!(!pending.pending(4, 8));
        assert!(!pending.pending(4, 9));
        assert!(!pending.pending(5, 0));
    }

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
    fn settings_risk_guards_an_idle_close_without_claiming_session_activity() {
        let mut state = QuitRequest {
            settings_at_risk: true,
            ..Default::default()
        };
        assert!(!state.request(0, false));
        assert_eq!(state.session_count, Some(0));
        assert_eq!(state.description(), "");
    }

    #[test]
    fn pending_workspace_guards_an_idle_close() {
        let mut state = QuitRequest {
            operation_pending: true,
            ..Default::default()
        };
        assert!(!state.request(0, false));
        assert!(!state.request(0, false));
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
