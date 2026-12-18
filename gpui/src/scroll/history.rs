use std::sync::Arc;

use gpui_kit::{FollowMode, ListAlignment, ListOffset, ListState, Pixels, px};

use crate::bridge::Message;

// Keep small conversations in the continuous, selectable column. Once the
// column becomes a list, keep it virtual even if compaction shortens it.
pub(super) const WINDOW_ROWS: usize = 96;
pub(crate) const ROW_ESTIMATE: f32 = 60.;

#[derive(Debug, PartialEq)]
pub(super) enum Bookmark {
    Pixel(Pixels),
    Row(String, ListOffset),
}

pub(super) struct History {
    pub state: ListState,
    messages: Arc<Vec<Arc<Message>>>,
}

impl History {
    pub fn new(messages: &Arc<Vec<Arc<Message>>>, bookmark: Option<Bookmark>) -> Self {
        // One final item owns activity, extension prompts and bottom padding.
        let state = ListState::new(messages.len() + 1, ListAlignment::Top, px(240.))
            .with_uniform_item_height(px(ROW_ESTIMATE));
        state.set_follow_mode(FollowMode::Tail);
        let history = Self {
            state,
            messages: messages.clone(),
        };
        if let Some(bookmark) = bookmark {
            history.restore(bookmark);
        }
        history
    }

    fn restore(&self, bookmark: Bookmark) {
        match bookmark {
            Bookmark::Pixel(top) => {
                self.state.scroll_to(ListOffset::default());
                self.state.scroll_by(top);
            }
            Bookmark::Row(id, mut offset) => {
                offset.item_ix = self
                    .messages
                    .iter()
                    .position(|m| m.id == id)
                    .unwrap_or_else(|| offset.item_ix.min(self.messages.len().saturating_sub(1)));
                self.state.scroll_to(offset);
            }
        }
    }

    pub fn bookmark(&self) -> Option<Bookmark> {
        if self.state.is_following_tail() {
            return None;
        }
        let offset = self.state.logical_scroll_top();
        let message = self.messages.get(offset.item_ix)?;
        Some(Bookmark::Row(message.id.clone(), offset))
    }

    pub fn sync(&mut self, messages: &Arc<Vec<Arc<Message>>>) {
        if Arc::ptr_eq(&self.messages, messages) {
            return;
        }
        let keep = self
            .messages
            .iter()
            .zip(messages.iter())
            .take_while(|(a, b)| Arc::ptr_eq(a, b))
            .count();
        // The preceding row's spacing also depends on the next row's kind.
        let first = keep.saturating_sub(1);
        if messages.len() == self.messages.len()
            && self.messages[keep..]
                .iter()
                .zip(&messages[keep..])
                .all(|(old, new)| old.id == new.id)
        {
            self.state.remeasure_items(first..messages.len());
            self.messages = messages.clone();
            return;
        }
        let bookmark = self.bookmark();
        self.state
            .splice(first..self.messages.len(), messages.len() - first);
        if messages.len() - first > 1 {
            self.state = self
                .state
                .clone()
                .with_uniform_item_height(px(ROW_ESTIMATE));
        }
        self.messages = messages.clone();
        if let Some(bookmark) = bookmark {
            self.restore(bookmark);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(start: usize, end: usize) -> Arc<Vec<Arc<Message>>> {
        Arc::new(
            (start..end)
                .map(|i| {
                    Arc::new(Message {
                        id: i.to_string(),
                        kind: "user".into(),
                        text: i.to_string(),
                        details: Default::default(),
                    })
                })
                .collect(),
        )
    }

    #[test]
    fn prepend_and_reopen_keep_the_logical_reading_position() {
        let mut list = History::new(&rows(500, 5000), None);
        assert!(list.bookmark().is_none());
        list.state.scroll_to(ListOffset {
            item_ix: 17,
            offset_in_item: px(12.),
        });
        list.sync(&rows(0, 5000));
        let expected = ListOffset {
            item_ix: 517,
            offset_in_item: px(12.),
        };
        assert_eq!(list.state.logical_scroll_top(), expected);
        let reopened = History::new(&rows(0, 5000), list.bookmark());
        assert_eq!(reopened.state.logical_scroll_top(), expected);
        list.sync(&rows(0, 5000));
        assert_eq!(list.state.logical_scroll_top(), expected);
    }

    #[test]
    fn following_survives_streamed_replacements_and_compaction() {
        let mut list = History::new(&rows(0, 5000), None);
        for count in [5001, 5001, 15] {
            list.sync(&rows(0, count));
            assert_eq!(list.state.item_count(), count + 1);
            assert!(list.state.is_following_tail());
        }
    }
}
