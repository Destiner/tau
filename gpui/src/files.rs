mod image;

use gpui_kit::{
    AnyElement, Context, Div, FocusHandle, KeyDownEvent, ObjectFit, Role, TestSupportExt, Window,
    base::{FocusTrapElement, SelectableText},
    div, img,
    prelude::*,
    px, rgb, rgba,
};

use crate::{
    Tau,
    bridge::{Action, View},
    theme::{MONO, Size, Theme, Tone},
    tooltip::Hint,
};

#[derive(Clone, Default, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FilesView {
    pub enabled: bool,
    pub preview: Option<FilePreview>,
}

#[derive(Clone, Default, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FilePreview {
    pub token: String,
    pub target: String,
    pub path: String,
    pub filename: String,
    pub directory: String,
    pub status: String,
    pub text: String,
    pub image: String,
    pub width: u32,
    pub height: u32,
    pub truncated: bool,
    pub error: String,
}

impl FilePreview {
    fn identity(&self) -> (String, String, String) {
        (self.target.clone(), self.path.clone(), self.token.clone())
    }

    fn action(&self, verb: &str) -> FilesAction {
        FilesAction {
            target: self.target.clone(),
            path: self.path.clone(),
            token: self.token.clone(),
            verb: verb.into(),
        }
    }

    fn message(&self) -> &'static str {
        match self.status.as_str() {
            "loading" => "Loading file…",
            "text" if self.text.is_empty() => "Empty file",
            "text" => "",
            "image" => "Could not display this image. Close and reopen the preview to try again.",
            "unsupported" => "Preview is not available for this file.",
            // Bridge errors may contain implementation details; never display them verbatim.
            "error" => "Could not load this file. Try again.",
            _ => "Preview is not available for this file.",
        }
    }
}

#[derive(Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesAction {
    pub target: String,
    pub path: String,
    pub token: String,
    pub verb: String,
}

#[derive(Clone, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FileLink {
    pub label: String,
    pub path: String,
}

pub struct FilesUi {
    modal: FocusHandle,
    close: FocusHandle,
    retry: FocusHandle,
    origin: Option<FocusHandle>,
    identity: Option<(String, String, String)>,
    image: image::ImageCache,
}

impl FilesUi {
    pub fn new(_window: &mut Window, cx: &mut Context<Tau>) -> Self {
        Self {
            modal: cx.focus_handle(),
            close: cx.focus_handle(),
            retry: cx.focus_handle(),
            origin: None,
            identity: None,
            image: image::ImageCache::default(),
        }
    }
}

fn active_preview(view: &View) -> Option<&FilePreview> {
    view.files.preview.as_ref().filter(|preview| {
        view.files.enabled && preview.target == view.target && !preview.path.is_empty()
    })
}

impl Tau {
    pub fn files_open(&self) -> bool {
        active_preview(&self.view).is_some()
    }

    fn files_other_modal(&self) -> bool {
        self.feedback_modal_open()
            || self.projects_open()
            || self.quit_open()
            || self.picker.is_some()
    }

    fn files_operation(&mut self, verb: &str, cx: &mut Context<Self>) {
        if self.files_other_modal() {
            return;
        }
        let Some(preview) = active_preview(&self.view) else {
            return;
        };
        if self.files_ui.identity.as_ref() != Some(&preview.identity())
            || (verb == "retry" && preview.status != "error")
        {
            return;
        }
        self.dispatch(Action::Files(preview.action(verb)), cx);
    }

    // Call before applying the incoming View. Content updates never reclaim focus.
    pub fn sync_files(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        self.files_ui.image.sync(active_preview(next));
        let identity = active_preview(next).map(FilePreview::identity);
        let was_open = self.files_ui.identity.is_some();
        let changed = identity != self.files_ui.identity;
        self.files_ui.identity = identity;
        if self.files_ui.identity.is_some() && changed {
            if !was_open && self.files_ui.origin.is_none() {
                self.files_ui.origin = window.focused(cx);
            }
            if (!was_open || self.files_ui.retry.is_focused(window))
                && !self.files_other_modal()
                && !next.feedback_state.modal
                && next.projects_state.rename.is_none()
            {
                self.hints.dismiss();
                self.files_ui.close.focus(window, cx);
            }
        } else if was_open && self.files_ui.identity.is_none() {
            let origin = self.files_ui.origin.take();
            cx.defer_in(window, move |this, window, cx| {
                if this.files_open() || this.files_other_modal() {
                    return;
                }
                if let Some(origin) =
                    origin.filter(|handle| *handle != this.root_focus && handle.is_rendered(window))
                {
                    origin.focus(window, cx);
                } else {
                    this.focus_editor(window, cx);
                }
            });
        }
    }

    // After other modal handlers, before picker/composer/global shortcuts.
    pub fn files_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.files_open() || self.files_other_modal() {
            return false;
        }
        let key = &event.keystroke;
        match key.key.as_str() {
            "escape" if !event.is_held && key.modifiers.number_of_modifiers() == 0 => {
                self.files_operation("close", cx)
            }
            "tab" if key.modifiers.number_of_modifiers() == u8::from(key.modifiers.shift) => {
                let retry = active_preview(&self.view).is_some_and(|p| p.status == "error");
                let next = if retry && !self.files_ui.retry.is_focused(window) {
                    &self.files_ui.retry
                } else {
                    &self.files_ui.close
                };
                next.focus(window, cx);
            }
            "enter" | "space" if !event.is_held && key.modifiers.number_of_modifiers() == 0 => {
                if self.files_ui.retry.is_focused(window) {
                    self.files_operation("retry", cx);
                } else if self.files_ui.close.is_focused(window) {
                    self.files_operation("close", cx);
                } else {
                    return true;
                }
            }
            // Let SelectableText receive copy/selection keys, but not app shortcuts.
            _ => return true,
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn file_links(
        &self,
        id: &str,
        links: &[FileLink],
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut row = div().flex().flex_wrap().gap(px(6.)).min_w_0();
        for (index, link) in links.iter().enumerate() {
            let path = link.path.clone();
            let target = self.view.target.clone();
            let state = window.use_keyed_state(
                format!("file-link-focus-{id}-{target}-{index}-{path}"),
                cx,
                |_, cx| cx.focus_handle(),
            );
            let focus = state.read(cx).clone();
            let trigger = focus.clone();
            let label = if link.label.is_empty() {
                &link.path
            } else {
                &link.label
            };
            let disabled = !self.view.files.enabled || path.is_empty();
            row = row.child(
                theme
                    .button(format!("file-link-{id}-{index}-{path}"), label.clone())
                    .track_focus(&focus)
                    .disabled(disabled)
                    .when(disabled, |button| button.opacity(0.45))
                    .max_w_full()
                    .min_w_0()
                    .px(px(6.))
                    .py(px(3.))
                    .text_size(px(11.))
                    .text_color(rgb(theme.accent))
                    .focus_visible(move |style| style.shadow(vec![theme.focus_ring()]))
                    .child(div().min_w_0().truncate().child(label.clone()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.view.files.enabled
                            || this.view.target != target
                            || path.is_empty()
                            || this.files_other_modal()
                            || this.files_open()
                        {
                            return;
                        }
                        this.files_ui.origin = Some(trigger.clone());
                        this.dispatch(
                            Action::Files(FilesAction {
                                target: target.clone(),
                                path: path.clone(),
                                token: String::new(),
                                verb: "open".into(),
                            }),
                            cx,
                        );
                    })),
            );
        }
        row
    }

    pub fn files_overlay(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let preview = active_preview(&self.view)?;
        let close = self
            .hints
            .attach(
                theme.header_action("file-close", "Close Preview", crate::theme::CROSS),
                "file-close",
                self.files_ui.close.clone(),
                Hint::new("Close Preview").below(),
                window,
                cx,
            )
            .on_click(cx.listener(|this, _, _, cx| this.files_operation("close", cx)));
        let mut footer = div()
            .flex()
            .items_center()
            .justify_end()
            .gap(px(8.))
            .px(px(16.));
        if preview.status == "error" {
            let retry = self
                .hints
                .attach(
                    theme.action("file-retry", "Retry", Tone::Primary, Size::Sm, false),
                    "file-retry",
                    self.files_ui.retry.clone(),
                    Hint::new("Retry"),
                    window,
                    cx,
                )
                .on_click(cx.listener(|this, _, _, cx| this.files_operation("retry", cx)));
            footer = footer.child(retry);
        }
        let image = (preview.status == "image")
            .then(|| self.files_ui.image.image.clone())
            .flatten();
        let message = if image.is_some() {
            ""
        } else {
            preview.message()
        };
        let viewport_width = f32::from(window.viewport_size().width);
        let text_gutter = if viewport_width <= 720. { 20. } else { 40. };
        let location_width = (viewport_width * 0.7).min(620.);
        let content = div()
            .id("file-preview-content")
            .test_support()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .overflow_scroll()
            .when(preview.status == "text", |body| {
                body.px(px(text_gutter))
                    .pt(px(20.))
                    .pb(px(40.))
                    .text_size(px(12.))
                    .line_height(px(19.8))
                    .cursor_text()
            })
            .when(
                preview.status == "text" && !preview.text.is_empty(),
                |body| {
                    body.font_family(MONO).whitespace_nowrap().child(
                        SelectableText::new(
                            format!("file-text-{}", preview.token),
                            preview.text.clone(),
                        )
                        .selection_color(rgba(theme.selection).into()),
                    )
                },
            )
            .when_some(image, |body, image| {
                let available_width = viewport_width.max(1.);
                let available_height = (f32::from(window.viewport_size().height) - 46.).max(1.);
                let scale = (available_width / preview.width.max(1) as f32)
                    .min(available_height / preview.height.max(1) as f32)
                    .min(1.);
                body.child(
                    div()
                        .id("file-preview-image")
                        .test_support()
                        .role(Role::Image)
                        .aria_label(if preview.filename.is_empty() {
                            "Image preview".to_owned()
                        } else {
                            preview.filename.clone()
                        })
                        .size_full()
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(
                            img(image)
                                .object_fit(ObjectFit::Contain)
                                .w(px(preview.width as f32 * scale))
                                .h(px(preview.height as f32 * scale))
                                .max_w_full()
                                .max_h_full(),
                        ),
                )
            })
            .when(!message.is_empty(), |body| {
                body.flex().items_center().justify_center().child(
                    div()
                        .id("file-preview-status")
                        .test_support()
                        .text_size(px(11.))
                        .line_height(px(16.5))
                        .when(preview.status == "loading", |message| {
                            message.role(Role::Status)
                        })
                        .when(
                            preview.status == "error" || preview.status == "image",
                            |message| message.role(Role::Alert),
                        )
                        .text_color(rgb(
                            if preview.status == "error" || preview.status == "image" {
                                theme.danger
                            } else {
                                theme.muted
                            },
                        ))
                        .child(message),
                )
            });
        let panel = div()
            .id("files-dialog")
            .test_support()
            .role(Role::Dialog)
            .aria_label("File Preview")
            .focus_trap("files-dialog", &self.files_ui.modal)
            .tab_stop(false)
            .absolute()
            .inset_0()
            .occlude()
            .min_h_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(rgb(theme.panel))
            .text_color(rgb(theme.text))
            .text_size(px(12.))
            .line_height(px(19.))
            .child(
                div()
                    .relative()
                    .flex()
                    .items_center()
                    .justify_center()
                    .flex_shrink_0()
                    .h(px(46.))
                    .child(
                        div()
                            .id("file-preview-location")
                            .test_support()
                            .flex()
                            .items_baseline()
                            .max_w(px(location_width))
                            .min_w_0()
                            .gap(px(7.))
                            .text_size(px(11.))
                            .line_height(px(16.5))
                            .child(div().flex_shrink_0().max_w_full().truncate().child(
                                if preview.filename.is_empty() {
                                    preview.path.clone()
                                } else {
                                    preview.filename.clone()
                                },
                            ))
                            .when(!preview.directory.is_empty(), |header| {
                                header.child(
                                    div()
                                        .min_w_0()
                                        .text_color(rgb(theme.muted))
                                        .truncate()
                                        .child(preview.directory.clone()),
                                )
                            }),
                    )
                    .child(div().absolute().top(px(9.)).right(px(12.)).child(close)),
            )
            .child(content)
            .when(preview.truncated, |panel| {
                panel.child(
                    div()
                        .id("file-truncated")
                        .role(Role::Status)
                        .absolute()
                        .right(px(12.))
                        .bottom(px(10.))
                        .px(px(7.))
                        .py(px(3.))
                        .rounded(px(4.))
                        .border_1()
                        .border_color(theme.border)
                        .bg(rgb(theme.panel))
                        .text_size(px(10.))
                        .line_height(px(15.))
                        .text_color(rgb(theme.muted))
                        .child("Showing first 512 KiB"),
                )
            })
            .when(preview.status == "error", |panel| {
                panel.child(footer.pb(px(16.)))
            });
        Some(panel.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_and_close_keep_request_identity() {
        let view: FilesView = serde_json::from_str(r#"{"enabled":true,"preview":{"token":"a","target":"session","path":"src/a.rs","filename":"a.rs","directory":"src","status":"text","text":"hello","image":"","truncated":true,"error":""}}"#).unwrap();
        let preview = view.preview.unwrap();
        assert_eq!((preview.width, preview.height), (0, 0));
        assert!(preview.truncated);
        let action = serde_json::to_value(preview.action("close")).unwrap();
        assert_eq!(
            action,
            serde_json::json!({
                "target": "session", "path": "src/a.rs", "token": "a", "verb": "close"
            })
        );
        let mut other = preview.clone();
        other.target = "another session".into();
        assert_ne!(preview.identity(), other.identity());
    }

    #[test]
    fn states_are_visible_and_errors_do_not_expose_bridge_details() {
        for status in [
            "loading",
            "image",
            "unsupported",
            "error",
            "unknown",
            "text",
        ] {
            let preview = FilePreview {
                status: status.into(),
                error: "private backend detail".into(),
                ..Default::default()
            };
            assert!(!preview.message().is_empty());
            assert!(!preview.message().contains("private"));
        }
        let populated = FilePreview {
            status: "text".into(),
            text: "contents".into(),
            ..Default::default()
        };
        assert_eq!(populated.message(), "");
    }

    #[test]
    fn missing_files_and_link_fields_are_inert_defaults() {
        let view: FilesView = serde_json::from_str("{}").unwrap();
        assert!(!view.enabled);
        assert!(view.preview.is_none());
        let link: FileLink = serde_json::from_str("{}").unwrap();
        assert!(link.path.is_empty());
    }
}
