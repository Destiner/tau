use std::borrow::Cow;

use gpui_kit::{
    App, BoxShadow, ElementId, FontWeight, Pixels, Rgba, SharedString, Svg, TestSupportExt, Window,
    base::{Button, input::InputEditorStyle},
    div,
    prelude::*,
    px, rgb, rgba, svg,
};

pub fn fonts(cx: &mut App) -> anyhow::Result<()> {
    cx.text_system().add_fonts(vec![
        Cow::Borrowed(include_bytes!("../assets/product-fonts/TauInter-400.ttf")),
        Cow::Borrowed(include_bytes!("../assets/product-fonts/TauInter-500.ttf")),
        Cow::Borrowed(include_bytes!("../assets/product-fonts/TauInter-600.ttf")),
    ])
}

pub const ARCHIVE: &[u8] = include_bytes!("../assets/product-icons/archive.svg");
pub const CROSS: &[u8] = include_bytes!("../assets/product-icons/cross.svg");
pub const PLUS: &[u8] = include_bytes!("../assets/product-icons/plus.svg");
pub const MONO: &str = if cfg!(target_os = "macos") {
    "Menlo"
} else if cfg!(target_os = "windows") {
    "Consolas"
} else {
    "DejaVu Sans Mono"
};
pub const SEARCH: &[u8] = include_bytes!("../assets/product-icons/search.svg");
const SEND: &[u8] = include_bytes!("../assets/product-icons/triangle.svg");
const QUEUE: &[u8] = include_bytes!("../assets/product-icons/queue.svg");
const STOP: &[u8] = include_bytes!("../assets/product-icons/stop.svg");
const DOWN: &[u8] = include_bytes!("../assets/product-icons/selector-chevron.svg");
pub const CHECK: &[u8] = include_bytes!("../assets/product-icons/check.svg");

pub fn icon(data: &[u8], size: f32, color: u32) -> Svg {
    svg().data(data).size(px(size)).text_color(rgb(color))
}

// CSS color-mix(in srgb, …) interpolates premultiplied alpha.
pub(super) fn mix(first: Rgba, second: Rgba, first_weight: f32) -> Rgba {
    let a = first.a * first_weight;
    let b = second.a * (1. - first_weight);
    let alpha = a + b;
    if alpha == 0. {
        return rgba(0);
    }
    Rgba {
        r: (first.r * a + second.r * b) / alpha,
        g: (first.g * a + second.g * b) / alpha,
        b: (first.b * a + second.b * b) / alpha,
        a: alpha,
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum ComposerAction {
    Send,
    Queue,
    Stop,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Tone {
    Primary,
    Secondary,
    Ghost,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Size {
    Sm,
    Md,
}

#[derive(Clone, Copy)]
pub struct Theme {
    pub canvas: u32,
    pub panel: u32,
    pub raised: u32,
    pub user: u32,
    pub text: u32,
    pub muted: u32,
    pub faint: u32,
    pub border: Rgba,
    shadow: Rgba,
    strong_shadow: Rgba,
    pub scrim: Rgba,
    pub prose_size: Pixels,
    pub session_size: Pixels,
    linux_1x: bool,
    pub accent: u32,
    pub danger: u32,
    pub warning: u32,
    pub hover: u32,
    pub selected: u32,
    pub selection: u32,
}

impl Theme {
    pub fn for_window(window: &Window, cx: &App) -> Self {
        let active = window.is_window_active();
        // At 1× on Linux, Chromium rounds Inter's advances to whole pixels.
        // Keep native sizes on Retina and other platforms.
        let linux_1x = cfg!(target_os = "linux") && window.scale_factor() == 1.;
        let (prose_size, session_size) = if linux_1x {
            (px(13.2), px(12.1))
        } else {
            (px(13.), px(12.))
        };
        if gpui_kit::component::Theme::global(cx).is_dark() {
            Self {
                prose_size,
                session_size,
                linux_1x,
                canvas: 0x10141c,
                panel: 0x0d1017,
                raised: 0x141821,
                user: 0x1b1f29,
                text: 0xbfbdb6,
                muted: 0x6c7380,
                faint: 0x5a6378,
                border: rgb(0x1b1f29),
                shadow: rgb(0x000000).opacity(0.45),
                strong_shadow: rgb(0x000000).opacity(0.6),
                scrim: rgb(0x000000).opacity(0.4),
                accent: 0xe6b450,
                danger: 0xd95757,
                warning: 0xffbc55,
                hover: 0x47526633,
                selected: if active { 0x4752664d } else { 0x47526626 },
                selection: 0x3388ff40,
            }
        } else {
            Self {
                prose_size,
                session_size,
                linux_1x,
                canvas: 0xfcfcfc,
                panel: 0xf8f9fa,
                raised: 0xffffff,
                user: 0xebeef0,
                text: 0x5c6166,
                muted: 0x6e757f,
                faint: 0xa1a8b2,
                border: rgb(0x6b7d8f).opacity(0.24),
                shadow: rgb(0x000000).opacity(0.12),
                strong_shadow: rgb(0x000000).opacity(0.2),
                scrim: rgb(0x000000).opacity(0.1),
                accent: 0xf29718,
                danger: 0xe65050,
                warning: 0x8a5000,
                hover: 0x6b7d8f1a,
                selected: if active { 0x6b7d8f33 } else { 0x6b7d8f1c },
                selection: 0x035bd626,
            }
        }
    }

    pub fn modal(self, window: &Window) -> gpui_kit::Div {
        // GPUI percentage padding resolves against width, unlike CSS vh.
        let top = (window.viewport_size().height * 0.12).clamp(px(36.), px(96.));
        div()
            .absolute()
            .inset_0()
            .occlude()
            .flex()
            .items_start()
            .justify_center()
            .px(px(18.))
            .py(top)
            .bg(self.scrim)
    }

    pub fn editor(self) -> InputEditorStyle {
        InputEditorStyle {
            foreground: rgb(self.text).into(),
            muted_foreground: rgb(self.faint).into(),
            background: rgb(self.canvas).into(),
            border: self.border.into(),
            selection: rgba(self.selection).into(),
            caret: rgb(self.accent).into(),
            ..Default::default()
        }
    }

    pub fn soft_shadow(self, y: f32, blur: f32) -> BoxShadow {
        // GPUI takes the Gaussian sigma, CSS specifies twice that distance.
        BoxShadow::new(px(0.), px(y), self.shadow.into()).blur_radius(px(blur / 2.))
    }

    pub fn strong_shadow(self) -> BoxShadow {
        BoxShadow::new(px(0.), px(12.), self.strong_shadow.into()).blur_radius(px(16.))
    }

    pub fn focus_ring(self) -> BoxShadow {
        BoxShadow::new(px(0.), px(0.), rgb(self.accent).opacity(0.22).into()).spread_radius(px(2.))
    }

    pub fn control_icon(self, glyph: &[u8], size: f32, color: u32) -> Svg {
        // At 1×, the SVG masks are heavier than Chromium's antialiased paths.
        icon(glyph, size, color).when(self.linux_1x, |s| s.opacity(0.85))
    }

    pub fn header_action(self, id: &'static str, label: &'static str, glyph: &[u8]) -> Button {
        Button::new(id)
            .accessibility_label(label)
            .size(px(28.))
            .flex_shrink_0()
            .rounded(px(4.))
            .opacity(0.65)
            .hover(|s| s.opacity(1.))
            .focus_visible(move |s| {
                s.opacity(1.)
                    .bg(rgb(self.canvas))
                    .shadow(vec![self.focus_ring()])
            })
            .child(self.control_icon(glyph, 16., self.muted))
    }

    pub fn selector(self, id: &'static str, label: &str, max_width: f32, disabled: bool) -> Button {
        let label = SharedString::from(label.to_owned());
        Button::new(id)
            .accessibility_label(label.clone())
            .disabled(disabled)
            .h(px(22.))
            .max_w(px(max_width))
            .min_w_0()
            .pl(px(5.))
            .pr(px(6.))
            .gap(px(8.))
            .rounded(px(4.))
            .border_1()
            .border_color(rgba(0))
            .hover(move |s| s.bg(rgba(self.hover)).border_color(self.border))
            .focus_visible(move |s| {
                s.bg(rgb(self.canvas))
                    .border_color(rgb(self.accent))
                    .text_color(rgb(self.text))
                    .shadow(vec![self.focus_ring()])
            })
            .when(disabled, |b| b.opacity(0.45))
            .text_size(px(if self.linux_1x { 9.92 } else { 10. }))
            .line_height(px(12.))
            .text_color(rgb(self.muted))
            .child(div().min_w_0().truncate().child(label))
            .child(
                icon(DOWN, 10., self.muted)
                    .mb(px(2.))
                    .flex_shrink_0()
                    .when(disabled, |i| i.opacity(0.45)),
            )
    }

    pub fn composer_action(self, action: ComposerAction, disabled: bool) -> Button {
        let (id, label, glyph) = match action {
            ComposerAction::Send => ("send", "Send Message", SEND),
            ComposerAction::Queue => ("send", "Queue Message", QUEUE),
            ComposerAction::Stop => ("stop", "Stop Pi", STOP),
        };
        let stop = action == ComposerAction::Stop;
        let (color, hover) = if stop {
            (self.danger, rgb(self.danger).opacity(0.1))
        } else {
            (self.muted, rgba(self.hover))
        };
        Button::new(id)
            .accessibility_label(label)
            .disabled(disabled)
            .group("composer-action")
            .size(px(22.))
            .flex_shrink_0()
            .rounded(px(4.))
            .when(disabled, |b| b.opacity(0.45))
            .hover(move |s| s.bg(hover))
            .focus_visible(move |s| s.bg(rgb(self.canvas)).shadow(vec![self.focus_ring()]))
            .child(
                self.control_icon(glyph, 13., color)
                    // GPUI snaps the 4.5px inset toward zero; the web grid rounds up.
                    .when(self.linux_1x, |s| s.ml(px(1.)).mt(px(1.)))
                    .when(!disabled && !stop, |s| {
                        s.group_hover("composer-action", move |s| s.text_color(rgb(self.text)))
                    }),
            )
    }

    pub fn action(
        self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        tone: Tone,
        size: Size,
        disabled: bool,
    ) -> Button {
        let id = id.into();
        let label_id = ElementId::NamedChild(id.clone().into(), "label".into());
        let label = label.into();
        let (height, padding, font_size) = match size {
            Size::Sm => (22., 7., if self.linux_1x { 9.92 } else { 10. }),
            Size::Md => (28., 11., 11.),
        };
        let on_accent = rgb(0x10141c);
        let primary = tone == Tone::Primary;
        let border = match tone {
            Tone::Primary => rgb(self.accent),
            Tone::Secondary => self.border,
            Tone::Ghost => rgba(0),
        };
        let focus = if primary { on_accent } else { rgb(self.accent) };
        let primary_hover = mix(rgb(self.accent), on_accent, 0.88);
        let secondary_hover_border = mix(rgb(self.muted), self.border, 0.45);
        Button::new(id)
            .accessibility_label(label.clone())
            .disabled(disabled)
            .h(px(height))
            .px(px(padding))
            .flex_shrink_0()
            .rounded(px(4.))
            .border_1()
            .border_color(border)
            .font_family("TauInter")
            .font_weight(FontWeight::MEDIUM)
            .text_size(px(font_size))
            .line_height(px(font_size))
            .whitespace_nowrap()
            .justify_center()
            .text_color(if primary { on_accent } else { rgb(self.muted) })
            .when(primary, |b| b.bg(rgb(self.accent)))
            .when(disabled, |b| b.opacity(0.45))
            .hover(move |s| match tone {
                Tone::Primary => s.bg(primary_hover).border_color(primary_hover),
                Tone::Secondary => s
                    .bg(rgba(self.hover))
                    .border_color(secondary_hover_border)
                    .text_color(rgb(self.text)),
                Tone::Ghost => s.bg(rgba(self.hover)).text_color(rgb(self.text)),
            })
            .when(!disabled, |b| {
                b.focus_visible(move |s| {
                    s.border_color(focus).shadow(vec![
                        BoxShadow::new(px(0.), px(0.), focus.into())
                            // GPUI paints from the outer edge, under the 1px border.
                            .spread_radius(px(2.))
                            .inset(),
                    ])
                })
            })
            .child(
                div()
                    .id(label_id)
                    .test_support()
                    .role(gpui_kit::Role::Label)
                    .aria_label(label.clone())
                    .flex_shrink_0()
                    .child(label),
            )
    }

    pub fn option(self, button: Button, highlighted: bool, striped: bool) -> Button {
        button
            .relative()
            .rounded(px(6.))
            .hover(move |s| s.bg(rgba(self.hover)))
            .when(highlighted, |b| b.bg(rgba(self.hover)))
            .when(striped, |b| {
                b.child(
                    div()
                        .absolute()
                        .left_0()
                        .top(px(3.))
                        .bottom(px(3.))
                        .w(px(2.))
                        .rounded_r(px(1.))
                        .bg(rgb(self.accent)),
                )
            })
    }

    pub fn button(self, id: impl Into<ElementId>, label: impl Into<SharedString>) -> Button {
        Button::new(id)
            .accessibility_label(label)
            .rounded(px(4.))
            .flex_shrink_0()
            .hover(move |s| s.bg(rgba(self.hover)))
            .active(move |s| s.bg(rgba(self.selected)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn near(actual: f32, expected: f32) {
        assert!((actual - expected).abs() < 0.00001);
    }

    #[test]
    fn primary_hover_matches_css_srgb_mix() {
        let hover = mix(rgb(0xf29718), rgb(0x10141c), 0.88);
        near(hover.r, (242. * 0.88 + 16. * 0.12) / 255.);
        near(hover.g, (151. * 0.88 + 20. * 0.12) / 255.);
        near(hover.b, (24. * 0.88 + 28. * 0.12) / 255.);
        near(hover.a, 1.);
    }

    #[test]
    fn secondary_hover_preserves_translucent_border() {
        let hover = mix(rgb(0x6e757f), rgb(0x6b7d8f).opacity(0.24), 0.45);
        near(hover.a, 0.582);
        near(hover.r, (110. * 0.45 + 107. * 0.132) / (255. * 0.582));
    }

    #[test]
    fn mixing_transparent_colors_stays_transparent() {
        assert_eq!(mix(rgba(0), rgba(0), 0.45), rgba(0));
    }
}
