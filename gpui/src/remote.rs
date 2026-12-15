use gpui_kit::{
    AnyElement, Context, Entity, FocusHandle, Focusable, FontWeight, KeyDownEvent, MouseButton,
    Role, ScrollHandle, TestSupportExt, Window,
    base::{
        FocusTrapElement, InputBase,
        input::{InputAccessibility, InputEvent, InputState},
    },
    div,
    prelude::*,
    px, rgb, rgba,
};

use crate::{
    Tau,
    bridge::{Action, View},
    theme::{CROSS, MONO, Theme},
    tooltip::Hint,
};

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RemoteView {
    pub enabled: bool,
    pub open: bool,
    pub token: String,
    pub step: String,
    pub connection: String,
    pub filter: String,
    pub busy: bool,
    pub error: String,
    pub forget_error: String,
    pub recent: Vec<String>,
    pub options: Vec<RemoteOption>,
    pub path: String,
}

#[derive(Default, Clone, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RemoteOption {
    pub name: String,
    pub path: String,
    pub kind: String,
}

#[derive(Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAction {
    pub target: String,
    pub token: String,
    pub verb: String,
    pub value: String,
    pub path: String,
    pub kind: String,
}

pub struct RemoteUi {
    input: Entity<InputState>,
    modal: FocusHandle,
    recent_focus: Vec<(FocusHandle, FocusHandle)>,
    origin: Option<FocusHandle>,
    token: Option<String>,
    step: String,
    cursor: usize,
    recent_cursor: Option<usize>,
    scroll: ScrollHandle,
    sent: u64,
    pending: bool,
}

impl RemoteUi {
    pub fn new(window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let input = cx.new(|cx| {
            let mut input = InputState::new(window, cx).validate(|value, _| value.len() <= 4096);
            input.set_editor_style(Theme::for_window(window, cx).editor());
            input
        });
        cx.subscribe_in(&input, window, |this, _, event, _, cx| {
            if matches!(event, InputEvent::Change) {
                let verb = if this.view.remote.step == "connection" {
                    "edit"
                } else {
                    "filter"
                };
                this.remote_ui.cursor = 0;
                this.remote_ui.recent_cursor = None;
                this.remote_operation(verb, String::new(), String::new(), String::new(), cx);
            }
        })
        .detach();
        Self {
            input,
            modal: cx.focus_handle(),
            recent_focus: Vec::new(),
            origin: None,
            token: None,
            step: String::new(),
            cursor: 0,
            recent_cursor: None,
            scroll: ScrollHandle::new(),
            sent: 0,
            pending: false,
        }
    }
}

impl Tau {
    pub fn remote_open(&self) -> bool {
        self.view.remote.enabled && self.view.remote.open
    }

    pub fn open_remote(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.view.remote.enabled
            || self.remote_open()
            || self.host.is_none()
            || self.view.projects_disabled
            || self.feedback_modal_open()
            || self.quit_open()
        {
            return;
        }
        self.remote_ui.origin = window.focused(cx);
        self.picker = None;
        self.hints.dismiss();
        self.dispatch(
            Action::Remote(RemoteAction {
                target: self.view.target.clone(),
                token: String::new(),
                verb: "open".into(),
                value: String::new(),
                path: String::new(),
                kind: String::new(),
            }),
            cx,
        );
    }

    fn remote_busy(&self) -> bool {
        self.view.remote.busy || self.remote_ui.pending
    }

    fn remote_operation(
        &mut self,
        verb: &str,
        value: String,
        path: String,
        kind: String,
        cx: &mut Context<Self>,
    ) {
        if !self.remote_open()
            || self.host.is_none()
            || self.remote_busy()
            || self.remote_ui.token.as_deref() != Some(self.view.remote.token.as_str())
        {
            return;
        }
        let value = if matches!(verb, "edit" | "filter" | "submit") {
            self.remote_ui.input.read(cx).value().to_string()
        } else {
            value
        };
        self.dispatch(
            Action::Remote(RemoteAction {
                target: self.view.target.clone(),
                token: self.view.remote.token.clone(),
                verb: verb.into(),
                value,
                path,
                kind,
            }),
            cx,
        );
        self.remote_ui.sent = self.host.as_ref().map_or(0, |h| h.sent);
        self.remote_ui.pending =
            matches!(verb, "submit" | "choose" | "recent" | "forget" | "close");
        if self.remote_ui.pending {
            self.remote_ui
                .input
                .update(cx, |input, cx| input.set_disabled(true, cx));
        }
        cx.notify();
    }

    pub fn sync_remote(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        let open = next.remote.enabled && next.remote.open;
        let token = open.then(|| next.remote.token.clone());
        let changed = token != self.remote_ui.token;
        let was_open = self.remote_ui.token.is_some();
        let step_changed = self.remote_ui.step != next.remote.step;
        self.remote_ui.token = token;
        self.remote_ui.step = next.remote.step.clone();
        if next.ack >= self.remote_ui.sent || changed {
            self.remote_ui.pending = false;
        }
        if open {
            let recent_focused = self
                .remote_ui
                .recent_focus
                .iter()
                .any(|(select, forget)| select.is_focused(window) || forget.is_focused(window));
            let removed_focus =
                recent_focused && next.remote.recent.len() < self.remote_ui.recent_focus.len();
            while self.remote_ui.recent_focus.len() < next.remote.recent.len() {
                self.remote_ui
                    .recent_focus
                    .push((cx.focus_handle(), cx.focus_handle()));
            }
            self.remote_ui
                .recent_focus
                .truncate(next.remote.recent.len());
            if changed {
                if self.remote_ui.origin.is_none() {
                    self.remote_ui.origin = window.focused(cx);
                }
                self.picker = None;
                self.hints.dismiss();
            }
            if changed || step_changed {
                self.remote_ui.cursor = 0;
                self.remote_ui.recent_cursor = None;
            }
            self.remote_ui.cursor = self
                .remote_ui
                .cursor
                .min(next.remote.options.len().saturating_sub(1));
            let busy = next.remote.busy || self.remote_ui.pending;
            let field_focused = self
                .remote_ui
                .input
                .read(cx)
                .focus_handle(cx)
                .is_focused(window);
            let focus = (changed
                || step_changed
                || removed_focus
                || (!busy && self.remote_ui.modal.is_focused(window)))
                && !next.feedback_state.modal
                && !self.quit_open()
                && self.host.is_some();
            let value = if next.remote.step == "connection" {
                &next.remote.connection
            } else {
                &next.remote.filter
            };
            let accept = changed || step_changed || next.ack >= self.remote_ui.sent;
            self.remote_ui.input.update(cx, |input, cx| {
                input.set_editor_style(Theme::for_window(window, cx).editor());
                input.set_disabled(busy, cx);
                input.set_accessibility(
                    InputAccessibility::new(Some(Role::TextInput)).with_label(Some(
                        if next.remote.step == "connection" {
                            "SSH Connection String"
                        } else {
                            "Filter Remote Directories"
                        }
                        .into(),
                    )),
                );
                input.set_placeholder(
                    if next.remote.step == "connection" {
                        "ssh user@example -p 1234"
                    } else {
                        "Filter directories"
                    },
                    window,
                    cx,
                );
                if accept && (changed || step_changed || input.value().as_ref() != value.as_str()) {
                    input.set_value(value.clone(), window, cx);
                }
                if focus && !busy {
                    input.focus(window, cx);
                }
            });
            if busy && (field_focused || focus || recent_focused) {
                self.remote_ui.modal.focus(window, cx);
            }
        } else if changed && was_open {
            self.remote_ui.pending = false;
            cx.defer_in(window, |this, window, cx| {
                if this.remote_open()
                    || this.feedback_modal_open()
                    || this.picker.is_some()
                    || this.quit_open()
                {
                    return;
                }
                if let Some(origin) = this
                    .remote_ui
                    .origin
                    .take()
                    .filter(|f| *f != this.root_focus && f.is_rendered(window))
                {
                    origin.focus(window, cx);
                } else {
                    this.focus_editor(window, cx);
                }
            });
        }
    }

    pub fn remote_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.remote_open() {
            return false;
        }
        if self.remote_ui.input.read(cx).is_composing() {
            return true;
        }
        let key = &event.keystroke;
        let secondary = key.modifiers.secondary(cx);
        if self.remote_busy() {
            if matches!(key.key.as_str(), "escape" | "enter" | "tab") {
                cx.stop_propagation();
                window.prevent_default();
            }
            return true;
        }
        let input_focus = self.remote_ui.input.read(cx).focus_handle(cx);
        match key.key.as_str() {
            "escape" => {
                self.remote_operation("close", String::new(), String::new(), String::new(), cx)
            }
            "enter" if !event.is_held => {
                if self.view.remote.step == "connection" {
                    let focused = self.remote_ui.recent_focus.iter().enumerate().find_map(
                        |(index, (select, forget))| {
                            if select.is_focused(window) {
                                Some((index, "recent"))
                            } else if forget.is_focused(window) {
                                Some((index, "forget"))
                            } else {
                                None
                            }
                        },
                    );
                    if let Some((index, verb)) = focused {
                        if let Some(value) = self.view.remote.recent.get(index).cloned() {
                            self.remote_operation(verb, value, String::new(), String::new(), cx);
                        }
                    } else {
                        self.remote_operation(
                            "submit",
                            String::new(),
                            String::new(),
                            String::new(),
                            cx,
                        );
                    }
                } else {
                    let option = if secondary {
                        self.view.remote.options.iter().find(|o| o.kind == "select")
                    } else {
                        self.view.remote.options.get(self.remote_ui.cursor)
                    }
                    .cloned();
                    if let Some(option) = option {
                        self.remote_choose(option, cx);
                    }
                }
            }
            "up" | "down" if !secondary && !key.modifiers.alt && !key.modifiers.shift => {
                let up = key.key == "up";
                if self.view.remote.step == "connection" {
                    let focused_recent = self
                        .remote_ui
                        .recent_focus
                        .iter()
                        .position(|(select, _)| select.is_focused(window));
                    if !input_focus.is_focused(window) && focused_recent.is_none() {
                        return true;
                    }
                    let count = self.view.remote.recent.len();
                    self.remote_ui.recent_cursor = match focused_recent {
                        Some(0) if up => None,
                        Some(i) if up => Some(i - 1),
                        Some(i) => Some((i + 1).min(count.saturating_sub(1))),
                        None if !up && count > 0 => Some(0),
                        None => None,
                    };
                    if let Some(index) = self.remote_ui.recent_cursor {
                        if let Some((focus, _)) = self.remote_ui.recent_focus.get(index) {
                            focus.focus(window, cx);
                        }
                    } else {
                        input_focus.focus(window, cx);
                    }
                } else {
                    if !input_focus.is_focused(window) {
                        return true;
                    }
                    let count = self.view.remote.options.len();
                    self.remote_ui.cursor = if up {
                        self.remote_ui.cursor.saturating_sub(1)
                    } else {
                        (self.remote_ui.cursor + 1).min(count.saturating_sub(1))
                    };
                    self.remote_ui.scroll.scroll_to_item(self.remote_ui.cursor);
                }
                cx.notify();
            }
            "tab" => {
                let mut handles = vec![input_focus];
                if self.view.remote.step == "connection" {
                    for (select, forget) in &self.remote_ui.recent_focus {
                        handles.push(select.clone());
                        handles.push(forget.clone());
                    }
                }
                let focused = handles.iter().position(|f| f.is_focused(window));
                let index = focused.map_or(
                    if key.modifiers.shift {
                        handles.len() - 1
                    } else {
                        0
                    },
                    |i| {
                        (i + if key.modifiers.shift {
                            handles.len() - 1
                        } else {
                            1
                        }) % handles.len()
                    },
                );
                handles[index].focus(window, cx);
            }
            "up" if secondary => {
                if let Some(option) = self
                    .view
                    .remote
                    .options
                    .iter()
                    .find(|o| o.kind == "back")
                    .cloned()
                {
                    self.remote_choose(option, cx);
                }
            }
            _ => return true,
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    fn remote_choose(&mut self, option: RemoteOption, cx: &mut Context<Self>) {
        self.remote_operation("choose", String::new(), option.path, option.kind, cx);
    }

    pub fn remote_overlay(
        &mut self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.remote_open() {
            return None;
        }
        let form = &self.view.remote;
        let connection = form.step == "connection";
        let busy = self.remote_busy();
        let title = if connection {
            "SSH Connection"
        } else {
            "Choose Remote Working Directory"
        };
        let field_id = if connection {
            "remote-connection-destination"
        } else {
            "remote-directory-filter"
        };
        let focused = self
            .remote_ui
            .input
            .read(cx)
            .focus_handle(cx)
            .is_focused(window);
        let mut body = div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .min_w_0()
            .gap(px(if connection { 6. } else { 8. }))
            .child(
                crate::menu::text_menu(InputBase::new(field_id), &self.remote_ui.input, cx)
                    .semantic_owner(self.remote_ui.input.entity_id())
                    .disabled(busy)
                    .w_full()
                    .h(px(28.))
                    .flex_shrink_0()
                    .rounded(px(4.))
                    .border_1()
                    .border_color(if !form.error.is_empty() {
                        rgb(theme.danger)
                    } else if focused {
                        rgb(theme.accent)
                    } else {
                        theme.border
                    })
                    .bg(rgb(theme.canvas))
                    .px(px(8.))
                    .font_family(MONO)
                    .text_size(px(11.))
                    .line_height(px(15.95))
                    .flex()
                    .items_center()
                    .when(focused, |d| {
                        d.shadow(vec![if form.error.is_empty() {
                            theme.focus_ring()
                        } else {
                            gpui_kit::BoxShadow::new(
                                px(0.),
                                px(0.),
                                rgb(theme.danger).opacity(0.2).into(),
                            )
                            .spread_radius(px(2.))
                        }])
                    })
                    .when(busy, |d| d.text_color(rgb(theme.muted)))
                    .child(self.remote_ui.input.clone()),
            );
        if connection {
            let mut recent_list = div()
                .id("remote-recent-list")
                .test_support()
                .min_w_0()
                .flex_shrink_0()
                .max_h((window.viewport_size().height * 0.28).min(px(160.)))
                .p(px(1.))
                .overflow_y_scroll();
            for (index, value) in form.recent.iter().enumerate() {
                let select_focused = self.remote_ui.recent_focus[index].0.is_focused(window);
                let selected =
                    select_focused || self.remote_ui.recent_focus[index].1.is_focused(window);
                let recent = value.clone();
                let forget = value.clone();
                let forget_label = format!("Forget {value}");
                let forget_button = self.hints.attach(
                    theme
                        .button(("remote-forget", index), forget_label.clone())
                        .disabled(busy)
                        .size(px(28.))
                        .flex_shrink_0()
                        .when(busy, |b| b.opacity(0.5))
                        .child(theme.control_icon(CROSS, 11., theme.text)),
                    &format!("remote-forget-{index}"),
                    self.remote_ui.recent_focus[index].1.clone(),
                    Hint::new(forget_label),
                    window,
                    cx,
                );
                recent_list = recent_list.child(
                    div()
                        .id(("remote-recent-row", index))
                        .flex()
                        .min_w_0()
                        .items_center()
                        .gap(px(4.))
                        .rounded(px(6.))
                        .hover(|d| d.bg(rgba(theme.hover)))
                        .when(selected, |d| d.bg(rgba(theme.selected)))
                        .child(
                            theme
                                .option(
                                    theme.button(("remote-recent", index), value.clone()),
                                    false,
                                    select_focused,
                                )
                                .track_focus(&self.remote_ui.recent_focus[index].0)
                                .disabled(busy)
                                .flex_1()
                                .min_w_0()
                                .h(px(28.))
                                .px(px(8.))
                                .font_family(MONO)
                                .text_size(px(11.))
                                .justify_start()
                                .hover(|s| s.bg(rgba(0)))
                                .when(busy, |b| b.opacity(0.5))
                                .child(div().min_w_0().truncate().child(value.clone()))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.remote_operation(
                                        "recent",
                                        recent.clone(),
                                        String::new(),
                                        String::new(),
                                        cx,
                                    )
                                })),
                        )
                        .child(forget_button.on_click(cx.listener(move |this, _, _, cx| {
                            this.remote_operation(
                                "forget",
                                forget.clone(),
                                String::new(),
                                String::new(),
                                cx,
                            )
                        }))),
                );
            }
            if !form.recent.is_empty() {
                body = body.child(recent_list);
            }
        } else {
            let mut list = div()
                .id("remote-directory-list")
                .test_support()
                .role(Role::ListBox)
                .aria_label("Remote Directories")
                .min_w_0()
                .flex_shrink_0()
                .max_h(
                    (window.viewport_size().height - px(150.))
                        .max(px(0.))
                        .min(px(360.)),
                )
                .overflow_y_scroll()
                .track_scroll(&self.remote_ui.scroll);
            for (index, option) in form.options.iter().enumerate() {
                let action = option.clone();
                let selected = self.remote_ui.cursor == index;
                list = list.child(
                    theme
                        .option(
                            theme.button(
                                format!("remote-directory-option-{index}"),
                                option.name.clone(),
                            ),
                            selected,
                            selected,
                        )
                        .role(Role::ListBoxOption)
                        .aria_selected(selected)
                        .tab_stop(false)
                        .disabled(busy)
                        .w_full()
                        .min_w_0()
                        .h(px(28.))
                        .px(px(8.))
                        .justify_start()
                        .text_size(px(11.))
                        .when(busy, |b| b.opacity(0.5))
                        .child(div().truncate().child(option.name.clone()))
                        .on_mouse_move(cx.listener(move |this, _, _, cx| {
                            this.remote_ui.cursor = index;
                            cx.notify();
                        }))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.remote_choose(action.clone(), cx)
                        })),
                );
            }
            if form.options.is_empty() {
                list = list.child(
                    div()
                        .p(px(16.))
                        .text_center()
                        .text_color(rgb(theme.muted))
                        .child("No matching directories"),
                );
            }
            body = body.child(list);
        }
        let error = if !form.error.is_empty() {
            &form.error
        } else {
            &form.forget_error
        };
        if !error.is_empty() {
            body = body.child(
                div()
                    .id("remote-connection-error")
                    .test_support()
                    .role(Role::Alert)
                    .aria_label(error.clone())
                    .text_size(px(10.))
                    .line_height(px(14.5))
                    .text_color(rgb(theme.danger))
                    .whitespace_normal()
                    .child(error.clone()),
            );
        }
        if busy {
            body = body.child(
                div()
                    .id("remote-progress")
                    .test_support()
                    .role(Role::Status)
                    .aria_label(if connection {
                        "Checking connection…"
                    } else {
                        "Opening remote directory…"
                    })
                    .text_color(rgb(theme.muted))
                    .child(if connection {
                        "Checking connection…"
                    } else {
                        "Opening remote directory…"
                    }),
            );
        }
        let panel = div()
            .id("remote-dialog")
            .test_support()
            .role(Role::Dialog)
            .aria_label(title)
            .focus_trap("remote-dialog", &self.remote_ui.modal)
            .tab_stop(false)
            .w((window.viewport_size().width - px(36.))
                .max(px(0.))
                .min(px(480.)))
            .max_h(
                (window.viewport_size().height
                    - (window.viewport_size().height * 0.12).clamp(px(36.), px(96.)) * 2.)
                    .max(px(60.)),
            )
            .overflow_y_scroll()
            .rounded(px(8.))
            .border_1()
            .border_color(theme.border)
            .bg(rgb(theme.raised))
            .shadow(vec![theme.strong_shadow()])
            .text_color(rgb(theme.text))
            .text_size(px(11.))
            .line_height(px(16.))
            .flex()
            .flex_col()
            .p(px(16.))
            .gap(px(16.))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                div()
                    .flex_shrink_0()
                    .font_weight(FontWeight::MEDIUM)
                    .text_size(px(12.))
                    .line_height(px(15.))
                    .child(title),
            )
            .child(body);
        Some(
            theme
                .modal(window)
                .occlude()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        this.remote_operation(
                            "close",
                            String::new(),
                            String::new(),
                            String::new(),
                            cx,
                        )
                    }),
                )
                .child(panel)
                .into_any_element(),
        )
    }
}
