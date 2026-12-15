use gpui_kit::{
    App, Context, Entity, FocusHandle, Focusable, KeyDownEvent, Role, ScrollHandle, Subscription,
    TestSupportExt, Window,
    base::{
        InputBase,
        input::{
            Enter, InputAccessibility, InputBaseState, InputEvent, InputModeKind, InputState,
            TextareaState,
        },
    },
    div,
    prelude::*,
    px, rgb,
};
use serde::Deserialize;

use crate::{
    Tau,
    bridge::{Action, View},
    theme::{Size, Theme, Tone},
    tooltip::Hint,
};

#[derive(Clone, Copy, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Method {
    #[default]
    Select,
    Confirm,
    Input,
    Editor,
}

#[derive(Debug, PartialEq)]
enum EnterResult {
    Newline,
    Ignore,
    Answer(usize),
}

impl Method {
    fn enter(self, index: usize, shortcut: bool, shift: bool, held: bool) -> EnterResult {
        if self == Self::Editor && index == 0 && !shortcut {
            return EnterResult::Newline;
        }
        if held || (shortcut && self == Self::Select) {
            return EnterResult::Ignore;
        }
        if !shortcut {
            return EnterResult::Answer(index);
        }
        EnterResult::Answer(usize::from(self == Self::Confirm && shift))
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionView {
    pub id: String,
    method: Method,
    pub title: String,
    pub message: String,
    pub options: Vec<String>,
    placeholder: String,
    draft: String,
    pub disabled: bool,
    error: String,
}

impl ExtensionView {
    fn choices(&self) -> usize {
        match self.method {
            Method::Select => self.options.len(),
            Method::Confirm => 2,
            Method::Input | Method::Editor => 0,
        }
    }

    fn actions(&self) -> &'static [&'static str] {
        match self.method {
            Method::Select => &["Cancel"],
            Method::Confirm => &["Confirm", "No", "Cancel"],
            Method::Input | Method::Editor => &["Submit", "Cancel"],
        }
    }
}

enum Field {
    Input(Entity<InputState>),
    Editor(Entity<TextareaState>),
}

impl Field {
    fn composing(&self, cx: &App) -> bool {
        match self {
            Self::Input(e) => e.read(cx).is_composing(),
            Self::Editor(e) => e.read(cx).is_composing(),
        }
    }

    fn text(&self, cx: &App) -> String {
        match self {
            Self::Input(e) => e.read(cx).value().to_string(),
            Self::Editor(e) => e.read(cx).value().to_string(),
        }
    }

    fn disable(&self, disabled: bool, cx: &mut App) {
        match self {
            Self::Input(e) => e.update(cx, |e, cx| e.set_disabled(disabled, cx)),
            Self::Editor(e) => e.update(cx, |e, cx| e.set_disabled(disabled, cx)),
        }
    }
}

#[derive(Default)]
pub struct ExtensionUi {
    // Tab order: options or text field, then footer buttons.
    controls: Vec<FocusHandle>,
    _focus_listeners: Vec<Subscription>,
    field: Option<Field>,
    cursor: usize,
    scroll: ScrollHandle,
    pending: u64,
    awaiting_focus: bool,
}

impl ExtensionUi {
    pub fn composing(&self, cx: &App) -> bool {
        self.field.as_ref().is_some_and(|field| field.composing(cx))
    }
    pub fn restyle(&self, theme: Theme, cx: &mut App) {
        match &self.field {
            Some(Field::Input(e)) => e.update(cx, |e, _| e.set_editor_style(theme.editor())),
            Some(Field::Editor(e)) => e.update(cx, |e, _| e.set_editor_style(theme.editor())),
            None => {}
        }
    }

    fn focused(&self, window: &Window) -> Option<usize> {
        self.controls.iter().position(|h| h.is_focused(window))
    }

    fn bind<M: InputModeKind>(
        &mut self,
        entity: &Entity<InputBaseState<M>>,
        next: &View,
        prompt: &ExtensionView,
        cx: &mut Context<Tau>,
    ) {
        let focus = entity.focus_handle(cx);
        self.controls.push(focus.clone());
        let target = next.target.clone();
        let dialog = prompt.id.clone();
        cx.subscribe(entity, move |this, field, event: &InputEvent, cx| {
            if this.extension_ui.controls.first() == Some(&focus)
                && this.view.target == target
                && this
                    .view
                    .prompt
                    .as_ref()
                    .is_some_and(|p| p.id == dialog && !p.disabled)
            {
                if let InputEvent::PressEnter { secondary, shift } = *event {
                    // GPUI dispatches bound editing actions before raw key events.
                    if !field.read(cx).is_composing()
                        && let Some(prompt) = &this.view.prompt
                        && let EnterResult::Answer(index) =
                            prompt.method.enter(0, secondary, shift, false)
                    {
                        this.answer_extension(index, cx);
                    }
                    return;
                }
                if !matches!(event, InputEvent::Change) {
                    return;
                }
                let value = field.read(cx).value().to_string();
                this.dispatch(
                    Action::Extension {
                        target: target.clone(),
                        dialog: dialog.clone(),
                        edit: true,
                        value: value.into(),
                    },
                    cx,
                );
            }
        })
        .detach();
    }

    fn create(
        next: &View,
        prompt: &ExtensionView,
        window: &mut Window,
        cx: &mut Context<Tau>,
    ) -> Self {
        let mut ui = Self {
            awaiting_focus: prompt.disabled,
            ..Self::default()
        };
        let label = |role| {
            InputAccessibility::new(Some(role)).with_label(Some(prompt.title.clone().into()))
        };
        match prompt.method {
            Method::Select => {
                for index in 0..prompt.options.len() {
                    let focus = cx.focus_handle();
                    let owner = focus.clone();
                    ui._focus_listeners
                        .push(cx.on_focus(&focus, window, move |this, _, cx| {
                            let ui = &mut this.extension_ui;
                            if ui.controls.get(index) == Some(&owner) {
                                ui.cursor = index;
                                cx.notify();
                            }
                        }));
                    ui.controls.push(focus);
                }
            }
            Method::Confirm => {}
            Method::Input => {
                let field = cx.new(|cx| {
                    let mut e = InputState::new(window, cx)
                        .default_value(prompt.draft.clone())
                        .placeholder(prompt.placeholder.clone());
                    e.set_accessibility(label(Role::TextInput));
                    e
                });
                ui.bind(&field, next, prompt, cx);
                ui.field = Some(Field::Input(field));
            }
            Method::Editor => {
                let field = cx.new(|cx| {
                    let mut e = TextareaState::new(window, cx)
                        .rows(6)
                        .default_value(prompt.draft.clone());
                    e.set_accessibility(label(Role::MultilineTextInput));
                    e
                });
                ui.bind(&field, next, prompt, cx);
                ui.field = Some(Field::Editor(field));
            }
        }
        ui.controls
            .extend(prompt.actions().iter().map(|_| cx.focus_handle()));
        ui.restyle(Theme::for_window(window, cx), cx);
        ui
    }
}

impl Tau {
    pub fn sync_extension(
        &mut self,
        next: &View,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let old = self.view.prompt.as_ref();
        let Some(prompt) = &next.prompt else {
            if old.is_some() {
                let focused = self.extension_ui.focused(window).is_some();
                self.extension_ui = ExtensionUi::default();
                return focused;
            }
            return false;
        };
        let changed = self.view.target != next.target
            || old.is_none_or(|p| {
                p.id != prompt.id || p.method != prompt.method || p.options != prompt.options
            });
        if changed {
            self.extension_ui = ExtensionUi::create(next, prompt, window, cx);
        }
        let ui = &mut self.extension_ui;
        let disabled = prompt.disabled || ui.pending > next.ack;
        if let Some(field) = &ui.field {
            field.disable(disabled, cx);
        }
        !disabled && (changed || std::mem::take(&mut ui.awaiting_focus))
    }

    pub fn focus_extension(&self, window: &mut Window, cx: &mut Context<Self>) {
        let ui = &self.extension_ui;
        if self.view.prompt.as_ref().is_some_and(|p| !p.disabled)
            && ui.pending <= self.view.ack
            && let Some(handle) = ui.controls.get(ui.cursor)
        {
            handle.focus(window, cx);
        }
    }

    fn answer_extension(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(prompt) = &self.view.prompt else {
            return;
        };
        let ui = &self.extension_ui;
        if prompt.disabled
            || ui.pending > self.view.ack
            || self.picker.is_some()
            || self.host.is_none()
        {
            return;
        }
        let target = self.view.target.clone();
        let dialog = prompt.id.clone();
        let cancel = index + 1 == ui.controls.len();
        let action = if cancel || prompt.method == Method::Select {
            Action::Answer {
                target,
                dialog,
                value: prompt.options.get(index).filter(|_| !cancel).cloned(),
            }
        } else {
            let value = match &ui.field {
                Some(field) => field.text(cx).into(),
                None => (index == 0).into(),
            };
            Action::Extension {
                target,
                dialog,
                edit: false,
                value,
            }
        };
        self.dispatch(action, cx);
        if let Some(host) = &self.host {
            self.extension_ui.pending = host.sent;
            if let Some(field) = &self.extension_ui.field {
                field.disable(true, cx);
            }
        }
        cx.notify();
    }

    pub fn extension_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(prompt) = &self.view.prompt else {
            return false;
        };
        let ui = &self.extension_ui;
        let Some(index) = ui.focused(window) else {
            return false;
        };
        let key = &event.keystroke;
        let shortcut = if key.key == "enter" {
            key.modifiers.control || key.modifiers.platform
        } else {
            key.modifiers.secondary(cx)
        };
        let shortcut_modifiers = if key.key == "enter" {
            u8::from(key.modifiers.control) + u8::from(key.modifiers.platform)
        } else {
            u8::from(shortcut)
        };
        if key.modifiers.number_of_modifiers() != shortcut_modifiers + u8::from(key.modifiers.shift)
        {
            return false;
        }
        let choices = prompt.choices();
        let disabled = prompt.disabled || ui.pending > self.view.ack;
        match key.key.as_str() {
            "up" | "down" if index < choices => {
                if !disabled {
                    let step = if key.key == "down" { 1 } else { choices - 1 };
                    let next = (index + step) % choices;
                    ui.controls[next].focus(window, cx);
                    if prompt.method == Method::Select {
                        ui.scroll.scroll_to_item(next);
                        self.extension_ui.cursor = next;
                    }
                    cx.notify();
                }
            }
            "escape" => {
                if !event.is_held && !disabled {
                    self.answer_extension(ui.controls.len() - 1, cx);
                }
            }
            // A choice can take focus in the middle of a word or held Enter.
            "space" if ui.field.is_none() => {}
            "enter" if ui.field.is_none() && event.prefer_character_input => {}
            "enter" if disabled => {}
            "enter" => {
                match prompt
                    .method
                    .enter(index, shortcut, key.modifiers.shift, event.is_held)
                {
                    EnterResult::Newline => return false,
                    EnterResult::Ignore => {}
                    EnterResult::Answer(answer) => self.answer_extension(answer, cx),
                }
            }
            _ => return false,
        }
        true
    }

    pub fn question(
        &self,
        prompt: &ExtensionView,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let ui = &self.extension_ui;
        let disabled = prompt.disabled || ui.pending > self.view.ack || self.host.is_none();
        let mut message_theme = theme;
        message_theme.text = theme.muted;
        let mut panel = div()
            .id("question")
            .test_support()
            .role(Role::Dialog)
            .aria_label(prompt.title.clone())
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap(px(8.))
            .px(px(10.))
            .py(px(9.))
            .border_1()
            .border_color(theme.border)
            .rounded(px(8.))
            .bg(rgb(theme.raised))
            .text_color(rgb(theme.text))
            .text_size(px(11.))
            .line_height(px(11. * 1.45))
            .child(
                div()
                    .min_w_0()
                    .text_size(theme.prose_size)
                    .line_height(px(21.))
                    .child(crate::markdown::rich_text(
                        &format!("extension-title:{}", prompt.id),
                        &prompt.title,
                        theme,
                    )),
            )
            .when(!prompt.message.is_empty(), |d| {
                d.child(
                    div()
                        .min_w_0()
                        .text_size(theme.prose_size)
                        .line_height(px(21.))
                        .text_color(rgb(theme.muted))
                        .child(crate::markdown::rich_text(
                            &format!("extension-message:{}", prompt.id),
                            &prompt.message,
                            message_theme,
                        )),
                )
            });
        if prompt.method == Method::Select {
            let mut list = div()
                .id("extension-options")
                .test_support()
                .role(Role::ListBox)
                .flex()
                .flex_col()
                .w_full()
                .min_w_0()
                .min_h(px(32.))
                .max_h(window.viewport_size().height * 0.4)
                .overflow_y_scroll()
                .track_scroll(&ui.scroll);
            for (index, label) in prompt.options.iter().enumerate() {
                let focus = ui.controls[index].clone();
                let hovered = focus.clone();
                let selected = ui.cursor == index;
                list = list.child(
                    theme
                        .option(
                            theme.button(("option", index), label.clone()),
                            selected,
                            selected,
                        )
                        .role(Role::ListBoxOption)
                        .aria_selected(selected)
                        .track_focus(&focus)
                        .w_full()
                        .min_w_0()
                        .justify_start()
                        .px(px(8.))
                        .py(px(5.))
                        .text_size(px(11.))
                        .line_height(px(11. * 1.45))
                        .disabled(disabled)
                        .when(disabled, |b| b.opacity(0.45))
                        .child(div().min_w_0().max_w_full().child(label.clone()))
                        .on_hover(cx.listener(move |this, entered: &bool, window, cx| {
                            let ui = &mut this.extension_ui;
                            if !entered || disabled || ui.controls.get(index) != Some(&hovered) {
                                return;
                            }
                            let within = ui
                                .focused(window)
                                .is_some_and(|i| i + 1 < ui.controls.len());
                            if within && !hovered.is_focused(window) {
                                hovered.focus(window, cx);
                            }
                            if ui.cursor != index {
                                ui.cursor = index;
                                cx.notify();
                            }
                        }))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if this.extension_ui.controls.get(index) == Some(&focus) {
                                this.answer_extension(index, cx);
                            }
                        })),
                );
            }
            panel = panel.child(list.when(prompt.options.is_empty(), |list| {
                list.child(
                    div()
                        .px(px(8.))
                        .py(px(5.))
                        .text_color(rgb(theme.muted))
                        .child("No options available"),
                )
            }));
        }
        if let Some(field) = &ui.field {
            let input = InputBase::new("extension-input")
                .disabled(disabled)
                .on_action(|_: &Enter, _, cx| cx.stop_propagation())
                .w_full()
                .min_w_0()
                .flex()
                .flex_col()
                .px(px(8.))
                .text_size(px(11.))
                .line_height(px(11. * 1.45))
                .when(prompt.method == Method::Input, |i| {
                    i.h(px(28.)).justify_center()
                })
                .when(prompt.method == Method::Editor, |i| {
                    i.py(px(6.))
                        .min_h(px(120.))
                        .max_h((window.viewport_size().height * 0.35).min(px(300.)))
                })
                .rounded(px(4.))
                .border_1()
                .border_color(theme.border)
                .bg(rgb(theme.canvas))
                .when(!ui.controls[0].is_focused(window) && !disabled, |i| {
                    i.hover(move |s| {
                        s.border_color(theme.border.blend(rgb(theme.muted).opacity(0.45)))
                    })
                })
                .when(ui.controls[0].is_focused(window) && !disabled, |i| {
                    i.border_color(rgb(theme.accent))
                        .shadow(vec![theme.focus_ring()])
                })
                .when(disabled, |i| i.opacity(0.45));
            panel = panel.child(match field {
                Field::Input(e) => crate::menu::text_menu(input, e, cx)
                    .semantic_owner(e.entity_id())
                    .child(e.clone()),
                Field::Editor(e) => crate::menu::text_menu(input, e, cx)
                    .semantic_owner(e.entity_id())
                    .child(e.clone()),
            });
        }
        if !prompt.error.is_empty() {
            panel = panel.child(
                div()
                    .id("extension-error")
                    .test_support()
                    .role(Role::Status)
                    .aria_label(prompt.error.clone())
                    .text_color(rgb(theme.danger))
                    .text_size(px(10.))
                    .child(prompt.error.clone()),
            );
        }
        let mut footer = div().flex().flex_wrap().gap(px(4.));
        for (offset, &label) in prompt.actions().iter().enumerate() {
            let index = ui.controls.len() - prompt.actions().len() + offset;
            let focus = ui.controls[index].clone();
            let tone = if offset == 0 && prompt.method != Method::Select {
                Tone::Primary
            } else {
                Tone::Secondary
            };
            let button = theme.action(
                ("extension-action", offset),
                label,
                tone,
                Size::Sm,
                disabled,
            );
            let id = format!("extension-{label}");
            footer = footer.child(
                self.hints
                    .attach(button, &id, focus.clone(), Hint::new(label), window, cx)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if this.extension_ui.controls.get(index) == Some(&focus) {
                            this.answer_extension(index, cx);
                        }
                    })),
            );
        }
        div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .px(px(12.))
            .child(panel.child(footer))
    }
}

#[cfg(test)]
mod tests {
    use super::{EnterResult::*, Method::*};

    #[test]
    fn held_enter_cannot_answer_an_interrupting_question() {
        for method in [Select, Confirm, Input, Editor] {
            assert_eq!(method.enter(1, false, false, true), Ignore);
            assert_eq!(method.enter(0, true, true, true), Ignore);
        }
        assert_eq!(Select.enter(1, true, false, false), Ignore);
        assert_eq!(Select.enter(1, false, false, false), Answer(1));
    }

    #[test]
    fn editor_footer_enter_activates_the_focused_action() {
        assert_eq!(Editor.enter(0, false, true, false), Newline);
        assert_eq!(Editor.enter(1, false, false, false), Answer(1));
        assert_eq!(Editor.enter(2, false, false, false), Answer(2));
        assert_eq!(Editor.enter(2, true, false, false), Answer(0));
        assert_eq!(Input.enter(2, false, false, false), Answer(2));
    }

    #[test]
    fn editor_newlines_and_explicit_confirmation_shortcuts() {
        assert_eq!(Editor.enter(0, false, false, false), Newline);
        assert_eq!(Editor.enter(0, true, false, false), Answer(0));
        assert_eq!(Input.enter(0, false, false, false), Answer(0));
        assert_eq!(Confirm.enter(1, false, false, false), Answer(1));
        assert_eq!(Confirm.enter(1, true, false, false), Answer(0));
        assert_eq!(Confirm.enter(0, true, true, false), Answer(1));
    }
}
