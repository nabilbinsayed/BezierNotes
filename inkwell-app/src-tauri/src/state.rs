use std::sync::{Arc, Mutex};
use std::sync::mpsc::Sender;
use std::collections::HashMap;
use inkwell_core::{Document, wal::WalEntry};
use std::path::PathBuf;
use inkwell_pdf::Pdfium;

pub enum WalOp {
    /// An entry plus the frontend journal sequence number it was sent with.
    Append(WalEntry, u64),
    Truncate(Option<std::sync::mpsc::SyncSender<()>>),
    /// After a save: drop the records its snapshot covered (seq <= n).
    TruncateThrough(u64, Option<std::sync::mpsc::SyncSender<()>>),
    /// Save As: preserve any records newer than `through_seq`, atomically move
    /// them to `dest`, switch this worker to `dest`, and clear the old WAL.
    Migrate {
        through_seq: Option<u64>,
        dest: PathBuf,
        ack: std::sync::mpsc::SyncSender<Result<usize, String>>,
    },
    /// "Don't Save" on quit: close the journal and set it aside (renamed, not
    /// deleted) so the next open of the document can offer to restore it.
    Shelve(Option<std::sync::mpsc::SyncSender<()>>),
    Close(Option<std::sync::mpsc::SyncSender<()>>),
}

pub type PageBoxRotate = (Option<[f64; 4]>, i32);

/// Shared zero-copy view of a prefix (or full slice) of an `Arc<Vec<u8>>`.
/// Lets `DocSession` serve `original_pdf_bytes` directly from `pdf_bytes` when
/// the file is `original + BezierNotes incremental update`, eliminating a full
/// duplicate copy of 10–200 MB PDFs in RAM.
#[derive(Clone)]
pub struct SharedPdfSlice {
    buf: Arc<Vec<u8>>,
    len: usize,
}

impl SharedPdfSlice {
    pub fn full(buf: Arc<Vec<u8>>) -> Self {
        let len = buf.len();
        Self { buf, len }
    }

    pub fn prefix(buf: Arc<Vec<u8>>, len: usize) -> Self {
        let clamped = len.min(buf.len());
        Self { buf, len: clamped }
    }

    pub fn as_slice(&self) -> &[u8] {
        &self.buf[..self.len]
    }

    pub fn len(&self) -> usize {
        self.len
    }
}

impl std::ops::Deref for SharedPdfSlice {
    type Target = [u8];
    fn deref(&self) -> &Self::Target {
        self.as_slice()
    }
}

pub struct CachedPageBitmap {
    pub page: u32,
    pub target_w: i32,
    pub target_h: i32,
    /// Optional opaque RGBA pixels for active sub-tile cropping. Atomic
    /// full-page renders immediately drop raw RGBA (6–38 MiB/page) after
    /// encoding the compact PNG (~150–450 KiB/page).
    pub rgba_bytes: Option<Arc<Vec<u8>>>,
    pub bitmap_w: u32,
    pub bitmap_h: u32,
    /// Fast lossless PNG encoding of the full page (counted in `current_bytes`).
    pub encoded_png: Arc<std::sync::OnceLock<Arc<Vec<u8>>>>,
    pub tracked_bytes: usize,
}

pub type CachedPageHit = (Arc<Vec<u8>>, u32, u32, Arc<std::sync::OnceLock<Arc<Vec<u8>>>>);

pub struct CachedPngPage {
    pub page: u32,
    pub target_w: i32,
    pub target_h: i32,
    pub png: Arc<Vec<u8>>,
}

pub struct PageBitmapLruCache {
    /// Transient raw RGBA full-page scratch buffers used ONLY for deep-zoom
    /// sub-tile cropping (`> 3072px` and `<= 4096px`). Kept separate from
    /// `png_entries` so a 30–47 MiB raw page never wipes out compact PNGs and
    /// two concurrent deep-zoom pages (Split View / straddling a page break)
    /// can coexist without thrashing PDFium.
    pub raw_entries: Vec<CachedPageBitmap>,
    pub raw_max_entries: usize,
    pub raw_current_bytes: usize,
    pub raw_max_bytes: usize,
    /// Compact lossless PNG full-page cache (~150–450 KiB per page).
    pub png_entries: Vec<CachedPngPage>,
    pub png_max_entries: usize,
    pub png_current_bytes: usize,
    pub png_max_bytes: usize,
}

impl PageBitmapLruCache {
    pub fn new(max_entries: usize) -> Self {
        Self {
            raw_entries: Vec::with_capacity(2),
            raw_max_entries: 2,
            raw_current_bytes: 0,
            // Fits two 4096px-capped deep-zoom raw RGBA pages (e.g. 2 × 30.6 MiB
            // A4 @ 202% HiDPI or 2 × 47.4 MiB) simultaneously while staying 0 B
            // during normal <= 3072px atomic PNG viewing.
            raw_max_bytes: 96 * 1024 * 1024,
            png_entries: Vec::with_capacity(max_entries.min(32)),
            png_max_entries: max_entries.max(1),
            png_current_bytes: 0,
            // Dedicated 16 MiB compact PNG cache (~35–80 pages), isolated from raw RGBA.
            png_max_bytes: 16 * 1024 * 1024,
        }
    }

    fn raw_entry_bytes(rgba: &Option<Arc<Vec<u8>>>, png: &std::sync::OnceLock<Arc<Vec<u8>>>) -> usize {
        let r = rgba.as_ref().map_or(0, |v| v.len());
        let p = png.get().map_or(0, |v| v.len());
        r + p
    }

    /// Look up a cached raw RGBA full-page bitmap (for sub-tile cropping).
    pub fn get(&mut self, page: u32, target_w: i32, target_h: i32) -> Option<CachedPageHit> {
        if let Some(pos) = self.raw_entries.iter().position(|c| {
            c.page == page && c.target_w == target_w && c.target_h == target_h && c.rgba_bytes.is_some()
        }) {
            let item = self.raw_entries.remove(pos);
            let rgba = item.rgba_bytes.as_ref()?.clone();
            let res = (rgba, item.bitmap_w, item.bitmap_h, item.encoded_png.clone());
            self.raw_entries.push(item);
            Some(res)
        } else {
            None
        }
    }

    /// Look up an already-encoded full-page PNG (checks compact PNG LRU first,
    /// then any raw entry that has already encoded its PNG).
    pub fn get_encoded_png(&mut self, page: u32, target_w: i32, target_h: i32) -> Option<Arc<Vec<u8>>> {
        if let Some(pos) = self.png_entries.iter().position(|c| {
            c.page == page && c.target_w == target_w && c.target_h == target_h
        }) {
            let item = self.png_entries.remove(pos);
            let png = item.png.clone();
            self.png_entries.push(item);
            return Some(png);
        }
        if let Some(pos) = self.raw_entries.iter().position(|c| {
            c.page == page
                && c.target_w == target_w
                && c.target_h == target_h
                && c.encoded_png.get().is_some()
        }) {
            let item = self.raw_entries.remove(pos);
            let png = item.encoded_png.get()?.clone();
            self.raw_entries.push(item);
            return Some(png);
        }
        None
    }

    pub fn put(&mut self, mut entry: CachedPageBitmap) {
        if entry.rgba_bytes.is_none() {
            if let Some(png) = entry.encoded_png.get().cloned() {
                self.put_png_only(
                    entry.page,
                    entry.target_w,
                    entry.target_h,
                    entry.bitmap_w,
                    entry.bitmap_h,
                    png,
                );
            }
            return;
        }
        if let Some(pos) = self.raw_entries.iter().position(|c| {
            c.page == entry.page && c.target_w == entry.target_w && c.target_h == entry.target_h
        }) {
            let old = self.raw_entries.remove(pos);
            self.raw_current_bytes = self.raw_current_bytes.saturating_sub(old.tracked_bytes);
        }
        let new_bytes = Self::raw_entry_bytes(&entry.rgba_bytes, &entry.encoded_png);
        entry.tracked_bytes = new_bytes;
        while !self.raw_entries.is_empty()
            && (self.raw_current_bytes + new_bytes > self.raw_max_bytes
                || self.raw_entries.len() >= self.raw_max_entries)
        {
            let evicted = self.raw_entries.remove(0);
            self.raw_current_bytes = self.raw_current_bytes.saturating_sub(evicted.tracked_bytes);
        }
        self.raw_current_bytes += new_bytes;
        self.raw_entries.push(entry);
    }

    /// Store a compact PNG-only full-page cache entry (no raw RGBA retained).
    pub fn put_png_only(
        &mut self,
        page: u32,
        target_w: i32,
        target_h: i32,
        _bitmap_w: u32,
        _bitmap_h: u32,
        png: Arc<Vec<u8>>,
    ) {
        if let Some(pos) = self.png_entries.iter().position(|c| {
            c.page == page && c.target_w == target_w && c.target_h == target_h
        }) {
            let old = self.png_entries.remove(pos);
            self.png_current_bytes = self.png_current_bytes.saturating_sub(old.png.len());
        }
        let new_bytes = png.len();
        while !self.png_entries.is_empty()
            && (self.png_current_bytes + new_bytes > self.png_max_bytes
                || self.png_entries.len() >= self.png_max_entries)
        {
            let evicted = self.png_entries.remove(0);
            self.png_current_bytes = self.png_current_bytes.saturating_sub(evicted.png.len());
        }
        self.png_current_bytes += new_bytes;
        self.png_entries.push(CachedPngPage {
            page,
            target_w,
            target_h,
            png,
        });
    }

    /// Drop raw RGBA buffers across all entries (keeping compact encoded PNGs)
    /// when a tab moves into the background.
    pub fn drop_raw_bitmaps(&mut self) {
        self.raw_entries.clear();
        self.raw_current_bytes = 0;
    }

    pub fn clear(&mut self) {
        self.raw_entries.clear();
        self.raw_current_bytes = 0;
        self.png_entries.clear();
        self.png_current_bytes = 0;
    }
}

/// Bounded LRU cache for extracted per-page text models (evicts least-recently-used
/// pages instead of clearing all entries at once on large PDFs).
pub struct PageTextLruCache {
    entries: Vec<(u32, Arc<inkwell_pdf::text::PageTextData>, usize)>,
    max_entries: usize,
    current_bytes: usize,
    max_bytes: usize,
}

impl PageTextLruCache {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: Vec::with_capacity(max_entries.min(64)),
            max_entries,
            current_bytes: 0,
            max_bytes,
        }
    }

    fn estimate_bytes(data: &inkwell_pdf::text::PageTextData) -> usize {
        // Text string + per-char bounding boxes + spans overhead.
        data.text.len()
            + data.chars.len() * std::mem::size_of::<inkwell_pdf::text::CharSpan>()
            + 256
    }

    pub fn get(&mut self, page: u32) -> Option<Arc<inkwell_pdf::text::PageTextData>> {
        if let Some(pos) = self.entries.iter().position(|(p, _, _)| *p == page) {
            let item = self.entries.remove(pos);
            let res = item.1.clone();
            self.entries.push(item);
            Some(res)
        } else {
            None
        }
    }

    pub fn put(&mut self, page: u32, data: Arc<inkwell_pdf::text::PageTextData>) {
        if let Some(pos) = self.entries.iter().position(|(p, _, _)| *p == page) {
            let (_, _, old_bytes) = self.entries.remove(pos);
            self.current_bytes = self.current_bytes.saturating_sub(old_bytes);
        }
        let est = Self::estimate_bytes(&data);
        while !self.entries.is_empty()
            && (self.current_bytes + est > self.max_bytes || self.entries.len() >= self.max_entries)
        {
            let (_, _, evicted_bytes) = self.entries.remove(0);
            self.current_bytes = self.current_bytes.saturating_sub(evicted_bytes);
        }
        self.current_bytes += est;
        self.entries.push((page, data, est));
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.current_bytes = 0;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InkLockKind {
    Encrypted,
    NewerFormat,
    CorruptSidecar,
}

pub struct DocSession {
    pub doc: Mutex<Option<Document>>,
    pub pdf_path: Mutex<Option<PathBuf>>,
    pub owned_temp_path: Mutex<Option<PathBuf>>,
    /// True when this session is an unsaved blank whiteboard note backed by a
    /// persistent scratch PDF (so Save triggers Save As and crash recovery
    /// restores it as an unsaved note).
    pub is_blank_note: std::sync::atomic::AtomicBool,
    /// Human-readable display title for crash-recovery restoration.
    pub display_title: Mutex<Option<String>>,
    pub pdf_bytes: Mutex<Option<Arc<Vec<u8>>>>,
    /// Password used to unlock an encrypted PDF for the active view-only session.
    pub pdf_password: Mutex<Option<String>>,
    /// Pristine bytes from the originally opened file when they diverge from a
    /// prefix of `pdf_bytes` (e.g. after a page-edit on an annotated file, or
    /// in unit tests that populate `original_pdf_bytes` directly). In normal
    /// open/save flows this stays `None` and `original_base_len` slices
    /// `pdf_bytes` with zero duplication.
    pub original_pdf_bytes: Mutex<Option<Arc<Vec<u8>>>>,
    /// When `original_pdf_bytes` is `None` and this is non-zero, the original
    /// base PDF is `&pdf_bytes[..original_base_len]`.
    pub original_base_len: std::sync::atomic::AtomicUsize,
    pub wal: Mutex<Option<Sender<WalOp>>>,
    /// Multi-page in-memory LRU cache for rendered full-page PDFium bitmaps
    /// to avoid redundant page rasterization across tiles on active/split/adjacent pages.
    pub page_bitmap_cache: Mutex<PageBitmapLruCache>,
    /// Memoized per-page text model (chars, lines, spans) so text selection,
    /// span lookups and full-document search never re-parse the PDF.
    pub page_text_cache: Mutex<PageTextLruCache>,
    /// Cached `(page_box, rotate)` per 0-based page index extracted once from
    /// `PdfFile`, avoiding cloning/parsing the full PDF on every text/link query.
    pub page_box_rotate_cache: Mutex<HashMap<usize, PageBoxRotate>>,
    /// Number of in-flight visible-tile renders. Idle page prefetch checks this
    /// and yields immediately so it can never stall a tile the user is waiting on.
    pub active_tile_renders: Arc<std::sync::atomic::AtomicUsize>,
    /// Monotonic viewport render epoch sent by the frontend on visible page
    /// changes so stale off-screen render jobs are dropped before touching PDFium.
    pub render_epoch: Arc<std::sync::atomic::AtomicU64>,
    /// Pre-extracted page dimensions (width_pt, height_pt) for instant tile bounds calculation.
    pub page_dimensions: Mutex<HashMap<u32, (f64, f64)>>,
    /// Snapshot of the on-disk (modified_time, file_len) of the open document.
    /// Used to detect changes made by cloud sync or other applications.
    pub doc_disk_stamp: Mutex<Option<(std::time::SystemTime, u64)>>,
    pub is_dirty: std::sync::atomic::AtomicBool,
    /// Incremented when a save starts. A save whose number is no longer the
    /// latest skips its disk write, so an older snapshot can never land on
    /// disk after a newer one.
    pub save_generation: std::sync::atomic::AtomicU64,
    /// Held from a save's snapshot to its publish, and by page edits, so
    /// the two never interleave. Inking does not take it.
    pub save_lock: Mutex<()>,
    /// Highest frontend journal sequence number seen. A save leaves the
    /// document dirty when this has moved past its snapshot.
    pub journal_seq_hi: std::sync::atomic::AtomicU64,
    /// Set when the open file carries BezierNotes ink this build could not
    /// read (newer format, or a damaged sidecar), or is an encrypted PDF.
    /// While set, mutations are blocked.
    pub ink_locked: Mutex<Option<String>>,
    /// Classification of the active `ink_locked` reason so re-encrypting an
    /// encrypted PDF is permitted while `NewerFormat` / `CorruptSidecar` stay blocked.
    pub ink_lock_kind: Mutex<Option<InkLockKind>>,
    /// Set when fallback recovery imported third-party annotations lacking
    /// `/Inkw_Sid`, so tile rendering and saves replace them cleanly without duplication.
    pub replace_imported_ink: std::sync::atomic::AtomicBool,
    /// Set when the open PDF carried a readable BezierNotes sidecar (or has been
    /// saved by BezierNotes in this session). Only then should tile rendering
    /// strip BezierNotes Layer 2 annotations (`bn_*` / `BezierNotes`) to avoid
    /// double-drawing over the live frontend canvas.
    pub has_own_sidecar: std::sync::atomic::AtomicBool,
}

impl Default for DocSession {
    fn default() -> Self {
        Self {
            doc: Mutex::new(None),
            pdf_path: Mutex::new(None),
            owned_temp_path: Mutex::new(None),
            is_blank_note: std::sync::atomic::AtomicBool::new(false),
            display_title: Mutex::new(None),
            pdf_bytes: Mutex::new(None),
            pdf_password: Mutex::new(None),
            original_pdf_bytes: Mutex::new(None),
            original_base_len: std::sync::atomic::AtomicUsize::new(0),
            wal: Mutex::new(None),
            page_bitmap_cache: Mutex::new(PageBitmapLruCache::new(32)),
            page_text_cache: Mutex::new(PageTextLruCache::new(128, 8 * 1024 * 1024)),
            page_box_rotate_cache: Mutex::new(HashMap::new()),
            active_tile_renders: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            render_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            page_dimensions: Mutex::new(HashMap::new()),
            doc_disk_stamp: Mutex::new(None),
            is_dirty: std::sync::atomic::AtomicBool::new(false),
            save_generation: std::sync::atomic::AtomicU64::new(0),
            save_lock: Mutex::new(()),
            journal_seq_hi: std::sync::atomic::AtomicU64::new(0),
            ink_locked: Mutex::new(None),
            ink_lock_kind: Mutex::new(None),
            replace_imported_ink: std::sync::atomic::AtomicBool::new(false),
            has_own_sidecar: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

impl DocSession {
    /// Flush and close the active WAL worker (if any), waiting up to `timeout`
    /// for its file handle to be dropped.
    pub fn close_wal_and_wait(&self, timeout: std::time::Duration) {
        if let Ok(mut g) = self.wal.lock() {
            if let Some(tx) = g.take() {
                let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
                if tx.send(WalOp::Close(Some(ack_tx))).is_ok() {
                    let _ = ack_rx.recv_timeout(timeout);
                }
            }
        }
    }

    /// Close and shelve the session WAL ("Don't Save" on quit), waiting up to `timeout`.
    pub fn shelve_wal_and_wait(&self, timeout: std::time::Duration) {
        if let Ok(mut g) = self.wal.lock() {
            if let Some(tx) = g.take() {
                let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
                if tx.send(WalOp::Shelve(Some(ack_tx))).is_ok() {
                    let _ = ack_rx.recv_timeout(timeout);
                }
            }
        }
    }

    /// Remember the current on-disk stamp for `path` so our own save/load can
    /// never be reported back to the user as an external modification.
    pub fn record_disk_stamp(&self, path: &std::path::Path) {
        let stamp = disk_stamp_for(path);
        if let Ok(mut guard) = self.doc_disk_stamp.lock() {
            *guard = stamp;
        }
    }

    /// Clear the tracked disk stamp (no document open).
    pub fn clear_disk_stamp(&self) {
        if let Ok(mut guard) = self.doc_disk_stamp.lock() {
            *guard = None;
        }
    }

    /// Store `pdf` as the session's live PDF bytes where `&pdf[..base_len]` is
    /// the original base PDF. Shares a single `Arc<Vec<u8>>` allocation (zero
    /// duplicate buffer) and returns any previously held `pdf_bytes` pointer so
    /// the caller can evict it from the PDFium `RenderWorker`.
    pub fn set_pdf_bytes_shared_base(&self, pdf: Arc<Vec<u8>>, base_len: usize) -> Option<usize> {
        let clamped = base_len.min(pdf.len());
        let prev_ptr = {
            let mut g = self.pdf_bytes.lock().unwrap_or_else(|e| e.into_inner());
            let old = g.take().map(|b| b.as_ptr() as usize);
            *g = Some(pdf);
            old
        };
        *self.original_pdf_bytes.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.original_base_len.store(clamped, std::sync::atomic::Ordering::Release);
        prev_ptr
    }

    /// Return the session's original base PDF bytes as a zero-copy `SharedPdfSlice`.
    /// Checks an explicit `original_pdf_bytes` override first (backward-compatible
    /// with divergent page edits and tests), then falls back to the prefix of
    /// `pdf_bytes` recorded by `original_base_len`.
    pub fn original_pdf_slice(&self) -> Option<SharedPdfSlice> {
        if let Some(orig) = self
            .original_pdf_bytes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Some(SharedPdfSlice::full(orig));
        }
        let pdf = self
            .pdf_bytes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()?;
        let base_len = self.original_base_len.load(std::sync::atomic::Ordering::Acquire);
        let len = if base_len > 0 { base_len.min(pdf.len()) } else { pdf.len() };
        Some(SharedPdfSlice::prefix(pdf, len))
    }

    /// Clear both `pdf_bytes` and `original_pdf_bytes`, returning the old
    /// `pdf_bytes` pointer (if any) for `RenderWorker` eviction.
    pub fn clear_pdf_bytes(&self) -> Option<usize> {
        let prev_ptr = self
            .pdf_bytes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .map(|b| b.as_ptr() as usize);
        *self.original_pdf_bytes.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.original_base_len.store(0, std::sync::atomic::Ordering::Release);
        prev_ptr
    }

    /// Drop every derived per-page cache (rasterized bitmaps + extracted text).
    /// Must be called on document load, page insertion/deletion/rotation and
    /// session switches so no stale page content can ever be served.
    pub fn clear_page_caches(&self) {
        if let Ok(mut cache) = self.page_bitmap_cache.lock() {
            cache.clear();
        }
        if let Ok(mut cache) = self.page_text_cache.lock() {
            cache.clear();
        }
        if let Ok(mut cache) = self.page_box_rotate_cache.lock() {
            cache.clear();
        }
        crate::trim_allocator();
    }

    /// Set or clear the session's ink lock reason and classification.
    pub fn set_ink_lock(&self, lock: Option<(InkLockKind, String)>) {
        match lock {
            Some((kind, reason)) => {
                *self.ink_locked.lock().unwrap_or_else(|e| e.into_inner()) = Some(reason);
                *self.ink_lock_kind.lock().unwrap_or_else(|e| e.into_inner()) = Some(kind);
            }
            None => {
                *self.ink_locked.lock().unwrap_or_else(|e| e.into_inner()) = None;
                *self.ink_lock_kind.lock().unwrap_or_else(|e| e.into_inner()) = None;
            }
        }
    }

    /// Zero and drop any stored PDF decryption password.
    pub fn clear_password(&self) {
        let mut g = self.pdf_password.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pw) = g.take() {
            let mut bytes = pw.into_bytes();
            bytes.fill(0);
        }
    }

    /// Remove and clear any session-owned scratch PDF file.
    pub fn cleanup_owned_temp(&self) {
        let prev = self.owned_temp_path.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(p) = prev {
            let _ = std::fs::remove_file(p);
        }
    }

    /// Replace the tracked session-owned scratch PDF path, removing any previous
    /// distinct scratch file first.
    pub fn set_owned_temp_path(&self, next: Option<PathBuf>) {
        let prev = {
            let mut g = self.owned_temp_path.lock().unwrap_or_else(|e| e.into_inner());
            let old = g.take();
            *g = next.clone();
            old
        };
        if let Some(p) = prev {
            if next.as_ref() != Some(&p) {
                let _ = std::fs::remove_file(p);
            }
        }
    }
}

pub struct AppState {
    /// Open document sessions keyed by opaque session id (`"primary"`, `"doc-2"`, ...).
    pub sessions: Mutex<HashMap<String, Arc<DocSession>>>,
    /// Currently active foreground session id.
    pub active_session_id: Mutex<String>,
    /// Monotonic counter for generating unique session ids.
    pub next_session_nonce: std::sync::atomic::AtomicU64,
    /// Cached PDFium instance — initialized once at startup.
    /// All commands borrow this instead of calling init_pdfium() per call.
    pub pdfium: Arc<Mutex<Option<Pdfium>>>,
    /// This installation, for the clocks a save stamps (Plan 091). Loaded
    /// from the config dir at startup; a per-launch one until then.
    pub device: Mutex<inkwell_core::clock::DeviceIdentity>,
    /// Signals journal open/append/trim/shelve failures to the frontend once
    /// per incident (Plan 101).
    pub journal_alarm: Arc<JournalAlarm>,
    /// Prevents spawning overlapping native "Save Changes?" quit dialogs when
    /// CloseRequested arrives repeatedly while one prompt is already visible.
    pub close_prompt_open: std::sync::atomic::AtomicBool,
    /// Latest window size/position observed during the session; flushed on close.
    pub window_geometry: Mutex<Option<WindowGeometry>>,
    /// Stop flag for the active Linux evdev stylus worker thread, so closing or
    /// restarting stops the previous worker cleanly (B8).
    pub stylus_stop: Mutex<Option<Arc<std::sync::atomic::AtomicBool>>>,
    /// Shared hub delivering both zero-config GTK3/GDK3 compositor stylus events
    /// (Wayland `zwp_tablet_v2` / X11 `XInput2`) and optional evdev samples.
    pub stylus_hub: Arc<crate::stylus_linux::StylusHub>,
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct WindowGeometry {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
}

/// Raised when the crash journal cannot be opened or written. The first
/// raise after a `clear` is sent to the frontend as a `journal-problem`
/// event; every raise is logged.
#[derive(Default)]
pub struct JournalAlarm {
    raised: std::sync::atomic::AtomicBool,
    app: Mutex<Option<tauri::AppHandle>>,
}

impl JournalAlarm {
    pub fn attach(&self, app: tauri::AppHandle) {
        if let Ok(mut guard) = self.app.lock() {
            *guard = Some(app);
        }
    }

    pub fn raise(&self, why: &str) {
        use std::sync::atomic::Ordering;
        use tauri::Emitter;
        eprintln!("[inkwell] Journal problem: {why}");
        if !self.raised.swap(true, Ordering::AcqRel) {
            if let Ok(guard) = self.app.lock() {
                if let Some(app) = guard.as_ref() {
                    let _ = app.emit("journal-problem", why.to_string());
                }
            }
        }
    }

    pub fn clear(&self) {
        self.raised.store(false, std::sync::atomic::Ordering::Release);
    }

    #[cfg(test)]
    pub fn is_raised(&self) -> bool {
        self.raised.load(std::sync::atomic::Ordering::Acquire)
    }
}

impl Default for AppState {
    fn default() -> Self {
        let mut sessions = HashMap::new();
        sessions.insert("primary".to_string(), Arc::new(DocSession::default()));
        Self {
            sessions: Mutex::new(sessions),
            active_session_id: Mutex::new("primary".to_string()),
            next_session_nonce: std::sync::atomic::AtomicU64::new(2),
            pdfium: Arc::new(Mutex::new(None)),
            device: Mutex::new(crate::device::generate()),
            journal_alarm: Arc::new(JournalAlarm::default()),
            close_prompt_open: std::sync::atomic::AtomicBool::new(false),
            window_geometry: Mutex::new(None),
            stylus_stop: Mutex::new(None),
            stylus_hub: Arc::new(crate::stylus_linux::StylusHub::default()),
        }
    }
}

impl AppState {
    /// Return the active foreground session id.
    pub fn active_session_id(&self) -> String {
        self.active_session_id
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    /// Lookup `doc_id` if provided, otherwise return (or lazily create) the
    /// active foreground session.
    pub fn session(&self, doc_id: Option<&str>) -> Arc<DocSession> {
        let target_id = doc_id
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| self.active_session_id());
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(target_id)
            .or_insert_with(|| Arc::new(DocSession::default()))
            .clone()
    }

    /// Lookup an explicit `doc_id` without resurrecting closed or unknown sessions.
    /// When `doc_id` is `None` or empty, returns the active foreground session.
    pub fn existing_session(&self, doc_id: Option<&str>) -> Result<Arc<DocSession>, String> {
        if let Some(id) = doc_id.map(str::trim).filter(|s| !s.is_empty()) {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.get(id)
                .cloned()
                .ok_or_else(|| format!("Unknown session: {id}"))
        } else {
            Ok(self.session(None))
        }
    }

    /// Return the active foreground session.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn active_session(&self) -> Arc<DocSession> {
        self.session(None)
    }

    /// Allocate and activate a fresh `DocSession`, returning `(session_id, session)`.
    pub fn create_session(&self) -> (String, Arc<DocSession>) {
        let nonce = self.next_session_nonce.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        let id = format!("doc-{nonce}");
        let sess = Arc::new(DocSession::default());
        {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.insert(id.clone(), sess.clone());
        }
        {
            let mut active = self.active_session_id.lock().unwrap_or_else(|e| e.into_inner());
            *active = id.clone();
        }
        (id, sess)
    }

    /// Switch the active foreground session to an existing `id`.
    pub fn activate_session(&self, id: &str) -> Result<Arc<DocSession>, String> {
        let (sess, others): (Arc<DocSession>, Vec<Arc<DocSession>>) = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let target = map.get(id).cloned().ok_or_else(|| format!("Unknown session: {id}"))?;
            let bg = map
                .iter()
                .filter(|(k, _)| k.as_str() != id)
                .map(|(_, v)| v.clone())
                .collect();
            (target, bg)
        };
        let mut active = self.active_session_id.lock().unwrap_or_else(|e| e.into_inner());
        *active = id.to_string();
        drop(active);
        // Trim raw RGBA caches on background tabs while keeping compact PNGs.
        for bg in others {
            if let Ok(mut cache) = bg.page_bitmap_cache.lock() {
                cache.drop_raw_bitmaps();
            }
        }
        Ok(sess)
    }

    /// Close a specific session, shutting down its WAL and clearing caches.
    pub fn close_session(&self, id: &str, timeout: std::time::Duration) -> bool {
        let removed = {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let entry = map.remove(id);
            if map.is_empty() {
                map.insert("primary".to_string(), Arc::new(DocSession::default()));
            }
            entry
        };
        let remaining_id = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if map.contains_key(&self.active_session_id()) {
                None
            } else {
                map.keys().next().cloned()
            }
        };
        if let Some(next_id) = remaining_id {
            let mut active = self.active_session_id.lock().unwrap_or_else(|e| e.into_inner());
            *active = next_id;
        }
        if let Some(sess) = removed {
            // Bump save_generation and synchronize with save_lock (with sessions mutex
            // dropped) so any in-flight save aborts before we close WAL and clear state.
            sess.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            let _save_guard = sess.save_lock.lock().unwrap_or_else(|e| e.into_inner());
            sess.close_wal_and_wait(timeout);
            sess.is_dirty.store(false, std::sync::atomic::Ordering::Release);
            sess.journal_seq_hi.store(0, std::sync::atomic::Ordering::Release);
            sess.set_ink_lock(None);
            sess.clear_password();
            sess.cleanup_owned_temp();
            sess.clear_pdf_bytes();
            sess.clear_page_caches();
            sess.clear_disk_stamp();
            crate::trim_allocator();
            true
        } else {
            false
        }
    }

    /// True if any open session has unsaved changes.
    pub fn any_session_dirty(&self) -> bool {
        let sessions: Vec<Arc<DocSession>> = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.values().cloned().collect()
        };
        sessions
            .iter()
            .any(|s| s.is_dirty.load(std::sync::atomic::Ordering::Acquire))
    }

    /// Signal any running Linux stylus worker thread to exit cleanly.
    pub fn stop_stylus_stream(&self) {
        self.stylus_hub.clear_channel();
        if let Ok(mut g) = self.stylus_stop.lock() {
            if let Some(flag) = g.take() {
                flag.store(false, std::sync::atomic::Ordering::Release);
            }
        }
    }

    /// Flush and close the WAL workers across all open sessions.
    pub fn close_wal_and_wait(&self, timeout: std::time::Duration) {
        let sessions: Vec<Arc<DocSession>> = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.values().cloned().collect()
        };
        for sess in sessions {
            sess.close_wal_and_wait(timeout);
        }
    }

    /// Close and shelve all dirty/active session WALs ("Don't Save" on quit).
    pub fn shelve_all_wals_and_wait(&self, timeout: std::time::Duration) {
        let sessions: Vec<Arc<DocSession>> = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.values().cloned().collect()
        };
        for sess in sessions {
            sess.shelve_wal_and_wait(timeout);
        }
    }

    /// Clean up all session-owned scratch PDF files and clear in-memory passwords.
    pub fn cleanup_all_owned_temps(&self) {
        let sessions: Vec<Arc<DocSession>> = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.values().cloned().collect()
        };
        for sess in sessions {
            sess.clear_password();
            sess.cleanup_owned_temp();
        }
    }
}

/// Current `(modified_time, file_len)` stamp for `path`, or `None` when the
/// file is missing/unreadable. Used to detect out-of-band modifications.
pub fn disk_stamp_for(path: &std::path::Path) -> Option<(std::time::SystemTime, u64)> {
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.modified().ok()?, metadata.len()))
}

#[cfg(test)]
mod disk_stamp_tests {
    use super::*;

    #[test]
    fn stamp_changes_when_the_file_is_modified_externally() {
        let dir = std::env::temp_dir().join(format!("inkwell-stamp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("document.pdf");
        std::fs::write(&path, b"%PDF-1.4\n").expect("write");
        let first = disk_stamp_for(&path).expect("first stamp");

        std::fs::write(&path, b"%PDF-1.4\n% externally changed\n").expect("rewrite");
        let second = disk_stamp_for(&path).expect("second stamp");
        assert_ne!(first, second, "an external write must change the stamp");

        // Stabilises once nothing else touches the file.
        let third = disk_stamp_for(&path).expect("third stamp");
        assert_eq!(second, third);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_files_have_no_stamp() {
        let path = std::env::temp_dir().join("inkwell-definitely-missing-stamp.pdf");
        let _ = std::fs::remove_file(&path);
        assert!(disk_stamp_for(&path).is_none());
    }

    #[test]
    fn existing_session_rejects_unknown_closed_id() {
        let state = AppState::default();
        let (id, _sess) = state.create_session();
        assert!(state.existing_session(Some(&id)).is_ok());
        assert!(state.close_session(&id, std::time::Duration::from_millis(20)));
        let err = state
            .existing_session(Some(&id))
            .err()
            .expect("closed session id must not resurrect");
        assert!(err.contains("Unknown session"));
    }

    #[test]
    fn close_session_aborts_stale_save_generation() {
        let state = AppState::default();
        let (id, sess) = state.create_session();
        let gen_before = sess.save_generation.load(std::sync::atomic::Ordering::Acquire);
        sess.journal_seq_hi.store(7, std::sync::atomic::Ordering::Release);
        assert!(state.close_session(&id, std::time::Duration::from_millis(20)));
        assert_eq!(
            sess.save_generation.load(std::sync::atomic::Ordering::Acquire),
            gen_before + 1
        );
        assert_eq!(
            sess.journal_seq_hi.load(std::sync::atomic::Ordering::Acquire),
            0
        );
    }

    #[test]
    fn shared_pdf_slice_avoids_duplicate_original_allocation() {
        let sess = DocSession::default();
        let combined = Arc::new(b"%PDF-1.7\nbase-body\n%%EOF\n%incremental".to_vec());
        let base_len = b"%PDF-1.7\nbase-body\n%%EOF".len();
        sess.set_pdf_bytes_shared_base(combined.clone(), base_len);
        assert!(sess.original_pdf_bytes.lock().unwrap().is_none());
        let slice = sess.original_pdf_slice().expect("shared slice");
        assert_eq!(slice.as_slice(), b"%PDF-1.7\nbase-body\n%%EOF");
        assert_eq!(slice.len(), base_len);
    }

    #[test]
    fn page_bitmap_cache_caps_raw_rgba_and_retains_png_only_entries() {
        let mut cache = PageBitmapLruCache::new(16);
        // Seed compact PNG entries first.
        cache.put_png_only(9, 1000, 1400, 1000, 1400, Arc::new(vec![1, 2, 3, 4]));
        cache.put_png_only(10, 1000, 1400, 1000, 1400, Arc::new(vec![5, 6, 7, 8]));

        // Insert two large 32 MiB deep-zoom raw RGBA pages (64 MiB combined):
        // both must coexist for concurrent Split/Facing sub-tile cropping AND
        // must NOT evict compact PNGs.
        let big_page = 32 * 1024 * 1024;
        for p in 0..2u32 {
            cache.put(CachedPageBitmap {
                page: p,
                target_w: 2380,
                target_h: 3368,
                rgba_bytes: Some(Arc::new(vec![255u8; big_page])),
                bitmap_w: 2380,
                bitmap_h: 3368,
                encoded_png: Arc::new(std::sync::OnceLock::new()),
                tracked_bytes: 0,
            });
        }
        assert_eq!(cache.raw_entries.len(), 2, "2 deep-zoom pages must coexist without PDFium thrash");
        assert!(cache.get(0, 2380, 3368).is_some());
        assert!(cache.get(1, 2380, 3368).is_some());
        assert_eq!(
            cache.get_encoded_png(9, 1000, 1400).unwrap().as_slice(),
            &[1, 2, 3, 4],
            "large raw RGBA pages must never wipe compact PNG cache"
        );
        assert_eq!(cache.get_encoded_png(10, 1000, 1400).unwrap().as_slice(), &[5, 6, 7, 8]);

        // A 3rd raw RGBA page evicts the oldest raw page, capping raw count at 2.
        cache.put(CachedPageBitmap {
            page: 2,
            target_w: 2380,
            target_h: 3368,
            rgba_bytes: Some(Arc::new(vec![255u8; big_page])),
            bitmap_w: 2380,
            bitmap_h: 3368,
            encoded_png: Arc::new(std::sync::OnceLock::new()),
            tracked_bytes: 0,
        });
        assert_eq!(cache.raw_entries.len(), 2, "raw RGBA cache must stay capped at <= 2 pages");
        assert!(cache.get(0, 2380, 3368).is_none());

        // Background trim drops all raw RGBA while preserving compact PNGs.
        cache.drop_raw_bitmaps();
        assert_eq!(cache.raw_entries.len(), 0);
        assert_eq!(cache.raw_current_bytes, 0);
        assert!(cache.get_encoded_png(9, 1000, 1400).is_some(), "compact PNG survives background trim");
    }
}
