//! In-memory byte opening and blank whiteboard creation commands.

use super::super::*;
use super::wal_replay::{replay_wal_journal, Replayed};
use super::{load_session_document_for_pages, resolve_target_session, BLANK_WAL_NONCE};

#[tauri::command]
pub async fn create_blank_document(
    title: Option<String>,
    width_pt: Option<f64>,
    height_pt: Option<f64>,
    template: Option<String>,
    new_session: Option<bool>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<OpenPdfResult, String> {
    let doc_title = title.unwrap_or_else(|| "Untitled Whiteboard.pdf".to_string());
    let w = width_pt.unwrap_or(841.89);
    let h = height_pt.unwrap_or(595.28);
    if !w.is_finite() || !h.is_finite() || w < 72.0 || h < 72.0 || w > 14400.0 || h > 14400.0 {
        return Err(format!("Invalid whiteboard dimensions: {w} x {h} pt (must be between 72 and 14400)"));
    }

    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let pdf_bytes = {
            let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
            if let Some(pdfium) = pdfium_guard.as_ref() {
                use pdfium_render::prelude::*;
                let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
                doc.pages_mut().create_page_at_index(
                    PdfPagePaperSize::Custom(PdfPoints::new(w as f32), PdfPoints::new(h as f32)),
                    0,
                ).map_err(|e| e.to_string())?;
                doc.save_to_bytes().map_err(|e| e.to_string())?
            } else {
                let header = "%PDF-1.7\n";
                let obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
                let obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
                let obj3 = format!(
                    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {:.2} {:.2}] /Resources <<>> >>\nendobj\n",
                    w, h
                );
                let off1 = header.len();
                let off2 = off1 + obj1.len();
                let off3 = off2 + obj2.len();
                let startxref = off3 + obj3.len();
                let xref_and_trailer = format!(
                    "xref\n0 4\n0000000000 65535 f \n{:010} 00000 n \n{:010} 00000 n \n{:010} 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
                    off1, off2, off3, startxref
                );
                format!("{header}{obj1}{obj2}{obj3}{xref_and_trailer}").into_bytes()
            }
        };

        let mut res = open_pdf_bytes_inner(doc_title, pdf_bytes, true, None, new_session, doc_id, state.inner())?;
        if let Some(pi) = res.page_infos.get_mut(0) {
            // Fresh blank whiteboard page has zero PDF content objects; the
            // frontend draws paper & template guidelines natively as vectors.
            pi.blank = true;
        }
        let cleaned_tpl = template
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "blank");
        if let Some(ref tpl) = cleaned_tpl {
            let sess = state.session(Some(res.session_id.as_str()));
            if let Some(doc) = lock_or_recover(&sess.doc, "doc").as_mut() {
                if let Some(sheet) = doc.sheets.get_mut(0) {
                    sheet.template = Some(tpl.clone());
                }
            }
            if let Some(pi) = res.page_infos.get_mut(0) {
                pi.template = Some(tpl.clone());
            }
        }
        Ok(res)
    })
    .await
    .map_err(|e| format!("Create blank document task failed: {e}"))?
}

#[tauri::command]
pub async fn open_pdf_bytes(
    name: String,
    bytes: Vec<u8>,
    password: Option<String>,
    new_session: Option<bool>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<OpenPdfResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        open_pdf_bytes_inner(name, bytes, false, password, new_session, doc_id, state.inner())
    })
    .await
    .map_err(|e| format!("Open PDF bytes task failed: {e}"))?
}

pub(super) fn open_pdf_bytes_inner(
    name: String,
    bytes: Vec<u8>,
    unique_wal: bool,
    password: Option<String>,
    new_session: Option<bool>,
    doc_id: Option<String>,
    state: &AppState,
) -> Result<OpenPdfResult, String> {
    let open_started = Instant::now();
    let arc_bytes = Arc::new(bytes);
    let (mut page_infos, outline, is_encrypted) =
        extract_pdf_meta_checked(&arc_bytes, password.as_deref(), state)?;

    let clean_name = Path::new(&name)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.chars().filter(|c| c.is_alphanumeric() || *c == '.' || *c == '-' || *c == '_').collect::<String>())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "document.pdf".to_string());
    let (path, wal_anchor) = if unique_wal {
        // Every new blank whiteboard gets a fresh WAL path AND lives in the
        // persistent per-user scratch directory so it survives both crashes and
        // reboots until saved or cleanly closed.
        let scratch_dir = ensure_persistent_scratch_dir()?;
        let nonce = BLANK_WAL_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let p = scratch_dir.join(format!(
            "inkwell-blank-{}-{}-{}-{}",
            std::process::id(),
            nanos,
            nonce,
            clean_name
        ));
        (p.clone(), p)
    } else {
        let scratch_dir = ensure_private_scratch_dir()?;
        // Derive a stable WAL anchor from the full-buffer 128-bit SHA-256 digest
        // so distinct PDFs sharing a filename and 8 KB header never collide,
        // while giving each live session its own scratch file so closing Tab 1
        // never deletes Tab 2's temp PDF.
        let digest = inkwell_core::clock::derive_u128(&[arc_bytes.as_slice()]);
        let anchor = scratch_dir.join(format!("inkwell-{digest:032x}-{clean_name}"));
        let nonce = BLANK_WAL_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let scratch = scratch_dir.join(format!(
            "inkwell-{digest:032x}-{}-{nonce}-{clean_name}",
            std::process::id(),
        ));
        (scratch, anchor)
    };
    {
        use std::fs::OpenOptions;
        use std::io::Write;
        #[cfg(unix)]
        use std::os::unix::fs::OpenOptionsExt;

        let mut opts = OpenOptions::new();
        opts.create(true).write(true).truncate(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut f = opts
            .open(&path)
            .map_err(|e| format!("Failed creating scratch PDF {path:?}: {e}"))?;
        f.write_all(arc_bytes.as_slice())
            .map_err(|e| format!("Failed writing scratch PDF {path:?}: {e}"))?;
        f.flush()
            .map_err(|e| format!("Failed flushing scratch PDF {path:?}: {e}"))?;
    }

    let loaded = load_session_document_for_pages(&arc_bytes, &mut page_infos, is_encrypted);
    let n_pages = page_infos.len();
    let mut doc = loaded.doc;
    let lock_kind = loaded.lock_kind.or_else(|| is_encrypted.then_some(InkLockKind::Encrypted));
    let locked_reason = loaded.locked.or_else(|| {
        is_encrypted.then(|| {
            "Encrypted PDF opened in read-only mode (saving annotations to encrypted PDFs is not yet supported).".to_string()
        })
    });
    let sidecar_state = if is_encrypted && loaded.sidecar_state == "absent" {
        "locked_encrypted"
    } else {
        loaded.sidecar_state
    };
    if locked_reason.is_none() {
        eprintln!("[inkwell] Sidecar state={} ({} strokes) from bytes ({})", sidecar_state, doc.stroke_count(), name);
    } else {
        eprintln!("[inkwell] Sidecar locked (state={}) from bytes ({})", sidecar_state, name);
    }
    // Before the journal replays: page ids are identity, not an edit.
    if doc.sheets.iter().any(|s| s.page_id == 0) {
        doc.assign_base_page_ids(&inkwell_core::pdf::base_fingerprint(&arc_bytes));
    }

    for (i, pi) in page_infos.iter_mut().enumerate() {
        if let Some(sheet) = doc.sheets.get(i) {
            if let Some(ref t) = sheet.template {
                pi.template = Some(t.clone());
            } else if let Some(t_img) = sheet.images.iter().find(|im| im.id.starts_with("template_bg_") || im.id.starts_with("img_template_bg_")) {
                let parts: Vec<&str> = t_img.id.split('_').collect();
                if parts.len() >= 4 {
                    pi.template = Some(parts[3..].join("_"));
                } else {
                    pi.template = Some("dark".to_string());
                }
            }
        }
    }

    let replayed = if locked_reason.is_none() {
        replay_wal_journal(state, &wal_anchor, &arc_bytes, &mut doc, &mut page_infos)
    } else {
        Replayed::default()
    };
    if let Some(ref msg) = replayed.stopped {
        eprintln!("[inkwell] Crash recovery stopped early: {msg}");
    }
    let recovered_strokes = replayed.strokes;
    let recovered_images = replayed.images;
    let recovered_texts = replayed.texts;
    let has_recovered = replayed.any_applied;

    let mut loaded_images = extract_frontend_images(&doc);
    let mut loaded_texts = extract_frontend_texts(&doc);

    for w_img in replayed.wal_images {
        if !loaded_images.iter().any(|im| im.id == w_img.id) {
            loaded_images.push(w_img);
        }
    }
    for w_txt in replayed.wal_texts {
        if let Some(pos) = loaded_texts.iter().position(|t| t.id == w_txt.id) {
            loaded_texts[pos] = w_txt;
        } else {
            loaded_texts.push(w_txt);
        }
    }

    // one page per canvas sheet, after the PDF's pages
    append_canvas_pages(&doc, &mut page_infos);
    let loaded_strokes = extract_frontend_strokes(&doc);
    let loaded_shapes: Vec<inkwell_core::shape::ShapeObject> = doc.sheets.iter().flat_map(|s| s.shapes.iter().cloned()).collect();
    let doc_bookmarks = doc.bookmarks.clone();
    let loaded_layers = extract_frontend_layers(&doc);

    let (session_id, sess) = resolve_target_session(state, doc_id.as_deref(), new_session);
    let _switch_guard = begin_document_switch(&sess)?;
    sess.journal_seq_hi.store(0, std::sync::atomic::Ordering::Release);
    sess.is_dirty.store(has_recovered, std::sync::atomic::Ordering::Release);
    sess.set_ink_lock(locked_reason.as_ref().map(|r| (lock_kind.unwrap_or(InkLockKind::CorruptSidecar), r.clone())));
    sess.replace_imported_ink.store(loaded.replace_imported_ink, std::sync::atomic::Ordering::Release);
    sess.has_own_sidecar.store(loaded.has_own_sidecar, std::sync::atomic::Ordering::Release);
    sess.clear_password();
    *lock_or_recover(&sess.pdf_password, "pdf_password") = password;
    sess.set_owned_temp_path(Some(path.clone()));
    sess.is_blank_note.store(unique_wal, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&sess.display_title, "display_title") = Some(if unique_wal {
        "Untitled Note".to_string()
    } else {
        clean_name.clone()
    });
    *lock_or_recover(&sess.doc, "doc") = Some(doc);
    *lock_or_recover(&sess.pdf_path, "pdf_path") = Some(path.clone());
    let prev_ptr = if let Some(new_bytes) = replayed.bytes {
        let len = new_bytes.len();
        sess.set_pdf_bytes_shared_base(Arc::new(new_bytes), len)
    } else {
        let base_len = if locked_reason.is_some() {
            arc_bytes.len()
        } else {
            inkwell_core::pdf::writable_base(&arc_bytes).len()
        };
        sess.set_pdf_bytes_shared_base(arc_bytes, base_len)
    };
    if let Some(ptr) = prev_ptr {
        super::super::render::evict_cached_doc(ptr);
    }
    sess.clear_page_caches();
    if unique_wal {
        sess.clear_disk_stamp();
    } else {
        sess.record_disk_stamp(&path);
    }

    if let Ok(mut dim_guard) = sess.page_dimensions.lock() {
        dim_guard.clear();
        for pi in &page_infos {
            dim_guard.insert(pi.page_index as u32, (pi.width_pt, pi.height_pt));
        }
    }

    let wp = wal_path_for(&wal_anchor);
    sess.close_wal_and_wait(std::time::Duration::from_millis(500));
    if locked_reason.is_none() {
        match Wal::open(&wp) {
            Ok(wal) => {
                let tx = init_wal_worker(wal, state.journal_alarm.clone());
                *lock_or_recover(&sess.wal, "wal") = Some(tx);
                state.journal_alarm.clear();
            }
            Err(e) => {
                state.journal_alarm.raise(&format!("The crash journal could not be opened ({wp:?}): {e}"));
            }
        }
    } else {
        *lock_or_recover(&sess.wal, "wal") = None;
    }

    eprintln!("[inkwell] Opened PDF bytes: {:?} (session={}) — {} pages, {} loaded strokes, {} loaded images, {} loaded texts, {} outline nodes in {} ms", name, session_id, n_pages, loaded_strokes.len(), loaded_images.len(), loaded_texts.len(), outline.len(), open_started.elapsed().as_millis());
    persist_recovery_manifest(state);
    Ok(OpenPdfResult {
        session_id,
        page_infos,
        recovered_strokes,
        recovered_images,
        recovered_texts,
        loaded_strokes,
        loaded_images,
        loaded_texts,
        loaded_shapes,
        outline,
        bookmarks: doc_bookmarks,
        shelved_journal_entries: 0,
        sidecar_state: sidecar_state.to_string(),
        sidecar_detail: locked_reason,
        recovery_warning: replayed.stopped,
        journal_seq_base: sess.journal_seq_hi.load(std::sync::atomic::Ordering::Acquire),
        layers: loaded_layers,
    })
}
