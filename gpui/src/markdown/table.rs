use gpui_kit::{
    AnyElement, App, FontWeight, Role, TestSupportExt, Window, div, prelude::*, px, rgb,
};

use crate::theme::Theme;

#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Align {
    Left,
    Center,
    Right,
}

fn bounded(rows: &[Vec<String>], columns: usize) -> bool {
    let mut remaining = 128 * 1024;
    (1..=64).contains(&columns)
        && (1..=257).contains(&rows.len())
        && rows.len() * columns <= 512
        && rows.iter().all(|row| {
            row.len() == columns
                && row.iter().all(|cell| {
                    if cell.len() > 8192 || cell.len() > remaining || cell.contains(['\n', '\r']) {
                        return false;
                    }
                    remaining -= cell.len();
                    true
                })
        })
}

// Kit's Markdown table restricts a drag to its anchor cell. Register each
// fragment separately with the window selection layer, in reading order.
pub(super) fn render(
    key: &str,
    rows: &[Vec<String>],
    align: &[Option<Align>],
    user: bool,
    theme: Theme,
    window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    if !bounded(rows, align.len()) {
        return None;
    }
    let columns = align.len();
    let size = theme.prose_size * 0.94;
    let mut widths = vec![px(24.); columns];
    let mut style = window.text_style();
    for (i, row) in rows.iter().enumerate() {
        style.font_weight = if i == 0 {
            FontWeight::SEMIBOLD
        } else {
            FontWeight::NORMAL
        };
        for (width, cell) in widths.iter_mut().zip(row) {
            let run = style.to_run(cell.len());
            let line = window
                .text_system()
                .shape_line(cell.clone().into(), size, &[run], None);
            *width = (*width).max(line.width.ceil() + px(24.));
        }
    }
    let total = widths.iter().copied().fold(px(0.), |sum, w| sum + w);
    let head = if user {
        theme.raised
    } else if rgb(theme.canvas).r < 0.5 {
        0x080b11
    } else {
        0xebeef0
    };
    let mut table = div()
        .id("markdown-table")
        .test_support()
        .role(Role::Table)
        .flex()
        .flex_col()
        .flex_shrink_0()
        .border_1()
        .border_color(theme.border)
        .rounded(px(8.))
        .text_size(size)
        .line_height(px(21.));
    for (i, row) in rows.iter().enumerate() {
        let mut strip = div()
            .id(("row", i))
            .role(Role::Row)
            .flex()
            .flex_shrink_0()
            .w(total)
            .when(i == 0, |s| {
                s.bg(rgb(head)).font_weight(FontWeight::SEMIBOLD)
            })
            .when(i > 0, |s| s.border_t_1().border_color(theme.border));
        for (j, cell) in row.iter().enumerate() {
            let body = div()
                .id(("cell", j))
                .role(if i == 0 {
                    Role::ColumnHeader
                } else {
                    Role::Cell
                })
                .w(widths[j])
                .flex_shrink_0()
                .flex()
                .items_center()
                .when(align[j] == Some(Align::Center), |s| s.justify_center())
                .when(align[j] == Some(Align::Right), |s| s.justify_end())
                .whitespace_nowrap()
                .py(px(6.))
                .px(px(12.));
            // Plain SelectableText uses explicit ordering, while TextView
            // uses paint order. Mixing them scrambles the copied cells.
            let view = super::markdown_view(&format!("{key}:{i}:{j}"), cell, user, theme, 0.)
                .text_size(size);
            strip = strip.child(body.child(view));
        }
        table = if i == 0 {
            table.child(strip.test_support())
        } else {
            table.child(strip)
        };
    }
    Some(
        crate::scroll::horizontal(key, table, window, cx)
            .w(total + px(2.))
            .into_any_element(),
    )
}

#[cfg(test)]
mod tests {
    use super::bounded;

    #[test]
    fn preflight_bounds_individual_cells_shape_and_total_bytes() {
        assert!(bounded(&[vec!["λ".into(), "🙂".into()]], 2));
        assert!(!bounded(&[vec![String::new()]], 2));
        assert!(!bounded(&[vec!["x".repeat(8193)]], 1));
        assert!(!bounded(&[vec!["λ".repeat(4096); 17]], 17));
        assert!(!bounded(&vec![vec![String::new(); 8]; 65], 8));
    }
}
