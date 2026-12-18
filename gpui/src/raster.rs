use std::sync::{Arc, OnceLock};

use gpui_kit::{RenderImage, swap_rgba_pa_to_bgra};
use resvg::{tiny_skia, usvg};

const MAX_SVG_BYTES: usize = 4 * 1024 * 1024;
const MAX_PIXELS: u64 = 4 * 1024 * 1024;
const MAX_TEXTURE_DIMENSION: u32 = 4096;
const MAX_LOGICAL_DIMENSION: f32 = 65_536.0;

pub struct Raster {
    levels: Vec<Arc<RenderImage>>,
    pub width: f32,
    pub height: f32,
}

impl Raster {
    pub fn pixels(&self) -> u64 {
        self.levels
            .iter()
            .map(|image| {
                let size = image.size(0);
                u64::from(u32::from(size.width)) * u64::from(u32::from(size.height))
            })
            .sum()
    }

    pub fn image(&self, width: f32) -> Arc<RenderImage> {
        self.levels
            .iter()
            .rev()
            .find(|level| u32::from(level.size(0).width) as f32 >= width)
            .unwrap_or(&self.levels[0])
            .clone()
    }
}

/// Rasterize an in-memory diagram without permitting SVG resource loading.
pub fn rasterize(svg: &str, scale: f32) -> Option<Raster> {
    if svg.len() > MAX_SVG_BYTES || !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    validate(svg)?;
    let options = usvg::Options {
        font_family: "TauInter".into(),
        fontdb: fonts(),
        // Neither embedded data nor file/URL image references may be decoded.
        image_href_resolver: usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _| None),
            resolve_string: Box::new(|_, _| None),
        },
        ..Default::default()
    };
    let tree = usvg::Tree::from_str(svg, &options).ok()?;
    let width = tree.size().width();
    let height = tree.size().height();
    if !width.is_finite()
        || !height.is_finite()
        || width <= 0.0
        || height <= 0.0
        || width > MAX_LOGICAL_DIMENSION
        || height > MAX_LOGICAL_DIMENSION
    {
        return None;
    }

    // Round down so even very wide/tall diagrams remain inside both budgets.
    let factor = scale
        .clamp(1.0, 3.0)
        .min(MAX_TEXTURE_DIMENSION as f32 / width)
        .min(MAX_TEXTURE_DIMENSION as f32 / height)
        .min((MAX_PIXELS as f32 / (width * height)).sqrt());
    let pixel_width = (width * factor).floor().max(1.0) as u32;
    let pixel_height = (height * factor).floor().max(1.0) as u32;
    if pixel_width > MAX_TEXTURE_DIMENSION
        || pixel_height > MAX_TEXTURE_DIMENSION
        || u64::from(pixel_width) * u64::from(pixel_height) > MAX_PIXELS
    {
        return None;
    }
    let mut pixmap = tiny_skia::Pixmap::new(pixel_width, pixel_height)?;
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(pixel_width as f32 / width, pixel_height as f32 / height),
        &mut pixmap.as_mut(),
    );
    // GPUI's atlas sampler is bilinear. Filter premultiplied pixels before
    // upload so a narrow inline preview doesn't lose thin lines or arrows.
    let mut levels = Vec::new();
    let mut buffer = image::RgbaImage::from_raw(pixel_width, pixel_height, pixmap.take())?;
    loop {
        let (w, h) = buffer.dimensions();
        let smaller =
            (w >= 256 && h >= 2).then(|| image::imageops::thumbnail(&buffer, w / 2, h / 2));
        for pixel in buffer.pixels_mut() {
            swap_rgba_pa_to_bgra(&mut pixel.0);
        }
        levels.push(Arc::new(RenderImage::new([image::Frame::new(buffer)])));
        let Some(next) = smaller else { break };
        buffer = next;
    }
    Some(Raster {
        levels,
        width,
        height,
    })
}

fn fonts() -> Arc<usvg::fontdb::Database> {
    static FONTS: OnceLock<Arc<usvg::fontdb::Database>> = OnceLock::new();
    Arc::clone(FONTS.get_or_init(|| {
        let mut database = usvg::fontdb::Database::new();
        // The default usvg fallback resolver can use installed Unicode fonts.
        database.load_system_fonts();
        for bytes in [
            include_bytes!("../assets/product-fonts/TauInter-400.ttf").as_slice(),
            include_bytes!("../assets/product-fonts/TauInter-500.ttf").as_slice(),
            include_bytes!("../assets/product-fonts/TauInter-600.ttf").as_slice(),
        ] {
            database.load_font_data(bytes.to_vec());
        }
        database.set_sans_serif_family("TauInter");
        Arc::new(database)
    }))
}

fn validate(svg: &str) -> Option<()> {
    let document = roxmltree::Document::parse_with_options(
        svg,
        roxmltree::ParsingOptions {
            allow_dtd: false,
            nodes_limit: 30_000,
            ..Default::default()
        },
    )
    .ok()?;
    if document.root_element().tag_name().name() != "svg" {
        return None;
    }
    for node in document.descendants().filter(|node| node.is_element()) {
        if node.ancestors().take(130).count() > 128 {
            return None;
        }
        match node.tag_name().name() {
            "script" | "foreignObject" | "image" | "feImage" => return None,
            "style" => {
                for text in node.children().filter_map(|child| child.text()) {
                    validate_css(text)?;
                }
            }
            _ => {}
        }
        for attribute in node.attributes() {
            if attribute.name() == "href" && !local_reference(attribute.value()) {
                return None;
            }
            if attribute.name() == "base"
                && attribute.namespace() == Some("http://www.w3.org/XML/1998/namespace")
            {
                return None;
            }
            // Inspect syntax-bearing attributes, never labels or text nodes.
            if matches!(
                attribute.name(),
                "style"
                    | "fill"
                    | "stroke"
                    | "filter"
                    | "clip-path"
                    | "mask"
                    | "marker"
                    | "marker-start"
                    | "marker-mid"
                    | "marker-end"
                    | "cursor"
            ) {
                validate_css(attribute.value())?;
            }
        }
    }
    Some(())
}

fn local_reference(value: &str) -> bool {
    let value = value.trim();
    value.starts_with('#') && value.len() > 1
}

fn validate_css(css: &str) -> Option<()> {
    let css = css.to_ascii_lowercase();
    // Escapes/comments can disguise resource syntax. Generated Mermaid styles
    // need neither; reject rather than trying to implement a second CSS parser.
    if css.contains('\\') || css.contains("/*") || css.contains('@') {
        return None;
    }
    let mut remainder = css.as_str();
    while let Some(start) = remainder.find("url(") {
        remainder = &remainder[start + 4..];
        let end = remainder.find(')')?;
        let reference = remainder[..end].trim().trim_matches(['\'', '"']);
        if !local_reference(reference) {
            return None;
        }
        remainder = &remainder[end + 1..];
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synthetic_diagram_has_intrinsic_size_and_straight_bgra_pixels() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#ff0000" fill-opacity="0.5"/></svg>"##;
        for scale in [1.0, 2.0, 3.0] {
            let raster = rasterize(svg, scale).unwrap();
            assert_eq!((raster.width, raster.height), (20.0, 10.0));
            let bytes = raster.levels[0].as_bytes(0).unwrap();
            assert_eq!(bytes.len(), (20.0 * 10.0 * scale * scale * 4.0) as usize);
            assert_eq!(&bytes[..2], &[0, 0]);
            // Conversion from 8-bit premultiplied alpha rounds down by at most one.
            assert!((254..=255).contains(&bytes[2]));
            assert!((127..=128).contains(&bytes[3]));
        }
    }

    #[test]
    fn rejects_malformed_oversized_and_invalid_scale() {
        for svg in [
            "",
            "<svg>",
            "<html/>",
            "<!DOCTYPE svg><svg/>",
            r#"<svg width="100000000" height="10"/>"#,
        ] {
            assert!(rasterize(svg, 1.0).is_none());
        }
        assert!(rasterize(&" ".repeat(MAX_SVG_BYTES + 1), 1.0).is_none());
        for scale in [0.0, -1.0, f32::NAN, f32::INFINITY] {
            assert!(rasterize("<svg/>", scale).is_none());
        }
    }

    #[test]
    fn large_diagrams_are_downsampled_without_changing_logical_size() {
        let raster = rasterize(r#"<svg width="10000" height="10000"/>"#, 3.0).unwrap();
        assert_eq!((raster.width, raster.height), (10000.0, 10000.0));
        assert_eq!(u32::from(raster.image(299.).size(0).width), 512);
        assert!(raster.pixels() < MAX_PIXELS * 3 / 2);
        assert!(raster.levels[0].as_bytes(0).unwrap().len() <= MAX_PIXELS as usize * 4);
    }

    #[test]
    fn rejects_actual_external_resources_not_label_text() {
        for body in [
            r#"<image href="data:image/png;base64,AAAA"/>"#,
            r#"<image href="file:///tmp/image.png"/>"#,
            r#"<use href="https://example.invalid/diagram.svg#node"/>"#,
            r#"<style>@import 'https://example.invalid/style.css';</style>"#,
            r#"<rect fill="url(https://example.invalid/paint.svg#color)"/>"#,
            "<script/>",
            "<foreignObject/>",
        ] {
            let svg = format!(r#"<svg width="20" height="10">{body}</svg>"#);
            assert!(rasterize(&svg, 1.0).is_none(), "accepted {body}");
        }
        let svg = r##"<svg width="120" height="40"><defs><linearGradient id="color"><stop stop-color="red"/></linearGradient></defs><rect width="120" height="40" fill="url(#color)"/><text y="20">&lt;script&gt; &lt;foreignObject&gt; url(https://example.invalid)</text></svg>"##;
        assert!(rasterize(svg, 1.0).is_some());
    }
}
