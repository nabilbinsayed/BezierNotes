//! Page structure: insert, delete, duplicate, rotate and reorder.

use super::*;
use inkwell_pdf::Pdfium;

/// Sheets backed by PDF pages. Canvas sheets (Plan 097) always come after
/// them, so PDF page operations stay within `0..pdf_sheets`.
fn pdf_sheet_count(state: &AppState) -> usize {
    state.doc.lock().unwrap().as_ref().map_or(0, |d| {
        d.sheets.iter().filter(|s| s.kind != inkwell_core::SheetKind::FreeCanvas).count()
    })
}

fn refuse_canvas(state: &AppState, index: usize, what: &str) -> Result<(), String> {
    if index >= pdf_sheet_count(state) {
        return Err(format!("Canvas pages can't be {what}; they always come after the document's pages."));
    }
    Ok(())
}

/// The PDF with a blank page of `w` x `h` points inserted at `index`.
pub(super) fn pdf_insert_blank_page(
    pdfium: &Pdfium,
    bytes: &[u8],
    index: usize,
    width_pt: f64,
    height_pt: f64,
) -> Result<Vec<u8>, String> {
    use pdfium_render::prelude::*;
    let mut pdf_doc = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(|e| format!("PDFium failed to load PDF for page insertion: {e:?}"))?;
    let w = PdfPoints::new(width_pt as f32);
    let h = PdfPoints::new(height_pt as f32);
    let target_idx = (index as i32).min(pdf_doc.pages().len());
    pdf_doc
        .pages_mut()
        .create_page_at_index(PdfPagePaperSize::Custom(w, h), target_idx)
        .map_err(|e| format!("PDFium create_page_at_index failed: {e:?}"))?;
    pdf_doc
        .save_to_bytes()
        .map_err(|e| format!("PDFium save_to_bytes failed: {e:?}"))
}

/// The PDF without page `index`. Deletes in-place so document-level
/// `/Outlines`, `/AcroForm`, and catalog metadata remain intact.
pub(super) fn pdf_delete_page(
    pdfium: &Pdfium,
    bytes: &[u8],
    index: usize,
) -> Result<Vec<u8>, String> {
    let doc = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(|e| format!("PDFium failed to load PDF for page deletion: {e:?}"))?;
    let total_pages = doc.pages().len();
    if total_pages <= 1 || index >= total_pages as usize {
        return Err(format!(
            "Cannot delete page {index} (page out of bounds or only remaining page)"
        ));
    }
    {
        let page = doc
            .pages()
            .get(index as i32)
            .map_err(|e| format!("PDFium page lookup failed for deletion: {e:?}"))?;
        page.delete()
            .map_err(|e| format!("PDFium delete page failed: {e:?}"))?;
    }

    doc.save_to_bytes()
        .map_err(|e| format!("PDFium save_to_bytes failed: {e:?}"))
}

/// The PDF with a copy of page `index` inserted right after it, and that page's size.
pub(super) fn pdf_duplicate_page(
    pdfium: &Pdfium,
    bytes: &[u8],
    index: usize,
) -> Result<(Vec<u8>, f64, f64), String> {
    let src_doc = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(|e| format!("PDFium failed to load src PDF for duplicate: {e:?}"))?;
    let total_pages = src_doc.pages().len() as usize;
    if index >= total_pages {
        return Err(format!("Page index {index} out of bounds for PDF"));
    }
    let src_page = src_doc
        .pages()
        .get(index as i32)
        .map_err(|e| format!("PDFium failed to load page {index} for duplicate: {e:?}"))?;
    let out_w = src_page.width().value as f64;
    let out_h = src_page.height().value as f64;
    let target_idx = (index + 1) as i32;

    let mut dest_doc = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(|e| format!("PDFium failed to load dest PDF for duplicate: {e:?}"))?;
    dest_doc
        .pages_mut()
        .copy_page_from_document(&src_doc, index as i32, target_idx)
        .map_err(|e| format!("PDFium copy_page_from_document failed: {e:?}"))?;

    let new_bytes = dest_doc
        .save_to_bytes()
        .map_err(|e| format!("PDFium save_to_bytes failed: {e:?}"))?;
    Ok((new_bytes, out_w, out_h))
}

/// The PDF with page `index` turned 90 degrees, and the page's size BEFORE turning.
pub(super) fn pdf_rotate_page(
    pdfium: &Pdfium,
    bytes: &[u8],
    index: usize,
    clockwise: bool,
) -> Result<(Vec<u8>, f64, f64), String> {
    let mut pdf_doc = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(|e| format!("PDFium failed to load PDF for rotation: {e:?}"))?;
    let total_pages = pdf_doc.pages().len() as usize;
    if index >= total_pages {
        return Err(format!("Page index {index} out of bounds for PDF rotation"));
    }
    let (orig_w, orig_h) = {
        let mut page = pdf_doc
            .pages_mut()
            .get(index as i32)
            .map_err(|e| format!("PDFium page lookup failed for rotation: {e:?}"))?;
        let orig_w = page.width().value as f64;
        let orig_h = page.height().value as f64;
        use pdfium_render::prelude::PdfPageRenderRotation;
        let current = page
            .rotation()
            .map_err(|e| format!("PDFium page rotation lookup failed: {e:?}"))?;
        let next = match (current, clockwise) {
            (PdfPageRenderRotation::None, true) => PdfPageRenderRotation::Degrees90,
            (PdfPageRenderRotation::Degrees90, true) => PdfPageRenderRotation::Degrees180,
            (PdfPageRenderRotation::Degrees180, true) => PdfPageRenderRotation::Degrees270,
            (PdfPageRenderRotation::Degrees270, true) => PdfPageRenderRotation::None,
            (PdfPageRenderRotation::None, false) => PdfPageRenderRotation::Degrees270,
            (PdfPageRenderRotation::Degrees90, false) => PdfPageRenderRotation::None,
            (PdfPageRenderRotation::Degrees180, false) => PdfPageRenderRotation::Degrees90,
            (PdfPageRenderRotation::Degrees270, false) => PdfPageRenderRotation::Degrees180,
        };
        page.set_rotation(next);
        (orig_w, orig_h)
    };
    let new_bytes = pdf_doc
        .save_to_bytes()
        .map_err(|e| format!("PDFium save_to_bytes failed: {e:?}"))?;
    Ok((new_bytes, orig_w, orig_h))
}

/// The PDF with page `from` moved to position `to`.
pub(super) fn pdf_reorder_page(
    pdfium: &Pdfium,
    bytes: &[u8],
    from_index: usize,
    to_index: usize,
) -> Result<Vec<u8>, String> {
    let src_doc = pdfium
        .load_pdf_from_byte_slice(bytes, None)
        .map_err(|e| format!("PDFium failed to load src PDF for reorder: {e:?}"))?;
    let total_pages = src_doc.pages().len() as usize;
    if from_index >= total_pages || to_index >= total_pages {
        return Err("Page indices out of bounds for PDF".to_string());
    }
    let mut page_indices: Vec<i32> = (0..total_pages as i32).collect();
    let moved = page_indices.remove(from_index);
    page_indices.insert(to_index, moved);

    let mut dest_doc = pdfium
        .create_new_pdf()
        .map_err(|e| format!("PDFium create_new_pdf failed: {e:?}"))?;

    for &idx in &page_indices {
        let dest_len = dest_doc.pages().len();
        dest_doc
            .pages_mut()
            .copy_page_from_document(&src_doc, idx, dest_len)
            .map_err(|e| format!("PDFium copy failed during reorder: {e:?}"))?;
    }

    dest_doc
        .save_to_bytes()
        .map_err(|e| format!("PDFium save_to_bytes failed: {e:?}"))
}

/// Append or insert an infinite canvas page (Plan 097 / Wave 0). Its content
/// is tiled into ordinary pages when the document is saved.
pub(crate) fn add_canvas_page_inner(
    index: Option<usize>,
    seq: u64,
    state: &AppState,
) -> Result<PageInfo, String> {
    let _save_guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(state)?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let (info, target, appended) = {
        let mut g = state.doc.lock().unwrap();
        let doc = g.as_mut().ok_or("No document open")?;
        let pdf_count = doc
            .sheets
            .iter()
            .filter(|s| s.kind != inkwell_core::SheetKind::FreeCanvas)
            .count();
        let target = index.unwrap_or(doc.sheets.len());
        if target < pdf_count || target > doc.sheets.len() {
            return Err("Canvas pages must remain after bounded PDF pages.".to_string());
        }
        let appended = target == doc.sheets.len();
        doc.sheets.insert(target, inkwell_core::doc::Sheet::canvas());
        (canvas_page_info(target, &doc.sheets[target]), target, appended)
    };
    let entry = if appended {
        WalEntry::CanvasAdded
    } else {
        WalEntry::CanvasInserted { index: target }
    };
    journal(state, entry, seq);
    state.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(info)
}

#[tauri::command]
pub async fn add_canvas_page(
    index: Option<usize>,
    seq: Option<u64>,
    state: State<'_, AppState>,
) -> Result<PageInfo, String> {
    let seq = journal_seq(state.inner(), seq);
    add_canvas_page_inner(index, seq, state.inner())
}

#[tauri::command]
pub async fn insert_blank_page(
    index: usize,
    width_pt: f64,
    height_pt: f64,
    seq: Option<u64>,
    state: State<'_, AppState>,
) -> Result<PageInfo, String> {
    let seq = journal_seq(state.inner(), seq);
    if index > pdf_sheet_count(state.inner()) {
        return Err("New pages go before the canvas pages; canvas pages always come last.".to_string());
    }
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(state.inner())?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    if !width_pt.is_finite() || !height_pt.is_finite() || width_pt < 72.0 || height_pt < 72.0 || width_pt > 14400.0 || height_pt > 14400.0 {
        return Err(format!("Invalid page dimensions: {width_pt} x {height_pt} pt (must be between 72 and 14400)"));
    }

    // 1. Run fallible PDFium operation first
    let orig_bytes_opt = state.pdf_bytes.lock().unwrap().clone();
    let maybe_new_bytes = if let Some(bytes) = orig_bytes_opt {
        let pdfium_guard = state.pdfium.lock().unwrap();
        let pdfium = pdfium_guard
            .as_ref()
            .ok_or_else(|| "PDFium is unavailable, so pages can't be changed.".to_string())?;
        Some(pdf_insert_blank_page(pdfium, &bytes, index, width_pt, height_pt)?)
    } else {
        None
    };

    // 2. Only mutate doc state after PDFium succeeds
    let mut doc_guard = state.doc.lock().unwrap();
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    doc.insert_sheet(index);

    if let Some(new_bytes) = maybe_new_bytes {
        *state.pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes.clone()));
        *state.original_pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes));
    }

    state.clear_page_caches();
    if let Ok(mut dims) = state.page_dimensions.lock() {
        dims.clear();
    }

    journal(state.inner(), WalEntry::PageInserted {
        index,
        width_pt,
        height_pt,
    }, seq);

    state.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);

    Ok(PageInfo {
        page_index: index,
        width_pt,
        height_pt,
        template: None,
        canvas: false,
    })
}

#[tauri::command]
pub async fn delete_page(
    index: usize,
    seq: Option<u64>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let seq = journal_seq(state.inner(), seq);
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(state.inner())?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    {
        let mut doc_guard = state.doc.lock().unwrap();
        let doc = doc_guard.as_mut().ok_or("No document open")?;
        if doc.sheets.len() <= 1 || index >= doc.sheets.len() {
            return Err(format!("Cannot delete page {index} (page out of bounds or only remaining page)"));
        }
        // A canvas page has no PDF page behind it: drop the sheet only.
        if doc.sheets[index].kind == inkwell_core::SheetKind::FreeCanvas {
            doc.sheets.remove(index);
            drop(doc_guard);
            journal(state.inner(), WalEntry::CanvasRemoved { index }, seq);
            state.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
            return Ok(true);
        }
    }

    let orig_bytes_opt = state.pdf_bytes.lock().unwrap().clone();
    let maybe_new_bytes = if let Some(bytes) = orig_bytes_opt {
        let pdfium_guard = state.pdfium.lock().unwrap();
        let pdfium = pdfium_guard
            .as_ref()
            .ok_or_else(|| "PDFium is unavailable, so pages can't be changed.".to_string())?;
        Some(pdf_delete_page(pdfium, &bytes, index)?)
    } else {
        None
    };

    let mut doc_guard = state.doc.lock().unwrap();
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    if !doc.delete_sheet(index) {
        return Err(format!("Cannot delete page {index} (page out of bounds or only remaining page)"));
    }

    if let Some(new_bytes) = maybe_new_bytes {
        *state.pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes.clone()));
        *state.original_pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes));
    }

    state.clear_page_caches();
    if let Ok(mut dims) = state.page_dimensions.lock() {
        dims.clear();
    }

    journal(state.inner(), WalEntry::PageDeleted { index }, seq);

    state.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(true)
}

#[tauri::command]
pub async fn duplicate_page(
    index: usize,
    seq: Option<u64>,
    state: State<'_, AppState>,
) -> Result<PageInfo, String> {
    let seq = journal_seq(state.inner(), seq);
    refuse_canvas(state.inner(), index, "duplicated")?;
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(state.inner())?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let target_idx = index + 1;
    {
        let doc_guard = state.doc.lock().unwrap();
        let doc = doc_guard.as_ref().ok_or("No document open")?;
        if index >= doc.sheets.len() {
            return Err(format!("Page index {index} out of bounds"));
        }
    }

    let mut out_w = 595.0;
    let mut out_h = 842.0;

    let orig_bytes_opt = state.pdf_bytes.lock().unwrap().clone();
    let maybe_new_bytes = if let Some(bytes) = orig_bytes_opt {
        let pdfium_guard = state.pdfium.lock().unwrap();
        let pdfium = pdfium_guard
            .as_ref()
            .ok_or_else(|| "PDFium is unavailable, so pages can't be changed.".to_string())?;
        let (new_bytes, w, h) = pdf_duplicate_page(pdfium, &bytes, index)?;
        out_w = w;
        out_h = h;
        Some(new_bytes)
    } else {
        None
    };

    let mut doc_guard = state.doc.lock().unwrap();
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    doc.duplicate_sheet(index).ok_or_else(|| format!("Page index {index} out of bounds"))?;

    let cloned_strokes: Vec<_> = doc.sheets.get(target_idx).map(|s| s.strokes().cloned().collect()).unwrap_or_default();
    let cloned_images: Vec<_> = doc.sheets.get(target_idx).map(|s| s.images.clone()).unwrap_or_default();
    let cloned_texts: Vec<_> = doc.sheets.get(target_idx).map(|s| s.text_objects.clone()).unwrap_or_default();
    let cloned_template = doc.sheets.get(target_idx).and_then(|s| s.template.clone());
    drop(doc_guard);

    if let Some(new_bytes) = maybe_new_bytes {
        *state.pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes.clone()));
        *state.original_pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes));
    }

    state.clear_page_caches();
    if let Ok(mut dims) = state.page_dimensions.lock() {
        dims.clear();
    }

    journal(state.inner(), WalEntry::PageDuplicated { index }, seq);
    for stroke in cloned_strokes {
        journal(state.inner(), WalEntry::Added { sheet: target_idx, stroke }, seq);
    }
    for img in cloned_images {
        journal(state.inner(), WalEntry::ImageAdded {
            sheet: target_idx,
            id: img.id,
            x: img.x,
            y: img.y,
            width: img.width,
            height: img.height,
            data_url: img.data_url,
        }, seq);
    }
    for txt in cloned_texts {
        journal(state.inner(), WalEntry::TextUpsert {
            sheet: target_idx,
            id: txt.id,
            x: txt.x,
            y: txt.y,
            text: txt.text,
            font_size: txt.font_size,
            color: txt.color,
            bold: txt.bold,
            italic: txt.italic,
            width: txt.width,
            height: txt.height,
        }, seq);
    }

    state.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(PageInfo {
        page_index: target_idx,
        width_pt: out_w,
        height_pt: out_h,
        template: cloned_template,
        canvas: false,
    })
}

#[tauri::command]
pub async fn rotate_page(
    index: usize,
    clockwise: bool,
    seq: Option<u64>,
    state: State<'_, AppState>,
) -> Result<PageInfo, String> {
    let seq = journal_seq(state.inner(), seq);
    refuse_canvas(state.inner(), index, "rotated")?;
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(state.inner())?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let orig_bytes_opt = state.pdf_bytes.lock().unwrap().clone();
    let mut orig_w = 595.0;
    let mut orig_h = 842.0;

    let maybe_new_bytes = if let Some(bytes) = orig_bytes_opt {
        let pdfium_guard = state.pdfium.lock().unwrap();
        let pdfium = pdfium_guard
            .as_ref()
            .ok_or_else(|| "PDFium is unavailable, so pages can't be changed.".to_string())?;
        let (new_bytes, w, h) = pdf_rotate_page(pdfium, &bytes, index, clockwise)?;
        orig_w = w;
        orig_h = h;
        Some(new_bytes)
    } else {
        None
    };

    if let Some(new_bytes) = maybe_new_bytes {
        *state.pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes.clone()));
        *state.original_pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes));
    }

    let out_w = orig_h;
    let out_h = orig_w;

    let mut doc_guard = state.doc.lock().unwrap();
    let rot_template = if let Some(doc) = doc_guard.as_mut() {
        if let Some(sheet) = doc.sheets.get_mut(index) {
            for l in &mut sheet.layers {
                for s in &mut l.strokes {
                    for sample in &mut s.samples {
                        if clockwise {
                            let old_x = sample.x;
                            let old_y = sample.y;
                            sample.x = orig_h - old_y;
                            sample.y = old_x;
                        } else {
                            let old_x = sample.x;
                            let old_y = sample.y;
                            sample.x = old_y;
                            sample.y = orig_w - old_x;
                        }
                    }
                }
            }
            for img in &mut sheet.images {
                let old_x = img.x;
                let old_y = img.y;
                let old_w = img.width;
                let old_h = img.height;
                if clockwise {
                    img.x = orig_h - old_y - old_h;
                    img.y = old_x;
                    img.width = old_h;
                    img.height = old_w;
                } else {
                    img.x = old_y;
                    img.y = orig_w - old_x - old_w;
                    img.width = old_h;
                    img.height = old_w;
                }
            }
            for txt in &mut sheet.text_objects {
                let old_x = txt.x;
                let old_y = txt.y;
                let old_w = txt.width;
                let old_h = txt.height;
                if clockwise {
                    txt.x = orig_h - old_y - old_h;
                    txt.y = old_x;
                    txt.width = old_h;
                    txt.height = old_w;
                } else {
                    txt.x = old_y;
                    txt.y = orig_w - old_x - old_w;
                    txt.width = old_h;
                    txt.height = old_w;
                }
            }
            sheet.template.clone()
        } else {
            None
        }
    } else {
        None
    };
    drop(doc_guard);

    state.clear_page_caches();
    if let Ok(mut dims) = state.page_dimensions.lock() {
        dims.clear();
    }

    journal(state.inner(), WalEntry::PageRotated { index, clockwise }, seq);

    state.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);

    Ok(PageInfo {
        page_index: index,
        width_pt: out_w,
        height_pt: out_h,
        template: rot_template,
        canvas: false,
    })
}

#[tauri::command]
pub async fn reorder_page(
    from_index: usize,
    to_index: usize,
    seq: Option<u64>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let seq = journal_seq(state.inner(), seq);
    refuse_canvas(state.inner(), from_index.max(to_index), "moved")?;
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(state.inner())?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    if from_index == to_index {
        return Ok(true);
    }
    {
        let doc_guard = state.doc.lock().unwrap();
        let doc = doc_guard.as_ref().ok_or("No document open")?;
        if from_index >= doc.sheets.len() || to_index >= doc.sheets.len() {
            return Err("Page indices out of bounds".to_string());
        }
    }

    let orig_bytes_opt = state.pdf_bytes.lock().unwrap().clone();
    let maybe_new_bytes = if let Some(bytes) = orig_bytes_opt {
        let pdfium_guard = state.pdfium.lock().unwrap();
        let pdfium = pdfium_guard
            .as_ref()
            .ok_or_else(|| "PDFium is unavailable, so pages can't be changed.".to_string())?;
        Some(pdf_reorder_page(pdfium, &bytes, from_index, to_index)?)
    } else {
        None
    };

    let mut doc_guard = state.doc.lock().unwrap();
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    if !doc.reorder_sheet(from_index, to_index) {
        return Err("Page indices out of bounds".to_string());
    }

    if let Some(new_bytes) = maybe_new_bytes {
        *state.pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes.clone()));
        *state.original_pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes));
    }

    state.clear_page_caches();
    if let Ok(mut dims) = state.page_dimensions.lock() {
        dims.clear();
    }

    journal(state.inner(), WalEntry::PageReordered { from_index, to_index }, seq);

    state.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_canvas_page_inserts_at_requested_index_after_pdf_pages() {
        let state = AppState::default();
        let mut doc = inkwell_core::doc::Document::for_pdf(1);
        let mut s2 = inkwell_core::doc::Sheet::canvas();
        s2.template = Some("grid".to_string());
        doc.sheets.push(s2);
        *state.doc.lock().unwrap() = Some(doc);

        let info = add_canvas_page_inner(Some(1), 1, &state).unwrap();
        assert_eq!(info.page_index, 1);
        assert!(info.canvas);

        let g = state.doc.lock().unwrap();
        let sheets = &g.as_ref().unwrap().sheets;
        assert_eq!(sheets.len(), 3);
        assert_eq!(sheets[0].kind, inkwell_core::SheetKind::BoundedPage { source_pdf_page: 0 });
        assert_eq!(sheets[1].kind, inkwell_core::SheetKind::FreeCanvas);
        assert_eq!(sheets[1].template.as_deref(), Some("dot"));
        assert_eq!(sheets[2].kind, inkwell_core::SheetKind::FreeCanvas);
        assert_eq!(sheets[2].template.as_deref(), Some("grid"));
    }

    #[test]
    fn add_canvas_page_rejects_index_before_pdf_pages() {
        let state = AppState::default();
        let doc = inkwell_core::doc::Document::for_pdf(2);
        *state.doc.lock().unwrap() = Some(doc);

        let err = add_canvas_page_inner(Some(1), 1, &state).unwrap_err();
        assert!(err.contains("after bounded PDF pages"));
    }

    #[test]
    fn rotating_a_missing_page_is_an_error_not_a_silent_no_op() {
        let _guard = pdfium_test_guard();
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        );
        let bytes = std::fs::read(fixture).expect("multi-page fixture");
        let pdfium = inkwell_pdf::init_pdfium().expect("PDFium must be available");
        let res = pdf_rotate_page(&pdfium, &bytes, 9999, true);
        assert!(res.is_err(), "rotating an out-of-range page must fail");
    }

    #[test]
    fn deleting_a_page_preserves_outlines_and_acroforms() {
        let _guard = pdfium_test_guard();
        let pdfium = inkwell_pdf::init_pdfium().expect("PDFium must be available");

        let attention_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/arxiv_attention.pdf"
        );
        let attention_bytes = std::fs::read(attention_path).expect("arxiv_attention fixture");
        let before_doc = pdfium.load_pdf_from_byte_slice(&attention_bytes, None).unwrap();
        let before_outline = inkwell_pdf::extract_outline(&before_doc);
        let before_pages = before_doc.pages().len();
        assert!(!before_outline.is_empty());
        assert!(before_pages > 2);
        drop(before_doc);

        let after_bytes = pdf_delete_page(&pdfium, &attention_bytes, (before_pages - 1) as usize)
            .expect("delete last page");
        let after_doc = pdfium.load_pdf_from_byte_slice(&after_bytes, None).unwrap();
        assert_eq!(after_doc.pages().len(), before_pages - 1);
        let after_outline = inkwell_pdf::extract_outline(&after_doc);
        assert_eq!(
            after_outline.len(),
            before_outline.len(),
            "deleting a page must preserve document /Outlines"
        );
        drop(after_doc);

        let w9_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/irs_w9.pdf"
        );
        let w9_bytes = std::fs::read(w9_path).expect("irs_w9 fixture");
        let w9_before = PdfFile::open(w9_bytes.clone()).unwrap().form_fields();
        assert!(!w9_before.fields.is_empty());
        let w9_after_bytes = pdf_delete_page(&pdfium, &w9_bytes, 5).expect("delete trailing instruction page");
        let w9_after = PdfFile::open(w9_after_bytes).unwrap().form_fields();
        assert_eq!(w9_after.fields.len(), w9_before.fields.len());
    }
}
