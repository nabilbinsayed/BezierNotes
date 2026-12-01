//! Page rasterisation for the tile compositor, with the full-page bitmap cache and idle prefetch.

use super::*;

/// Normalize a PDFium page buffer to opaque RGBA by compositing any residual
/// alpha over the white page background. Runs once per rendered page, never per
/// tile, so tile crops stay pure memcpy operations.
fn normalize_page_rgba_in_place(bytes: &mut [u8]) {
    for px in bytes.as_chunks_mut::<4>().0 {
        let a = px[3];
        if a == 255 {
            continue;
        }
        if a == 0 {
            px[0] = 255;
            px[1] = 255;
            px[2] = 255;
            px[3] = 255;
            continue;
        }
        let a16 = a as u16;
        let inv = 255 - a16;
        px[0] = ((px[0] as u16 * a16 + 255 * inv) / 255) as u8;
        px[1] = ((px[1] as u16 * a16 + 255 * inv) / 255) as u8;
        px[2] = ((px[2] as u16 * a16 + 255 * inv) / 255) as u8;
        px[3] = 255;
    }
}

/// Filter out InkWell-authored annotations in-memory so they are not baked into
/// the background bitmap tile (avoiding ghosting and preserving interactive
/// erasing/selection). Third-party annotations are preserved. When locked,
/// InkWell annotations stay rendered so unreadable/newer ink remains visible.
fn strip_own_annotations(page_obj: &mut PdfPage<'_>, ink_locked: bool, replace_imported_ink: bool) {
    if ink_locked {
        return;
    }
    /// Authors (`/T`) the writer gives its own annotations: ink, images and text
    /// notes are "Inkwell", shapes are "BezierNotes" (inkwell-core `pdf.rs`).
    const OWN_ANNOTATION_AUTHORS: [&str; 2] = ["Inkwell", "BezierNotes"];
    let annot_count = page_obj.annotations().len();
    for i in (0..annot_count).rev() {
        let should_strip = if let Ok(annot) = page_obj.annotations().get(i) {
            let own_author = annot.creator().as_deref().is_some_and(|c| OWN_ANNOTATION_AUTHORS.contains(&c));
            let imported_editable = replace_imported_ink
                && matches!(
                    annot.annotation_type(),
                    PdfPageAnnotationType::Ink
                        | PdfPageAnnotationType::FreeText
                        | PdfPageAnnotationType::Highlight
                        | PdfPageAnnotationType::Underline
                        | PdfPageAnnotationType::Strikeout
                        | PdfPageAnnotationType::Square
                        | PdfPageAnnotationType::Circle
                        | PdfPageAnnotationType::Line
                        | PdfPageAnnotationType::Polygon
                        | PdfPageAnnotationType::Polyline
                );
            own_author || imported_editable
        } else {
            false
        };
        if should_strip {
            let annots = page_obj.annotations_mut();
            if let Ok(annot) = annots.get(i) {
                let _ = annots.delete_annotation(annot);
            }
        }
    }
}

/// Render (or fetch from the LRU cache) a full-page PDFium bitmap at `scale`.
/// Used when the full scaled page fits within the 4096px dimension cap.
/// Callers must not hold any state lock when invoking it.
fn page_bitmap_for_scale(
    state: &AppState,
    sess: &DocSession,
    page: u32,
    scale: f64,
) -> Result<(Arc<Vec<u8>>, u32, u32), String> {
    let arc_bytes = sess
        .pdf_bytes
        .lock()
        .map_err(|e| format!("Lock error: {e}"))?
        .clone()
        .ok_or("No PDF loaded")?;

    let (page_w, page_h) = {
        let dim_guard = sess.page_dimensions.lock().map_err(|e| format!("Lock error: {e}"))?;
        dim_guard.get(&page).copied().unwrap_or((595.0, 842.0))
    };

    let target_w = ((page_w * scale).round().max(1.0) as i32).min(4096);
    let target_h = ((page_h * scale).round().max(1.0) as i32).min(4096);

    let cached = {
        let mut cache_guard = sess.page_bitmap_cache.lock().map_err(|e| format!("Lock error: {e}"))?;
        cache_guard.get(page, target_w, target_h)
    };
    if let Some(cached_data) = cached {
        return Ok(cached_data);
    }

    let ink_locked = sess.ink_locked.lock().map_err(|e| format!("Lock error: {e}"))?.is_some();
    let replace_imported = sess.replace_imported_ink.load(std::sync::atomic::Ordering::Acquire);
    let pdfium_guard = state.pdfium.lock().map_err(|e| format!("Lock error: {e}"))?;
    let cached_inside = {
        let mut cache_guard = sess.page_bitmap_cache.lock().map_err(|e| format!("Lock error: {e}"))?;
        cache_guard.get(page, target_w, target_h)
    };
    if let Some(cached_data) = cached_inside {
        return Ok(cached_data);
    }

    let pdfium = pdfium_guard.as_ref().ok_or_else(|| {
        "PDFium is not available (pdfium.dll was not found at startup). \
         PDF tiles cannot be rendered.".to_string()
    })?;

    let started = Instant::now();
    let mut doc = load_pdfium_doc(pdfium, &arc_bytes, sess)
        .map_err(|e| format!("PDFium load error: {e:?}"))?;

    let mut page_obj = doc.pages_mut().get(page as i32).map_err(|e| format!("PDFium page error: {e:?}"))?;
    strip_own_annotations(&mut page_obj, ink_locked, replace_imported);

    let actual_w = page_obj.width().value as f64;
    let actual_h = page_obj.height().value as f64;
    let target_w = ((actual_w * scale).round().max(1.0) as i32).min(4096);
    let target_h = ((actual_h * scale).round().max(1.0) as i32).min(4096);

    let config = PdfRenderConfig::new()
        .set_target_width(target_w)
        .set_maximum_height(target_h)
        .set_clear_color(PdfColor::WHITE)
        .render_annotations(true);

    let bitmap = page_obj.render_with_config(&config).map_err(|e| {
        format!("PDFium failed to render page {page}: {e:?}")
    })?;

    // PDFium renders with FPDF_REVERSE_BYTE_ORDER (pdfium-render's default), so
    // the buffer is already RGBA. Composite any residual alpha over white ONCE
    // here instead of re-blending every pixel of every tile crop.
    let mut normalized = bitmap.as_raw_bytes();
    normalize_page_rgba_in_place(&mut normalized);
    let rgba = Arc::new(normalized);
    let bw = bitmap.width() as u32;
    let bh = bitmap.height() as u32;

    let mut cache_guard = sess.page_bitmap_cache.lock().map_err(|e| format!("Lock error: {e}"))?;
    cache_guard.put(CachedPageBitmap {
        page,
        target_w,
        target_h,
        rgba_bytes: rgba.clone(),
        bitmap_w: bw,
        bitmap_h: bh,
    });

    if let Ok(mut dim_guard) = sess.page_dimensions.lock() {
        dim_guard.insert(page, (actual_w, actual_h));
    }

    if std::env::var_os("INKWELL_PROFILE_TILES").is_some() {
        eprintln!("[inkwell/tile] page {page} rendered {bw}x{bh} at scale {scale:.3} in {} ms", started.elapsed().as_millis());
    }

    Ok((rgba, bw, bh))
}

/// Render a high-zoom sub-rectangle tile directly when the full-page bitmap at
/// `scale` would exceed the 4096px full-page cache limit, keeping high zoom
/// sharp and alignment exact without multi-hundred-MB full-page allocations.
fn render_subrect_at_scale(
    state: &AppState,
    sess: &DocSession,
    page: u32,
    rect: [f64; 4],
    scale: f64,
    out_w: u32,
    out_h: u32,
) -> Result<Vec<u8>, String> {
    let arc_bytes = sess
        .pdf_bytes
        .lock()
        .map_err(|e| format!("Lock error: {e}"))?
        .clone()
        .ok_or("No PDF loaded")?;
    let ink_locked = sess.ink_locked.lock().map_err(|e| format!("Lock error: {e}"))?.is_some();
    let replace_imported = sess.replace_imported_ink.load(std::sync::atomic::Ordering::Acquire);

    let expected_len = (out_w as usize)
        .checked_mul(out_h as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| format!("Tile dimensions overflow: {out_w}x{out_h}"))?;
    let mut rgba_data = vec![255u8; expected_len];

    let pdfium_guard = state.pdfium.lock().map_err(|e| format!("Lock error: {e}"))?;
    let pdfium = pdfium_guard.as_ref().ok_or_else(|| {
        "PDFium is not available (pdfium.dll was not found at startup). \
         PDF tiles cannot be rendered.".to_string()
    })?;

    let mut doc = load_pdfium_doc(pdfium, &arc_bytes, sess)
        .map_err(|e| format!("PDFium load error: {e:?}"))?;
    let mut page_obj = doc
        .pages_mut()
        .get(page as i32)
        .map_err(|e| format!("PDFium page error: {e:?}"))?;
    strip_own_annotations(&mut page_obj, ink_locked, replace_imported);

    let actual_w = page_obj.width().value as f64;
    let actual_h = page_obj.height().value as f64;
    if let Ok(mut dim_guard) = sess.page_dimensions.lock() {
        dim_guard.insert(page, (actual_w, actual_h));
    }

    let full_w = (actual_w * scale).round().max(1.0) as Pixels;
    let full_h = (actual_h * scale).round().max(1.0) as Pixels;
    let x0 = (rect[0] * scale).round().max(0.0) as Pixels;
    let y0 = (rect[1] * scale).round().max(0.0) as Pixels;

    let mut bitmap = PdfBitmap::from_bytes(
        out_w as Pixels,
        out_h as Pixels,
        PdfBitmapFormat::BGRA,
        &mut rgba_data,
    )
    .map_err(|e| format!("PDFium bitmap allocation failed: {e:?}"))?;

    let config = PdfRenderConfig::new()
        .set_fixed_size(full_w, full_h)
        .set_origin(-x0, -y0)
        .clear_before_rendering(false)
        .render_annotations(true);

    page_obj
        .render_into_bitmap_with_config(&mut bitmap, &config)
        .map_err(|e| format!("PDFium failed to render high-zoom tile on page {page}: {e:?}"))?;
    drop(bitmap);

    normalize_page_rgba_in_place(&mut rgba_data);
    Ok(rgba_data)
}

fn render_tile_blocking(
    state: &AppState,
    sess: &DocSession,
    page: u32,
    rect: [f64; 4],
    px: u32,
) -> Result<Vec<u8>, String> {
    let rw = (rect[2] - rect[0]).max(1.0);
    let rh = (rect[3] - rect[1]).max(1.0);
    // Standardize scale against the 512pt grid tile size when rw/rh <= 512,
    // so boundary-clipped tiles (< 512pt wide/tall) hit the same cached full-page bitmap.
    let base_span = if rw <= 512.0 && rh <= 512.0 { 512.0 } else { rw.max(rh) };
    let scale = (px as f64) / base_span;
    let out_w = (rw * scale).round().max(1.0) as u32;
    let out_h = (rh * scale).round().max(1.0) as u32;

    let (page_w, page_h) = {
        let dim_guard = sess.page_dimensions.lock().map_err(|e| format!("Lock error: {e}"))?;
        dim_guard.get(&page).copied().unwrap_or((595.0, 842.0))
    };

    // Track that a user-visible tile is waiting so the idle prefetcher can yield
    // instead of holding the PDFium lock for an off-screen page.
    sess
        .active_tile_renders
        .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let _guard = ActiveTileRenderGuard(&sess.active_tile_renders);

    if (page_w * scale).round() > 4096.0 || (page_h * scale).round() > 4096.0 {
        return render_subrect_at_scale(state, sess, page, rect, scale, out_w, out_h);
    }

    let (rgba_bytes, bitmap_w, bitmap_h) = page_bitmap_for_scale(state, sess, page, scale)?;

    // Check against actual page dimensions in case `page_dimensions` was unpopulated.
    let actual_w = {
        let dim_guard = sess.page_dimensions.lock().map_err(|e| format!("Lock error: {e}"))?;
        dim_guard.get(&page).copied().unwrap_or((page_w, page_h))
    };
    if (actual_w.0 * scale).round() > 4096.0 || (actual_w.1 * scale).round() > 4096.0 {
        return render_subrect_at_scale(state, sess, page, rect, scale, out_w, out_h);
    }

    let x0 = (rect[0] * scale).round().max(0.0) as u32;
    let y0 = (rect[1] * scale).round().max(0.0) as u32;

    let mut rgba_data = vec![255u8; (out_w * out_h * 4) as usize];
    if x0 < bitmap_w && y0 < bitmap_h {
        let copy_cols = out_w.min(bitmap_w.saturating_sub(x0));
        let copy_rows = out_h.min(bitmap_h.saturating_sub(y0));
        let row_bytes = (copy_cols * 4) as usize;

        for row in 0..copy_rows {
            let src_start = (((y0 + row) * bitmap_w + x0) * 4) as usize;
            let src_end = src_start + row_bytes;
            let dst_start = ((row * out_w) * 4) as usize;
            let dst_end = dst_start + row_bytes;
            if src_end <= rgba_bytes.len() {
                rgba_data[dst_start..dst_end].copy_from_slice(&rgba_bytes[src_start..src_end]);
            }
        }
    }

    let expected_len = (out_w as usize) * (out_h as usize) * 4;
    if rgba_data.len() != expected_len {
        return Err(format!(
            "PDFium returned an invalid tile buffer for page {page}: expected {expected_len} RGBA bytes ({out_w}x{out_h}), got {}",
            rgba_data.len()
        ));
    }

    Ok(rgba_data)
}

#[tauri::command]
pub async fn render_tile(
    page: u32,
    rect: [f64; 4],
    px: u32,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<tauri::ipc::Response, String> {
    // Cap tile resolution to bound the IPC payload size (RGBA = w*h*4 bytes).
    let px = px.clamp(16, 2048);
    if !(rect[0].is_finite() && rect[1].is_finite() && rect[2].is_finite() && rect[3].is_finite())
        || rect[2] <= rect[0]
        || rect[3] <= rect[1]
    {
        return Err(format!("Invalid tile rectangle: {rect:?}"));
    }

    if std::env::var_os("INKWELL_PROFILE_TILES").is_some() {
        eprintln!("[inkwell/tile] request page {page} rect {rect:?} px {px}");
    }

    let rgba_data = tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        render_tile_blocking(&state, &sess, page, rect, px)
    })
    .await
    .map_err(|e| format!("Tile worker task failed: {e}"))??;

    Ok(tauri::ipc::Response::new(rgba_data))
}

/// Warm the full-page bitmap cache for an off-screen page without paying the
/// cost of transferring its pixels to the webview. The frontend calls this from
/// an idle callback for the next page so scrolling lands on a ready bitmap.
#[tauri::command]
pub async fn prefetch_page(
    page: u32,
    px: u32,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    let px = px.clamp(64, 2048);
    let scale = (px as f64) / 512.0;
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        // Never fight a tile the user is actually waiting on: prefetch is idle work.
        if sess
            .active_tile_renders
            .load(std::sync::atomic::Ordering::Acquire)
            > 0
        {
            return Ok(false);
        }
        let started = Instant::now();
        page_bitmap_for_scale(state.inner(), &sess, page, scale)?;
        if std::env::var_os("INKWELL_PROFILE_TILES").is_some() {
            eprintln!("[inkwell/tile] prefetched page {page} at scale {scale:.3} in {} ms", started.elapsed().as_millis());
        }
        Ok(true)
    })
    .await
    .map_err(|e| format!("Prefetch task failed: {e}"))?
}

#[cfg(test)]
mod tile_pipeline_tests {
    use super::*;

    #[test]
    fn opaque_pixels_pass_through_unchanged() {
        let mut px = vec![12u8, 34, 56, 255, 200, 100, 50, 255];
        normalize_page_rgba_in_place(&mut px);
        assert_eq!(px, vec![12u8, 34, 56, 255, 200, 100, 50, 255]);
    }

    #[test]
    fn fully_transparent_pixels_become_white() {
        let mut px = vec![0u8, 0, 0, 0, 255, 255, 255, 0];
        normalize_page_rgba_in_place(&mut px);
        assert_eq!(px, vec![255u8; 8]);
    }

    #[test]
    fn partial_alpha_is_composited_over_white() {
        let mut px = vec![0u8, 0, 0, 128];
        normalize_page_rgba_in_place(&mut px);
        // 128/255 of black over white ≈ 127
        assert_eq!(px[3], 255);
        assert!((px[0] as i32 - 127).abs() <= 1, "got {}", px[0]);
        assert!((px[1] as i32 - 127).abs() <= 1, "got {}", px[1]);
        assert!((px[2] as i32 - 127).abs() <= 1, "got {}", px[2]);
    }

    #[test]
    fn trailing_bytes_without_a_full_pixel_are_ignored() {
        let mut px = vec![10u8, 20, 30, 255, 7];
        normalize_page_rgba_in_place(&mut px);
        assert_eq!(px, vec![10u8, 20, 30, 255, 7]);
    }

    #[test]
    fn a_saved_shape_is_not_baked_into_the_page_background() {
        let _guard = pdfium_test_guard();
        let fixture = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/lecture.pdf"
        ))
        .expect("fixture");

        let mut f = PdfFile::open(fixture.clone()).unwrap();
        let mut doc = Document::for_pdf(1);
        let mut shape = inkwell_core::shape::fixtures().into_iter().next().expect("shape fixture");
        shape.sheet = 0;
        doc.upsert_shape(0, shape);
        f.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP).unwrap();
        let annotated = f.finish();

        let state = AppState::default();
        let sess = state.active_session();
        *state.pdfium.lock().unwrap() = Some(inkwell_pdf::init_pdfium().expect("PDFium must be available"));
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(fixture));
        let (clean_px, w1, h1) = page_bitmap_for_scale(&state, &sess, 0, 1.0).expect("clean page render");

        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(annotated));
        sess.clear_page_caches();
        let (annot_px, w2, h2) = page_bitmap_for_scale(&state, &sess, 0, 1.0).expect("annotated page render");

        assert_eq!((w1, h1), (w2, h2));
        assert_eq!(
            *clean_px,
            *annot_px,
            "saved shape must be filtered from background bitmap so it does not ghost"
        );
    }

    #[test]
    fn high_zoom_tile_past_4096_renders_exact_subrect_in_rgba() {
        use pdfium_render::prelude::*;

        let _guard = pdfium_test_guard();
        let pdfium = inkwell_pdf::init_pdfium().expect("PDFium must be available");
        let mut doc = pdfium.create_new_pdf().expect("create pdf");
        let mut page = doc
            .pages_mut()
            .create_page_at_index(
                PdfPagePaperSize::Custom(PdfPoints::new(1400.0), PdfPoints::new(1400.0)),
                0,
            )
            .expect("create page");
        // Rect near top-left in screen coords (y in PDF points is from bottom: 1400 - 800..1400 - 650 = 600..750)
        let path = PdfPagePathObject::new_rect(
            &doc,
            PdfRect::new(
                PdfPoints::new(650.0),
                PdfPoints::new(600.0),
                PdfPoints::new(750.0),
                PdfPoints::new(750.0),
            ),
            None,
            None,
            Some(PdfColor::new(220, 20, 60, 255)),
        )
        .expect("rect");
        page.objects_mut().add_path_object(path).expect("add rect");
        let bytes = doc.save_to_bytes().expect("save");
        drop(page);
        drop(doc);

        let state = AppState::default();
        let sess = state.active_session();
        *state.pdfium.lock().unwrap() = Some(pdfium);
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(bytes));
        sess.page_dimensions.lock().unwrap().insert(0, (1400.0, 1400.0));

        // 250x250 pt subrect at px=2048 => base_span=512, scale=4.0, full page=5600x5600 (>4096), tile=1000x1000.
        let rgba = render_tile_blocking(&state, &sess, 0, [600.0, 600.0, 850.0, 850.0], 2048)
            .expect("high-zoom tile must render");
        assert_eq!(rgba.len(), 1000 * 1000 * 4);

        // Background corner inside tile (10, 10) must be opaque white.
        let bg = (10 * 1000 + 10) * 4;
        assert_eq!(&rgba[bg..bg + 4], &[255, 255, 255, 255]);

        // Inside drawn rect: PDF x=650..750, screen y=(1400-750)..(1400-600)=650..800 => tile-local (50..150, 50..200) * 4 = 200..600 px
        let fg = (300 * 1000 + 300) * 4;
        assert_eq!(
            &rgba[fg..fg + 4],
            &[220, 20, 60, 255],
            "subrect must align at >4096px full-page scale and keep RGBA channel order"
        );
    }
}
