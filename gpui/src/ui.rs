use gpui_kit::{
    Context, Render, Role, TestSupportExt, Window, WindowControlArea, base::SelectableText, div,
    prelude::*, px, relative, rgb, rgba,
};

use crate::{Tau, spinner::Spinner, theme::Theme};

const PROSE_LINE: f32 = 21.;
const PARAGRAPH_GAP: f32 = 9.;

pub fn paragraph(
    index: usize,
    text: &str,
    theme: Theme,
    marks: impl Iterator<Item = crate::markdown::Mark>,
) -> gpui_kit::Div {
    // Kit adds one newline between selected runs. Retain the other for copy,
    // clipping the blank line so its hitbox can't overlap the next paragraph.
    let separated = text.ends_with("\n\n");
    let content = if separated {
        &text[..text.len() - 1]
    } else {
        text
    };
    let run = SelectableText::new(("paragraph", index), content.to_owned())
        .highlights(marks.filter_map(|(mut range, style)| {
            range.end = range.end.min(content.len());
            (!range.is_empty()).then_some((range, style))
        }))
        .selection_color(rgba(theme.selection).into());
    if separated {
        div()
            .overflow_hidden()
            .child(div().mb(px(PARAGRAPH_GAP - PROSE_LINE)).child(run))
    } else {
        div().child(run)
    }
}

impl Render for Tau {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::for_window(window, cx);
        if !self.quit_open() {
            self.sync_feedback(window, cx);
        }
        self.sync_quit(window, cx);
        self.prepare_project_drag(window);
        self.sync_diagrams(theme, window, cx);
        self.hints.begin(window, cx);
        let mut root = div()
            .track_focus(&self.root_focus)
            .relative()
            .size_full()
            .flex()
            .font_family("TauInter")
            .bg(rgb(theme.canvas))
            .text_color(rgb(theme.text))
            .text_size(px(13.))
            .line_height(relative(1.45))
            .capture_any_mouse_down(cx.listener(|this, _, _, cx| {
                this.hints.dismiss();
                cx.notify();
            }))
            .on_scroll(cx.listener(|this, _, _, cx| {
                this.hints.dismiss();
                cx.notify();
            }))
            .capture_key_down(cx.listener(Self::key))
            .on_key_down(cx.listener(|this, event, window, cx| {
                if this.feature_modal() {
                    return;
                }
                this.session_key(event, None, window, cx);
                this.new_session_key(event, None, window, cx);
            }));
        if !self.view.ready && self.view.owner.is_empty() {
            if !self.feedback_modal_open() {
                root = root
                    .items_center()
                    .justify_center()
                    .child(Spinner::for_status("Loading session", window, cx));
            }
        } else if self.view.projects.is_empty() && self.view.owner.is_empty() {
            self.sidebar_ui.current.replace(None);
            root = root
                .flex_col()
                .child(
                    div()
                        .h(px(30.))
                        .flex()
                        .items_center()
                        .pr(px(8.))
                        .child(
                            div()
                                .flex_1()
                                .h_full()
                                .window_control_area(WindowControlArea::Drag),
                        )
                        .child(self.open_project_button(theme, window, cx))
                        .child(self.settings_button(theme, true, window, cx))
                        .child(self.commands_button(theme, window, cx)),
                )
                .child(
                    div()
                        .id("empty-workspace")
                        .test_support()
                        .role(Role::Status)
                        .aria_label("No projects yet")
                        .flex_1()
                        .flex()
                        .flex_col()
                        .items_center()
                        .justify_center()
                        .gap(px(14.))
                        .child(
                            div()
                                .flex()
                                .gap(px(8.))
                                .text_size(px(11.))
                                .child("tau")
                                .child(
                                    div()
                                        .text_color(rgb(theme.faint))
                                        .child(concat!("v", env!("CARGO_PKG_VERSION"))),
                                ),
                        )
                        .child(
                            div()
                                .text_color(rgb(theme.muted))
                                .text_size(px(12.))
                                .child("No projects yet"),
                        ),
                );
        } else {
            root = root.child(self.sidebar(theme, window, cx));
            if self.view.owner.is_empty() {
                root = root.child(
                    div()
                        .flex_1()
                        .flex()
                        .items_center()
                        .justify_center()
                        .child("Select a session"),
                );
            } else {
                let mut chat = div()
                    .relative()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .flex()
                    .flex_col()
                    .child(self.header(theme, window, cx));
                if self.view.loading {
                    chat = chat.child(
                        div()
                            .flex_1()
                            .flex()
                            .items_center()
                            .justify_center()
                            .pb(px(24.))
                            .child(Spinner::for_status("Loading session", window, cx)),
                    );
                } else if !self.view.empty {
                    chat = chat.child(self.transcript_viewport(theme, window, cx));
                }
                if let Some(status) = self.recovery_status(theme, window, cx) {
                    chat = chat.child(status);
                } else if !self.view.loading && self.view.prompt.is_none() {
                    if self.view.queue_visible() {
                        chat = chat.child(self.message_queue(theme, window, cx));
                    }
                    chat = chat.child(self.composer(theme, window, cx));
                }
                chat = chat.children(self.find_bar(theme, window, cx));
                root = root.child(chat);
            }
            root = root
                .children(self.sidebar_resize_overlay(cx))
                .children(self.project_drag_overlay(theme, window, cx));
        }
        if let Some(picker) = self.picker {
            root = root.child(self.palette(picker, theme, window, cx));
        }
        root = root
            .children(self.projects_overlay(theme, window, cx))
            .children(self.context_menu(theme, window, cx))
            .children(self.diagram_viewer(theme, window, cx))
            .children(self.workspace_overlay(theme, window, cx))
            .children(self.remote_overlay(theme, window, cx))
            .children(self.settings_overlay(theme, window, cx))
            .children(self.attachments_overlay(theme, window, cx))
            .children(self.files_overlay(theme, window, cx))
            .children(self.feedback_overlay(theme, window, cx))
            .children(self.quit_overlay(theme, window, cx));
        if self.picker.is_none() || self.quit_open() || self.feedback_modal_open() {
            root = root.children(self.hints.overlay(theme, window, cx));
        }
        self.app_menu_root(root, window, cx)
    }
}
