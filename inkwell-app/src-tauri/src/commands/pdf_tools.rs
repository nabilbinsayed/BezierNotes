//! Built-in native PDF utility tools (Tier 1):
//!
//! * Merge multiple PDF files into one vector PDF (`merge_pdfs_dialog`)
//! * Convert PNG/JPEG images into a multi-page PDF (`images_to_pdf_dialog`)
//! * Split selected pages into individual 1-page PDFs (`split_pdf_into_files_dialog`)
//! * Render selected pages (with vector ink/templates/notes) to PNG (`export_pages_png_dialog`)
//!
//! All operations preserve vector fidelity, never mutate live editing sessions,
//! and write every output file atomically via `atomic_write`.

use super::*;
use super::export::{build_export_pdf_bytes, validate_export_path, ExportPayload};
use image::ImageEncoder;

const MAX_PNG_EDGE_PX: i32 = 4096;
const MAX_DROPPED_IMAGE_BYTES: u64 = 25 * 1024 * 1024;

fn encode_base64_standard(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 0x3F) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 0x3F) as usize] as char } else { '=' });
    }
    out
}

/// Read a dropped local raster image (PNG/JPEG/WebP/GIF) as a base64 data URL
/// so the frontend can insert it onto the active page cleanly.
#[tauri::command]
pub async fn read_dropped_image_data_url(path: String) -> Result<String, String> {
    let pb = PathBuf::from(&path);
    refuse_parent_dir(&pb, "the dropped image path")?;
    let ext = pb
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return Err("Unsupported image format (use PNG, JPEG, WebP, or GIF)".to_string()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let meta = std::fs::metadata(&pb)
            .map_err(|e| format!("Could not inspect image {}: {e}", pb.display()))?;
        if meta.len() > MAX_DROPPED_IMAGE_BYTES {
            return Err("Dropped image exceeds the 25 MB limit".to_string());
        }
        let bytes = std::fs::read(&pb)
            .map_err(|e| format!("Could not read image {}: {e}", pb.display()))?;
        Ok(format!("data:{mime};base64,{}", encode_base64_standard(&bytes)))
    })
    .await
    .map_err(|e| format!("Image read task failed: {e}"))?
}

/// Convert dropped PNG/JPEG image paths directly into a new multi-page PDF via Save dialog.
#[tauri::command]
pub async fn images_to_pdf_from_paths_dialog(
    paths: Vec<String>,
    window: tauri::Window,
) -> Result<ImagesToPdfResult, String> {
    if paths.is_empty() {
        return Err("Select at least one image".to_string());
    }
    let mut img_paths = Vec::with_capacity(paths.len());
    for raw in paths {
        let pb = PathBuf::from(&raw);
        refuse_parent_dir(&pb, "the dropped image path")?;
        let ext = pb
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(ext.as_str(), "png" | "jpg" | "jpeg") {
            img_paths.push(pb);
        }
    }
    if img_paths.is_empty() {
        return Err("Drop PNG or JPEG images to create a PDF".to_string());
    }

    let default_stem = img_paths
        .first()
        .and_then(|p| p.file_stem())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Images".to_string());
    let default_name = format!("{}.pdf", sanitize_file_stem(&default_stem));

    let save_win = window.clone();
    let save_opt = tauri::async_runtime::spawn_blocking(move || {
        save_win
            .dialog()
            .file()
            .set_title("Save PDF from Dropped Images")
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(out_fp) = save_opt else {
        return Err("CANCELLED".to_string());
    };
    let out_path_buf = out_fp.into_path().map_err(|e| e.to_string())?;
    let out_path = validate_export_path(&out_path_buf.to_string_lossy())?;

    tauri::async_runtime::spawn_blocking(move || {
        let mut owned: Vec<Vec<u8>> = Vec::with_capacity(img_paths.len());
        for p in &img_paths {
            let meta = std::fs::metadata(p)
                .map_err(|e| format!("Could not inspect image {}: {e}", p.display()))?;
            if meta.len() > MAX_DROPPED_IMAGE_BYTES {
                return Err(format!(
                    "Image {} exceeds the 25 MB limit.",
                    p.file_name().and_then(|n| n.to_str()).unwrap_or("file")
                ));
            }
            let data = std::fs::read(p)
                .map_err(|e| format!("Could not read image {}: {e}", p.display()))?;
            owned.push(data);
        }
        let page_count = owned.len();
        let slices: Vec<&[u8]> = owned.iter().map(|b| b.as_slice()).collect();
        let pdf_bytes = inkwell_core::pdf::build_pdf_from_images(&slices)
            .map_err(|e| format!("Failed to build PDF from images: {e}"))?;
        atomic_write(&out_path, &pdf_bytes)
            .map_err(|e| format!("Failed atomic save to {:?}: {e}", out_path))?;
        Ok(ImagesToPdfResult {
            path: out_path.to_string_lossy().to_string(),
            page_count,
        })
    })
    .await
    .map_err(|e| format!("Images-to-PDF task failed: {e}"))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePdfResult {
    pub path: String,
    pub page_count: usize,
    pub source_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImagesToPdfResult {
    pub path: String,
    pub page_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PngExportResult {
    pub output_path: String,
    pub page_count: usize,
    pub is_directory: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitPdfResult {
    pub output_dir: String,
    pub page_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfFilePreview {
    pub kind: String,
    pub path: Option<String>,
    pub name: String,
    pub page_count: usize,
    pub file_size: u64,
    pub width_pt: f64,
    pub height_pt: f64,
    pub thumbnail_data_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageFilePreview {
    pub path: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub file_size: u64,
    pub thumbnail_data_url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeSourceItem {
    pub kind: String,
    pub path: Option<String>,
    pub page_range: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderedImageItem {
    pub path: String,
    #[serde(default)]
    pub rotate_deg: u16,
}

/// Render page 0 of `pdf_bytes` into a compact PNG data URL for studio previews.
fn render_first_page_thumb_from_doc(doc: &PdfDocument<'_>, max_edge: i32) -> Result<(usize, f64, f64, Option<String>), String> {
    let count = doc.pages().len() as usize;
    if count == 0 {
        return Ok((0, 595.0, 842.0, None));
    }
    let page = doc
        .pages()
        .get(0)
        .map_err(|e| format!("PDFium page 1 error: {e:?}"))?;
    let w_pt = (page.width().value as f64).max(1.0);
    let h_pt = (page.height().value as f64).max(1.0);
    let scale = (max_edge as f64 / w_pt.max(h_pt)).clamp(0.05, 1.0);
    let tw = ((w_pt * scale).round() as i32).clamp(24, max_edge);
    let th = ((h_pt * scale).round() as i32).clamp(24, max_edge);

    let mut rgba = vec![255u8; (tw as usize) * (th as usize) * 4];
    let mut bitmap = PdfBitmap::from_bytes(tw as Pixels, th as Pixels, PdfBitmapFormat::BGRA, &mut rgba)
        .map_err(|e| format!("Thumbnail bitmap alloc failed: {e:?}"))?;
    let cfg = PdfRenderConfig::new()
        .set_fixed_size(tw as Pixels, th as Pixels)
        .clear_before_rendering(false)
        .render_annotations(true);
    page.render_into_bitmap_with_config(&mut bitmap, &cfg)
        .map_err(|e| format!("Thumbnail render failed: {e:?}"))?;
    drop(bitmap);

    // `PdfRenderConfig::new()` in `pdfium-render` enables `FPDF_REVERSE_BYTE_ORDER`
    // by default, so PDFium renders directly in RGBA byte order (do NOT swap R/B).
    for px in rgba.as_chunks_mut::<4>().0 {
        let a = px[3];
        if a < 255 {
            if a == 0 {
                *px = [255, 255, 255, 255];
            } else {
                let a16 = a as u16;
                let inv = 255 - a16;
                px[0] = ((px[0] as u16 * a16 + 255 * inv) / 255) as u8;
                px[1] = ((px[1] as u16 * a16 + 255 * inv) / 255) as u8;
                px[2] = ((px[2] as u16 * a16 + 255 * inv) / 255) as u8;
                px[3] = 255;
            }
        }
    }
    let mut png_bytes = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png_bytes)
        .write_image(&rgba, tw as u32, th as u32, image::ExtendedColorType::Rgba8)
        .map_err(|e| format!("Thumbnail PNG encode failed: {e}"))?;
    let data_url = format!("data:image/png;base64,{}", encode_base64_standard(&png_bytes));
    Ok((count, w_pt, h_pt, Some(data_url)))
}

fn render_first_page_thumb_data_url(pdfium: &Pdfium, pdf_bytes: &[u8], max_edge: i32) -> Result<(usize, f64, f64, Option<String>), String> {
    let doc = pdfium
        .load_pdf_from_byte_slice(pdf_bytes, None)
        .map_err(|e| format!("Could not open PDF (encrypted or invalid?): {e:?}"))?;
    render_first_page_thumb_from_doc(&doc, max_edge)
}

/// Stream cover thumbnail directly from disk via PDFium's file reader instead
/// of loading 10–128 MB PDFs into RAM just to render a 280px welcome card.
fn render_first_page_thumb_data_url_from_path(pdfium: &Pdfium, path: &Path, max_edge: i32) -> Result<(usize, f64, f64, Option<String>), String> {
    let doc = pdfium
        .load_pdf_from_file(path, None)
        .map_err(|e| format!("Could not open PDF (encrypted or invalid?): {e:?}"))?;
    render_first_page_thumb_from_doc(&doc, max_edge)
}

/// Parse an optional user page-range spec (e.g. `"1-3, 5"`) against `total_pages`
/// into `(pdfium_spec_string, zero_based_indices)`.
fn parse_merge_page_range_indices(spec: Option<&str>, total_pages: usize) -> Result<(String, Vec<usize>), String> {
    if total_pages == 0 {
        return Err("PDF has no pages".to_string());
    }
    let raw = spec.unwrap_or("").trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("all") {
        return Ok((format!("1-{total_pages}"), (0..total_pages).collect()));
    }
    let mut parts: Vec<String> = Vec::new();
    let mut indices: Vec<usize> = Vec::new();
    for token in raw.split(',') {
        let t = token.trim();
        if t.is_empty() {
            continue;
        }
        if let Some((a_str, b_str)) = t.split_once('-').or_else(|| t.split_once('\u{2013}')) {
            let a: usize = a_str
                .trim()
                .parse()
                .map_err(|_| format!("Invalid page range '{t}'"))?;
            let b: usize = b_str
                .trim()
                .parse()
                .map_err(|_| format!("Invalid page range '{t}'"))?;
            if a == 0 || b == 0 {
                return Err(format!("Page numbers start at 1 (invalid '{t}')"));
            }
            let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
            if lo > total_pages {
                continue;
            }
            let lo_c = lo.min(total_pages);
            let hi_c = hi.min(total_pages);
            if lo_c == hi_c {
                parts.push(lo_c.to_string());
            } else {
                parts.push(format!("{lo_c}-{hi_c}"));
            }
            for p in lo_c..=hi_c {
                indices.push(p - 1);
            }
        } else {
            let p: usize = t.parse().map_err(|_| format!("Invalid page number '{t}'"))?;
            if p == 0 {
                return Err(format!("Page numbers start at 1 (invalid '{t}')"));
            }
            if p <= total_pages {
                parts.push(p.to_string());
                indices.push(p - 1);
            }
        }
    }
    if parts.is_empty() || indices.is_empty() {
        return Err(format!("Page range '{raw}' did not match any pages (1–{total_pages})"));
    }
    Ok((parts.join(","), indices))
}

/// Normalize an optional user page-range spec (e.g. `"1-3, 5"`) against `total_pages`.
/// Returns `(pdfium_spec_string, count_of_pages_imported)`.
#[cfg(test)]
pub(crate) fn normalize_merge_page_range(spec: Option<&str>, total_pages: usize) -> Result<(String, usize), String> {
    let (spec_str, indices) = parse_merge_page_range_indices(spec, total_pages)?;
    Ok((spec_str, indices.len()))
}

/// Clone a source BezierNotes sheet onto `dest_sheet_idx`, salting stroke/object
/// IDs by `(src_idx, dest_sheet_idx)` so merging two copies of the same notebook
/// never produces colliding IDs.
fn clone_sheet_for_merge(
    src_sheet: &inkwell_core::doc::Sheet,
    src_idx: usize,
    dest_sheet_idx: usize,
) -> inkwell_core::doc::Sheet {
    let mut cloned = src_sheet.clone();
    cloned.kind = inkwell_core::SheetKind::BoundedPage { source_pdf_page: dest_sheet_idx };
    cloned.page_id = 0;
    cloned.order_key.clear();

    let salt: u128 = (((src_idx as u128) + 1) << 64) ^ (((dest_sheet_idx as u128) + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15));
    let mut new_markups = std::collections::BTreeMap::new();
    let mut new_z_orders = std::collections::BTreeMap::new();
    for (li, layer) in cloned.layers.iter_mut().enumerate() {
        for (si, stroke) in layer.strokes.iter_mut().enumerate() {
            let old_hex = stroke.id_hex();
            stroke.id = stroke
                .id
                .wrapping_add(salt)
                .wrapping_add(((li * 10_000 + si + 1) as u128).wrapping_mul(0x517c_c1b7_2722_0a95));
            let new_hex = stroke.id_hex();
            if let Some(mk) = src_sheet.stroke_markups.get(&old_hex) {
                new_markups.insert(new_hex.clone(), mk.clone());
            }
            if let Some(&z) = src_sheet.stroke_z_orders.get(&old_hex) {
                new_z_orders.insert(new_hex, z);
            }
        }
    }
    cloned.stroke_markups = new_markups;
    cloned.stroke_z_orders = new_z_orders;

    for (i, img) in cloned.images.iter_mut().enumerate() {
        img.sheet = dest_sheet_idx;
        img.id = format!("{}_m{}_{}_{}", img.id, src_idx, dest_sheet_idx, i);
        img.data_url = inkwell_core::pdf::compact_oversized_opaque_png_data_url(&img.data_url);
    }
    for (i, txt) in cloned.text_objects.iter_mut().enumerate() {
        txt.sheet = dest_sheet_idx;
        txt.id = format!("{}_m{}_{}_{}", txt.id, src_idx, dest_sheet_idx, i);
    }
    for (i, sh) in cloned.shapes.iter_mut().enumerate() {
        sh.sheet = dest_sheet_idx;
        sh.id = format!("{}_m{}_{}_{}", sh.id, src_idx, dest_sheet_idx, i);
    }
    cloned
}

/// Merge PDF buffers in exact order, honoring an optional page range per source.
/// When any source PDF carries a BezierNotes sidecar, all strokes, shapes,
/// images, text notes, templates, and layers are merged into a single live
/// BezierNotes document so the merged file stays 100% visible and editable in
/// both BezierNotes and external PDF readers.
pub(crate) fn merge_pdf_sources_ordered(
    pdfium: &Pdfium,
    inputs: &[(&[u8], Option<&str>)],
) -> Result<(Vec<u8>, usize), String> {
    if inputs.len() < 2 {
        return Err("Add at least 2 PDFs to merge".to_string());
    }

    let sidecars: Vec<Option<Document>> = inputs
        .iter()
        .map(|(bytes, _)| match inkwell_core::pdf::read_sidecar(bytes) {
            Ok(SidecarStatus::Ok(doc)) | Ok(SidecarStatus::Stale(doc)) => Some(doc),
            _ => None,
        })
        .collect();
    let any_sidecar = sidecars.iter().any(|s| s.is_some());

    let mut dest = pdfium
        .create_new_pdf()
        .map_err(|e| format!("PDFium could not create merged PDF: {e:?}"))?;
    let mut total_pages: usize = 0;
    let mut merged_doc = Document::default();

    for (idx, ((bytes, range_opt), sidecar_opt)) in inputs.iter().zip(sidecars.iter()).enumerate() {
        // For sources with a BezierNotes sidecar, copy from the clean pre-sidecar
        // writable base so we never double-embed old Layer 2 annotations underneath
        // the merged BezierNotes annotations we write below.
        let copy_bytes: &[u8] = if sidecar_opt.is_some() {
            let base = inkwell_core::pdf::writable_base(bytes);
            if !base.is_empty() { base } else { bytes }
        } else {
            bytes
        };
        let src = pdfium
            .load_pdf_from_byte_slice(copy_bytes, None)
            .or_else(|_| pdfium.load_pdf_from_byte_slice(bytes, None))
            .map_err(|e| format!("Could not open PDF #{} (encrypted or invalid?): {e:?}", idx + 1))?;
        // If this source has a sidecar AND `writable_base` did not trim our last
        // generation (e.g. a third-party app resaved on top of BezierNotes), strip
        // old BezierNotes annotations from `src` so they aren't duplicated beneath
        // the freshly merged Layer 2 annotations we emit below.
        if sidecar_opt.is_some() && copy_bytes.len() == bytes.len() {
            for p_idx in 0..src.pages().len() {
                if let Ok(mut page) = src.pages().get(p_idx) {
                    super::render::strip_own_annotations_for_merge(&mut page);
                }
            }
        }
        let src_count = src.pages().len() as usize;
        if src_count == 0 {
            continue;
        }
        let (spec, page_indices) = parse_merge_page_range_indices(*range_opt, src_count)
            .map_err(|e| format!("PDF #{}: {e}", idx + 1))?;
        let insert_at = dest.pages().len();
        dest.pages_mut()
            .copy_pages_from_document(&src, &spec, insert_at)
            .map_err(|e| format!("Failed to append pages from PDF #{}: {e:?}", idx + 1))?;

        if any_sidecar {
            let src_bounded: Vec<&inkwell_core::doc::Sheet> = sidecar_opt
                .as_ref()
                .map(|d| {
                    d.sheets
                        .iter()
                        .filter(|s| s.kind != inkwell_core::SheetKind::FreeCanvas)
                        .collect()
                })
                .unwrap_or_default();
            for &src_p in &page_indices {
                let dest_sheet_idx = merged_doc.sheets.len();
                if let Some(src_sheet) = src_bounded.get(src_p) {
                    merged_doc.sheets.push(clone_sheet_for_merge(src_sheet, idx, dest_sheet_idx));
                } else {
                    merged_doc.sheets.push(inkwell_core::doc::Sheet::bounded(dest_sheet_idx));
                }
            }
        }
        total_pages += page_indices.len();
    }

    if total_pages == 0 {
        return Err("Selected PDFs contained no pages to merge".to_string());
    }
    let merged_base = dest
        .save_to_bytes()
        .map_err(|e| format!("Failed to serialise merged PDF: {e:?}"))?;

    if !any_sidecar {
        return Ok((merged_base, total_pages));
    }

    let mut pf = PdfFile::open(merged_base)
        .map_err(|e| format!("Failed to prepare merged PDF for BezierNotes ink: {e}"))?;
    pf.set_replace_imported_ink(false);
    // Preserve any pre-existing orphan BezierNotes annotations that came from
    // non-sidecar sources (e.g. previously merged PDFs lacking a sidecar).
    pf.set_preserve_orphan_own_annots(true);
    pf.write_document(&merged_doc, inkwell_core::pdf::DEFAULT_GROUP)
        .map_err(|e| format!("Failed to write merged BezierNotes annotations: {e}"))?;
    Ok((pf.finish(), total_pages))
}

/// Best-effort page-1 cover thumbnails for the Home Page Paper Shelf.
/// Skips missing, encrypted, oversized, or unreadable files per-item so one
/// stale history entry never prevents the rest of the shelf from rendering.
#[derive(Debug, Clone, Serialize)]
pub struct RecentPdfThumbnail {
    pub path: String,
    pub page_count: usize,
    pub thumbnail_data_url: Option<String>,
}

#[tauri::command]
pub async fn get_recent_pdf_thumbnails(
    paths: Vec<String>,
    max_px: Option<u32>,
    app: tauri::AppHandle,
) -> Result<Vec<RecentPdfThumbnail>, String> {
    const MAX_BATCH: usize = 12;
    const MAX_FILE_BYTES: u64 = 128 * 1024 * 1024;
    let clamped_px = max_px.unwrap_or(280).clamp(120, 420) as i32;
    let mut cleaned: Vec<(String, PathBuf)> = Vec::new();
    for raw in paths.into_iter().take(MAX_BATCH) {
        let pb = PathBuf::from(&raw);
        if refuse_parent_dir(&pb, "the recent PDF path").is_err() {
            continue;
        }
        if !pb
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
        {
            continue;
        }
        cleaned.push((raw, pb));
    }
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        let Some(pdfium) = pdfium_guard.as_ref() else {
            return Ok(Vec::new());
        };
        let mut out = Vec::with_capacity(cleaned.len());
        for (raw, pb) in cleaned {
            let meta = match std::fs::metadata(&pb) {
                Ok(m) if m.is_file() && m.len() > 0 && m.len() <= MAX_FILE_BYTES => m,
                _ => {
                    out.push(RecentPdfThumbnail {
                        path: raw,
                        page_count: 0,
                        thumbnail_data_url: None,
                    });
                    continue;
                }
            };
            let _ = meta;
            match render_first_page_thumb_data_url_from_path(pdfium, &pb, clamped_px) {
                Ok((page_count, _w, _h, thumb)) => {
                    out.push(RecentPdfThumbnail {
                        path: raw,
                        page_count,
                        thumbnail_data_url: thumb,
                    });
                }
                Err(_) => {
                    out.push(RecentPdfThumbnail {
                        path: raw,
                        page_count: 0,
                        thumbnail_data_url: None,
                    });
                }
            }
        }
        crate::trim_allocator();
        Ok(out)
    })
    .await
    .map_err(|e| format!("Recent thumbnail task failed: {e}"))?
}

/// Build cover thumbnails + metadata for an explicit list of PDF paths on disk
/// (used when dropping PDFs directly onto the Merge PDFs Studio).
#[tauri::command]
pub async fn inspect_pdf_paths_with_previews(
    paths: Vec<String>,
    app: tauri::AppHandle,
) -> Result<Vec<PdfFilePreview>, String> {
    let mut cleaned = Vec::with_capacity(paths.len());
    for raw in paths {
        let pb = PathBuf::from(&raw);
        refuse_parent_dir(&pb, "the dropped PDF path")?;
        if pb
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
        {
            cleaned.push(pb);
        }
    }
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        let pdfium = pdfium_guard
            .as_ref()
            .ok_or("PDFium is unavailable, so PDF previews cannot be rendered")?;
        let mut previews = Vec::with_capacity(cleaned.len());
        for pb in cleaned {
            let file_size = std::fs::metadata(&pb)
                .map_err(|e| format!("Could not inspect {}: {e}", pb.display()))?
                .len();
            let name = pb
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "Document.pdf".to_string());
            let (page_count, width_pt, height_pt, thumb) =
                render_first_page_thumb_data_url_from_path(pdfium, &pb, 160)?;
            previews.push(PdfFilePreview {
                kind: "path".to_string(),
                path: Some(pb.to_string_lossy().to_string()),
                name,
                page_count,
                file_size,
                width_pt,
                height_pt,
                thumbnail_data_url: thumb,
            });
        }
        Ok(previews)
    })
    .await
    .map_err(|e| format!("PDF preview task failed: {e}"))?
}

/// Open a native multi-PDF picker and return cover thumbnails + metadata for each PDF.
#[tauri::command]
pub async fn pick_pdf_files_with_previews(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<Vec<PdfFilePreview>, String> {
    let pick_win = window.clone();
    let picked_opt = tauri::async_runtime::spawn_blocking(move || {
        pick_win
            .dialog()
            .file()
            .set_title("Add PDF Files to Merge")
            .add_filter("PDF Documents", &["pdf", "PDF"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(picked_files) = picked_opt else {
        return Err("CANCELLED".to_string());
    };
    let mut paths = Vec::with_capacity(picked_files.len());
    for fp in picked_files {
        let pb = fp.into_path().map_err(|e| e.to_string())?;
        refuse_parent_dir(&pb, "the selected PDF path")?;
        paths.push(pb);
    }

    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        let pdfium = pdfium_guard
            .as_ref()
            .ok_or("PDFium is unavailable, so PDF previews cannot be rendered")?;

        let mut previews = Vec::with_capacity(paths.len());
        for pb in paths {
            let bytes = std::fs::read(&pb)
                .map_err(|e| format!("Could not read {}: {e}", pb.display()))?;
            let file_size = bytes.len() as u64;
            let name = pb
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "Document.pdf".to_string());
            let (page_count, width_pt, height_pt, thumb) =
                render_first_page_thumb_data_url(pdfium, &bytes, 160)?;
            previews.push(PdfFilePreview {
                kind: "path".to_string(),
                path: Some(pb.to_string_lossy().to_string()),
                name,
                page_count,
                file_size,
                width_pt,
                height_pt,
                thumbnail_data_url: thumb,
            });
        }
        Ok(previews)
    })
    .await
    .map_err(|e| format!("PDF preview task failed: {e}"))?
}

/// Return a cover thumbnail + page count for the currently open session document.
#[tauri::command]
pub async fn inspect_current_pdf_preview(
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<PdfFilePreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let bytes = lock_or_recover(&sess.pdf_bytes, "pdf_bytes")
            .clone()
            .or_else(|| lock_or_recover(&sess.original_pdf_bytes, "original_pdf_bytes").clone())
            .ok_or("No document open")?;
        let name = sess
            .pdf_path
            .lock()
            .ok()
            .and_then(|p| p.clone())
            .and_then(|p| p.file_name().map(|s| s.to_string_lossy().to_string()))
            .unwrap_or_else(|| "Current Document.pdf".to_string());
        let sheet_count = lock_or_recover(&sess.doc, "doc")
            .as_ref()
            .map(|d| d.sheets.len());

        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        let pdfium = pdfium_guard
            .as_ref()
            .ok_or("PDFium is unavailable")?;
        let (pdf_pages, width_pt, height_pt, thumb) =
            render_first_page_thumb_data_url(pdfium, bytes.as_slice(), 160)?;
        Ok(PdfFilePreview {
            kind: "current".to_string(),
            path: None,
            name,
            page_count: sheet_count.unwrap_or(pdf_pages),
            file_size: bytes.len() as u64,
            width_pt,
            height_pt,
            thumbnail_data_url: thumb,
        })
    })
    .await
    .map_err(|e| format!("Inspect current PDF task failed: {e}"))?
}

/// Merge an ordered list of PDF sources (including optional `"current"` session
/// document and per-item page ranges) into a new standard PDF.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn merge_ordered_pdfs_dialog(
    items: Vec<MergeSourceItem>,
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    doc_id: Option<String>,
    author_name: Option<String>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<MergePdfResult, String> {
    if items.len() < 2 {
        return Err("Add at least 2 PDFs to merge".to_string());
    }
    let default_stem = items
        .first()
        .and_then(|it| {
            if it.kind == "current" {
                let sess = state.existing_session(doc_id.as_deref()).ok()?;
                sess.pdf_path
                    .lock()
                    .ok()
                    .and_then(|p| p.clone())
                    .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().to_string()))
            } else {
                it.path
                    .as_ref()
                    .and_then(|p| Path::new(p).file_stem().map(|s| s.to_string_lossy().to_string()))
            }
        })
        .unwrap_or_else(|| "Merged".to_string());
    let default_name = format!("{} (merged).pdf", sanitize_file_stem(&default_stem));

    let save_win = window.clone();
    let save_opt = tauri::async_runtime::spawn_blocking(move || {
        save_win
            .dialog()
            .file()
            .set_title("Save Merged PDF")
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(out_fp) = save_opt else {
        return Err("CANCELLED".to_string());
    };
    let out_path_buf = out_fp.into_path().map_err(|e| e.to_string())?;
    let out_path = validate_export_path(&out_path_buf.to_string_lossy())?;

    let app = {
        use tauri::Manager;
        window.app_handle().clone()
    };

    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let mut cached_current: Option<Vec<u8>> = None;
        let mut owned: Vec<(Vec<u8>, Option<String>)> = Vec::with_capacity(items.len());

        for it in items {
            if it.kind == "current" {
                let cur = if let Some(ref existing) = cached_current {
                    existing.clone()
                } else {
                    let sess = state.existing_session(doc_id.as_deref())?;
                    let payload: ExportPayload = (
                        images.clone(),
                        strokes.clone(),
                        texts.clone(),
                        bookmarks.clone(),
                        shapes.clone(),
                    );
                    let built = build_export_pdf_bytes(
                        &state,
                        &sess,
                        payload,
                        layers.clone(),
                        page_templates.clone(),
                        None,
                        false,
                        author_name.as_deref(),
                    )?;
                    cached_current = Some(built.clone());
                    built
                };
                owned.push((cur, it.page_range));
            } else {
                let raw_path = it.path.ok_or("Missing PDF path in merge list")?;
                let pb = PathBuf::from(&raw_path);
                refuse_parent_dir(&pb, "the merge source path")?;
                let bytes = std::fs::read(&pb)
                    .map_err(|e| format!("Could not read {}: {e}", pb.display()))?;
                owned.push((bytes, it.page_range));
            }
        }

        let source_count = owned.len();
        let pairs: Vec<(&[u8], Option<&str>)> = owned
            .iter()
            .map(|(b, r)| (b.as_slice(), r.as_deref()))
            .collect();
        let (merged_bytes, page_count) = {
            let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
            let pdfium = pdfium_guard
                .as_ref()
                .ok_or("PDFium is unavailable, so PDFs cannot be merged")?;
            merge_pdf_sources_ordered(pdfium, &pairs)?
        };

        atomic_write(&out_path, &merged_bytes)
            .map_err(|e| format!("Failed atomic save to {:?}: {e}", out_path))?;

        Ok(MergePdfResult {
            path: out_path.to_string_lossy().to_string(),
            page_count,
            source_count,
        })
    })
    .await
    .map_err(|e| format!("Ordered merge task failed: {e}"))?
}

/// Build dimensions + crisp thumbnails for an explicit list of PNG/JPEG paths
/// on disk (used when dropping images onto the Images-to-PDF Studio or Welcome screen).
#[tauri::command]
pub async fn inspect_image_paths_with_previews(
    paths: Vec<String>,
) -> Result<Vec<ImageFilePreview>, String> {
    let mut cleaned = Vec::with_capacity(paths.len());
    for raw in paths {
        let pb = PathBuf::from(&raw);
        refuse_parent_dir(&pb, "the dropped image path")?;
        let ext = pb
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(ext.as_str(), "png" | "jpg" | "jpeg") {
            cleaned.push(pb);
        }
    }
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut previews = Vec::with_capacity(cleaned.len());
        for pb in cleaned {
            let bytes = std::fs::read(&pb)
                .map_err(|e| format!("Could not read image {}: {e}", pb.display()))?;
            let file_size = bytes.len() as u64;
            let name = pb
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "Image".to_string());
            let (width, height, thumb_png) = inkwell_core::pdf::make_image_preview_png(&bytes, 180)?;
            previews.push(ImageFilePreview {
                path: pb.to_string_lossy().to_string(),
                name,
                width,
                height,
                file_size,
                thumbnail_data_url: format!("data:image/png;base64,{}", encode_base64_standard(&thumb_png)),
            });
        }
        Ok(previews)
    })
    .await
    .map_err(|e| format!("Image preview task failed: {e}"))?
}

/// Open a native multi-image picker and return dimensions + crisp thumbnails.
#[tauri::command]
pub async fn pick_image_files_with_previews(
    window: tauri::Window,
) -> Result<Vec<ImageFilePreview>, String> {
    let pick_win = window.clone();
    let picked_opt = tauri::async_runtime::spawn_blocking(move || {
        pick_win
            .dialog()
            .file()
            .set_title("Add PNG or JPEG Images")
            .add_filter("Images (PNG, JPEG)", &["png", "jpg", "jpeg", "PNG", "JPG", "JPEG"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(picked_files) = picked_opt else {
        return Err("CANCELLED".to_string());
    };
    let mut paths = Vec::with_capacity(picked_files.len());
    for fp in picked_files {
        let pb = fp.into_path().map_err(|e| e.to_string())?;
        refuse_parent_dir(&pb, "the selected image path")?;
        paths.push(pb);
    }

    tauri::async_runtime::spawn_blocking(move || {
        let mut previews = Vec::with_capacity(paths.len());
        for pb in paths {
            let bytes = std::fs::read(&pb)
                .map_err(|e| format!("Could not read image {}: {e}", pb.display()))?;
            let file_size = bytes.len() as u64;
            let name = pb
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "Image".to_string());
            let (width, height, thumb_png) = inkwell_core::pdf::make_image_preview_png(&bytes, 180)?;
            previews.push(ImageFilePreview {
                path: pb.to_string_lossy().to_string(),
                name,
                width,
                height,
                file_size,
                thumbnail_data_url: format!("data:image/png;base64,{}", encode_base64_standard(&thumb_png)),
            });
        }
        Ok(previews)
    })
    .await
    .map_err(|e| format!("Image preview task failed: {e}"))?
}

/// Build a multi-page PDF from an ordered list of images with per-image rotation
/// and chosen page layout (`fit-image`, `a4`, or `letter`).
#[tauri::command]
pub async fn images_to_pdf_ordered_dialog(
    items: Vec<OrderedImageItem>,
    page_mode: Option<String>,
    window: tauri::Window,
) -> Result<ImagesToPdfResult, String> {
    if items.is_empty() {
        return Err("Add at least one image".to_string());
    }
    for it in &items {
        refuse_parent_dir(Path::new(&it.path), "the selected image path")?;
    }

    let default_stem = items
        .first()
        .and_then(|it| Path::new(&it.path).file_stem())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Images".to_string());
    let default_name = format!("{}.pdf", sanitize_file_stem(&default_stem));

    let save_win = window.clone();
    let save_opt = tauri::async_runtime::spawn_blocking(move || {
        save_win
            .dialog()
            .file()
            .set_title("Save PDF from Images")
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(out_fp) = save_opt else {
        return Err("CANCELLED".to_string());
    };
    let out_path_buf = out_fp.into_path().map_err(|e| e.to_string())?;
    let out_path = validate_export_path(&out_path_buf.to_string_lossy())?;

    let mode = inkwell_core::pdf::ImagePdfPageMode::parse(page_mode.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        let mut owned: Vec<(Vec<u8>, u16)> = Vec::with_capacity(items.len());
        for it in items {
            let meta = std::fs::metadata(&it.path)
                .map_err(|e| format!("Could not inspect image {}: {e}", it.path))?;
            if meta.len() > MAX_DROPPED_IMAGE_BYTES {
                return Err(format!("Image {} exceeds the 25 MB limit", it.path));
            }
            let data = std::fs::read(&it.path)
                .map_err(|e| format!("Could not read image {}: {e}", it.path))?;
            owned.push((data, it.rotate_deg));
        }
        let page_count = owned.len();
        let inputs: Vec<inkwell_core::pdf::ImagePdfInput<'_>> = owned
            .iter()
            .map(|(b, rot)| inkwell_core::pdf::ImagePdfInput {
                bytes: b.as_slice(),
                rotate_deg: *rot,
            })
            .collect();
        let pdf_bytes = inkwell_core::pdf::build_pdf_from_images_with_options(&inputs, mode)
            .map_err(|e| format!("Failed to build PDF from images: {e}"))?;
        atomic_write(&out_path, &pdf_bytes)
            .map_err(|e| format!("Failed atomic save to {:?}: {e}", out_path))?;
        Ok(ImagesToPdfResult {
            path: out_path.to_string_lossy().to_string(),
            page_count,
        })
    })
    .await
    .map_err(|e| format!("Ordered images-to-PDF task failed: {e}"))?
}

fn sanitize_file_stem(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim()
        .trim_matches('.')
        .to_string();
    if cleaned.is_empty() {
        "BezierNotes".to_string()
    } else {
        cleaned
    }
}

/// Concatenate two or more PDF byte buffers into a single vector PDF using PDFium,
/// preserving and merging any BezierNotes sidecars cleanly.
pub(crate) fn merge_pdf_bytes_list(
    pdfium: &Pdfium,
    inputs: &[&[u8]],
) -> Result<(Vec<u8>, usize), String> {
    if inputs.len() < 2 {
        return Err("Select at least 2 PDF files to merge".to_string());
    }
    let pairs: Vec<(&[u8], Option<&str>)> = inputs.iter().map(|b| (*b, None)).collect();
    merge_pdf_sources_ordered(pdfium, &pairs)
}

/// Render every page of `pdf_bytes` to PNG at the requested DPI (clamped to 72..=300).
pub(crate) fn render_pdf_pages_to_pngs(
    pdfium: &Pdfium,
    pdf_bytes: &[u8],
    dpi: f64,
) -> Result<Vec<Vec<u8>>, String> {
    let clamped_dpi = if dpi.is_finite() { dpi.clamp(72.0, 300.0) } else { 200.0 };
    let scale = clamped_dpi / 72.0;

    let doc = pdfium
        .load_pdf_from_byte_slice(pdf_bytes, None)
        .map_err(|e| format!("PDFium load error during PNG export: {e:?}"))?;
    let count = doc.pages().len();
    if count <= 0 {
        return Err("No pages available to render as PNG".to_string());
    }

    let mut pngs = Vec::with_capacity(count as usize);
    for idx in 0..count {
        let page = doc
            .pages()
            .get(idx)
            .map_err(|e| format!("PDFium page lookup failed at page {}: {e:?}", idx + 1))?;
        let w_pt = (page.width().value as f64).max(1.0);
        let h_pt = (page.height().value as f64).max(1.0);
        let mut target_w = (w_pt * scale).round().max(1.0) as i32;
        let mut target_h = (h_pt * scale).round().max(1.0) as i32;
        if target_w > MAX_PNG_EDGE_PX || target_h > MAX_PNG_EDGE_PX {
            let ratio = (MAX_PNG_EDGE_PX as f64 / target_w as f64)
                .min(MAX_PNG_EDGE_PX as f64 / target_h as f64);
            target_w = ((target_w as f64) * ratio).round().max(1.0) as i32;
            target_h = ((target_h as f64) * ratio).round().max(1.0) as i32;
        }

        let expected_len = (target_w as usize)
            .checked_mul(target_h as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| format!("Page dimensions overflow: {target_w}x{target_h}"))?;
        let mut rgba = vec![255u8; expected_len];
        let mut bitmap = PdfBitmap::from_bytes(
            target_w as Pixels,
            target_h as Pixels,
            PdfBitmapFormat::BGRA,
            &mut rgba,
        )
        .map_err(|e| format!("PDFium bitmap allocation failed: {e:?}"))?;

        let config = PdfRenderConfig::new()
            .set_fixed_size(target_w as Pixels, target_h as Pixels)
            .clear_before_rendering(false)
            .render_annotations(true);

        page.render_into_bitmap_with_config(&mut bitmap, &config)
            .map_err(|e| format!("PDFium failed to render page {}: {e:?}", idx + 1))?;
        drop(bitmap);

        // `PdfRenderConfig::new()` renders directly in RGBA byte order; composite
        // onto opaque white paper without swapping R/B channels.
        for px in rgba.as_chunks_mut::<4>().0 {
            let a = px[3];
            if a < 255 {
                if a == 0 {
                    *px = [255, 255, 255, 255];
                } else {
                    let a16 = a as u16;
                    let inv = 255 - a16;
                    px[0] = ((px[0] as u16 * a16 + 255 * inv) / 255) as u8;
                    px[1] = ((px[1] as u16 * a16 + 255 * inv) / 255) as u8;
                    px[2] = ((px[2] as u16 * a16 + 255 * inv) / 255) as u8;
                    px[3] = 255;
                }
            }
        }

        let mut png_bytes = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png_bytes)
            .write_image(
                &rgba,
                target_w as u32,
                target_h as u32,
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|e| format!("PNG encoding failed for page {}: {e}", idx + 1))?;
        pngs.push(png_bytes);
    }

    Ok(pngs)
}

/// Merge 2+ PDF files chosen by the user (or append 1+ PDFs onto the currently
/// open document when `include_current == Some(true)`) into a new PDF file.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn merge_pdfs_dialog(
    include_current: Option<bool>,
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    doc_id: Option<String>,
    author_name: Option<String>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<MergePdfResult, String> {
    let with_current = include_current.unwrap_or(false);
    let current_stem = if with_current {
        let sess = state.existing_session(doc_id.as_deref())?;
        sess.pdf_path
            .lock()
            .ok()
            .and_then(|p| p.clone())
            .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().to_string()))
    } else {
        None
    };

    let pick_win = window.clone();
    let title = if with_current {
        "Select PDF file(s) to append after the current document"
    } else {
        "Select 2 or more PDF files to merge"
    };
    let picked_opt = tauri::async_runtime::spawn_blocking(move || {
        pick_win
            .dialog()
            .file()
            .set_title(title)
            .add_filter("PDF Documents", &["pdf", "PDF"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(picked_files) = picked_opt else {
        return Err("CANCELLED".to_string());
    };
    let mut input_paths: Vec<PathBuf> = Vec::with_capacity(picked_files.len());
    for fp in picked_files {
        let pb = fp.into_path().map_err(|e| e.to_string())?;
        refuse_parent_dir(&pb, "the selected PDF path")?;
        input_paths.push(pb);
    }

    let min_needed = if with_current { 1 } else { 2 };
    if input_paths.len() < min_needed {
        return Err(if with_current {
            "Select at least 1 PDF file to append".to_string()
        } else {
            "Select at least 2 PDF files to merge".to_string()
        });
    }

    let default_stem = current_stem
        .or_else(|| {
            input_paths
                .first()
                .and_then(|p| p.file_stem())
                .map(|s| s.to_string_lossy().to_string())
        })
        .unwrap_or_else(|| "Merged".to_string());
    let default_name = format!("{} (merged).pdf", sanitize_file_stem(&default_stem));

    let save_win = window.clone();
    let save_opt = tauri::async_runtime::spawn_blocking(move || {
        save_win
            .dialog()
            .file()
            .set_title("Save Merged PDF")
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(out_fp) = save_opt else {
        return Err("CANCELLED".to_string());
    };
    let out_path_buf = out_fp.into_path().map_err(|e| e.to_string())?;
    let out_path = validate_export_path(&out_path_buf.to_string_lossy())?;

    let app = {
        use tauri::Manager;
        window.app_handle().clone()
    };
    let payload: ExportPayload = (images, strokes, texts, bookmarks, shapes);

    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let mut owned_buffers: Vec<Vec<u8>> = Vec::with_capacity(input_paths.len() + usize::from(with_current));

        if with_current {
            let sess = state.existing_session(doc_id.as_deref())?;
            let cur_bytes = build_export_pdf_bytes(
                &state,
                &sess,
                payload,
                layers,
                page_templates,
                None,
                false,
                author_name.as_deref(),
            )?;
            owned_buffers.push(cur_bytes);
        }

        for p in &input_paths {
            let bytes = std::fs::read(p)
                .map_err(|e| format!("Could not read {}: {e}", p.display()))?;
            owned_buffers.push(bytes);
        }

        let source_count = owned_buffers.len();
        let slices: Vec<&[u8]> = owned_buffers.iter().map(|b| b.as_slice()).collect();
        let (merged_bytes, page_count) = {
            let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
            let pdfium = pdfium_guard
                .as_ref()
                .ok_or("PDFium is unavailable, so PDFs cannot be merged")?;
            merge_pdf_bytes_list(pdfium, &slices)?
        };

        atomic_write(&out_path, &merged_bytes)
            .map_err(|e| format!("Failed atomic save to {:?}: {e}", out_path))?;

        Ok(MergePdfResult {
            path: out_path.to_string_lossy().to_string(),
            page_count,
            source_count,
        })
    })
    .await
    .map_err(|e| format!("Merge PDF task failed: {e}"))?
}

/// Create a multi-page standard PDF from one or more PNG/JPEG images.
#[tauri::command]
pub async fn images_to_pdf_dialog(window: tauri::Window) -> Result<ImagesToPdfResult, String> {
    let pick_win = window.clone();
    let picked_opt = tauri::async_runtime::spawn_blocking(move || {
        pick_win
            .dialog()
            .file()
            .set_title("Select PNG or JPEG images to convert to PDF")
            .add_filter("Images (PNG, JPEG)", &["png", "jpg", "jpeg", "PNG", "JPG", "JPEG"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(picked_files) = picked_opt else {
        return Err("CANCELLED".to_string());
    };
    if picked_files.is_empty() {
        return Err("Select at least one image".to_string());
    }
    let mut img_paths: Vec<PathBuf> = Vec::with_capacity(picked_files.len());
    for fp in picked_files {
        let pb = fp.into_path().map_err(|e| e.to_string())?;
        refuse_parent_dir(&pb, "the selected image path")?;
        img_paths.push(pb);
    }

    let default_stem = img_paths
        .first()
        .and_then(|p| p.file_stem())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Images".to_string());
    let default_name = format!("{}.pdf", sanitize_file_stem(&default_stem));

    let save_win = window.clone();
    let save_opt = tauri::async_runtime::spawn_blocking(move || {
        save_win
            .dialog()
            .file()
            .set_title("Save PDF from Images")
            .add_filter("PDF Document", &["pdf"])
            .set_file_name(&default_name)
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(out_fp) = save_opt else {
        return Err("CANCELLED".to_string());
    };
    let out_path_buf = out_fp.into_path().map_err(|e| e.to_string())?;
    let out_path = validate_export_path(&out_path_buf.to_string_lossy())?;

    tauri::async_runtime::spawn_blocking(move || {
        let mut owned: Vec<Vec<u8>> = Vec::with_capacity(img_paths.len());
        for p in &img_paths {
            let meta = std::fs::metadata(p)
                .map_err(|e| format!("Could not inspect image {}: {e}", p.display()))?;
            if meta.len() > MAX_DROPPED_IMAGE_BYTES {
                return Err(format!(
                    "Image {} exceeds the 25 MB limit.",
                    p.file_name().and_then(|n| n.to_str()).unwrap_or("file")
                ));
            }
            let data = std::fs::read(p)
                .map_err(|e| format!("Could not read image {}: {e}", p.display()))?;
            owned.push(data);
        }
        let page_count = owned.len();
        let slices: Vec<&[u8]> = owned.iter().map(|b| b.as_slice()).collect();
        let pdf_bytes = inkwell_core::pdf::build_pdf_from_images(&slices)
            .map_err(|e| format!("Failed to build PDF from images: {e}"))?;

        atomic_write(&out_path, &pdf_bytes)
            .map_err(|e| format!("Failed atomic save to {:?}: {e}", out_path))?;

        Ok(ImagesToPdfResult {
            path: out_path.to_string_lossy().to_string(),
            page_count,
        })
    })
    .await
    .map_err(|e| format!("Images-to-PDF task failed: {e}"))?
}

/// Export selected pages (or all pages) of the active document as PNG image(s).
/// Single-page selection opens a Save File dialog; multi-page selection opens a
/// folder picker and writes `<name>_page_001.png`, etc.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_pages_png_dialog(
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    selected_pages: Option<Vec<u32>>,
    dpi: Option<f64>,
    doc_id: Option<String>,
    author_name: Option<String>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<PngExportResult, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    let (stem, total_pages) = {
        let current = sess.pdf_path.lock().ok().and_then(|p| p.clone());
        let base = current
            .as_ref()
            .and_then(|p| p.file_stem())
            .map(|s| sanitize_file_stem(&s.to_string_lossy()))
            .unwrap_or_else(|| "BezierNotes".to_string());
        let pages = lock_or_recover(&sess.doc, "doc")
            .as_ref()
            .map(|d| d.sheets.len())
            .ok_or("No document open")?;
        (base, pages)
    };

    let resolved_pages: Vec<u32> = match selected_pages.as_ref() {
        Some(list) if !list.is_empty() => {
            let mut out = Vec::new();
            for &p in list {
                if (p as usize) < total_pages && !out.contains(&p) {
                    out.push(p);
                }
            }
            out
        }
        _ => (0..total_pages as u32).collect(),
    };
    if resolved_pages.is_empty() {
        return Err("No valid pages selected for PNG export".to_string());
    }

    let is_single = resolved_pages.len() == 1;
    let target_path = if is_single {
        let default_name = format!("{stem}_page_{}.png", resolved_pages[0] + 1);
        let dlg_win = window.clone();
        let file_opt = tauri::async_runtime::spawn_blocking(move || {
            dlg_win
                .dialog()
                .file()
                .set_title("Export Page as PNG")
                .add_filter("PNG Image", &["png"])
                .set_file_name(&default_name)
                .blocking_save_file()
        })
        .await
        .map_err(|e| e.to_string())?;
        let Some(fp) = file_opt else {
            return Err("CANCELLED".to_string());
        };
        let mut pb = fp.into_path().map_err(|e| e.to_string())?;
        refuse_parent_dir(&pb, "the PNG export path")?;
        if pb.extension().and_then(|e| e.to_str()).is_none_or(|e| !e.eq_ignore_ascii_case("png")) {
            pb.set_extension("png");
        }
        pb
    } else {
        let dlg_win = window.clone();
        let folder_opt = tauri::async_runtime::spawn_blocking(move || {
            dlg_win
                .dialog()
                .file()
                .set_title("Choose Folder for Exported PNG Pages")
                .blocking_pick_folder()
        })
        .await
        .map_err(|e| e.to_string())?;
        let Some(fp) = folder_opt else {
            return Err("CANCELLED".to_string());
        };
        let pb = fp.into_path().map_err(|e| e.to_string())?;
        refuse_parent_dir(&pb, "the PNG export folder")?;
        pb
    };

    let app = {
        use tauri::Manager;
        window.app_handle().clone()
    };
    let payload: ExportPayload = (images, strokes, texts, bookmarks, shapes);
    let export_dpi = dpi.unwrap_or(200.0);

    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        // Flatten annotations into the temporary in-memory PDF so PDFium renders
        // every stroke, template, shape, and text note identically to print/viewers.
        let pdf_bytes = build_export_pdf_bytes(
            &state,
            &sess,
            payload,
            layers,
            page_templates,
            Some(resolved_pages.clone()),
            true,
            author_name.as_deref(),
        )?;

        let pngs = {
            let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
            let pdfium = pdfium_guard
                .as_ref()
                .ok_or("PDFium is unavailable, so pages cannot be exported as PNG")?;
            render_pdf_pages_to_pngs(pdfium, &pdf_bytes, export_dpi)?
        };

        if is_single && pngs.len() == 1 {
            atomic_write(&target_path, &pngs[0])
                .map_err(|e| format!("Failed writing PNG to {:?}: {e}", target_path))?;
            Ok(PngExportResult {
                output_path: target_path.to_string_lossy().to_string(),
                page_count: 1,
                is_directory: false,
            })
        } else {
            let digits = total_pages.max(pngs.len()).to_string().len().max(2);
            for (i, png) in pngs.iter().enumerate() {
                let page_num = resolved_pages
                    .get(i)
                    .map(|p| (*p as usize) + 1)
                    .unwrap_or(i + 1);
                let fname = format!("{stem}_page_{page_num:0width$}.png", width = digits);
                let out_file = target_path.join(fname);
                atomic_write(&out_file, png)
                    .map_err(|e| format!("Failed writing {:?}: {e}", out_file))?;
            }
            Ok(PngExportResult {
                output_path: target_path.to_string_lossy().to_string(),
                page_count: pngs.len(),
                is_directory: true,
            })
        }
    })
    .await
    .map_err(|e| format!("PNG export task failed: {e}"))?
}

/// Split selected pages (or all pages) of the active document into separate
/// single-page PDF files inside a user-chosen folder.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn split_pdf_into_files_dialog(
    images: Option<Vec<FrontendImage>>,
    strokes: Option<Vec<FrontendStroke>>,
    texts: Option<Vec<FrontendText>>,
    bookmarks: Option<Vec<inkwell_core::doc::Bookmark>>,
    shapes: Option<Vec<inkwell_core::shape::ShapeObject>>,
    layers: Option<Vec<Vec<FrontendLayer>>>,
    page_templates: Option<Vec<Option<String>>>,
    selected_pages: Option<Vec<u32>>,
    flatten: Option<bool>,
    doc_id: Option<String>,
    author_name: Option<String>,
    window: tauri::Window,
    state: State<'_, AppState>,
) -> Result<SplitPdfResult, String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    let (stem, total_pages) = {
        let current = sess.pdf_path.lock().ok().and_then(|p| p.clone());
        let base = current
            .as_ref()
            .and_then(|p| p.file_stem())
            .map(|s| sanitize_file_stem(&s.to_string_lossy()))
            .unwrap_or_else(|| "BezierNotes".to_string());
        let pages = lock_or_recover(&sess.doc, "doc")
            .as_ref()
            .map(|d| d.sheets.len())
            .ok_or("No document open")?;
        (base, pages)
    };

    let resolved_pages: Vec<u32> = match selected_pages.as_ref() {
        Some(list) if !list.is_empty() => {
            let mut out = Vec::new();
            for &p in list {
                if (p as usize) < total_pages && !out.contains(&p) {
                    out.push(p);
                }
            }
            out
        }
        _ => (0..total_pages as u32).collect(),
    };
    if resolved_pages.is_empty() {
        return Err("No valid pages selected to split".to_string());
    }

    let dlg_win = window.clone();
    let folder_opt = tauri::async_runtime::spawn_blocking(move || {
        dlg_win
            .dialog()
            .file()
            .set_title("Choose Folder for Split PDF Pages")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(fp) = folder_opt else {
        return Err("CANCELLED".to_string());
    };
    let out_dir = fp.into_path().map_err(|e| e.to_string())?;
    refuse_parent_dir(&out_dir, "the split output folder")?;

    let app = {
        use tauri::Manager;
        window.app_handle().clone()
    };
    let do_flatten = flatten.unwrap_or(false);

    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let digits = total_pages.to_string().len().max(2);

        for &page_idx in &resolved_pages {
            let payload: ExportPayload = (
                images.clone(),
                strokes.clone(),
                texts.clone(),
                bookmarks.clone(),
                shapes.clone(),
            );
            let single_bytes = build_export_pdf_bytes(
                &state,
                &sess,
                payload,
                layers.clone(),
                page_templates.clone(),
                Some(vec![page_idx]),
                do_flatten,
                author_name.as_deref(),
            )?;
            let fname = format!("{stem}_page_{:0width$}.pdf", page_idx + 1, width = digits);
            let out_file = out_dir.join(fname);
            atomic_write(&out_file, &single_bytes)
                .map_err(|e| format!("Failed writing {:?}: {e}", out_file))?;
        }

        Ok(SplitPdfResult {
            output_dir: out_dir.to_string_lossy().to_string(),
            page_count: resolved_pages.len(),
        })
    })
    .await
    .map_err(|e| format!("Split PDF task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_test_pdf(pdfium: &Pdfium, sizes: &[(f32, f32)]) -> Vec<u8> {
        let mut doc = pdfium.create_new_pdf().expect("create pdf");
        for (i, &(w, h)) in sizes.iter().enumerate() {
            doc.pages_mut()
                .create_page_at_index(
                    PdfPagePaperSize::Custom(PdfPoints::new(w), PdfPoints::new(h)),
                    i as i32,
                )
                .expect("create page");
        }
        doc.save_to_bytes().expect("save bytes")
    }

    #[test]
    fn merge_pdf_bytes_list_concatenates_pages_and_preserves_dimensions() {
        let Ok(pdfium) = inkwell_pdf::init_pdfium() else {
            return;
        };
        let a = make_test_pdf(&pdfium, &[(595.0, 842.0), (400.0, 600.0)]);
        let b = make_test_pdf(&pdfium, &[(842.0, 595.0)]);

        assert!(merge_pdf_bytes_list(&pdfium, &[&a]).is_err());

        let (merged, count) = merge_pdf_bytes_list(&pdfium, &[&a, &b]).expect("merge");
        assert_eq!(count, 3);
        let parsed = pdfium.load_pdf_from_byte_slice(&merged, None).expect("open merged");
        assert_eq!(parsed.pages().len(), 3);
        assert!((parsed.pages().get(0).unwrap().width().value - 595.0).abs() < 1.0);
        assert!((parsed.pages().get(1).unwrap().width().value - 400.0).abs() < 1.0);
        assert!((parsed.pages().get(2).unwrap().width().value - 842.0).abs() < 1.0);
    }

    #[test]
    fn render_pdf_pages_to_pngs_renders_valid_png_at_requested_dpi() {
        let Ok(pdfium) = inkwell_pdf::init_pdfium() else {
            return;
        };
        let pdf = make_test_pdf(&pdfium, &[(144.0, 216.0), (216.0, 144.0)]);
        let pngs = render_pdf_pages_to_pngs(&pdfium, &pdf, 144.0).expect("render pngs");
        assert_eq!(pngs.len(), 2);

        let img0 = image::load_from_memory(&pngs[0]).expect("decode png 0");
        assert_eq!(img0.width(), 288);
        assert_eq!(img0.height(), 432);

        let img1 = image::load_from_memory(&pngs[1]).expect("decode png 1");
        assert_eq!(img1.width(), 432);
        assert_eq!(img1.height(), 288);
    }

    #[test]
    fn ordered_merge_honors_custom_order_and_per_source_page_ranges() {
        let Ok(pdfium) = inkwell_pdf::init_pdfium() else {
            return;
        };
        let a = make_test_pdf(&pdfium, &[(300.0, 400.0), (500.0, 600.0), (700.0, 800.0)]);
        let b = make_test_pdf(&pdfium, &[(842.0, 595.0), (420.0, 595.0)]);

        // Merge B first (all pages) then A pages 3, 1 (reverse subset).
        let (merged, count) =
            merge_pdf_sources_ordered(&pdfium, &[(&b, None), (&a, Some("3, 1"))]).expect("ordered merge");
        assert_eq!(count, 4);
        let parsed = pdfium.load_pdf_from_byte_slice(&merged, None).expect("open merged");
        assert_eq!(parsed.pages().len(), 4);
        assert!((parsed.pages().get(0).unwrap().width().value - 842.0).abs() < 1.0);
        assert!((parsed.pages().get(1).unwrap().width().value - 420.0).abs() < 1.0);
        assert!((parsed.pages().get(2).unwrap().width().value - 700.0).abs() < 1.0);
        assert!((parsed.pages().get(3).unwrap().width().value - 300.0).abs() < 1.0);

        assert!(normalize_merge_page_range(Some("0-2"), 3).is_err());
        assert!(normalize_merge_page_range(Some("abc"), 3).is_err());
    }

    #[test]
    fn base64_encoder_matches_rfc4648_vectors() {
        assert_eq!(encode_base64_standard(b""), "");
        assert_eq!(encode_base64_standard(b"f"), "Zg==");
        assert_eq!(encode_base64_standard(b"fo"), "Zm8=");
        assert_eq!(encode_base64_standard(b"foo"), "Zm9v");
        assert_eq!(encode_base64_standard(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn images_to_pdf_opens_and_renders_cleanly_in_pdfium() {
        let Ok(pdfium) = inkwell_pdf::init_pdfium() else {
            return;
        };
        let mut png_bytes = Vec::new();
        let rgba = image::RgbaImage::from_pixel(120, 80, image::Rgba([40, 120, 210, 255]));
        image::codecs::png::PngEncoder::new(&mut png_bytes)
            .write_image(rgba.as_raw(), 120, 80, image::ExtendedColorType::Rgba8)
            .expect("encode test png");

        let pdf_bytes = inkwell_core::pdf::build_pdf_from_images(&[&png_bytes]).expect("build pdf");
        let rendered = render_pdf_pages_to_pngs(&pdfium, &pdf_bytes, 72.0).expect("render generated pdf");
        assert_eq!(rendered.len(), 1);
        let decoded = image::load_from_memory(&rendered[0]).expect("decode rendered page");
        assert!(decoded.width() > decoded.height(), "landscape image should produce landscape page");
    }

    #[test]
    fn ordered_merge_preserves_beziernotes_sidecars_and_visible_ink() {
        let Ok(pdfium) = inkwell_pdf::init_pdfium() else {
            return;
        };
        let base_a = make_test_pdf(&pdfium, &[(400.0, 400.0)]);
        let base_b = make_test_pdf(&pdfium, &[(400.0, 400.0)]);

        let make_annotated = |base: Vec<u8>, stroke_id: u128, rgb: [f64; 3], y: f64| -> Vec<u8> {
            let mut doc = Document::for_pdf(1);
            let mut s = inkwell_core::Stroke::new(
                stroke_id,
                inkwell_core::ToolKind::Pen,
                rgb,
                inkwell_core::Brush { base_width: 10.0, ..inkwell_core::Brush::default() },
            );
            s.samples.push(inkwell_core::Sample::new(40.0, y, 0.9, 0.0));
            s.samples.push(inkwell_core::Sample::new(360.0, y, 0.9, 100.0));
            doc.push_stroke(0, s);
            let mut pf = PdfFile::open(base).expect("open base");
            pf.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP).expect("write doc");
            pf.finish()
        };

        let pdf_a = make_annotated(base_a, 101, [0.9, 0.1, 0.1], 120.0);
        let pdf_b = make_annotated(base_b, 101, [0.1, 0.2, 0.9], 260.0); // same stroke id to test salting

        let (merged, count) =
            merge_pdf_sources_ordered(&pdfium, &[(&pdf_a, None), (&pdf_b, None)]).expect("merge");
        assert_eq!(count, 2);

        // Merged PDF must carry a valid BezierNotes sidecar with both sheets & distinct salted IDs.
        let sidecar = inkwell_core::pdf::read_sidecar(&merged).expect("read sidecar");
        let SidecarStatus::Ok(doc) = sidecar else {
            panic!("expected SidecarStatus::Ok on merged BezierNotes PDF");
        };
        assert_eq!(doc.sheets.len(), 2);
        assert_eq!(doc.sheets[0].layers[0].strokes.len(), 1);
        assert_eq!(doc.sheets[1].layers[0].strokes.len(), 1);
        assert_ne!(doc.sheets[0].layers[0].strokes[0].id, doc.sheets[1].layers[0].strokes[0].id);

        // Both merged pages must render visible non-white ink in external PDFium viewers.
        let pngs = render_pdf_pages_to_pngs(&pdfium, &merged, 72.0).expect("render merged");
        assert_eq!(pngs.len(), 2);
        for (i, png) in pngs.iter().enumerate() {
            let img = image::load_from_memory(png).expect("decode png").to_rgb8();
            let colored = img.pixels().filter(|p| p[0] < 240 || p[1] < 240 || p[2] < 240).count();
            assert!(colored > 100, "merged page {} rendered blank ({colored} colored pixels)", i + 1);
        }
    }

    #[test]
    fn orphan_beziernotes_pdf_renders_visible_and_preserves_ink_on_resave() {
        let Ok(pdfium) = inkwell_pdf::init_pdfium() else {
            return;
        };
        let base = make_test_pdf(&pdfium, &[(400.0, 400.0)]);
        let mut doc = Document::for_pdf(1);
        let mut s = inkwell_core::Stroke::new(
            555,
            inkwell_core::ToolKind::Pen,
            [0.05, 0.45, 0.1],
            inkwell_core::Brush { base_width: 12.0, ..inkwell_core::Brush::default() },
        );
        s.samples.push(inkwell_core::Sample::new(40.0, 200.0, 0.9, 0.0));
        s.samples.push(inkwell_core::Sample::new(360.0, 200.0, 0.9, 100.0));
        doc.push_stroke(0, s);
        let mut pf = PdfFile::open(base).expect("open base");
        pf.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP).expect("write");
        let annotated = pf.finish();

        // Simulate a legacy PDFium copy that dropped the Catalog /AF sidecar (like nn3-5 (merged).pdf).
        let src = pdfium.load_pdf_from_byte_slice(&annotated, None).expect("load");
        let mut orphan_doc = pdfium.create_new_pdf().expect("new");
        orphan_doc.pages_mut().copy_pages_from_document(&src, "1", 0).expect("copy");
        let orphan_bytes = orphan_doc.save_to_bytes().expect("save orphan");
        assert!(matches!(inkwell_core::pdf::read_sidecar(&orphan_bytes), Ok(SidecarStatus::Absent)));

        // Re-saving with preserve_orphan_own_annots(true) + an empty new doc must keep the orphan ink!
        let mut resave = PdfFile::open(orphan_bytes).expect("open orphan");
        resave.set_preserve_orphan_own_annots(true);
        let empty_doc = Document::for_pdf(1);
        resave.write_document(&empty_doc, inkwell_core::pdf::DEFAULT_GROUP).expect("resave");
        let resaved_bytes = resave.finish();

        let pngs = render_pdf_pages_to_pngs(&pdfium, &resaved_bytes, 72.0).expect("render resaved");
        let img = image::load_from_memory(&pngs[0]).expect("decode").to_rgb8();
        let colored = img.pixels().filter(|p| p[0] < 240 || p[1] < 240 || p[2] < 240).count();
        assert!(colored > 100, "resaved orphan PDF lost its pre-existing ink ({colored} colored pixels)");
    }
}
