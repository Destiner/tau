use gpui_kit::{Div, Focusable, base::InputBase, div, prelude::*, px, rgb};

use super::{Panel, Stop, message};
use crate::settings::snapshot::ProviderForm;

impl Panel<'_, '_> {
    pub(super) fn provider_form(&mut self, form: &ProviderForm, index: usize) -> Div {
        let action = |verb| {
            self.state
                .action(&self.app.view.target, verb)
                .item(&form.provider)
                .form_token(&form.token)
        };
        let cancel = action("provider-cancel");
        let submit = action("provider-submit");
        let browser = action("provider-browser");
        let theme = self.theme;
        let disabled = form.busy || self.state.confirmation.is_some();
        let mut detail = div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .px(px(10.))
            .pt(px(4.))
            .pb(px(12.))
            .gap(px(8.))
            .child(div().whitespace_normal().child(form.label.clone()));
        let mut actions = div().flex().items_center().flex_wrap().gap(px(8.));
        if form.browser {
            actions = actions.child(self.control(
                "provider-browser",
                "Open Browser",
                browser,
                disabled,
                false,
                Some(index),
            ));
        }
        if form.input() {
            let ui = &mut self.app.settings_ui;
            if let Some(input) = &ui.provider_input {
                let focus = input.field.read(self.cx).focus_handle(self.cx);
                let ready = input.ready(self.cx);
                let focused = focus.is_focused(self.window);
                ui.stops.push(Stop {
                    id: "provider-input".into(),
                    focus,
                    row: Some(index),
                });
                // No text menu: it retains the selected field's plain value.
                detail = detail.child(
                    InputBase::new("settings-provider-input")
                        .h(px(28.))
                        .w_full()
                        .px(px(8.))
                        .rounded(px(4.))
                        .border_1()
                        .border_color(theme.border)
                        .when(focused, |f| f.border_color(rgb(theme.accent)))
                        .bg(rgb(theme.canvas))
                        .semantic_owner(input.field.entity_id())
                        .child(input.field.clone()),
                );
                actions = actions.child(self.control(
                    "provider-submit",
                    if form.kind == "key" {
                        "Save"
                    } else {
                        "Continue"
                    },
                    submit,
                    disabled || !ready,
                    true,
                    Some(index),
                ));
            }
        } else {
            for (i, label) in form.options.iter().enumerate() {
                actions = actions.child(self.control(
                    &format!("provider-option-{i}"),
                    label,
                    submit.clone().value(&i.to_string()),
                    disabled,
                    false,
                    Some(index),
                ));
            }
        }
        if !form.error.is_empty() {
            detail = detail.child(message("settings-provider-error", &form.error, true, theme));
        }
        detail.child(actions.child(self.control(
            "provider-cancel",
            "Cancel",
            cancel,
            disabled,
            false,
            Some(index),
        )))
    }
}
