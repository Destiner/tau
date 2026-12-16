use gpui_kit::base::ElementExt;
use std::time::Duration;

use gpui_kit::{
    Anchor, App, Context, FocusHandle, FontWeight, KeyDownEvent, Role, ScrollHandle, Subscription,
    Task, TestSupportExt, Window, anchored, deferred, div, point, prelude::*, px, relative, rgb,
    rgba,
};

use crate::{
    Tau,
    bridge::{Action, Queue, View},
    theme::{CROSS, Size, Theme, Tone},
    tooltip::Hint,
};

impl Queue {
    pub fn is_empty(&self) -> bool {
        self.steering.is_empty() && self.follow_up.is_empty()
    }

    fn rail_index(&self, index: usize) -> usize {
        // The divider is a scroll child, not a message.
        index + usize::from(!self.steering.is_empty() && index >= self.steering.len())
    }
}

impl View {
    pub fn queue_visible(&self) -> bool {
        !self.loading
            && !self.disconnected
            && (!self.queue.is_empty()
                || !self.queue_feedback.is_empty()
                || !self.failed_drafts.is_empty())
    }
}

struct Chip {
    focus: FocusHandle,
    _listeners: [Subscription; 2],
}

pub struct QueueUi {
    rail: ScrollHandle,
    chips: Vec<Chip>,
    preview: Option<usize>,
    pending: Option<usize>,
    hovered: Option<(usize, bool)>,
    timer: Option<Task<()>>,
    review_button: FocusHandle,
    details: FocusHandle,
    return_focus: Option<FocusHandle>,
}

impl QueueUi {
    pub fn new(cx: &App) -> Self {
        Self {
            rail: ScrollHandle::new(),
            chips: Vec::new(),
            preview: None,
            pending: None,
            hovered: None,
            timer: None,
            review_button: cx.focus_handle(),
            details: cx.focus_handle(),
            return_focus: None,
        }
    }

    pub fn hide_preview(&mut self) {
        self.timer = None;
        self.pending = None;
        self.preview = None;
        self.hovered = None;
    }

    fn pointer(&mut self, index: usize, preview: bool, entered: bool, cx: &Context<Tau>) {
        // The overlay may receive enter before its chip receives leave.
        let surface = (index, preview);
        if entered {
            self.hovered = Some(surface);
        } else if self.hovered.is_some_and(|current| current != surface) {
            return;
        } else {
            self.hovered = None;
        }
        self.hover(index, entered, cx);
    }

    fn hover(&mut self, index: usize, entered: bool, cx: &Context<Tau>) {
        if !entered && self.pending.or(self.preview) != Some(index) {
            return;
        }
        self.pending = entered.then_some(index);
        self.timer = None;
        if self.preview == self.pending {
            return;
        }
        let delay = Duration::from_millis(if entered { 180 } else { 60 });
        self.timer = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(delay).await;
            let _ = this.update(cx, |this, cx| {
                this.queue_ui.preview = this.queue_ui.pending.take();
                cx.notify();
            });
        }));
    }
}

impl Tau {
    pub fn sync_queue(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        let changed = next.target != self.view.target;
        if changed || !next.queue_visible() || next.failed_drafts.is_empty() {
            self.queue_ui.return_focus = None;
        }
        if !changed
            && self.view.queue == next.queue
            && self.view.queue_visible() == next.queue_visible()
        {
            return;
        }
        let ui = &mut self.queue_ui;
        ui.hide_preview();
        ui.chips.clear();
        if changed || !next.queue_visible() {
            ui.rail = ScrollHandle::new();
        }
        if !next.queue_visible() {
            return;
        }
        for index in 0..next.queue.steering.len() + next.queue.follow_up.len() {
            let focus = cx.focus_handle();
            let show = cx.on_focus(&focus, window, move |this, _, cx| {
                this.queue_ui.hide_preview();
                this.queue_ui.preview = Some(index);
                this.queue_ui
                    .rail
                    .scroll_to_item(this.view.queue.rail_index(index));
                cx.notify();
            });
            let hide = cx.on_blur(&focus, window, move |this, _, cx| {
                this.queue_ui.hover(index, false, cx);
            });
            ui.chips.push(Chip {
                focus,
                _listeners: [show, hide],
            });
        }
    }

    pub fn review_queue(&mut self, from_button: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.queue_ui.return_focus.is_some() {
            self.close_review(window, cx);
        } else if self.view.queue_visible() && !self.view.failed_drafts.is_empty() {
            self.queue_ui.hide_preview();
            self.queue_ui.return_focus = Some(
                window
                    .focused(cx)
                    .filter(|_| !from_button)
                    .unwrap_or_else(|| self.queue_ui.review_button.clone()),
            );
            self.queue_ui.details.focus(window, cx);
            cx.notify();
        }
    }

    fn close_review(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(handle) = self.queue_ui.return_focus.take() {
            handle.focus(window, cx);
            cx.notify();
        }
    }

    pub fn escape_queue(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.queue_ui.preview.is_some() {
            self.queue_ui.hide_preview();
            cx.notify();
        } else if self.queue_ui.return_focus.is_some() {
            self.close_review(window, cx);
        } else {
            return false;
        }
        true
    }

    fn queue_details(&self, theme: Theme, window: &Window, cx: &Context<Self>) -> impl IntoElement {
        let disabled = !self.view.can_restore_draft || !self.editor.read(cx).value().is_empty();
        let mut panel = div()
            .id("queue-details")
            .test_support()
            .role(Role::Region)
            .aria_label("Message details")
            .track_focus(&self.queue_ui.details)
            .tab_stop(false)
            .absolute()
            .occlude()
            .left(px(4.))
            .right(px(4.))
            .bottom(relative(1.))
            .max_h((window.viewport_size().height * 0.36).min(px(260.)))
            .overflow_y_scroll()
            .p(px(8.))
            .border_1()
            .border_color(theme.border)
            .rounded(px(6.))
            .shadow(vec![theme.soft_shadow(4., 14.)])
            .bg(rgb(theme.raised))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(px(10.))
                    .child("Unsent messages"),
            );
        for (index, draft) in self.view.failed_drafts.iter().enumerate() {
            let action = Action::RestoreQueueDraft {
                target: self.view.target.clone(),
                index,
                text: draft.clone(),
            };
            let restore = action.clone();
            panel = panel.child(
                div()
                    .flex()
                    .gap(px(8.))
                    .px(px(6.))
                    .py(px(4.))
                    .text_color(rgb(theme.muted))
                    .child(div().flex_1().min_w_0().child(draft.clone()))
                    .child(
                        theme
                            .action(
                                ("restore-draft", index),
                                "Restore Draft",
                                Tone::Ghost,
                                Size::Sm,
                                disabled,
                            )
                            .on_key_down(cx.listener(
                                move |this, event: &KeyDownEvent, window, cx| {
                                    let key = &event.keystroke;
                                    if !disabled
                                        && !event.is_held
                                        && key.key == "enter"
                                        && key.modifiers.secondary(cx)
                                        && key.modifiers.number_of_modifiers() == 1
                                    {
                                        cx.stop_propagation();
                                        window.prevent_default();
                                        this.dispatch(restore.clone(), cx);
                                        this.focus_editor(window, cx);
                                    }
                                },
                            ))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.dispatch(action.clone(), cx);
                                this.focus_editor(window, cx);
                            })),
                    ),
            );
        }
        panel
            .when(disabled, |d| {
                d.child(
                    div()
                        .mx(px(6.))
                        .my(px(4.))
                        .text_color(rgb(theme.muted))
                        .text_size(px(10.))
                        .child("Clear the composer to restore a draft."),
                )
            })
            .child(
                theme
                    .action("close-details", "Close", Tone::Ghost, Size::Sm, false)
                    .on_click(cx.listener(|this, _, window, cx| this.close_review(window, cx))),
            )
    }

    pub fn message_queue(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let view = &self.view;
        let queue = &view.queue;
        let ui = &self.queue_ui;
        let mut row = div()
            .id("message-queue")
            .test_support()
            .role(Role::Region)
            .aria_label("Pending messages")
            .relative()
            .flex()
            .items_center()
            .flex_shrink_0()
            .min_w_0()
            .p(px(4.))
            .gap(px(4.))
            .text_size(px(11.))
            .text_color(rgb(theme.text));
        if !queue.is_empty() {
            let target = view.target.clone();
            row = row.child(
                theme
                    .button("clear", "Clear All")
                    .size(px(22.))
                    .disabled(view.queue_busy)
                    .when(view.queue_busy, |b| b.opacity(0.45))
                    .focus_visible(move |s| s.shadow(vec![theme.focus_ring()]))
                    .map(|b| {
                        self.hints
                            .button(b, "clear", Hint::new("Clear All"), window, cx)
                    })
                    .child(theme.control_icon(CROSS, 12., theme.muted))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.dispatch(
                            Action::ClearQueue {
                                target: target.clone(),
                            },
                            cx,
                        );
                        this.focus_editor(window, cx);
                    })),
            );
        }
        let mut rail = div()
            .id("pending")
            .test_support()
            .role(Role::Group)
            .aria_label("Pending messages; scroll horizontally for more")
            .flex()
            .items_center()
            .min_w_0()
            .max_w_full()
            .overflow_x_scroll()
            .track_scroll(&ui.rail)
            .gap(px(4.));
        for (index, text) in queue.steering.iter().chain(&queue.follow_up).enumerate() {
            let ordinal = index.checked_sub(queue.steering.len()).map(|i| i + 1);
            if ordinal == Some(1) && !queue.steering.is_empty() {
                rail = rail.child(div().flex_shrink_0().h(px(14.)).w(px(1.)).bg(theme.border));
            }
            let label = match ordinal {
                Some(n) => format!("Follow Up {n}: {text}"),
                None => format!("Steering: {text}"),
            };
            let snippet = text.split_whitespace().collect::<Vec<_>>().join(" ");
            rail = rail.child(
                theme
                    .button(("chip", index), label)
                    .track_focus(&ui.chips[index].focus)
                    .min_w_0()
                    .max_w(px(180.))
                    .h(px(22.))
                    .px(px(5.))
                    .gap(px(4.))
                    .bg(rgb(theme.panel))
                    .border_1()
                    .border_color(theme.border)
                    .text_color(rgb(theme.muted))
                    .focus_visible(move |s| s.border_color(rgb(theme.accent)))
                    .when_some(ordinal, |b, n| {
                        b.child(
                            div()
                                .flex_shrink_0()
                                .flex()
                                .items_center()
                                .justify_center()
                                .min_w(px(14.))
                                .h(px(14.))
                                .px(px(2.))
                                .rounded(px(4.))
                                .bg(rgba(theme.hover))
                                .text_size(px(10.))
                                .child(n.to_string()),
                        )
                    })
                    .child(div().min_w_0().truncate().child(snippet))
                    .on_hover(cx.listener(move |this, entered, _, cx| {
                        this.queue_ui.pointer(index, false, *entered, cx)
                    })),
            );
            if ui.preview == Some(index)
                && self.picker.is_none()
                && let Some(bounds) = ui.rail.bounds_for_item(queue.rail_index(index))
            {
                let kind = if ordinal.is_some() {
                    "Follow Up"
                } else {
                    "Steering"
                };
                let position = bounds.origin + ui.rail.offset() - point(px(0.), px(5.));
                let mut preview_theme = theme;
                preview_theme.prose_size = px(11.);
                row = row.child(
                    deferred(
                        anchored()
                            .anchor(Anchor::BottomLeft)
                            .position(position)
                            .snap_to_window_with_margin(px(8.))
                            .child(
                                div()
                                    .id("queue-preview")
                                    .test_support()
                                    .role(Role::Tooltip)
                                    .aria_label(format!("{kind}: {text}"))
                                    .occlude()
                                    .overflow_y_scroll()
                                    .max_w((window.viewport_size().width - px(16.)).min(px(500.)))
                                    .max_h((window.viewport_size().height * 0.45).min(px(340.)))
                                    .p(px(9.))
                                    .border_1()
                                    .border_color(theme.border)
                                    .rounded(px(6.))
                                    .bg(rgb(theme.raised))
                                    .shadow(vec![theme.soft_shadow(5., 16.)])
                                    .on_hover(cx.listener(move |this, entered, _, cx| {
                                        this.queue_ui.pointer(index, true, *entered, cx)
                                    }))
                                    .child(
                                        div()
                                            .mb(px(5.))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_size(px(10.))
                                            .child(kind),
                                    )
                                    .child(crate::markdown::rich_text(
                                        &format!("queue:{}:{index}", view.target),
                                        text,
                                        preview_theme,
                                    )),
                            ),
                    )
                    .with_priority(1),
                );
            }
        }
        if let Some(index) = ui
            .chips
            .iter()
            .position(|chip| chip.focus.is_focused(window))
        {
            let scroll = ui.rail.clone();
            let width = scroll.bounds().size.width;
            let item = queue.rail_index(index);
            let focus = ui.chips[index].focus.clone();
            // The platform can resize after the focus reveal has already been
            // consumed in the previous, wider viewport. Don't pin wheel scroll.
            rail = rail.on_prepaint(move |bounds, window, _| {
                if focus.is_focused(window) && bounds.size.width != width {
                    scroll.scroll_to_item(item);
                    window.request_animation_frame();
                }
            });
        }
        row = row.child(rail);
        if !view.queue_feedback.is_empty() || view.queue_busy {
            let status = if view.queue_feedback.is_empty() {
                "Clearing…"
            } else {
                &view.queue_feedback
            };
            row = row.child(
                div()
                    .id("queue-status")
                    .test_support()
                    .role(Role::Status)
                    .aria_label(status.to_owned())
                    .max_w((window.viewport_size().width * 0.35).min(px(220.)))
                    .min_w_0()
                    .truncate()
                    .text_color(rgb(theme.muted))
                    .text_size(px(10.))
                    .child(status.to_owned()),
            );
            if !view.queue_busy {
                let dismiss = |this: &mut Tau, window: &mut Window, cx: &mut Context<Tau>| {
                    this.dispatch(
                        Action::DismissQueue {
                            target: this.view.target.clone(),
                        },
                        cx,
                    );
                    this.focus_editor(window, cx);
                };
                row = row.child(
                    theme
                        .button("dismiss-queue", "Dismiss Queue Status")
                        .map(|b| {
                            self.hints.button(
                                b,
                                "dismiss-queue",
                                Hint::new("Dismiss Queue Status"),
                                window,
                                cx,
                            )
                        })
                        .size(px(22.))
                        .opacity(0.65)
                        .hover(|s| s.opacity(1.).bg(rgba(0)))
                        .focus_visible(move |s| s.opacity(1.).shadow(vec![theme.focus_ring()]))
                        .child(theme.control_icon(CROSS, 15., theme.muted))
                        .on_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
                            if event.keystroke.key == "escape" {
                                cx.stop_propagation();
                                window.prevent_default();
                                dismiss(this, window, cx);
                            }
                        }))
                        .on_click(
                            cx.listener(move |this, _, window, cx| dismiss(this, window, cx)),
                        ),
                );
            }
        }
        if !view.failed_drafts.is_empty() {
            let label = format!("Review Unsent ({})", view.failed_drafts.len());
            row = row.child(
                theme
                    .button("review-queue", label.clone())
                    .track_focus(&ui.review_button)
                    .px(px(4.))
                    .h(px(22.))
                    .text_color(rgb(theme.muted))
                    .text_size(px(10.))
                    .child(label)
                    .focus_visible(move |s| s.shadow(vec![theme.focus_ring()]))
                    .on_click(
                        cx.listener(|this, _, window, cx| this.review_queue(true, window, cx)),
                    ),
            );
            if ui.return_focus.is_some() {
                row = row.child(self.queue_details(theme, window, cx));
            }
        }
        row
    }
}
