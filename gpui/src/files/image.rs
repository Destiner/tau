use std::sync::Arc;

use gpui_kit::RenderImage;

use super::FilePreview;

const MAX_DIMENSION: u32 = 2048;
const MAX_PIXELS: u64 = 1_048_576;

#[derive(Default)]
pub(super) struct ImageCache {
    identity: Option<(String, String, String)>,
    pub image: Option<Arc<RenderImage>>,
}

impl ImageCache {
    pub fn sync(&mut self, preview: Option<&FilePreview>) {
        let Some(preview) = preview.filter(|preview| preview.status == "image") else {
            *self = Self::default();
            return;
        };
        let identity = preview.identity();
        if self.identity.as_ref() == Some(&identity) {
            return;
        }
        // Keep only the active snapshot, including failed attempts, until its token changes.
        self.image = decode(&preview.image, preview.width, preview.height);
        self.identity = Some(identity);
    }
}

fn rgba(hex: &str, width: u32, height: u32) -> Option<::image::RgbaImage> {
    if width == 0 || height == 0 || width > MAX_DIMENSION || height > MAX_DIMENSION {
        return None;
    }
    let pixels = u64::from(width).checked_mul(u64::from(height))?;
    if pixels > MAX_PIXELS {
        return None;
    }
    let bytes = usize::try_from(pixels.checked_mul(4)?).ok()?;
    if hex.len() != bytes.checked_mul(2)? {
        return None;
    }
    let mut decoded = Vec::with_capacity(bytes);
    for pair in hex.as_bytes().as_chunks::<2>().0 {
        decoded.push(nibble(pair[0])?.checked_mul(16)? | nibble(pair[1])?);
    }
    ::image::RgbaImage::from_raw(width, height, decoded)
}

fn nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn decode(hex: &str, width: u32, height: u32) -> Option<Arc<RenderImage>> {
    let mut buffer = rgba(hex, width, height)?;
    // Snapshots already contain straight alpha, unlike raster.rs's premultiplied SVGs.
    for pixel in buffer.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new([::image::Frame::new(buffer)])))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_rgba_and_uploads_straight_bgra() {
        let buffer = rgba("fF008080", 1, 1).unwrap();
        assert_eq!(buffer.as_raw(), &[255, 0, 128, 128]);
        let image = decode("fF008080", 1, 1).unwrap();
        assert_eq!(image.as_bytes(0).unwrap(), &[128, 0, 255, 128]);
    }

    #[test]
    fn rejects_malformed_payloads_without_resource_loading() {
        for payload in [
            "",
            "0000000",
            "000000000",
            "gg000000",
            "0000000g",
            "é000000",
            " 0000000",
            "file:///",
            "https://",
            "data:000",
            "89504e470d0a1a0a",
        ] {
            assert!(decode(payload, 1, 1).is_none(), "accepted {payload}");
        }
    }

    #[test]
    fn rejects_zero_oversized_and_overflow_dimensions() {
        for (width, height) in [
            (0, 1),
            (1, 0),
            (2049, 1),
            (1, 2049),
            (2048, 513),
            (1025, 1024),
            (u32::MAX, u32::MAX),
            (u32::MAX, 4),
        ] {
            assert!(decode("00000000", width, height).is_none());
        }
    }

    #[test]
    fn accepts_exact_pixel_and_dimension_budgets() {
        let payload = "00000000".repeat(MAX_PIXELS as usize);
        assert!(rgba(&payload, 2048, 512).is_some());
        assert!(rgba(&payload, 512, 2048).is_some());
        assert!(rgba(&payload, 1024, 1024).is_some());
        assert!(rgba(&payload, 2048, 2048).is_none());
    }

    #[test]
    fn caches_successes_and_failures_until_token_changes_and_releases_on_close() {
        let mut cache = ImageCache::default();
        let mut preview = FilePreview {
            token: "a".into(),
            status: "image".into(),
            image: "ff000080".into(),
            width: 1,
            height: 1,
            ..Default::default()
        };
        cache.sync(Some(&preview));
        let first = cache.image.clone().unwrap();
        cache.sync(Some(&preview));
        assert!(Arc::ptr_eq(&first, cache.image.as_ref().unwrap()));
        preview.token = "b".into();
        preview.image = "invalid".into();
        cache.sync(Some(&preview));
        assert!(cache.image.is_none());
        preview.image = "ff000080".into();
        cache.sync(Some(&preview));
        assert!(cache.image.is_none());
        preview.token = "c".into();
        cache.sync(Some(&preview));
        assert!(cache.image.is_some());
        cache.sync(None);
        assert!(cache.identity.is_none());
        assert!(cache.image.is_none());
    }
}
