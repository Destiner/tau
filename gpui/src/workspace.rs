use crate::{
    Tau,
    bridge::Action,
    theme::{Size, Theme, Tone},
    tooltip::Hint,
};
use gpui_kit::{
    AnyElement, Context, Entity, FocusHandle, Focusable, FontWeight, KeyDownEvent, MouseButton,
    Role, TestSupportExt, Window,
    base::{
        FocusTrapElement, InputBase,
        input::{InputAccessibility, InputEvent, InputState},
    },
    div,
    prelude::*,
    px, rgb,
};

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorkspaceView {
    pub token: String,
    pub mode: String,
    pub native: bool,
    pub first_run: bool,
    pub busy: bool,
    pub disabled: bool,
    pub name: String,
    pub path: String,
    pub description: String,
    pub error: String,
    pub choices: Vec<LocalProject>,
}
#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LocalProject {
    pub name: String,
    pub path: String,
}

impl WorkspaceView {
    fn system_picker(&self) -> bool {
        cfg!(feature = "app") && self.native && self.mode == "choose"
    }

    fn starts_picker(&self, previous_token: &str) -> bool {
        self.system_picker()
            && !self.token.is_empty()
            && self.token != previous_token
            && !self.disabled
            && !self.busy
            && self.error.is_empty()
    }

    fn has_submit(&self) -> bool {
        self.mode == "remove" || !self.native || !self.error.is_empty() || self.system_picker()
    }

    fn accepts(&self, operation: &WorkspaceOperation, path: &str) -> bool {
        match operation {
            WorkspaceOperation::Close => !self.mode.is_empty(),
            WorkspaceOperation::Confirm => self.mode == "remove",
            WorkspaceOperation::Choose => {
                self.mode == "choose"
                    && (!self.native
                        || (cfg!(feature = "app") && path.starts_with('/') && !path.contains('\0'))
                        || self
                            .choices
                            .iter()
                            .filter(|choice| choice.path == path)
                            .count()
                            == 1)
            }
            WorkspaceOperation::Edit => self.mode == "choose" && !self.native,
            WorkspaceOperation::Retry => self.mode == "choose" && self.native,
            WorkspaceOperation::Open | WorkspaceOperation::Remove => false,
        }
    }
}

#[derive(Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceOperation {
    Open,
    Remove,
    Close,
    Retry,
    Choose,
    Edit,
    Confirm,
}
#[derive(Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceAction {
    pub target: String,
    pub operation: WorkspaceOperation,
    pub token: String,
    pub path: String,
    pub value: String,
}

pub struct WorkspaceUi {
    input: Entity<InputState>,
    modal: FocusHandle,
    cancel: FocusHandle,
    submit: FocusHandle,
    choices: Vec<FocusHandle>,
    token: String,
    target: String,
    origin: Option<(String, FocusHandle)>,
    picking: bool,
    picker_error: String,
}
impl WorkspaceUi {
    pub fn new(window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let input = cx.new(|cx| {
            let mut input =
                InputState::new(window, cx).validate(|value, _| value.chars().count() <= 80);
            input.set_editor_style(Theme::for_window(window, cx).editor());
            input.set_accessibility(
                InputAccessibility::new(Some(Role::TextInput))
                    .with_label(Some("Project Name".into())),
            );
            input
        });
        cx.subscribe_in(&input, window, |this, _, event, _, cx| {
            if this.view.workspace.mode != "choose" || this.view.workspace.native {
                return;
            }
            let operation = match event {
                InputEvent::Change => WorkspaceOperation::Edit,
                InputEvent::PressEnter { .. }
                    if !this.workspace_ui.input.read(cx).is_composing() =>
                {
                    WorkspaceOperation::Choose
                }
                _ => return,
            };
            this.workspace_operation(operation, String::new(), cx);
        })
        .detach();
        Self {
            input,
            modal: cx.focus_handle(),
            cancel: cx.focus_handle(),
            submit: cx.focus_handle(),
            choices: vec![],
            token: String::new(),
            target: String::new(),
            origin: None,
            picking: false,
            picker_error: String::new(),
        }
    }
}
impl Tau {
    pub fn workspace_open(&self) -> bool {
        !self.view.workspace.mode.is_empty()
    }

    fn workspace_request(
        &mut self,
        operation: WorkspaceOperation,
        path: String,
        cx: &mut Context<Self>,
    ) {
        if self.host.is_none() {
            return;
        }
        let action = Action::Workspace(WorkspaceAction {
            target: self.view.target.clone(),
            operation,
            token: self.view.workspace.token.clone(),
            path,
            value: self.workspace_ui.input.read(cx).value().to_string(),
        });
        self.track_quit_action(&action);
        self.dispatch(action, cx);
        if self.quit_dispatch_pending() {
            self.workspace_ui
                .input
                .update(cx, |input, cx| input.set_disabled(true, cx));
        }
        cx.notify();
    }
    pub fn open_workspace(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.workspace_entry_blocked() {
            return;
        }
        self.workspace_ui.origin = window.focused(cx).map(|f| (self.view.target.clone(), f));
        self.workspace_request(WorkspaceOperation::Open, String::new(), cx);
    }
    pub fn remove_project(&mut self, path: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.workspace_entry_blocked()
            || self
                .view
                .projects_state
                .items
                .iter()
                .filter(|p| p.path == path)
                .count()
                != 1
        {
            return;
        }
        self.workspace_ui.origin = window.focused(cx).map(|f| (self.view.target.clone(), f));
        self.workspace_request(WorkspaceOperation::Remove, path, cx);
    }
    pub(super) fn workspace_entry_blocked(&self) -> bool {
        self.host.is_none()
            || self.host_phase != crate::HostPhase::Running
            || self.feature_modal()
            || self.feedback_modal_open()
            || self.quit_open()
            || self.quit_dispatch_pending()
            || self.pending_navigation > self.view.ack
            || self.view.projects_disabled
            || self.view.projects_state.disabled
            || self.view.projects_state.rename.is_some()
            || self.workspace_ui.picking
    }
    fn workspace_blocked(&self) -> bool {
        let form = &self.view.workspace;
        self.host.is_none()
            || self.host_phase != crate::HostPhase::Running
            || self.workspace_ui.picking
            || self.pending_navigation > self.view.ack
            || self.view.projects_state.rename.is_some()
            || !self.workspace_open()
            || self.quit_open()
            || self.feedback_modal_open()
            || self.remote_open()
            || self.settings_open()
            || self.attachments_open()
            || self.files_open()
            || self.quit_dispatch_pending()
            || form.busy
            || self.workspace_ui.token != form.token
            || self.workspace_ui.target != self.view.target
    }

    fn workspace_operation(
        &mut self,
        operation: WorkspaceOperation,
        path: String,
        cx: &mut Context<Self>,
    ) {
        let form = &self.view.workspace;
        if self.workspace_blocked() {
            return;
        }
        if form.disabled
            && matches!(
                operation,
                WorkspaceOperation::Choose | WorkspaceOperation::Confirm
            )
        {
            return;
        }
        if !form.accepts(&operation, &path) {
            return;
        }
        let path = if operation == WorkspaceOperation::Confirm {
            form.path.clone()
        } else {
            path
        };
        self.workspace_request(operation, path, cx);
    }
    fn submit_workspace(
        &mut self,
        operation: WorkspaceOperation,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        #[cfg(feature = "app")]
        if operation == WorkspaceOperation::Retry && self.view.workspace.native {
            let form = &self.view.workspace;
            if form.mode != "choose" || form.disabled || self.workspace_blocked() {
                return;
            }
            let epoch = self.host_epoch;
            let token = form.token.clone();
            let target = self.view.target.clone();
            self.workspace_ui.modal.focus(_window, cx);
            self.workspace_ui.picking = true;
            self.workspace_ui.picker_error.clear();
            let selected = cx.prompt_for_paths(gpui_kit::PathPromptOptions {
                files: false,
                directories: true,
                multiple: false,
                prompt: Some("Open Project".into()),
            });
            cx.notify();
            cx.spawn_in(_window, async move |this, cx| {
                let selected = selected.await;
                let _ = this.update_in(cx, |this, window, cx| {
                    if this.host_epoch != epoch {
                        return;
                    }
                    this.workspace_ui.picking = false;
                    if this.view.target != target || this.view.workspace.token != token {
                        cx.notify();
                        return;
                    }
                    match selected {
                        Ok(Ok(Some(paths))) if paths.len() == 1 => {
                            if let Some(path) = paths.first().and_then(|p| p.to_str()) {
                                this.workspace_operation(
                                    WorkspaceOperation::Choose,
                                    path.into(),
                                    cx,
                                );
                            } else {
                                this.workspace_ui.picker_error =
                                    "This folder could not be opened. Choose another folder."
                                        .into();
                            }
                        }
                        Ok(Ok(None)) => {
                            this.workspace_operation(WorkspaceOperation::Close, String::new(), cx);
                        }
                        _ => {
                            this.workspace_ui.picker_error =
                                "The folder picker could not be opened. Try again.".into();
                        }
                    }
                    this.restore_workspace_focus(window, cx);
                    cx.notify();
                });
            })
            .detach();
            return;
        }
        self.workspace_operation(operation, String::new(), cx);
    }
    pub fn sync_workspace(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let next = &self.view;
        let form = &next.workspace;
        let busy = form.busy || self.workspace_ui.picking || self.quit_dispatch_pending();
        // Only the host's new opening token may launch a panel, never a repaint or retry error.
        let start_picker = form.starts_picker(&self.workspace_ui.token);
        let token = if form.mode.is_empty() {
            String::new()
        } else {
            form.token.clone()
        };
        let changed = token != self.workspace_ui.token || next.target != self.workspace_ui.target;
        let was_open = !self.workspace_ui.token.is_empty();
        let owned = self.workspace_ui.modal.contains_focused(window, cx);
        if changed {
            self.workspace_ui.picker_error.clear();
        }
        self.workspace_ui.token = token;
        self.workspace_ui.target = next.target.clone();
        self.workspace_ui.input.update(cx, |input, cx| {
            input.set_editor_style(Theme::for_window(window, cx).editor());
            input.set_disabled(busy, cx);
            if changed {
                input.set_value(
                    if form.native {
                        String::new()
                    } else {
                        form.name.clone()
                    },
                    window,
                    cx,
                );
            }
        });
        while self.workspace_ui.choices.len() < form.choices.len() {
            self.workspace_ui.choices.push(cx.focus_handle());
        }
        if changed && !form.mode.is_empty() {
            if self.workspace_ui.origin.is_none() {
                self.workspace_ui.origin =
                    window.focused(cx).map(|f| (self.view.target.clone(), f));
            }
            self.picker = None;
            self.menu = None;
            self.hints.dismiss();
            if !next.feedback_state.modal && !self.quit_open() && self.host.is_some() {
                if busy {
                    self.workspace_ui.modal.focus(window, cx);
                } else if start_picker {
                    self.submit_workspace(WorkspaceOperation::Retry, window, cx);
                } else if form.mode == "choose" && !form.native {
                    self.workspace_ui
                        .input
                        .update(cx, |input, cx| input.focus(window, cx));
                } else {
                    self.workspace_ui.cancel.focus(window, cx);
                }
            }
        } else if !form.mode.is_empty() && owned {
            if busy {
                self.workspace_ui.modal.focus(window, cx);
            } else if self.workspace_ui.modal.is_focused(window)
                && !next.feedback_state.modal
                && !self.quit_open()
            {
                self.workspace_ui.cancel.focus(window, cx);
            }
        } else if changed && was_open && owned {
            let origin = self.workspace_ui.origin.take();
            cx.defer_in(window, move |this, window, cx| {
                if this.feature_modal()
                    || this.feedback_modal_open()
                    || this.quit_open()
                    || this.projects_open()
                    || this.picker.is_some()
                {
                    return;
                }
                if let Some((_, focus)) = origin.filter(|(t, f)| {
                    *t == this.view.target && *f != this.root_focus && f.is_rendered(window)
                }) {
                    focus.focus(window, cx);
                } else {
                    this.focus_editor(window, cx);
                }
            });
        } else if changed && was_open {
            self.workspace_ui.origin = None;
        }
    }
    pub fn restore_workspace_focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.workspace_open()
            || self.quit_open()
            || self.feedback_modal_open()
            || self.remote_open()
            || self.settings_open()
            || self.attachments_open()
            || self.files_open()
            || self.workspace_ui.target != self.view.target
            || self.workspace_ui.token != self.view.workspace.token
        {
            return;
        }
        let form = &self.view.workspace;
        if form.busy || self.quit_dispatch_pending() {
            self.workspace_ui.modal.focus(window, cx);
        } else if form.mode == "choose" && !form.native {
            self.workspace_ui
                .input
                .update(cx, |input, cx| input.focus(window, cx));
        } else {
            self.workspace_ui.cancel.focus(window, cx);
        }
    }

    fn workspace_focuses(&self, cx: &Context<Self>) -> Vec<FocusHandle> {
        let form = &self.view.workspace;
        if form.busy || self.workspace_ui.picking || self.quit_dispatch_pending() {
            return vec![self.workspace_ui.modal.clone()];
        }
        let mut handles = vec![];
        if form.mode == "choose" {
            if form.native {
                if !form.disabled {
                    handles.extend(
                        self.workspace_ui
                            .choices
                            .iter()
                            .take(form.choices.len())
                            .cloned(),
                    );
                }
            } else {
                handles.push(self.workspace_ui.input.read(cx).focus_handle(cx));
            }
        }
        handles.push(self.workspace_ui.cancel.clone());
        if !form.disabled && form.has_submit() {
            handles.push(self.workspace_ui.submit.clone());
        }
        handles
    }
    pub fn workspace_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.workspace_open() {
            return false;
        }
        if self.quit_open() || self.feedback_modal_open() {
            return false;
        }
        if self.workspace_ui.input.read(cx).is_composing() {
            return true;
        }
        let key = &event.keystroke;
        match key.key.as_str() {
            "escape" if !event.is_held => {
                self.workspace_operation(WorkspaceOperation::Close, String::new(), cx)
            }
            "tab" => {
                let handles = self.workspace_focuses(cx);
                let current = handles.iter().position(|f| f.is_focused(window));
                let index = match current {
                    Some(i) if key.modifiers.shift => (i + handles.len() - 1) % handles.len(),
                    Some(i) => (i + 1) % handles.len(),
                    None => 0,
                };
                handles[index].focus(window, cx);
            }
            "enter"
                if !event.is_held
                    && self.view.workspace.mode == "remove"
                    && (key.modifiers.platform || key.modifiers.control) =>
            {
                self.workspace_operation(WorkspaceOperation::Confirm, String::new(), cx);
            }
            "enter" | "space" if !event.is_held => {
                if self.workspace_ui.cancel.is_focused(window) {
                    self.workspace_operation(WorkspaceOperation::Close, String::new(), cx);
                } else if self.workspace_ui.submit.is_focused(window) {
                    let op = if self.view.workspace.mode == "remove" {
                        WorkspaceOperation::Confirm
                    } else if self.view.workspace.native {
                        WorkspaceOperation::Retry
                    } else {
                        WorkspaceOperation::Choose
                    };
                    self.submit_workspace(op, window, cx);
                } else if let Some(index) = self
                    .workspace_ui
                    .choices
                    .iter()
                    .position(|f| f.is_focused(window))
                {
                    if let Some(choice) = self.view.workspace.choices.get(index) {
                        self.workspace_operation(
                            WorkspaceOperation::Choose,
                            choice.path.clone(),
                            cx,
                        );
                    }
                } else {
                    return true;
                }
            }
            _ => return true,
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }
    pub fn workspace_overlay(
        &mut self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.workspace_open() {
            return None;
        }
        let form = &self.view.workspace;
        let busy = form.busy || self.workspace_ui.picking || self.quit_dispatch_pending();
        if form.system_picker() && busy && (!form.busy || form.error.is_empty()) {
            // Keep focus and clicks off the workspace without showing a second dialog.
            return Some(
                div()
                    .absolute()
                    .inset_0()
                    .occlude()
                    .track_focus(&self.workspace_ui.modal)
                    .tab_stop(false)
                    .when(form.busy, |el| {
                        el.flex().items_center().justify_center().child(
                            crate::spinner::Spinner::for_status("Opening project", window, cx),
                        )
                    })
                    .into_any_element(),
            );
        }
        let removing = form.mode == "remove";
        let title = if removing {
            "Remove project?"
        } else if form.first_run {
            "Open Your First Project"
        } else {
            "Open Project"
        };
        let token = form.token.clone();
        let mut content = div()
            .id("workspace-content")
            .test_support()
            .min_h(px(72.))
            .max_h(px(300.))
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap(px(8.));
        if !removing && !form.native {
            content = content.child(
                crate::menu::text_menu(
                    InputBase::new("workspace-name"),
                    &self.workspace_ui.input,
                    cx,
                )
                .semantic_owner(self.workspace_ui.input.entity_id())
                .disabled(busy)
                .w_full()
                .h(px(30.))
                .border_1()
                .border_color(theme.border)
                .rounded(px(4.))
                .bg(rgb(theme.canvas))
                .px(px(8.))
                .child(self.workspace_ui.input.clone()),
            );
        } else if !removing && !cfg!(feature = "app") {
            if form.busy {
                content = content.child(
                    div()
                        .id("workspace-loading")
                        .role(Role::Status)
                        .child("Loading project folders…"),
                );
            } else if form.choices.is_empty() && form.error.is_empty() {
                content = content.child("No project folders available.");
            }
            for (index, choice) in form.choices.iter().enumerate() {
                let path = choice.path.clone();
                let identity = token.clone();
                let target = self.view.target.clone();
                let id = format!("workspace-choice-{index}");
                let button = theme
                    .action(
                        id.clone(),
                        choice.name.clone(),
                        Tone::Secondary,
                        Size::Md,
                        busy || form.disabled,
                    )
                    .track_focus(&self.workspace_ui.choices[index])
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if this.view.target == target && this.view.workspace.token == identity {
                            this.workspace_operation(WorkspaceOperation::Choose, path.clone(), cx);
                        }
                    }));
                content = content.child(button);
            }
        }
        let cancel_token = token.clone();
        let cancel_target = self.view.target.clone();
        let cancel = theme.action(
            "workspace-cancel",
            "Cancel",
            Tone::Secondary,
            Size::Md,
            busy,
        );
        let cancel = if removing {
            cancel.track_focus(&self.workspace_ui.cancel)
        } else {
            self.hints.attach(
                cancel,
                "workspace-cancel",
                self.workspace_ui.cancel.clone(),
                Hint::new("Cancel"),
                window,
                cx,
            )
        };
        let cancel = cancel.on_click(cx.listener(move |this, _, _, cx| {
            if this.view.target == cancel_target && this.view.workspace.token == cancel_token {
                this.workspace_operation(WorkspaceOperation::Close, String::new(), cx);
            }
        }));
        let mut footer = div().flex().justify_end().gap(px(8.)).child(cancel);
        if form.has_submit() {
            let label = if removing {
                if busy { "Removing…" } else { "Remove" }
            } else if form.native {
                if cfg!(feature = "app") {
                    "Choose Folder…"
                } else if form.error.is_empty() {
                    "Reload Folders"
                } else {
                    "Try Again"
                }
            } else {
                "Open Project"
            };
            let op = if removing {
                WorkspaceOperation::Confirm
            } else if form.native {
                WorkspaceOperation::Retry
            } else {
                WorkspaceOperation::Choose
            };
            let submit_token = token.clone();
            let submit_target = self.view.target.clone();
            footer = footer.child(
                self.hints
                    .attach(
                        theme.action(
                            "workspace-submit",
                            label,
                            Tone::Primary,
                            Size::Md,
                            busy || form.disabled,
                        ),
                        "workspace-submit",
                        self.workspace_ui.submit.clone(),
                        Hint::new(label),
                        window,
                        cx,
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if this.view.target == submit_target
                            && this.view.workspace.token == submit_token
                        {
                            this.submit_workspace(op.clone(), window, cx);
                        }
                    })),
            );
        }
        let error = if self.workspace_ui.picker_error.is_empty() {
            form.error.clone()
        } else {
            self.workspace_ui.picker_error.clone()
        };
        let backdrop_target = self.view.target.clone();
        Some(
            theme
                .modal(window)
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, _, cx| {
                        if this.view.target == backdrop_target && this.view.workspace.token == token
                        {
                            this.workspace_operation(WorkspaceOperation::Close, String::new(), cx);
                        }
                        cx.stop_propagation();
                    }),
                )
                .child(
                    div()
                        .id("workspace-dialog")
                        .test_support()
                        .role(Role::Dialog)
                        .aria_label(if removing { "Remove Project" } else { title })
                        .focus_trap("workspace-dialog", &self.workspace_ui.modal)
                        .tab_stop(false)
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .w_full()
                        .max_w(px(if removing { 360. } else { 420. }))
                        .max_h_full()
                        .flex()
                        .flex_col()
                        .gap(px(if removing { 16. } else { 12. }))
                        .p(px(16.))
                        .bg(rgb(theme.raised))
                        .text_color(rgb(theme.text))
                        .text_size(px(12.))
                        .rounded(px(8.))
                        .border_1()
                        .border_color(theme.border)
                        .shadow(vec![theme.strong_shadow()])
                        .when(removing, |el| {
                            el.child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(6.))
                                    .child(
                                        div()
                                            .font_weight(FontWeight::MEDIUM)
                                            .line_height(px(17.))
                                            .child(title),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(11.))
                                            .line_height(px(16.))
                                            .text_color(rgb(theme.muted))
                                            .child(form.description.clone()),
                                    ),
                            )
                        })
                        .when(!removing, |el| {
                            el.child(div().font_weight(FontWeight::MEDIUM).child(title))
                                .child(
                                    div()
                                        .text_color(rgb(theme.muted))
                                        .child(form.description.clone()),
                                )
                                .child(content)
                        })
                        .when(!removing || !error.is_empty(), |el| {
                            el.child(
                                div()
                                    .id("workspace-error")
                                    .test_support()
                                    .when(!removing, |el| el.min_h(px(36.)))
                                    .when(!error.is_empty(), |el| {
                                        el.role(Role::Alert).aria_label(error.clone())
                                    })
                                    .text_color(rgb(theme.danger))
                                    .child(error),
                            )
                        })
                        .child(footer),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::{LocalProject, WorkspaceOperation, WorkspaceView};

    fn native_form() -> WorkspaceView {
        WorkspaceView {
            mode: "choose".into(),
            native: true,
            choices: vec![LocalProject {
                name: "Synthetic Project".into(),
                path: "/synthetic/project".into(),
            }],
            ..Default::default()
        }
    }

    #[test]
    fn only_a_fresh_desktop_open_launches_the_folder_picker() {
        let mut form = native_form();
        form.token = "open".into();
        form.choices.clear();
        assert_eq!(form.starts_picker(""), cfg!(feature = "app"));
        assert!(!form.starts_picker("open"));
        form.error = "Import failed".into();
        assert!(!form.starts_picker(""));
        form.error.clear();
        form.busy = true;
        assert!(!form.starts_picker(""));
        form.busy = false;
        form.mode = "remove".into();
        assert!(!form.starts_picker(""));
        form.mode = "choose".into();
        form.native = false;
        assert!(!form.starts_picker(""));
    }

    #[test]
    fn app_can_open_an_empty_native_chooser() {
        let mut form = native_form();
        form.choices.clear();
        assert_eq!(form.has_submit(), cfg!(feature = "app"));
        assert!(form.accepts(&WorkspaceOperation::Retry, ""));
        form.error = "Unavailable".into();
        assert!(form.has_submit());
    }

    #[cfg(not(feature = "app"))]
    #[test]
    fn native_choice_must_be_unique_in_the_current_scoped_list() {
        let mut form = native_form();
        assert!(form.accepts(&WorkspaceOperation::Choose, "/synthetic/project"));
        assert!(!form.accepts(&WorkspaceOperation::Choose, "/synthetic/unknown"));
        form.choices.push(LocalProject {
            name: "Duplicate".into(),
            path: "/synthetic/project".into(),
        });
        assert!(!form.accepts(&WorkspaceOperation::Choose, "/synthetic/project"));
    }

    #[cfg(feature = "app")]
    #[test]
    fn app_accepts_native_folders_without_a_checkout_list() {
        let mut form = native_form();
        form.choices.clear();
        assert!(form.accepts(&WorkspaceOperation::Choose, "/synthetic/user-folder"));
        assert!(!form.accepts(&WorkspaceOperation::Choose, "relative"));
        assert!(!form.accepts(&WorkspaceOperation::Choose, "/invalid\0path"));
    }

    #[test]
    fn confirmation_and_edits_cannot_cross_dialog_modes() {
        let mut form = native_form();
        assert!(!form.accepts(&WorkspaceOperation::Confirm, ""));
        assert!(!form.accepts(&WorkspaceOperation::Edit, ""));
        form.native = false;
        assert!(form.accepts(&WorkspaceOperation::Edit, ""));
        form.mode = "remove".into();
        assert!(form.accepts(&WorkspaceOperation::Confirm, ""));
        assert!(!form.accepts(&WorkspaceOperation::Choose, "/synthetic/project"));
        assert!(!form.accepts(&WorkspaceOperation::Edit, ""));
        assert!(!form.accepts(&WorkspaceOperation::Retry, ""));
    }
}
