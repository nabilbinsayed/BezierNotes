//! File-dialog and disk-path PDF opening commands.

use super::super::*;
use super::wal_replay::{replay_wal_journal, restore_shelved_journal, Replayed};
use super::{load_session_document_for_pages, resolve_target_session};

#[tauri::command]
pub async fn open_pdf_dialog(
    new_session: Option<bool>,
    doc_id: Option<String>,
    window: tauri::Window,
) -> Result<(String, OpenPdfResult), String> {
    use tauri::Manager;
    let app = window.app_handle().clone();
    let file_option = tauri::async_runtime::spawn_blocking(move || {
        window.dialog()
            .file()
            .add_filter("PDF Document", &["pdf", "PDF"])
            .blocking_pick_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Some(path) = file_option {
        let path_buf = path.into_path().map_err(|e| e.to_string())?;
        let path_str = path_buf.to_string_lossy().to_string();
        match open_pdf(path_str.clone(), None, None, new_session, doc_id, None, app).await {
            Ok(result) => Ok((path_str, result)),
            Err(e) if e == "PASSWORD_REQUIRED" => Err(format!("PASSWORD_REQUIRED:{path_str}")),
            Err(e) => Err(e),
        }
    } else {
        Err("CANCELLED".to_string())
    }
}

#[tauri::command]
pub async fn open_pdf(
    path_str: String,
    restore_shelved: Option<bool>,
    password: Option<String>,
    new_session: Option<bool>,
    doc_id: Option<String>,
    is_recovered_blank: Option<bool>,
    app: tauri::AppHandle,
) -> Result<OpenPdfResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        open_pdf_blocking(
            path_str,
            restore_shelved,
            password,
            new_session,
            doc_id,
            is_recovered_blank.unwrap_or(false),
            state.inner(),
        )
    })
    .await
    .map_err(|e| format!("Open PDF task failed: {e}"))?
}

fn open_pdf_blocking(
    path_str: String,
    restore_shelved: Option<bool>,
    password: Option<String>,
    new_session: Option<bool>,
    doc_id: Option<String>,
    is_recovered_blank: bool,
    state: &AppState,
) -> Result<OpenPdfResult, String> {
    let open_started = Instant::now();
    let path = PathBuf::from(&path_str);
    refuse_parent_dir(&path, "open path")?;
    if !path.exists() || !path.is_file() {
        return Err(format!("File does not exist: {path:?}"));
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("Failed to read PDF file: {e}"))?;
    let arc_bytes = Arc::new(bytes);
    let (mut page_infos, outline, is_encrypted) =
        extract_pdf_meta_checked(&arc_bytes, password.as_deref(), state)?;

    // Temps from saves that were killed mid-write sit in the (synced) folder.
    inkwell_core::wal::sweep_orphan_temps(&path, std::time::Duration::from_secs(60));

    // Resolve and lock the target session *before* touching its WAL files so
    // reloading an already-open document closes the old WAL handle first and
    // never races with an in-flight save or Windows file lock.
    let (session_id, sess) = resolve_target_session(state, doc_id.as_deref(), new_session);
    let _switch_guard = begin_document_switch(&sess)?;
    sess.close_wal_and_wait(std::time::Duration::from_millis(500));

    // A journal set aside by "Don't Save" is offered back, never replayed
    // silently; on "Restore" the frontend reopens with restore_shelved.
    let shelved = shelved_wal_path(&wal_path_for(&path));
    let shelved_journal_entries = if is_encrypted {
        0
    } else if restore_shelved.unwrap_or(false) {
        restore_shelved_journal(&path, &shelved)?;
        0
    } else {
        Wal::replay(&shelved).map(|e| e.len()).unwrap_or(0)
    };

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
        eprintln!("[inkwell] Sidecar state={} ({} strokes) from {:?}", sidecar_state, doc.stroke_count(), path);
    } else {
        eprintln!("[inkwell] Sidecar locked (state={}) for {:?}", sidecar_state, path);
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

    // Replay WAL entries if journal exists from a previous crash (never replay onto a locked session)
    let replayed = if locked_reason.is_none() {
        replay_wal_journal(state, &path, &arc_bytes, &mut doc, &mut page_infos)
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

    sess.journal_seq_hi.store(0, std::sync::atomic::Ordering::Release);
    sess.is_dirty.store(has_recovered || is_recovered_blank, std::sync::atomic::Ordering::Release);
    sess.is_blank_note.store(is_recovered_blank, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&sess.display_title, "display_title") = Some(if is_recovered_blank {
        "Untitled Note".to_string()
    } else {
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Document.pdf")
            .to_string()
    });
    if is_recovered_blank {
        if let Some(pi) = page_infos.get_mut(0) {
            pi.blank = true;
        }
    }
    sess.set_ink_lock(locked_reason.as_ref().map(|r| (lock_kind.unwrap_or(InkLockKind::CorruptSidecar), r.clone())));
    sess.replace_imported_ink.store(loaded.replace_imported_ink, std::sync::atomic::Ordering::Release);
    sess.has_own_sidecar.store(loaded.has_own_sidecar, std::sync::atomic::Ordering::Release);
    sess.clear_password();
    *lock_or_recover(&sess.pdf_password, "pdf_password") = password;
    if is_recovered_blank {
        sess.set_owned_temp_path(Some(path.clone()));
    } else {
        sess.set_owned_temp_path(None);
    }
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
    if is_recovered_blank {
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

    // Open WAL in temp dir (not the synced folder), never for locked sessions.
    let wp = wal_path_for(&path);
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

    eprintln!("[inkwell] Opened PDF: {:?} (session={}) — {} pages, {} loaded strokes, {} loaded images, {} loaded texts, {} outline nodes in {} ms", path, session_id, n_pages, loaded_strokes.len(), loaded_images.len(), loaded_texts.len(), outline.len(), open_started.elapsed().as_millis());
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
        shelved_journal_entries,
        sidecar_state: sidecar_state.to_string(),
        sidecar_detail: locked_reason,
        recovery_warning: replayed.stopped,
        journal_seq_base: sess.journal_seq_hi.load(std::sync::atomic::Ordering::Acquire),
        layers: loaded_layers,
    })
}
