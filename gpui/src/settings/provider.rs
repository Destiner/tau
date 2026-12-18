use gpui_kit::{
    App, Context, Entity, Focusable, Role, Subscription, Window,
    base::input::{InputAccessibility, InputEvent, InputState},
    prelude::*,
};

use super::{SettingsAction, SettingsUi, SettingsView, snapshot::ProviderForm};
use crate::{Tau, theme::Theme};

pub(super) struct ProviderInput {
    token: String,
    pub(super) field: Entity<InputState>,
    _changes: Subscription,
}

impl ProviderInput {
    fn new(form: &ProviderForm, window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let field = cx.new(|cx| {
            let mut input = InputState::new(window, cx)
                .masked(true)
                .validate(|value, _| {
                    value.len() <= 32 * 1024 && !value.contains(['\r', '\n', '\0'])
                });
            input.set_accessibility(
                InputAccessibility::new(Some(Role::PasswordInput))
                    .with_label(Some(form.label.clone().into()))
                    .with_value_exposed(false),
            );
            input.set_editor_style(Theme::for_window(window, cx).editor());
            input
        });
        let changes = cx.subscribe(&field, |_, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        });
        Self {
            token: form.token.clone(),
            field,
            _changes: changes,
        }
    }

    pub(super) fn ready(&self, cx: &App) -> bool {
        let field = self.field.read(cx);
        !field.is_composing() && !field.value().trim().is_empty()
    }
}

impl SettingsUi {
    pub(crate) fn drop_provider_input(&mut self) {
        self.provider_input = None;
    }

    fn clear_provider_input(&mut self, window: &mut Window, cx: &mut Context<Tau>) {
        if let Some(input) = self.provider_input.take() {
            // Clear undo/IME state too; the last painted frame may still own the entity.
            input
                .field
                .update(cx, |field, cx| field.set_value("", window, cx));
        }
    }

    pub(super) fn sync_provider(
        &mut self,
        previous: &SettingsView,
        state: &SettingsView,
        allowed: bool,
        window: &mut Window,
        cx: &mut Context<Tau>,
    ) {
        let before = previous.provider_form.as_ref();
        let current = state.provider_form.as_ref().filter(|form| {
            state.open
                && state.provider_management
                && state.page == "providers"
                && !form.token.is_empty()
                && state.confirmation.is_none()
        });
        if self.provider_input.as_ref().is_some_and(|input| {
            current.is_none_or(|form| form.token != input.token || !form.input())
        }) {
            self.clear_provider_input(window, cx);
        }
        let Some(form) = current else {
            if state.open
                && state.confirmation.is_none()
                && let Some(before) = before
                && let Some(provider) = state.providers.iter().find(|p| p.id == before.provider)
            {
                let key =
                    if provider.can_use_api_key && (before.kind == "key" || !provider.can_login) {
                        "provider-key"
                    } else {
                        "provider"
                    };
                self.provider_focus = Some(format!("{key}:{}", provider.id));
            }
            return;
        };
        if before.is_some_and(|p| p.token == form.token) && previous.confirmation.is_none() {
            return;
        }
        if let Some(index) = state.providers.iter().position(|p| p.id == form.provider) {
            self.scroll.scroll_to_item(index);
        }
        if form.input() {
            let input = ProviderInput::new(form, window, cx);
            if allowed {
                input.field.read(cx).focus_handle(cx).focus(window, cx);
            }
            self.provider_input = Some(input);
        } else if allowed {
            let control = if form.browser {
                "provider-browser"
            } else if !form.options.is_empty() {
                "provider-option-0"
            } else {
                "provider-cancel"
            };
            self.handle(control, cx).focus(window, cx);
        }
    }
}

impl Tau {
    pub(super) fn settings_click(
        &mut self,
        mut action: SettingsAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !action.form_token.is_empty() {
            let state = &self.view.settings;
            let Some(form) = state.provider_form.as_ref() else {
                return;
            };
            if !self.settings_open()
                || self.quit_open()
                || self.feedback_modal_open()
                || self.settings_ui.sent > self.view.ack
                || state.confirmation.is_some()
                || form.busy
                || action.target != self.view.target
                || action.token != state.token
                || action.form_token != form.token
                || action.id != form.provider
                || self.settings_composing(cx)
            {
                return;
            }
            if action.verb == "provider-submit" && form.input() {
                let Some(input) = &self.settings_ui.provider_input else {
                    return;
                };
                if input.token != form.token || !input.ready(cx) {
                    return;
                }
                // Read only now. The button and its retained click handler never own the answer.
                action.value = Some(input.field.read(cx).value().to_string());
            }
            if matches!(action.verb, "provider-cancel" | "provider-submit") {
                self.settings_ui.clear_provider_input(window, cx);
            }
        }
        self.settings_send(action, cx);
    }
}
