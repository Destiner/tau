use gpui_kit::{
    AnyElement, Context, FontWeight, HighlightStyle, ImageSource, Overflow, StyleRefinement,
    Window,
    base::text::{SelectionFormat, TextView, TextViewStyle},
    div,
    prelude::*,
    px, relative, rems, rgb, rgba,
};

use crate::{
    Tau, checklist, code, diagram,
    theme::{MONO, Theme},
};

mod literal;
mod selection;
mod table;
pub use literal::{literal, styled as styled_literal};
use selection::Selection;

fn has_image(text: &str) -> bool {
    text.contains("![") && (text.contains("](") || text.contains("][") || text.contains("]:"))
}

// Only a routing hint. Let Kit parse the whole document, including nested
// blocks, reference definitions and incomplete fences during streaming.
fn needs_markdown(text: &str) -> bool {
    // Leave image references readable without requesting local or remote
    // assets. Avoid mistaking ordinary Rust macros like vec![1] for images.
    if has_image(text) {
        return false;
    }
    text.contains('`')
        || text.contains("~~")
        || text.contains("](")
        || text.contains("][")
        || text.contains("]:")
        || text.contains("https://")
        || text.contains("http://")
        || text.contains("www.")
        || structured(text)
        || text.lines().any(|line| {
            ['*', '_'].into_iter().any(|mark| {
                line.match_indices(mark).any(|(i, _)| {
                    !line[..i].ends_with(char::is_alphanumeric) && line[i + 1..].contains(mark)
                })
            })
        })
}

// Vue gives block content the full transcript column, but fits short
// paragraphs (including inline code and emphasis) to their contents.
pub fn structured(text: &str) -> bool {
    text.lines().any(|line| {
        let line = line.trim_start();
        let numbered = line.trim_start_matches(|c: char| c.is_ascii_digit());
        line.starts_with('>')
            || line.starts_with("```")
            || line.starts_with("~~~")
            || (line.starts_with('#')
                && line
                    .trim_start_matches('#')
                    .starts_with(char::is_whitespace))
            || line.starts_with("- ")
            || line.starts_with("+ ")
            || line.starts_with("* ")
            || line.starts_with("---")
            || line.starts_with("===")
            || (line.contains('|')
                && line.contains('-')
                && line.trim_matches([' ', '\t', ':', '-', '|']).is_empty())
            || (numbered.len() < line.len()
                && (numbered.starts_with(". ") || numbered.starts_with(") ")))
    })
}

// Only explicit web destinations can reach the system URL opener. In
// particular, file paths and custom protocols are not native app actions.
fn web_link(url: &str) -> bool {
    let Some(rest) = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
    else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    !authority.is_empty()
        && !authority.contains('@')
        && !url.contains(|c: char| c.is_control() || c.is_whitespace() || c == '\\')
}

fn heading_scale(level: u8) -> f32 {
    match level {
        1 => 1.35,
        2 => 1.2,
        3 => 1.08,
        4 => 1.,
        5 => 0.95,
        _ => 0.9,
    }
}

fn prose_style(theme: Theme, user: bool) -> TextViewStyle {
    let size = theme.prose_size;
    let code_size = size * 0.88;
    let dark = rgb(theme.canvas).r < 0.5;
    // Markdown has separate link and sunk tokens in Vue; neither is the
    // application accent or sidebar panel color.
    let link = if dark { 0x59c2ff } else { 0x22a4e6 };
    let sunk = if user {
        theme.raised
    } else if dark {
        0x080b11
    } else {
        0xebeef0
    };
    let mut table = StyleRefinement::default()
        .bg(rgb(if user { theme.user } else { theme.canvas }))
        .text_size(size * 0.94)
        .rounded(px(8.));
    table.overflow.x = Some(Overflow::Scroll);
    TextViewStyle::default()
        .with_dark(dark)
        .with_foreground(rgb(theme.text).into())
        .with_muted_foreground(rgb(theme.muted).into())
        .with_selection(rgba(theme.selection).into())
        .with_link(rgb(link).into())
        .with_border(theme.border.into())
        .with_paragraph_gap(rems(9. / 16.))
        .with_heading(move |level| {
            let scale = heading_scale(level);
            let heading = StyleRefinement::default()
                .text_size(size * scale)
                .line_height(relative(1.25))
                .font_weight(FontWeight(if level <= 4 { 650. } else { 600. }));
            if level == 6 {
                heading.text_color(rgb(theme.muted))
            } else {
                heading
            }
        })
        .with_code_background(rgb(sunk).into())
        .with_code_block(
            StyleRefinement::default()
                .font_family(MONO)
                .text_size(code_size)
                .line_height(relative(1.5))
                .px(px(11.))
                .py(px(11.))
                .rounded(px(9.)),
        )
        .with_inline_code(HighlightStyle {
            background_color: Some(rgb(sunk).into()),
            ..Default::default()
        })
        .with_inline_code_style(
            StyleRefinement::default()
                .font_family(MONO)
                .text_size(code_size)
                .bg(rgb(sunk))
                // CSS em padding resolves against the code's reduced font size.
                .px(code_size * 0.3)
                .py(code_size * 0.12)
                .rounded(px(4.)),
        )
        .with_list_style(StyleRefinement::default().text_color(rgb(theme.faint)))
        .with_blockquote_style(StyleRefinement::default().pl(px(14.)))
        .with_table(table)
        .with_table_head(
            StyleRefinement::default()
                .bg(rgb(sunk))
                .font_weight(FontWeight::SEMIBOLD),
        )
        .with_table_cell(
            StyleRefinement::default()
                .px(px(11.))
                .py(px(6.))
                .whitespace_nowrap()
                // Vue has row separators, not a vertical cell grid. Kit's
                // inter-column slack inherits this color, not the row rule.
                .border_color(rgba(0x00000000)),
        )
}

pub type Mark = (std::ops::Range<usize>, HighlightStyle);

pub fn rich_text(id: &str, text: &str, theme: Theme) -> impl IntoElement {
    marked_text(id, text, theme, false, &[])
}

// Kit hardcodes the weight of strong spans. Remove only parsed delimiters
// from the expanded thought, never literal asterisks in code or the source.
fn thinking_source(text: &str) -> Option<String> {
    use markdown::{ParseOptions, mdast::Node};

    if !text.contains("**") && !text.contains("__") {
        return None;
    }
    // Match Kit's fallback for markdown-rs parser panics.
    let root = std::panic::catch_unwind(|| {
        let mut options = ParseOptions::gfm();
        options.constructs.html_flow = false;
        options.constructs.html_text = false;
        options.constructs.math_flow = true;
        options.constructs.math_text = true;
        markdown::to_mdast(text, &options)
    })
    .ok()?
    .ok()?;
    let mut markers = Vec::new();
    let mut pending = vec![&root];
    while let Some(node) = pending.pop() {
        if let Node::Strong(strong) = node {
            let pos = strong.position.as_ref()?;
            markers.extend([pos.start.offset, pos.end.offset - 2]);
        }
        if let Some(children) = node.children() {
            pending.extend(children);
        }
    }
    if markers.is_empty() {
        return None;
    }
    markers.sort_unstable();
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    for start in markers {
        out.push_str(text.get(from..start)?);
        from = start + 2;
    }
    out.push_str(text.get(from..)?);
    Some(out)
}

pub fn thinking_text(
    id: &str,
    text: &str,
    theme: Theme,
    window: &mut Window,
    cx: &mut Context<Tau>,
) -> AnyElement {
    let cache = window.use_keyed_state(format!("thought:{id}"), cx, |_, _| {
        (text.to_owned(), thinking_source(text))
    });
    if cache.read(cx).0 != text {
        cache.update(cx, |entry, _| {
            *entry = (text.to_owned(), thinking_source(text))
        });
    }
    let display = cache.read(cx).1.as_deref().unwrap_or(text);
    if has_image(display) {
        return div()
            .text_size(theme.prose_size)
            .child(rich_text(id, display, theme))
            .into_any_element();
    }
    markdown_view(id, display, false, theme, 6.)
        .line_height(px(18.))
        .into_any_element()
}

fn markdown_view(id: &str, text: &str, user: bool, theme: Theme, gap: f32) -> TextView {
    style_markdown(
        TextView::markdown(format!("markdown:{id}"), text.to_owned()),
        user,
        theme,
        gap,
    )
}

fn style_markdown(view: TextView, user: bool, theme: Theme, gap: f32) -> TextView {
    view.markdown_raw_html(false)
        .selectable(true)
        .selection_format(SelectionFormat::Plain)
        // Nested and streamed fallback code should not acquire a language header.
        .code_block_actions(|_, _, _| div())
        .image_source(|_| ImageSource::Custom(std::sync::Arc::new(|_, _| None)))
        .link(|link, _| web_link(&link.url).then(|| link.clone()))
        .style(prose_style(theme, user).with_paragraph_gap(rems(gap / 16.)))
        .min_w_0()
        .max_w_full()
        .text_size(theme.prose_size)
        .line_height(px(21.))
}

pub fn marked_text(
    id: &str,
    text: &str,
    theme: Theme,
    user: bool,
    marks: &[Mark],
) -> impl IntoElement + use<> {
    prose(id, text, theme, user, marks, 9., |id, source, _| {
        TextView::markdown(id, source)
    })
}

// A blank line between independent inline paragraphs belongs on the
// clipboard. Keep nested blocks, definitions and multiline syntax intact.
fn inline_paragraphs(text: &str) -> bool {
    text.contains("\n\n")
        && !text.contains("]:")
        && !text.contains("$$")
        && !structured(text)
        && text.split("\n\n").all(|part| {
            !part.is_empty()
                && !part.starts_with(char::is_whitespace)
                && !part.contains(['\n', '\r'])
        })
}

fn prose(
    id: &str,
    text: &str,
    theme: Theme,
    user: bool,
    marks: &[Mark],
    gap: f32,
    mut view: impl FnMut(String, String, bool) -> TextView,
) -> AnyElement {
    let rich = needs_markdown(text);
    if rich && !inline_paragraphs(text) {
        let view = view(format!("markdown:{id}"), text.to_owned(), false);
        return marked_block(
            style_markdown(view, user, theme, gap).into_any_element(),
            theme,
            marks,
        );
    }

    let mut offset = 0;
    let column = div()
        .id(format!("prose:{id}"))
        .flex()
        .flex_col()
        .min_w_0()
        .max_w_full()
        .gap(px(gap))
        // Paragraph spacing is layout, not a clipped, selectable blank line.
        // Bound the number of views; the last retains any remaining text.
        .children(text.splitn(256, "\n\n").enumerate().map(|(i, part)| {
            let key = format!("{id}:paragraph:{i}");
            if rich {
                let paragraph = view(format!("markdown:{key}"), part.to_owned(), i > 0);
                return style_markdown(paragraph, user, theme, gap).into_any_element();
            }
            let start = offset;
            let end = start + part.len();
            offset = end + 2;
            let left = marks.partition_point(|(range, _)| range.end <= start);
            let spans = marks[left..]
                .iter()
                .take_while(|(range, _)| range.start < end)
                .map(|(range, style)| {
                    (
                        range.start.saturating_sub(start)..range.end.min(end) - start,
                        *style,
                    )
                });
            let paragraph = view(key.clone(), literal::fenced(part), i > 0);
            literal::styled(key, paragraph, theme, spans.collect()).into_any_element()
        }))
        .into_any_element();
    if rich {
        marked_block(column, theme, marks)
    } else {
        column
    }
}

pub fn marked_block(view: AnyElement, theme: Theme, marks: &[Mark]) -> AnyElement {
    if marks.is_empty() {
        return view;
    }
    // Rendered Markdown offsets differ from the source. Indicate the
    // matching block rather than painting a misaligned source range.
    let active = marks.iter().any(|(_, style)| style.color.is_some());
    div()
        .min_w_0()
        .max_w_full()
        .rounded(px(4.))
        .bg(rgb(theme.accent).opacity(if active { 0.20 } else { 0.09 }))
        .child(view)
        .into_any_element()
}

#[derive(PartialEq, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Block {
    Markdown {
        text: String,
    },
    Heading {
        text: String,
        level: u8,
    },
    List {
        rows: Vec<checklist::Row>,
    },
    Table {
        text: String,
        #[serde(default)]
        rows: Vec<Vec<String>>,
        #[serde(default)]
        align: Vec<Option<table::Align>>,
    },
    Code {
        text: String,
        language: String,
        #[serde(default)]
        highlights: Vec<code::Span>,
        diagram: Option<diagram::Source>,
    },
}

impl Block {
    fn heading_size(&self) -> Option<f32> {
        match self {
            Self::Heading { level, .. } => Some(13. * heading_scale(*level)),
            _ => None,
        }
    }
    // The built Vue heading rule wins over the lower-specificity :where()
    // for adjacent headings. Match its measured 1.2em section margin.
    fn gap(&self, previous: &Block) -> f32 {
        match (self.heading_size(), previous.heading_size()) {
            (Some(size), _) => size * 1.2,
            (_, Some(size)) => (size * 0.55).max(9.1),
            _ => 9.1,
        }
    }
}

impl Tau {
    pub fn markdown_blocks(
        &self,
        id: &str,
        blocks: &[Block],
        user: bool,
        theme: Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut body = div().w_full().min_w_0().flex().flex_col();
        let mut selection = Selection::default();
        for (i, block) in blocks.iter().enumerate() {
            let key = format!("{id}:block:{i}");
            let mut inset = true;
            let child = match block {
                Block::Heading { text, .. } | Block::Markdown { text } => {
                    prose(&key, text, theme, user, &[], 9., |id, source, paragraph| {
                        selection.view(id, source, paragraph, window, cx)
                    })
                }
                Block::List { rows } => checklist::list(&key, rows, theme, |index, row| {
                    let text = row
                        .display
                        .as_deref()
                        .filter(|_| needs_markdown(&row.text))
                        .unwrap_or(&row.text);
                    prose(
                        &format!("{key}:label:{index}"),
                        text,
                        theme,
                        user,
                        &[],
                        3.64,
                        |id, source, paragraph| selection.view(id, source, paragraph, window, cx),
                    )
                }),
                Block::Table { text, rows, align } => {
                    inset = false;
                    div()
                        .id(format!("grid:{key}"))
                        .min_w_0()
                        .max_w_full()
                        .child(
                            table::render(&key, rows, align, user, theme, window, cx)
                                .unwrap_or_else(|| {
                                    marked_text(&key, text, theme, user, &[]).into_any_element()
                                }),
                        )
                        .into_any_element()
                }
                Block::Code {
                    text,
                    language,
                    highlights,
                    diagram,
                } => {
                    if let Some(drawing) = diagram
                        .as_ref()
                        .and_then(|source| self.diagram_preview(&key, source, theme, window, cx))
                    {
                        inset = false;
                        drawing
                    } else {
                        inset = user;
                        let view = selection.view(
                            format!("code:{key}"),
                            literal::fenced(text),
                            false,
                            window,
                            cx,
                        );
                        code::fence(&key, text, language, highlights, user, theme, view)
                    }
                }
            };
            body = body.child(
                div()
                    .min_w_0()
                    .flex_shrink_0()
                    .when(inset, |d| d.px(px(12.)))
                    .when(i > 0, |d| d.mt(px(block.gap(&blocks[i - 1]))))
                    .when(i == 0 && user && matches!(block, Block::Code { .. }), |d| {
                        d.mt(px(9.1))
                    })
                    .when(
                        i + 1 == blocks.len() && user && matches!(block, Block::Code { .. }),
                        |d| d.mb(px(9.1)),
                    )
                    .child(child),
            );
        }
        selection.bind(body).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thinking_keeps_paragraphs_and_inline_formatting_without_bold() {
        assert_eq!(
            thinking_source("**First step**\n\n__Check `**literal**` and *emphasis*__").as_deref(),
            Some("First step\n\nCheck `**literal**` and *emphasis*")
        );
        assert_eq!(thinking_source("```\n**literal**\n```"), None);
    }

    #[test]
    fn ordinary_messages_use_literal_paragraphs() {
        for text in [
            "First line\nnext\n\nSecond paragraph.",
            "a_b_c.rs\n\n42.1",
            "5 * 3",
            "λ\n\n🙂",
            "![alt](https://example.org/image)",
        ] {
            assert!(!needs_markdown(text), "{text}");
        }
    }

    #[test]
    fn independent_inline_paragraphs_do_not_split_block_syntax() {
        assert!(inline_paragraphs("First\n\nThe **last** paragraph."));
        for text in [
            "First\n\n[ref]: https://example.org",
            "List\n\n- a\n\n- b",
            "~~~\n\ncode\n\n~~~",
            "    code\n\n    continued",
            "$$\n\nformula\n\n$$",
        ] {
            assert!(!inline_paragraphs(text), "{text}");
        }
    }

    #[test]
    fn short_prompts_fit_but_block_messages_use_the_shared_rails() {
        for prompt in ["**Hello**", "See `inline`", "First\n\nSecond", "a_b.rs"] {
            assert!(!structured(prompt));
        }
        for prompt in [
            "## Heading",
            "Intro\n\n- One",
            "```ts\nconst n = 2",
            "|:-|--|",
        ] {
            assert!(structured(prompt));
        }
    }

    #[test]
    fn routes_whole_documents_to_the_native_renderer() {
        for text in [
            "## Title",
            "**strong**",
            "_em_",
            "~~old~~",
            "1. item",
            "- [x] done",
            "> quote",
            "[web](https://example.org)",
            "Use `x`",
            "`vec![1]`",
            "Before\n\n```rust\nfn main() {",
            "| a | b |\n| --- | --- |",
        ] {
            assert!(needs_markdown(text), "{text}");
        }
    }

    #[test]
    fn tables_keep_their_untrusted_source_at_the_native_boundary() {
        let source = "| A | B |\n| :--- | ---: |\n| **bold** | λ🙂 |";
        let wire = serde_json::json!({ "kind": "table", "text": source });
        let block = serde_json::from_value::<Block>(wire).expect("synthetic table");
        let Block::Table { text, .. } = block else {
            panic!("table variant expected");
        };
        assert_eq!(text, source);
        assert!(structured(&text));
        assert!(needs_markdown(&text));
    }

    #[test]
    fn image_bearing_tables_remain_readable_without_loading_assets() {
        let source = "| Image |\n| --- |\n| ![alt](https://example.invalid/image) |";
        assert!(structured(source));
        assert!(!needs_markdown(source));
    }

    #[test]
    fn untrusted_links_cannot_launch_other_handlers() {
        assert!(web_link("https://example.org/a?q=1#part"));
        for url in [
            "file:///tmp/test",
            "javascript:alert(1)",
            "data:text/plain,test",
            "//host",
            "https:///path",
            "https://a@b",
            "https://a\nb",
            "https://\\host",
        ] {
            assert!(!web_link(url), "{url}");
        }
    }
}
