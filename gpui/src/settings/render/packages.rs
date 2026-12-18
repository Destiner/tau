use gpui_kit::{
    Div, FontWeight, SharedString,
    base::{Button, SelectableText},
    div,
    prelude::*,
    px, rgb, rgba,
};

use super::{Panel, row};
use crate::{
    settings::snapshot::Package,
    theme::{self, Theme},
};

fn path(label: &'static str, value: &str, index: usize, theme: Theme) -> Div {
    div()
        .flex()
        .gap(px(12.))
        .min_w_0()
        .child(div().w(px(54.)).text_color(rgb(theme.muted)).child(label))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .font_family(theme::MONO)
                .whitespace_normal()
                .child(
                    SelectableText::new((label, index), value.to_owned())
                        .selection_color(rgba(theme.selection).into()),
                ),
        )
}

impl Panel<'_, '_> {
    fn disclosure(&mut self, item: &Package, index: usize, expanded: bool) -> Button {
        let theme = self.theme;
        let key = item.key.clone();
        let token = self.state.token.clone();
        let focus = self.stop(&format!("disclosure:{key}"), Some(index), false);
        let glyph: &[u8] = if expanded {
            include_bytes!("../../../assets/product-icons/chevron-down.svg")
        } else {
            include_bytes!("../../../assets/product-icons/chevron-right.svg")
        };
        Button::new(SharedString::from(format!("settings-package-{index}")))
            .accessibility_label(format!("{} from {}", item.name, item.summary))
            .aria_expanded(expanded)
            .disabled(self.state.confirmation.is_some())
            .track_focus(&focus)
            .flex_1()
            .min_w_0()
            .gap(px(12.))
            .min_h(px(if self.compact { 31. } else { 26. }))
            .line_height(px(15.))
            .justify_start()
            .focus_visible(move |s| s.shadow(vec![theme.focus_ring()]))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .when(self.compact, |d| d.flex_col().gap(px(1.)))
                    .when(!self.compact, |d| {
                        d.items_baseline().justify_between().gap(px(12.))
                    })
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .font_weight(FontWeight::MEDIUM)
                            .child(item.name.clone()),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(px(10.))
                            .text_color(rgb(theme.muted))
                            .child(item.summary.clone()),
                    ),
            )
            .child(
                div()
                    .size(px(12.))
                    .flex_shrink_0()
                    .opacity(0.)
                    .group_hover("package-header", |s| s.opacity(1.))
                    .child(theme::icon(glyph, 12., theme.muted)),
            )
            .on_click(self.cx.listener(move |this, _, _, cx| {
                let state = &this.view.settings;
                if !this.settings_open()
                    || state.token != token
                    || state.page != "packages"
                    || state.confirmation.is_some()
                    || !state.packages.iter().any(|p| p.key == key)
                {
                    return;
                }
                let expanded = &mut this.settings_ui.expanded;
                if !expanded.remove(&key) {
                    expanded.insert(key.clone());
                }
                cx.notify();
            }))
    }

    fn details(&mut self, item: &Package, index: usize) -> Div {
        let theme = self.theme;
        let mut details = div()
            .flex()
            .flex_col()
            .px(px(10.))
            .py(px(8.))
            .gap(px(4.))
            .min_w_0()
            .line_height(px(14.))
            .text_size(px(10.))
            .child(path("Source", &item.source, index, theme));
        if let Some(extension) = &item.extension {
            details = details
                .pl(px(36.))
                .child(path("Extension", &extension.name, index, theme));
        }
        if item.standalone {
            return details;
        }
        let mut actions = div()
            .flex()
            .flex_wrap()
            .items_center()
            .justify_end()
            .gap(px(8.));
        if item.count > 1 {
            actions = actions.child(
                div()
                    .mr_auto()
                    .text_color(rgb(theme.muted))
                    .child(format!("Shared by {} extensions", item.count)),
            );
        }
        if item.updatable {
            actions = actions.child(
                self.control(
                    &format!("package-update-{index}"),
                    "Update Source",
                    self.action("package-update")
                        .item(&item.id)
                        .value(&item.key),
                    item.disabled,
                    false,
                    Some(index),
                ),
            );
        }
        details.child(
            actions.child(
                self.control(
                    &format!("package-remove-{index}"),
                    "Remove Source",
                    self.action("package-remove")
                        .item(&item.id)
                        .value(&item.key),
                    item.disabled,
                    false,
                    Some(index),
                ),
            ),
        )
    }

    pub(super) fn packages(&mut self, mut list: Div) -> Div {
        let theme = self.theme;
        for (index, item) in self.state.packages.iter().enumerate() {
            let expanded = self.app.settings_ui.expanded.contains(&item.key);
            let mut header = row()
                .group("package-header")
                .hover(move |s| s.bg(rgba(theme.hover)));
            if let Some(extension) = &item.extension {
                header = header.child(
                    self.toggle(
                        &format!("extension-{index}"),
                        &format!("Enable {} from {}", item.name, item.summary),
                        self.action("extension-toggle")
                            .item(&item.id)
                            .value(&extension.id)
                            .toggle(!extension.enabled),
                        item.disabled,
                        extension.enabled,
                        index,
                    )
                    .w(px(14.))
                    .flex_shrink_0(),
                );
            }
            let mut group = div()
                .flex()
                .flex_col()
                .flex_shrink_0()
                .child(header.child(self.disclosure(item, index, expanded)));
            if expanded {
                group = group.child(self.details(item, index));
            }
            if item.feedback {
                group = group.children(self.operation(&format!("package:{}", item.id), index));
            }
            list = list.child(group);
        }
        list
    }
}
