use std::{cell::Cell, collections::VecDeque, sync::Arc};

use gpui_kit::{
    App, Context, Div, Entity, FocusHandle, Focusable, KeyDownEvent, ListOffset, ListState, Pixels,
    Role, Subscription, TestSupportExt, Window,
    base::{
        InputBase,
        input::{InputAccessibility, InputEvent, InputState},
    },
    div, point,
    prelude::*,
    px, rgb,
};

use crate::{
    Tau,
    bridge::{Message, View},
    theme::{CROSS, Theme},
    tooltip::Hint,
};

const LABEL: &str = "Find in Transcript";
pub(super) const FIND_CLEARANCE: f32 = 66.;
const PREVIOUS: &[u8] = include_bytes!("../assets/product-icons/search-chevron-up.svg");
const NEXT: &[u8] = include_bytes!("../assets/product-icons/search-chevron-down.svg");

#[derive(Default)]
struct Session {
    open: bool,
    query: String,
    ordinal: usize,
    anchor: Option<(String, usize)>,
    clearance: bool,
}

#[derive(Clone, Copy)]
struct Hit {
    row: usize,
    start: usize,
    end: usize,
}

// Lowercasing can change both UTF-8 length and the number of code points.
// Translate matches back to original character boundaries before painting.
fn occurrences(text: &str, needle: &str, row: usize, hits: &mut Vec<Hit>) {
    let folded = text.to_lowercase();
    let mut positions = text
        .char_indices()
        .scan(0usize, |offset, (i, c)| {
            let at = *offset;
            *offset += c.to_lowercase().map(char::len_utf8).sum::<usize>();
            Some((at, i))
        })
        .peekable();
    let ascii = text.is_ascii();
    let mut start = 0;
    for (from, matched) in folded.match_indices(needle) {
        if ascii {
            hits.push(Hit {
                row,
                start: from,
                end: from + matched.len(),
            });
            continue;
        }
        while positions.peek().is_some_and(|(i, _)| *i <= from) {
            start = positions.next().unwrap().1;
        }
        while positions
            .peek()
            .is_some_and(|(i, _)| *i < from + matched.len())
        {
            positions.next();
        }
        let end = positions.peek().map_or(text.len(), |(_, i)| *i);
        hits.push(Hit { row, start, end });
    }
}

impl Session {
    fn close(&mut self, hits: &mut Vec<Hit>) {
        self.open = false;
        *hits = Vec::new();
    }

    fn search(&mut self, messages: &[Arc<Message>], hits: &mut Vec<Hit>, keep: usize) {
        hits.truncate(hits.partition_point(|hit| hit.row < keep));
        if self.query.trim().is_empty() {
            return;
        }
        let needle = self.query.to_lowercase();
        for (row, message) in messages.iter().enumerate().skip(keep) {
            if matches!(message.kind.as_str(), "user" | "assistant") {
                occurrences(
                    message.details.display.as_deref().unwrap_or(&message.text),
                    &needle,
                    row,
                    hits,
                );
            }
        }
        // Keep the exact occurrence through insertions; clamp if it vanished.
        if let Some((id, start)) = &self.anchor
            && let Some(row) = messages.iter().position(|m| &m.id == id)
            && let Ok(index) = hits.binary_search_by_key(&(row, *start), |h| (h.row, h.start))
        {
            self.ordinal = index;
        } else {
            self.ordinal = self.ordinal.min(hits.len().saturating_sub(1));
            self.remember(messages, hits);
        }
    }

    fn remember(&mut self, messages: &[Arc<Message>], hits: &[Hit]) {
        self.anchor = hits
            .get(self.ordinal)
            .map(|hit| (messages[hit.row].id.clone(), hit.start));
    }

    fn navigate(&mut self, previous: bool, messages: &[Arc<Message>], hits: &[Hit]) {
        if !hits.is_empty() {
            self.ordinal = if previous {
                self.ordinal + hits.len() - 1
            } else {
                self.ordinal + 1
            } % hits.len();
            self.remember(messages, hits);
        }
    }

    fn status(&self, total: usize) -> String {
        if self.query.trim().is_empty() {
            String::new()
        } else if total == 0 {
            "No matches".into()
        } else {
            format!("{} / {total}", self.ordinal + 1)
        }
    }
}

#[derive(Default)]
struct Saved(VecDeque<(String, Session)>);

impl Saved {
    fn switch(&mut self, prior: &View, next: &View, session: &mut Session) {
        // The bridge exposes the active target, not the set of live controllers.
        // Bound cached queries and never carry one into a replacement target.
        let old = std::mem::take(session);
        if let Some(index) = self.0.iter().position(|(key, _)| key == &next.target)
            && let Some((_, saved)) = self.0.remove(index)
        {
            *session = saved;
        }
        if prior.owner != next.owner
            && !prior.target.is_empty()
            && (old.open || !old.query.is_empty() || old.clearance)
        {
            self.0.push_front((prior.target.clone(), old));
            self.0.truncate(32);
        }
    }
}

pub struct FindUi {
    input: Entity<InputState>,
    _listeners: [Subscription; 2],
    origin: Option<FocusHandle>,
    session: Session,
    saved: Saved,
    hits: Vec<Hit>,
    reveal: Cell<bool>,
}

impl FindUi {
    pub fn composing(&self, cx: &App) -> bool {
        self.session.open && self.input.read(cx).is_composing()
    }
    pub fn new(window: &mut Window, cx: &mut Context<Tau>) -> Self {
        let input = cx.new(|cx| {
            let mut field = InputState::new(window, cx).placeholder("Search");
            field.set_accessibility(
                InputAccessibility::new(Some(Role::TextInput)).with_label(Some(LABEL.into())),
            );
            field.set_editor_style(Theme::for_window(window, cx).editor());
            field
        });
        // Tau survives host Restart; these observers must follow this UI state instead.
        let theme =
            cx.observe_global_in::<gpui_kit::component::Theme>(window, |this, window, cx| {
                this.find_ui.input.update(cx, |field, cx| {
                    field.set_editor_style(Theme::for_window(window, cx).editor());
                    cx.notify();
                });
            });
        let change = cx.subscribe(&input, |this, field, event: &InputEvent, cx| {
            if !matches!(event, InputEvent::Change) || !this.find_visible() {
                return;
            }
            let find = &mut this.find_ui;
            let query = field.read(cx).value();
            if query.as_ref() == find.session.query {
                return;
            }
            find.session.query = query.to_string();
            find.session.ordinal = 0;
            find.session.anchor = None;
            find.session.search(&this.view.messages, &mut find.hits, 0);
            find.request_reveal();
            cx.notify();
        });
        Self {
            input,
            _listeners: [theme, change],
            origin: None,
            saved: Saved::default(),
            session: Session::default(),
            hits: Vec::new(),
            reveal: Cell::new(false),
        }
    }

    fn request_reveal(&mut self) {
        self.reveal.set(!self.hits.is_empty());
        // Retain the extra inset after closing so the reader doesn't jump.
        self.session.clearance |= !self.hits.is_empty();
    }
}

impl Tau {
    pub fn can_find(&self) -> bool {
        self.host.is_some()
            && !self.view.owner.is_empty()
            && !self.view.projects_disabled
            && !self.view.loading
            && !self.view.empty
            && !self.view.messages.is_empty()
    }

    pub(super) fn find_visible(&self) -> bool {
        self.find_ui.session.open && !self.view.loading && !self.view.empty
    }

    pub fn find_focused(&self, window: &Window, cx: &App) -> bool {
        self.find_visible()
            && self
                .find_ui
                .input
                .read(cx)
                .focus_handle(cx)
                .is_focused(window)
    }

    pub fn sync_find(&mut self, next: &View, window: &mut Window, cx: &mut Context<Self>) {
        let find = &mut self.find_ui;
        let switched = self.view.owner != next.owner || self.view.target != next.target;
        if switched {
            find.reveal.set(false);
            find.origin = None;
            find.hits = Vec::new();
            find.saved.switch(&self.view, next, &mut find.session);
            find.input.update(cx, |field, cx| {
                field.set_value(find.session.query.clone(), window, cx)
            });
        }
        if !find.session.open || next.loading || next.empty {
            find.reveal.set(false);
            return;
        }
        if switched || self.view.loading || self.view.empty {
            find.session.search(&next.messages, &mut find.hits, 0);
        } else if !Arc::ptr_eq(&self.view.messages, &next.messages) {
            let keep = self
                .view
                .messages
                .iter()
                .zip(next.messages.iter())
                .take_while(|(a, b)| Arc::ptr_eq(a, b))
                .count();
            find.session.search(&next.messages, &mut find.hits, keep);
        }
    }

    pub fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_find() || self.picker.is_some() {
            return;
        }
        self.hints.dismiss();
        let find = &mut self.find_ui;
        if !find.session.open {
            find.origin = window.focused(cx);
            find.session.open = true;
            find.session.search(&self.view.messages, &mut find.hits, 0);
        }
        find.input.update(cx, |field, cx| {
            field.focus(window, cx);
            field.select_all(window, cx);
        });
        cx.notify();
    }

    fn close_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let find = &mut self.find_ui;
        find.session.close(&mut find.hits);
        find.reveal.set(false);
        self.hints.dismiss();
        if let Some(origin) = find.origin.take().filter(|handle| {
            handle.is_rendered(window)
                && (self.view.can_draft || handle != &self.editor.read(cx).focus_handle(cx))
        }) {
            origin.focus(window, cx);
        } else {
            self.focus_editor(window, cx);
        }
        cx.notify();
    }

    fn navigate_find(&mut self, previous: bool, window: &mut Window, cx: &mut Context<Self>) {
        let find = &mut self.find_ui;
        find.session
            .navigate(previous, &self.view.messages, &find.hits);
        find.request_reveal();
        find.input.update(cx, |field, cx| field.focus(window, cx));
        cx.notify();
    }

    pub fn find_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.picker.is_some() || self.host.is_none() {
            return false;
        }
        let key = &event.keystroke;
        if key.key == "f"
            && key.modifiers.secondary(cx)
            && key.modifiers.number_of_modifiers() == 1
            && self.can_find()
        {
            if !event.is_held {
                self.open_find(window, cx);
            }
        } else if key.key == "escape" && self.find_visible() {
            self.close_find(window, cx);
        } else if key.key == "enter"
            && self.find_focused(window, cx)
            && key.modifiers.number_of_modifiers() == u8::from(key.modifiers.shift)
        {
            self.navigate_find(key.modifiers.shift, window, cx);
        } else {
            return false;
        }
        cx.stop_propagation();
        window.prevent_default();
        true
    }

    pub fn find_ranges(&self, index: usize, theme: Theme) -> Vec<crate::markdown::Mark> {
        if !self.find_visible() {
            return Vec::new();
        }
        let find = &self.find_ui;
        let start = find.hits.partition_point(|h| h.row < index);
        find.hits[start..]
            .iter()
            .take_while(|h| h.row == index)
            .enumerate()
            .map(|(i, h)| {
                let current = start + i == find.session.ordinal;
                (
                    h.start..h.end,
                    gpui_kit::HighlightStyle {
                        background_color: Some(
                            rgb(theme.accent)
                                .opacity(if current { 1. } else { 0.3 })
                                .into(),
                        ),
                        color: Some(rgb(if current { 0x10141c } else { theme.text }).into()),
                        ..Default::default()
                    },
                )
            })
            .collect()
    }

    pub fn transcript_inset(&self) -> Pixels {
        if self.find_ui.session.clearance {
            px(FIND_CLEARANCE)
        } else {
            px(28.)
        }
    }

    fn take_reveal(&self) -> Option<(usize, f32)> {
        let find = &self.find_ui;
        if !find.reveal.replace(false) {
            return None;
        }
        let hit = find.hits.get(find.session.ordinal)?;
        let fraction =
            (hit.start as f32 / self.view.messages[hit.row].text.len().max(1) as f32).min(1.);
        Some((hit.row, fraction))
    }

    pub fn find_list_content(&self, content: Div, list: ListState) -> Div {
        let reveal = self.take_reveal();
        // Mount the hit by index before using its measured height. Query the
        // list from its parent, outside the list's mutable layout borrow.
        if let Some((index, _)) = reveal {
            list.scroll_to(ListOffset {
                item_ix: index,
                offset_in_item: px(0.),
            });
        }
        let width = list.viewport_bounds().size.width;
        content.on_children_prepainted(move |_, window, _| {
            let viewport = list.viewport_bounds();
            let target =
                reveal.and_then(|(index, fraction)| Some((list.bounds_for_item(index)?, fraction)));
            // GPUI clears even the height hints on first layout and width
            // changes. Without estimates a pixel scroll skips unmeasured rows.
            if viewport.size.width != width {
                list.clone()
                    .with_uniform_item_height(px(crate::scroll::history::ROW_ESTIMATE));
            }
            let Some((row, fraction)) = target else {
                return;
            };
            let offset = list.scroll_px_offset_for_scrollbar().y;
            let next = reveal_offset(
                offset,
                list.max_offset_for_scrollbar().y,
                viewport.size.height,
                row.top() - viewport.top(),
                row.size.height,
                fraction,
            );
            // Only the leading overdraw has known heights. Pull the hit just
            // below Find, not across estimated rows that may be pages tall.
            let next = next.min(offset + px(FIND_CLEARANCE));
            if offset != next {
                list.scroll_by(offset - next);
                window.request_animation_frame();
            }
        })
    }

    pub fn find_content(&self, content: Div) -> Div {
        let Some((index, fraction)) = self.take_reveal() else {
            return content;
        };
        let scroll = self.transcript.clone();
        // The scroll handle tracks only the centered column. These child bounds
        // are already in window coordinates, including this frame's scroll offset.
        content.on_children_prepainted(move |rows, window, _| {
            let Some(row) = rows.get(index) else { return };
            let viewport = scroll.bounds();
            let offset = scroll.offset();
            let y = reveal_offset(
                offset.y,
                scroll.max_offset().y,
                viewport.size.height,
                row.top() - viewport.top(),
                row.size.height,
                fraction,
            );
            if offset.y != y {
                scroll.set_offset(point(offset.x, y));
                window.request_animation_frame();
            }
        })
    }

    pub fn find_bar(
        &self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement> {
        if !self.find_visible() {
            return None;
        }
        let find = &self.find_ui;
        let status = find.session.status(find.hits.len());
        let mut controls = div()
            .id("transcript-find")
            .test_support()
            .role(Role::Search)
            .aria_label(LABEL)
            .occlude()
            .flex()
            .items_center()
            .gap(px(2.))
            .w(px(324.))
            .max_w_full()
            .min_w_0()
            .p(px(5.))
            .border_1()
            .border_color(theme.border)
            .bg(rgb(theme.raised))
            .rounded(px(6.))
            .shadow(vec![theme.soft_shadow(3., 12.)])
            .child(
                InputBase::new("find-input")
                    .semantic_owner(find.input.entity_id())
                    .flex_1()
                    .min_w(px(35.))
                    .h(px(24.))
                    .px(px(6.))
                    .text_size(px(12.))
                    .child(find.input.clone()),
            )
            .child(
                div()
                    .id("find-count")
                    .test_support()
                    .role(Role::Status)
                    .aria_label(status.clone())
                    .w(px(72.))
                    .flex_shrink_0()
                    .text_right()
                    .pr(px(6.))
                    .text_color(rgb(theme.muted))
                    .text_size(px(11.))
                    .child(status),
            );
        for (id, label, icon, previous) in [
            ("find-previous", "Previous Match", PREVIOUS, Some(true)),
            ("find-next", "Next Match", NEXT, Some(false)),
            ("find-close", "Close Find", CROSS, None),
        ] {
            let disabled = previous.is_some() && find.hits.is_empty();
            let button = theme
                .button(id, label)
                .disabled(disabled)
                .size(px(24.))
                .when(disabled, |button| button.opacity(0.45))
                .focus_visible(move |s| s.shadow(vec![theme.focus_ring()]))
                .child(theme.control_icon(icon, 14., theme.muted));
            controls = controls.child(
                self.hints
                    .button(button, id, Hint::new(label).below(), window, cx)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if let Some(previous) = previous {
                            this.navigate_find(previous, window, cx);
                        } else {
                            this.close_find(window, cx);
                        }
                    })),
            );
        }
        Some(
            div()
                .absolute()
                .top(px(38.))
                .left(px(12.))
                .right(px(12.))
                .flex()
                .justify_end()
                .child(controls),
        )
    }
}

fn reveal_offset(
    offset: Pixels,
    max: Pixels,
    height: Pixels,
    top: Pixels,
    row_height: Pixels,
    fraction: f32,
) -> Pixels {
    let clearance = px(FIND_CLEARANCE).min(height);
    let center = (height + clearance) / 2.;
    let anchor = if row_height > height - clearance {
        row_height * fraction
    } else {
        row_height / 2.
    };
    (offset + center - top - anchor).clamp(-max, px(0.))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lowercase_matches_map_back_to_source_boundaries() {
        let source = "✨ İSTANBUL π K";
        for (term, expected) in [("i", "İ"), ("stanbul", "STANBUL"), ("π", "π"), ("k", "K")] {
            let mut hits = Vec::new();
            occurrences(source, term, 0, &mut hits);
            assert_eq!(hits.len(), 1);
            assert_eq!(&source[hits[0].start..hits[0].end], expected);
        }
    }

    fn message(id: &str, kind: &str, text: &str) -> Arc<Message> {
        Arc::new(
            serde_json::from_value(
                serde_json::json!({"id":id,"kind":kind,"text":text,"details":{}}),
            )
            .unwrap(),
        )
    }

    #[test]
    fn literal_non_overlapping_occurrences_wrap_and_exclude_other_rows() {
        let rows = [
            message("a", "user", "Ä.*ä.*"),
            message("b", "error", "Ä.*"),
            message("c", "assistant", "Ä.*"),
        ];
        let mut session = Session {
            query: "ä.*".into(),
            ..Session::default()
        };
        let mut hits = Vec::new();
        session.search(&rows, &mut hits, 0);
        assert_eq!(session.status(hits.len()), "1 / 3");
        session.navigate(true, &rows, &hits);
        assert_eq!(session.status(hits.len()), "3 / 3");
        assert_eq!(hits[session.ordinal].row, 2);
        session.navigate(false, &rows, &hits);
        assert_eq!(session.ordinal, 0);
        session.navigate(false, &rows, &hits);
        assert_eq!(session.anchor, Some(("a".into(), "Ä.*".len())));
    }

    #[test]
    fn blank_and_missing_queries_differ_and_navigation_is_inert() {
        let rows = [message("a", "assistant", "test   ")];
        let mut session = Session {
            query: "   ".into(),
            ..Session::default()
        };
        let mut hits = Vec::new();
        session.search(&rows, &mut hits, 0);
        assert!(hits.is_empty());
        assert_eq!(session.status(hits.len()), "");
        session.query = " test".into();
        session.search(&rows, &mut hits, 0);
        session.navigate(true, &rows, &hits);
        assert_eq!(session.status(hits.len()), "No matches");
        assert_eq!(session.ordinal, 0);
    }

    #[test]
    fn streaming_preserves_exact_occurrence_then_clamps_if_removed() {
        let mut rows = vec![message("a", "user", "aaa"), message("b", "assistant", "aa")];
        let mut session = Session {
            query: "aa".into(),
            ..Session::default()
        };
        let mut hits = Vec::new();
        session.search(&rows, &mut hits, 0);
        assert_eq!(hits.len(), 2);
        session.navigate(false, &rows, &hits);
        rows[1] = message("b", "assistant", "aaaa");
        session.search(&rows, &mut hits, 1);
        assert_eq!(session.status(hits.len()), "2 / 3");
        rows.insert(0, message("new", "user", "aa"));
        session.search(&rows, &mut hits, 0);
        assert_eq!(session.status(hits.len()), "3 / 4");
        rows.pop();
        session.search(&rows, &mut hits, 2);
        assert_eq!(session.status(hits.len()), "2 / 2");
        assert_eq!(session.anchor, Some(("a".into(), 0)));
    }

    #[test]
    fn released_results_rebuild_with_query_and_selected_occurrence_intact() {
        let rows = [message("a", "user", "aaa"), message("b", "assistant", "aa")];
        let mut session = Session {
            open: true,
            query: "a".into(),
            ..Session::default()
        };
        let mut hits = Vec::new();
        session.search(&rows, &mut hits, 0);
        session.navigate(true, &rows, &hits);
        let anchor = session.anchor.clone();
        assert_eq!(session.status(hits.len()), "5 / 5");
        assert!(hits.capacity() > 0);

        session.close(&mut hits);
        assert!(!session.open);
        assert!(hits.is_empty());
        assert_eq!(hits.capacity(), 0);
        assert_eq!(session.query, "a");
        assert_eq!(session.anchor, anchor);

        session.open = true;
        session.search(&rows, &mut hits, 0);
        assert_eq!(session.status(hits.len()), "5 / 5");
        assert_eq!(session.anchor, anchor);
        assert_eq!(hits[session.ordinal].row, 1);
        assert_eq!(hits[session.ordinal].start, 1);
    }

    #[test]
    fn switching_restores_only_the_matching_controller_and_target() {
        let view = |owner: &str, target: &str| View {
            owner: owner.into(),
            target: target.into(),
            ..View::default()
        };
        let a = view("a", "a1");
        let b = view("b", "b1");
        let mut saved = Saved::default();
        let mut session = Session {
            open: true,
            query: "alpha".into(),
            ordinal: 3,
            ..Session::default()
        };
        saved.switch(&a, &b, &mut session);
        assert!(!session.open && session.query.is_empty());
        session.query = "beta".into();
        saved.switch(&b, &a, &mut session);
        assert!(session.open);
        assert_eq!(session.query, "alpha");
        assert_eq!(session.ordinal, 3);
        saved.switch(&a, &view("a", "a2"), &mut session);
        assert!(!session.open && session.query.is_empty());
        saved.switch(&view("a", "a2"), &b, &mut session);
        assert!(!session.open);
        assert_eq!(session.query, "beta");
    }

    #[test]
    fn reveal_uses_already_scrolled_bounds_and_clamps_at_both_ends() {
        let offset = |top| reveal_offset(px(-300.), px(900.), px(452.), px(top), px(40.), 0.);
        assert_eq!(offset(239.), px(-300.));
        assert_eq!(offset(-248.), px(0.));
        assert_eq!(offset(950.), px(-900.));
    }
}
