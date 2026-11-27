//! PDF-native writer: three layers in one standard file, appended incrementally.
//!
//!   Layer 1  visual  -- variable-width ribbons as FILLED vector paths
//!   Layer 2  interop -- /Ink annotations carrying /AP appearance streams
//!   Layer 3  data    -- the compressed sidecar, embedded, under private keys
//!
//! Saving uses PDF incremental update: changed objects, a new xref section, and
//! a trailer whose /Prev chains to the previous one. Append-only, so the bytes
//! already on disk are never rewritten -- which is what makes autosave both fast
//! and crash-safe. A torn tail leaves the previous xref valid; recovery is
//! `truncate to the last %%EOF`.

use std::collections::BTreeMap;
use std::io::Write;

use base64::Engine;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};

use crate::doc::{self, Document};
use crate::ink::{ribbon_path, PathCmd, Stroke, ToolKind};
use crate::pdfobj::{self as po, Error, Result};
use crate::text_shape;
use crate::xref::ObjIndex;

/// Number of strokes sharing one `/Ink` annotation. One annotation per stroke is
/// spec-correct but a dense page then carries thousands of annotations, which
/// makes Acrobat crawl. Grouping keeps interop without the pathology.
pub const DEFAULT_GROUP: usize = 64;

/// Page size infinite-canvas sheets are tiled into on save (A4 portrait).
pub const CANVAS_TILE: (f64, f64) = (595.0, 842.0);

/// Convert a point `(xc, yc)` in canvas space (origin top-left of the displayed
/// cropped page, y down) into PDF user space for `(page_box, rotate)`.
pub fn canvas_to_pdf_pt(xc: f64, yc: f64, page_box: [f64; 4], rotate: i32) -> (f64, f64) {
    let [llx, lly, urx, ury] = page_box;
    match rotate.rem_euclid(360) {
        90 => (llx + yc, lly + xc),
        180 => (urx - xc, lly + yc),
        270 => (urx - yc, ury - xc),
        _ => (llx + xc, ury - yc),
    }
}

/// Inverse of `canvas_to_pdf_pt`: PDF user space `(xp, yp)` to canvas space (y down).
pub fn pdf_to_canvas_pt(xp: f64, yp: f64, page_box: [f64; 4], rotate: i32) -> (f64, f64) {
    let [llx, lly, urx, ury] = page_box;
    match rotate.rem_euclid(360) {
        90 => (yp - lly, xp - llx),
        180 => (urx - xp, yp - lly),
        270 => (ury - yp, urx - xp),
        _ => (xp - llx, ury - yp),
    }
}

/// Map a canvas-space rectangle `[x0, y0, x1, y1]` to its bounding `/Rect` in PDF user space.
pub fn canvas_rect_to_pdf(r: [f64; 4], page_box: [f64; 4], rotate: i32) -> [f64; 4] {
    let (ax, ay) = canvas_to_pdf_pt(r[0], r[1], page_box, rotate);
    let (bx, by) = canvas_to_pdf_pt(r[2], r[3], page_box, rotate);
    [ax.min(bx), ay.min(by), ax.max(bx), ay.max(by)]
}

/// Map a PDF user-space `/Rect` to its bounding rectangle in canvas space `[x0, y0, x1, y1]`.
pub fn pdf_rect_to_canvas(r: [f64; 4], page_box: [f64; 4], rotate: i32) -> [f64; 4] {
    let (ax, ay) = pdf_to_canvas_pt(r[0], r[1], page_box, rotate);
    let (bx, by) = pdf_to_canvas_pt(r[2], r[3], page_box, rotate);
    [ax.min(bx), ay.min(by), ax.max(bx), ay.max(by)]
}

/// Returns `(cm, rect_w, rect_h)` mapping upright local box `[0..disp_w] × [0..disp_h]`
/// into an unrotated `/AP` `/BBox [0 0 rect_w rect_h]` so it appears upright after
/// the viewer applies `rotate` degrees clockwise to the page.
fn upright_ap_matrix(disp_w: f64, disp_h: f64, rotate: i32) -> ([f64; 6], f64, f64) {
    match rotate.rem_euclid(360) {
        90 => ([0.0, 1.0, -1.0, 0.0, disp_h, 0.0], disp_h, disp_w),
        180 => ([-1.0, 0.0, 0.0, -1.0, disp_w, disp_h], disp_w, disp_h),
        270 => ([0.0, -1.0, 1.0, 0.0, 0.0, disp_w], disp_h, disp_w),
        _ => ([1.0, 0.0, 0.0, 1.0, 0.0, 0.0], disp_w, disp_h),
    }
}

/// Approximate bounds of a text note (page space), as the canvas draws it.
fn text_bounds(t: &doc::TextObject) -> [f64; 4] {
    let lines = t.text.split('\n').count().max(1) as f64;
    let h = (lines * t.font_size.max(6.0) * text_shape::LINE_HEIGHT).max(t.height);
    [t.x, t.y, t.x + t.width.max(60.0), t.y + h]
}

fn is_template_bg_image(id: &str) -> bool {
    id.starts_with("template_bg_") || id.starts_with("img_template_bg_")
}

/// Bounds of everything on a canvas sheet, or `None` when it is empty.
pub fn canvas_bounds(sheet: &doc::Sheet) -> Option<[f64; 4]> {
    let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    let mut grow = |r: [f64; 4]| {
        b[0] = b[0].min(r[0]);
        b[1] = b[1].min(r[1]);
        b[2] = b[2].max(r[2]);
        b[3] = b[3].max(r[3]);
    };
    sheet.strokes().filter_map(|s| s.bbox()).for_each(&mut grow);
    sheet
        .images
        .iter()
        .filter(|i| !is_template_bg_image(&i.id))
        .for_each(|i| grow([i.x, i.y, i.x + i.width, i.y + i.height]));
    sheet.shapes.iter().for_each(|s| grow(s.bbox()));
    sheet.text_objects.iter().filter(|t| !t.text.trim().is_empty()).for_each(|t| grow(text_bounds(t)));
    (b[0] <= b[2]).then_some(b)
}

pub struct PdfFile {
    /// The input file, followed by objects materialised from object streams
    /// (see `xref`). Only `view[..base_len]` is ever written back out.
    pub(crate) view: Vec<u8>,
    base_len: usize,
    pub(crate) index: ObjIndex,
    next_id: u32,
    pub(crate) root_num: u32,
    trailer_id: Option<Vec<u8>>,
    trailer_info: Option<Vec<u8>>,
    prev_xref: usize,
    /// The newest input section is an xref stream, so ours must be one too.
    xref_stream: bool,
    pub(crate) pages: Vec<u32>,
    new_objs: BTreeMap<u32, Vec<u8>>,
    replace_imported_ink: bool,
}

impl PdfFile {
    pub fn open(bytes: Vec<u8>) -> Result<Self> {
        let base_len = bytes.len();
        let mut view = bytes;
        let index = ObjIndex::build(&mut view)?;
        let tr = index.trailer.clone();
        // Appending plaintext objects to an encrypted file corrupts it for
        // every other reader (qpdf: "error decoding stream data"). Refuse.
        if tr.encrypt.is_some() {
            return Err(Error::Encrypted);
        }
        let root_num = tr.root.ok_or(Error::NoRoot)?;
        let next_id = tr.size.max(index.max_obj.saturating_add(1));

        let mut f = Self {
            prev_xref: index.last_xref,
            xref_stream: index.last_is_stream,
            view,
            base_len,
            index,
            next_id,
            root_num,
            trailer_id: tr.id,
            trailer_info: tr.info,
            pages: Vec::new(),
            new_objs: BTreeMap::new(),
            replace_imported_ink: false,
        };
        f.pages = f.collect_pages()?;
        Ok(f)
    }

    /// Replace foreign `/Subtype /Ink` annotations on save so `/InkList` fallback
    /// recovery does not leave duplicate ink on re-save.
    pub fn set_replace_imported_ink(&mut self, replace: bool) {
        self.replace_imported_ink = replace;
    }

    pub fn page_count(&self) -> usize {
        self.pages.len()
    }

    // -- structure walk ----------------------------------------------------

    pub(crate) fn obj_dict(&self, num: u32) -> Result<(usize, usize)> {
        let (bs, _) = self.index.find(&self.view, num).ok_or(Error::MissingObject(num))?;
        po::dict_inner(&self.view, bs)
    }

    /// Look up an object's slice and inner dict range, preferring pending updates in `new_objs`.
    fn latest_obj_dict(&self, num: u32) -> Result<(&[u8], (usize, usize))> {
        if let Some(body) = self.new_objs.get(&num) {
            let inner = po::dict_inner(body, 0)?;
            Ok((body.as_slice(), inner))
        } else {
            let inner = self.obj_dict(num)?;
            Ok((&self.view, inner))
        }
    }

    fn root_pages_num(&self) -> Result<u32> {
        let (buf, cat) = self.latest_obj_dict(self.root_num)?;
        po::dict_get(buf, cat, "/Pages")
            .and_then(|r| po::as_ref_num(buf, r))
            .ok_or(Error::Malformed("catalog has no /Pages"))
    }

    /// Walk `/Parent` up from `obj_num` (including `obj_num` itself if `include_self`)
    /// to find an inherited dict entry, returning its raw PDF token bytes.
    fn resolve_inherited_raw(&self, obj_num: u32, key: &str, include_self: bool) -> Option<Vec<u8>> {
        let mut cur_obj = obj_num;
        for step in 0..32 {
            let Ok((buf, dict)) = self.latest_obj_dict(cur_obj) else { break };
            if (step > 0 || include_self) && po::dict_get(buf, dict, key).is_some() {
                let r = po::dict_get(buf, dict, key)?;
                return Some(buf[r.0..r.1].to_vec());
            }
            let parent_ref = po::dict_get(buf, dict, "/Parent")?;
            cur_obj = po::as_ref_num(buf, parent_ref)?;
        }
        None
    }

    /// Flatten `/Pages` so `pages_num` directly parents every page in `self.pages`,
    /// materializing inherited `/MediaBox`, `/CropBox`, `/Resources`, `/Rotate` onto
    /// any page whose `/Parent` was an intermediate `/Pages` node.
    fn sync_root_pages_tree(&mut self) -> Result<u32> {
        let pages_num = self.root_pages_num()?;
        let current_pages = self.pages.clone();
        for &pnum in &current_pages {
            let Ok((buf, dict)) = self.latest_obj_dict(pnum) else { continue };
            let parent_is_root = po::dict_get(buf, dict, "/Parent")
                .and_then(|r| po::as_ref_num(buf, r))
                == Some(pages_num);
            if !parent_is_root {
                let mut extra = Vec::new();
                for key in ["/MediaBox", "/CropBox", "/Resources", "/Rotate"] {
                    if po::dict_get(buf, dict, key).is_none() {
                        if let Some(val) = self.resolve_inherited_raw(pnum, key, false) {
                            extra.extend_from_slice(format!(" {key} ").as_bytes());
                            extra.extend_from_slice(&val);
                        }
                    }
                }
                let mut body = b"<< ".to_vec();
                body.extend_from_slice(&po::dict_without(buf, dict, &["/Parent"]));
                body.extend_from_slice(&extra);
                body.extend_from_slice(format!(" /Parent {pages_num} 0 R >>").as_bytes());
                self.replace(pnum, body);
            }
        }

        let (pbuf, pd) = self.latest_obj_dict(pages_num)?;
        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(pbuf, pd, &["/Type", "/Kids", "/Count"]));
        body.extend_from_slice(b"/Type /Pages /Kids [");
        for &n in &current_pages {
            body.extend_from_slice(format!("{n} 0 R ").as_bytes());
        }
        body.extend_from_slice(format!("] /Count {} >>", current_pages.len()).as_bytes());
        self.replace(pages_num, body);
        Ok(pages_num)
    }

    /// Insert a blank page of `width_pt` x `height_pt` at `index` as an incremental update.
    pub fn insert_blank_page(&mut self, index: usize, width_pt: f64, height_pt: f64) -> Result<()> {
        if !width_pt.is_finite() || !height_pt.is_finite() || width_pt < 1.0 || height_pt < 1.0 {
            return Err(Error::Malformed("invalid page dimensions"));
        }
        let pages_num = self.root_pages_num()?;
        let insert_at = index.min(self.pages.len());
        let new_page = self.add(
            format!(
                "<< /Type /Page /Parent {pages_num} 0 R /MediaBox [0 0 {} {}] /Resources << >> >>",
                fmt_coord(width_pt),
                fmt_coord(height_pt)
            )
            .into_bytes(),
        );
        self.pages.insert(insert_at, new_page);
        self.sync_root_pages_tree()?;
        Ok(())
    }

    /// Delete page `index` as an incremental update (refuses deleting the last remaining page).
    pub fn delete_page(&mut self, index: usize) -> Result<()> {
        if self.pages.len() <= 1 || index >= self.pages.len() {
            return Err(Error::Malformed("page index out of bounds or only remaining page"));
        }
        self.pages.remove(index);
        self.sync_root_pages_tree()?;
        Ok(())
    }

    /// Rotate page `index` by 90° clockwise (or counter-clockwise) incrementally.
    /// Returns the page's displayed `(width, height)` BEFORE rotation.
    pub fn rotate_page(&mut self, index: usize, clockwise: bool) -> Result<(f64, f64)> {
        let &page_num = self
            .pages
            .get(index)
            .ok_or(Error::Malformed("page index out of bounds"))?;
        let (orig_w, orig_h) = self.page_size_displayed_at(index).unwrap_or((595.0, 842.0));
        let cur_rot = self.page_rotate(page_num);
        let next_rot = if clockwise {
            (cur_rot + 90).rem_euclid(360)
        } else {
            (cur_rot - 90).rem_euclid(360)
        };
        let (buf, dict) = self.latest_obj_dict(page_num)?;
        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(buf, dict, &["/Rotate"]));
        body.extend_from_slice(format!(" /Rotate {next_rot} >>").as_bytes());
        self.replace(page_num, body);
        Ok((orig_w, orig_h))
    }

    /// Reorder page `from_index` to `to_index` incrementally.
    pub fn reorder_pages(&mut self, from_index: usize, to_index: usize) -> Result<()> {
        if from_index >= self.pages.len() || to_index >= self.pages.len() {
            return Err(Error::Malformed("page index out of bounds"));
        }
        if from_index == to_index {
            return Ok(());
        }
        let page = self.pages.remove(from_index);
        self.pages.insert(to_index, page);
        self.sync_root_pages_tree()?;
        Ok(())
    }

    /// Duplicate page `index` immediately after itself incrementally, copying
    /// page geometry, `/Resources` and `/Contents` (never BezierNotes `/Annots`).
    /// Returns the duplicated page's displayed `(width, height)`.
    pub fn duplicate_page(&mut self, index: usize) -> Result<(f64, f64)> {
        let &src_num = self
            .pages
            .get(index)
            .ok_or(Error::Malformed("page index out of bounds"))?;
        let (orig_w, orig_h) = self.page_size_displayed_at(index).unwrap_or((595.0, 842.0));
        let pages_num = self.root_pages_num()?;
        let (sbuf, sdict) = self.latest_obj_dict(src_num)?;
        let mut body = b"<< /Type /Page /Parent ".to_vec();
        body.extend_from_slice(format!("{pages_num} 0 R").as_bytes());
        for key in ["/MediaBox", "/CropBox", "/Rotate", "/Resources"] {
            if let Some(raw) = self.resolve_inherited_raw(src_num, key, true) {
                body.extend_from_slice(format!(" {key} ").as_bytes());
                body.extend_from_slice(&raw);
            }
        }
        for key in ["/Contents", "/UserUnit"] {
            if let Some(r) = po::dict_get(sbuf, sdict, key) {
                body.extend_from_slice(format!(" {key} ").as_bytes());
                body.extend_from_slice(&sbuf[r.0..r.1]);
            }
        }
        body.extend_from_slice(b" >>");
        let dup_num = self.add(body);
        self.pages.insert(index + 1, dup_num);
        self.sync_root_pages_tree()?;
        Ok((orig_w, orig_h))
    }

    fn collect_pages(&self) -> Result<Vec<u32>> {
        let cat = self.obj_dict(self.root_num)?;
        let pages_ref = po::dict_get(&self.view, cat, "/Pages")
            .and_then(|r| po::as_ref_num(&self.view, r))
            .ok_or(Error::Malformed("catalog has no /Pages"))?;
        let mut out = Vec::new();
        let mut visited = std::collections::HashSet::new();
        self.walk_pages(pages_ref, &mut out, &mut visited, 0)?;
        Ok(out)
    }

    fn walk_pages(
        &self,
        node: u32,
        out: &mut Vec<u32>,
        visited: &mut std::collections::HashSet<u32>,
        depth: u32,
    ) -> Result<()> {
        if depth > 32 {
            return Err(Error::Malformed("page tree too deep / cyclic"));
        }
        if !visited.insert(node) {
            return Err(Error::Malformed("page tree visits a node twice"));
        }
        let dict = self.obj_dict(node)?;
        let ty = po::dict_get(&self.view, dict, "/Type")
            .map(|r| self.view[r.0..r.1].to_vec())
            .unwrap_or_default();
        if ty == b"/Page" {
            out.push(node);
            if out.len() > 1_000_000 {
                return Err(Error::Malformed("too many pages"));
            }
            return Ok(());
        }
        if let Some(kids) = po::dict_get(&self.view, dict, "/Kids") {
            for k in refs_in_array(&self.view, kids) {
                self.walk_pages(k, out, visited, depth + 1)?;
            }
        }
        Ok(())
    }

    // -- object emission ---------------------------------------------------

    pub(crate) fn add(&mut self, body: Vec<u8>) -> u32 {
        let n = self.next_id;
        self.next_id += 1;
        self.new_objs.insert(n, body);
        n
    }

    pub(crate) fn replace(&mut self, num: u32, body: Vec<u8>) {
        self.new_objs.insert(num, body);
    }

    pub(crate) fn add_stream(&mut self, dict_extra: &str, data: &[u8], compress: bool) -> u32 {
        let (payload, filter) = if compress {
            let mut e = ZlibEncoder::new(Vec::new(), Compression::best());
            e.write_all(data).expect("in-memory write");
            (e.finish().expect("in-memory finish"), " /Filter /FlateDecode")
        } else {
            (data.to_vec(), "")
        };
        let head = format!("<< {dict_extra}{filter} /Length {} >>\nstream\n", payload.len());
        let mut body = head.into_bytes();
        body.extend_from_slice(&payload);
        body.extend_from_slice(b"\nendstream");
        self.add(body)
    }

    pub(crate) fn resolve_rectangle(&self, r: (usize, usize)) -> Option<[f64; 4]> {
        self.resolve_rectangle_in(&self.view, r)
    }

    pub(crate) fn resolve_rectangle_in(&self, buf: &[u8], r: (usize, usize)) -> Option<[f64; 4]> {
        let raw = if let Some(ref_num) = po::as_ref_num(buf, r) {
            let (obj_start, _) = self.index.find(&self.view, ref_num)?;
            let end = po::skip_value(&self.view, obj_start);
            &self.view[obj_start..end]
        } else {
            &buf[r.0..r.1]
        };

        let s = String::from_utf8_lossy(raw);
        let nums: Vec<f64> = s
            .trim_matches(|c| c == '[' || c == ']')
            .split_whitespace()
            .filter_map(|t| t.parse::<f64>().ok())
            .collect();
        if nums.len() == 4 {
            Some([nums[0], nums[1], nums[2], nums[3]])
        } else {
            None
        }
    }

    /// The visible box of the page at `index`: `/CropBox` intersected with `/MediaBox`.
    pub fn page_box_at(&self, index: usize) -> Option<[f64; 4]> {
        self.pages.get(index).map(|n| self.page_box(*n))
    }

    /// Clockwise page `/Rotate` in degrees (`0 | 90 | 180 | 270`) at `index`.
    pub fn page_rotate_at(&self, index: usize) -> Option<i32> {
        self.pages.get(index).map(|n| self.page_rotate(*n))
    }

    /// Displayed `(width, height)` in points at `index` (cropped & rotated).
    pub fn page_size_displayed_at(&self, index: usize) -> Option<(f64, f64)> {
        let &n = self.pages.get(index)?;
        let b = self.page_box(n);
        let (bw, bh) = (b[2] - b[0], b[3] - b[1]);
        if matches!(self.page_rotate(n), 90 | 270) {
            Some((bh, bw))
        } else {
            Some((bw, bh))
        }
    }

    /// Visible box of page object `page_obj`: inherited `/CropBox` intersected with
    /// inherited `/MediaBox`, or A4 default.
    pub fn page_box(&self, page_obj: u32) -> [f64; 4] {
        let norm = |b: [f64; 4]| [b[0].min(b[2]), b[1].min(b[3]), b[0].max(b[2]), b[1].max(b[3])];
        let mut media: Option<[f64; 4]> = None;
        let mut crop: Option<[f64; 4]> = None;
        let mut cur_obj = page_obj;

        for _ in 0..32 {
            let Ok((buf, dict)) = self.latest_obj_dict(cur_obj) else { break };
            if crop.is_none() {
                crop = po::dict_get(buf, dict, "/CropBox")
                    .and_then(|r| self.resolve_rectangle_in(buf, r))
                    .map(norm);
            }
            if media.is_none() {
                media = po::dict_get(buf, dict, "/MediaBox")
                    .and_then(|r| self.resolve_rectangle_in(buf, r))
                    .map(norm);
            }
            if media.is_some() && crop.is_some() {
                break;
            }
            let Some(parent_ref) = po::dict_get(buf, dict, "/Parent") else { break };
            let Some(parent_num) = po::as_ref_num(buf, parent_ref) else { break };
            cur_obj = parent_num;
        }

        let m = media.unwrap_or([0.0, 0.0, 595.0, 842.0]);
        match crop {
            Some(c) => {
                let inter = [c[0].max(m[0]), c[1].max(m[1]), c[2].min(m[2]), c[3].min(m[3])];
                if inter[2] > inter[0] && inter[3] > inter[1] { inter } else { m }
            }
            None => m,
        }
    }

    /// Clockwise `/Rotate` in degrees (`0`, `90`, `180`, `270`), inherited from `/Parent`.
    pub fn page_rotate(&self, page_obj: u32) -> i32 {
        let mut cur_obj = page_obj;
        for _ in 0..32 {
            let Ok((buf, dict)) = self.latest_obj_dict(cur_obj) else { break };
            if let Some(r) = po::dict_get(buf, dict, "/Rotate") {
                let (rbuf, resolved) = if let Some(ref_num) = po::as_ref_num(buf, r) {
                    if let Some((start, _)) = self.index.find(&self.view, ref_num) {
                        (&self.view[..], (start, po::skip_value(&self.view, start)))
                    } else {
                        (buf, r)
                    }
                } else {
                    (buf, r)
                };
                if let Some(deg) = po::as_int(rbuf, resolved) {
                    return match deg.rem_euclid(360) as i32 {
                        90 => 90,
                        180 => 180,
                        270 => 270,
                        _ => 0,
                    };
                }
            }
            let Some(parent_ref) = po::dict_get(buf, dict, "/Parent") else { break };
            let Some(parent_num) = po::as_ref_num(buf, parent_ref) else { break };
            cur_obj = parent_num;
        }
        0
    }

    /// Box and `/Rotate` of page `index` (0-based), for coordinate mapping.
    pub fn page_box_and_rotate_at(&self, index: usize) -> Option<([f64; 4], i32)> {
        let obj_num = *self.pages.get(index)?;
        Some((self.page_box(obj_num), self.page_rotate(obj_num)))
    }

    pub fn page_height(&self, page_num: u32) -> f64 {
        let b = self.page_box(page_num);
        (b[3] - b[1]).abs()
    }

    // -- the interesting part ---------------------------------------------

    /// Write `doc` into the file as a new incremental generation.
    pub fn write_document(&mut self, document: &Document, group: usize) -> Result<()> {
        self.write_document_inner(document, group, None, false)
    }

    /// Write `doc` into the file with optional authoritative explicit page boxes.
    pub fn write_document_with_boxes(
        &mut self,
        document: &Document,
        group: usize,
        explicit_boxes: Option<&std::collections::HashMap<usize, [f64; 4]>>,
    ) -> Result<()> {
        self.write_document_inner(document, group, explicit_boxes, false)
    }

    /// Write a **flattened** (read-only) export: every annotation is still a
    /// standards-compliant vector object, but the editable InkWell sidecar and
    /// `/Inkw_*` catalog markers are omitted, so re-opening the file cannot
    /// resurrect (or accidentally erase) the source ink geometry.
    pub fn write_document_flattened(&mut self, document: &Document, group: usize) -> Result<()> {
        self.write_document_inner(document, group, None, true)
    }

    fn write_document_inner(
        &mut self,
        document: &Document,
        group: usize,
        explicit_boxes: Option<&std::collections::HashMap<usize, [f64; 4]>>,
        flatten: bool,
    ) -> Result<()> {
        let group = group.max(1);
        let sidecar_raw = if flatten { Vec::new() } else { doc::encode_sidecar(document) };
        let hash = Sha256::digest(&sidecar_raw);

        // ---- Layer 1 + 2, per sheet ------------------------------------
        let mut canvases: Vec<&doc::Sheet> = Vec::new();
        for (sheet_idx, sheet) in document.sheets.iter().enumerate() {
            let (page_num, pdf_page_idx) = match sheet.kind {
                doc::SheetKind::BoundedPage { source_pdf_page } => {
                    match self.pages.get(source_pdf_page) {
                        Some(n) => (*n, source_pdf_page),
                        None => continue,
                    }
                }
                // Infinite canvases become real pages after the loop.
                doc::SheetKind::FreeCanvas => {
                    canvases.push(sheet);
                    continue;
                }
            };
            let _ = sheet_idx;

            let pbox = if let Some(boxes) = explicit_boxes {
                boxes.get(&pdf_page_idx).copied().or_else(|| boxes.get(&sheet_idx).copied()).unwrap_or_else(|| self.page_box(page_num))
            } else {
                self.page_box(page_num)
            };
            let prot = self.page_rotate(page_num);

            let strokes: Vec<&Stroke> = sheet
                .layers
                .iter()
                .filter(|l| l.visible)
                .flat_map(|l| l.strokes.iter())
                .collect();
            let mut annots = Vec::new();

            // 1. Page template backgrounds (must be rendered first at the bottom of the annotation stack)
            for img in &sheet.images {
                if img.id.starts_with("template_bg_") || img.id.starts_with("img_template_bg_") {
                    if let Some(a) = self.emit_image_annot(img, pbox, prot) {
                        annots.push(a);
                    }
                }
            }

            // 2. User embedded images (below strokes so ink markup over figures remains visible)
            for img in &sheet.images {
                if !img.id.starts_with("template_bg_") && !img.id.starts_with("img_template_bg_") {
                    if let Some(a) = self.emit_image_annot(img, pbox, prot) {
                        annots.push(a);
                    }
                }
            }

            // 3. Vector ink strokes and semantic text-markup annotations
            //    (/Highlight markups -> freehand strokes ordered HL-before-Pen -> /Underline & /StrikeOut)
            let mut ordered_freehand: Vec<&Stroke> = strokes
                .iter()
                .filter(|s| !sheet.stroke_markups.contains_key(&s.id_hex()) && s.kind == ToolKind::Highlighter)
                .copied()
                .collect();
            ordered_freehand.extend(
                strokes
                    .iter()
                    .filter(|s| !sheet.stroke_markups.contains_key(&s.id_hex()) && s.kind != ToolKind::Highlighter)
                    .copied(),
            );
            for s in &strokes {
                if let Some(meta) = sheet.stroke_markups.get(&s.id_hex()) {
                    if meta.kind == doc::TextMarkupKind::Highlight {
                        if let Some(a) = self.emit_text_markup_annot(s, meta, pbox, prot) {
                            annots.push(a);
                        }
                    }
                }
            }
            for chunk in ordered_freehand.chunks(group) {
                if let Some(a) = self.emit_group(chunk, pbox, prot) {
                    annots.push(a);
                }
            }
            for s in &strokes {
                if let Some(meta) = sheet.stroke_markups.get(&s.id_hex()) {
                    if meta.kind != doc::TextMarkupKind::Highlight {
                        if let Some(a) = self.emit_text_markup_annot(s, meta, pbox, prot) {
                            annots.push(a);
                        }
                    }
                }
            }

            // 4. Parametric shapes (Plan 095): native /Square, /Circle,
            //    /Line, /Polygon, /PolyLine with /AP
            for shape in &sheet.shapes {
                if let Some(a) = self.emit_shape_annot(shape, pbox, prot) {
                    annots.push(a);
                }
            }

            // 5. Text objects / annotations (top layer)
            for txt in &sheet.text_objects {
                if !txt.text.trim().is_empty() {
                    if let Some(a) = self.emit_text_annot(txt, pbox, prot) {
                        annots.push(a);
                    }
                }
            }
            self.rewrite_page(page_num, &annots)?;
        }

        // Infinite canvas sheets (Plan 097): tiled into ordinary pages so
        // every reader sees their ink.
        self.materialise_canvases(&canvases, group)?;

        // Form field values the user set (Plan 096), with fresh appearances.
        self.write_form_values(&document.form_values);

        if flatten {
            // Read-only export: no embedded sidecar, no editable markers.
            return Ok(());
        }

        // ---- Layer 3 ----------------------------------------------------
        let ef = self.add_stream(
            &format!(
                "/Type /EmbeddedFile /Subtype /application#2Fx-inkwell \
                 /Params << /Size {} >>",
                sidecar_raw.len()
            ),
            &sidecar_raw,
            true,
        );
        let fs = self.add(
            format!(
                "<< /Type /Filespec /F (inkwell.doc) /UF (inkwell.doc) \
                 /Desc (Inkwell editable ink data \\(pressure, layers, samples\\)) \
                 /AFRelationship /Supplement /EF << /F {ef} 0 R >> >>"
            )
            .into_bytes(),
        );
        let base_hash = Sha256::digest(&self.view[..self.base_len]);
        self.rewrite_catalog(ef, fs, &hash, &base_hash)?;
        Ok(())
    }

    /// One `/Ink` annotation covering `strokes`, with an `/AP` appearance stream
    /// holding their filled ribbons.
    fn emit_group(&mut self, strokes: &[&Stroke], page_box: [f64; 4], rotate: i32) -> Option<u32> {
        let llx = page_box[0];
        let lly = page_box[1];
        let urx = page_box[2];
        let ury = page_box[3];

        if strokes.is_empty() {
            return None;
        }

        let page_rect = [llx, lly, urx, ury];

        // appearance content: one fill per stroke
        let mut content = Vec::new();
        let mut needs_multiply = false;
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;

        for s in strokes {
            let path = ribbon_path(s, 16);
            if path.len() < 3 {
                continue;
            }
            let gs = match s.kind {
                ToolKind::Highlighter => {
                    needs_multiply = true;
                    "/GSm"
                }
                ToolKind::Pen => "/GSn",
            };

            let _ = write!(
                content,
                "q\n{gs} gs\n{:.3} {:.3} {:.3} rg\n",
                s.rgb[0], s.rgb[1], s.rgb[2]
            );

            for cmd in &path {
                match cmd {
                    PathCmd::MoveTo(p) => {
                        let (xp, yp) = canvas_to_pdf_pt(p.0, p.1, page_box, rotate);
                        min_x = min_x.min(xp);
                        max_x = max_x.max(xp);
                        min_y = min_y.min(yp);
                        max_y = max_y.max(yp);
                        let _ = writeln!(content, "{} {} m", fmt_coord(xp), fmt_coord(yp));
                    }
                    PathCmd::LineTo(p) => {
                        let (xp, yp) = canvas_to_pdf_pt(p.0, p.1, page_box, rotate);
                        min_x = min_x.min(xp);
                        max_x = max_x.max(xp);
                        min_y = min_y.min(yp);
                        max_y = max_y.max(yp);
                        let _ = writeln!(content, "{} {} l", fmt_coord(xp), fmt_coord(yp));
                    }
                    PathCmd::CurveTo(c) => {
                        let m = [
                            canvas_to_pdf_pt(c[0].0, c[0].1, page_box, rotate),
                            canvas_to_pdf_pt(c[1].0, c[1].1, page_box, rotate),
                            canvas_to_pdf_pt(c[2].0, c[2].1, page_box, rotate),
                        ];
                        for (xp, yp) in m {
                            min_x = min_x.min(xp);
                            max_x = max_x.max(xp);
                            min_y = min_y.min(yp);
                            max_y = max_y.max(yp);
                        }
                        let _ = writeln!(
                            content,
                            "{} {} {} {} {} {} c",
                            fmt_coord(m[0].0),
                            fmt_coord(m[0].1),
                            fmt_coord(m[1].0),
                            fmt_coord(m[1].1),
                            fmt_coord(m[2].0),
                            fmt_coord(m[2].1),
                        );
                    }
                    PathCmd::CloseSubpath => {
                        let _ = writeln!(content, "h");
                    }
                    PathCmd::Close => {
                        let _ = writeln!(content, "h f Q");
                    }
                }
            }
        }

        if content.is_empty() {
            return None;
        }

        let annot_rect = if min_x.is_finite() && min_y.is_finite() && max_x.is_finite() && max_y.is_finite() {
            let pad = 1.0;
            [
                (min_x - pad).max(llx),
                (min_y - pad).max(lly),
                (max_x + pad).min(urx),
                (max_y + pad).min(ury),
            ]
        } else {
            page_rect
        };

        let mut gstates = String::from("/GSn << /Type /ExtGState /BM /Normal /ca 1 >>");
        if needs_multiply {
            gstates.push_str(" /GSm << /Type /ExtGState /BM /Multiply /ca 0.42 >>");
        }
        let ap = self.add_stream(
            &format!(
                "/Type /XObject /Subtype /Form /BBox [{}] /Resources << /ExtGState << {gstates} >> >>",
                fmt_rect(&annot_rect)
            ),
            &content,
            true,
        );

        // /InkList: decimated centrelines converted to PDF user space
        let mut inklist = String::new();
        for s in strokes {
            let is_rect = crate::ink::is_axis_aligned_rect(&s.samples).is_some();
            let simplified = if !is_rect && s.samples.len() > 3 {
                crate::ink::simplify(&s.samples, 0.5)
            } else {
                s.samples.clone()
            };
            let centreline: Vec<(f64, f64)> = if simplified.len() <= 2 {
                simplified.iter().map(|sm| (sm.x, sm.y)).collect()
            } else {
                simplified.iter().step_by(2).map(|sm| (sm.x, sm.y)).collect()
            };
            inklist.push('[');
            for (x, y) in centreline {
                let (x_pdf, y_pdf) = canvas_to_pdf_pt(x, y, page_box, rotate);
                inklist.push_str(&fmt_coord(x_pdf));
                inklist.push(' ');
                inklist.push_str(&fmt_coord(y_pdf));
                inklist.push(' ');
            }
            if inklist.ends_with(' ') {
                inklist.pop();
            }
            inklist.push(']');
        }
        let head = strokes[0];
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype /Ink /F 4 /Rect [{}] \
                 /InkList [{inklist}] /C [{:.3} {:.3} {:.3}] \
                 /BS << /W {:.2} /S /S >> /T (Inkwell) /NM ({}) \
                 /AP << /N {ap} 0 R >> /Inkw_Sid ({}) /Inkw_N {} >>",
                fmt_rect(&annot_rect),
                head.rgb[0],
                head.rgb[1],
                head.rgb[2],
                head.brush.base_width,
                head.id_hex(),
                head.id_hex(),
                strokes.len(),
            )
            .into_bytes(),
        );
        Some(annot)
    }

    fn emit_image_annot(&mut self, img: &doc::ImageObject, page_box: [f64; 4], rotate: i32) -> Option<u32> {
        if img.width <= 0.0 || img.height <= 0.0 {
            return None;
        }

        let annot_rect = canvas_rect_to_pdf([img.x, img.y, img.x + img.width, img.y + img.height], page_box, rotate);

        let idx = img.data_url.find("base64,")?;
        let b64 = &img.data_url[idx + 7..];
        let raw_bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim()).ok()?;

        let dynamic_img = image::ImageReader::new(std::io::Cursor::new(raw_bytes))
            .with_guessed_format().ok()?
            .decode().ok()?;
        let rgb = dynamic_img.to_rgb8();
        let (w, h) = rgb.dimensions();
        let rgb_bytes = rgb.into_raw();

        let smask_xobject = if dynamic_img.color().has_alpha() {
            let rgba = dynamic_img.to_rgba8();
            let alpha_bytes: Vec<u8> = rgba.pixels().map(|p| p[3]).collect();
            let smask_id = self.add_stream(
                &format!(
                    "/Type /XObject /Subtype /Image /Width {w} /Height {h} \
                     /ColorSpace /DeviceGray /BitsPerComponent 8"
                ),
                &alpha_bytes,
                true,
            );
            Some(smask_id)
        } else {
            None
        };

        let img_dict = match smask_xobject {
            Some(smask_id) => format!(
                "/Type /XObject /Subtype /Image /Width {w} /Height {h} \
                 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask {smask_id} 0 R"
            ),
            None => format!(
                "/Type /XObject /Subtype /Image /Width {w} /Height {h} \
                 /ColorSpace /DeviceRGB /BitsPerComponent 8"
            ),
        };

        let img_xobject = self.add_stream(&img_dict, &rgb_bytes, true);

        let annot_w = img.width;
        let annot_h = img.height;
        let ([a, b, c, d, e, f], bbox_w, bbox_h) = upright_ap_matrix(annot_w, annot_h, rotate);
        let mut form_content = Vec::new();
        if rotate.rem_euclid(360) == 0 {
            let _ = writeln!(form_content, "q\n{:.3} 0 0 {:.3} 0 0 cm\n/Im Do\nQ", annot_w, annot_h);
        } else {
            let _ = writeln!(
                form_content,
                "q\n{} {} {} {} {} {} cm\n{:.3} 0 0 {:.3} 0 0 cm\n/Im Do\nQ",
                fmt_coord(a), fmt_coord(b), fmt_coord(c), fmt_coord(d), fmt_coord(e), fmt_coord(f),
                annot_w, annot_h
            );
        }

        let ap = self.add_stream(
            &format!(
                "/Type /XObject /Subtype /Form /BBox [0 0 {:.3} {:.3}] \
                 /Resources << /XObject << /Im {img_xobject} 0 R >> >>",
                bbox_w, bbox_h
            ),
            &form_content,
            false,
        );

        let raw_sid = if img.id.starts_with("img_") {
            img.id.clone()
        } else {
            format!("img_{}", img.id)
        };
        let sid = escape_pdf_string(&raw_sid);
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype /Stamp /F 4 /Rect [{}] \
                 /T (Inkwell) /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&annot_rect)
            )
            .into_bytes(),
        );
        Some(annot)
    }

    fn emit_text_annot(&mut self, text_obj: &doc::TextObject, page_box: [f64; 4], rotate: i32) -> Option<u32> {
        let trimmed = text_obj.text.trim();
        if trimmed.is_empty() {
            return None;
        }

        let fs = text_obj.font_size.max(6.0);
        let line_height = fs * text_shape::LINE_HEIGHT;
        let lines: Vec<&str> = text_obj.text.split('\n').collect();
        let approx_h = (lines.len() as f64 * line_height).max(text_obj.height.max(20.0));
        // The canvas never wraps, so a long line must widen the box rather
        // than be clipped by the appearance's /BBox.
        let widest = lines
            .iter()
            .map(|l| text_shape::line_width(l, fs, text_obj.bold, text_obj.italic))
            .fold(0.0, f64::max);
        let approx_w = text_obj.width.max(60.0).max(widest.ceil() + 1.0);

        let annot_w = approx_w;
        let annot_h = approx_h;
        // Accents on capitals, Bengali vowel signs and italic overhang reach
        // outside the line box; the canvas doesn't clip them, so neither may
        // the /BBox. Glyphs keep their line-box coordinates; only the
        // appearance (and /Rect with it) grows.
        let (pad_x, pad_y) = (0.15 * fs, 0.4 * fs);
        let annot_rect = canvas_rect_to_pdf(
            [
                text_obj.x - pad_x,
                text_obj.y - pad_y,
                text_obj.x + annot_w + pad_x,
                text_obj.y + annot_h + pad_y,
            ],
            page_box,
            rotate,
        );

        let (cr, cg, cb) = parse_hex_color_rgb(&text_obj.color);

        // Glyph outlines, not font text: every script renders identically in
        // every reader with nothing embedded (see `text_shape`).
        let mut form_content = Vec::new();
        let _ = writeln!(form_content, "q");
        if rotate.rem_euclid(360) != 0 {
            let disp_w = annot_w + 2.0 * pad_x;
            let disp_h = annot_h + 2.0 * pad_y;
            let ([a, b, c, d, e, f], _, _) = upright_ap_matrix(disp_w, disp_h, rotate);
            let _ = writeln!(
                form_content,
                "{} {} {} {} {} {} cm\n1 0 0 1 {} {} cm",
                fmt_coord(a), fmt_coord(b), fmt_coord(c), fmt_coord(d), fmt_coord(e), fmt_coord(f),
                fmt_coord(pad_x), fmt_coord(pad_y)
            );
        }
        let _ = writeln!(form_content, "{:.3} {:.3} {:.3} rg", cr, cg, cb);
        form_content.extend_from_slice(
            text_shape::note_paths(&text_obj.text, fs, text_obj.bold, text_obj.italic, annot_h).as_bytes(),
        );
        let _ = writeln!(form_content, "f\nQ");

        let bbox_str = if rotate.rem_euclid(360) == 0 {
            format!("{:.3} {:.3} {:.3} {:.3}", -pad_x, -pad_y, annot_w + pad_x, annot_h + pad_y)
        } else {
            let (_, bbox_w, bbox_h) = upright_ap_matrix(annot_w + 2.0 * pad_x, annot_h + 2.0 * pad_y, rotate);
            format!("0 0 {:.3} {:.3}", bbox_w, bbox_h)
        };
        let ap = self.add_stream(
            &format!("/Type /XObject /Subtype /Form /BBox [{bbox_str}] /Resources << >>"),
            &form_content,
            true,
        );

        let contents = pdf_text_string(&text_obj.text);
        // Rich text for readers that re-render FreeText from /RC.
        let weight = if text_obj.bold { "bold" } else { "normal" };
        let style = if text_obj.italic { "italic" } else { "normal" };
        let rc = pdf_text_string(&format!(
            "<?xml version=\"1.0\"?><body xmlns=\"http://www.w3.org/1999/xhtml\"><p style=\"font-size:{fs:.1}pt;\
             color:#{:02x}{:02x}{:02x};font-weight:{weight};font-style:{style}\">{}</p></body>",
            (cr * 255.0).round() as u8,
            (cg * 255.0).round() as u8,
            (cb * 255.0).round() as u8,
            xml_escape(&text_obj.text).replace('\n', "<br/>")
        ));
        let raw_sid = if text_obj.id.starts_with("txt_") {
            text_obj.id.clone()
        } else {
            format!("txt_{}", text_obj.id)
        };
        let sid = escape_pdf_string(&raw_sid);
        let font_tag = match (text_obj.bold, text_obj.italic) {
            (true, true) => "/HeBI",
            (true, false) => "/HeB",
            (false, true) => "/HeI",
            (false, false) => "/Helv",
        };
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype /FreeText /F 4 /Rect [{}] \
                 /T (Inkwell) /Contents {contents} /RC {rc} \
                 /DA ({font_tag} {:.2} Tf {:.3} {:.3} {:.3} rg) \
                 /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&annot_rect),
                fs, cr, cg, cb
            )
            .into_bytes(),
        );
        Some(annot)
    }

    /// One shape as the native annotation type a reader would use for it,
    /// with an `/AP` drawn from `ShapeObject::outline`, the same geometry the
    /// canvas draws. The native keys describe the same shape, so a reader that
    /// regenerates appearances (or lists comments) agrees with the `/AP`:
    /// rects and ellipses that aren't axis-aligned become `/Polygon`s, since
    /// `/Square` and `/Circle` can only describe page-aligned ones. A rounded
    /// rect stays a `/Square` (its corners are in the `/AP` only).
    fn emit_shape_annot(&mut self, s: &crate::shape::ShapeObject, page_box: [f64; 4], rotate: i32) -> Option<u32> {
        use crate::shape::{PathCmd, ShapeKind};
        if s.points.len() < 2 || !s.points.iter().flatten().all(|v| v.is_finite()) {
            return None;
        }
        let pt = |q: [f64; 2]| -> [f64; 2] {
            let (px, py) = canvas_to_pdf_pt(q[0], q[1], page_box, rotate);
            [px, py]
        };
        let num = |v: f64| fmt_coord(v);
        let b = s.bbox();
        // /Rect: the drawn bounds in PDF space, a little slack for joins
        let slack = s.stroke_width.max(0.0) * 0.5 + 0.5;
        let rect = canvas_rect_to_pdf([b[0] - slack, b[1] - slack, b[2] + slack, b[3] + slack], page_box, rotate);

        let width = s.stroke_width.max(0.0);
        let opacity = s.opacity.clamp(0.0, 1.0);
        let [sr, sg, sb] = s.stroke_rgb.map(|c| c.clamp(0.0, 1.0));
        let fill = if s.is_closed() { s.fill_rgb.map(|f| f.map(|c| c.clamp(0.0, 1.0))) } else { None };
        let dash: Vec<f64> = s.dash.clone().unwrap_or_default().into_iter().filter(|d| d.is_finite() && *d >= 0.0).collect();
        let dash_arr = dash.iter().map(|d| num(*d)).collect::<Vec<_>>().join(" ");

        // ---- appearance ------------------------------------------------
        let mut c = Vec::new();
        let _ = writeln!(c, "q");
        if opacity < 1.0 {
            let _ = writeln!(c, "/GS0 gs");
        }
        // Round caps and joins, except that a dashed stroke gets butt caps:
        // round caps would grow every dash by the stroke width and close the
        // gaps. `ink.js` `drawShape` does the same.
        let cap = if dash.is_empty() { 1 } else { 0 };
        let _ = writeln!(c, "{:.3} {:.3} {:.3} RG {} w {cap} J 1 j", sr, sg, sb, num(width));
        if !dash.is_empty() {
            let _ = writeln!(c, "[{dash_arr}] 0 d");
        }
        if let Some([fr, fg, fb]) = fill {
            let _ = writeln!(c, "{fr:.3} {fg:.3} {fb:.3} rg");
        }
        for cmd in s.outline() {
            match cmd {
                PathCmd::MoveTo(q) => {
                    let q = pt(q);
                    let _ = writeln!(c, "{} {} m", num(q[0]), num(q[1]));
                }
                PathCmd::LineTo(q) => {
                    let q = pt(q);
                    let _ = writeln!(c, "{} {} l", num(q[0]), num(q[1]));
                }
                PathCmd::CurveTo(a, bq, e) => {
                    let (a, bq, e) = (pt(a), pt(bq), pt(e));
                    let _ = writeln!(c, "{} {} {} {} {} {} c", num(a[0]), num(a[1]), num(bq[0]), num(bq[1]), num(e[0]), num(e[1]));
                }
                PathCmd::Close => {
                    let _ = writeln!(c, "h");
                }
            }
        }
        let _ = writeln!(c, "{}", if fill.is_some() { "B" } else { "S" });
        let heads = s.arrow_heads();
        if !heads.is_empty() {
            let _ = writeln!(c, "[] 0 d {sr:.3} {sg:.3} {sb:.3} rg");
            for h in heads {
                let [a, bq, e] = h.map(pt);
                let _ = writeln!(c, "{} {} m {} {} l {} {} l h", num(a[0]), num(a[1]), num(bq[0]), num(bq[1]), num(e[0]), num(e[1]));
            }
            let _ = writeln!(c, "f");
        }
        let _ = writeln!(c, "Q");
        let resources = if opacity < 1.0 {
            format!("/Resources << /ExtGState << /GS0 << /Type /ExtGState /CA {opacity:.3} /ca {opacity:.3} >> >> >>")
        } else {
            "/Resources << >>".to_string()
        };
        // BBox = Rect, identity Matrix: the stream is in page space.
        let ap = self.add_stream(
            &format!("/Type /XObject /Subtype /Form /BBox [{}] {resources}", fmt_rect(&rect)),
            &c,
            true,
        );

        // ---- native geometry ---------------------------------------------
        let border = if dash.is_empty() {
            format!("/BS << /Type /Border /W {} /S /S >>", num(width))
        } else {
            format!("/BS << /Type /Border /W {} /S /D /D [{dash_arr}] >>", num(width))
        };
        let colour = format!("/C [{sr:.3} {sg:.3} {sb:.3}]");
        let interior = fill.map(|[r, g, bq]| format!(" /IC [{r:.3} {g:.3} {bq:.3}]")).unwrap_or_default();
        let vertices = |pts: &[[f64; 2]]| {
            pts.iter().map(|q| { let q = pt(*q); format!("{} {}", num(q[0]), num(q[1])) }).collect::<Vec<_>>().join(" ")
        };
        let aligned = s.axis_aligned_box();
        let (subtype, geometry) = match s.kind {
            ShapeKind::Rect | ShapeKind::Ellipse if aligned.is_some() => {
                let a = aligned.unwrap_or_default();
                // /RD: inset from /Rect to the shape's own bounds
                let inner = canvas_rect_to_pdf(a, page_box, rotate);
                let rd = [inner[0] - rect[0], inner[1] - rect[1], rect[2] - inner[2], rect[3] - inner[3]]
                    .map(|v| v.max(0.0));
                let sub = if s.kind == ShapeKind::Rect { "/Square" } else { "/Circle" };
                (sub, format!("/RD [{}]{interior}", fmt_rect(&rd)))
            }
            ShapeKind::Rect | ShapeKind::Ellipse => ("/Polygon", format!("/Vertices [{}]{interior}", vertices(&s.polygon_vertices()))),
            ShapeKind::Polygon => ("/Polygon", format!("/Vertices [{}]{interior}", vertices(&s.points))),
            ShapeKind::Polyline => ("/PolyLine", format!("/Vertices [{}]", vertices(&s.points))),
            ShapeKind::Line | ShapeKind::Arrow => {
                let (a, e) = (pt(s.points[0]), pt(s.points[1]));
                let end = |on: bool| if on { "/ClosedArrow" } else { "/None" };
                let ic = if s.arrow_start || s.arrow_end { format!(" /IC [{sr:.3} {sg:.3} {sb:.3}]") } else { String::new() };
                (
                    "/Line",
                    format!(
                        "/L [{} {} {} {}] /LE [{} {}]{ic}",
                        num(a[0]), num(a[1]), num(e[0]), num(e[1]), end(s.arrow_start), end(s.arrow_end)
                    ),
                )
            }
        };
        let raw_sid = if s.id.starts_with("shp_") { s.id.clone() } else { format!("shp_{}", s.id) };
        let sid = escape_pdf_string(&raw_sid);
        let nm = escape_pdf_string(&s.id);
        // Opacity lives in the /AP's ExtGState only: a /CA here would multiply
        // it again in every reader that honours /CA (Ghostscript does).
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype {subtype} /F 4 /Rect [{}] {geometry} {colour} {border} /T (BezierNotes) /NM ({nm}) /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&rect)
            )
            .into_bytes(),
        );
        Some(annot)
    }

    /// Standard PDF Text Markup annotation (`/Highlight`, `/Underline`,
    /// `/StrikeOut`) carrying `/QuadPoints` and a vector `/AP` appearance
    /// stream so PDF viewers treat it natively as text markup.
    fn emit_text_markup_annot(
        &mut self,
        stroke: &Stroke,
        meta: &doc::TextMarkupMeta,
        page_box: [f64; 4],
        rotate: i32,
    ) -> Option<u32> {
        if !meta.rect.iter().all(|v| v.is_finite()) {
            return None;
        }
        let x0 = meta.rect[0].min(meta.rect[2]);
        let y0 = meta.rect[1].min(meta.rect[3]);
        let x1 = meta.rect[0].max(meta.rect[2]);
        let y1 = meta.rect[1].max(meta.rect[3]);
        if (x1 - x0) <= 0.1 && (y1 - y0) <= 0.1 {
            return None;
        }
        let [r, g, b] = stroke.rgb.map(|c| c.clamp(0.0, 1.0));
        let pad = if meta.kind == doc::TextMarkupKind::Highlight {
            1.0
        } else {
            stroke.brush.base_width.clamp(0.8, 4.0) * 0.5 + 1.0
        };
        let rect = canvas_rect_to_pdf([x0 - pad, y0 - pad, x1 + pad, y1 + pad], page_box, rotate);
        let tl = canvas_to_pdf_pt(x0, y0, page_box, rotate);
        let tr = canvas_to_pdf_pt(x1, y0, page_box, rotate);
        let bl = canvas_to_pdf_pt(x0, y1, page_box, rotate);
        let br = canvas_to_pdf_pt(x1, y1, page_box, rotate);

        let subtype = match meta.kind {
            doc::TextMarkupKind::Highlight => "/Highlight",
            doc::TextMarkupKind::Underline => "/Underline",
            doc::TextMarkupKind::StrikeOut => "/StrikeOut",
        };

        let mut ap_stream = Vec::new();
        let res_gs = match meta.kind {
            doc::TextMarkupKind::Highlight => {
                let gs = self.add(b"<< /Type /ExtGState /ca 0.35 /CA 0.35 /BM /Multiply >>".to_vec());
                let _ = writeln!(
                    ap_stream,
                    "q /GS0 gs {r:.3} {g:.3} {b:.3} rg {} {} m {} {} l {} {} l {} {} l h f Q",
                    fmt_coord(tl.0), fmt_coord(tl.1),
                    fmt_coord(tr.0), fmt_coord(tr.1),
                    fmt_coord(br.0), fmt_coord(br.1),
                    fmt_coord(bl.0), fmt_coord(bl.1),
                );
                format!("/ExtGState << /GS0 {gs} 0 R >>")
            }
            doc::TextMarkupKind::Underline | doc::TextMarkupKind::StrikeOut => {
                let cy = if meta.kind == doc::TextMarkupKind::Underline {
                    (y1 - 1.0).max(y0)
                } else {
                    (y0 + y1) * 0.5
                };
                let p0 = canvas_to_pdf_pt(x0, cy, page_box, rotate);
                let p1 = canvas_to_pdf_pt(x1, cy, page_box, rotate);
                let lw = stroke.brush.base_width.clamp(0.8, 4.0);
                let _ = writeln!(
                    ap_stream,
                    "q {lw:.2} w 1 J {r:.3} {g:.3} {b:.3} RG {} {} m {} {} l S Q",
                    fmt_coord(p0.0), fmt_coord(p0.1),
                    fmt_coord(p1.0), fmt_coord(p1.1),
                );
                String::new()
            }
        };

        let ap_dict = format!(
            "/Type /XObject /Subtype /Form /BBox [{}] /Resources << {res_gs} >>",
            fmt_rect(&rect),
        );
        let ap = self.add_stream(&ap_dict, &ap_stream, true);
        let sid = escape_pdf_string(&format!("mk_{}", stroke.id_hex()));
        let nm = escape_pdf_string(&format!("txtm_{}", stroke.id_hex()));

        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype {subtype} /F 4 /Rect [{}] \
                 /QuadPoints [{} {} {} {} {} {} {} {}] \
                 /C [{r:.3} {g:.3} {b:.3}] /T (BezierNotes) /NM ({nm}) \
                 /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&rect),
                fmt_coord(tl.0), fmt_coord(tl.1),
                fmt_coord(tr.0), fmt_coord(tr.1),
                fmt_coord(bl.0), fmt_coord(bl.1),
                fmt_coord(br.0), fmt_coord(br.1),
            )
            .into_bytes(),
        );
        Some(annot)
    }

    /// Whether the page object is a tile we generated from a canvas sheet.
    fn is_canvas_tile(&self, page: u32) -> bool {
        self.obj_dict(page).is_ok_and(|d| po::dict_get(&self.view, d, "/Inkw_CanvasTile").is_some())
    }

    /// Pages that belong to the document itself: everything except canvas
    /// tiles (which are regenerated from the sidecar on every save).
    pub fn real_page_count(&self) -> usize {
        self.pages.iter().filter(|p| !self.is_canvas_tile(**p)).count()
    }

    /// Plan 097: tile each canvas sheet's content into `CANVAS_TILE`-sized
    /// pages appended to the root page node, each marked
    /// `/Inkw_CanvasTile [(page id) row col]`. Only tiles with content are
    /// written. Tiles a previous save left in the base (which only a PDFium
    /// page operation can bake in) are dropped, so there are never orphans.
    fn materialise_canvases(&mut self, canvases: &[&doc::Sheet], group: usize) -> Result<()> {
        let cat = self.obj_dict(self.root_num)?;
        let pages_num = po::dict_get(&self.view, cat, "/Pages")
            .and_then(|r| po::as_ref_num(&self.view, r))
            .ok_or(Error::Malformed("catalog has no /Pages"))?;
        let (buf, pd) = self.latest_obj_dict(pages_num)?;
        let kids: Vec<u32> = po::dict_get(buf, pd, "/Kids").map(|r| refs_in_array(buf, r)).unwrap_or_default();
        let kept: Vec<u32> = kids.iter().copied().filter(|k| !self.is_canvas_tile(*k)).collect();
        let removed = kids.len() - kept.len();
        let count = po::dict_get(buf, pd, "/Count").and_then(|r| po::as_int(buf, r)).unwrap_or(kids.len() as i64);

        let (tw, th) = CANVAS_TILE;
        let mut tiles = Vec::new();
        for sheet in canvases {
            let Some(b) = canvas_bounds(sheet) else { continue };
            let (c0, c1) = ((b[0] / tw).floor() as i64, ((b[2] - 1e-6) / tw).floor() as i64);
            let (r0, r1) = ((b[1] / th).floor() as i64, ((b[3] - 1e-6) / th).floor() as i64);
            for row in r0..=r1 {
                for col in c0..=c1 {
                    let (ox, oy) = (col as f64 * tw, row as f64 * th);
                    let tile = [ox, oy, ox + tw, oy + th];
                    let hit = |bb: [f64; 4]| bb[0] < tile[2] && bb[2] > tile[0] && bb[1] < tile[3] && bb[3] > tile[1];
                    // the emitters map page (x, y) to (llx + x, ury - y); the
                    // outer bounds are wide so nothing is clamped (MediaBox clips)
                    let pbox = [-ox, -1.0e6, 1.0e6, th + oy];
                    let strokes: Vec<&Stroke> = sheet
                        .layers
                        .iter()
                        .filter(|l| l.visible)
                        .flat_map(|l| l.strokes.iter())
                        .filter(|s| s.bbox().is_some_and(hit))
                        .collect();
                    let mut annots = Vec::new();
                    for img in sheet
                        .images
                        .iter()
                        .filter(|i| !is_template_bg_image(&i.id) && hit([i.x, i.y, i.x + i.width, i.y + i.height]))
                    {
                        if let Some(a) = self.emit_image_annot(img, pbox, 0) {
                            annots.push(a);
                        }
                    }
                    for chunk in strokes.chunks(group) {
                        if let Some(a) = self.emit_group(chunk, pbox, 0) {
                            annots.push(a);
                        }
                    }
                    for s in sheet.shapes.iter().filter(|s| hit(s.bbox())) {
                        if let Some(a) = self.emit_shape_annot(s, pbox, 0) {
                            annots.push(a);
                        }
                    }
                    for t in sheet.text_objects.iter().filter(|t| !t.text.trim().is_empty() && hit(text_bounds(t))) {
                        if let Some(a) = self.emit_text_annot(t, pbox, 0) {
                            annots.push(a);
                        }
                    }
                    if annots.is_empty() {
                        continue;
                    }
                    let refs = annots.iter().map(|a| format!("{a} 0 R")).collect::<Vec<_>>().join(" ");
                    let page = self.add(
                        format!(
                            "<< /Type /Page /Parent {pages_num} 0 R /MediaBox [0 0 {} {}] /Resources << >>                              /Annots [{refs}] /Inkw_CanvasTile [<{:032x}> {row} {col}] >>",
                            fmt_coord(tw),
                            fmt_coord(th),
                            sheet.page_id
                        )
                        .into_bytes(),
                    );
                    tiles.push(page);
                }
            }
        }
        if removed == 0 && tiles.is_empty() {
            return Ok(());
        }
        let (pbuf, pd2) = self.latest_obj_dict(pages_num)?;
        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(pbuf, pd2, &["/Kids", "/Count"]));
        body.extend_from_slice(b"/Kids [");
        for n in kept.iter().chain(tiles.iter()) {
            body.extend_from_slice(format!("{n} 0 R ").as_bytes());
        }
        body.extend_from_slice(format!("] /Count {} >>", count - removed as i64 + tiles.len() as i64).as_bytes());
        self.replace(pages_num, body);
        Ok(())
    }

    /// Replace the page's `/Annots`, dropping our own from the previous
    /// generation but preserving anyone else's (Acrobat comments, form fields).
    fn rewrite_page(&mut self, page_num: u32, annots: &[u32]) -> Result<()> {
        let (pbuf, dict) = self.latest_obj_dict(page_num)?;
        let mut kept: Vec<u32> = Vec::new();
        if let Some(r) = po::dict_get(pbuf, dict, "/Annots") {
            let annot_range = if let Some(ind_num) = po::as_ref_num(pbuf, r) {
                self.index.find(&self.view, ind_num)
            } else {
                Some(r)
            };
            if let Some(ar) = annot_range {
                let abuf = if po::as_ref_num(pbuf, r).is_some() { &self.view } else { pbuf };
                for n in refs_in_array(abuf, ar) {
                    let is_ours = self
                        .obj_dict(n)
                        .ok()
                        .map(|d| po::dict_get(&self.view, d, "/Inkw_Sid").is_some())
                        .unwrap_or(false);
                    let is_replaced_foreign_ink = self.replace_imported_ink
                        && self
                            .obj_dict(n)
                            .ok()
                            .and_then(|d| po::dict_get(&self.view, d, "/Subtype"))
                            .is_some_and(|sub_r| self.view[sub_r.0..sub_r.1].trim_ascii() == b"/Ink");
                    if !is_ours && !is_replaced_foreign_ink {
                        kept.push(n);
                    }
                }
            }
        }
        let (pbuf, dict) = self.latest_obj_dict(page_num)?;
        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(pbuf, dict, &["/Annots"]));
        body.extend_from_slice(b"/Annots [");
        for n in kept.iter().chain(annots.iter()) {
            body.extend_from_slice(format!("{n} 0 R ").as_bytes());
        }
        body.extend_from_slice(b"] >>");
        self.replace(page_num, body);
        Ok(())
    }

    fn rewrite_catalog(&mut self, ef: u32, fs: u32, hash: &[u8], base_hash: &[u8]) -> Result<()> {
        let dict = self.obj_dict(self.root_num)?;

        // 1. Check if existing catalog has /Names and preserve other trees (e.g. /Dests, /JavaScript) and existing EmbeddedFiles
        let names_section = if let Some(names_range) = po::dict_get(&self.view, dict, "/Names") {
            let names_inner = if let Some(ind) = po::as_ref_num(&self.view, names_range) {
                self.obj_dict(ind).ok()
            } else {
                po::dict_inner(&self.view, names_range.0).ok()
            };
            if let Some(inner) = names_inner {
                let mut existing_pairs = Vec::new();
                if let Some(ef_range) = po::dict_get(&self.view, inner, "/EmbeddedFiles") {
                    existing_pairs = extract_embedded_files_names(&self.view, &self.index, ef_range);
                }
                existing_pairs.push(format!("(inkwell.doc) {fs} 0 R"));
                let mut nb = po::dict_without(&self.view, inner, &["/EmbeddedFiles"]);
                nb.extend_from_slice(
                    format!("/EmbeddedFiles << /Names [{}] >>\n", existing_pairs.join(" ")).as_bytes(),
                );
                format!("/Names <<\n{}>>\n", String::from_utf8_lossy(&nb))
            } else {
                format!("/Names << /EmbeddedFiles << /Names [(inkwell.doc) {fs} 0 R] >> >>\n")
            }
        } else {
            format!("/Names << /EmbeddedFiles << /Names [(inkwell.doc) {fs} 0 R] >> >>\n")
        };

        // 2. Check if existing catalog has /AF and preserve other attachments
        let af_section = if let Some(af_range) = po::dict_get(&self.view, dict, "/AF") {
            let af_inner = if let Some(ind) = po::as_ref_num(&self.view, af_range) {
                self.index.find(&self.view, ind)
            } else {
                Some(af_range)
            };
            let mut af_refs = Vec::new();
            if let Some(ar) = af_inner {
                for n in refs_in_array(&self.view, ar) {
                    // Drop earlier generations' sidecar filespecs; keeping them
                    // would pin every old sidecar in the file forever.
                    let ours = self
                        .obj_dict(n)
                        .ok()
                        .and_then(|d| po::dict_get(&self.view, d, "/UF"))
                        .is_some_and(|r| &self.view[r.0..r.1] == b"(inkwell.doc)");
                    if n != fs && !ours {
                        af_refs.push(format!("{n} 0 R"));
                    }
                }
            }
            af_refs.push(format!("{fs} 0 R"));
            format!("/AF [{}]\n", af_refs.join(" "))
        } else {
            format!("/AF [{fs} 0 R]\n")
        };

        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(
            &self.view,
            dict,
            &["/Names", "/AF", "/Inkw_Doc", "/Inkw_Ver", "/Inkw_Hash", "/Inkw_Base", "/Inkw_BaseHash"],
        ));
        body.extend_from_slice(names_section.as_bytes());
        body.extend_from_slice(af_section.as_bytes());
        body.extend_from_slice(
            format!(
                "/Inkw_Doc {ef} 0 R\n\
                 /Inkw_Ver {}\n\
                 /Inkw_Hash <{}>\n\
                 /Inkw_Base {}\n\
                 /Inkw_BaseHash <{}>\n>>",
                crate::FORMAT_VERSION,
                hex(hash),
                self.base_len,
                hex(base_hash)
            )
            .as_bytes(),
        );
        let n = self.root_num;
        self.replace(n, body);
        Ok(())
    }

    /// Serialise the appended generation. The prefix is byte-identical to the
    /// input, always.
    pub fn finish(self) -> Vec<u8> {
        let mut buf = self.view;
        buf.truncate(self.base_len); // drop materialised object-stream copies
        if !buf.ends_with(b"\n") {
            buf.push(b'\n');
        }
        let mut offsets: BTreeMap<u32, usize> = BTreeMap::new();
        for (num, body) in &self.new_objs {
            offsets.insert(*num, buf.len());
            buf.extend_from_slice(format!("{num} 0 obj\n").as_bytes());
            buf.extend_from_slice(body);
            buf.extend_from_slice(b"\nendobj\n");
        }

        let mut trailer = format!("/Root {} 0 R /Prev {}", self.root_num, self.prev_xref).into_bytes();
        if let Some(info) = &self.trailer_info {
            trailer.extend_from_slice(b" /Info ");
            trailer.extend_from_slice(info);
        }
        trailer.extend_from_slice(b" /ID ");
        trailer.extend_from_slice(&update_trailer_id(self.trailer_id.as_deref()));

        let xref_off = buf.len();
        if self.xref_stream {
            // ISO 32000-1 §7.5.8.4: an update to an xref-stream file must use
            // an xref stream; a classic table chained after one is invalid for
            // strict readers. The stream lists itself.
            let xnum = self.next_id;
            offsets.insert(xnum, xref_off);
            let wide = offsets.values().any(|o| *o > u32::MAX as usize);
            let mut index = String::new();
            let mut rows = Vec::with_capacity(offsets.len() * if wide { 11 } else { 7 });
            for (num, off) in &offsets {
                index.push_str(&format!("{num} 1 "));
                rows.push(1u8);
                if wide {
                    rows.extend_from_slice(&(*off as u64).to_be_bytes());
                } else {
                    rows.extend_from_slice(&(*off as u32).to_be_bytes());
                }
                rows.extend_from_slice(&[0, 0]);
            }
            let mut z = ZlibEncoder::new(Vec::new(), Compression::best());
            z.write_all(&rows).expect("in-memory write");
            let packed = z.finish().expect("in-memory finish");
            let w_entry = if wide { "[1 8 2]" } else { "[1 4 2]" };
            buf.extend_from_slice(
                format!(
                    "{xnum} 0 obj\n<< /Type /XRef /Size {} /W {w_entry} /Index [{}] ",
                    xnum + 1,
                    index.trim_end()
                )
                .as_bytes(),
            );
            buf.extend_from_slice(&trailer);
            buf.extend_from_slice(format!(" /Filter /FlateDecode /Length {} >>\nstream\n", packed.len()).as_bytes());
            buf.extend_from_slice(&packed);
            buf.extend_from_slice(b"\nendstream\nendobj\n");
        } else {
            buf.extend_from_slice(b"xref\n0 1\n0000000000 65535 f \n");
            // one subsection per object: valid, and avoids run-length bookkeeping
            for (num, off) in &offsets {
                buf.extend_from_slice(format!("{num} 1\n{off:010} 00000 n \n").as_bytes());
            }
            buf.extend_from_slice(format!("trailer\n<< /Size {} ", self.next_id).as_bytes());
            buf.extend_from_slice(&trailer);
            buf.extend_from_slice(b" >>\n");
        }
        buf.extend_from_slice(format!("startxref\n{xref_off}\n%%EOF\n").as_bytes());
        buf
    }
}

fn update_trailer_id(orig: Option<&[u8]>) -> Vec<u8> {
    use std::time::SystemTime;
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut h1 = [0u8; 16];
    h1[0..8].copy_from_slice(&(nanos as u64).to_le_bytes());
    h1[8..16].copy_from_slice(&((nanos >> 64) as u64 ^ 0xa5a5_5a5a_3333_cccc_u64).to_be_bytes());
    let id2 = hex(&h1);

    if let Some(id_bytes) = orig {
        // First element of the original array, whatever the spacing: the PDF
        // keeps its permanent id, we replace the changing one.
        let open = po::skip_ws(id_bytes, 0);
        if id_bytes.get(open) == Some(&b'[') {
            let start = po::skip_ws(id_bytes, open + 1);
            let end = po::skip_value(id_bytes, start);
            if end > start && end <= id_bytes.len() && id_bytes[start] != b']' {
                let mut out = b"[ ".to_vec();
                out.extend_from_slice(&id_bytes[start..end]);
                out.extend_from_slice(format!(" <{id2}> ]").as_bytes());
                return out;
            }
        }
        id_bytes.to_vec()
    } else {
        let mut h0 = [0u8; 16];
        h0[0..8].copy_from_slice(&(!nanos as u64).to_be_bytes());
        h0[8..16].copy_from_slice(&((nanos >> 64) as u64 ^ 0x5a5a_a5a5_cccc_3333_u64).to_le_bytes());
        format!("[ <{}> <{}> ]", hex(&h0), id2).into_bytes()
    }
}

// ---------------------------------------------------------------------------
// reading the sidecar back
// ---------------------------------------------------------------------------

/// The bytes the next BezierNotes generation should be appended to.
///
/// Every save records `/Inkw_Base` (the length of the bytes it was appended
/// to) and `/Inkw_BaseHash` in the catalog. When the file is still exactly
/// "that base + one BezierNotes generation", appending to the base instead of
/// the whole file replaces our previous generation rather than stacking on
/// it, so the file stays `original + current ink` across any number of
/// sessions instead of growing with each one.
///
/// Anything else (no marker, hash mismatch, or another tool's incremental
/// update after ours) returns the whole file: never discard someone else's
/// revision to save bytes.
pub fn writable_base(bytes: &[u8]) -> &[u8] {
    rebase_len(bytes).map_or(bytes, |n| &bytes[..n])
}

/// SHA-256 of the file's original bytes (`writable_base`): what base page ids
/// are derived from (`Document::assign_base_page_ids`), so every device that
/// opens the same file, saved by us or not, gives its pages the same ids.
pub fn base_fingerprint(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(writable_base(bytes)).into()
}

fn rebase_len(bytes: &[u8]) -> Option<usize> {
    ::memchr::memmem::find(bytes, b"/Inkw_Base ")?;
    let mut view = bytes.to_vec();
    let index = ObjIndex::build(&mut view).ok()?;
    let d = &view[..];
    let (bs, _) = index.find(d, index.trailer.root?)?;
    let cat = po::dict_inner(d, bs).ok()?;
    let len = usize::try_from(po::as_int(d, po::dict_get(d, cat, "/Inkw_Base")?)?).ok()?;
    let want = po::dict_get(d, cat, "/Inkw_BaseHash")
        .map(|r| String::from_utf8_lossy(&d[r.0..r.1]).trim().trim_matches(['<', '>']).to_ascii_lowercase())?;
    if len == 0 || len >= bytes.len() {
        return None;
    }
    let base = &bytes[..len];
    if hex(&Sha256::digest(base)) != want {
        return None;
    }
    // Exactly one generation after the base, and it is ours: the newest
    // section starts past the base and chains straight back to the base's
    // own newest section. A later foreign update would chain to ours instead.
    let base_xref = po::last_startxref(base).ok()?;
    (index.last_xref >= len && index.last_prev == Some(base_xref)).then_some(len)
}

/// Extract and verify the embedded editable data.
pub enum SidecarStatus {
    /// Full-fidelity data recovered.
    Ok(Document),
    /// No Inkwell data in this file (a plain PDF, or one saved by another app
    /// that dropped the embedded file). Fall back to `/InkList` reconstruction.
    Absent,
    /// Present but unusable. Never a hard failure: warn and fall back.
    Corrupt(String),
    /// Present and parsed, but the visual layer has since been changed by
    /// another application, so the two layers disagree.
    Stale(Document),
    /// Written by a newer BezierNotes than this build understands (the
    /// catalog's `/Inkw_Ver`, or the sidecar container version). The ink is
    /// intact; this build must not write to the file.
    TooNew(u32),
}

pub fn read_sidecar(bytes: &[u8]) -> Result<SidecarStatus> {
    let d = bytes;
    // Fast path for the overwhelming majority of PDFs: a clean document has no
    // Inkwell catalog key, so skip the trailer/object walk entirely. This keeps
    // first-open responsive on multi-megabyte files.
    if ::memchr::memmem::find(d, b"/Inkw_Doc").is_none() {
        return Ok(SidecarStatus::Absent);
    }
    let mut view = d.to_vec();
    let index = ObjIndex::build(&mut view)?;
    let d = &view[..];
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
    let raw = match read_stream_in(d, &index, ef) {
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

impl PdfFile {
    /// Plan 106 F1: Fallback stroke recovery from standard PDF `/Subtype /Ink`
    /// `/InkList` annotations when the BezierNotes sidecar is absent or corrupt
    /// (for instance after a third-party viewer stripped embedded files).
    /// Returns `(Document, has_foreign_ink)` where `has_foreign_ink` is `true`
    /// when any recovered annotation lacked `/Inkw_Sid`.
    pub fn recover_ink_from_annots(&self) -> (Document, bool) {
        let n_pages = self.real_page_count().max(1);
        let mut doc = Document::for_pdf(n_pages);
        let mut has_foreign_ink = false;

        for (page_idx, &page_num) in self.pages.iter().take(n_pages).enumerate() {
            let Ok(dict) = self.obj_dict(page_num) else { continue };
            let Some(r) = po::dict_get(&self.view, dict, "/Annots") else { continue };
            let annot_range = if let Some(ind_num) = po::as_ref_num(&self.view, r) {
                self.index.find(&self.view, ind_num)
            } else {
                Some(r)
            };
            let Some(ar) = annot_range else { continue };
            let pbox = self.page_box(page_num);
            let prot = self.page_rotate(page_num);

            for (annot_idx, n) in refs_in_array(&self.view, ar).into_iter().enumerate() {
                let Ok(d) = self.obj_dict(n) else { continue };
                let Some(sub_r) = po::dict_get(&self.view, d, "/Subtype") else { continue };
                if self.view[sub_r.0..sub_r.1].trim_ascii() != b"/Ink" {
                    continue;
                }
                let is_ours = po::dict_get(&self.view, d, "/Inkw_Sid").is_some();
                if !is_ours {
                    has_foreign_ink = true;
                }

                let rgb = self.parse_annot_color(d).unwrap_or([0.08, 0.09, 0.14]);
                let base_width = self.parse_annot_width(d).unwrap_or(2.4);
                let is_highlighter = self.is_annot_translucent(d);
                let kind = if is_highlighter { ToolKind::Highlighter } else { ToolKind::Pen };
                let brush = crate::ink::Brush {
                    base_width,
                    min_ratio: if is_highlighter { 1.0 } else { 0.22 },
                    gamma: 1.0,
                };

                let Some(inklist_r) = po::dict_get(&self.view, d, "/InkList") else { continue };
                let resolved_inklist = if let Some(ind) = po::as_ref_num(&self.view, inklist_r) {
                    self.index.find(&self.view, ind).unwrap_or(inklist_r)
                } else {
                    inklist_r
                };
                let paths = parse_inklist_paths(&self.view[resolved_inklist.0..resolved_inklist.1]);
                for (sub_idx, raw_pts) in paths.into_iter().enumerate() {
                    if raw_pts.is_empty() {
                        continue;
                    }
                    let mut h = 0xcbf2_9ce4_8422_2325_u128;
                    for word in [page_idx as u128, n as u128, annot_idx as u128, sub_idx as u128, 0x494e_4b4c_u128] {
                        h ^= word;
                        h = h.wrapping_mul(0x0100_0000_01b3);
                    }
                    let stroke_id = if h == 0 { 1 } else { h };
                    let mut stroke = Stroke::new(stroke_id, kind, rgb, brush);
                    for (k, [px, py]) in raw_pts.into_iter().enumerate() {
                        let (cx, cy) = pdf_to_canvas_pt(px, py, pbox, prot);
                        stroke.samples.push(crate::ink::Sample {
                            x: cx,
                            y: cy,
                            p: 0.5,
                            t: (k as f64) * 8.0,
                        });
                    }
                    doc.push_stroke(page_idx, stroke);
                }
            }
        }
        (doc, has_foreign_ink)
    }

    fn parse_annot_color(&self, dict: (usize, usize)) -> Option<[f64; 3]> {
        let r = po::dict_get(&self.view, dict, "/C")?;
        let rr = if let Some(ind) = po::as_ref_num(&self.view, r) {
            self.index.find(&self.view, ind).unwrap_or(r)
        } else {
            r
        };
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
    // Single-level `/InkList [x0 y0 x1 y1 ...]` fallback used by minimal PDF producers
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

/// Decode one stream object's data, honouring `/Filter /FlateDecode`.
pub fn read_stream(d: &[u8], num: u32) -> Result<Vec<u8>> {
    let mut view = d.to_vec();
    let index = ObjIndex::build(&mut view)?;
    read_stream_in(&view, &index, num)
}

fn read_stream_in(d: &[u8], index: &ObjIndex, num: u32) -> Result<Vec<u8>> {
    let (bs, be) = index.find(d, num).ok_or(Error::MissingObject(num))?;
    let dict = po::dict_inner(d, bs)?;
    let sk = po::find(&d[bs..be], b"stream", 0)
        .map(|p| bs + p)
        .ok_or(Error::Malformed("object is not a stream"))?;
    let mut ds = sk + 6;
    if d.get(ds) == Some(&b'\r') {
        ds += 1;
    }
    if d.get(ds) == Some(&b'\n') {
        ds += 1;
    }
    let len_raw = po::dict_get(d, dict, "/Length")
        .and_then(|r| {
            if let Some(n) = po::as_int(d, r) {
                Some(n)
            } else if let Some(ind) = po::as_ref_num(d, r) {
                let (ind_bs, ind_be) = index.find(d, ind)?;
                po::as_int(d, (ind_bs, ind_be))
            } else {
                None
            }
        })
        .ok_or(Error::Malformed("stream has no /Length"))?;
    let len = crate::xref::file_usize(len_raw, d.len())
        .ok_or(Error::Malformed("stream /Length is negative or larger than the file"))?;
    let de = ds.checked_add(len).map_or(d.len(), |e| e.min(d.len()));
    if ds > de {
        return Err(Error::Malformed("stream data starts past the end of the file"));
    }
    let raw = &d[ds..de];

    let flate = po::dict_get(d, dict, "/Filter")
        .map(|r| po::find(&d[r.0..r.1], b"FlateDecode", 0).is_some())
        .unwrap_or(false);
    if !flate {
        return Ok(raw.to_vec());
    }
    crate::xref::inflate_capped(raw, crate::xref::MAX_SIDECAR_BYTES)
}

// ---------------------------------------------------------------------------
// crash recovery
// ---------------------------------------------------------------------------

/// Truncate a torn file back to its last complete generation.
///
/// This is the entire recovery routine, and it works because incremental
/// updates only ever append: every `%%EOF` in the file marks a point at which
/// the document was fully valid on disk.
pub fn recover_truncated(data: &[u8]) -> Option<&[u8]> {
    let p = po::rfind(data, b"%%EOF")?;
    let mut j = p + 5;
    while j < data.len() && (data[j] == b'\r' || data[j] == b'\n') {
        j += 1;
    }
    Some(&data[..j])
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

pub(crate) fn fmt_coord(v: f64) -> String {
    let rounded = (v * 100.0).round() / 100.0;
    if (rounded - rounded.round()).abs() < 1e-4 {
        format!("{}", rounded.round() as i64)
    } else {
        let s = format!("{:.2}", rounded);
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn fmt_rect(b: &[f64; 4]) -> String {
    format!("{} {} {} {}", fmt_coord(b[0]), fmt_coord(b[1]), fmt_coord(b[2]), fmt_coord(b[3]))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Collect `N 0 R` object numbers appearing in an array value range.
pub(crate) fn refs_in_array(d: &[u8], range: (usize, usize)) -> Vec<u32> {
    let s = String::from_utf8_lossy(&d[range.0..range.1]);
    let toks: Vec<&str> = s
        .trim_matches(|c| c == '[' || c == ']')
        .split_whitespace()
        .collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 2 < toks.len() + 1 {
        if i + 2 < toks.len() + 1 && toks.get(i + 2) == Some(&"R") {
            if let Ok(n) = toks[i].parse::<u32>() {
                out.push(n);
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    out
}

fn extract_embedded_files_names(d: &[u8], index: &ObjIndex, ef_range: (usize, usize)) -> Vec<String> {
    let ef_inner = if let Some(ind) = po::as_ref_num(d, ef_range) {
        if let Some(obj) = index.find(d, ind) {
            po::dict_inner(d, obj.0).ok()
        } else {
            None
        }
    } else {
        po::dict_inner(d, ef_range.0).ok()
    };
    let mut pairs = Vec::new();
    if let Some(inner) = ef_inner {
        if let Some(names_arr_range) = po::dict_get(d, inner, "/Names") {
            let arr_range = if let Some(ind) = po::as_ref_num(d, names_arr_range) {
                if let Some(obj) = index.find(d, ind) {
                    obj
                } else {
                    names_arr_range
                }
            } else {
                names_arr_range
            };
            let slice = &d[arr_range.0..arr_range.1];
            let open_idx = slice.iter().position(|&b| b == b'[');
            let close_idx = slice.iter().rposition(|&b| b == b']');
            if let (Some(open), Some(close)) = (open_idx, close_idx) {
                let start = arr_range.0 + open + 1;
                let end = arr_range.0 + close;
                let mut cur = start;
                while cur < end {
                    cur = po::skip_ws(d, cur);
                    if cur >= end {
                        break;
                    }
                    let key_start = cur;
                    let key_end = po::skip_value(d, cur);
                    if key_end <= key_start || key_end > end {
                        break;
                    }
                    cur = po::skip_ws(d, key_end);
                    if cur >= end {
                        break;
                    }
                    let val_start = cur;
                    let val_end = po::skip_value(d, cur);
                    if val_end <= val_start || val_end > end {
                        break;
                    }
                    let key_bytes = &d[key_start..key_end];
                    let is_inkwell = key_bytes == b"(inkwell.doc)"
                        || key_bytes.eq_ignore_ascii_case(b"<696e6b77656c6c2e646f63>");
                    if !is_inkwell {
                        let pair_str = format!(
                            "{} {}",
                            String::from_utf8_lossy(key_bytes),
                            String::from_utf8_lossy(&d[val_start..val_end])
                        );
                        pairs.push(pair_str);
                    }
                    cur = val_end;
                }
            }
        }
    }
    pairs
}

fn parse_hex_color_rgb(hex: &str) -> (f64, f64, f64) {
    let clean = hex.trim().trim_start_matches('#');
    if clean.len() == 6 {
        let r = u8::from_str_radix(&clean[0..2], 16).unwrap_or(20);
        let g = u8::from_str_radix(&clean[2..4], 16).unwrap_or(23);
        let b = u8::from_str_radix(&clean[4..6], 16).unwrap_or(36);
        (r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0)
    } else {
        (0.08, 0.09, 0.14)
    }
}

/// A PDF text string (§7.9.2.2) that keeps every character, newlines
/// included: a literal for ASCII, UTF-16BE with BOM otherwise.
pub(crate) fn pdf_text_string(s: &str) -> String {
    if s.is_ascii() {
        let mut out = String::from("(");
        for c in s.chars() {
            match c {
                '(' | ')' | '\\' => {
                    out.push('\\');
                    out.push(c);
                }
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                _ => out.push(c),
            }
        }
        out.push(')');
        out
    } else {
        let mut hex_str = String::from("<FEFF");
        for u in s.encode_utf16() {
            let _ = std::fmt::Write::write_fmt(&mut hex_str, format_args!("{u:04X}"));
        }
        hex_str.push('>');
        hex_str
    }
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn escape_pdf_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '(' => out.push_str("\\("),
            ')' => out.push_str("\\)"),
            '\\' => out.push_str("\\\\"),
            '\r' => {},
            '\n' => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}
