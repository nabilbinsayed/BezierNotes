//! Page structure: insert, delete, duplicate, rotate and reorder.

use super::*;
use inkwell_pdf::Pdfium;

/// Sheets backed by PDF pages. Canvas sheets (Plan 097) always come after
/// them, so PDF page operations stay within `0..pdf_sheets`.
fn pdf_sheet_count(sess: &DocSession) -> usize {
    lock_or_recover(&sess.doc, "doc").as_ref().map_or(0, |d| {
        d.sheets.iter().filter(|s| s.kind != inkwell_core::SheetKind::FreeCanvas).count()
    })
}

pub(crate) fn validate_dimensions(w: f64, h: f64) -> Result<(), String> {
    if !w.is_finite() || !h.is_finite() || w < 72.0 || h < 72.0 || w > 14400.0 || h > 14400.0 {
        return Err(format!("Invalid page dimensions: {w} x {h} pt (must be between 72 and 14400)"));
    }
    Ok(())
}

fn refuse_canvas(sess: &DocSession, index: usize, what: &str) -> Result<(), String> {
    if index >= pdf_sheet_count(sess) {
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

type NativePageOpPair<T> = (Arc<Vec<u8>>, Arc<Vec<u8>>, T);
type NativePageOpOutcome<T> = Result<Option<NativePageOpPair<T>>, String>;

fn try_native_page_op<T>(
    orig_opt: Option<crate::state::SharedPdfSlice>,
    pdf_opt: Option<Arc<Vec<u8>>>,
    pdfium_mutex: &std::sync::Mutex<Option<Pdfium>>,
    native_op: impl Fn(&mut PdfFile) -> inkwell_core::pdfobj::Result<T>,
    pdfium_op: impl Fn(&Pdfium, &[u8]) -> Result<(Vec<u8>, T), String>,
) -> NativePageOpOutcome<T> {
    let Some(pdf_arc) = pdf_opt else {
        return Ok(None);
    };
    let orig_slice = orig_opt.unwrap_or_else(|| crate::state::SharedPdfSlice::full(pdf_arc.clone()));

    let native_attempt = (|| -> inkwell_core::pdfobj::Result<NativePageOpPair<T>> {
        let mut orig_pf = PdfFile::open(orig_slice.as_slice().to_vec())?;
        let meta = native_op(&mut orig_pf)?;
        let new_orig = Arc::new(orig_pf.finish());
        let new_pdf = if orig_slice.as_slice() == pdf_arc.as_slice() {
            new_orig.clone()
        } else {
            let mut render_pf = PdfFile::open(pdf_arc.as_slice().to_vec())?;
            let _ = native_op(&mut render_pf)?;
            Arc::new(render_pf.finish())
        };
        Ok((new_pdf, new_orig, meta))
    })();

    match native_attempt {
        Ok(res) => Ok(Some(res)),
        Err(e) => {
            eprintln!("[inkwell] Native incremental page op unavailable ({e}); falling back to PDFium");
            let pdfium_guard = lock_or_recover(pdfium_mutex, "pdfium");
            let pdfium = pdfium_guard
                .as_ref()
                .ok_or_else(|| "PDFium is unavailable, so pages can't be changed.".to_string())?;
            let (new_pdf, meta) = pdfium_op(pdfium, &pdf_arc)?;
            let shared = Arc::new(new_pdf);
            Ok(Some((shared.clone(), shared, meta)))
        }
    }
}

fn commit_page_op_bytes(sess: &DocSession, new_pdf: Arc<Vec<u8>>, new_orig: Arc<Vec<u8>>) {
    let prev_ptr = if Arc::ptr_eq(&new_pdf, &new_orig) {
        let len = new_pdf.len();
        sess.set_pdf_bytes_shared_base(new_pdf, len)
    } else {
        let old = {
            let mut g = lock_or_recover(&sess.pdf_bytes, "pdf_bytes");
            let prev = g.take().map(|b| b.as_ptr() as usize);
            *g = Some(new_pdf);
            prev
        };
        *lock_or_recover(&sess.original_pdf_bytes, "original_pdf_bytes") = Some(new_orig);
        sess.original_base_len.store(0, std::sync::atomic::Ordering::Release);
        old
    };
    if let Some(ptr) = prev_ptr {
        super::render::evict_cached_doc(ptr);
    }
}

pub(super) fn replay_insert_blank_page(
    pdfium_mutex: &std::sync::Mutex<Option<Pdfium>>,
    bytes: &[u8],
    index: usize,
    width_pt: f64,
    height_pt: f64,
) -> Result<Vec<u8>, String> {
    if let Ok(mut pf) = PdfFile::open(bytes.to_vec()) {
        if pf.insert_blank_page(index, width_pt, height_pt).is_ok() {
            return Ok(pf.finish());
        }
    }
    let pdfium_guard = lock_or_recover(pdfium_mutex, "pdfium");
    let pdfium = pdfium_guard
        .as_ref()
        .ok_or_else(|| "Crash recovery stopped at PageInserted: PDFium is unavailable.".to_string())?;
    pdf_insert_blank_page(pdfium, bytes, index, width_pt, height_pt)
}

pub(super) fn replay_delete_page(
    pdfium_mutex: &std::sync::Mutex<Option<Pdfium>>,
    bytes: &[u8],
    index: usize,
) -> Result<Vec<u8>, String> {
    if let Ok(mut pf) = PdfFile::open(bytes.to_vec()) {
        if pf.delete_page(index).is_ok() {
            return Ok(pf.finish());
        }
    }
    let pdfium_guard = lock_or_recover(pdfium_mutex, "pdfium");
    let pdfium = pdfium_guard
        .as_ref()
        .ok_or_else(|| "Crash recovery stopped at PageDeleted: PDFium is unavailable.".to_string())?;
    pdf_delete_page(pdfium, bytes, index)
}

pub(super) fn replay_duplicate_page(
    pdfium_mutex: &std::sync::Mutex<Option<Pdfium>>,
    bytes: &[u8],
    index: usize,
) -> Result<(Vec<u8>, f64, f64), String> {
    if let Ok(mut pf) = PdfFile::open(bytes.to_vec()) {
        if let Ok((w, h)) = pf.duplicate_page(index) {
            return Ok((pf.finish(), w, h));
        }
    }
    let pdfium_guard = lock_or_recover(pdfium_mutex, "pdfium");
    let pdfium = pdfium_guard
        .as_ref()
        .ok_or_else(|| "Crash recovery stopped at PageDuplicated: PDFium is unavailable.".to_string())?;
    pdf_duplicate_page(pdfium, bytes, index)
}

pub(super) fn replay_reorder_page(
    pdfium_mutex: &std::sync::Mutex<Option<Pdfium>>,
    bytes: &[u8],
    from_index: usize,
    to_index: usize,
) -> Result<Vec<u8>, String> {
    if let Ok(mut pf) = PdfFile::open(bytes.to_vec()) {
        if pf.reorder_pages(from_index, to_index).is_ok() {
            return Ok(pf.finish());
        }
    }
    let pdfium_guard = lock_or_recover(pdfium_mutex, "pdfium");
    let pdfium = pdfium_guard
        .as_ref()
        .ok_or_else(|| "Crash recovery stopped at PageReordered: PDFium is unavailable.".to_string())?;
    pdf_reorder_page(pdfium, bytes, from_index, to_index)
}

pub(super) fn replay_rotate_page(
    pdfium_mutex: &std::sync::Mutex<Option<Pdfium>>,
    bytes: &[u8],
    index: usize,
    clockwise: bool,
) -> Result<(Vec<u8>, f64, f64), String> {
    if let Ok(mut pf) = PdfFile::open(bytes.to_vec()) {
        if let Ok((orig_w, orig_h)) = pf.rotate_page(index, clockwise) {
            return Ok((pf.finish(), orig_w, orig_h));
        }
    }
    let pdfium_guard = lock_or_recover(pdfium_mutex, "pdfium");
    let pdfium = pdfium_guard
        .as_ref()
        .ok_or_else(|| "Crash recovery stopped at PageRotated: PDFium is unavailable.".to_string())?;
    pdf_rotate_page(pdfium, bytes, index, clockwise)
}

/// Append or insert an infinite canvas page (Plan 097 / Wave 0). Its content
/// is tiled into ordinary pages when the document is saved.
pub(crate) fn add_canvas_page_inner(
    index: Option<usize>,
    seq: u64,
    state: &AppState,
    sess: &DocSession,
) -> Result<PageInfo, String> {
    let _save_guard = sess.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(sess)?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let (info, target, appended) = {
        let mut g = lock_or_recover(&sess.doc, "doc");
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
    journal(sess, &state.journal_alarm, entry, seq);
    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(info)
}

#[tauri::command]
pub async fn add_canvas_page(
    index: Option<usize>,
    seq: Option<u64>,
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<PageInfo, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    let seq = journal_seq(&sess, seq);
    add_canvas_page_inner(index, seq, state.inner(), &sess)
}

fn insert_blank_page_blocking(
    state: &AppState,
    sess: &DocSession,
    index: usize,
    width_pt: f64,
    height_pt: f64,
    template: Option<String>,
    seq: u64,
) -> Result<PageInfo, String> {
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = lock_or_recover(&sess.save_lock, "save_lock");
    if index > pdf_sheet_count(sess) {
        return Err("New pages go before the canvas pages; canvas pages always come last.".to_string());
    }
    refuse_if_ink_locked(sess)?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    validate_dimensions(width_pt, height_pt)?;

    // 1. Run fallible incremental native / PDFium operation first
    let orig_bytes_opt = sess.original_pdf_slice();
    let pdf_bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();
    let maybe_new_bytes = try_native_page_op(
        orig_bytes_opt,
        pdf_bytes_opt,
        &state.pdfium,
        |pf| pf.insert_blank_page(index, width_pt, height_pt),
        |pdfium, bytes| pdf_insert_blank_page(pdfium, bytes, index, width_pt, height_pt).map(|b| (b, ())),
    )?;

    // 2. Only mutate doc state after page operation succeeds
    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    doc.insert_sheet(index);
    let cleaned_tpl = template
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s != "blank");
    if let Some(sheet) = doc.sheets.get_mut(index) {
        sheet.template = cleaned_tpl.clone();
    }

    if let Some((new_pdf, new_orig, ())) = maybe_new_bytes {
        commit_page_op_bytes(sess, new_pdf, new_orig);
    }

    sess.clear_page_caches();
    if let Ok(mut dims) = sess.page_dimensions.lock() {
        dims.clear();
    }

    journal(sess, &state.journal_alarm, WalEntry::PageInserted {
        index,
        width_pt,
        height_pt,
    }, seq);

    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);

    Ok(PageInfo {
        page_index: index,
        width_pt,
        height_pt,
        template: cleaned_tpl,
        canvas: false,
        blank: true,
    })
}

#[tauri::command]
pub async fn insert_blank_page(
    index: usize,
    width_pt: f64,
    height_pt: f64,
    template: Option<String>,
    seq: Option<u64>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<PageInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let seq = journal_seq(&sess, seq);
        insert_blank_page_blocking(state.inner(), &sess, index, width_pt, height_pt, template, seq)
    })
    .await
    .map_err(|e| format!("Insert page task failed: {e}"))?
}

fn delete_page_blocking(
    state: &AppState,
    sess: &DocSession,
    index: usize,
    seq: u64,
) -> Result<bool, String> {
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = lock_or_recover(&sess.save_lock, "save_lock");
    refuse_if_ink_locked(sess)?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    {
        let mut doc_guard = lock_or_recover(&sess.doc, "doc");
        let doc = doc_guard.as_mut().ok_or("No document open")?;
        if doc.sheets.len() <= 1 || index >= doc.sheets.len() {
            return Err(format!("Cannot delete page {index} (page out of bounds or only remaining page)"));
        }
        // A canvas page has no PDF page behind it: drop the sheet only.
        if doc.sheets[index].kind == inkwell_core::SheetKind::FreeCanvas {
            doc.sheets.remove(index);
            drop(doc_guard);
            journal(sess, &state.journal_alarm, WalEntry::CanvasRemoved { index }, seq);
            sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
            return Ok(true);
        }
    }

    let orig_bytes_opt = sess.original_pdf_slice();
    let pdf_bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();
    let maybe_new_bytes = try_native_page_op(
        orig_bytes_opt,
        pdf_bytes_opt,
        &state.pdfium,
        |pf| pf.delete_page(index),
        |pdfium, bytes| pdf_delete_page(pdfium, bytes, index).map(|b| (b, ())),
    )?;

    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    if !doc.delete_sheet(index) {
        return Err(format!("Cannot delete page {index} (page out of bounds or only remaining page)"));
    }

    if let Some((new_pdf, new_orig, ())) = maybe_new_bytes {
        commit_page_op_bytes(sess, new_pdf, new_orig);
    }

    sess.clear_page_caches();
    if let Ok(mut dims) = sess.page_dimensions.lock() {
        dims.clear();
    }

    journal(sess, &state.journal_alarm, WalEntry::PageDeleted { index }, seq);

    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(true)
}

#[tauri::command]
pub async fn delete_page(
    index: usize,
    seq: Option<u64>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let seq = journal_seq(&sess, seq);
        delete_page_blocking(state.inner(), &sess, index, seq)
    })
    .await
    .map_err(|e| format!("Delete page task failed: {e}"))?
}

#[derive(Debug, Clone, Serialize)]
pub struct DuplicatePageResult {
    #[serde(flatten)]
    pub page: PageInfo,
    pub id_map: inkwell_core::doc::DuplicateIdMap,
}

fn duplicate_page_blocking(
    state: &AppState,
    sess: &DocSession,
    index: usize,
    seq: u64,
) -> Result<DuplicatePageResult, String> {
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = lock_or_recover(&sess.save_lock, "save_lock");
    refuse_canvas(sess, index, "duplicated")?;
    refuse_if_ink_locked(sess)?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let target_idx = index + 1;
    {
        let doc_guard = lock_or_recover(&sess.doc, "doc");
        let doc = doc_guard.as_ref().ok_or("No document open")?;
        if index >= doc.sheets.len() {
            return Err(format!("Page index {index} out of bounds"));
        }
    }

    let mut out_w = 595.0;
    let mut out_h = 842.0;

    let orig_bytes_opt = sess.original_pdf_slice();
    let pdf_bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();
    let maybe_new_bytes = try_native_page_op(
        orig_bytes_opt,
        pdf_bytes_opt,
        &state.pdfium,
        |pf| pf.duplicate_page(index),
        |pdfium, bytes| {
            let (b, w, h) = pdf_duplicate_page(pdfium, bytes, index)?;
            Ok((b, (w, h)))
        },
    )?;

    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    let (_inserted_idx, id_map) = doc
        .duplicate_sheet_with_map(index)
        .ok_or_else(|| format!("Page index {index} out of bounds"))?;

    let cloned_strokes: Vec<_> = doc.sheets.get(target_idx).map(|s| s.strokes().cloned().collect()).unwrap_or_default();
    let cloned_images: Vec<_> = doc.sheets.get(target_idx).map(|s| s.images.clone()).unwrap_or_default();
    let cloned_texts: Vec<_> = doc.sheets.get(target_idx).map(|s| s.text_objects.clone()).unwrap_or_default();
    let cloned_shapes: Vec<_> = doc.sheets.get(target_idx).map(|s| s.shapes.clone()).unwrap_or_default();
    let cloned_template = doc.sheets.get(target_idx).and_then(|s| s.template.clone());
    drop(doc_guard);

    if let Some((new_pdf, new_orig, (w, h))) = maybe_new_bytes {
        out_w = w;
        out_h = h;
        commit_page_op_bytes(sess, new_pdf, new_orig);
    }

    sess.clear_page_caches();
    if let Ok(mut dims) = sess.page_dimensions.lock() {
        dims.clear();
    }

    journal(sess, &state.journal_alarm, WalEntry::PageDuplicated { index }, seq);
    for stroke in cloned_strokes {
        journal(sess, &state.journal_alarm, WalEntry::Added { sheet: target_idx, stroke }, seq);
    }
    for img in cloned_images {
        journal(sess, &state.journal_alarm, WalEntry::ImageAdded {
            sheet: target_idx,
            id: img.id,
            x: img.x,
            y: img.y,
            width: img.width,
            height: img.height,
            data_url: img.data_url,
            layer: img.layer,
            above_ink: img.above_ink,
            z_order: img.z_order,
            latex: img.latex,
            latex_color: img.latex_color,
            vector_ap: img.vector_ap,
        }, seq);
    }
    for txt in cloned_texts {
        journal(sess, &state.journal_alarm, WalEntry::TextUpsert {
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
    for shape in cloned_shapes {
        journal(sess, &state.journal_alarm, WalEntry::ShapeUpsert { shape }, seq);
    }

    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(DuplicatePageResult {
        page: PageInfo {
            page_index: target_idx,
            width_pt: out_w,
            height_pt: out_h,
            template: cloned_template,
            canvas: false,
            blank: false,
        },
        id_map,
    })
}

#[tauri::command]
pub async fn duplicate_page(
    index: usize,
    seq: Option<u64>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<DuplicatePageResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let seq = journal_seq(&sess, seq);
        duplicate_page_blocking(state.inner(), &sess, index, seq)
    })
    .await
    .map_err(|e| format!("Duplicate page task failed: {e}"))?
}

fn rotate_page_blocking(
    state: &AppState,
    sess: &DocSession,
    index: usize,
    clockwise: bool,
    seq: u64,
) -> Result<PageInfo, String> {
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = lock_or_recover(&sess.save_lock, "save_lock");
    refuse_canvas(sess, index, "rotated")?;
    refuse_if_ink_locked(sess)?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let orig_bytes_opt = sess.original_pdf_slice();
    let pdf_bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();
    let mut orig_w = 595.0;
    let mut orig_h = 842.0;

    let maybe_new_bytes = try_native_page_op(
        orig_bytes_opt,
        pdf_bytes_opt,
        &state.pdfium,
        |pf| pf.rotate_page(index, clockwise),
        |pdfium, bytes| {
            let (b, w, h) = pdf_rotate_page(pdfium, bytes, index, clockwise)?;
            Ok((b, (w, h)))
        },
    )?;

    if let Some((new_pdf, new_orig, (w, h))) = maybe_new_bytes {
        orig_w = w;
        orig_h = h;
        commit_page_op_bytes(sess, new_pdf, new_orig);
    }

    let out_w = orig_h;
    let out_h = orig_w;

    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let rot_template = if let Some(doc) = doc_guard.as_mut() {
        if let Some(sheet) = doc.sheets.get_mut(index) {
            sheet.rotate_contents(orig_w, orig_h, clockwise);
            sheet.template.clone()
        } else {
            None
        }
    } else {
        None
    };
    drop(doc_guard);

    sess.clear_page_caches();
    if let Ok(mut dims) = sess.page_dimensions.lock() {
        dims.clear();
    }

    journal(sess, &state.journal_alarm, WalEntry::PageRotated { index, clockwise }, seq);

    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);

    Ok(PageInfo {
        page_index: index,
        width_pt: out_w,
        height_pt: out_h,
        template: rot_template,
        canvas: false,
        blank: false,
    })
}

#[tauri::command]
pub async fn rotate_page(
    index: usize,
    clockwise: bool,
    seq: Option<u64>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<PageInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let seq = journal_seq(&sess, seq);
        rotate_page_blocking(state.inner(), &sess, index, clockwise, seq)
    })
    .await
    .map_err(|e| format!("Rotate page task failed: {e}"))?
}

pub(crate) fn replay_expand_page_margin(
    pdf_bytes: &[u8],
    index: usize,
    left_pt: f64,
    right_pt: f64,
) -> Result<(Vec<u8>, f64, f64), String> {
    let mut pf = inkwell_core::pdf::PdfFile::open(pdf_bytes.to_vec())
        .map_err(|e| format!("Could not open PDF for margin expansion: {e}"))?;
    let (new_w, new_h) = pf
        .expand_page_margin(index, left_pt, right_pt)
        .map_err(|e| format!("Could not expand page margin: {e}"))?;
    let out = pf.finish();
    Ok((out, new_w, new_h))
}

fn expand_page_margin_blocking(
    state: &AppState,
    sess: &DocSession,
    index: usize,
    left_pt: f64,
    right_pt: f64,
    seq: u64,
) -> Result<PageInfo, String> {
    let _save_guard = lock_or_recover(&sess.save_lock, "save_lock");
    refuse_canvas(sess, index, "margin-expanded")?;
    refuse_if_ink_locked(sess)?;
    sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let orig_bytes_opt = sess.original_pdf_slice();
    let pdf_bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();

    let maybe_new_bytes = try_native_page_op(
        orig_bytes_opt,
        pdf_bytes_opt,
        &state.pdfium,
        |pf| pf.expand_page_margin(index, left_pt, right_pt),
        |_pdfium, bytes| {
            let (out, w, h) = replay_expand_page_margin(bytes, index, left_pt, right_pt)?;
            Ok((out, (w, h)))
        },
    )?;

    let (out_w, out_h) = if let Some((new_pdf, new_orig, (w, h))) = maybe_new_bytes {
        commit_page_op_bytes(sess, new_pdf, new_orig);
        (w, h)
    } else {
        (595.0 + left_pt + right_pt, 842.0)
    };

    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let tpl = if let Some(doc) = doc_guard.as_mut() {
        if let Some(sheet) = doc.sheets.get_mut(index) {
            if left_pt > 0.0 {
                sheet.shift_contents_x(left_pt);
            }
            sheet.template.clone()
        } else {
            None
        }
    } else {
        None
    };
    drop(doc_guard);

    sess.clear_page_caches();
    if let Ok(mut dims) = sess.page_dimensions.lock() {
        dims.clear();
    }

    journal(
        sess,
        &state.journal_alarm,
        WalEntry::PageMarginExpanded { index, left_pt, right_pt },
        seq,
    );
    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);

    Ok(PageInfo {
        page_index: index,
        width_pt: out_w,
        height_pt: out_h,
        template: tpl,
        canvas: false,
        blank: false,
    })
}

#[tauri::command]
pub async fn expand_page_margin(
    index: usize,
    left_pt: f64,
    right_pt: f64,
    seq: Option<u64>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<PageInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let seq = journal_seq(&sess, seq);
        expand_page_margin_blocking(state.inner(), &sess, index, left_pt, right_pt, seq)
    })
    .await
    .map_err(|e| format!("Expand page margin task failed: {e}"))?
}

fn reorder_page_blocking(
    state: &AppState,
    sess: &DocSession,
    from_index: usize,
    to_index: usize,
    seq: u64,
) -> Result<bool, String> {
    // Page edits rewrite the base bytes; never interleave with a save's
    // snapshot -> write -> publish (Plan 090).
    let _save_guard = lock_or_recover(&sess.save_lock, "save_lock");
    refuse_canvas(sess, from_index.max(to_index), "moved")?;
    refuse_if_ink_locked(sess)?;
    // A save requested before this edit carries a payload for the old page
    // layout. Bump the generation so it skips its write (Plan 100).
    sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    if from_index == to_index {
        return Ok(true);
    }
    {
        let doc_guard = lock_or_recover(&sess.doc, "doc");
        let doc = doc_guard.as_ref().ok_or("No document open")?;
        if from_index >= doc.sheets.len() || to_index >= doc.sheets.len() {
            return Err("Page indices out of bounds".to_string());
        }
    }

    let orig_bytes_opt = sess.original_pdf_slice();
    let pdf_bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();
    let maybe_new_bytes = try_native_page_op(
        orig_bytes_opt,
        pdf_bytes_opt,
        &state.pdfium,
        |pf| pf.reorder_pages(from_index, to_index),
        |pdfium, bytes| pdf_reorder_page(pdfium, bytes, from_index, to_index).map(|b| (b, ())),
    )?;

    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    if !doc.reorder_sheet(from_index, to_index) {
        return Err("Page indices out of bounds".to_string());
    }

    if let Some((new_pdf, new_orig, ())) = maybe_new_bytes {
        commit_page_op_bytes(sess, new_pdf, new_orig);
    }

    sess.clear_page_caches();
    if let Ok(mut dims) = sess.page_dimensions.lock() {
        dims.clear();
    }

    journal(sess, &state.journal_alarm, WalEntry::PageReordered { from_index, to_index }, seq);

    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(true)
}

#[tauri::command]
pub async fn reorder_page(
    from_index: usize,
    to_index: usize,
    seq: Option<u64>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let seq = journal_seq(&sess, seq);
        reorder_page_blocking(state.inner(), &sess, from_index, to_index, seq)
    })
    .await
    .map_err(|e| format!("Reorder page task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_canvas_page_inserts_at_requested_index_after_pdf_pages() {
        let state = AppState::default();
        let sess = state.active_session();
        let mut doc = inkwell_core::doc::Document::for_pdf(1);
        let mut s2 = inkwell_core::doc::Sheet::canvas();
        s2.template = Some("grid".to_string());
        doc.sheets.push(s2);
        *sess.doc.lock().unwrap() = Some(doc);

        let info = add_canvas_page_inner(Some(1), 1, &state, &sess).unwrap();
        assert_eq!(info.page_index, 1);
        assert!(info.canvas);

        let g = sess.doc.lock().unwrap();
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
        let sess = state.active_session();
        let doc = inkwell_core::doc::Document::for_pdf(2);
        *sess.doc.lock().unwrap() = Some(doc);

        let err = add_canvas_page_inner(Some(1), 1, &state, &sess).unwrap_err();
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

    #[test]
    fn validate_dimensions_enforces_pdf_bounds() {
        for &(w, h) in &[
            (f64::NAN, 500.0),
            (500.0, f64::INFINITY),
            (-100.0, 500.0),
            (0.0, 0.0),
            (71.9999, 500.0),
            (500.0, 14400.001),
            (1e308, 1e308),
        ] {
            assert!(validate_dimensions(w, h).is_err(), "({w}, {h}) must be rejected");
        }
        for &(w, h) in &[(72.0, 72.0), (595.28, 841.89), (612.0, 792.0), (14400.0, 14400.0)] {
            assert!(validate_dimensions(w, h).is_ok(), "({w}, {h}) must be accepted");
        }
    }

    #[test]
    fn native_page_ops_preserve_original_pdf_prefix_in_app_state() {
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        );
        let orig = std::fs::read(fixture).expect("multi-page fixture");
        let pf = PdfFile::open(orig.clone()).expect("open fixture");
        let start_pages = pf.page_count();
        drop(pf);

        let state = AppState::default();
        let sess = state.active_session();
        *sess.doc.lock().unwrap() = Some(inkwell_core::doc::Document::for_pdf(start_pages));
        *sess.original_pdf_bytes.lock().unwrap() = Some(Arc::new(orig.clone()));
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(orig.clone()));

        insert_blank_page_blocking(&state, &sess, 1, 595.0, 842.0, None, 1).expect("native insert");
        let after_insert = sess.original_pdf_slice().expect("original slice after insert");
        assert!(after_insert.starts_with(&orig), "insert must preserve original PDF bytes as prefix");

        rotate_page_blocking(&state, &sess, 0, true, 2).expect("native rotate");
        let after_rotate = sess.original_pdf_slice().expect("original slice after rotate");
        assert!(after_rotate.starts_with(after_insert.as_slice()), "rotate must append incrementally");

        let reopened = PdfFile::open(after_rotate.as_slice().to_vec()).expect("reopen");
        assert_eq!(reopened.page_count(), start_pages + 1);
    }

    #[test]
    fn duplicate_page_journals_shapes_and_rotate_rotates_shapes() {
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        );
        let orig = std::fs::read(fixture).expect("read fixture");
        let pf = PdfFile::open(orig.clone()).expect("open fixture");
        let start_pages = pf.page_count();
        drop(pf);

        let dir = tempfile::tempdir().expect("tempdir");
        let state = AppState::default();
        let sess = state.active_session();
        let mut doc = inkwell_core::doc::Document::for_pdf(start_pages);
        doc.upsert_shape(0, inkwell_core::shape::ShapeObject {
            id: "shp_rot_1".into(),
            sheet: 0,
            layer: 0,
            z_order: None,
            kind: inkwell_core::shape::ShapeKind::Rect,
            points: vec![[100.0, 200.0], [180.0, 260.0]],
            stroke_rgb: [0.0, 0.0, 0.0],
            stroke_width: 2.0,
            fill_rgb: None,
            opacity: 1.0,
            dash: None,
            corner_radius: 0.0,
            arrow_start: false,
            arrow_end: false,
        });
        *sess.doc.lock().unwrap() = Some(doc);
        *sess.original_pdf_bytes.lock().unwrap() = Some(Arc::new(orig.clone()));
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(orig));
        let wal_path = dir.path().join("wal.log");
        let wal = inkwell_core::wal::Wal::open(&wal_path).expect("wal");
        *sess.wal.lock().unwrap() = Some(crate::commands::init_wal_worker(wal, state.journal_alarm.clone()));

        duplicate_page_blocking(&state, &sess, 0, 1).expect("duplicate");
        sess.close_wal_and_wait(std::time::Duration::from_secs(2));
        let entries = inkwell_core::wal::Wal::replay(&wal_path).expect("replay");
        assert!(
            entries.iter().any(|e| matches!(e, inkwell_core::wal::WalEntry::ShapeUpsert { shape } if shape.sheet == 1)),
            "duplicated page must journal ShapeUpsert"
        );

        let info_cw = rotate_page_blocking(&state, &sess, 0, true, 2).expect("rotate cw");
        let guard = sess.doc.lock().unwrap();
        let d = guard.as_ref().unwrap();
        let sh = &d.sheets[0].shapes[0];
        // Orig lecture.pdf height is `info_cw.width_pt` after 90° rotation
        let orig_h = info_cw.width_pt;
        assert!((sh.points[0][0] - (orig_h - 200.0)).abs() < 1e-6);
        assert!((sh.points[0][1] - 100.0).abs() < 1e-6);
    }

    #[test]
    fn expand_page_margin_right_and_left_are_incremental_and_shift_left_contents() {
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        );
        let orig = std::fs::read(fixture).expect("read fixture");
        let pf = inkwell_core::pdf::PdfFile::open(orig.clone()).expect("open");
        let (orig_w, orig_h) = pf.page_size_displayed_at(0).expect("dims");
        let start_pages = pf.page_count();
        drop(pf);

        let state = AppState::default();
        let sess = state.active_session();
        let mut doc = inkwell_core::doc::Document::for_pdf(start_pages);
        doc.upsert_shape(0, inkwell_core::shape::ShapeObject {
            id: "shp_margin_1".into(),
            sheet: 0,
            layer: 0,
            z_order: None,
            kind: inkwell_core::shape::ShapeKind::Rect,
            points: vec![[50.0, 60.0], [100.0, 90.0]],
            stroke_rgb: [0.0, 0.0, 0.0],
            stroke_width: 2.0,
            fill_rgb: None,
            opacity: 1.0,
            dash: None,
            corner_radius: 0.0,
            arrow_start: false,
            arrow_end: false,
        });
        *sess.doc.lock().unwrap() = Some(doc);
        *sess.original_pdf_bytes.lock().unwrap() = Some(Arc::new(orig.clone()));
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(orig.clone()));

        let info_r = expand_page_margin_blocking(&state, &sess, 0, 0.0, 200.0, 1).expect("expand right");
        assert!((info_r.width_pt - (orig_w + 200.0)).abs() < 0.5);
        assert!((info_r.height_pt - orig_h).abs() < 0.5);
        // Right expansion does NOT shift existing coordinates
        assert!((sess.doc.lock().unwrap().as_ref().unwrap().sheets[0].shapes[0].points[0][0] - 50.0).abs() < 1e-6);

        let info_l = expand_page_margin_blocking(&state, &sess, 0, 150.0, 0.0, 2).expect("expand left");
        assert!((info_l.width_pt - (orig_w + 350.0)).abs() < 0.5);
        // Left expansion shifts existing coordinates by +150pt
        assert!((sess.doc.lock().unwrap().as_ref().unwrap().sheets[0].shapes[0].points[0][0] - 200.0).abs() < 1e-6);
        // Append-only incremental guarantee: original PDF prefix preserved verbatim
        let final_bytes = sess.pdf_bytes.lock().unwrap().clone().unwrap();
        assert!(final_bytes.starts_with(&orig));
    }
}
