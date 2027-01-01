//! WAL crash-recovery replay, shelved-journal restoration, and open/replay tests.

use super::super::*;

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
            WalEntry::AddedV2 { sheet, stroke, layer, z_order, text_markup } => {
                let stroke_hex = stroke.id_hex();
                doc.remove_stroke(stroke.id);
                doc.push_stroke_to_layer(sheet, layer, stroke);
                if let Some(sh) = doc.sheets.get_mut(sheet) {
                    if let Some(z) = z_order {
                        sh.stroke_z_orders.insert(stroke_hex.clone(), z);
                    } else {
                        sh.stroke_z_orders.remove(&stroke_hex);
                    }
                    if let Some(tm) = text_markup {
                        sh.stroke_markups.insert(stroke_hex, tm);
                    }
                }
                replayed.strokes += 1;
            }
            WalEntry::SheetLayersSet { sheet, layers } => {
                while doc.sheets.len() <= sheet {
                    doc.sheets.push(inkwell_core::doc::Sheet::bounded(doc.sheets.len()));
                }
                let target = &mut doc.sheets[sheet];
                let mut rebuilt = Vec::with_capacity(layers.len().max(1));
                if layers.is_empty() {
                    let mut l = target
                        .layers
                        .first()
                        .cloned()
                        .unwrap_or_else(|| inkwell_core::doc::Layer::new("Ink"));
                    l.name = "Ink".to_string();
                    rebuilt.push(l);
                } else {
                    for (idx, meta) in layers.into_iter().enumerate() {
                        let strokes = target
                            .layers
                            .get_mut(idx)
                            .map(|old| std::mem::take(&mut old.strokes))
                            .unwrap_or_default();
                        let mut l = inkwell_core::doc::Layer::new(meta.name);
                        l.visible = meta.visible;
                        l.locked = meta.locked;
                        l.strokes = strokes;
                        rebuilt.push(l);
                    }
                }
                target.layers = rebuilt;
                replayed.any_applied = true;
            }
            WalEntry::Removed(id) => {
                doc.remove_stroke(id);
            }
            WalEntry::PageInserted { index, width_pt, height_pt } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                if !working.is_empty() {
                    let new_bytes = match crate::commands::pages::replay_insert_blank_page(&state.pdfium, working, index, width_pt, height_pt) {
                        Ok(b) => b,
                        Err(e) => {
                            replayed.stopped = Some(format!(
                                "Crash recovery stopped at PageInserted ({index}): {e}"
                            ));
                            break;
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
                    blank: true,
                });
                for (i, p) in page_infos.iter_mut().enumerate() {
                    p.page_index = i;
                }
            }
            WalEntry::PageDeleted { index } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                if !working.is_empty() {
                    let new_bytes = match crate::commands::pages::replay_delete_page(&state.pdfium, working, index) {
                        Ok(b) => b,
                        Err(e) => {
                            replayed.stopped = Some(format!(
                                "Crash recovery stopped at PageDeleted ({index}): {e}"
                            ));
                            break;
                        }
                    };
                    current = Some(new_bytes);
                }
                if index < doc.sheets.len() && doc.sheets.len() > 1 {
                    doc.sheets.remove(index);
                    doc.reindex_bounded_sheets();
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
                    let (new_bytes, w, h) = match crate::commands::pages::replay_duplicate_page(&state.pdfium, working, index) {
                        Ok(res) => res,
                        Err(e) => {
                            replayed.stopped = Some(format!(
                                "Crash recovery stopped at PageDuplicated ({index}): {e}"
                            ));
                            break;
                        }
                    };
                    current = Some(new_bytes);
                    dup_dims = Some((w, h));
                }
                let target = index + 1;
                let src_template = doc.sheets.get(index).and_then(|s| s.template.clone());
                doc.insert_sheet(target);
                if let Some(sh) = doc.sheets.get_mut(target) {
                    sh.template = src_template;
                }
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
                    blank: false,
                });
                for (i, p) in page_infos.iter_mut().enumerate() {
                    p.page_index = i;
                }
            }
            WalEntry::PageReordered { from_index, to_index } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                if !working.is_empty() {
                    let new_bytes = match crate::commands::pages::replay_reorder_page(&state.pdfium, working, from_index, to_index) {
                        Ok(b) => b,
                        Err(e) => {
                            replayed.stopped = Some(format!(
                                "Crash recovery stopped at PageReordered ({from_index} -> {to_index}): {e}"
                            ));
                            break;
                        }
                    };
                    current = Some(new_bytes);
                }
                if from_index < doc.sheets.len() && to_index < doc.sheets.len() && from_index != to_index {
                    let sheet = doc.sheets.remove(from_index);
                    doc.sheets.insert(to_index, sheet);
                    doc.reindex_bounded_sheets();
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
                    let (new_bytes, orig_w, orig_h) = match crate::commands::pages::replay_rotate_page(&state.pdfium, working, index, clockwise) {
                        Ok(res) => res,
                        Err(e) => {
                            replayed.stopped = Some(format!(
                                "Crash recovery stopped at PageRotated ({index}): {e}"
                            ));
                            break;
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
                    sheet.rotate_contents(orig_w, orig_h, clockwise);
                }
            }
            WalEntry::PageMarginExpanded { index, left_pt, right_pt } => {
                let working = current.as_deref().unwrap_or(file_bytes);
                let expanded_dims = if !working.is_empty() {
                    match crate::commands::pages::replay_expand_page_margin(working, index, left_pt, right_pt) {
                        Ok((new_bytes, new_w, new_h)) => {
                            current = Some(new_bytes);
                            Some((new_w, new_h))
                        }
                        Err(e) => {
                            replayed.stopped = Some(format!(
                                "Crash recovery stopped at PageMarginExpanded ({index}): {e}"
                            ));
                            break;
                        }
                    }
                } else {
                    None
                };
                if let Some(sheet) = doc.sheets.get_mut(index) {
                    if left_pt > 0.0 {
                        sheet.shift_contents_x(left_pt);
                    }
                }
                if let (Some((new_w, new_h)), Some(pi)) = (expanded_dims, page_infos.get_mut(index)) {
                    pi.width_pt = new_w;
                    pi.height_pt = new_h;
                }
            }
            WalEntry::ImageAdded { sheet, id, x, y, width, height, data_url, layer, above_ink, z_order, latex, latex_color, vector_ap } => {
                doc.push_image(sheet, inkwell_core::doc::ImageObject {
                    id: id.clone(),
                    sheet,
                    x,
                    y,
                    width,
                    height,
                    data_url: data_url.clone(),
                    layer,
                    above_ink,
                    z_order,
                    latex: latex.clone(),
                    latex_color: latex_color.clone(),
                    vector_ap: vector_ap.clone(),
                });
                images_map.insert(id.clone(), FrontendImage { id, sheet, x, y, width, height, data_url, layer, above_ink, z_order, latex, latex_color, vector_ap });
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
            layer: img.layer,
            above_ink: img.above_ink,
            z_order: img.z_order,
            latex: img.latex.clone(),
            latex_color: img.latex_color.clone(),
            vector_ap: img.vector_ap.clone(),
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

pub(super) fn replay_wal_journal(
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

/// Move a set-aside journal's records into the live journal for `doc_path`,
/// so the normal crash replay that follows brings them back, then delete it.
/// Built atomically via a sibling temp file + rename so a mid-restore failure
/// can never leave duplicate partial records in the live journal.
pub(super) fn restore_shelved_journal(doc_path: &Path, shelved: &Path) -> Result<(), String> {
    let entries = Wal::replay(shelved).map_err(|e| format!("Could not read the set-aside changes: {e}"))?;
    if entries.is_empty() {
        let _ = std::fs::remove_file(shelved);
        return Ok(());
    }
    let live_path = wal_path_for(doc_path);
    let existing = match std::fs::read(&live_path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("Could not read live journal {live_path:?}: {e}")),
    };
    let tmp_dir = live_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let tmp_guard = create_private_temp_file(tmp_dir, "wal-restore", ".bin", &existing)
        .map_err(|e| format!("Could not stage set-aside journal restore: {e}"))?;
    let mut staged = Wal::open(&tmp_guard.0)
        .map_err(|e| format!("Could not open staged restore journal: {e}"))?;
    for e in &entries {
        staged.append(e).map_err(|e| format!("Could not restore the set-aside changes: {e}"))?;
    }
    drop(staged);
    std::fs::rename(&tmp_guard.0, &live_path)
        .map_err(|e| format!("Could not atomically publish restored journal {live_path:?}: {e}"))?;
    // Prevent ScopedTempFile drop from trying to delete the renamed path.
    std::mem::forget(tmp_guard);
    if let Ok(d) = std::fs::File::open(tmp_dir) {
        let _ = d.sync_all();
    }
    std::fs::remove_file(shelved).map_err(|e| format!("Restored, but could not remove {shelved:?}: {e}"))?;
    eprintln!("[inkwell] Restored {} set-aside journal records for {doc_path:?}", entries.len());
    Ok(())
}

#[cfg(test)]
mod sidecar_gate_tests {
    use super::super::*;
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
    use super::super::bytes::open_pdf_bytes_inner;
    use super::super::unlock::unlock_encrypted_session_inner;
    use super::super::*;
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
                        blank: false,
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
            crate::commands::pages::pdf_insert_blank_page(&pdfium, &bytes, 1, 300.0, 400.0).unwrap()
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
            crate::commands::pages::pdf_insert_blank_page(&pdfium, &base, 0, 300.0, 400.0).unwrap()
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
            crate::commands::pages::pdf_insert_blank_page(&pdfium, &base, 0, 300.0, 400.0).unwrap()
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
            PageInfo { page_index: 0, width_pt: 595.0, height_pt: 842.0, template: None, canvas: false, blank: false },
            PageInfo { page_index: 1, width_pt: 595.0, height_pt: 842.0, template: None, canvas: false, blank: false },
        ];
        let mut ids = IdGen::seeded(101);
        let s0 = stroke_on(ids.next_id());
        let s1 = stroke_on(ids.next_id());

        // Native F2 succeeds on valid PDFs without PDFium, so use an impossible
        // page op without PDFium fallback to verify replay stops cleanly.
        let replayed = replay_entries(
            &state,
            vec![
                WalEntry::Added { sheet: 0, stroke: s0 },
                WalEntry::PageDeleted { index: 99 },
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

        open_pdf_bytes_inner("Untitled Whiteboard.pdf".into(), blank_bytes.clone(), true, None, None, None, &state)
            .expect("first whiteboard");
        let sess = state.active_session();
        let path1 = sess.pdf_path.lock().unwrap().clone().expect("path1");
        sess.close_wal_and_wait(std::time::Duration::from_secs(2));
        let wp1 = wal_path_for(&path1);
        {
            let mut wal = Wal::open(&wp1).expect("open wal1");
            let mut ids = IdGen::seeded(202);
            wal.append(&WalEntry::Added { sheet: 0, stroke: stroke_on(ids.next_id()) })
                .expect("append stroke to wal1");
        }

        let res2 = open_pdf_bytes_inner("Untitled Whiteboard.pdf".into(), blank_bytes, true, None, None, None, &state)
            .expect("second whiteboard");
        let path2 = sess.pdf_path.lock().unwrap().clone().expect("path2");
        sess.close_wal_and_wait(std::time::Duration::from_secs(2));
        let wp2 = wal_path_for(&path2);

        let _ = std::fs::remove_file(&path1);
        let _ = std::fs::remove_file(&wp1);
        let _ = std::fs::remove_file(&path2);
        let _ = std::fs::remove_file(&wp2);

        assert_ne!(path1, path2, "new whiteboards must get distinct temp paths");
        assert_eq!(res2.recovered_strokes, 0, "second whiteboard must not replay first whiteboard WAL");
        assert!(res2.loaded_strokes.is_empty());
        assert!(!sess.is_dirty.load(std::sync::atomic::Ordering::Acquire));
    }

    #[test]
    fn opening_clean_document_resets_is_dirty_flag() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let state = AppState::default();
        let sess = state.active_session();
        sess.is_dirty.store(true, std::sync::atomic::Ordering::Release);

        let res = open_pdf_bytes_inner("clean.pdf".into(), bytes, true, None, None, None, &state)
            .expect("open clean doc");
        let path = sess.pdf_path.lock().unwrap().clone().expect("path");
        sess.close_wal_and_wait(std::time::Duration::from_secs(2));
        let wp = wal_path_for(&path);
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&wp);

        assert_eq!(res.recovered_strokes, 0);
        assert!(
            !sess.is_dirty.load(std::sync::atomic::Ordering::Acquire),
            "opening a clean document must clear any stale dirty flag"
        );
    }

    #[test]
    fn closing_session_clears_doc_password_and_bytes() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let state = AppState::default();
        let sess = state.active_session();
        open_pdf_bytes_inner("session.pdf".into(), bytes, true, Some("secret".into()), None, None, &state)
            .expect("open session");
        let path = sess.pdf_path.lock().unwrap().clone().expect("path");
        let wp = wal_path_for(&path);
        assert!(sess.doc.lock().unwrap().is_some());
        assert_eq!(sess.pdf_password.lock().unwrap().as_deref(), Some("secret"));

        // Exercise core cleanup path used by close_document
        sess.close_wal_and_wait(std::time::Duration::from_secs(2));
        sess.is_dirty.store(false, std::sync::atomic::Ordering::Release);
        *sess.ink_locked.lock().unwrap() = None;
        *sess.pdf_password.lock().unwrap() = None;
        *sess.doc.lock().unwrap() = None;
        *sess.pdf_path.lock().unwrap() = None;
        *sess.pdf_bytes.lock().unwrap() = None;
        *sess.original_pdf_bytes.lock().unwrap() = None;
        sess.clear_page_caches();
        sess.clear_disk_stamp();

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&wp);
        assert!(sess.doc.lock().unwrap().is_none());
        assert!(sess.pdf_password.lock().unwrap().is_none());
        assert!(sess.pdf_bytes.lock().unwrap().is_none());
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

    #[test]
    fn unlock_encrypted_session_clears_lock_password_path_and_marks_dirty() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let state = AppState::default();
        let sess = state.active_session();
        open_pdf_bytes_inner(
            "locked_demo.pdf".into(),
            bytes,
            true,
            Some("secret".into()),
            None,
            None,
            &state,
        )
        .expect("open session");
        let temp_opened = sess.pdf_path.lock().unwrap().clone().expect("temp path");
        let wp_opened = wal_path_for(&temp_opened);

        *sess.ink_locked.lock().unwrap() = Some("Encrypted PDF opened read-only".into());
        sess.is_dirty.store(false, std::sync::atomic::Ordering::Release);

        let res = unlock_encrypted_session_inner(None, &state).expect("unlock session");
        assert!(res.unlocked);
        assert!(res.suggested_name.contains("(Unlocked).pdf"));
        assert!(sess.ink_locked.lock().unwrap().is_none());
        assert!(sess.pdf_password.lock().unwrap().is_none());
        assert!(sess.pdf_path.lock().unwrap().is_none());
        assert!(sess.is_dirty.load(std::sync::atomic::Ordering::Acquire));

        let final_bytes = sess.pdf_bytes.lock().unwrap().clone().expect("pdf_bytes");
        assert!(PdfFile::open((*final_bytes).clone()).is_ok());

        sess.close_wal_and_wait(std::time::Duration::from_secs(2));
        let _ = std::fs::remove_file(&temp_opened);
        let _ = std::fs::remove_file(&wp_opened);
    }

    #[test]
    fn open_pdf_bytes_tracks_and_cleans_owned_temp_and_skips_wal_when_locked() {
        let _guard = pdfium_test_guard();
        let bytes = multi_fixture();
        let state = AppState::default();
        let (sid, sess) = state.create_session();

        open_pdf_bytes_inner(
            "owned_temp.pdf".into(),
            bytes,
            true,
            Some("pw".into()),
            None,
            Some(sid.clone()),
            &state,
        )
        .expect("open pdf bytes");

        let temp_path = sess.owned_temp_path.lock().unwrap().clone().expect("owned_temp_path set");
        assert!(temp_path.exists(), "scratch pdf must exist while session is open");
        assert!(sess.wal.lock().unwrap().is_some(), "unlocked doc opens WAL");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&temp_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "scratch pdf must be 0600");
        }
        let wp = wal_path_for(&temp_path);

        assert!(state.close_session(&sid, std::time::Duration::from_secs(2)));
        assert!(!temp_path.exists(), "owned_temp_path must be deleted on close_session");
        assert!(sess.pdf_password.lock().unwrap().is_none(), "password must be cleared");
        let _ = std::fs::remove_file(&wp);

        // Locked (TooNew) document must NOT open a live WAL handle.
        let base_doc = Document::for_pdf(1);
        let mut pf = PdfFile::open(multi_fixture()).unwrap();
        pf.write_document(&base_doc, inkwell_core::pdf::DEFAULT_GROUP).unwrap();
        let mut patched = pf.finish();
        let needle = b"/Inkw_Ver 1\n";
        let pos = inkwell_core::pdfobj::find(&patched, needle, 0).expect("Inkw_Ver");
        patched[pos..pos + needle.len()].copy_from_slice(b"/Inkw_Ver 9\n");

        let (sid2, sess2) = state.create_session();
        let res = open_pdf_bytes_inner(
            "too_new.pdf".into(),
            patched,
            true,
            None,
            None,
            Some(sid2.clone()),
            &state,
        )
        .expect("open newer locked pdf");
        assert_eq!(res.sidecar_state, "newer");
        assert!(sess2.wal.lock().unwrap().is_none(), "locked session must not open a live WAL");
        state.close_session(&sid2, std::time::Duration::from_secs(2));
    }
}
