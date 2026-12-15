use crate::{
    Tau,
    bridge::{Action, View},
    picker::Picker,
    theme::{ComposerAction, MONO, Size, Theme, Tone},
    tooltip::Hint,
};
use gpui_kit::{
    Context, Focusable, FontWeight, Role, ScrollHandle, TestSupportExt, Window,
    base::{
        InputBase,
        input::{Enter, Escape, IndentInline, MoveDown, MoveUp},
    },
    div,
    prelude::*,
    px, relative, rgb,
};

#[derive(serde::Deserialize, PartialEq)]
struct Command {
    name: String,
    source: String,
    description: Option<String>,
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerView {
    commands: Vec<Command>,
    setup: String,
    retrying_setup: bool,
    can_retry_setup: bool,
    status: String,
    recover_reload: bool,
    stopping: bool,
    retry_reason: String,
}

#[derive(Default)]
pub struct ComposerUi {
    cursor: usize,
    dismissed: bool,
    attachment_hint: bool,
    scroll: ScrollHandle,
}

fn slash_query(text: &str) -> bool {
    text.strip_prefix('/').is_some_and(|query| {
        !query.contains(['/', '\u{feff}']) && !query.contains(char::is_whitespace)
    })
}

enum MenuKey {
    Escape,
    Move(isize),
    Complete,
    Submit(bool),
}

impl Tau {
    pub fn sync_composer(&mut self, next: &View) {
        if next.target != self.view.target {
            self.composer_ui = ComposerUi::default();
            return;
        }
        if next.draft != self.view.draft || next.attachments.files.is_empty() {
            self.composer_ui.attachment_hint = false;
        }
        if next.draft != self.view.draft || next.composer.commands != self.view.composer.commands {
            self.composer_ui.cursor = 0;
            self.composer_ui.scroll.scroll_to_item(0);
            if !slash_query(&next.draft) {
                self.composer_ui.dismissed = false;
            }
        }
    }

    fn choose_slash(
        &mut self,
        command: Option<String>,
        complete: bool,
        follow_up: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.pending_send > self.view.ack
            || self.picker.is_some()
            || self.projects_open()
            || self.quit_open()
            || self.pending_navigation > self.view.ack
            || !self.view.can_draft
            || self.view.prompt.is_some()
        {
            return;
        }
        if !complete && !self.view.attachments.files.is_empty() {
            self.composer_ui.attachment_hint = true;
            cx.notify();
            return;
        }
        if complete && let Some(name) = &command {
            // Make the very next keystroke part of the arguments. replace_all
            // records undo and emits Change through the normal draft path.
            self.editor.update(cx, |input, cx| {
                let draft = format!("/{name} ");
                let end = draft.len();
                input.replace_all(draft, window, cx);
                input.set_selected_range(end..end, cx);
            });
            return;
        }
        self.dispatch(
            Action::Composer {
                target: self.view.target.clone(),
                operation: if complete { "complete" } else { "submit" }.into(),
                text: self.editor.read(cx).value().to_string(),
                command,
                follow_up,
            },
            cx,
        );
        if !complete {
            self.start_next_draft(window, cx);
        }
        self.focus_editor(window, cx);
        cx.notify();
    }

    // Kit handles editing actions before raw key-down listeners. Capture only
    // menu keys on the textarea's own path, leaving Shift+Enter and IME alone.
    fn slash_key(&mut self, key: MenuKey, window: &mut Window, cx: &mut Context<Self>) {
        let editor = self.editor.read(cx);
        if self.picker.is_some()
            || !editor.focus_handle(cx).is_focused(window)
            || !self.view.can_draft
            || editor.is_composing()
        {
            return;
        }
        let text = editor.value();
        let current = text.as_ref() == self.view.draft;
        let commands = &self.view.composer.commands;
        if self.composer_ui.dismissed
            || !slash_query(text.as_ref())
            || (current && commands.is_empty())
        {
            if let MenuKey::Submit(follow_up) = key {
                // Capture the value at Enter, not after later keystrokes in
                // this input batch have already mutated the editor.
                cx.stop_propagation();
                window.prevent_default();
                self.submit(follow_up, window, cx);
            }
            return;
        }
        cx.stop_propagation();
        window.prevent_default();
        match key {
            MenuKey::Escape => self.composer_ui.dismissed = true,
            MenuKey::Move(delta) => {
                if current {
                    let ui = &mut self.composer_ui;
                    ui.cursor = ui
                        .cursor
                        .saturating_add_signed(delta)
                        .min(commands.len() - 1);
                    ui.scroll.scroll_to_item(ui.cursor);
                }
            }
            MenuKey::Complete | MenuKey::Submit(_) => {
                let name = if current {
                    let Some(command) = commands.get(self.composer_ui.cursor) else {
                        return;
                    };
                    Some(command.name.clone())
                } else {
                    None
                };
                self.choose_slash(
                    name,
                    matches!(key, MenuKey::Complete),
                    matches!(key, MenuKey::Submit(true)),
                    window,
                    cx,
                );
            }
        }
        cx.notify();
    }

    fn slash_menu(&self, theme: Theme, window: &Window, cx: &Context<Self>) -> impl IntoElement {
        let mut menu = div()
            .id("command-menu")
            .test_support()
            .role(Role::ListBox)
            .aria_label("Commands")
            .absolute()
            .occlude()
            .left(px(10.))
            .right(px(12.))
            .max_w(px(540.))
            .when(self.view.empty, |s| s.top(px(46.)))
            .when(!self.view.empty, |s| s.bottom(relative(1.)).mb(px(-1.)))
            .max_h((window.viewport_size().height * 0.48).min(px(300.)))
            .track_scroll(&self.composer_ui.scroll)
            .overflow_y_scroll()
            .p(px(8.))
            .rounded(px(8.))
            .bg(rgb(theme.raised))
            .border_1()
            .border_color(theme.border)
            .shadow(vec![theme.soft_shadow(8., 20.)]);
        for (index, command) in self.view.composer.commands.iter().enumerate() {
            let selected = self.composer_ui.cursor == index;
            let name = command.name.clone();
            let target = self.view.target.clone();
            let label = format!("/{name}");
            let copy = div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(2.))
                .child(
                    div()
                        .truncate()
                        .font_family(MONO)
                        .text_size(px(11.))
                        .line_height(px(13.))
                        .child(label.clone()),
                )
                .when_some(
                    command.description.clone().filter(|s| !s.is_empty()),
                    |s, description| {
                        s.child(
                            div()
                                .truncate()
                                .text_size(px(10.))
                                .line_height(px(14.5))
                                .min_h(px(14.5))
                                .text_color(rgb(theme.muted))
                                .child(description),
                        )
                    },
                );
            menu = menu.child(
                theme
                    .option(
                        theme.button(("command-option", index), label),
                        selected,
                        selected,
                    )
                    .role(Role::ListBoxOption)
                    .aria_selected(selected)
                    .focusable(false)
                    .w_full()
                    .min_w_0()
                    .px(px(8.))
                    .pt(px(5.))
                    .pb(px(6.))
                    .gap(px(10.))
                    .child(copy)
                    .child(
                        div()
                            .flex_shrink_0()
                            .self_end()
                            .text_size(px(10.))
                            .line_height(px(12.))
                            .text_color(rgb(theme.faint))
                            .child(command.source.clone()),
                    )
                    .on_hover(cx.listener(move |this, entered: &bool, _, cx| {
                        if *entered
                            && index < this.view.composer.commands.len()
                            && index != this.composer_ui.cursor
                        {
                            this.composer_ui.cursor = index;
                            cx.notify();
                        }
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if this.view.target == target
                            && this.editor.read(cx).value().as_ref() == this.view.draft
                            && this
                                .view
                                .composer
                                .commands
                                .get(index)
                                .is_some_and(|c| c.name == name)
                        {
                            this.choose_slash(Some(name.clone()), false, false, window, cx);
                        }
                    })),
            );
        }
        menu
    }

    fn composer_notices(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let composer = &self.view.composer;
        let mut notices = div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .text_size(px(11.))
            .line_height(px(15.))
            .text_color(rgb(theme.muted));
        for (id, message, label, disabled) in [
            (
                "retrySetup",
                &composer.setup,
                if composer.retrying_setup {
                    "Retrying…"
                } else {
                    "Retry Setup"
                },
                !composer.can_retry_setup,
            ),
            (
                "recoverReload",
                &composer.status,
                "Recover Pi Runtime",
                composer.stopping,
            ),
        ] {
            let setup = id == "retrySetup";
            if message.is_empty() || (!setup && !composer.recover_reload) {
                continue;
            }
            let mut row = div()
                .id(id)
                .test_support()
                .role(if setup { Role::Alert } else { Role::Status })
                .flex()
                .items_center()
                .gap(px(6.))
                .px(px(4.))
                .pb(px(4.))
                .when(setup, |s| s.flex_col().items_start().gap(px(0.)))
                .child(
                    div()
                        .min_w_0()
                        .when(!setup, |s| s.flex_1())
                        .when(setup, |s| {
                            s.w_full()
                                .flex()
                                .flex_col()
                                .gap(px(2.))
                                .px(px(10.))
                                .py(px(7.))
                                .rounded(px(6.))
                                .border_1()
                                .border_color(theme.border.blend(rgb(theme.danger).opacity(0.32)))
                                .bg(rgb(theme.raised).blend(rgb(theme.danger).opacity(0.07)))
                                .text_size(px(12.))
                                .line_height(px(18.))
                                .text_color(rgb(theme.text))
                                .child(
                                    div()
                                        .text_size(px(9.))
                                        .line_height(px(10.8))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(rgb(theme.danger))
                                        .truncate()
                                        .child("Model Setup Failed"),
                                )
                        })
                        .child(message.clone()),
                );
            if setup || composer.recover_reload {
                let target = self.view.target.clone();
                let button = theme.action(
                    if setup {
                        "retry-setup"
                    } else {
                        "recover-reload"
                    },
                    label,
                    Tone::Secondary,
                    Size::Sm,
                    disabled,
                );
                row = row.child(
                    self.hints
                        .button(button, id, Hint::new(label), window, cx)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.dispatch(
                                Action::Composer {
                                    target: target.clone(),
                                    operation: id.into(),
                                    text: String::new(),
                                    command: None,
                                    follow_up: false,
                                },
                                cx,
                            );
                            this.focus_editor(window, cx);
                        })),
                );
            }
            notices = notices.child(row);
        }
        if !composer.retry_reason.is_empty() {
            notices = notices.child(
                div()
                    .id("composer-retry")
                    .test_support()
                    .role(Role::Status)
                    .px(px(4.))
                    .truncate()
                    .child(format!("Retrying… {}", composer.retry_reason)),
            );
        }
        notices
    }

    pub fn composer(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let view = &self.view;
        let mut toolbar = div()
            .flex()
            .items_center()
            .gap(px(2.))
            .h(px(22.))
            .flex_shrink_0();
        for (id, label, picker, options, width) in [
            ("model", &view.model, Picker::Models, &view.models, 210.),
            ("effort", &view.effort, Picker::Efforts, &view.efforts, 110.),
        ] {
            let disabled = view.settings_disabled || options.is_empty();
            let hint = if picker == Picker::Models {
                Hint::new("Model").shortcut("⌘⇧M", "Ctrl+Shift+M")
            } else {
                Hint::new("Thinking Effort").shortcut("⌘⇧E", "Ctrl+Shift+E")
            };
            toolbar =
                toolbar.child(
                    self.hints
                        .button(
                            self.anchor_picker(
                                theme.selector(id, label, width, disabled).when(
                                    self.selector_open(picker),
                                    |button| {
                                        button
                                            .bg(rgb(theme.canvas))
                                            .hover(move |s| {
                                                s.bg(rgb(theme.canvas)
                                                    .blend(gpui_kit::rgba(theme.hover)))
                                                    .border_color(theme.border)
                                            })
                                            .border_color(rgb(theme.accent))
                                            .text_color(rgb(theme.text))
                                            .shadow(vec![theme.focus_ring()])
                                    },
                                ),
                                picker,
                            ),
                            id,
                            hint,
                            window,
                            cx,
                        )
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.open_picker(picker, window, cx)
                        })),
                );
        }
        toolbar = toolbar.child(div().flex_1().min_w_0().when(
            !view.composer.status.is_empty() && !view.composer.recover_reload,
            |status| {
                status.child(
                    div()
                        .id("composer-status")
                        .test_support()
                        .role(Role::Status)
                        .text_size(px(10.))
                        .line_height(px(14.5))
                        .text_color(rgb(theme.faint))
                        .truncate()
                        .child(view.composer.status.clone()),
                )
            },
        ));
        if let Some(button) = self.attach_button(theme, window, cx) {
            toolbar = toolbar.child(button);
        }
        if !view.streaming
            || !self.editor.read(cx).value().trim().is_empty()
            || !view.attachments.files.is_empty()
        {
            let action = if view.streaming {
                ComposerAction::Queue
            } else {
                ComposerAction::Send
            };
            toolbar = toolbar.child(
                theme
                    .composer_action(action, !self.can_send(cx))
                    .map(|b| {
                        self.hints.button(
                            b,
                            "send",
                            Hint::new(if view.streaming {
                                "Queue Steering Message"
                            } else {
                                "Send Message"
                            })
                            .shortcut("↩", "Enter"),
                            window,
                            cx,
                        )
                    })
                    .on_click(cx.listener(|this, _, window, cx| this.submit(false, window, cx))),
            );
        } else {
            let target = view.target.clone();
            toolbar = toolbar.child(
                theme
                    .composer_action(ComposerAction::Stop, !view.can_stop)
                    .map(|b| {
                        self.hints.button(
                            b,
                            "stop",
                            Hint::new("Stop Pi").shortcut("⌘.", "Ctrl+."),
                            window,
                            cx,
                        )
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.dispatch(
                            Action::Stop {
                                target: target.clone(),
                            },
                            cx,
                        );
                        this.focus_editor(window, cx);
                    })),
            );
        }
        let show_commands = !self.composer_ui.dismissed
            && self.picker.is_none()
            && view.can_draft
            && !view.composer.commands.is_empty()
            && self.editor.read(cx).value().as_ref() == view.draft;
        let area = div()
            .relative()
            .flex()
            .flex_col()
            .pt(px(6.))
            .pl(px(6.))
            .pr(px(8.))
            .pb(px(8.))
            .when(view.empty, |area| area.flex_1().min_h_0())
            .when(!view.empty, |area| area.flex_shrink_0())
            .capture_action(
                cx.listener(|this, _: &gpui_kit::base::input::Paste, window, cx| {
                    this.paste_attachments(window, cx);
                }),
            )
            .capture_action(cx.listener(|this, _: &MoveUp, window, cx| {
                this.slash_key(MenuKey::Move(-1), window, cx)
            }))
            .capture_action(cx.listener(|this, _: &MoveDown, window, cx| {
                this.slash_key(MenuKey::Move(1), window, cx)
            }))
            .capture_action(cx.listener(|this, _: &IndentInline, window, cx| {
                this.slash_key(MenuKey::Complete, window, cx)
            }))
            .capture_action(cx.listener(|this, _: &Escape, window, cx| {
                this.slash_key(MenuKey::Escape, window, cx)
            }))
            .capture_action(cx.listener(|this, action: &Enter, window, cx| {
                if !action.shift {
                    this.slash_key(MenuKey::Submit(action.secondary), window, cx);
                }
            }))
            .child(
                crate::menu::text_menu(InputBase::new("composer"), &self.editor, cx)
                    .semantic_owner(self.editor.entity_id())
                    .disabled(!view.can_draft || self.pending_navigation > view.ack)
                    .on_action(|_: &Enter, _, cx| cx.stop_propagation())
                    .w_full()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .when(view.empty, |input| input.flex_1().min_h_0().pt(px(16.)))
                    .when(!view.empty, |input| input.pt(px(4.)))
                    .px(px(4.))
                    .pb(px(2.))
                    .text_size(theme.prose_size)
                    .line_height(px(13. * 1.45))
                    .child(self.editor.clone()),
            )
            .child(toolbar)
            .when(show_commands, |area| {
                area.child(self.slash_menu(theme, window, cx))
            });
        div()
            .flex()
            .flex_col()
            .when(!view.can_draft, |s| s.opacity(0.68))
            .when(view.empty, |s| s.flex_1().min_h_0())
            .when(!view.empty, |s| {
                s.flex_shrink_0().border_t_1().border_color(theme.border)
            })
            .map(|s| self.attachment_drop_zone(s, theme, cx))
            .child(self.composer_notices(theme, window, cx))
            .when(self.composer_ui.attachment_hint, |s| {
                s.child(
                    div()
                        .id("attachment-command-hint")
                        .role(Role::Alert)
                        .px(px(10.))
                        .text_size(px(11.))
                        .text_color(rgb(theme.muted))
                        .child("Complete the command with Tab, then send your attachments."),
                )
            })
            .children(self.attachment_rows(theme, window, cx))
            .child(area)
    }
}

#[cfg(test)]
mod tests {
    use super::slash_query;

    #[test]
    fn only_a_single_unfinished_command_accepts_menu_keys() {
        for text in ["/", "/pr", "/skill:example"] {
            assert!(slash_query(text));
        }
        for text in ["", " /", "//", "/usr/lib", "/plan ", "/plan\n", "/a\tb"] {
            assert!(!slash_query(text));
        }
    }
}
