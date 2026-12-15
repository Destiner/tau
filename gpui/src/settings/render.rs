use gpui_kit::{
    AnyElement, Context, Div, Focusable, FontWeight, MouseButton, Role, SharedString,
    TestSupportExt, Window,
    base::{Button, FocusTrapElement, InputBase},
    div,
    prelude::*,
    px, rgb, rgba,
};

use super::{PAGES, SettingsAction, Stop, TABS};
use crate::{
    Tau,
    theme::{CROSS, Size, Theme, Tone},
    tooltip::Hint,
};

fn identity(name: &str, detail: &str, theme: Theme) -> Div {
    div()
        .flex()
        .items_center()
        .min_w_0()
        .flex_1()
        .gap(px(10.))
        .child(
            div()
                .truncate()
                .font_weight(FontWeight::MEDIUM)
                .child(name.to_owned()),
        )
        .child(
            div()
                .truncate()
                .text_size(px(10.))
                .text_color(rgb(theme.muted))
                .child(detail.to_owned()),
        )
}

fn row() -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(8.))
        .w_full()
        .min_w_0()
        .flex_shrink_0()
        .py(px(3.))
}

fn message(id: &str, text: &str, error: bool, theme: Theme) -> AnyElement {
    div()
        .id(SharedString::from(id.to_owned()))
        .test_support()
        .role(if error { Role::Alert } else { Role::Status })
        .aria_label(text.to_owned())
        .whitespace_normal()
        .text_color(rgb(if error { theme.danger } else { theme.muted }))
        .child(text.to_owned())
        .into_any_element()
}

impl Tau {
    #[allow(clippy::too_many_arguments)]
    fn settings_control(
        &mut self,
        id: &str,
        label: &str,
        action: SettingsAction,
        disabled: bool,
        selected: bool,
        row: Option<usize>,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Button {
        let focus = self.settings_ui.handle(id, cx);
        let disabled = disabled || self.settings_ui.sent > self.view.ack;
        let tab = matches!(id, "models-shortlist" | "models-available");
        if !disabled && (!tab || selected) {
            self.settings_ui.stops.push(Stop {
                id: id.to_owned(),
                focus: focus.clone(),
                row,
            });
        }
        let selector = format!("settings-{id}");
        let page = id.starts_with("page-");
        let icon: Option<&[u8]> = match action.verb {
            "close" | "model-toggle" => Some(CROSS),
            "model-up" => Some(include_bytes!("../../assets/product-icons/chevron-up.svg")),
            "model-down" => Some(include_bytes!(
                "../../assets/product-icons/chevron-down.svg"
            )),
            _ => None,
        };
        let key = SharedString::from(selector.clone());
        let button = if let Some(glyph) = icon {
            let button = theme
                .button(key, label.to_owned())
                .disabled(disabled)
                .size(px(if id == "close" { 18. } else { 22. }))
                .when(disabled, |button| button.opacity(0.45))
                .child(theme.control_icon(
                    glyph,
                    if id == "close" { 16. } else { 12. },
                    theme.muted,
                ));
            self.hints
                .attach(button, &selector, focus, Hint::new(label), window, cx)
        } else {
            theme
                .action(
                    key,
                    label,
                    if page || tab {
                        Tone::Ghost
                    } else if selected {
                        Tone::Primary
                    } else {
                        Tone::Secondary
                    },
                    Size::Sm,
                    disabled,
                )
                .role(if tab { Role::Tab } else { Role::Button })
                .when(page || tab, |button| {
                    button
                        .aria_selected(selected)
                        .when(selected, |button| {
                            button.bg(rgba(theme.hover)).text_color(rgb(theme.text))
                        })
                        .when(page, |button| button.justify_start())
                        .when(tab, |button| {
                            button.h(px(28.)).rounded(px(0.)).when(selected, |button| {
                                button
                                    .border_b_2()
                                    .border_color(rgb(theme.accent))
                                    .border_t_0()
                                    .border_x_0()
                            })
                        })
                })
                .selected(selected)
                .tab_stop(!tab || selected)
                .track_focus(&focus)
        };
        button.on_click(cx.listener(move |this, _, window, cx| {
            this.settings_send(action.clone(), window, cx);
        }))
    }

    fn settings_operation(
        &mut self,
        key: &str,
        index: usize,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let state = &self.view.settings;
        let operation = state.operations.get(key).cloned().unwrap_or_default();
        let action = state.action(&self.view.target, "refresh");
        let mut result = div().flex().flex_col().gap(px(6.)).min_w_0();
        if operation.pending {
            result = result.child(message(
                &format!("settings-operation-{index}"),
                "Updating…",
                false,
                theme,
            ));
        }
        if !operation.error.is_empty() || operation.uncertain {
            let text = if operation.error.is_empty() {
                "The saved state could not be confirmed. Check State before editing."
            } else {
                &operation.error
            };
            result = result
                .child(message(
                    &format!("settings-operation-error-{index}"),
                    text,
                    true,
                    theme,
                ))
                .child(self.settings_control(
                    &format!("check-{index}"),
                    "Check State",
                    action,
                    operation.pending,
                    false,
                    Some(index),
                    theme,
                    window,
                    cx,
                ));
        }
        result
    }

    pub fn settings_overlay(
        &mut self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.settings_open() || self.quit_open() || self.feedback_modal_open() {
            return None;
        }
        self.settings_ui.stops.clear();
        let state = self.view.settings.clone();
        let target = self.view.target.clone();
        let action = |verb| state.action(&target, verb);
        if let Some(choice) = &state.confirmation {
            let cancel = self.settings_control(
                "cancel",
                "No",
                action("cancel"),
                false,
                false,
                None,
                theme,
                window,
                cx,
            );
            let confirm = self.settings_control(
                "confirm",
                "Yes",
                action("confirm").value(&choice.token),
                false,
                true,
                None,
                theme,
                window,
                cx,
            );
            return Some(
                theme
                    .modal(window)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(
                        div()
                            .id("settings-dialog")
                            .test_support()
                            .role(Role::Dialog)
                            .aria_label("Confirm Settings Change")
                            .focus_trap("settings-confirmation", &self.settings_ui.modal)
                            .tab_stop(false)
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .w_full()
                            .max_w(px(440.))
                            .max_h_full()
                            .overflow_hidden()
                            .p(px(20.))
                            .rounded(px(8.))
                            .bg(rgb(theme.raised))
                            .border_1()
                            .border_color(theme.border)
                            .shadow(vec![theme.strong_shadow()])
                            .text_color(rgb(theme.text))
                            .text_size(px(12.))
                            .line_height(px(18.))
                            .flex()
                            .flex_col()
                            .gap(px(16.))
                            .child(message(
                                "settings-confirmation-text",
                                &choice.label,
                                false,
                                theme,
                            ))
                            .child(
                                div()
                                    .flex()
                                    .justify_end()
                                    .gap(px(8.))
                                    .child(cancel)
                                    .child(confirm),
                            ),
                    )
                    .into_any_element(),
            );
        }
        let close = self.settings_control(
            "close",
            "Close",
            action("close"),
            false,
            false,
            None,
            theme,
            window,
            cx,
        );
        let compact = window.viewport_size().width <= px(660.);
        let mut nav = div()
            .id("settings-navigation")
            .test_support()
            .role(Role::Navigation)
            .aria_label("Settings")
            .flex()
            .gap(px(4.))
            .flex_shrink_0()
            .px(px(10.))
            .py(px(16.))
            .when(compact, |nav| {
                nav.border_b_1().h(px(55.)).overflow_x_scroll()
            })
            .when(!compact, |nav| nav.flex_col().border_r_1().w(px(156.)))
            .border_color(theme.border);
        for (page, title) in PAGES {
            let mut change = action("page");
            change.page = page.to_owned();
            nav = nav.child(self.settings_control(
                &format!("page-{page}"),
                title,
                change,
                false,
                state.page == page,
                None,
                theme,
                window,
                cx,
            ));
        }
        let refresh =
            (!state.error.is_empty() || !state.capability_error().is_empty()).then(|| {
                self.settings_control(
                    "refresh",
                    "Check State",
                    action("refresh"),
                    state.pending || state.loading,
                    false,
                    None,
                    theme,
                    window,
                    cx,
                )
            });
        let mut tools = div().flex().flex_col().flex_shrink_0().gap(px(12.));
        if !state.error.is_empty() {
            tools = tools.child(message("settings-error", &state.error, true, theme));
        }
        if !state.capability_error().is_empty() {
            tools = tools.child(message(
                "settings-capability-error",
                state.capability_error(),
                true,
                theme,
            ));
        }
        if state.loading {
            tools = tools.child(message(
                "settings-loading",
                "Loading settings…",
                false,
                theme,
            ));
        } else if state.pending {
            tools = tools.child(message(
                "settings-pending",
                "Updating settings…",
                false,
                theme,
            ));
        }
        if state.page == "models" {
            let mut tabs = div()
                .id("settings-model-tabs")
                .role(Role::TabList)
                .aria_label("Models")
                .flex()
                .gap(px(2.));
            for (tab, label) in TABS {
                tabs = tabs.child(self.settings_control(
                    &format!("models-{tab}"),
                    label,
                    action("models-tab").value(tab),
                    false,
                    state.models_tab == tab,
                    None,
                    theme,
                    window,
                    cx,
                ));
            }
            if state.opaque {
                tools = tools.child(message("settings-preserved-rules",
                    "This scope includes patterns, thinking settings, or unavailable models. It is preserved until you replace it.", false, theme));
            }
            let mut line = div().flex().items_center().justify_between().child(tabs);
            let mut scope = div().flex().items_center().gap(px(8.));
            if state.opaque || (!state.shortlist.is_empty() && state.models_tab == "shortlist") {
                scope = scope.child(self.settings_control(
                    "models-reset",
                    "Reset Model Scope",
                    action("models-reset"),
                    state.pending
                        || state.loading
                        || !state.error.is_empty()
                        || !state.capability_error().is_empty(),
                    false,
                    None,
                    theme,
                    window,
                    cx,
                ));
            }
            if state.dirty {
                scope = scope.child(self.settings_control(
                    "models-save",
                    "Save Changes",
                    action("models-save"),
                    !state.can_save,
                    true,
                    None,
                    theme,
                    window,
                    cx,
                ));
            }
            line = line.child(scope);
            tools = tools.child(line);
        }
        let available = state.page == "models" && state.models_tab == "available";
        let show_search = state.page == "packages" || available;
        if show_search {
            let focus = self.settings_ui.input.read(cx).focus_handle(cx);
            self.settings_ui.stops.push(Stop {
                id: "search".into(),
                focus,
                row: None,
            });
            tools = tools.child(
                crate::menu::text_menu(
                    InputBase::new("settings-search"),
                    &self.settings_ui.input,
                    cx,
                )
                .semantic_owner(self.settings_ui.input.entity_id())
                .w_full()
                .h(px(28.))
                .flex_shrink_0()
                .px(px(8.))
                .rounded(px(4.))
                .border_1()
                .border_color(theme.border)
                .bg(rgb(theme.canvas))
                .child(self.settings_ui.input.clone()),
            );
        }
        let mut list = div()
            .id("settings-list")
            .test_support()
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .track_scroll(&self.settings_ui.scroll)
            .flex()
            .flex_col();
        match state.page.as_str() {
            "models" => {
                let models = &state.shortlist;
                if !available && models.is_empty() && !state.loading {
                    list = list.child(message(
                        "settings-empty",
                        "All available models.",
                        false,
                        theme,
                    ));
                }
                for (index, model) in models.iter().enumerate().filter(|_| !available) {
                    let toggle = self.settings_control(
                        &format!("model-{index}"),
                        &format!("Remove {} · {}", model.name, model.provider),
                        action("model-toggle").item(&model.id),
                        state.models_locked || state.pending,
                        false,
                        Some(index),
                        theme,
                        window,
                        cx,
                    );
                    let up = self.settings_control(
                        &format!("model-up-{index}"),
                        &format!("Move {} · {} up", model.name, model.provider),
                        action("model-up").item(&model.id),
                        !model.can_move_up || state.pending,
                        false,
                        Some(index),
                        theme,
                        window,
                        cx,
                    );
                    let down = self.settings_control(
                        &format!("model-down-{index}"),
                        &format!("Move {} · {} down", model.name, model.provider),
                        action("model-down").item(&model.id),
                        !model.can_move_down || state.pending,
                        false,
                        Some(index),
                        theme,
                        window,
                        cx,
                    );
                    let item = row()
                        .child(identity(&model.name, &model.provider, theme))
                        .child(up)
                        .child(down)
                        .child(toggle);
                    list = list.child(item);
                }
                if state
                    .operations
                    .get("models")
                    .is_some_and(|op| op.pending || op.uncertain || !op.error.is_empty())
                {
                    tools = tools.child(self.settings_operation(
                        "models",
                        models.len(),
                        theme,
                        window,
                        cx,
                    ));
                }
            }
            "mcps" => {
                if state.servers.is_empty() && !state.loading {
                    list = list.child(message("settings-empty", "No MCP servers.", false, theme));
                }
                for (index, server) in state.servers.iter().enumerate() {
                    let toggle = self.settings_control(
                        &format!("mcp-{index}"),
                        if server.enabled { "Disable" } else { "Enable" },
                        action("mcp-toggle")
                            .item(&server.id)
                            .toggle(!server.enabled),
                        !server.can_toggle,
                        false,
                        Some(index),
                        theme,
                        window,
                        cx,
                    );
                    let mut item = row()
                        .child(identity(
                            &server.name,
                            &format!(
                                "{} · {} · {}",
                                server.transport,
                                server.status,
                                if server.enabled {
                                    "Enabled"
                                } else {
                                    "Disabled"
                                }
                            ),
                            theme,
                        ))
                        .child(toggle);
                    if server.can_login || server.can_logout {
                        item = item.child(
                            self.settings_control(
                                &format!("mcp-auth-{index}"),
                                if server.can_logout {
                                    "Sign Out"
                                } else {
                                    "Sign In"
                                },
                                action(if server.can_logout {
                                    "mcp-logout"
                                } else {
                                    "mcp-login"
                                })
                                .item(&server.id),
                                false,
                                false,
                                Some(index),
                                theme,
                                window,
                                cx,
                            ),
                        );
                    }
                    list = list.child(div().flex().flex_col().child(item).child(
                        self.settings_operation(
                            &format!("mcp:{}", server.id),
                            index,
                            theme,
                            window,
                            cx,
                        ),
                    ));
                }
            }
            "packages" => {
                if state.packages.is_empty() && !state.loading {
                    list = list.child(message("settings-empty", "No packages.", false, theme));
                }
                for (index, package) in state.packages.iter().enumerate() {
                    let mut item = row().child(identity(
                        &package.name,
                        &format!(
                            "{}{}",
                            package.version,
                            if package.pinned { " · Pinned" } else { "" }
                        ),
                        theme,
                    ));
                    item = item.child(self.settings_control(
                        &format!("package-{index}"),
                        "Update",
                        action("package-update").item(&package.id),
                        !package.can_update,
                        false,
                        Some(index),
                        theme,
                        window,
                        cx,
                    ));
                    item = item.child(self.settings_control(
                        &format!("package-remove-{index}"),
                        "Remove",
                        action("package-remove").item(&package.id),
                        !package.can_remove,
                        false,
                        Some(index),
                        theme,
                        window,
                        cx,
                    ));
                    let mut group = div().flex().flex_col().child(item);
                    for (offset, extension) in package.extensions.iter().enumerate() {
                        group = group.child(
                            row()
                                .pl(px(12.))
                                .child(identity(
                                    &extension.name,
                                    if extension.enabled {
                                        "Enabled"
                                    } else {
                                        "Disabled"
                                    },
                                    theme,
                                ))
                                .child(
                                    self.settings_control(
                                        &format!("extension-{index}-{offset}"),
                                        if extension.enabled {
                                            "Disable"
                                        } else {
                                            "Enable"
                                        },
                                        action("extension-toggle")
                                            .item(&package.id)
                                            .value(&extension.id)
                                            .toggle(!extension.enabled),
                                        !extension.can_toggle,
                                        false,
                                        Some(index),
                                        theme,
                                        window,
                                        cx,
                                    ),
                                ),
                        );
                    }
                    list = list.child(group.child(self.settings_operation(
                        &format!("package:{}", package.id),
                        index,
                        theme,
                        window,
                        cx,
                    )));
                }
            }
            _ => {
                if state.providers.is_empty() && !state.loading {
                    list = list.child(message("settings-empty", "No providers.", false, theme));
                }
                for (index, provider) in state.providers.iter().enumerate() {
                    let status = match provider.status.as_str() {
                        "oauth" => "OAuth",
                        "apiKey" => "API key",
                        "external" => "External",
                        "none" => "Not connected",
                        _ => "Unknown",
                    };
                    let logout = provider.can_logout
                        || matches!(provider.status.as_str(), "oauth" | "apiKey");
                    let control = self.settings_control(
                        &format!("provider-{index}"),
                        if provider.status == "apiKey" {
                            "Remove"
                        } else if logout {
                            "Sign Out"
                        } else {
                            "Sign In"
                        },
                        action(if logout {
                            "provider-logout"
                        } else {
                            "provider-login"
                        })
                        .item(&provider.id),
                        !(provider.can_login || provider.can_logout),
                        false,
                        Some(index),
                        theme,
                        window,
                        cx,
                    );
                    list = list.child(
                        div()
                            .flex()
                            .flex_col()
                            .child(
                                row()
                                    .child(identity(&provider.name, status, theme))
                                    .child(control),
                            )
                            .child(self.settings_operation(
                                &format!("provider:{}", provider.id),
                                index,
                                theme,
                                window,
                                cx,
                            )),
                    );
                }
            }
        }
        let content = if available {
            self.settings_catalogue(theme, window, cx)
        } else {
            list.into_any_element()
        };
        // A successful save or removal can unmount the focused control.
        let ui = &self.settings_ui;
        if !self.quit_open()
            && !self.feedback_modal_open()
            && ui.handles.values().any(|handle| handle.is_focused(window))
            && !ui.stops.iter().any(|stop| stop.focus.is_focused(window))
            && let Some(stop) = ui
                .stops
                .iter()
                .find(|s| s.id == format!("page-{}", state.page))
        {
            stop.focus.focus(window, cx);
        }
        Some(
            theme
                .modal(window)
                .items_center()
                .px(px(16.))
                .py(px(24.))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(
                    div()
                        .id("settings-dialog")
                        .test_support()
                        .role(Role::Dialog)
                        .aria_label("Settings")
                        .focus_trap("settings-dialog", &self.settings_ui.modal)
                        .tab_stop(false)
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .w_full()
                        .max_w(px(820.))
                        .h(px(580.))
                        .max_h_full()
                        .min_h_0()
                        .rounded(px(8.))
                        .overflow_hidden()
                        .border_1()
                        .border_color(theme.border)
                        .bg(rgb(theme.canvas))
                        .text_color(rgb(theme.text))
                        .text_size(px(11.))
                        .line_height(px(16.))
                        .shadow(vec![theme.strong_shadow()])
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .flex_shrink_0()
                                .h(px(41.))
                                .px(px(16.))
                                .border_b_1()
                                .border_color(theme.border)
                                .child(
                                    div()
                                        .text_size(px(12.))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child("Settings"),
                                )
                                .child(close),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_1()
                                .min_h_0()
                                .when(compact, |div| div.flex_col())
                                .child(nav)
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .flex_1()
                                        .min_w_0()
                                        .min_h_0()
                                        .py(px(16.))
                                        .px(px(10.))
                                        .gap(px(12.))
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .justify_between()
                                                .h(px(16.))
                                                .flex_shrink_0()
                                                .child(
                                                    div()
                                                        .text_size(px(13.))
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .child(state.title()),
                                                )
                                                .children(refresh),
                                        )
                                        .when(
                                            show_search
                                                || state.page == "models"
                                                || state.pending
                                                || state.loading
                                                || !state.error.is_empty()
                                                || !state.capability_error().is_empty(),
                                            |body| body.child(tools),
                                        )
                                        .child(content),
                                ),
                        ),
                )
                .into_any_element(),
        )
    }
}
