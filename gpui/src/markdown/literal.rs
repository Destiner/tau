use std::sync::Arc;

use gpui_kit::{
    App, RenderOnce, StyleRefinement, Window,
    base::text::{CodeBlock, SelectionFormat, TextView, TextViewStyle},
    prelude::*,
    rgba,
};

use super::{Mark, Theme};

// TextView orders selection participants by paint order; plain SelectableText
// uses a separate, explicit order. Keep both prose and code in the same flow.
pub fn literal(id: &str, text: &str, theme: Theme) -> impl IntoElement + use<> {
    styled(
        id.to_owned(),
        TextView::markdown(id.to_owned(), fenced(text)),
        theme,
        Vec::new(),
    )
}

pub fn styled(id: String, view: TextView, theme: Theme, marks: Vec<Mark>) -> impl IntoElement {
    Literal {
        id,
        view,
        theme,
        marks,
    }
}

struct Literal {
    id: String,
    view: TextView,
    theme: Theme,
    marks: Vec<Mark>,
}

impl IntoElement for Literal {
    type Element = gpui_kit::ViewElement<Self>;

    fn into_element(self) -> Self::Element {
        gpui_kit::ViewElement::new(self)
    }
}

type Highlighter = Arc<dyn Fn(&CodeBlock) -> Vec<Mark> + Send + Sync>;

fn highlighter(marks: Vec<Mark>) -> (Arc<Vec<Mark>>, Highlighter) {
    let spans = Arc::new(marks);
    let cached = spans.clone();
    (spans, Arc::new(move |_| (*cached).clone()))
}

impl RenderOnce for Literal {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let inherited = window.text_style();
        let block = StyleRefinement::default()
            .p_0()
            .border_0()
            .font_family(inherited.font_family)
            .text_size(inherited.font_size)
            .line_height(inherited.line_height);
        let style = TextViewStyle::default()
            .with_foreground(inherited.color)
            .with_selection(rgba(self.theme.selection).into())
            .with_code_background(rgba(0).into())
            .with_code_block(block);
        let view = self
            .view
            .selectable(true)
            .selection_format(SelectionFormat::Plain)
            .markdown_raw_html(false)
            .image_source(|_| gpui_kit::ImageSource::Custom(Arc::new(|_, _| None)))
            .link(|_, _| None)
            .style(style)
            .min_w_0();
        if self.marks.is_empty() {
            return view;
        }
        // A new highlighter tells Kit the lines reflowed, freezing the previous
        // selection until the next gesture. Keep its identity across paints.
        let cache = window.use_keyed_state(format!("marks:{}", self.id), cx, |_, _| {
            highlighter(self.marks.clone())
        });
        if *cache.read(cx).0 != self.marks {
            cache.update(cx, |entry, _| *entry = highlighter(self.marks));
        }
        view.shared_code_block_highlighter(cache.read(cx).1.clone())
    }
}

pub(super) fn fenced(text: &str) -> String {
    // A fence longer than any possible closer keeps untrusted content
    // literal. Leave it open at EOF so streaming appends stay incremental.
    let mut width = 3;
    if text.contains("~~~") {
        for line in text.split(['\n', '\r']) {
            let run = line.trim_start().bytes().take_while(|c| *c == b'~').count();
            width = width.max(run + 1);
        }
    }
    let mut source = String::with_capacity(width + text.len() + 2);
    source.extend(std::iter::repeat_n('~', width));
    source.push('\n');
    source.push_str(text);
    if text.ends_with('\n') {
        source.push('\n');
    }
    source
}

#[cfg(test)]
mod tests {
    use super::fenced;
    use markdown::{ParseOptions, mdast::Node};

    #[test]
    fn literal_text_cannot_close_the_fence_or_become_markup() {
        for text in [
            "a_b_c.rs\nλ and café\n",
            "  indent\n\n\t**literal**  ",
            "```rust\n~~~\n   ~~~~~\n![alt](https://example.invalid/image)",
            "<a href='https://example.invalid'>link</a>",
        ] {
            let root = markdown::to_mdast(&fenced(text), &ParseOptions::gfm()).unwrap();
            let [Node::Code(block)] = root.children().unwrap().as_slice() else {
                panic!("expected a single literal block");
            };
            assert_eq!(block.value, text);
        }
    }
}
