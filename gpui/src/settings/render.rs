use gpui_kit::{
    AnyElement, ClickEvent, Context, Div, FocusHandle, Focusable, FontWeight, MouseButton, Role,
    SharedString, TestSupportExt, Window,
    accesskit::Toggled,
    base::{Button, FocusTrapElement, InputBase},
    div,
    prelude::*,
    px, rgb, rgba,
};

use super::{PAGES, SettingsAction, SettingsView, Stop, TABS, catalogue::checkbox};
use crate::{
    Tau,
    theme::{CROSS, Size, Theme, Tone},
    tooltip::Hint,
};

mod confirmation;
mod packages;
mod provider;

struct Panel<'a, 'cx> {
    app: &'a mut Tau,
    state: &'a SettingsView,
    window: &'a mut Window,
    cx: &'a mut Context<'cx, Tau>,
    theme: Theme,
    compact: bool,
}

fn identity(name: &str, detail: &str, theme: Theme, stacked: bool) -> Div {
    div()
        .flex()
        .min_w_0()
        .flex_1()
        .when(stacked, |d| d.flex_col().gap(px(1.)))
        .when(!stacked, |d| d.items_baseline().gap(px(10.)))
        .child(
            div()
                .min_w_0()
                .truncate()
                .font_weight(FontWeight::MEDIUM)
                .child(name.to_owned()),
        )
        .child(
            div()
                .truncate()
                .flex_shrink_0()
                .text_size(px(10.))
                .text_color(rgb(theme.muted))
                .child(detail.to_owned()),
        )
}

fn row() -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(12.))
        .min_h(px(30.))
        .px(px(10.))
        .rounded(px(4.))
        .w_full()
        .min_w_0()
        .flex_shrink_0()
        .py(px(2.))
}

fn message(id: &str, text: &str, error: bool, theme: Theme) -> AnyElement {
    div()
        .id(SharedString::from(id.to_owned()))
        .test_support()
        .role(if error { Role::Alert } else { Role::Status })
        .aria_label(text.to_owned())
        .min_w_0()
        .whitespace_normal()
        .text_color(rgb(if error { theme.danger } else { theme.muted }))
        .child(text.to_owned())
        .into_any_element()
}

impl Panel<'_, '_> {
    fn action(&self, verb: &'static str) -> SettingsAction {
        self.state.action(&self.app.view.target, verb)
    }

    fn awaiting_ack(&self) -> bool {
        self.app.settings_ui.sent > self.app.view.ack
    }

    // A filter, login or reorder can move a control to another visible row.
    fn stop(&mut self, key: &str, row: Option<usize>, disabled: bool) -> FocusHandle {
        let ui = &mut self.app.settings_ui;
        let focus = ui.handle(key, self.cx);
        if !disabled || focus.is_focused(self.window) {
            ui.stops.push(Stop {
                id: key.to_owned(),
                focus: focus.clone(),
                row,
            });
        }
        focus
    }

    fn control(
        &mut self,
        id: &str,
        label: &str,
        action: SettingsAction,
        disabled: bool,
        selected: bool,
        row: Option<usize>,
    ) -> Button {
        let stable = match action.verb {
            "provider-login" | "provider-logout" => format!("provider:{}", action.id),
            "provider-key" => format!("provider-key:{}", action.id),
            "model-toggle" | "model-up" | "model-down" => format!("{}:{}", action.verb, action.id),
            "package-remove" | "package-update" => format!(
                "{}:{}",
                action.verb,
                action.value.as_deref().unwrap_or_default()
            ),
            _ => id.to_owned(),
        };
        let inactive = (self.state.confirmation.is_some()
            || (self.state.provider_form.is_some() && action.form_token.is_empty()))
            && !matches!(action.verb, "confirm" | "cancel" | "close");
        let disabled = disabled || self.awaiting_ack();
        let tab = matches!(id, "models-shortlist" | "models-available");
        let focus = self.stop(&stable, row, disabled || (tab && !selected));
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
        let theme = self.theme;
        let compact = self.compact;
        let key = SharedString::from(selector.clone());
        let button = if let Some(glyph) = icon {
            let button = theme
                .button(key, label.to_owned())
                .disabled(disabled)
                .size(px(24.))
                .when(disabled, |b| b.opacity(0.45))
                .child(theme.control_icon(
                    glyph,
                    if id == "close" { 18. } else { 12. },
                    theme.muted,
                ));
            self.app.hints.attach(
                button,
                &selector,
                focus,
                Hint::new(label),
                self.window,
                self.cx,
            )
        } else {
            let tone = if page || tab {
                Tone::Ghost
            } else if selected {
                Tone::Primary
            } else {
                Tone::Secondary
            };
            theme
                .action(key, label, tone, Size::Sm, disabled)
                .role(if tab { Role::Tab } else { Role::Button })
                .when(page || tab, |b| {
                    b.aria_selected(selected)
                        .when(selected, |b| b.text_color(rgb(theme.text)))
                        .when(page, |b| {
                            b.h(px(24.))
                                .px(px(if compact { 6. } else { 9. }))
                                .text_size(px(11.))
                                .when(!compact, |b| b.justify_start())
                                .when(compact, |b| b.flex_1())
                                .when(selected, |b| {
                                    b.relative()
                                        .bg(rgba(theme.selected))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child(
                                            div()
                                                .absolute()
                                                .left(px(-1.))
                                                .top(px(3.))
                                                .bottom(px(3.))
                                                .w(px(2.))
                                                .rounded(px(2.))
                                                .bg(rgb(theme.accent)),
                                        )
                                })
                        })
                        .when(tab, |b| {
                            b.h(px(28.)).rounded(px(0.)).when(selected, |b| {
                                b.bg(rgba(theme.hover))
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
        button
            .disabled(disabled || inactive)
            .on_click(self.cx.listener(move |this, _, window, cx| {
                this.settings_click(action.clone(), window, cx);
            }))
    }

    fn toggle(
        &mut self,
        id: &str,
        label: &str,
        action: SettingsAction,
        disabled: bool,
        checked: bool,
        index: usize,
    ) -> Button {
        let disabled = disabled || self.awaiting_ack();
        let key = format!(
            "{}:{}:{}",
            action.verb,
            action.id,
            action.value.as_deref().unwrap_or_default()
        );
        let focus = self.stop(&key, Some(index), disabled);
        let theme = self.theme;
        Button::new(SharedString::from(format!("settings-{id}")))
            .role(Role::CheckBox)
            .aria_toggled(if checked {
                Toggled::True
            } else {
                Toggled::False
            })
            .accessibility_label(label.to_owned())
            .track_focus(&focus)
            .disabled(disabled || self.state.confirmation.is_some())
            .when(!disabled, |b| b.group("settings-checkbox"))
            .h(px(24.))
            .gap(px(12.))
            .min_w_0()
            .justify_start()
            .focus_visible(move |s| s.shadow(vec![theme.focus_ring()]))
            .styles(|s| s.disabled(|s| s.opacity(0.45)))
            .child(checkbox(theme, checked))
            .on_click(
                self.cx
                    .listener(move |this, _, _, cx| this.settings_send(action.clone(), cx)),
            )
    }

    fn operation(&mut self, key: &str, index: usize) -> Option<Div> {
        let state = self.state;
        let op = state.operations.get(key).cloned().unwrap_or_default();
        let models = key == "models";
        if op.pending || (!op.uncertain && op.error.is_empty() && !(models && state.can_save)) {
            return None;
        }
        let text = if !op.error.is_empty() {
            &op.error
        } else if op.uncertain {
            "The saved state could not be confirmed. Refresh before editing."
        } else {
            "Couldn’t save the shortlist. Your changes are kept."
        };
        let action = if op.uncertain {
            self.action("refresh")
        } else if models {
            self.action("models-save")
        } else {
            self.action("retry").item(key)
        };
        Some(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(8.))
                .min_w_0()
                .when(!models, |d| d.px(px(10.)).mb(px(8.)))
                .child(message(
                    &format!("settings-operation-error-{index}"),
                    text,
                    true,
                    self.theme,
                ))
                .child(self.control(
                    &format!("check-{index}"),
                    if op.uncertain && key.starts_with("provider:") {
                        "Check State"
                    } else if op.uncertain {
                        "Refresh"
                    } else {
                        "Retry"
                    },
                    action,
                    state.pending || (!op.uncertain && models && !state.can_save),
                    false,
                    (!models).then_some(index),
                )),
        )
    }

    fn providers(&mut self, mut list: Div) -> Div {
        let theme = self.theme;
        let providers = &self.state.providers;
        if !self.state.provider_management {
            list = list.child(
                div()
                    .mx(px(10.))
                    .mb(px(12.))
                    .text_color(rgb(theme.muted))
                    .child("Manage sign-in in Pi, then refresh Settings."),
            );
        }
        for (index, provider) in providers.iter().enumerate() {
            let heading = if index == 0 && provider.configured {
                Some("Configured")
            } else if index > 0 && providers[index - 1].configured && !provider.configured {
                Some("Other Providers")
            } else {
                None
            };
            let mut group = div().flex().flex_col().flex_shrink_0();
            if let Some(title) = heading {
                group = group.child(
                    div()
                        .id(SharedString::from(format!(
                            "settings-provider-heading-{index}"
                        )))
                        .test_support()
                        .role(Role::Heading)
                        .aria_label(title)
                        .mx(px(10.))
                        .when(index > 0, |d| d.mt(px(18.)))
                        .mb(px(3.))
                        .text_size(px(10.))
                        .text_color(rgb(theme.muted))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(title),
                );
            }
            let mut item = row()
                .min_h(px(34.))
                .py(px(3.))
                .gap(px(8.))
                .when(self.compact, |d| d.flex_wrap().gap(px(6.)))
                .child(
                    div()
                        .id(SharedString::from(format!(
                            "settings-provider-name-{index}"
                        )))
                        .test_support()
                        .role(Role::Label)
                        .aria_label(provider.name.clone())
                        .flex_1()
                        .truncate()
                        .font_weight(FontWeight::MEDIUM)
                        .child(provider.name.clone()),
                );
            {
                let status = match provider.status.as_str() {
                    "oauth" => "Account",
                    "apiKey" => "API key",
                    "external" => "External",
                    "none" => "Not connected",
                    _ => "Unknown",
                };
                item = item.child(div().text_color(rgb(theme.muted)).child(status));
            }
            if self.state.provider_management && provider.offers_api_key {
                item = item.child(self.control(
                    &format!("provider-key-{index}"),
                    "Use API Key",
                    self.action("provider-key").item(&provider.id),
                    !provider.can_use_api_key,
                    false,
                    Some(index),
                ));
            }
            let logout = matches!(provider.status.as_str(), "oauth" | "apiKey");
            let label = match provider.status.as_str() {
                "apiKey" => "Remove",
                "oauth" => "Sign Out",
                _ => &provider.login_label,
            };
            if self.state.provider_management && !label.is_empty() {
                item = item.child(
                    self.control(
                        &format!("provider-{index}"),
                        label,
                        self.action(if logout {
                            "provider-logout"
                        } else {
                            "provider-login"
                        })
                        .item(&provider.id),
                        !(provider.can_login || provider.can_logout),
                        false,
                        Some(index),
                    ),
                );
            }
            let key = format!("provider:{}", provider.id);
            if self.state.provider_management
                && provider.status == "unknown"
                && !self
                    .state
                    .operations
                    .get(&key)
                    .is_some_and(|op| op.uncertain)
            {
                item = item.child(self.control(
                    &format!("provider-check-{index}"),
                    "Check State",
                    self.action("refresh"),
                    self.state.loading || self.state.pending,
                    false,
                    Some(index),
                ));
            }
            group = group.child(item).children(self.account_confirmation(
                "provider-logout",
                &provider.id,
                index,
            ));
            if let Some(form) = self
                .state
                .provider_form
                .as_ref()
                .filter(|form| form.provider == provider.id)
            {
                group = group.child(self.provider_form(form, index));
            } else {
                group = group.children(self.operation(&key, index));
            }
            list = list.child(group);
        }
        list
    }

    fn servers(&mut self, mut list: Div) -> Div {
        let theme = self.theme;
        for (index, server) in self.state.servers.iter().enumerate() {
            // GPUI needs a stateful row to repaint on pointer entry and exit.
            let mut item = row()
                .id(("settings-mcp-row", index))
                .test_support()
                .hover(move |s| s.bg(rgba(theme.hover)))
                .child(
                    self.toggle(
                        &format!("mcp-{index}"),
                        &format!("Enable {}", server.name),
                        self.action("mcp-toggle")
                            .item(&server.id)
                            .toggle(!server.enabled),
                        !server.can_toggle,
                        server.enabled,
                        index,
                    )
                    .flex_1()
                    .child(identity(
                        &server.name,
                        &server.detail,
                        theme,
                        false,
                    )),
                );
            if !self.state.native && server.auth == "oauth" {
                let (label, verb, disabled) = match server.status.as_str() {
                    "stored" => ("Sign Out", "mcp-logout", !server.can_logout),
                    "unknown" => (
                        "Refresh",
                        "refresh",
                        self.state.loading || self.state.pending,
                    ),
                    _ => ("Sign In", "mcp-login", !server.can_login),
                };
                item = item.child(self.control(
                    &format!("mcp-auth-{index}"),
                    label,
                    self.action(verb).item(&server.id),
                    disabled,
                    false,
                    Some(index),
                ));
            } else if !self.state.native && server.auth == "provider" {
                let mut action = self.action("page").item(&server.provider);
                action.page = "providers".into();
                item = item.child(self.control(
                    &format!("mcp-provider-{index}"),
                    "Manage Account",
                    action,
                    !self.state.capability_error().is_empty(),
                    false,
                    Some(index),
                ));
            }
            list = list.child(
                div()
                    .flex()
                    .flex_col()
                    .flex_shrink_0()
                    .child(item)
                    .children(self.account_confirmation("mcp-logout", &server.id, index))
                    .children(self.operation(&format!("mcp:{}", server.id), index)),
            );
        }
        list
    }

    fn shortlist(&mut self, mut list: Div) -> Div {
        for (index, model) in self.state.shortlist.iter().enumerate() {
            let mut item = row().gap(px(8.)).child(identity(
                &model.name,
                &model.provider,
                self.theme,
                self.compact,
            ));
            for (direction, enabled) in [("up", model.can_move_up), ("down", model.can_move_down)] {
                item = item.child(
                    self.control(
                        &format!("model-{direction}-{index}"),
                        &format!("Move {} · {} {direction}", model.name, model.provider),
                        self.action(if direction == "up" {
                            "model-up"
                        } else {
                            "model-down"
                        })
                        .item(&model.id),
                        !enabled,
                        false,
                        Some(index),
                    ),
                );
            }
            if model.known {
                item = item.child(self.control(
                    &format!("model-{index}"),
                    &format!("Remove {} · {}", model.name, model.provider),
                    self.action("model-toggle").item(&model.id),
                    self.state.models_locked,
                    false,
                    Some(index),
                ));
            } else {
                item = item.pr(px(42.));
            }
            list = list.child(item);
        }
        list
    }

    fn content(&mut self) -> Div {
        let theme = self.theme;
        let state = self.state;
        let mut heading = div()
            .flex()
            .items_center()
            .justify_between()
            .h(px(match state.page.as_str() {
                "packages" => 19.,
                "models" => 16.,
                _ => 17.,
            }))
            .flex_shrink_0()
            .child(
                div()
                    .text_size(px(13.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(state.title()),
            );
        if !state.error.is_empty() || !state.capability_error().is_empty() {
            let label = if state.error.is_empty() && state.page == "models" {
                "Refresh"
            } else {
                "Retry"
            };
            heading = heading.child(self.control(
                "refresh",
                label,
                self.action("refresh"),
                state.pending || state.loading,
                false,
                None,
            ));
        } else if state.loading || (state.pending && state.provider_form.is_none()) {
            heading = heading.child(if state.loading {
                message("settings-loading", "Loading settings…", false, theme)
            } else {
                message("settings-pending", "Updating settings…", false, theme)
            });
        }
        let medium = self.window.viewport_size().width <= px(850.);
        let mut body = div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .overflow_hidden()
            .py(px(if self.compact {
                12.
            } else if medium {
                16.
            } else {
                18.
            }))
            .px(px(if self.compact {
                12.
            } else if medium {
                16.
            } else {
                20.
            }))
            .gap(px(12.))
            .child(heading);
        if !state.error.is_empty() {
            body = body.child(message("settings-error", &state.error, true, theme));
        }
        if !state.capability_error().is_empty() {
            body = body.child(message(
                "settings-capability-error",
                state.capability_error(),
                true,
                theme,
            ));
        }
        if state.native && state.page == "mcps" {
            body = body.child(message(
                "settings-mcp-accounts",
                "Manage sign-in in Pi. Saved accounts don’t confirm a live connection.",
                false,
                theme,
            ));
        }
        if state.page == "models" {
            if state.duplicates {
                body = body.child(message(
                    "settings-duplicates",
                    "Remove duplicate shortlist entries in Pi before editing.",
                    false,
                    theme,
                ));
            }
            let mut tabs = div()
                .id("settings-model-tabs")
                .role(Role::TabList)
                .aria_label("Models")
                .flex()
                .flex_shrink_0()
                .gap(px(2.));
            for (tab, label) in TABS {
                tabs = tabs.child(self.control(
                    &format!("models-{tab}"),
                    label,
                    self.action("models-tab").value(tab),
                    false,
                    state.models_tab == tab,
                    None,
                ));
            }
            body = body
                .child(tabs)
                .children(self.operation("models", state.shortlist.len()));
        }
        let available = state.page == "models" && state.models_tab == "available";
        if state.page == "packages" || available {
            let ui = &mut self.app.settings_ui;
            let search = InputBase::new("settings-search")
                .flex_1()
                .min_w_0()
                .h(px(if available { 28. } else { 24. }))
                .px(px(8.))
                .rounded(px(4.))
                .border_1()
                .border_color(theme.border)
                .bg(rgb(theme.canvas));
            let search = if state.confirmation.is_some() {
                // Keep the live editor's undo history. The inert frame owns its
                // disabled accessibility node until the decision is dismissed.
                let display = if ui.query.is_empty() {
                    state.search_placeholder().to_owned()
                } else {
                    ui.query.clone()
                };
                search
                    .disabled(true)
                    .accessibility_label(format!("Search {}", state.title()))
                    .aria_value(ui.query.clone())
                    .flex()
                    .items_center()
                    .opacity(0.45)
                    .child(
                        div()
                            .truncate()
                            .when(ui.query.is_empty(), |d| d.text_color(rgb(theme.faint)))
                            .child(display),
                    )
            } else {
                ui.stops.push(Stop {
                    id: "search".into(),
                    focus: ui.input.read(self.cx).focus_handle(self.cx),
                    row: None,
                });
                crate::menu::text_menu(search, &ui.input, self.cx)
                    .semantic_owner(ui.input.entity_id())
                    .child(ui.input.clone())
            };
            let mut toolbar = div()
                .flex()
                .flex_shrink_0()
                .items_center()
                .gap(px(8.))
                .child(search);
            if state.page == "packages" {
                toolbar = toolbar.child(
                    self.control(
                        "package-update-all",
                        "Update All",
                        self.action("package-update-all"),
                        !state.can_update_all || state.confirmation.is_some(),
                        false,
                        None,
                    )
                    .h(px(24.)),
                );
            }
            body = body.child(toolbar).children(self.source_confirmation());
        }
        let frame = div().flex().flex_col().min_h_0().flex_1().mx(px(-10.));
        if available {
            return body.child(frame.child(self.app.settings_catalogue(
                theme,
                self.window,
                self.cx,
            )));
        }
        let list = div().flex().flex_col().min_w_0();
        let (list, empty) = match state.page.as_str() {
            "models" => (
                self.shortlist(list),
                state
                    .shortlist
                    .is_empty()
                    .then_some("All available models."),
            ),
            "mcps" => (
                self.servers(list),
                state.servers.is_empty().then_some("No MCP servers."),
            ),
            "packages" => (
                self.packages(list),
                state
                    .packages
                    .is_empty()
                    .then_some(if state.query.is_empty() {
                        "No packages."
                    } else {
                        "No matching packages."
                    }),
            ),
            _ => (
                self.providers(list),
                state.providers.is_empty().then_some("No providers."),
            ),
        };
        let list = list
            .id("settings-list")
            .test_support()
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .track_scroll(&self.app.settings_ui.scroll);
        body.child(frame.child(list.when_some(
            empty.filter(|_| {
                !state.loading && state.error.is_empty() && state.capability_error().is_empty()
            }),
            |list, empty| {
                list.child(
                    div()
                        .px(px(10.))
                        .child(message("settings-empty", empty, false, theme)),
                )
            },
        )))
    }

    fn render(&mut self) -> AnyElement {
        let theme = self.theme;
        let state = self.state;
        let overlay = theme
            .modal(self.window)
            .items_center()
            .px(px(16.))
            .py(px(24.))
            .child(
                div()
                    .id("settings-backdrop")
                    .absolute()
                    .inset_0()
                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                    .on_click(self.cx.listener(|this, event: &ClickEvent, _, cx| {
                        if matches!(event, ClickEvent::Mouse(_)) {
                            let close = this.view.settings.action(&this.view.target, "close");
                            this.settings_send(close, cx);
                        }
                    })),
            );
        let panel = div()
            .id("settings-dialog")
            .test_support()
            .role(Role::Dialog)
            .focus_trap("settings-dialog", &self.app.settings_ui.modal)
            .tab_stop(false)
            .occlude()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .w_full()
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
            .flex_col();
        let close_confirmation = self.close_confirmation();
        let close = self.control(
            "close",
            "Close Settings",
            self.action("close"),
            false,
            false,
            None,
        );
        let mut nav = div()
            .id("settings-navigation")
            .test_support()
            .role(Role::Navigation)
            .aria_label("Settings")
            .flex()
            .gap(px(2.))
            .flex_shrink_0()
            .bg(rgb(theme.panel))
            .when(self.compact, |d| {
                d.p(px(6.)).border_b_1().h(px(37.)).overflow_x_scroll()
            })
            .when(!self.compact, |d| {
                d.flex_col()
                    .px(px(10.))
                    .py(px(12.))
                    .border_r_1()
                    .w(px(156.))
            })
            .border_color(theme.border);
        for (page, title) in PAGES {
            let mut change = self.action("page");
            change.page = page.to_owned();
            nav = nav.child(self.control(
                &format!("page-{page}"),
                title,
                change,
                false,
                state.page == page,
                None,
            ));
        }
        let body = self.content();
        let ui = &mut self.app.settings_ui;
        if state.confirmation.is_some() {
            ui.stops
                .retain(|stop| matches!(stop.id.as_str(), "confirm" | "cancel"));
        } else if state.provider_form.is_some() {
            ui.stops.retain(|stop| {
                matches!(
                    stop.id.as_str(),
                    "provider-input"
                        | "provider-submit"
                        | "provider-cancel"
                        | "provider-browser"
                        | "close"
                ) || stop.id.starts_with("provider-option-")
            });
        } else if self.app.view.ack >= ui.sent
            && let Some(key) = ui.provider_focus.take()
            && state.page == "providers"
            && let Some(index) = ui.stops.iter().position(|stop| stop.id == key)
        {
            ui.focus(index, self.window, self.cx);
        }
        // Don't transfer focus to a row which has inherited the removed row's index.
        if ui
            .handles
            .values()
            .any(|handle| handle.is_focused(self.window))
            && !ui
                .stops
                .iter()
                .any(|stop| stop.focus.is_focused(self.window))
            && let Some(stop) = ui.stops.iter().find(|s| {
                s.id == if state.page == "packages" {
                    "search".to_owned()
                } else {
                    format!("page-{}", state.page)
                }
            })
        {
            stop.focus.focus(self.window, self.cx);
        }
        overlay
            .child(
                panel
                    .aria_label("Settings")
                    .max_w(px(820.))
                    .h(px(580.))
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
                    .children(close_confirmation)
                    .child(
                        div()
                            .flex()
                            .flex_1()
                            .min_h_0()
                            .when(self.compact, |d| d.flex_col())
                            .child(nav)
                            .child(body),
                    ),
            )
            .into_any_element()
    }
}

impl Tau {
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
        let compact = window.viewport_size().width <= px(660.);
        Some(
            Panel {
                app: self,
                state: &state,
                window,
                cx,
                theme,
                compact,
            }
            .render(),
        )
    }
}
