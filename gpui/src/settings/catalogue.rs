use std::collections::HashSet;

use gpui_kit::{
    AnyElement, ClickEvent, Context, Focusable, FontWeight, Role, SharedString, TestSupportExt,
    Window, accesskit::Toggled, base::Button, div, prelude::*, px, rgb, rgba, uniform_list,
};

use super::Stop;
use crate::{
    Tau,
    theme::{self, Theme},
};

const HANDLE_PREFIX: &str = "catalogue-model:";

// The owning interactive row supplies the `settings-checkbox` hover group.
pub(super) fn checkbox(theme: Theme, selected: bool) -> gpui_kit::Div {
    let border = theme::mix(rgb(theme.muted), theme.border, 0.9);
    div()
        .size(px(14.))
        .flex_shrink_0()
        .rounded(px(2.))
        .border_1()
        .border_color(if selected { rgb(theme.accent) } else { border })
        .bg(rgb(if selected { theme.accent } else { theme.panel }))
        .flex()
        .items_center()
        .justify_center()
        .when(!selected, |element| {
            element.group_hover("settings-checkbox", move |style| {
                style.border_color(rgb(theme.text)).bg(rgba(theme.hover))
            })
        })
        .when(selected, |element| {
            element.child(theme::icon(
                include_bytes!("../../assets/product-icons/checkbox.svg"),
                12.,
                theme.canvas,
            ))
        })
}

impl Tau {
    pub(super) fn settings_catalogue(
        &mut self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let state = self.view.settings.clone();
        let target = self.view.target.clone();
        let disabled = state.shared_pi
            || state.models_locked
            || state.loading
            || state.confirmation.is_some()
            || self.settings_ui.sent > self.view.ack;
        let height = (window.viewport_size().height - px(275.)).clamp(px(100.), px(360.));
        let keys: HashSet<String> = state
            .models
            .iter()
            .map(|model| format!("{HANDLE_PREFIX}{}", model.id))
            .collect();
        let removed_focus = self.settings_ui.handles.iter().any(|(id, handle)| {
            id.starts_with(HANDLE_PREFIX) && !keys.contains(id) && handle.is_focused(window)
        });
        // Filtering must not transfer an old index's focus to an unrelated model.
        if removed_focus && self.settings_open() && state.confirmation.is_none() {
            self.settings_ui
                .input
                .read(cx)
                .focus_handle(cx)
                .focus(window, cx);
        }
        self.settings_ui
            .handles
            .retain(|id, _| !id.starts_with(HANDLE_PREFIX) || keys.contains(id));
        let handles: Vec<_> = state
            .models
            .iter()
            .enumerate()
            .map(|(index, model)| {
                let id = format!("{HANDLE_PREFIX}{}", model.id);
                let focus = self.settings_ui.handle(&id, cx);
                // Preserve a focused disabled row so Tab can still leave it in either direction.
                if !disabled || focus.is_focused(window) {
                    self.settings_ui.stops.push(Stop {
                        id,
                        focus: focus.clone(),
                        row: Some(index),
                    });
                }
                focus
            })
            .collect();
        if state.models.is_empty() {
            return div()
                .id("settings-catalogue")
                .test_support()
                .h(height)
                .min_h_0()
                .max_h(height)
                .child(
                    div()
                        .id("settings-empty")
                        .test_support()
                        .role(Role::Status)
                        .text_color(rgb(theme.muted))
                        .when(!state.loading, |element| {
                            element.child("No matching models.")
                        }),
                )
                .into_any_element();
        }
        let scroll = self.settings_ui.catalogue_scroll.clone();
        let count = state.models.len();
        div()
            .id("settings-catalogue")
            .test_support()
            .flex()
            .flex_col()
            // Inline save errors take space above the list. Its measured viewport
            // must shrink too, or End can land behind the dialog's clip.
            .h(height)
            .min_h_0()
            .min_w_0()
            .max_h(height)
            .overflow_hidden()
            .child(
                uniform_list(
                    "settings-catalogue-list",
                    count,
                    cx.processor(move |this, range: std::ops::Range<usize>, window, cx| {
                        if !this.settings_open()
                            || this.view.target != target
                            || this.view.settings.token != state.token
                            || this.view.settings.page != "models"
                            || this.view.settings.models_tab != "available"
                        {
                            return Vec::new();
                        }
                        // A wheel scroll can unmount the focused checkbox. Bind its handle to
                        // one inert row shell until it returns, preserving the modal key path
                        // without scrolling the reader back or inventing another Tab stop.
                        let retained = handles
                            .iter()
                            .enumerate()
                            .find(|(index, handle)| {
                                !range.contains(index) && handle.is_focused(window)
                            })
                            .map(|(index, handle)| (index, handle.clone()));
                        let first = range.start;
                        range
                            .filter_map(|index| {
                                let model = state.models.get(index)?;
                                let focus = &handles[index];
                                let action = state.action(&target, "model-toggle").item(&model.id);
                                let selected = model.selected;
                                let label = format!(
                                    "{} {} · {}",
                                    if selected { "Remove" } else { "Add" },
                                    model.name,
                                    model.provider
                                );
                                let button = Button::new(SharedString::from(format!(
                                    "settings-model-{index}"
                                )))
                                .role(Role::CheckBox)
                                .aria_toggled(if selected {
                                    Toggled::True
                                } else {
                                    Toggled::False
                                })
                                .accessibility_label(label)
                                .track_focus(focus)
                                .disabled(disabled)
                                .w_full()
                                .h(px(30.))
                                .min_h(px(30.))
                                .px(px(10.))
                                .py(px(2.))
                                .rounded(px(4.))
                                .min_w_0()
                                .overflow_hidden()
                                .justify_start()
                                .gap(px(12.))
                                .when(!disabled, |element| element.group("settings-checkbox"))
                                .text_size(px(11.))
                                .text_color(rgb(theme.text))
                                .hover(move |style| style.bg(rgba(theme.hover)))
                                .focus_visible(move |style| {
                                    style.bg(rgba(theme.hover)).shadow(vec![theme.focus_ring()])
                                })
                                .styles(|styles| styles.disabled(|style| style.opacity(0.45)))
                                .child(
                                    checkbox(theme, selected)
                                        .id(SharedString::from(format!(
                                            "settings-model-checkbox-{index}"
                                        )))
                                        .test_support(),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!(
                                            "settings-model-identity-{index}"
                                        )))
                                        .test_support()
                                        .flex()
                                        .flex_1()
                                        .items_baseline()
                                        .gap(px(10.))
                                        .min_w_0()
                                        .overflow_hidden()
                                        .child(
                                            div()
                                                .flex_shrink_0()
                                                .max_w_full()
                                                .truncate()
                                                .font_weight(FontWeight::MEDIUM)
                                                .child(model.name.clone()),
                                        )
                                        .child(
                                            div()
                                                .min_w_0()
                                                .truncate()
                                                .text_size(px(10.))
                                                .text_color(rgb(theme.muted))
                                                .child(model.provider.clone()),
                                        ),
                                )
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    let state = &this.view.settings;
                                    if state.page != "models"
                                        || state.models_tab != "available"
                                        || state.shared_pi
                                        || state.models_locked
                                        || state.loading
                                        || !state.models.iter().any(|model| model.id == action.id)
                                    {
                                        return;
                                    }
                                    this.settings_send(action.clone(), cx);
                                }));
                                Some(
                                    div()
                                        .id(SharedString::from(format!(
                                            "settings-catalogue-row:{}",
                                            model.id
                                        )))
                                        .h(px(30.))
                                        .w_full()
                                        .min_w_0()
                                        .when(index == first, |element| {
                                            element.when_some(
                                                retained.clone(),
                                                |element, (index, focus)| {
                                                    let action = state
                                                        .action(&target, "model-toggle")
                                                        .item(&state.models[index].id);
                                                    element
                                                        .track_focus(&focus.clone().tab_stop(false))
                                                        .on_click(cx.listener(
                                                            move |this, event, window, cx| {
                                                                if !focus.is_focused(window)
                                                                    || !matches!(
                                                                        event,
                                                                        ClickEvent::Keyboard(_)
                                                                    )
                                                                {
                                                                    return;
                                                                }
                                                                let state = &this.view.settings;
                                                                if state.page != "models"
                                                                    || state.models_tab
                                                                        != "available"
                                                                    || state.shared_pi
                                                                    || state.models_locked
                                                                    || state.loading
                                                                    || !state.models.iter().any(
                                                                        |model| {
                                                                            model.id == action.id
                                                                        },
                                                                    )
                                                                {
                                                                    return;
                                                                }
                                                                this.settings_send(
                                                                    action.clone(),
                                                                    cx,
                                                                );
                                                            },
                                                        ))
                                                },
                                            )
                                        })
                                        .child(button),
                                )
                            })
                            .collect()
                    }),
                )
                .track_scroll(&scroll)
                .flex_1()
                .min_h_0()
                .w_full(),
            )
            .into_any_element()
    }
}
