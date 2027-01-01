//! Write-ahead log: the thing that stops you losing work, without hammering
//! your cloud sync folder.
//!
//! Google Drive re-uploads an entire file on every change. Autosaving a 40 MB
//! PDF every ten seconds is user-hostile. So: every committed stroke appends a
//! few hundred bytes to a local journal (instant, fsynced), and the PDF itself
//! is only rewritten when the user actually pauses. On crash, the journal is
//! replayed. Zero data loss, zero sync thrash.
//!
//! Record layout, little-endian:
//!   u8    kind        1 = stroke added, 2 = stroke removed
//!   u32   payload len
//!   ..    payload
//!   u32   checksum of payload
//!
//! A torn final record fails its checksum and replay stops there, keeping
//! everything before it. Partial writes can never poison earlier entries.

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

use crate::codec;
use crate::ink::Stroke;

const KIND_ADD_LEGACY: u8 = 1;
const KIND_REMOVE: u8 = 2;
const KIND_ADD: u8 = 3;
const KIND_PAGE_INSERT: u8 = 4;
const KIND_PAGE_DELETE: u8 = 5;
const KIND_PAGE_REORDER: u8 = 6;
const KIND_PAGE_ROTATE: u8 = 7;
const KIND_IMAGE_ADD: u8 = 8;
const KIND_IMAGE_REMOVE: u8 = 9;
const KIND_TEXT_UPSERT: u8 = 10;
const KIND_TEXT_REMOVE: u8 = 11;
const KIND_SHAPE_UPSERT: u8 = 12;
const KIND_SHAPE_REMOVE: u8 = 13;
const KIND_FIELD_VALUE: u8 = 14;
const KIND_CANVAS_ADDED: u8 = 15;
const KIND_CANVAS_REMOVED: u8 = 16;
const KIND_CANVAS_INSERTED: u8 = 17;
const KIND_PAGE_DUPLICATE: u8 = 18;
const KIND_ADD_V2: u8 = 19;
const KIND_SHEET_LAYERS: u8 = 20;
const KIND_PAGE_MARGIN: u8 = 21;

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum WalEntry {
    Added {
        sheet: usize,
        stroke: Stroke,
    },
    Removed(u128),
    PageInserted {
        index: usize,
        width_pt: f64,
        height_pt: f64,
    },
    PageDeleted {
        index: usize,
    },
    PageReordered {
        from_index: usize,
        to_index: usize,
    },
    PageRotated {
        index: usize,
        clockwise: bool,
    },
    PageMarginExpanded {
        index: usize,
        left_pt: f64,
        right_pt: f64,
    },
    ImageAdded {
        sheet: usize,
        id: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        data_url: String,
        #[serde(default)]
        layer: usize,
        #[serde(default)]
        above_ink: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        z_order: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        latex: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        latex_color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        vector_ap: Option<crate::doc::VectorAppearance>,
    },
    ImageRemoved {
        id: String,
    },
    TextUpsert {
        sheet: usize,
        id: String,
        x: f64,
        y: f64,
        text: String,
        font_size: f64,
        color: String,
        bold: bool,
        italic: bool,
        width: f64,
        height: f64,
    },
    TextRemoved {
        id: String,
    },
    /// Plan 095: a shape created or edited (carries its sheet).
    ShapeUpsert {
        shape: crate::shape::ShapeObject,
    },
    ShapeRemoved {
        id: String,
    },
    /// Plan 096: a form field's value set.
    FieldValue {
        name: String,
        value: String,
    },
    /// Plan 097: an infinite canvas sheet appended.
    CanvasAdded,
    /// Plan 097: the canvas sheet at `index` removed.
    CanvasRemoved {
        index: usize,
    },
    /// Wave 0: an infinite canvas sheet inserted at `index` (e.g. undo of canvas delete).
    CanvasInserted {
        index: usize,
    },
    /// Plan 100: the page at `index` copied to `index + 1` (its ink follows as
    /// ordinary `Added` / `ImageAdded` / `TextUpsert` records).
    PageDuplicated {
        index: usize,
    },
    /// Stroke commit carrying explicit layer index, z-order, and/or text markup
    /// metadata so crash recovery preserves stacking & layer placement.
    AddedV2 {
        sheet: usize,
        stroke: Stroke,
        #[serde(default)]
        layer: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        z_order: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text_markup: Option<crate::doc::TextMarkupMeta>,
    },
    /// Per-sheet layer metadata (names, visibility, lock flags) persisted to WAL.
    SheetLayersSet {
        sheet: usize,
        layers: Vec<crate::doc::Layer>,
    },
}

pub struct Wal {
    path: PathBuf,
    file: File,
    records: u64,
    /// The frontend's journal sequence number for each intact record in the
    /// file, in order. Records already in the file when it was opened (crash
    /// leftovers, replayed into the document at open) get 0, i.e. "covered by
    /// any save". See `truncate_through`.
    seqs: Vec<u64>,
    /// Byte length up through the last intact, synced record.
    good_len: u64,
}

/// Byte spans of the intact records in a journal buffer, in order. A torn or
/// corrupt record ends the scan, exactly like `replay`.
fn record_spans(buf: &[u8]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 5 <= buf.len() {
        let len = u32::from_le_bytes([buf[i + 1], buf[i + 2], buf[i + 3], buf[i + 4]]) as usize;
        let ps = i + 5;
        let Some(pe) = ps.checked_add(len) else { break };
        let Some(ce) = pe.checked_add(4) else { break };
        if ce > buf.len() {
            break;
        }
        let want = u32::from_le_bytes([buf[pe], buf[pe + 1], buf[pe + 2], buf[pe + 3]]);
        if checksum(&buf[ps..pe]) != want {
            break;
        }
        out.push((i, ce));
        i = ce;
    }
    out
}

fn checksum(b: &[u8]) -> u32 {
    // FNV-1a. Not cryptographic; we only need to detect a torn tail.
    let mut h: u32 = 0x811C_9DC5;
    for &x in b {
        h ^= x as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

impl Wal {
    /// Open (creating if needed) the journal for a document.
    ///
    /// Keep this OUT of the user's synced folder -- a temp dir keyed by a hash of
    /// the document path is the right home, so the Drive folder stays clean.
    pub fn open(path: impl AsRef<Path>) -> std::io::Result<Self> {
        let path = path.as_ref().to_path_buf();
        let (existing, good_end) = match std::fs::read(&path) {
            Ok(buf) => {
                let spans = record_spans(&buf);
                let end = spans.last().map_or(0, |s| s.1);
                if end < buf.len() {
                    let f = OpenOptions::new().write(true).open(&path)?;
                    f.set_len(end as u64)?;
                    f.sync_all()?;
                }
                (spans.len(), end as u64)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (0, 0),
            Err(e) => return Err(e),
        };
        let file = OpenOptions::new().create(true).read(true).append(true).open(&path)?;
        Ok(Self {
            path,
            file,
            records: existing as u64,
            seqs: vec![0; existing],
            good_len: good_end,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn records_written(&self) -> u64 {
        self.records
    }

    pub fn append(&mut self, entry: &WalEntry) -> std::io::Result<()> {
        self.append_seq(entry, 0)
    }

    /// Append `entry`, remembering the frontend journal sequence number `seq`
    /// it was sent with, so `truncate_through` can tell which records a save
    /// already covers no matter in which order the IPC calls arrived.
    pub fn append_seq(&mut self, entry: &WalEntry, seq: u64) -> std::io::Result<()> {
        let (kind, payload) = match entry {
            WalEntry::Added { sheet, stroke } => {
                let mut p = Vec::new();
                p.extend_from_slice(&(*sheet as u32).to_le_bytes());
                p.extend_from_slice(&codec::encode(std::slice::from_ref(stroke)));
                (KIND_ADD, p)
            }
            WalEntry::Removed(id) => (KIND_REMOVE, id.to_be_bytes().to_vec()),
            WalEntry::PageInserted { index, width_pt, height_pt } => {
                let mut p = Vec::with_capacity(20);
                p.extend_from_slice(&(*index as u32).to_le_bytes());
                p.extend_from_slice(&width_pt.to_le_bytes());
                p.extend_from_slice(&height_pt.to_le_bytes());
                (KIND_PAGE_INSERT, p)
            }
            WalEntry::PageDeleted { index } => {
                let mut p = Vec::with_capacity(4);
                p.extend_from_slice(&(*index as u32).to_le_bytes());
                (KIND_PAGE_DELETE, p)
            }
            WalEntry::PageReordered { from_index, to_index } => {
                let mut p = Vec::with_capacity(8);
                p.extend_from_slice(&(*from_index as u32).to_le_bytes());
                p.extend_from_slice(&(*to_index as u32).to_le_bytes());
                (KIND_PAGE_REORDER, p)
            }
            WalEntry::PageRotated { index, clockwise } => {
                let mut p = Vec::with_capacity(5);
                p.extend_from_slice(&(*index as u32).to_le_bytes());
                p.push(if *clockwise { 1 } else { 0 });
                (KIND_PAGE_ROTATE, p)
            }
            WalEntry::ImageAdded { .. }
            | WalEntry::ImageRemoved { .. }
            | WalEntry::TextUpsert { .. }
            | WalEntry::TextRemoved { .. }
            | WalEntry::ShapeUpsert { .. }
            | WalEntry::ShapeRemoved { .. }
            | WalEntry::FieldValue { .. }
            | WalEntry::CanvasAdded
            | WalEntry::CanvasRemoved { .. }
            | WalEntry::CanvasInserted { .. }
            | WalEntry::PageDuplicated { .. }
            | WalEntry::AddedV2 { .. }
            | WalEntry::SheetLayersSet { .. }
            | WalEntry::PageMarginExpanded { .. } => {
                let kind = match entry {
                    WalEntry::ImageAdded { .. } => KIND_IMAGE_ADD,
                    WalEntry::ImageRemoved { .. } => KIND_IMAGE_REMOVE,
                    WalEntry::TextUpsert { .. } => KIND_TEXT_UPSERT,
                    WalEntry::TextRemoved { .. } => KIND_TEXT_REMOVE,
                    WalEntry::ShapeUpsert { .. } => KIND_SHAPE_UPSERT,
                    WalEntry::ShapeRemoved { .. } => KIND_SHAPE_REMOVE,
                    WalEntry::FieldValue { .. } => KIND_FIELD_VALUE,
                    WalEntry::CanvasAdded => KIND_CANVAS_ADDED,
                    WalEntry::CanvasRemoved { .. } => KIND_CANVAS_REMOVED,
                    WalEntry::CanvasInserted { .. } => KIND_CANVAS_INSERTED,
                    WalEntry::PageDuplicated { .. } => KIND_PAGE_DUPLICATE,
                    WalEntry::AddedV2 { .. } => KIND_ADD_V2,
                    WalEntry::SheetLayersSet { .. } => KIND_SHEET_LAYERS,
                    WalEntry::PageMarginExpanded { .. } => KIND_PAGE_MARGIN,
                    _ => unreachable!(),
                };
                let json_bytes = serde_json::to_vec(entry)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
                (kind, json_bytes)
            }
        };
        let mut rec = Vec::with_capacity(payload.len() + 9);
        rec.push(kind);
        rec.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        rec.extend_from_slice(&payload);
        rec.extend_from_slice(&checksum(&payload).to_le_bytes());

        // Durability is the entire point of this file. Do not remove.
        if let Err(e) = self.file.write_all(&rec).and_then(|_| self.file.sync_data()) {
            // Best effort: never leave half a record in front of later appends.
            if let Ok(f) = OpenOptions::new().write(true).open(&self.path) {
                let _ = f.set_len(self.good_len);
                let _ = f.sync_all();
            }
            return Err(e);
        }
        self.good_len += rec.len() as u64;
        self.records += 1;
        self.seqs.push(seq);
        Ok(())
    }

    /// Replay every intact record. A torn final record is dropped silently --
    /// that is the expected outcome of a crash mid-append.
    pub fn replay(path: impl AsRef<Path>) -> std::io::Result<Vec<WalEntry>> {
        let mut buf = Vec::new();
        match File::open(path.as_ref()) {
            Ok(mut f) => {
                f.read_to_end(&mut buf)?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        }

        let mut out = Vec::new();
        let mut i = 0usize;
        while i + 5 <= buf.len() {
            let kind = buf[i];
            let len = u32::from_le_bytes([buf[i + 1], buf[i + 2], buf[i + 3], buf[i + 4]]) as usize;
            let ps = i + 5;
            let Some(pe) = ps.checked_add(len) else {
                break;
            };
            let Some(ce) = pe.checked_add(4) else {
                break;
            };
            if ce > buf.len() {
                break; // torn tail
            }
            let payload = &buf[ps..pe];
            let want = u32::from_le_bytes([buf[pe], buf[pe + 1], buf[pe + 2], buf[pe + 3]]);
            if checksum(payload) != want {
                break; // torn or corrupt tail
            }
            match kind {
                KIND_ADD_LEGACY => {
                    if let Ok(mut v) = codec::decode(payload) {
                        if let Some(s) = v.pop() {
                            out.push(WalEntry::Added { sheet: 0, stroke: s });
                        }
                    }
                }
                KIND_ADD if len >= 4 => {
                    let sheet = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
                    if let Ok(mut v) = codec::decode(&payload[4..]) {
                        if let Some(s) = v.pop() {
                            out.push(WalEntry::Added { sheet, stroke: s });
                        }
                    }
                }
                KIND_REMOVE if len == 16 => {
                    let mut b = [0u8; 16];
                    b.copy_from_slice(payload);
                    out.push(WalEntry::Removed(u128::from_be_bytes(b)));
                }
                KIND_PAGE_INSERT if len == 20 => {
                    let index = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
                    let width_pt = f64::from_le_bytes([
                        payload[4], payload[5], payload[6], payload[7],
                        payload[8], payload[9], payload[10], payload[11],
                    ]);
                    let height_pt = f64::from_le_bytes([
                        payload[12], payload[13], payload[14], payload[15],
                        payload[16], payload[17], payload[18], payload[19],
                    ]);
                    out.push(WalEntry::PageInserted { index, width_pt, height_pt });
                }
                KIND_PAGE_DELETE if len == 4 => {
                    let index = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
                    out.push(WalEntry::PageDeleted { index });
                }
                KIND_PAGE_REORDER if len == 8 => {
                    let from_index = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
                    let to_index = u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]) as usize;
                    out.push(WalEntry::PageReordered { from_index, to_index });
                }
                KIND_PAGE_ROTATE if len == 5 => {
                    let index = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
                    let clockwise = payload[4] != 0;
                    out.push(WalEntry::PageRotated { index, clockwise });
                }
                KIND_IMAGE_ADD | KIND_IMAGE_REMOVE | KIND_TEXT_UPSERT | KIND_TEXT_REMOVE | KIND_SHAPE_UPSERT
                | KIND_SHAPE_REMOVE
                | KIND_FIELD_VALUE
                | KIND_CANVAS_ADDED
                | KIND_CANVAS_REMOVED
                | KIND_CANVAS_INSERTED
                | KIND_PAGE_DUPLICATE
                | KIND_ADD_V2
                | KIND_SHEET_LAYERS
                | KIND_PAGE_MARGIN => {
                    match serde_json::from_slice::<WalEntry>(payload) {
                        Ok(entry) => out.push(entry),
                        Err(_) => break,
                    }
                }
                _ => break,
            }
            i = ce;
        }
        Ok(out)
    }


    /// Called after the PDF has been written successfully. Order matters:
    /// flush the PDF first, then truncate the journal. Never the other way.
    pub fn truncate(&mut self) -> std::io::Result<()> {
        let file = OpenOptions::new().create(true).write(true).truncate(true).open(&self.path)?;
        file.sync_all()?;
        self.file = OpenOptions::new().create(true).read(true).append(true).open(&self.path)?;
        self.records = 0;
        self.seqs.clear();
        self.good_len = 0;
        Ok(())
    }

    /// After a save whose snapshot reflected every edit up to journal
    /// sequence `seq`: drop the records it covers (seq <= `seq`) and keep the
    /// rest. Edits made while the save was running are therefore still
    /// journalled, instead of being wiped by a blanket `truncate`. Kept
    /// records are copied byte for byte. Returns how many were kept.
    ///
    /// If the file no longer matches what this handle wrote (another writer,
    /// or a torn tail), nothing is dropped: keeping too much is harmless
    /// because replay is idempotent; dropping too much loses ink.
    pub fn truncate_through(&mut self, seq: u64) -> std::io::Result<usize> {
        let buf = std::fs::read(&self.path)?;
        let spans = record_spans(&buf);
        if spans.len() != self.seqs.len() {
            return Ok(spans.len());
        }
        let keep: Vec<usize> = (0..spans.len()).filter(|&i| self.seqs[i] > seq).collect();
        if keep.is_empty() {
            self.truncate()?;
            return Ok(0);
        }
        if keep.len() == spans.len() {
            return Ok(keep.len());
        }
        let mut out = Vec::new();
        for &i in &keep {
            out.extend_from_slice(&buf[spans[i].0..spans[i].1]);
        }
        let name_cow = self.path.file_name().map(|n| n.to_string_lossy());
        let name = name_cow.as_deref().unwrap_or("wal");
        let dir = self
            .path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let (tmp, mut f) = create_private_sibling(dir, &format!(".{name}.rewrite"))?;
        let write_res = (|| -> std::io::Result<()> {
            f.write_all(&out)?;
            f.sync_all()?;
            Ok(())
        })();
        drop(f);
        if let Err(e) = write_res {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        if let Err(e) = std::fs::rename(&tmp, &self.path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        if let Ok(d) = File::open(dir) {
            let _ = d.sync_all();
        }
        self.file = OpenOptions::new().create(true).read(true).append(true).open(&self.path)?;
        self.seqs = keep.iter().map(|&i| self.seqs[i]).collect();
        self.records = self.seqs.len() as u64;
        self.good_len = out.len() as u64;
        Ok(keep.len())
    }

    /// Migrate this WAL to `dest` during Save As: drop records already covered
    /// by the saved snapshot (`seq <= through_seq`), atomically write any newer
    /// in-flight records (`seq > through_seq`) into `dest`, switch this handle
    /// to `dest`, and only then truncate the old WAL file. Returns how many
    /// newer records were preserved in `dest`.
    pub fn migrate_to(&mut self, through_seq: Option<u64>, dest: &Path) -> std::io::Result<usize> {
        if self.path == dest {
            return match through_seq {
                Some(s) => self.truncate_through(s),
                None => {
                    self.truncate()?;
                    Ok(0)
                }
            };
        }
        let buf = match std::fs::read(&self.path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };
        let spans = record_spans(&buf);
        let (keep, kept_seqs): (Vec<usize>, Vec<u64>) = match through_seq {
            None => (Vec::new(), Vec::new()),
            Some(seq) if spans.len() == self.seqs.len() => {
                let mut idx = Vec::new();
                let mut seqs = Vec::new();
                for (i, &s) in self.seqs.iter().enumerate() {
                    if s > seq {
                        idx.push(i);
                        seqs.push(s);
                    }
                }
                (idx, seqs)
            }
            Some(_) => ((0..spans.len()).collect(), vec![0; spans.len()]),
        };
        let mut out = Vec::new();
        for &i in &keep {
            out.extend_from_slice(&buf[spans[i].0..spans[i].1]);
        }
        if let Some(parent) = dest.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        atomic_write(dest, &out)?;
        let new_file = OpenOptions::new().create(true).read(true).append(true).open(dest)?;
        // Only clear the old WAL after `dest` is durably synced on disk.
        let old_path = self.path.clone();
        self.path = dest.to_path_buf();
        self.file = new_file;
        self.seqs = kept_seqs;
        self.records = self.seqs.len() as u64;
        self.good_len = out.len() as u64;
        if let Ok(old_f) = OpenOptions::new().write(true).truncate(true).open(&old_path) {
            let _ = old_f.sync_all();
        }
        Ok(self.seqs.len())
    }
}

// ---------------------------------------------------------------------------
// autosave policy
// ---------------------------------------------------------------------------

/// When to actually rewrite the PDF. Pure decision function, no clock and no
/// I/O, so it is testable without sleeping.
#[derive(Debug, Clone, Copy)]
pub struct FlushPolicy {
    /// Seconds of pen inactivity that count as "the user paused".
    pub idle_secs: f64,
    /// Hard ceiling between flushes, however busy the user is.
    pub max_interval_secs: f64,
}

impl Default for FlushPolicy {
    fn default() -> Self {
        Self { idle_secs: 20.0, max_interval_secs: 180.0 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlushReason {
    Idle,
    MaxInterval,
    FocusLost,
    Explicit,
    Closing,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct FlushSignals {
    pub dirty: bool,
    pub focus_lost: bool,
    pub explicit: bool,
    pub closing: bool,
}

impl FlushPolicy {
    /// `since_input` / `since_flush` are seconds.
    pub fn decide(
        &self,
        sig: FlushSignals,
        since_input: f64,
        since_flush: f64,
    ) -> Option<FlushReason> {
        if !sig.dirty {
            return None;
        }
        if sig.closing {
            return Some(FlushReason::Closing);
        }
        if sig.explicit {
            return Some(FlushReason::Explicit);
        }
        if sig.focus_lost {
            return Some(FlushReason::FocusLost);
        }
        if since_input >= self.idle_secs {
            return Some(FlushReason::Idle);
        }
        if since_flush >= self.max_interval_secs {
            return Some(FlushReason::MaxInterval);
        }
        None
    }
}

/// Delete `.<name>.inkwell-tmp-<pid>-<n>` siblings of `target` that a killed
/// `atomic_write` left behind (Plan 087's torture loop: about a third of
/// kills mid-save leave one). They sit in the user's sync folder and would be
/// uploaded. Our own process's temps are never touched, and a temp must be at
/// least `min_age` old so a concurrent writer in another process is never
/// raced. Returns how many were removed.
pub fn sweep_orphan_temps(target: &Path, min_age: std::time::Duration) -> usize {
    let (Some(dir), Some(name)) = (target.parent(), target.file_name()) else { return 0 };
    let dir = if dir.as_os_str().is_empty() { Path::new(".") } else { dir };
    let prefix = format!(".{}.inkwell-tmp-", name.to_string_lossy());
    let own = format!("{prefix}{}-", std::process::id());
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    let mut removed = 0;
    for e in entries.flatten() {
        let fname = e.file_name();
        let fname = fname.to_string_lossy();
        let Some(rest) = fname.strip_prefix(&prefix) else { continue };
        // Exactly `<pid>-<n>`: never match a user's file by accident.
        let mut parts = rest.split('-');
        let well_formed = matches!(
            (parts.next(), parts.next(), parts.next()),
            (Some(a), Some(b), None) if !a.is_empty() && !b.is_empty()
                && a.bytes().all(|c| c.is_ascii_digit()) && b.bytes().all(|c| c.is_ascii_digit())
        );
        if !well_formed || fname.starts_with(&own) {
            continue;
        }
        let old_enough = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= min_age);
        if old_enough && std::fs::remove_file(e.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

fn create_private_sibling(dir: &Path, prefix: &str) -> std::io::Result<(PathBuf, File)> {
    let pid = std::process::id();
    for _ in 0..32 {
        let nonce = COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp = dir.join(format!("{prefix}-{pid}-{nonce}"));
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&tmp) {
            Ok(f) => return Ok((tmp, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "could not allocate unique temp file",
    ))
}

/// Atomic replace: write to a sibling temp file, fsync, then rename over the
/// target. Never write in place -- a half-written PDF in a synced folder is how
/// people lose a semester of notes.
pub fn atomic_write(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    // Replace the file a link points at, never the link itself.
    let resolved;
    let target = match std::fs::symlink_metadata(target) {
        Ok(m) if m.file_type().is_symlink() => {
            resolved = std::fs::canonicalize(target)?;
            resolved.as_path()
        }
        _ => target,
    };
    let name = target
        .file_name()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "target has no file name"))?;
    let dir = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let prefix = format!(".{}.inkwell-tmp", name.to_string_lossy());
    let (tmp, mut f) = create_private_sibling(dir, &prefix)?;
    let write_res = (|| -> std::io::Result<()> {
        f.write_all(bytes)?;
        f.sync_all()?;
        #[cfg(unix)]
        if let Ok(meta) = std::fs::metadata(target) {
            f.set_permissions(meta.permissions())?;
        }
        Ok(())
    })();
    drop(f);
    if let Err(e) = write_res {
        // Preserve the original write/sync/permission error if cleanup also fails.
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    // fsync the directory so the rename itself is durable
    if let Ok(d) = File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canvas_inserted_round_trips_through_wal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.wal");
        let mut wal = Wal::open(&path).unwrap();
        wal.append_seq(&WalEntry::CanvasAdded, 1).unwrap();
        wal.append_seq(&WalEntry::CanvasRemoved { index: 1 }, 2).unwrap();
        wal.append_seq(&WalEntry::CanvasInserted { index: 1 }, 3).unwrap();
        drop(wal);

        let entries = Wal::replay(&path).unwrap();
        assert_eq!(
            entries,
            vec![
                WalEntry::CanvasAdded,
                WalEntry::CanvasRemoved { index: 1 },
                WalEntry::CanvasInserted { index: 1 },
            ]
        );
    }

    #[test]
    fn migrate_to_preserves_inflight_edits_after_snapshot_seq() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.wal");
        let dst = dir.path().join("dst.wal");
        let mut wal = Wal::open(&src).unwrap();
        wal.append_seq(&WalEntry::Removed(101), 1).unwrap();
        wal.append_seq(&WalEntry::Removed(102), 2).unwrap();
        wal.append_seq(&WalEntry::Removed(103), 3).unwrap();

        // Save As snapshot covered seq <= 1; seq 2 & 3 arrived in flight.
        let kept = wal.migrate_to(Some(1), &dst).unwrap();
        assert_eq!(kept, 2);
        assert_eq!(wal.path(), dst.as_path());
        // Old WAL cleared; new WAL carries seq 2 & 3 durably.
        assert!(Wal::replay(&src).unwrap().is_empty());
        assert_eq!(
            Wal::replay(&dst).unwrap(),
            vec![WalEntry::Removed(102), WalEntry::Removed(103)]
        );
        // Subsequent appends go to dst.
        wal.append_seq(&WalEntry::Removed(104), 4).unwrap();
        drop(wal);
        assert_eq!(
            Wal::replay(&dst).unwrap(),
            vec![WalEntry::Removed(102), WalEntry::Removed(103), WalEntry::Removed(104)]
        );
    }

    #[test]
    fn duplicate_sheet_twice_produces_distinct_object_ids() {
        let mut doc = crate::doc::Document::for_pdf(1);
        let mut s = crate::ink::Stroke::new(42, crate::ink::ToolKind::Pen, [0.0, 0.0, 0.0], crate::ink::Brush::default());
        s.samples.push(crate::ink::Sample::new(10.0, 20.0, 0.5, 0.0));
        doc.push_stroke(0, s);
        let (_, map1) = doc.duplicate_sheet_with_map(0).unwrap();
        let (_, map2) = doc.duplicate_sheet_with_map(0).unwrap();
        assert_eq!(doc.sheets.len(), 3);
        let id1 = map1.strokes.values().next().unwrap();
        let id2 = map2.strokes.values().next().unwrap();
        assert_ne!(id1, id2, "duplicating page 0 twice must produce distinct stroke IDs");
    }

    #[test]
    fn added_v2_and_sheet_layers_roundtrip_in_wal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("layers_v2.wal");
        let mut wal = Wal::open(&path).unwrap();
        let mut s = crate::ink::Stroke::new(77, crate::ink::ToolKind::Pen, [0.1, 0.2, 0.3], crate::ink::Brush::default());
        s.samples.push(crate::ink::Sample::new(12.0, 24.0, 0.7, 0.0));

        let mut layer0 = crate::doc::Layer::new("Ink");
        layer0.visible = true;
        let mut layer1 = crate::doc::Layer::new("Annotations");
        layer1.visible = false;
        layer1.locked = true;

        let e1 = WalEntry::SheetLayersSet {
            sheet: 0,
            layers: vec![layer0, layer1],
        };
        let e2 = WalEntry::AddedV2 {
            sheet: 0,
            stroke: s,
            layer: 1,
            z_order: Some(42),
            text_markup: Some(crate::doc::TextMarkupMeta {
                kind: crate::doc::TextMarkupKind::Highlight,
                rect: [10.0, 20.0, 100.0, 34.0],
            }),
        };
        wal.append(&e1).unwrap();
        wal.append(&e2).unwrap();
        drop(wal);

        let replayed = Wal::replay(&path).unwrap();
        assert_eq!(replayed, vec![e1, e2]);
    }
}
