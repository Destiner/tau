use std::time::{Duration, Instant};

use gpui_kit::{
    App, Context, Entity, Render, Role, Task, TestSupportExt, Window, div, prelude::*, px, rgb,
};

use crate::theme::Theme;

const DOTS: [(u8, u8); 8] = [
    (0, 0),
    (1, 0),
    (2, 0),
    (2, 1),
    (2, 2),
    (1, 2),
    (0, 2),
    (0, 1),
];
const TRAIL: [f32; 8] = [1., 0.72, 0.5, 0.34, 0.24, 0.17, 0.12, 0.08];
const STEP_MS: u64 = 80;
const LOADING_DELAY: Duration = Duration::from_millis(200);

pub struct Spinner {
    label: String,
    started: Instant,
    tick: Option<Task<()>>,
}

impl Spinner {
    pub fn for_status(label: &str, window: &mut Window, cx: &mut App) -> Entity<Self> {
        // Keep the timer on the indicator, not the transcript. Removing the
        // keyed child also cancels its tick when a turn or load completes.
        window
            .use_keyed_state(format!("spinner-{label}"), cx, |_, cx| {
                cx.new(|_| Self {
                    label: label.to_owned(),
                    started: Instant::now(),
                    tick: None,
                })
            })
            .read(cx)
            .clone()
    }

    fn wake_after(&mut self, delay: Duration, cx: &Context<Self>) {
        if self.tick.is_none() {
            self.tick = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(delay).await;
                let _ = this.update(cx, |this, cx| {
                    this.tick = None;
                    cx.notify();
                });
            }));
        }
    }
}

impl Render for Spinner {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let loading = self.label == "Loading session";
        let elapsed = self.started.elapsed();
        if loading && elapsed < LOADING_DELAY {
            self.wake_after(LOADING_DELAY - elapsed, cx);
            return div();
        }
        let reduced = cx.reduce_motion();
        let ms = elapsed.as_millis() as u64;
        if !reduced {
            self.wake_after(Duration::from_millis(STEP_MS - ms % STEP_MS), cx);
        }
        let phase = (ms / STEP_MS) as usize % DOTS.len();
        let color = rgb(Theme::for_window(window, cx).muted);
        let mut spinner = div()
            .id("spinner")
            .test_support()
            .role(Role::Status)
            .aria_label(self.label.clone())
            .relative()
            .size(px(8.))
            .flex_shrink_0();
        for (index, (x, y)) in DOTS.iter().enumerate() {
            let opacity = if reduced {
                0.45
            } else {
                TRAIL[(phase + 7 - index) % 8]
            };
            spinner = spinner.child(
                div()
                    .absolute()
                    .left(px(3. * *x as f32))
                    .top(px(3. * *y as f32))
                    .size(px(2.))
                    .bg(color.opacity(opacity)),
            );
        }
        div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(10.))
            .text_color(color)
            .text_size(px(12.))
            .child(spinner)
            .when(loading, |d| d.child("Loading"))
    }
}
