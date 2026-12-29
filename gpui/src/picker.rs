use std::{cell::Cell, rc::Rc};

use gpui_kit::{
    App, Bounds, Context, FocusHandle, MouseButton, Pixels, Role, TestSupportExt, Window,
    base::FocusTrapElement,
    base::{
        Align, Button, ElementExt, InputBase, Placement, Positioner, input::InputAccessibility,
    },
    div,
    prelude::*,
    px, rgb, rgba,
};

use crate::{
    Tau,
    bridge::Action,
    theme::{MONO, SEARCH, Theme, icon},
};

#[derive(Clone, Copy, PartialEq)]
pub enum Picker {
    Commands,
    Sessions,
    Projects,
    Models,
    Efforts,
}

impl Picker {
    fn name(self) -> &'static str {
        match self {
            Self::Commands => "Command Palette",
            Self::Sessions => "Switch Session",
            Self::Projects => "Switch Project",
            Self::Models => "Choose Model",
            Self::Efforts => "Choose Thinking Effort",
        }
    }
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChoicesView {
    pub model_value: String,
    pub effort_value: String,
    pub models: Vec<ModelChoice>,
    #[serde(default)]
    pub sessions: Option<Vec<SessionChoice>>,
    #[serde(default)]
    pub projects: Vec<ProjectChoice>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionChoice {
    pub project: String,
    pub value: String,
}

#[derive(serde::Deserialize)]
pub struct ProjectChoice {
    pub value: String,
    pub detail: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    pub value: String,
    pub group: String,
    pub search_text: String,
}

pub struct PickerUi {
    nested: bool,
    return_focus: Option<FocusHandle>,
    menu_focus: FocusHandle,
    root_query: String,
    query: String,
    root_selection: Option<Selection>,
    model_anchor: Rc<Cell<Bounds<Pixels>>>,
    effort_anchor: Rc<Cell<Bounds<Pixels>>>,
}

impl PickerUi {
    pub fn new(cx: &mut Context<Tau>) -> Self {
        Self {
            nested: false,
            return_focus: None,
            menu_focus: cx.focus_handle(),
            root_query: String::new(),
            query: String::new(),
            root_selection: None,
            model_anchor: Rc::new(Cell::new(Bounds::default())),
            effort_anchor: Rc::new(Cell::new(Bounds::default())),
        }
    }
}

fn next_cursor(current: usize, count: usize, up: bool, clamp: bool) -> usize {
    let count = count.max(1);
    let current = current.min(count - 1);
    if clamp {
        if up {
            current.saturating_sub(1)
        } else {
            (current + 1).min(count - 1)
        }
    } else {
        (current + if up { count - 1 } else { 1 }) % count
    }
}

fn shortcut_keys(shortcut: &str) -> Vec<&str> {
    if shortcut.contains('+') {
        return shortcut.split('+').collect();
    }
    let modifiers_end = shortcut
        .char_indices()
        .find(|(_, key)| !matches!(key, '⌘' | '⌃' | '⌥' | '⇧'))
        .map_or(shortcut.len(), |(index, _)| index);
    let (modifiers, key) = shortcut.split_at(modifiers_end);
    let mut keys: Vec<_> = modifiers
        .char_indices()
        .map(|(index, glyph)| &modifiers[index..index + glyph.len_utf8()])
        .collect();
    if !key.is_empty() {
        keys.push(key);
    }
    keys
}

fn fuzzy_match(text: &str, query: &str) -> bool {
    let candidate = text.to_lowercase();
    let mut remaining = candidate.as_str();
    for character in query.to_lowercase().chars() {
        let Some(index) = remaining.find(character) else {
            return false;
        };
        remaining = &remaining[index + character.len_utf8()..];
    }
    true
}

#[derive(Clone, PartialEq)]
pub enum Selection {
    Open(Picker),
    OpenWorkspace,
    OpenRemote,
    Settings,
    AttachFiles,
    RemoveProject(String),
    Rename,
    Find,
    ReviewQueue,
    FocusSidebar,
    FocusComposer,
    Quit,
    Run(Action),
}

fn command_order(label: &str) -> usize {
    match label {
        "New Session" => 0,
        "Open Project" => 1,
        "Open Remote Project" => 2,
        "Switch Session…" => 3,
        "Switch Project…" => 4,
        "Rename Session" => 5,
        "Archive Session" | "Unarchive Session" => 6,
        "Mark as Read" | "Mark as Unread" => 7,
        "Show Archived Sessions" | "Show Sessions" => 8,
        "Collapse Project" | "Expand Project" | "Move Project Up" | "Move Project Down"
        | "Rename Project…" | "Remove Project" => 9,
        "Focus Composer" => 10,
        "Focus Sidebar" => 11,
        "Find in Transcript" => 12,
        "Choose Model…" => 13,
        "Choose Thinking Effort…" => 14,
        "Stop Pi" => 15,
        "Clear Queued Messages" => 16,
        "Review Unsent Messages" => 17,
        "Settings" | "Attach Files" => 18,
        "Quit Tau" => 19,
        "Load Earlier Messages" => 20,
        "Reconnect Remote Session" | "Retry Session" => 21,
        "Next Session" => 22,
        "Previous Session" => 23,
        _ => 24,
    }
}

struct Item {
    label: String,
    detail: String,
    selected: bool,
    action: Selection,
}

impl Tau {
    pub fn selector_open(&self, picker: Picker) -> bool {
        self.picker == Some(picker) && !self.picker_ui.nested
    }

    pub fn anchor_picker(&self, button: Button, picker: Picker) -> Button {
        let anchor = match picker {
            Picker::Models => self.picker_ui.model_anchor.clone(),
            Picker::Efforts => self.picker_ui.effort_anchor.clone(),
            _ => return button,
        };
        // The selector's prepaint box excludes its 1px border. Anchor to the outside edge.
        button.on_prepaint(move |bounds, _, _| anchor.set(bounds.dilate(px(1.))))
    }

    // Keyboard shortcuts open searchable command pages. Mouse clicks on
    // composer selectors open compact popovers at their respective controls.
    pub fn open_palette_page(
        &mut self,
        picker: Picker,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.show_picker(picker, true, window, cx);
    }

    pub fn open_picker(&mut self, picker: Picker, window: &mut Window, cx: &mut Context<Self>) {
        self.show_picker(picker, false, window, cx);
    }

    fn show_picker(
        &mut self,
        picker: Picker,
        nested: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.host.is_none()
            || (matches!(picker, Picker::Models | Picker::Efforts)
                && (self.view.settings_disabled || self.view.prompt.is_some()))
        {
            return;
        }
        let back = picker == Picker::Commands && self.picker_ui.nested;
        if self.picker == Some(Picker::Commands) && picker != Picker::Commands {
            self.picker_ui.root_query = self.search.read(cx).value().to_string();
            self.picker_ui.root_selection = self.picker_selection();
        }
        if self.picker.is_none() {
            self.picker_ui.root_query.clear();
            self.picker_ui.root_selection = None;
            self.picker_ui.return_focus = window.focused(cx);
            self.picker_ui.nested = nested;
        } else if self.picker == Some(Picker::Commands) && picker != Picker::Commands {
            self.picker_ui.nested = true;
        } else if picker == Picker::Commands {
            self.picker_ui.nested = false;
        } else if nested {
            self.picker_ui.nested = true;
        }
        self.queue_ui.hide_preview();
        self.hints.dismiss();
        self.picker = Some(picker);
        self.cursor = 0;
        self.results.scroll_to_item(0);
        let placeholder = match picker {
            Picker::Commands => "Search commands…",
            Picker::Sessions => "Search sessions…",
            Picker::Projects => "Search projects…",
            Picker::Models if !self.picker_ui.nested => "Search",
            Picker::Models => "Search models…",
            Picker::Efforts => "Search efforts…",
        };
        let query = if back {
            self.picker_ui.root_query.clone()
        } else {
            String::new()
        };
        self.picker_ui.query = query.trim().to_lowercase();
        self.restyle_search(Theme::for_window(window, cx), cx);
        self.search.update(cx, |s, cx| {
            s.set_placeholder(placeholder, window, cx);
            s.set_value(query, window, cx);
            s.set_accessibility(
                InputAccessibility::new(Some(Role::TextInput))
                    .with_label(Some(picker.name().into())),
            );
            s.focus(window, cx);
        });
        if picker != Picker::Commands {
            self.cursor = self
                .items(picker)
                .iter()
                .position(|item| item.selected)
                .unwrap_or(0);
            self.reveal_picker_cursor(picker);
        }
        if back {
            self.keep_picker_selection(self.picker_ui.root_selection.clone());
            self.reveal_picker_cursor(picker);
        }
        if picker == Picker::Efforts && !self.picker_ui.nested {
            self.picker_ui.menu_focus.focus(window, cx);
        }
        cx.notify();
    }

    pub fn restyle_search(&self, theme: Theme, cx: &mut Context<Self>) {
        let mut style = theme.editor();
        if self.picker != Some(Picker::Models) || self.picker_ui.nested {
            style.muted_foreground = rgb(theme.muted).into();
        }
        self.search
            .update(cx, |input, _| input.set_editor_style(style));
    }

    pub fn filter_picker(&mut self, cx: &App) {
        let Some(picker) = self.picker else { return };
        let query = self.search.read(cx).value().trim().to_lowercase();
        if query == self.picker_ui.query {
            return;
        }
        let previous = self.picker_selection();
        self.picker_ui.query = query;
        self.cursor = previous
            .and_then(|old| {
                self.items(picker)
                    .iter()
                    .position(|item| item.action == old)
            })
            .unwrap_or(0);
        self.reveal_picker_cursor(picker);
    }

    pub fn close_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.picker = None;
        if let Some(focus) = self
            .picker_ui
            .return_focus
            .take()
            .filter(|f| f.is_rendered(window))
        {
            focus.focus(window, cx);
        } else {
            self.focus_editor(window, cx);
        }
        self.picker_ui.nested = false;
        cx.notify();
    }

    pub fn archive_current_action(&self) -> Option<Action> {
        if self.view.projects_disabled {
            return None;
        }
        if let Some(row) = self
            .view
            .archived
            .iter()
            .flatten()
            .flat_map(|group| &group.items)
            .find(|session| session.row.selected)
        {
            return Some(Action::Unarchive {
                project: row.project.clone(),
                session: row.row.id.clone(),
            });
        }
        self.view
            .projects
            .iter()
            .flat_map(|project| &project.sessions)
            .any(|session| session.row.selected && session.can_archive)
            .then(|| Action::ArchiveActive {
                target: self.view.target.clone(),
            })
    }

    fn items(&self, picker: Picker) -> Vec<Item> {
        let view = &self.view;
        let mut items = Vec::new();
        if matches!(picker, Picker::Models | Picker::Efforts)
            && (view.settings_disabled || view.prompt.is_some())
        {
            return items;
        }
        match picker {
            Picker::Commands => {
                let modifier = if crate::shortcuts::apple() {
                    "⌘"
                } else {
                    "Ctrl+"
                };
                let shifted = if crate::shortcuts::apple() {
                    "⌘⇧"
                } else {
                    "Ctrl+Shift+"
                };
                if !view.projects_disabled {
                    items.push(Item {
                        label: "Open Project".into(),
                        detail: format!("{modifier}O"),
                        selected: false,
                        action: Selection::OpenWorkspace,
                    });
                    if view.remote.enabled {
                        items.push(Item {
                            label: "Open Remote Project".into(),
                            detail: if crate::shortcuts::apple() {
                                "⌘⌥O".into()
                            } else {
                                "Ctrl+Alt+O".into()
                            },
                            selected: false,
                            action: Selection::OpenRemote,
                        });
                    }
                }
                if !view.projects_disabled && view.prompt.is_none() {
                    items.push(Item {
                        label: "Settings".into(),
                        detail: format!("{modifier},"),
                        selected: false,
                        action: Selection::Settings,
                    });
                }
                if view.attachments.can_attach {
                    items.push(Item {
                        label: "Attach Files".into(),
                        detail: String::new(),
                        selected: false,
                        action: Selection::AttachFiles,
                    });
                }
                if view.feedback_state.can_retry && !view.feedback_state.busy {
                    items.push(Item {
                        label: if view.feedback_state.remote {
                            "Reconnect Remote Session"
                        } else {
                            "Retry Session"
                        }
                        .into(),
                        detail: format!("{shifted}C"),
                        selected: false,
                        action: Selection::Run(Action::Retry {
                            target: view.target.clone(),
                        }),
                    });
                }
                if !view.projects_disabled && !view.project.is_empty() {
                    items.push(Item {
                        label: "New Session".into(),
                        detail: format!("{modifier}N"),
                        selected: false,
                        action: Selection::Run(Action::New {
                            project: view.project.clone(),
                        }),
                    });
                }
                if view.streaming && view.can_stop {
                    items.push(Item {
                        label: "Stop Pi".into(),
                        detail: format!("{modifier}."),
                        selected: false,
                        action: Selection::Run(Action::Stop {
                            target: view.target.clone(),
                        }),
                    });
                }
                if view.queue_visible() && !view.queue_busy && !view.queue.is_empty() {
                    items.push(Item {
                        label: "Clear Queued Messages".into(),
                        detail: String::new(),
                        selected: false,
                        action: Selection::Run(Action::ClearQueue {
                            target: view.target.clone(),
                        }),
                    });
                }
                if view.queue_visible() && !view.failed_drafts.is_empty() {
                    items.push(Item {
                        label: "Review Unsent Messages".into(),
                        detail: format!("{shifted}D"),
                        selected: false,
                        action: Selection::ReviewQueue,
                    });
                }
                if !view.projects_disabled
                    && !view.projects_state.disabled
                    && let Some(project) = view
                        .projects_state
                        .items
                        .iter()
                        .find(|p| p.path == view.project)
                {
                    items.push(Item {
                        label: "Remove Project".into(),
                        detail: String::new(),
                        selected: false,
                        action: Selection::RemoveProject(project.path.clone()),
                    });
                    for (verb, label, enabled) in [
                        (
                            "toggle",
                            if project.collapsed {
                                "Expand Project"
                            } else {
                                "Collapse Project"
                            },
                            true,
                        ),
                        ("up", "Move Project Up", project.can_move_up),
                        ("down", "Move Project Down", project.can_move_down),
                        ("rename", "Rename Project…", true),
                    ] {
                        if enabled {
                            items.push(Item {
                                label: label.into(),
                                detail: String::new(),
                                selected: false,
                                action: Selection::Run(Action::Projects {
                                    path: project.path.clone(),
                                    target: view.target.clone(),
                                    verb: verb.into(),
                                    token: String::new(),
                                    value: String::new(),
                                }),
                            });
                        }
                    }
                }
                if self.can_find() {
                    items.push(Item {
                        label: "Find in Transcript".into(),
                        detail: format!("{modifier}F"),
                        selected: false,
                        action: Selection::Find,
                    });
                }
                if view.header.can_rename && !view.header.pending {
                    items.push(Item {
                        label: "Rename Session".into(),
                        detail: format!("{shifted}R"),
                        selected: false,
                        action: Selection::Rename,
                    });
                }
                if let Some(action) = self.archive_current_action() {
                    items.push(Item {
                        label: if matches!(action, Action::Unarchive { .. }) {
                            "Unarchive Session"
                        } else {
                            "Archive Session"
                        }
                        .into(),
                        detail: format!("{shifted}A"),
                        selected: false,
                        action: Selection::Run(action),
                    });
                }
                if !view.projects_disabled && view.prompt.is_none() {
                    if let Some(action) = self.current_read_action() {
                        items.push(Item {
                            label: if matches!(action, Action::SetUnread { unread: true, .. }) {
                                "Mark as Unread"
                            } else {
                                "Mark as Read"
                            }
                            .into(),
                            detail: format!("{shifted}U"),
                            selected: false,
                            action: Selection::Run(action),
                        });
                    }
                    if let Some(project) = view.projects.iter().find(|p| p.id == view.project) {
                        let selected = project.sessions.iter().position(|s| s.row.selected);
                        for (label, previous) in
                            [("Next Session", false), ("Previous Session", true)]
                        {
                            let index = match selected {
                                Some(i) if previous => i.checked_sub(1),
                                Some(i) => Some(i + 1),
                                None if previous => project.sessions.len().checked_sub(1),
                                None => Some(0),
                            };
                            if let Some(session) = index.and_then(|i| project.sessions.get(i)) {
                                items.push(Item {
                                    label: label.into(),
                                    detail: String::new(),
                                    selected: false,
                                    action: Selection::Run(Action::Select {
                                        project: project.id.clone(),
                                        session: session.row.id.clone(),
                                    }),
                                });
                            }
                        }
                    }
                }
                if view.can_draft
                    && !view.loading
                    && view.prompt.is_none()
                    && !view.feedback_state.recovering()
                {
                    items.push(Item {
                        label: "Focus Composer".into(),
                        detail: String::new(),
                        selected: false,
                        action: Selection::FocusComposer,
                    });
                }
                if self.sidebar_ui.current.borrow().is_some() {
                    items.push(Item {
                        label: "Focus Sidebar".into(),
                        detail: String::new(),
                        selected: false,
                        action: Selection::FocusSidebar,
                    });
                }
                if let Some(action) = self.history_action() {
                    items.push(Item {
                        label: "Load Earlier Messages".into(),
                        detail: format!("{shifted}B"),
                        selected: false,
                        action: Selection::Run(action),
                    });
                }
                if !view.projects.is_empty() {
                    let show = view.archived.is_none();
                    items.push(Item {
                        label: if show {
                            "Show Archived Sessions"
                        } else {
                            "Show Sessions"
                        }
                        .into(),
                        detail: format!("{shifted}H"),
                        selected: false,
                        action: Selection::Run(Action::ShowArchive { show }),
                    });
                }
                for next in [
                    Picker::Sessions,
                    Picker::Projects,
                    Picker::Models,
                    Picker::Efforts,
                ] {
                    let navigation = matches!(next, Picker::Sessions | Picker::Projects);
                    if navigation && (view.projects_disabled || view.projects.is_empty()) {
                        continue;
                    }
                    if !navigation
                        && (view.settings_disabled
                            || view.prompt.is_some()
                            || if next == Picker::Models {
                                view.models.is_empty()
                            } else {
                                view.efforts.is_empty()
                            })
                    {
                        continue;
                    }
                    items.push(Item {
                        label: format!("{}…", next.name()),
                        detail: if next == Picker::Projects {
                            format!("{shifted}P")
                        } else if next == Picker::Sessions {
                            format!("{modifier}P")
                        } else if next == Picker::Models {
                            format!("{shifted}M")
                        } else {
                            format!("{shifted}E")
                        },
                        selected: false,
                        action: Selection::Open(next),
                    });
                }
                items.push(Item {
                    label: "Quit Tau".into(),
                    detail: format!("{modifier}Q"),
                    selected: false,
                    action: Selection::Quit,
                });
            }
            Picker::Projects => {
                for project in &view.projects {
                    items.push(Item {
                        label: project.name.clone(),
                        detail: view
                            .choices
                            .projects
                            .iter()
                            .find(|p| p.value == project.id)
                            .map(|p| p.detail.clone())
                            .unwrap_or_else(|| project.location.clone()),
                        selected: project.id == view.project,
                        action: Selection::Run(Action::ActivateProject {
                            project: project.id.clone(),
                        }),
                    });
                }
            }
            Picker::Sessions => {
                for project in &view.projects {
                    for session in &project.sessions {
                        let session = &session.row;
                        if let Some(choices) = &view.choices.sessions {
                            if !choices.iter().any(|choice| {
                                choice.project == project.id && choice.value == session.id
                            }) {
                                continue;
                            }
                        } else if project.collapsed {
                            continue;
                        }
                        items.push(Item {
                            label: session.title.clone(),
                            detail: if session.selected {
                                "Current".into()
                            } else {
                                session.elapsed.clone()
                            },
                            selected: session.selected,
                            action: Selection::Run(Action::Select {
                                project: project.id.clone(),
                                session: session.id.clone(),
                            }),
                        });
                    }
                }
            }
            Picker::Models | Picker::Efforts => {
                let models = picker == Picker::Models;
                let options = if models { &view.models } else { &view.efforts };
                for choice in options {
                    let target = view.target.clone();
                    let value = choice.value.clone();
                    items.push(Item {
                        label: choice.label.clone(),
                        detail: String::new(),
                        selected: choice.value
                            == if models {
                                &view.choices.model_value
                            } else {
                                &view.choices.effort_value
                            }
                            .as_str(),
                        action: Selection::Run(if models {
                            Action::Model { target, value }
                        } else {
                            Action::Effort { target, value }
                        }),
                    });
                }
            }
        }
        if picker == Picker::Commands {
            items.sort_by_key(|item| command_order(&item.label));
        }
        if picker == Picker::Models {
            items.sort_by_key(|item| match &item.action {
                Selection::Run(Action::Model { value, .. }) => view
                    .choices
                    .models
                    .iter()
                    .position(|m| &m.value == value)
                    .unwrap_or(usize::MAX),
                _ => usize::MAX,
            });
        }
        let query = self.picker_ui.query.as_str();
        if picker != Picker::Efforts || self.picker_ui.nested {
            items.retain(|item| {
                if picker == Picker::Models && !self.picker_ui.nested {
                    let search_text = match &item.action {
                        Selection::Run(Action::Model { value, .. }) => view
                            .choices
                            .models
                            .iter()
                            .find(|model| &model.value == value)
                            .map(|model| model.search_text.as_str())
                            .unwrap_or(""),
                        _ => "",
                    };
                    format!("{} {search_text}", item.label)
                        .to_lowercase()
                        .contains(query)
                } else {
                    query.split_whitespace().all(|token| {
                        fuzzy_match(&item.label, token)
                            || fuzzy_match(self.picker_group(item), token)
                            || match &item.action {
                                Selection::Run(Action::Model { value, .. }) => view
                                    .choices
                                    .models
                                    .iter()
                                    .find(|m| &m.value == value)
                                    .is_some_and(|m| m.search_text.to_lowercase().contains(token)),
                                _ => false,
                            }
                    })
                }
            });
        }
        items
    }

    fn picker_group(&self, item: &Item) -> &str {
        match &item.action {
            Selection::Run(Action::Model { value, .. }) => self
                .view
                .choices
                .models
                .iter()
                .find(|m| &m.value == value)
                .map(|m| m.group.as_str())
                .unwrap_or(""),
            Selection::Run(Action::Select { project, .. }) => self
                .view
                .projects
                .iter()
                .find(|p| &p.id == project)
                .map(|p| p.name.as_str())
                .unwrap_or(""),
            _ => "",
        }
    }

    fn reveal_picker_cursor(&self, picker: Picker) {
        let mut index = self.cursor;
        if matches!(picker, Picker::Models | Picker::Sessions) {
            let mut previous = "";
            for item in self.items(picker).iter().take(self.cursor + 1) {
                let group = self.picker_group(item);
                if !group.is_empty() && group != previous {
                    index += 1;
                    previous = group;
                }
            }
        }
        self.results.scroll_to_item(index);
    }

    fn choose(&mut self, selection: Selection, window: &mut Window, cx: &mut Context<Self>) {
        // Mouse callbacks can outlive the frame that made an action eligible.
        let Some(picker) = self.picker else { return };
        if self.host.is_none()
            || !self
                .items(picker)
                .iter()
                .any(|item| item.action == selection)
        {
            return;
        }
        match selection {
            Selection::OpenWorkspace => {
                self.close_picker(window, cx);
                self.open_workspace(window, cx);
            }
            Selection::OpenRemote => {
                self.close_picker(window, cx);
                self.open_remote(window, cx);
            }
            Selection::Settings => {
                self.close_picker(window, cx);
                self.open_settings(window, cx);
            }
            Selection::AttachFiles => {
                self.close_picker(window, cx);
                self.open_attachments(window, cx);
            }
            Selection::RemoveProject(project) => {
                self.close_picker(window, cx);
                self.remove_project(project, window, cx);
            }
            Selection::Open(picker) => self.open_picker(picker, window, cx),
            Selection::Quit => {
                self.close_picker(window, cx);
                self.request_quit(window, cx);
            }
            Selection::FocusComposer => {
                self.close_picker(window, cx);
                self.focus_editor(window, cx);
            }
            Selection::FocusSidebar => {
                self.close_picker(window, cx);
                if let Some(handle) = self
                    .sidebar_ui
                    .current
                    .borrow()
                    .as_ref()
                    .filter(|h| h.is_rendered(window))
                {
                    handle.focus(window, cx);
                }
            }
            Selection::Find => {
                self.close_picker(window, cx);
                self.open_find(window, cx);
            }
            Selection::Rename => {
                self.close_picker(window, cx);
                self.begin_header_rename(window, cx);
            }
            Selection::ReviewQueue => {
                self.close_picker(window, cx);
                self.review_queue(true, window, cx);
            }
            Selection::Run(action) => {
                self.close_picker(window, cx);
                if matches!(action, Action::Model { .. } | Action::Effort { .. }) {
                    self.focus_editor(window, cx);
                }
                self.dispatch(action, cx);
            }
        }
    }

    pub fn picker_key(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(picker) = self.picker else {
            return false;
        };
        match key {
            "escape" => self.close_picker(window, cx),
            "backspace" | "delete"
                if self.picker_ui.nested && self.search.read(cx).value().is_empty() =>
            {
                self.open_picker(Picker::Commands, window, cx);
            }
            "up" | "down" => {
                self.cursor = next_cursor(
                    self.cursor,
                    self.items(picker).len(),
                    key == "up",
                    picker == Picker::Models && !self.picker_ui.nested,
                );
                self.reveal_picker_cursor(picker);
                cx.notify();
            }
            "enter" => {
                if let Some(action) = self.picker_selection() {
                    self.choose(action, window, cx);
                }
            }
            "tab" if picker == Picker::Efforts && !self.picker_ui.nested => {
                self.close_picker(window, cx)
            }
            "tab" => self.search.update(cx, |input, cx| input.focus(window, cx)),
            _ => return false,
        }
        true
    }

    pub fn picker_selection(&self) -> Option<Selection> {
        let picker = self.picker?;
        self.items(picker)
            .into_iter()
            .nth(self.cursor)
            .map(|item| item.action)
    }

    pub fn keep_picker_selection(&mut self, selection: Option<Selection>) {
        let (Some(picker), Some(selection)) = (self.picker, selection) else {
            return;
        };
        // Live state may remove Stop while the user is reaching for Enter.
        // Never run whatever command moved into that index instead.
        let items = self.items(picker);
        self.cursor = items
            .iter()
            .position(|i| i.action == selection)
            .unwrap_or(usize::MAX);
    }

    pub fn sync_picker(
        &mut self,
        next: &crate::bridge::View,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.picker.is_some()
            && (next.target != self.view.target
                || next.project != self.view.project
                || (matches!(self.picker, Some(Picker::Models | Picker::Efforts))
                    && (next.settings_disabled || next.prompt.is_some())))
        {
            self.close_picker(window, cx);
        }
    }

    pub fn picker_back(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.picker.is_some() && self.picker_ui.nested {
            self.open_picker(Picker::Commands, window, cx);
            true
        } else {
            false
        }
    }

    pub fn palette(
        &self,
        picker: Picker,
        theme: Theme,
        window: &Window,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let anchored = matches!(picker, Picker::Models | Picker::Efforts) && !self.picker_ui.nested;
        let searchable = picker != Picker::Efforts || !anchored;
        let viewport = window.viewport_size();
        let items = self.items(picker);
        let cursor = self.cursor;
        let panel_width = if !anchored {
            px(490.)
        } else if picker == Picker::Models {
            px(300.)
        } else {
            items.iter().fold(
                self.picker_ui.effort_anchor.get().size.width,
                |width, item| {
                    let text = item.label.replace(['\n', '\r'], " ");
                    let run = gpui_kit::TextRun {
                        len: text.len(),
                        font: gpui_kit::font("TauInter"),
                        ..Default::default()
                    };
                    width.max(
                        window
                            .text_system()
                            .shape_line(text.into(), px(11.), &[run], None)
                            .width
                            .ceil()
                            + px(26.),
                    )
                },
            )
        };
        let mut results = div()
            .id("results")
            .test_support()
            .role(Role::ListBox)
            .aria_label(picker.name())
            .track_scroll(&self.results)
            .max_h(if anchored {
                (viewport.height - px(120.) - px(if searchable { 28. } else { 2. }))
                    .min(px(if searchable { 292. } else { 318. }))
                    .max(px(48.))
            } else {
                ((viewport.height * 0.85 - px(32.)).min(px(520.)) - px(37.)).max(px(48.))
            })
            .overflow_y_scroll()
            .p(px(if anchored { 4. } else { 6. }))
            .when(anchored && picker == Picker::Models, |d| d.pt(px(0.)));
        if items.is_empty() {
            let queried = searchable && !self.search.read(cx).value().trim().is_empty();
            let empty = if queried {
                if anchored && picker == Picker::Models {
                    "No matching models"
                } else {
                    "No matches"
                }
            } else {
                match picker {
                    Picker::Commands => "No commands available",
                    Picker::Sessions => "No sessions",
                    Picker::Projects => "No imported projects",
                    Picker::Models => "No models available",
                    Picker::Efforts => "No thinking efforts available",
                }
            };
            results = results.child(
                div()
                    .w_full()
                    .when(!anchored, |d| d.my(px(13.)))
                    .py(px(if anchored { 16. } else { 24. }))
                    .px(px(if anchored { 12. } else { 24. }))
                    .line_height(px(16.))
                    .text_center()
                    .text_size(px(if anchored { 10. } else { 13. }))
                    .text_color(rgb(theme.muted))
                    .child(empty),
            );
        }
        let mut group = String::new();
        for (index, item) in items.into_iter().enumerate() {
            if matches!(picker, Picker::Models | Picker::Sessions) {
                let provider = self.picker_group(&item);
                if !provider.is_empty() && provider != group {
                    group = provider.to_owned();
                    results = results.child(
                        div()
                            .min_w_0()
                            .truncate()
                            .px(px(if anchored { 8. } else { 10. }))
                            .when(anchored, |d| d.h(px(27.)).flex().items_center())
                            .line_height(px(12.))
                            .when(!anchored, |d| d.mt(px(5.)).mb(px(2.)).py(px(4.)))
                            .text_size(px(10.))
                            .text_color(rgb(theme.muted))
                            .child(group.clone()),
                    );
                }
            }
            let context = if picker == Picker::Commands
                && matches!(
                    item.action,
                    Selection::Run(
                        Action::ArchiveActive { .. }
                            | Action::Unarchive { .. }
                            | Action::SetUnread { .. }
                    )
                ) {
                self.view.title.clone()
            } else if let Some(path) = match &item.action {
                Selection::Run(Action::Projects { path, verb, .. }) if verb == "rename" => {
                    Some(path)
                }
                Selection::RemoveProject(path) => Some(path),
                _ => None,
            } {
                self.view
                    .projects_state
                    .items
                    .iter()
                    .find(|p| &p.path == path)
                    .map(|p| {
                        let detail = self
                            .view
                            .choices
                            .projects
                            .iter()
                            .find(|p| &p.value == path)
                            .map(|p| p.detail.as_str())
                            .unwrap_or(path);
                        format!("{} · {detail}", p.name)
                    })
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let shortcut_id = format!(
                "command-shortcut-{}",
                item.label
                    .to_lowercase()
                    .trim_end_matches('…')
                    .replace(' ', "-")
            );
            let action = item.action;
            let button = theme
                .button(("result", index), item.label.clone())
                .tab_stop(false)
                .aria_selected(if anchored {
                    item.selected
                } else {
                    index == cursor
                });
            let label = div().min_w_0().truncate().child(item.label);
            let button = if anchored {
                // A blank detail column still consumes a flex gap and clips compact effort labels.
                theme
                    .option(button, index == cursor, item.selected)
                    .child(label.id("selector-label").test_support().flex_1())
            } else {
                button
                    .rounded(px(4.))
                    .when(index == cursor, |b| b.bg(rgba(theme.selected)))
                    .gap(px(10.))
                    .child(
                        div()
                            .flex()
                            .flex_1()
                            .min_w_0()
                            .items_baseline()
                            .gap(px(8.))
                            .child(label)
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .text_color(rgb(theme.muted))
                                    .text_size(px(11.))
                                    .id(if picker == Picker::Sessions {
                                        "session-detail"
                                    } else {
                                        "option-detail"
                                    })
                                    .test_support()
                                    .when(picker == Picker::Sessions, |d| {
                                        d.role(Role::Label).aria_label(item.detail.clone())
                                    })
                                    .child(if picker == Picker::Commands {
                                        context
                                    } else {
                                        item.detail.clone()
                                    }),
                            ),
                    )
            };
            results = results.child(
                button
                    .w_full()
                    .min_w_0()
                    .h(px(if anchored { 24. } else { 28. }))
                    .text_size(px(if anchored { 11. } else { 12. }))
                    .line_height(px(if anchored { 14. } else { 16. }))
                    .text_color(rgb(theme.text))
                    .justify_start()
                    .px(px(if anchored { 8. } else { 10. }))
                    .when(picker == Picker::Commands && !item.detail.is_empty(), |b| {
                        b.child(
                            div()
                                .id(shortcut_id.clone())
                                .test_support()
                                .flex()
                                .items_center()
                                .flex_shrink_0()
                                .gap(px(2.))
                                .text_size(px(11.))
                                .font_family(MONO)
                                .text_color(rgb(theme.muted))
                                .children(shortcut_keys(&item.detail).into_iter().enumerate().map(
                                    |(index, key)| {
                                        div()
                                            .id(format!("{shortcut_id}-key-{index}"))
                                            .test_support()
                                            .role(Role::Label)
                                            .aria_label(key.to_owned())
                                            .flex_shrink_0()
                                            .child(key.to_owned())
                                    },
                                )),
                        )
                    })
                    .on_mouse_move(cx.listener(move |this, _, _, cx| {
                        if this.cursor != index {
                            this.cursor = index;
                            cx.notify();
                        }
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.choose(action.clone(), window, cx)
                    })),
            );
        }
        let mut panel = div()
            .id("palette")
            .test_support()
            .role(if anchored { Role::Group } else { Role::Dialog })
            .aria_label(picker.name())
            .w(panel_width.min(viewport.width - px(if anchored { 18. } else { 28. })))
            .rounded(px(8.))
            .bg(rgb(theme.raised))
            .when(!anchored || picker != Picker::Models, |d| {
                d.border_1().border_color(theme.border)
            })
            .shadow(vec![if anchored {
                theme.soft_shadow(8., 20.)
            } else {
                theme.strong_shadow().blur_radius(px(18.))
            }])
            .overflow_hidden()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
        if searchable {
            panel = panel.child(
                div()
                    .h(px(if anchored { 28. } else { 35. }))
                    .flex_shrink_0()
                    .text_size(px(if anchored { 11. } else { 13. }))
                    .line_height(px(18.))
                    .flex()
                    .items_center()
                    .px(px(if anchored { 12. } else { 10. }))
                    .gap(px(6.))
                    .when(anchored, |d| {
                        d.rounded_t(px(8.)).bg(rgb(if theme.canvas == 0x10141c {
                            0x080b11
                        } else {
                            0xebeef0
                        }))
                    })
                    .when(!anchored, |d| d.border_b_1().border_color(theme.border))
                    .when(!self.picker_ui.nested && !anchored, |d| {
                        d.child(icon(SEARCH, 12., theme.muted).flex_shrink_0())
                    })
                    .when(self.picker_ui.nested, |d| {
                        d.child(
                            theme
                                .button("picker-back", "Back")
                                .tab_stop(false)
                                .size(px(12.))
                                .child(icon(
                                    include_bytes!("../assets/product-icons/picker-back.svg"),
                                    12.,
                                    theme.muted,
                                ))
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.picker_back(window, cx);
                                })),
                        )
                    })
                    .child(
                        InputBase::new("search")
                            .semantic_owner(self.search.entity_id())
                            .flex_1()
                            .min_w_0()
                            .child(self.search.clone()),
                    ),
            );
        }
        panel = panel.child(results);
        if anchored {
            let anchor = if picker == Picker::Models {
                self.picker_ui.model_anchor.get()
            } else {
                self.picker_ui.effort_anchor.get()
            };
            Positioner::side(anchor)
                .placement(Placement::Top)
                .align(Align::Start)
                .offset(px(5.))
                .margin(px(9.))
                .occlude()
                .child(
                    panel
                        .focus_trap("palette", &self.picker_ui.menu_focus)
                        .tab_stop(false)
                        .on_mouse_down_out(
                            cx.listener(|this, _, window, cx| this.close_picker(window, cx)),
                        ),
                )
                .into_any_element()
        } else {
            div()
                .absolute()
                .inset_0()
                .occlude()
                .flex()
                .justify_center()
                .items_start()
                .pt(viewport.height * 0.15)
                .bg(theme.scrim)
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, window, cx| this.close_picker(window, cx)),
                )
                .child(
                    panel
                        .focus_trap("palette", &self.picker_ui.menu_focus)
                        .tab_stop(false),
                )
                .into_any_element()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ChoicesView, command_order, fuzzy_match, next_cursor, shortcut_keys};

    #[test]
    fn shortcut_keys_match_display_order_and_preserve_named_keys() {
        assert_eq!(shortcut_keys("⌘⇧P"), ["⌘", "⇧", "P"]);
        assert_eq!(shortcut_keys("⌘."), ["⌘", "."]);
        assert_eq!(shortcut_keys("⌘Esc"), ["⌘", "Esc"]);
        assert_eq!(shortcut_keys("Ctrl+Shift+P"), ["Ctrl", "Shift", "P"]);
        assert_eq!(shortcut_keys("Ctrl+Enter"), ["Ctrl", "Enter"]);
        assert!(shortcut_keys("").is_empty());
    }

    #[test]
    fn session_membership_does_not_require_raw_last_active() {
        let choices: ChoicesView = serde_json::from_str(
            r#"{"modelValue":"","effortValue":"","models":[],
            "sessions":[{"project":"project","value":"session"}]}"#,
        )
        .unwrap();
        let sessions = choices.sessions.unwrap();
        assert_eq!(sessions[0].project, "project");
        assert_eq!(sessions[0].value, "session");
    }

    #[test]
    fn supported_commands_follow_palette_order_without_hiding_project_actions() {
        assert!(command_order("Switch Session…") < command_order("Rename Session"));
        assert!(command_order("Show Archived Sessions") < command_order("Collapse Project"));
        assert!(command_order("Rename Project…") < command_order("Focus Composer"));
        assert!(command_order("Remove Project") < command_order("Focus Composer"));
        assert!(command_order("Open Project") < command_order("Switch Session…"));
        assert!(command_order("Settings") < command_order("Quit Tau"));
        assert!(command_order("Choose Model…") < command_order("Stop Pi"));
    }

    #[test]
    fn palette_search_matches_subsequences_case_insensitively() {
        assert!(fuzzy_match("Switch Session", "sws"));
        assert!(fuzzy_match("Switch Session", "SWS"));
        assert!(fuzzy_match(
            "Choose Thinking Effort",
            "CTE".to_lowercase().as_str()
        ));
        assert!(fuzzy_match("Éclair", "écl"));
        assert!(!fuzzy_match("New Session", "stop"));
    }

    #[test]
    fn cursor_handles_empty_and_shrinking_options() {
        assert_eq!(next_cursor(20, 0, false, false), 0);
        assert_eq!(next_cursor(20, 2, false, false), 0);
        assert_eq!(next_cursor(0, 3, true, false), 2);
        assert_eq!(next_cursor(0, 3, true, true), 0);
        assert_eq!(next_cursor(2, 3, false, true), 2);
    }

    #[test]
    fn model_identity_is_not_its_display_name() {
        let choices: ChoicesView = serde_json::from_str(
            r#"{
            "modelValue":"second/model","effortValue":"high",
            "models":[
                {"value":"first/model","label":"Same Name","group":"First","searchText":"model"},
                {"value":"second/model","label":"Same Name","group":"Second","searchText":"model"}
            ]
        }"#,
        )
        .unwrap();
        assert_eq!(
            choices
                .models
                .iter()
                .filter(|model| model.value == choices.model_value)
                .count(),
            1
        );
        assert_eq!(choices.models[1].group, "Second");
    }
}
