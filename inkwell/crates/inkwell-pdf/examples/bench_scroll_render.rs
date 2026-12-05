//! Benchmark comparing per-page reload + 4-tile crop vs persistent PdfDocument
//! + zero-copy full-page render + fast low-res preview across consecutive pages.
//!
//! Run with:
//! `cargo run --release -q -p inkwell-pdf --example bench_scroll_render -- Higher_Math_Bangla_chapter_3.pdf`

use pdfium_render::prelude::*;
use std::time::Instant;

fn main() {
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "Higher_Math_Bangla_chapter_3.pdf".to_string());
    let bytes = std::fs::read(&path).expect("read pdf");
    let pdfium = inkwell_pdf::init_pdfium().expect("init pdfium");

    let num_pages = {
        let doc = pdfium.load_pdf_from_byte_slice(&bytes, None).expect("load");
        (doc.pages().len() as usize).min(15)
    };
    let scale = 2.0_f64;

    // Warm PDFium global state once on page 0.
    {
        let doc = pdfium.load_pdf_from_byte_slice(&bytes, None).expect("warm");
        let page = doc.pages().get(0).expect("p0");
        let cfg = PdfRenderConfig::new()
            .set_target_width(512)
            .set_clear_color(PdfColor::WHITE);
        let _ = page.render_with_config(&cfg);
    }

    // Mode A: current path — reload PdfDocument per page + render_with_config + as_raw_bytes + 4-tile crop
    let t_a = Instant::now();
    let mut bytes_a = 0usize;
    for i in 0..num_pages {
        let doc = pdfium.load_pdf_from_byte_slice(&bytes, None).expect("load");
        let page = doc.pages().get(i as i32).expect("page");
        let w = page.width().value as f64;
        let h = page.height().value as f64;
        let tw = ((w * scale).round() as i32).min(4096);
        let th = ((h * scale).round() as i32).min(4096);
        let cfg = PdfRenderConfig::new()
            .set_target_width(tw)
            .set_maximum_height(th)
            .set_clear_color(PdfColor::WHITE)
            .render_annotations(true);
        let bmp = page.render_with_config(&cfg).expect("render");
        let raw = bmp.as_raw_bytes();
        let bw = bmp.width() as u32;
        let bh = bmp.height() as u32;
        // Simulate 4 tile crops (512pt grid)
        for &(x0, y0, x1, y1) in &[
            (0.0, 0.0, 512.0_f64.min(w), 512.0_f64.min(h)),
            (512.0, 0.0, w, 512.0_f64.min(h)),
            (0.0, 512.0, 512.0_f64.min(w), h),
            (512.0, 512.0, w, h),
        ] {
            if x1 <= x0 || y1 <= y0 {
                continue;
            }
            let ox0 = (x0 * scale).round() as u32;
            let oy0 = (y0 * scale).round() as u32;
            let ow = ((x1 - x0) * scale).round().max(1.0) as u32;
            let oh = ((y1 - y0) * scale).round().max(1.0) as u32;
            let mut tile = vec![255u8; (ow * oh * 4) as usize];
            let copy_cols = ow.min(bw.saturating_sub(ox0));
            let copy_rows = oh.min(bh.saturating_sub(oy0));
            let row_bytes = (copy_cols * 4) as usize;
            for r in 0..copy_rows {
                let s = (((oy0 + r) * bw + ox0) * 4) as usize;
                let d = ((r * ow) * 4) as usize;
                if s + row_bytes <= raw.len() {
                    tile[d..d + row_bytes].copy_from_slice(&raw[s..s + row_bytes]);
                }
            }
            bytes_a += tile.len();
        }
    }
    let ms_a = t_a.elapsed().as_secs_f64() * 1000.0;

    // Mode B: persistent PdfDocument + zero-copy PdfBitmap::from_bytes + single full-page output
    let t_b = Instant::now();
    let mut bytes_b = 0usize;
    {
        let doc = pdfium.load_pdf_from_byte_slice(&bytes, None).expect("load");
        for i in 0..num_pages {
            let page = doc.pages().get(i as i32).expect("page");
            let w = page.width().value as f64;
            let h = page.height().value as f64;
            let tw = ((w * scale).round().max(1.0) as i32).min(4096);
            let th = ((h * scale).round().max(1.0) as i32).min(4096);
            let mut rgba = vec![255u8; (tw as usize) * (th as usize) * 4];
            let mut bmp = PdfBitmap::from_bytes(tw, th, PdfBitmapFormat::BGRA, &mut rgba)
                .expect("from_bytes");
            let cfg = PdfRenderConfig::new()
                .set_fixed_size(tw, th)
                .clear_before_rendering(false)
                .render_annotations(true);
            page.render_into_bitmap_with_config(&mut bmp, &cfg)
                .expect("render_into");
            drop(bmp);
            bytes_b += rgba.len();
        }
    }
    let ms_b = t_b.elapsed().as_secs_f64() * 1000.0;

    // Mode C: persistent PdfDocument + fast low-res preview (384px max side)
    let t_c = Instant::now();
    let mut bytes_c = 0usize;
    {
        let doc = pdfium.load_pdf_from_byte_slice(&bytes, None).expect("load");
        for i in 0..num_pages {
            let page = doc.pages().get(i as i32).expect("page");
            let w = page.width().value as f64;
            let h = page.height().value as f64;
            let pscale = 384.0 / w.max(h);
            let tw = (w * pscale).round().max(1.0) as i32;
            let th = (h * pscale).round().max(1.0) as i32;
            let mut rgba = vec![255u8; (tw as usize) * (th as usize) * 4];
            let mut bmp = PdfBitmap::from_bytes(tw, th, PdfBitmapFormat::BGRA, &mut rgba)
                .expect("from_bytes");
            let cfg = PdfRenderConfig::new()
                .set_fixed_size(tw, th)
                .clear_before_rendering(false)
                .render_annotations(true);
            page.render_into_bitmap_with_config(&mut bmp, &cfg)
                .expect("render_into");
            drop(bmp);
            bytes_c += rgba.len();
        }
    }
    let ms_c = t_c.elapsed().as_secs_f64() * 1000.0;

    // Mode D: measure fast PNG vs JPEG Q92 encoding on a single 2x page (1044x1368)
    let (raw_len, png_fast_ms, png_fast_bytes, jpg_ms, jpg_bytes) = {
        use image::codecs::jpeg::JpegEncoder;
        use image::codecs::png::{CompressionType, FilterType, PngEncoder};
        use image::ImageEncoder;
        let doc = pdfium.load_pdf_from_byte_slice(&bytes, None).expect("load");
        let page = doc.pages().get(1).expect("p1");
        let w = page.width().value as f64;
        let h = page.height().value as f64;
        let tw = (w * scale).round() as u32;
        let th = (h * scale).round() as u32;
        let mut rgba = vec![255u8; (tw * th * 4) as usize];
        let mut bmp = PdfBitmap::from_bytes(tw as i32, th as i32, PdfBitmapFormat::BGRA, &mut rgba).expect("bmp");
        let cfg = PdfRenderConfig::new().set_fixed_size(tw as i32, th as i32).clear_before_rendering(false).render_annotations(true);
        page.render_into_bitmap_with_config(&mut bmp, &cfg).expect("render");
        drop(bmp);

        // Strip alpha to RGB (PDF pages are 100% opaque white!)
        let t_png = Instant::now();
        let mut rgb = Vec::with_capacity((tw * th * 3) as usize);
        for px in rgba.as_chunks::<4>().0 {
            rgb.extend_from_slice(&px[..3]);
        }
        let mut png_out = Vec::with_capacity(256 * 1024);
        PngEncoder::new_with_quality(&mut png_out, CompressionType::Fast, FilterType::Sub)
            .write_image(&rgb, tw, th, image::ExtendedColorType::Rgb8)
            .expect("png");
        let png_ms = t_png.elapsed().as_secs_f64() * 1000.0;

        let t_jpg = Instant::now();
        let mut rgb2 = Vec::with_capacity((tw * th * 3) as usize);
        for px in rgba.as_chunks::<4>().0 {
            rgb2.extend_from_slice(&px[..3]);
        }
        let mut jpg_out = Vec::with_capacity(256 * 1024);
        JpegEncoder::new_with_quality(&mut jpg_out, 92)
            .write_image(&rgb2, tw, th, image::ExtendedColorType::Rgb8)
            .expect("jpg");
        let jpg_ms = t_jpg.elapsed().as_secs_f64() * 1000.0;

        (rgba.len(), png_ms, png_out.len(), jpg_ms, jpg_out.len())
    };

    println!(
        "{{\n  \"pages\": {num_pages},\n  \"mode_a_reload_4tile_ms\": {ms_a:.2},\n  \"mode_a_per_page_ms\": {:.2},\n  \"mode_a_bytes\": {bytes_a},\n  \"mode_b_persistent_zerocopy_ms\": {ms_b:.2},\n  \"mode_b_per_page_ms\": {:.2},\n  \"mode_b_bytes\": {bytes_b},\n  \"mode_c_preview384_ms\": {ms_c:.2},\n  \"mode_c_per_page_ms\": {:.2},\n  \"mode_c_bytes\": {bytes_c},\n  \"ipc_raw_rgba_bytes\": {raw_len},\n  \"ipc_png_fast_ms\": {png_fast_ms:.2},\n  \"ipc_png_fast_bytes\": {png_fast_bytes},\n  \"ipc_jpg92_ms\": {jpg_ms:.2},\n  \"ipc_jpg92_bytes\": {jpg_bytes}\n}}",
        ms_a / num_pages as f64,
        ms_b / num_pages as f64,
        ms_c / num_pages as f64,
    );
}
