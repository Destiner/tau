use gpui_kit::{
    App, Context, Div, KeyBinding, Menu, MenuItem, OsAction, SystemMenuType, Window, base::input,
    prelude::*,
};

use crate::{Tau, bridge::Action};

const APP_NAME: &str = if cfg!(feature = "preview") {
    "Tau GPUI"
} else {
    "Tau"
};
const HIDE_LABEL: &str = if cfg!(feature = "preview") {
    "Hide Tau GPUI"
} else {
    "Hide Tau"
};
const QUIT_LABEL: &str = if cfg!(feature = "preview") {
    "Quit Tau GPUI"
} else {
    "Quit Tau"
};

gpui_kit::actions!(
    tau_app_menu,
    [
        NewSession,
        OpenLocalProject,
        OpenRemoteProject,
        Settings,
        CheckForUpdates,
        Quit,
        CloseWindow,
        Hide,
        HideOthers,
        Minimize,
        Zoom,
        Fullscreen
    ]
);

/// Call once after Kit initialization. Linux keeps its existing keymap and chrome.
pub fn install(cx: &mut App) {
    if !cfg!(target_os = "macos") {
        return;
    }
    cx.bind_keys([
        KeyBinding::new("cmd-n", NewSession, None),
        KeyBinding::new("cmd-o", OpenLocalProject, None),
        KeyBinding::new("cmd-alt-o", OpenRemoteProject, None),
        KeyBinding::new("cmd-,", Settings, None),
        KeyBinding::new("cmd-q", Quit, None),
        KeyBinding::new("cmd-w", CloseWindow, None),
        KeyBinding::new("cmd-h", Hide, None),
        KeyBinding::new("cmd-alt-h", HideOthers, None),
        KeyBinding::new("cmd-m", Minimize, None),
        KeyBinding::new("ctrl-cmd-f", Fullscreen, None),
    ]);
}

#[derive(Clone, Copy)]
struct Availability {
    update: Option<(&'static str, bool)>,
    active: bool,
    blocked: bool,
    connected: bool,
    navigating: bool,
    has_project: bool,
    projects_disabled: bool,
    workspace_blocked: bool,
    remote_enabled: bool,
    extension_prompt: bool,
}

impl Availability {
    fn available(self) -> bool {
        self.active
            && !self.blocked
            && self.connected
            && !self.navigating
            && !self.projects_disabled
    }

    fn new_session(self) -> bool {
        self.available() && self.has_project
    }

    fn open_project(self) -> bool {
        self.available() && !self.workspace_blocked
    }

    fn open_remote(self) -> bool {
        self.open_project() && self.remote_enabled
    }

    fn settings(self) -> bool {
        self.available() && !self.extension_prompt
    }
}

fn menus(state: Availability, fullscreen: bool) -> Vec<Menu> {
    vec![
        Menu::new(APP_NAME).items(
            state
                .update
                .map(|(label, enabled)| {
                    MenuItem::action(label, CheckForUpdates).disabled(!state.settings() || !enabled)
                })
                .into_iter()
                .chain([
                    MenuItem::action("Settings…", Settings).disabled(!state.settings()),
                    MenuItem::separator(),
                    MenuItem::os_submenu("Services", SystemMenuType::Services),
                    MenuItem::separator(),
                    MenuItem::action(HIDE_LABEL, Hide).disabled(!state.active),
                    MenuItem::action("Hide Others", HideOthers).disabled(!state.active),
                    MenuItem::separator(),
                    MenuItem::action(QUIT_LABEL, Quit).disabled(!state.active),
                ]),
        ),
        Menu::new("File").items([
            MenuItem::action("New Session", NewSession).disabled(!state.new_session()),
            MenuItem::action("Open Local Project…", OpenLocalProject)
                .disabled(!state.open_project()),
            MenuItem::action("Open Remote Project…", OpenRemoteProject)
                .disabled(!state.open_remote()),
            MenuItem::separator(),
            MenuItem::action("Close Window", CloseWindow).disabled(!state.active),
        ]),
        // Use the input engine's own actions, not root-level clipboard handlers:
        // the focused field owns selection, undo history, and modal containment.
        Menu::new("Edit").items([
            MenuItem::os_action("Undo", input::Undo, OsAction::Undo),
            MenuItem::os_action("Redo", input::Redo, OsAction::Redo),
            MenuItem::separator(),
            MenuItem::os_action("Cut", input::Cut, OsAction::Cut),
            MenuItem::os_action("Copy", input::Copy, OsAction::Copy),
            MenuItem::os_action("Paste", input::Paste, OsAction::Paste),
            MenuItem::os_action("Select All", input::SelectAll, OsAction::SelectAll),
        ]),
        Menu::new("View").items([MenuItem::action(
            if fullscreen {
                "Exit Full Screen"
            } else {
                "Enter Full Screen"
            },
            Fullscreen,
        )
        .disabled(!state.active)]),
        Menu::new("Window").items([
            MenuItem::action("Minimize", Minimize).disabled(!state.active),
            MenuItem::action("Zoom", Zoom).disabled(!state.active),
            MenuItem::separator(),
            MenuItem::action("Close Window", CloseWindow).disabled(!state.active),
        ]),
    ]
}

impl Tau {
    fn app_menu_availability(&self, window: &Window, cx: &App) -> Availability {
        Availability {
            #[cfg(feature = "app")]
            update: self.updates.menu(),
            #[cfg(not(feature = "app"))]
            update: None,
            active: window.is_window_active(),
            blocked: self.header_ui.renaming()
                || self.feature_modal()
                || self.quit_open()
                || self.feedback_modal_open()
                || self.projects_open()
                || self.picker.is_some()
                || self.viewer.is_some()
                || self.menu.is_some()
                || self.composing(cx),
            connected: self.host.is_some(),
            navigating: self.pending_navigation > self.view.ack,
            has_project: !self.view.project.is_empty()
                && self
                    .view
                    .projects
                    .iter()
                    .any(|project| project.id == self.view.project),
            projects_disabled: self.view.projects_disabled,
            workspace_blocked: self.workspace_entry_blocked(),
            remote_enabled: self.view.remote.enabled,
            extension_prompt: self.view.prompt.is_some(),
        }
    }

    /// Attach once to the Tau root on every render. Actions remain available for
    /// synthetic Linux dispatch, but native menus are installed only on macOS.
    pub fn app_menu_root(&self, root: Div, window: &mut Window, cx: &mut Context<Self>) -> Div {
        // A background window must not overwrite the foreground window's menu.
        if cfg!(target_os = "macos") && window.is_window_active() {
            cx.set_menus(menus(
                self.app_menu_availability(window, cx),
                window.is_fullscreen(),
            ));
        }
        #[cfg(feature = "app")]
        let root = root.on_action(cx.listener(|this, _: &CheckForUpdates, window, cx| {
            if this.app_menu_availability(window, cx).settings() {
                this.update_action(window, cx);
            }
        }));
        root.on_action(cx.listener(Self::app_menu_new_session))
            .on_action(cx.listener(|this, _: &OpenLocalProject, window, cx| {
                if this.app_menu_availability(window, cx).open_project() {
                    this.open_workspace(window, cx);
                }
            }))
            .on_action(cx.listener(|this, _: &OpenRemoteProject, window, cx| {
                if this.app_menu_availability(window, cx).open_remote() {
                    this.open_remote(window, cx);
                }
            }))
            .on_action(cx.listener(Self::app_menu_settings))
            .on_action(cx.listener(Self::app_menu_quit))
            .on_action(cx.listener(Self::app_menu_close))
            .on_action(cx.listener(|_, _: &Hide, window, cx| {
                if window.is_window_active() {
                    cx.hide();
                }
            }))
            .on_action(cx.listener(|_, _: &HideOthers, window, cx| {
                if window.is_window_active() {
                    cx.hide_other_apps();
                }
            }))
            .on_action(cx.listener(|_, _: &Minimize, window, _| {
                if window.is_window_active() {
                    window.minimize_window();
                }
            }))
            .on_action(cx.listener(|_, _: &Zoom, window, _| {
                if window.is_window_active() {
                    window.zoom_window();
                }
            }))
            .on_action(cx.listener(|_, _: &Fullscreen, window, _| {
                if window.is_window_active() {
                    window.toggle_fullscreen();
                }
            }))
    }

    fn app_menu_new_session(
        &mut self,
        _: &NewSession,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Recheck at delivery; a menu may have been open while the host or
        // session changed. Capture no project/session in native menu closures.
        if !self.app_menu_availability(window, cx).new_session() {
            return;
        }
        self.dispatch(
            Action::New {
                project: self.view.project.clone(),
            },
            cx,
        );
        self.focus_editor(window, cx);
    }

    fn app_menu_settings(&mut self, _: &Settings, window: &mut Window, cx: &mut Context<Self>) {
        if self.app_menu_availability(window, cx).settings() {
            self.open_settings(window, cx);
        }
    }

    fn app_menu_quit(&mut self, _: &Quit, window: &mut Window, cx: &mut Context<Self>) {
        if window.is_window_active() {
            self.request_quit(window, cx);
        }
    }

    fn app_menu_close(&mut self, _: &CloseWindow, window: &mut Window, cx: &mut Context<Self>) {
        // Tau currently has one window; close must use the same in-progress
        // guard as Quit, not remove_window or a global cx.quit handler.
        if window.is_window_active() {
            self.request_quit(window, cx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready() -> Availability {
        Availability {
            update: None,
            active: true,
            blocked: false,
            connected: true,
            navigating: false,
            has_project: true,
            projects_disabled: false,
            workspace_blocked: false,
            remote_enabled: true,
            extension_prompt: false,
        }
    }

    #[test]
    fn identity_matches_the_build() {
        let expected = if cfg!(feature = "preview") {
            ("Tau GPUI", "Hide Tau GPUI", "Quit Tau GPUI")
        } else {
            ("Tau", "Hide Tau", "Quit Tau")
        };
        assert_eq!((APP_NAME, HIDE_LABEL, QUIT_LABEL), expected);
    }

    #[test]
    fn stale_or_modal_delivery_is_inert() {
        for state in [
            Availability {
                active: false,
                ..ready()
            },
            Availability {
                blocked: true,
                ..ready()
            },
            Availability {
                connected: false,
                ..ready()
            },
        ] {
            assert!(!state.new_session());
            assert!(!state.open_project());
            assert!(!state.open_remote());
            assert!(!state.settings());
        }
        assert!(
            !Availability {
                navigating: true,
                ..ready()
            }
            .new_session()
        );
        assert!(
            !Availability {
                has_project: false,
                ..ready()
            }
            .new_session()
        );
        assert!(
            !Availability {
                projects_disabled: true,
                ..ready()
            }
            .new_session()
        );
        assert!(
            Availability {
                has_project: false,
                ..ready()
            }
            .settings()
        );
        for state in [
            Availability {
                navigating: true,
                ..ready()
            },
            Availability {
                projects_disabled: true,
                ..ready()
            },
            Availability {
                extension_prompt: true,
                ..ready()
            },
        ] {
            assert!(!state.settings());
            let menu = menus(state, false);
            assert!(menu[0].items[0].is_disabled());
        }
        // Extension prompts forbid Settings, not starting a new session.
        assert!(
            Availability {
                extension_prompt: true,
                ..ready()
            }
            .new_session()
        );
        assert!(ready().new_session());
        assert!(ready().settings());
    }

    #[test]
    fn file_menu_can_open_the_first_project() {
        let empty = Availability {
            has_project: false,
            ..ready()
        };
        let file = &menus(empty, false)[1];
        assert!(file.items[0].is_disabled());
        assert!(matches!(&file.items[1], MenuItem::Action { action, .. }
            if action.as_any().is::<OpenLocalProject>() && !file.items[1].is_disabled()));
        assert!(matches!(&file.items[2], MenuItem::Action { action, .. }
            if action.as_any().is::<OpenRemoteProject>() && !file.items[2].is_disabled()));
        let local = Availability {
            remote_enabled: false,
            ..empty
        };
        assert!(local.open_project());
        assert!(!local.open_remote());
        let busy = Availability {
            workspace_blocked: true,
            ..empty
        };
        assert!(!busy.open_project());
        assert!(!busy.open_remote());
    }

    #[test]
    fn native_menu_reuses_input_actions_and_guarded_quit() {
        let menus = menus(ready(), false);
        assert_eq!(
            menus
                .iter()
                .map(|menu| menu.name.as_ref())
                .collect::<Vec<_>>(),
            [
                if cfg!(feature = "preview") {
                    "Tau GPUI"
                } else {
                    "Tau"
                },
                "File",
                "Edit",
                "View",
                "Window",
            ]
        );
        assert!(menus[0].items.iter().any(|item| matches!(item,
            MenuItem::Action { action, .. } if action.as_any().is::<Quit>())));
        assert!(matches!(&menus[2].items[0],
            MenuItem::Action { action, os_action: Some(OsAction::Undo), .. }
                if action.as_any().is::<input::Undo>()));
        let unavailable = menus_for_inactive();
        assert!(unavailable[1].items[0].is_disabled());
    }

    fn menus_for_inactive() -> Vec<Menu> {
        menus(
            Availability {
                active: false,
                ..ready()
            },
            false,
        )
    }
}
