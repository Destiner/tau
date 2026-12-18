use gpui_kit::{
    AnyElement, App, Context, FocusHandle, FontWeight, KeyDownEvent, MouseButton, Role,
    ScrollHandle, TestSupportExt, Window, base::FocusTrapElement, div, prelude::*, px, rgb,
};

use crate::{
    HostPhase, Tau,
    bridge::Action,
    theme::{Size, Theme, Tone},
    tooltip::Hint,
};

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FeedbackView {
    pub incident: Option<Incident>,
    pub modal: bool,
    pub busy: bool,
    pub remote: bool,
    pub can_retry: bool,
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Incident {
    pub id: u64,
    pub title: String,
    pub message: String,
    pub action: String,
}

impl FeedbackView {
    pub fn recovering(&self) -> bool {
        self.incident
            .as_ref()
            .is_some_and(|i| i.action == "reconnect")
    }
}

impl Incident {
    fn dismissible(&self) -> bool {
        self.action != "initialize" && self.action != "reload"
    }
}

pub struct FeedbackUi {
    modal: FocusHandle,
    action: FocusHandle,
    close: FocusHandle,
    scroll: ScrollHandle,
    shown: Option<String>,
    origin: Option<(String, FocusHandle)>,
}

impl FeedbackUi {
    pub fn new(cx: &App) -> Self {
        Self {
            modal: cx.focus_handle(),
            action: cx.focus_handle(),
            close: cx.focus_handle(),
            scroll: ScrollHandle::new(),
            shown: None,
            origin: None,
        }
    }
}

impl Tau {
    pub fn feedback_modal_open(&self) -> bool {
        self.host.is_none() || self.view.feedback_state.modal
    }

    // Run after ordinary frame focus handling, including on host disconnect.
    // Progress updates to the same incident must not reclaim unrelated focus.
    pub fn sync_feedback(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let token = if self.host.is_none() {
            Some(
                if self.host_phase == HostPhase::Stopped {
                    "host-stopped"
                } else {
                    "host-closing"
                }
                .to_owned(),
            )
        } else if self.view.feedback_state.modal {
            self.view
                .feedback_state
                .incident
                .as_ref()
                .map(|incident| format!("{}:{}", self.view.target, incident.id))
        } else {
            None
        };
        if token == self.feedback_ui.shown {
            return;
        }
        let was_open = self.feedback_ui.shown.is_some();
        let owned_focus = self.feedback_ui.modal.contains_focused(window, cx);
        self.feedback_ui.shown = token;
        if self.feedback_ui.shown.is_some() {
            if !was_open {
                self.feedback_ui.origin = window
                    .focused(cx)
                    .map(|focus| (self.view.target.clone(), focus));
            }
            self.picker = None;
            self.queue_ui.hide_preview();
            self.hints.dismiss();
            self.feedback_ui.scroll.scroll_to_item(0);
            let state = &self.view.feedback_state;
            if self.host_phase == HostPhase::Stopped {
                self.feedback_ui.action.focus(window, cx);
            } else if self.host.is_none() || state.busy {
                self.feedback_ui.modal.focus(window, cx);
            } else if state
                .incident
                .as_ref()
                .is_some_and(|i| i.action == "initialize")
            {
                self.feedback_ui.action.focus(window, cx);
            } else if state.incident.as_ref().is_some_and(Incident::dismissible) {
                self.feedback_ui.close.focus(window, cx);
            } else {
                self.feedback_ui.modal.focus(window, cx);
            }
        } else if was_open {
            let origin = self.feedback_ui.origin.take();
            if owned_focus && self.picker.is_none() && !self.quit_open() {
                if let Some((_, focus)) = origin.filter(|(target, f)| {
                    *target == self.view.target && *f != self.root_focus && f.is_rendered(window)
                }) {
                    focus.focus(window, cx);
                } else if !self.projects_open() {
                    self.focus_editor(window, cx);
                }
            }
        }
    }

    fn feedback_operation(&mut self, operation: &str, cx: &mut Context<Self>) {
        if self.host.is_none() || !self.view.feedback_state.modal || self.view.feedback_state.busy {
            return;
        }
        let Some(incident) = &self.view.feedback_state.incident else {
            return;
        };
        if (operation == "dismiss" && !incident.dismissible())
            || (operation == "initialize" && incident.action != "initialize")
        {
            return;
        }
        self.dispatch(
            Action::Feedback {
                target: self.view.target.clone(),
                incident: incident.id,
                operation: operation.to_owned(),
            },
            cx,
        );
    }

    pub fn feedback_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.feedback_modal_open() {
            return false;
        }
        let key = &event.keystroke;
        if !event.is_held {
            match key.key.as_str() {
                "enter" | "space"
                    if self.host_phase == HostPhase::Stopped
                        && (key.modifiers.number_of_modifiers() == 0
                            || key.modifiers.secondary(cx)) =>
                {
                    self.restart_host(window, cx)
                }
                "escape" => self.feedback_operation("dismiss", cx),
                "tab" => {
                    let state = &self.view.feedback_state;
                    if self.host_phase == HostPhase::Stopped {
                        self.feedback_ui.action.focus(window, cx);
                    } else if self.host.is_some() && !state.busy {
                        if state
                            .incident
                            .as_ref()
                            .is_some_and(|i| i.action == "initialize")
                        {
                            self.feedback_ui.action.focus(window, cx);
                        } else if state.incident.as_ref().is_some_and(Incident::dismissible) {
                            self.feedback_ui.close.focus(window, cx);
                        } else {
                            self.feedback_ui.modal.focus(window, cx);
                        }
                    } else {
                        self.feedback_ui.modal.focus(window, cx);
                    }
                }
                "enter"
                    if key.modifiers.secondary(cx)
                        || self.feedback_ui.action.is_focused(window) =>
                {
                    self.feedback_operation("initialize", cx);
                }
                "enter" | "space" if self.feedback_ui.close.is_focused(window) => {
                    self.feedback_operation("dismiss", cx);
                }
                "space" if self.feedback_ui.action.is_focused(window) => {
                    self.feedback_operation("initialize", cx);
                }
                _ => {}
            }
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn recovery_status(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let state = &self.view.feedback_state;
        let incident = state
            .incident
            .as_ref()
            .filter(|i| i.action == "reconnect")?;
        let label = match (state.remote, state.busy) {
            (true, true) => "Reconnecting…",
            (true, false) => "Reconnect",
            (false, true) => "Retrying…",
            (false, false) => "Retry",
        };
        let disabled = !state.can_retry || state.busy || self.host.is_none();
        let target = self.view.target.clone();
        let retry = theme
            .action("retry", label, Tone::Ghost, Size::Sm, disabled)
            .on_click(cx.listener(move |this, _, window, cx| {
                if this.host.is_some()
                    && this.view.target == target
                    && this.view.feedback_state.can_retry
                    && !this.view.feedback_state.busy
                {
                    this.dispatch(
                        Action::Retry {
                            target: target.clone(),
                        },
                        cx,
                    );
                    this.root_focus.focus(window, cx);
                }
            }));
        let retry = self
            .hints
            .button(retry, "retry", Hint::new(label), window, cx);
        Some(
            div()
                .id("recovery-status")
                .test_support()
                .role(Role::Status)
                .w_full()
                .justify_center()
                .min_h(px(54.))
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(8.))
                .pl(px(6.))
                .pr(px(8.))
                .pt(px(6.))
                .pb(px(8.))
                .line_height(px(15.95))
                .text_size(px(11.))
                .text_color(rgb(theme.muted))
                .child(
                    div()
                        .size(px(6.))
                        .flex_shrink_0()
                        .rounded_full()
                        .bg(rgb(theme.muted)),
                )
                .child(div().min_w_0().child(incident.message.clone()))
                .child(retry)
                .into_any_element(),
        )
    }

    pub fn feedback_overlay(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.feedback_modal_open() {
            return None;
        }
        let host_failed = self.host.is_none();
        let state = &self.view.feedback_state;
        let incident = state.incident.as_ref();
        #[cfg(feature = "app")]
        let install_failed = self.updates.install_failed;
        #[cfg(not(feature = "app"))]
        let install_failed = false;
        let title = if install_failed {
            "Update Failed"
        } else if self.host_phase == HostPhase::Quitting {
            "Closing Tau"
        } else if host_failed {
            "Session Host Stopped"
        } else {
            incident.map_or("Operation Failed", |i| i.title.as_str())
        };
        let message = if install_failed {
            "Tau couldn’t install the update. Restart your sessions, then check that Tau is in a writable Applications folder or install the latest DMG."
        } else if host_failed {
            match self.host_phase {
                HostPhase::Stopping => "Closing the interrupted session processes…",
                HostPhase::Quitting => "Saving drafts…",
                HostPhase::Unsafe => {
                    "Tau couldn’t confirm shutdown or save the latest drafts. Reopen Tau and check your session history before sending again."
                }
                _ => {
                    "Restart to reopen your sessions. Check the history before resending a message. Nothing will be sent automatically."
                }
            }
        } else {
            incident.map_or("", |i| i.message.as_str())
        };
        let dismissible = !host_failed && incident.is_some_and(Incident::dismissible);
        let initialize = !host_failed && incident.is_some_and(|i| i.action == "initialize");
        let reload = !host_failed && incident.is_some_and(|i| i.action == "reload");
        let mut footer = div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .justify_end()
            .gap(px(8.))
            .pt(px(16.));
        let restart = self.host_phase == HostPhase::Stopped;
        if restart {
            let action = theme
                .action("restart-host", "Restart", Tone::Primary, Size::Md, false)
                .on_click(cx.listener(|this, _, window, cx| this.restart_host(window, cx)));
            footer = footer.child(self.hints.attach(
                action,
                "restart-host",
                self.feedback_ui.action.clone(),
                Hint::new("Restart Session Host"),
                window,
                cx,
            ));
        }
        if initialize {
            let action = theme
                .action(
                    "feedback-action",
                    "Try Again",
                    Tone::Primary,
                    Size::Md,
                    state.busy,
                )
                .on_click(cx.listener(|this, _, _, cx| this.feedback_operation("initialize", cx)));
            footer = footer.child(self.hints.attach(
                action,
                "feedback-action",
                self.feedback_ui.action.clone(),
                Hint::new("Try Again").shortcut("⌘↵", "Ctrl+Enter"),
                window,
                cx,
            ));
        }
        if dismissible {
            let close = theme
                .action(
                    "feedback-close",
                    "Close",
                    Tone::Secondary,
                    Size::Md,
                    state.busy,
                )
                .on_click(cx.listener(|this, _, _, cx| this.feedback_operation("dismiss", cx)));
            footer = footer.child(self.hints.attach(
                close,
                "feedback-close",
                self.feedback_ui.close.clone(),
                Hint::new("Close"),
                window,
                cx,
            ));
        }
        Some(
            theme
                .modal(window)
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        this.feedback_operation("dismiss", cx);
                        cx.stop_propagation();
                    }),
                )
                .child(
                    div()
                        .id("feedback-dialog")
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .test_support()
                        .role(Role::Dialog)
                        .aria_label(title.to_owned())
                        .focus_trap("feedback-dialog", &self.feedback_ui.modal)
                        .tab_stop(false)
                        .w_full()
                        .max_w(px(440.))
                        .max_h_full()
                        .flex()
                        .flex_col()
                        .p(px(16.))
                        .bg(rgb(theme.raised))
                        .text_color(rgb(theme.text))
                        .rounded(px(8.))
                        .border_1()
                        .border_color(theme.border)
                        .shadow(vec![theme.strong_shadow()])
                        .child(
                            div()
                                .flex_shrink_0()
                                .text_size(px(12.))
                                .line_height(px(15.))
                                .font_weight(FontWeight::MEDIUM)
                                .child(title.to_owned()),
                        )
                        .child(
                            div()
                                .id("feedback-message")
                                .test_support()
                                .role(Role::Label)
                                .aria_label(message.to_owned())
                                .track_scroll(&self.feedback_ui.scroll)
                                .overflow_y_scroll()
                                .min_h_0()
                                .max_h(px(240.))
                                .mt(px(8.))
                                .text_size(px(11.))
                                .text_color(rgb(theme.muted))
                                .line_height(px(15.95))
                                .child(message.to_owned())
                                .when(reload, |body| {
                                    body.child(div().mt(px(8.)).child("Reopen Tau to try again."))
                                }),
                        )
                        .when(restart || initialize || dismissible, |dialog| {
                            dialog.child(footer)
                        }),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_failures_cannot_be_dismissed() {
        for action in ["initialize", "reload"] {
            assert!(
                !Incident {
                    action: action.into(),
                    ..Default::default()
                }
                .dismissible()
            );
        }
        assert!(Incident::default().dismissible());
    }

    #[test]
    fn absent_feedback_is_not_a_modal_or_retry() {
        let state = FeedbackView::default();
        assert!(!state.modal);
        assert!(!state.can_retry);
        assert!(state.incident.is_none());
    }
}
