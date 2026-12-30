//! External-change guard & multi-document session management.

use super::*;

/// Report whether the session's backing file changed on disk (cloud sync,
/// another editor, git checkout). The stamp is refreshed on detection so a
/// single external change only prompts once.
#[tauri::command]
pub fn check_external_file_change(
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    let path = lock_or_recover(&sess.pdf_path, "pdf_path").clone();
    let Some(path) = path else {
        return Ok(false);
    };
    let Some(current) = disk_stamp_for(&path) else {
        return Ok(false);
    };

    let mut guard = lock_or_recover(&sess.doc_disk_stamp, "doc_disk_stamp");
    match *guard {
        Some(previous) if previous != current => {
            *guard = Some(current);
            Ok(true)
        }
        None => {
            *guard = Some(current);
            Ok(false)
        }
        _ => Ok(false),
    }
}

/// Switch the backend's active foreground document session.
#[tauri::command]
pub fn set_active_session(doc_id: String, state: State<'_, AppState>) -> Result<String, String> {
    state.activate_session(&doc_id)?;
    persist_recovery_manifest(state.inner());
    Ok(doc_id)
}

/// Close a specific document session and free its WAL + bitmap/text caches.
#[tauri::command]
pub fn close_session(doc_id: String, state: State<'_, AppState>) -> Result<String, String> {
    if let Ok(sess) = state.existing_session(Some(&doc_id)) {
        if let Some(bytes) = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").as_ref() {
            super::render::evict_cached_doc(bytes.as_ptr() as usize);
        }
    }
    state.close_session(&doc_id, std::time::Duration::from_millis(500));
    persist_recovery_manifest(state.inner());
    Ok(state.active_session_id())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multiple_sessions_isolate_documents_bytes_and_dirty_state() {
        let state = AppState::default();
        let (id1, s1) = state.create_session();
        let (id2, s2) = state.create_session();
        assert_ne!(id1, id2);

        *lock_or_recover(&s1.doc, "doc") = Some(Document::for_pdf(1));
        *lock_or_recover(&s1.pdf_bytes, "pdf_bytes") = Some(Arc::new(b"%PDF-1.4\nA".to_vec()));
        s1.is_dirty.store(true, std::sync::atomic::Ordering::Release);

        *lock_or_recover(&s2.doc, "doc") = Some(Document::for_pdf(3));
        *lock_or_recover(&s2.pdf_bytes, "pdf_bytes") = Some(Arc::new(b"%PDF-1.7\nBBB".to_vec()));
        s2.is_dirty.store(false, std::sync::atomic::Ordering::Release);

        assert!(state.any_session_dirty());
        assert_eq!(state.session(Some(&id1)).doc.lock().unwrap().as_ref().unwrap().sheets.len(), 1);
        assert_eq!(state.session(Some(&id2)).doc.lock().unwrap().as_ref().unwrap().sheets.len(), 3);

        state.activate_session(&id1).unwrap();
        assert_eq!(state.active_session_id(), id1);
        assert!(state.active_session().is_dirty.load(std::sync::atomic::Ordering::Acquire));

        state.close_session(&id1, std::time::Duration::from_millis(50));
        assert!(!state.any_session_dirty());
    }
}
