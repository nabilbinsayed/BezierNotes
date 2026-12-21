//! Encrypted PDF unlocking helpers and commands.

use super::super::*;
use super::BLANK_WAL_NONCE;

#[derive(Serialize)]
pub struct UnlockPdfResult {
    pub unlocked: bool,
    pub session_id: String,
    pub suggested_name: String,
}

/// Produce an unencrypted, `PdfFile::open`-parseable byte buffer from `raw_bytes`
/// using PDFium and the session's password, copying pages into a fresh PDFium
/// document if a direct `save_to_bytes()` preserves encryption headers.
pub(in crate::commands) fn decrypt_pdf_bytes_with_pdfium(
    state: &AppState,
    raw_bytes: &[u8],
    password: Option<&str>,
) -> Result<Vec<u8>, String> {
    if PdfFile::open(raw_bytes.to_vec()).is_ok() {
        return Ok(raw_bytes.to_vec());
    }
    let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
    let pdfium = pdfium_guard
        .as_ref()
        .ok_or_else(|| "PDFium is unavailable to decrypt this document.".to_string())?;
    let src = pdfium
        .load_pdf_from_byte_slice(raw_bytes, password)
        .map_err(|e| format!("Could not open encrypted PDF with PDFium: {e}"))?;
    let first_try = src
        .save_to_bytes()
        .map_err(|e| format!("Could not export decrypted PDF bytes: {e}"))?;
    if PdfFile::open(first_try.clone()).is_ok() {
        return Ok(first_try);
    }
    let mut dst = pdfium
        .create_new_pdf()
        .map_err(|e| format!("Could not create decrypted PDF container: {e}"))?;
    dst.pages_mut()
        .append(&src)
        .map_err(|e| format!("Could not copy decrypted PDF pages: {e}"))?;
    let copied = dst
        .save_to_bytes()
        .map_err(|e| format!("Could not serialize decrypted PDF: {e}"))?;
    PdfFile::open(copied.clone())
        .map_err(|e| format!("Decrypted PDF could not be parsed for ink editing: {e}"))?;
    Ok(copied)
}

pub(super) fn unlock_encrypted_session_inner(
    doc_id: Option<&str>,
    state: &AppState,
) -> Result<UnlockPdfResult, String> {
    let session_id = doc_id
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.active_session_id());
    let sess = state.existing_session(Some(&session_id))?;
    let _switch_guard = begin_document_switch(&sess)?;

    let raw_bytes = lock_or_recover(&sess.pdf_bytes, "pdf_bytes")
        .clone()
        .ok_or_else(|| "No document open".to_string())?;
    let password = lock_or_recover(&sess.pdf_password, "pdf_password").clone();
    let suggested_name = lock_or_recover(&sess.pdf_path, "pdf_path")
        .as_ref()
        .and_then(|p| p.file_stem())
        .map(|s| format!("{} (Unlocked).pdf", s.to_string_lossy()))
        .unwrap_or_else(|| "Unlocked.pdf".to_string());

    if PdfFile::open((*raw_bytes).clone()).is_ok() {
        sess.set_ink_lock(None);
        sess.clear_password();
        sess.cleanup_owned_temp();
        *lock_or_recover(&sess.pdf_path, "pdf_path") = None;
        sess.clear_disk_stamp();
        sess.is_dirty.store(true, std::sync::atomic::Ordering::Release);
        open_unlocked_wal(state, &sess)?;
        return Ok(UnlockPdfResult {
            unlocked: true,
            session_id,
            suggested_name,
        });
    }

    let decrypted = decrypt_pdf_bytes_with_pdfium(state, &raw_bytes, password.as_deref())?;
    let dec_arc = Arc::new(decrypted);
    *lock_or_recover(&sess.pdf_bytes, "pdf_bytes") = Some(dec_arc.clone());
    *lock_or_recover(&sess.original_pdf_bytes, "original_pdf_bytes") = Some(dec_arc);
    sess.set_ink_lock(None);
    sess.clear_password();
    sess.cleanup_owned_temp();
    *lock_or_recover(&sess.pdf_path, "pdf_path") = None;
    sess.clear_page_caches();
    sess.clear_disk_stamp();
    sess.is_dirty.store(true, std::sync::atomic::Ordering::Release);

    open_unlocked_wal(state, &sess)?;

    Ok(UnlockPdfResult {
        unlocked: true,
        session_id,
        suggested_name,
    })
}

fn open_unlocked_wal(state: &AppState, sess: &DocSession) -> Result<(), String> {
    let nonce = BLANK_WAL_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let wal_dir = ensure_private_scratch_dir()?;
    let wal_anchor = wal_dir.join(format!(
        "inkwell-unlocked-{}-{}-{}.pdf",
        std::process::id(),
        nanos,
        nonce
    ));
    let wp = wal_path_for(&wal_anchor);
    sess.close_wal_and_wait(std::time::Duration::from_millis(500));
    match Wal::open(&wp) {
        Ok(wal) => {
            let tx = init_wal_worker(wal, state.journal_alarm.clone());
            *lock_or_recover(&sess.wal, "wal") = Some(tx);
            state.journal_alarm.clear();
        }
        Err(e) => {
            state.journal_alarm.raise(&format!(
                "The crash journal could not be opened after unlock ({wp:?}): {e}"
            ));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn unlock_encrypted_document(
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<UnlockPdfResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        unlock_encrypted_session_inner(doc_id.as_deref(), state.inner())
    })
    .await
    .map_err(|e| format!("Unlock PDF task failed: {e}"))?
}
