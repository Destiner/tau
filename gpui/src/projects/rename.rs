use gpui_kit::{
    Context, Focusable, FontWeight, IntoElement, MouseButton, Role, TestSupportExt, Window,
    base::FocusTrapElement, base::InputBase, div, prelude::*, px, rgb,
};

use super::{ProjectRename, Tau, Theme};
use crate::{
    theme::{Size, Tone},
    tooltip::Hint,
};

impl Tau {
    pub(super) fn rename_panel(
        &self,
        form: &ProjectRename,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let invalid = !form.error.is_empty() && !form.unconfirmed;
        let focused = self
            .projects_ui
            .input
            .read(cx)
            .focus_handle(cx)
            .is_focused(window);
        let field_color = if invalid { theme.danger } else { theme.accent };
        let field_ring = gpui_kit::BoxShadow::new(
            px(0.),
            px(0.),
            rgb(field_color)
                .opacity(if invalid { 0.20 } else { 0.22 })
                .into(),
        )
        .spread_radius(px(2.));
        let cancel_label = if form.unconfirmed { "Close" } else { "Cancel" };
        let submit_label = form.submit_label();
        let cancel = self.hints.attach(
            theme.action(
                "project-rename-cancel",
                cancel_label,
                Tone::Secondary,
                Size::Sm,
                !form.can_close(),
            ),
            "project-rename-cancel",
            self.projects_ui.cancel.clone(),
            Hint::new(cancel_label),
            window,
            cx,
        );
        let submit = self.hints.attach(
            theme.action(
                "project-rename-submit",
                submit_label,
                Tone::Primary,
                Size::Sm,
                form.saving,
            ),
            "project-rename-submit",
            self.projects_ui.submit.clone(),
            Hint::new(submit_label),
            window,
            cx,
        );

        div()
            .id("projects-dialog")
            .test_support()
            .role(Role::Dialog)
            .aria_label("Rename Project")
            .focus_trap("projects-dialog", &self.projects_ui.modal)
            .tab_stop(false)
            .w_full()
            .max_w(px(360.))
            .max_h_full()
            .min_h_0()
            .overflow_hidden()
            .rounded(px(8.))
            .bg(rgb(theme.raised))
            .text_color(rgb(theme.text))
            .text_size(px(11.))
            .line_height(px(15.95))
            .border_1()
            .border_color(theme.border)
            .shadow(vec![theme.strong_shadow()])
            .flex()
            .flex_col()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                div()
                    .id("project-rename-scroll")
                    .test_support()
                    .min_h_0()
                    .w_full()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_shrink_0()
                            .p(px(16.))
                            .gap(px(8.))
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .line_height(px(15.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .child("Rename Project"),
                            )
                            .when(!form.location.is_empty(), |head| {
                                head.child(
                                    div()
                                        .w_full()
                                        .min_w_0()
                                        .whitespace_normal()
                                        .text_color(rgb(theme.muted))
                                        .child(form.location.clone()),
                                )
                            }),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_shrink_0()
                            .px(px(16.))
                            .pb(px(16.))
                            .gap(px(8.))
                            .child(
                                div()
                                    .line_height(px(14.))
                                    .text_color(rgb(theme.muted))
                                    .child("Display Name"),
                            )
                            .child(
                                crate::menu::text_menu(
                                    InputBase::new("project-rename-name"),
                                    &self.projects_ui.input,
                                    cx,
                                )
                                .semantic_owner(self.projects_ui.input.entity_id())
                                .disabled(form.saving)
                                .w_full()
                                .min_w_0()
                                .h(px(28.))
                                .flex_shrink_0()
                                .border_1()
                                .border_color(if invalid {
                                    rgb(theme.danger)
                                } else {
                                    theme.border
                                })
                                .bg(rgb(theme.canvas))
                                .when(!form.saving && !focused, |field| {
                                    field.hover(move |s| {
                                        if invalid {
                                            s.bg(rgb(theme.danger)
                                                .blend(rgb(theme.canvas).opacity(0.95)))
                                        } else {
                                            s.border_color(
                                                theme.border.blend(rgb(theme.muted).opacity(0.45)),
                                            )
                                        }
                                    })
                                })
                                .when(focused, |field| {
                                    field
                                        .border_color(rgb(field_color))
                                        .shadow(vec![field_ring])
                                })
                                .px(px(8.))
                                .flex()
                                .items_center()
                                .rounded(px(4.))
                                .when(form.saving, |field| field.opacity(0.45))
                                .child(self.projects_ui.input.clone()),
                            )
                            .child(
                                div()
                                    .id("project-rename-error")
                                    .test_support()
                                    .when(!form.error.is_empty(), |feedback| {
                                        feedback.role(Role::Alert)
                                    })
                                    // Reserve three UI lines, including when no feedback is shown.
                                    .min_h(px(47.85))
                                    .w_full()
                                    .min_w_0()
                                    .whitespace_normal()
                                    .text_color(rgb(if invalid {
                                        theme.danger
                                    } else {
                                        theme.muted
                                    }))
                                    .child(form.error.clone()),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .justify_end()
                    .px(px(16.))
                    .pb(px(16.))
                    .gap(px(8.))
                    .child(cancel.on_click(
                        cx.listener(|this, _, _, cx| this.projects_operation("close", cx)),
                    ))
                    .child(submit.on_click(
                        cx.listener(|this, _, _, cx| this.projects_operation("submit", cx)),
                    )),
            )
    }
}
