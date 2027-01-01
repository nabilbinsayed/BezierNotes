//! PDF-native writer: three layers in one standard file, appended incrementally.
//!
//!   Layer 1  visual  -- variable-width ribbons as FILLED vector paths
//!   Layer 2  interop -- /Ink, /FreeText, /Square, /Circle, /Line, markup, /Stamp annotations carrying /AP
//!   Layer 3  data    -- the compressed sidecar, embedded, under private keys
//!
//! Saving uses PDF incremental update: changed objects, a new xref section, and
//! a trailer whose /Prev chains to the previous one. Append-only, so the bytes
//! already on disk are never rewritten -- which makes autosave both fast and
//! crash-safe.

mod annots;
mod images_pdf;
mod pages;
mod reconcile;
mod templates;

pub use annots::compact_oversized_opaque_png_data_url;
pub(crate) use annots::pdf_text_string;
pub use images_pdf::{
    build_pdf_from_images, build_pdf_from_images_with_options, make_image_preview_png,
    ImagePdfInput, ImagePdfPageMode,
};
pub use reconcile::{read_sidecar, ReconcileReport, SidecarStatus};
pub use templates::{parse_template_spec, ParsedTemplate};

use std::collections::{BTreeMap, HashSet};
use std::io::Write;

use flate2::{Compress, Compression, FlushCompress, Status};
use sha2::{Digest, Sha256};

use crate::doc::{self, Document};
use crate::ink::{Stroke, ToolKind};
use crate::pdfobj::{self as po, Error, Result};
use crate::text_shape;
use crate::xref::ObjIndex;

/// Number of strokes sharing one `/Ink` annotation. `1` emits one standard
/// `/Subtype /Ink` annotation per stroke so third-party PDF editors (Drawboard,
/// Acrobat, Preview) can select, move, and erase individual strokes without
/// grabbing an entire batch, while enabling exact 1-to-1 Layer 2 <-> Layer 3
/// reconciliation on reopen.
pub const DEFAULT_GROUP: usize = 1;

/// Page size infinite-canvas sheets are tiled into on save (A4 portrait).
pub const CANVAS_TILE: (f64, f64) = (595.0, 842.0);

/// Format a Unix timestamp (seconds since 1970-01-01T00:00:00Z) as an
/// ISO 32000-1 §7.9.4 PDF date string `D:YYYYMMDDHHmmSSZ`.
pub fn format_pdf_date(unix_s: u64) -> String {
    let days = (unix_s / 86_400) as i64;
    let rem = unix_s % 86_400;
    let hh = rem / 3_600;
    let mm = (rem % 3_600) / 60;
    let ss = rem % 60;
    // Howard Hinnant's civil_from_days algorithm (exact proleptic Gregorian).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("D:{year:04}{m:02}{d:02}{hh:02}{mm:02}{ss:02}Z")
}

/// Whether a standard PDF annotation `/NM` (unique name) carries BezierNotes's
/// unambiguous namespace prefix.
pub fn is_own_nm(nm: &str) -> bool {
    nm.starts_with("bn_ink_")
        || nm.starts_with("bn_shp_")
        || nm.starts_with("bn_img_")
        || nm.starts_with("bn_txt_")
        || nm.starts_with("bn_mk_")
        || nm.starts_with("bn_tpl_")
}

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
pub(crate) fn upright_ap_matrix(disp_w: f64, disp_h: f64, rotate: i32) -> ([f64; 6], f64, f64) {
    match rotate.rem_euclid(360) {
        90 => ([0.0, 1.0, -1.0, 0.0, disp_h, 0.0], disp_h, disp_w),
        180 => ([-1.0, 0.0, 0.0, -1.0, disp_w, disp_h], disp_w, disp_h),
        270 => ([0.0, -1.0, 1.0, 0.0, 0.0, disp_w], disp_h, disp_w),
        _ => ([1.0, 0.0, 0.0, 1.0, 0.0, 0.0], disp_w, disp_h),
    }
}

/// Compute the effective canvas-space size `(width, height)` of a `TextObject`,
/// shared by `text_bounds` (canvas materialisation) and `emit_text_annot` (/Rect).
pub(crate) fn text_annot_size(t: &doc::TextObject) -> (f64, f64) {
    let fs = t.font_size.max(6.0);
    let line_height = fs * text_shape::LINE_HEIGHT;
    let lines: Vec<&str> = t.text.split('\n').collect();
    let approx_h = (lines.len() as f64 * line_height).max(t.height.max(20.0));
    let widest = lines
        .iter()
        .map(|l| text_shape::line_width(l, fs, t.bold, t.italic))
        .fold(0.0_f64, f64::max);
    let approx_w = t.width.max(60.0).max(widest.ceil() + 1.0);
    (approx_w, approx_h)
}

/// Approximate bounds of a text note (page space), as the canvas draws it.
pub(crate) fn text_bounds(t: &doc::TextObject) -> [f64; 4] {
    let (w, h) = text_annot_size(t);
    [t.x, t.y, t.x + w, t.y + h]
}

pub(crate) fn is_template_bg_image(id: &str) -> bool {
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

pub(crate) fn is_imported_editable_subtype(sub: &[u8]) -> bool {
    matches!(
        sub.trim_ascii(),
        b"/Ink"
            | b"/FreeText"
            | b"/Highlight"
            | b"/Underline"
            | b"/StrikeOut"
            | b"/Square"
            | b"/Circle"
            | b"/Line"
            | b"/Polygon"
            | b"/PolyLine"
    )
}

pub struct PdfFile {
    /// The input file, followed by objects materialised from object streams
    /// (see `xref`). Only `view[..base_len]` is ever written back out.
    pub(crate) view: Vec<u8>,
    pub(crate) base_len: usize,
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
    preserve_orphan_own_annots: bool,
    pub(crate) author: Option<String>,
    pub(crate) timestamp_unix_s: Option<u64>,
    deflate: Compress,
    compress_buf: Vec<u8>,
    pub(super) content_buf: Vec<u8>,
    pub(super) template_ap_cache: std::collections::HashMap<(String, i64, i64, i32), u32>,
    pub(super) image_xobj_cache: std::collections::HashMap<Vec<u8>, u32>,
    pub(super) gs_normal_obj: Option<u32>,
    pub(super) gs_multiply_obj: Option<u32>,
    pub(super) gs_highlight_obj: Option<u32>,
    pub(super) gs_opacity_cache: std::collections::HashMap<u16, u32>,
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
            preserve_orphan_own_annots: false,
            author: None,
            timestamp_unix_s: None,
            deflate: Compress::new(Compression::new(2), true),
            compress_buf: Vec::with_capacity(8192),
            content_buf: Vec::with_capacity(8192),
            template_ap_cache: std::collections::HashMap::new(),
            image_xobj_cache: std::collections::HashMap::new(),
            gs_normal_obj: None,
            gs_multiply_obj: None,
            gs_highlight_obj: None,
            gs_opacity_cache: std::collections::HashMap::new(),
        };
        f.pages = f.collect_pages()?;
        Ok(f)
    }

    /// Replace imported foreign editable annotations on save so reconciled
    /// third-party annotations do not duplicate on re-save.
    pub fn set_replace_imported_ink(&mut self, replace: bool) {
        self.replace_imported_ink = replace;
    }

    /// Preserve pre-existing BezierNotes-authored annotations when saving onto a
    /// PDF whose sidecar was absent (e.g. merged externally), stripping their
    /// `bn_*` / `/Inkw_Sid` / `BezierNotes` tags so future opens keep them visible.
    pub fn set_preserve_orphan_own_annots(&mut self, preserve: bool) {
        self.preserve_orphan_own_annots = preserve;
    }

    /// Set the PDF `/T` (author) metadata stamped on BezierNotes annotations
    /// (empty/whitespace falls back to default). Imported third-party
    /// annotations preserve their original author via `Sheet::annot_meta`.
    pub fn set_author(&mut self, author: Option<String>) {
        self.author = author.and_then(|s| {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_string())
        });
    }

    /// Set the UTC Unix timestamp emitted as `/CreationDate` and `/M` on
    /// BezierNotes annotations (`None` omits timestamps for deterministic output).
    pub fn set_timestamp(&mut self, unix_s: Option<u64>) {
        self.timestamp_unix_s = unix_s;
    }

    /// Shared document-level `/ExtGState` for opaque normal ink strokes.
    pub(super) fn shared_gs_normal(&mut self) -> u32 {
        if let Some(id) = self.gs_normal_obj {
            return id;
        }
        let id = self.add(b"<< /Type /ExtGState /BM /Normal /ca 1 >>".to_vec());
        self.gs_normal_obj = Some(id);
        id
    }

    /// Shared document-level `/ExtGState` for multiply highlighter strokes.
    pub(super) fn shared_gs_multiply(&mut self) -> u32 {
        if let Some(id) = self.gs_multiply_obj {
            return id;
        }
        let id = self.add(b"<< /Type /ExtGState /BM /Multiply /ca 0.80 >>".to_vec());
        self.gs_multiply_obj = Some(id);
        id
    }

    /// Shared document-level `/ExtGState` for text-markup highlights.
    pub(super) fn shared_gs_highlight(&mut self) -> u32 {
        if let Some(id) = self.gs_highlight_obj {
            return id;
        }
        let id = self.add(b"<< /Type /ExtGState /ca 0.80 /CA 0.80 /BM /Multiply >>".to_vec());
        self.gs_highlight_obj = Some(id);
        id
    }

    /// Shared document-level `/ExtGState` for semi-transparent shapes.
    pub(super) fn shared_gs_opacity(&mut self, opacity: f64) -> u32 {
        let key = (opacity.clamp(0.0, 1.0) * 1000.0).round() as u16;
        if let Some(&id) = self.gs_opacity_cache.get(&key) {
            return id;
        }
        let op = key as f64 / 1000.0;
        let id = self.add(format!("<< /Type /ExtGState /CA {op:.3} /ca {op:.3} >>").into_bytes());
        self.gs_opacity_cache.insert(key, id);
        id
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
    pub(crate) fn latest_obj_dict(&self, num: u32) -> Result<(&[u8], (usize, usize))> {
        if let Some(body) = self.new_objs.get(&num) {
            let inner = po::dict_inner(body, 0)?;
            Ok((body.as_slice(), inner))
        } else {
            let inner = self.obj_dict(num)?;
            Ok((&self.view, inner))
        }
    }

    pub(crate) fn root_pages_num(&self) -> Result<u32> {
        let (buf, cat) = self.latest_obj_dict(self.root_num)?;
        po::dict_get(buf, cat, "/Pages")
            .and_then(|r| po::as_ref_num(buf, r))
            .ok_or(Error::Malformed("catalog has no /Pages"))
    }

    /// Walk `/Parent` up from `obj_num` (including `obj_num` itself if `include_self`)
    /// to find an inherited dict entry, returning its raw PDF token bytes.
    pub(crate) fn resolve_inherited_raw(&self, obj_num: u32, key: &str, include_self: bool) -> Option<Vec<u8>> {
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

    fn collect_pages(&self) -> Result<Vec<u32>> {
        let cat = self.obj_dict(self.root_num)?;
        let pages_ref = po::dict_get(&self.view, cat, "/Pages")
            .and_then(|r| po::as_ref_num(&self.view, r))
            .ok_or(Error::Malformed("catalog has no /Pages"))?;
        let mut out = Vec::new();
        let mut visited = HashSet::new();
        self.walk_pages(pages_ref, &mut out, &mut visited, 0)?;
        Ok(out)
    }

    fn walk_pages(
        &self,
        node: u32,
        out: &mut Vec<u32>,
        visited: &mut HashSet<u32>,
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

    pub(crate) fn reserve_id(&mut self) -> u32 {
        let n = self.next_id;
        self.next_id += 1;
        n
    }

    pub(crate) fn replace(&mut self, num: u32, body: Vec<u8>) {
        self.new_objs.insert(num, body);
    }

    fn compress_zlib_into(&mut self, data: &[u8]) {
        self.deflate.reset();
        self.compress_buf.clear();
        let est = data.len() / 2 + 64;
        if self.compress_buf.capacity() < est {
            self.compress_buf.reserve(est - self.compress_buf.capacity());
        }
        let mut in_pos = 0usize;
        loop {
            let before_in = self.deflate.total_in();
            let before_out = self.deflate.total_out();
            if self.compress_buf.capacity() - self.compress_buf.len() < 256 {
                self.compress_buf.reserve(data.len().saturating_sub(in_pos).max(1024));
            }
            let status = self
                .deflate
                .compress_vec(&data[in_pos..], &mut self.compress_buf, FlushCompress::Finish)
                .expect("in-memory zlib compress");
            in_pos += (self.deflate.total_in() - before_in) as usize;
            match status {
                Status::StreamEnd => break,
                Status::Ok | Status::BufError => {
                    if self.deflate.total_out() == before_out
                        && self.compress_buf.capacity() == self.compress_buf.len()
                    {
                        self.compress_buf.reserve(1024);
                    }
                }
            }
        }
    }

    fn compress_zlib(&mut self, data: &[u8]) -> Vec<u8> {
        self.compress_zlib_into(data);
        self.compress_buf.clone()
    }

    pub(crate) fn add_stream(&mut self, dict_extra: &str, data: &[u8], compress: bool) -> u32 {
        let (payload, filter): (&[u8], &str) = if compress {
            // Reusing both the `Compress` state and output scratch buffer avoids
            // per-stroke heap allocations across thousands of appearance streams.
            self.compress_zlib_into(data);
            (self.compress_buf.as_slice(), " /Filter /FlateDecode")
        } else {
            (data, "")
        };
        let mut body = Vec::with_capacity(dict_extra.len() + filter.len() + payload.len() + 48);
        let _ = write!(body, "<< {dict_extra}{filter} /Length {} >>\nstream\n", payload.len());
        body.extend_from_slice(payload);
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

        let mut nums = [0.0f64; 4];
        let mut count = 0usize;
        let mut i = 0usize;
        let len = raw.len();
        while i < len {
            while i < len && (raw[i].is_ascii_whitespace() || raw[i] == b'[' || raw[i] == b']') {
                i += 1;
            }
            if i >= len {
                break;
            }
            let start = i;
            while i < len && !raw[i].is_ascii_whitespace() && raw[i] != b'[' && raw[i] != b']' {
                i += 1;
            }
            if let Ok(tok) = std::str::from_utf8(&raw[start..i]) {
                if let Ok(v) = tok.parse::<f64>() {
                    if count == 4 {
                        return None;
                    }
                    nums[count] = v;
                    count += 1;
                }
            }
        }
        if count == 4 {
            Some(nums)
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

    // -- writing generations ----------------------------------------------

    /// Write `doc` into the file as a new incremental generation.
    pub fn write_document(&mut self, document: &Document, group: usize) -> Result<()> {
        self.write_document_inner(document, group, None, false)
    }

    /// Write a **flattened** (read-only) export: every stroke, highlighter,
    /// shape, image, template, and text note is flattened directly into each
    /// page's vector `/Contents` stream as a standard Form XObject, and the
    /// editable InkWell annotations, sidecar, and `/Inkw_*` markers are omitted.
    /// The result renders identically even in viewers that ignore `/Ink` or
    /// other annotations (such as Android Google Drive / `PdfRenderer`).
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

            let pbox = if let Some(boxes) = explicit_boxes {
                boxes.get(&pdf_page_idx).copied().or_else(|| boxes.get(&sheet_idx).copied()).unwrap_or_else(|| self.page_box(page_num))
            } else {
                self.page_box(page_num)
            };
            let prot = self.page_rotate(page_num);

            let has_markups = !sheet.stroke_markups.is_empty();
            let mut max_layer = sheet.layers.len().saturating_sub(1);
            for img in &sheet.images {
                if !is_template_bg_image(&img.id) && img.layer > max_layer {
                    max_layer = img.layer;
                }
            }
            for shape in &sheet.shapes {
                if shape.layer > max_layer {
                    max_layer = shape.layer;
                }
            }
            let num_layers = max_layer + 1;
            let layer_visible = |layer_idx: usize| -> bool {
                sheet.layers.get(layer_idx).map(|l| l.visible).unwrap_or(true)
            };

            fn build_ordered_freehand<'a>(
                layer_strokes: &'a [Stroke],
                markups: &std::collections::BTreeMap<String, doc::TextMarkupMeta>,
                has_markups: bool,
            ) -> Vec<&'a Stroke> {
                let mut ordered_freehand: Vec<&'a Stroke> = Vec::with_capacity(layer_strokes.len());
                if !has_markups {
                    for s in layer_strokes {
                        if s.kind == ToolKind::Highlighter {
                            ordered_freehand.push(s);
                        }
                    }
                    for s in layer_strokes {
                        if s.kind != ToolKind::Highlighter {
                            ordered_freehand.push(s);
                        }
                    }
                } else {
                    for s in layer_strokes {
                        if s.kind == ToolKind::Highlighter && !markups.contains_key(&s.id_hex()) {
                            ordered_freehand.push(s);
                        }
                    }
                    for s in layer_strokes {
                        if s.kind != ToolKind::Highlighter && !markups.contains_key(&s.id_hex()) {
                            ordered_freehand.push(s);
                        }
                    }
                }
                ordered_freehand
            }

            enum LayerItem<'a> {
                Image(&'a doc::ImageObject),
                Stroke(&'a Stroke),
                Shape(&'a crate::shape::ShapeObject),
            }

            let layer_has_explicit_z = |layer_idx: usize| -> bool {
                sheet.images.iter().any(|im| im.layer == layer_idx && !is_template_bg_image(&im.id) && im.z_order.is_some())
                    || sheet.shapes.iter().any(|sh| sh.layer == layer_idx && sh.z_order.is_some())
                    || (!sheet.stroke_z_orders.is_empty()
                        && sheet.layers.get(layer_idx).is_some_and(|l| l.strokes.iter().any(|s| sheet.stroke_z_orders.contains_key(&s.id_hex()))))
            };

            let collect_sorted_layer_items = |layer_idx: usize| -> Vec<LayerItem<'_>> {
                let mut entries: Vec<(i64, usize, LayerItem<'_>)> = Vec::new();
                let mut seq = 0usize;
                for img in &sheet.images {
                    if img.layer == layer_idx && !is_template_bg_image(&img.id) {
                        let z = img.z_order.unwrap_or(if img.above_ink { 200 } else { -100 });
                        entries.push((z, seq, LayerItem::Image(img)));
                        seq += 1;
                    }
                }
                if let Some(layer) = sheet.layers.get(layer_idx) {
                    for s in &layer.strokes {
                        let default_z = if s.kind == ToolKind::Highlighter { 0 } else { 100 };
                        let z = sheet.stroke_z_orders.get(&s.id_hex()).copied().unwrap_or(default_z);
                        entries.push((z, seq, LayerItem::Stroke(s)));
                        seq += 1;
                    }
                }
                for shape in &sheet.shapes {
                    if shape.layer == layer_idx {
                        let z = shape.z_order.unwrap_or(100);
                        entries.push((z, seq, LayerItem::Shape(shape)));
                        seq += 1;
                    }
                }
                entries.sort_by_key(|(z, ord, _)| (*z, *ord));
                entries.into_iter().map(|(_, _, item)| item).collect()
            };

            if flatten {
                let mut forms: Vec<(u32, [f64; 4])> = Vec::new();
                // 1. Page template backgrounds (bottom of visual stack).
                // Prefer deduplicated vector Form XObjects from `sheet.template` (Plan 113 #1);
                // fall back to legacy raster `template_bg_*` images when present.
                let mut emitted_legacy_tpl = false;
                for img in &sheet.images {
                    if is_template_bg_image(&img.id) {
                        if let Some(f) = self.emit_image_ap(img, pbox, prot) {
                            forms.push(f);
                            emitted_legacy_tpl = true;
                        }
                    }
                }
                if !emitted_legacy_tpl {
                    if let Some(ref tpl) = sheet.template {
                        if let Some(f) = self.emit_template_ap(tpl, pbox, prot) {
                            forms.push(f);
                        }
                    }
                }

                // 2-4. Layer-by-layer emission matching live compositor stack:
                //      when any object on a layer has explicit `z_order`, sort images,
                //      strokes, and shapes together by `(effective_z, natural_order)`.
                for layer_idx in 0..num_layers {
                    if !layer_visible(layer_idx) {
                        continue;
                    }
                    if layer_has_explicit_z(layer_idx) {
                        for item in collect_sorted_layer_items(layer_idx) {
                            match item {
                                LayerItem::Image(img) => {
                                    if let Some(f) = self.emit_image_ap(img, pbox, prot) {
                                        forms.push(f);
                                    }
                                }
                                LayerItem::Stroke(s) => {
                                    if let Some(meta) = sheet.stroke_markups.get(&s.id_hex()) {
                                        if let Some(f) = self.emit_text_markup_ap(s, meta, pbox, prot) {
                                            forms.push(f);
                                        }
                                    } else if let Some(f) = self.emit_group_ap(&[s], pbox, prot) {
                                        forms.push(f);
                                    }
                                }
                                LayerItem::Shape(shape) => {
                                    if let Some(f) = self.emit_shape_ap(shape, pbox, prot) {
                                        forms.push(f);
                                    }
                                }
                            }
                        }
                        continue;
                    }
                    for img in &sheet.images {
                        if img.layer == layer_idx
                            && !img.above_ink
                            && !is_template_bg_image(&img.id)
                        {
                            if let Some(f) = self.emit_image_ap(img, pbox, prot) {
                                forms.push(f);
                            }
                        }
                    }
                    if let Some(layer) = sheet.layers.get(layer_idx) {
                        let ordered_freehand = build_ordered_freehand(&layer.strokes, &sheet.stroke_markups, has_markups);
                        if has_markups {
                            for s in &layer.strokes {
                                if let Some(meta) = sheet.stroke_markups.get(&s.id_hex()) {
                                    if meta.kind == doc::TextMarkupKind::Highlight {
                                        if let Some(f) = self.emit_text_markup_ap(s, meta, pbox, prot) {
                                            forms.push(f);
                                        }
                                    }
                                }
                            }
                        }
                        for chunk in ordered_freehand.chunks(group) {
                            if let Some(f) = self.emit_group_ap(chunk, pbox, prot) {
                                forms.push(f);
                            }
                        }
                        if has_markups {
                            for s in &layer.strokes {
                                if let Some(meta) = sheet.stroke_markups.get(&s.id_hex()) {
                                    if meta.kind != doc::TextMarkupKind::Highlight {
                                        if let Some(f) = self.emit_text_markup_ap(s, meta, pbox, prot) {
                                            forms.push(f);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    for shape in &sheet.shapes {
                        if shape.layer == layer_idx {
                            if let Some(f) = self.emit_shape_ap(shape, pbox, prot) {
                                forms.push(f);
                            }
                        }
                    }
                    for img in &sheet.images {
                        if img.layer == layer_idx
                            && img.above_ink
                            && !is_template_bg_image(&img.id)
                        {
                            if let Some(f) = self.emit_image_ap(img, pbox, prot) {
                                forms.push(f);
                            }
                        }
                    }
                }
                // 5. Text objects (top layer)
                for txt in &sheet.text_objects {
                    if !txt.text.trim().is_empty() {
                        if let Some(f) = self.emit_text_ap(txt, pbox, prot) {
                            forms.push(f);
                        }
                    }
                }
                self.flatten_forms_into_page(page_num, &forms)?;
            } else {
                let mut annots = Vec::new();

                // 1. Page template backgrounds: embed deduplicated vector Form
                // XObjects from `sheet.template` directly into the page `/Contents`
                // stream (underneath page content & annotations) so third-party
                // PDF readers like Moon+ Reader / Drawboard / Acrobat can never
                // select or delete the paper background. Keep legacy raster
                // `template_bg_*` images working for older files.
                let mut emitted_legacy_tpl = false;
                for img in &sheet.images {
                    if is_template_bg_image(&img.id) {
                        let key = if img.id.starts_with("img_") { img.id.clone() } else { format!("img_{}", img.id) };
                        if let Some(a) = self.emit_image_annot(img, page_num, pbox, prot, sheet.annot_meta.get(&key)) {
                            annots.push(a);
                            emitted_legacy_tpl = true;
                        }
                    }
                }
                let bg_template = if !emitted_legacy_tpl {
                    sheet
                        .template
                        .as_deref()
                        .and_then(|tpl| self.emit_template_ap(tpl, pbox, prot))
                } else {
                    None
                };

                // 2-4. Layer-by-layer emission matching live compositor stack:
                //      when any object on a layer has explicit `z_order`, sort images,
                //      strokes, and shapes together by `(effective_z, natural_order)`.
                for layer_idx in 0..num_layers {
                    if !layer_visible(layer_idx) {
                        continue;
                    }
                    if layer_has_explicit_z(layer_idx) {
                        for item in collect_sorted_layer_items(layer_idx) {
                            match item {
                                LayerItem::Image(img) => {
                                    let key = if img.id.starts_with("img_") { img.id.clone() } else { format!("img_{}", img.id) };
                                    if let Some(a) = self.emit_image_annot(img, page_num, pbox, prot, sheet.annot_meta.get(&key)) {
                                        annots.push(a);
                                    }
                                }
                                LayerItem::Stroke(s) => {
                                    let sid = s.id_hex();
                                    if let Some(meta) = sheet.stroke_markups.get(&sid) {
                                        if let Some(a) = self.emit_text_markup_annot(s, meta, page_num, pbox, prot, sheet.annot_meta.get(&sid)) {
                                            annots.push(a);
                                        }
                                    } else if let Some(a) = self.emit_group(&[s], page_num, pbox, prot, sheet.annot_meta.get(&sid)) {
                                        annots.push(a);
                                    }
                                }
                                LayerItem::Shape(shape) => {
                                    let key = if shape.id.starts_with("shp_") { shape.id.clone() } else { format!("shp_{}", shape.id) };
                                    if let Some(a) = self.emit_shape_annot(shape, page_num, pbox, prot, sheet.annot_meta.get(&key)) {
                                        annots.push(a);
                                    }
                                }
                            }
                        }
                        continue;
                    }
                    for img in &sheet.images {
                        if img.layer == layer_idx
                            && !img.above_ink
                            && !is_template_bg_image(&img.id)
                        {
                            let key = if img.id.starts_with("img_") { img.id.clone() } else { format!("img_{}", img.id) };
                            if let Some(a) = self.emit_image_annot(img, page_num, pbox, prot, sheet.annot_meta.get(&key)) {
                                annots.push(a);
                            }
                        }
                    }
                    if let Some(layer) = sheet.layers.get(layer_idx) {
                        let ordered_freehand = build_ordered_freehand(&layer.strokes, &sheet.stroke_markups, has_markups);
                        if has_markups {
                            for s in &layer.strokes {
                                let sid = s.id_hex();
                                if let Some(meta) = sheet.stroke_markups.get(&sid) {
                                    if meta.kind == doc::TextMarkupKind::Highlight {
                                        if let Some(a) = self.emit_text_markup_annot(s, meta, page_num, pbox, prot, sheet.annot_meta.get(&sid)) {
                                            annots.push(a);
                                        }
                                    }
                                }
                            }
                        }
                        for chunk in ordered_freehand.chunks(group) {
                            let preserved = chunk.first().and_then(|s| sheet.annot_meta.get(&s.id_hex()));
                            if let Some(a) = self.emit_group(chunk, page_num, pbox, prot, preserved) {
                                annots.push(a);
                            }
                        }
                        if has_markups {
                            for s in &layer.strokes {
                                let sid = s.id_hex();
                                if let Some(meta) = sheet.stroke_markups.get(&sid) {
                                    if meta.kind != doc::TextMarkupKind::Highlight {
                                        if let Some(a) = self.emit_text_markup_annot(s, meta, page_num, pbox, prot, sheet.annot_meta.get(&sid)) {
                                            annots.push(a);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    for shape in &sheet.shapes {
                        if shape.layer == layer_idx {
                            let key = if shape.id.starts_with("shp_") { shape.id.clone() } else { format!("shp_{}", shape.id) };
                            if let Some(a) = self.emit_shape_annot(shape, page_num, pbox, prot, sheet.annot_meta.get(&key)) {
                                annots.push(a);
                            }
                        }
                    }
                    for img in &sheet.images {
                        if img.layer == layer_idx
                            && img.above_ink
                            && !is_template_bg_image(&img.id)
                        {
                            let key = if img.id.starts_with("img_") { img.id.clone() } else { format!("img_{}", img.id) };
                            if let Some(a) = self.emit_image_annot(img, page_num, pbox, prot, sheet.annot_meta.get(&key)) {
                                annots.push(a);
                            }
                        }
                    }
                }

                // 5. Text objects / annotations (top layer)
                for txt in &sheet.text_objects {
                    if !txt.text.trim().is_empty() {
                        let key = if txt.id.starts_with("txt_") { txt.id.clone() } else { format!("txt_{}", txt.id) };
                        if let Some(a) = self.emit_text_annot(txt, page_num, pbox, prot, sheet.annot_meta.get(&key)) {
                            annots.push(a);
                        }
                    }
                }
                self.rewrite_page(page_num, &annots, bg_template)?;
            }
        }

        // Infinite canvas sheets (Plan 097): tiled into ordinary pages so
        // every reader sees their ink.
        self.materialise_canvases(&canvases, group, flatten)?;

        // Form field values the user set (Plan 096), with fresh appearances.
        self.write_form_values(&document.form_values);

        if flatten {
            // Read-only export: strip any pre-existing InkWell sidecar / catalog
            // markers so re-flattening an already-saved BezierNotes PDF stays clean.
            self.strip_inkwell_catalog()?;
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

    /// Collect existing `/Annots` references on `page_num` that do NOT belong to
    /// BezierNotes (and are not replaced imported editable annotations), so
    /// third-party links, form widgets, and popups survive untouched.
    fn kept_page_annots(&mut self, page_num: u32) -> Result<Vec<u32>> {
        let (pbuf, dict) = self.latest_obj_dict(page_num)?;
        let annot_nums: Vec<u32> = if let Some(r) = po::dict_get(pbuf, dict, "/Annots") {
            let annot_range = if let Some(ind_num) = po::as_ref_num(pbuf, r) {
                self.index.find(&self.view, ind_num)
            } else {
                Some(r)
            };
            if let Some(ar) = annot_range {
                let abuf = if po::as_ref_num(pbuf, r).is_some() { &self.view } else { pbuf };
                refs_in_array(abuf, ar)
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let mut kept: Vec<u32> = Vec::new();
        for n in annot_nums {
            let mut is_ours = false;
            let mut is_replaced_foreign = false;
            let obj_start = self.index.find(&self.view, n).map(|(bs, _)| bs);
            if let Some(bs) = obj_start {
                let mut sub_range = None;
                let replace_foreign = self.replace_imported_ink;
                let _ = po::dict_visit_at(&self.view, bs, |k, vr| {
                    match k {
                        b"/Inkw_Sid" => is_ours = true,
                        b"/NM" if !is_ours => {
                            if reconcile::parse_pdf_string(&self.view[vr.0..vr.1])
                                .is_some_and(|nm| is_own_nm(&nm))
                            {
                                is_ours = true;
                            }
                        }
                        b"/T" if !is_ours => {
                            if reconcile::parse_pdf_string(&self.view[vr.0..vr.1])
                                .is_some_and(|t| t == "Inkwell" || t == "BezierNotes")
                            {
                                is_ours = true;
                            }
                        }
                        b"/Subtype" if replace_foreign => sub_range = Some(vr),
                        _ => {}
                    }
                    !(is_ours && (!replace_foreign || sub_range.is_some()))
                });
                if let Some(sr) = sub_range {
                    is_replaced_foreign = is_imported_editable_subtype(&self.view[sr.0..sr.1]);
                }
            }
            if !is_ours && !is_replaced_foreign {
                kept.push(n);
            } else if is_ours && self.preserve_orphan_own_annots && !is_replaced_foreign {
                if let Ok(d) = self.obj_dict(n) {
                    let inner = po::dict_without(&self.view, d, &["/Inkw_Sid", "/NM", "/T"]);
                    let mut body = Vec::with_capacity(inner.len() + 8);
                    body.extend_from_slice(b"<<\n");
                    body.extend_from_slice(&inner);
                    body.extend_from_slice(b">>");
                    let cloned_id = self.add(body);
                    kept.push(cloned_id);
                } else {
                    kept.push(n);
                }
            }
        }
        Ok(kept)
    }

    /// Extract existing `/Contents` stream object numbers from `page_num`
    /// (handles absent `/Contents`, single stream ref, indirect array ref, or
    /// direct array of refs).
    fn page_content_refs(&self, page_num: u32) -> Result<Vec<u32>> {
        let (pbuf, dict) = self.latest_obj_dict(page_num)?;
        let Some(r) = po::dict_get(pbuf, dict, "/Contents") else {
            return Ok(Vec::new());
        };
        if let Some(ind_num) = po::as_ref_num(pbuf, r) {
            if let Some(body) = self.new_objs.get(&ind_num) {
                let i = po::skip_ws(body, 0);
                if body.get(i) == Some(&b'[') {
                    return Ok(refs_in_array(body, (i, body.len())));
                }
                return Ok(vec![ind_num]);
            }
            if let Some((start, end)) = self.index.find(&self.view, ind_num) {
                let i = po::skip_ws(&self.view, start);
                if self.view.get(i) == Some(&b'[') {
                    return Ok(refs_in_array(&self.view, (i, end)));
                }
            }
            Ok(vec![ind_num])
        } else {
            Ok(refs_in_array(pbuf, r))
        }
    }

    /// Merge `forms` (`/InkwX{id} {id} 0 R`) into the page's `/Resources`
    /// `/XObject` dictionary, preserving every existing resource entry (even if
    /// `/Resources` was inherited from `/Parent` or stored as an indirect dict).
    fn build_merged_resources(&self, page_num: u32, forms: &[(u32, [f64; 4])]) -> Vec<u8> {
        let existing_res = self.resolve_inherited_raw(page_num, "/Resources", true);
        let mut other_entries: Vec<u8> = Vec::new();
        let mut xobj_entries: Vec<u8> = Vec::new();

        if let Some(raw) = existing_res.as_deref() {
            let resolved: Option<(&[u8], (usize, usize))> = if let Some(ind) = po::as_ref_num(raw, (0, raw.len())) {
                self.latest_obj_dict(ind).ok()
            } else {
                po::dict_inner(raw, 0).ok().map(|inner| (raw, inner))
            };
            if let Some((rbuf, rinner)) = resolved {
                other_entries = po::dict_without(rbuf, rinner, &["/XObject"]);
                if let Some(xr) = po::dict_get(rbuf, rinner, "/XObject") {
                    let xresolved: Option<(&[u8], (usize, usize))> = if let Some(xind) = po::as_ref_num(rbuf, xr) {
                        self.latest_obj_dict(xind).ok()
                    } else {
                        po::dict_inner(rbuf, xr.0).ok().map(|inner| (rbuf, inner))
                    };
                    if let Some((xbuf, xinner)) = xresolved {
                        xobj_entries = po::dict_without(xbuf, xinner, &[]);
                    }
                }
            }
        }

        for &(xobj_id, _) in forms {
            let _ = writeln!(xobj_entries, "/InkwX{xobj_id} {xobj_id} 0 R");
        }

        let mut res = b"<< ".to_vec();
        res.extend_from_slice(&other_entries);
        res.extend_from_slice(b"/XObject <<\n");
        res.extend_from_slice(&xobj_entries);
        res.extend_from_slice(b">> >>");
        res
    }

    /// Flatten zero-origin vector Form XObjects directly into `page_num`'s
    /// `/Contents` stream and `/Resources`, while stripping BezierNotes's own
    /// annotations from `/Annots` (preserving third-party links & form widgets).
    fn flatten_forms_into_page(&mut self, page_num: u32, forms: &[(u32, [f64; 4])]) -> Result<()> {
        let kept = self.kept_page_annots(page_num)?;
        if forms.is_empty() {
            let (pbuf, dict) = self.latest_obj_dict(page_num)?;
            let mut body = b"<< ".to_vec();
            body.extend_from_slice(&po::dict_without(pbuf, dict, &["/Annots"]));
            if !kept.is_empty() {
                body.extend_from_slice(b"/Annots [");
                for n in &kept {
                    let _ = write!(body, "{n} 0 R ");
                }
                body.extend_from_slice(b"] ");
            }
            body.extend_from_slice(b">>");
            self.replace(page_num, body);
            return Ok(());
        }

        let existing_contents = self.page_content_refs(page_num)?;
        let merged_resources = self.build_merged_resources(page_num, forms);

        let mut overlay = Vec::with_capacity(forms.len() * 64 + 16);
        if !existing_contents.is_empty() {
            overlay.extend_from_slice(b"Q\n");
        }
        for &(xobj_id, rect) in forms {
            let _ = writeln!(
                overlay,
                "q\n1 0 0 1 {} {} cm\n/InkwX{xobj_id} Do\nQ",
                fmt_coord(rect[0]),
                fmt_coord(rect[1]),
            );
        }
        let overlay_stream = self.add_stream("", &overlay, true);

        let mut new_contents: Vec<u32> = Vec::with_capacity(existing_contents.len() + 2);
        if !existing_contents.is_empty() {
            let prefix_stream = self.add_stream("", b"q\n", false);
            new_contents.push(prefix_stream);
            new_contents.extend(existing_contents);
        }
        new_contents.push(overlay_stream);

        let (pbuf, dict) = self.latest_obj_dict(page_num)?;
        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(pbuf, dict, &["/Annots", "/Contents", "/Resources"]));
        body.extend_from_slice(b"/Resources ");
        body.extend_from_slice(&merged_resources);
        body.push(b'\n');
        if new_contents.len() == 1 {
            let _ = writeln!(body, "/Contents {} 0 R", new_contents[0]);
        } else {
            body.extend_from_slice(b"/Contents [");
            for n in &new_contents {
                let _ = write!(body, "{n} 0 R ");
            }
            body.extend_from_slice(b"]\n");
        }
        if !kept.is_empty() {
            body.extend_from_slice(b"/Annots [");
            for n in &kept {
                let _ = write!(body, "{n} 0 R ");
            }
            body.extend_from_slice(b"]\n");
        }
        body.extend_from_slice(b">>");
        self.replace(page_num, body);
        Ok(())
    }

    /// Remove any pre-existing InkWell catalog metadata and `(inkwell.doc)`
    /// sidecar references during a flattened export while keeping unrelated
    /// catalog entries and third-party attachments intact.
    fn strip_inkwell_catalog(&mut self) -> Result<()> {
        let dict = self.obj_dict(self.root_num)?;
        let has_inkw = [
            "/Inkw_Doc",
            "/Inkw_Ver",
            "/Inkw_Hash",
            "/Inkw_Base",
            "/Inkw_BaseHash",
        ]
        .iter()
        .any(|k| po::dict_get(&self.view, dict, k).is_some());
        if !has_inkw {
            return Ok(());
        }

        let names_section: Vec<u8> = if let Some(names_range) = po::dict_get(&self.view, dict, "/Names") {
            let names_inner = if let Some(ind) = po::as_ref_num(&self.view, names_range) {
                self.obj_dict(ind).ok()
            } else {
                po::dict_inner(&self.view, names_range.0).ok()
            };
            if let Some(inner) = names_inner {
                let mut existing_pairs: Vec<Vec<u8>> = Vec::new();
                if let Some(ef_range) = po::dict_get(&self.view, inner, "/EmbeddedFiles") {
                    let mut visited = std::collections::HashSet::new();
                    extract_embedded_files_names(&self.view, &self.index, ef_range, &mut visited, &mut existing_pairs, 0);
                }
                let mut nb = po::dict_without(&self.view, inner, &["/EmbeddedFiles"]);
                if !existing_pairs.is_empty() {
                    nb.extend_from_slice(b"/EmbeddedFiles << /Names [");
                    for (idx, pair) in existing_pairs.iter().enumerate() {
                        if idx > 0 {
                            nb.push(b' ');
                        }
                        nb.extend_from_slice(pair);
                    }
                    nb.extend_from_slice(b"] >>\n");
                }
                if nb.iter().all(|b| b.is_ascii_whitespace()) {
                    Vec::new()
                } else {
                    let mut out = b"/Names <<\n".to_vec();
                    out.extend_from_slice(&nb);
                    out.extend_from_slice(b">>\n");
                    out
                }
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let af_section = if let Some(af_range) = po::dict_get(&self.view, dict, "/AF") {
            let af_inner = if let Some(ind) = po::as_ref_num(&self.view, af_range) {
                self.index.find(&self.view, ind)
            } else {
                Some(af_range)
            };
            let mut af_refs = Vec::new();
            if let Some(ar) = af_inner {
                for n in refs_in_array(&self.view, ar) {
                    let ours = self
                        .obj_dict(n)
                        .ok()
                        .and_then(|d| po::dict_get(&self.view, d, "/UF"))
                        .is_some_and(|r| &self.view[r.0..r.1] == b"(inkwell.doc)");
                    if !ours {
                        af_refs.push(format!("{n} 0 R"));
                    }
                }
            }
            if af_refs.is_empty() {
                String::new()
            } else {
                format!("/AF [{}]\n", af_refs.join(" "))
            }
        } else {
            String::new()
        };

        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(
            &self.view,
            dict,
            &["/Names", "/AF", "/Inkw_Doc", "/Inkw_Ver", "/Inkw_Hash", "/Inkw_Base", "/Inkw_BaseHash"],
        ));
        body.extend_from_slice(&names_section);
        body.extend_from_slice(af_section.as_bytes());
        body.extend_from_slice(b">>");
        let n = self.root_num;
        self.replace(n, body);
        Ok(())
    }

    /// Replace the page's `/Annots`, dropping our own from the previous
    /// generation (and replaced imported editable annotations when set) while
    /// preserving unrelated third-party objects (links, widgets, popups).
    fn rewrite_page(
        &mut self,
        page_num: u32,
        annots: &[u32],
        bg_template: Option<(u32, [f64; 4])>,
    ) -> Result<()> {
        let kept = self.kept_page_annots(page_num)?;
        if let Some((xobj_id, rect)) = bg_template {
            let existing_contents = self.page_content_refs(page_num)?;
            let merged_resources = self.build_merged_resources(page_num, &[(xobj_id, rect)]);
            let bg_cmd = format!(
                "q\n1 0 0 1 {} {} cm\n/InkwX{xobj_id} Do\nQ\n",
                fmt_coord(rect[0]),
                fmt_coord(rect[1]),
            );
            let bg_stream = self.add_stream("", bg_cmd.as_bytes(), true);
            let mut new_contents: Vec<u32> = Vec::with_capacity(existing_contents.len() + 1);
            new_contents.push(bg_stream);
            new_contents.extend(existing_contents);

            let (pbuf, dict) = self.latest_obj_dict(page_num)?;
            let mut body = b"<< ".to_vec();
            body.extend_from_slice(&po::dict_without(pbuf, dict, &["/Annots", "/Contents", "/Resources"]));
            body.extend_from_slice(b"/Resources ");
            body.extend_from_slice(&merged_resources);
            body.push(b'\n');
            if new_contents.len() == 1 {
                let _ = writeln!(body, "/Contents {} 0 R", new_contents[0]);
            } else {
                body.extend_from_slice(b"/Contents [");
                for n in &new_contents {
                    let _ = write!(body, "{n} 0 R ");
                }
                body.extend_from_slice(b"]\n");
            }
            body.extend_from_slice(b"/Annots [");
            for n in kept.iter().chain(annots.iter()) {
                let _ = write!(body, "{n} 0 R ");
            }
            body.extend_from_slice(b"] >>");
            self.replace(page_num, body);
            return Ok(());
        }
        let (pbuf, dict) = self.latest_obj_dict(page_num)?;
        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(pbuf, dict, &["/Annots"]));
        body.extend_from_slice(b"/Annots [");
        for n in kept.iter().chain(annots.iter()) {
            let _ = write!(body, "{n} 0 R ");
        }
        body.extend_from_slice(b"] >>");
        self.replace(page_num, body);
        Ok(())
    }

    fn rewrite_catalog(&mut self, ef: u32, fs: u32, hash: &[u8], base_hash: &[u8]) -> Result<()> {
        let dict = self.obj_dict(self.root_num)?;

        // 1. Check if existing catalog has /Names and preserve other trees (e.g. /Dests, /JavaScript) and existing EmbeddedFiles
        let names_section: Vec<u8> = if let Some(names_range) = po::dict_get(&self.view, dict, "/Names") {
            let names_inner = if let Some(ind) = po::as_ref_num(&self.view, names_range) {
                self.obj_dict(ind).ok()
            } else {
                po::dict_inner(&self.view, names_range.0).ok()
            };
            if let Some(inner) = names_inner {
                let mut existing_pairs: Vec<Vec<u8>> = Vec::new();
                if let Some(ef_range) = po::dict_get(&self.view, inner, "/EmbeddedFiles") {
                    let mut visited = std::collections::HashSet::new();
                    extract_embedded_files_names(&self.view, &self.index, ef_range, &mut visited, &mut existing_pairs, 0);
                }
                existing_pairs.push(format!("(inkwell.doc) {fs} 0 R").into_bytes());
                // ISO 32000-1 §7.9.6: /Names arrays must be sorted lexicographically by key.
                fn names_pair_key(pair: &[u8]) -> &[u8] {
                    let s = pair.iter().position(|&c| !c.is_ascii_whitespace()).unwrap_or(0);
                    if pair.get(s) == Some(&b'(') {
                        let mut depth = 0usize;
                        let mut esc = false;
                        for (i, &c) in pair[s..].iter().enumerate() {
                            if esc { esc = false; continue; }
                            if c == b'\\' { esc = true; continue; }
                            if c == b'(' { depth += 1; }
                            else if c == b')' {
                                depth -= 1;
                                if depth == 0 {
                                    return &pair[s + 1..s + i];
                                }
                            }
                        }
                    }
                    &pair[s..]
                }
                existing_pairs.sort_by(|a, b| names_pair_key(a).cmp(names_pair_key(b)));
                let mut nb = po::dict_without(&self.view, inner, &["/EmbeddedFiles"]);
                nb.extend_from_slice(b"/EmbeddedFiles << /Names [");
                for (idx, pair) in existing_pairs.iter().enumerate() {
                    if idx > 0 {
                        nb.push(b' ');
                    }
                    nb.extend_from_slice(pair);
                }
                nb.extend_from_slice(b"] >>\n");
                let mut out = b"/Names <<\n".to_vec();
                out.extend_from_slice(&nb);
                out.extend_from_slice(b">>\n");
                out
            } else {
                format!("/Names << /EmbeddedFiles << /Names [(inkwell.doc) {fs} 0 R] >> >>\n").into_bytes()
            }
        } else {
            format!("/Names << /EmbeddedFiles << /Names [(inkwell.doc) {fs} 0 R] >> >>\n").into_bytes()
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
        body.extend_from_slice(&names_section);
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
    pub fn finish(mut self) -> Vec<u8> {
        let est_tail: usize = self.new_objs.values().map(|b| b.len() + 48).sum::<usize>() + 256;
        let mut buf = std::mem::take(&mut self.view);
        buf.truncate(self.base_len); // drop materialised object-stream copies
        // Use reserve_exact (never reserve) so appending 50 KB to a 70 MB PDF
        // allocates 70.05 MB instead of doubling to 140 MB.
        buf.reserve_exact(est_tail + 1024);
        if !buf.ends_with(b"\n") {
            buf.push(b'\n');
        }
        let mut offsets: BTreeMap<u32, usize> = BTreeMap::new();
        for (num, body) in &self.new_objs {
            offsets.insert(*num, buf.len());
            let _ = writeln!(buf, "{num} 0 obj");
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
            let mut index = String::with_capacity(offsets.len() * 10);
            let mut rows = Vec::with_capacity(offsets.len() * if wide { 11 } else { 7 });
            for (num, off) in &offsets {
                use std::fmt::Write as _;
                let _ = write!(index, "{num} 1 ");
                rows.push(1u8);
                if wide {
                    rows.extend_from_slice(&(*off as u64).to_be_bytes());
                } else {
                    rows.extend_from_slice(&(*off as u32).to_be_bytes());
                }
                rows.extend_from_slice(&[0, 0]);
            }
            let packed = self.compress_zlib(&rows);
            let w_entry = if wide { "[1 8 2]" } else { "[1 4 2]" };
            let _ = write!(
                buf,
                "{xnum} 0 obj\n<< /Type /XRef /Size {} /W {w_entry} /Index [{}] ",
                xnum + 1,
                index.trim_end()
            );
            buf.extend_from_slice(&trailer);
            let _ = write!(buf, " /Filter /FlateDecode /Length {} >>\nstream\n", packed.len());
            buf.extend_from_slice(&packed);
            buf.extend_from_slice(b"\nendstream\nendobj\n");
        } else {
            buf.extend_from_slice(b"xref\n0 1\n0000000000 65535 f \n");
            // one subsection per object: valid, and avoids run-length bookkeeping
            for (num, off) in &offsets {
                let _ = write!(buf, "{num} 1\n{off:010} 00000 n \n");
            }
            let _ = write!(buf, "trailer\n<< /Size {} ", self.next_id);
            buf.extend_from_slice(&trailer);
            buf.extend_from_slice(b" >>\n");
        }
        let _ = write!(buf, "startxref\n{xref_off}\n%%EOF\n");
        buf.shrink_to_fit();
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

/// The bytes the next BezierNotes generation should be appended to.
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
    let base_xref = po::last_startxref(base).ok()?;
    (index.last_xref >= len && index.last_prev == Some(base_xref)).then_some(len)
}

/// Decode one stream object's data, honouring `/Filter /FlateDecode`.
pub fn read_stream(d: &[u8], num: u32) -> Result<Vec<u8>> {
    let mut view = d.to_vec();
    let index = ObjIndex::build(&mut view)?;
    read_stream_in(&view, &index, num)
}

pub(crate) fn read_stream_in(d: &[u8], index: &ObjIndex, num: u32) -> Result<Vec<u8>> {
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
// crash recovery & helpers
// ---------------------------------------------------------------------------

/// Truncate a torn file back to its last complete generation.
pub fn recover_truncated(data: &[u8]) -> Option<&[u8]> {
    let p = po::rfind(data, b"%%EOF")?;
    let mut j = p + 5;
    while j < data.len() && (data[j] == b'\r' || data[j] == b'\n') {
        j += 1;
    }
    Some(&data[..j])
}

/// Zero-allocation coordinate formatter matching `fmt_coord` byte-for-byte.
#[inline]
pub(crate) fn write_coord(out: &mut Vec<u8>, v: f64) {
    if !v.is_finite() {
        out.push(b'0');
        return;
    }
    let scaled = (v * 100.0).round();
    if scaled.abs() > 4_000_000_000_000_000.0 {
        out.extend_from_slice(fmt_coord(v).as_bytes());
        return;
    }
    let cents = scaled as i64;
    if cents == 0 {
        out.push(b'0');
        return;
    }
    if cents < 0 {
        out.push(b'-');
    }
    let abs_c = cents.unsigned_abs();
    let mut whole = abs_c / 100;
    let frac = (abs_c % 100) as u8;
    let mut digits = [0u8; 20];
    let mut pos = 20;
    if whole == 0 {
        pos -= 1;
        digits[pos] = b'0';
    } else {
        while whole > 0 {
            pos -= 1;
            digits[pos] = b'0' + (whole % 10) as u8;
            whole /= 10;
        }
    }
    out.extend_from_slice(&digits[pos..]);
    if frac != 0 {
        out.push(b'.');
        let d1 = frac / 10;
        let d2 = frac % 10;
        out.push(b'0' + d1);
        if d2 != 0 {
            out.push(b'0' + d2);
        }
    }
}

pub(crate) fn fmt_coord(v: f64) -> String {
    let mut buf = Vec::with_capacity(12);
    write_coord(&mut buf, v);
    // SAFETY: `write_coord` only emits ASCII digits, '-', and '.'.
    unsafe { String::from_utf8_unchecked(buf) }
}

pub(crate) fn fmt_rect(b: &[f64; 4]) -> String {
    format!("{} {} {} {}", fmt_coord(b[0]), fmt_coord(b[1]), fmt_coord(b[2]), fmt_coord(b[3]))
}

pub(crate) fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Collect `N G R` object numbers appearing in an array value range without
/// allocating intermediate `String` or `Vec<&str>` buffers.
pub(crate) fn refs_in_array(d: &[u8], range: (usize, usize)) -> Vec<u32> {
    let bytes = &d[range.0..range.1];
    let len = bytes.len();
    let mut out = Vec::with_capacity(len / 8);
    let mut prev2: Option<u32> = None;
    let mut prev1: Option<u32> = None;
    let mut i = 0usize;
    while i < len {
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b'[' || bytes[i] == b']') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let start = i;
        while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'[' && bytes[i] != b']' {
            i += 1;
        }
        let tok = &bytes[start..i];
        if tok == b"R" {
            if let (Some(n), Some(_gen)) = (prev2, prev1) {
                out.push(n);
                prev2 = None;
                prev1 = None;
                continue;
            }
        }
        let mut parsed: Option<u32> = Some(0);
        for &b in tok {
            if b.is_ascii_digit() {
                parsed = parsed.and_then(|acc| acc.checked_mul(10)?.checked_add((b - b'0') as u32));
            } else {
                parsed = None;
                break;
            }
        }
        prev2 = prev1;
        prev1 = parsed;
    }
    out
}

fn extract_embedded_files_names(
    d: &[u8],
    index: &ObjIndex,
    ef_range: (usize, usize),
    visited: &mut std::collections::HashSet<u32>,
    pairs: &mut Vec<Vec<u8>>,
    depth: u32,
) {
    if depth > 32 {
        return;
    }
    let ef_inner = if let Some(ind) = po::as_ref_num(d, ef_range) {
        if !visited.insert(ind) {
            return;
        }
        if let Some(obj) = index.find(d, ind) {
            po::dict_inner(d, obj.0).ok()
        } else {
            None
        }
    } else {
        po::dict_inner(d, ef_range.0).ok()
    };
    let Some(inner) = ef_inner else {
        return;
    };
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
                    || key_bytes.eq_ignore_ascii_case(b"<696e6b77656c6c2e646f63>")
                    || crate::forms::decode_string(key_bytes).as_deref() == Some("inkwell.doc");
                if !is_inkwell {
                    let mut pair = Vec::with_capacity(key_bytes.len() + 1 + (val_end - val_start));
                    pair.extend_from_slice(key_bytes);
                    pair.push(b' ');
                    pair.extend_from_slice(&d[val_start..val_end]);
                    pairs.push(pair);
                }
                cur = val_end;
            }
        }
    }
    if let Some(kids_range) = po::dict_get(d, inner, "/Kids") {
        let kids_arr = if let Some(ind) = po::as_ref_num(d, kids_range) {
            index.find(d, ind).unwrap_or(kids_range)
        } else {
            kids_range
        };
        for kid_num in refs_in_array(d, kids_arr) {
            if !visited.insert(kid_num) {
                continue;
            }
            if let Some(kid_obj) = index.find(d, kid_num) {
                extract_embedded_files_names(d, index, kid_obj, visited, pairs, depth + 1);
            }
        }
    }
}
