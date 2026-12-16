use std::time::{Duration, Instant};

use gpui_kit::{
    AnyElement, App, Bounds, Context, CursorStyle, Div, Entity, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, Pixels, Point, ScrollHandle, TestSupportExt, Window,
    base::{Button, Easing, Transition, TransitionState, transition},
    div, point,
    prelude::*,
    px, rgb, rgba,
};

use super::{indicator_style, project_indicator};
use crate::{
    Tau,
    bridge::{Action, Project},
    theme::Theme,
    tooltip::Hint,
};

const GRIP: &[u8] = include_bytes!("../../assets/product-icons/grip.svg");

struct Slot {
    path: String,
    bounds: Bounds<Pixels>,
    motion: TransitionState<Pixels>,
}

pub(super) struct ProjectDrag {
    target: String,
    slots: Vec<Slot>,
    from: usize,
    to: usize,
    press: Point<Pixels>,
    pointer: Point<Pixels>,
    grab: Point<Pixels>,
    moving: bool,
    tick: Instant,
}

impl ProjectDrag {
    fn shift(&self, i: usize) -> Pixels {
        let source = self.slots[self.from].bounds;
        if i == self.from {
            let destination = self.slots[self.to].bounds;
            if self.to > self.from {
                destination.bottom() - source.bottom()
            } else {
                destination.top() - source.top()
            }
        } else if i > self.from && i <= self.to {
            -source.size.height
        } else if i < self.from && i >= self.to {
            source.size.height
        } else {
            px(0.)
        }
    }

    fn update(&mut self, pointer: Point<Pixels>, scroll: &ScrollHandle) {
        self.pointer = pointer;
        let delta = pointer - self.press;
        self.moving |= delta.x.abs().max(delta.y.abs()) >= px(3.);
        if !self.moving || !scroll.bounds().contains(&pointer) {
            return;
        }
        // Use the unanimated slots. A taller neighbor can still be under the pointer
        // after a swap, so don't swap back until we cross its original edge again.
        let y = pointer.y - scroll.offset().y;
        self.to = self
            .slots
            .iter()
            .enumerate()
            .filter(|(i, slot)| {
                if *i == self.from {
                    return false;
                }
                let top = slot.bounds.top();
                let bottom = slot.bounds.bottom();
                let shift = self.shift(*i);
                let edge = if shift < px(0.) {
                    (bottom + shift - px(12.)).min(top)
                } else if shift > px(0.) {
                    (top + shift + px(12.)).max(bottom)
                } else if *i < self.from {
                    bottom - px(12.)
                } else {
                    top + px(12.)
                };
                y >= edge
            })
            .count();
    }

    fn auto_scroll(&mut self, scroll: &ScrollHandle, window: &mut Window) {
        let bounds = scroll.bounds();
        let now = Instant::now();
        let seconds = now.duration_since(self.tick).as_secs_f32().min(0.05);
        self.tick = now;
        if !self.moving || !bounds.contains(&self.pointer) {
            return;
        }
        let top = f32::from(self.pointer.y - bounds.top());
        let bottom = f32::from(bounds.bottom() - self.pointer.y);
        let velocity = ((30. - top).max(0.) - (30. - bottom).max(0.)) * 20.;
        let offset = scroll.offset();
        let y = (offset.y + px(velocity * seconds)).clamp(-scroll.max_offset().y, px(0.));
        if offset.y != y {
            scroll.set_offset(point(offset.x, y));
            self.update(self.pointer, scroll);
            window.request_animation_frame();
        }
    }

    pub(super) fn position_group(
        &self,
        i: usize,
        group: Div,
        window: &mut Window,
        cx: &mut App,
    ) -> Div {
        let shift = self.shift(i);
        let group = if i == self.from {
            group
                .relative()
                .top(shift)
                .when(self.moving, |d| d.opacity(0.2))
        } else {
            let offset = self.slots[i].motion.sample(
                shift,
                Transition::new(Duration::from_millis(180)).easing(Easing::Ease),
                window,
                cx,
            );
            group.relative().top(offset.value)
        };
        // Keep the scroll extent and item bounds stable as groups slide past each other.
        div().child(group)
    }
}

impl Tau {
    pub(super) fn project_reveal(
        &self,
        project: &Project,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Entity<bool>, f32) {
        let hover = window.use_keyed_state(format!("grip-hover:{}", project.id), cx, |_, _| false);
        let show = !self.view.projects_disabled
            && self
                .sidebar_ui
                .drag
                .as_ref()
                .map_or(*hover.read(cx), |drag| drag.from == index);
        let reveal = transition(
            format!("grip-reveal:{}", project.id),
            if show { 1. } else { 0. },
            Transition::new(Duration::from_millis(160))
                .easing(Easing::cubic_bezier(0.2, 0.8, 0.2, 1.).expect("valid grip easing")),
            window,
            cx,
        );
        (hover, reveal)
    }

    pub(super) fn project_grip(
        &self,
        project: &Project,
        reveal: f32,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Button {
        let path = project.id.clone();
        let button = Button::new("project-grip")
            .accessibility_label(format!("Reorder {}", project.name))
            .focusable(false)
            .tab_stop(false)
            .absolute()
            .left(px(3.))
            .top(px(1.))
            .w(px(25.))
            .h(px(29.))
            .cursor(CursorStyle::OpenHand)
            .child(
                theme
                    .control_icon(GRIP, 9., theme.muted)
                    .h(px(13.))
                    .relative()
                    .left(px((reveal - 1.) * 8.))
                    .opacity((reveal * 1.45).min(1.)),
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, event: &MouseDownEvent, window, cx| {
                    window.prevent_default();
                    cx.stop_propagation();
                    this.hints.dismiss();
                    this.begin_project_drag(&path, event.position);
                    cx.notify();
                }),
            )
            .on_mouse_up(MouseButton::Left, cx.listener(Self::drop_project));
        self.hints.button(
            button,
            &format!("project-grip:{}", project.id),
            Hint::new("Drag to Reorder"),
            window,
            cx,
        )
    }

    fn can_reorder(&self) -> bool {
        !self.workspace_entry_blocked()
            && self.view.archived.is_none()
            && self.menu.is_none()
            && self.picker.is_none()
            && self.viewer.is_none()
            && !self.sidebar_ui.resizing
    }

    fn begin_project_drag(&mut self, path: &str, press: Point<Pixels>) {
        if !self.can_reorder() {
            return;
        }
        let scroll = &self.sidebar_ui.project_scroll;
        let mut slots = Vec::with_capacity(self.view.projects.len());
        for (i, project) in self.view.projects.iter().enumerate() {
            let Some(bounds) = scroll.bounds_for_item(i) else {
                return;
            };
            slots.push(Slot {
                path: project.id.clone(),
                bounds,
                motion: TransitionState::default(),
            });
        }
        let Some(from) = slots.iter().position(|s| s.path == path) else {
            return;
        };
        self.sidebar_ui.drag = Some(ProjectDrag {
            target: self.view.target.clone(),
            from,
            to: from,
            press,
            pointer: press,
            grab: press - slots[from].bounds.origin - scroll.offset(),
            slots,
            moving: false,
            tick: Instant::now(),
        });
    }

    fn drag_current(&self, drag: &ProjectDrag) -> bool {
        self.can_reorder()
            && drag.target == self.view.target
            && drag
                .slots
                .iter()
                .map(|s| &s.path)
                .eq(self.view.projects.iter().map(|p| &p.id))
    }

    pub fn prepare_project_drag(&mut self, window: &mut Window) {
        let Some(drag) = &self.sidebar_ui.drag else {
            return;
        };
        if !self.drag_current(drag) {
            self.sidebar_ui.cancel_drag();
        } else if let Some(drag) = &mut self.sidebar_ui.drag {
            drag.auto_scroll(&self.sidebar_ui.project_scroll, window);
        }
    }

    fn drop_project(&mut self, event: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(mut drag) = self.sidebar_ui.drag.take() else {
            return;
        };
        window.prevent_default();
        cx.stop_propagation();
        cx.notify();
        let scroll = &self.sidebar_ui.project_scroll;
        if !self.drag_current(&drag) || !scroll.bounds().contains(&event.position) {
            return;
        }
        drag.update(event.position, scroll);
        if drag.from != drag.to {
            self.dispatch(
                Action::Projects {
                    target: drag.target,
                    path: drag.slots[drag.from].path.clone(),
                    verb: "move".into(),
                    value: drag.slots[drag.to].path.clone(),
                    token: String::new(),
                },
                cx,
            );
        }
    }

    pub fn project_drag_overlay(
        &self,
        theme: Theme,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let drag = self.sidebar_ui.drag.as_ref()?;
        Some(
            div()
                .absolute()
                .inset_0()
                .occlude()
                .cursor(CursorStyle::ClosedHand)
                .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| {
                    if event.pressed_button != Some(MouseButton::Left) {
                        this.sidebar_ui.cancel_drag();
                    } else if let Some(drag) = &mut this.sidebar_ui.drag {
                        drag.update(event.position, &this.sidebar_ui.project_scroll);
                    }
                    cx.stop_propagation();
                    cx.notify();
                }))
                .on_mouse_up(MouseButton::Left, cx.listener(Self::drop_project))
                .on_mouse_up_out(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        this.sidebar_ui.cancel_drag();
                        cx.notify();
                    }),
                )
                .when(drag.moving, |layer| {
                    let pos = drag.pointer - drag.grab;
                    let project = &self.view.projects[drag.from];
                    layer.child(
                        div()
                            .id("project-drag-preview")
                            .test_support()
                            .absolute()
                            .left(pos.x)
                            .top(pos.y)
                            .w(drag.slots[drag.from].bounds.size.width)
                            .rounded(px(8.))
                            .overflow_hidden()
                            .border_1()
                            .border_color(theme.border)
                            .bg(rgb(theme.raised))
                            .shadow(vec![theme.strong_shadow()])
                            .opacity(0.98)
                            .child(self.project_preview(project, theme, window)),
                    )
                })
                .into_any_element(),
        )
    }

    // Paint the floating copy without duplicating buttons, focus handles or tooltips.
    fn project_preview(&self, project: &Project, theme: Theme, window: &Window) -> Div {
        let status = project_indicator(
            project.collapsed,
            project.sessions.iter().map(|s| s.indicator.as_str()),
        );
        let header = div()
            .flex()
            .items_center()
            .h(px(30.))
            .pl(px(11.))
            .pr(px(5.))
            .gap(px(7.))
            .bg(rgba(theme.hover))
            .text_size(px(13.))
            .text_color(rgb(if self.view.project == project.id {
                theme.text
            } else {
                theme.muted
            }))
            .child(
                theme
                    .control_icon(GRIP, 9., theme.muted)
                    .h(px(13.))
                    .flex_shrink_0(),
            )
            .when_some(indicator_style(status, theme), |d, (_, color)| {
                d.child(div().size(px(6.)).flex_shrink_0().rounded_full().bg(color))
            })
            .child(div().min_w_0().truncate().child(project.name.clone()));
        let mut copy = div().child(header);
        if project.collapsed {
            return copy;
        }
        copy = copy.pb(px(5.));
        let limit = (f32::from(window.viewport_size().height) / 29.).ceil() as usize;
        for session in project.sessions.iter().take(limit) {
            let row = &session.row;
            copy = copy.child(
                div()
                    .flex()
                    .items_center()
                    .h(px(29.))
                    .px(px(7.))
                    .relative()
                    .when(row.selected, |d| {
                        d.child(super::row_highlight("session-row", true, theme))
                    })
                    .child(div().w(px(13.)).when_some(
                        indicator_style(&session.indicator, theme),
                        |d, (_, color)| d.child(div().size(px(6.)).rounded_full().bg(color)),
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(theme.session_size)
                            .truncate()
                            .child(row.title.clone()),
                    )
                    .child(
                        div()
                            .ml(px(7.))
                            .text_size(px(10.))
                            .text_color(rgb(theme.faint))
                            .child(row.age.clone()),
                    ),
            );
        }
        if project.sessions.is_empty() {
            copy = copy.child(
                div()
                    .h(px(29.))
                    .px(px(5.))
                    .line_height(px(29.))
                    .text_size(px(11.))
                    .text_color(rgb(theme.faint))
                    .child("No active sessions"),
            );
        }
        copy
    }
}
