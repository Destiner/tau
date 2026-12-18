use std::sync::{Arc, Weak};

use crate::{
    Tau,
    bridge::Message,
    markdown::Block,
    raster::{self, Raster},
    theme::Theme,
};
use gpui_kit::{AnyElement, Context, Task, TestSupportExt, Window, div, img, prelude::*, px, rgb};

pub type Diagram = Raster;

const EXPAND: &[u8] = include_bytes!("../assets/product-icons/expand.svg");
const MAX_DRAWINGS: usize = 24;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;

#[derive(PartialEq, serde::Deserialize)]
pub struct Source {
    light: Arc<str>,
    dark: Arc<str>,
}

impl Source {
    fn svg(&self, dark: bool) -> &Arc<str> {
        if dark { &self.dark } else { &self.light }
    }
}

struct Drawing {
    svg: Arc<str>,
    image: Option<Arc<Diagram>>,
    attempted: bool,
}

#[derive(Default)]
pub struct Diagrams {
    drawings: Vec<Drawing>,
    messages: Weak<Vec<Arc<Message>>>,
    task: Option<Task<()>>,
    dark: bool,
    scale: f32,
}

impl Tau {
    // Retain only the active transcript's diagrams. One raster at a time,
    // including across session switches. A failed render stays readable code.
    pub fn sync_diagrams(&mut self, theme: Theme, window: &mut Window, cx: &mut Context<Self>) {
        let state = &mut self.diagrams;
        let dark = rgb(theme.canvas).r < 0.5;
        let scale = (window.scale_factor() * 2.).min(3.);
        let messages = &self.view.messages;
        if !std::ptr::eq(state.messages.as_ptr(), Arc::as_ptr(messages))
            || state.dark != dark
            || state.scale != scale
        {
            if state.scale != scale {
                state.drawings.clear();
            }
            state.scale = scale;
            state.dark = dark;
            state.messages = Arc::downgrade(messages);
            let mut next = Vec::<Drawing>::new();
            for svg in messages
                .iter()
                .rev()
                .flat_map(|message| &message.details.blocks)
                .filter_map(|block| match block {
                    Block::Code {
                        diagram: Some(source),
                        ..
                    } => Some(source.svg(dark)),
                    _ => None,
                })
            {
                if next.iter().any(|entry| entry.svg == *svg) {
                    continue;
                }
                next.push(
                    if let Some(i) = state.drawings.iter().position(|d| d.svg == *svg) {
                        state.drawings.swap_remove(i)
                    } else {
                        Drawing {
                            svg: svg.clone(),
                            image: None,
                            attempted: false,
                        }
                    },
                );
                if next.len() == MAX_DRAWINGS {
                    break;
                }
            }
            state.drawings = next;
        }
        if state.task.is_some() {
            return;
        }
        let Some(pending) = state.drawings.iter_mut().find(|d| !d.attempted) else {
            return;
        };
        pending.attempted = true;
        let svg = pending.svg.clone();
        state.task = Some(cx.spawn(async move |this, cx| {
            let input = svg.clone();
            let rendered = cx
                .background_executor()
                .spawn(async move { raster::rasterize(&input, scale) })
                .await;
            let _ = this.update(cx, |this, cx| {
                let state = &mut this.diagrams;
                state.task = None;
                if state.scale == scale
                    && let Some(draw) = rendered
                {
                    let used = state
                        .drawings
                        .iter()
                        .filter_map(|d| d.image.as_deref())
                        .map(Diagram::pixels)
                        .sum::<u64>();
                    if used + draw.pixels() <= MAX_PIXELS
                        && let Some(entry) = state.drawings.iter_mut().find(|d| d.svg == svg)
                    {
                        entry.image = Some(Arc::new(draw));
                    }
                }
                cx.notify();
            });
        }));
    }

    pub fn diagram_preview(
        &self,
        id: &str,
        source: &Source,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let svg = source.svg(self.diagrams.dark);
        let drawing = self
            .diagrams
            .drawings
            .iter()
            .find(|d| d.svg == *svg)?
            .image
            .clone()?;
        let available =
            (f32::from(window.viewport_size().width) - self.sidebar_ui.width - 48. - 24.)
                .clamp(1., 676.);
        let width = drawing.width.min(available);
        let height = width * drawing.height / drawing.width;
        let handle = window
            .use_keyed_state(format!("diagram-trigger-{id}"), cx, |_, cx| {
                cx.focus_handle()
            })
            .read(cx)
            .clone();
        let button = theme
            .button("expand-diagram", "Expand Diagram")
            .track_focus(&handle)
            .absolute()
            .top(px(7.))
            .right(px(7.))
            .size(px(21.))
            .rounded(px(4.))
            .bg(rgb(theme.canvas))
            .opacity(0.)
            .group_hover("diagram", |s| s.opacity(0.45))
            .hover(|s| s.opacity(1.))
            .focus_visible(move |s| s.opacity(1.).shadow(vec![theme.focus_ring()]))
            .child(theme.control_icon(EXPAND, 13., theme.muted));
        Some(
            div()
                .id(id.to_owned())
                .w_full()
                .min_w_0()
                .child(
                    div()
                        .id("diagram")
                        .test_support()
                        .w_full()
                        .min_w_0()
                        .group("diagram")
                        .relative()
                        .border_1()
                        .border_color(theme.border)
                        .rounded(px(9.))
                        .py(px(4.))
                        .px(px(11.))
                        .flex()
                        .flex_col()
                        .items_center()
                        .child(
                            img(drawing.image(width * window.scale_factor()))
                                .w(px(width))
                                .h(px(height)),
                        )
                        .child(button.on_click(cx.listener(move |this, _, window, cx| {
                            this.open_diagram(drawing.clone(), handle.clone(), window, cx)
                        }))),
                )
                .into_any_element(),
        )
    }
}
