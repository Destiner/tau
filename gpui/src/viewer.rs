use std::{cell::Cell, sync::Arc};

use gpui_kit::{
    AnyElement, Bounds, Context, CursorStyle, FocusHandle, KeyDownEvent, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, PinchEvent, Point, Role, ScrollEvent, Size,
    TestSupportExt, Window, base::FocusTrapElement, canvas, div, fill, img, point, prelude::*, px,
    rgb, size,
};

use crate::{Tau, diagram::Diagram, theme::Theme};

const MIN_SCALE: f32 = 0.1;
const MAX_SCALE: f32 = 8.;
const CLICK_SLOP: f32 = 5.;

#[derive(Clone, Copy, Debug)]
struct Camera {
    scale: f32,
    tx: f32,
    ty: f32,
}

impl Camera {
    fn fit(drawing: Size<f32>, viewport: Size<f32>) -> Self {
        let scale = ((viewport.width - 96.).max(1.) / drawing.width)
            .min((viewport.height - 96.).max(1.) / drawing.height)
            .min(1.5);
        Self {
            scale,
            tx: (viewport.width - drawing.width * scale) / 2.,
            ty: (viewport.height - drawing.height * scale) / 2.,
        }
    }

    fn pan(self, delta: Point<f32>) -> Self {
        Self {
            tx: self.tx + delta.x,
            ty: self.ty + delta.y,
            ..self
        }
    }

    fn zoom(self, anchor: Point<f32>, next: f32, minimum: f32) -> Self {
        let scale = next.clamp(minimum, MAX_SCALE);
        let ratio = scale / self.scale;
        Self {
            scale,
            tx: anchor.x - (anchor.x - self.tx) * ratio,
            ty: anchor.y - (anchor.y - self.ty) * ratio,
        }
    }

    fn resize(self, previous: Size<f32>, next: Size<f32>) -> Self {
        self.pan(point(
            (next.width - previous.width) / 2.,
            (next.height - previous.height) / 2.,
        ))
    }
}

#[derive(Clone, Copy)]
struct Drag {
    down: Point<f32>,
    last: Point<f32>,
}

pub struct Viewer {
    diagram: Arc<Diagram>,
    focus: FocusHandle,
    trigger: FocusHandle,
    // Rendering takes &self; retain the resized camera without refitting on each frame.
    camera: Cell<Camera>,
    viewport: Cell<Size<f32>>,
    minimum_scale: f32,
    drag: Option<Drag>,
}

fn viewport(window: &Window) -> Size<f32> {
    let viewport = window.viewport_size();
    size(
        f32::from(viewport.width).max(1.),
        f32::from(viewport.height).max(1.),
    )
}

fn position(position: Point<gpui_kit::Pixels>) -> Point<f32> {
    point(f32::from(position.x), f32::from(position.y))
}

impl Viewer {
    fn sync_viewport(&self, window: &Window) -> Camera {
        let next = viewport(window);
        let previous = self.viewport.replace(next);
        let camera = self.camera.get().resize(previous, next);
        self.camera.set(camera);
        camera
    }

    fn zoom(&self, anchor: Point<f32>, factor: f32, window: &Window) {
        let camera = self.sync_viewport(window);
        self.camera
            .set(camera.zoom(anchor, camera.scale * factor, self.minimum_scale));
    }
}

impl Tau {
    pub fn open_diagram(
        &mut self,
        diagram: Arc<Diagram>,
        trigger: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Opening is an explicit action, never a consequence of restoring trigger focus.
        if self.viewer.is_some() {
            return;
        }
        let viewport = viewport(window);
        let camera = Camera::fit(
            size(diagram.width.max(1.), diagram.height.max(1.)),
            viewport,
        );
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        self.viewer = Some(Viewer {
            diagram,
            focus,
            trigger,
            camera: Cell::new(camera),
            viewport: Cell::new(viewport),
            minimum_scale: MIN_SCALE.min(camera.scale),
            drag: None,
        });
        self.hints.dismiss();
        cx.notify();
    }

    fn close_diagram(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(viewer) = self.viewer.take() else {
            return;
        };
        if viewer.trigger.is_rendered(window) {
            viewer.trigger.focus(window, cx);
        } else {
            self.focus_editor(window, cx);
        }
        cx.notify();
    }

    pub fn viewer_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(viewer) = self.viewer.as_ref() else {
            return false;
        };
        if event.keystroke.key == "escape" && !event.is_held {
            self.close_diagram(window, cx);
        } else if event.keystroke.key == "tab" {
            viewer.focus.focus(window, cx);
        }
        // No composer shortcuts, text edits, or navigation escape this modal.
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn diagram_viewer(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let viewer = self.viewer.as_ref()?;
        let camera = viewer.sync_viewport(window);
        let dots = canvas(
            |_, _, _| (),
            move |bounds, (), window, _| {
                // Only paint visible dots, independent of the diagram's size or zoom.
                let start_x = camera.tx.rem_euclid(24.);
                let start_y = camera.ty.rem_euclid(24.);
                let mut y = start_y;
                while y < f32::from(bounds.size.height) {
                    let mut x = start_x;
                    while x < f32::from(bounds.size.width) {
                        let dot =
                            Bounds::new(bounds.origin + point(px(x), px(y)), size(px(2.), px(2.)));
                        window.paint_quad(fill(dot, theme.border).corner_radii(px(1.)));
                        x += 24.;
                    }
                    y += 24.;
                }
            },
        )
        .absolute()
        .inset_0();
        Some(
            div()
                .id("diagram-viewer")
                .test_support()
                .role(Role::Dialog)
                .aria_label("Diagram")
                .absolute()
                .inset_0()
                .occlude()
                .overflow_hidden()
                .bg(rgb(theme.canvas))
                .cursor(if viewer.drag.is_some() {
                    CursorStyle::ClosedHand
                } else {
                    CursorStyle::Arrow
                })
                .on_key_down(cx.listener(|this, event, window, cx| {
                    this.viewer_key(event, window, cx);
                }))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, event: &MouseDownEvent, window, cx| {
                        if let Some(viewer) = this.viewer.as_mut() {
                            viewer.sync_viewport(window);
                            let down = position(event.position);
                            viewer.drag = Some(Drag { down, last: down });
                            viewer.focus.focus(window, cx);
                        }
                        cx.stop_propagation();
                        cx.notify();
                    }),
                )
                .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
                .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, window, cx| {
                    let Some(viewer) = this.viewer.as_mut() else {
                        return;
                    };
                    let Some(drag) = viewer.drag else { return };
                    if !event.dragging() {
                        viewer.drag = None;
                    } else {
                        let next = position(event.position);
                        let camera = viewer.sync_viewport(window);
                        viewer
                            .camera
                            .set(camera.pan(point(next.x - drag.last.x, next.y - drag.last.y)));
                        viewer.drag = Some(Drag { last: next, ..drag });
                    }
                    cx.stop_propagation();
                    cx.notify();
                }))
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(|this, event: &MouseUpEvent, window, cx| {
                        let end = position(event.position);
                        let close = this
                            .viewer
                            .as_mut()
                            .and_then(|viewer| viewer.drag.take())
                            .is_some_and(|drag| {
                                (end.x - drag.down.x).hypot(end.y - drag.down.y) < CLICK_SLOP
                            });
                        if close {
                            this.close_diagram(window, cx);
                        } else {
                            cx.notify();
                        }
                        cx.stop_propagation();
                    }),
                )
                .on_mouse_up_out(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        if let Some(viewer) = this.viewer.as_mut() {
                            viewer.drag = None;
                            cx.notify();
                        }
                    }),
                )
                .on_scroll(cx.listener(|this, event: &ScrollEvent, window, cx| {
                    let Some(viewer) = this.viewer.as_ref() else {
                        return;
                    };
                    let delta = position(event.delta.pixel_delta(px(16.)));
                    // GPUI deltas already use content-motion signs (opposite DOM wheel deltas).
                    if event.modifiers.control || event.modifiers.platform {
                        viewer.zoom(position(event.position), (delta.y * 0.01).exp(), window);
                    } else {
                        viewer.camera.set(viewer.sync_viewport(window).pan(delta));
                    }
                    cx.stop_propagation();
                    window.prevent_default();
                    cx.notify();
                }))
                .on_pinch(cx.listener(|this, event: &PinchEvent, window, cx| {
                    if let Some(viewer) = this.viewer.as_ref() {
                        viewer.zoom(
                            position(event.position),
                            (1. + event.delta).max(0.01),
                            window,
                        );
                    }
                    cx.stop_propagation();
                    window.prevent_default();
                    cx.notify();
                }))
                .child(dots)
                .child(
                    img(viewer
                        .diagram
                        .image(viewer.diagram.width * camera.scale * window.scale_factor()))
                    .absolute()
                    .left(px(camera.tx))
                    .top(px(camera.ty))
                    .w(px(viewer.diagram.width * camera.scale))
                    .h(px(viewer.diagram.height * camera.scale)),
                )
                .focus_trap("diagram-viewer", &viewer.focus)
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn near(actual: f32, expected: f32) {
        assert!((actual - expected).abs() < 0.001, "{actual} != {expected}");
    }

    #[test]
    fn fit_has_vue_margin_and_enlargement_cap() {
        let camera = Camera::fit(size(1000., 500.), size(1100., 740.));
        near(camera.scale, 1.004);
        near(camera.tx, 48.);
        near(camera.ty, 119.);
        near(Camera::fit(size(20., 10.), size(1100., 740.)).scale, 1.5);
    }

    #[test]
    fn huge_diagram_can_zoom_back_to_initial_fit() {
        let fit = Camera::fit(size(100_000., 100_000.), size(1000., 700.));
        let minimum = MIN_SCALE.min(fit.scale);
        let zoomed = fit.zoom(point(500., 350.), 1., minimum);
        let restored = zoomed.zoom(point(500., 350.), 0., minimum);
        near(restored.scale, fit.scale);
        near(restored.tx, fit.tx);
        near(restored.ty, fit.ty);
    }

    #[test]
    fn zoom_keeps_anchor_fixed_and_clamps_limits() {
        let camera = Camera {
            scale: 2.,
            tx: 40.,
            ty: -20.,
        };
        let anchor = point(150., 90.);
        for next in [0.001, 3., 100.] {
            let zoomed = camera.zoom(anchor, next, MIN_SCALE);
            near(
                (anchor.x - zoomed.tx) / zoomed.scale,
                (anchor.x - camera.tx) / camera.scale,
            );
            near(
                (anchor.y - zoomed.ty) / zoomed.scale,
                (anchor.y - camera.ty) / camera.scale,
            );
            assert!((MIN_SCALE..=MAX_SCALE).contains(&zoomed.scale));
        }
    }

    #[test]
    fn resize_preserves_centre_without_refitting() {
        let camera = Camera {
            scale: 3.,
            tx: -700.,
            ty: 100.,
        };
        let resized = camera.resize(size(1000., 700.), size(600., 900.));
        near(resized.scale, camera.scale);
        near(
            (300. - resized.tx) / resized.scale,
            (500. - camera.tx) / camera.scale,
        );
        near(
            (450. - resized.ty) / resized.scale,
            (350. - camera.ty) / camera.scale,
        );
    }
}
