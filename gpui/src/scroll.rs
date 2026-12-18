pub(super) mod history;
use history::{Bookmark, History, WINDOW_ROWS};

use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    rc::Rc,
};

use gpui_kit::{
    App, Axis, Context, Div, FollowMode, ListOffset, Pixels, ScrollHandle, TestSupportExt, Window,
    base::{Button, ScrollableMask, Scrollbar, ScrollbarMode},
    div, point,
    prelude::*,
    px, rgb,
};

use crate::{Tau, bridge::View, find::FIND_CLEARANCE, theme::Theme, tooltip::Hint};

const POSITION_LIMIT: usize = 50;
const FOLLOW_THRESHOLD: f32 = 48.;
const DOWN: &[u8] = include_bytes!("../assets/product-icons/search-chevron-down.svg");

// Keep the gesture mask fixed over the viewport while the content moves.
// It claims sideways swipes before either transcript scroller sees them.
pub fn horizontal(
    key: &str,
    content: impl StatefulInteractiveElement + Styled + IntoElement,
    window: &mut Window,
    cx: &mut App,
) -> Div {
    let handle = window
        .use_keyed_state(format!("horizontal:{key}"), cx, |_, _| ScrollHandle::new())
        .read(cx)
        .clone();
    div()
        .relative()
        .min_w_0()
        .max_w_full()
        .child(content.w_full().overflow_hidden().track_scroll(&handle))
        .child(ScrollableMask::new(Axis::Horizontal, &handle).id(key.to_owned()))
}

fn jump_fits_search(search_open: bool, viewport_height: Pixels) -> bool {
    // Keep the 30px target and its lower inset below Find's clearance.
    !search_open || viewport_height >= px(FIND_CLEARANCE + 30. + 12.)
}

#[derive(PartialEq)]
struct Session {
    owner: String,
    id: String,
}

impl Session {
    fn from_view(view: &View) -> Self {
        // target = [controller key, runtime generation, Pi session id]. A runtime
        // restart is not a replacement session, but a new id on the same key is.
        let id = serde_json::from_str::<(String, u64, String)>(&view.target)
            .ok()
            .filter(|(owner, _, id)| owner == &view.owner && !id.is_empty())
            .map_or_else(|| view.target.clone(), |(_, _, id)| id);
        Self {
            owner: view.owner.clone(),
            id,
        }
    }
}

#[derive(Default)]
pub struct ScrollUi {
    target: String,
    scrollbar_epoch: usize,
    active: Option<Session>,
    parked: VecDeque<(Session, Bookmark)>,
    restore: Option<Bookmark>,
    history: Option<History>,
    had_messages: bool,
    painted_top: Rc<Cell<Option<Pixels>>>,
    anchors: Rc<RefCell<MessageAnchors>>,
}

struct MessageAnchor {
    id: String,
    content_y: Pixels,
}

// Retain only one reading anchor, not geometry for the whole transcript.
#[derive(Default)]
struct MessageAnchors {
    previous: Option<MessageAnchor>,
    matched: Option<MessageAnchor>,
    visible: Option<MessageAnchor>,
    enabled: bool,
}

impl MessageAnchors {
    fn begin(&mut self, enabled: bool) {
        self.enabled = enabled;
        self.matched = None;
        self.visible = None;
        if !enabled {
            self.previous = None;
        }
    }

    fn observe(&mut self, id: &str, y: Pixels, bottom: Pixels, height: Pixels, top: Pixels) {
        if !self.enabled {
            return;
        }
        if self.previous.as_ref().is_some_and(|anchor| anchor.id == id) {
            self.matched = Some(MessageAnchor {
                id: id.to_owned(),
                content_y: y + top,
            });
        }
        if self.visible.is_none() && bottom > px(0.) && y < height {
            self.visible = Some(MessageAnchor {
                id: id.to_owned(),
                content_y: y + top,
            });
        }
    }

    fn finish(
        &mut self,
        previous_top: Option<Pixels>,
        before: Position,
        after: Position,
    ) -> Option<Pixels> {
        // The new layout can clamp a parked offset all the way to the
        // bottom. That is not an explicit scroll or a request to follow.
        if !self.enabled || !before.parked() || before.top.min(after.max) != after.top {
            self.previous = None;
            return None;
        }
        let adjustment = (previous_top == Some(before.top))
            .then(|| {
                let old = self.previous.as_ref()?;
                let new = self.matched.as_ref()?;
                let top = (before.top + new.content_y - old.content_y).clamp(px(0.), after.max);
                (top != after.top).then_some(top)
            })
            .flatten();
        // After a correction the old row remains the reading anchor, even if
        // its uncorrected bounds were outside the viewport during this layout.
        self.previous = if adjustment.is_some() {
            self.matched.take()
        } else {
            self.visible.take()
        };
        adjustment
    }
}

#[derive(Clone, Copy)]
struct Position {
    top: Pixels,
    max: Pixels,
}

impl Position {
    fn read(scroll: &ScrollHandle) -> Self {
        let max = scroll.max_offset().y;
        // Wheel deltas aren't clamped by GPUI until prepaint.
        Self {
            top: (-scroll.offset().y).clamp(px(0.), max),
            max,
        }
    }

    fn parked(self) -> bool {
        self.max - self.top > px(FOLLOW_THRESHOLD)
    }

    fn follow_resize(self, previous_top: Option<Pixels>, after: Self) -> bool {
        previous_top == Some(self.top)
            && !self.parked()
            && self.max != after.max
            && self.top == after.top
            && after.top != after.max
    }
}

impl ScrollUi {
    fn activate(&mut self, session: Session, position: Position) {
        let history = self.history.take();
        let saved = self.restore.take().or_else(|| match history {
            Some(history) => history.bookmark(),
            None => position.parked().then_some(Bookmark::Pixel(position.top)),
        });
        if let (Some(previous), Some(bookmark)) = (self.active.replace(session), saved) {
            self.parked.push_front((previous, bookmark));
        }
        self.restore = self
            .parked
            .iter()
            .position(|(key, _)| Some(key) == self.active.as_ref())
            .and_then(|i| self.parked.remove(i))
            .map(|(_, top)| top);
        self.parked.truncate(POSITION_LIMIT);
    }

    // Switch only when the transcript actually renders. Loading frames and
    // coalesced switches mustn't save a new session's key with the old geometry.
    fn prepare(&mut self, view: &View, scroll: &mut ScrollHandle) -> bool {
        if self.target != view.target
            || self
                .active
                .as_ref()
                .is_none_or(|key| key.owner != view.owner)
        {
            self.activate(Session::from_view(view), Position::read(scroll));
            self.had_messages = false;
            self.target.clone_from(&view.target);
            // Never carry an in-progress thumb drag into a different session.
            self.scrollbar_epoch = self.scrollbar_epoch.wrapping_add(1);
            *scroll = ScrollHandle::new();
            self.painted_top.set(None);
            // Old row callbacks must never write into a new target's anchors.
            self.anchors = Rc::default();
        }
        let position = Position::read(scroll);
        if self.had_messages && view.messages.is_empty() {
            self.restore = match self.history.take() {
                Some(history) => history.bookmark(),
                None => position.parked().then_some(Bookmark::Pixel(position.top)),
            };
        }
        self.had_messages = !view.messages.is_empty();
        if let Some(history) = &mut self.history {
            history.sync(&view.messages);
            return !history.state.is_following_tail();
        }
        if self.had_messages
            && (view.messages.len() >= WINDOW_ROWS
                || matches!(self.restore, Some(Bookmark::Row(..))))
        {
            // Crossing the threshold must not kick a parked reader to the end.
            let bookmark = self.restore.take().or_else(|| {
                if !position.parked() {
                    return None;
                }
                let anchors = self.anchors.borrow();
                Some(if let Some(row) = &anchors.previous {
                    Bookmark::Row(
                        row.id.clone(),
                        ListOffset {
                            item_ix: 0,
                            // A prepended prefix replaces the short column's
                            // top inset. Preserve the row's signed displacement.
                            offset_in_item: position.top - row.content_y,
                        },
                    )
                } else {
                    Bookmark::Pixel(position.top)
                })
            });
            let history = History::new(&view.messages, bookmark);
            let parked = !history.state.is_following_tail();
            self.history = Some(history);
            self.anchors = Rc::default();
            *scroll = ScrollHandle::new();
            return parked;
        }
        if self.had_messages
            && let Some(Bookmark::Pixel(top)) = self.restore.take()
        {
            self.anchors.borrow_mut().begin(false);
            scroll.set_offset(point(px(0.), -top));
            return true;
        }
        if position.top == position.max {
            // Resolve against this frame's layout, including composer, prompt,
            // sidebar, font and window size changes that don't emit a new View.
            scroll.scroll_to_bottom();
        }
        position.parked()
    }
}

impl Tau {
    pub fn jump_to_latest(&mut self, cx: &mut Context<Self>) {
        if self.scroll_ui.target != self.view.target {
            return;
        }
        self.scroll_ui.restore = None;
        self.scroll_ui.anchors.borrow_mut().begin(false);
        if let Some(history) = &self.scroll_ui.history {
            history.state.set_follow_mode(FollowMode::Tail);
        } else {
            self.transcript
                .set_offset(point(px(0.), -self.transcript.max_offset().y));
        }
        self.hints.dismiss();
        cx.notify();
    }

    /// Wrap each completed message row before adding it to transcript content.
    /// IDs must be stable within the active target; no message text is retained.
    pub fn anchor_message_row(&self, id: &str, row: Div) -> Div {
        if self.scroll_ui.history.is_some() {
            return row;
        }
        let anchors = self.scroll_ui.anchors.clone();
        let scroll = self.transcript.clone();
        let id = id.to_owned();
        row.on_children_prepainted(move |bounds, _, _| {
            let Some(body) = bounds.first() else {
                return;
            };
            let viewport = scroll.bounds();
            anchors.borrow_mut().observe(
                &id,
                body.origin.y - viewport.origin.y,
                body.origin.y + body.size.height - viewport.origin.y,
                viewport.size.height,
                Position::read(&scroll).top,
            );
        })
    }

    pub fn transcript_viewport(
        &mut self,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let jump = self.scroll_ui.prepare(&self.view, &mut self.transcript);
        let scroll = self.transcript.clone();
        let before = Position::read(&scroll);
        let search_open = self.find_visible();
        let list = self.scroll_ui.history.as_ref().map(|h| h.state.clone());
        let epoch = self.scroll_ui.scrollbar_epoch;
        let scrollbar = match &list {
            Some(state) => Scrollbar::vertical(state).id(("history-scrollbar", epoch)),
            None => Scrollbar::vertical(&scroll).id(("transcript-scrollbar", epoch)),
        };
        let height = list.as_ref().map_or_else(
            || scroll.bounds().size.height,
            |s| s.viewport_bounds().size.height,
        );
        let jump_fits = jump_fits_search(search_open, height);
        let painted_top = self.scroll_ui.painted_top.clone();
        let anchors = self.scroll_ui.anchors.clone();
        // Find may position a hit during prepaint. Disable anchoring for its
        // entire lifetime rather than competing with search clearance/layout.
        anchors.borrow_mut().begin(jump && !search_open);
        let mut viewport = div()
            .relative()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .overflow_hidden()
            .flex()
            .flex_col()
            .child(self.transcript(theme, list.clone(), window, cx))
            .child(scrollbar.mode(ScrollbarMode::Hover))
            .on_children_prepainted(move |_, window, _| {
                if let Some(state) = &list {
                    if jump == state.is_following_tail()
                        || (jump
                            && jump_fits
                                != jump_fits_search(
                                    search_open,
                                    state.viewport_bounds().size.height,
                                ))
                    {
                        window.request_animation_frame();
                    }
                    return;
                }
                let after = Position::read(&scroll);
                // A small wheel step must accumulate rather than snapping back
                // each frame. Find and history set their own offsets in prepaint.
                let previous_top = painted_top.replace(Some(after.top));
                let anchored_top = anchors.borrow_mut().finish(previous_top, before, after);
                if let Some(top) = anchored_top {
                    scroll.set_offset(point(scroll.offset().x, -top));
                    painted_top.set(Some(top));
                    window.request_animation_frame();
                } else if !jump && before.follow_resize(previous_top, after) {
                    scroll.set_offset(point(px(0.), -after.max));
                    window.request_animation_frame();
                } else if jump != after.parked()
                    || (jump
                        && jump_fits != jump_fits_search(search_open, scroll.bounds().size.height))
                {
                    window.request_animation_frame();
                }
            });
        if jump && jump_fits {
            let label = "Jump to Latest";
            let button = Button::new("jump-to-latest")
                .accessibility_label(label)
                .size(px(30.))
                .rounded(px(15.))
                .bg(rgb(theme.raised))
                .border_1()
                .border_color(theme.border)
                .shadow(vec![theme.soft_shadow(2., 8.)])
                .hover(move |s| s.bg(rgb(theme.user)))
                .focus_visible(move |s| s.shadow(vec![theme.focus_ring()]))
                .child(theme.control_icon(DOWN, 15., theme.text))
                .on_click(cx.listener(|this, _, window, cx| {
                    this.jump_to_latest(cx);
                    this.focus_editor(window, cx);
                }));
            viewport = viewport.child(
                div()
                    .absolute()
                    .bottom(px(12.))
                    .right(px(20.))
                    .block_mouse_except_scroll()
                    .child(self.hints.button(
                        button,
                        "jump-to-latest",
                        Hint::new(label),
                        window,
                        cx,
                    )),
            );
        }
        viewport.id("transcript-viewport").test_support()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn position(top: f32, max: f32) -> Position {
        Position {
            top: px(top),
            max: px(max),
        }
    }

    fn session(id: &str, generation: u64) -> Session {
        Session::from_view(&View {
            owner: "owner".into(),
            target: format!(r#"["owner",{generation},"{id}"]"#),
            ..View::default()
        })
    }

    fn reading_anchor() -> MessageAnchors {
        let mut anchors = MessageAnchors::default();
        anchors.begin(true);
        anchors.observe("row", px(-20.), px(100.), px(300.), px(400.));
        assert_eq!(
            anchors.finish(None, position(400., 1000.), position(400., 1000.)),
            None
        );
        anchors
    }

    #[test]
    fn parked_reader_tracks_growth_and_shrink_above_a_message() {
        for delta in [160., -80.] {
            let mut anchors = reading_anchor();
            anchors.begin(true);
            anchors.observe(
                "row",
                px(-20. + delta),
                px(100. + delta),
                px(300.),
                px(400.),
            );
            assert_eq!(
                anchors.finish(
                    Some(px(400.)),
                    position(400., 1000.),
                    position(400., 1000. + delta)
                ),
                Some(px(400. + delta))
            );
            anchors.begin(true);
            anchors.observe("row", px(-20.), px(100.), px(300.), px(400. + delta));
            assert_eq!(
                anchors.finish(
                    Some(px(400. + delta)),
                    position(400. + delta, 1000. + delta),
                    position(400. + delta, 1000. + delta)
                ),
                None
            );
        }
    }

    #[test]
    fn shrink_past_the_old_offset_is_not_a_jump_to_latest() {
        let mut anchors = reading_anchor();
        anchors.begin(true);
        anchors.observe("row", px(-120.), px(0.), px(300.), px(350.));
        assert_eq!(
            anchors.finish(Some(px(400.)), position(400., 500.), position(350., 350.)),
            Some(px(250.))
        );
    }

    #[test]
    fn same_total_height_can_still_move_the_reading_anchor() {
        let mut anchors = reading_anchor();
        anchors.begin(true);
        anchors.observe("row", px(40.), px(160.), px(300.), px(400.));
        assert_eq!(
            anchors.finish(Some(px(400.)), position(400., 1000.), position(400., 1000.)),
            Some(px(460.))
        );
    }

    #[test]
    fn scrolling_history_search_and_follow_override_anchors() {
        for (painted, before, after) in [
            (Some(px(390.)), position(400., 1000.), position(400., 1100.)),
            (Some(px(400.)), position(400., 1000.), position(500., 1100.)),
            (Some(px(400.)), position(400., 1000.), position(300., 300.)),
            (Some(px(980.)), position(980., 1000.), position(980., 1100.)),
        ] {
            let mut anchors = reading_anchor();
            anchors.begin(true);
            anchors.observe("row", px(80.), px(200.), px(300.), before.top);
            assert_eq!(anchors.finish(painted, before, after), None);
        }
        let mut anchors = reading_anchor();
        anchors.begin(false);
        anchors.observe("row", px(80.), px(200.), px(300.), px(400.));
        assert_eq!(
            anchors.finish(Some(px(400.)), position(400., 1000.), position(400., 1100.)),
            None
        );
        assert!(anchors.previous.is_none());
    }

    #[test]
    fn growth_inside_or_below_the_anchor_does_not_move_it() {
        let mut anchors = reading_anchor();
        anchors.begin(true);
        anchors.observe("row", px(-20.), px(500.), px(300.), px(400.));
        assert_eq!(
            anchors.finish(Some(px(400.)), position(400., 1000.), position(400., 1400.)),
            None
        );
    }

    #[test]
    fn correction_cannot_exceed_the_new_scroll_range() {
        let mut anchors = reading_anchor();
        anchors.begin(true);
        anchors.observe("row", px(1200.), px(1300.), px(300.), px(400.));
        assert_eq!(
            anchors.finish(Some(px(400.)), position(400., 1000.), position(400., 1100.)),
            Some(px(1100.))
        );
    }

    #[test]
    fn removed_anchor_reseeds_without_reusing_old_geometry() {
        let mut anchors = reading_anchor();
        anchors.begin(true);
        anchors.observe("replacement", px(-10.), px(100.), px(300.), px(400.));
        assert_eq!(
            anchors.finish(Some(px(400.)), position(400., 1000.), position(400., 1100.)),
            None
        );
        assert_eq!(anchors.previous.as_ref().unwrap().id, "replacement");
    }

    #[test]
    fn only_first_visible_message_is_selected_and_adjustment_is_clamped() {
        let mut anchors = MessageAnchors::default();
        anchors.begin(true);
        anchors.observe("above", px(-100.), px(0.), px(300.), px(400.));
        anchors.observe("below", px(300.), px(500.), px(300.), px(400.));
        anchors.observe("first", px(-10.), px(100.), px(300.), px(400.));
        anchors.observe("second", px(100.), px(200.), px(300.), px(400.));
        anchors.finish(None, position(400., 1000.), position(400., 1000.));
        assert_eq!(anchors.previous.as_ref().unwrap().id, "first");
        anchors.begin(true);
        anchors.observe("first", px(-800.), px(-700.), px(300.), px(400.));
        assert_eq!(
            anchors.finish(Some(px(400.)), position(400., 1000.), position(400., 1000.)),
            Some(px(0.))
        );
    }

    #[test]
    fn target_switch_detaches_anchor_callbacks() {
        let mut ui = ScrollUi::default();
        let stale = ui.anchors.clone();
        *stale.borrow_mut() = reading_anchor();
        ui.anchors = Rc::default();
        stale.borrow_mut().begin(true);
        stale
            .borrow_mut()
            .observe("row", px(80.), px(200.), px(300.), px(400.));
        assert!(ui.anchors.borrow().previous.is_none());
        assert!(ui.anchors.borrow().matched.is_none());
    }

    #[test]
    fn jump_target_never_competes_with_find_in_a_short_viewport() {
        assert!(jump_fits_search(false, px(60.)));
        assert!(!jump_fits_search(true, px(107.)));
        assert!(jump_fits_search(true, px(108.)));
    }

    #[test]
    fn scrolling_and_find_take_precedence_over_growth() {
        let near = position(952., 1000.);
        assert!(!near.follow_resize(Some(near.top), near));
        assert!(near.follow_resize(Some(near.top), position(952., 1200.)));
        assert!(!near.follow_resize(Some(px(955.)), position(952., 1200.)));
        assert!(!near.follow_resize(Some(near.top), position(100., 1200.)));
        assert!(!position(951., 1000.).follow_resize(Some(px(951.)), position(951., 1200.)));
        assert!(!position(1000., 1000.).follow_resize(Some(px(1000.)), position(800., 800.)));
    }

    #[test]
    fn restore_survives_runtime_restart_and_switch_while_hydrating() {
        let mut ui = ScrollUi::default();
        let empty = position(0., 0.);
        ui.activate(session("a", 1), empty);
        ui.activate(session("b", 1), position(240., 1000.));
        assert_eq!(ui.restore, None);
        ui.activate(session("a", 2), position(880., 900.));
        assert_eq!(ui.restore, Some(Bookmark::Pixel(px(240.))));
        ui.activate(session("b", 1), empty);
        assert_eq!(ui.restore, None);
        ui.activate(session("a", 2), empty);
        assert_eq!(ui.restore, Some(Bookmark::Pixel(px(240.))));
    }

    #[test]
    fn bounded_positions_do_not_cross_controllers() {
        let mut ui = ScrollUi::default();
        for i in 0..POSITION_LIMIT + 2 {
            ui.activate(session(&i.to_string(), 1), position(0., 400.));
        }
        assert_eq!(ui.parked.len(), POSITION_LIMIT);
        assert!(!ui.parked.iter().any(|(key, _)| key.id == "0"));
        let mut other = session("2", 1);
        other.owner = "other".into();
        ui.activate(other, position(0., 0.));
        assert_eq!(ui.restore, None);
    }
}
