use gpui_kit::{
    Context, Entity, Focusable, KeyDownEvent, Role, TestSupportExt, Window, WindowControlArea,
    base::{
        Button, InputBase,
        input::{InputAccessibility, InputEvent, InputState},
    },
    div,
    prelude::*,
    px, rgba,
};

use crate::{
    Tau,
    bridge::{Action, View},
    picker::Picker,
    theme::{PLUS, SEARCH, Theme, icon},
    tooltip::Hint,
};

const TRUST_SHIELD: &[u8] = include_bytes!("../assets/product-icons/project-trust.svg");

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeaderView {
    pub can_rename: bool,
    pub untrusted: bool,
    pub pending: bool,
    pub has_project: bool,
}

pub struct HeaderUi {
    input: Entity<InputState>,
    target: Option<String>,
    sent: Option<u64>,
}

impl HeaderUi {
    pub fn renaming(&self) -> bool {
        self.target.is_some()
    }

    pub fn composing(&self, cx: &gpui_kit::App) -> bool {
        self.target.is_some() && self.input.read(cx).is_composing()
    }

    pub fn new(window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let input = cx.new(|cx| {
            let mut input = InputState::new(window, cx);
            input.set_editor_style(Theme::for_window(window, cx).editor());
            input.set_accessibility(
                InputAccessibility::new(Some(Role::TextInput))
                    .with_label(Some("Session Name".into())),
            );
            input
        });
        cx.subscribe_in(&input, window, |this, _, event, window, cx| match event {
            InputEvent::PressEnter { .. } if !this.header_ui.composing(cx) => {
                this.commit_header_rename(window, cx)
            }
            InputEvent::Blur if this.picker.is_none() => this.commit_header_rename(window, cx),
            _ => {}
        })
        .detach();
        Self {
            input,
            target: None,
            sent: None,
        }
    }
}

fn rename_invalidated(target: Option<&str>, next: &View) -> bool {
    target.is_some_and(|target| target != next.target || !next.header.can_rename)
}

impl Tau {
    pub fn begin_header_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.host.is_none()
            || !self.view.header.can_rename
            || self.view.header.pending
            || self.header_ui.sent.is_some()
            || self.header_ui.target.is_some()
            || self.picker.is_some()
        {
            return;
        }
        self.hints.dismiss();
        self.header_ui.target = Some(self.view.target.clone());
        self.header_ui.input.update(cx, |input, cx| {
            input.set_editor_style(Theme::for_window(window, cx).editor());
            input.set_value(self.view.title.clone(), window, cx);
            input.set_selected_range(0..self.view.title.len(), cx);
            input.focus(window, cx);
        });
        cx.notify();
    }

    pub fn cancel_header_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let focused = self
            .header_ui
            .input
            .read(cx)
            .focus_handle(cx)
            .is_focused(window);
        if self.header_ui.target.take().is_some() {
            if focused && self.picker.is_none() {
                self.focus_editor(window, cx);
            }
            cx.notify();
        }
    }

    pub fn commit_header_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.header_ui.target.take() else {
            return;
        };
        let focused = self
            .header_ui
            .input
            .read(cx)
            .focus_handle(cx)
            .is_focused(window);
        if target == self.view.target && self.view.header.can_rename && self.host.is_some() {
            let name = self.header_ui.input.read(cx).value().to_string();
            self.dispatch(Action::Header { target, name }, cx);
            self.header_ui.sent = self.host.as_ref().map(|host| host.sent);
        }
        if focused && self.picker.is_none() {
            self.focus_editor(window, cx);
        }
        cx.notify();
    }

    pub fn sync_header(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        if self.header_ui.sent.is_some_and(|sent| next.ack >= sent) {
            self.header_ui.sent = None;
        }
        if rename_invalidated(self.header_ui.target.as_deref(), next) {
            let focused = self
                .header_ui
                .input
                .read(cx)
                .focus_handle(cx)
                .is_focused(window);
            self.header_ui.target = None;
            if focused && self.picker.is_none() && next.can_draft && next.prompt.is_none() {
                self.editor
                    .update(cx, |editor, cx| editor.focus(window, cx));
            }
        }
    }

    pub fn refresh_header_theme(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.header_ui.input.update(cx, |input, cx| {
            input.set_editor_style(Theme::for_window(window, cx).editor());
        });
    }

    /// Call before app shortcuts, but after any modal/palette key handling.
    pub fn header_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.picker.is_some() {
            return false;
        }
        let key = &event.keystroke;
        let focused = self.header_ui.target.is_some()
            && self
                .header_ui
                .input
                .read(cx)
                .focus_handle(cx)
                .is_focused(window);
        if focused && key.key == "escape" {
            self.cancel_header_rename(window, cx);
        } else if focused && key.key == "enter" {
            if !event.is_held {
                self.commit_header_rename(window, cx);
            }
        } else if key.key == "r"
            && key.modifiers.secondary(cx)
            && key.modifiers.shift
            && key.modifiers.number_of_modifiers() == 2
            && !event.is_held
            && self.view.header.can_rename
        {
            self.begin_header_rename(window, cx);
        } else {
            return false;
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn header(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let project = self.view.project.clone();
        let can_rename = self.host.is_some()
            && self.view.header.can_rename
            && !self.view.header.pending
            && self.header_ui.sent.is_none();
        let heading = div().flex_1().min_w_0().line_height(px(16.));
        let heading = if self.header_ui.target.is_some() {
            heading
                .child(
                    InputBase::new("session-name-input")
                        .semantic_owner(self.header_ui.input.entity_id())
                        .h(px(24.))
                        .w_full()
                        .min_w_0()
                        .child(self.header_ui.input.clone()),
                )
                .into_any_element()
        } else if can_rename {
            heading
                .id("session-title")
                .test_support()
                .role(Role::Heading)
                .aria_label(self.view.title.clone())
                .flex()
                .items_center()
                .window_control_area(WindowControlArea::Drag)
                .child(
                    theme
                        .button("rename-session", "Rename Session")
                        .justify_start()
                        .cursor_text()
                        .h(px(24.))
                        .max_w_full()
                        .min_w_0()
                        .px(px(5.))
                        .line_height(px(16.))
                        .rounded(px(5.))
                        .hover(move |s| s.bg(rgba(theme.hover)))
                        .focus_visible(move |s| s.bg(rgba(theme.hover)))
                        .map(|button| {
                            self.hints.button(
                                button,
                                "rename-session",
                                Hint::new("Rename Session")
                                    .shortcut("⌘⇧R", "Ctrl+Shift+R")
                                    .below(),
                                window,
                                cx,
                            )
                        })
                        .child(div().min_w_0().truncate().child(self.view.title.clone()))
                        .on_click(
                            cx.listener(|this, _, window, cx| this.begin_header_rename(window, cx)),
                        ),
                )
                .into_any_element()
        } else {
            heading
                .child(
                    div()
                        .id("session-title")
                        .test_support()
                        .role(Role::Heading)
                        .aria_label(self.view.title.clone())
                        .px(px(5.))
                        .truncate()
                        .window_control_area(WindowControlArea::Drag)
                        .child(self.view.title.clone()),
                )
                .into_any_element()
        };
        div()
            .flex()
            .items_center()
            .h(px(30.))
            .pt(px(1.))
            .flex_shrink_0()
            .pl(px(7.))
            .pr(px(8.))
            .gap(px(6.))
            .border_b_1()
            .border_color(theme.border)
            .child(
                div()
                    .flex()
                    .items_center()
                    .flex_1()
                    .min_w_0()
                    .gap(px(3.))
                    .when(self.view.header.untrusted, |d| {
                        // Trust changes are gated. Expose a status, not a grant action.
                        let id = "untrusted-project";
                        let label = "Untrusted Project";
                        d.child(
                            self.hints.button(
                                Button::new(id)
                                    .role(Role::Status)
                                    .accessibility_label(label)
                                    .focusable(false)
                                    .size(px(22.))
                                    .flex_shrink_0()
                                    .child(icon(TRUST_SHIELD, 15., theme.warning)),
                                id,
                                Hint::new(label).below(),
                                window,
                                cx,
                            ),
                        )
                    })
                    .child(heading),
            )
            .when(self.view.header.has_project, |d| {
                d.child(
                    theme
                        .header_action("new", "New Session", PLUS)
                        .disabled(self.host.is_none() || self.view.projects_disabled)
                        .when(self.host.is_none() || self.view.projects_disabled, |b| {
                            b.opacity(0.35)
                        })
                        .map(|b| {
                            self.hints.button(
                                b,
                                "new",
                                Hint::new("New Session").shortcut("⌘N", "Ctrl+N").below(),
                                window,
                                cx,
                            )
                        })
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.cancel_header_rename(window, cx);
                            this.dispatch(
                                Action::New {
                                    project: project.clone(),
                                },
                                cx,
                            );
                        })),
                )
            })
            .child(self.commands_button(theme, window, cx))
    }

    pub fn commands_button(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        theme
            .header_action("commands", "Open Command Palette", SEARCH)
            .map(|b| {
                self.hints.button(
                    b,
                    "commands",
                    Hint::new("Command Palette")
                        .shortcut("⌘K", "Ctrl+K")
                        .below(),
                    window,
                    cx,
                )
            })
            .on_mouse_down(gpui_kit::MouseButton::Left, |_, window, _| {
                window.prevent_default()
            })
            .on_click(
                cx.listener(|this, _, window, cx| this.open_picker(Picker::Commands, window, cx)),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_cannot_follow_navigation_or_runtime_replacement() {
        let mut next = View {
            target: "new-generation".into(),
            ..Default::default()
        };
        next.header.can_rename = true;
        assert!(rename_invalidated(Some("old-generation"), &next));
        assert!(!rename_invalidated(Some("new-generation"), &next));
    }

    #[test]
    fn losing_eligibility_cancels_only_an_open_rename() {
        let next = View::default();
        assert!(rename_invalidated(Some(""), &next));
        assert!(!rename_invalidated(None, &next));
    }
}
