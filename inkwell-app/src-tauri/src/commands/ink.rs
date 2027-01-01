//! Stroke, image and text mutations: WAL journalling, erasing, and syncing the frontend payload into the document.

use super::*;

/// Build the pressure brush for a committed or synced stroke, keeping highlighters flat.
pub(crate) fn stroke_brush(kind: ToolKind, base_width: f64, gamma: Option<f64>) -> Brush {
    Brush {
        base_width,
        min_ratio: if kind == ToolKind::Highlighter { 1.0 } else { 0.30 },
        gamma: if kind == ToolKind::Highlighter {
            1.0
        } else {
            gamma.filter(|g| g.is_finite()).unwrap_or(1.0).clamp(0.3, 3.0)
        },
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn commit_stroke(
    sheet: usize,
    tool: String,
    rgb: [f64; 3],
    base_width: f64,
    samples: Vec<RawSampleInput>,
    client_id: Option<String>,
    gamma: Option<f64>,
    layer: Option<usize>,
    z_order: Option<i64>,
    seq: Option<u64>,
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    check_sheet(sheet)?;
    let sess = state.existing_session(doc_id.as_deref())?;
    refuse_if_ink_locked(&sess)?;
    let seq = journal_seq(&sess, seq);
    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let doc = doc_guard.as_mut().ok_or("No document open")?;

    let tool_kind = match tool.as_str() {
        "highlighter" => ToolKind::Highlighter,
        _ => ToolKind::Pen,
    };

    let stroke_id = if let Some(ref cid) = client_id {
        parse_stroke_id(cid)
    } else {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    };

    let brush = stroke_brush(tool_kind, base_width, gamma);

    let raw_pts: Vec<Sample> = samples
        .into_iter()
        .map(|s| Sample::new(s.x, s.y, s.pressure.clamp(0.0, 1.0), s.t_ms))
        .collect();

    let pts = if raw_pts.len() > 3 {
        inkwell_core::ink::simplify(&raw_pts, 0.025)
    } else {
        raw_pts
    };

    let stroke = Stroke {
        id: stroke_id,
        kind: tool_kind,
        rgb: [rgb[0], rgb[1], rgb[2]],
        brush,
        samples: pts,
    };

    let target_layer = layer.unwrap_or(0);
    let stroke_hex = stroke.id_hex();
    doc.remove_stroke(stroke_id);
    doc.push_stroke_to_layer(sheet, target_layer, stroke.clone());
    if let Some(sh) = doc.sheets.get_mut(sheet) {
        if let Some(z) = z_order {
            sh.stroke_z_orders.insert(stroke_hex, z);
        } else {
            sh.stroke_z_orders.remove(&stroke_hex);
        }
    }

    // Offload WAL append to background worker thread channel.
    // Use compact binary `Added` for ordinary Layer-0 strokes without custom
    // z-order, and `AddedV2` when layer or z-order metadata must survive crashes.
    let wal_entry = if target_layer == 0 && z_order.is_none() {
        WalEntry::Added { sheet, stroke }
    } else {
        WalEntry::AddedV2 {
            sheet,
            stroke,
            layer: target_layer,
            z_order,
            text_markup: None,
        }
    };
    journal(&sess, &state.journal_alarm, wal_entry, seq);

    if !sess.is_dirty.swap(true, std::sync::atomic::Ordering::AcqRel) {
        persist_recovery_manifest(state.inner());
    }
    Ok(client_id.unwrap_or_else(|| stroke_id.to_string()))
}

fn frontend_stroke_to_core(fs: &FrontendStroke, existing_min_ratio: Option<f64>) -> Option<Stroke> {
    let id = parse_stroke_id(&fs.id);
    let kind = match fs.kind.as_str() {
        "highlighter" => ToolKind::Highlighter,
        _ => ToolKind::Pen,
    };
    let mut brush = stroke_brush(kind, fs.base_width, fs.gamma);
    if kind == ToolKind::Pen {
        if let Some(mr) = existing_min_ratio {
            brush.min_ratio = mr;
        }
    }
    let raw_samples: Vec<Sample> = fs.points.iter().map(|p| Sample {
        x: p.x,
        y: p.y,
        p: p.p,
        t: p.t,
    }).collect();

    let is_rect = inkwell_core::ink::is_axis_aligned_rect(&raw_samples).is_some();
    let samples = if !is_rect && raw_samples.len() > 3 {
        inkwell_core::ink::simplify(&raw_samples, 0.025)
    } else {
        raw_samples
    };

    Some(Stroke {
        id,
        kind,
        rgb: fs.rgb,
        brush,
        samples,
    })
}

#[tauri::command]
pub async fn delete_stroke(
    stroke_id_str: String,
    seq: Option<u64>,
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    refuse_if_ink_locked(&sess)?;
    let seq = journal_seq(&sess, seq);
    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let doc = doc_guard.as_mut().ok_or("No document open")?;

    let id = parse_stroke_id(&stroke_id_str);
    let removed = doc.remove_stroke(id);
    if removed {
        journal(&sess, &state.journal_alarm, WalEntry::Removed(id), seq);
        sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
        return Ok(true);
    }
    // The frontend keeps shapes in its stroke list (Plan 095): a delete of
    // one arrives here too.
    if doc.remove_shape(&stroke_id_str) {
        journal(&sess, &state.journal_alarm, WalEntry::ShapeRemoved { id: stroke_id_str }, seq);
        sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
        return Ok(true);
    }
    Ok(false)
}

/// Create or edit a shape (`op` = "upsert") or delete one ("remove"),
/// journalled like a stroke commit.
#[tauri::command]
pub async fn journal_shape_mutation(
    op: String,
    shape: Option<inkwell_core::shape::ShapeObject>,
    shape_id: Option<String>,
    seq: Option<u64>,
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    refuse_if_ink_locked(&sess)?;
    let seq = journal_seq(&sess, seq);
    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let doc = doc_guard.as_mut().ok_or("No document open")?;
    let entry = match op.as_str() {
        "upsert" | "add" => {
            let s = shape.ok_or("upsert needs a shape")?;
            check_sheet(s.sheet)?;
            if s.points.len() < 2 || s.points.len() > 10_000 {
                return Err("invalid shape".to_string());
            }
            doc.upsert_shape(s.sheet, s.clone());
            WalEntry::ShapeUpsert { shape: s }
        }
        "remove" | "delete" => {
            let id = shape_id.ok_or("remove needs a shape id")?;
            doc.remove_shape(&id);
            WalEntry::ShapeRemoved { id }
        }
        other => return Err(format!("unknown shape op {other:?}")),
    };
    journal(&sess, &state.journal_alarm, entry, seq);
    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(true)
}

#[tauri::command]
pub async fn journal_image_mutation(
    op: String,
    image: Option<FrontendImage>,
    image_id: Option<String>,
    seq: Option<u64>,
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    if op == "add" || op == "upsert" {
        if let Some(ref img) = image {
            check_sheet(img.sheet)?;
        }
    }
    let sess = state.existing_session(doc_id.as_deref())?;
    refuse_if_ink_locked(&sess)?;
    let seq = journal_seq(&sess, seq);
    {
        let mut doc_guard = lock_or_recover(&sess.doc, "doc");
        let doc = doc_guard.as_mut().ok_or_else(|| "No document open".to_string())?;
        if op == "add" || op == "upsert" {
            if let Some(ref img) = image {
                doc.push_image(img.sheet, inkwell_core::doc::ImageObject {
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
        } else if op == "remove" || op == "delete" {
            if let Some(ref id) = image_id {
                doc.remove_image(id);
            }
        }
    }
    if op == "add" || op == "upsert" {
        if let Some(ref img) = image {
            journal(&sess, &state.journal_alarm, WalEntry::ImageAdded {
                sheet: img.sheet,
                id: img.id.clone(),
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
            }, seq);
        }
    } else if op == "remove" || op == "delete" {
        if let Some(ref id) = image_id {
            journal(&sess, &state.journal_alarm, WalEntry::ImageRemoved { id: id.clone() }, seq);
        }
    }
    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(true)
}

#[tauri::command]
pub async fn journal_text_mutation(
    op: String,
    text: Option<FrontendText>,
    text_id: Option<String>,
    seq: Option<u64>,
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    if op == "add" || op == "upsert" {
        if let Some(ref t) = text {
            check_sheet(t.sheet)?;
        }
    }
    let sess = state.existing_session(doc_id.as_deref())?;
    refuse_if_ink_locked(&sess)?;
    let seq = journal_seq(&sess, seq);
    {
        let mut doc_guard = lock_or_recover(&sess.doc, "doc");
        let doc = doc_guard.as_mut().ok_or_else(|| "No document open".to_string())?;
        if op == "add" || op == "upsert" {
            if let Some(ref t) = text {
                doc.upsert_text(t.sheet, inkwell_core::doc::TextObject {
                    id: t.id.clone(),
                    sheet: t.sheet,
                    x: t.x,
                    y: t.y,
                    text: t.text.clone(),
                    font_size: t.font_size,
                    color: t.color.clone(),
                    bold: t.bold,
                    italic: t.italic,
                    width: t.width,
                    height: t.height,
                });
            }
        } else if op == "remove" || op == "delete" {
            if let Some(ref id) = text_id {
                doc.remove_text(id);
            }
        }
    }
    if op == "add" || op == "upsert" {
        if let Some(ref t) = text {
            journal(&sess, &state.journal_alarm, WalEntry::TextUpsert {
                sheet: t.sheet,
                id: t.id.clone(),
                x: t.x,
                y: t.y,
                text: t.text.clone(),
                font_size: t.font_size,
                color: t.color.clone(),
                bold: t.bold,
                italic: t.italic,
                width: t.width,
                height: t.height,
            }, seq);
        }
    } else if op == "remove" || op == "delete" {
        if let Some(ref id) = text_id {
            journal(&sess, &state.journal_alarm, WalEntry::TextRemoved { id: id.clone() }, seq);
        }
    }
    sess.is_dirty.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(true)
}

fn validate_payload_sheets(
    images: &Option<Vec<FrontendImage>>,
    strokes: &Option<Vec<FrontendStroke>>,
    texts: &Option<Vec<FrontendText>>,
    shapes: &Option<Vec<inkwell_core::shape::ShapeObject>>,
) -> Result<(), String> {
    if let Some(stroke_list) = strokes {
        for fs in stroke_list {
            check_sheet(fs.sheet)?;
        }
    }
    if let Some(img_list) = images {
        for img in img_list {
            check_sheet(img.sheet)?;
        }
    }
    if let Some(text_list) = texts {
        for t in text_list {
            check_sheet(t.sheet)?;
        }
    }
    if let Some(shape_list) = shapes {
        for s in shape_list {
            check_sheet(s.sheet)?;
        }
    }
    Ok(())
}

/// Mirror the frontend's authoritative object lists into `doc`.
/// Validates every sheet index before mutating `doc`.
pub(super) fn apply_frontend_payload_to_doc(
    doc: &mut Document,
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
) -> Result<(), String> {
    validate_payload_sheets(&images, &strokes, &texts, &shapes)?;

    // If frontend provided the active stroke list, sync doc state completely
    if let Some(ref stroke_list) = strokes {
        let mut existing_min_ratios = std::collections::HashMap::new();
        for sheet in &doc.sheets {
            for layer in &sheet.layers {
                for s in &layer.strokes {
                    existing_min_ratios.insert(s.id, s.brush.min_ratio);
                }
            }
        }
        for sheet in &mut doc.sheets {
            for layer in &mut sheet.layers {
                layer.strokes.clear();
            }
            sheet.stroke_markups.clear();
            sheet.stroke_z_orders.clear();
        }
        for fs in stroke_list {
            if !fs.deleted {
                let id = parse_stroke_id(&fs.id);
                if let Some(core_stroke) = frontend_stroke_to_core(fs, existing_min_ratios.get(&id).copied()) {
                    while doc.sheets.len() <= fs.sheet {
                        doc.sheets.push(inkwell_core::doc::Sheet::bounded(doc.sheets.len()));
                    }
                    while doc.sheets[fs.sheet].layers.len() <= fs.layer {
                        let n = doc.sheets[fs.sheet].layers.len() + 1;
                        doc.sheets[fs.sheet].layers.push(inkwell_core::doc::Layer::new(format!("Layer {n}")));
                    }
                    if let Some(ref mk) = fs.text_markup {
                        doc.sheets[fs.sheet]
                            .stroke_markups
                            .insert(core_stroke.id_hex(), mk.clone());
                    }
                    if let Some(z) = fs.z_order {
                        doc.sheets[fs.sheet]
                            .stroke_z_orders
                            .insert(core_stroke.id_hex(), z);
                    }
                    doc.sheets[fs.sheet].layers[fs.layer].strokes.push(core_stroke);
                }
            }
        }
        doc.reindex_bounded_sheets();
    }

    // If frontend provided the active images list, sync doc state completely
    if let Some(ref img_list) = images {
        for sheet in &mut doc.sheets {
            sheet.images.clear();
        }
        for img in img_list {
            while doc.sheets.len() <= img.sheet {
                doc.sheets.push(inkwell_core::doc::Sheet::bounded(doc.sheets.len()));
            }
            if img.id.starts_with("template_bg_") || img.id.starts_with("img_template_bg_") {
                let parts: Vec<&str> = img.id.split('_').collect();
                if parts.len() >= 4 {
                    doc.sheets[img.sheet].template = Some(parts[3..].join("_"));
                }
            }
            doc.sheets[img.sheet].images.push(inkwell_core::doc::ImageObject {
                id: img.id.clone(),
                sheet: img.sheet,
                x: img.x,
                y: img.y,
                width: img.width,
                height: img.height,
                data_url: inkwell_core::pdf::compact_oversized_opaque_png_data_url(&img.data_url),
                layer: img.layer,
                above_ink: img.above_ink,
                z_order: img.z_order,
                latex: img.latex.clone(),
                latex_color: img.latex_color.clone(),
                vector_ap: img.vector_ap.clone(),
            });
        }
    }

    // If frontend provided the active text objects list, sync doc state completely
    if let Some(ref text_list) = texts {
        for sheet in &mut doc.sheets {
            sheet.text_objects.clear();
        }
        for t in text_list {
            if !t.text.trim().is_empty() {
                while doc.sheets.len() <= t.sheet {
                    doc.sheets.push(inkwell_core::doc::Sheet::bounded(doc.sheets.len()));
                }
                doc.sheets[t.sheet].text_objects.push(inkwell_core::doc::TextObject {
                    id: t.id.clone(),
                    sheet: t.sheet,
                    x: t.x,
                    y: t.y,
                    text: t.text.clone(),
                    font_size: t.font_size,
                    color: t.color.clone(),
                    bold: t.bold,
                    italic: t.italic,
                    width: t.width,
                    height: t.height,
                });
            }
        }
    }

    if let Some(ref bm_list) = bookmarks {
        doc.bookmarks = bm_list.clone();
    }

    // Parametric shapes (Plan 095): the frontend's list is authoritative.
    if let Some(shape_list) = shapes {
        for sheet in &mut doc.sheets {
            sheet.shapes.clear();
        }
        for s in shape_list {
            doc.upsert_shape(s.sheet, s);
        }
    }

    Ok(())
}

pub(super) fn apply_frontend_layers_to_doc(
    doc: &mut Document,
    layers: Option<Vec<Vec<FrontendLayer>>>,
) -> Result<(), String> {
    let Some(sheet_layers) = layers else {
        return Ok(());
    };
    if sheet_layers.len() > 10_000 {
        return Err("Invalid layer payload length".to_string());
    }
    for (sheet_idx, fl_list) in sheet_layers.into_iter().enumerate() {
        check_sheet(sheet_idx)?;
        while doc.sheets.len() <= sheet_idx {
            doc.sheets.push(inkwell_core::doc::Sheet::bounded(doc.sheets.len()));
        }
        let target = &mut doc.sheets[sheet_idx];
        let mut rebuilt = Vec::with_capacity(fl_list.len().max(1));
        if fl_list.is_empty() {
            let mut l = target
                .layers
                .first()
                .cloned()
                .unwrap_or_else(|| inkwell_core::doc::Layer::new("Ink"));
            l.name = "Ink".to_string();
            rebuilt.push(l);
        } else {
            for (idx, fl) in fl_list.into_iter().enumerate() {
                let strokes = target
                    .layers
                    .get_mut(idx)
                    .map(|old| std::mem::take(&mut old.strokes))
                    .unwrap_or_default();
                let mut l = inkwell_core::doc::Layer::new(fl.name);
                l.visible = fl.visible;
                l.locked = fl.locked;
                l.strokes = strokes;
                rebuilt.push(l);
            }
        }
        target.layers = rebuilt;
    }
    Ok(())
}

pub(super) fn apply_frontend_templates_to_doc(
    doc: &mut Document,
    page_templates: Option<Vec<Option<String>>>,
) {
    let Some(templates) = page_templates else { return };
    for (idx, tpl_opt) in templates.into_iter().enumerate() {
        if idx >= doc.sheets.len() {
            break;
        }
        let cleaned = tpl_opt
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "blank");
        doc.sheets[idx].template = cleaned;
    }
}

pub(super) fn apply_frontend_templates(
    sess: &DocSession,
    page_templates: Option<Vec<Option<String>>>,
) -> Result<(), String> {
    if page_templates.is_none() {
        return Ok(());
    }
    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    if let Some(doc) = doc_guard.as_mut() {
        apply_frontend_templates_to_doc(doc, page_templates);
    }
    Ok(())
}

pub(super) fn apply_frontend_layers(
    sess: &DocSession,
    layers: Option<Vec<Vec<FrontendLayer>>>,
) -> Result<(), String> {
    if layers.is_none() {
        return Ok(());
    }
    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    if let Some(doc) = doc_guard.as_mut() {
        apply_frontend_layers_to_doc(doc, layers)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn set_sheet_layers(
    sheet: usize,
    layers: Vec<FrontendLayer>,
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    check_sheet(sheet)?;
    let sess = state.existing_session(doc_id.as_deref())?;
    refuse_if_ink_locked(&sess)?;
    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    let doc = doc_guard.as_mut().ok_or("No document open")?;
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
        for (idx, fl) in layers.into_iter().enumerate() {
            let strokes = target
                .layers
                .get_mut(idx)
                .map(|old| std::mem::take(&mut old.strokes))
                .unwrap_or_default();
            let mut l = inkwell_core::doc::Layer::new(fl.name);
            l.visible = fl.visible;
            l.locked = fl.locked;
            l.strokes = strokes;
            rebuilt.push(l);
        }
    }
    let wal_layers: Vec<inkwell_core::doc::Layer> = rebuilt
        .iter()
        .map(|l| {
            let mut meta = inkwell_core::doc::Layer::new(l.name.clone());
            meta.visible = l.visible;
            meta.locked = l.locked;
            meta
        })
        .collect();
    target.layers = rebuilt;
    drop(doc_guard);

    let seq = journal_seq(&sess, None);
    journal(
        &sess,
        &state.journal_alarm,
        WalEntry::SheetLayersSet { sheet, layers: wal_layers },
        seq,
    );
    if !sess.is_dirty.swap(true, std::sync::atomic::Ordering::AcqRel) {
        persist_recovery_manifest(state.inner());
    }
    Ok(())
}

/// Mirror the frontend's authoritative object lists into the session's document
/// model. Used by incremental save.
pub(super) fn apply_frontend_payload(
    sess: &DocSession,
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
) -> Result<(), String> {
    // Validate sheet indices even if no document is open yet.
    validate_payload_sheets(&images, &strokes, &texts, &shapes)?;

    let mut doc_guard = lock_or_recover(&sess.doc, "doc");
    if let Some(doc) = doc_guard.as_mut() {
        apply_frontend_payload_to_doc(doc, images, strokes, texts, bookmarks, shapes)?;
    }

    Ok(())
}

pub(crate) fn compute_document_info(sess: &DocSession) -> Result<serde_json::Value, String> {
    let doc_stats = sess.doc.lock().ok().and_then(|g| {
        g.as_ref().map(|doc| {
            let sheets = doc.sheets.len();
            let strokes = doc.stroke_count();
            let samples = doc.sample_count();
            let shapes: usize = doc.sheets.iter().map(|s| s.shapes.len()).sum();
            let texts: usize = doc
                .sheets
                .iter()
                .map(|s| s.text_objects.iter().filter(|t| !t.text.trim().is_empty()).count())
                .sum();
            let images: usize = doc
                .sheets
                .iter()
                .map(|s| {
                    s.images
                        .iter()
                        .filter(|im| !im.id.starts_with("template_bg_") && !im.id.starts_with("img_template_bg_"))
                        .count()
                })
                .sum();
            (sheets, strokes, samples, shapes, texts, images)
        })
    });

    let Some((sheets, strokes, samples, shapes, texts, images)) = doc_stats else {
        return Err("No document open".to_string());
    };

    let pdf_path = sess.pdf_path.lock().ok().and_then(|g| g.clone());
    let temp_dir = std::env::temp_dir();
    let is_temp_path = pdf_path.as_ref().is_some_and(|p| p.starts_with(&temp_dir));
    let pdf_bytes_opt = sess.pdf_bytes.lock().ok().and_then(|g| g.clone());
    let file_size_bytes: u64 = if let Some(ref p) = pdf_path.as_ref().filter(|_| !is_temp_path) {
        std::fs::metadata(p)
            .map(|m| m.len())
            .unwrap_or_else(|_| pdf_bytes_opt.as_ref().map(|b| b.len() as u64).unwrap_or(0))
    } else {
        pdf_bytes_opt.as_ref().map(|b| b.len() as u64).unwrap_or(0)
    };
    let pdf_version = pdf_bytes_opt
        .as_deref()
        .and_then(|b| parse_pdf_header_version(b))
        .unwrap_or_else(|| "1.7".to_string());
    let is_dirty = sess.is_dirty.load(std::sync::atomic::Ordering::Relaxed);
    let ink_locked = sess.ink_locked.lock().ok().and_then(|g| g.clone());

    Ok(serde_json::json!({
        "sheets": sheets,
        "pages": sheets,
        "strokes": strokes,
        "samples": samples,
        "shapes": shapes,
        "texts": texts,
        "images": images,
        "file_path": if is_temp_path { None } else { pdf_path.map(|p| p.to_string_lossy().to_string()) },
        "is_temp": is_temp_path,
        "file_size_bytes": file_size_bytes,
        "pdf_version": pdf_version,
        "is_dirty": is_dirty,
        "ink_locked": ink_locked.is_some(),
        "ink_locked_reason": ink_locked,
    }))
}

#[tauri::command]
pub async fn get_document_info(
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    compute_document_info(&sess)
}

fn parse_pdf_header_version(bytes: &[u8]) -> Option<String> {
    let head = std::str::from_utf8(bytes.get(..32).unwrap_or(bytes)).ok()?;
    let rest = head.strip_prefix("%PDF-")?;
    let ver: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    if ver.is_empty() { None } else { Some(ver) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stroke_brush_uses_constant_width_for_highlighters_and_taper_for_pens() {
        let hl = stroke_brush(ToolKind::Highlighter, 16.0, Some(0.5));
        assert_eq!(hl.min_ratio, 1.0);
        assert_eq!(hl.gamma, 1.0);
        assert_eq!(hl.base_width, 16.0);

        let pen = stroke_brush(ToolKind::Pen, 2.0, None);
        assert_eq!(pen.min_ratio, 0.30);
        assert_eq!(pen.gamma, 1.0);
        assert_eq!(pen.base_width, 2.0);
    }

    #[test]
    fn stroke_brush_applies_and_clamps_pressure_gamma() {
        let soft = stroke_brush(ToolKind::Pen, 2.0, Some(0.5));
        let neutral = stroke_brush(ToolKind::Pen, 2.0, Some(1.0));
        let firm = stroke_brush(ToolKind::Pen, 2.0, Some(2.0));
        assert!(soft.width_for(0.25) > neutral.width_for(0.25));
        assert!(firm.width_for(0.25) < neutral.width_for(0.25));

        assert!((stroke_brush(ToolKind::Pen, 2.0, Some(0.05)).gamma - 0.3).abs() < f64::EPSILON);
        assert!((stroke_brush(ToolKind::Pen, 2.0, Some(9.0)).gamma - 3.0).abs() < f64::EPSILON);
        assert!((stroke_brush(ToolKind::Pen, 2.0, Some(f64::NAN)).gamma - 1.0).abs() < f64::EPSILON);
    }

    #[test]
    fn parse_pdf_header_version_extracts_standard_headers() {
        assert_eq!(parse_pdf_header_version(b"%PDF-1.7\n").as_deref(), Some("1.7"));
        assert_eq!(parse_pdf_header_version(b"%PDF-2.0\r\n").as_deref(), Some("2.0"));
        assert_eq!(parse_pdf_header_version(b"not-a-pdf"), None);
    }

    #[test]
    fn compute_document_info_reports_rich_counts_and_hides_temp_path() {
        let state = AppState::default();
        let sess = state.active_session();
        assert!(compute_document_info(&sess).is_err());

        let mut doc = Document::for_pdf(2);
        let mut s = inkwell_core::Stroke::new(
            1,
            ToolKind::Pen,
            [0.0, 0.0, 0.0],
            stroke_brush(ToolKind::Pen, 2.0, Some(1.4)),
        );
        s.samples.push(inkwell_core::Sample { x: 10.0, y: 10.0, p: 0.5, t: 0.0 });
        s.samples.push(inkwell_core::Sample { x: 20.0, y: 20.0, p: 0.5, t: 16.0 });
        doc.push_stroke(0, s);
        doc.push_image(0, inkwell_core::doc::ImageObject {
            id: "template_bg_0_grid".into(),
            sheet: 0,
            x: 0.0,
            y: 0.0,
            width: 595.0,
            height: 842.0,
            data_url: "data:image/png;base64,AA==".into(),
            ..Default::default()
        });
        doc.push_image(0, inkwell_core::doc::ImageObject {
            id: "img_1".into(),
            sheet: 0,
            x: 10.0,
            y: 10.0,
            width: 50.0,
            height: 50.0,
            data_url: "data:image/png;base64,AA==".into(),
            ..Default::default()
        });
        *sess.doc.lock().unwrap() = Some(doc);
        *sess.pdf_bytes.lock().unwrap() = Some(std::sync::Arc::new(b"%PDF-1.6\nbody".to_vec()));
        *sess.pdf_path.lock().unwrap() = Some(std::env::temp_dir().join("inkwell-blank-test.pdf"));

        let info = compute_document_info(&sess).expect("doc info");
        assert_eq!(info["pages"], 2);
        assert_eq!(info["strokes"], 1);
        assert_eq!(info["images"], 1); // template_bg excluded
        assert_eq!(info["pdf_version"], "1.6");
        assert!(info["file_path"].is_null());
        assert_eq!(info["is_temp"], true);
        assert_eq!(info["file_size_bytes"], 13);
    }
}
