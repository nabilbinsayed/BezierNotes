//! Opening documents: file dialog, path, bytes, blank whiteboard, and WAL crash replay.

use super::*;

mod bytes;
mod dialog;
mod unlock;
mod wal_replay;

pub use bytes::*;
pub use dialog::*;
pub use unlock::*;
pub(super) use unlock::decrypt_pdf_bytes_with_pdfium;

pub(super) static BLANK_WAL_NONCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The session document for freshly read bytes, plus how the sidecar read
/// went. `locked` carries the user-facing reason when the ink could not be
/// loaded and the file must therefore not be written.
pub(super) struct LoadedDoc {
    pub doc: Document,
    pub sidecar_state: &'static str,
    pub locked: Option<String>,
    pub lock_kind: Option<InkLockKind>,
    pub replace_imported_ink: bool,
    pub has_own_sidecar: bool,
}

#[cfg(test)]
pub(super) fn load_session_document(bytes: &[u8], n_pages: usize) -> LoadedDoc {
    let mut infos: Vec<PageInfo> = (0..n_pages)
        .map(|i| PageInfo {
            page_index: i,
            width_pt: 595.0,
            height_pt: 842.0,
            template: None,
            canvas: false,
            blank: false,
        })
        .collect();
    load_session_document_for_pages(bytes, &mut infos, false)
}

pub(super) fn load_session_document_for_pages(
    bytes: &[u8],
    page_infos: &mut Vec<PageInfo>,
    is_encrypted: bool,
) -> LoadedDoc {
    // Open `PdfFile` ONCE for canvas-tile dropping, sidecar reading, and
    // live-annotation reconciliation (instead of cloning the PDF 3 times).
    let pf_opt = if is_encrypted {
        None
    } else {
        PdfFile::open(bytes.to_vec()).ok()
    };
    if let Some(ref pf) = pf_opt {
        let real = pf.real_page_count();
        if real < page_infos.len() {
            page_infos.truncate(real);
        }
    }
    let n_pages = page_infos.len();
    let pad_sheets = |mut d: Document| -> Document {
        // pad PDF-backed sheets, keeping canvas sheets last
        let mut pdf_sheets = d
            .sheets
            .iter()
            .filter(|s| s.kind != inkwell_core::SheetKind::FreeCanvas)
            .count();
        while pdf_sheets < n_pages {
            d.sheets.insert(pdf_sheets, inkwell_core::doc::Sheet::bounded(pdf_sheets));
            pdf_sheets += 1;
        }
        d
    };

    let sidecar_res = match pf_opt.as_ref() {
        Some(pf) => pf.read_sidecar_status(),
        None => inkwell_core::pdf::read_sidecar(bytes),
    };

    match sidecar_res {
        Ok(SidecarStatus::Ok(d)) => {
            if let Some(ref pf) = pf_opt {
                let (reconciled, report) = pf.reconcile_with_live_annots(Some(d));
                return LoadedDoc {
                    doc: pad_sheets(reconciled),
                    sidecar_state: if report.imported_foreign_any {
                        "reconciled"
                    } else {
                        "ok"
                    },
                    locked: None,
                    lock_kind: None,
                    replace_imported_ink: report.imported_foreign_any,
                    has_own_sidecar: true,
                };
            }
            LoadedDoc {
                doc: pad_sheets(d),
                sidecar_state: "ok",
                locked: None,
                lock_kind: None,
                replace_imported_ink: false,
                has_own_sidecar: true,
            }
        }
        Ok(SidecarStatus::Stale(d)) => {
            if let Some(ref pf) = pf_opt {
                let (reconciled, report) = pf.reconcile_with_live_annots(Some(d));
                return LoadedDoc {
                    doc: pad_sheets(reconciled),
                    sidecar_state: "stale",
                    locked: None,
                    lock_kind: None,
                    replace_imported_ink: report.imported_foreign_any,
                    has_own_sidecar: true,
                };
            }
            LoadedDoc {
                doc: pad_sheets(d),
                sidecar_state: "stale",
                locked: None,
                lock_kind: None,
                replace_imported_ink: false,
                has_own_sidecar: true,
            }
        }
        Ok(SidecarStatus::Absent) => {
            if let Some(ref pf) = pf_opt {
                let (recovered, report) = pf.reconcile_with_live_annots(None);
                let imported_any = report.imported_foreign_any
                    || recovered.stroke_count() > 0
                    || !recovered.sheets.iter().all(|s| s.shapes.is_empty() && s.text_objects.is_empty());
                if imported_any {
                    return LoadedDoc {
                        doc: pad_sheets(recovered),
                        sidecar_state: if report.imported_foreign_any { "recovered_inklist" } else { "absent" },
                        locked: None,
                        lock_kind: None,
                        replace_imported_ink: report.imported_foreign_any,
                        has_own_sidecar: false,
                    };
                }
            }
            LoadedDoc {
                doc: Document::for_pdf(n_pages),
                sidecar_state: "absent",
                locked: None,
                lock_kind: None,
                replace_imported_ink: false,
                has_own_sidecar: false,
            }
        }
        Ok(SidecarStatus::TooNew(v)) => LoadedDoc {
            doc: Document::for_pdf(n_pages),
            sidecar_state: "newer",
            locked: Some(format!(
                "This file was saved by a newer BezierNotes (format {v}). \
                 It is open read-only so that none of its ink is lost. \
                 Update BezierNotes to edit it."
            )),
            lock_kind: Some(InkLockKind::NewerFormat),
            replace_imported_ink: false,
            has_own_sidecar: false,
        },
        Ok(SidecarStatus::Corrupt(e)) => LoadedDoc {
            doc: Document::for_pdf(n_pages),
            sidecar_state: "unreadable",
            locked: Some(format!(
                "The BezierNotes ink data in this file could not be read ({e}). \
                 It is open read-only so that nothing is overwritten. \
                 Your ink is still in the file."
            )),
            lock_kind: Some(InkLockKind::CorruptSidecar),
            replace_imported_ink: false,
            has_own_sidecar: false,
        },
        Err(e) => LoadedDoc {
            doc: Document::for_pdf(n_pages),
            sidecar_state: "unreadable",
            locked: Some(format!(
                "The BezierNotes ink data in this file could not be read ({e}). \
                 It is open read-only so that nothing is overwritten. \
                 Your ink is still in the file."
            )),
            lock_kind: Some(InkLockKind::CorruptSidecar),
            replace_imported_ink: false,
            has_own_sidecar: false,
        },
    }
}

pub(super) fn resolve_target_session(
    state: &AppState,
    doc_id: Option<&str>,
    new_session: Option<bool>,
) -> (String, Arc<DocSession>) {
    if new_session.unwrap_or(false) && doc_id.is_none() {
        return state.create_session();
    }
    let id = doc_id
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.active_session_id());
    let sess = state.session(Some(&id));
    if doc_id.is_some() {
        let _ = state.activate_session(&id);
    }
    (id, sess)
}

/// Close a document session and release its WAL handle and cached bytes.
#[tauri::command]
pub async fn close_document(
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let target_id = doc_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| state.active_session_id());
    let sess = state.existing_session(Some(&target_id))?;
    let _switch_guard = begin_document_switch(&sess)?;
    sess.close_wal_and_wait(std::time::Duration::from_millis(500));
    sess.is_dirty.store(false, std::sync::atomic::Ordering::Release);
    sess.journal_seq_hi.store(0, std::sync::atomic::Ordering::Release);
    sess.set_ink_lock(None);
    sess.replace_imported_ink.store(false, std::sync::atomic::Ordering::Release);
    sess.has_own_sidecar.store(false, std::sync::atomic::Ordering::Release);
    sess.clear_password();
    sess.cleanup_owned_temp();
    sess.is_blank_note.store(false, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&sess.display_title, "display_title") = None;
    *lock_or_recover(&sess.doc, "doc") = None;
    *lock_or_recover(&sess.pdf_path, "pdf_path") = None;
    if let Some(ptr) = sess.clear_pdf_bytes() {
        super::render::evict_cached_doc(ptr);
    }
    sess.clear_page_caches();
    sess.clear_disk_stamp();
    if let Ok(mut dim_guard) = sess.page_dimensions.lock() {
        dim_guard.clear();
    }
    persist_recovery_manifest(state.inner());
    Ok(())
}
