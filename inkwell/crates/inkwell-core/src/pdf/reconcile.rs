//! Sidecar reading and live Layer 2 `/Annots` <-> Layer 3 `inkwell.doc` reconciliation.

use std::collections::HashMap;

use sha2::{Digest, Sha256};

use super::{
    hex, is_template_bg_image, pdf_rect_to_canvas, pdf_to_canvas_pt, read_stream_in,
    refs_in_array, text_bounds, PdfFile,
};
use crate::doc::{self, Document};
use crate::ink::{Brush, Sample, Stroke, ToolKind};
use crate::pdfobj::{self as po, Error, Result};
use crate::shape::{ShapeKind, ShapeObject};
use crate::xref::ObjIndex;

/// Result of extracting and verifying the embedded editable data.
pub enum SidecarStatus {
    /// Full-fidelity data recovered.
    Ok(Document),
    /// No Inkwell data in this file (a plain PDF, or one saved by another app
    /// that dropped the embedded file).
    Absent,
    /// Present but unusable. Never a hard failure: warn and fall back.
    Corrupt(String),
    /// Present and parsed, but the visual layer hash disagreed.
    Stale(Document),
    /// Written by a newer BezierNotes than this build understands.
    TooNew(u32),
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ReconcileReport {
    pub imported_foreign_any: bool,
    pub pruned_strokes: usize,
    pub pruned_shapes: usize,
    pub pruned_texts: usize,
    pub updated_objects: usize,
}

pub fn read_sidecar(bytes: &[u8]) -> Result<SidecarStatus> {
    if ::memchr::memmem::find(bytes, b"/Inkw_Doc").is_none() {
        return Ok(SidecarStatus::Absent);
    }
    let mut view = bytes.to_vec();
    let index = ObjIndex::build(&mut view)?;
    read_sidecar_in(&view, &index)
}

pub(crate) fn read_sidecar_in(d: &[u8], index: &ObjIndex) -> Result<SidecarStatus> {
    let root = index.trailer.root.ok_or(Error::NoRoot)?;
    let (bs, _) = index.find(d, root).ok_or(Error::MissingObject(root))?;
    let cat = po::dict_inner(d, bs)?;

    if let Some(v) = po::dict_get(d, cat, "/Inkw_Ver").and_then(|r| po::as_int(d, r)) {
        if v > crate::FORMAT_VERSION as i64 {
            return Ok(SidecarStatus::TooNew(v.min(u32::MAX as i64) as u32));
        }
    }

    let ef = match po::dict_get(d, cat, "/Inkw_Doc").and_then(|r| po::as_ref_num(d, r)) {
        Some(n) => n,
        None => return Ok(SidecarStatus::Absent),
    };
    let raw = match read_stream_in(d, index, ef) {
        Ok(v) => v,
        Err(e) => return Ok(SidecarStatus::Corrupt(e.to_string())),
    };
    let declared = po::dict_get(d, cat, "/Inkw_Hash").map(|r| {
        String::from_utf8_lossy(&d[r.0..r.1]).trim().trim_matches(['<', '>']).to_ascii_lowercase()
    });
    let actual = hex(&Sha256::digest(&raw));

    match doc::decode_sidecar(&raw) {
        Ok(doc) => {
            if declared.as_deref().is_some_and(|h| h != actual) {
                Ok(SidecarStatus::Stale(doc))
            } else {
                Ok(SidecarStatus::Ok(doc))
            }
        }
        Err(doc::SidecarError::UnsupportedVersion(v)) => Ok(SidecarStatus::TooNew(v as u32)),
        Err(e) => Ok(SidecarStatus::Corrupt(e.to_string())),
    }
}

#[derive(Default)]
struct LiveOwnAnnot {
    rect: Option<[f64; 4]>,
    contents: Option<String>,
}

#[derive(Default)]
struct PageLiveAnnots {
    live_own: HashMap<String, LiveOwnAnnot>,
    live_own_ink_count: usize,
    has_legacy_batched_ink: bool,
    foreign_strokes: Vec<(Stroke, Option<doc::TextMarkupMeta>)>,
    foreign_shapes: Vec<ShapeObject>,
    foreign_texts: Vec<doc::TextObject>,
    foreign_meta: HashMap<String, doc::AnnotMeta>,
}

#[inline]
fn fmt_id_hex_buf(id: u128, buf: &mut [u8; 32]) -> &str {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for (i, b) in id.to_be_bytes().iter().enumerate() {
        buf[i * 2] = HEX[(b >> 4) as usize];
        buf[i * 2 + 1] = HEX[(b & 0x0f) as usize];
    }
    // SAFETY: `HEX` contains only ASCII hex digits.
    unsafe { std::str::from_utf8_unchecked(buf) }
}

impl PdfFile {
    /// Read and verify the embedded sidecar using this already-opened `PdfFile`'s
    /// xref index, avoiding a redundant full-PDF clone and `ObjIndex::build`.
    pub fn read_sidecar_status(&self) -> Result<SidecarStatus> {
        read_sidecar_in(&self.view, &self.index)
    }

    /// Inspect live Layer 2 page `/Annots` and reconcile them against an optional
    /// Layer 3 sidecar `Document`. Live PDF annotations remain authoritative for
    /// existence, external deletions, position/content edits, and newly added
    /// third-party editable annotations (`/Ink`, `/FreeText`, markups, shapes),
    /// while surviving BezierNotes annotations keep full 10-bit pressure & CRDT data.
    pub fn reconcile_with_live_annots(
        &self,
        sidecar: Option<Document>,
    ) -> (Document, ReconcileReport) {
        let n_pages = self.real_page_count().max(1);
        let has_sidecar = sidecar.is_some();
        let mut report = ReconcileReport::default();

        let mut doc = sidecar.unwrap_or_else(|| Document::for_pdf(n_pages));
        while doc.sheets.iter().filter(|s| s.kind != doc::SheetKind::FreeCanvas).count() < n_pages {
            let idx = doc.sheets.iter().filter(|s| s.kind != doc::SheetKind::FreeCanvas).count();
            doc.sheets.insert(idx, doc::Sheet::bounded(idx));
        }

        let live_pages = self.scan_live_annots(n_pages);

        for (page_idx, live) in live_pages.into_iter().enumerate() {
            let Some(sheet) = doc
                .sheets
                .iter_mut()
                .find(|s| matches!(s.kind, doc::SheetKind::BoundedPage { source_pdf_page } if source_pdf_page == page_idx))
            else {
                continue;
            };

            if has_sidecar {
                // 1. Reconcile own strokes (skip hidden layers, which intentionally emit no /Annots)
                let can_prune_individual_ink =
                    !live.has_legacy_batched_ink || live.live_own_ink_count == 0;
                let has_markups = !sheet.stroke_markups.is_empty();
                let mut hex_buf = [0u8; 32];
                for layer in &mut sheet.layers {
                    if !layer.visible {
                        continue;
                    }
                    let before_len = layer.strokes.len();
                    layer.strokes.retain_mut(|s| {
                        let id_hex = fmt_id_hex_buf(s.id, &mut hex_buf);
                        let is_mk = has_markups && sheet.stroke_markups.contains_key(id_hex);
                        let live_entry = if is_mk {
                            let mk_sid = format!("mk_{id_hex}");
                            live.live_own.get(&mk_sid)
                        } else {
                            live.live_own.get(id_hex)
                        };
                        if live_entry.is_none() {
                            if is_mk || can_prune_individual_ink {
                                if has_markups {
                                    sheet.stroke_markups.remove(id_hex);
                                }
                                if !sheet.annot_meta.is_empty() {
                                    sheet.annot_meta.remove(id_hex);
                                }
                                return false;
                            }
                            return true;
                        }
                        if let Some(live_rect) = live_entry.and_then(|e| e.rect) {
                            let expected = if is_mk {
                                sheet.stroke_markups.get(id_hex).map(|mk| mk.rect)
                            } else {
                                s.bbox()
                            };
                            if let Some(exp) = expected {
                                if let Some((dx, dy)) = moved_rect_delta(exp, live_rect) {
                                    for sm in &mut s.samples {
                                        sm.x += dx;
                                        sm.y += dy;
                                    }
                                    if is_mk {
                                        if let Some(mk) = sheet.stroke_markups.get_mut(id_hex) {
                                            mk.rect[0] += dx;
                                            mk.rect[1] += dy;
                                            mk.rect[2] += dx;
                                            mk.rect[3] += dy;
                                        }
                                    }
                                    report.updated_objects += 1;
                                }
                            }
                        }
                        true
                    });
                    report.pruned_strokes += before_len - layer.strokes.len();
                }

                // 2. Reconcile own shapes
                let shapes_before = sheet.shapes.len();
                sheet.shapes.retain_mut(|sh| {
                    let sid = if sh.id.starts_with("shp_") {
                        sh.id.clone()
                    } else {
                        format!("shp_{}", sh.id)
                    };
                    let Some(live_entry) = live.live_own.get(&sid) else {
                        sheet.annot_meta.remove(&sid);
                        return false;
                    };
                    if let Some(live_rect) = live_entry.rect {
                        if let Some((dx, dy)) = moved_rect_delta(sh.bbox(), live_rect) {
                            for pt in &mut sh.points {
                                pt[0] += dx;
                                pt[1] += dy;
                            }
                            report.updated_objects += 1;
                        }
                    }
                    true
                });
                report.pruned_shapes += shapes_before - sheet.shapes.len();

                // 3. Reconcile own text objects
                let texts_before = sheet.text_objects.len();
                sheet.text_objects.retain_mut(|txt| {
                    if txt.text.trim().is_empty() {
                        return false;
                    }
                    let sid = if txt.id.starts_with("txt_") {
                        txt.id.clone()
                    } else {
                        format!("txt_{}", txt.id)
                    };
                    let Some(live_entry) = live.live_own.get(&sid) else {
                        sheet.annot_meta.remove(&sid);
                        return false;
                    };
                    if let Some(ref new_text) = live_entry.contents {
                        if new_text != &txt.text && !new_text.trim().is_empty() {
                            txt.text = new_text.clone();
                            report.updated_objects += 1;
                        }
                    }
                    if let Some(live_rect) = live_entry.rect {
                        if let Some((dx, dy)) = moved_rect_delta(text_bounds(txt), live_rect) {
                            txt.x += dx;
                            txt.y += dy;
                            report.updated_objects += 1;
                        }
                    }
                    true
                });
                report.pruned_texts += texts_before - sheet.text_objects.len();

                // 4. Reconcile user /Stamp images (never drop template backgrounds)
                sheet.images.retain(|img| {
                    if is_template_bg_image(&img.id) {
                        return true;
                    }
                    let sid = if img.id.starts_with("img_") {
                        img.id.clone()
                    } else {
                        format!("img_{}", img.id)
                    };
                    live.live_own.contains_key(&sid)
                });
            }

            // 5. Append foreign editable annotations discovered on this page
            if !live.foreign_strokes.is_empty()
                || !live.foreign_shapes.is_empty()
                || !live.foreign_texts.is_empty()
            {
                report.imported_foreign_any = true;
            }
            for (stroke, markup) in live.foreign_strokes {
                let id_hex = stroke.id_hex();
                let already = sheet.layers.iter().any(|l| l.strokes.iter().any(|s| s.id == stroke.id));
                if !already {
                    if let Some(meta) = live.foreign_meta.get(&id_hex) {
                        sheet.annot_meta.insert(id_hex.clone(), meta.clone());
                    }
                    if let Some(mk) = markup {
                        sheet.stroke_markups.insert(id_hex, mk);
                    }
                    if sheet.layers.is_empty() {
                        sheet.layers.push(doc::Layer::new("Layer 1"));
                    }
                    sheet.layers[0].strokes.push(stroke);
                }
            }
            for sh in live.foreign_shapes {
                if !sheet.shapes.iter().any(|e| e.id == sh.id) {
                    let key = if sh.id.starts_with("shp_") { sh.id.clone() } else { format!("shp_{}", sh.id) };
                    if let Some(meta) = live.foreign_meta.get(&key) {
                        sheet.annot_meta.insert(key, meta.clone());
                    }
                    sheet.shapes.push(sh);
                }
            }
            for txt in live.foreign_texts {
                if !sheet.text_objects.iter().any(|e| e.id == txt.id) {
                    let key = if txt.id.starts_with("txt_") { txt.id.clone() } else { format!("txt_{}", txt.id) };
                    if let Some(meta) = live.foreign_meta.get(&key) {
                        sheet.annot_meta.insert(key, meta.clone());
                    }
                    sheet.text_objects.push(txt);
                }
            }
        }

        (doc, report)
    }

    /// Legacy compatibility wrapper: recover foreign `/Subtype /Ink` + other editable
    /// annotations when no sidecar is present. Returns `(Document, has_foreign_any)`.
    pub fn recover_ink_from_annots(&self) -> (Document, bool) {
        let (doc, report) = self.reconcile_with_live_annots(None);
        (doc, report.imported_foreign_any)
    }

    fn scan_live_annots(&self, n_pages: usize) -> Vec<PageLiveAnnots> {
        let mut out = Vec::with_capacity(n_pages);
        for (page_idx, &page_num) in self.pages.iter().take(n_pages).enumerate() {
            let mut page_live = PageLiveAnnots::default();
            let Ok(dict) = self.obj_dict(page_num) else {
                out.push(page_live);
                continue;
            };
            let Some(r) = po::dict_get(&self.view, dict, "/Annots") else {
                out.push(page_live);
                continue;
            };
            let annot_range = if let Some(ind_num) = po::as_ref_num(&self.view, r) {
                self.index.find(&self.view, ind_num)
            } else {
                Some(r)
            };
            let Some(ar) = annot_range else {
                out.push(page_live);
                continue;
            };
            let pbox = self.page_box(page_num);
            let prot = self.page_rotate(page_num);

            let annot_refs = refs_in_array(&self.view, ar);
            page_live.live_own.reserve(annot_refs.len());
            for (annot_idx, n) in annot_refs.into_iter().enumerate() {
                let Some((bs, _)) = self.index.find(&self.view, n) else { continue };
                // Single-pass scan over the annotation dict directly from `<<`
                // without scanning ahead for `>>` first or re-skipping `/InkList`.
                let mut sub_r = None;
                let mut t_r = None;
                let mut sid_r = None;
                let mut nm_r = None;
                let mut inkw_n_r = None;
                let mut rect_r = None;
                let mut contents_r = None;
                if po::dict_visit_at(&self.view, bs, |k, vr| {
                    match k {
                        b"/Subtype" => sub_r = Some(vr),
                        b"/T" => t_r = Some(vr),
                        b"/Inkw_Sid" => sid_r = Some(vr),
                        b"/NM" => nm_r = Some(vr),
                        b"/Inkw_N" => inkw_n_r = Some(vr),
                        b"/Rect" => rect_r = Some(vr),
                        b"/Contents" => contents_r = Some(vr),
                        _ => {}
                    }
                    true
                })
                .is_err()
                {
                    continue;
                }

                let Some(sub_r) = sub_r else { continue };
                let sub = self.view[sub_r.0..sub_r.1].trim_ascii();

                let is_own_author = t_r
                    .and_then(|tr| parse_pdf_string(&self.view[tr.0..tr.1]))
                    .is_some_and(|t| t == "Inkwell" || t == "BezierNotes");
                let own_sid = sid_r
                    .and_then(|sr| parse_pdf_string(&self.view[sr.0..sr.1]))
                    .or_else(|| {
                        let nm = nm_r
                            .and_then(|nr| parse_pdf_string(&self.view[nr.0..nr.1]))?;
                        if nm.is_empty() {
                            return None;
                        }
                        // Unambiguous BezierNotes `/NM` namespace survives even
                        // when `/T` is a custom author name and a 3rd-party PDF
                        // editor stripped custom `/Inkw_Sid`.
                        if let Some(rest) = nm.strip_prefix("bn_ink_") {
                            return Some(rest.to_string());
                        }
                        if let Some(rest) = nm.strip_prefix("bn_shp_") {
                            return Some(format!("shp_{rest}"));
                        }
                        if let Some(rest) = nm.strip_prefix("bn_img_") {
                            return Some(format!("img_{rest}"));
                        }
                        if let Some(rest) = nm.strip_prefix("bn_txt_") {
                            return Some(format!("txt_{rest}"));
                        }
                        if let Some(rest) = nm.strip_prefix("bn_mk_") {
                            return Some(format!("mk_{rest}"));
                        }
                        if let Some(rest) = nm.strip_prefix("bn_tpl_") {
                            return Some(format!("tpl_{rest}"));
                        }
                        if !is_own_author {
                            return None;
                        }
                        let normalized = if let Some(rest) = nm.strip_prefix("txtm_") {
                            format!("mk_{rest}")
                        } else {
                            match sub {
                                b"/Square" | b"/Circle" | b"/Line" | b"/Polygon" | b"/PolyLine" => {
                                    if nm.starts_with("shp_") { nm } else { format!("shp_{nm}") }
                                }
                                b"/FreeText" => {
                                    if nm.starts_with("txt_") { nm } else { format!("txt_{nm}") }
                                }
                                b"/Stamp" => {
                                    if nm.starts_with("img_") { nm } else { format!("img_{nm}") }
                                }
                                b"/Highlight" | b"/Underline" | b"/StrikeOut" => {
                                    if nm.starts_with("mk_") { nm } else { format!("mk_{nm}") }
                                }
                                _ => nm,
                            }
                        };
                        Some(normalized)
                    });

                if let Some(sid) = own_sid {
                    let is_ink_stamp = sub == b"/Stamp"
                        && !sid.starts_with("img_")
                        && !sid.starts_with("shp_")
                        && !sid.starts_with("txt_")
                        && !sid.starts_with("mk_");
                    if sub == b"/Ink" || is_ink_stamp {
                        page_live.live_own_ink_count += 1;
                        if let Some(nr) = inkw_n_r {
                            if po::as_int(&self.view, nr).is_some_and(|v| v > 1) {
                                page_live.has_legacy_batched_ink = true;
                            }
                        }
                    }
                    let rect = rect_r
                        .and_then(|rr| self.resolve_rectangle(rr))
                        .map(|pdf_rect| pdf_rect_to_canvas(pdf_rect, pbox, prot));
                    let contents = if sub == b"/FreeText" {
                        contents_r.and_then(|cr| self.resolve_pdf_string(cr))
                    } else {
                        None
                    };
                    page_live.live_own.insert(sid, LiveOwnAnnot { rect, contents });
                    continue;
                }

                // Foreign annotation: need `dict_inner` range for the full foreign parsers.
                let Ok(d) = po::dict_inner(&self.view, bs) else { continue };

                // Foreign editable annotations
                match sub {
                    b"/Ink" => self.parse_foreign_ink(page_idx, n, annot_idx, d, pbox, prot, &mut page_live),
                    b"/FreeText" => self.parse_foreign_freetext(page_idx, n, d, pbox, prot, &mut page_live),
                    b"/Highlight" | b"/Underline" | b"/StrikeOut" => {
                        self.parse_foreign_markup(page_idx, n, sub, d, pbox, prot, &mut page_live)
                    }
                    b"/Square" | b"/Circle" | b"/Line" | b"/Polygon" | b"/PolyLine" => {
                        self.parse_foreign_shape(page_idx, n, sub, d, pbox, prot, &mut page_live)
                    }
                    _ => {}
                }
            }
            out.push(page_live);
        }
        out
    }

    /// Extract third-party annotation provenance (`/T` author and `/M` or
    /// `/CreationDate` timestamp) if either is present on `d`.
    fn extract_annot_meta(&self, d: (usize, usize)) -> Option<doc::AnnotMeta> {
        let author = po::dict_get(&self.view, d, "/T")
            .and_then(|r| self.resolve_pdf_string(r))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let modified = po::dict_get(&self.view, d, "/M")
            .or_else(|| po::dict_get(&self.view, d, "/CreationDate"))
            .and_then(|r| self.resolve_pdf_string(r))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if author.is_some() || modified.is_some() {
            Some(doc::AnnotMeta { author, modified })
        } else {
            None
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn parse_foreign_ink(
        &self,
        page_idx: usize,
        obj_num: u32,
        annot_idx: usize,
        d: (usize, usize),
        pbox: [f64; 4],
        prot: i32,
        out: &mut PageLiveAnnots,
    ) {
        let meta = self.extract_annot_meta(d);
        let rgb = self.parse_annot_color(d, "/C").unwrap_or([0.08, 0.09, 0.14]);
        let base_width = self.parse_annot_width(d).unwrap_or(2.4);
        let is_highlighter = self.is_annot_translucent(d);
        let kind = if is_highlighter { ToolKind::Highlighter } else { ToolKind::Pen };
        let brush = Brush {
            base_width,
            min_ratio: if is_highlighter { 1.0 } else { 0.30 },
            gamma: 1.0,
        };
        let Some(inklist_r) = po::dict_get(&self.view, d, "/InkList") else { return };
        let resolved_inklist = self.resolve_range(inklist_r);
        let paths = parse_inklist_paths(&self.view[resolved_inklist.0..resolved_inklist.1]);
        for (sub_idx, raw_pts) in paths.into_iter().enumerate() {
            if raw_pts.is_empty() {
                continue;
            }
            let stroke_id = fnv1a_u128(&[page_idx as u128, obj_num as u128, annot_idx as u128, sub_idx as u128, 0x494e_4b4c]);
            let mut stroke = Stroke::new(stroke_id, kind, rgb, brush);
            for (k, [px, py]) in raw_pts.into_iter().enumerate() {
                let (cx, cy) = pdf_to_canvas_pt(px, py, pbox, prot);
                stroke.samples.push(Sample { x: cx, y: cy, p: 0.5, t: (k as f64) * 8.0 });
            }
            if let Some(ref m) = meta {
                out.foreign_meta.insert(stroke.id_hex(), m.clone());
            }
            out.foreign_strokes.push((stroke, None));
        }
    }

    fn parse_foreign_freetext(
        &self,
        page_idx: usize,
        obj_num: u32,
        d: (usize, usize),
        pbox: [f64; 4],
        prot: i32,
        out: &mut PageLiveAnnots,
    ) {
        let Some(rr) = po::dict_get(&self.view, d, "/Rect") else { return };
        let Some(pdf_rect) = self.resolve_rectangle(rr) else { return };
        let Some(cr) = po::dict_get(&self.view, d, "/Contents") else { return };
        let Some(text) = self.resolve_pdf_string(cr) else { return };
        if text.trim().is_empty() {
            return;
        }
        let crect = pdf_rect_to_canvas(pdf_rect, pbox, prot);
        let da_str = po::dict_get(&self.view, d, "/DA").and_then(|r| self.resolve_pdf_string(r));
        let (da_fs, da_rgb, bold, italic) = parse_da_info(da_str.as_deref());
        let rgb = da_rgb.or_else(|| self.parse_annot_color(d, "/C")).unwrap_or([0.08, 0.09, 0.14]);
        let color = format!(
            "#{:02x}{:02x}{:02x}",
            (rgb[0].clamp(0.0, 1.0) * 255.0).round() as u8,
            (rgb[1].clamp(0.0, 1.0) * 255.0).round() as u8,
            (rgb[2].clamp(0.0, 1.0) * 255.0).round() as u8
        );
        let fs = da_fs.unwrap_or(14.0).clamp(8.0, 72.0);
        let raw_w = (crect[2] - crect[0]).max(40.0);
        let raw_h = (crect[3] - crect[1]).max(20.0);
        let text_id = format!("foreign_ft_{page_idx}_{obj_num}");
        if let Some(m) = self.extract_annot_meta(d) {
            out.foreign_meta.insert(format!("txt_{text_id}"), m);
        }
        out.foreign_texts.push(doc::TextObject {
            id: text_id,
            sheet: page_idx,
            x: crect[0],
            y: crect[1],
            text,
            font_size: fs,
            color,
            bold,
            italic,
            width: raw_w,
            height: raw_h,
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn parse_foreign_markup(
        &self,
        page_idx: usize,
        obj_num: u32,
        sub: &[u8],
        d: (usize, usize),
        pbox: [f64; 4],
        prot: i32,
        out: &mut PageLiveAnnots,
    ) {
        let mk_kind = match sub {
            b"/Highlight" => doc::TextMarkupKind::Highlight,
            b"/Underline" => doc::TextMarkupKind::Underline,
            b"/StrikeOut" => doc::TextMarkupKind::StrikeOut,
            _ => return,
        };
        let rect_opt = po::dict_get(&self.view, d, "/QuadPoints")
            .and_then(|qp_r| {
                let rr = self.resolve_range(qp_r);
                let nums = parse_pdf_numbers(&self.view[rr.0..rr.1]);
                if nums.len() >= 8 {
                    let mut min_x = f64::INFINITY;
                    let mut min_y = f64::INFINITY;
                    let mut max_x = f64::NEG_INFINITY;
                    let mut max_y = f64::NEG_INFINITY;
                    for pair in nums.as_chunks::<2>().0 {
                        let (cx, cy) = pdf_to_canvas_pt(pair[0], pair[1], pbox, prot);
                        min_x = min_x.min(cx);
                        min_y = min_y.min(cy);
                        max_x = max_x.max(cx);
                        max_y = max_y.max(cy);
                    }
                    min_x.is_finite().then_some([min_x, min_y, max_x, max_y])
                } else {
                    None
                }
            })
            .or_else(|| {
                po::dict_get(&self.view, d, "/Rect")
                    .and_then(|rr| self.resolve_rectangle(rr))
                    .map(|pr| pdf_rect_to_canvas(pr, pbox, prot))
            });
        let Some(rect) = rect_opt else { return };
        let default_rgb = if mk_kind == doc::TextMarkupKind::Highlight {
            [0.99, 0.93, 0.28]
        } else {
            [0.08, 0.09, 0.14]
        };
        let rgb = self.parse_annot_color(d, "/C").unwrap_or(default_rgb);
        let is_hl = mk_kind == doc::TextMarkupKind::Highlight;
        let base_width = if is_hl { (rect[3] - rect[1]).clamp(8.0, 28.0) } else { 1.8 };
        let brush = Brush { base_width, gamma: 1.0, min_ratio: 1.0 };
        let cy = match mk_kind {
            doc::TextMarkupKind::Underline => (rect[3] - 1.0).max(rect[1]),
            _ => (rect[1] + rect[3]) * 0.5,
        };
        let id = fnv1a_u128(&[page_idx as u128, obj_num as u128, 0x4d4b_5550]);
        let mut stroke = Stroke::new(id, if is_hl { ToolKind::Highlighter } else { ToolKind::Pen }, rgb, brush);
        stroke.samples.push(Sample::new(rect[0], cy, 0.7, 0.0));
        stroke.samples.push(Sample::new(rect[2], cy, 0.7, 16.0));
        if let Some(m) = self.extract_annot_meta(d) {
            out.foreign_meta.insert(stroke.id_hex(), m);
        }
        out.foreign_strokes.push((stroke, Some(doc::TextMarkupMeta { kind: mk_kind, rect })));
    }

    #[allow(clippy::too_many_arguments)]
    fn parse_foreign_shape(
        &self,
        page_idx: usize,
        obj_num: u32,
        sub: &[u8],
        d: (usize, usize),
        pbox: [f64; 4],
        prot: i32,
        out: &mut PageLiveAnnots,
    ) {
        let Some(rr) = po::dict_get(&self.view, d, "/Rect") else { return };
        let Some(mut pdf_rect) = self.resolve_rectangle(rr) else { return };
        if let Some(rd_r) = po::dict_get(&self.view, d, "/RD") {
            let rrr = self.resolve_range(rd_r);
            let rd = parse_pdf_numbers(&self.view[rrr.0..rrr.1]);
            if rd.len() == 4 {
                pdf_rect = [
                    pdf_rect[0] + rd[0],
                    pdf_rect[1] + rd[1],
                    pdf_rect[2] - rd[2],
                    pdf_rect[3] - rd[3],
                ];
            }
        }
        let crect = pdf_rect_to_canvas(pdf_rect, pbox, prot);
        let stroke_rgb = self.parse_annot_color(d, "/C").unwrap_or([0.08, 0.09, 0.14]);
        let fill_rgb = self.parse_annot_color(d, "/IC");
        let stroke_width = self.parse_annot_width(d).unwrap_or(2.0);
        let mut opacity = po::dict_get(&self.view, d, "/CA")
            .and_then(|ca_r| parse_pdf_numbers(&self.view[ca_r.0..ca_r.1]).first().copied())
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.05, 1.0))
            .unwrap_or(1.0);
        // Drawboard PDF stores filled-shape opacity in `/ca` & `/FillOpacity`
        // while keeping `/CA 1` on the border.
        if opacity >= 0.999 && fill_rgb.is_some() {
            if let Some(fill_op) = po::dict_get(&self.view, d, "/ca")
                .or_else(|| po::dict_get(&self.view, d, "/FillOpacity"))
                .and_then(|r| parse_pdf_numbers(&self.view[r.0..r.1]).first().copied())
                .filter(|v| v.is_finite() && *v > 0.0 && *v < 0.999)
            {
                opacity = fill_op.clamp(0.05, 1.0);
            }
        }

        let id = format!("foreign_sh_{page_idx}_{obj_num}");
        let make_box_pts = |r: [f64; 4]| -> Vec<[f64; 2]> {
            let cx = (r[0] + r[2]) * 0.5;
            let cy = (r[1] + r[3]) * 0.5;
            let hw = ((r[2] - r[0]) * 0.5).abs().max(1.0);
            let hh = ((r[3] - r[1]) * 0.5).abs().max(1.0);
            vec![[cx, cy], [cx + hw, cy], [cx, cy + hh]]
        };

        let shape = match sub {
            b"/Square" => Some(ShapeObject {
                id,
                sheet: page_idx,
                layer: 0,
                z_order: None,
                kind: ShapeKind::Rect,
                points: make_box_pts(crect),
                stroke_rgb,
                fill_rgb,
                stroke_width,
                corner_radius: 0.0,
                dash: None,
                opacity,
                arrow_start: false,
                arrow_end: false,
            }),
            b"/Circle" => Some(ShapeObject {
                id,
                sheet: page_idx,
                layer: 0,
                z_order: None,
                kind: ShapeKind::Ellipse,
                points: make_box_pts(crect),
                stroke_rgb,
                fill_rgb,
                stroke_width,
                corner_radius: 0.0,
                dash: None,
                opacity,
                arrow_start: false,
                arrow_end: false,
            }),
            b"/Line" => {
                let l_nums = po::dict_get(&self.view, d, "/L")
                    .map(|r| {
                        let rr = self.resolve_range(r);
                        parse_pdf_numbers(&self.view[rr.0..rr.1])
                    })
                    .unwrap_or_default();
                let (p0, p1) = if l_nums.len() >= 4 {
                    let a = pdf_to_canvas_pt(l_nums[0], l_nums[1], pbox, prot);
                    let b = pdf_to_canvas_pt(l_nums[2], l_nums[3], pbox, prot);
                    ([a.0, a.1], [b.0, b.1])
                } else {
                    ([crect[0], crect[1]], [crect[2], crect[3]])
                };
                let (mut arrow_start, mut arrow_end) = (false, false);
                if let Some(le_r) = po::dict_get(&self.view, d, "/LE") {
                    let lr = self.resolve_range(le_r);
                    let le_s = String::from_utf8_lossy(&self.view[lr.0..lr.1]);
                    let toks: Vec<&str> = le_s.trim_matches(|c| c == '[' || c == ']').split_whitespace().collect();
                    if let Some(t0) = toks.first() {
                        arrow_start = !matches!(*t0, "/None" | "None");
                    }
                    if let Some(t1) = toks.get(1) {
                        arrow_end = !matches!(*t1, "/None" | "None");
                    }
                }
                Some(ShapeObject {
                    id,
                    sheet: page_idx,
                    layer: 0,
                    z_order: None,
                    kind: if arrow_start || arrow_end { ShapeKind::Arrow } else { ShapeKind::Line },
                    points: vec![p0, p1],
                    stroke_rgb,
                    fill_rgb: None,
                    stroke_width,
                    corner_radius: 0.0,
                    dash: None,
                    opacity,
                    arrow_start,
                    arrow_end,
                })
            }
            b"/Polygon" | b"/PolyLine" => {
                let verts = po::dict_get(&self.view, d, "/Vertices")
                    .map(|r| {
                        let rr = self.resolve_range(r);
                        parse_pdf_numbers(&self.view[rr.0..rr.1])
                    })
                    .unwrap_or_default();
                let pts: Vec<[f64; 2]> = verts
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|p| {
                        let (cx, cy) = pdf_to_canvas_pt(p[0], p[1], pbox, prot);
                        [cx, cy]
                    })
                    .collect();
                if pts.len() >= 2 {
                    Some(ShapeObject {
                        id,
                        sheet: page_idx,
                        layer: 0,
                        z_order: None,
                        kind: if sub == b"/Polygon" { ShapeKind::Polygon } else { ShapeKind::Polyline },
                        points: pts,
                        stroke_rgb,
                        fill_rgb: if sub == b"/Polygon" { fill_rgb } else { None },
                        stroke_width,
                        corner_radius: 0.0,
                        dash: None,
                        opacity,
                        arrow_start: false,
                        arrow_end: false,
                    })
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some(sh) = shape {
            if let Some(m) = self.extract_annot_meta(d) {
                let key = if sh.id.starts_with("shp_") { sh.id.clone() } else { format!("shp_{}", sh.id) };
                out.foreign_meta.insert(key, m);
            }
            out.foreign_shapes.push(sh);
        }
    }

    fn resolve_range(&self, r: (usize, usize)) -> (usize, usize) {
        if let Some(ind) = po::as_ref_num(&self.view, r) {
            self.index.find(&self.view, ind).unwrap_or(r)
        } else {
            r
        }
    }

    fn resolve_pdf_string(&self, r: (usize, usize)) -> Option<String> {
        let rr = self.resolve_range(r);
        parse_pdf_string(&self.view[rr.0..rr.1])
    }

    fn parse_annot_color(&self, dict: (usize, usize), key: &str) -> Option<[f64; 3]> {
        let r = po::dict_get(&self.view, dict, key)?;
        let rr = self.resolve_range(r);
        let nums = parse_pdf_numbers(&self.view[rr.0..rr.1]);
        match nums.as_slice() {
            [r, g, b, ..] => Some([r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0)]),
            [gray] => {
                let g = gray.clamp(0.0, 1.0);
                Some([g, g, g])
            }
            _ => None,
        }
    }

    fn parse_annot_width(&self, dict: (usize, usize)) -> Option<f64> {
        if let Some(bs_r) = po::dict_get(&self.view, dict, "/BS") {
            let bs_inner = if let Some(ind) = po::as_ref_num(&self.view, bs_r) {
                self.obj_dict(ind).ok()
            } else {
                po::dict_inner(&self.view, bs_r.0).ok()
            };
            if let Some(bs_d) = bs_inner {
                if let Some(w_r) = po::dict_get(&self.view, bs_d, "/W") {
                    if let Some(w) = parse_pdf_numbers(&self.view[w_r.0..w_r.1]).first().copied() {
                        if w.is_finite() && w > 0.0 {
                            return Some(w);
                        }
                    }
                }
            }
        }
        if let Some(border_r) = po::dict_get(&self.view, dict, "/Border") {
            let nums = parse_pdf_numbers(&self.view[border_r.0..border_r.1]);
            if nums.len() >= 3 && nums[2].is_finite() && nums[2] > 0.0 {
                return Some(nums[2]);
            }
        }
        None
    }

    fn is_annot_translucent(&self, dict: (usize, usize)) -> bool {
        if let Some(ca_r) = po::dict_get(&self.view, dict, "/CA") {
            if let Some(ca) = parse_pdf_numbers(&self.view[ca_r.0..ca_r.1]).first().copied() {
                if ca.is_finite() && ca < 0.85 {
                    return true;
                }
            }
        }
        if let Some(bm_r) = po::dict_get(&self.view, dict, "/BM") {
            if self.view[bm_r.0..bm_r.1].trim_ascii() == b"/Multiply" {
                return true;
            }
        }
        false
    }
}

fn moved_rect_delta(expected: [f64; 4], live: [f64; 4]) -> Option<(f64, f64)> {
    let ew = (expected[2] - expected[0]).abs();
    let eh = (expected[3] - expected[1]).abs();
    let lw = (live[2] - live[0]).abs();
    let lh = (live[3] - live[1]).abs();
    let tol = ew.max(eh) * 0.35 + 24.0;
    if (lw - ew).abs() > tol || (lh - eh).abs() > tol {
        return None;
    }
    let ecx = (expected[0] + expected[2]) * 0.5;
    let ecy = (expected[1] + expected[3]) * 0.5;
    let lcx = (live[0] + live[2]) * 0.5;
    let lcy = (live[1] + live[3]) * 0.5;
    let dx = lcx - ecx;
    let dy = lcy - ecy;
    (dx.hypot(dy) > 2.5).then_some((dx, dy))
}

fn fnv1a_u128(words: &[u128]) -> u128 {
    let mut h = 0xcbf2_9ce4_8422_2325_u128;
    for &w in words {
        h ^= w;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    if h == 0 { 1 } else { h }
}

pub(crate) fn parse_pdf_string(slice: &[u8]) -> Option<String> {
    crate::forms::decode_string(slice)
}

fn parse_da_info(da: Option<&str>) -> (Option<f64>, Option<[f64; 3]>, bool, bool) {
    let Some(da) = da else {
        return (None, None, false, false);
    };
    let toks: Vec<&str> = da.split_whitespace().collect();
    let mut fs = None;
    let mut rgb = None;
    let bold = da.contains("HeB") || da.contains("Bold");
    let italic = da.contains("HeI") || da.contains("HeBI") || da.contains("Italic") || da.contains("Oblique");
    for i in 0..toks.len() {
        if toks[i] == "Tf" && i >= 1 {
            if let Ok(v) = toks[i - 1].parse::<f64>() {
                if v.is_finite() && v > 0.0 {
                    fs = Some(v);
                }
            }
        } else if toks[i] == "rg" && i >= 3 {
            if let (Ok(r), Ok(g), Ok(b)) = (
                toks[i - 3].parse::<f64>(),
                toks[i - 2].parse::<f64>(),
                toks[i - 1].parse::<f64>(),
            ) {
                rgb = Some([r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0)]);
            }
        }
    }
    (fs, rgb, bold, italic)
}

fn parse_pdf_numbers(slice: &[u8]) -> Vec<f64> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < slice.len() {
        while i < slice.len() && (slice[i].is_ascii_whitespace() || slice[i] == b'[' || slice[i] == b']') {
            i += 1;
        }
        let start = i;
        while i < slice.len()
            && (slice[i].is_ascii_digit() || slice[i] == b'.' || slice[i] == b'+' || slice[i] == b'-')
        {
            i += 1;
        }
        if i > start {
            if let Ok(Ok(v)) = std::str::from_utf8(&slice[start..i]).map(|s| s.parse::<f64>()) {
                if v.is_finite() {
                    out.push(v);
                }
            }
        } else {
            i += 1;
        }
    }
    out
}

fn parse_inklist_paths(slice: &[u8]) -> Vec<Vec<[f64; 2]>> {
    let mut paths = Vec::new();
    let Some(first_bracket) = slice.iter().position(|&b| b == b'[') else {
        return paths;
    };
    let Some(last_bracket) = slice.iter().rposition(|&b| b == b']') else {
        return paths;
    };
    if last_bracket <= first_bracket {
        return paths;
    }
    let inner = &slice[first_bracket + 1..last_bracket];
    let mut depth = 0usize;
    let mut sub_start = None;
    for (idx, &b) in inner.iter().enumerate() {
        match b {
            b'[' => {
                if depth == 0 {
                    sub_start = Some(idx + 1);
                }
                depth += 1;
            }
            b']' if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    if let Some(st) = sub_start.take() {
                        let pts = nums_to_point_pairs(&parse_pdf_numbers(&inner[st..idx]));
                        if !pts.is_empty() {
                            paths.push(pts);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if paths.is_empty() {
        let pts = nums_to_point_pairs(&parse_pdf_numbers(inner));
        if !pts.is_empty() {
            paths.push(pts);
        }
    }
    paths
}

fn nums_to_point_pairs(nums: &[f64]) -> Vec<[f64; 2]> {
    nums.as_chunks::<2>().0.to_vec()
}
