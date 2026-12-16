use std::collections::{HashMap, HashSet};

use gpui_kit::{
    App, Context, Entity, FocusHandle, Focusable, KeyDownEvent, Role, ScrollHandle, ScrollStrategy,
    Subscription, UniformListScrollHandle, Window,
    base::input::{InputAccessibility, InputEvent, InputState},
    prelude::*,
};
use serde::Serialize;

use crate::{
    Tau,
    bridge::{Action, View},
    theme::Theme,
};

mod catalogue;
mod provider;
mod render;
mod snapshot;
pub use snapshot::SettingsView;

#[derive(Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsAction {
    pub target: String,
    verb: &'static str,
    token: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    page: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    form_token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    enabled: Option<bool>,
}

impl SettingsAction {
    pub(crate) fn item(mut self, id: &str) -> Self {
        self.id = id.to_owned();
        self
    }

    pub(crate) fn form_token(mut self, token: &str) -> Self {
        self.form_token = token.to_owned();
        self
    }

    pub(crate) fn value(mut self, value: &str) -> Self {
        self.value = Some(value.to_owned());
        self
    }

    fn toggle(mut self, enabled: bool) -> Self {
        self.enabled = Some(enabled);
        self
    }
}

const PAGES: [(&str, &str); 4] = [
    ("providers", "Providers"),
    ("models", "Models"),
    ("mcps", "MCPs"),
    ("packages", "Packages"),
];
const TABS: [(&str, &str); 2] = [("shortlist", "Shortlist"), ("available", "Available")];

struct Stop {
    id: String,
    focus: FocusHandle,
    row: Option<usize>,
}

pub struct SettingsUi {
    input: Entity<InputState>,
    _listeners: [Subscription; 2],
    modal: FocusHandle,
    pub(super) trigger: FocusHandle,
    origin: Option<(String, FocusHandle)>,
    before_confirmation: Option<FocusHandle>,
    provider_focus: Option<String>,
    provider_input: Option<provider::ProviderInput>,
    token: String,
    handles: HashMap<String, FocusHandle>,
    stops: Vec<Stop>,
    scroll: ScrollHandle,
    catalogue_scroll: UniformListScrollHandle,
    sent: u64,
    query: String,
    expanded: HashSet<String>,
}

impl SettingsUi {
    pub fn new(window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let input = cx.new(|cx| {
            let mut field = InputState::new(window, cx)
                .placeholder("Search")
                .validate(|value, _| value.encode_utf16().count() <= 512);
            field.set_editor_style(Theme::for_window(window, cx).editor());
            field
        });
        let change = cx.subscribe(&input, |this, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) && this.settings_open() {
                this.settings_search(input.read(cx).value().to_string(), cx);
            }
        });
        // Tau survives host Restart; these observers must follow this UI state instead.
        let theme =
            cx.observe_global_in::<gpui_kit::component::Theme>(window, |this, window, cx| {
                let ui = &this.settings_ui;
                for input in std::iter::once(&ui.input)
                    .chain(ui.provider_input.as_ref().map(|input| &input.field))
                {
                    input.update(cx, |field, cx| {
                        field.set_editor_style(Theme::for_window(window, cx).editor());
                        cx.notify();
                    });
                }
            });
        Self {
            input,
            _listeners: [change, theme],
            modal: cx.focus_handle(),
            trigger: cx.focus_handle(),
            origin: None,
            before_confirmation: None,
            provider_focus: None,
            provider_input: None,
            token: String::new(),
            handles: HashMap::new(),
            stops: Vec::new(),
            scroll: ScrollHandle::new(),
            catalogue_scroll: UniformListScrollHandle::new(),
            sent: 0,
            query: String::new(),
            expanded: HashSet::new(),
        }
    }

    fn handle(&mut self, id: &str, cx: &App) -> FocusHandle {
        self.handles
            .entry(id.to_owned())
            .or_insert_with(|| cx.focus_handle())
            .clone()
    }

    fn focus(&self, index: usize, window: &mut Window, cx: &mut Context<Tau>) {
        if let Some(stop) = self.stops.get(index) {
            if let Some(row) = stop.row {
                if stop.id.starts_with("catalogue-model:") {
                    self.catalogue_scroll
                        .scroll_to_item(row, ScrollStrategy::Nearest);
                } else {
                    self.scroll.scroll_to_item(row);
                }
            }
            stop.focus.focus(window, cx);
            cx.notify();
        }
    }
}

impl Tau {
    pub fn settings_open(&self) -> bool {
        self.view.settings.open
            && !self.settings_ui.token.is_empty()
            && self.settings_ui.token == self.view.settings.token
    }

    pub(super) fn settings_owns_focus(&self, focus: &FocusHandle) -> bool {
        self.settings_ui
            .stops
            .iter()
            .any(|stop| stop.focus == *focus)
    }

    pub(super) fn restore_settings_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let state = &self.view.settings;
        let control = if state.confirmation.is_some() {
            "cancel".to_owned()
        } else if let Some(input) = &self.settings_ui.provider_input {
            input.field.read(cx).focus_handle(cx).focus(window, cx);
            return;
        } else if state.provider_form.is_some() {
            "provider-cancel".to_owned()
        } else {
            format!("page-{}", state.page)
        };
        self.settings_ui.handle(&control, cx).focus(window, cx);
    }

    pub fn settings_composing(&self, cx: &App) -> bool {
        self.settings_open()
            && (self.settings_ui.input.read(cx).is_composing()
                || self
                    .settings_ui
                    .provider_input
                    .as_ref()
                    .is_some_and(|input| input.field.read(cx).is_composing()))
    }

    pub(super) fn settings_available(&self) -> bool {
        !(self.host.is_none()
            || self.quit_dispatch_pending()
            || self.feature_modal()
            || self.quit_open()
            || self.feedback_modal_open()
            || self.projects_open()
            || self.pending_navigation > self.view.ack
            || self.view.projects_disabled
            || self.view.prompt.is_some()
            || self.header_ui.renaming())
    }

    pub fn open_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.settings_available() {
            return;
        }
        self.settings_ui.origin = window
            .focused(cx)
            .map(|focus| (self.view.target.clone(), focus));
        self.picker = None;
        self.queue_ui.hide_preview();
        self.hints.dismiss();
        self.dispatch(
            Action::Settings(SettingsAction {
                target: self.view.target.clone(),
                verb: "open",
                ..Default::default()
            }),
            cx,
        );
    }

    fn settings_search(&mut self, value: String, cx: &mut Context<Self>) {
        if !self.settings_open() || self.view.settings.confirmation.is_some() {
            return;
        }
        let mut length = 0;
        let query: String = value
            .chars()
            .take_while(|c| {
                length += c.len_utf16();
                length <= 512
            })
            .collect();
        if query == self.settings_ui.query {
            return;
        }
        self.settings_ui.query = query.clone();
        self.settings_ui.scroll.scroll_to_item(0);
        self.settings_ui
            .catalogue_scroll
            .scroll_to_item(0, ScrollStrategy::Top);
        let action = self
            .view
            .settings
            .action(&self.view.target, "search")
            .value(&query);
        self.dispatch(Action::Settings(action), cx);
    }

    fn settings_send(&mut self, action: SettingsAction, cx: &mut Context<Self>) {
        let state = &self.view.settings;
        if !self.settings_open()
            || self.quit_open()
            || self.feedback_modal_open()
            || action.target != self.view.target
            || action.token != state.token
            || self.settings_ui.sent > self.view.ack
        {
            return;
        }
        match &state.confirmation {
            Some(choice)
                if action.verb == "confirm" && action.value.as_ref() == Some(&choice.token) => {}
            Some(_) if matches!(action.verb, "cancel" | "escape" | "close") => {}
            Some(_) => return,
            None if matches!(action.verb, "cancel" | "confirm") => return,
            None => {}
        }
        if state.provider_form.is_some()
            && state.confirmation.is_none()
            && action.form_token.is_empty()
            && !matches!(action.verb, "close" | "fixture-write-failure")
        {
            return;
        }
        if action.verb == "page" {
            if action.page == state.page {
                return;
            }
            // A next-frame callback can run before the host acknowledges navigation.
            self.settings_ui.provider_focus = (action.page == "providers" && !action.id.is_empty())
                .then(|| format!("provider:{}", action.id));
        }
        if matches!(
            action.verb,
            "page" | "provider-filter" | "models-tab" | "refresh"
        ) {
            self.settings_ui.scroll.scroll_to_item(0);
            self.settings_ui
                .catalogue_scroll
                .scroll_to_item(0, ScrollStrategy::Top);
        }
        self.hints.dismiss();
        self.dispatch(Action::Settings(action), cx);
        self.settings_ui.sent = self.host.as_ref().map_or(0, |host| host.sent);
        cx.notify();
    }

    pub fn sync_settings(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        let state = &next.settings;
        let allowed = !self.quit_open() && !next.feedback_state.modal;
        let ui = &mut self.settings_ui;
        if !state.open || state.token.is_empty() {
            ui.drop_provider_input();
            if !ui.token.is_empty() {
                ui.token.clear();
                ui.handles.clear();
                ui.stops.clear();
                ui.before_confirmation = None;
                self.hints.dismiss();
                let origin = ui.origin.take();
                cx.defer_in(window, move |this, window, cx| {
                    if this.settings_open()
                        || this.quit_open()
                        || this.feedback_modal_open()
                        || this.picker.is_some()
                        || this.projects_open()
                    {
                        return;
                    }
                    if let Some((_, focus)) = origin.filter(|(target, focus)| {
                        *target == this.view.target
                            && *focus != this.root_focus
                            && (focus.is_rendered(window)
                                || (*focus == this.settings_ui.trigger
                                    && this.settings_available()))
                            && (this.view.can_draft
                                || *focus != this.editor.read(cx).focus_handle(cx))
                    }) {
                        focus.focus(window, cx);
                    } else {
                        this.focus_editor(window, cx);
                    }
                });
            }
            return;
        }
        let opening = ui.token != state.token;
        if opening {
            ui.token = state.token.clone();
            ui.sent = 0;
            ui.scroll = ScrollHandle::new();
            ui.catalogue_scroll = UniformListScrollHandle::new();
            ui.handles.clear();
            ui.stops.clear();
            ui.expanded.clear();
            ui.provider_focus = None;
        }
        if opening || state.page != self.view.settings.page {
            ui.query = state.query.clone();
            ui.scroll = ScrollHandle::new();
            let label = format!("Search {}", state.title());
            ui.input.update(cx, |field, cx| {
                field.set_accessibility(
                    InputAccessibility::new(Some(Role::TextInput)).with_label(Some(label.into())),
                );
                field.set_placeholder(state.search_placeholder(), window, cx);
                // Only change pages here: ordinary view acknowledgments must not replace live edits.
                field.set_value(state.query.clone(), window, cx);
            });
        }
        ui.sync_provider(&self.view.settings, state, allowed, window, cx);
        if !allowed {
            return;
        }
        if state.confirmation.is_some() && (opening || self.view.settings.confirmation.is_none()) {
            ui.before_confirmation = window.focused(cx);
            if let Some(choice) = &state.confirmation {
                let row = match choice.kind.as_str() {
                    "provider-logout" => state.providers.iter().position(|p| p.id == choice.id),
                    "mcp-logout" => state.servers.iter().position(|s| s.id == choice.id),
                    _ => None,
                };
                if let Some(row) = row {
                    ui.scroll.scroll_to_item(row);
                }
            }
            ui.handle("cancel", cx).focus(window, cx);
        } else if state.confirmation.is_none()
            && self.view.settings.confirmation.is_some()
            && state.provider_form.is_none()
        {
            if let Some(focus) = ui.before_confirmation.take() {
                focus.focus(window, cx);
            } else {
                ui.handle("page-providers", cx).focus(window, cx);
            }
        } else if opening {
            ui.handle("page-providers", cx).focus(window, cx);
        }
    }

    pub fn settings_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.settings_open() {
            return false;
        }
        if self.settings_composing(cx) {
            return true;
        }
        let key = &event.keystroke;
        let name = key.key.as_str();
        let ui = &self.settings_ui;
        let state = &self.view.settings;
        let index = ui.stops.iter().position(|s| s.focus.is_focused(window));
        let current = index.map_or("", |i| ui.stops[i].id.as_str());
        let plain = key.modifiers.number_of_modifiers() == 0;
        match name {
            "enter" | "escape"
                if state.confirmation.is_none()
                    && state.provider_form.is_some()
                    && (name == "escape" || current == "provider-input") =>
            {
                if !event.is_held
                    && plain
                    && let Some(form) = &state.provider_form
                {
                    let verb = if name == "escape" {
                        "provider-cancel"
                    } else {
                        "provider-submit"
                    };
                    let action = state
                        .action(&self.view.target, verb)
                        .item(&form.provider)
                        .form_token(&form.token);
                    self.settings_click(action, window, cx);
                }
            }
            "c" | "x" if current == "provider-input" && key.modifiers.secondary(cx) => {}
            "escape" if !event.is_held => {
                self.settings_send(state.action(&self.view.target, "escape"), cx)
            }
            "tab" if !ui.stops.is_empty() => {
                let n = ui.stops.len();
                let next = if key.modifiers.shift {
                    (index.unwrap_or(0) + n - 1) % n
                } else {
                    index.map_or(0, |i| (i + 1) % n)
                };
                ui.focus(next, window, cx);
            }
            "left" | "right" | "home" | "end"
                if plain && matches!(current, "models-shortlist" | "models-available") =>
            {
                let tab = match name {
                    "home" => "shortlist",
                    "end" => "available",
                    _ if state.models_tab == "shortlist" => "available",
                    _ => "shortlist",
                };
                let action = state.action(&self.view.target, "models-tab").value(tab);
                if ui.sent <= self.view.ack {
                    self.settings_ui
                        .handle(&format!("models-{tab}"), cx)
                        .focus(window, cx);
                    self.settings_send(action, cx);
                }
            }
            "down" | "up" | "home" | "end"
                if plain
                    && state.page == "models"
                    && state.models_tab == "available"
                    && !state.models_locked
                    && !state.loading
                    && ui.sent <= self.view.ack
                    && (current.starts_with("catalogue-model:")
                        || (current == "search" && name == "down")) =>
            {
                let mut models = ui
                    .stops
                    .iter()
                    .enumerate()
                    .filter(|(_, s)| s.id.starts_with("catalogue-model:"));
                let target = match name {
                    "home" => models.next(),
                    "end" => models.next_back(),
                    "up" => models.rfind(|(i, _)| Some(*i) < index),
                    _ => models.into_iter().find(|(i, _)| Some(*i) > index),
                };
                if let Some((i, _)) = target {
                    ui.focus(i, window, cx);
                }
            }
            "f" if key.modifiers.secondary(cx) && ui.stops.iter().any(|s| s.id == "search") => {
                ui.scroll.scroll_to_item(0);
                ui.catalogue_scroll.scroll_to_item(0, ScrollStrategy::Top);
                ui.input.update(cx, |input, cx| {
                    input.focus(window, cx);
                    input.select_all(window, cx);
                });
            }
            "f6" | "f7" | "f8"
                if plain
                    && !event.is_held
                    && !state.native
                    && state.sandbox_controls
                    && std::env::var_os("GPUI_KIT_DRIVER").is_some() =>
            {
                let verb = match name {
                    "f6" => "fixture-read-failure",
                    "f7" => "fixture-write-failure",
                    _ => "fixture-opaque",
                };
                self.settings_send(state.action(&self.view.target, verb), cx);
            }
            "escape" | "enter" | "space" if event.is_held && current != "search" => {}
            _ => return true,
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }
}
