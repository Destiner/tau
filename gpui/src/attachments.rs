mod media;
mod preview;
mod rows;

use std::{env, path::PathBuf, sync::Arc};

use gpui_kit::{
    ClipboardEntry, Context, Div, ExternalPaths, FocusHandle, Focusable, PathPromptOptions,
    RenderImage, ScrollHandle, Task, Window, base::Button, prelude::*, rgb,
};
use serde::{Deserialize, Serialize};

use crate::{
    Tau,
    bridge::Action,
    theme::{PLUS, Theme},
    tooltip::Hint,
};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AttachmentsView {
    pub owner: String,
    pub target: String,
    pub revision: String,
    pub files: Vec<AttachmentFileView>,
    reviews: Vec<Review>,
    sending: Option<Sending>,
    error: String,
    pub reading: bool,
    #[serde(deserialize_with = "intake_capability")]
    pub can_attach: bool,
    pub can_send: bool,
    can_retry: bool,
    unsupported: String,
    preview: Option<Preview>,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct AttachmentFileView {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub pending: bool,
    pub error: String,
    pub excerpt: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Review {
    id: String,
    files: Vec<AttachmentFileView>,
    uncertain: bool,
    can_restore: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sending {
    id: String,
    can_cancel: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    id: String,
    kind: String,
    text: String,
    data_url: String,
    truncated: bool,
    loading: bool,
    error: String,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    Add,
    Paste,
    Remove,
    Cancel,
    Retry,
    Restore,
    Discard,
    DismissError,
    Preview,
    ClosePreview,
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentsAction {
    pub target: String,
    pub owner: String,
    pub revision: String,
    pub op: Op,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub id: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) paths: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pasted: Vec<media::Pasted>,
}

impl AttachmentsView {
    pub(crate) fn action(&self, op: Op, id: &str) -> AttachmentsAction {
        AttachmentsAction {
            target: self.target.clone(),
            owner: self.owner.clone(),
            revision: self.revision.clone(),
            op,
            id: id.to_owned(),
            paths: Vec::new(),
            pasted: Vec::new(),
        }
    }
}

pub struct AttachmentsUi {
    trigger: FocusHandle,
    modal: FocusHandle,
    close: FocusHandle,
    previous: FocusHandle,
    next: FocusHandle,
    origin: Option<(String, FocusHandle, Option<String>)>,
    picker: Option<Task<()>>,
    decode: Option<Task<()>>,
    image: Option<Arc<RenderImage>>,
    scroll: ScrollHandle,
    pending: u64,
    notice: Option<&'static str>,
    hint: Option<AttachmentsAction>,
    hint_timer: Option<Task<()>>,
    hint_ready: bool,
}

impl AttachmentsUi {
    pub fn new(_window: &mut Window, cx: &mut Context<Tau>) -> Self {
        Self {
            trigger: cx.focus_handle(),
            modal: cx.focus_handle(),
            close: cx.focus_handle(),
            previous: cx.focus_handle(),
            next: cx.focus_handle(),
            origin: None,
            picker: None,
            decode: None,
            image: None,
            scroll: ScrollHandle::default(),
            pending: 0,
            notice: None,
            hint: None,
            hint_timer: None,
            hint_ready: false,
        }
    }
}

fn intake_capability<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(bool::deserialize(d)? && intake_enabled())
}

fn intake_enabled_for(app: bool, runtime: Option<&str>) -> bool {
    app || runtime == Some("isolated")
}

fn intake_enabled() -> bool {
    intake_enabled_for(
        cfg!(feature = "app"),
        env::var("TAU_GPUI_RUNTIME").ok().as_deref(),
    )
}

fn fixture_picker_allowed(app: bool, runtime: Option<&str>, driver: Option<&str>) -> bool {
    !app && runtime == Some("isolated") && driver == Some("stdin")
}

fn driver() -> bool {
    env::var_os("GPUI_KIT_DRIVER").is_some()
}

fn selection(paths: &[PathBuf]) -> Option<Vec<String>> {
    if !(1..=8).contains(&paths.len()) {
        return None;
    }
    paths
        .iter()
        .map(|path| {
            let value = path.to_str()?;
            (path.is_absolute() && value.len() <= 4096 && !value.contains('\0'))
                .then(|| value.to_owned())
        })
        .collect()
}

impl Tau {
    fn attachments_blocked(&self) -> bool {
        self.quit_open()
            || self.feedback_modal_open()
            || self.projects_open()
            || self.settings_open()
            || self.remote_open()
            || self.files_open()
            || self.workspace_open()
            || self.picker.is_some()
            || self.viewer.is_some()
            || self.view.prompt.is_some()
            || self.pending_navigation > self.view.ack
    }

    fn attachment_ready(&self) -> bool {
        let a = &self.view.attachments;
        self.host.is_some()
            && self.view.can_draft
            && !self.attachments_blocked()
            && self.pending_send <= self.view.ack
            && self.attachments_ui.pending <= self.view.ack
            && !a.target.is_empty()
            && a.target == self.view.target
            && a.owner == self.view.owner
            && !a.revision.is_empty()
            && intake_enabled()
    }

    fn attachment_intake(&self) -> bool {
        self.attachment_ready()
            && self.view.attachments.can_attach
            && !self.attachments_open()
            && self.attachments_ui.picker.is_none()
    }

    fn perform_attachment(&mut self, action: AttachmentsAction, cx: &mut Context<Self>) {
        let a = &self.view.attachments;
        if action.target != self.view.target
            || action.owner != self.view.owner
            || action.revision != a.revision
            || !self.attachment_ready()
        {
            return;
        }
        if self.attachments_open() && !matches!(action.op, Op::Preview | Op::ClosePreview) {
            return;
        }
        if matches!(action.op, Op::Add | Op::Paste) && !self.attachment_intake() {
            return;
        }
        if matches!(action.op, Op::Retry | Op::Restore)
            && (self.last_edit > self.view.ack
                || self.editor.read(cx).value().as_ref() != self.view.draft)
        {
            return;
        }
        self.attachments_ui.notice = None;
        self.attachments_ui.hint = None;
        self.attachments_ui.hint_timer = None;
        self.attachments_ui.hint_ready = false;
        self.dispatch(Action::Attachments(action), cx);
        if let Some(host) = &self.host {
            self.attachments_ui.pending = host.sent;
        }
        cx.notify();
    }

    pub fn open_attachments(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.attachment_intake() {
            return;
        }
        self.hints.dismiss();
        self.attachments_ui.trigger.focus(window, cx);
        let action = self.view.attachments.action(Op::Add, "");
        if driver() {
            if !fixture_picker_allowed(
                cfg!(feature = "app"),
                env::var("TAU_GPUI_RUNTIME").ok().as_deref(),
                env::var("GPUI_KIT_DRIVER").ok().as_deref(),
            ) {
                return;
            }
            let paths = env::var("TAU_GPUI_PICK_FILES")
                .ok()
                .filter(|s| s.len() <= 48 * 1024)
                .and_then(|s| serde_json::from_str::<Vec<PathBuf>>(&s).ok());
            if paths.as_ref().is_some_and(Vec::is_empty) {
                // A cancelled picker must not disturb the previous selection.
                return;
            }
            self.focus_editor(window, cx);
            self.add_attachment_paths(action, paths.as_deref().unwrap_or_default(), cx);
            return;
        }
        let response = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Attach Files".into()),
        });
        self.attachments_ui.picker = Some(cx.spawn(async move |this, cx| {
            let result = response.await;
            let _ = this.update(cx, |this, cx| {
                this.attachments_ui.picker = None;
                cx.notify();
                if !this.attachment_intake() || !this.attachment_action_current(&action) {
                    return;
                }
                match result {
                    Ok(Ok(Some(paths))) => this.add_attachment_paths(action, &paths, cx),
                    Ok(Ok(None)) => {}
                    _ => {
                        this.attachments_ui.notice =
                            Some("The file picker could not open. Try again or drop files here.")
                    }
                }
            });
        }));
        cx.notify();
    }

    fn attachment_action_current(&self, action: &AttachmentsAction) -> bool {
        action.target == self.view.target
            && action.owner == self.view.owner
            && action.revision == self.view.attachments.revision
    }

    fn add_attachment_paths(
        &mut self,
        mut action: AttachmentsAction,
        paths: &[PathBuf],
        cx: &mut Context<Self>,
    ) {
        // Bun owns path admission and file descriptors. Never canonicalize or open a path here.
        action.paths = selection(paths).unwrap_or_default();
        self.perform_attachment(action, cx);
    }

    pub fn attachment_drop_zone(&self, zone: Div, theme: Theme, cx: &Context<Self>) -> Div {
        if driver() || !self.attachment_intake() {
            return zone;
        }
        let action = self.view.attachments.action(Op::Add, "");
        zone.drag_over::<ExternalPaths>(move |s, _, _, _| s.bg(rgb(theme.accent).opacity(0.12)))
            .on_drop(cx.listener(move |this, files: &ExternalPaths, window, cx| {
                if this.attachment_intake() && this.attachment_action_current(&action) {
                    cx.stop_propagation();
                    this.add_attachment_paths(action.clone(), files.paths(), cx);
                    this.focus_editor(window, cx);
                }
            }))
    }

    pub fn paste_attachments(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if driver()
            || !self.attachment_intake()
            || !self.editor.read(cx).focus_handle(cx).is_focused(window)
            || self.editor.read(cx).is_composing()
        {
            return;
        }
        let Some(item) = cx.read_from_clipboard() else {
            return;
        };
        let images = item
            .entries()
            .iter()
            .filter_map(|entry| match entry {
                ClipboardEntry::Image(image) => Some(image),
                _ => None,
            })
            .take(9)
            .collect::<Vec<_>>();
        if images.is_empty() {
            return;
        }
        cx.stop_propagation();
        window.prevent_default();
        let Some(pasted) = media::paste(&images) else {
            self.attachments_ui.notice = Some(
                "Could not paste these images. Choose up to 8 PNG, JPEG, WebP, GIF or BMP images, 2 MiB total, or attach files instead.",
            );
            cx.notify();
            return;
        };
        let mut action = self.view.attachments.action(Op::Paste, "");
        action.pasted = pasted;
        self.perform_attachment(action, cx);
    }

    pub fn attach_button(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Button> {
        if !self.view.attachments.can_attach && !(self.view.attachments.reading && intake_enabled())
        {
            return None;
        }
        let disabled = !self.attachment_intake();
        let target = self.view.target.clone();
        let button = theme
            .header_action("attach-files", "Attach Files", PLUS)
            .size(gpui_kit::px(22.))
            .disabled(disabled)
            .when(disabled, |b| b.opacity(0.4));
        Some(
            self.hints
                .attach(
                    button,
                    "attach-files",
                    self.attachments_ui.trigger.clone(),
                    Hint::new("Attach Files").shortcut("⌘⇧C", "Ctrl+Shift+C"),
                    window,
                    cx,
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    if this.view.target == target {
                        this.open_attachments(window, cx);
                    }
                })),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_and_isolated_intake_keep_driver_fixtures_separate() {
        assert!(intake_enabled_for(true, None));
        assert!(intake_enabled_for(true, Some("app")));
        assert!(intake_enabled_for(false, Some("isolated")));
        assert!(!intake_enabled_for(false, None));
        assert!(!intake_enabled_for(false, Some("app")));
        assert!(fixture_picker_allowed(
            false,
            Some("isolated"),
            Some("stdin")
        ));
        assert!(!fixture_picker_allowed(
            true,
            Some("isolated"),
            Some("stdin")
        ));
        assert!(!fixture_picker_allowed(false, Some("app"), Some("stdin")));
        assert!(!fixture_picker_allowed(
            false,
            Some("isolated"),
            Some("other")
        ));
    }

    #[test]
    fn attachment_excerpt_is_optional_for_existing_projections() {
        let file: AttachmentFileView = serde_json::from_str(
            r#"{"id":"synthetic","name":"notes.txt","size":5,"pending":false,"error":""}"#,
        )
        .expect("synthetic attachment projection");
        assert!(file.excerpt.is_empty());
        let file: AttachmentFileView =
            serde_json::from_str(r#"{"id":"synthetic","excerpt":"First line\nSecond line"}"#)
                .expect("synthetic text excerpt");
        assert_eq!(file.excerpt, "First line\nSecond line");
    }

    #[test]
    fn path_batches_are_bounded_and_never_partially_accepted() {
        let path = PathBuf::from("/synthetic/project/test.txt");
        assert!(selection(&vec![path.clone(); 9]).is_none());
        for invalid in ["relative", "https://invalid", "file:///synthetic", "/a\0b"] {
            assert!(selection(&[path.clone(), invalid.into()]).is_none());
        }
        assert!(selection(&[]).is_none());
        assert!(selection(&[format!("/{}", "x".repeat(4096)).into()]).is_none());
    }
}
