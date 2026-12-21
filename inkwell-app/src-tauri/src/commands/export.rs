//! Exporting copies: page ranges, flattening, and the export dialogs. Never mutates the live session.

use super::*;

/// Re-order/renumber a document's sheets for a page-subset export so that each
/// selected PDF-backed sheet maps to its freshly imported page while selected
/// infinite canvas sheets remain `FreeCanvas` and materialise as tiles.
fn remap_document_to_pages(document: &Document, pages: &[u32]) -> Document {
    let old_sheets = document.sheets.clone();
    let mut remapped = document.clone();
    let mut next_pdf_idx = 0usize;
    remapped.sheets = pages
        .iter()
        .filter_map(|old_index| {
            let mut sheet = old_sheets.get(*old_index as usize)?.clone();
            if sheet.kind != inkwell_core::doc::SheetKind::FreeCanvas {
                sheet.kind = inkwell_core::doc::SheetKind::BoundedPage {
                    source_pdf_page: next_pdf_idx,
                };
                next_pdf_idx += 1;
            }
            Some(sheet)
        })
        .collect();
    remapped
}

/// Returns true if a canvas sheet will emit at least one tile on save.
fn canvas_sheet_has_content(sheet: &inkwell_core::doc::Sheet) -> bool {
    sheet.strokes().next().is_some()
        || sheet.images.iter().any(|img| {
            !img.id.starts_with("template_bg_") && !img.id.starts_with("img_template_bg_")
        })
        || !sheet.shapes.is_empty()
        || sheet.text_objects.iter().any(|t| !t.text.trim().is_empty())
}

/// Build a new PDF containing only `pages` (0-based, in the given order) by
/// importing bounded PDF pages through PDFium. Canvas sheets have no backing
/// PDF page and are materialised into tile pages by the writer afterwards.
fn build_page_subset_bytes(
    pdfium: &Pdfium,
    source_bytes: &[u8],
    pages: &[u32],
) -> Result<Vec<u8>, String> {
    let source = pdfium
        .load_pdf_from_byte_slice(source_bytes, None)
        .map_err(|e| format!("PDFium load error: {e:?}"))?;
    let page_count = source.pages().len();
    let mut spec_parts = Vec::new();
    for p in pages {
        if (*p as i32) < page_count {
            spec_parts.push((*p + 1).to_string());
        }
    }
    if spec_parts.is_empty() {
        return Err("No valid pages selected for export".to_string());
    }
    let mut dest = pdfium
        .create_new_pdf()
        .map_err(|e| format!("PDFium could not create the export document: {e:?}"))?;
    dest.pages_mut()
        .copy_pages_from_document(&source, &spec_parts.join(","), 0)
        .map_err(|e| format!("Failed to import selected pages into the export: {e:?}"))?;
    dest.save_to_bytes()
        .map_err(|e| format!("Failed to serialise the exported page subset: {e:?}"))
}

fn build_subset_export_base(
    pdfium: &Pdfium,
    source_bytes: &[u8],
    live_doc: &Document,
    pages: &[u32],
) -> Result<(Vec<u8>, Document), String> {
    let pdf_pages: Vec<u32> = pages
        .iter()
        .filter_map(|p| {
            let s = live_doc.sheets.get(*p as usize)?;
            match s.kind {
                inkwell_core::doc::SheetKind::BoundedPage { source_pdf_page } => Some(source_pdf_page as u32),
                inkwell_core::doc::SheetKind::FreeCanvas => None,
            }
        })
        .collect();
    let remapped = remap_document_to_pages(live_doc, pages);
    if !pdf_pages.is_empty() {
        let bytes = build_page_subset_bytes(pdfium, source_bytes, &pdf_pages)?;
        return Ok((bytes, remapped));
    }
    // Canvas-only subset: start from an empty PDF if tiles will be emitted, or
    // one blank A4 page if every selected canvas sheet is empty so readers open cleanly.
    let has_tiles = remapped
        .sheets
        .iter()
        .any(|s| s.kind == inkwell_core::doc::SheetKind::FreeCanvas && canvas_sheet_has_content(s));
    let mut dest = pdfium
        .create_new_pdf()
        .map_err(|e| format!("PDFium could not create the export document: {e:?}"))?;
    if !has_tiles {
        use pdfium_render::prelude::*;
        dest.pages_mut()
            .create_page_at_index(PdfPagePaperSize::a4(), 0)
            .map_err(|e| format!("Failed to create blank page for empty canvas export: {e:?}"))?;
    }
    let bytes = dest
        .save_to_bytes()
        .map_err(|e| format!("Failed to serialise the exported canvas subset: {e:?}"))?;
    Ok((bytes, remapped))
}

pub(super) type ExportPayload = (
    Option<Vec<FrontendImage>>,
    Option<Vec<FrontendStroke>>,
    Option<Vec<FrontendText>>,
    Option<Vec<inkwell_core::doc::Bookmark>>,
    Option<Vec<inkwell_core::shape::ShapeObject>>,
);

pub(super) fn validate_export_path(out_path_str: &str) -> Result<PathBuf, String> {
    let mut path = PathBuf::from(out_path_str.trim());
    refuse_parent_dir(&path, "the export path")?;
    let is_pdf = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if !is_pdf {
        if path.extension().is_none() {
            path.set_extension("pdf");
        } else {
            return Err("Invalid export path: destination file must have a .pdf extension".to_string());
        }
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(format!("Parent directory does not exist: {parent:?}"));
        }
    }
    Ok(path)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_export_pdf_bytes(
    state: &AppState,
    sess: &DocSession,
    payload: ExportPayload,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    selected_pages: Option<Vec<u32>>,
    flatten: bool,
    annot_style: Option<&str>,
    author_name: Option<&str>,
) -> Result<Vec<u8>, String> {
    refuse_if_ink_locked(sess)?;

    // Snapshot under short, non-nested locks so exporting never holds `doc` or
    // `original_pdf_bytes` across PDFium subset building or file writes, and
    // never mutates the live session `Document`.
    let mut export_doc = lock_or_recover(&sess.doc, "doc")
        .clone()
        .ok_or("No document open")?;
    let original_bytes = lock_or_recover(&sess.original_pdf_bytes, "original_pdf_bytes")
        .clone()
        .ok_or("No original PDF loaded")?;

    let (images, strokes, texts, bookmarks, shapes) = payload;
    apply_frontend_layers_to_doc(&mut export_doc, layers)?;
    apply_frontend_payload_to_doc(&mut export_doc, images, strokes, texts, bookmarks, shapes)?;
    apply_frontend_templates_to_doc(&mut export_doc, page_templates);

    // Resolve the requested page subset (0-based, deduplicated, order preserved).
    let mut subset: Option<Vec<u32>> = None;
    if let Some(pages) = selected_pages.as_ref() {
        if !pages.is_empty() {
            let total_pages = export_doc.sheets.len() as u32;
            let mut cleaned: Vec<u32> = Vec::new();
            for p in pages {
                if *p < total_pages && !cleaned.contains(p) {
                    cleaned.push(*p);
                }
            }
            if cleaned.is_empty() {
                return Err("No valid pages selected for export".to_string());
            }
            let is_identity = cleaned.len() == total_pages as usize
                && cleaned.iter().enumerate().all(|(i, p)| *p == i as u32);
            if !is_identity {
                subset = Some(cleaned);
            }
        }
    }

    // Base bytes + (for a subset) a remapped document. Drop the pdfium lock
    // before opening the writable base (which may also lock pdfium on repair).
    let (base_bytes, final_doc): (Vec<u8>, Document) = match subset {
        Some(pages) => {
            let (bytes, remapped) = {
                let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
                let pdfium = pdfium_guard
                    .as_ref()
                    .ok_or("PDFium is unavailable, so a custom page range cannot be exported")?;
                build_subset_export_base(pdfium, original_bytes.as_slice(), &export_doc, &pages)?
            };
            (bytes, remapped)
        }
        None => (original_bytes.as_slice().to_vec(), export_doc),
    };

    // An export is a new file, so a repaired base needs no backup.
    let (_repaired, mut pdf_file) = open_writable_base(state, &base_bytes)?;
    let replace_imported = sess.replace_imported_ink.load(std::sync::atomic::Ordering::Acquire);
    let has_own_sidecar = sess.has_own_sidecar.load(std::sync::atomic::Ordering::Acquire);
    pdf_file.set_replace_imported_ink(replace_imported);
    pdf_file.set_preserve_orphan_own_annots(!has_own_sidecar);
    configure_pdf_writer(&mut pdf_file, annot_style, author_name);

    if flatten {
        pdf_file
            .write_document_flattened(&final_doc, inkwell_core::pdf::DEFAULT_GROUP)
            .map_err(|e| format!("Failed to write flattened annotations: {e}"))?;
    } else {
        pdf_file
            .write_document(&final_doc, inkwell_core::pdf::DEFAULT_GROUP)
            .map_err(|e| format!("Failed to write document annotations: {e}"))?;
    }

    Ok(pdf_file.finish())
}

#[allow(clippy::too_many_arguments)]
fn export_blocking(
    state: &AppState,
    sess: &DocSession,
    path: PathBuf,
    payload: ExportPayload,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    selected_pages: Option<Vec<u32>>,
    flatten: bool,
    annot_style: Option<&str>,
    author_name: Option<&str>,
) -> Result<String, String> {
    let final_bytes = build_export_pdf_bytes(
        state,
        sess,
        payload,
        layers,
        page_templates,
        selected_pages,
        flatten,
        annot_style,
        author_name,
    )?;
    atomic_write(&path, &final_bytes)
        .map_err(|e| format!("Failed atomic export to {:?}: {e}", path))?;

    Ok(path.to_string_lossy().to_string())
}

/// Export the live document without mutating the editing session.
///
/// * `selected_pages` — optional 0-based page subset (order preserved).
/// * `flatten` — omit the editable InkWell sidecar / `/Inkw_*` markers so the
///   output is a plain, standards-compliant vector PDF.
///
/// The live `pdf_bytes`, `original_pdf_bytes`, document path, WAL and dirty
/// flag are deliberately left untouched: an export must never corrupt or
/// re-point the session that is currently open.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn export_pdf_custom(
    out_path_str: String,
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    selected_pages: Option<Vec<u32>>,
    flatten: Option<bool>,
    doc_id: Option<String>,
    annot_style: Option<String>,
    author_name: Option<String>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let path = validate_export_path(&out_path_str)?;
    let payload = (images, strokes, texts, bookmarks, shapes);
    let do_flatten = flatten.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        export_blocking(
            &state,
            &sess,
            path,
            payload,
            layers,
            page_templates,
            selected_pages,
            do_flatten,
            annot_style.as_deref(),
            author_name.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Export task failed: {e}"))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_pdf_custom_dialog(
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    selected_pages: Option<Vec<u32>>,
    flatten: Option<bool>,
    doc_id: Option<String>,
    annot_style: Option<String>,
    author_name: Option<String>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    let default_name = {
        let current = sess.pdf_path.lock().ok().and_then(|p| p.clone());
        let base = current
            .as_ref()
            .and_then(|p| p.file_stem())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "BezierNotes Export".to_string());
        if flatten.unwrap_or(false) {
            format!("{base} (flattened).pdf")
        } else {
            format!("{base} (export).pdf")
        }
    };

    let app = {
        use tauri::Manager;
        window.app_handle().clone()
    };

    let file_option = tauri::async_runtime::spawn_blocking(move || {
        window.dialog()
            .file()
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Some(path) = file_option {
        let path_buf = path.into_path().map_err(|e| e.to_string())?;
        let path_str = path_buf.to_string_lossy().to_string();
        export_pdf_custom(
            path_str,
            images,
            strokes,
            texts,
            bookmarks,
            shapes,
            layers,
            page_templates,
            selected_pages,
            flatten,
            doc_id,
            annot_style,
            author_name,
            app,
        )
        .await
    } else {
        Err("CANCELLED".to_string())
    }
}

/// Export the unannotated original base PDF bytes (Plan 106 F10) without
/// mutating the live editing session.
fn export_original_blocking(sess: &DocSession, path: PathBuf) -> Result<String, String> {
    let bytes = lock_or_recover(&sess.original_pdf_bytes, "original_pdf_bytes")
        .clone()
        .or_else(|| lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone())
        .ok_or("No PDF loaded")?;
    let base = inkwell_core::pdf::writable_base(bytes.as_slice());
    if base.is_empty() {
        return Err("Original PDF bytes are empty".to_string());
    }
    atomic_write(&path, base)
        .map_err(|e| format!("Failed atomic export of original PDF to {:?}: {e}", path))?;
    Ok(path.to_string_lossy().to_string())
}

pub(crate) async fn export_original_pdf(
    out_path_str: String,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let path = validate_export_path(&out_path_str)?;
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        export_original_blocking(&sess, path)
    })
    .await
    .map_err(|e| format!("Original PDF export task failed: {e}"))?
}

#[tauri::command]
pub async fn export_original_pdf_dialog(
    doc_id: Option<String>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    let default_name = {
        let current = lock_or_recover(&sess.pdf_path, "pdf_path").clone();
        let base = current
            .as_ref()
            .and_then(|p| p.file_stem())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "BezierNotes".to_string());
        format!("{base} (original).pdf")
    };
    let app = {
        use tauri::Manager;
        window.app_handle().clone()
    };
    let file_option = tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Some(path) = file_option {
        let path_buf = path.into_path().map_err(|e| e.to_string())?;
        let path_str = path_buf.to_string_lossy().to_string();
        export_original_pdf(path_str, doc_id, app).await
    } else {
        Err("CANCELLED".to_string())
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CompactPdfResult {
    pub path: String,
    pub before_bytes: usize,
    pub after_bytes: usize,
    pub used_qpdf: bool,
}

fn repack_base_with_qpdf(base: &[u8]) -> Option<Vec<u8>> {
    let scratch_dir = ensure_private_scratch_dir().ok()?;
    let in_tmp = create_private_temp_file(&scratch_dir, "compact-in", ".pdf", base).ok()?;
    let out_tmp = create_private_temp_path(&scratch_dir, "compact-out", ".pdf").ok()?;
    let qpdf_bin = super::save::resolve_qpdf_binary();
    let mut cmd = std::process::Command::new(&qpdf_bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let status = cmd
        .args(["--object-streams=generate", "--recompress-flate", "--compress-streams=y"])
        .arg(&in_tmp.0)
        .arg(&out_tmp.0)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    let result = match status {
        Ok(st) if st.success() || st.code() == Some(3) => std::fs::read(&out_tmp.0).ok(),
        _ => None,
    };
    drop(in_tmp);
    drop(out_tmp);
    result.filter(|b| !b.is_empty() && PdfFile::open(b.clone()).is_ok())
}

#[allow(clippy::too_many_arguments)]
fn compact_pdf_blocking(
    state: &AppState,
    sess: &DocSession,
    out_path: PathBuf,
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    annot_style: Option<&str>,
    author_name: Option<&str>,
) -> Result<CompactPdfResult, String> {
    let _save_guard = lock_or_recover(&sess.save_lock, "save_lock");
    refuse_if_ink_locked(sess)?;
    let (doc_snapshot, base_bytes, before_bytes) = {
        let mut doc = lock_or_recover(&sess.doc, "doc")
            .clone()
            .ok_or("No document open")?;
        apply_frontend_layers_to_doc(&mut doc, layers)?;
        apply_frontend_payload_to_doc(&mut doc, images, strokes, texts, bookmarks, shapes)?;
        apply_frontend_templates_to_doc(&mut doc, page_templates);
        let pdf_bytes = lock_or_recover(&sess.pdf_bytes, "pdf_bytes")
            .clone()
            .or_else(|| lock_or_recover(&sess.original_pdf_bytes, "original_pdf_bytes").clone())
            .ok_or("No PDF loaded")?;
        let before = pdf_bytes.len();
        let base = inkwell_core::pdf::writable_base(pdf_bytes.as_slice()).to_vec();
        (doc, base, before)
    };

    let repacked_qpdf = repack_base_with_qpdf(&base_bytes);
    let used_qpdf = repacked_qpdf.is_some();
    let (clean_base, final_doc) = if let Some(b) = repacked_qpdf {
        (b, doc_snapshot)
    } else {
        // Fallback without qpdf: repack pages cleanly through PDFium if available,
        // or use the clean writable base directly.
        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        if let Some(pdfium) = pdfium_guard.as_ref() {
            let n_pdf = PdfFile::open(base_bytes.clone()).map(|f| f.page_count()).unwrap_or(0);
            let all_pages: Vec<u32> = (0..n_pdf as u32).collect();
            if !all_pages.is_empty() {
                match build_subset_export_base(pdfium, &base_bytes, &doc_snapshot, &all_pages) {
                    Ok((b, remapped)) => (b, remapped),
                    Err(_) => (base_bytes, doc_snapshot),
                }
            } else {
                (base_bytes, doc_snapshot)
            }
        } else {
            (base_bytes, doc_snapshot)
        }
    };

    let mut writer = PdfFile::open(clean_base)
        .map_err(|e| format!("Failed preparing compacted PDF base: {e}"))?;
    configure_pdf_writer(&mut writer, annot_style, author_name);
    writer
        .write_document(&final_doc, inkwell_core::pdf::DEFAULT_GROUP)
        .map_err(|e| format!("Failed writing compacted PDF: {e}"))?;
    let final_bytes = writer.finish();
    let after_bytes = final_bytes.len();
    atomic_write(&out_path, &final_bytes)
        .map_err(|e| format!("Failed saving compacted PDF to {:?}: {e}", out_path))?;

    Ok(CompactPdfResult {
        path: out_path.to_string_lossy().to_string(),
        before_bytes,
        after_bytes,
        used_qpdf,
    })
}

/// Plan 113 Item 4: Export a freshly repacked / compacted copy of the active
/// document (dropping unreachable dead generations after 3rd-party ping-pong
/// and rewriting with shared `/ExtGState` & compact ribbons).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn compact_pdf_dialog(
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    doc_id: Option<String>,
    annot_style: Option<String>,
    author_name: Option<String>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<CompactPdfResult, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    let default_name = {
        let current = lock_or_recover(&sess.pdf_path, "pdf_path").clone();
        let base = current
            .as_ref()
            .and_then(|p| p.file_stem())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "BezierNotes".to_string());
        format!("{base} (compact).pdf")
    };
    let app = {
        use tauri::Manager;
        window.app_handle().clone()
    };
    let file_option = tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(path) = file_option else {
        return Err("CANCELLED".to_string());
    };
    let path_buf = path.into_path().map_err(|e| e.to_string())?;
    let validated = validate_export_path(&path_buf.to_string_lossy())?;

    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        compact_pdf_blocking(
            &state,
            &sess,
            validated,
            images,
            strokes,
            texts,
            bookmarks,
            shapes,
            layers,
            page_templates,
            annot_style.as_deref(),
            author_name.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Compact PDF task failed: {e}"))?
}

fn sweep_old_print_temps(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let cutoff = std::time::Duration::from_secs(3600);
    for e in entries.flatten() {
        let name = e.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("bn-print-") || !name.ends_with(".pdf") {
            continue;
        }
        let stale = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= cutoff);
        if stale {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Export a crisp vector flattened PDF (supporting any page count without
/// browser canvas OOM) into a private scratch file and open it in the OS print
/// / PDF viewer so the user gets native duplex, page-range, and vector print.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn print_pdf_system(
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    doc_id: Option<String>,
    author_name: Option<String>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let scratch = ensure_private_scratch_dir()?;
        sweep_old_print_temps(&scratch);
        let temp_guard = create_private_temp_path(&scratch, "bn-print", ".pdf")?;
        let print_path = temp_guard.0.clone();

        let total_pages = {
            let d = lock_or_recover(&sess.doc, "doc");
            d.as_ref().map(|doc| doc.sheets.len()).unwrap_or(0)
        };
        if total_pages == 0 {
            return Err("No pages to print.".to_string());
        }
        export_blocking(
            &state,
            &sess,
            print_path.clone(),
            (images, strokes, texts, bookmarks, shapes),
            layers,
            page_templates,
            None,
            true,
            None,
            author_name.as_deref(),
        )?;

        // Keep the temp PDF alive on disk so the external OS viewer/spooler can read it.
        std::mem::forget(temp_guard);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            std::process::Command::new("cmd")
                .args(["/C", "start", ""])
                .arg(&print_path)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("Failed opening PDF for system printing: {e}"))?;
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(&print_path)
                .spawn()
                .map_err(|e| format!("Failed opening PDF for system printing: {e}"))?;
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            std::process::Command::new("xdg-open")
                .arg(&print_path)
                .spawn()
                .map_err(|e| format!("Failed opening PDF for system printing: {e}"))?;
        }

        Ok(print_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("System print task failed: {e}"))?
}

#[cfg(test)]
mod export_pipeline_tests {
    use super::*;

    fn count_bytes(hay: &[u8], needle: &[u8]) -> usize {
        if needle.is_empty() || hay.len() < needle.len() {
            return 0;
        }
        hay.windows(needle.len()).filter(|w| *w == needle).count()
    }

    fn sample_doc(sheets: usize) -> Document {
        let mut doc = Document::default();
        for i in 0..sheets {
            let mut sheet = inkwell_core::doc::Sheet::bounded(i);
            sheet.kind = inkwell_core::doc::SheetKind::BoundedPage { source_pdf_page: i };
            doc.sheets.push(sheet);
        }
        doc
    }

    #[test]
    fn remap_reorders_and_renumbers_sheets() {
        let doc = sample_doc(5);
        let remapped = remap_document_to_pages(&doc, &[2, 0, 4]);
        assert_eq!(remapped.sheets.len(), 3);
        for (new_index, sheet) in remapped.sheets.iter().enumerate() {
            match sheet.kind {
                inkwell_core::doc::SheetKind::BoundedPage { source_pdf_page } => {
                    assert_eq!(source_pdf_page, new_index);
                }
                _ => panic!("expected bounded page"),
            }
        }
    }

    #[test]
    fn remap_ignores_out_of_range_pages() {
        let doc = sample_doc(3);
        let remapped = remap_document_to_pages(&doc, &[0, 99, 1]);
        assert_eq!(remapped.sheets.len(), 2);
    }

    #[test]
    fn page_subset_contains_only_the_selected_pages() {
        let _guard = pdfium_test_guard();
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        );
        let bytes = match std::fs::read(fixture) {
            Ok(b) => b,
            Err(_) => return, // fixture not present in this checkout
        };
        let pdfium = match inkwell_pdf::init_pdfium() {
            Ok(p) => p,
            Err(_) => return, // PDFium unavailable: graceful skip
        };
        let total = pdfium.load_pdf_from_byte_slice(&bytes, None).unwrap().pages().len();
        if total < 3 {
            return;
        }
        let subset = build_page_subset_bytes(&pdfium, &bytes, &[2, 0]).expect("subset");
        let out = pdfium.load_pdf_from_byte_slice(&subset, None).expect("reload subset");
        assert_eq!(out.pages().len(), 2, "subset must contain exactly the requested pages");
    }

    #[test]
    fn export_writes_real_annotations_onto_a_page_subset() {
        let _guard = pdfium_test_guard();
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        );
        let bytes = match std::fs::read(fixture) {
            Ok(b) => b,
            Err(_) => return,
        };
        let pdfium = match inkwell_pdf::init_pdfium() {
            Ok(p) => p,
            Err(_) => return,
        };
        let total = pdfium.load_pdf_from_byte_slice(&bytes, None).unwrap().pages().len();
        if total < 3 {
            return;
        }

        // Export pages [2, 0] with a stroke on the first exported sheet only.
        let subset = build_page_subset_bytes(&pdfium, &bytes, &[2, 0]).expect("subset");
        let mut doc = sample_doc(2);
        let brush = inkwell_core::Brush::default();
        let mut stroke = inkwell_core::Stroke::new(
            0x1234_5678,
            inkwell_core::ToolKind::Pen,
            [0.9, 0.1, 0.1],
            brush,
        );
        stroke.samples.push(inkwell_core::Sample::new(50.0, 60.0, 0.7, 0.0));
        stroke.samples.push(inkwell_core::Sample::new(110.0, 78.0, 0.75, 4.0));
        stroke.samples.push(inkwell_core::Sample::new(180.0, 90.0, 0.8, 8.0));
        doc.push_stroke(0, stroke);
        let remapped = remap_document_to_pages(&doc, &[0, 1]);

        let mut pdf_file = PdfFile::open(subset).expect("subset must open in the writer");
        assert_eq!(pdf_file.page_count(), 2, "subset must expose exactly two pages");
        pdf_file
            .write_document(&remapped, inkwell_core::pdf::DEFAULT_GROUP)
            .expect("annotations must write onto the subset");
        let out = pdf_file.finish();

        assert_eq!(
            count_bytes(&out, b"/Subtype /Ink"),
            1,
            "exactly the one exported stroke must be present"
        );
        assert_eq!(count_bytes(&out, b"/Type /Annot"), 1);
        assert_eq!(count_bytes(&out, b"/AP <<"), 1, "the ink needs an appearance stream");
        assert!(
            count_bytes(&out, b"/Inkw_Doc") >= 1,
            "an editable export keeps the InkWell sidecar marker"
        );
        assert!(out.ends_with(b"%%EOF\n"));
    }

    #[test]
    fn flattened_export_of_a_subset_has_no_editable_markers() {
        let _guard = pdfium_test_guard();
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        );
        let bytes = match std::fs::read(fixture) {
            Ok(b) => b,
            Err(_) => return,
        };
        let pdfium = match inkwell_pdf::init_pdfium() {
            Ok(p) => p,
            Err(_) => return,
        };
        let total = pdfium.load_pdf_from_byte_slice(&bytes, None).unwrap().pages().len();
        if total < 2 {
            return;
        }
        let subset = build_page_subset_bytes(&pdfium, &bytes, &[1, 0]).expect("subset");
        let doc = sample_doc(2);
        let mut pdf_file = PdfFile::open(subset).expect("subset must open in the writer");
        pdf_file
            .write_document_flattened(&doc, inkwell_core::pdf::DEFAULT_GROUP)
            .expect("flattened export");
        let out = pdf_file.finish();
        assert_eq!(
            count_bytes(&out, b"/Inkw_Doc"),
            0,
            "flattened export must not carry the editable sidecar marker"
        );
        assert_eq!(
            count_bytes(&out, b"/EmbeddedFiles"),
            0,
            "flattened export must not embed the editable sidecar"
        );
        assert_eq!(count_bytes(&out, b"/Subtype /Ink"), 0, "no strokes were supplied");
    }

    #[test]
    fn page_subset_is_a_standalone_parseable_pdf() {
        let _guard = pdfium_test_guard();
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_simple.pdf"
        );
        let bytes = match std::fs::read(fixture) {
            Ok(b) => b,
            Err(_) => return,
        };
        let pdfium = match inkwell_pdf::init_pdfium() {
            Ok(p) => p,
            Err(_) => return,
        };
        let subset = build_page_subset_bytes(&pdfium, &bytes, &[0]).expect("subset");
        assert!(subset.starts_with(b"%PDF"), "exported subset must be a real PDF header");
        assert!(PdfFile::open(subset).is_ok(), "inkwell writer must be able to re-open the subset");
    }

    #[test]
    fn subset_export_can_include_canvas_sheet() {
        let _guard = pdfium_test_guard();
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        );
        let bytes = match std::fs::read(fixture) {
            Ok(b) => b,
            Err(_) => return,
        };
        let pdfium = match inkwell_pdf::init_pdfium() {
            Ok(p) => p,
            Err(_) => return,
        };
        let mut doc = sample_doc(2);
        doc.sheets.push(inkwell_core::doc::Sheet::canvas());
        let brush = inkwell_core::Brush::default();
        let mut s = inkwell_core::Stroke::new(0x9988_7766, inkwell_core::ToolKind::Pen, [0.1, 0.2, 0.8], brush);
        s.samples.push(inkwell_core::Sample::new(40.0, 50.0, 0.6, 0.0));
        s.samples.push(inkwell_core::Sample::new(140.0, 80.0, 0.7, 5.0));
        doc.push_stroke(2, s);

        // Export [page 0 + canvas sheet 2]
        let (base, remapped) = build_subset_export_base(&pdfium, &bytes, &doc, &[0, 2]).expect("mixed subset");
        assert_eq!(remapped.sheets.len(), 2);
        assert_eq!(remapped.sheets[1].kind, inkwell_core::doc::SheetKind::FreeCanvas);
        let mut pdf = PdfFile::open(base).expect("open mixed subset");
        pdf.write_document(&remapped, inkwell_core::pdf::DEFAULT_GROUP).expect("write mixed subset");
        let out = pdf.finish();
        assert_eq!(count_bytes(&out, b"/Inkw_CanvasTile"), 1, "canvas tile must be materialised in subset export");

        // Export canvas sheet [2] alone
        let (cbase, cremapped) = build_subset_export_base(&pdfium, &bytes, &doc, &[2]).expect("canvas-only subset");
        let mut cpdf = PdfFile::open(cbase).expect("open canvas-only subset");
        cpdf.write_document(&cremapped, inkwell_core::pdf::DEFAULT_GROUP).expect("write canvas-only subset");
        let cout = cpdf.finish();
        assert_eq!(count_bytes(&cout, b"/Inkw_CanvasTile"), 1, "canvas-only subset export must contain the tile");
    }

    #[test]
    fn canvas_sheet_has_content_ignores_template_bg_images() {
        let mut sheet = inkwell_core::doc::Sheet::canvas();
        assert!(!canvas_sheet_has_content(&sheet));
        sheet.images.push(inkwell_core::doc::ImageObject {
            id: "template_bg_2".to_string(),
            sheet: 0,
            x: 0.0,
            y: 0.0,
            width: 595.0,
            height: 842.0,
            data_url: "data:image/png;base64,AA==".to_string(),
            ..Default::default()
        });
        assert!(
            !canvas_sheet_has_content(&sheet),
            "template background images must not count as user content"
        );
        sheet.images[0].id = "user_img_1".to_string();
        assert!(canvas_sheet_has_content(&sheet));
    }

    #[test]
    fn export_blocking_does_not_mutate_live_session_doc() {
        let bytes = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        ))
        .expect("fixture");
        let n = PdfFile::open(bytes.clone()).unwrap().page_count();
        let state = AppState::default();
        let sess = state.active_session();
        *sess.doc.lock().unwrap() = Some(Document::for_pdf(n));
        *sess.original_pdf_bytes.lock().unwrap() = Some(Arc::new(bytes));

        let dir = tempfile::tempdir().unwrap();
        let out_path = dir.path().join("exported.pdf");

        let stroke = FrontendStroke {
            id: "12345".to_string(),
            kind: "pen".to_string(),
            rgb: [0.1, 0.2, 0.3],
            base_width: 2.0,
            gamma: None,
            text_markup: None,
            sheet: 0,
            deleted: false,
            layer: 0,
            z_order: None,
            points: vec![
                FrontendSample { x: 20.0, y: 20.0, w: 2.0, p: 0.7, t: 0.0 },
                FrontendSample { x: 80.0, y: 50.0, w: 2.0, p: 0.8, t: 8.0 },
                FrontendSample { x: 140.0, y: 70.0, w: 2.0, p: 0.8, t: 16.0 },
            ],
        };
        let bm = inkwell_core::doc::Bookmark {
            id: "bm_1".to_string(),
            page: 0,
            label: "Exported Only".to_string(),
            created_at: 1,
        };

        export_blocking(
            &state,
            &sess,
            out_path.clone(),
            (None, Some(vec![stroke]), None, Some(vec![bm]), None),
            None,
            None,
            None,
            false,
            None,
            None,
        )
        .expect("export_blocking");

        let exported = std::fs::read(&out_path).unwrap();
        assert_eq!(count_bytes(&exported, b"/Subtype /Stamp"), 1);
        assert_eq!(count_bytes(&exported, b"/NM (bn_ink_"), 1);

        let live = sess.doc.lock().unwrap();
        let live_doc = live.as_ref().unwrap();
        assert_eq!(live_doc.stroke_count(), 0, "live session strokes must remain unmutated");
        assert!(live_doc.bookmarks.is_empty(), "live session bookmarks must remain unmutated");
    }

    #[test]
    fn export_original_recovers_pre_annotation_bytes() {
        let orig_bytes = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/lecture.pdf"
        ))
        .expect("fixture");
        let mut doc = Document::for_pdf(PdfFile::open(orig_bytes.clone()).unwrap().page_count());
        let mut s = inkwell_core::Stroke::new(
            0xABCDEF01,
            inkwell_core::ToolKind::Pen,
            [0.2, 0.3, 0.4],
            inkwell_core::Brush::default(),
        );
        s.samples.push(inkwell_core::Sample::new(10.0, 20.0, 0.7, 0.0));
        s.samples.push(inkwell_core::Sample::new(60.0, 40.0, 0.8, 10.0));
        doc.push_stroke(0, s);

        let mut pdf = PdfFile::open(orig_bytes.clone()).unwrap();
        pdf.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP).unwrap();
        let annotated = pdf.finish();
        assert_ne!(annotated.len(), orig_bytes.len());

        let state = AppState::default();
        let sess = state.active_session();
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(annotated.clone()));
        *sess.original_pdf_bytes.lock().unwrap() = Some(Arc::new(annotated));

        let dir = tempfile::tempdir().unwrap();
        let out_path = dir.path().join("unannotated.pdf");
        export_original_blocking(&sess, out_path.clone()).expect("export_original_blocking");

        let recovered = std::fs::read(&out_path).unwrap();
        assert_eq!(recovered, orig_bytes, "exported original must match pre-annotation bytes byte-for-byte");
    }
}
