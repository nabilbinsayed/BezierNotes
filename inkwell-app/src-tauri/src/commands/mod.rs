use crate::state::{disk_stamp_for, AppState, CachedPageBitmap, DocSession, InkLockKind, WalOp};
use serde::{Deserialize, Serialize};
use tauri::State;
use std::sync::Arc;
use std::path::{Path, PathBuf};
use std::time::Instant;
use pdfium_render::prelude::*;
use inkwell_core::{Document, Sample, Stroke, ToolKind, Brush, PdfFile, SidecarStatus, TextMarkupMeta, wal::{atomic_write, Wal, WalEntry}};
use tauri_plugin_dialog::DialogExt;

// One module per area; each child does `use super::*` so the shared
// helpers and DTOs below stay private to `commands`.
pub mod open;
pub mod render;
pub mod ink;
pub mod save;
pub mod export;
pub mod pages;
pub mod text;
pub mod session;
pub mod window;
pub mod merge;
pub mod forms;
pub mod library;
pub mod pdf_tools;
pub mod recovery;

pub use recovery::{mark_clean_exit, persist_recovery_manifest};

// Helpers shared between sibling modules.
use ink::{
    apply_frontend_layers, apply_frontend_layers_to_doc, apply_frontend_payload,
    apply_frontend_payload_to_doc, apply_frontend_templates, apply_frontend_templates_to_doc,
};
use save::open_writable_base;

/// Lock a mutex, recovering from poisoning (and logging the event) instead of
/// panicking and taking down subsequent ink/save/journal calls.
pub(super) fn lock_or_recover<'a, T>(
    mutex: &'a std::sync::Mutex<T>,
    name: &str,
) -> std::sync::MutexGuard<'a, T> {
    mutex.lock().unwrap_or_else(|e| {
        eprintln!("[inkwell] Recovered poisoned mutex: {name}");
        e.into_inner()
    })
}

/// Refuse a write while the session is locked (see `DocSession::ink_locked`).
pub(super) fn refuse_if_ink_locked(sess: &DocSession) -> Result<(), String> {
    match sess.ink_locked.lock().map_err(|e| format!("Lock error: {e}"))?.as_ref() {
        Some(reason) => Err(reason.clone()),
        None => Ok(()),
    }
}

/// Refuse saving over/copying unreadable ink (`NewerFormat` or `CorruptSidecar`),
/// while still permitting `save_reencrypted_pdf` on an `Encrypted` session.
pub(super) fn refuse_if_unreadable_ink_locked(sess: &DocSession) -> Result<(), String> {
    let reason = sess.ink_locked.lock().map_err(|e| format!("Lock error: {e}"))?.clone();
    if let Some(reason) = reason {
        let kind = *sess.ink_lock_kind.lock().map_err(|e| format!("Lock error: {e}"))?;
        if kind != Some(InkLockKind::Encrypted) {
            return Err(reason);
        }
    }
    Ok(())
}

static SCRATCH_NONCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// Return a private (`0700` on Unix) per-user scratch directory for temporary PDFs.
pub(super) fn ensure_private_scratch_dir() -> Result<PathBuf, String> {
    #[cfg(unix)]
    let base = {
        let runtime = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty() && p.is_absolute() && p.is_dir());
        if let Some(rt) = runtime {
            rt.join("inkwell-scratch")
        } else {
            let user = std::env::var("USER")
                .unwrap_or_else(|_| "user".to_string())
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect::<String>();
            let tag = if user.is_empty() { "user".to_string() } else { user };
            std::env::temp_dir().join(format!("inkwell-scratch-{tag}"))
        }
    };
    #[cfg(not(unix))]
    let base = std::env::temp_dir().join("inkwell-scratch");

    std::fs::create_dir_all(&base)
        .map_err(|e| format!("Failed to create private scratch dir {base:?}: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = std::fs::symlink_metadata(&base)
            .map_err(|e| format!("Failed to inspect scratch dir {base:?}: {e}"))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!("Scratch path {base:?} is not a real directory"));
        }
        if let Ok(self_meta) = std::fs::metadata("/proc/self") {
            if meta.uid() != self_meta.uid() {
                return Err(format!("Scratch directory {base:?} is not owned by the current user"));
            }
        }
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed to restrict scratch dir permissions on {base:?}: {e}"))?;
        let checked = std::fs::symlink_metadata(&base)
            .map_err(|e| format!("Failed to verify scratch dir {base:?}: {e}"))?;
        if (checked.mode() & 0o077) != 0 {
            return Err(format!("Scratch directory {base:?} has unsafe permissions"));
        }
    }

    Ok(base)
}

/// Persistent per-user state root (survives crashes and reboots, stays outside
/// cloud-synced folders — matching WAL storage).
pub(super) fn persistent_state_dir() -> PathBuf {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(std::env::temp_dir)
            .join("BezierNotes")
    }
    #[cfg(not(windows))]
    {
        let base = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty())
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("state")))
            .unwrap_or_else(std::env::temp_dir);
        base.join("inkwell")
    }
}

/// Private (`0700` on Unix) persistent scratch directory for unsaved blank
/// notes so they survive both crashes and reboots until saved or cleanly closed.
pub(super) fn ensure_persistent_scratch_dir() -> Result<PathBuf, String> {
    let base = persistent_state_dir().join("scratch");
    std::fs::create_dir_all(&base)
        .map_err(|e| format!("Failed to create persistent scratch dir {base:?}: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700));
    }
    Ok(base)
}

/// RAII temporary file deleted automatically on drop (including early error returns).
pub(super) struct ScopedTempFile(pub PathBuf);

impl Drop for ScopedTempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn next_private_temp_path(dir: &Path, prefix: &str, suffix: &str) -> PathBuf {
    let nonce = SCRATCH_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    dir.join(format!("{prefix}-{}-{nanos}-{nonce}{suffix}", std::process::id()))
}

pub(super) fn create_private_temp_path(dir: &Path, prefix: &str, suffix: &str) -> Result<ScopedTempFile, String> {
    use std::fs::OpenOptions;
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;

    for _ in 0..8 {
        let candidate = next_private_temp_path(dir, prefix, suffix);
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        opts.mode(0o600);
        match opts.open(&candidate) {
            Ok(_file) => return Ok(ScopedTempFile(candidate)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Failed creating temporary file {candidate:?}: {e}")),
        }
    }
    Err("Failed to allocate unique temporary file name".to_string())
}

pub(super) fn create_private_temp_file(dir: &Path, prefix: &str, suffix: &str, bytes: &[u8]) -> Result<ScopedTempFile, String> {
    use std::fs::OpenOptions;
    use std::io::Write;
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;

    for _ in 0..8 {
        let candidate = next_private_temp_path(dir, prefix, suffix);
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        opts.mode(0o600);
        match opts.open(&candidate) {
            Ok(mut file) => {
                let guard = ScopedTempFile(candidate);
                file.write_all(bytes)
                    .map_err(|e| format!("Failed writing temporary file {:?}: {e}", guard.0))?;
                file.flush()
                    .map_err(|e| format!("Failed flushing temporary file {:?}: {e}", guard.0))?;
                return Ok(guard);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Failed creating temporary file {candidate:?}: {e}")),
        }
    }
    Err("Failed to allocate unique temporary file name".to_string())
}

/// Sheet indexes arrive from the webview; the document grows to fit them, so
/// refuse absurd ones before touching it.
pub(super) const MAX_SHEET_INDEX: usize = 10_000;

fn check_sheet(sheet: usize) -> Result<(), String> {
    if sheet > MAX_SHEET_INDEX {
        return Err(format!("Sheet index {sheet} is out of range"));
    }
    Ok(())
}

/// Entered before a session's open document is replaced. Waits for a save that is
/// already writing, and makes every save requested for the previous document
/// that has not started yet skip its write (their payload belongs to a
/// document that is about to be gone).
fn begin_document_switch(sess: &DocSession) -> Result<std::sync::MutexGuard<'_, ()>, String> {
    let guard = sess.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    Ok(guard)
}

/// Refuse a path that climbs out of a directory. Only real `..` path
/// components count: a file called `Notes v1..2.pdf` is an ordinary name.
fn refuse_parent_dir(path: &Path, what: &str) -> Result<(), String> {
    if path.components().any(|c| c == std::path::Component::ParentDir) {
        return Err(format!("Path traversal components (..) are not permitted in {what}"));
    }
    Ok(())
}

/// RAII guard for `DocSession::active_tile_renders`: tracks how many visible tile
/// requests are outstanding so idle prefetch can step aside.
struct ActiveTileRenderGuard<'a>(&'a std::sync::atomic::AtomicUsize);

impl Drop for ActiveTileRenderGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

/// Look up a memoized page text model (refreshes LRU recency).
fn cached_page_text(sess: &DocSession, page_index: u32) -> Option<Arc<inkwell_pdf::PageTextData>> {
    sess
        .page_text_cache
        .lock()
        .ok()
        .and_then(|mut cache| cache.get(page_index))
}

/// Memoize a freshly extracted page text model in the bounded LRU cache.
fn store_page_text(
    sess: &DocSession,
    page_index: u32,
    data: inkwell_pdf::PageTextData,
) -> Arc<inkwell_pdf::PageTextData> {
    let arc = Arc::new(data);
    if let Ok(mut cache) = sess.page_text_cache.lock() {
        cache.put(page_index, arc.clone());
    }
    arc
}

pub(super) fn load_pdfium_doc<'a>(
    pdfium: &'a Pdfium,
    bytes: &'a [u8],
    sess: &DocSession,
) -> Result<PdfDocument<'a>, PdfiumError> {
    let pwd = sess.pdf_password.lock().ok().and_then(|g| g.clone());
    pdfium.load_pdf_from_byte_slice(bytes, pwd.as_deref())
}

pub(crate) fn window_state_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|d| d.join("window-state.json"))
}

pub(crate) fn persist_window_geometry(app: &tauri::AppHandle, state: &AppState) {
    let Some(geom) = state.window_geometry.lock().ok().and_then(|g| *g) else {
        return;
    };
    let Some(path) = window_state_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_vec(&geom) {
        let _ = atomic_write(&path, &json);
    }
}

fn init_wal_worker(
    wal: Wal,
    alarm: Arc<crate::state::JournalAlarm>,
) -> std::sync::mpsc::Sender<WalOp> {
    let (tx, rx) = std::sync::mpsc::channel::<WalOp>();
    std::thread::spawn(move || {
        let mut wal = wal;
        let mut shelve_ack = None;
        let mut close_ack = None;
        while let Ok(op) = rx.recv() {
            match op {
                WalOp::Append(entry, seq) => {
                    if let Err(e) = wal.append_seq(&entry, seq) {
                        alarm.raise(&format!("Background WAL append error: {e}"));
                    }
                }
                WalOp::Truncate(ack) => {
                    if let Err(e) = wal.truncate() {
                        alarm.raise(&format!("Background WAL truncate error: {e}"));
                    }
                    if let Some(sender) = ack {
                        let _ = sender.send(());
                    }
                }
                WalOp::TruncateThrough(seq, ack) => {
                    if let Err(e) = wal.truncate_through(seq) {
                        alarm.raise(&format!("Background WAL trim error: {e}"));
                    }
                    if let Some(sender) = ack {
                        let _ = sender.send(());
                    }
                }
                WalOp::Migrate { through_seq, dest, ack } => {
                    let res = wal.migrate_to(through_seq, &dest).map_err(|e| {
                        let msg = format!("Background WAL migration to {dest:?} failed: {e}");
                        alarm.raise(&msg);
                        msg
                    });
                    let _ = ack.send(res);
                }
                WalOp::Shelve(ack) => {
                    shelve_ack = Some(ack);
                    break;
                }
                WalOp::Close(ack) => {
                    close_ack = ack;
                    break;
                }
            }
        }
        if let Some(ack) = shelve_ack {
            // Close the handle first: Windows cannot rename an open file.
            let path = wal.path().to_path_buf();
            drop(wal);
            let shelved = shelved_wal_path(&path);
            if shelved.exists() {
                match Wal::replay(&path) {
                    Ok(entries) => match Wal::open(&shelved) {
                        Ok(mut dest) => {
                            let mut failed = false;
                            for entry in &entries {
                                if let Err(e) = dest.append(entry) {
                                    alarm.raise(&format!("Could not merge set-aside journal ({shelved:?}): {e}"));
                                    failed = true;
                                    break;
                                }
                            }
                            drop(dest);
                            if !failed {
                                if let Err(e) = std::fs::remove_file(&path) {
                                    alarm.raise(&format!("Could not remove live journal after shelving ({path:?}): {e}"));
                                }
                            }
                        }
                        Err(e) => alarm.raise(&format!("Could not open set-aside journal ({shelved:?}): {e}")),
                    },
                    Err(e) => alarm.raise(&format!("Could not read live journal before shelving ({path:?}): {e}")),
                }
            } else if let Err(e) = std::fs::rename(&path, &shelved) {
                alarm.raise(&format!("Could not set the journal aside ({path:?} -> {shelved:?}): {e}"));
            }
            if let Some(sender) = ack {
                let _ = sender.send(());
            }
        } else {
            drop(wal);
            if let Some(sender) = close_ack {
                let _ = sender.send(());
            }
        }
    });
    tx
}

/// Queue one journal record on `sess`. Raises `alarm` when there is no
/// journal or its worker has gone away, instead of dropping the record
/// silently.
fn journal(sess: &DocSession, alarm: &crate::state::JournalAlarm, entry: WalEntry, seq: u64) {
    let tx = match sess.wal.lock() {
        Ok(g) => g.clone(),
        Err(e) => {
            alarm.raise(&format!("journal lock poisoned: {e}"));
            return;
        }
    };
    match tx {
        Some(tx) => {
            if tx.send(WalOp::Append(entry, seq)).is_err() {
                alarm.raise("the journal writer has stopped");
            }
        }
        None => alarm.raise("no crash journal is open for this document"),
    }
}

/// The journal sequence number for an edit: the frontend numbers every
/// journalled mutation (`core/ipc.js`), and a save trims only the records its
/// snapshot covers. Calls without one (older callers) count as "now".
fn journal_seq(sess: &DocSession, seq: Option<u64>) -> u64 {
    use std::sync::atomic::Ordering;
    match seq {
        Some(s) => {
            sess.journal_seq_hi.fetch_max(s, Ordering::AcqRel);
            s
        }
        None => sess.journal_seq_hi.load(Ordering::Acquire),
    }
}

/// Where "Don't Save" puts a session's journal: next to the live journal,
/// out of the sync folder, offered back on the next open (see `open_pdf`).
fn shelved_wal_path(wal_path: &Path) -> PathBuf {
    wal_path.with_extension("shelved.bin")
}

fn hash_bytes_fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn parse_stroke_id(s: &str) -> u128 {
    let s_clean = s.trim_start_matches("0x");
    if s_clean.len() == 32 {
        if let Ok(id) = u128::from_str_radix(s_clean, 16) {
            return id;
        }
    }
    s.parse::<u128>()
        .or_else(|_| u128::from_str_radix(s_clean, 16))
        .unwrap_or_else(|_| hash_bytes_fnv1a(s.as_bytes()) as u128)
}

/// Normalize `open_pdf_bytes` scratch paths (`inkwell-<32hex>-<pid>-<nonce>-<name>`)
/// back to their stable WAL anchor (`inkwell-<32hex>-<name>`) so crash recovery
/// (`recovery.rs` + `open_pdf`) finds and replays the exact WAL written during the session.
fn wal_anchor_for_path(doc_path: &Path) -> PathBuf {
    let Some(name) = doc_path.file_name().and_then(|n| n.to_str()) else {
        return doc_path.to_path_buf();
    };
    let Some(rest) = name.strip_prefix("inkwell-") else {
        return doc_path.to_path_buf();
    };
    if rest.len() > 33 && rest.as_bytes()[32] == b'-' && rest[..32].bytes().all(|b| b.is_ascii_hexdigit()) {
        let digest = &rest[..32];
        let after_digest = &rest[33..];
        let mut parts = after_digest.splitn(3, '-');
        if let (Some(pid), Some(nonce), Some(clean)) = (parts.next(), parts.next(), parts.next()) {
            if !pid.is_empty()
                && !nonce.is_empty()
                && !clean.is_empty()
                && pid.bytes().all(|b| b.is_ascii_digit())
                && nonce.bytes().all(|b| b.is_ascii_digit())
            {
                let anchor_name = format!("inkwell-{digest}-{clean}");
                return match doc_path.parent() {
                    Some(parent) => parent.join(anchor_name),
                    None => PathBuf::from(anchor_name),
                };
            }
        }
    }
    doc_path.to_path_buf()
}

/// Build a subprocess `Command` that never flashes a console window on Windows.
pub(crate) fn silent_command<S: AsRef<std::ffi::OsStr>>(program: S) -> std::process::Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Derive a safe WAL path for `doc_path` that stays out of the synced folder.
/// Key = hex-encoded FNV-1a of the canonical path bytes.
/// On Windows: uses %TEMP% directly.
/// On Unix/Linux: uses $XDG_STATE_HOME/inkwell/wal (or ~/.local/state/inkwell/wal) to persist across reboots.
fn wal_path_for(doc_path: &Path) -> PathBuf {
    let anchor = wal_anchor_for_path(doc_path);
    let canonical = std::fs::canonicalize(&anchor).unwrap_or(anchor);
    let key_str = if cfg!(windows) {
        canonical.to_string_lossy().to_lowercase()
    } else {
        canonical.to_string_lossy().into_owned()
    };
    let h = hash_bytes_fnv1a(key_str.as_bytes());
    let filename = format!("inkwell-wal-{:016x}.bin", h);

    #[cfg(windows)]
    {
        // %LOCALAPPDATA%, not %TEMP%: Storage Sense and cleanup tools purge
        // %TEMP%, which is exactly where a crash journal must survive.
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(std::env::temp_dir)
            .join("BezierNotes")
            .join("wal");
        let _ = std::fs::create_dir_all(&base);
        let target = base.join(&filename);
        // One-time migration of a journal written by an older build.
        let legacy = std::env::temp_dir().join(&filename);
        if !target.exists()
            && legacy.exists()
            && std::fs::rename(&legacy, &target).is_err()
            && std::fs::copy(&legacy, &target).is_ok()
        {
            let _ = std::fs::remove_file(&legacy);
        }
        target
    }

    #[cfg(not(windows))]
    {
        let base = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| {
                let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
                home.join(".local").join("state")
            })
            .join("inkwell")
            .join("wal");
        let _ = std::fs::create_dir_all(&base);
        base.join(filename)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageInfo {
    pub page_index: usize,
    pub width_pt: f64,
    pub height_pt: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    /// An infinite canvas sheet (Plan 097): no PDF page behind it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub canvas: bool,
    /// Blank/whiteboard PDF page with no base PDF content objects to rasterise.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub blank: bool,
}

/// The page a canvas sheet is shown as: its content plus room to keep
/// drawing, in whole A4 tiles (the frontend grows it further as you draw).
pub(crate) fn canvas_page_info(index: usize, sheet: &inkwell_core::doc::Sheet) -> PageInfo {
    let (tw, th) = inkwell_core::pdf::CANVAS_TILE;
    let b = inkwell_core::pdf::canvas_bounds(sheet).unwrap_or([0.0, 0.0, 0.0, 0.0]);
    PageInfo {
        page_index: index,
        width_pt: (((b[2].max(0.0) + tw * 0.5) / tw).ceil() * tw).max(tw),
        height_pt: (((b[3].max(0.0) + th * 0.5) / th).ceil() * th).max(th),
        template: sheet.template.clone().or(Some("dot".into())),
        canvas: true,
        blank: false,
    }
}

/// Drop canvas tile pages (Plan 097; always after the document's own pages).
#[cfg(test)]
pub(crate) fn drop_canvas_tiles(bytes: &[u8], page_infos: &mut Vec<PageInfo>) {
    if let Ok(f) = PdfFile::open(bytes.to_vec()) {
        let real = f.real_page_count();
        if real < page_infos.len() {
            page_infos.truncate(real);
        }
    }
}

/// One page per canvas sheet, after the PDF's own pages.
pub(crate) fn append_canvas_pages(doc: &Document, page_infos: &mut Vec<PageInfo>) {
    for (i, sheet) in doc.sheets.iter().enumerate() {
        if sheet.kind == inkwell_core::SheetKind::FreeCanvas {
            page_infos.push(canvas_page_info(i, sheet));
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrontendSample {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub p: f64,
    pub t: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrontendStroke {
    pub id: String,
    pub kind: String,
    pub rgb: [f64; 3],
    pub base_width: f64,
    #[serde(default)]
    pub gamma: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_markup: Option<TextMarkupMeta>,
    pub points: Vec<FrontendSample>,
    pub sheet: usize,
    pub deleted: bool,
    /// Layer index within the sheet (Plan 106 F5; defaults to 0).
    #[serde(default)]
    pub layer: usize,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "zOrder")]
    pub z_order: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrontendLayer {
    pub name: String,
    pub visible: bool,
    #[serde(default)]
    pub locked: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FrontendImage {
    pub id: String,
    pub sheet: usize,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub data_url: String,
    #[serde(default)]
    pub layer: usize,
    #[serde(default, alias = "aboveInk")]
    pub above_ink: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "zOrder")]
    pub z_order: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "latexColor")]
    pub latex_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "vectorAp")]
    pub vector_ap: Option<inkwell_core::doc::VectorAppearance>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FrontendText {
    pub id: String,
    pub sheet: usize,
    pub x: f64,
    pub y: f64,
    pub text: String,
    pub font_size: f64,
    pub color: String,
    pub bold: bool,
    pub italic: bool,
    pub width: f64,
    pub height: f64,
}

/// Result of opening a PDF: page dimensions plus recovered/loaded strokes, images, texts and outline.
#[derive(Debug, Serialize, Deserialize)]
pub struct OpenPdfResult {
    #[serde(default)]
    pub session_id: String,
    pub page_infos: Vec<PageInfo>,
    pub recovered_strokes: usize,
    pub recovered_images: usize,
    pub recovered_texts: usize,
    pub loaded_strokes: Vec<FrontendStroke>,
    pub loaded_images: Vec<FrontendImage>,
    pub loaded_texts: Vec<FrontendText>,
    /// Parametric shapes (Plan 095).
    #[serde(default)]
    pub loaded_shapes: Vec<inkwell_core::shape::ShapeObject>,
    pub outline: Vec<inkwell_pdf::TocItem>,
    #[serde(default)]
    pub bookmarks: Vec<inkwell_core::doc::Bookmark>,
    /// Records in a journal set aside by "Don't Save" on quit (Plan 090).
    #[serde(default)]
    pub shelved_journal_entries: usize,
    /// "ok" | "absent" | "stale" | "unreadable" | "newer" (Plan 099).
    #[serde(default)]
    pub sidecar_state: String,
    /// The user-facing reason when the session is locked.
    #[serde(default)]
    pub sidecar_detail: Option<String>,
    /// Set when crash recovery stopped early on a journal error (Plan 100/101).
    #[serde(default)]
    pub recovery_warning: Option<String>,
    /// Highest journal sequence number observed so far, to re-seed the frontend (Plan 101).
    #[serde(default)]
    pub journal_seq_base: u64,
    /// Per-sheet user-visible layers (Plan 106 F5).
    #[serde(default)]
    pub layers: Vec<Vec<FrontendLayer>>,
}

#[derive(Debug, Deserialize)]
pub struct RawSampleInput {
    pub x: f64,
    pub y: f64,
    pub pressure: f64,
    pub t_ms: f64,
}

fn extract_frontend_strokes(doc: &Document) -> Vec<FrontendStroke> {
    let mut out = Vec::new();
    for (sheet_idx, sheet) in doc.sheets.iter().enumerate() {
        for (layer_idx, layer) in sheet.layers.iter().enumerate() {
            for stroke in &layer.strokes {
                let kind_str = match stroke.kind {
                    ToolKind::Highlighter => "highlighter",
                    ToolKind::Pen => "pen",
                };
                let points = stroke.samples.iter().map(|s| FrontendSample {
                    x: s.x,
                    y: s.y,
                    w: stroke.brush.width_for(s.p),
                    p: s.p,
                    t: s.t,
                }).collect();
                let sid = stroke.id_hex();
                out.push(FrontendStroke {
                    id: sid.clone(),
                    kind: kind_str.to_string(),
                    rgb: stroke.rgb,
                    base_width: stroke.brush.base_width,
                    gamma: Some(stroke.brush.gamma),
                    text_markup: sheet.stroke_markups.get(&sid).cloned(),
                    points,
                    sheet: sheet_idx,
                    deleted: false,
                    layer: layer_idx,
                    z_order: sheet.stroke_z_orders.get(&sid).copied(),
                });
            }
        }
    }
    out
}

pub(super) fn extract_frontend_layers(doc: &Document) -> Vec<Vec<FrontendLayer>> {
    doc.sheets
        .iter()
        .map(|sheet| {
            if sheet.layers.is_empty() {
                vec![FrontendLayer {
                    name: "Ink".to_string(),
                    visible: true,
                    locked: false,
                }]
            } else {
                sheet
                    .layers
                    .iter()
                    .map(|l| FrontendLayer {
                        name: l.name.clone(),
                        visible: l.visible,
                        locked: l.locked,
                    })
                    .collect()
            }
        })
        .collect()
}

fn extract_frontend_images(doc: &Document) -> Vec<FrontendImage> {
    let mut out = Vec::new();
    for sheet in &doc.sheets {
        for img in &sheet.images {
            if img.id.starts_with("template_bg_") || img.id.starts_with("img_template_bg_") {
                continue;
            }
            out.push(FrontendImage {
                id: img.id.clone(),
                sheet: img.sheet,
                x: img.x,
                y: img.y,
                width: img.width,
                height: img.height,
                data_url: img.data_url.clone(),
                layer: img.layer,
                above_ink: img.above_ink,
                z_order: img.z_order,
                latex: img.latex.clone(),
                latex_color: img.latex_color.clone(),
                vector_ap: img.vector_ap.clone(),
            });
        }
    }
    out
}

fn extract_frontend_texts(doc: &Document) -> Vec<FrontendText> {
    let mut out = Vec::new();
    for sheet in &doc.sheets {
        for txt in &sheet.text_objects {
            out.push(FrontendText {
                id: txt.id.clone(),
                sheet: txt.sheet,
                x: txt.x,
                y: txt.y,
                text: txt.text.clone(),
                font_size: txt.font_size,
                color: txt.color.clone(),
                bold: txt.bold,
                italic: txt.italic,
                width: txt.width,
                height: txt.height,
            });
        }
    }
    out
}

/// Extract page count, dimensions, table of contents, and encryption flag from
/// PDF bytes using PDFium (supporting optional password). Falls back to `PdfFile`.
pub(super) fn extract_pdf_meta_checked(
    bytes: &[u8],
    password: Option<&str>,
    state: &AppState,
) -> Result<(Vec<PageInfo>, Vec<inkwell_pdf::TocItem>, bool), String> {
    // Zero-copy trailer check (avoids cloning a 50–200 MB PDF just to test `/Encrypt`).
    let is_core_encrypted = inkwell_core::xref::ObjIndex::is_encrypted(bytes);
    let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
    if let Some(pdfium) = pdfium_guard.as_ref() {
        match pdfium.load_pdf_from_byte_slice(bytes, password) {
            Ok(doc) => {
                let n = doc.pages().len() as usize;
                // FPDF_GetPageSizeByIndexF reads the page box without loading or
                // parsing page content. Loading each page here cost ~0.7s on a
                // 33-page vector textbook and delayed the first paint; the fast
                // size API does the same work in ~1ms.
                let page_infos = (0..n)
                    .map(|i| {
                        let (w, h) = doc.pages()
                            .page_size(i as i32)
                            .map(|r| (r.width().value as f64, r.height().value as f64))
                            .unwrap_or((595.0, 842.0));
                        PageInfo { page_index: i, width_pt: w, height_pt: h, template: None, canvas: false, blank: false }
                    })
                    .collect();
                let outline = inkwell_pdf::extract_outline(&doc);
                return Ok((page_infos, outline, is_core_encrypted || password.is_some()));
            }
            Err(PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError)) => {
                return Err(if password.is_some() {
                    "WRONG_PASSWORD".to_string()
                } else {
                    "PASSWORD_REQUIRED".to_string()
                });
            }
            Err(e) => {
                eprintln!("[inkwell] PDFium failed to load PDF for metadata: {e:?}");
            }
        }
    } else {
        if is_core_encrypted {
            return Err("PASSWORD_REQUIRED".to_string());
        }
        eprintln!("[inkwell] PDFium not available — falling back to shallow reader for page info.");
    }

    // Fallback: use the shallow PdfFile reader (only works for unencrypted classic-xref PDFs)
    if let Ok(file) = PdfFile::open(bytes.to_vec()) {
        let n = file.page_count();
        let page_infos = (0..n)
            .map(|i| {
                let (w, h) = file.page_size_displayed_at(i).unwrap_or((595.0, 842.0));
                PageInfo { page_index: i, width_pt: w, height_pt: h, template: None, canvas: false, blank: false }
            })
            .collect();
        return Ok((page_infos, Vec::new(), false));
    }
    Ok((
        vec![PageInfo { page_index: 0, width_pt: 595.0, height_pt: 842.0, template: None, canvas: false, blank: false }],
        Vec::new(),
        is_core_encrypted,
    ))
}

/// Resolve the `/T` author string for BezierNotes annotations (explicit setting,
/// falling back to OS username).
pub(super) fn resolve_author_name(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            std::env::var("USER")
                .or_else(|_| std::env::var("USERNAME"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
}

/// Apply BezierNotes's default author and UTC timestamp to a `PdfFile` writer
/// before `write_document` / `write_document_flattened`.
pub(super) fn configure_pdf_writer(
    pdf_file: &mut PdfFile,
    author_name: Option<&str>,
) {
    pdf_file.set_author(resolve_author_name(author_name));
    let now_s = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .ok();
    pdf_file.set_timestamp(now_s);
}

#[cfg(test)]
/// PDFium is a process-global singleton, so tests that initialise it are
/// serialised here and stay correct under `cargo test`'s default parallelism.
static PDFIUM_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
pub(super) fn pdfium_test_guard() -> std::sync::MutexGuard<'static, ()> {
    PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod command_helper_tests {
    use super::*;

    #[test]
    fn parse_stroke_id_non_hex_32_char_falls_back_to_fnv_hash() {
        let a = "not_hex_stroke_id_exactly_32char";
        let b = "another_non_hex_id_exact_32chars";
        assert_eq!(a.len(), 32);
        assert_eq!(b.len(), 32);
        assert_ne!(parse_stroke_id(a), 0);
        assert_ne!(parse_stroke_id(b), 0);
        assert_ne!(parse_stroke_id(a), parse_stroke_id(b));
        assert_eq!(parse_stroke_id("0000000000000000000000000000002a"), 42);
    }

    #[test]
    fn wal_anchor_normalizes_open_pdf_bytes_scratch_paths() {
        let dir = Path::new("/tmp/beziernotes-scratch");
        let scratch = dir.join("inkwell-0123456789abcdef0123456789abcdef-4219-7-lecture.pdf");
        let anchor = dir.join("inkwell-0123456789abcdef0123456789abcdef-lecture.pdf");
        assert_eq!(wal_anchor_for_path(&scratch), anchor);
        assert_eq!(wal_path_for(&scratch), wal_path_for(&anchor));

        // Blank notes & regular user files stay untouched.
        let blank = dir.join("inkwell-blank-4219-123456-0-Untitled.pdf");
        assert_eq!(wal_anchor_for_path(&blank), blank);
        let regular = Path::new("/home/user/notes.pdf");
        assert_eq!(wal_anchor_for_path(regular), regular);
    }
}
