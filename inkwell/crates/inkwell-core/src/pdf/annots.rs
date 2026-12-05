//! PDF Layer 1+2 annotation emitters (`/Ink`, `/Stamp`, `/FreeText`, parametric shapes, text markups, form fields).

use std::io::Write;

use base64::Engine;

use super::{
    canvas_rect_to_pdf, canvas_to_pdf_pt, fmt_coord, fmt_rect, upright_ap_matrix, write_coord,
    PdfFile,
};
use crate::doc;
use crate::ink::{ribbon_path, PathCmd, Stroke, ToolKind};
use crate::text_shape;

impl PdfFile {
    /// One `/Ink` annotation covering `strokes`, with an `/AP` appearance stream
    /// holding their filled ribbons.
    pub(super) fn emit_group(&mut self, strokes: &[&Stroke], page_box: [f64; 4], rotate: i32) -> Option<u32> {
        let [llx, lly, urx, ury] = page_box;
        if strokes.is_empty() {
            return None;
        }
        let page_rect = [llx, lly, urx, ury];

        let est_cmds: usize = strokes.iter().map(|s| s.samples.len() * 2 + 36).sum();
        let mut content = Vec::with_capacity(est_cmds * 32 + 64);
        let mut needs_multiply = false;
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;

        for s in strokes {
            let cmds = ribbon_path(s, 16);
            if cmds.len() < 3 {
                continue;
            }
            let [r, g, b] = s.rgb;
            let gs = match s.kind {
                ToolKind::Highlighter => {
                    needs_multiply = true;
                    "/GSm"
                }
                ToolKind::Pen => "/GSn",
            };
            let _ = write!(content, "q\n{gs} gs\n{r:.3} {g:.3} {b:.3} rg\n");
            for cmd in cmds {
                let mut pt_out = |x: f64, y: f64| {
                    let (xp, yp) = canvas_to_pdf_pt(x, y, page_box, rotate);
                    min_x = min_x.min(xp);
                    min_y = min_y.min(yp);
                    max_x = max_x.max(xp);
                    max_y = max_y.max(yp);
                    (xp, yp)
                };
                match cmd {
                    PathCmd::MoveTo(p) => {
                        let (xp, yp) = pt_out(p.0, p.1);
                        write_coord(&mut content, xp);
                        content.push(b' ');
                        write_coord(&mut content, yp);
                        content.extend_from_slice(b" m\n");
                    }
                    PathCmd::LineTo(p) => {
                        let (xp, yp) = pt_out(p.0, p.1);
                        write_coord(&mut content, xp);
                        content.push(b' ');
                        write_coord(&mut content, yp);
                        content.extend_from_slice(b" l\n");
                    }
                    PathCmd::CurveTo([c1, c2, end]) => {
                        let (x1, y1) = pt_out(c1.0, c1.1);
                        let (x2, y2) = pt_out(c2.0, c2.1);
                        let (x3, y3) = pt_out(end.0, end.1);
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
                    }
                    PathCmd::CloseSubpath => {
                        content.extend_from_slice(b"h\n");
                    }
                    PathCmd::Close => {
                        content.extend_from_slice(b"h f Q\n");
                    }
                }
            }
        }
        if content.is_empty() {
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
            let step = if simplified.len() <= 2 { 1 } else { 2 };
            let mut wrote_any = false;
            for sm in simplified.iter().step_by(step) {
                if wrote_any {
                    inklist.push(b' ');
                }
                let (x_pdf, y_pdf) = canvas_to_pdf_pt(sm.x, sm.y, page_box, rotate);
                write_coord(&mut inklist, x_pdf);
                inklist.push(b' ');
                write_coord(&mut inklist, y_pdf);
                wrote_any = true;
            }
            inklist.push(b']');
        }
        let head = strokes[0];
        let head_hex = head.id_hex();
        let inklist_str = unsafe { std::str::from_utf8_unchecked(&inklist) };
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype /Ink /F 4 /Rect [{}] \
                 /InkList [{inklist_str}] /C [{:.3} {:.3} {:.3}] \
                 /BS << /W {:.2} /S /S >> /T (Inkwell) /NM ({head_hex}) \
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

    pub(super) fn emit_image_annot(&mut self, img: &doc::ImageObject, page_box: [f64; 4], rotate: i32) -> Option<u32> {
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
                 /T (Inkwell) /NM ({sid}) /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&annot_rect)
            )
            .into_bytes(),
        );
        Some(annot)
    }

    pub(super) fn emit_text_annot(&mut self, text_obj: &doc::TextObject, page_box: [f64; 4], rotate: i32) -> Option<u32> {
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
                 /T (Inkwell) /NM ({sid}) /Contents {contents} /RC {rc} \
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
    /// with an `/AP` drawn from `ShapeObject::outline`.
    pub(super) fn emit_shape_annot(&mut self, s: &crate::shape::ShapeObject, page_box: [f64; 4], rotate: i32) -> Option<u32> {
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
        let slack = s.stroke_width.max(0.0) * 0.5 + 0.5;
        let rect = canvas_rect_to_pdf([b[0] - slack, b[1] - slack, b[2] + slack, b[3] + slack], page_box, rotate);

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
        let ap = self.add_stream(
            &format!("/Type /XObject /Subtype /Form /BBox [{}] {resources}", fmt_rect(&rect)),
            &c,
            true,
        );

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
        let raw_sid = if s.id.starts_with("shp_") { s.id.clone() } else { format!("shp_{}", s.id) };
        let sid = escape_pdf_string(&raw_sid);
        let nm = escape_pdf_string(&s.id);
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
    /// `/StrikeOut`) carrying `/QuadPoints` and a vector `/AP` appearance stream.
    pub(super) fn emit_text_markup_annot(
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

fn escape_pdf_string(s: &str) -> String {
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
