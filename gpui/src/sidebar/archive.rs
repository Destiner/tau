use std::collections::{HashMap, HashSet};

use gpui_kit::{
    AnyElement, Context, FocusHandle, KeyDownEvent, ListAlignment, ListState, Window, div, list,
    prelude::*, px, rgb,
};

use super::{CHEVRON_DOWN, CHEVRON_RIGHT, Entry};
use crate::{Tau, bridge::ArchiveGroup, theme::Theme, tooltip::Hint};

#[derive(Clone, Debug, PartialEq)]
struct Group {
    label: String,
    start: usize,
    count: usize,
    expanded: bool,
}

pub(super) struct ArchiveUi {
    state: ListState,
    groups: Vec<Group>,
    closed: HashSet<String>,
    controls: HashMap<String, (FocusHandle, FocusHandle)>,
    pending_focus: HashMap<usize, FocusHandle>,
    registered: HashMap<usize, FocusHandle>,
    target: String,
    selected: Option<usize>,
    seeded_width: Option<f32>,
}

impl ArchiveUi {
    pub(super) fn new() -> Self {
        Self {
            state: ListState::new(0, ListAlignment::Top, px(100.))
                .with_uniform_item_height(px(38.)),
            groups: Vec::new(),
            closed: HashSet::new(),
            controls: HashMap::new(),
            pending_focus: HashMap::new(),
            registered: HashMap::new(),
            target: "\0".into(),
            selected: None,
            seeded_width: None,
        }
    }

    fn sync(&mut self, groups: &[ArchiveGroup]) {
        // Only group ranges are indexed. The controller keeps ownership of every row.
        let mut start = 0;
        let next: Vec<_> = groups
            .iter()
            .map(|group| {
                let expanded = !self.closed.contains(&group.label);
                let count = 1 + if expanded { group.items.len() } else { 0 };
                let entry = Group {
                    label: group.label.clone(),
                    start,
                    count,
                    expanded,
                };
                start += count;
                entry
            })
            .collect();
        if next != self.groups {
            let old = self.state.logical_scroll_top();
            let anchor = self
                .locate(old.item_ix)
                .map(|(group, item)| (self.groups[group].label.clone(), item));
            self.state.reset_with_uniform_height(start, px(38.));
            self.registered.clear();
            self.pending_focus.clear();
            self.target = "\0".into();
            self.groups = next;
            if let Some((label, item)) = anchor
                && let Some(group) = self.groups.iter().find(|group| group.label == label)
            {
                self.state.scroll_to(gpui_kit::ListOffset {
                    item_ix: group.start + item.min(group.count.saturating_sub(1)),
                    offset_in_item: old.offset_in_item,
                });
            }
        }
    }

    fn locate(&self, index: usize) -> Option<(usize, usize)> {
        let group = self
            .groups
            .partition_point(|group| group.start <= index)
            .checked_sub(1)?;
        (index < self.groups[group].start + self.groups[group].count)
            .then_some((group, index - self.groups[group].start))
    }
}

impl Tau {
    pub(super) fn archive_list(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let groups = self.view.archived.as_deref().unwrap_or_default();
        {
            let mut archive = self.sidebar_ui.archive.borrow_mut();
            archive.sync(groups);
            archive.controls.retain(|_, (open, action)| {
                open.is_rendered(window)
                    || action.is_rendered(window)
                    || open.is_focused(window)
                    || action.is_focused(window)
            });
            // Splicing focus metadata also discards measurements and resets an
            // anchor inside that row. Restore both before the next layout.
            let offset = archive.state.logical_scroll_top();
            let pending = std::mem::take(&mut archive.pending_focus);
            let expired: Vec<_> = archive
                .registered
                .iter()
                .filter(|(index, focus)| {
                    !pending.contains_key(*index)
                        && !focus.is_rendered(window)
                        && !focus.contains_focused(window, cx)
                })
                .map(|(index, _)| *index)
                .collect();
            let mut changed = false;
            for index in expired {
                archive.state.splice_focusable(index..index + 1, [None]);
                archive.registered.remove(&index);
                changed = true;
            }
            for (index, focus) in pending {
                if index < archive.state.item_count()
                    && archive.registered.get(&index) != Some(&focus)
                {
                    archive
                        .state
                        .splice_focusable(index..index + 1, [Some(focus.clone())]);
                    archive.registered.insert(index, focus);
                    changed = true;
                }
            }
            if changed {
                archive.state = archive.state.clone().with_uniform_item_height(px(38.));
                archive.state.scroll_to(offset);
            }
            if archive.target != self.view.target {
                archive.target = self.view.target.clone();
                archive.selected = groups.iter().enumerate().find_map(|(group, value)| {
                    value
                        .items
                        .iter()
                        .position(|session| session.row.selected)
                        .map(|item| {
                            archive.groups[group].start
                                + if archive.groups[group].expanded {
                                    item + 1
                                } else {
                                    0
                                }
                        })
                });
            }
        }
        let selected = self
            .sidebar_ui
            .archive
            .borrow()
            .selected
            .or((!groups.is_empty()).then_some(0));
        if let Some(selected) = selected
            && let Some(focus) = self.archive_focus(selected, false, window, cx)
        {
            self.sidebar_ui.current.replace(Some(focus));
        }
        if groups.is_empty() {
            return div()
                .p(px(5.))
                .text_size(px(10.))
                .text_color(rgb(theme.faint))
                .child("No archived sessions")
                .into_any_element();
        }
        let width = self.sidebar_ui.width;
        if self.sidebar_ui.archive.borrow().seeded_width != Some(width) {
            self.sidebar_ui.archive.borrow_mut().seeded_width = Some(width);
            let view = cx.entity();
            // GPUI clears unknown height hints when the viewport width changes.
            // Restore estimates after that layout, without mounting unseen rows.
            window.on_next_frame(move |_, cx| {
                view.update(cx, |this, cx| {
                    if this.view.archived.is_some() && this.sidebar_ui.width == width {
                        let mut archive = this.sidebar_ui.archive.borrow_mut();
                        archive.state = archive.state.clone().with_uniform_item_height(px(38.));
                        cx.notify();
                    }
                });
            });
        }
        let state = self.sidebar_ui.archive.borrow().state.clone();
        let view = cx.entity();
        list(state, move |index, window, cx| {
            view.update(cx, |this, cx| this.archive_item(index, theme, window, cx))
        })
        .w_full()
        .flex_1()
        .min_h_0()
        .into_any_element()
    }

    fn archive_focus(
        &self,
        index: usize,
        trailing: bool,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<FocusHandle> {
        let (group, item) = self.sidebar_ui.archive.borrow().locate(index)?;
        let group = self.view.archived.as_ref()?.get(group)?;
        let id = if item == 0 {
            format!("archive-head-focus-{}", group.label)
        } else {
            let session = group.items.get(item - 1)?;
            format!("session-{}-{}", session.project, session.row.id)
        };
        let (leading, action) = self.archive_handles(id, cx);
        Some(if trailing && item != 0 {
            action
        } else {
            leading
        })
    }

    // Keyboard navigation runs outside layout. Keep just the mounted and
    // focused controls so a jump can target a row before its first paint.
    pub(super) fn archive_handles(
        &self,
        id: String,
        cx: &Context<Self>,
    ) -> (FocusHandle, FocusHandle) {
        self.sidebar_ui
            .archive
            .borrow_mut()
            .controls
            .entry(id)
            .or_insert_with(|| (cx.focus_handle(), cx.focus_handle()))
            .clone()
    }

    fn archive_navigation(
        &mut self,
        index: usize,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.view.projects_disabled
            || self.picker.is_some()
            || self.projects_open()
            || self.feedback_modal_open()
            || self.quit_open()
            || self.composing(cx)
        {
            return;
        }
        let key = &event.keystroke;
        if key.modifiers.control || key.modifiers.platform || key.modifiers.alt {
            return;
        }
        let state = self.sidebar_ui.archive.borrow().state.clone();
        let count = state.item_count();
        if count == 0 {
            return;
        }
        let row = self
            .sidebar_ui
            .archive
            .borrow()
            .locate(index)
            .is_some_and(|(_, item)| item > 0);
        let target = match key.key.as_str() {
            "up" => Some((index.saturating_sub(1), false)),
            "down" => Some(((index + 1).min(count - 1), false)),
            "home" => Some((
                if count > 1
                    && self
                        .sidebar_ui
                        .archive
                        .borrow()
                        .locate(1)
                        .is_some_and(|(_, item)| item > 0)
                {
                    1
                } else {
                    0
                },
                false,
            )),
            "end" => Some((count - 1, false)),
            "pageup" => Some((index.saturating_sub(10), false)),
            "pagedown" => Some(((index + 10).min(count - 1), false)),
            "tab" => {
                let leading = self
                    .archive_focus(index, false, window, cx)
                    .is_some_and(|f| f.is_focused(window));
                if key.modifiers.shift {
                    if row && !leading {
                        Some((index, false))
                    } else {
                        index.checked_sub(1).map(|i| (i, true))
                    }
                } else if row && leading {
                    Some((index, true))
                } else if index + 1 < count {
                    Some((index + 1, false))
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some((target, trailing)) = target
            && let Some(focus) = self.archive_focus(target, trailing, window, cx)
        {
            self.hints.dismiss();
            if target == count - 1 {
                // Anchor past the final item: layout walks backward using actual
                // row heights instead of estimates for unvisited group headers.
                state.scroll_to_end();
            } else if state.bounds_for_item(target).is_some() {
                state.scroll_to_reveal_item(target);
            } else {
                state.scroll_to(gpui_kit::ListOffset {
                    item_ix: target,
                    offset_in_item: px(0.),
                });
            }
            focus.focus(window, cx);
            cx.stop_propagation();
            window.prevent_default();
            cx.notify();
        }
    }

    fn archive_item(
        &self,
        index: usize,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some((group_index, item)) = self.sidebar_ui.archive.borrow().locate(index) else {
            return div().into_any_element();
        };
        let Some(group) = self
            .view
            .archived
            .as_ref()
            .and_then(|groups| groups.get(group_index))
        else {
            return div().into_any_element();
        };
        let content =
            if item == 0 {
                let label = group.label.clone();
                let expanded = !self.sidebar_ui.archive.borrow().closed.contains(&label);
                let id = format!("archive-group-{label}");
                let Some(focus) = self.archive_focus(index, false, window, cx) else {
                    return div().into_any_element();
                };
                self.hints
                    .attach(
                        theme
                            .button(id.clone(), label.clone())
                            .aria_expanded(expanded)
                            .disabled(self.view.projects_disabled)
                            .w_full()
                            .justify_start()
                            .h(px(22.))
                            .mt(px(6.))
                            .px(px(5.))
                            .gap(px(4.))
                            .text_color(rgb(theme.muted))
                            .text_size(px(10.))
                            .child(label.clone())
                            .child(theme.control_icon(
                                if expanded {
                                    CHEVRON_DOWN
                                } else {
                                    CHEVRON_RIGHT
                                },
                                10.,
                                theme.muted,
                            ))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if this.view.projects_disabled
                                    || !this.view.archived.as_ref().is_some_and(|groups| {
                                        groups.iter().any(|g| g.label == label)
                                    })
                                {
                                    return;
                                }
                                let mut archive = this.sidebar_ui.archive.borrow_mut();
                                if !archive.closed.remove(&label) {
                                    archive.closed.insert(label.clone());
                                }
                                cx.notify();
                            })),
                        &id,
                        focus,
                        Hint::new(format!(
                            "{} {}",
                            if expanded { "Collapse" } else { "Expand" },
                            group.label
                        )),
                        window,
                        cx,
                    )
                    .into_any_element()
            } else {
                let Some(session) = group.items.get(item - 1) else {
                    return div().into_any_element();
                };
                self.session_row(Entry::Archived(session), theme, window, cx)
                    .into_any_element()
            };
        let identity = if item == 0 {
            format!("header-{}", group.label)
        } else {
            let session = &group.items[item - 1];
            format!("{}-{}", session.project, session.row.id)
        };
        let root = window.use_keyed_state(format!("archive-item-focus-{identity}"), cx, |_, cx| {
            cx.focus_handle()
        });
        let root = root.read(cx).clone();
        self.sidebar_ui
            .archive
            .borrow_mut()
            .pending_focus
            .insert(index, root.clone());
        div()
            .id(format!("archive-item-{identity}"))
            .w_full()
            .track_focus(&root)
            .on_key_down(cx.listener(move |this, event, window, cx| {
                this.archive_navigation(index, event, window, cx);
            }))
            .child(content)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grouping_and_collapse_keep_a_bounded_index() {
        let groups: Vec<ArchiveGroup> = serde_json::from_value(serde_json::json!([
            { "label": "Today", "items": [{ "project": "fixture", "meta": "Fixture", "id": "one", "title": "One", "selected": false, "age": "now", "elapsed": "", "status": "Archived" }] },
            { "label": "Earlier", "items": [] }
        ])).unwrap();
        let mut archive = ArchiveUi::new();
        archive.sync(&groups);
        assert_eq!(archive.state.item_count(), 3);
        assert_eq!(archive.locate(1), Some((0, 1)));
        archive.state.scroll_to(gpui_kit::ListOffset {
            item_ix: 2,
            offset_in_item: px(3.),
        });
        archive.closed.insert("Today".into());
        archive.sync(&groups);
        assert_eq!(archive.state.item_count(), 2);
        assert_eq!(archive.state.logical_scroll_top().item_ix, 1);
        assert_eq!(archive.state.logical_scroll_top().offset_in_item, px(3.));
        assert_eq!(archive.locate(1), Some((1, 0)));
    }

    #[test]
    fn range_index_never_flattens_archived_rows() {
        let mut archive = ArchiveUi::new();
        archive.groups = vec![
            Group {
                label: "Today".into(),
                start: 0,
                count: 2001,
                expanded: true,
            },
            Group {
                label: "Yesterday".into(),
                start: 2001,
                count: 1,
                expanded: false,
            },
        ];
        assert_eq!(archive.locate(0), Some((0, 0)));
        assert_eq!(archive.locate(2000), Some((0, 2000)));
        assert_eq!(archive.locate(2001), Some((1, 0)));
        assert_eq!(archive.locate(2002), None);
    }
}
