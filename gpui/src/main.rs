mod app_menu;
mod attachments;
mod backend;
mod bridge;
mod checklist;
mod code;
mod composer;
mod composer_focus;
mod diagram;
mod drafts;
mod extension;
mod feedback;
mod files;
mod find;
mod header;
#[cfg(all(feature = "app", target_os = "macos"))]
mod mac_quit;
mod markdown;
mod menu;
mod picker;
mod projects;
mod queue;
mod quit;
mod raster;
mod recovery_file;
mod remote;
mod scroll;
mod settings;
mod shortcuts;
mod sidebar;
#[cfg(feature = "smoke")]
mod smoke;
#[cfg(feature = "smoke")]
mod smoke_window;
mod spinner;
mod theme;
mod tooltip;
mod transcript;
mod ui;
#[cfg(feature = "app")]
mod update;
mod update_ui;
mod viewer;
mod workspace;

use bridge::{Action, Host, View};
use gpui_kit::{
    App, Bounds, Context, Entity, KeyDownEvent, ScrollHandle, TitlebarOptions, Window,
    WindowBounds, WindowOptions,
    base::input::{InputAccessibility, InputEvent, InputState, TextareaState},
    point,
    prelude::*,
    px, size,
};
use picker::Picker;
use theme::Theme;

#[derive(Clone, Copy, PartialEq)]
enum HostPhase {
    Starting,
    Running,
    Stopping,
    Quitting,
    Stopped,
    Unsafe,
}

struct Tau {
    host: Option<Host>,
    host_epoch: u64,
    host_phase: HostPhase,
    root_focus: gpui_kit::FocusHandle,
    view: View,
    editor: Entity<TextareaState>,
    last_edit: u64,
    pending_send: u64,
    pending_navigation: u64,
    transcript: ScrollHandle,
    queue_ui: queue::QueueUi,
    hints: tooltip::Hints,
    picker: Option<Picker>,
    search: Entity<InputState>,
    cursor: usize,
    results: ScrollHandle,
    picker_ui: picker::PickerUi,
    projects_ui: projects::ProjectsUi,
    menu: Option<menu::Menu>,
    diagrams: diagram::Diagrams,
    viewer: Option<viewer::Viewer>,
    sidebar_ui: sidebar::SidebarUi,
    scroll_ui: scroll::ScrollUi,
    expanded_activities: std::collections::VecDeque<String>,
    quit_ui: quit::QuitUi,
    #[cfg(feature = "app")]
    updates: update::Updates,
    update_ui: update_ui::UpdateUi,
    feedback_ui: feedback::FeedbackUi,
    extension_ui: extension::ExtensionUi,
    composer_ui: composer::ComposerUi,
    find_ui: find::FindUi,
    header_ui: header::HeaderUi,
    workspace_ui: workspace::WorkspaceUi,
    remote_ui: remote::RemoteUi,
    settings_ui: settings::SettingsUi,
    attachments_ui: attachments::AttachmentsUi,
    files_ui: files::FilesUi,
}

impl Tau {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let root_focus = cx.focus_handle();
        root_focus.focus(window, cx);
        gpui_kit::component::Theme::sync_system_appearance(Some(window), cx);
        let theme = Theme::for_window(window, cx);
        let editor = cx.new(|cx| {
            let mut state = TextareaState::new(window, cx)
                .submit_on_enter(true)
                .placeholder("Message π")
                .auto_grow(4, 10);
            state.set_editor_style(theme.editor());
            state.set_accessibility(
                InputAccessibility::new(Some(gpui_kit::Role::MultilineTextInput))
                    .with_label(Some("Message Pi".into())),
            );
            state
        });
        cx.subscribe_in(
            &editor,
            window,
            |this, editor, event, window, cx| match *event {
                InputEvent::Change => {
                    let text = editor.read(cx).value().to_string();
                    this.dispatch(
                        Action::Edit {
                            owner: this.view.owner.clone(),
                            after_send: this.pending_send > this.view.ack
                                && this.pending_send > this.last_edit,
                            text,
                        },
                        cx,
                    );
                    cx.notify();
                }
                InputEvent::PressEnter {
                    secondary,
                    shift: false,
                } => this.submit(secondary, window, cx),
                _ => {}
            },
        )
        .detach();
        let search = cx.new(|cx| {
            let mut input = InputState::new(window, cx).placeholder("Search…");
            input.set_editor_style(theme.editor());
            input
        });
        cx.subscribe(&search, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.filter_picker(cx);
                cx.notify();
            }
        })
        .detach();
        cx.observe_window_appearance(window, |_, window, cx| {
            gpui_kit::component::Theme::sync_system_appearance(Some(window), cx);
        })
        .detach();
        cx.observe_global_in::<gpui_kit::component::Theme>(window, |this, window, cx| {
            let theme = Theme::for_window(window, cx);
            this.editor
                .update(cx, |e, _| e.set_editor_style(theme.editor()));
            this.restyle_search(theme, cx);
            this.extension_ui.restyle(theme, cx);
            this.refresh_header_theme(window, cx);
            this.projects_ui.restyle(theme, cx);
            cx.notify();
        })
        .detach();
        cx.observe_window_activation(window, |this, window, cx| {
            if !window.is_window_active() {
                this.close_menu(false, window, cx);
                this.sidebar_ui.stop_resize();
                this.sidebar_ui.cancel_drag();
                this.dispatch(Action::HoldSessions { hold: false }, cx);
                this.queue_ui.hide_preview();
                this.hints.dismiss();
            }
            cx.notify();
        })
        .detach();

        let mut this = Self {
            host: None,
            host_epoch: 0,
            host_phase: HostPhase::Starting,
            root_focus,
            view: View::default(),
            editor,
            last_edit: 0,
            pending_send: 0,
            pending_navigation: 0,
            transcript: ScrollHandle::new(),
            queue_ui: queue::QueueUi::new(cx),
            hints: tooltip::Hints::default(),
            picker: None,
            search,
            cursor: 0,
            results: ScrollHandle::new(),
            picker_ui: picker::PickerUi::new(cx),
            projects_ui: projects::ProjectsUi::new(window, cx),
            menu: None,
            diagrams: Default::default(),
            viewer: None,
            sidebar_ui: sidebar::SidebarUi::new(cx),
            scroll_ui: Default::default(),
            expanded_activities: Default::default(),
            quit_ui: quit::QuitUi::new(window, cx),
            #[cfg(feature = "app")]
            updates: Default::default(),
            update_ui: update_ui::UpdateUi::new(cx),
            feedback_ui: feedback::FeedbackUi::new(cx),
            extension_ui: Default::default(),
            composer_ui: Default::default(),
            find_ui: find::FindUi::new(window, cx),
            header_ui: header::HeaderUi::new(window, cx),
            workspace_ui: workspace::WorkspaceUi::new(window, cx),
            remote_ui: remote::RemoteUi::new(window, cx),
            settings_ui: settings::SettingsUi::new(window, cx),
            attachments_ui: attachments::AttachmentsUi::new(window, cx),
            files_ui: files::FilesUi::new(window, cx),
        };
        #[cfg(all(feature = "app", target_os = "macos"))]
        mac_quit::observe(window, cx);
        this.launch(window, cx);
        #[cfg(feature = "app")]
        {
            this.start_updates(cx);
            cx.activate(true);
            window.activate_window();
            #[cfg(feature = "smoke")]
            smoke_window::attach(window, cx);
        }
        this
    }

    fn launch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(feature = "app")]
        {
            self.updates.install_failed = false;
        }
        self.host_epoch += 1;
        let epoch = self.host_epoch;
        let Ok((host, frames)) = Host::start() else {
            self.host_phase = HostPhase::Stopped;
            cx.notify();
            return;
        };
        self.host = Some(host);
        self.host_phase = HostPhase::Starting;
        cx.spawn_in(window, async move |this, cx| {
            while let Ok(view) = frames.recv().await {
                let current = this.update_in(cx, |this, window, cx| {
                    if this.host_epoch != epoch || this.host.is_none() {
                        return false;
                    }
                    if !this.host.as_mut().unwrap().checkpoint(&view) {
                        this.disconnect(cx);
                        return false;
                    }
                    this.host_phase = HostPhase::Running;
                    this.apply(view, window, cx);
                    true
                });
                if !matches!(current, Ok(true)) {
                    return;
                }
            }
            let _ = this.update(cx, |this, cx| {
                if this.host_epoch == epoch {
                    this.disconnect(cx);
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn restart_host(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.host_phase != HostPhase::Stopped || self.host.is_some() || self.quit_open() {
            return;
        }
        // A fresh controller process can reuse keys and generation numbers.
        // Discard every old input, modal token and selection before it starts.
        self.last_edit = 0;
        self.pending_send = 0;
        self.pending_navigation = 0;
        self.root_focus.focus(window, cx);
        self.editor
            .update(cx, |editor, cx| editor.set_value("", window, cx));
        self.search
            .update(cx, |input, cx| input.set_value("", window, cx));
        self.feedback_ui = feedback::FeedbackUi::new(cx);
        self.find_ui = find::FindUi::new(window, cx);
        self.projects_ui = projects::ProjectsUi::new(window, cx);
        self.header_ui = header::HeaderUi::new(window, cx);
        self.workspace_ui = workspace::WorkspaceUi::new(window, cx);
        self.remote_ui = remote::RemoteUi::new(window, cx);
        self.settings_ui = settings::SettingsUi::new(window, cx);
        self.attachments_ui = attachments::AttachmentsUi::new(window, cx);
        self.files_ui = files::FilesUi::new(window, cx);
        self.picker_ui = picker::PickerUi::new(cx);
        self.queue_ui = queue::QueueUi::new(cx);
        self.extension_ui = Default::default();
        self.composer_ui = Default::default();
        self.scroll_ui = Default::default();
        self.expanded_activities.clear();
        self.transcript = ScrollHandle::new();
        self.diagrams = Default::default();
        self.hints = Default::default();
        self.launch(window, cx);
    }

    fn disconnect(&mut self, cx: &mut Context<Self>) {
        self.shutdown_host(false, cx);
    }

    fn shutdown_host(&mut self, quit: bool, cx: &mut Context<Self>) {
        let Some(mut host) = self.host.take() else {
            if quit && !matches!(self.host_phase, HostPhase::Stopping | HostPhase::Quitting) {
                exit_app(cx);
            }
            return;
        };
        if quit {
            self.host_phase = HostPhase::Quitting;
            host.begin_drain();
        } else {
            self.host_phase = HostPhase::Stopping;
            host.cancel();
        }
        self.editor
            .update(cx, |editor, cx| editor.set_disabled(true, cx));
        self.viewer = None;
        self.menu = None;
        self.picker = None;
        self.sidebar_ui.stop_resize();
        self.sidebar_ui.cancel_drag();
        self.settings_ui.drop_provider_input();
        self.update_ui.open = false;
        self.view = View::default();
        #[cfg(feature = "app")]
        let update = self.updates.take_restart(quit);
        let shutdown = cx.background_spawn(async move {
            let clean = host.finish();
            #[cfg(feature = "app")]
            let clean = clean && (update.is_none() || host.drain_requested());
            drop(host);
            #[cfg(feature = "app")]
            let install_failed =
                quit && clean && update.is_some_and(|next| next.install().is_err());
            #[cfg(not(feature = "app"))]
            let install_failed = false;
            (clean, install_failed)
        });
        cx.spawn(async move |this, cx| {
            let (clean, install_failed) = shutdown.await;
            let _ = this.update(cx, |this, cx| {
                #[cfg(feature = "app")]
                {
                    this.updates.install_failed = install_failed;
                }
                if quit && clean && !install_failed {
                    #[cfg(feature = "smoke")]
                    smoke_window::drained();
                    exit_app(cx);
                    return;
                }
                this.host_phase = if clean {
                    HostPhase::Stopped
                } else {
                    HostPhase::Unsafe
                };
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn dispatch(&mut self, action: Action, cx: &mut Context<Self>) {
        if self.host_phase != HostPhase::Running {
            return;
        }
        self.track_quit_action(&action);
        let Some(host) = self.host.as_mut() else {
            return;
        };
        let edit = matches!(action, Action::Edit { .. });
        let send = matches!(action, Action::Send { .. })
            || matches!(&action, Action::Composer{operation,..} if operation=="submit");
        let navigating = matches!(
            action,
            Action::New { .. }
                | Action::ActivateProject { .. }
                | Action::Select { .. }
                | Action::SelectArchived { .. }
                | Action::ArchiveActive { .. }
        ) || matches!(&action,Action::Projects{verb,..} if verb=="new");
        if !host.send(action, &self.view) {
            self.disconnect(cx);
            return;
        }
        if navigating {
            // A blank phantom may be retired synchronously by navigation.
            // Don't accept keystrokes for it while the selection is in flight.
            self.pending_navigation = host.sent;
            self.editor.update(cx, |e, cx| e.set_disabled(true, cx));
        }
        if edit {
            self.last_edit = host.sent;
        }
        if send {
            self.pending_send = host.sent;
            if !self.view.streaming {
                self.jump_to_latest(cx);
            }
        }
    }

    fn start_next_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // A new keystroke after Enter starts a new message even if the host
        // hasn't acknowledged the submission yet. set_value doesn't emit Edit.
        if self.host.is_some() && self.pending_send > self.view.ack {
            self.editor.update(cx, |e, cx| e.set_value("", window, cx));
        }
    }

    fn apply(&mut self, next: View, window: &mut Window, cx: &mut Context<Self>) {
        if self.host.is_none() {
            return;
        }
        let switched = next.owner != self.view.owner;
        let draft_ready = composer_focus::became_ready(
            &self.view,
            &next,
            self.pending_navigation,
            self.root_focus.is_focused(window),
        );
        if next.target != self.view.target {
            self.viewer = None;
        }
        let prompt_changed = self.sync_extension(&next, window, cx) || switched;
        self.sync_header(&next, window, cx);
        self.sync_composer(&next);
        self.sync_find(&next, window, cx);
        self.sync_picker(&next, window, cx);
        self.sync_remote(&next, window, cx);
        self.sync_settings(&next, window, cx);
        self.sync_attachments(&next, window, cx);
        self.sync_files(&next, window, cx);
        let disabled = !next.can_draft || next.ack < self.pending_navigation;
        self.editor.update(cx, |e, cx| e.set_disabled(disabled, cx));
        self.sync_queue(&next, window, cx);
        // A frame already in the pipe must not undo more recent typing. A
        // switch must reset the undo stack even if both drafts are identical.
        if switched
            || (next.ack >= self.last_edit.max(self.pending_send)
                && self.editor.read(cx).value().as_ref() != next.draft)
        {
            self.editor.update(cx, |input, cx| {
                input.set_value(next.draft.clone(), window, cx);
                let end = next.draft.len();
                input.set_selected_range(end..end, cx);
            });
        }
        if switched {
            self.picker = None;
        }
        let recovering = next.feedback_state.recovering();
        let loaded = self.view.loading && !next.loading
            || self.view.feedback_state.recovering() && !recovering;
        let need_root_focus = switched && next.loading
            || recovering && (switched || !self.view.feedback_state.recovering());
        self.sync_menu(&next, window, cx);
        self.sync_projects(&next, window, cx);
        let highlighted = self.picker_selection();
        self.view = next;
        self.sync_workspace(window, cx);
        self.keep_picker_selection(highlighted);
        if need_root_focus
            && !self.feature_modal()
            && self.viewer.is_none()
            && self.picker.is_none()
            && !self.quit_open()
            && !self.projects_open()
            && !self.feedback_modal_open()
        {
            self.root_focus.focus(window, cx);
        }
        if (prompt_changed || loaded || draft_ready && self.menu.is_none())
            && !self.feature_modal()
            && self.viewer.is_none()
            && self.picker.is_none()
            && !self.view.loading
            && !self.feedback_modal_open()
            && !self.projects_open()
            && !self.quit_open()
            && (switched || !self.find_focused(window, cx))
        {
            self.focus_editor(window, cx);
        }
        cx.notify();
    }

    fn focus_editor(&self, window: &mut Window, cx: &mut Context<Self>) {
        if self.view.prompt.is_some() {
            self.focus_extension(window, cx);
        } else if self.view.can_draft && !self.view.feedback_state.recovering() {
            self.editor.update(cx, |e, cx| e.focus(window, cx));
        } else if !self.feature_modal() && !self.feedback_modal_open() && !self.quit_open() {
            self.root_focus.focus(window, cx);
        }
    }

    fn feature_modal(&self) -> bool {
        self.workspace_open()
            || self.remote_open()
            || self.settings_open()
            || self.attachments_open()
            || self.files_open()
    }

    fn can_send(&self, cx: &App) -> bool {
        self.host.is_some()
            && self.view.can_send
            && self.pending_send <= self.view.ack
            && self.pending_navigation <= self.view.ack
            && !self.feature_modal()
            && (!self.editor.read(cx).value().trim().is_empty()
                || !self.view.attachments.files.is_empty())
    }

    fn submit(&mut self, follow_up: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_send(cx)
            || self.picker.is_some()
            || self.projects_open()
            || self.quit_open()
            || self.feedback_modal_open()
        {
            return;
        }
        self.dispatch(
            Action::Send {
                target: self.view.target.clone(),
                attachment_revision: self.view.attachments.revision.clone(),
                text: self.editor.read(cx).value().to_string(),
                follow_up,
            },
            cx,
        );
        self.start_next_draft(window, cx);
        self.focus_editor(window, cx);
    }

    fn composing(&self, cx: &App) -> bool {
        self.search.read(cx).is_composing()
            || self.editor.read(cx).is_composing()
            || self.settings_composing(cx)
            || self.header_ui.composing(cx)
            || self.find_ui.composing(cx)
            || self.extension_ui.composing(cx)
    }

    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if event.keystroke.key == "escape" && self.sidebar_ui.cancel_drag() {
            cx.stop_propagation();
            window.prevent_default();
            cx.notify();
            return;
        }
        if self.quit_key(event, window, cx)
            || self.feedback_key(event, window, cx)
            || self.workspace_key(event, window, cx)
            || self.remote_key(event, window, cx)
            || self.settings_key(event, window, cx)
            || self.attachments_key(event, window, cx)
            || self.files_key(event, window, cx)
            || self.update_key(event, window, cx)
            || self.viewer_key(event, window, cx)
            || self.menu_key(event, window, cx)
            || self.projects_key(event, window, cx)
        {
            return;
        }
        let key = &event.keystroke;
        if self.composing(cx) {
            return;
        }
        let command = key.modifiers.secondary(cx)
            && key.modifiers.number_of_modifiers() == 1
            && !event.is_held;
        if key.key == "escape" {
            self.hints.dismiss();
            cx.notify();
        }
        if key.key == "f8"
            && !event.is_held
            && (std::env::var_os("TAU_GPUI_SCENARIO").is_some()
                || std::env::var_os("TAU_GPUI_ATTACHMENT_PROBE").is_some())
        {
            self.dispatch(Action::AdvanceGate, cx);
        } else if self.picker.is_none() && key.key == "escape" && self.escape_queue(window, cx) {
            // Dismiss the topmost preview before handling the underlying prompt.
        } else if self.picker.is_none()
            && (self.header_key(event, window, cx) || self.find_key(event, window, cx))
        {
            return;
        } else if self.picker.is_none() && self.extension_key(event, window, cx) {
            // Prevent an answer from also being sent to the editor.
        } else if key.modifiers.secondary(cx) {
            match key.key.as_str() {
                "[" if command && self.picker_back(window, cx) => {}
                "k" if command && self.picker.is_some() => self.close_picker(window, cx),
                _ if self.picker.is_some() || key.modifiers.number_of_modifiers() > 2 => return,
                "o" if key.modifiers.alt && !event.is_held && self.view.remote.enabled => {
                    self.open_remote(window, cx)
                }
                "o" if command || (key.modifiers.shift && !event.is_held) => {
                    self.open_workspace(window, cx)
                }
                "," | "comma" if command => self.open_settings(window, cx),
                "c" if key.modifiers.shift
                    && !event.is_held
                    && self.view.attachments.can_attach =>
                {
                    self.open_attachments(window, cx)
                }
                "." if !event.is_held
                    && key.modifiers.number_of_modifiers() == 1
                    && self.picker.is_none()
                    && self.view.streaming
                    && self.view.can_stop =>
                {
                    self.dispatch(
                        Action::Stop {
                            target: self.view.target.clone(),
                        },
                        cx,
                    );
                }
                "m" | "e"
                    if key.modifiers.shift
                        && key.modifiers.number_of_modifiers() == 2
                        && !event.is_held
                        && self.picker.is_none()
                        && self.view.prompt.is_none()
                        && !self.view.settings_disabled =>
                {
                    let (picker, available) = if key.key == "m" {
                        (Picker::Models, !self.view.models.is_empty())
                    } else {
                        (Picker::Efforts, !self.view.efforts.is_empty())
                    };
                    if available {
                        self.open_palette_page(picker, window, cx);
                    }
                }
                "b" if key.modifiers.shift && !event.is_held => {
                    if let Some(action) = self.history_action() {
                        self.dispatch(action, cx)
                    }
                }
                "h" if key.modifiers.shift && !self.view.projects.is_empty() && !event.is_held => {
                    self.dispatch(
                        Action::ShowArchive {
                            show: self.view.archived.is_none(),
                        },
                        cx,
                    )
                }
                "d" if key.modifiers.shift
                    && self.picker.is_none()
                    && !event.is_held
                    && !self.view.failed_drafts.is_empty() =>
                {
                    self.review_queue(false, window, cx);
                }
                "k" if command => self.open_picker(Picker::Commands, window, cx),
                "p" if self.view.projects.is_empty() || self.view.projects_disabled => return,
                "p" if command => self.open_palette_page(Picker::Sessions, window, cx),
                "p" if key.modifiers.shift && !event.is_held && !self.view.projects_disabled => {
                    self.open_palette_page(Picker::Projects, window, cx)
                }
                _ => return,
            }
        } else if self.picker.is_some() {
            if !(event.is_held && key.key == "enter") && !self.picker_key(&key.key, window, cx) {
                return;
            }
        } else {
            return;
        }
        cx.stop_propagation();
        window.prevent_default();
    }
}

fn exit_app(cx: &App) {
    #[cfg(all(feature = "app", target_os = "macos"))]
    mac_quit::approve();
    cx.quit();
}

// The installed Tauri app predates shared writer coordination. Never restore
// the same live session automatically when switching between the two apps.
#[cfg(all(feature = "app", target_os = "macos", not(feature = "smoke")))]
fn tau_running() -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSAlert, NSApplication, NSRunningApplication};
    use objc2_foundation::NSString;

    let current = NSRunningApplication::currentApplication();
    let another_tau = || {
        ["com.destiner.tau", "com.destiner.tau.gpui"]
            .iter()
            .any(|id| {
                NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(
                    id,
                ))
                .iter()
                .any(|app| app != current)
            })
    };
    // Tauri spawns the replacement immediately before exiting. Give Launch
    // Services a moment to retire that instance without allowing two writers.
    for _ in 0..10 {
        if !another_tau() {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    if !another_tau() {
        return false;
    }
    if let Some(main) = MainThreadMarker::new() {
        let _app = NSApplication::sharedApplication(main);
        let alert = NSAlert::new(main);
        alert.setMessageText(&NSString::from_str("Tau is already running"));
        alert.setInformativeText(&NSString::from_str(
            "Quit the other copy of Tau first. Both apps use the same projects and Pi sessions.",
        ));
        alert.runModal();
    }
    true
}

fn main() {
    #[cfg(all(feature = "app", not(feature = "smoke")))]
    if std::env::args_os()
        .skip(1)
        .any(|arg| !arg.to_string_lossy().starts_with("-psn_"))
        || [
            "TAU_GPUI_RUNTIME",
            "GPUI_KIT_DRIVER",
            "TAU_GPUI_SCENARIO",
            "TAU_GPUI_TEST_ROOT",
        ]
        .iter()
        .any(|key| std::env::var_os(key).is_some())
    {
        eprintln!("Open Tau normally, without preview or setup arguments.");
        std::process::exit(1);
    }
    #[cfg(all(feature = "app", target_os = "macos", not(feature = "smoke")))]
    if tau_running() {
        return;
    }
    #[cfg(feature = "smoke")]
    if !smoke::start() {
        return;
    }
    #[cfg(all(feature = "app", target_os = "macos"))]
    if mac_quit::install().is_err() {
        eprintln!("Cannot install the macOS quit handler.");
        std::process::exit(1);
    }
    gpui_kit::application().run(|cx| {
        gpui_kit::init(cx);
        app_menu::install(cx);
        if theme::fonts(cx).is_err() {
            eprintln!("Could not load Tau's bundled typeface.");
        }
        cx.on_window_closed(|cx, _| exit_app(cx)).detach();
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                None,
                size(px(1100.), px(740.)),
                cx,
            ))),
            window_min_size: Some(size(px(640.), px(420.))),
            titlebar: Some(TitlebarOptions {
                title: Some(
                    if cfg!(feature = "preview") {
                        "Tau GPUI"
                    } else {
                        "Tau"
                    }
                    .into(),
                ),
                appears_transparent: cfg!(target_os = "macos"),
                traffic_light_position: Some(point(px(12.), px(8.))),
            }),
            ..Default::default()
        };
        let opening =
            gpui_kit::open_window(options, cx, |window, cx| cx.new(|cx| Tau::new(window, cx)));
        cx.spawn(async move |cx| {
            if opening.await.is_err() {
                eprintln!("Could not open the Tau window.");
                cx.update(|cx| exit_app(cx));
            }
        })
        .detach();
    });
}
