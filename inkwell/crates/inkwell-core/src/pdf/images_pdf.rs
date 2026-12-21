//! Pure-Rust standard PDF 1.7 builder from raster images (PNG / JPEG).
//!
//! Supports full-bleed aspect-preserving pages (`FitImage`) or centered fitted
//! pages on A4 / US Letter, plus per-image 90° rotation steps.
//! Opaque JPEG inputs are emitted via `/DCTDecode` (compact, normalized 8-bit
//! DeviceRGB); PNG inputs (and any image with transparency) are emitted via
//! `/FlateDecode` (lossless for crisp diagrams/screenshots, with `/SMask`
//! when alpha is present).

use std::io::{Cursor, Write};

use flate2::{write::ZlibEncoder, Compression};
use image::ImageFormat;

/// Target short-edge size in PDF points (A4 width = 595.28 pt).
const TARGET_SHORT_EDGE_PT: f64 = 595.28;
/// Cap the long edge so extreme panoramas stay within practical page bounds.
const MAX_LONG_EDGE_PT: f64 = 1683.78; // 2x A4 height
const MIN_EDGE_PT: f64 = 72.0;

const A4_SHORT_PT: f64 = 595.28;
const A4_LONG_PT: f64 = 841.89;
const LETTER_SHORT_PT: f64 = 612.0;
const LETTER_LONG_PT: f64 = 792.0;
const STANDARD_MARGIN_PT: f64 = 24.0;

/// How each image is placed onto its PDF page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ImagePdfPageMode {
    /// Page size matches the image's exact aspect ratio (full bleed, ~595 pt short edge).
    #[default]
    FitImage,
    /// Fit image centered with clean margins onto A4 (portrait or landscape matching image).
    A4,
    /// Fit image centered with clean margins onto US Letter (portrait or landscape matching image).
    Letter,
}

impl ImagePdfPageMode {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.unwrap_or("fit-image").trim().to_ascii_lowercase().as_str() {
            "a4" => Self::A4,
            "letter" => Self::Letter,
            _ => Self::FitImage,
        }
    }
}

/// One image entry with raw bytes and optional clockwise rotation (0, 90, 180, 270).
pub struct ImagePdfInput<'a> {
    pub bytes: &'a [u8],
    pub rotate_deg: u16,
}

fn compute_page_layout(px_w: u32, px_h: u32, mode: ImagePdfPageMode) -> (f64, f64, f64, f64, f64, f64) {
    let w = px_w.max(1) as f64;
    let h = px_h.max(1) as f64;
    match mode {
        ImagePdfPageMode::FitImage => {
            let (mut pw, mut ph) = if h >= w {
                (TARGET_SHORT_EDGE_PT, TARGET_SHORT_EDGE_PT * (h / w))
            } else {
                (TARGET_SHORT_EDGE_PT * (w / h), TARGET_SHORT_EDGE_PT)
            };
            if pw > MAX_LONG_EDGE_PT {
                let s = MAX_LONG_EDGE_PT / pw;
                pw = MAX_LONG_EDGE_PT;
                ph = (ph * s).max(MIN_EDGE_PT);
            }
            if ph > MAX_LONG_EDGE_PT {
                let s = MAX_LONG_EDGE_PT / ph;
                ph = MAX_LONG_EDGE_PT;
                pw = (pw * s).max(MIN_EDGE_PT);
            }
            let page_w = pw.max(MIN_EDGE_PT);
            let page_h = ph.max(MIN_EDGE_PT);
            (page_w, page_h, 0.0, 0.0, page_w, page_h)
        }
        ImagePdfPageMode::A4 | ImagePdfPageMode::Letter => {
            let (short_s, long_s) = match mode {
                ImagePdfPageMode::A4 => (A4_SHORT_PT, A4_LONG_PT),
                ImagePdfPageMode::Letter => (LETTER_SHORT_PT, LETTER_LONG_PT),
                ImagePdfPageMode::FitImage => unreachable!(),
            };
            let (page_w, page_h) = if w > h { (long_s, short_s) } else { (short_s, long_s) };
            let avail_w = (page_w - STANDARD_MARGIN_PT * 2.0).max(36.0);
            let avail_h = (page_h - STANDARD_MARGIN_PT * 2.0).max(36.0);
            let scale = (avail_w / w).min(avail_h / h);
            let draw_w = w * scale;
            let draw_h = h * scale;
            let x = (page_w - draw_w) * 0.5;
            let y = (page_h - draw_h) * 0.5;
            (page_w, page_h, x, y, draw_w, draw_h)
        }
    }
}

fn flate_compress(data: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
    enc.write_all(data)?;
    enc.finish()
}

struct EncodedPageImage {
    px_w: u32,
    px_h: u32,
    page_w: f64,
    page_h: f64,
    draw_x: f64,
    draw_y: f64,
    draw_w: f64,
    draw_h: f64,
    filter: &'static str,
    stream: Vec<u8>,
    smask_flate: Option<Vec<u8>>,
}

fn bounded_image_limits() -> image::Limits {
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    limits
}

fn encode_image_for_pdf(input: &ImagePdfInput<'_>, mode: ImagePdfPageMode) -> Result<EncodedPageImage, String> {
    let mut reader = image::ImageReader::new(Cursor::new(input.bytes))
        .with_guessed_format()
        .map_err(|e| format!("Could not read image header: {e}"))?;
    reader.limits(bounded_image_limits());
    let format = reader.format();
    let decoded = reader
        .decode()
        .map_err(|e| format!("Could not decode image: {e}"))?;

    let dyn_img = match input.rotate_deg % 360 {
        90 => decoded.rotate90(),
        180 => decoded.rotate180(),
        270 => decoded.rotate270(),
        _ => decoded,
    };

    let (px_w, px_h) = (dyn_img.width(), dyn_img.height());
    if px_w == 0 || px_h == 0 {
        return Err("Image has zero width or height".into());
    }
    let (page_w, page_h, draw_x, draw_y, draw_w, draw_h) = compute_page_layout(px_w, px_h, mode);

    let has_transparency = if dyn_img.color().has_alpha() {
        dyn_img.to_rgba8().pixels().any(|p| p[3] < 255)
    } else {
        false
    };

    let use_jpeg = !has_transparency
        && (format == Some(ImageFormat::Jpeg) || (u64::from(px_w) * u64::from(px_h) >= 250_000));
    if use_jpeg {
        let rgb = dyn_img.to_rgb8();
        let mut jpeg_buf = Vec::new();
        let quality = if format == Some(ImageFormat::Jpeg) { 90 } else { 88 };
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_buf, quality);
        if encoder
            .encode(rgb.as_raw(), px_w, px_h, image::ExtendedColorType::Rgb8)
            .is_ok()
            && !jpeg_buf.is_empty()
            && (format == Some(ImageFormat::Jpeg) || jpeg_buf.len() * 2 < input.bytes.len())
        {
            return Ok(EncodedPageImage {
                px_w,
                px_h,
                page_w,
                page_h,
                draw_x,
                draw_y,
                draw_w,
                draw_h,
                filter: "/DCTDecode",
                stream: jpeg_buf,
                smask_flate: None,
            });
        }
    }

    let rgb_bytes = dyn_img.to_rgb8().into_raw();
    let compressed_rgb = flate_compress(&rgb_bytes)
        .map_err(|e| format!("Image compression failed: {e}"))?;
    let smask_flate = if has_transparency {
        let alpha: Vec<u8> = dyn_img.to_rgba8().pixels().map(|p| p[3]).collect();
        let comp = flate_compress(&alpha)
            .map_err(|e| format!("Alpha mask compression failed: {e}"))?;
        Some(comp)
    } else {
        None
    };

    Ok(EncodedPageImage {
        px_w,
        px_h,
        page_w,
        page_h,
        draw_x,
        draw_y,
        draw_w,
        draw_h,
        filter: "/FlateDecode",
        stream: compressed_rgb,
        smask_flate,
    })
}

/// Build a standards-compliant PDF 1.7 document with one page per image,
/// honoring per-image clockwise rotation and page layout mode.
pub fn build_pdf_from_images_with_options(
    images: &[ImagePdfInput<'_>],
    mode: ImagePdfPageMode,
) -> Result<Vec<u8>, String> {
    if images.is_empty() {
        return Err("At least one image is required to create a PDF".into());
    }

    let encoded: Vec<EncodedPageImage> = images
        .iter()
        .enumerate()
        .map(|(i, inp)| {
            encode_image_for_pdf(inp, mode)
                .map_err(|e| format!("Image #{}: {e}", i + 1))
        })
        .collect::<Result<Vec<_>, String>>()?;

    struct PageIds {
        smask: Option<u32>,
        image: u32,
        content: u32,
        page: u32,
    }
    let mut next_id: u32 = 3;
    let mut page_ids = Vec::with_capacity(encoded.len());
    for img in &encoded {
        let smask = img.smask_flate.as_ref().map(|_| {
            let id = next_id;
            next_id += 1;
            id
        });
        let image_id = next_id;
        next_id += 1;
        let content_id = next_id;
        next_id += 1;
        let page_id = next_id;
        next_id += 1;
        page_ids.push(PageIds {
            smask,
            image: image_id,
            content: content_id,
            page: page_id,
        });
    }

    let total_objects = next_id as usize;
    let mut offsets: Vec<usize> = vec![0; total_objects];
    let mut out: Vec<u8> = Vec::new();

    out.extend_from_slice(b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n");

    offsets[1] = out.len();
    out.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    offsets[2] = out.len();
    let kids: Vec<String> = page_ids.iter().map(|p| format!("{} 0 R", p.page)).collect();
    let _ = write!(
        out,
        "2 0 obj\n<< /Type /Pages /Kids [{}] /Count {} >>\nendobj\n",
        kids.join(" "),
        page_ids.len()
    );

    for (img, ids) in encoded.iter().zip(page_ids.iter()) {
        if let (Some(smask_id), Some(smask_bytes)) = (ids.smask, img.smask_flate.as_ref()) {
            offsets[smask_id as usize] = out.len();
            let _ = write!(
                out,
                "{smask_id} 0 obj\n<< /Type /XObject /Subtype /Image /Width {} /Height {} \
                 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length {} >>\nstream\n",
                img.px_w,
                img.px_h,
                smask_bytes.len()
            );
            out.extend_from_slice(smask_bytes);
            out.extend_from_slice(b"\nendstream\nendobj\n");
        }

        offsets[ids.image as usize] = out.len();
        let smask_entry = match ids.smask {
            Some(sid) => format!(" /SMask {sid} 0 R"),
            None => String::new(),
        };
        let _ = write!(
            out,
            "{} 0 obj\n<< /Type /XObject /Subtype /Image /Width {} /Height {} \
             /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter {} /Length {}{} >>\nstream\n",
            ids.image,
            img.px_w,
            img.px_h,
            img.filter,
            img.stream.len(),
            smask_entry
        );
        out.extend_from_slice(&img.stream);
        out.extend_from_slice(b"\nendstream\nendobj\n");

        let content_str = format!(
            "q\n{:.3} 0 0 {:.3} {:.3} {:.3} cm\n/Im0 Do\nQ\n",
            img.draw_w, img.draw_h, img.draw_x, img.draw_y
        );
        offsets[ids.content as usize] = out.len();
        let _ = write!(
            out,
            "{} 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n",
            ids.content,
            content_str.len(),
            content_str
        );

        offsets[ids.page as usize] = out.len();
        let _ = write!(
            out,
            "{} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {:.3} {:.3}] \
             /Resources << /XObject << /Im0 {} 0 R >> >> /Contents {} 0 R >>\nendobj\n",
            ids.page, img.page_w, img.page_h, ids.image, ids.content
        );
    }

    let xref_offset = out.len();
    let _ = writeln!(out, "xref\n0 {total_objects}");
    out.extend_from_slice(b"0000000000 65535 f \n");
    for off in &offsets[1..] {
        let _ = writeln!(out, "{off:010} 00000 n ");
    }

    let _ = write!(
        out,
        "trailer\n<< /Size {total_objects} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
    );

    Ok(out)
}

/// Decode a PNG or JPEG image, returning its original `(width, height)` and a
/// downscaled PNG thumbnail (long edge <= `max_edge`) for fast UI previews.
pub fn make_image_preview_png(raw: &[u8], max_edge: u32) -> Result<(u32, u32, Vec<u8>), String> {
    let mut reader = image::ImageReader::new(Cursor::new(raw))
        .with_guessed_format()
        .map_err(|e| format!("Could not read image header: {e}"))?;
    reader.limits(bounded_image_limits());
    let dyn_img = reader
        .decode()
        .map_err(|e| format!("Could not decode image: {e}"))?;
    let (orig_w, orig_h) = (dyn_img.width(), dyn_img.height());
    if orig_w == 0 || orig_h == 0 {
        return Err("Image has zero width or height".into());
    }
    let cap = max_edge.clamp(32, 512);
    let thumb = if orig_w > cap || orig_h > cap {
        dyn_img.thumbnail(cap, cap)
    } else {
        dyn_img
    };
    let mut png_buf = Vec::new();
    thumb
        .write_to(&mut Cursor::new(&mut png_buf), ImageFormat::Png)
        .map_err(|e| format!("Thumbnail PNG encode failed: {e}"))?;
    Ok((orig_w, orig_h, png_buf))
}

/// Convenience wrapper for full-bleed, unrotated PNG/JPEG slices.
pub fn build_pdf_from_images(images: &[&[u8]]) -> Result<Vec<u8>, String> {
    let inputs: Vec<ImagePdfInput<'_>> = images
        .iter()
        .map(|b| ImagePdfInput { bytes: b, rotate_deg: 0 })
        .collect();
    build_pdf_from_images_with_options(&inputs, ImagePdfPageMode::FitImage)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::PdfFile;

    fn sample_png(w: u32, h: u32, alpha: u8) -> Vec<u8> {
        let img = image::RgbaImage::from_fn(w, h, |x, y| {
            image::Rgba([(x % 255) as u8, (y % 255) as u8, 180, alpha])
        });
        let mut buf = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
            .expect("encode png");
        buf
    }

    fn sample_jpeg(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbImage::from_fn(w, h, |x, y| {
            image::Rgb([(x * 3 % 255) as u8, (y * 5 % 255) as u8, 90])
        });
        let mut buf = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut buf), ImageFormat::Jpeg)
            .expect("encode jpeg");
        buf
    }

    #[test]
    fn builds_valid_multi_page_pdf_from_png_and_jpeg() {
        let png_opaque = sample_png(200, 300, 255);
        let png_alpha = sample_png(300, 150, 128);
        let jpg = sample_jpeg(400, 300);

        let pdf_bytes = build_pdf_from_images(&[&png_opaque, &png_alpha, &jpg]).expect("build pdf");
        let parsed = PdfFile::open(pdf_bytes.clone()).expect("PdfFile::open should parse generated PDF");
        assert_eq!(parsed.page_count(), 3);
        let as_str = String::from_utf8_lossy(&pdf_bytes);
        assert!(as_str.contains("/SMask"));
        assert!(as_str.contains("/DCTDecode"));
        assert!(as_str.contains("/FlateDecode"));
    }

    #[test]
    fn rotation_and_a4_layout_produce_valid_pdf() {
        let png = sample_png(300, 150, 255);
        let pdf_bytes = build_pdf_from_images_with_options(
            &[ImagePdfInput { bytes: &png, rotate_deg: 90 }],
            ImagePdfPageMode::A4,
        )
        .expect("build rotated a4 pdf");
        let parsed = PdfFile::open(pdf_bytes.clone()).expect("open pdf");
        assert_eq!(parsed.page_count(), 1);
        let as_str = String::from_utf8_lossy(&pdf_bytes);
        // Rotated 300x150 -> 150x300 (portrait) => A4 portrait MediaBox [0 0 595.280 841.890]
        assert!(as_str.contains("[0 0 595.280 841.890]"));
    }

    #[test]
    fn rejects_empty_image_list() {
        assert!(build_pdf_from_images(&[]).is_err());
    }
}
