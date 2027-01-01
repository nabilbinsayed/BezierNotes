//! Incremental page tree editing and infinite-canvas tile generation.

use std::collections::BTreeMap;

use super::{
    fmt_coord, is_template_bg_image, refs_in_array, text_bounds, PdfFile,
    CANVAS_TILE,
};
use crate::doc;
use crate::ink::Stroke;
use crate::pdfobj::{self as po, Error, Result};
use crate::shape::ShapeObject;

const MAX_TILE_COORD: i64 = 10_000;

#[derive(Default)]
struct TileBucket<'a> {
    images: Vec<&'a doc::ImageObject>,
    strokes: Vec<&'a Stroke>,
    shapes: Vec<&'a ShapeObject>,
    texts: Vec<&'a doc::TextObject>,
}

fn for_each_tile_hit(bb: [f64; 4], tw: f64, th: f64, mut f: impl FnMut(i64, i64)) {
    if !bb.iter().all(|v| v.is_finite()) || tw <= 0.0 || th <= 0.0 {
        return;
    }
    let c0 = (bb[0] / tw).floor().clamp(-MAX_TILE_COORD as f64, MAX_TILE_COORD as f64) as i64;
    let c1 = (((bb[2] - 1e-6).max(bb[0])) / tw)
        .floor()
        .clamp(-MAX_TILE_COORD as f64, MAX_TILE_COORD as f64) as i64;
    let r0 = (bb[1] / th).floor().clamp(-MAX_TILE_COORD as f64, MAX_TILE_COORD as f64) as i64;
    let r1 = (((bb[3] - 1e-6).max(bb[1])) / th)
        .floor()
        .clamp(-MAX_TILE_COORD as f64, MAX_TILE_COORD as f64) as i64;
    for row in r0..=r1 {
        let oy = row as f64 * th;
        if !(bb[1] < oy + th && bb[3] > oy) {
            continue;
        }
        for col in c0..=c1 {
            let ox = col as f64 * tw;
            if bb[0] < ox + tw && bb[2] > ox {
                f(row, col);
            }
        }
    }
}

impl PdfFile {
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

    /// Expand page `index`'s displayed left and/or right margin incrementally by
    /// updating `/MediaBox` (and `/CropBox` if present) without rewriting the
    /// page's content stream. Returns the new displayed `(width, height)`.
    pub fn expand_page_margin(&mut self, index: usize, left_pt: f64, right_pt: f64) -> Result<(f64, f64)> {
        if !left_pt.is_finite()
            || !right_pt.is_finite()
            || left_pt < 0.0
            || right_pt < 0.0
            || (left_pt == 0.0 && right_pt == 0.0)
            || left_pt > 4000.0
            || right_pt > 4000.0
        {
            return Err(Error::Malformed("invalid margin expansion dimensions"));
        }
        let &page_num = self
            .pages
            .get(index)
            .ok_or(Error::Malformed("page index out of bounds"))?;
        let rot = self.page_rotate(page_num).rem_euclid(360);
        let apply_delta = |mut b: [f64; 4]| -> [f64; 4] {
            match rot {
                90 => {
                    b[1] -= left_pt;
                    b[3] += right_pt;
                }
                180 => {
                    b[2] += left_pt;
                    b[0] -= right_pt;
                }
                270 => {
                    b[3] += left_pt;
                    b[1] -= right_pt;
                }
                _ => {
                    b[0] -= left_pt;
                    b[2] += right_pt;
                }
            }
            b
        };

        let cur_box = self.page_box(page_num);
        let norm_rect = |b: [f64; 4]| [b[0].min(b[2]), b[1].min(b[3]), b[0].max(b[2]), b[1].max(b[3])];
        let mut media_box_opt: Option<[f64; 4]> = None;
        let mut has_crop = false;
        let mut cur_obj = page_num;
        for _ in 0..32 {
            let Ok((buf, dict)) = self.latest_obj_dict(cur_obj) else { break };
            if !has_crop && po::dict_get(buf, dict, "/CropBox").is_some() {
                has_crop = true;
            }
            if media_box_opt.is_none() {
                media_box_opt = po::dict_get(buf, dict, "/MediaBox")
                    .and_then(|r| self.resolve_rectangle_in(buf, r))
                    .map(norm_rect);
            }
            if media_box_opt.is_some() && has_crop {
                break;
            }
            let Some(parent_ref) = po::dict_get(buf, dict, "/Parent") else { break };
            let Some(parent_num) = po::as_ref_num(buf, parent_ref) else { break };
            cur_obj = parent_num;
        }
        let media_box = media_box_opt.unwrap_or(cur_box);

        let next_visible = apply_delta(cur_box);
        let next_media = if has_crop {
            [
                media_box[0].min(next_visible[0]),
                media_box[1].min(next_visible[1]),
                media_box[2].max(next_visible[2]),
                media_box[3].max(next_visible[3]),
            ]
        } else {
            apply_delta(media_box)
        };

        let fmt_box = |b: [f64; 4]| {
            format!(
                "[{} {} {} {}]",
                fmt_coord(b[0]),
                fmt_coord(b[1]),
                fmt_coord(b[2]),
                fmt_coord(b[3])
            )
        };

        let (buf, dict) = self.latest_obj_dict(page_num)?;
        let mut body = b"<< ".to_vec();
        body.extend_from_slice(&po::dict_without(buf, dict, &["/MediaBox", "/CropBox"]));
        body.extend_from_slice(format!(" /MediaBox {}", fmt_box(next_media)).as_bytes());
        if has_crop {
            body.extend_from_slice(format!(" /CropBox {}", fmt_box(next_visible)).as_bytes());
        }
        body.extend_from_slice(b" >>");
        self.replace(page_num, body);

        let raw_w = (next_visible[2] - next_visible[0]).abs();
        let raw_h = (next_visible[3] - next_visible[1]).abs();
        let (disp_w, disp_h) = if rot == 90 || rot == 270 {
            (raw_h, raw_w)
        } else {
            (raw_w, raw_h)
        };
        Ok((disp_w, disp_h))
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

    /// Whether the page object is a tile we generated from a canvas sheet.
    pub(super) fn is_canvas_tile(&self, page: u32) -> bool {
        self.obj_dict(page).is_ok_and(|d| po::dict_get(&self.view, d, "/Inkw_CanvasTile").is_some())
    }

    /// Pages that belong to the document itself: everything except canvas
    /// tiles (which are regenerated from the sidecar on every save).
    pub fn real_page_count(&self) -> usize {
        self.pages.iter().filter(|p| !self.is_canvas_tile(**p)).count()
    }

    /// Plan 097: tile each canvas sheet's content into `CANVAS_TILE`-sized
    /// pages appended to the root page node, each marked
    /// `/Inkw_CanvasTile [(page id) row col]` (or flattened directly into
    /// vector `/Contents` without editable markers when `flatten` is true).
    pub(super) fn materialise_canvases(&mut self, canvases: &[&doc::Sheet], group: usize, flatten: bool) -> Result<()> {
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
            let mut buckets: BTreeMap<(i64, i64), TileBucket<'_>> = BTreeMap::new();
            for img in sheet.images.iter().filter(|i| !is_template_bg_image(&i.id)) {
                let bb = [img.x, img.y, img.x + img.width, img.y + img.height];
                for_each_tile_hit(bb, tw, th, |row, col| {
                    buckets.entry((row, col)).or_default().images.push(img);
                });
            }
            for stroke in sheet.layers.iter().filter(|l| l.visible).flat_map(|l| l.strokes.iter()) {
                let Some(bb) = stroke.bbox() else { continue };
                for_each_tile_hit(bb, tw, th, |row, col| {
                    buckets.entry((row, col)).or_default().strokes.push(stroke);
                });
            }
            for s in &sheet.shapes {
                for_each_tile_hit(s.bbox(), tw, th, |row, col| {
                    buckets.entry((row, col)).or_default().shapes.push(s);
                });
            }
            for t in sheet.text_objects.iter().filter(|t| !t.text.trim().is_empty()) {
                for_each_tile_hit(text_bounds(t), tw, th, |row, col| {
                    buckets.entry((row, col)).or_default().texts.push(t);
                });
            }
            for ((row, col), bucket) in buckets {
                let (ox, oy) = (col as f64 * tw, row as f64 * th);
                let pbox = [-ox, -1.0e6, 1.0e6, th + oy];
                if flatten {
                    let mut forms: Vec<(u32, [f64; 4])> = Vec::new();
                    for img in bucket.images {
                        if let Some(f) = self.emit_image_ap(img, pbox, 0) {
                            forms.push(f);
                        }
                    }
                    let mut ordered_strokes: Vec<&Stroke> = Vec::with_capacity(bucket.strokes.len());
                    for &s in &bucket.strokes {
                        if s.kind == crate::ink::ToolKind::Highlighter {
                            ordered_strokes.push(s);
                        }
                    }
                    for &s in &bucket.strokes {
                        if s.kind != crate::ink::ToolKind::Highlighter {
                            ordered_strokes.push(s);
                        }
                    }
                    for chunk in ordered_strokes.chunks(group) {
                        if let Some(f) = self.emit_group_ap(chunk, pbox, 0) {
                            forms.push(f);
                        }
                    }
                    for s in bucket.shapes {
                        if let Some(f) = self.emit_shape_ap(s, pbox, 0) {
                            forms.push(f);
                        }
                    }
                    for t in bucket.texts {
                        if let Some(f) = self.emit_text_ap(t, pbox, 0) {
                            forms.push(f);
                        }
                    }
                    if forms.is_empty() {
                        continue;
                    }
                    use std::io::Write as _;
                    let mut overlay = Vec::with_capacity(forms.len() * 64);
                    let mut xobjs = String::new();
                    for &(xobj_id, rect) in &forms {
                        let _ = writeln!(
                            overlay,
                            "q\n1 0 0 1 {} {} cm\n/InkwX{xobj_id} Do\nQ",
                            fmt_coord(rect[0]),
                            fmt_coord(rect[1]),
                        );
                        use std::fmt::Write as _;
                        let _ = write!(xobjs, "/InkwX{xobj_id} {xobj_id} 0 R ");
                    }
                    let content_id = self.add_stream("", &overlay, true);
                    let page = self.add(
                        format!(
                            "<< /Type /Page /Parent {pages_num} 0 R /MediaBox [0 0 {} {}] /Resources << /XObject << {xobjs}>> >> /Contents {content_id} 0 R >>",
                            fmt_coord(tw),
                            fmt_coord(th),
                        )
                        .into_bytes(),
                    );
                    tiles.push(page);
                } else {
                    if bucket.images.is_empty()
                        && bucket.strokes.is_empty()
                        && bucket.shapes.is_empty()
                        && bucket.texts.is_empty()
                    {
                        continue;
                    }
                    let tile_page_num = self.reserve_id();
                    let mut annots = Vec::new();
                    for img in bucket.images {
                        let key = if img.id.starts_with("img_") { img.id.clone() } else { format!("img_{}", img.id) };
                        if let Some(a) = self.emit_image_annot(img, tile_page_num, pbox, 0, sheet.annot_meta.get(&key)) {
                            annots.push(a);
                        }
                    }
                    for chunk in bucket.strokes.chunks(group) {
                        let preserved = chunk.first().and_then(|s| sheet.annot_meta.get(&s.id_hex()));
                        if let Some(a) = self.emit_group(chunk, tile_page_num, pbox, 0, preserved) {
                            annots.push(a);
                        }
                    }
                    for s in bucket.shapes {
                        let key = if s.id.starts_with("shp_") { s.id.clone() } else { format!("shp_{}", s.id) };
                        if let Some(a) = self.emit_shape_annot(s, tile_page_num, pbox, 0, sheet.annot_meta.get(&key)) {
                            annots.push(a);
                        }
                    }
                    for t in bucket.texts {
                        let key = if t.id.starts_with("txt_") { t.id.clone() } else { format!("txt_{}", t.id) };
                        if let Some(a) = self.emit_text_annot(t, tile_page_num, pbox, 0, sheet.annot_meta.get(&key)) {
                            annots.push(a);
                        }
                    }
                    if annots.is_empty() {
                        continue;
                    }
                    let refs = annots.iter().map(|a| format!("{a} 0 R")).collect::<Vec<_>>().join(" ");
                    self.replace(
                        tile_page_num,
                        format!(
                            "<< /Type /Page /Parent {pages_num} 0 R /MediaBox [0 0 {} {}] /Resources << >> /Annots [{refs}] /Inkw_CanvasTile [<{:032x}> {row} {col}] >>",
                            fmt_coord(tw),
                            fmt_coord(th),
                            sheet.page_id
                        )
                        .into_bytes(),
                    );
                    tiles.push(tile_page_num);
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
}
