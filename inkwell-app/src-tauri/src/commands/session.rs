//! External-change guard.

use super::*;

/// Report whether the open document's backing file changed on disk (cloud sync,
/// another editor, git checkout). The stamp is refreshed on detection so a
/// single external change only prompts once.
#[tauri::command]
pub fn check_external_file_change(state: State<'_, AppState>) -> Result<bool, String> {
    let path = lock_or_recover(&state.pdf_path, "pdf_path").clone();
    let Some(path) = path else {
        return Ok(false);
    };
    let Some(current) = disk_stamp_for(&path) else {
        return Ok(false);
    };

    let mut guard = lock_or_recover(&state.doc_disk_stamp, "doc_disk_stamp");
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
