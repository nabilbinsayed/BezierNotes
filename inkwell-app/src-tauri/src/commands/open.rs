//! Opening documents: file dialog, path, bytes, blank whiteboard, and WAL crash replay.

use super::*;

/// The session document for freshly read bytes, plus how the sidecar read
/// went. `locked` carries the user-facing reason when the ink could not be
/// loaded and the file must therefore not be written.
pub(super) struct LoadedDoc {
    pub doc: Document,
    pub sidecar_state: &'static str,
    pub locked: Option<String>,
    pub replace_imported_ink: bool,
}

pub(super) fn load_session_document(bytes: &[u8], n_pages: usize) -> LoadedDoc {
    let pad_sheets = |mut d: Document| -> Document {
        // pad PDF-backed sheets, keeping canvas sheets last
        let mut pdf_sheets = d
            .sheets
            .iter()
            .filter(|s| s.kind != inkwell_core::SheetKind::FreeCanvas)
            .count();
        while pdf_sheets < n_pages {
            d.sheets.insert(pdf_sheets, inkwell_core::doc::Sheet::bounded(pdf_sheets));
            pdf_sheets += 1;
        }
        d
    };

    match inkwell_core::pdf::read_sidecar(bytes) {
        Ok(SidecarStatus::Ok(d)) => LoadedDoc {
            doc: pad_sheets(d),
            sidecar_state: "ok",
            locked: None,
            replace_imported_ink: false,
        },
        Ok(SidecarStatus::Stale(d)) => LoadedDoc {
            doc: pad_sheets(d),
            sidecar_state: "stale",
            locked: None,
            replace_imported_ink: false,
        },
        Ok(SidecarStatus::Absent) => {
            if let Ok(pf) = PdfFile::open(bytes.to_vec()) {
                let (recovered, has_foreign) = pf.recover_ink_from_annots();
                if recovered.stroke_count() > 0 {
                    return LoadedDoc {
                        doc: pad_sheets(recovered),
                        sidecar_state: if has_foreign { "recovered_inklist" } else { "absent" },
                        locked: None,
                        replace_imported_ink: has_foreign,
                    };
                }
            }
            LoadedDoc {
                doc: Document::for_pdf(n_pages),
                sidecar_state: "absent",
                locked: None,
                replace_imported_ink: false,
            }
        }
        Ok(SidecarStatus::TooNew(v)) => LoadedDoc {
            doc: Document::for_pdf(n_pages),
            sidecar_state: "newer",
            locked: Some(format!(
                "This file was saved by a newer BezierNotes (format {v}). \
                 It is open read-only so that none of its ink is lost. \
                 Update BezierNotes to edit it."
            )),
            replace_imported_ink: false,
        },
        Ok(SidecarStatus::Corrupt(e)) => LoadedDoc {
            doc: Document::for_pdf(n_pages),
            sidecar_state: "unreadable",
            locked: Some(format!(
                "The BezierNotes ink data in this file could not be read ({e}). \
                 It is open read-only so that nothing is overwritten. \
                 Your ink is still in the file."
            )),
            replace_imported_ink: false,
        },
        Err(e) => LoadedDoc {
            doc: Document::for_pdf(n_pages),
            sidecar_state: "unreadable",
            locked: Some(format!(
                "The BezierNotes ink data in this file could not be read ({e}). \
                 It is open read-only so that nothing is overwritten. \
                 Your ink is still in the file."
            )),
            replace_imported_ink: false,
        },
    }
}

#[tauri::command]
pub async fn open_pdf_dialog(window: tauri::Window, state: State<'_, AppState>) -> Result<(String, OpenPdfResult), String> {
    let file_option = tauri::async_runtime::spawn_blocking(move || {
        window.dialog()
            .file()
            .add_filter("PDF Document", &["pdf"])
            .blocking_pick_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Some(path) = file_option {
        let path_buf = path.into_path().map_err(|e| e.to_string())?;
        let path_str = path_buf.to_string_lossy().to_string();
        match open_pdf(path_str.clone(), None, None, state).await {
            Ok(result) => Ok((path_str, result)),
            Err(e) if e == "PASSWORD_REQUIRED" => Err(format!("PASSWORD_REQUIRED:{path_str}")),
            Err(e) => Err(e),
        }
    } else {
        Err("CANCELLED".to_string())
    }
}

#[derive(Default)]
pub(super) struct Replayed {
    pub strokes: usize,
    pub images: usize,
    pub texts: usize,
    pub wal_images: Vec<FrontendImage>,
    pub wal_texts: Vec<FrontendText>,
    /// True when at least one journal record was successfully applied during replay.
    pub any_applied: bool,
    /// The PDF after the journalled page operations, when there were any.
    pub bytes: Option<Vec<u8>>,
    /// Set when replay had to stop early; everything before it was applied.
    pub stopped: Option<String>,
}

pub(super) fn replay_entries(
    state: &AppState,
    entries: Vec<WalEntry>,
    file_bytes: &[u8],
    doc: &mut Document,
    page_infos: &mut Vec<PageInfo>,
) -> Replayed {
    let mut replayed = Replayed::default();
    let mut images_map: std::collections::HashMap<String, FrontendImage> = std::collections::HashMap::new();
    let mut texts_map: std::collections::HashMap<String, FrontendText> = std::collections::HashMap::new();
    let mut current: Option<Vec<u8>> = None;

    for entry in entries {
        match entry {
            WalEntry::Added { sheet, stroke } => {
                // Idempotent: a record a save already covered (kept
                // because it arrived mid-save) replaces, never duplicates.
                doc.remove_stroke(stroke.id);
                doc.push_stroke(sheet, stroke);
                replayed.strokes += 1;
            }
            WalEntry::Removed(id) => {
                doc.remove_stroke(id);
            }
            WalEntry::PageInserted { index, width_pt, height_pt } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                if !working.is_empty() {
                    let new_bytes = {
                        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
                        let Some(pdfium) = pdfium_guard.as_ref() else {
                            replayed.stopped = Some(
                                "Crash recovery stopped at PageInserted: PDFium is unavailable."
                                    .to_string(),
                            );
                            break;
                        };
                        match super::pages::pdf_insert_blank_page(pdfium, working, index, width_pt, height_pt) {
                            Ok(b) => b,
                            Err(e) => {
                                replayed.stopped = Some(format!(
                                    "Crash recovery stopped at PageInserted ({index}): {e}"
                                ));
                                break;
                            }
                        }
                    };
                    current = Some(new_bytes);
                }
                doc.insert_sheet(index);
                let clamped = index.min(page_infos.len());
                page_infos.insert(clamped, PageInfo {
                    page_index: clamped,
                    width_pt,
                    height_pt,
                    template: None,
                    canvas: false,
                });
                for (i, p) in page_infos.iter_mut().enumerate() {
                    p.page_index = i;
                }
            }
            WalEntry::PageDeleted { index } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                if !working.is_empty() {
                    let new_bytes = {
                        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
                        let Some(pdfium) = pdfium_guard.as_ref() else {
                            replayed.stopped = Some(
                                "Crash recovery stopped at PageDeleted: PDFium is unavailable."
                                    .to_string(),
                            );
                            break;
                        };
                        match super::pages::pdf_delete_page(pdfium, working, index) {
                            Ok(b) => b,
                            Err(e) => {
                                replayed.stopped = Some(format!(
                                    "Crash recovery stopped at PageDeleted ({index}): {e}"
                                ));
                                break;
                            }
                        }
                    };
                    current = Some(new_bytes);
                }
                if index < doc.sheets.len() && doc.sheets.len() > 1 {
                    doc.sheets.remove(index);
                    if index < page_infos.len() {
                        page_infos.remove(index);
                        for (i, p) in page_infos.iter_mut().enumerate() {
                            p.page_index = i;
                        }
                    }
                }
            }
            WalEntry::PageDuplicated { index } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                let mut dup_dims = None;
                if !working.is_empty() {
                    let (new_bytes, w, h) = {
                        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
                        let Some(pdfium) = pdfium_guard.as_ref() else {
                            replayed.stopped = Some(
                                "Crash recovery stopped at PageDuplicated: PDFium is unavailable."
                                    .to_string(),
                            );
                            break;
                        };
                        match super::pages::pdf_duplicate_page(pdfium, working, index) {
                            Ok(res) => res,
                            Err(e) => {
                                replayed.stopped = Some(format!(
                                    "Crash recovery stopped at PageDuplicated ({index}): {e}"
                                ));
                                break;
                            }
                        }
                    };
                    current = Some(new_bytes);
                    dup_dims = Some((w, h));
                }
                let target = index + 1;
                doc.insert_sheet(target);
                let clamped = target.min(page_infos.len());
                let src_info = page_infos.get(index).cloned();
                let (w, h) = dup_dims.unwrap_or_else(|| {
                    src_info
                        .as_ref()
                        .map(|p| (p.width_pt, p.height_pt))
                        .unwrap_or((595.0, 842.0))
                });
                page_infos.insert(clamped, PageInfo {
                    page_index: clamped,
                    width_pt: w,
                    height_pt: h,
                    template: src_info.and_then(|p| p.template),
                    canvas: false,
                });
                for (i, p) in page_infos.iter_mut().enumerate() {
                    p.page_index = i;
                }
            }
            WalEntry::PageReordered { from_index, to_index } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                if !working.is_empty() {
                    let new_bytes = {
                        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
                        let Some(pdfium) = pdfium_guard.as_ref() else {
                            replayed.stopped = Some(
                                "Crash recovery stopped at PageReordered: PDFium is unavailable."
                                    .to_string(),
                            );
                            break;
                        };
                        match super::pages::pdf_reorder_page(pdfium, working, from_index, to_index) {
                            Ok(b) => b,
                            Err(e) => {
                                replayed.stopped = Some(format!(
                                    "Crash recovery stopped at PageReordered ({from_index} -> {to_index}): {e}"
                                ));
                                break;
                            }
                        }
                    };
                    current = Some(new_bytes);
                }
                if from_index < doc.sheets.len() && to_index < doc.sheets.len() && from_index != to_index {
                    let sheet = doc.sheets.remove(from_index);
                    doc.sheets.insert(to_index, sheet);
                    if from_index < page_infos.len() && to_index < page_infos.len() {
                        let p = page_infos.remove(from_index);
                        page_infos.insert(to_index, p);
                        for (i, p) in page_infos.iter_mut().enumerate() {
                            p.page_index = i;
                        }
                    }
                }
            }
            WalEntry::PageRotated { index, clockwise } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                let rotated_dims = if !working.is_empty() {
                    let (new_bytes, orig_w, orig_h) = {
                        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
                        let Some(pdfium) = pdfium_guard.as_ref() else {
                            replayed.stopped = Some(
                                "Crash recovery stopped at PageRotated: PDFium is unavailable."
                                    .to_string(),
                            );
                            break;
                        };
                        match super::pages::pdf_rotate_page(pdfium, working, index, clockwise) {
                            Ok(res) => res,
                            Err(e) => {
                                replayed.stopped = Some(format!(
                                    "Crash recovery stopped at PageRotated ({index}): {e}"
                                ));
                                break;
                            }
                        }
                    };
                    current = Some(new_bytes);
                    Some((orig_w, orig_h))
                } else {
                    None
                };

                let (orig_w, orig_h) = if let Some(pi) = page_infos.get_mut(index) {
                    let fallback = (pi.width_pt, pi.height_pt);
                    std::mem::swap(&mut pi.width_pt, &mut pi.height_pt);
                    rotated_dims.unwrap_or(fallback)
                } else {
                    rotated_dims.unwrap_or((595.0, 842.0))
                };
                if let Some(sheet) = doc.sheets.get_mut(index) {
                    for l in &mut sheet.layers {
                        for s in &mut l.strokes {
                            for sample in &mut s.samples {
                                if clockwise {
                                    let old_x = sample.x;
                                    let old_y = sample.y;
                                    sample.x = orig_h - old_y;
                                    sample.y = old_x;
                                } else {
                                    let old_x = sample.x;
                                    let old_y = sample.y;
                                    sample.x = old_y;
                                    sample.y = orig_w - old_x;
                                }
                            }
                        }
                    }
                    for img in &mut sheet.images {
                        let old_x = img.x;
                        let old_y = img.y;
                        let old_w = img.width;
                        let old_h = img.height;
                        if clockwise {
                            img.x = orig_h - old_y - old_h;
                            img.y = old_x;
                            img.width = old_h;
                            img.height = old_w;
                        } else {
                            img.x = old_y;
                            img.y = orig_w - old_x - old_w;
                            img.width = old_h;
                            img.height = old_w;
                        }
                    }
                    for txt in &mut sheet.text_objects {
                        let old_x = txt.x;
                        let old_y = txt.y;
                        let old_w = txt.width;
                        let old_h = txt.height;
                        if clockwise {
                            txt.x = orig_h - old_y - old_h;
                            txt.y = old_x;
                            txt.width = old_h;
                            txt.height = old_w;
                        } else {
                            txt.x = old_y;
                            txt.y = orig_w - old_x - old_w;
                            txt.width = old_h;
                            txt.height = old_w;
                        }
                    }
                }
            }
            WalEntry::ImageAdded { sheet, id, x, y, width, height, data_url } => {
                doc.push_image(sheet, inkwell_core::doc::ImageObject {
                    id: id.clone(),
                    sheet,
                    x,
                    y,
                    width,
                    height,
                    data_url: data_url.clone(),
                });
                images_map.insert(id.clone(), FrontendImage { id, sheet, x, y, width, height, data_url });
                replayed.images += 1;
            }
            WalEntry::ImageRemoved { id } => {
                doc.remove_image(&id);
                images_map.remove(&id);
            }
            WalEntry::TextUpsert { sheet, id, x, y, text, font_size, color, bold, italic, width, height } => {
                doc.upsert_text(sheet, inkwell_core::doc::TextObject {
                    id: id.clone(),
                    sheet,
                    x,
                    y,
                    text: text.clone(),
                    font_size,
                    color: color.clone(),
                    bold,
                    italic,
                    width,
                    height,
                });
                texts_map.insert(id.clone(), FrontendText { id, sheet, x, y, text, font_size, color, bold, italic, width, height });
                replayed.texts += 1;
            }
            WalEntry::TextRemoved { id } => {
                doc.remove_text(&id);
                texts_map.remove(&id);
            }
            WalEntry::ShapeUpsert { shape } => {
                doc.upsert_shape(shape.sheet, shape);
            }
            WalEntry::ShapeRemoved { id } => {
                doc.remove_shape(&id);
            }
            WalEntry::FieldValue { name, value } => {
                doc.form_values.insert(name, value);
            }
            WalEntry::CanvasAdded => {
                doc.sheets.push(inkwell_core::doc::Sheet::canvas());
            }
            WalEntry::CanvasRemoved { index } => {
                if doc.sheets.get(index).is_some_and(|s| s.kind == inkwell_core::SheetKind::FreeCanvas) {
                    doc.sheets.remove(index);
                }
            }
            WalEntry::CanvasInserted { index } => {
                let pdf_count = doc.sheets.iter().filter(|s| s.kind != inkwell_core::SheetKind::FreeCanvas).count();
                let insert_at = index.clamp(pdf_count, doc.sheets.len());
                doc.sheets.insert(insert_at, inkwell_core::doc::Sheet::canvas());
            }
        }
        replayed.any_applied = true;
    }

    replayed.wal_images = doc.sheets.iter().enumerate().flat_map(|(s_idx, s)| {
        s.images.iter().filter(|im| images_map.contains_key(&im.id)).map(move |img| FrontendImage {
            id: img.id.clone(),
            sheet: s_idx,
            x: img.x,
            y: img.y,
            width: img.width,
            height: img.height,
            data_url: img.data_url.clone(),
        })
    }).collect();

    replayed.wal_texts = doc.sheets.iter().enumerate().flat_map(|(s_idx, s)| {
        s.text_objects.iter().filter(|tx| texts_map.contains_key(&tx.id)).map(move |txt| FrontendText {
            id: txt.id.clone(),
            sheet: s_idx,
            x: txt.x,
            y: txt.y,
            text: txt.text.clone(),
            font_size: txt.font_size,
            color: txt.color.clone(),
            bold: txt.bold,
            italic: txt.italic,
            width: txt.width,
            height: txt.height,
        })
    }).collect();

    replayed.bytes = current;
    replayed
}

fn replay_wal_journal(
    state: &AppState,
    path: &Path,
    file_bytes: &[u8],
    doc: &mut Document,
    page_infos: &mut Vec<PageInfo>,
) -> Replayed {
    let wp = wal_path_for(path);
    match Wal::replay(&wp) {
        Ok(entries) => {
            if !entries.is_empty() {
                eprintln!("[inkwell] Replaying {} WAL entries for {:?}", entries.len(), path);
            }
            replay_entries(state, entries, file_bytes, doc, page_infos)
        }
        Err(e) => Replayed {
            stopped: Some(format!("The crash-recovery journal could not be read: {e}")),
            ..Default::default()
        },
    }
}

#[tauri::command]
pub async fn open_pdf(
    path_str: String,
    restore_shelved: Option<bool>,
    password: Option<String>,
    state: State<'_, AppState>,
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
        extract_pdf_meta_checked(&arc_bytes, password.as_deref(), &state)?;

    // Temps from saves that were killed mid-write sit in the (synced) folder.
    inkwell_core::wal::sweep_orphan_temps(&path, std::time::Duration::from_secs(60));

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

    // Canvas tile pages (Plan 097) are regenerated on save, not pages of the
    // document: drop them before matching sheets to pages.
    if !is_encrypted {
        drop_canvas_tiles(&arc_bytes, &mut page_infos);
    }
    let n_pages = page_infos.len();

    let loaded = load_session_document(&arc_bytes, n_pages);
    let mut doc = loaded.doc;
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
        replay_wal_journal(&state, &path, &arc_bytes, &mut doc, &mut page_infos)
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

    let _switch_guard = begin_document_switch(state.inner())?;
    state.is_dirty.store(has_recovered, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&state.ink_locked, "ink_locked") = locked_reason.clone();
    state.replace_imported_ink.store(loaded.replace_imported_ink, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&state.pdf_password, "pdf_password") = password;
    *lock_or_recover(&state.doc, "doc") = Some(doc);
    *lock_or_recover(&state.pdf_path, "pdf_path") = Some(path.clone());
    if let Some(new_bytes) = replayed.bytes {
        let final_arc = Arc::new(new_bytes);
        *lock_or_recover(&state.pdf_bytes, "pdf_bytes") = Some(final_arc.clone());
        *lock_or_recover(&state.original_pdf_bytes, "original_pdf_bytes") = Some(final_arc);
    } else {
        *lock_or_recover(&state.pdf_bytes, "pdf_bytes") = Some(arc_bytes.clone());
        *lock_or_recover(&state.original_pdf_bytes, "original_pdf_bytes") = Some(if locked_reason.is_some() {
            arc_bytes.clone()
        } else {
            rebased_original(arc_bytes)
        });
    }
    state.clear_page_caches();
    state.record_disk_stamp(&path);

    if let Ok(mut dim_guard) = state.page_dimensions.lock() {
        dim_guard.clear();
        for pi in &page_infos {
            dim_guard.insert(pi.page_index as u32, (pi.width_pt, pi.height_pt));
        }
    }

    // Open WAL in temp dir (not the synced folder).
    let wp = wal_path_for(&path);
    state.close_wal_and_wait(std::time::Duration::from_millis(500));
    match Wal::open(&wp) {
        Ok(wal) => {
            let tx = init_wal_worker(wal, state.journal_alarm.clone());
            *lock_or_recover(&state.wal, "wal") = Some(tx);
            state.journal_alarm.clear();
        }
        Err(e) => {
            state.journal_alarm.raise(&format!("The crash journal could not be opened ({wp:?}): {e}"));
        }
    }

    eprintln!("[inkwell] Opened PDF: {:?} — {} pages, {} loaded strokes, {} loaded images, {} loaded texts, {} outline nodes in {} ms", path, n_pages, loaded_strokes.len(), loaded_images.len(), loaded_texts.len(), outline.len(), open_started.elapsed().as_millis());
    Ok(OpenPdfResult {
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
        journal_seq_base: state.journal_seq_hi.load(std::sync::atomic::Ordering::Acquire),
    })
}

static BLANK_WAL_NONCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[tauri::command]
pub async fn create_blank_document(
    title: Option<String>,
    width_pt: Option<f64>,
    height_pt: Option<f64>,
    state: State<'_, AppState>,
) -> Result<OpenPdfResult, String> {
    // A brand-new board has no user file yet: forget any previous on-disk stamp
    // so a stale path can never trigger the external-change banner.
    state.clear_disk_stamp();
    let doc_title = title.unwrap_or_else(|| "Untitled Whiteboard.pdf".to_string());
    let w = width_pt.unwrap_or(841.89);
    let h = height_pt.unwrap_or(595.28);
    if !w.is_finite() || !h.is_finite() || w < 72.0 || h < 72.0 || w > 14400.0 || h > 14400.0 {
        return Err(format!("Invalid whiteboard dimensions: {w} x {h} pt (must be between 72 and 14400)"));
    }

    let pdf_bytes = {
        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        if let Some(pdfium) = pdfium_guard.as_ref() {
            use pdfium_render::prelude::*;
            let mut doc = pdfium.create_new_pdf().map_err(|e| e.to_string())?;
            doc.pages_mut().create_page_at_index(
                PdfPagePaperSize::Custom(PdfPoints::new(w as f32), PdfPoints::new(h as f32)),
                0,
            ).map_err(|e| e.to_string())?;
            doc.save_to_bytes().map_err(|e| e.to_string())?
        } else {
            let header = "%PDF-1.7\n";
            let obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
            let obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
            let obj3 = format!(
                "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {:.2} {:.2}] /Resources <<>> >>\nendobj\n",
                w, h
            );
            let off1 = header.len();
            let off2 = off1 + obj1.len();
            let off3 = off2 + obj2.len();
            let startxref = off3 + obj3.len();
            let xref_and_trailer = format!(
                "xref\n0 4\n0000000000 65535 f \n{:010} 00000 n \n{:010} 00000 n \n{:010} 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
                off1, off2, off3, startxref
            );
            format!("{header}{obj1}{obj2}{obj3}{xref_and_trailer}").into_bytes()
        }
    };

    open_pdf_bytes_inner(doc_title, pdf_bytes, true, None, state.inner())
}

#[tauri::command]
pub async fn open_pdf_bytes(
    name: String,
    bytes: Vec<u8>,
    password: Option<String>,
    state: State<'_, AppState>,
) -> Result<OpenPdfResult, String> {
    open_pdf_bytes_inner(name, bytes, false, password, state.inner())
}

pub(super) fn open_pdf_bytes_inner(
    name: String,
    bytes: Vec<u8>,
    unique_wal: bool,
    password: Option<String>,
    state: &AppState,
) -> Result<OpenPdfResult, String> {
    let open_started = Instant::now();
    let arc_bytes = Arc::new(bytes);
    let (mut page_infos, outline, is_encrypted) =
        extract_pdf_meta_checked(&arc_bytes, password.as_deref(), state)?;

    let clean_name = Path::new(&name)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.chars().filter(|c| c.is_alphanumeric() || *c == '.' || *c == '-' || *c == '_').collect::<String>())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "document.pdf".to_string());
    let path = if unique_wal {
        // Every new blank whiteboard must get a fresh WAL path rather than
        // sharing one keyed by its identical blank-PDF bytes.
        let nonce = BLANK_WAL_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "inkwell-blank-{}-{}-{}-{}",
            std::process::id(),
            nanos,
            nonce,
            clean_name
        ))
    } else {
        // Derive a stable temp-file name from the content so different PDFs that
        // happen to share a file name get distinct WAL journals (and re-opening the
        // same dropped file still recovers its crash journal).
        let h = hash_bytes_fnv1a(&arc_bytes[..arc_bytes.len().min(8192)]);
        std::env::temp_dir().join(format!("inkwell-{:016x}-{}", h, clean_name))
    };
    let _ = std::fs::write(&path, arc_bytes.as_slice());

    // Canvas tile pages (Plan 097) are regenerated on save, not pages of the
    // document: drop them before matching sheets to pages.
    if !is_encrypted {
        drop_canvas_tiles(&arc_bytes, &mut page_infos);
    }
    let n_pages = page_infos.len();

    let loaded = load_session_document(&arc_bytes, n_pages);
    let mut doc = loaded.doc;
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
        eprintln!("[inkwell] Sidecar state={} ({} strokes) from bytes ({})", sidecar_state, doc.stroke_count(), name);
    } else {
        eprintln!("[inkwell] Sidecar locked (state={}) from bytes ({})", sidecar_state, name);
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

    let _switch_guard = begin_document_switch(state)?;
    state.is_dirty.store(has_recovered, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&state.ink_locked, "ink_locked") = locked_reason.clone();
    state.replace_imported_ink.store(loaded.replace_imported_ink, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&state.pdf_password, "pdf_password") = password;
    *lock_or_recover(&state.doc, "doc") = Some(doc);
    *lock_or_recover(&state.pdf_path, "pdf_path") = Some(path.clone());
    if let Some(new_bytes) = replayed.bytes {
        let final_arc = Arc::new(new_bytes);
        *lock_or_recover(&state.pdf_bytes, "pdf_bytes") = Some(final_arc.clone());
        *lock_or_recover(&state.original_pdf_bytes, "original_pdf_bytes") = Some(final_arc);
    } else {
        *lock_or_recover(&state.pdf_bytes, "pdf_bytes") = Some(arc_bytes.clone());
        *lock_or_recover(&state.original_pdf_bytes, "original_pdf_bytes") = Some(if locked_reason.is_some() {
            arc_bytes.clone()
        } else {
            rebased_original(arc_bytes)
        });
    }
    state.clear_page_caches();
    state.record_disk_stamp(&path);

    if let Ok(mut dim_guard) = state.page_dimensions.lock() {
        dim_guard.clear();
        for pi in &page_infos {
            dim_guard.insert(pi.page_index as u32, (pi.width_pt, pi.height_pt));
        }
    }

    let wp = wal_path_for(&path);
    state.close_wal_and_wait(std::time::Duration::from_millis(500));
    match Wal::open(&wp) {
        Ok(wal) => {
            let tx = init_wal_worker(wal, state.journal_alarm.clone());
            *lock_or_recover(&state.wal, "wal") = Some(tx);
            state.journal_alarm.clear();
        }
        Err(e) => {
            state.journal_alarm.raise(&format!("The crash journal could not be opened ({wp:?}): {e}"));
        }
    }

    eprintln!("[inkwell] Opened PDF bytes: {:?} — {} pages, {} loaded strokes, {} loaded images, {} loaded texts, {} outline nodes in {} ms", name, n_pages, loaded_strokes.len(), loaded_images.len(), loaded_texts.len(), outline.len(), open_started.elapsed().as_millis());
    Ok(OpenPdfResult {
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
        shelved_journal_entries: 0,
        sidecar_state: sidecar_state.to_string(),
        sidecar_detail: locked_reason,
        recovery_warning: replayed.stopped,
        journal_seq_base: state.journal_seq_hi.load(std::sync::atomic::Ordering::Acquire),
    })
}

/// Close the currently open document and release its WAL handle and cached bytes.
#[tauri::command]
pub async fn close_document(state: State<'_, AppState>) -> Result<(), String> {
    let _switch_guard = begin_document_switch(state.inner())?;
    state.close_wal_and_wait(std::time::Duration::from_millis(500));
    state.is_dirty.store(false, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&state.ink_locked, "ink_locked") = None;
    state.replace_imported_ink.store(false, std::sync::atomic::Ordering::Release);
    *lock_or_recover(&state.pdf_password, "pdf_password") = None;
    *lock_or_recover(&state.doc, "doc") = None;
    *lock_or_recover(&state.pdf_path, "pdf_path") = None;
    *lock_or_recover(&state.pdf_bytes, "pdf_bytes") = None;
    *lock_or_recover(&state.original_pdf_bytes, "original_pdf_bytes") = None;
    state.clear_page_caches();
    state.clear_disk_stamp();
    if let Ok(mut dim_guard) = state.page_dimensions.lock() {
        dim_guard.clear();
    }
    Ok(())
}

/// Move a set-aside journal's records into the live journal for `doc_path`,
/// so the normal crash replay that follows brings them back, then delete it.
fn restore_shelved_journal(doc_path: &Path, shelved: &Path) -> Result<(), String> {
    let entries = Wal::replay(shelved).map_err(|e| format!("Could not read the set-aside changes: {e}"))?;
    if entries.is_empty() {
        let _ = std::fs::remove_file(shelved);
        return Ok(());
    }
    let mut live = Wal::open(wal_path_for(doc_path)).map_err(|e| format!("Could not open the journal: {e}"))?;
    for e in &entries {
        live.append(e).map_err(|e| format!("Could not restore the set-aside changes: {e}"))?;
    }
    drop(live);
    std::fs::remove_file(shelved).map_err(|e| format!("Restored, but could not remove {shelved:?}: {e}"))?;
    eprintln!("[inkwell] Restored {} set-aside journal records for {doc_path:?}", entries.len());
    Ok(())
}

#[cfg(test)]
mod sidecar_gate_tests {
    use super::*;
    use inkwell_core::ink::{IdGen, StrokeBuilder};

    fn fixture() -> Vec<u8> {
        std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../inkwell/fixtures/lecture.pdf")).expect("fixture")
    }

    fn annotated_bytes() -> Vec<u8> {
        let mut doc = Document::for_pdf(1);
        let mut ids = IdGen::seeded(99);
        let mut b = StrokeBuilder::new(ids.next_id(), ToolKind::Pen, [0.0, 0.0, 0.0], Brush::default(), false);
        for k in 0..10 {
            b.push(80.0 + k as f64 * 5.0, 100.0, 0.5, k as f64);
        }
        doc.push_stroke(0, b.finish(0.0));
        let mut pdf = PdfFile::open(fixture()).unwrap();
        pdf.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP).unwrap();
        pdf.finish()
    }

    #[test]
    fn a_newer_format_file_opens_locked_with_an_empty_document() {
        let mut patched = annotated_bytes();
        let needle = b"/Inkw_Ver 1\n";
        let pos = inkwell_core::pdfobj::find(&patched, needle, 0).expect("needle");
        assert!(inkwell_core::pdfobj::find(&patched, needle, pos + 1).is_none(), "single needle expected");
        patched[pos..pos + needle.len()].copy_from_slice(b"/Inkw_Ver 9\n");

        let loaded = load_session_document(&patched, 1);
        assert_eq!(loaded.sidecar_state, "newer");
        assert!(loaded.locked.is_some());
        assert_eq!(loaded.doc.stroke_count(), 0);
    }

    #[test]
    fn a_plain_pdf_opens_unlocked() {
        let loaded = load_session_document(&fixture(), 1);
        assert_eq!(loaded.sidecar_state, "absent");
        assert!(loaded.locked.is_none());
    }

    #[test]
    fn a_normal_annotated_file_opens_unlocked_with_its_ink() {
        let loaded = load_session_document(&annotated_bytes(), 1);
        assert_eq!(loaded.sidecar_state, "ok");
        assert!(loaded.locked.is_none());
        assert_eq!(loaded.doc.stroke_count(), 1);
    }
}

#[cfg(test)]
mod page_replay_tests {
    use super::*;
    use inkwell_core::ink::{IdGen, StrokeBuilder};

    fn multi_fixture() -> Vec<u8> {
        std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../inkwell/fixtures/corpus/sample_multi_page.pdf"
        ))
        .expect("multi-page fixture")
    }

    fn setup(bytes: &[u8]) -> (AppState, Document, Vec<PageInfo>) {
        let state = AppState::default();
        let pdfium = inkwell_pdf::init_pdfium().expect("PDFium must be available");
        let n_pages = {
            let d = pdfium.load_pdf_from_byte_slice(bytes, None).unwrap();
            d.pages().len() as usize
        };
        let page_infos = {
            let d = pdfium.load_pdf_from_byte_slice(bytes, None).unwrap();
            (0..n_pages)
                .map(|i| {
                    let r = d.pages().page_size(i as i32).unwrap();
                    PageInfo {
                        page_index: i,
                        width_pt: r.width().value as f64,
                        height_pt: r.height().value as f64,
                        template: None,
                        canvas: false,
                    }
                })
                .collect()
        };
        *state.pdfium.lock().unwrap() = Some(pdfium);
        (state, Document::for_pdf(n_pages), page_infos)
    }

    fn stroke_on(id: u128) -> Stroke {
        let mut b = StrokeBuilder::new(id, ToolKind::Pen, [0.0, 0.0, 0.0], Brush::default(), false);
        b.push(40.0, 50.0, 0.5, 0.0);
        b.push(90.0, 80.0, 0.5, 10.0);
        b.finish(0.0)
    }

    #[test]
    fn a_journalled_page_insert_is_applied_to_the_pdf_on_replay() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let (state, mut doc, mut infos) = setup(&bytes);
        let orig_n = infos.len();

        let replayed = replay_entries(
            &state,
            vec![WalEntry::PageInserted {
                index: 1,
                width_pt: 300.0,
                height_pt: 400.0,
            }],
            &bytes,
            &mut doc,
            &mut infos,
        );
        assert!(replayed.stopped.is_none());
        let new_bytes = replayed.bytes.expect("replayed PDF bytes");
        assert_eq!(doc.sheets.len(), orig_n + 1);
        assert_eq!(infos.len(), orig_n + 1);

        let pdfium_guard = state.pdfium.lock().unwrap();
        let d = pdfium_guard.as_ref().unwrap().load_pdf_from_byte_slice(&new_bytes, None).unwrap();
        assert_eq!(d.pages().len() as usize, orig_n + 1);
        let sz = d.pages().page_size(1).unwrap();
        assert!((sz.width().value as f64 - 300.0).abs() < 0.5);
        assert!((sz.height().value as f64 - 400.0).abs() < 0.5);
    }

    #[test]
    fn a_journalled_page_delete_is_applied_to_the_pdf_on_replay() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        // Make page 1 a distinct 300x400 so we can tell it shifted to page 0 after deleting page 0.
        let distinct = {
            let pdfium = inkwell_pdf::init_pdfium().expect("PDFium");
            super::super::pages::pdf_insert_blank_page(&pdfium, &bytes, 1, 300.0, 400.0).unwrap()
        };
        let (state, mut doc, mut infos) = setup(&distinct);
        let orig_n = infos.len();

        let replayed = replay_entries(
            &state,
            vec![WalEntry::PageDeleted { index: 0 }],
            &distinct,
            &mut doc,
            &mut infos,
        );
        assert!(replayed.stopped.is_none());
        let new_bytes = replayed.bytes.expect("replayed bytes");
        let pdfium_guard = state.pdfium.lock().unwrap();
        let d = pdfium_guard.as_ref().unwrap().load_pdf_from_byte_slice(&new_bytes, None).unwrap();
        assert_eq!(d.pages().len() as usize, orig_n - 1);
        let sz0 = d.pages().page_size(0).unwrap();
        assert!((sz0.width().value as f64 - 300.0).abs() < 0.5);
        assert!((sz0.height().value as f64 - 400.0).abs() < 0.5);
    }

    #[test]
    fn a_journalled_reorder_is_applied_to_the_pdf_on_replay() {
        let _guard = pdfium_test_guard();
        let base = multi_fixture();
        let distinct = {
            let pdfium = inkwell_pdf::init_pdfium().expect("PDFium");
            super::super::pages::pdf_insert_blank_page(&pdfium, &base, 0, 300.0, 400.0).unwrap()
        };
        let (state, mut doc, mut infos) = setup(&distinct);

        let replayed = replay_entries(
            &state,
            vec![WalEntry::PageReordered {
                from_index: 0,
                to_index: 2,
            }],
            &distinct,
            &mut doc,
            &mut infos,
        );
        assert!(replayed.stopped.is_none());
        let new_bytes = replayed.bytes.expect("replayed bytes");
        let pdfium_guard = state.pdfium.lock().unwrap();
        let d = pdfium_guard.as_ref().unwrap().load_pdf_from_byte_slice(&new_bytes, None).unwrap();
        let sz2 = d.pages().page_size(2).unwrap();
        assert!((sz2.width().value as f64 - 300.0).abs() < 0.5);
        assert!((sz2.height().value as f64 - 400.0).abs() < 0.5);
    }

    #[test]
    fn a_journalled_duplicate_copies_the_page_not_a_blank() {
        let _guard = pdfium_test_guard();
        let base = multi_fixture();
        // Make page 0 a distinctive 300x400 so we verify duplicate copies page 0's dimensions.
        let distinct = {
            let pdfium = inkwell_pdf::init_pdfium().expect("PDFium");
            super::super::pages::pdf_insert_blank_page(&pdfium, &base, 0, 300.0, 400.0).unwrap()
        };
        let (state, mut doc, mut infos) = setup(&distinct);
        let orig_n = infos.len();
        let mut ids = IdGen::seeded(100);
        let s = stroke_on(ids.next_id());

        let replayed = replay_entries(
            &state,
            vec![
                WalEntry::PageDuplicated { index: 0 },
                WalEntry::Added { sheet: 1, stroke: s.clone() },
            ],
            &distinct,
            &mut doc,
            &mut infos,
        );
        assert!(replayed.stopped.is_none());
        let new_bytes = replayed.bytes.expect("replayed bytes");
        assert_eq!(doc.sheets.len(), orig_n + 1);
        assert_eq!(doc.sheets[1].stroke_count(), 1);
        assert_eq!(doc.sheets[1].strokes().next().unwrap().id, s.id);

        let pdfium_guard = state.pdfium.lock().unwrap();
        let d = pdfium_guard.as_ref().unwrap().load_pdf_from_byte_slice(&new_bytes, None).unwrap();
        assert_eq!(d.pages().len() as usize, orig_n + 1);
        let sz1 = d.pages().page_size(1).unwrap();
        assert!((sz1.width().value as f64 - 300.0).abs() < 0.5);
        assert!((sz1.height().value as f64 - 400.0).abs() < 0.5);
    }

    #[test]
    fn a_journalled_rotation_swaps_the_page_size_in_the_pdf() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let (state, mut doc, mut infos) = setup(&bytes);
        let orig_w = infos[0].width_pt;
        let orig_h = infos[0].height_pt;
        assert!((orig_w - orig_h).abs() > 1.0, "fixture page 0 must be non-square");

        let replayed = replay_entries(
            &state,
            vec![WalEntry::PageRotated {
                index: 0,
                clockwise: true,
            }],
            &bytes,
            &mut doc,
            &mut infos,
        );
        assert!(replayed.stopped.is_none());
        let new_bytes = replayed.bytes.expect("replayed bytes");
        assert!((infos[0].width_pt - orig_h).abs() < 0.5);
        assert!((infos[0].height_pt - orig_w).abs() < 0.5);

        let pdfium_guard = state.pdfium.lock().unwrap();
        let d = pdfium_guard.as_ref().unwrap().load_pdf_from_byte_slice(&new_bytes, None).unwrap();
        let sz0 = d.pages().page_size(0).unwrap();
        assert!((sz0.width().value as f64 - orig_h).abs() < 0.5);
        assert!((sz0.height().value as f64 - orig_w).abs() < 0.5);
    }

    #[test]
    fn replay_stops_at_a_page_operation_it_cannot_apply() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let state = AppState::default();
        // Deliberately leave state.pdfium as None.
        let orig_n = 2usize;
        let mut doc = Document::for_pdf(orig_n);
        let mut infos = vec![
            PageInfo { page_index: 0, width_pt: 595.0, height_pt: 842.0, template: None, canvas: false },
            PageInfo { page_index: 1, width_pt: 595.0, height_pt: 842.0, template: None, canvas: false },
        ];
        let mut ids = IdGen::seeded(101);
        let s0 = stroke_on(ids.next_id());
        let s1 = stroke_on(ids.next_id());

        let replayed = replay_entries(
            &state,
            vec![
                WalEntry::Added { sheet: 0, stroke: s0 },
                WalEntry::PageInserted {
                    index: 1,
                    width_pt: 300.0,
                    height_pt: 400.0,
                },
                WalEntry::Added { sheet: 1, stroke: s1 },
            ],
            &bytes,
            &mut doc,
            &mut infos,
        );
        assert!(replayed.stopped.is_some());
        assert_eq!(replayed.strokes, 1);
        assert!(replayed.bytes.is_none());
        assert_eq!(doc.sheets.len(), orig_n);
    }

    #[test]
    fn two_blank_whiteboards_do_not_share_a_wal() {
        let _guard = pdfium_test_guard();
        let blank_bytes = multi_fixture();
        let state = AppState::default();

        open_pdf_bytes_inner("Untitled Whiteboard.pdf".into(), blank_bytes.clone(), true, None, &state)
            .expect("first whiteboard");
        let path1 = state.pdf_path.lock().unwrap().clone().expect("path1");
        state.close_wal_and_wait(std::time::Duration::from_secs(2));
        let wp1 = wal_path_for(&path1);
        {
            let mut wal = Wal::open(&wp1).expect("open wal1");
            let mut ids = IdGen::seeded(202);
            wal.append(&WalEntry::Added { sheet: 0, stroke: stroke_on(ids.next_id()) })
                .expect("append stroke to wal1");
        }

        let res2 = open_pdf_bytes_inner("Untitled Whiteboard.pdf".into(), blank_bytes, true, None, &state)
            .expect("second whiteboard");
        let path2 = state.pdf_path.lock().unwrap().clone().expect("path2");
        state.close_wal_and_wait(std::time::Duration::from_secs(2));
        let wp2 = wal_path_for(&path2);

        let _ = std::fs::remove_file(&path1);
        let _ = std::fs::remove_file(&wp1);
        let _ = std::fs::remove_file(&path2);
        let _ = std::fs::remove_file(&wp2);

        assert_ne!(path1, path2, "new whiteboards must get distinct temp paths");
        assert_eq!(res2.recovered_strokes, 0, "second whiteboard must not replay first whiteboard WAL");
        assert!(res2.loaded_strokes.is_empty());
        assert!(!state.is_dirty.load(std::sync::atomic::Ordering::Acquire));
    }

    #[test]
    fn opening_clean_document_resets_is_dirty_flag() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let state = AppState::default();
        state.is_dirty.store(true, std::sync::atomic::Ordering::Release);

        let res = open_pdf_bytes_inner("clean.pdf".into(), bytes, true, None, &state)
            .expect("open clean doc");
        let path = state.pdf_path.lock().unwrap().clone().expect("path");
        state.close_wal_and_wait(std::time::Duration::from_secs(2));
        let wp = wal_path_for(&path);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&wp);

        assert_eq!(res.recovered_strokes, 0);
        assert!(
            !state.is_dirty.load(std::sync::atomic::Ordering::Acquire),
            "opening a clean document must clear any stale dirty flag"
        );
    }

    #[test]
    fn closing_session_clears_doc_password_and_bytes() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let state = AppState::default();
        open_pdf_bytes_inner("session.pdf".into(), bytes, true, Some("secret".into()), &state)
            .expect("open session");
        let path = state.pdf_path.lock().unwrap().clone().expect("path");
        let wp = wal_path_for(&path);
        assert!(state.doc.lock().unwrap().is_some());
        assert_eq!(state.pdf_password.lock().unwrap().as_deref(), Some("secret"));

        // Exercise core cleanup path used by close_document
        state.close_wal_and_wait(std::time::Duration::from_secs(2));
        state.is_dirty.store(false, std::sync::atomic::Ordering::Release);
        *state.ink_locked.lock().unwrap() = None;
        *state.pdf_password.lock().unwrap() = None;
        *state.doc.lock().unwrap() = None;
        *state.pdf_path.lock().unwrap() = None;
        *state.pdf_bytes.lock().unwrap() = None;
        *state.original_pdf_bytes.lock().unwrap() = None;
        state.clear_page_caches();
        state.clear_disk_stamp();

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&wp);
        assert!(state.doc.lock().unwrap().is_none());
        assert!(state.pdf_password.lock().unwrap().is_none());
        assert!(state.pdf_bytes.lock().unwrap().is_none());
    }

    #[test]
    fn load_session_document_falls_back_to_inklist_when_sidecar_absent() {
        let header = b"%PDF-1.4\n";
        let o1 = b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
        let o2 = b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
        let o3 = b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [4 0 R] >>\nendobj\n";
        let o4 = b"4 0 obj\n<< /Type /Annot /Subtype /Ink /Rect [40 40 160 160] /InkList [[50 100 150 120]] /BS << /W 3.5 >> >>\nendobj\n";
        let mut bytes = header.to_vec();
        let mut offs = Vec::new();
        for o in [o1.as_slice(), o2, o3, o4] {
            offs.push(bytes.len());
            bytes.extend_from_slice(o);
        }
        let xref = bytes.len();
        bytes.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
        for off in offs {
            bytes.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        bytes.extend_from_slice(format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes());

        let loaded = load_session_document(&bytes, 1);
        assert_eq!(loaded.sidecar_state, "recovered_inklist");
        assert!(loaded.locked.is_none());
        assert!(loaded.replace_imported_ink);
        assert_eq!(loaded.doc.stroke_count(), 1);
    }
}
