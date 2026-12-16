use gpui_kit::{
    App, ClipboardItem, Div, Entity, Window,
    base::{
        TextSelection,
        input::Copy,
        text::{TextView, TextViewState},
    },
    prelude::*,
};

#[derive(Default)]
pub(super) struct Selection {
    views: Vec<(Entity<TextViewState>, bool)>,
}

impl Selection {
    pub fn view(
        &mut self,
        id: String,
        source: String,
        paragraph_break: bool,
        window: &mut Window,
        cx: &mut App,
    ) -> TextView {
        let state = window.use_keyed_state(id, cx, |_, cx| TextViewState::markdown(&source, cx));
        state.update(cx, |state, cx| state.set_text(&source, cx));
        let view = TextView::new(&state);
        self.views.push((state, paragraph_break));
        view
    }

    pub fn bind(self, body: Div) -> Div {
        if self.views.is_empty() {
            return body;
        }
        body.capture_action(move |_: &Copy, window, cx| {
            // Each TextView ends a block with a newline. Kit adds another
            // between views. Keep that extra line only between paragraphs.
            let selected = TextSelection::selected_text(window, cx);
            let mut remaining = selected.as_str();
            let mut plain = String::new();
            for (view, paragraph_break) in &self.views {
                let text = view.read(cx).selected_text();
                if text.trim().is_empty() {
                    continue;
                }
                if !plain.is_empty() {
                    let Some(rest) = remaining.strip_prefix('\n') else {
                        return;
                    };
                    remaining = rest;
                    plain.push_str(if *paragraph_break { "\n\n" } else { "\n" });
                }
                // Only rewrite a range owned entirely by this message. Leave
                // table cells and cross-message selections to Kit.
                let Some(rest) = remaining.strip_prefix(&text) else {
                    return;
                };
                remaining = rest;
                // Strip only the serializer's line ending, never indentation.
                plain.push_str(text.strip_suffix('\n').unwrap_or(&text));
            }
            if remaining.is_empty() && !plain.is_empty() && plain != selected.trim() {
                cx.write_to_clipboard(ClipboardItem::new_string(plain));
                cx.stop_propagation();
            }
        })
    }
}
