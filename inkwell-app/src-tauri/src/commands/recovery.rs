//! Atomic crash-recovery manifest and automatic post-crash session restoration.
//!
//! While BezierNotes is running, open sessions (both saved PDFs and unsaved blank
//! notebooks backed by persistent scratch PDFs) are atomically recorded in
//! `session-recovery.json` inside the persistent state directory with
//! `clean_exit: false`. On graceful exit, `clean_exit` is flipped to `true` and
//! `entries` cleared. If the process terminates abnormally (SIGSEGV, SIGKILL,
//! power loss), the next launch reads `session-recovery.json` (plus any orphaned
//! blank-note scratch PDFs with non-empty WAL journals from dead PIDs) and
//! immediately reopens and replays those notes.

use super::*;
use std::collections::HashSet;
use std::sync::atomic::Ordering;

const MANIFEST_VERSION: u32 = 1;
const MANIFEST_FILENAME: &str = "session-recovery.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecoveryEntry {
    pub session_id: String,
    pub path: String,
    pub title: String,
    pub is_blank: bool,
    pub is_dirty: bool,
    pub active: bool,
    pub wal_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRecoveryManifest {
    pub version: u32,
    pub pid: u32,
    pub clean_exit: bool,
    pub entries: Vec<RecoveryEntry>,
}

fn recovery_disabled() -> bool {
    cfg!(test) || std::env::var_os("BEZIER_RECOVERY_DISABLED").is_some_and(|v| v == "1")
}

fn manifest_path_in(state_dir: &Path) -> PathBuf {
    state_dir.join(MANIFEST_FILENAME)
}

fn collect_live_entries(state: &AppState) -> Vec<RecoveryEntry> {
    let active_id = state.active_session_id();
    let sessions_map = lock_or_recover(&state.sessions, "sessions");
    let mut keys: Vec<String> = sessions_map.keys().cloned().collect();
    keys.sort();

    let mut entries = Vec::new();
    for id in keys {
        let Some(sess) = sessions_map.get(&id) else {
            continue;
        };
        let path_opt = lock_or_recover(&sess.pdf_path, "pdf_path").clone();
        let Some(path) = path_opt else {
            continue;
        };
        if !path.is_file() {
            continue;
        }
        let is_blank = sess.is_blank_note.load(Ordering::Acquire);
        let is_dirty = sess.is_dirty.load(Ordering::Acquire);
        let title = lock_or_recover(&sess.display_title, "display_title")
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if is_blank {
                    "Untitled Note".to_string()
                } else {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("Document.pdf")
                        .to_string()
                }
            });
        let wal_path = wal_path_for(&path);
        entries.push(RecoveryEntry {
            session_id: id.clone(),
            path: path.to_string_lossy().into_owned(),
            title,
            is_blank,
            is_dirty,
            active: id == active_id,
            wal_path: wal_path.to_string_lossy().into_owned(),
        });
    }
    entries
}

fn write_manifest_to_dir(
    state_dir: &Path,
    pid: u32,
    clean_exit: bool,
    entries: Vec<RecoveryEntry>,
) -> Result<(), String> {
    std::fs::create_dir_all(state_dir)
        .map_err(|e| format!("Failed to create recovery state dir {state_dir:?}: {e}"))?;
    let manifest = SessionRecoveryManifest {
        version: MANIFEST_VERSION,
        pid,
        clean_exit,
        entries,
    };
    let bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| format!("Failed to serialize recovery manifest: {e}"))?;
    atomic_write(&manifest_path_in(state_dir), &bytes)
        .map_err(|e| format!("Failed to write recovery manifest: {e}"))
}

/// Atomically persist all currently open sessions to `session-recovery.json`
/// with `clean_exit: false`.
pub fn persist_recovery_manifest(state: &AppState) {
    if recovery_disabled() {
        return;
    }
    let dir = persistent_state_dir();
    let entries = collect_live_entries(state);
    if let Err(e) = write_manifest_to_dir(&dir, std::process::id(), false, entries) {
        eprintln!("[inkwell/recovery] {e}");
    }
}

/// Mark the current process exit as clean so the next launch starts normally
/// instead of triggering crash recovery.
pub fn mark_clean_exit() {
    if recovery_disabled() {
        return;
    }
    let dir = persistent_state_dir();
    if let Err(e) = write_manifest_to_dir(&dir, std::process::id(), true, Vec::new()) {
        eprintln!("[inkwell/recovery] {e}");
    }
}

/// Parse the owning PID from an `inkwell-blank-<pid>-<nanos>-<nonce>-...` filename.
fn parse_blank_scratch_pid(file_name: &str) -> Option<u32> {
    let rest = file_name.strip_prefix("inkwell-blank-")?;
    let pid_str = rest.split('-').next()?;
    pid_str.parse::<u32>().ok()
}

fn is_pid_alive(pid: u32) -> bool {
    if pid == std::process::id() {
        return true;
    }
    #[cfg(target_os = "linux")]
    {
        Path::new(&format!("/proc/{pid}")).exists()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        false
    }
}

fn scan_orphan_blank_scratches(
    scratch_dirs: &[PathBuf],
    wal_resolver: impl Fn(&Path) -> PathBuf,
    seen_paths: &mut HashSet<PathBuf>,
) -> Vec<RecoveryEntry> {
    let mut found = Vec::new();
    for dir in scratch_dirs {
        let Ok(read_dir) = std::fs::read_dir(dir) else {
            continue;
        };
        let mut candidates: Vec<(std::time::SystemTime, PathBuf, PathBuf)> = Vec::new();
        for entry in read_dir.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let Some(pid) = parse_blank_scratch_pid(name) else {
                continue;
            };
            if is_pid_alive(pid) {
                continue;
            }
            let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if seen_paths.contains(&canonical) {
                continue;
            }
            let wp = wal_resolver(&path);
            let Ok(wal_meta) = std::fs::metadata(&wp) else {
                continue;
            };
            if wal_meta.len() == 0 {
                continue;
            }
            let mtime = wal_meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            candidates.push((mtime, path, wp));
        }
        // Newest edited note last/active.
        candidates.sort_by_key(|(mtime, _, _)| *mtime);
        for (_, path, wp) in candidates {
            let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if !seen_paths.insert(canonical) {
                continue;
            }
            found.push(RecoveryEntry {
                session_id: String::new(),
                path: path.to_string_lossy().into_owned(),
                title: "Untitled Note".to_string(),
                is_blank: true,
                is_dirty: true,
                active: false,
                wal_path: wp.to_string_lossy().into_owned(),
            });
        }
    }
    found
}

fn collect_recovery_sessions_in(
    state_dir: &Path,
    scratch_dirs: &[PathBuf],
    wal_resolver: impl Fn(&Path) -> PathBuf,
) -> Vec<RecoveryEntry> {
    let mut entries = Vec::new();
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();

    let manifest_path = manifest_path_in(state_dir);
    if let Ok(raw) = std::fs::read(&manifest_path) {
        if let Ok(manifest) = serde_json::from_slice::<SessionRecoveryManifest>(&raw) {
            if !manifest.clean_exit {
                for mut e in manifest.entries {
                    let p = PathBuf::from(&e.path);
                    if !p.is_file() {
                        continue;
                    }
                    // For unsaved blank notes, skip if the note has zero WAL
                    // data (empty untouched scratch page) unless it was the
                    // only open note.
                    let wp = wal_resolver(&p);
                    let wal_non_empty = std::fs::metadata(&wp)
                        .map(|m| m.len() > 0)
                        .unwrap_or(false);
                    if e.is_blank && !wal_non_empty && !e.is_dirty {
                        continue;
                    }
                    e.wal_path = wp.to_string_lossy().into_owned();
                    if wal_non_empty {
                        e.is_dirty = true;
                    }
                    let canonical = std::fs::canonicalize(&p).unwrap_or(p);
                    if seen_paths.insert(canonical) {
                        entries.push(e);
                    }
                }
            }
        }
    }

    // Also recover any orphaned blank-note scratch PDFs whose WAL is non-empty
    // and whose owning process died (covers crashes before a manifest existed).
    let orphans = scan_orphan_blank_scratches(scratch_dirs, wal_resolver, &mut seen_paths);
    entries.extend(orphans);

    if !entries.is_empty() && !entries.iter().any(|e| e.active) {
        if let Some(last) = entries.last_mut() {
            last.active = true;
        }
    }

    entries
}

/// Return any sessions that should be automatically recovered after an abnormal
/// exit (crash / power loss). Returns an empty list after a clean shutdown.
#[tauri::command]
pub fn get_crash_recovery_sessions() -> Result<Vec<RecoveryEntry>, String> {
    if recovery_disabled() {
        return Ok(Vec::new());
    }
    let state_dir = persistent_state_dir();
    let mut scratch_dirs = Vec::new();
    scratch_dirs.push(state_dir.join("scratch"));
    if let Ok(runtime_scratch) = ensure_private_scratch_dir() {
        if !scratch_dirs.contains(&runtime_scratch) {
            scratch_dirs.push(runtime_scratch);
        }
    }
    Ok(collect_recovery_sessions_in(&state_dir, &scratch_dirs, wal_path_for))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_exit_manifest_returns_no_recovery_sessions() {
        let tmp = tempfile::tempdir().unwrap();
        let pdf = tmp.path().join("lecture.pdf");
        std::fs::write(&pdf, b"%PDF-1.7\n").unwrap();

        write_manifest_to_dir(tmp.path(), 999_999, true, vec![RecoveryEntry {
            session_id: "primary".into(),
            path: pdf.to_string_lossy().into_owned(),
            title: "lecture.pdf".into(),
            is_blank: false,
            is_dirty: false,
            active: true,
            wal_path: String::new(),
        }])
        .unwrap();

        let res = collect_recovery_sessions_in(tmp.path(), &[], |p| tmp.path().join(format!("{}.wal", p.file_name().unwrap().to_string_lossy())));
        assert!(res.is_empty());
    }

    #[test]
    fn dirty_crash_manifest_recovers_saved_and_blank_notes_preserving_active_tab() {
        let tmp = tempfile::tempdir().unwrap();
        let pdf = tmp.path().join("notes.pdf");
        let blank = tmp.path().join("inkwell-blank-999999-1-1-Untitled.pdf");
        let missing = tmp.path().join("deleted.pdf");
        std::fs::write(&pdf, b"%PDF-1.7\n").unwrap();
        std::fs::write(&blank, b"%PDF-1.7\n").unwrap();

        let wal_for = |p: &Path| tmp.path().join(format!("{}.wal", p.file_name().unwrap().to_string_lossy()));
        std::fs::write(wal_for(&blank), b"IWSC-non-empty-stroke-data").unwrap();

        write_manifest_to_dir(
            tmp.path(),
            999_999,
            false,
            vec![
                RecoveryEntry {
                    session_id: "primary".into(),
                    path: pdf.to_string_lossy().into_owned(),
                    title: "notes.pdf".into(),
                    is_blank: false,
                    is_dirty: false,
                    active: false,
                    wal_path: String::new(),
                },
                RecoveryEntry {
                    session_id: "doc-2".into(),
                    path: blank.to_string_lossy().into_owned(),
                    title: "Untitled Note".into(),
                    is_blank: true,
                    is_dirty: true,
                    active: true,
                    wal_path: String::new(),
                },
                RecoveryEntry {
                    session_id: "doc-3".into(),
                    path: missing.to_string_lossy().into_owned(),
                    title: "deleted.pdf".into(),
                    is_blank: false,
                    is_dirty: true,
                    active: false,
                    wal_path: String::new(),
                },
            ],
        )
        .unwrap();

        let res = collect_recovery_sessions_in(tmp.path(), &[], wal_for);
        assert_eq!(res.len(), 2);
        assert_eq!(res[0].title, "notes.pdf");
        assert!(!res[0].is_blank);
        assert!(!res[0].active);
        assert_eq!(res[1].title, "Untitled Note");
        assert!(res[1].is_blank);
        assert!(res[1].is_dirty);
        assert!(res[1].active);
    }

    #[test]
    fn orphan_blank_scratch_with_non_empty_wal_is_recovered_without_manifest() {
        let tmp = tempfile::tempdir().unwrap();
        let scratch = tmp.path().join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();

        let dead_with_wal = scratch.join("inkwell-blank-4194303-100-1-UntitledWhiteboard.pdf");
        let dead_empty_wal = scratch.join("inkwell-blank-4194302-100-1-Empty.pdf");
        let live_self = scratch.join(format!("inkwell-blank-{}-100-1-Live.pdf", std::process::id()));
        std::fs::write(&dead_with_wal, b"%PDF-1.7\n").unwrap();
        std::fs::write(&dead_empty_wal, b"%PDF-1.7\n").unwrap();
        std::fs::write(&live_self, b"%PDF-1.7\n").unwrap();

        let wal_for = |p: &Path| tmp.path().join(format!("{}.wal", p.file_name().unwrap().to_string_lossy()));
        std::fs::write(wal_for(&dead_with_wal), b"IWSC-saved-strokes").unwrap();
        std::fs::write(wal_for(&dead_empty_wal), b"").unwrap();
        std::fs::write(wal_for(&live_self), b"IWSC-live-strokes").unwrap();

        let res = collect_recovery_sessions_in(tmp.path(), &[scratch], wal_for);
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].path, dead_with_wal.to_string_lossy());
        assert!(res[0].is_blank);
        assert!(res[0].is_dirty);
        assert!(res[0].active);
    }
}
