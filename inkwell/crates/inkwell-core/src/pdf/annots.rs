//! PDF Layer 1+2 annotation emitters (`/Ink`, `/Stamp`, `/FreeText`, parametric shapes, text markups, form fields).

use std::io::Write;

use base64::Engine;
use sha2::{Digest, Sha256};

use super::{
    canvas_rect_to_pdf, canvas_to_pdf_pt, fmt_coord, fmt_rect, format_pdf_date, upright_ap_matrix,
    write_coord, PdfFile,
};
use crate::doc;
use crate::ink::{ribbon_path, PathCmd, Stroke, ToolKind};
use crate::text_shape;

fn image_has_transparency(img: &image::DynamicImage) -> bool {
    if !img.color().has_alpha() {
        return false;
    }
    let rgba = img.to_rgba8();
    rgba.pixels().any(|p| p[3] < 255)
}

/// Compact an oversized (`> 400 KB`) opaque PNG data URL into a clean JPEG data
/// URL (max 1600 px on the longest edge, quality 88) whenever JPEG is at least
/// 2x smaller. Small PNGs, diagrams, and any image with real transparency are
/// returned completely unchanged.
pub fn compact_oversized_opaque_png_data_url(data_url: &str) -> String {
    if data_url.len() <= 400_000 || !data_url.starts_with("data:image/png;base64,") {
        return data_url.to_string();
    }
    let Some(idx) = data_url.find("base64,") else {
        return data_url.to_string();
    };
    let Ok(raw_bytes) = base64::engine::general_purpose::STANDARD.decode(data_url[idx + 7..].trim()) else {
        return data_url.to_string();
    };
    let Ok(mut reader) = image::ImageReader::new(std::io::Cursor::new(&raw_bytes)).with_guessed_format() else {
        return data_url.to_string();
    };
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let Ok(dynamic_img) = reader.decode() else {
        return data_url.to_string();
    };
    if image_has_transparency(&dynamic_img) {
        return data_url.to_string();
    }
    let resized = if dynamic_img.width().max(dynamic_img.height()) > 1600 {
        dynamic_img.resize(1600, 1600, image::imageops::FilterType::Triangle)
    } else {
        dynamic_img
    };
    let rgb = resized.to_rgb8();
    let mut jpeg_buf = Vec::new();
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_buf, 88);
    if enc.encode_image(&rgb).is_ok() && !jpeg_buf.is_empty() && jpeg_buf.len() * 2 < raw_bytes.len() {
        format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&jpeg_buf)
        )
    } else {
        data_url.to_string()
    }
}

impl PdfFile {
    /// Whether emitted `/NM` names should use BezierNotes's unambiguous `bn_*`
    /// namespace (enabled whenever a custom author `/T` is stamped or when
    /// preserving a third-party author — so `strip_own_annotations` never
    /// double-renders reconciled annotations regardless of `/T`).
    fn use_bn_nm(&self, preserved: Option<&doc::AnnotMeta>) -> bool {
        self.author.is_some()
            || preserved
                .and_then(|m| m.author.as_deref())
                .is_some_and(|a| !a.trim().is_empty())
    }

    /// Build `/T <author>` plus optional `/CreationDate` and `/M` metadata
    /// tokens for an annotation, preserving original third-party provenance
    /// when `preserved` is present.
    pub(super) fn annot_meta_fields(&self, preserved: Option<&doc::AnnotMeta>, default_author: &str) -> String {
        let author_token = if let Some(a) = preserved.and_then(|m| m.author.as_deref()).filter(|s| !s.trim().is_empty()) {
            pdf_text_string(a.trim())
        } else if let Some(ref a) = self.author {
            pdf_text_string(a)
        } else {
            format!("({default_author})")
        };
        let mut out = format!("/T {author_token}");
        if let Some(m) = preserved.and_then(|m| m.modified.as_deref()).filter(|s| !s.trim().is_empty()) {
            out.push_str(&format!(" /M ({})", escape_pdf_string(m.trim())));
        } else if let Some(ts) = self.timestamp_unix_s {
            let d = format_pdf_date(ts);
            out.push_str(&format!(" /CreationDate ({d}) /M ({d})"));
        }
        out
    }
    /// Emit a zero-origin vector Form XObject (`/BBox [0 0 w h]`, `/FormType 1`,
    /// `/Matrix [1 0 0 1 0 0]`) holding the filled ribbons for `strokes`, returning
    /// `(xobj_id, annot_rect)` in PDF user space. Shared by `/Ink` annotations and
    /// flattened `/Contents` export.
    pub(super) fn emit_group_ap(
        &mut self,
        strokes: &[&Stroke],
        page_box: [f64; 4],
        rotate: i32,
    ) -> Option<(u32, [f64; 4])> {
        let [llx, lly, urx, ury] = page_box;
        if strokes.is_empty() {
            return None;
        }
        let page_rect = [llx, lly, urx, ury];

        let mut stroke_cmds: Vec<(&Stroke, Vec<PathCmd>)> = Vec::with_capacity(strokes.len());
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        let mut est_cmds = 0usize;

        let mut grow_pt = |x: f64, y: f64| {
            let (xp, yp) = canvas_to_pdf_pt(x, y, page_box, rotate);
            min_x = min_x.min(xp);
            min_y = min_y.min(yp);
            max_x = max_x.max(xp);
            max_y = max_y.max(yp);
        };

        for &s in strokes {
            let cap_steps = ((s.brush.base_width * 0.5).ceil() as usize).clamp(5, 12);
            let cmds = ribbon_path(s, cap_steps);
            if cmds.len() < 3 {
                continue;
            }
            est_cmds += cmds.len();
            for cmd in &cmds {
                match *cmd {
                    PathCmd::MoveTo(p) | PathCmd::LineTo(p) => grow_pt(p.0, p.1),
                    PathCmd::CurveTo([c1, c2, end]) => {
                        grow_pt(c1.0, c1.1);
                        grow_pt(c2.0, c2.1);
                        grow_pt(end.0, end.1);
                    }
                    PathCmd::CloseSubpath | PathCmd::Close => {}
                }
            }
            stroke_cmds.push((s, cmds));
        }
        if stroke_cmds.is_empty() {
            return None;
        }

        let annot_rect = if min_x.is_finite() && min_y.is_finite() && max_x.is_finite() && max_y.is_finite() {
            [
                (min_x - 1.0).max(llx),
                (min_y - 1.0).max(lly),
                (max_x + 1.0).min(urx),
                (max_y + 1.0).min(ury),
            ]
        } else {
            page_rect
        };
        let rx0 = annot_rect[0];
        let ry0 = annot_rect[1];
        let bw = (annot_rect[2] - rx0).max(0.01);
        let bh = (annot_rect[3] - ry0).max(0.01);

        let mut content = std::mem::take(&mut self.content_buf);
        content.clear();
        let need_cap = est_cmds * 32 + 64;
        if content.capacity() < need_cap {
            content.reserve(need_cap - content.capacity());
        }
        let mut needs_normal = false;
        let mut needs_multiply = false;
        for (s, cmds) in stroke_cmds {
            let [r, g, b] = s.rgb;
            let gs = match s.kind {
                ToolKind::Highlighter => {
                    needs_multiply = true;
                    "/GSm"
                }
                ToolKind::Pen => {
                    needs_normal = true;
                    "/GSn"
                }
            };
            let _ = write!(content, "q\n{gs} gs\n{r:.3} {g:.3} {b:.3} rg\n");
            let pt_local = |x: f64, y: f64| -> (f64, f64) {
                let (xp, yp) = canvas_to_pdf_pt(x, y, page_box, rotate);
                (xp - rx0, yp - ry0)
            };
            let mut cur_pt: Option<(f64, f64)> = None;
            for cmd in cmds {
                match cmd {
                    PathCmd::MoveTo(p) => {
                        let (xp, yp) = pt_local(p.0, p.1);
                        write_coord(&mut content, xp);
                        content.push(b' ');
                        write_coord(&mut content, yp);
                        content.extend_from_slice(b" m\n");
                        cur_pt = Some((xp, yp));
                    }
                    PathCmd::LineTo(p) => {
                        let (xp, yp) = pt_local(p.0, p.1);
                        if let Some((px, py)) = cur_pt {
                            if (xp - px).abs() < 0.015 && (yp - py).abs() < 0.015 {
                                continue;
                            }
                        }
                        write_coord(&mut content, xp);
                        content.push(b' ');
                        write_coord(&mut content, yp);
                        content.extend_from_slice(b" l\n");
                        cur_pt = Some((xp, yp));
                    }
                    PathCmd::CurveTo([c1, c2, end]) => {
                        let (x1, y1) = pt_local(c1.0, c1.1);
                        let (x2, y2) = pt_local(c2.0, c2.1);
                        let (x3, y3) = pt_local(end.0, end.1);
                        if let Some((px, py)) = cur_pt {
                            if (x1 - px).abs() < 0.015
                                && (y1 - py).abs() < 0.015
                                && (x2 - px).abs() < 0.015
                                && (y2 - py).abs() < 0.015
                                && (x3 - px).abs() < 0.015
                                && (y3 - py).abs() < 0.015
                            {
                                continue;
                            }
                        }
                        write_coord(&mut content, x1);
                        content.push(b' ');
                        write_coord(&mut content, y1);
                        content.push(b' ');
                        write_coord(&mut content, x2);
                        content.push(b' ');
                        write_coord(&mut content, y2);
                        content.push(b' ');
                        write_coord(&mut content, x3);
                        content.push(b' ');
                        write_coord(&mut content, y3);
                        content.extend_from_slice(b" c\n");
                        cur_pt = Some((x3, y3));
                    }
                    PathCmd::CloseSubpath => {
                        content.extend_from_slice(b"h\n");
                        cur_pt = None;
                    }
                    PathCmd::Close => {
                        content.extend_from_slice(b"h f Q\n");
                        cur_pt = None;
                    }
                }
            }
        }
        if content.is_empty() {
            self.content_buf = content;
            return None;
        }

        let mut gstates = String::new();
        if needs_normal {
            let gsn = self.shared_gs_normal();
            let _ = std::fmt::Write::write_fmt(&mut gstates, format_args!("/GSn {gsn} 0 R"));
        }
        if needs_multiply {
            let gsm = self.shared_gs_multiply();
            if !gstates.is_empty() {
                gstates.push(' ');
            }
            let _ = std::fmt::Write::write_fmt(&mut gstates, format_args!("/GSm {gsm} 0 R"));
        }
        let ap = self.add_stream(
            &format!(
                "/Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 {} {}] /Matrix [1 0 0 1 0 0] /Resources << /ExtGState << {gstates} >> >>",
                fmt_coord(bw),
                fmt_coord(bh),
            ),
            &content,
            true,
        );
        self.content_buf = content;
        Some((ap, annot_rect))
    }

    /// One standard `/Subtype /Ink` annotation covering `strokes`, with an
    /// `/AP` appearance stream holding their filled ribbons.
    pub(super) fn emit_group(
        &mut self,
        strokes: &[&Stroke],
        page_num: u32,
        page_box: [f64; 4],
        rotate: i32,
        preserved: Option<&doc::AnnotMeta>,
    ) -> Option<u32> {
        let (ap, annot_rect) = self.emit_group_ap(strokes, page_box, rotate)?;
        let head = strokes[0];
        let head_hex = head.id_hex();
        let meta = self.annot_meta_fields(preserved, "Inkwell");
        let nm = if self.use_bn_nm(preserved) {
            format!("bn_ink_{head_hex}")
        } else {
            head_hex.clone()
        };
        let (bm_token, subj) = match head.kind {
            ToolKind::Highlighter => (" /BM /Multiply", "Highlighter"),
            ToolKind::Pen => ("", "Pen"),
        };

        let mut inklist = Vec::with_capacity(strokes.len() * 128);
        for s in strokes {
            let is_rect = crate::ink::is_axis_aligned_rect(&s.samples).is_some();
            let simplified_owned;
            let simplified: &[crate::ink::Sample] = if !is_rect && s.samples.len() > 3 {
                simplified_owned = crate::ink::simplify(&s.samples, 0.5);
                &simplified_owned
            } else {
                &s.samples
            };
            inklist.push(b'[');
            // Keep all vertices for rectangles and short/angular strokes so corners
            // never collapse; for long dense strokes, stride by 2 while always
            // preserving the final endpoint.
            let step = if is_rect || simplified.len() <= 8 { 1 } else { 2 };
            let mut wrote_any = false;
            let mut last_idx = 0usize;
            for (idx, sm) in simplified.iter().enumerate().step_by(step) {
                if wrote_any {
                    inklist.push(b' ');
                }
                let (x_pdf, y_pdf) = canvas_to_pdf_pt(sm.x, sm.y, page_box, rotate);
                write_coord(&mut inklist, x_pdf);
                inklist.push(b' ');
                write_coord(&mut inklist, y_pdf);
                wrote_any = true;
                last_idx = idx;
            }
            if simplified.len() > 1 && last_idx != simplified.len() - 1 {
                let sm = &simplified[simplified.len() - 1];
                let (x_pdf, y_pdf) = canvas_to_pdf_pt(sm.x, sm.y, page_box, rotate);
                inklist.push(b' ');
                write_coord(&mut inklist, x_pdf);
                inklist.push(b' ');
                write_coord(&mut inklist, y_pdf);
            } else if simplified.len() == 1 {
                let (x_pdf, y_pdf) = canvas_to_pdf_pt(simplified[0].x, simplified[0].y, page_box, rotate);
                inklist.push(b' ');
                write_coord(&mut inklist, x_pdf + 0.01);
                inklist.push(b' ');
                write_coord(&mut inklist, y_pdf);
            }
            inklist.push(b']');
        }
        let inklist_str = unsafe { std::str::from_utf8_unchecked(&inklist) };
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype /Ink /P {page_num} 0 R /F 4 /Rect [{}] \
                 /InkList [{inklist_str}] /C [{:.3} {:.3} {:.3}]{bm_token} \
                 /BS << /W {:.2} /S /S >> /Subj ({subj}) {meta} /NM ({nm}) \
                 /AP << /N {ap} 0 R >> /Inkw_Sid ({head_hex}) /Inkw_N {} >>",
                fmt_rect(&annot_rect),
                head.rgb[0],
                head.rgb[1],
                head.rgb[2],
                head.brush.base_width,
                strokes.len(),
            )
            .into_bytes(),
        );
        Some(annot)
    }

    pub(super) fn emit_image_ap(&mut self, img: &doc::ImageObject, page_box: [f64; 4], rotate: i32) -> Option<(u32, [f64; 4])> {
        if img.width <= 0.0 || img.height <= 0.0 {
            return None;
        }

        let annot_rect = canvas_rect_to_pdf([img.x, img.y, img.x + img.width, img.y + img.height], page_box, rotate);

        // Pure vector appearance path (e.g. offline typed LaTeX math equations):
        // emits crisp resolution-independent PDF vector outlines at 6400% zoom.
        if let Some(ref vap) = img.vector_ap {
            if vap.view_w.is_finite()
                && vap.view_h.is_finite()
                && vap.view_w > 0.0
                && vap.view_h > 0.0
            {
                if let Some(sanitized_cmds) = sanitize_vector_ap_cmds(&vap.cmds) {
                    let annot_w = img.width;
                    let annot_h = img.height;
                    let ([a, b, c, d, e, f], bbox_w, bbox_h) = upright_ap_matrix(annot_w, annot_h, rotate);
                    let sx = annot_w / vap.view_w;
                    let sy = annot_h / vap.view_h;
                    let r = vap.rgb[0].clamp(0.0, 1.0);
                    let g = vap.rgb[1].clamp(0.0, 1.0);
                    let bl = vap.rgb[2].clamp(0.0, 1.0);
                    let mut form_content = Vec::with_capacity(sanitized_cmds.len() + 128);
                    let _ = writeln!(form_content, "q");
                    if rotate.rem_euclid(360) != 0 {
                        let _ = writeln!(
                            form_content,
                            "{} {} {} {} {} {} cm",
                            fmt_coord(a), fmt_coord(b), fmt_coord(c), fmt_coord(d), fmt_coord(e), fmt_coord(f)
                        );
                    }
                    let _ = writeln!(form_content, "{} 0 0 {} 0 0 cm", fmt_coord(sx), fmt_coord(sy));
                    let _ = writeln!(form_content, "{:.3} {:.3} {:.3} rg", r, g, bl);
                    form_content.extend_from_slice(sanitized_cmds.as_bytes());
                    let _ = writeln!(form_content, "\nQ");
                    let ap = self.add_stream(
                        &format!(
                            "/Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 {} {}] /Matrix [1 0 0 1 0 0] /Resources << >>",
                            fmt_coord(bbox_w),
                            fmt_coord(bbox_h)
                        ),
                        &form_content,
                        true,
                    );
                    return Some((ap, annot_rect));
                }
            }
        }

        let idx = img.data_url.find("base64,")?;
        let b64 = &img.data_url[idx + 7..];
        let raw_bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim()).ok()?;

        let img_hash: Vec<u8> = Sha256::digest(&raw_bytes).to_vec();
        let img_xobject = if let Some(&cached) = self.image_xobj_cache.get(&img_hash) {
            cached
        } else {
            let mut reader = image::ImageReader::new(std::io::Cursor::new(&raw_bytes))
                .with_guessed_format()
                .ok()?;
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(16_384);
            limits.max_image_height = Some(16_384);
            limits.max_alloc = Some(128 * 1024 * 1024);
            reader.limits(limits);
            let fmt = reader.format();
            let dynamic_img = reader.decode().ok()?;
            let rgb = dynamic_img.to_rgb8();
            let (w, h) = rgb.dimensions();
            let has_trans = image_has_transparency(&dynamic_img);

            let use_dct = !has_trans
                && (fmt == Some(image::ImageFormat::Jpeg) || (u64::from(w) * u64::from(h) >= 250_000));

            let xobj = if use_dct {
                let quality = if fmt == Some(image::ImageFormat::Jpeg) { 90 } else { 88 };
                let mut jpeg_buf = Vec::new();
                let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_buf, quality);
                if enc.encode_image(&rgb).is_ok()
                    && !jpeg_buf.is_empty()
                    && (fmt == Some(image::ImageFormat::Jpeg) || jpeg_buf.len() * 2 < raw_bytes.len())
                {
                    let img_dict = format!(
                        "/Type /XObject /Subtype /Image /Width {w} /Height {h} \
                         /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode"
                    );
                    self.add_stream(&img_dict, &jpeg_buf, false)
                } else {
                    let img_dict = format!(
                        "/Type /XObject /Subtype /Image /Width {w} /Height {h} \
                         /ColorSpace /DeviceRGB /BitsPerComponent 8"
                    );
                    self.add_stream(&img_dict, &rgb.into_raw(), true)
                }
            } else {
                let rgb_bytes = rgb.into_raw();
                let smask_xobject = if has_trans {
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

                self.add_stream(&img_dict, &rgb_bytes, true)
            };
            self.image_xobj_cache.insert(img_hash, xobj);
            xobj
        };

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
                "/Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 {:.3} {:.3}] /Matrix [1 0 0 1 0 0] \
                 /Resources << /XObject << /Im {img_xobject} 0 R >> >>",
                bbox_w, bbox_h
            ),
            &form_content,
            false,
        );
        Some((ap, annot_rect))
    }

    pub(super) fn emit_image_annot(
        &mut self,
        img: &doc::ImageObject,
        page_num: u32,
        page_box: [f64; 4],
        rotate: i32,
        preserved: Option<&doc::AnnotMeta>,
    ) -> Option<u32> {
        let (ap, annot_rect) = self.emit_image_ap(img, page_box, rotate)?;

        let raw_sid = if img.id.starts_with("img_") {
            img.id.clone()
        } else {
            format!("img_{}", img.id)
        };
        let sid = escape_pdf_string(&raw_sid);
        let nm = if self.use_bn_nm(preserved) {
            escape_pdf_string(&format!("bn_{raw_sid}"))
        } else {
            sid.clone()
        };
        let meta = self.annot_meta_fields(preserved, "Inkwell");
        let subj = if img.latex.is_some() { "Math Equation" } else { "Image" };
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype /Stamp /P {page_num} 0 R /F 4 /Rect [{}] \
                 /Subj ({subj}) {meta} /NM ({nm}) /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&annot_rect)
            )
            .into_bytes(),
        );
        Some(annot)
    }

    pub(super) fn emit_text_ap(&mut self, text_obj: &doc::TextObject, page_box: [f64; 4], rotate: i32) -> Option<(u32, [f64; 4])> {
        let trimmed = text_obj.text.trim();
        if trimmed.is_empty() {
            return None;
        }

        let fs = text_obj.font_size.max(6.0);
        let (annot_w, annot_h) = super::text_annot_size(text_obj);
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
        let disp_w = annot_w + 2.0 * pad_x;
        let disp_h = annot_h + 2.0 * pad_y;

        let mut form_content = Vec::new();
        let _ = writeln!(form_content, "q");
        if rotate.rem_euclid(360) != 0 {
            let ([a, b, c, d, e, f], _, _) = upright_ap_matrix(disp_w, disp_h, rotate);
            let _ = writeln!(
                form_content,
                "{} {} {} {} {} {} cm\n1 0 0 1 {} {} cm",
                fmt_coord(a), fmt_coord(b), fmt_coord(c), fmt_coord(d), fmt_coord(e), fmt_coord(f),
                fmt_coord(pad_x), fmt_coord(pad_y)
            );
        } else {
            let _ = writeln!(form_content, "1 0 0 1 {} {} cm", fmt_coord(pad_x), fmt_coord(pad_y));
        }
        let _ = writeln!(form_content, "{:.3} {:.3} {:.3} rg", cr, cg, cb);
        form_content.extend_from_slice(
            text_shape::note_paths(&text_obj.text, fs, text_obj.bold, text_obj.italic, annot_h).as_bytes(),
        );
        let _ = writeln!(form_content, "f\nQ");

        let (_, bbox_w, bbox_h) = upright_ap_matrix(disp_w, disp_h, rotate);
        let ap = self.add_stream(
            &format!(
                "/Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 {:.3} {:.3}] /Matrix [1 0 0 1 0 0] /Resources << >>",
                bbox_w, bbox_h
            ),
            &form_content,
            true,
        );
        Some((ap, annot_rect))
    }

    pub(super) fn emit_text_annot(
        &mut self,
        text_obj: &doc::TextObject,
        page_num: u32,
        page_box: [f64; 4],
        rotate: i32,
        preserved: Option<&doc::AnnotMeta>,
    ) -> Option<u32> {
        let (ap, annot_rect) = self.emit_text_ap(text_obj, page_box, rotate)?;
        let fs = text_obj.font_size.max(6.0);
        let (cr, cg, cb) = parse_hex_color_rgb(&text_obj.color);

        let contents = pdf_text_string(&text_obj.text);
        let weight = if text_obj.bold { "bold" } else { "normal" };
        let style = if text_obj.italic { "italic" } else { "normal" };
        let hex_color = format!(
            "#{:02x}{:02x}{:02x}",
            (cr * 255.0).round() as u8,
            (cg * 255.0).round() as u8,
            (cb * 255.0).round() as u8,
        );
        let rc = pdf_text_string(&format!(
            "<?xml version=\"1.0\"?><body xmlns=\"http://www.w3.org/1999/xhtml\"><p style=\"font-size:{fs:.1}pt;\
             color:{hex_color};font-weight:{weight};font-style:{style}\">{}</p></body>",
            xml_escape(&text_obj.text).replace('\n', "<br/>")
        ));
        let ds = pdf_text_string(&format!(
            "font: Helvetica {fs:.1}pt; color:{hex_color}; font-weight:{weight}; font-style:{style}"
        ));
        let raw_sid = if text_obj.id.starts_with("txt_") {
            text_obj.id.clone()
        } else {
            format!("txt_{}", text_obj.id)
        };
        let sid = escape_pdf_string(&raw_sid);
        let nm = if self.use_bn_nm(preserved) {
            escape_pdf_string(&format!("bn_{raw_sid}"))
        } else {
            sid.clone()
        };
        let meta = self.annot_meta_fields(preserved, "Inkwell");
        let font_tag = match (text_obj.bold, text_obj.italic) {
            (true, true) => "/HeBI",
            (true, false) => "/HeB",
            (false, true) => "/HeI",
            (false, false) => "/Helv",
        };
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype /FreeText /P {page_num} 0 R /F 4 /Border [0 0 0] /Rect [{}] \
                 /Subj (Text Box) {meta} /NM ({nm}) /Contents {contents} /RC {rc} /DS {ds} \
                 /DA ({font_tag} {:.2} Tf {:.3} {:.3} {:.3} rg) \
                 /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&annot_rect),
                fs, cr, cg, cb
            )
            .into_bytes(),
        );
        Some(annot)
    }

    pub(super) fn emit_shape_ap(&mut self, s: &crate::shape::ShapeObject, page_box: [f64; 4], rotate: i32) -> Option<(u32, [f64; 4])> {
        use crate::shape::PathCmd;
        if s.points.len() < 2 || !s.points.iter().flatten().all(|v| v.is_finite()) {
            return None;
        }
        let b = s.bbox();
        let slack = s.stroke_width.max(0.0) * 0.5 + 0.5;
        let rect = canvas_rect_to_pdf([b[0] - slack, b[1] - slack, b[2] + slack, b[3] + slack], page_box, rotate);
        let rx0 = rect[0];
        let ry0 = rect[1];
        let bw = (rect[2] - rx0).max(0.01);
        let bh = (rect[3] - ry0).max(0.01);
        let pt_local = |q: [f64; 2]| -> [f64; 2] {
            let (px, py) = canvas_to_pdf_pt(q[0], q[1], page_box, rotate);
            [px - rx0, py - ry0]
        };
        let num = |v: f64| fmt_coord(v);

        let width = s.stroke_width.max(0.0);
        let opacity = s.opacity.clamp(0.0, 1.0);
        let [sr, sg, sb] = s.stroke_rgb.map(|c| c.clamp(0.0, 1.0));
        let fill = if s.is_closed() { s.fill_rgb.map(|f| f.map(|c| c.clamp(0.0, 1.0))) } else { None };
        let dash: Vec<f64> = s.dash.clone().unwrap_or_default().into_iter().filter(|d| d.is_finite() && *d >= 0.0).collect();
        let dash_arr = dash.iter().map(|d| num(*d)).collect::<Vec<_>>().join(" ");

        let mut c = Vec::new();
        let _ = writeln!(c, "q");
        if opacity < 1.0 {
            let _ = writeln!(c, "/GS0 gs");
        }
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
                    let q = pt_local(q);
                    let _ = writeln!(c, "{} {} m", num(q[0]), num(q[1]));
                }
                PathCmd::LineTo(q) => {
                    let q = pt_local(q);
                    let _ = writeln!(c, "{} {} l", num(q[0]), num(q[1]));
                }
                PathCmd::CurveTo(a, bq, e) => {
                    let (a, bq, e) = (pt_local(a), pt_local(bq), pt_local(e));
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
                let [a, bq, e] = h.map(pt_local);
                let _ = writeln!(c, "{} {} m {} {} l {} {} l h", num(a[0]), num(a[1]), num(bq[0]), num(bq[1]), num(e[0]), num(e[1]));
            }
            let _ = writeln!(c, "f");
        }
        let _ = writeln!(c, "Q");
        let resources = if opacity < 1.0 {
            let gs = self.shared_gs_opacity(opacity);
            format!("/Resources << /ExtGState << /GS0 {gs} 0 R >> >>")
        } else {
            "/Resources << >>".to_string()
        };
        let ap = self.add_stream(
            &format!(
                "/Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 {} {}] /Matrix [1 0 0 1 0 0] {resources}",
                num(bw),
                num(bh),
            ),
            &c,
            true,
        );
        Some((ap, rect))
    }

    /// One shape as a standard ISO 32000-1 vector annotation (`/Square`,
    /// `/Circle`, `/Line`, `/Polygon`, `/PolyLine`) carrying `/AP`.
    pub(super) fn emit_shape_annot(
        &mut self,
        s: &crate::shape::ShapeObject,
        page_num: u32,
        page_box: [f64; 4],
        rotate: i32,
        preserved: Option<&doc::AnnotMeta>,
    ) -> Option<u32> {
        use crate::shape::ShapeKind;
        let (ap, rect) = self.emit_shape_ap(s, page_box, rotate)?;
        let raw_sid = if s.id.starts_with("shp_") { s.id.clone() } else { format!("shp_{}", s.id) };
        let sid = escape_pdf_string(&raw_sid);
        let meta = self.annot_meta_fields(preserved, "BezierNotes");
        let subj = match s.kind {
            ShapeKind::Rect => "Rectangle",
            ShapeKind::Ellipse => "Ellipse",
            ShapeKind::Line => "Line",
            ShapeKind::Arrow => "Arrow",
            ShapeKind::Polygon => "Polygon",
            ShapeKind::Polyline => "PolyLine",
        };

        let pt = |q: [f64; 2]| -> [f64; 2] {
            let (px, py) = canvas_to_pdf_pt(q[0], q[1], page_box, rotate);
            [px, py]
        };
        let num = |v: f64| fmt_coord(v);
        let width = s.stroke_width.max(0.0);
        let [sr, sg, sb] = s.stroke_rgb.map(|c| c.clamp(0.0, 1.0));
        let fill = if s.is_closed() { s.fill_rgb.map(|f| f.map(|c| c.clamp(0.0, 1.0))) } else { None };
        let dash: Vec<f64> = s.dash.clone().unwrap_or_default().into_iter().filter(|d| d.is_finite() && *d >= 0.0).collect();
        let dash_arr = dash.iter().map(|d| num(*d)).collect::<Vec<_>>().join(" ");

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
        let nm = if self.use_bn_nm(preserved) {
            escape_pdf_string(&format!("bn_{raw_sid}"))
        } else {
            escape_pdf_string(&s.id)
        };
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype {subtype} /P {page_num} 0 R /F 4 /Rect [{}] {geometry} {colour} {border} /Subj ({subj}) {meta} /NM ({nm}) /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&rect)
            )
            .into_bytes(),
        );
        Some(annot)
    }

    pub(super) fn emit_text_markup_ap(
        &mut self,
        stroke: &Stroke,
        meta: &doc::TextMarkupMeta,
        page_box: [f64; 4],
        rotate: i32,
    ) -> Option<(u32, [f64; 4])> {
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
        let h_canvas = (y1 - y0).max(1.0);
        let bow = (h_canvas * 0.24).min(((x1 - x0) * 0.12).max(2.0));
        let (pad_x, pad_y) = if meta.kind == doc::TextMarkupKind::Highlight {
            (bow + 1.0, 1.0)
        } else {
            let p = stroke.brush.base_width.clamp(0.8, 4.0) * 0.5 + 1.0;
            (p, p)
        };
        let rect = canvas_rect_to_pdf([x0 - pad_x, y0 - pad_y, x1 + pad_x, y1 + pad_y], page_box, rotate);
        let rx0 = rect[0];
        let ry0 = rect[1];
        let bw = (rect[2] - rx0).max(0.01);
        let bh = (rect[3] - ry0).max(0.01);
        let tl = canvas_to_pdf_pt(x0, y0, page_box, rotate);
        let tr = canvas_to_pdf_pt(x1, y0, page_box, rotate);
        let bl = canvas_to_pdf_pt(x0, y1, page_box, rotate);
        let br = canvas_to_pdf_pt(x1, y1, page_box, rotate);

        let mut ap_stream = Vec::new();
        let res_gs = match meta.kind {
            doc::TextMarkupKind::Highlight => {
                // Vivid Okular/Poppler-style highlight: `/BM /Multiply` lets
                // black PDF text stay 100% crisp on top while gently bowed
                // left/right cubic endcaps hug the glyph line cleanly.
                let gs = self.shared_gs_highlight();
                let rc1 = canvas_to_pdf_pt(x1 + bow, y0 + h_canvas * 0.25, page_box, rotate);
                let rc2 = canvas_to_pdf_pt(x1 + bow, y1 - h_canvas * 0.25, page_box, rotate);
                let lc1 = canvas_to_pdf_pt(x0 - bow, y1 - h_canvas * 0.25, page_box, rotate);
                let lc2 = canvas_to_pdf_pt(x0 - bow, y0 + h_canvas * 0.25, page_box, rotate);
                let _ = writeln!(
                    ap_stream,
                    "q /GS0 gs {r:.3} {g:.3} {b:.3} rg {} {} m {} {} l {} {} {} {} {} {} c {} {} l {} {} {} {} {} {} c h f Q",
                    fmt_coord(tl.0 - rx0), fmt_coord(tl.1 - ry0),
                    fmt_coord(tr.0 - rx0), fmt_coord(tr.1 - ry0),
                    fmt_coord(rc1.0 - rx0), fmt_coord(rc1.1 - ry0),
                    fmt_coord(rc2.0 - rx0), fmt_coord(rc2.1 - ry0),
                    fmt_coord(br.0 - rx0), fmt_coord(br.1 - ry0),
                    fmt_coord(bl.0 - rx0), fmt_coord(bl.1 - ry0),
                    fmt_coord(lc1.0 - rx0), fmt_coord(lc1.1 - ry0),
                    fmt_coord(lc2.0 - rx0), fmt_coord(lc2.1 - ry0),
                    fmt_coord(tl.0 - rx0), fmt_coord(tl.1 - ry0),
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
                    fmt_coord(p0.0 - rx0), fmt_coord(p0.1 - ry0),
                    fmt_coord(p1.0 - rx0), fmt_coord(p1.1 - ry0),
                );
                String::new()
            }
        };

        let ap_dict = format!(
            "/Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 {} {}] /Matrix [1 0 0 1 0 0] /Resources << {res_gs} >>",
            fmt_coord(bw),
            fmt_coord(bh),
        );
        let ap = self.add_stream(&ap_dict, &ap_stream, true);
        Some((ap, rect))
    }

    /// Standard PDF Text Markup annotation (`/Highlight`, `/Underline`, `/StrikeOut`).
    pub(super) fn emit_text_markup_annot(
        &mut self,
        stroke: &Stroke,
        meta: &doc::TextMarkupMeta,
        page_num: u32,
        page_box: [f64; 4],
        rotate: i32,
        preserved: Option<&doc::AnnotMeta>,
    ) -> Option<u32> {
        let (ap, rect) = self.emit_text_markup_ap(stroke, meta, page_box, rotate)?;
        let sid = escape_pdf_string(&format!("mk_{}", stroke.id_hex()));
        let nm = if self.use_bn_nm(preserved) {
            escape_pdf_string(&format!("bn_mk_{}", stroke.id_hex()))
        } else {
            escape_pdf_string(&format!("txtm_{}", stroke.id_hex()))
        };
        let annot_meta = self.annot_meta_fields(preserved, "BezierNotes");
        let (subtype, subj) = match meta.kind {
            doc::TextMarkupKind::Highlight => ("/Highlight", "Highlight"),
            doc::TextMarkupKind::Underline => ("/Underline", "Underline"),
            doc::TextMarkupKind::StrikeOut => ("/StrikeOut", "StrikeOut"),
        };

        let x0 = meta.rect[0].min(meta.rect[2]);
        let y0 = meta.rect[1].min(meta.rect[3]);
        let x1 = meta.rect[0].max(meta.rect[2]);
        let y1 = meta.rect[1].max(meta.rect[3]);
        let [r, g, b] = stroke.rgb.map(|c| c.clamp(0.0, 1.0));
        let tl = canvas_to_pdf_pt(x0, y0, page_box, rotate);
        let tr = canvas_to_pdf_pt(x1, y0, page_box, rotate);
        let bl = canvas_to_pdf_pt(x0, y1, page_box, rotate);
        let br = canvas_to_pdf_pt(x1, y1, page_box, rotate);

        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype {subtype} /P {page_num} 0 R /F 4 /Rect [{}] \
                 /QuadPoints [{} {} {} {} {} {} {} {}] \
                 /C [{r:.3} {g:.3} {b:.3}] /Subj ({subj}) {annot_meta} /NM ({nm}) \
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
}

fn parse_hex_color_rgb(hex: &str) -> (f64, f64, f64) {
    let clean = hex.trim().trim_start_matches('#');
    if clean.len() == 6 && clean.is_ascii() {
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

pub(super) fn escape_pdf_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '(' => out.push_str("\\("),
            ')' => out.push_str("\\)"),
            '\\' => out.push_str("\\\\"),
            '\r' => {}
            '\n' => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}

/// Strict token-by-token sanitizer for pure vector appearance streams (used for
/// offline typed LaTeX equations). Only finite numeric coordinates and the
/// PDF path/fill operators `m`, `l`, `c`, `h`, `f`, `f*` are permitted —
/// rejecting any other operator or malformed operand count.
pub(crate) fn sanitize_vector_ap_cmds(raw: &str) -> Option<String> {
    const MAX_CMDS_BYTES: usize = 2 * 1024 * 1024;
    if raw.is_empty() || raw.len() > MAX_CMDS_BYTES {
        return None;
    }
    let mut out = String::with_capacity(raw.len());
    let mut nums: Vec<f64> = Vec::with_capacity(8);
    let mut emitted_any = false;
    for tok in raw.split_whitespace() {
        match tok {
            "m" | "l" => {
                if nums.len() != 2 {
                    return None;
                }
                let _ = std::fmt::Write::write_fmt(
                    &mut out,
                    format_args!("{} {} {tok}\n", fmt_coord(nums[0]), fmt_coord(nums[1])),
                );
                nums.clear();
                emitted_any = true;
            }
            "c" => {
                if nums.len() != 6 {
                    return None;
                }
                let _ = std::fmt::Write::write_fmt(
                    &mut out,
                    format_args!(
                        "{} {} {} {} {} {} c\n",
                        fmt_coord(nums[0]),
                        fmt_coord(nums[1]),
                        fmt_coord(nums[2]),
                        fmt_coord(nums[3]),
                        fmt_coord(nums[4]),
                        fmt_coord(nums[5]),
                    ),
                );
                nums.clear();
                emitted_any = true;
            }
            "h" | "f" | "f*" => {
                if !nums.is_empty() {
                    return None;
                }
                out.push_str(tok);
                out.push('\n');
                emitted_any = true;
            }
            _ => {
                if nums.len() >= 6 {
                    return None;
                }
                let v: f64 = tok.parse().ok()?;
                if !v.is_finite() {
                    return None;
                }
                nums.push(v);
            }
        }
    }
    if !nums.is_empty() || !emitted_any {
        return None;
    }
    Some(out)
}

#[cfg(test)]
mod vector_ap_tests {
    use super::*;

    #[test]
    fn sanitize_vector_ap_accepts_valid_paths_and_rejects_injection() {
        let valid = "0 0 m 10 0 l 10 10 l 0 10 l h f";
        let clean = sanitize_vector_ap_cmds(valid).expect("valid vector cmds");
        assert!(clean.contains("0 0 m\n"));
        assert!(clean.contains("h\nf\n"));

        // Rejects arbitrary PDF operators (e.g. /Im Do, BT/ET, JS)
        assert!(sanitize_vector_ap_cmds("0 0 m /Im Do").is_none());
        assert!(sanitize_vector_ap_cmds("1 2 3 m").is_none());
        assert!(sanitize_vector_ap_cmds("NaN 0 m").is_none());
        assert!(sanitize_vector_ap_cmds("").is_none());
    }
}
