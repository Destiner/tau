use std::{cell::Cell, sync::Arc, time::Duration};

use gpui_kit::{
    Animation, AnimationExt, Axis, ClipboardItem, Context, Div, FontWeight, ListState, Pixels,
    Role, ScrollHandle, Task, TestSupportExt, Window,
    base::{Button, Easing, ScrollableMask},
    div, list,
    prelude::*,
    px, relative, rgb, rgba,
};

use crate::{
    Tau,
    bridge::{Action, Message},
    markdown::rich_text,
    spinner::Spinner,
    theme::{CHECK, CROSS, MONO, Theme},
    tooltip::Hint,
};

#[derive(Default, PartialEq, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Details {
    links: Vec<crate::files::FileLink>,
    files: Vec<crate::attachments::AttachmentFileView>,
    pending: bool,
    pub display: Option<String>,
    pub blocks: Vec<crate::markdown::Block>,
    name: String,
    prompt: String,
    arguments: String,
    result: String,
    running: bool,
    failed: bool,
    tone: String,
    label: String,
    history_available: bool,
    history_loading: bool,
}

pub const COPY: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor"><path d="M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z"/></svg>"#;
const ACTIVITY_DOWN: &[u8] = include_bytes!("../assets/product-icons/activity-chevron-down.svg");
const ACTIVITY_UP: &[u8] = include_bytes!("../assets/product-icons/activity-chevron-up.svg");
const PROSE_LINE: f32 = 21.;
const MAX_EXPANDED: usize = 512;

fn is_activity(message: &Message) -> bool {
    matches!(message.kind.as_str(), "tool" | "thinking" | "skill")
}

fn detail_label(text: &'static str, theme: Theme) -> Div {
    div()
        .font_family(MONO)
        .text_size(px(10.))
        .line_height(px(12.5))
        .text_color(rgb(theme.faint))
        .child(text)
}

fn activity_details(
    id: &str,
    message: &Message,
    theme: Theme,
    window: &mut Window,
    cx: &mut Context<Tau>,
) -> impl IntoElement {
    let details = &message.details;
    let mut prose_theme = theme;
    prose_theme.prose_size = px(11.);
    prose_theme.text = theme.muted;
    let mut body = div()
        .id("activity-content")
        .test_support()
        .flex()
        .flex_col()
        .min_w_0()
        .gap(px(8.))
        .text_size(px(12.))
        .line_height(px(18.))
        .text_color(rgb(theme.muted));
    if message.kind == "tool" {
        for (label, text, failed) in [
            ("Arguments", &details.arguments, false),
            (
                if details.failed { "Error" } else { "Result" },
                &details.result,
                details.failed,
            ),
        ] {
            if !text.is_empty() {
                body = body.child(
                    div()
                        .flex()
                        .flex_col()
                        .min_w_0()
                        .gap(px(3.))
                        .font_family(MONO)
                        .text_size(px(10.))
                        .line_height(px(14.5))
                        .when(failed, |d| d.text_color(rgb(theme.danger)))
                        .child(detail_label(label, theme))
                        .child(crate::markdown::literal(label, text, theme)),
                );
            }
        }
    } else if message.kind == "thinking" {
        body = body.child(crate::markdown::thinking_text(
            id,
            &message.text,
            prose_theme,
            window,
            cx,
        ));
    } else {
        if !details.prompt.is_empty() {
            body = body.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(detail_label("Prompt", theme))
                    .child(rich_text(
                        &format!("{id}-prompt"),
                        &details.prompt,
                        prose_theme,
                    )),
            );
        }
        body = body.child(
            div()
                .flex()
                .flex_col()
                .gap(px(3.))
                .child(detail_label("Instructions", theme))
                .child(rich_text(id, &message.text, prose_theme)),
        );
    }
    let scroll = window
        .use_keyed_state(format!("activity-scroll-{id}"), cx, |_, _| {
            ScrollHandle::new()
        })
        .read(cx)
        .clone();
    div()
        .id("activity-details")
        .test_support()
        .role(Role::Group)
        .aria_label("Activity Details")
        .mt(px(4.))
        .mb(px(2.))
        .ml(px(14.))
        .pl(px(10.))
        .border_l_1()
        .border_color(theme.border)
        .relative()
        .child(
            div()
                .id("activity-scroll")
                .max_h(px(520.).min(window.viewport_size().height * 0.65))
                .overflow_hidden()
                .track_scroll(&scroll)
                .child(body),
        )
        // Only hand a wheel event to the transcript if the details were already at the edge.
        .child(ScrollableMask::new(Axis::Vertical, &scroll))
        .on_scroll(|event, window, cx| {
            // Unlike a div, a virtual list takes even the vertical drift of a sideways swipe.
            let delta = event.delta.pixel_delta(window.line_height());
            if delta.x.abs() > delta.y.abs() {
                cx.stop_propagation();
            }
        })
}

fn activity_summary(message: &Message) -> (&str, &str, bool) {
    let d = &message.details;
    match message.kind.as_str() {
        "thinking" => ("thinking", "", !message.text.is_empty()),
        "skill" => ("skill", d.name.as_str(), !message.text.is_empty()),
        _ => (
            if d.name.trim().is_empty() {
                "tool"
            } else {
                d.name.as_str()
            },
            message.text.as_str(),
            !d.arguments.is_empty() || !d.result.is_empty(),
        ),
    }
}

fn activity(
    id: &str,
    expanded: bool,
    message: &Message,
    theme: Theme,
    window: &mut Window,
    cx: &mut Context<Tau>,
) -> Div {
    let d = &message.details;
    let (name, argument, expandable) = activity_summary(message);
    let expanded = expandable && expanded;
    let key = id.to_owned();
    let focus = window.use_keyed_state(format!("activity-focus-{id}"), cx, |_, cx| {
        cx.focus_handle()
    });
    let focus = focus.read(cx).clone();
    let listeners = window.use_keyed_state(format!("activity-listeners-{id}"), cx, |_, _| {
        None::<[gpui_kit::Subscription; 2]>
    });
    if listeners.read(cx).is_none() {
        let show = cx.on_focus(&focus, window, |_, _, cx| cx.notify());
        let hide = cx.on_blur(&focus, window, |_, _, cx| cx.notify());
        listeners.update(cx, |listeners, _| *listeners = Some([show, hide]));
    }
    let focused = focus.is_focused(window) && window.last_input_was_keyboard();
    let marked = d.running || d.failed;
    let end = div()
        .absolute()
        .right(px(6.))
        .top_0()
        .h_full()
        .flex()
        .items_center()
        .gap(px(6.))
        .pl(px(3.))
        .when(focused, |d| {
            d.bg(rgb(theme.canvas).blend(rgba(theme.hover)))
        })
        .when(expandable, |d| {
            d.group_hover("activity-header", move |s| {
                s.bg(rgb(theme.canvas).blend(rgba(theme.hover)))
            })
        })
        // Hover is resolved while painting. Keep the chevron laid out so GPUI
        // never paints a newly visible SVG that missed prepaint.
        .when(!marked && !focused, |d| {
            d.opacity(0.)
                .group_hover("activity-header", |s| s.opacity(1.))
        })
        .when(expandable, |d| {
            d.child(
                div()
                    .flex_shrink_0()
                    .when(marked && !focused, |d| {
                        d.opacity(0.)
                            .group_hover("activity-header", |s| s.opacity(1.))
                    })
                    .child(theme.control_icon(
                        if expanded { ACTIVITY_UP } else { ACTIVITY_DOWN },
                        11.,
                        theme.faint,
                    )),
            )
        })
        .when(marked, |b| {
            b.child(
                div()
                    .id("tool-status")
                    .test_support()
                    .role(Role::Status)
                    .aria_label(if d.running { "Running" } else { "Failed" })
                    .flex_shrink_0()
                    .size(px(if d.running { 11. } else { 10. }))
                    .when(!focused, |d| {
                        d.bg(rgb(theme.canvas))
                            .group_hover("activity-header", move |s| {
                                s.bg(rgb(theme.canvas).blend(rgba(theme.hover)))
                            })
                    })
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(d.running, |d| {
                        d.child(div().size(px(5.)).rounded_full().bg(rgb(theme.muted)))
                    })
                    .when(!d.running, |d| {
                        d.child(theme.control_icon(CROSS, 10., theme.danger))
                    }),
            )
        });
    let header = theme
        .button("activity", name.to_owned())
        .disabled(!expandable)
        .track_focus(&focus)
        .aria_expanded(expanded)
        .relative()
        .when(expandable, |b| b.group("activity-header"))
        .focus_visible(move |s| s.bg(rgba(theme.hover)))
        .w_full()
        .h(px(18.5))
        .px(px(6.))
        .gap(px(8.))
        .font_family(MONO)
        .text_size(px(10.))
        .line_height(px(12.5))
        .text_color(rgb(theme.muted))
        .child(
            div()
                .flex_shrink_0()
                .max_w_full()
                .truncate()
                .when(expandable, |d| {
                    d.group_hover("activity-header", move |s| s.text_color(rgb(theme.text)))
                })
                .child(name.to_owned()),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_color(rgb(theme.faint))
                .child(
                    argument
                        .chars()
                        .take(512)
                        .collect::<String>()
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" "),
                ),
        )
        .when(expandable || marked, |b| b.child(end))
        .on_click(cx.listener(move |this, _, _, cx| {
            // Virtual rows lose frame-local state when they leave the viewport.
            // Retain only target-qualified IDs, never the tool output.
            let open = &mut this.expanded_activities;
            if let Some(index) = open.iter().position(|other| *other == key) {
                open.remove(index);
            } else {
                open.push_front(key.clone());
                open.truncate(MAX_EXPANDED);
            }
            cx.notify();
        }));
    div().flex().flex_col().child(header).when(expanded, |row| {
        row.child(activity_details(id, message, theme, window, cx))
    })
}

fn notice(id: &str, message: &Message, theme: Theme) -> Div {
    let (tone, default_label) = match message.details.tone.as_str() {
        "error" => (theme.danger, "Error"),
        "warning" => (theme.accent, "Warning"),
        _ => (theme.muted, "Info"),
    };
    let label = if message.details.label.is_empty() {
        default_label.to_owned()
    } else {
        message.details.label.clone()
    };
    let mut message_theme = theme;
    message_theme.prose_size = px(12.);
    div()
        .flex()
        .flex_col()
        .min_w_0()
        .gap(px(2.))
        .px(px(10.))
        .py(px(7.))
        .rounded(px(6.))
        .border_1()
        .border_color(theme.border.blend(rgb(tone).opacity(0.32)))
        .bg(rgb(theme.raised).blend(rgb(tone).opacity(0.07)))
        .child(
            div()
                .id("notice-label")
                .test_support()
                .role(Role::Heading)
                .aria_label(label.clone())
                .text_size(px(9.))
                .line_height(px(10.8))
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(tone))
                .truncate()
                .child(label),
        )
        .child(rich_text(id, &message.text, message_theme))
}

const PULSE_WIDTH: f32 = 0.3;

fn divider(label: &'static str, theme: Theme, highlighted: bool, pulse: Option<f32>) -> Div {
    let rule = |left: bool| {
        div()
            .flex_1()
            .min_w(px(12.))
            .h(px(1.))
            .overflow_hidden()
            .bg(if highlighted {
                rgb(theme.muted).opacity(0.55)
            } else {
                theme.border.opacity(0.72)
            })
            .when_some(pulse, |rail, offset| {
                // Measure both pulses from the label, not from the left edge.
                rail.child(
                    div()
                        .id(if left {
                            "history-pulse-left"
                        } else {
                            "history-pulse-right"
                        })
                        .test_support()
                        .absolute()
                        .h_full()
                        .w(relative(PULSE_WIDTH))
                        .when(left, |bar| bar.right(relative(offset)))
                        .when(!left, |bar| bar.left(relative(offset)))
                        .bg(rgb(theme.muted).opacity(0.7)),
                )
            })
    };
    div()
        .w_full()
        .h(px(22.))
        .flex()
        .items_center()
        .gap(px(12.))
        .font_family(MONO)
        .text_size(px(10.))
        .line_height(px(12.5))
        .text_color(rgb(if highlighted {
            theme.muted
        } else {
            theme.faint
        }))
        .child(rule(true))
        .child(label)
        .child(rule(false))
}

fn loading_divider(theme: Theme, reduced: bool) -> impl IntoElement {
    div().w_full().with_animations(
        "history-loading",
        vec![
            Animation::new(Duration::from_millis(180)).with_steps(1),
            Animation::new(Duration::from_millis(850))
                .repeat()
                .with_easing(|t| Easing::EaseInOut.sample(t)),
        ],
        move |row, stage, progress| {
            // Start and finish beyond the clipped ends so the loop resets invisibly.
            let offset = PULSE_WIDTH * (5.5 * progress - 1.1);
            let pulse = (stage == 1).then_some(if reduced { 0. } else { offset });
            row.child(divider("compacted", theme, false, pulse))
        },
    )
}

impl Tau {
    pub fn history_action(&self) -> Option<Action> {
        if self.host.is_none() || self.view.loading || self.view.projects_disabled {
            return None;
        }
        let marker = self
            .view
            .messages
            .iter()
            .find(|m| m.details.history_available)?;
        (!marker.details.history_loading).then(|| Action::LoadHistory {
            target: self.view.target.clone(),
            id: marker.id.clone(),
        })
    }

    fn compaction(
        &self,
        id: &str,
        message: &Message,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let available = message.details.history_available;
        let loading = message.details.history_loading;
        let anchor = window.use_keyed_state(format!("boundary-{id}"), cx, |_, _| {
            Cell::new(None::<Pixels>)
        });
        let scroll = self.transcript.clone();
        let row = div()
            .py(px(16.))
            .on_children_prepainted(move |bounds, window, cx| {
                let Some(child) = bounds.first() else {
                    return;
                };
                // Revealing history prepends rows but preserves this marker's id.
                let y = child.origin.y;
                let previous = anchor.read(cx).replace(available.then_some(y));
                if !available
                    && let Some(old_y) = previous
                    && old_y != y
                {
                    let mut offset = scroll.offset();
                    offset.y += old_y - y;
                    scroll.set_offset(offset);
                    window.request_animation_frame();
                }
            });
        if !available {
            return row.child(divider("compacted", theme, false, None));
        }
        let action = Action::LoadHistory {
            target: self.view.target.clone(),
            id: message.id.clone(),
        };
        let label = "Load Earlier Messages";
        let disabled = loading || self.view.projects_disabled || self.host.is_none();
        let focus =
            window.use_keyed_state(format!("history-focus-{id}"), cx, |_, cx| cx.focus_handle());
        let focus = focus.read(cx).clone();
        let hover = window.use_keyed_state(format!("history-hover-{id}"), cx, |_, _| false);
        let highlighted = !disabled
            && (*hover.read(cx) || (window.last_input_was_keyboard() && focus.is_focused(window)));
        let button = Button::new("load-history")
            .accessibility_label(if loading {
                "Loading Earlier Messages"
            } else {
                label
            })
            .w_full()
            .h(px(22.))
            .flex_shrink_0()
            .disabled(disabled)
            .when(disabled, |b| b.opacity(0.45))
            .when(loading, |b| {
                b.child(loading_divider(theme, cx.reduce_motion()))
            })
            .when(!loading, |b| {
                b.child(
                    divider("compacted", theme, highlighted, None)
                        .id("history-divider")
                        .on_hover(cx.listener(move |_, entered: &bool, _, cx| {
                            hover.update(cx, |value, _| *value = *entered);
                            cx.notify();
                        })),
                )
            })
            .on_click(cx.listener(move |this, _, window, cx| {
                this.dispatch(action.clone(), cx);
                this.focus_editor(window, cx);
            }));
        row.child(self.hints.attach(
            button,
            &format!("history-{id}"),
            focus,
            Hint::new(label).shortcut("⌘⇧B", "Ctrl+Shift+B"),
            window,
            cx,
        ))
    }

    fn copy_message(
        &self,
        id: &str,
        message: Arc<Message>,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Button {
        let feedback = window.use_keyed_state(format!("copied-{id}"), cx, |_, _| None::<Task<()>>);
        let copied = feedback.read(cx).is_some();
        let label = if copied { "Copied" } else { "Copy Message" };
        let button = theme
            .button("copy-message", label)
            .group("copy-action")
            .size(px(22.))
            .ml(px(7.))
            .mt(px(4.))
            .opacity(if copied { 1. } else { 0. })
            .group_hover("message-row", |s| s.opacity(1.))
            .focus_visible(move |s| s.opacity(1.).shadow(vec![theme.focus_ring()]))
            .child(
                theme
                    .control_icon(if copied { CHECK } else { COPY }, 12., theme.muted)
                    .group_hover("copy-action", move |s| s.text_color(rgb(theme.text))),
            )
            .on_click(move |_, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(message.text.clone()));
                feedback.update(cx, |timer, cx| {
                    *timer = Some(cx.spawn(async move |state, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(1400))
                            .await;
                        let _ = state.update(cx, |timer, cx| {
                            *timer = None;
                            cx.notify();
                        });
                    }));
                    cx.notify();
                });
            });
        self.hints
            .button(button, &format!("copy-{id}"), Hint::new(label), window, cx)
    }

    fn message_row(
        &self,
        index: usize,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let message = &self.view.messages[index];
        let kind = message.kind.as_str();
        let user = kind == "user";
        let prose = user || kind == "assistant";
        let display = message.details.display.as_deref().unwrap_or(&message.text);
        let id = format!("{}:{}", self.view.target, message.id);
        let blocks = &message.details.blocks;
        let structured = prose && !blocks.is_empty();
        let mut body = div()
            .id(format!("{}:{}", self.view.owner, message.id))
            .test_support()
            .role(Role::Paragraph)
            .aria_label(display.to_owned())
            .min_w_0()
            .max_w_full()
            .when(!structured, |d| d.px(px(12.)))
            .flex()
            .flex_col()
            .text_size(theme.prose_size)
            .line_height(px(PROSE_LINE))
            .when(
                !user || structured || crate::markdown::structured(display),
                |d| d.w_full(),
            )
            .when(user, |d| d.bg(rgb(theme.user)).py(px(9.)).rounded(px(7.)))
            .when(user && message.details.pending, |d| d.opacity(0.88));
        if user && !message.details.files.is_empty() {
            body = body.child(Self::sent_attachments(
                &message.details.files,
                theme,
                structured,
            ));
        }
        body = match kind {
            "user" if display.is_empty() && !message.details.files.is_empty() => body,
            "user" | "assistant" if structured => body.child(crate::markdown::marked_block(
                self.markdown_blocks(&id, blocks, user, theme, window, cx),
                theme,
                &self.find_ranges(index, theme),
            )),
            "user" | "assistant" => body.child(crate::markdown::marked_text(
                &id,
                display,
                theme,
                user,
                &self.find_ranges(index, theme),
            )),
            "notice" | "error" => body.child(notice(&id, message, theme)),
            "compaction" => body.child(self.compaction(&id, message, theme, window, cx)),
            _ => body.child(activity(
                &id,
                self.expanded_activities.contains(&id),
                message,
                theme,
                window,
                cx,
            )),
        };
        if kind == "assistant" && !message.details.links.is_empty() {
            body = body.child(self.file_links(&id, &message.details.links, theme, window, cx));
        }
        let compact = is_activity(message)
            && self
                .view
                .messages
                .get(index + 1)
                .is_some_and(|m| is_activity(m));
        let row = self
            .anchor_message_row(&message.id, div())
            .id(format!("row-{id}"))
            .group("message-row")
            .flex()
            .flex_col()
            .items_start()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .child(body);
        if prose && !message.text.is_empty() {
            row.pb(px(4.))
                .child(self.copy_message(&id, message.clone(), theme, window, cx))
        } else if compact || kind == "compaction" {
            row
        } else {
            row.pb(px(22.))
        }
    }

    fn tail(
        &self,
        mut content: Div,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        if let Some(label) = &self.view.activity {
            content = content.child(
                div()
                    .pl(px(12.))
                    .child(Spinner::for_status(label, window, cx)),
            );
        }
        if self.view.compacting {
            content = content.child(
                div()
                    .id("compacting")
                    .test_support()
                    .role(Role::Status)
                    .aria_label("Compacting")
                    .w_full()
                    .px(px(12.))
                    .py(px(16.))
                    .child(divider("compacting", theme, false, None)),
            );
        }
        if let Some(prompt) = &self.view.prompt {
            // Vue positions prompts below the virtual transcript’s bottom inset.
            content = content.child(
                div()
                    .w_full()
                    .pt(px(30.))
                    .child(self.question(prompt, theme, window, cx)),
            );
        }
        // The transient divider's 16px margins replace the usual end inset.
        content.when(!self.view.compacting, |col| col.pb(px(30.)))
    }

    pub fn transcript(
        &self,
        theme: Theme,
        state: Option<ListState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Stateful<Div> {
        let column = || {
            div()
                .flex()
                .flex_col()
                .items_start()
                .w_full()
                .max_w(px(748.))
                .px(px(24.))
                .mx_auto()
        };
        if let Some(state) = state {
            let view = cx.entity();
            let top = self.transcript_inset();
            let rows = list(state.clone(), move |index, window, cx| {
                view.update(cx, |this, cx| {
                    let item = if index == this.view.messages.len() {
                        this.tail(column(), theme, window, cx)
                    } else {
                        column()
                            .when(index == 0, |col| col.pt(top))
                            .child(this.message_row(index, theme, window, cx))
                    };
                    div().w_full().child(item).into_any_element()
                })
            })
            .size_full();
            return self
                .find_list_content(div().flex_1().min_h_0().child(rows), state)
                .id("transcript");
        }
        let mut content = column().pt(self.transcript_inset());
        for index in 0..self.view.messages.len() {
            content = content.child(self.message_row(index, theme, window, cx));
        }
        let content = self.tail(content, theme, window, cx);
        div()
            .id("transcript")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .restrict_scroll_to_axis()
            .track_scroll(&self.transcript)
            .child(self.find_content(content))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tool_completion_can_change_only_details() {
        let row = |details| -> Message {
            serde_json::from_value(json!({
                "id": "call", "kind": "tool", "text": "", "details": details
            }))
            .unwrap()
        };
        let running = row(json!({"name": "read", "running": true}));
        let failed = row(json!({"name": "read", "failed": true, "result": "Not found"}));
        assert!(running != failed);
        assert_eq!(activity_summary(&running), ("read", "", false));
        assert_eq!(activity_summary(&failed), ("read", "", true));
        assert!(failed.details.failed && !failed.details.running);
        assert_eq!(
            activity_summary(&row(json!({"result":"ok"}))),
            ("tool", "", true)
        );
    }

    #[test]
    fn tool_payload_controls_disclosure_not_execution_state() {
        let row = |details| -> Message {
            serde_json::from_value(json!({
                "id": "call", "kind": "tool", "text": "a long argument", "details": details
            }))
            .unwrap()
        };
        for details in [json!({"running": true}), json!({"failed": true}), json!({})] {
            assert!(!activity_summary(&row(details)).2);
        }
        for details in [
            json!({"running": true, "arguments": "{}"}),
            json!({"failed": true, "result": "Not found"}),
            json!({"result": "Done"}),
        ] {
            assert!(activity_summary(&row(details)).2);
        }
    }

    #[test]
    fn only_loadable_boundaries_offer_history() {
        let marker: Details = serde_json::from_value(json!({
            "historyAvailable": true, "historyLoading": true
        }))
        .unwrap();
        assert!(marker.history_available && marker.history_loading);
        assert!(!Details::default().history_available);
    }
}
