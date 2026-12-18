use gpui_kit::{
    AnyElement, Context, KeyDownEvent, MouseButton, ObjectFit, Role, TestSupportExt, Window,
    base::{FocusTrapElement, SelectableText},
    div, img,
    prelude::*,
    px, rgb, rgba,
};

use super::{AttachmentsAction, Op, Preview, media};
use crate::{
    Tau,
    bridge::{Action, View},
    theme::{MONO, Size, Theme, Tone},
    tooltip::Hint,
};

fn active(view: &View) -> Option<&Preview> {
    let attachments = &view.attachments;
    attachments.preview.as_ref().filter(|preview| {
        !view.target.is_empty()
            && attachments.target == view.target
            && attachments.owner == view.owner
            && !attachments.revision.is_empty()
            && attachments.files.iter().any(|file| file.id == preview.id)
    })
}

fn identity(view: &View) -> Option<(&str, &str, &str, &str)> {
    active(view).map(|preview| {
        (
            view.target.as_str(),
            view.owner.as_str(),
            view.attachments.revision.as_str(),
            preview.id.as_str(),
        )
    })
}

impl Tau {
    pub fn attachments_open(&self) -> bool {
        self.host.is_some() && super::intake_enabled() && active(&self.view).is_some()
    }

    fn attachment_preview_action(
        &mut self,
        action: AttachmentsAction,
        expected: &str,
        cx: &mut Context<Self>,
    ) {
        if !self.attachments_open()
            || self.attachments_blocked()
            || self.files_open()
            || action.target != self.view.target
            || action.owner != self.view.owner
            || action.revision != self.view.attachments.revision
            || !active(&self.view).is_some_and(|preview| preview.id == expected)
        {
            return;
        }
        if action.op == Op::Preview
            && !self
                .view
                .attachments
                .files
                .iter()
                .any(|file| file.id == action.id && !file.pending && file.error.is_empty())
        {
            return;
        }
        if !matches!(action.op, Op::Preview | Op::ClosePreview) {
            return;
        }
        // Dismissal must remain available while a preview read is pending.
        self.dispatch(Action::Attachments(action), cx);
        cx.notify();
    }

    fn attachment_browse(&mut self, delta: isize, cx: &mut Context<Self>) {
        let Some(preview) = active(&self.view) else {
            return;
        };
        let files = &self.view.attachments.files;
        let Some(index) = files.iter().position(|file| file.id == preview.id) else {
            return;
        };
        let Some(index) = index.checked_add_signed(delta) else {
            return;
        };
        let Some(file) = files.get(index) else { return };
        let expected = preview.id.clone();
        let action = self.view.attachments.action(Op::Preview, &file.id);
        self.attachment_preview_action(action, &expected, cx);
    }

    // Parent calls this before replacing self.view; content updates do not steal focus.
    pub fn sync_attachments(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        let replaced = self.view.target != next.target
            || self.view.owner != next.owner
            || self.view.attachments.revision != next.attachments.revision;
        if replaced {
            self.attachments_ui.picker = None;
            self.attachments_ui.notice = None;
        }
        if replaced || active(next).is_some() {
            self.attachments_ui.hint = None;
            self.attachments_ui.hint_timer = None;
            self.attachments_ui.hint_ready = false;
        }
        let before = active(&self.view);
        let after = active(next);
        let was_open = before.is_some();
        let changed = identity(&self.view) != identity(next);
        let image_changed = changed
            || before.map(|p| (&p.kind, &p.data_url, p.loading, &p.error))
                != after.map(|p| (&p.kind, &p.data_url, p.loading, &p.error));
        if image_changed {
            self.attachments_ui.decode = None;
            self.attachments_ui.image = None;
            if let Some(preview) =
                after.filter(|p| p.kind == "image" && !p.loading && p.error.is_empty())
            {
                let target = next.target.clone();
                let owner = next.owner.clone();
                let revision = next.attachments.revision.clone();
                let id = preview.id.clone();
                let data_url = preview.data_url.clone();
                self.attachments_ui.decode = Some(cx.spawn(async move |this, cx| {
                    let input = data_url.clone();
                    let image = cx
                        .background_executor()
                        .spawn(async move { media::decode(&input) })
                        .await;
                    let _ = this.update(cx, |this, cx| {
                        if !this.attachments_open()
                            || this.view.target != target
                            || this.view.owner != owner
                            || this.view.attachments.revision != revision
                            || !active(&this.view).is_some_and(|p| {
                                p.id == id
                                    && p.data_url == data_url
                                    && p.kind == "image"
                                    && !p.loading
                                    && p.error.is_empty()
                            })
                        {
                            return;
                        }
                        this.attachments_ui.decode = None;
                        this.attachments_ui.image = image;
                        cx.notify();
                    });
                }));
            }
        }
        if changed {
            self.attachments_ui.scroll = Default::default();
        }
        if after.is_some() && !was_open {
            if self.attachments_ui.origin.is_none() {
                self.attachments_ui.origin = window
                    .focused(cx)
                    .map(|focus| (next.target.clone(), focus, None));
            }
            if !self.attachments_blocked()
                && !self.files_open()
                && !next.feedback_state.modal
                && next.projects_state.rename.is_none()
                && self.host.is_some()
            {
                self.hints.dismiss();
                self.attachments_ui.close.focus(window, cx);
            }
        } else if let Some(preview) = after.filter(|_| changed && was_open) {
            let files = &next.attachments.files;
            let index = files.iter().position(|file| file.id == preview.id);
            let disabled_previous = index.is_none_or(|index| {
                index == 0 || files[index - 1].pending || !files[index - 1].error.is_empty()
            });
            let disabled_next = index.is_none_or(|index| {
                index + 1 >= files.len()
                    || files[index + 1].pending
                    || !files[index + 1].error.is_empty()
            });
            if ((disabled_previous && self.attachments_ui.previous.is_focused(window))
                || (disabled_next && self.attachments_ui.next.is_focused(window)))
                && !self.attachments_blocked()
                && !self.files_open()
                && !next.feedback_state.modal
                && next.projects_state.rename.is_none()
            {
                self.attachments_ui.close.focus(window, cx);
            }
        } else if was_open && after.is_none() {
            let origin = self.attachments_ui.origin.take();
            let target = next.target.clone();
            let owner = next.owner.clone();
            let same_owner = self.view.owner == next.owner;
            // Disabled triggers have no rendered focus binding until the closing frame.
            let compatible = origin.as_ref().is_some_and(|(target, _, id)| {
                *target == next.target
                    && self.view.owner == next.owner
                    && next.attachments.target == next.target
                    && next.attachments.owner == next.owner
                    && next.attachments.files.iter().any(|file| {
                        id.as_ref() == Some(&file.id) && !file.pending && file.error.is_empty()
                    })
            });
            cx.defer_in(window, move |this, window, cx| {
                if this.view.target != target
                    || this.view.owner != owner
                    || this.attachments_open()
                    || this.attachments_blocked()
                    || this.files_open()
                    || this.host.is_none()
                {
                    return;
                }
                if let Some((_, focus, _)) = origin.filter(|(owner, focus, id)| {
                    same_owner
                        && *owner == this.view.target
                        && *focus != this.root_focus
                        && (compatible || id.is_none() && focus.is_rendered(window))
                }) {
                    focus.focus(window, cx);
                } else {
                    this.focus_editor(window, cx);
                }
            });
        }
    }

    pub fn attachments_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.attachments_open() || self.attachments_blocked() || self.files_open() {
            return false;
        }
        let key = &event.keystroke;
        let plain = key.modifiers.number_of_modifiers() == 0;
        match key.key.as_str() {
            "escape" if plain && !event.is_held => {
                if let Some(preview) = active(&self.view) {
                    let id = preview.id.clone();
                    let action = self.view.attachments.action(Op::ClosePreview, &id);
                    self.attachment_preview_action(action, &id, cx);
                }
            }
            "left" if plain => self.attachment_browse(-1, cx),
            "right" if plain => self.attachment_browse(1, cx),
            "tab" if key.modifiers.number_of_modifiers() == u8::from(key.modifiers.shift) => {
                let Some(preview) = active(&self.view) else {
                    return true;
                };
                let files = &self.view.attachments.files;
                let index = files
                    .iter()
                    .position(|file| file.id == preview.id)
                    .unwrap_or(0);
                let mut handles = vec![self.attachments_ui.close.clone()];
                if index > 0 && !files[index - 1].pending && files[index - 1].error.is_empty() {
                    handles.push(self.attachments_ui.previous.clone());
                }
                if index + 1 < files.len()
                    && !files[index + 1].pending
                    && files[index + 1].error.is_empty()
                {
                    handles.push(self.attachments_ui.next.clone());
                }
                let index = handles.iter().position(|handle| handle.is_focused(window));
                let index = index.map_or(
                    if key.modifiers.shift {
                        handles.len() - 1
                    } else {
                        0
                    },
                    |index| {
                        (index
                            + if key.modifiers.shift {
                                handles.len() - 1
                            } else {
                                1
                            })
                            % handles.len()
                    },
                );
                handles[index].focus(window, cx);
            }
            "enter" | "space" if plain && !event.is_held => {
                if self.attachments_ui.close.is_focused(window) {
                    if let Some(preview) = active(&self.view) {
                        let id = preview.id.clone();
                        let action = self.view.attachments.action(Op::ClosePreview, &id);
                        self.attachment_preview_action(action, &id, cx);
                    }
                } else if self.attachments_ui.previous.is_focused(window) {
                    self.attachment_browse(-1, cx);
                } else if self.attachments_ui.next.is_focused(window) {
                    self.attachment_browse(1, cx);
                } else {
                    return true;
                }
            }
            // SelectableText still receives selection/copy, but global shortcuts do not.
            _ => return true,
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn attachments_overlay(
        &mut self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.attachments_open() {
            return None;
        }
        let preview = active(&self.view)?;
        let files = &self.view.attachments.files;
        let index = files.iter().position(|file| file.id == preview.id)?;
        let filename = files[index].name.clone();
        let expected = preview.id.clone();
        let close_action = self.view.attachments.action(Op::ClosePreview, &expected);
        let close_expected = expected.clone();
        let close = self
            .hints
            .attach(
                theme
                    .header_action(
                        "attachment-preview-close",
                        "Close Preview",
                        crate::theme::CROSS,
                    )
                    .opacity(1.)
                    .hover(move |style| style.bg(rgba(theme.hover))),
                "attachment-preview-close",
                self.attachments_ui.close.clone(),
                Hint::new("Close Preview").shortcut("Esc", "Esc"),
                window,
                cx,
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.attachment_preview_action(close_action.clone(), &close_expected, cx);
            }));
        let mut footer = div()
            .flex()
            .flex_shrink_0()
            .justify_center()
            .gap(px(12.))
            .pt(px(14.));
        for (delta, id, label, focus) in [
            (
                -1_isize,
                "attachment-preview-previous",
                "Previous Attachment",
                self.attachments_ui.previous.clone(),
            ),
            (
                1_isize,
                "attachment-preview-next",
                "Next Attachment",
                self.attachments_ui.next.clone(),
            ),
        ]
        .into_iter()
        .filter(|_| files.len() > 1)
        {
            let file = index
                .checked_add_signed(delta)
                .and_then(|index| files.get(index));
            let enabled = file.is_some_and(|file| !file.pending && file.error.is_empty());
            let action = file.map(|file| self.view.attachments.action(Op::Preview, &file.id));
            let expected = expected.clone();
            let button = theme
                .action(id, label, Tone::Secondary, Size::Sm, false)
                .disabled(!enabled)
                .when(!enabled, |button| button.opacity(0.4));
            footer = footer.child(
                self.hints
                    .attach(button, id, focus, Hint::new(label), window, cx)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(action) = &action {
                            this.attachment_preview_action(action.clone(), &expected, cx);
                        }
                    })),
            );
        }
        let image = self.attachments_ui.image.clone();
        let message = if preview.loading
            || (preview.kind == "image" && self.attachments_ui.decode.is_some())
        {
            "Loading preview…"
        } else if !preview.error.is_empty() {
            "This file could not be previewed. Close the preview and try again."
        } else if preview.kind == "image" && image.is_none() {
            "This image could not be previewed."
        } else if preview.kind == "text" && preview.text.is_empty() {
            "Empty document"
        } else if preview.kind != "text" && preview.kind != "image" {
            "Preview unavailable."
        } else {
            ""
        };
        let content = div()
            .id("attachment-preview-content")
            .test_support()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .overflow_scroll()
            .track_scroll(&self.attachments_ui.scroll)
            .when(preview.kind == "text", |body| body.p(px(16.)))
            .when(
                preview.kind == "text" && !preview.loading && preview.error.is_empty(),
                |body| {
                    body.font_family(MONO).whitespace_nowrap().child(
                        SelectableText::new(
                            format!(
                                "attachment-preview-text-{:?}",
                                (
                                    &self.view.target,
                                    &self.view.owner,
                                    &self.view.attachments.revision,
                                    &preview.id,
                                )
                            ),
                            preview.text.clone(),
                        )
                        .selection_color(rgba(theme.selection).into()),
                    )
                },
            )
            .when_some(
                image.filter(|_| {
                    preview.kind == "image" && !preview.loading && preview.error.is_empty()
                }),
                |body, image| {
                    body.child(
                        div()
                            .id("attachment-preview-image")
                            .test_support()
                            .role(Role::Image)
                            .aria_label(filename.clone())
                            .w_full()
                            .h_full()
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(
                                img(image)
                                    .object_fit(ObjectFit::Contain)
                                    .max_w_full()
                                    .max_h_full()
                                    .w_full()
                                    .h_full(),
                            ),
                    )
                },
            )
            .when(!message.is_empty(), |body| {
                body.child(
                    div()
                        .id("attachment-preview-status")
                        .test_support()
                        .role(if preview.loading || self.attachments_ui.decode.is_some() {
                            Role::Status
                        } else if !preview.error.is_empty() || preview.kind == "image" {
                            Role::Alert
                        } else {
                            Role::Status
                        })
                        .flex()
                        .w_full()
                        .h_full()
                        .items_center()
                        .justify_center()
                        .text_color(rgb(theme.muted))
                        .child(message),
                )
            });
        Some(
            div()
                .id("attachment-preview")
                .test_support()
                .role(Role::Dialog)
                .aria_label("Attachment Preview")
                .focus_trap("attachment-preview", &self.attachments_ui.modal)
                .tab_stop(false)
                .absolute()
                .inset_0()
                .occlude()
                .flex()
                .flex_col()
                .min_h_0()
                .px(px(24.))
                .py(px(16.))
                .overflow_hidden()
                .bg(rgb(theme.panel))
                .text_color(rgb(theme.text))
                .text_size(px(12.))
                .line_height(px(19.))
                .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_center()
                        .gap(px(12.))
                        .px(px(32.))
                        .text_size(px(11.))
                        .h(px(36.))
                        .flex_shrink_0()
                        .child(
                            div()
                                .id("attachment-preview-filename")
                                .test_support()
                                .role(Role::Heading)
                                .aria_label(filename.clone())
                                .min_w_0()
                                .truncate()
                                .child(filename),
                        )
                        .child(
                            div()
                                .flex_shrink_0()
                                .text_color(rgb(theme.muted))
                                .child(format!("{} of {}", index + 1, files.len())),
                        ),
                )
                .child(content)
                .when(preview.truncated && preview.kind == "text", |panel| {
                    panel.child(
                        div()
                            .id("attachment-preview-truncated")
                            .role(Role::Status)
                            .px(px(16.))
                            .text_color(rgb(theme.muted))
                            .child("Showing first 512 KiB"),
                    )
                })
                .when(files.len() > 1, |panel| panel.child(footer))
                .child(div().absolute().top(px(9.)).right(px(12.)).child(close))
                .into_any_element(),
        )
    }
}
