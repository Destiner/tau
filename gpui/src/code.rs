use std::{ops::Range, time::Duration};

use gpui_kit::{
    AnyElement, App, ClipboardItem, FocusHandle, FontStyle, FontWeight, HighlightStyle, RenderOnce,
    Subscription, Task, TestSupportExt, Window, base::text::TextView, div, prelude::*, px, rgb,
};

use crate::theme::{CHECK, MONO, Theme};

#[derive(serde::Deserialize, PartialEq)]
pub struct Span {
    pub start: usize,
    pub end: usize,
    pub light: u32,
    pub dark: u32,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub bold: bool,
}

fn styles(text: &str, spans: &[Span], dark: bool) -> Vec<(Range<usize>, HighlightStyle)> {
    let mut spans: Vec<_> = spans
        .iter()
        .filter(|s| s.start < s.end && text.get(s.start..s.end).is_some())
        .collect();
    spans.sort_by_key(|s| (s.start, s.end));
    let mut end = 0;
    spans
        .into_iter()
        .filter_map(|s| {
            if s.start < end {
                return None;
            }
            end = s.end;
            Some((
                s.start..s.end,
                HighlightStyle {
                    color: Some(rgb(if dark { s.dark } else { s.light }).into()),
                    font_style: Some(if s.italic {
                        FontStyle::Italic
                    } else {
                        FontStyle::Normal
                    }),
                    font_weight: Some(if s.bold {
                        FontWeight::BOLD
                    } else {
                        FontWeight::NORMAL
                    }),
                    ..Default::default()
                },
            ))
        })
        .collect()
}

fn clipboard_text(text: &str) -> String {
    if text.ends_with('\n') {
        text.to_owned()
    } else {
        format!("{text}\n")
    }
}

struct Fence {
    id: String,
    view: TextView,
    text: String,
    language: String,
    highlights: Vec<(Range<usize>, HighlightStyle)>,
    background: u32,
    theme: Theme,
}

impl IntoElement for Fence {
    type Element = gpui_kit::ViewElement<Self>;

    fn into_element(self) -> Self::Element {
        gpui_kit::ViewElement::new(self)
    }
}

struct Feedback {
    timer: Option<Task<()>>,
    focus: FocusHandle,
    _listeners: [Subscription; 2],
}

pub fn fence(
    id: &str,
    text: &str,
    language: &str,
    highlights: &[Span],
    user: bool,
    theme: Theme,
    view: TextView,
) -> AnyElement {
    let dark = rgb(theme.canvas).r < 0.5;
    Fence {
        view,
        id: id.to_owned(),
        text: text.to_owned(),
        language: language.to_owned(),
        highlights: styles(text, highlights, dark),
        background: if user {
            theme.raised
        } else if dark {
            0x080b11
        } else {
            0xebeef0
        },
        theme,
    }
    .into_any_element()
}

impl RenderOnce for Fence {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let theme = self.theme;
        let state =
            window.use_keyed_state(format!("code-feedback-{}", self.id), cx, |window, cx| {
                let focus = cx.focus_handle();
                let show = cx.on_focus(&focus, window, |_, _, cx| cx.notify());
                let hide = cx.on_blur(&focus, window, |_, _, cx| cx.notify());
                Feedback {
                    timer: None,
                    focus,
                    _listeners: [show, hide],
                }
            });
        let copied = state.read(cx).timer.is_some();
        let focus = state.read(cx).focus.clone();
        let focused = focus.is_focused(window) && window.last_input_was_keyboard();
        let plain = clipboard_text(&self.text);
        let code = crate::markdown::styled_literal(
            format!("code-text-{}", self.id),
            self.view,
            theme,
            self.highlights,
        );
        let copy = theme
            .button("copy-code", "Copy Code")
            .track_focus(&focus)
            .absolute()
            .top(px(5.))
            .right(px(5.))
            .size(px(21.))
            .p(px(4.))
            .opacity(if focused { 1. } else { 0. })
            .group_hover("code-block", move |s| {
                s.opacity(if copied { 1. } else { 0.45 })
            })
            .hover(|s| s.opacity(1.))
            .focus_visible(|s| s.opacity(1.))
            .child(theme.control_icon(
                if copied {
                    CHECK
                } else {
                    crate::transcript::COPY
                },
                13.,
                theme.muted,
            ))
            .on_click(move |_, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(plain.clone()));
                state.update(cx, |feedback, cx| {
                    feedback.timer = Some(cx.spawn(async move |state, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(1200))
                            .await;
                        let _ = state.update(cx, |feedback, cx| {
                            feedback.timer = None;
                            cx.notify();
                        });
                    }));
                    cx.notify();
                });
            });
        div()
            .id(format!("code-{}", self.id))
            .w_full()
            .min_w_0()
            .child(
                div()
                    .id("code-block")
                    .test_support()
                    .group("code-block")
                    .relative()
                    .w_full()
                    .min_w_0()
                    .rounded(px(9.))
                    .border_1()
                    .border_color(theme.border)
                    .bg(rgb(self.background))
                    .child(
                        crate::scroll::horizontal(
                            &self.id,
                            div()
                                .id("code-scroll")
                                .flex()
                                .px(px(11.))
                                .py(px(11.))
                                .font_family(MONO)
                                .text_size(theme.prose_size * 0.88)
                                .line_height(px(19.5))
                                .text_color(rgb(theme.text))
                                .whitespace_nowrap()
                                // Measure the unwrapped lines, not just the clipped viewport.
                                .child(
                                    div()
                                        .id("code-lines")
                                        .test_support()
                                        .flex_none()
                                        .child(code),
                                ),
                            window,
                            cx,
                        )
                        .w_full(),
                    )
                    .child(
                        div()
                            .absolute()
                            .top(px(10.))
                            .right(px(30.))
                            .font_family(MONO)
                            .text_size(px(10.))
                            .line_height(px(10.))
                            .text_color(rgb(theme.muted))
                            .opacity(if focused { 0.7 } else { 0. })
                            .group_hover("code-block", |s| s.opacity(0.7))
                            .child(self.language),
                    )
                    .child(copy),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn span(start: usize, end: usize) -> Span {
        Span {
            start,
            end,
            light: 0x123456,
            dark: 0xabcdef,
            italic: true,
            bold: true,
        }
    }

    #[test]
    fn utf8_ranges_and_theme_styles() {
        let marks = styles("aé🦀z", &[span(1, 7)], true);
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].0, 1..7);
        assert_eq!(marks[0].1.color, Some(rgb(0xabcdef).into()));
        assert_eq!(marks[0].1.font_style, Some(FontStyle::Italic));
        assert_eq!(marks[0].1.font_weight, Some(FontWeight::BOLD));
        assert_eq!(
            styles("abc", &[span(0, 1)], false)[0].1.color,
            Some(rgb(0x123456).into())
        );
    }

    #[test]
    fn invalid_and_overlapping_ranges_are_ignored() {
        let marks = styles(
            "aé🦀z",
            &[
                span(2, 3),
                span(0, 99),
                span(5, 1),
                span(0, 0),
                span(3, 7),
                span(1, 3),
                span(1, 7),
            ],
            false,
        );
        assert_eq!(
            marks.iter().map(|m| m.0.clone()).collect::<Vec<_>>(),
            vec![1..3, 3..7]
        );
    }

    #[test]
    fn copy_retains_code_and_adds_only_a_missing_newline() {
        for (input, expected) in [
            ("", "\n"),
            ("é\t ", "é\t \n"),
            ("a\n\n", "a\n\n"),
            ("a\r\n", "a\r\n"),
        ] {
            assert_eq!(clipboard_text(input), expected);
        }
        let parsed: Span =
            serde_json::from_str(r#"{"start":0,"end":1,"light":0,"dark":0}"#).unwrap();
        assert!(!parsed.bold && !parsed.italic);
    }
}
