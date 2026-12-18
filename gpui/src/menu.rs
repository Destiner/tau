use std::{cell::Cell, rc::Rc};

use gpui_kit::{
    Anchor, AnyElement, App, Context, CursorStyle, Div, Entity, FocusHandle, Focusable,
    KeyDownEvent, MouseButton, MouseDownEvent, Pixels, Point, Role, TestSupportExt, Window,
    anchored,
    base::input::{Copy as CopyText, Cut, InputBaseState, InputModeKind, Paste},
    base::{ElementExt, FocusTrapElement},
    div,
    prelude::*,
    px, rgb, rgba,
};

use crate::{
    Tau,
    bridge::{Action, View},
    theme::Theme,
};

#[derive(Clone, Copy, PartialEq)]
enum Command {
    New,
    OpenLocal,
    OpenRemote,
    Rename,
    Remove,
    Read,
    Unread,
    Archive,
    Cut,
    Copy,
    Paste,
}

impl Command {
    fn row(self) -> (&'static str, &'static str, &'static str) {
        let mac = crate::shortcuts::apple();
        match self {
            Self::New => ("new", "New Session", if mac { "⌘N" } else { "Ctrl+N" }),
            Self::OpenLocal => ("open-local", "Open Local Project", ""),
            Self::OpenRemote => ("open-remote", "Open Remote Project", ""),
            Self::Rename => ("rename", "Rename Project…", ""),
            Self::Remove => ("remove", "Remove Project", ""),
            Self::Read => (
                "read",
                "Mark as Read",
                if mac { "⌘⇧U" } else { "Ctrl+Shift+U" },
            ),
            Self::Unread => (
                "read",
                "Mark as Unread",
                if mac { "⌘⇧U" } else { "Ctrl+Shift+U" },
            ),
            Self::Archive => (
                "archive",
                "Archive Session",
                if mac { "⌘⇧A" } else { "Ctrl+Shift+A" },
            ),
            Self::Cut => ("cut", "Cut", ""),
            Self::Copy => ("copy", "Copy", ""),
            Self::Paste => ("paste", "Paste", ""),
        }
    }
}

pub fn row_menu(
    row: Div,
    trigger: FocusHandle,
    project: String,
    session: Option<String>,
    cx: &Context<Tau>,
) -> Div {
    let anchor = Rc::new(Cell::new(Point::default()));
    let bottom = anchor.clone();
    let target = move || match &session {
        Some(id) => Target::Session(project.clone(), id.clone()),
        None => Target::Project(project.clone()),
    };
    let pointer = target.clone();
    let origin = trigger.clone();
    row.on_prepaint(move |bounds, _, _| bottom.set(bounds.bottom_left()))
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |this, event: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                window.prevent_default();
                this.show_menu(pointer(), origin.clone(), event.position, false, window, cx);
            }),
        )
        .on_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
            let key = &event.keystroke;
            if !event.is_held
                && (key.key == "menu"
                    || (key.key == "f10"
                        && key.modifiers.shift
                        && key.modifiers.number_of_modifiers() == 1))
            {
                cx.stop_propagation();
                window.prevent_default();
                this.show_menu(target(), trigger.clone(), anchor.get(), true, window, cx);
            }
        }))
}

enum Target {
    OpenProject,
    Project(String),
    Session(String, String),
    Text {
        selection: bool,
        valid: Box<dyn Fn(&App) -> bool>,
    },
}

impl Target {
    fn rows(&self, view: &View, cx: &App) -> Vec<(Command, bool)> {
        match self {
            Self::OpenProject => {
                if !view.remote.enabled
                    || view.remote.open
                    || view.projects_disabled
                    || view.projects_state.disabled
                    || view.projects_state.rename.is_some()
                    || !view.workspace.mode.is_empty()
                {
                    vec![]
                } else {
                    vec![(Command::OpenLocal, true), (Command::OpenRemote, true)]
                }
            }
            Self::Text { selection, valid } if valid(cx) => vec![
                (Command::Cut, *selection),
                (Command::Copy, *selection),
                (Command::Paste, true),
            ],
            _ if view.projects_disabled
                || view.projects_state.disabled
                || view.archived.is_some() =>
            {
                vec![]
            }
            Self::Project(path) if view.projects.iter().any(|p| &p.id == path) => {
                vec![
                    (Command::New, true),
                    (Command::Rename, true),
                    (Command::Remove, true),
                ]
            }
            Self::Session(project, session) => {
                let Some(row) = view
                    .projects
                    .iter()
                    .find(|p| &p.id == project)
                    .and_then(|p| p.sessions.iter().find(|s| &s.row.id == session))
                else {
                    return vec![];
                };
                let mut items = vec![(
                    if row.unread {
                        Command::Read
                    } else {
                        Command::Unread
                    },
                    true,
                )];
                if row.can_archive {
                    items.push((Command::Archive, true));
                }
                items
            }
            _ => vec![],
        }
    }
}

pub struct Menu {
    target: Target,
    owner: String,
    form: Option<String>,
    prompt: Option<String>,
    position: Point<Pixels>,
    focus: FocusHandle,
    trigger: FocusHandle,
    origin: Option<FocusHandle>,
    rows: Vec<(Command, bool)>,
    cursor: Option<usize>,
}

impl Menu {
    fn current(&self, view: &View, window: &Window, cx: &App) -> bool {
        self.owner == view.target
            && self.form.as_ref() == view.projects_state.rename.as_ref().map(|f| &f.token)
            && self.prompt.as_ref() == view.prompt.as_ref().map(|p| &p.id)
            && self.trigger.is_rendered(window)
            && !view.feedback_state.modal
            && self.rows == self.target.rows(view, cx)
    }

    fn step(&mut self, up: bool) {
        let n = self.rows.len();
        let mut index = self.cursor.unwrap_or(if up { 0 } else { n - 1 });
        for _ in 0..n {
            index = (index + if up { n - 1 } else { 1 }) % n;
            if self.rows[index].1 {
                self.cursor = Some(index);
                return;
            }
        }
    }
}

pub fn text_menu<M: InputModeKind>(
    input: gpui_kit::base::InputBase,
    field: &Entity<InputBaseState<M>>,
    cx: &Context<Tau>,
) -> gpui_kit::base::InputBase {
    let field = field.clone();
    // Handle the press before Kit moves the caret, including right-clicks
    // in the blank space after a selection.
    input.capture_any_mouse_down(
        cx.listener(move |this, event: &MouseDownEvent, window, cx| {
            if event.button != MouseButton::Right {
                return;
            }
            let state = field.read(cx);
            if !state.is_editable() || state.is_composing() {
                return;
            }
            let trigger = field.focus_handle(cx);
            let value = state.value();
            let selections = state.selections();
            let selection = state.is_copyable();
            cx.stop_propagation();
            window.prevent_default();
            let weak = field.downgrade();
            let target = Target::Text {
                selection,
                valid: Box::new(move |cx| {
                    weak.upgrade().is_some_and(|field| {
                        let state = field.read(cx);
                        state.is_editable()
                            && !state.is_composing()
                            && state.value() == value
                            && state.selections() == selections
                    })
                }),
            };
            this.show_menu(target, trigger, event.position, false, window, cx);
            if let Some(menu) = &this.menu {
                field.update(cx, |input, cx| {
                    input.set_selection_focus(Some(menu.focus.clone()), cx)
                });
            }
        }),
    )
}

impl Tau {
    pub fn open_project_menu_open(&self) -> bool {
        self.menu
            .as_ref()
            .is_some_and(|menu| matches!(menu.target, Target::OpenProject))
    }

    pub fn show_open_project_menu(
        &mut self,
        trigger: FocusHandle,
        position: Point<Pixels>,
        keyboard: bool,
        last: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.show_menu(Target::OpenProject, trigger, position, keyboard, window, cx);
        if last
            && let Some(menu) = &mut self.menu
            && matches!(menu.target, Target::OpenProject)
        {
            menu.cursor = Some(menu.rows.len() - 1);
        }
    }

    fn show_menu(
        &mut self,
        target: Target,
        trigger: FocusHandle,
        position: Point<Pixels>,
        keyboard: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.host.is_none()
            || self.menu.is_some()
            || self.quit_open()
            || self.feedback_modal_open()
            || self.picker.is_some()
            || (!matches!(target, Target::Text { .. }) && self.projects_open())
        {
            return;
        }
        let rows = target.rows(&self.view, cx);
        if rows.is_empty() {
            return;
        }
        self.hints.dismiss();
        self.queue_ui.hide_preview();
        let focus = cx.focus_handle();
        let origin = window.focused(cx);
        focus.focus(window, cx);
        self.menu = Some(Menu {
            target,
            position,
            trigger,
            origin,
            focus,
            rows,
            owner: self.view.target.clone(),
            form: self
                .view
                .projects_state
                .rename
                .as_ref()
                .map(|f| f.token.clone()),
            prompt: self.view.prompt.as_ref().map(|p| p.id.clone()),
            cursor: keyboard.then_some(0),
        });
        cx.notify();
    }

    pub fn sync_menu(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        if self
            .menu
            .as_ref()
            .is_some_and(|m| !m.current(next, window, cx))
        {
            self.close_menu(false, window, cx);
        }
    }

    pub fn close_menu(&mut self, escape: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(menu) = self.menu.take() else { return };
        if menu.focus.is_focused(window) && !self.quit_open() && !self.feedback_modal_open() {
            let focus =
                if escape || matches!(menu.target, Target::Text { .. } | Target::OpenProject) {
                    Some(menu.trigger)
                } else {
                    menu.origin
                };
            if let Some(handle) = focus.filter(|f| f.is_rendered(window)) {
                handle.focus(window, cx);
            } else {
                self.focus_editor(window, cx);
            }
        }
        cx.notify();
    }

    fn choose_menu(&mut self, command: Command, window: &mut Window, cx: &mut Context<Self>) {
        let Some(menu) = &self.menu else { return };
        if self.host.is_none()
            || self.quit_open()
            || self.feedback_modal_open()
            || !menu.current(&self.view, window, cx)
            || !menu.rows.contains(&(command, true))
        {
            self.close_menu(false, window, cx);
            return;
        }
        let action = match (&menu.target, command) {
            (Target::OpenProject, Command::OpenLocal | Command::OpenRemote) => {
                // Restore the persistent trigger before the next dialog records its origin.
                self.close_menu(true, window, cx);
                if command == Command::OpenRemote {
                    self.open_remote(window, cx);
                } else {
                    self.open_workspace(window, cx);
                }
                return;
            }
            (Target::Project(path), Command::Remove) => {
                let path = path.clone();
                self.close_menu(false, window, cx);
                self.remove_project(path, window, cx);
                return;
            }
            (Target::Project(path), Command::New | Command::Rename) => Action::Projects {
                path: path.clone(),
                target: menu.owner.clone(),
                verb: if command == Command::New {
                    "new"
                } else {
                    "rename"
                }
                .into(),
                value: String::new(),
                token: String::new(),
            },
            (Target::Session(project, session), Command::Read | Command::Unread) => {
                Action::SetUnread {
                    project: project.clone(),
                    session: session.clone(),
                    unread: command == Command::Unread,
                }
            }
            (Target::Session(project, session), Command::Archive) => Action::Archive {
                project: project.clone(),
                session: session.clone(),
            },
            (Target::Text { .. }, _) => {
                let Some(menu) = self.menu.take() else { return };
                menu.trigger.focus(window, cx);
                cx.notify();
                // Paste routes through the composer's attachment listener. Release
                // this entity update before dispatching back through the focus tree.
                let entity = cx.weak_entity();
                window.defer(cx, move |window, cx| {
                    let Some(entity) = entity.upgrade() else {
                        return;
                    };
                    let this = entity.read(cx);
                    if this.host.is_none()
                        || this.quit_open()
                        || this.menu.is_some()
                        || !menu.trigger.is_focused(window)
                        || !menu.current(&this.view, window, cx)
                    {
                        return;
                    }
                    match command {
                        Command::Cut => menu.trigger.dispatch_action(&Cut, window, cx),
                        Command::Copy => menu.trigger.dispatch_action(&CopyText, window, cx),
                        Command::Paste => menu.trigger.dispatch_action(&Paste, window, cx),
                        _ => {}
                    }
                });
                return;
            }
            _ => return,
        };
        self.close_menu(false, window, cx);
        if command == Command::Archive {
            self.focus_editor(window, cx);
        }
        self.dispatch(action, cx);
    }

    pub fn menu_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(menu) = &mut self.menu else {
            return false;
        };
        let key = &event.keystroke;
        match key.key.as_str() {
            "escape" => self.close_menu(true, window, cx),
            "up" | "down" | "home" | "end" => {
                if matches!(key.key.as_str(), "home" | "end") {
                    menu.cursor = None
                }
                menu.step(matches!(key.key.as_str(), "up" | "end"));
                cx.notify();
            }
            "enter" | "space" if !event.is_held => {
                if let Some(index) = menu.cursor {
                    let command = menu.rows[index].0;
                    self.choose_menu(command, window, cx);
                }
            }
            _ => {}
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn context_menu(
        &self,
        theme: Theme,
        window: &Window,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        let menu = self.menu.as_ref()?;
        let text = matches!(menu.target, Target::Text { .. });
        let project = matches!(menu.target, Target::Project(_));
        let open = matches!(menu.target, Target::OpenProject);
        let panel_id = if open {
            "open-project-menu"
        } else if text {
            "text-menu"
        } else {
            "projects-dialog"
        };
        let label = match menu.target {
            Target::OpenProject => "Open Project",
            Target::Project(_) => "Project Actions",
            Target::Session(..) => "Session Actions",
            Target::Text { .. } => "Text Actions",
        };
        let mut width = px(if open { 176. } else { 152. });
        let mut panel = div()
            .id(panel_id)
            .test_support()
            .role(Role::Menu)
            .aria_label(label)
            .focus_trap(panel_id, &menu.focus)
            .tab_stop(false)
            .max_h(window.viewport_size().height - px(12.))
            .overflow_y_scroll()
            .bg(rgb(theme.raised))
            .text_color(rgb(theme.text))
            .border_1()
            .border_color(theme.border)
            .p(px(4.))
            .rounded(px(8.))
            .shadow(vec![theme.soft_shadow(8., 20.)])
            .flex()
            .flex_col()
            .occlude()
            .on_any_mouse_down(|_, _, cx| cx.stop_propagation());
        for (i, &(command, enabled)) in menu.rows.iter().enumerate() {
            let (id, title, shortcut) = command.row();
            let measure = |s: &'static str| {
                let run = gpui_kit::TextRun {
                    len: s.len(),
                    font: gpui_kit::font("TauInter"),
                    ..Default::default()
                };
                window
                    .text_system()
                    .shape_line(s.into(), px(11.), &[run], None)
                    .width
            };
            let icon_width = if project { 19. } else { 0. };
            let keys_width = if shortcut.is_empty() {
                px(0.)
            } else {
                px(16.) + measure(shortcut)
            };
            width = width.max((px(26. + icon_width) + measure(title) + keys_width).ceil());
            let identity = menu.focus.clone();
            panel = panel.child(
                theme
                    .button(
                        if open {
                            id.to_owned()
                        } else {
                            format!("{}-action-{id}", if text { "text" } else { "project" })
                        },
                        title,
                    )
                    .role(Role::MenuItem)
                    .cursor(CursorStyle::Arrow)
                    .rounded(px(6.))
                    .disabled(!enabled)
                    .focusable(false)
                    .when(!enabled, |b| b.text_color(rgb(theme.faint)))
                    .when(Some(i) == menu.cursor, |b| b.bg(rgba(theme.hover)))
                    .justify_start()
                    .w_full()
                    .h(px(24.))
                    .px(px(8.))
                    .text_size(px(11.))
                    .line_height(px(14.))
                    .on_mouse_move(cx.listener(move |this, _, _, cx| {
                        if enabled
                            && let Some(menu) = &mut this.menu
                            && menu.cursor != Some(i)
                        {
                            menu.cursor = Some(i);
                            cx.notify();
                        }
                    }))
                    .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                        if !hovered
                            && let Some(menu) = &mut this.menu
                            && menu.cursor == Some(i)
                        {
                            menu.cursor = None;
                            cx.notify();
                        }
                    }))
                    .when(project, |b| {
                        b.child(
                            theme
                                .control_icon(
                                    if command == Command::Remove {
                                        include_bytes!("../assets/product-icons/trash.svg")
                                    } else {
                                        include_bytes!(
                                            "../assets/product-icons/menu-note-pencil.svg"
                                        )
                                    },
                                    11.,
                                    if command == Command::Remove {
                                        theme.danger
                                    } else {
                                        theme.text
                                    },
                                )
                                .flex_shrink_0()
                                .mr(px(8.)),
                        )
                    })
                    .child(div().whitespace_nowrap().child(title))
                    .when(!shortcut.is_empty(), |b| {
                        b.child(
                            div()
                                .ml_auto()
                                .pl(px(16.))
                                .flex_shrink_0()
                                .text_color(rgb(theme.muted))
                                .child(shortcut),
                        )
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if this.menu.as_ref().is_some_and(|m| m.focus == identity) {
                            this.choose_menu(command, window, cx);
                        }
                    })),
            );
        }
        Some(
            div()
                .absolute()
                .inset_0()
                .occlude()
                .on_any_mouse_down(cx.listener(|this, _, window, cx| {
                    this.close_menu(false, window, cx);
                    cx.stop_propagation();
                }))
                .child(
                    anchored()
                        .anchor(if open {
                            Anchor::BottomLeft
                        } else {
                            Anchor::TopLeft
                        })
                        .position(menu.position)
                        .snap_to_window_with_margin(px(6.))
                        .child(panel.w(width)),
                )
                .into_any_element(),
        )
    }
}
