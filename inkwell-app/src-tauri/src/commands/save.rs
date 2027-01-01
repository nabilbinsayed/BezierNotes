//! Saving into the PDF: writable-base selection (Plan 088), repair-only PDFium, and the save dialogs.

use super::*;

/// Open `bytes` for appending a BezierNotes generation.
///
/// Valid PDFs of every xref flavour (classic, xref streams, object streams,
/// linearized) open natively, so their original bytes survive as a prefix.
/// PDFium re-serialisation ("repair") runs only for files our parser cannot
/// read, and the caller is told so it can keep a backup and inform the user.
/// Encrypted files are refused outright: appending plaintext objects to them
/// corrupts them for every other reader.
pub(super) fn open_writable_base(state: &AppState, bytes: &[u8]) -> Result<(Option<Vec<u8>>, PdfFile), String> {
    match PdfFile::open(bytes.to_vec()) {
        Ok(f) => Ok((None, f)),
        Err(inkwell_core::pdfobj::Error::Encrypted) => Err(
            "This PDF is password-protected (encrypted). BezierNotes can't save ink into it yet \
             without breaking it for other apps."
                .to_string(),
        ),
        Err(e) => {
            eprintln!("[inkwell] Base PDF is damaged ({e}); repairing through PDFium");
            let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
            let pdfium = pdfium_guard
                .as_ref()
                .ok_or_else(|| format!("This PDF is damaged ({e}) and PDFium is unavailable to repair it."))?;
            let nb = inkwell_pdf::normalise(pdfium, bytes)
                .map_err(|norm_err| format!("Repairing the damaged PDF failed: {norm_err:?}"))?;
            let f = PdfFile::open(nb.clone())
                .map_err(|open_err| format!("The repaired PDF still cannot be read: {open_err}"))?;
            Ok((Some(nb), f))
        }
    }
}

/// `notes.pdf` -> `notes.orig.pdf`, next to it.
fn repair_backup_path(target: &Path) -> PathBuf {
    let stem = target.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "document".into());
    target.with_file_name(format!("{stem}.orig.pdf"))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_pdf(
    out_path_str: Option<String>,
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    journal_seq: Option<u64>,
    doc_id: Option<String>,
    author_name: Option<String>,
    page_templates: Option<Vec<Option<String>>>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let target_override = out_path_str.map(|p| validate_save_path(&p)).transpose()?;
    let sess = state.existing_session(doc_id.as_deref())?;
    // Numbered before queueing: a later save always supersedes this one.
    let generation = sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;

    // Writing a large PDF takes a while; doing it on a Tokio worker stalled
    // every other IPC that needed one (Plan 090). The whole save runs on the
    // blocking pool instead, under `save_lock` from snapshot to publish.
    let app = { use tauri::Manager; window.app_handle().clone() };
    let payload = (images, strokes, texts, bookmarks, shapes);
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        save_blocking_with_options(
            &state,
            &sess,
            generation,
            target_override,
            payload,
            layers,
            page_templates,
            journal_seq,
            author_name.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Save task failed: {e}"))??;

    if let Some(backup) = outcome.repair_backup {
        use tauri::Emitter;
        let _ = window.emit("pdf-repaired", backup.to_string_lossy().to_string());
    }
    Ok(outcome.path.to_string_lossy().to_string())
}

pub(super) struct SaveOutcome {
    pub(super) path: PathBuf,
    pub(super) repair_backup: Option<PathBuf>,
}

type SavePayload = (
    Option<Vec<FrontendImage>>,
    Option<Vec<FrontendStroke>>,
    Option<Vec<FrontendText>>,
    Option<Vec<inkwell_core::doc::Bookmark>>,
    Option<Vec<inkwell_core::shape::ShapeObject>>,
);

fn validate_save_path(p: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(p);
    refuse_parent_dir(&path, "save path")?;
    let is_pdf = path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if !is_pdf {
        return Err("Invalid save path: destination file must have a .pdf extension".to_string());
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err(format!("Parent directory does not exist: {parent:?}"));
        }
    }
    Ok(path)
}

#[cfg(test)]
fn save_blocking(
    state: &AppState,
    sess: &DocSession,
    generation: u64,
    target_override: Option<PathBuf>,
    payload: SavePayload,
    journal_seq: Option<u64>,
) -> Result<SaveOutcome, String> {
    save_blocking_with_layers(state, sess, generation, target_override, payload, None, journal_seq)
}

#[cfg(test)]
pub(super) fn save_blocking_with_layers(
    state: &AppState,
    sess: &DocSession,
    generation: u64,
    target_override: Option<PathBuf>,
    payload: SavePayload,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    journal_seq: Option<u64>,
) -> Result<SaveOutcome, String> {
    save_blocking_with_options(state, sess, generation, target_override, payload, layers, None, journal_seq, None)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn save_blocking_with_options(
    state: &AppState,
    sess: &DocSession,
    generation: u64,
    target_override: Option<PathBuf>,
    payload: SavePayload,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    journal_seq: Option<u64>,
    author_name: Option<&str>,
) -> Result<SaveOutcome, String> {
    use std::sync::atomic::Ordering;
    let _save_guard = sess.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(sess)?;

    let target_path = match target_override {
        Some(p) => p,
        None => sess.pdf_path.lock().map_err(|e| format!("Lock error: {e}"))?.clone().ok_or("No target file path")?,
    };
    // A newer save was queued while this one waited: it carries a newer
    // payload, so applying and writing this one would only go backwards.
    if sess.save_generation.load(Ordering::Acquire) != generation {
        return Ok(SaveOutcome { path: target_path, repair_backup: None });
    }

    let (images, strokes, texts, bookmarks, shapes) = payload;
    apply_frontend_layers(sess, layers)?;
    apply_frontend_payload(sess, images, strokes, texts, bookmarks, shapes)?;
    apply_frontend_templates(sess, page_templates)?;
    // Clocks are stamped here, at the persistence boundary: every object
    // that appeared, changed or vanished since the last load or save gets a
    // fresh Lamport value from this device (Plan 091).
    {
        let me = lock_or_recover(&state.device, "device").clone();
        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or_default();
        if let Some(doc) = lock_or_recover(&sess.doc, "doc").as_mut() {
            doc.restamp(&me, now_s);
        }
    }

    // Snapshot, then release the document so inking (commit_stroke) never
    // waits on PDF generation.
    let doc = lock_or_recover(&sess.doc, "doc").clone().ok_or("No document open")?;
    let original_bytes = sess
        .original_pdf_slice()
        .ok_or("No original PDF loaded")?;
    let original_len = original_bytes.len();

    // Open PDF and append vector ink layers, image annotations, and text annotations
    let (norm_bytes, mut pdf_file) = open_writable_base(state, &original_bytes)?;

    // A repaired file no longer starts with the original bytes, so keep the
    // original once, beside the document, before the first repaired save.
    let repair_backup = if norm_bytes.is_some() {
        let backup = repair_backup_path(&target_path);
        if !backup.exists() {
            atomic_write(&backup, &original_bytes)
                .map_err(|e| format!("Could not back up the original before repairing it ({backup:?}): {e}"))?;
        }
        Some(backup)
    } else {
        None
    };

    let replace_imported = sess.replace_imported_ink.load(Ordering::Acquire);
    let has_own_sidecar = sess.has_own_sidecar.load(Ordering::Acquire);
    pdf_file.set_replace_imported_ink(replace_imported);
    pdf_file.set_preserve_orphan_own_annots(!has_own_sidecar);
    configure_pdf_writer(&mut pdf_file, author_name);
    pdf_file.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP)
        .map_err(|e| format!("Failed to write document annotations: {e}"))?;

    let final_bytes = pdf_file.finish();
    atomic_write(&target_path, &final_bytes)
        .map_err(|e| format!("Failed atomic save to {:?}: {e}", target_path))?;
    sess.replace_imported_ink.store(false, Ordering::Release);
    sess.has_own_sidecar.store(true, Ordering::Release);
    // Our own write must never be reported as an external modification.
    sess.record_disk_stamp(&target_path);
    // Earlier interrupted saves may have left temps in the (synced) folder.
    let swept = inkwell_core::wal::sweep_orphan_temps(&target_path, std::time::Duration::from_secs(60));
    if swept > 0 {
        eprintln!("[inkwell] Removed {swept} orphaned save temp file(s) next to {target_path:?}");
    }

    // Update in-memory state with the written PDF bytes: `final_bytes` starts
    // with the exact `original_bytes` (or repaired `norm_bytes`) prefix, so both
    // `pdf_bytes` and `original_pdf_slice()` share ONE single `Arc<Vec<u8>>`!
    let had_repair = norm_bytes.is_some();
    let base_len = norm_bytes.as_ref().map_or(original_len, |nb| nb.len());
    drop(norm_bytes);
    drop(original_bytes);
    if let Some(prev_ptr) = sess.set_pdf_bytes_shared_base(Arc::new(final_bytes), base_len) {
        super::render::evict_cached_doc(prev_ptr);
    }

    let is_save_as = {
        let current_path = lock_or_recover(&sess.pdf_path, "pdf_path");
        current_path.as_ref() != Some(&target_path)
    };
    *lock_or_recover(&sess.pdf_path, "pdf_path") = Some(target_path.clone());
    // Ordinary ink/text/image saves append only our own annotations, which
    // `strip_own_annotations` already hides from base PDF tiles, and leave the
    // base PDF text untouched. Only clear rendered page/text caches when the
    // base PDF itself changed (repair, replaced foreign annotations, or form values).
    if had_repair || replace_imported || !doc.form_values.is_empty() {
        sess.clear_page_caches();
    } else {
        crate::trim_allocator();
    }

    // Trim only what this snapshot covers: edits journalled while the save
    // ran stay in the journal, and the document stays dirty for them.
    let snapshot_seq = journal_seq.unwrap_or_else(|| sess.journal_seq_hi.load(Ordering::Acquire));
    sess.is_dirty.store(sess.journal_seq_hi.load(Ordering::Acquire) > snapshot_seq, Ordering::Relaxed);

    if is_save_as {
        sess.set_owned_temp_path(None);
        sess.is_blank_note.store(false, Ordering::Release);
        *lock_or_recover(&sess.display_title, "display_title") = target_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.to_string());
        let wp = wal_path_for(&target_path);
        let existing_tx = lock_or_recover(&sess.wal, "wal").clone();
        if let Some(tx) = existing_tx {
            let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
            let op = WalOp::Migrate {
                through_seq: journal_seq,
                dest: wp.clone(),
                ack: ack_tx,
            };
            match tx.send(op) {
                Ok(()) => match ack_rx.recv_timeout(std::time::Duration::from_secs(3)) {
                    Ok(Ok(_kept)) => state.journal_alarm.clear(),
                    Ok(Err(e)) => state.journal_alarm.raise(&e),
                    Err(e) => state.journal_alarm.raise(&format!(
                        "The crash journal did not confirm Save As migration ({wp:?}): {e}"
                    )),
                },
                Err(_) => {
                    // Worker died; open a fresh WAL at target_path and raise alarm.
                    state.journal_alarm.raise("The crash journal writer stopped during Save As.");
                    if let Ok(wal) = Wal::open(&wp) {
                        let new_tx = init_wal_worker(wal, state.journal_alarm.clone());
                        *lock_or_recover(&sess.wal, "wal") = Some(new_tx);
                    }
                }
            }
        } else {
            match Wal::open(&wp) {
                Ok(wal) => {
                    let tx = init_wal_worker(wal, state.journal_alarm.clone());
                    *lock_or_recover(&sess.wal, "wal") = Some(tx);
                    state.journal_alarm.clear();
                }
                Err(e) => {
                    state.journal_alarm.raise(&format!(
                        "The crash journal could not be opened for Save As ({wp:?}): {e}"
                    ));
                }
            }
        }
    } else if let Some(tx) = lock_or_recover(&sess.wal, "wal").as_ref() {
        let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
        let op = match journal_seq {
            Some(s) => WalOp::TruncateThrough(s, Some(ack_tx)),
            None => WalOp::Truncate(Some(ack_tx)),
        };
        if tx.send(op).is_err() {
            state.journal_alarm.raise("The crash journal writer stopped before trimming after save.");
        } else if let Err(e) = ack_rx.recv_timeout(std::time::Duration::from_secs(2)) {
            state.journal_alarm.raise(&format!("The crash journal trim timed out after save: {e}"));
        }
    }

    persist_recovery_manifest(state);
    Ok(SaveOutcome { path: target_path, repair_backup })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_pdf_dialog(
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    journal_seq: Option<u64>,
    default_name: Option<String>,
    doc_id: Option<String>,
    author_name: Option<String>,
    page_templates: Option<Vec<Option<String>>>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let dialog_window = window.clone();
    let file_name = default_name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "Untitled.pdf".to_string());
    let file_option = tauri::async_runtime::spawn_blocking(move || {
        dialog_window.dialog()
            .file()
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&file_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Some(path) = file_option {
        let path_buf = path.into_path().map_err(|e| e.to_string())?;
        let path_str = path_buf.to_string_lossy().to_string();
        save_pdf(
            Some(path_str),
            images,
            strokes,
            texts,
            bookmarks,
            shapes,
            layers,
            journal_seq,
            doc_id,
            author_name,
            page_templates,
            window,
            state,
        )
        .await
    } else {
        Err("CANCELLED".to_string())
    }
}

/// Locate `qpdf` automatically: checks `BEZIER_QPDF_PATH`, bundled sidecar
/// paths beside the app executable, and finally `qpdf` on `PATH`.
pub(crate) fn resolve_qpdf_binary() -> PathBuf {
    if let Some(p) = std::env::var_os("BEZIER_QPDF_PATH") {
        let path = PathBuf::from(p);
        if path.is_file() {
            return path;
        }
    }
    let bin_name = if cfg!(windows) { "qpdf.exe" } else { "qpdf" };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidates = [
                dir.join(bin_name),
                dir.join("bin").join(bin_name),
                dir.join("resources").join(bin_name),
                dir.join("resources").join("bin").join(bin_name),
                dir.join("..").join("Resources").join(bin_name),
                dir.join("..").join("lib").join("BezierNotes").join("bin").join(bin_name),
                dir.join("..").join("lib").join("beziernotes").join("bin").join(bin_name),
            ];
            for cand in candidates {
                if cand.is_file() {
                    return cand;
                }
            }
        }
    }
    PathBuf::from(bin_name)
}

fn run_qpdf_encrypt(plain_pdf: &Path, out_tmp: &Path, arg_lines: &mut [u8]) -> Result<(), (bool, String)> {
    let qpdf_bin = resolve_qpdf_binary();
    let mut cmd = super::silent_command(&qpdf_bin);
    let mut child = match cmd
        .arg("@-")
        .arg(plain_pdf)
        .arg(out_tmp)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            arg_lines.fill(0);
            let install_hint = if cfg!(target_os = "windows") {
                "install qpdf from https://qpdf.sourceforge.io and add it to PATH"
            } else {
                "install with your package manager, e.g. sudo pacman -S qpdf or sudo apt install qpdf"
            };
            return Err((
                false,
                format!(
                    "Password-protected export requires 'qpdf' on PATH ({install_hint}). You can still use 'Unlock & Edit' to save an unencrypted copy."
                ),
            ));
        }
        Err(e) => {
            arg_lines.fill(0);
            return Err((false, format!("Failed to launch qpdf for encryption: {e}")));
        }
    };

    {
        use std::io::Write;
        let write_res = if let Some(mut stdin) = child.stdin.take() {
            let w = stdin.write_all(arg_lines);
            let f = stdin.flush();
            w.and(f)
        } else {
            Err(std::io::Error::other("qpdf stdin unavailable"))
        };
        arg_lines.fill(0);
        if let Err(e) = write_res {
            let _ = child.kill();
            let _ = child.wait();
            return Err((false, format!("Failed writing arguments to qpdf: {e}")));
        }
    }

    let output = child
        .wait_with_output()
        .map_err(|e| (false, format!("Failed waiting for qpdf: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let is_old_qpdf_flag_err = stderr.contains("unrecognized argument --user-");
        return Err((is_old_qpdf_flag_err, format!("qpdf failed to encrypt PDF: {}", stderr.trim())));
    }
    Ok(())
}

pub(super) fn encrypt_pdf_with_qpdf(
    plain_pdf: &Path,
    final_path: &Path,
    user_password: &str,
    owner_password: &str,
) -> Result<(), String> {
    if user_password.trim().is_empty() {
        return Err("Password cannot be empty.".to_string());
    }
    if user_password.chars().any(|c| c == '\n' || c == '\r' || c == '\0')
        || owner_password.chars().any(|c| c == '\n' || c == '\r' || c == '\0')
    {
        return Err("Password contains invalid control characters.".to_string());
    }
    let owner_pw = if owner_password.trim().is_empty() {
        user_password
    } else {
        owner_password
    };
    let scratch_dir = ensure_private_scratch_dir()?;
    let enc_tmp = create_private_temp_path(&scratch_dir, "enc", ".pdf")?;

    // Prefer qpdf >= 11.7.0 flag syntax (handles arbitrary passwords including leading '-').
    let mut modern_args = format!(
        "--encrypt\n--user-password={user_password}\n--owner-password={owner_pw}\n--bits=256\n--\n"
    )
    .into_bytes();
    if let Err((is_old_flag_err, err_msg)) = run_qpdf_encrypt(plain_pdf, &enc_tmp.0, &mut modern_args) {
        if !is_old_flag_err {
            return Err(err_msg);
        }
        // Fallback for qpdf < 11.7.0 (e.g. Ubuntu 22.04's qpdf 10.6), which uses positional args.
        if user_password.starts_with('-') || owner_pw.starts_with('-') {
            return Err(
                "Your installed qpdf is older than 11.7 and cannot accept passwords starting with '-'. Choose a password that doesn't start with '-' or upgrade qpdf."
                    .to_string(),
            );
        }
        let mut legacy_args = format!("--encrypt\n{user_password}\n{owner_pw}\n256\n--\n").into_bytes();
        run_qpdf_encrypt(plain_pdf, &enc_tmp.0, &mut legacy_args).map_err(|(_, m)| m)?;
    }

    let enc_bytes = std::fs::read(&enc_tmp.0)
        .map_err(|e| format!("Could not read encrypted temp output: {e}"))?;
    drop(enc_tmp);
    atomic_write(final_path, &enc_bytes)
        .map_err(|e| format!("Failed atomic save to {:?}: {e}", final_path))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_reencrypted_pdf(
    out_path_str: Option<String>,
    user_password: String,
    owner_password: Option<String>,
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    default_name: Option<String>,
    doc_id: Option<String>,
    author_name: Option<String>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if user_password.trim().is_empty() {
        return Err("Password cannot be empty.".to_string());
    }
    let resolved_path = if let Some(p) = out_path_str {
        validate_save_path(&p)?
    } else {
        let dialog_window = window.clone();
        let file_name = default_name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| "Protected.pdf".to_string());
        let file_option = tauri::async_runtime::spawn_blocking(move || {
            dialog_window
                .dialog()
                .file()
                .add_filter("PDF Document", &["pdf"])
                .set_file_name(&file_name)
                .blocking_save_file()
        })
        .await
        .map_err(|e| e.to_string())?;
        let Some(path) = file_option else {
            return Err("CANCELLED".to_string());
        };
        let path_buf = path.into_path().map_err(|e| e.to_string())?;
        validate_save_path(&path_buf.to_string_lossy())?
    };

    let sess = state.existing_session(doc_id.as_deref())?;
    refuse_if_unreadable_ink_locked(&sess)?;
    let app = { use tauri::Manager; window.app_handle().clone() };
    let target_clone = resolved_path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let _save_guard = sess.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
        refuse_if_unreadable_ink_locked(&sess)?;

        let mut doc_clone = lock_or_recover(&sess.doc, "doc")
            .clone()
            .ok_or_else(|| "No document open".to_string())?;
        apply_frontend_layers_to_doc(&mut doc_clone, layers)?;
        apply_frontend_payload_to_doc(&mut doc_clone, images, strokes, texts, bookmarks, shapes)?;

        let original_bytes = sess
            .original_pdf_slice()
            .ok_or_else(|| "No original PDF loaded".to_string())?;
        let sess_password = lock_or_recover(&sess.pdf_password, "pdf_password").clone();

        let writable_bytes = match PdfFile::open(original_bytes.as_slice().to_vec()) {
            Ok(_) => original_bytes.as_slice().to_vec(),
            Err(inkwell_core::pdfobj::Error::Encrypted) => {
                super::open::decrypt_pdf_bytes_with_pdfium(&state, &original_bytes, sess_password.as_deref())?
            }
            Err(_) => {
                let (norm_bytes, _) = open_writable_base(&state, &original_bytes)?;
                norm_bytes.unwrap_or_else(|| original_bytes.as_slice().to_vec())
            }
        };

        let mut pdf_file = PdfFile::open(writable_bytes)
            .map_err(|e| format!("Could not prepare writable PDF base: {e}"))?;
        pdf_file.set_replace_imported_ink(sess.replace_imported_ink.load(std::sync::atomic::Ordering::Acquire));
        pdf_file.set_preserve_orphan_own_annots(!sess.has_own_sidecar.load(std::sync::atomic::Ordering::Acquire));
        configure_pdf_writer(&mut pdf_file, author_name.as_deref());
        pdf_file
            .write_document(&doc_clone, inkwell_core::pdf::DEFAULT_GROUP)
            .map_err(|e| format!("Failed to write document annotations: {e}"))?;
        let plain_bytes = pdf_file.finish();

        let scratch_dir = ensure_private_scratch_dir()?;
        let plain_tmp = create_private_temp_file(&scratch_dir, "plain", ".pdf", &plain_bytes)?;

        let owner_pw = owner_password.unwrap_or_else(|| user_password.clone());
        let enc_res = encrypt_pdf_with_qpdf(&plain_tmp.0, &target_clone, &user_password, &owner_pw);
        drop(plain_tmp);
        enc_res?;

        Ok::<String, String>(target_clone.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Encrypted save task failed: {e}"))?
}

#[cfg(test)]
mod save_pipeline_tests {
    use super::*;
    use inkwell_core::ink::{IdGen, StrokeBuilder};

    fn fixture() -> Vec<u8> {
        std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../inkwell/fixtures/lecture.pdf")).expect("fixture")
    }

    fn stroke(id: u128) -> Stroke {
        let mut b = StrokeBuilder::new(id, ToolKind::Pen, [0.0, 0.0, 0.0], Brush::default(), false);
        for k in 0..20 {
            b.push(80.0 + k as f64 * 5.0, 100.0, 0.5, k as f64);
        }
        b.finish(0.0)
    }

    /// A session on a temp copy of the fixture, journalling to a temp file
    /// (never the real per-user journal directory).
    fn session(dir: &Path) -> (AppState, Arc<DocSession>, PathBuf, PathBuf) {
        let target = dir.join("notes.pdf");
        let bytes = fixture();
        std::fs::write(&target, &bytes).unwrap();
        let state = AppState::default();
        let sess = state.active_session();
        *sess.doc.lock().unwrap() = Some(Document::for_pdf(1));
        *sess.original_pdf_bytes.lock().unwrap() = Some(Arc::new(bytes.clone()));
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(bytes));
        *sess.pdf_path.lock().unwrap() = Some(target.clone());
        let journal = dir.join("journal.bin");
        *sess.wal.lock().unwrap() = Some(init_wal_worker(Wal::open(&journal).unwrap(), state.journal_alarm.clone()));
        (state, sess, target, journal)
    }

    #[test]
    fn save_trims_only_the_journal_its_snapshot_covers() {
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, target, journal) = session(dir.path());
        let mut ids = IdGen::seeded(90);
        {
            let tx = sess.wal.lock().unwrap().clone().unwrap();
            for seq in 1..=3u64 {
                let s = stroke(ids.next_id());
                sess.doc.lock().unwrap().as_mut().unwrap().push_stroke(0, s.clone());
                tx.send(WalOp::Append(WalEntry::Added { sheet: 0, stroke: s }, seq)).unwrap();
            }
        }
        sess.journal_seq_hi.store(3, std::sync::atomic::Ordering::Release);
        let generation = sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;

        // The snapshot reflects edits up to seq 2; edit 3 arrived mid-save.
        save_blocking(&state, &sess, generation, None, (None, None, None, None, None), Some(2)).expect("save");

        let saved = std::fs::read(&target).unwrap();
        assert!(saved.starts_with(&fixture()), "original bytes preserved");
        assert!(matches!(inkwell_core::pdf::read_sidecar(&saved).unwrap(), SidecarStatus::Ok(_)));
        let left = Wal::replay(&journal).unwrap();
        assert_eq!(left.len(), 1, "only the edit after the snapshot stays journalled");
        assert!(sess.is_dirty.load(std::sync::atomic::Ordering::Acquire), "still dirty for edit 3");
    }

    #[test]
    fn a_superseded_save_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, target, _journal) = session(dir.path());
        let before = std::fs::read(&target).unwrap();
        sess.save_generation.store(5, std::sync::atomic::Ordering::Release);
        save_blocking(&state, &sess, 4, None, (None, None, None, None, None), Some(0)).expect("superseded save is not an error");
        assert_eq!(std::fs::read(&target).unwrap(), before, "an older snapshot must not reach disk");
    }

    #[test]
    fn a_locked_session_refuses_to_save_and_leaves_the_file_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, target, _journal) = session(dir.path());
        let before = std::fs::read(&target).unwrap();
        *sess.ink_locked.lock().unwrap() = Some("locked".into());
        let generation = sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        let res = save_blocking(&state, &sess, generation, None, (None, None, None, None, None), Some(0));
        assert!(res.is_err(), "locked session must refuse to save");
        assert_eq!(std::fs::read(&target).unwrap(), before, "refused save must not alter the file");
    }

    /// Plan 095: shapes always save as native ISO 32000 annotations (`/Square`,
    /// etc.) with `/T` author and `/CreationDate` metadata, round-tripping
    /// losslessly via the embedded sidecar.
    #[test]
    fn shapes_in_the_payload_are_saved_as_native_annotations() {
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, target, _journal) = session(dir.path());
        let shapes: Vec<inkwell_core::shape::ShapeObject> =
            inkwell_core::shape::fixtures().into_iter().take(1).collect();
        let generation = sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        save_blocking_with_options(
            &state,
            &sess,
            generation,
            None,
            (None, None, None, None, Some(shapes.clone())),
            None,
            None,
            None,
            Some("Test Author"),
        )
        .expect("save");
        let saved = std::fs::read(&target).unwrap();
        let saved_str = String::from_utf8_lossy(&saved);
        assert!(saved_str.contains("/Subtype /Square"));
        assert!(saved_str.contains("/T (Test Author)"));
        assert!(saved_str.contains("/CreationDate (D:"));
        assert_eq!(saved_doc(&target).sheets[0].shapes, shapes);
    }

    /// Plan 097: a canvas saves as tile pages, and reopening shows the
    /// document's pages plus one canvas page (no tile pages).
    #[test]
    fn a_canvas_saves_as_tiles_and_reopens_as_one_page() {
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, target, _journal) = session(dir.path());
        {
            let mut g = sess.doc.lock().unwrap();
            let d = g.as_mut().unwrap();
            d.sheets.push(inkwell_core::doc::Sheet::canvas());
            let ci = d.sheets.len() - 1;
            let mut far = stroke(77);
            for p in &mut far.samples {
                p.x += 700.0; // second tile column
            }
            d.push_stroke(ci, stroke(76));
            d.push_stroke(ci, far);
        }
        save_with(&state, &sess, (None, None, None, None, None));
        let saved = std::fs::read(&target).unwrap();
        let f = PdfFile::open(saved.clone()).unwrap();
        assert_eq!((f.page_count(), f.real_page_count()), (3, 1), "1 page + 2 tiles");

        let doc = saved_doc(&target);
        let mut infos = vec![PageInfo { page_index: 0, width_pt: 595.0, height_pt: 842.0, template: None, canvas: false, blank: false }; 3];
        drop_canvas_tiles(&saved, &mut infos);
        append_canvas_pages(&doc, &mut infos);
        assert_eq!(infos.len(), 2);
        assert!(infos[1].canvas && infos[1].width_pt >= 1190.0, "{:?}", infos[1]);
    }

    fn saved_doc(target: &Path) -> Document {
        match inkwell_core::pdf::read_sidecar(&std::fs::read(target).unwrap()).unwrap() {
            SidecarStatus::Ok(d) => d,
            _ => panic!("sidecar not Ok"),
        }
    }

    fn save_with(state: &AppState, sess: &DocSession, payload: SavePayload) {
        let generation = sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        save_blocking(state, sess, generation, None, payload, None).expect("save");
    }

    /// Plan 091: the frontend sends its whole copy of the document with every
    /// save. Sending back what it was given must stamp nothing; one edit must
    /// stamp that edit only.
    #[test]
    fn save_stamps_only_what_the_frontend_changed() {
        use inkwell_core::clock::ObjectId;
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, target, _journal) = session(dir.path());
        let mut ids = IdGen::seeded(91);
        // simplified, as commit_stroke stores them
        let committed = |id| {
            let mut s = stroke(id);
            s.samples = inkwell_core::ink::simplify(&s.samples, 0.10);
            s
        };
        let (a, b) = (committed(ids.next_id()), committed(ids.next_id()));
        {
            let mut g = sess.doc.lock().unwrap();
            let d = g.as_mut().unwrap();
            d.assign_base_page_ids(&inkwell_core::pdf::base_fingerprint(&fixture()));
            d.push_stroke(0, a.clone());
            d.push_stroke(0, b.clone());
            d.upsert_text(0, inkwell_core::doc::TextObject {
                id: "note".into(), sheet: 0, x: 72.5, y: 300.25, text: "Lamport".into(), font_size: 14.0,
                color: "#112233".into(), bold: false, italic: true, width: 120.0, height: 24.0,
            });
            d.push_image(0, inkwell_core::doc::ImageObject {
                id: "img_1".into(), sheet: 0, x: 40.0, y: 50.0, width: 30.0, height: 20.0,
                data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==".into(),
                ..Default::default()
            });
            d.bookmarks.push(inkwell_core::doc::Bookmark { id: "bm".into(), page: 0, label: "Intro".into(), created_at: 9 });
        }
        save_with(&state, &sess, (None, None, None, None, None));
        let first = saved_doc(&target);
        assert!(first.clock > 0 && first.clock_of(&ObjectId::Stroke(a.id)).created.lamport > 0);
        let me = state.device.lock().unwrap().id;
        assert_eq!(first.peers[&me].clock, first.clock);

        // reopen, as open_pdf does, and save the frontend's unchanged copy
        *sess.doc.lock().unwrap() = Some(first.clone());
        let unchanged = |d: &Document| (Some(extract_frontend_images(d)), Some(extract_frontend_strokes(d)), Some(extract_frontend_texts(d)), Some(d.bookmarks.clone()), Some(d.sheets.iter().flat_map(|s| s.shapes.iter().cloned()).collect()));
        save_with(&state, &sess, unchanged(&first));
        let second = saved_doc(&target);
        assert_eq!(second.clock, first.clock, "a round trip through the frontend is not an edit");
        assert_eq!(second.clocks, first.clocks);
        assert!(second.clocks.contains_key(&ObjectId::Text("note".into())));
        assert!(second.clocks.contains_key(&ObjectId::Image("img_1".into())));

        // move one stroke (as the lasso does) and save again
        let mut payload = unchanged(&second);
        let moved = payload.1.as_mut().unwrap().iter_mut().find(|s| s.id == format!("{:032x}", b.id)).expect("stroke b");
        for p in &mut moved.points {
            p.x += 12.0;
        }
        save_with(&state, &sess, payload);
        let third = saved_doc(&target);
        let (ca, cb) = (third.clock_of(&ObjectId::Stroke(a.id)), third.clock_of(&ObjectId::Stroke(b.id)));
        assert_eq!(ca, second.clock_of(&ObjectId::Stroke(a.id)), "untouched stroke keeps its clocks");
        assert!(cb.modified.lamport > second.clock && cb.created == second.clock_of(&ObjectId::Stroke(b.id)).created);
        assert_eq!(third.clock, second.clock + 1, "exactly one stamp");
    }

    #[test]
    fn journalling_with_no_journal_open_raises_the_alarm() {
        let state = AppState::default();
        let sess = state.active_session();
        assert!(!state.journal_alarm.is_raised());
        journal(&sess, &state.journal_alarm, WalEntry::Removed(1), 1);
        assert!(state.journal_alarm.is_raised());
    }

    #[test]
    fn journalling_after_the_writer_stopped_raises_the_alarm() {
        let state = AppState::default();
        let sess = state.active_session();
        let (tx, rx) = std::sync::mpsc::channel::<WalOp>();
        drop(rx);
        *sess.wal.lock().unwrap() = Some(tx);
        journal(&sess, &state.journal_alarm, WalEntry::Removed(1), 1);
        assert!(state.journal_alarm.is_raised());
    }

    #[test]
    fn a_healthy_journal_does_not_raise_the_alarm() {
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, _target, _journal) = session(dir.path());
        journal(&sess, &state.journal_alarm, WalEntry::Removed(1), 1);
        assert!(!state.journal_alarm.is_raised());
    }

    #[test]
    fn declining_a_restore_does_not_destroy_earlier_set_aside_changes() {
        let dir = tempfile::tempdir().unwrap();
        let journal = dir.path().join("journal.bin");
        let shelved = shelved_wal_path(&journal);
        {
            let mut w = Wal::open(&shelved).unwrap();
            w.append(&WalEntry::Added { sheet: 0, stroke: stroke(10) }).unwrap();
        }
        {
            let mut w = Wal::open(&journal).unwrap();
            w.append(&WalEntry::Added { sheet: 0, stroke: stroke(11) }).unwrap();
        }
        let alarm = Arc::new(crate::state::JournalAlarm::default());
        let tx = init_wal_worker(Wal::open(&journal).unwrap(), alarm.clone());
        let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
        tx.send(WalOp::Shelve(Some(ack_tx))).unwrap();
        ack_rx.recv_timeout(std::time::Duration::from_secs(2)).expect("shelve ack");

        assert!(!alarm.is_raised(), "merging into existing shelved journal must succeed");
        let replayed = Wal::replay(&shelved).unwrap();
        assert_eq!(replayed.len(), 2, "both earlier and newer set-aside records must survive");
        assert!(!journal.exists(), "live journal must be removed after merging into shelved");
    }

    #[test]
    fn a_payload_with_an_absurd_sheet_index_is_refused_before_anything_is_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let (_state, sess, _target, _journal) = session(dir.path());
        sess.doc.lock().unwrap().as_mut().unwrap().push_stroke(0, stroke(1));

        let bad_image = FrontendImage {
            id: "x".into(),
            sheet: usize::MAX,
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
            data_url: String::new(),
            ..Default::default()
        };
        let res = apply_frontend_payload(&sess, Some(vec![bad_image]), None, None, None, None);
        assert!(res.is_err());
        assert_eq!(
            sess.doc.lock().unwrap().as_ref().unwrap().stroke_count(),
            1,
            "refused payload must not clear existing strokes"
        );
    }

    #[test]
    fn a_save_queued_for_the_previous_document_writes_nothing_after_a_switch() {
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, target, _journal) = session(dir.path());
        let before_target = std::fs::read(&target).unwrap();

        let generation = sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        drop(begin_document_switch(&sess).unwrap());

        let other = dir.path().join("other.pdf");
        let before_other = b"%PDF-1.4\n% doc B\n";
        std::fs::write(&other, before_other).unwrap();
        *sess.pdf_path.lock().unwrap() = Some(other.clone());

        save_blocking(&state, &sess, generation, None, (None, None, None, None, None), None)
            .expect("superseded save is not an error");

        assert_eq!(std::fs::read(&target).unwrap(), before_target);
        assert_eq!(std::fs::read(&other).unwrap(), before_other);
    }

    #[test]
    fn a_file_name_containing_two_dots_can_be_saved() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("Notes v1..2.pdf");
        assert!(validate_save_path(target.to_str().unwrap()).is_ok());
    }

    #[test]
    fn a_parent_directory_component_is_still_refused() {
        assert!(validate_save_path("subdir/../../secret.pdf").is_err());
        assert!(refuse_parent_dir(Path::new("a/../b.pdf"), "open path").is_err());
    }

    #[test]
    fn validate_save_path_rejects_traversal_bad_ext_and_missing_parent() {
        let rejection_cases = &[
            "../../foo.pdf",
            "../foo.pdf",
            "foo/../../bar.pdf",
            "subdir/../../../secret.pdf",
            ".",
            "/",
            "",
            "foo",
            "foo.txt",
            "foo.pdf.exe",
            "foo.pdf.png",
            "foo.pdf.",
            "/non_existent_root_dir_12345/doc.pdf",
        ];
        for &bad in rejection_cases {
            assert!(validate_save_path(bad).is_err(), "expected {bad:?} to be rejected");
        }

        let dir = tempfile::tempdir().unwrap();
        for name in ["output.pdf", "OUTPUT.PDF", "Notes_2026.Pdf"] {
            let p = dir.path().join(name);
            assert!(validate_save_path(p.to_str().unwrap()).is_ok(), "expected {name} to succeed");
        }
    }

    #[test]
    fn layers_in_payload_preserve_visibility_lock_and_stroke_layer_index() {
        let dir = tempfile::tempdir().unwrap();
        let (state, sess, target, _journal) = session(dir.path());
        let layer0_stroke = FrontendStroke {
            id: "101".into(),
            kind: "pen".into(),
            rgb: [0.0, 0.0, 0.0],
            base_width: 2.0,
            gamma: Some(1.0),
            text_markup: None,
            points: vec![
                FrontendSample { x: 40.0, y: 50.0, w: 2.0, p: 0.5, t: 0.0 },
                FrontendSample { x: 90.0, y: 70.0, w: 2.0, p: 0.5, t: 5.0 },
            ],
            sheet: 0,
            deleted: false,
            layer: 0,
            z_order: None,
        };
        let layer1_stroke = FrontendStroke {
            id: "102".into(),
            layer: 1,
            ..layer0_stroke.clone()
        };
        let layers = vec![vec![
            FrontendLayer { name: "Ink".into(), visible: true, locked: true },
            FrontendLayer { name: "Sketch".into(), visible: false, locked: false },
        ]];
        let generation = sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        save_blocking_with_layers(
            &state,
            &sess,
            generation,
            None,
            (None, Some(vec![layer0_stroke, layer1_stroke]), None, None, None),
            Some(layers),
            None,
        )
        .expect("save with layers");

        let reopened = saved_doc(&target);
        assert_eq!(reopened.sheets[0].layers.len(), 2);
        assert_eq!(reopened.sheets[0].layers[0].name, "Ink");
        assert!(reopened.sheets[0].layers[0].visible);
        assert!(reopened.sheets[0].layers[0].locked);
        assert_eq!(reopened.sheets[0].layers[0].strokes.len(), 1);
        assert_eq!(reopened.sheets[0].layers[1].name, "Sketch");
        assert!(!reopened.sheets[0].layers[1].visible);
        assert!(!reopened.sheets[0].layers[1].locked);
        assert_eq!(reopened.sheets[0].layers[1].strokes.len(), 1);

        let extracted_layers = extract_frontend_layers(&reopened);
        assert_eq!(extracted_layers[0].len(), 2);
        assert!(extracted_layers[0][0].locked);
        assert!(!extracted_layers[0][1].visible);

        let extracted_strokes = extract_frontend_strokes(&reopened);
        let layers_seen: Vec<usize> = extracted_strokes.iter().map(|s| s.layer).collect();
        assert_eq!(layers_seen, vec![0, 1]);
    }

    #[test]
    fn encrypt_pdf_with_qpdf_rejects_empty_password_and_handles_missing_qpdf() {
        let dir = tempfile::tempdir().unwrap();
        let plain = dir.path().join("plain.pdf");
        let final_out = dir.path().join("protected.pdf");
        std::fs::write(&plain, fixture()).unwrap();

        let empty_err = encrypt_pdf_with_qpdf(&plain, &final_out, "   ", "").unwrap_err();
        assert!(empty_err.contains("cannot be empty"), "unexpected msg: {empty_err}");

        let nl_err = encrypt_pdf_with_qpdf(&plain, &final_out, "bad\npw", "owner").unwrap_err();
        assert!(nl_err.contains("control characters"), "unexpected msg: {nl_err}");

        let res = encrypt_pdf_with_qpdf(&plain, &final_out, "s3cr@t pw", "owner");
        if std::process::Command::new("qpdf").arg("--version").output().is_err() {
            let err = res.expect_err("expected missing-qpdf guidance when qpdf is absent");
            assert!(err.contains("qpdf"), "expected qpdf mention, got: {err}");
        } else {
            res.expect("qpdf installed: encryption via @- stdin should succeed");
            assert!(final_out.exists());
            assert!(matches!(
                PdfFile::open(std::fs::read(&final_out).unwrap()),
                Err(inkwell_core::pdfobj::Error::Encrypted)
            ));
            // Leading-dash passwords succeed on qpdf >= 11.7 and give a clear message on older qpdf.
            let dash_out = dir.path().join("protected-dash.pdf");
            match encrypt_pdf_with_qpdf(&plain, &dash_out, "-s3cr@t pw", "owner") {
                Ok(()) => assert!(dash_out.exists()),
                Err(msg) => assert!(msg.contains("older than 11.7"), "unexpected msg: {msg}"),
            }
        }
    }

    #[test]
    fn unreadable_ink_lock_blocks_reencrypted_save_while_encrypted_allows_it() {
        let sess = DocSession::default();
        sess.set_ink_lock(Some((crate::state::InkLockKind::NewerFormat, "newer format".into())));
        assert!(refuse_if_ink_locked(&sess).is_err());
        assert!(refuse_if_unreadable_ink_locked(&sess).is_err());

        sess.set_ink_lock(Some((crate::state::InkLockKind::CorruptSidecar, "corrupt sidecar".into())));
        assert!(refuse_if_ink_locked(&sess).is_err());
        assert!(refuse_if_unreadable_ink_locked(&sess).is_err());

        sess.set_ink_lock(Some((crate::state::InkLockKind::Encrypted, "encrypted read-only".into())));
        assert!(refuse_if_ink_locked(&sess).is_err());
        assert!(refuse_if_unreadable_ink_locked(&sess).is_ok());
    }

    #[test]
    fn foreign_drawboard_ink_preserves_native_ink_across_saves() {
        // Minimal PDF with a Drawboard-authored /Subtype /Ink annotation (no BezierNotes sidecar).
        let mut base = b"%PDF-1.4\n".to_vec();
        let objs = [
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Annots [4 0 R] >>\nendobj\n",
            "4 0 obj\n<< /Type /Annot /Subtype /Ink /P 3 0 R /F 4 /Rect [100 600 220 700] /InkList [[100 700 160 650 220 600]] /C [0.5 0 0] /CA 1 /BS << /W 2 /S /S >> /Subj (Pen) /T (Drawboard User) >>\nendobj\n",
        ];
        let mut offs = Vec::new();
        for o in objs {
            offs.push(base.len());
            base.extend_from_slice(o.as_bytes());
        }
        let xref_pos = base.len();
        base.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
        for off in offs {
            base.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        base.extend_from_slice(
            format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n").as_bytes(),
        );

        let base_len = base.len();
        let loaded = super::open::load_session_document(&base, 1);
        assert!(loaded.replace_imported_ink);

        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("drawboard_roundtrip.pdf");
        std::fs::write(&target, &base).unwrap();
        let state = AppState::default();
        let sess = state.active_session();
        *sess.doc.lock().unwrap() = Some(loaded.doc);
        *sess.pdf_path.lock().unwrap() = Some(target.clone());
        *sess.original_pdf_bytes.lock().unwrap() = Some(Arc::new(base.clone()));
        *sess.pdf_bytes.lock().unwrap() = Some(Arc::new(base));
        sess.replace_imported_ink.store(loaded.replace_imported_ink, std::sync::atomic::Ordering::Release);
        sess.has_own_sidecar.store(loaded.has_own_sidecar, std::sync::atomic::Ordering::Release);

        let gen1 = sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        save_blocking_with_options(
            &state,
            &sess,
            gen1,
            None,
            (None, None, None, None, None),
            None,
            None,
            None,
            Some("BezierNotes User"),
        )
        .expect("save 1");

        let saved1 = std::fs::read(&target).unwrap();
        let tail1 = String::from_utf8_lossy(&saved1[base_len..]);
        assert!(tail1.contains("/Subtype /Ink /P 3 0 R"), "Drawboard ink must stay native /Ink on save 1");
        assert!(!tail1.contains("/Subtype /Stamp"), "Drawboard ink must not be downgraded to /Stamp");
    }
}
