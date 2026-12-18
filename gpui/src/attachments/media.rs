use std::{io::Cursor, sync::Arc};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use gpui_kit::{Image, RenderImage};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use serde::Serialize;

// Keep the whole base64-encoded action comfortably below the 32 MiB bridge line limit.
const PASTE_BYTES: usize = 2 * 1024 * 1024;
const FILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_DIMENSION: u32 = 8192;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;
const DECODE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Clone, PartialEq, Serialize)]
pub(super) struct Pasted {
    name: String,
    mime: String,
    base64: String,
}

fn format(mime: &str) -> Option<(ImageFormat, &'static str)> {
    Some(match mime {
        "image/png" => (ImageFormat::Png, "png"),
        "image/jpeg" => (ImageFormat::Jpeg, "jpg"),
        "image/webp" => (ImageFormat::WebP, "webp"),
        "image/gif" => (ImageFormat::Gif, "gif"),
        "image/bmp" => (ImageFormat::Bmp, "bmp"),
        _ => return None,
    })
}

fn dimensions(width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && width <= MAX_DIMENSION
        && height <= MAX_DIMENSION
        && u64::from(width) * u64::from(height) <= MAX_PIXELS
}

fn decoder(bytes: &[u8], format: ImageFormat) -> Option<impl ImageDecoder + '_> {
    if bytes.is_empty() || bytes.len() > FILE_BYTES || image::guess_format(bytes).ok()? != format {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(DECODE_BYTES);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    let decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    (dimensions(width, height) && decoder.total_bytes() <= DECODE_BYTES).then_some(decoder)
}

pub(super) fn paste(images: &[&Image]) -> Option<Vec<Pasted>> {
    if !(1..=8).contains(&images.len()) {
        return None;
    }
    // Check the entire batch before encoding anything. Clipboard images contain bytes, never paths.
    let total = images
        .iter()
        .try_fold(0usize, |total, image| total.checked_add(image.bytes.len()))?;
    if total > PASTE_BYTES {
        return None;
    }
    images
        .iter()
        .enumerate()
        .map(|(index, image)| {
            let mime = image.format.mime_type();
            let (format, extension) = format(mime)?;
            // Header validation is bounded; pixel decoding belongs to the preview worker.
            decoder(&image.bytes, format)?;
            Some(Pasted {
                name: format!("pasted-image-{}.{}", index + 1, extension),
                mime: mime.to_owned(),
                base64: STANDARD.encode(&image.bytes),
            })
        })
        .collect()
}

// Called by the preview worker. Only inline, canonical base64 raster data is accepted.
pub(super) fn decode(data_url: &str) -> Option<Arc<RenderImage>> {
    if data_url.len() > FILE_BYTES.div_ceil(3) * 4 + 32 {
        return None;
    }
    let (header, encoded) = data_url.split_once(',')?;
    let mime = header.strip_prefix("data:")?.strip_suffix(";base64")?;
    let (format, _) = format(mime)?;
    if encoded.is_empty() || encoded.len() > FILE_BYTES.div_ceil(3) * 4 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    let mut decoder = decoder(&bytes, format)?;
    let orientation = decoder.orientation().ok()?;
    // DynamicImage decodes exactly one frame, including animated GIF/WebP/PNG inputs.
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    let mut buffer = image.into_rgba8();
    if !dimensions(buffer.width(), buffer.height()) {
        return None;
    }
    for pixel in buffer.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new([image::Frame::new(buffer)])))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::ImageFormat as ClipboardFormat;
    use image::{Rgba, RgbaImage};

    fn fixture(format: ImageFormat) -> Vec<u8> {
        let pixels = RgbaImage::from_pixel(2, 1, Rgba([17, 34, 51, 255]));
        let image = DynamicImage::ImageRgba8(pixels);
        let image = if format == ImageFormat::Jpeg {
            DynamicImage::ImageRgb8(image.into_rgb8())
        } else {
            image
        };
        let mut output = Cursor::new(Vec::new());
        image.write_to(&mut output, format).unwrap();
        output.into_inner()
    }

    fn url(mime: &str, bytes: &[u8]) -> String {
        format!("data:{mime};base64,{}", STANDARD.encode(bytes))
    }

    #[test]
    fn raster_formats_round_trip_as_inline_clipboard_files() {
        for (clipboard, format, mime) in [
            (ClipboardFormat::Png, ImageFormat::Png, "image/png"),
            (ClipboardFormat::Jpeg, ImageFormat::Jpeg, "image/jpeg"),
            (ClipboardFormat::Webp, ImageFormat::WebP, "image/webp"),
            (ClipboardFormat::Gif, ImageFormat::Gif, "image/gif"),
            (ClipboardFormat::Bmp, ImageFormat::Bmp, "image/bmp"),
        ] {
            let bytes = fixture(format);
            let image = Image::from_bytes(clipboard, bytes.clone());
            let pasted = paste(&[&image]).unwrap();
            assert_eq!(pasted.len(), 1);
            assert_eq!(pasted[0].mime, mime);
            assert_eq!(STANDARD.decode(&pasted[0].base64).unwrap(), bytes);
            assert!(decode(&url(mime, &bytes)).is_some());
            let serialized = serde_json::to_value(&pasted[0]).unwrap();
            assert_eq!(serialized.as_object().unwrap().len(), 3);
            assert!(serialized.get("name").is_some());
            assert!(serialized.get("base64").is_some());
        }
    }

    #[test]
    fn preview_is_bgra_and_never_animated() {
        let bytes = fixture(ImageFormat::Png);
        let decoded = decode(&url("image/png", &bytes)).unwrap();
        assert_eq!(
            decoded.as_bytes(0).unwrap(),
            &[51, 34, 17, 255, 51, 34, 17, 255]
        );
        assert!(decoded.as_bytes(1).is_none());

        let mut gif = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut gif);
            for color in [[255, 0, 0, 255], [0, 255, 0, 255]] {
                encoder
                    .encode_frame(image::Frame::new(RgbaImage::from_pixel(1, 1, Rgba(color))))
                    .unwrap();
            }
        }
        let decoded = decode(&url("image/gif", &gif)).unwrap();
        assert_eq!(decoded.as_bytes(0).unwrap(), &[0, 0, 255, 255]);
        assert!(decoded.as_bytes(1).is_none());
    }

    #[test]
    fn reject_resources_vectors_mismatches_and_malformed_data() {
        for value in [
            "https://example.invalid/image.png",
            "file:///synthetic/image.png",
            "data:image/svg+xml;base64,PHN2Zy8+",
            "data:image/png,abc",
            "data:image/avif;base64,AAAA",
            "data:image/png;charset=utf-8;base64,AAAA",
            "data:image/png;base64,",
            "data:image/png;base64,!!!!",
            "data:image/png;base64,AAAA\n",
            "data:image/png;base64,AB==",
        ] {
            assert!(decode(value).is_none());
        }
        let png = fixture(ImageFormat::Png);
        assert!(decode(&url("image/jpeg", &png)).is_none());
        assert!(decode(&url("image/png", &png[..16])).is_none());
        assert!(paste(&[&Image::from_bytes(ClipboardFormat::Jpeg, png)]).is_none());
        assert!(paste(&[&Image::from_bytes(ClipboardFormat::Svg, b"<svg/>".to_vec())]).is_none());
        assert!(paste(&[&Image::empty()]).is_none());
    }

    #[test]
    fn whole_batches_and_decoding_are_bounded() {
        let image = Image::from_bytes(ClipboardFormat::Png, fixture(ImageFormat::Png));
        assert!(paste(&[]).is_none());
        assert!(paste(&[&image; 8]).is_some());
        assert!(paste(&[&image; 9]).is_none());
        let mut large = image.clone();
        large.bytes.resize(PASTE_BYTES / 2 + 1, 0);
        assert!(paste(&[&large, &large]).is_none());
        assert!(decode(&url("image/png", &vec![0; FILE_BYTES + 1])).is_none());
        assert!(!dimensions(0, 1));
        assert!(!dimensions(1, MAX_DIMENSION + 1));
        assert!(!dimensions(MAX_DIMENSION, MAX_DIMENSION));
        assert!(dimensions(4096, 4096));

        // A BMP header with enormous dimensions must fail before allocating pixels.
        let mut bmp = fixture(ImageFormat::Bmp);
        bmp[18..22].copy_from_slice(&100_000i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&100_000i32.to_le_bytes());
        assert!(decode(&url("image/bmp", &bmp)).is_none());
        assert!(paste(&[&Image::from_bytes(ClipboardFormat::Bmp, bmp)]).is_none());
    }
}
