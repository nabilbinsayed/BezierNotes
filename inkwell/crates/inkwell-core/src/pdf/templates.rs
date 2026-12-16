//! Vector PDF Form XObject renderer & deduplicator for page paper backgrounds (Plan 113 #1).
//!
//! Emits crisp, infinitely scalable PDF vector paths (cached once per unique
//! `(template_spec, width, height, rotate)` across the entire document) instead
//! of per-page 2x raster PNG XObjects.
//!
//! Template spec syntax (100% backward-compatible with legacy names):
//!   `<pattern>[@<paperColor>][:<spacingPt>]`
//! Examples:
//!   - `"blank"`, `"ruled"`, `"wide_ruled"`, `"grid"`, `"graph"`, `"dot"`,
//!     `"cornell"`, `"isometric"`, `"music"`, `"dark"`
//!   - `"ruled@cream"`, `"grid@obsidian:24"`, `"dot@#fdf6e3:18"`, `"blank@sepia"`

use std::io::Write;

use super::annots::escape_pdf_string;
use super::{canvas_rect_to_pdf, fmt_coord, fmt_rect, upright_ap_matrix, PdfFile};

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedTemplate {
    pub pattern: String,
    pub paper_rgb: [f64; 3],
    pub is_dark: bool,
    pub spacing: f64,
    pub is_plain_white: bool,
}

fn hex_to_rgb(hex: &str) -> Option<[f64; 3]> {
    let h = hex.strip_prefix('#').unwrap_or(hex);
    if h.len() != 6 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let r = u8::from_str_radix(&h[0..2], 16).ok()? as f64 / 255.0;
    let g = u8::from_str_radix(&h[2..4], 16).ok()? as f64 / 255.0;
    let b = u8::from_str_radix(&h[4..6], 16).ok()? as f64 / 255.0;
    Some([r, g, b])
}

fn named_paper_rgb(name: &str) -> Option<[f64; 3]> {
    match name {
        "white" => Some([1.0, 1.0, 1.0]),
        "cream" => hex_to_rgb("faf6ed"),
        "sepia" => hex_to_rgb("f4ead5"),
        "sage" => hex_to_rgb("eef3ec"),
        "slate" => hex_to_rgb("0f172a"),
        "obsidian" => hex_to_rgb("141418"),
        _ => hex_to_rgb(name),
    }
}

fn default_spacing(pattern: &str) -> f64 {
    match pattern {
        "ruled" => 28.0,
        "wide_ruled" => 34.0,
        "grid" => 20.0,
        "graph" => 12.0,
        "dot" => 20.0,
        "cornell" => 26.0,
        "isometric" => 24.0,
        "music" => 7.0,
        _ => 24.0,
    }
}

fn relative_luminance(rgb: [f64; 3]) -> f64 {
    0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

fn blend_rgb(bg: [f64; 3], fg: [f64; 3], alpha: f64) -> [f64; 3] {
    [
        bg[0] * (1.0 - alpha) + fg[0] * alpha,
        bg[1] * (1.0 - alpha) + fg[1] * alpha,
        bg[2] * (1.0 - alpha) + fg[2] * alpha,
    ]
}

pub fn parse_template_spec(raw: &str) -> ParsedTemplate {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "blank" {
        return ParsedTemplate {
            pattern: "blank".to_string(),
            paper_rgb: [1.0, 1.0, 1.0],
            is_dark: false,
            spacing: 24.0,
            is_plain_white: true,
        };
    }

    let (head, spacing_str) = match trimmed.split_once(':') {
        Some((h, s)) => (h, Some(s)),
        None => (trimmed, None),
    };
    let (raw_pattern, color_str) = match head.split_once('@') {
        Some((p, c)) => (p.trim(), Some(c.trim())),
        None => (head.trim(), None),
    };

    let (pattern, default_rgb) = if raw_pattern == "dark" {
        ("grid".to_string(), hex_to_rgb("0f172a").unwrap())
    } else {
        (raw_pattern.to_string(), [1.0, 1.0, 1.0])
    };

    let paper_rgb = color_str
        .and_then(named_paper_rgb)
        .unwrap_or(default_rgb);

    let spacing = spacing_str
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(6.0, 72.0))
        .unwrap_or_else(|| default_spacing(&pattern));

    let is_dark = relative_luminance(paper_rgb) < 0.35;
    let is_plain_white = pattern == "blank"
        && (paper_rgb[0] - 1.0).abs() < 0.005
        && (paper_rgb[1] - 1.0).abs() < 0.005
        && (paper_rgb[2] - 1.0).abs() < 0.005;

    ParsedTemplate {
        pattern,
        paper_rgb,
        is_dark,
        spacing,
        is_plain_white,
    }
}

/// Generate PDF vector content stream for a paper template in upright canvas-sized
/// PDF coordinates `[0..w] x [0..h]` (origin bottom-left, y up).
fn build_template_stream(spec: &ParsedTemplate, w: f64, h: f64) -> Vec<u8> {
    let mut s = Vec::with_capacity(2048);
    let bg = spec.paper_rgb;
    let is_white = (bg[0] - 1.0).abs() < 0.004
        && (bg[1] - 1.0).abs() < 0.004
        && (bg[2] - 1.0).abs() < 0.004;

    let _ = writeln!(s, "q");
    // 1. Paper surface fill (emit whenever non-white so tinted & dark papers render faithfully)
    if !is_white {
        let _ = writeln!(
            s,
            "{:.4} {:.4} {:.4} rg 0 0 {} {} re f",
            bg[0], bg[1], bg[2], fmt_coord(w), fmt_coord(h)
        );
    }

    // Clip to page bounds
    let _ = writeln!(s, "0 0 {} {} re W n", fmt_coord(w), fmt_coord(h));

    // Helper: canvas y (top-down) -> PDF Form y (bottom-up)
    let py = |cy: f64| h - cy;

    let ink = if spec.is_dark { [1.0, 1.0, 1.0] } else { [0.39, 0.45, 0.55] };
    let line_main = blend_rgb(bg, ink, if spec.is_dark { 0.14 } else { 0.32 });
    let line_soft = blend_rgb(bg, ink, if spec.is_dark { 0.09 } else { 0.22 });
    let line_bold = blend_rgb(bg, ink, if spec.is_dark { 0.22 } else { 0.48 });

    match spec.pattern.as_str() {
        "ruled" | "wide_ruled" => {
            let gap = spec.spacing;
            let margin_x = 72.0_f64.min(w * 0.18);
            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 0.75 w",
                line_main[0], line_main[1], line_main[2]
            );
            let mut y = 60.0;
            while y < h - 20.0 {
                let fy = py(y);
                let _ = writeln!(
                    s,
                    "20 {} m {} {} l",
                    fmt_coord(fy),
                    fmt_coord(w - 20.0),
                    fmt_coord(fy)
                );
                y += gap;
            }
            let _ = writeln!(s, "S");

            // Left vertical margin rule
            let margin_rgb = if spec.is_dark {
                blend_rgb(bg, [0.96, 0.25, 0.37], 0.45)
            } else {
                blend_rgb(bg, [0.90, 0.34, 0.34], 0.58)
            };
            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 0.9 w {} {} m {} {} l S",
                margin_rgb[0],
                margin_rgb[1],
                margin_rgb[2],
                fmt_coord(margin_x),
                fmt_coord(py(20.0)),
                fmt_coord(margin_x),
                fmt_coord(py(h - 20.0))
            );
        }
        "grid" => {
            let gap = spec.spacing;
            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 0.55 w",
                line_soft[0], line_soft[1], line_soft[2]
            );
            let mut x = gap;
            while x < w {
                let _ = writeln!(s, "{} 0 m {} {} l", fmt_coord(x), fmt_coord(x), fmt_coord(h));
                x += gap;
            }
            let mut y = gap;
            while y < h {
                let fy = py(y);
                let _ = writeln!(s, "0 {} m {} {} l", fmt_coord(fy), fmt_coord(w), fmt_coord(fy));
                y += gap;
            }
            let _ = writeln!(s, "S");
        }
        "graph" => {
            let minor = spec.spacing;
            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 0.45 w",
                line_soft[0], line_soft[1], line_soft[2]
            );
            let mut ix = 1usize;
            while (ix as f64) * minor < w {
                if !ix.is_multiple_of(5) {
                    let x = (ix as f64) * minor;
                    let _ = writeln!(s, "{} 0 m {} {} l", fmt_coord(x), fmt_coord(x), fmt_coord(h));
                }
                ix += 1;
            }
            let mut iy = 1usize;
            while (iy as f64) * minor < h {
                if !iy.is_multiple_of(5) {
                    let fy = py((iy as f64) * minor);
                    let _ = writeln!(s, "0 {} m {} {} l", fmt_coord(fy), fmt_coord(w), fmt_coord(fy));
                }
                iy += 1;
            }
            let _ = writeln!(s, "S");

            // Major 5-cell lines
            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 0.85 w",
                line_bold[0], line_bold[1], line_bold[2]
            );
            let major = minor * 5.0;
            let mut x = major;
            while x < w {
                let _ = writeln!(s, "{} 0 m {} {} l", fmt_coord(x), fmt_coord(x), fmt_coord(h));
                x += major;
            }
            let mut y = major;
            while y < h {
                let fy = py(y);
                let _ = writeln!(s, "0 {} m {} {} l", fmt_coord(fy), fmt_coord(w), fmt_coord(fy));
                y += major;
            }
            let _ = writeln!(s, "S");
        }
        "dot" => {
            // Round-cap zero-length dashes emit crisp circular dots in every PDF viewer
            // at ~1/10th the stream size of individual Bezier circles!
            let gap = spec.spacing;
            let dot_rgb = blend_rgb(bg, ink, if spec.is_dark { 0.28 } else { 0.48 });
            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 1 J 1.8 w [0 {}] 0 d",
                dot_rgb[0], dot_rgb[1], dot_rgb[2], fmt_coord(gap)
            );
            let start_x = 20.0;
            let end_x = (w - 16.0).max(start_x);
            let mut y = 20.0;
            while y <= h - 16.0 {
                let fy = py(y);
                let _ = writeln!(
                    s,
                    "{} {} m {} {} l",
                    fmt_coord(start_x),
                    fmt_coord(fy),
                    fmt_coord(end_x),
                    fmt_coord(fy)
                );
                y += gap;
            }
            let _ = writeln!(s, "S");
        }
        "cornell" => {
            let header_h = 72.0;
            let footer_h = 108.0;
            let cue_w = (w * 0.28).max(120.0);
            let gap = spec.spacing;

            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 1.15 w",
                line_bold[0], line_bold[1], line_bold[2]
            );
            let _ = writeln!(
                s,
                "20 {} m {} {} l 20 {} m {} {} l {} {} m {} {} l S",
                fmt_coord(py(header_h)),
                fmt_coord(w - 20.0),
                fmt_coord(py(header_h)),
                fmt_coord(py(h - footer_h)),
                fmt_coord(w - 20.0),
                fmt_coord(py(h - footer_h)),
                fmt_coord(cue_w),
                fmt_coord(py(header_h)),
                fmt_coord(cue_w),
                fmt_coord(py(h - footer_h))
            );

            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 0.65 w",
                line_soft[0], line_soft[1], line_soft[2]
            );
            let mut y = header_h + gap;
            while y < h - footer_h - 10.0 {
                let fy = py(y);
                let _ = writeln!(
                    s,
                    "{} {} m {} {} l",
                    fmt_coord(cue_w + 10.0),
                    fmt_coord(fy),
                    fmt_coord(w - 20.0),
                    fmt_coord(fy)
                );
                y += gap;
            }
            let _ = writeln!(s, "S");
        }
        "isometric" => {
            let step = spec.spacing;
            let dx = step * 0.8660254; // cos(30 deg)
            let dy = step * 0.5;       // sin(30 deg)
            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 0.55 w",
                line_soft[0], line_soft[1], line_soft[2]
            );
            // Vertical lines spaced by dx
            let mut x = dx;
            while x < w {
                let _ = writeln!(s, "{} 0 m {} {} l", fmt_coord(x), fmt_coord(x), fmt_coord(h));
                x += dx;
            }
            // +30 deg and -30 deg diagonals (slope = +- dy/dx = +- tan(30))
            let slope = dy / dx;
            let span_y = w * slope;
            let mut y0 = -span_y;
            while y0 < h + span_y {
                let _ = writeln!(s, "0 {} m {} {} l", fmt_coord(y0), fmt_coord(w), fmt_coord(y0 + span_y));
                let _ = writeln!(s, "0 {} m {} {} l", fmt_coord(y0), fmt_coord(w), fmt_coord(y0 - span_y));
                y0 += step;
            }
            let _ = writeln!(s, "S");
        }
        "music" => {
            let line_gap = spec.spacing.clamp(5.0, 12.0);
            let staff_h = line_gap * 4.0;
            let staff_step = staff_h + line_gap * 5.0;
            let margin = 40.0_f64.min(w * 0.08);
            let _ = writeln!(
                s,
                "{:.4} {:.4} {:.4} RG 0.65 w",
                line_bold[0], line_bold[1], line_bold[2]
            );
            let mut top = 56.0;
            while top + staff_h < h - 36.0 {
                for k in 0..5 {
                    let fy = py(top + (k as f64) * line_gap);
                    let _ = writeln!(
                        s,
                        "{} {} m {} {} l",
                        fmt_coord(margin),
                        fmt_coord(fy),
                        fmt_coord(w - margin),
                        fmt_coord(fy)
                    );
                }
                top += staff_step;
            }
            let _ = writeln!(s, "S");
        }
        _ => {}
    }

    let _ = writeln!(s, "Q");
    s
}

impl PdfFile {
    /// Emit (or reuse from cache) a shared vector Form XObject for a page paper template.
    /// Returns `None` for plain white blank pages that need no background stream.
    pub(super) fn emit_template_ap(
        &mut self,
        template_spec: &str,
        page_box: [f64; 4],
        rotate: i32,
    ) -> Option<(u32, [f64; 4])> {
        let parsed = parse_template_spec(template_spec);
        if parsed.is_plain_white {
            return None;
        }
        let rot = rotate.rem_euclid(360);
        let raw_w = (page_box[2] - page_box[0]).abs();
        let raw_h = (page_box[3] - page_box[1]).abs();
        let (disp_w, disp_h) = if rot == 90 || rot == 270 {
            (raw_h, raw_w)
        } else {
            (raw_w, raw_h)
        };
        if disp_w <= 0.0 || disp_h <= 0.0 {
            return None;
        }

        let annot_rect = canvas_rect_to_pdf([0.0, 0.0, disp_w, disp_h], page_box, rot);
        let cache_key = (
            template_spec.trim().to_string(),
            (disp_w * 10.0).round() as i64,
            (disp_h * 10.0).round() as i64,
            rot,
        );
        if let Some(&cached_id) = self.template_ap_cache.get(&cache_key) {
            return Some((cached_id, annot_rect));
        }

        let inner = build_template_stream(&parsed, disp_w, disp_h);
        let ([a, b, c, d, e, f], bbox_w, bbox_h) = upright_ap_matrix(disp_w, disp_h, rot);
        let content = if rot == 0 {
            inner
        } else {
            let mut wrapped = Vec::with_capacity(inner.len() + 64);
            let _ = writeln!(
                wrapped,
                "q\n{} {} {} {} {} {} cm",
                fmt_coord(a),
                fmt_coord(b),
                fmt_coord(c),
                fmt_coord(d),
                fmt_coord(e),
                fmt_coord(f)
            );
            wrapped.extend_from_slice(&inner);
            let _ = writeln!(wrapped, "Q");
            wrapped
        };

        let ap = self.add_stream(
            &format!(
                "/Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 {:.3} {:.3}] /Matrix [1 0 0 1 0 0] /Resources << >>",
                bbox_w, bbox_h
            ),
            &content,
            true,
        );
        self.template_ap_cache.insert(cache_key, ap);
        Some((ap, annot_rect))
    }

    pub(super) fn emit_template_annot(
        &mut self,
        sheet_idx: usize,
        template_spec: &str,
        page_box: [f64; 4],
        rotate: i32,
    ) -> Option<u32> {
        let (ap, annot_rect) = self.emit_template_ap(template_spec, page_box, rotate)?;
        let sid = escape_pdf_string(&format!("tpl_{sheet_idx}"));
        let nm = escape_pdf_string(&format!("bn_tpl_{sheet_idx}"));
        let meta = self.annot_meta_fields(None, "Inkwell");
        let annot = self.add(
            format!(
                "<< /Type /Annot /Subtype /Stamp /F 4 /Rect [{}] \
                 {meta} /NM ({nm}) /AP << /N {ap} 0 R >> /Inkw_Sid ({sid}) >>",
                fmt_rect(&annot_rect)
            )
            .into_bytes(),
        );
        Some(annot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc::Document;

    #[test]
    fn parses_legacy_and_custom_template_specs() {
        let blank = parse_template_spec("blank");
        assert!(blank.is_plain_white);
        assert!(!blank.is_dark);

        let dark = parse_template_spec("dark");
        assert_eq!(dark.pattern, "grid");
        assert!(dark.is_dark);
        assert!(!dark.is_plain_white);

        let cream_ruled = parse_template_spec("ruled@cream:24");
        assert_eq!(cream_ruled.pattern, "ruled");
        assert!(!cream_ruled.is_dark);
        assert!((cream_ruled.spacing - 24.0).abs() < 1e-6);

        let hex_dot = parse_template_spec("dot@#1a1b26:18");
        assert_eq!(hex_dot.pattern, "dot");
        assert!(hex_dot.is_dark);
        assert!((hex_dot.spacing - 18.0).abs() < 1e-6);
    }

    #[test]
    fn deduplicates_vector_template_form_xobjects_across_pages() {
        let header = "%PDF-1.7\n";
        let obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
        let obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
        let obj3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources <<>> >>\nendobj\n";
        let off1 = header.len();
        let off2 = off1 + obj1.len();
        let off3 = off2 + obj2.len();
        let startxref = off3 + obj3.len();
        let raw_pdf = format!(
            "{header}{obj1}{obj2}{obj3}xref\n0 4\n0000000000 65535 f \n{off1:010} 00000 n \n{off2:010} 00000 n \n{off3:010} 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{startxref}\n%%EOF\n"
        );
        let mut pdf = PdfFile::open(raw_pdf.into_bytes()).expect("open blank pdf");
        for i in 1..10 {
            pdf.insert_blank_page(i, 595.0, 842.0).expect("insert page");
            let next_bytes = pdf.finish();
            pdf = PdfFile::open(next_bytes).expect("reopen pdf");
        }
        let mut doc = Document::for_pdf(10);
        for sh in &mut doc.sheets {
            sh.template = Some("ruled@cream".to_string());
        }
        pdf.write_document(&doc, 1).expect("write_document");
        assert_eq!(
            pdf.template_ap_cache.len(),
            1,
            "10 identical template pages must share exactly 1 vector Form XObject"
        );
        let bytes = pdf.finish();
        assert!(
            bytes.len() < 16_000,
            "10 vectorized template pages should be < 16 KB total, got {} bytes",
            bytes.len()
        );
    }
}
