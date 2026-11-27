//! Saving into the PDF: writable-base selection (Plan 088), repair-only PDFium, and the save dialogs.

use super::*;

/// The save base for a freshly opened file: the bytes before our previous
/// generation when the file is exactly "base + one BezierNotes generation",
/// otherwise the whole file (see `inkwell_core::pdf::writable_base`).
pub(super) fn rebased_original(bytes: Arc<Vec<u8>>) -> Arc<Vec<u8>> {
    let base_len = inkwell_core::pdf::writable_base(&bytes).len();
    if base_len == bytes.len() {
        bytes
    } else {
        Arc::new(bytes[..base_len].to_vec())
    }
}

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
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let target_override = out_path_str.map(|p| validate_save_path(&p)).transpose()?;
    // Numbered before queueing: a later save always supersedes this one.
    let generation = state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;

    // Writing a large PDF takes a while; doing it on a Tokio worker stalled
    // every other IPC that needed one (Plan 090). The whole save runs on the
    // blocking pool instead, under `save_lock` from snapshot to publish.
    let app = { use tauri::Manager; window.app_handle().clone() };
    let payload = (images, strokes, texts, bookmarks, shapes);
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        save_blocking_with_layers(&state, generation, target_override, payload, layers, journal_seq)
    })
    .await
    .map_err(|e| format!("Save task failed: {e}"))??;

    if let Some(backup) = outcome.repair_backup {
        use tauri::Emitter;
        let _ = window.emit("pdf-repaired", backup.to_string_lossy().to_string());
    }
    Ok(outcome.path.to_string_lossy().to_string())
}

struct SaveOutcome {
    path: PathBuf,
    repair_backup: Option<PathBuf>,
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
    generation: u64,
    target_override: Option<PathBuf>,
    payload: SavePayload,
    journal_seq: Option<u64>,
) -> Result<SaveOutcome, String> {
    save_blocking_with_layers(state, generation, target_override, payload, None, journal_seq)
}

fn save_blocking_with_layers(
    state: &AppState,
    generation: u64,
    target_override: Option<PathBuf>,
    payload: SavePayload,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    journal_seq: Option<u64>,
) -> Result<SaveOutcome, String> {
    use std::sync::atomic::Ordering;
    let _save_guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    refuse_if_ink_locked(state)?;

    let target_path = match target_override {
        Some(p) => p,
        None => state.pdf_path.lock().map_err(|e| format!("Lock error: {e}"))?.clone().ok_or("No target file path")?,
    };
    // A newer save was queued while this one waited: it carries a newer
    // payload, so applying and writing this one would only go backwards.
    if state.save_generation.load(Ordering::Acquire) != generation {
        return Ok(SaveOutcome { path: target_path, repair_backup: None });
    }

    let (images, strokes, texts, bookmarks, shapes) = payload;
    apply_frontend_layers(state, layers)?;
    apply_frontend_payload(state, images, strokes, texts, bookmarks, shapes)?;
    // Clocks are stamped here, at the persistence boundary: every object
    // that appeared, changed or vanished since the last load or save gets a
    // fresh Lamport value from this device (Plan 091).
    {
        let me = lock_or_recover(&state.device, "device").clone();
        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or_default();
        if let Some(doc) = lock_or_recover(&state.doc, "doc").as_mut() {
            doc.restamp(&me, now_s);
        }
    }

    // Snapshot, then release the document so inking (commit_stroke) never
    // waits on PDF generation.
    let doc = lock_or_recover(&state.doc, "doc").clone().ok_or("No document open")?;
    let original_bytes = lock_or_recover(&state.original_pdf_bytes, "original_pdf_bytes")
        .clone()
        .ok_or("No original PDF loaded")?;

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

    let replace_imported = state.replace_imported_ink.load(Ordering::Acquire);
    pdf_file.set_replace_imported_ink(replace_imported);
    pdf_file.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP)
        .map_err(|e| format!("Failed to write document annotations: {e}"))?;

    let final_bytes = pdf_file.finish();
    atomic_write(&target_path, &final_bytes)
        .map_err(|e| format!("Failed atomic save to {:?}: {e}", target_path))?;
    state.replace_imported_ink.store(false, Ordering::Release);
    // Our own write must never be reported as an external modification.
    state.record_disk_stamp(&target_path);
    // Earlier interrupted saves may have left temps in the (synced) folder.
    let swept = inkwell_core::wal::sweep_orphan_temps(&target_path, std::time::Duration::from_secs(60));
    if swept > 0 {
        eprintln!("[inkwell] Removed {swept} orphaned save temp file(s) next to {target_path:?}");
    }

    // Update in-memory state with the written PDF bytes
    if let Some(nb) = norm_bytes {
        *lock_or_recover(&state.original_pdf_bytes, "original_pdf_bytes") = Some(Arc::new(nb));
    }
    *lock_or_recover(&state.pdf_bytes, "pdf_bytes") = Some(Arc::new(final_bytes));

    let is_save_as = {
        let current_path = lock_or_recover(&state.pdf_path, "pdf_path");
        current_path.as_ref() != Some(&target_path)
    };
    *lock_or_recover(&state.pdf_path, "pdf_path") = Some(target_path.clone());
    state.clear_page_caches();

    if is_save_as {
        if let Some(old_tx) = lock_or_recover(&state.wal, "wal").take() {
            let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
            let _ = old_tx.send(WalOp::Discard(Some(ack_tx)));
            let _ = ack_rx.recv_timeout(std::time::Duration::from_millis(500));
        }
        let wp = wal_path_for(&target_path);
        match Wal::open(&wp) {
            Ok(wal) => {
                let tx = init_wal_worker(wal, state.journal_alarm.clone());
                *lock_or_recover(&state.wal, "wal") = Some(tx);
                state.journal_alarm.clear();
            }
            Err(e) => {
                state.journal_alarm.raise(&format!(
                    "The crash journal could not be opened for Save As ({wp:?}): {e}"
                ));
            }
        }
    }

    // Trim only what this snapshot covers: edits journalled while the save
    // ran stay in the journal, and the document stays dirty for them.
    let snapshot_seq = journal_seq.unwrap_or_else(|| state.journal_seq_hi.load(Ordering::Acquire));
    state.is_dirty.store(state.journal_seq_hi.load(Ordering::Acquire) > snapshot_seq, Ordering::Relaxed);
    if let Some(tx) = lock_or_recover(&state.wal, "wal").as_ref() {
        let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
        let op = match journal_seq {
            Some(s) => WalOp::TruncateThrough(s, Some(ack_tx)),
            None => WalOp::Truncate(Some(ack_tx)),
        };
        let _ = tx.send(op);
        let _ = ack_rx.recv_timeout(std::time::Duration::from_secs(2));
    }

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
        save_pdf(Some(path_str), images, strokes, texts, bookmarks, shapes, layers, journal_seq, window, state).await
    } else {
        Err("CANCELLED".to_string())
    }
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
    fn session(dir: &Path) -> (AppState, PathBuf, PathBuf) {
        let target = dir.join("notes.pdf");
        let bytes = fixture();
        std::fs::write(&target, &bytes).unwrap();
        let state = AppState::default();
        *state.doc.lock().unwrap() = Some(Document::for_pdf(1));
        *state.original_pdf_bytes.lock().unwrap() = Some(Arc::new(bytes.clone()));
        *state.pdf_bytes.lock().unwrap() = Some(Arc::new(bytes));
        *state.pdf_path.lock().unwrap() = Some(target.clone());
        let journal = dir.join("journal.bin");
        *state.wal.lock().unwrap() = Some(init_wal_worker(Wal::open(&journal).unwrap(), state.journal_alarm.clone()));
        (state, target, journal)
    }

    #[test]
    fn save_trims_only_the_journal_its_snapshot_covers() {
        let dir = tempfile::tempdir().unwrap();
        let (state, target, journal) = session(dir.path());
        let mut ids = IdGen::seeded(90);
        {
            let tx = state.wal.lock().unwrap().clone().unwrap();
            for seq in 1..=3u64 {
                let s = stroke(ids.next_id());
                state.doc.lock().unwrap().as_mut().unwrap().push_stroke(0, s.clone());
                tx.send(WalOp::Append(WalEntry::Added { sheet: 0, stroke: s }, seq)).unwrap();
            }
        }
        state.journal_seq_hi.store(3, std::sync::atomic::Ordering::Release);
        let generation = state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;

        // The snapshot reflects edits up to seq 2; edit 3 arrived mid-save.
        save_blocking(&state, generation, None, (None, None, None, None, None), Some(2)).expect("save");

        let saved = std::fs::read(&target).unwrap();
        assert!(saved.starts_with(&fixture()), "original bytes preserved");
        assert!(matches!(inkwell_core::pdf::read_sidecar(&saved).unwrap(), SidecarStatus::Ok(_)));
        let left = Wal::replay(&journal).unwrap();
        assert_eq!(left.len(), 1, "only the edit after the snapshot stays journalled");
        assert!(state.is_dirty.load(std::sync::atomic::Ordering::Acquire), "still dirty for edit 3");
    }

    #[test]
    fn a_superseded_save_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (state, target, _journal) = session(dir.path());
        let before = std::fs::read(&target).unwrap();
        state.save_generation.store(5, std::sync::atomic::Ordering::Release);
        save_blocking(&state, 4, None, (None, None, None, None, None), Some(0)).expect("superseded save is not an error");
        assert_eq!(std::fs::read(&target).unwrap(), before, "an older snapshot must not reach disk");
    }

    #[test]
    fn a_locked_session_refuses_to_save_and_leaves_the_file_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let (state, target, _journal) = session(dir.path());
        let before = std::fs::read(&target).unwrap();
        *state.ink_locked.lock().unwrap() = Some("locked".into());
        let generation = state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        let res = save_blocking(&state, generation, None, (None, None, None, None, None), Some(0));
        assert!(res.is_err(), "locked session must refuse to save");
        assert_eq!(std::fs::read(&target).unwrap(), before, "refused save must not alter the file");
    }

    /// Plan 095: shapes in the save payload become native annotations and
    /// come back from the sidecar.
    #[test]
    fn shapes_in_the_payload_are_saved_as_native_annotations() {
        let dir = tempfile::tempdir().unwrap();
        let (state, target, _journal) = session(dir.path());
        let shapes: Vec<inkwell_core::shape::ShapeObject> =
            inkwell_core::shape::fixtures().into_iter().take(1).collect();
        let generation = state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        save_blocking(&state, generation, None, (None, None, None, None, Some(shapes.clone())), None).expect("save");
        let saved = std::fs::read(&target).unwrap();
        assert!(String::from_utf8_lossy(&saved).contains("/Subtype /Square"));
        assert_eq!(saved_doc(&target).sheets[0].shapes, shapes);
    }

    /// Plan 097: a canvas saves as tile pages, and reopening shows the
    /// document's pages plus one canvas page (no tile pages).
    #[test]
    fn a_canvas_saves_as_tiles_and_reopens_as_one_page() {
        let dir = tempfile::tempdir().unwrap();
        let (state, target, _journal) = session(dir.path());
        {
            let mut g = state.doc.lock().unwrap();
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
        save_with(&state, (None, None, None, None, None));
        let saved = std::fs::read(&target).unwrap();
        let f = PdfFile::open(saved.clone()).unwrap();
        assert_eq!((f.page_count(), f.real_page_count()), (3, 1), "1 page + 2 tiles");

        let doc = saved_doc(&target);
        let mut infos = vec![PageInfo { page_index: 0, width_pt: 595.0, height_pt: 842.0, template: None, canvas: false }; 3];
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

    fn save_with(state: &AppState, payload: SavePayload) {
        let generation = state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        save_blocking(state, generation, None, payload, None).expect("save");
    }

    /// Plan 091: the frontend sends its whole copy of the document with every
    /// save. Sending back what it was given must stamp nothing; one edit must
    /// stamp that edit only.
    #[test]
    fn save_stamps_only_what_the_frontend_changed() {
        use inkwell_core::clock::ObjectId;
        let dir = tempfile::tempdir().unwrap();
        let (state, target, _journal) = session(dir.path());
        let mut ids = IdGen::seeded(91);
        // simplified, as commit_stroke stores them
        let committed = |id| {
            let mut s = stroke(id);
            s.samples = inkwell_core::ink::simplify(&s.samples, 0.10);
            s
        };
        let (a, b) = (committed(ids.next_id()), committed(ids.next_id()));
        {
            let mut g = state.doc.lock().unwrap();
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
            });
            d.bookmarks.push(inkwell_core::doc::Bookmark { id: "bm".into(), page: 0, label: "Intro".into(), created_at: 9 });
        }
        save_with(&state, (None, None, None, None, None));
        let first = saved_doc(&target);
        assert!(first.clock > 0 && first.clock_of(&ObjectId::Stroke(a.id)).created.lamport > 0);
        let me = state.device.lock().unwrap().id;
        assert_eq!(first.peers[&me].clock, first.clock);

        // reopen, as open_pdf does, and save the frontend's unchanged copy
        *state.doc.lock().unwrap() = Some(first.clone());
        let unchanged = |d: &Document| (Some(extract_frontend_images(d)), Some(extract_frontend_strokes(d)), Some(extract_frontend_texts(d)), Some(d.bookmarks.clone()), Some(d.sheets.iter().flat_map(|s| s.shapes.iter().cloned()).collect()));
        save_with(&state, unchanged(&first));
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
        save_with(&state, payload);
        let third = saved_doc(&target);
        let (ca, cb) = (third.clock_of(&ObjectId::Stroke(a.id)), third.clock_of(&ObjectId::Stroke(b.id)));
        assert_eq!(ca, second.clock_of(&ObjectId::Stroke(a.id)), "untouched stroke keeps its clocks");
        assert!(cb.modified.lamport > second.clock && cb.created == second.clock_of(&ObjectId::Stroke(b.id)).created);
        assert_eq!(third.clock, second.clock + 1, "exactly one stamp");
    }

    #[test]
    fn journalling_with_no_journal_open_raises_the_alarm() {
        let state = AppState::default();
        assert!(!state.journal_alarm.is_raised());
        journal(&state, WalEntry::Removed(1), 1);
        assert!(state.journal_alarm.is_raised());
    }

    #[test]
    fn journalling_after_the_writer_stopped_raises_the_alarm() {
        let state = AppState::default();
        let (tx, rx) = std::sync::mpsc::channel::<WalOp>();
        drop(rx);
        *state.wal.lock().unwrap() = Some(tx);
        journal(&state, WalEntry::Removed(1), 1);
        assert!(state.journal_alarm.is_raised());
    }

    #[test]
    fn a_healthy_journal_does_not_raise_the_alarm() {
        let dir = tempfile::tempdir().unwrap();
        let (state, _target, _journal) = session(dir.path());
        journal(&state, WalEntry::Removed(1), 1);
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
        let (state, _target, _journal) = session(dir.path());
        state.doc.lock().unwrap().as_mut().unwrap().push_stroke(0, stroke(1));

        let bad_image = FrontendImage {
            id: "x".into(),
            sheet: usize::MAX,
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
            data_url: String::new(),
        };
        let res = apply_frontend_payload(&state, Some(vec![bad_image]), None, None, None, None);
        assert!(res.is_err());
        assert_eq!(
            state.doc.lock().unwrap().as_ref().unwrap().stroke_count(),
            1,
            "refused payload must not clear existing strokes"
        );
    }

    #[test]
    fn a_save_queued_for_the_previous_document_writes_nothing_after_a_switch() {
        let dir = tempfile::tempdir().unwrap();
        let (state, target, _journal) = session(dir.path());
        let before_target = std::fs::read(&target).unwrap();

        let generation = state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        drop(begin_document_switch(&state).unwrap());

        let other = dir.path().join("other.pdf");
        let before_other = b"%PDF-1.4\n% doc B\n";
        std::fs::write(&other, before_other).unwrap();
        *state.pdf_path.lock().unwrap() = Some(other.clone());

        save_blocking(&state, generation, None, (None, None, None, None, None), None)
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
        let (state, target, _journal) = session(dir.path());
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
        let generation = state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        save_blocking_with_layers(
            &state,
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
}
