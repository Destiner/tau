use gpui_kit::{
    AnyElement, Role, SharedString, TestSupportExt, accesskit::Toggled, base::A11yDisabledExt, div,
    prelude::*, px, rgb,
};

use crate::theme::{self, Theme};

#[derive(PartialEq, serde::Deserialize)]
pub struct Row {
    pub text: String,
    pub display: Option<String>,
    pub checked: Option<bool>,
    pub depth: usize,
    pub marker: String,
}

pub fn list(id: &str, rows: &[Row], user: bool, theme: Theme) -> AnyElement {
    let dark = rgb(theme.canvas).r < 0.5;
    let (border, fill, check) = if dark {
        (0x636366, 0x3a3a3c, 0xd9d9dc)
    } else {
        (0xc6c6c6, 0xf3f3f3, 0xffffff)
    };
    div()
        .id(SharedString::from(id.to_owned()))
        .flex()
        .flex_col()
        .min_w_0()
        .text_size(theme.prose_size)
        .line_height(px(21.))
        .text_color(rgb(theme.text))
        .children(rows.iter().enumerate().map(|(index, row)| {
            let marker = match row.marker.as_str() {
                "-" | "+" | "*" => "•",
                marker => marker,
            };
            let indicator = match row.checked {
                Some(checked) => div()
                    .id(if checked {
                        "task-checked"
                    } else {
                        "task-unchecked"
                    })
                    .role(Role::CheckBox)
                    // GPUI exposes the native checked state as aria_toggled.
                    .aria_toggled(if checked {
                        Toggled::True
                    } else {
                        Toggled::False
                    })
                    .aria_label(SharedString::from(row.text.clone()))
                    .test_support()
                    .size(px(12.35))
                    .mt(px(4.325))
                    .border_1()
                    .border_color(rgb(border))
                    .rounded(px(2.5))
                    .bg(rgb(fill))
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(checked, |element| {
                        let color = if dark { 0x65666a } else { 0xcdcdcd };
                        element
                            .bg(rgb(color))
                            .border_color(rgb(color))
                            .child(theme::icon(theme::CHECK, 10., check))
                    })
                    .a11y_disabled(true)
                    .into_any_element(),
                None => div()
                    .h(px(21.))
                    .pr(px(5.85))
                    .flex()
                    .items_center()
                    .justify_end()
                    .text_color(rgb(theme.faint))
                    .child(SharedString::from(marker.to_owned()))
                    .into_any_element(),
            };
            div()
                .id(SharedString::from(format!("{id}-row-{index}")))
                .flex()
                .items_start()
                .min_w_0()
                .min_h(px(21.))
                .ml(px(18.2 * row.depth as f32))
                .when(index > 0, |element| {
                    // Nested lists use .15em; sibling items use .28em.
                    let gap = if row.depth > rows[index - 1].depth {
                        1.95
                    } else {
                        3.64
                    };
                    element.mt(px(gap))
                })
                .child(div().w(px(18.2)).flex_shrink_0().child(indicator))
                .child(
                    div()
                        .id("task-label")
                        .test_support()
                        .flex_1()
                        .min_w_0()
                        .child(crate::markdown::list_fragment(
                            &format!("{id}-label-{index}"),
                            &row.text,
                            row.display.as_deref(),
                            user,
                            theme,
                        )),
                )
        }))
        .into_any_element()
}
