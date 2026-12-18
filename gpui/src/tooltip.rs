use std::{cell::Cell, time::Duration};

use gpui_kit::{
    Animation, AnimationExt, Bounds, Context, FocusHandle, MouseMoveEvent, Pixels, Role, Task,
    TestSupportExt, Window,
    base::{Align, Button, ElementExt, Placement, Positioner},
    deferred, div,
    prelude::*,
    px, rgb,
};

use crate::{Tau, theme::Theme};

pub struct Hint {
    label: String,
    shortcut: Option<&'static str>,
    session: Option<(String, String)>,
    below: bool,
    slow: bool,
}

impl Hint {
    pub fn new(label: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            shortcut: None,
            session: None,
            below: false,
            slow: false,
        }
    }

    pub fn shortcut(mut self, mac: &'static str, other: &'static str) -> Self {
        self.shortcut = Some(if crate::shortcuts::apple() {
            mac
        } else {
            other
        });
        self
    }

    pub fn below(mut self) -> Self {
        self.below = true;
        self
    }

    pub fn location(path: &str) -> Self {
        Self {
            slow: true,
            ..Self::new(path).below()
        }
    }

    pub fn session(status: &str, name: &str, age: &str) -> Self {
        Self {
            session: Some((status.into(), age.into())),
            slow: true,
            ..Self::new(name).below()
        }
    }

    fn render(self, bounds: Bounds<Pixels>, theme: Theme, window: &Window) -> impl IntoElement {
        let side = if self.below {
            Placement::Bottom
        } else {
            Placement::Top
        };
        let align = if self.session.is_some() {
            Align::Start
        } else {
            Align::Center
        };
        let mut tip = div()
            .id("tooltip")
            .test_support()
            .role(Role::Tooltip)
            .aria_label(self.label.clone())
            .font_family("TauInter")
            .text_size(px(10.))
            .line_height(px(12.5))
            .text_color(rgb(theme.text))
            .bg(rgb(theme.raised))
            .border_1()
            .border_color(theme.border)
            .rounded(px(4.))
            .shadow(vec![theme.soft_shadow(8., 20.)]);
        if let Some((status, age)) = self.session {
            tip = tip
                .max_w(px(300.))
                .max_h(window.viewport_size().height - px(12.))
                .overflow_y_scroll()
                .px(px(11.))
                .py(px(9.))
                .text_color(rgb(theme.muted))
                .child(div().child(status))
                .child(
                    div()
                        .mt(px(5.))
                        .text_color(rgb(theme.text))
                        .text_size(px(11.))
                        .line_height(px(18.))
                        .child(self.label),
                )
                .when(!age.is_empty(), |d| d.child(div().mt(px(12.)).child(age)));
        } else {
            tip = tip
                .max_w(px(260.))
                .px(px(7.))
                .py(px(3.))
                .flex()
                .items_center()
                .gap(px(8.))
                .child(div().min_w_0().child(self.label))
                .when_some(self.shortcut, |d, shortcut| {
                    d.child(
                        div()
                            .id("tooltip-shortcut")
                            .test_support()
                            .role(Role::Label)
                            .aria_label(shortcut)
                            .flex_shrink_0()
                            .px(px(4.))
                            .py(px(1.))
                            .rounded(px(3.))
                            .border_1()
                            .border_color(rgb(theme.muted).opacity(0.35))
                            .text_color(rgb(theme.muted))
                            .line_height(px(12.))
                            .child(shortcut),
                    )
                });
        }
        let anchor = Positioner::side(bounds)
            .placement(side)
            .align(align)
            .offset(px(6.))
            .margin(px(6.));
        deferred(anchor.child(tip)).with_priority(3)
    }
}

#[derive(Default)]
pub struct Hints {
    hover: Option<FocusHandle>,
    keyboard: Option<FocusHandle>,
    last_focus: Option<FocusHandle>,
    timer: Option<Task<()>>,
    // Only a trigger still rendered and enabled this frame may supply a hint.
    current: Cell<Option<(Hint, Bounds<Pixels>)>>,
}

impl Hints {
    pub fn dismiss(&mut self) {
        self.hover = None;
        self.keyboard = None;
        self.timer = None;
    }

    pub fn begin(&mut self, window: &Window, cx: &Context<Tau>) {
        self.current.take();
        let focus = window.focused(cx);
        if self.last_focus != focus {
            self.dismiss();
            if window.last_input_was_keyboard() {
                self.keyboard = focus.clone();
            }
            self.last_focus = focus;
        }
    }

    pub fn button(
        &self,
        button: Button,
        id: &str,
        hint: Hint,
        window: &mut Window,
        cx: &mut Context<Tau>,
    ) -> Button {
        let focus =
            window.use_keyed_state(format!("hint-focus-{id}"), cx, |_, cx| cx.focus_handle());
        self.attach(button, id, focus.read(cx).clone(), hint, window, cx)
    }

    pub fn attach(
        &self,
        button: Button,
        id: &str,
        focus: FocusHandle,
        hint: Hint,
        window: &mut Window,
        cx: &mut Context<Tau>,
    ) -> Button {
        let button = button.track_focus(&focus);
        if button.is_disabled() {
            return button;
        }
        let anchor = window.use_keyed_state(format!("hint-bounds-{id}"), cx, |_, _| {
            Cell::new(Bounds::default())
        });
        let delay = if hint.slow { 700 } else { 450 };
        if self.timer.is_none() && self.hover.as_ref().or(self.keyboard.as_ref()) == Some(&focus) {
            self.current.set(Some((hint, anchor.read(cx).get())));
        }
        let leave = focus.clone();
        button
            .on_prepaint(move |bounds, _, cx| anchor.read(cx).set(bounds))
            .on_hover(cx.listener(move |this, entered: &bool, _, cx| {
                if !*entered
                    && (this.hints.hover.as_ref() == Some(&leave)
                        || this.hints.keyboard.as_ref() == Some(&leave))
                {
                    this.hints.dismiss();
                    cx.notify();
                }
            }))
            .on_mouse_move(
                cx.listener(move |this, event: &MouseMoveEvent, window, cx| {
                    // Only the frontmost control owns the hint. In particular, an
                    // archive button overlaps its row, but must not hide row hover.
                    cx.stop_propagation();
                    let tips = &mut this.hints;
                    if tips.hover.as_ref() == Some(&focus)
                        || window.last_input_was_touch()
                        || event.pressed_button.is_some()
                    {
                        return;
                    }
                    tips.dismiss();
                    tips.hover = Some(focus.clone());
                    tips.timer = Some(cx.spawn(async move |this, cx| {
                        cx.background_executor()
                            .timer(Duration::from_millis(delay))
                            .await;
                        let _ = this.update(cx, |this, cx| {
                            this.hints.timer = None;
                            cx.notify();
                        });
                    }));
                    cx.notify();
                }),
            )
    }

    pub fn overlay(
        &self,
        theme: Theme,
        window: &Window,
        cx: &Context<Tau>,
    ) -> Option<gpui_kit::AnyElement> {
        let (hint, bounds) = self.current.take()?;
        if bounds.is_empty() || !window.is_window_active() {
            return None;
        }
        let fade = hint.session.is_some() && self.hover.is_some() && !cx.reduce_motion();
        let element = hint.render(bounds, theme, window);
        Some(if fade {
            div()
                .child(element)
                .with_animation(
                    "hint-fade",
                    Animation::new(Duration::from_millis(70)),
                    |el, delta| el.opacity(delta),
                )
                .into_any_element()
        } else {
            element.into_any_element()
        })
    }
}
