use gpui_kit::{
    AnyElement, Div, FontWeight, Role, SharedString, TestSupportExt, div, prelude::*, px, rgb,
};

use super::Panel;
use crate::{settings::snapshot::Confirmation, theme};

impl Panel<'_, '_> {
    fn confirmation_actions(&mut self, choice: &Confirmation, row: Option<usize>) -> Div {
        let (accept, cancel, primary) = match choice.kind.as_str() {
            "package-update" => ("Update", "Cancel", true),
            "package-remove" => ("Remove", "Cancel", true),
            _ => ("Yes", "No", false),
        };
        div()
            .flex()
            .flex_shrink_0()
            .gap(px(8.))
            .child(self.control(
                "confirm",
                accept,
                self.action("confirm").value(&choice.token),
                false,
                primary,
                row,
            ))
            .child(self.control("cancel", cancel, self.action("cancel"), false, false, row))
    }

    pub(super) fn close_confirmation(&mut self) -> Option<AnyElement> {
        let choice = self
            .state
            .confirmation
            .as_ref()
            .filter(|c| c.kind == "close")?;
        Some(
            div()
                .id("settings-close-confirmation")
                .test_support()
                .role(Role::Alert)
                .aria_label(choice.label.clone())
                .flex()
                .flex_shrink_0()
                .items_center()
                .px(px(16.))
                .py(px(8.))
                .gap(px(8.))
                .child(div().min_w_0().child(choice.label.clone()))
                .child(self.confirmation_actions(choice, None))
                .into_any_element(),
        )
    }

    pub(super) fn account_confirmation(
        &mut self,
        kind: &str,
        id: &str,
        index: usize,
    ) -> Option<AnyElement> {
        let choice = self
            .state
            .confirmation
            .as_ref()
            .filter(|c| c.kind == kind && c.id == id)?;
        let provider = kind == "provider-logout";
        Some(
            div()
                .id("settings-account-confirmation")
                .test_support()
                .role(Role::Group)
                .aria_label(if provider {
                    "Confirm Removal"
                } else {
                    "Confirm Sign Out"
                })
                .flex()
                .flex_col()
                .flex_shrink_0()
                .px(px(10.))
                .when(provider, |d| d.pt(px(4.)).pb(px(16.)).gap(px(10.)))
                .when(!provider, |d| d.pt(px(12.)).gap(px(8.)))
                .child(choice.label.clone())
                .child(self.confirmation_actions(choice, Some(index)))
                .into_any_element(),
        )
    }

    pub(super) fn source_confirmation(&mut self) -> Option<AnyElement> {
        let choice = self
            .state
            .confirmation
            .as_ref()
            .filter(|c| !c.sources.is_empty())?;
        let theme = self.theme;
        // Keep both the warning and the decisions visible during a large Update All.
        let mut sources = div()
            .id("settings-confirmation-sources")
            .flex()
            .flex_col()
            .min_w_0()
            .max_h((self.window.viewport_size().height - px(360.)).clamp(px(48.), px(220.)))
            .overflow_y_scroll()
            .gap(px(8.));
        for (i, item) in choice.sources.iter().enumerate() {
            sources = sources.child(
                div()
                    .flex()
                    .flex_col()
                    .min_w_0()
                    .flex_shrink_0()
                    .child(
                        div()
                            .id(SharedString::from(format!("settings-source-{i}")))
                            .test_support()
                            .role(Role::Label)
                            .aria_label(item.source.clone())
                            .font_family(theme::MONO)
                            .child(item.source.clone()),
                    )
                    .when(!item.extensions.is_empty(), |d| {
                        let names = item.extensions.join(", ");
                        d.child(
                            div()
                                .id(SharedString::from(format!(
                                    "settings-source-extensions-{i}"
                                )))
                                .test_support()
                                .role(Role::Label)
                                .aria_label(names.clone())
                                .text_size(px(10.))
                                .text_color(rgb(theme.muted))
                                .child(names),
                        )
                    }),
            );
        }
        Some(
            div()
                .id("settings-source-confirmation")
                .test_support()
                .role(Role::Group)
                .aria_label(if choice.kind == "package-remove" {
                    "Confirm Removal"
                } else {
                    "Confirm Update"
                })
                .flex()
                .flex_col()
                .flex_shrink_0()
                .min_w_0()
                .p(px(12.))
                .gap(px(8.))
                .border_1()
                .border_color(theme.border)
                .rounded(px(6.))
                .bg(rgb(theme.panel))
                .child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .child(choice.label.clone()),
                )
                .child(sources)
                .child(
                    div()
                        .id("settings-source-warning")
                        .test_support()
                        .role(Role::Label)
                        .aria_label(choice.warning.clone())
                        .child(choice.warning.clone()),
                )
                .child(self.confirmation_actions(choice, None))
                .into_any_element(),
        )
    }
}
