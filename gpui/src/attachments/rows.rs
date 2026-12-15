use super::*;
use crate::theme::{CROSS, MONO, Size, Tone};
use gpui_kit::{
    Bounds, Pixels, Role, TestSupportExt,
    base::{Align, ElementExt, Placement, Positioner},
    deferred, div, px, rgba,
};
use std::{cell::Cell, time::Duration};

pub(super) fn attachment_focus_key(target: &str, owner: &str, id: &str) -> String {
    format!("chip-focus-{:?}", (target, owner, id))
}

fn file_badge(file: &AttachmentFileView, theme: Theme) -> Div {
    let extension = file
        .name
        .rsplit_once('.')
        .map(|(_, extension)| extension)
        .filter(|extension| {
            !extension.is_empty()
                && extension.len() <= 4
                && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
        .unwrap_or("FILE")
        .to_uppercase();

    div()
        .flex()
        .items_center()
        .justify_center()
        .flex_shrink_0()
        .min_w(px(16.))
        .h(px(16.))
        .px(px(2.))
        .rounded(px(2.))
        .bg(rgb(if rgb(theme.canvas).r < 0.5 {
            0x080b11
        } else {
            0xebeef0
        }))
        .text_color(rgb(theme.muted))
        .child(extension)
}

impl Tau {
    pub(crate) fn sent_attachments(
        files: &[AttachmentFileView],
        theme: Theme,
        structured: bool,
    ) -> Div {
        div()
            .flex()
            .flex_wrap()
            .gap(px(4.))
            .py(px(4.))
            .when(structured, |d| d.px(px(12.)))
            .children(files.iter().enumerate().map(|(index, file)| {
                div()
                    .id(("sent-attachment", index))
                    .test_support()
                    .role(Role::Label)
                    .aria_label(file.name.clone())
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .p(px(2.))
                    .max_w(px(180.))
                    .min_w_0()
                    .border_1()
                    .border_color(theme.border)
                    .rounded(px(4.))
                    .bg(rgb(theme.canvas))
                    .text_size(px(10.))
                    .line_height(px(16.))
                    .child(file_badge(file, theme))
                    .child(div().min_w_0().truncate().child(file.name.clone()))
            }))
    }

    pub(crate) fn attachment_rows(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        let attachments = &self.view.attachments;
        // Never display a previous session's files while navigation catches up.
        if attachments.target != self.view.target || attachments.owner != self.view.owner {
            return None;
        }
        let notice = self.attachments_ui.notice;
        if attachments.files.is_empty()
            && attachments.reviews.is_empty()
            && attachments.sending.is_none()
            && attachments.error.is_empty()
            && attachments.unsupported.is_empty()
            && !attachments.reading
            && notice.is_none()
        {
            return None;
        }
        let ready = self.attachment_ready() && !self.attachments_open();
        let mut rows = div().flex().flex_col().min_w_0().gap(px(6.));

        if !attachments.reviews.is_empty() {
            let mut reviews = div()
                .id("attachment-reviews")
                .test_support()
                .flex()
                .flex_col()
                .gap(px(4.))
                .max_h(px(112.))
                .overflow_y_scroll();
            for (index, review) in attachments.reviews.iter().enumerate() {
                let label = format!(
                    "{} · {} {}",
                    if review.uncertain {
                        "Delivery unknown. Review before sending again."
                    } else {
                        "Unsent attachments"
                    },
                    review.files.len(),
                    if review.files.len() == 1 {
                        "file"
                    } else {
                        "files"
                    },
                );
                let restore = attachments.action(Op::Restore, &review.id);
                let discard = attachments.action(Op::Discard, &review.id);
                let draft_current = self.last_edit <= self.view.ack
                    && self.editor.read(cx).value().as_ref() == self.view.draft;
                reviews = reviews.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(4.))
                        .text_size(px(11.))
                        .text_color(rgb(theme.muted))
                        .child(div().flex_1().min_w_0().child(label))
                        .child(
                            theme
                                .action(
                                    format!("attachment-restore-{index}"),
                                    "Restore",
                                    Tone::Ghost,
                                    Size::Sm,
                                    !ready || !review.can_restore || !draft_current,
                                )
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    if !this.attachment_row_current(&restore) {
                                        return;
                                    }
                                    this.perform_attachment(restore.clone(), cx);
                                    this.focus_editor(window, cx);
                                })),
                        )
                        .child(
                            theme
                                .action(
                                    format!("attachment-discard-{index}"),
                                    "Discard",
                                    Tone::Ghost,
                                    Size::Sm,
                                    !ready,
                                )
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    if !this.attachment_row_current(&discard) {
                                        return;
                                    }
                                    this.perform_attachment(discard.clone(), cx);
                                    this.focus_editor(window, cx);
                                })),
                        ),
                );
            }
            rows = rows.child(reviews);
        }

        if !attachments.files.is_empty() {
            let mut tooltip = None;
            let mut chips = div()
                .id("draft-attachments")
                .test_support()
                .role(Role::Group)
                .aria_label("Draft Attachments")
                .flex()
                .min_w_0()
                .gap(px(4.))
                .pt(px(6.))
                .pl(px(6.))
                .overflow_x_scroll();
            for (index, file) in attachments.files.iter().enumerate() {
                let preview = attachments.action(Op::Preview, &file.id);
                let remove = attachments.action(Op::Remove, &file.id);
                let disabled = !ready || attachments.sending.is_some();
                let preview_disabled = disabled || file.pending || !file.error.is_empty();
                let trigger = window
                    .use_keyed_state(
                        attachment_focus_key(&attachments.target, &attachments.owner, &file.id),
                        cx,
                        |_, cx| cx.focus_handle(),
                    )
                    .read(cx)
                    .clone();
                let mut open = Button::new(format!("attachment-{index}"))
                    .track_focus(&trigger)
                    .accessibility_label(format!("Preview {}", file.name))
                    .disabled(preview_disabled)
                    .flex()
                    .items_center()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .p(px(2.))
                    .rounded(px(3.))
                    .text_size(px(10.))
                    .line_height(px(16.))
                    .text_color(rgb(theme.text))
                    .when(disabled, |button| button.opacity(0.55))
                    .hover(move |style| style.bg(rgba(theme.hover)))
                    .focus_visible(move |style| style.shadow(vec![theme.focus_ring()]))
                    .child(file_badge(file, theme))
                    .child(div().min_w(px(24.)).truncate().child(file.name.clone()));
                if !preview_disabled && !file.excerpt.is_empty() {
                    let key =
                        attachment_focus_key(&attachments.target, &attachments.owner, &file.id);
                    let bounds =
                        window.use_keyed_state(format!("{key}-excerpt-bounds"), cx, |_, _| {
                            Cell::new(Bounds::<Pixels>::default())
                        });
                    let visible = window.is_window_active()
                        && ((window.last_input_was_keyboard() && trigger.is_focused(window))
                            || (!window.last_input_was_keyboard()
                                && self.attachments_ui.hint.as_ref() == Some(&preview)
                                && self.attachments_ui.hint_ready));
                    if visible {
                        let anchor = bounds.read(cx).get();
                        if !anchor.is_empty() {
                            tooltip = Some(
                                deferred(
                                    Positioner::side(anchor)
                                        .placement(Placement::Top)
                                        .align(Align::Center)
                                        .offset(px(6.))
                                        .margin(px(6.))
                                        .child(
                                            div()
                                                .id("attachment-file-preview")
                                                .test_support()
                                                .role(Role::Tooltip)
                                                .aria_label(file.excerpt.clone())
                                                .max_w(
                                                    (window.viewport_size().width - px(12.))
                                                        .min(px(360.)),
                                                )
                                                .p(px(8.))
                                                .rounded(px(6.))
                                                .border_1()
                                                .border_color(theme.border)
                                                .bg(rgb(theme.raised))
                                                .shadow(vec![theme.soft_shadow(2., 8.)])
                                                .font_family(MONO)
                                                .text_size(px(11.))
                                                .line_height(px(16.))
                                                .text_color(rgb(theme.muted))
                                                .child(
                                                    div()
                                                        .max_h(
                                                            (window.viewport_size().height * 0.36)
                                                                .min(px(160.)),
                                                        )
                                                        .overflow_hidden()
                                                        .child(file.excerpt.clone()),
                                                ),
                                        ),
                                )
                                .with_priority(3),
                            );
                        }
                    }
                    let hover = preview.clone();
                    let leave = preview.clone();
                    open = open
                        .on_prepaint(move |rect, _, cx| bounds.read(cx).set(rect))
                        .on_hover(cx.listener(move |this, entered: &bool, _, cx| {
                            if !*entered && this.attachments_ui.hint.as_ref() == Some(&leave) {
                                this.attachments_ui.hint = None;
                                this.attachments_ui.hint_timer = None;
                                this.attachments_ui.hint_ready = false;
                                cx.notify();
                            }
                        }))
                        .on_mouse_move(cx.listener(
                            move |this, event: &gpui_kit::MouseMoveEvent, window, cx| {
                                if event.pressed_button.is_some()
                                    || window.last_input_was_touch()
                                    || !this.attachment_row_current(&hover)
                                    || this.attachments_ui.hint.as_ref() == Some(&hover)
                                {
                                    return;
                                }
                                this.hints.dismiss();
                                this.attachments_ui.hint_timer = None;
                                this.attachments_ui.hint_ready = false;
                                this.attachments_ui.hint = Some(hover.clone());
                                let expected = hover.clone();
                                this.attachments_ui.hint_timer =
                                    Some(cx.spawn(async move |this, cx| {
                                        cx.background_executor()
                                            .timer(Duration::from_millis(450))
                                            .await;
                                        let _ = this.update(cx, |this, cx| {
                                            if this.attachments_ui.hint.as_ref() == Some(&expected)
                                                && this.attachment_row_current(&expected)
                                            {
                                                this.attachments_ui.hint_timer = None;
                                                this.attachments_ui.hint_ready = true;
                                                cx.notify();
                                            }
                                        });
                                    }));
                                cx.notify();
                            },
                        ));
                }
                if file.pending || !file.error.is_empty() {
                    open = open.child(
                        div()
                            .flex_shrink_0()
                            .text_color(rgb(if file.pending {
                                theme.muted
                            } else {
                                theme.danger
                            }))
                            .child(if file.pending {
                                "Reading…"
                            } else {
                                "Unreadable"
                            }),
                    );
                }
                let open = open.on_click(cx.listener(move |this, _, window, cx| {
                    if !this.attachment_ready()
                        || this.attachments_open()
                        || preview.target != this.view.target
                        || preview.owner != this.view.owner
                        || preview.revision != this.view.attachments.revision
                    {
                        return;
                    }
                    trigger.focus(window, cx);
                    this.attachments_ui.origin = Some((
                        preview.target.clone(),
                        trigger.clone(),
                        Some(preview.id.clone()),
                    ));
                    this.hints.dismiss();
                    this.perform_attachment(preview.clone(), cx);
                }));
                let remove_button = Button::new(format!("remove-attachment-{index}"))
                    .accessibility_label(format!("Remove {}", file.name))
                    .disabled(disabled)
                    .size(px(20.))
                    .flex_shrink_0()
                    .rounded(px(3.))
                    .when(disabled, |button| button.opacity(0.4))
                    .hover(move |style| style.bg(rgba(theme.hover)))
                    .focus_visible(move |style| style.shadow(vec![theme.focus_ring()]))
                    .child(theme.control_icon(CROSS, 10., theme.muted))
                    .on_mouse_move(cx.listener(|this, _, _, cx| {
                        if this.attachments_ui.hint.take().is_some() {
                            this.attachments_ui.hint_timer = None;
                            this.attachments_ui.hint_ready = false;
                            cx.notify();
                        }
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if !this.attachment_row_current(&remove) {
                            return;
                        }
                        this.perform_attachment(remove.clone(), cx);
                        this.focus_editor(window, cx);
                    }));
                chips = chips.child(
                    div()
                        .flex()
                        .items_center()
                        .flex_shrink_0()
                        .max_w(px(180.))
                        .border_1()
                        .border_color(theme.border)
                        .rounded(px(4.))
                        .bg(rgb(theme.canvas))
                        .child(open)
                        .child(remove_button),
                );
            }
            rows = rows
                .child(chips)
                .when_some(tooltip, |rows, tooltip| rows.child(tooltip));
        }

        if let Some(sending) = &attachments.sending {
            let cancel = attachments.action(Op::Cancel, &sending.id);
            rows = rows.child(
                div()
                    .id("attachment-sending")
                    .test_support()
                    .role(Role::Status)
                    .aria_label("Sending attachments")
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(11.))
                    .text_color(rgb(theme.muted))
                    .child("Sending…")
                    .when(sending.can_cancel, |row| {
                        row.child(
                            theme
                                .action(
                                    "attachment-cancel",
                                    "Cancel Upload",
                                    Tone::Ghost,
                                    Size::Sm,
                                    !ready,
                                )
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    if !this.attachment_row_current(&cancel) {
                                        return;
                                    }
                                    this.perform_attachment(cancel.clone(), cx);
                                    this.focus_editor(window, cx);
                                })),
                        )
                    }),
            );
        } else if notice.is_some() || !attachments.error.is_empty() {
            let message = notice
                .map(str::to_owned)
                .unwrap_or_else(|| attachments.error.clone());
            let retry = attachments.action(Op::Retry, "");
            let dismiss = attachments.action(Op::DismissError, "");
            let can_retry =
                attachments.can_retry && attachments.can_send && !attachments.files.is_empty();
            let draft_current = self.last_edit <= self.view.ack
                && self.editor.read(cx).value().as_ref() == self.view.draft;
            rows = rows.child(
                div()
                    .id("attachment-error")
                    .test_support()
                    .role(Role::Alert)
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(11.))
                    .text_color(rgb(theme.danger))
                    .child(div().min_w_0().flex_1().child(message))
                    .when(can_retry && notice.is_none(), |row| {
                        row.child(
                            theme
                                .action(
                                    "attachment-retry",
                                    "Retry",
                                    Tone::Ghost,
                                    Size::Sm,
                                    !ready || !draft_current,
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.perform_attachment(retry.clone(), cx);
                                })),
                        )
                    })
                    .child(
                        theme
                            .action(
                                "attachment-dismiss-error",
                                "Dismiss Error",
                                Tone::Ghost,
                                Size::Sm,
                                !ready,
                            )
                            .on_click(cx.listener(move |this, _, window, cx| {
                                if !this.attachment_ready()
                                    || this.attachments_open()
                                    || this.view.target != dismiss.target
                                    || this.view.owner != dismiss.owner
                                    || this.view.attachments.revision != dismiss.revision
                                {
                                    return;
                                }
                                if notice.is_some() {
                                    this.attachments_ui.notice = None;
                                    cx.notify();
                                } else {
                                    this.perform_attachment(dismiss.clone(), cx);
                                }
                                this.focus_editor(window, cx);
                            })),
                    ),
            );
        } else if attachments.reading {
            rows = rows.child(
                div()
                    .id("attachment-reading")
                    .test_support()
                    .role(Role::Status)
                    .text_size(px(11.))
                    .text_color(rgb(theme.muted))
                    .child("Reading attachments…"),
            );
        }
        if !attachments.unsupported.is_empty() {
            rows = rows.child(
                div()
                    .id("attachment-unavailable")
                    .test_support()
                    .role(Role::Status)
                    .text_size(px(11.))
                    .text_color(rgb(theme.muted))
                    .child(attachments.unsupported.clone()),
            );
        }
        Some(rows)
    }

    fn attachment_row_current(&self, action: &AttachmentsAction) -> bool {
        self.attachment_ready()
            && !self.attachments_open()
            && action.target == self.view.target
            && action.owner == self.view.owner
            && action.revision == self.view.attachments.revision
    }
}
