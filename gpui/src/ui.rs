use gpui_kit::{
    Context, Render, Role, TestSupportExt, Window, WindowControlArea, div, prelude::*, px,
    relative, rgb,
};

use crate::{Tau, spinner::Spinner, theme::Theme};

const VERSION: &str = concat!("v", env!("CARGO_PKG_VERSION"));

impl Tau {
    pub(super) fn version_label(
        &self,
        theme: Theme,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> gpui_kit::AnyElement {
        #[cfg(feature = "app")]
        if self.updates.can_check() && self.settings_available() {
            use crate::{
                theme::{Size, Tone},
                tooltip::Hint,
            };
            let hint = Hint::new("Check for Updates");
            let button = theme
                .action("app-version", VERSION, Tone::Ghost, Size::Sm, false)
                .accessibility_label(concat!(
                    "Tau ",
                    env!("CARGO_PKG_VERSION"),
                    ", Check for Updates"
                ));
            return self
                .hints
                .button(button, "app-version", hint, _window, _cx)
                .on_click(_cx.listener(|this, _, _, cx| {
                    // A download may have finished since render. This control never restarts Tau.
                    if this.updates.can_check() && this.settings_available() {
                        this.check_updates(true, cx);
                    }
                }))
                .into_any_element();
        }
        div()
            .id("app-version")
            .test_support()
            .role(Role::Label)
            .aria_label(VERSION)
            .px(px(8.))
            .line_height(px(22.))
            .text_size(px(10.))
            .text_color(rgb(theme.muted))
            .child(VERSION)
            .into_any_element()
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
                        .window_control_area(WindowControlArea::Drag),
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
                                .items_center()
                                .text_size(px(11.))
                                .child("tau")
                                .child(self.version_label(theme, window, cx)),
                        )
                        .child(
                            div()
                                .text_color(rgb(theme.muted))
                                .text_size(px(12.))
                                .child("No projects yet"),
                        ),
                );
            #[cfg(feature = "app")]
            if let Some(status) = self.update_button(theme, window, cx) {
                root = root.child(div().flex().justify_center().pb(px(12.)).child(status));
            }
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
