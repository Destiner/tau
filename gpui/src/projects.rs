mod rename;

use gpui_kit::{
    AnyElement, Context, Entity, FocusHandle, Focusable, KeyDownEvent, MouseButton, Role, Window,
    base::input::{InputAccessibility, InputEvent, InputState},
    prelude::*,
};

use crate::{
    Tau,
    bridge::{Action, View},
    theme::Theme,
};

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectsView {
    pub disabled: bool,
    pub items: Vec<ProjectItem>,
    pub rename: Option<ProjectRename>,
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectItem {
    pub path: String,
    pub name: String,
    pub collapsed: bool,
    pub can_move_up: bool,
    pub can_move_down: bool,
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectRename {
    pub token: String,
    pub path: String,
    pub name: String,
    pub location: String,
    pub saving: bool,
    pub show_progress: bool,
    pub unconfirmed: bool,
    pub error: String,
}

impl ProjectRename {
    fn can_close(&self) -> bool {
        !self.saving || self.unconfirmed
    }
    fn submit_label(&self) -> &'static str {
        if self.saving && self.show_progress {
            "Renaming…"
        } else if !self.error.is_empty() && !self.unconfirmed {
            "Retry"
        } else {
            "Rename"
        }
    }
}

pub struct ProjectsUi {
    input: Entity<InputState>,
    modal: FocusHandle,
    cancel: FocusHandle,
    submit: FocusHandle,
    origin: Option<FocusHandle>,
    token: Option<String>,
    sent: u64,
}

impl ProjectsUi {
    pub fn restyle(&self, theme: Theme, cx: &mut Context<Tau>) {
        self.input
            .update(cx, |input, _| input.set_editor_style(theme.editor()));
    }

    pub fn new(window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let input = cx.new(|cx| {
            let mut input = InputState::new(window, cx)
                .validate(|value, _| value.encode_utf16().count() <= 240);
            input.set_editor_style(Theme::for_window(window, cx).editor());
            input.set_accessibility(
                InputAccessibility::new(Some(Role::TextInput))
                    .with_label(Some("Project Name".into())),
            );
            input
        });
        cx.subscribe_in(&input, window, |this, _, event, _, cx| match event {
            InputEvent::Change => this.projects_operation("edit", cx),
            InputEvent::PressEnter { .. } if !this.projects_ui.input.read(cx).is_composing() => {
                this.projects_operation("submit", cx)
            }
            _ => {}
        })
        .detach();
        Self {
            input,
            modal: cx.focus_handle(),
            cancel: cx.focus_handle(),
            submit: cx.focus_handle(),
            origin: None,
            token: None,
            sent: 0,
        }
    }
}

impl Tau {
    pub fn projects_open(&self) -> bool {
        self.menu.is_some() || self.view.projects_state.rename.is_some()
    }

    fn restore_project_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.feedback_modal_open() || self.picker.is_some() || self.quit_open() {
            return;
        }
        if let Some(origin) = self
            .projects_ui
            .origin
            .take()
            .filter(|f| *f != self.root_focus && f.is_rendered(window))
        {
            window.focus(&origin, cx);
        } else {
            self.focus_editor(window, cx);
        }
    }

    fn projects_operation(&mut self, verb: &str, cx: &mut Context<Self>) {
        if self.host.is_none() {
            return;
        }
        let Some(form) = &self.view.projects_state.rename else {
            return;
        };
        if self.projects_ui.token.as_deref() != Some(form.token.as_str())
            || (verb == "close" && !form.can_close())
            || (verb != "close" && form.saving)
        {
            return;
        }
        let action = Action::Projects {
            target: self.view.target.clone(),
            path: form.path.clone(),
            verb: verb.into(),
            value: self.projects_ui.input.read(cx).value().to_string(),
            token: form.token.clone(),
        };
        self.dispatch(action, cx);
        self.projects_ui.sent = self.host.as_ref().map_or(0, |h| h.sent);
        cx.notify();
    }

    // Call immediately before replacing self.view. Focus changes happen only at modal boundaries.
    pub fn sync_projects(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        let token = next.projects_state.rename.as_ref().map(|f| f.token.clone());
        let changed = token != self.projects_ui.token;
        let was_open = self.projects_ui.token.is_some();
        self.projects_ui.token = token;
        if let Some(form) = &next.projects_state.rename {
            if changed {
                if self.projects_ui.origin.is_none() {
                    self.projects_ui.origin = window.focused(cx);
                }
                self.picker = None;
                self.hints.dismiss();
            }
            let accept = changed || next.ack >= self.projects_ui.sent;
            let may_focus =
                changed && !next.feedback_state.modal && self.host.is_some() && !self.quit_open();
            let field_focused = self
                .projects_ui
                .input
                .read(cx)
                .focus_handle(cx)
                .is_focused(window);
            let repair = !changed
                && !form.saving
                && self.projects_ui.modal.is_focused(window)
                && self
                    .view
                    .projects_state
                    .rename
                    .as_ref()
                    .is_some_and(|f| f.saving)
                && !next.feedback_state.modal
                && !self.quit_open();
            self.projects_ui.input.update(cx, |input, cx| {
                input.set_disabled(form.saving, cx);
                // A reopened form may have the same text but must not inherit another project’s undo history.
                if changed || (accept && input.value().as_ref() != form.name) {
                    input.set_value(form.name.clone(), window, cx);
                }
                if may_focus && !form.saving {
                    input.set_selected_range(0..form.name.len(), cx);
                    input.focus(window, cx);
                } else if repair {
                    input.focus(window, cx);
                }
            });
            if form.saving && (may_focus || field_focused) {
                self.projects_ui.modal.focus(window, cx);
            }
        } else if was_open && changed {
            // Wait for the new view: while rename is open the composer is disabled.
            cx.defer_in(window, |this, window, cx| {
                if !this.projects_open() {
                    this.restore_project_focus(window, cx);
                }
            });
        }
    }

    // After fallback feedback handling; before picker/composer/global shortcuts.
    // A true return owns the key, but printable input still reaches the field.
    pub fn projects_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.projects_open() {
            return false;
        }
        let key = &event.keystroke;
        if self.projects_ui.input.read(cx).is_composing() {
            return true;
        }
        match key.key.as_str() {
            "escape" => self.projects_operation("close", cx),
            "enter" if !event.is_held => {
                let verb =
                    if self.projects_ui.cancel.is_focused(window) && !key.modifiers.secondary(cx) {
                        "close"
                    } else {
                        "submit"
                    };
                self.projects_operation(verb, cx);
            }
            "tab" => {
                let Some(form) = &self.view.projects_state.rename else {
                    return true;
                };
                let input = self.projects_ui.input.read(cx).focus_handle(cx);
                let mut handles = vec![];
                if !form.saving {
                    handles.push(input);
                }
                if form.can_close() {
                    handles.push(self.projects_ui.cancel.clone());
                }
                if !form.saving {
                    handles.push(self.projects_ui.submit.clone());
                }
                if handles.is_empty() {
                    self.projects_ui.modal.focus(window, cx);
                } else {
                    let focused = handles.iter().position(|h| h.is_focused(window));
                    let index = focused.map_or(0, |i| {
                        (i + if key.modifiers.shift {
                            handles.len() - 1
                        } else {
                            1
                        }) % handles.len()
                    });
                    handles[index].focus(window, cx);
                }
            }
            _ => return true,
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn projects_overlay(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if let Some(form) = &self.view.projects_state.rename {
            let panel = self
                .rename_panel(form, theme, window, cx)
                .into_any_element();
            return Some(
                theme
                    .modal(window)
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| {
                            this.projects_operation("close", cx);
                            cx.stop_propagation();
                        }),
                    )
                    .child(panel)
                    .into_any_element(),
            );
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pending_rename_can_only_close_after_confirmation_timeout() {
        let mut form = ProjectRename {
            saving: true,
            ..Default::default()
        };
        assert!(!form.can_close());
        assert_eq!(form.submit_label(), "Rename");
        form.show_progress = true;
        assert_eq!(form.submit_label(), "Renaming…");
        form.unconfirmed = true;
        assert!(form.can_close());
    }
    #[test]
    fn failure_offers_retry_in_the_owning_dialog() {
        let form = ProjectRename {
            error: "Try again.".into(),
            ..Default::default()
        };
        assert_eq!(form.submit_label(), "Retry");
        assert!(form.can_close());
    }
}
