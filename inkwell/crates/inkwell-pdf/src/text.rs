use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextSpan {
    pub text: String,
    pub rect: [f64; 4], // [x0, y0, x1, y1]
    pub page_index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CharSpan {
    pub c: String,
    pub rect: [f64; 4], // [x0, y0, x1, y1] in top-left canvas coords
    pub char_index: usize,
    pub line_index: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextLine {
    pub line_index: usize,
    pub page_index: usize,
    pub rect: [f64; 4], // [min_x, min_y, max_x, max_y] of the line
    pub text: String,
    pub start_char_index: usize,
    pub end_char_index: usize,
    pub chars: Vec<CharSpan>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageTextData {
    pub page_index: usize,
    pub text: String,
    pub lines: Vec<TextLine>,
    pub chars: Vec<CharSpan>,
    pub spans: Vec<TextSpan>,
}

pub fn extract_text(document: &PdfDocument<'_>, page_index: u32) -> Option<String> {
    let page = document.pages().get(page_index as i32).ok()?;
    let text = page.text().ok()?;
    Some(text.all())
}

pub fn extract_text_spans(document: &PdfDocument<'_>, page_index: u32) -> Vec<TextSpan> {
    let mut out = Vec::new();
    let Ok(page) = document.pages().get(page_index as i32) else { return out; };
    let Ok(text) = page.text() else { return out; };
    let page_h = page.height().value as f64;

    for segment in text.segments().iter() {
        let txt = segment.text();
        if txt.trim().is_empty() { continue; }
        let b = segment.bounds();
        let x0 = b.left().value as f64;
        let x1 = b.right().value as f64;
        let y_bottom = b.bottom().value as f64;
        let y_top = b.top().value as f64;
        // Convert PDF coordinate system (origin bottom-left) to Canvas coordinates (origin top-left)
        let y0 = page_h - y_top;
        let y1 = page_h - y_bottom;
        out.push(TextSpan {
            text: txt,
            rect: [x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)],
            page_index: page_index as usize,
        });
    }
    out
}

pub fn extract_page_text_data(
    document: &PdfDocument<'_>,
    page_index: u32,
    page_box: Option<[f64; 4]>,
    rotate: i32,
) -> PageTextData {
    let mut lines: Vec<TextLine> = Vec::new();
    let mut all_chars: Vec<CharSpan> = Vec::new();
    let mut word_spans: Vec<TextSpan> = Vec::new();

    let Ok(page) = document.pages().get(page_index as i32) else {
        return PageTextData {
            page_index: page_index as usize,
            text: String::new(),
            lines,
            chars: all_chars,
            spans: word_spans,
        };
    };
    let Ok(text) = page.text() else {
        return PageTextData {
            page_index: page_index as usize,
            text: String::new(),
            lines,
            chars: all_chars,
            spans: word_spans,
        };
    };
    let page_h = page.height().value as f64;
    let page_w = page.width().value as f64;
    let fallback_box = page_box.unwrap_or_else(|| {
        if rotate.rem_euclid(180) == 90 {
            [0.0, 0.0, page_h, page_w]
        } else {
            [0.0, 0.0, page_w, page_h]
        }
    });
    let full_text = text.all();

    for segment in text.segments().iter() {
        let txt = segment.text();
        if txt.trim().is_empty() { continue; }
        let b = segment.bounds();
        let left = b.left().value as f64;
        let right = b.right().value as f64;
        let bottom = b.bottom().value as f64;
        let top = b.top().value as f64;
        let rect = inkwell_core::pdf::pdf_rect_to_canvas(
            [left.min(right), bottom.min(top), left.max(right), bottom.max(top)],
            fallback_box,
            rotate,
        );
        word_spans.push(TextSpan {
            text: txt,
            rect,
            page_index: page_index as usize,
        });
    }

    let chars_coll = text.chars();
    let total_chars = chars_coll.len();
    if total_chars == 0 {
        return PageTextData {
            page_index: page_index as usize,
            text: full_text,
            lines,
            chars: all_chars,
            spans: word_spans,
        };
    }

    // Pass 1: Extract raw character coordinates
    struct RawChar {
        c: String,
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        char_index: usize,
        has_bounds: bool,
    }

    let mut raw_chars: Vec<RawChar> = Vec::with_capacity(total_chars);
    for (i, char_obj) in chars_coll.iter().enumerate() {
        let ch_str = char_obj.unicode_string().unwrap_or_default();
        let b = char_obj.tight_bounds().or_else(|_| char_obj.loose_bounds());
        if let Ok(b) = b {
            let left = b.left().value as f64;
            let right = b.right().value as f64;
            let top = b.top().value as f64;
            let bottom = b.bottom().value as f64;
            let [x0, y0, x1, y1] = inkwell_core::pdf::pdf_rect_to_canvas(
                [left.min(right), bottom.min(top), left.max(right), bottom.max(top)],
                fallback_box,
                rotate,
            );
            let has_bounds = (x1 - x0).abs() > 0.001 && (y1 - y0).abs() > 0.001;
            raw_chars.push(RawChar {
                c: ch_str,
                x0,
                y0,
                x1,
                y1,
                char_index: i,
                has_bounds,
            });
        } else {
            raw_chars.push(RawChar {
                c: ch_str,
                x0: 0.0,
                y0: 0.0,
                x1: 0.0,
                y1: 0.0,
                char_index: i,
                has_bounds: false,
            });
        }
    }

    // Pass 2: Partition characters into distinct lines in reading order
    let mut current_line: Vec<usize> = Vec::new();
    let mut line_groups: Vec<Vec<usize>> = Vec::new();

    let mut line_min_y = f64::INFINITY;
    let mut line_max_y = f64::NEG_INFINITY;
    let mut line_min_x = f64::INFINITY;
    let mut _line_max_x = f64::NEG_INFINITY;

    for (idx, rc) in raw_chars.iter().enumerate() {
        let is_newline = rc.c == "\n" || rc.c == "\r";

        let starts_new_line = if current_line.is_empty() || is_newline {
            false
        } else if rc.has_bounds && line_min_y.is_finite() {
            let line_h = (line_max_y - line_min_y).max(6.0);
            let line_mid_y = (line_min_y + line_max_y) / 2.0;
            let cur_mid_y = (rc.y0 + rc.y1) / 2.0;
            let vert_diff = (cur_mid_y - line_mid_y).abs();

            vert_diff > line_h * 0.6 || (rc.x0 < line_min_x - 10.0 && vert_diff > 3.0)
        } else {
            false
        };

        if starts_new_line && !current_line.is_empty() {
            line_groups.push(std::mem::take(&mut current_line));
            line_min_y = f64::INFINITY;
            line_max_y = f64::NEG_INFINITY;
            line_min_x = f64::INFINITY;
            _line_max_x = f64::NEG_INFINITY;
        }

        if is_newline {
            if !current_line.is_empty() {
                line_groups.push(std::mem::take(&mut current_line));
                line_min_y = f64::INFINITY;
                line_max_y = f64::NEG_INFINITY;
                line_min_x = f64::INFINITY;
                _line_max_x = f64::NEG_INFINITY;
            }
        } else {
            if rc.has_bounds {
                line_min_y = line_min_y.min(rc.y0);
                line_max_y = line_max_y.max(rc.y1);
                line_min_x = line_min_x.min(rc.x0);
                _line_max_x = _line_max_x.max(rc.x1);
            }
            current_line.push(idx);
        }
    }

    if !current_line.is_empty() {
        line_groups.push(current_line);
    }

    // Pass 3: Construct standardized TextLine and CharSpan objects with aligned vertical bounds
    for (line_idx, char_indices) in line_groups.into_iter().enumerate() {
        if char_indices.is_empty() { continue; }

        let mut l_min_x = f64::INFINITY;
        let mut l_max_x = f64::NEG_INFINITY;
        let mut l_min_y = f64::INFINITY;
        let mut l_max_y = f64::NEG_INFINITY;

        for &c_idx in &char_indices {
            let rc = &raw_chars[c_idx];
            if rc.has_bounds {
                l_min_x = l_min_x.min(rc.x0);
                l_max_x = l_max_x.max(rc.x1);
                l_min_y = l_min_y.min(rc.y0);
                l_max_y = l_max_y.max(rc.y1);
            }
        }

        if !l_min_x.is_finite() {
            l_min_x = 0.0;
            l_max_x = 0.0;
            l_min_y = 0.0;
            l_max_y = 12.0;
        }

        let unified_y0 = l_min_y - 1.0;
        let unified_y1 = l_max_y + 1.0;

        let mut line_char_spans: Vec<CharSpan> = Vec::with_capacity(char_indices.len());
        let mut line_text = String::new();

        for (pos_in_line, &c_idx) in char_indices.iter().enumerate() {
            let rc = &raw_chars[c_idx];
            line_text.push_str(&rc.c);

            let (cx0, cx1) = if rc.has_bounds {
                (rc.x0, rc.x1)
            } else if pos_in_line > 0 {
                let prev_x1 = line_char_spans.last().map(|c| c.rect[2]).unwrap_or(l_min_x);
                (prev_x1, prev_x1 + 4.0)
            } else {
                (l_min_x, l_min_x + 4.0)
            };

            let span = CharSpan {
                c: rc.c.clone(),
                rect: [cx0, unified_y0, cx1, unified_y1],
                char_index: rc.char_index,
                line_index: line_idx,
            };
            all_chars.push(span.clone());
            line_char_spans.push(span);
        }

        let start_char_idx = line_char_spans.first().map(|c| c.char_index).unwrap_or(0);
        let end_char_idx = line_char_spans.last().map(|c| c.char_index + 1).unwrap_or(0);

        lines.push(TextLine {
            line_index: line_idx,
            page_index: page_index as usize,
            rect: [l_min_x, unified_y0, l_max_x, unified_y1],
            text: line_text,
            start_char_index: start_char_idx,
            end_char_index: end_char_idx,
            chars: line_char_spans,
        });
    }

    all_chars.sort_by_key(|c| c.char_index);

    PageTextData {
        page_index: page_index as usize,
        text: full_text,
        lines,
        chars: all_chars,
        spans: word_spans,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PdfLinkItem {
    pub page_index: usize,
    /// Displayed canvas-space rectangle [x0, y0, x1, y1] (top-left origin).
    pub rect: [f64; 4],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_page: Option<usize>,
}

/// Extract interactive `/Link` annotations from `page_index`, mapping PDF user
/// space rects via `inkwell_core::pdf::pdf_rect_to_canvas` so CropBox and
/// page `/Rotate` match displayed coordinates accurately.
pub fn extract_page_links(
    document: &PdfDocument<'_>,
    page_index: u32,
    page_box: Option<[f64; 4]>,
    rotate: i32,
) -> Vec<PdfLinkItem> {
    let mut out = Vec::new();
    let Ok(page) = document.pages().get(page_index as i32) else {
        return out;
    };
    let page_h = page.height().value as f64;
    let page_w = page.width().value as f64;
    let fallback_box = page_box.unwrap_or_else(|| {
        if rotate.rem_euclid(180) == 90 {
            [0.0, 0.0, page_h, page_w]
        } else {
            [0.0, 0.0, page_w, page_h]
        }
    });

    for link in page.links().iter() {
        let Ok(r) = link.rect() else {
            continue;
        };
        let mut uri: Option<String> = None;
        let mut target_page: Option<usize> = None;

        if let Some(action) = link.action() {
            match action {
                PdfAction::Uri(u) => {
                    if let Ok(raw_uri) = u.uri() {
                        let trimmed = raw_uri.trim().to_string();
                        if !trimmed.is_empty() {
                            uri = Some(trimmed);
                        }
                    }
                }
                PdfAction::LocalDestination(local) => {
                    if let Ok(dest) = local.destination() {
                        if let Ok(pi) = dest.page_index() {
                            target_page = Some(pi as usize);
                        }
                    }
                }
                _ => {}
            }
        }
        if uri.is_none() && target_page.is_none() {
            if let Some(dest) = link.destination() {
                if let Ok(pi) = dest.page_index() {
                    target_page = Some(pi as usize);
                }
            }
        }
        if uri.is_none() && target_page.is_none() {
            continue;
        }

        let pdf_rect = [
            r.left().value as f64,
            r.bottom().value as f64,
            r.right().value as f64,
            r.top().value as f64,
        ];
        let rect = inkwell_core::pdf::pdf_rect_to_canvas(pdf_rect, fallback_box, rotate);
        out.push(PdfLinkItem {
            page_index: page_index as usize,
            rect,
            uri,
            target_page,
        });
    }
    out
}

#[cfg(test)]
mod link_tests {
    use super::*;
    use crate::init_pdfium;

    static PDFIUM_TEXT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn extract_page_links_reads_uri_and_local_destination_in_canvas_coords() {
        let _lock = PDFIUM_TEXT_LOCK.lock().unwrap();
        let Ok(pdfium) = init_pdfium() else {
            return;
        };
        let h1 = "%PDF-1.4\n";
        let o1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
        let o2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n";
        let o3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [5 0 R 6 0 R] >>\nendobj\n";
        let o4 = "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj\n";
        let o5 = "5 0 obj\n<< /Type /Annot /Subtype /Link /Rect [50 700 200 740] /A << /S /URI /URI (https://example.org/docs) >> >>\nendobj\n";
        let o6 = "6 0 obj\n<< /Type /Annot /Subtype /Link /Rect [50 620 200 660] /Dest [4 0 R /Fit] >>\nendobj\n";
        let mut pdf = Vec::from(h1);
        let mut offs = vec![0usize];
        for o in [o1, o2, o3, o4, o5, o6] {
            offs.push(pdf.len());
            pdf.extend_from_slice(o.as_bytes());
        }
        let xref = pdf.len();
        pdf.extend_from_slice(b"xref\n0 7\n0000000000 65535 f \n");
        for off in &offs[1..] {
            pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(format!("trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes());

        let doc = pdfium.load_pdf_from_byte_slice(&pdf, None).expect("load link fixture");
        let links = extract_page_links(&doc, 0, Some([0.0, 0.0, 600.0, 800.0]), 0);
        assert_eq!(links.len(), 2);
        assert_eq!(links[0].uri.as_deref(), Some("https://example.org/docs"));
        assert!((links[0].rect[0] - 50.0).abs() < 0.5);
        assert!((links[0].rect[1] - 60.0).abs() < 0.5); // 800 - 740 = 60
        assert!((links[0].rect[3] - 100.0).abs() < 0.5); // 800 - 700 = 100
        assert_eq!(links[1].target_page, Some(1));
    }

    #[test]
    fn extract_page_text_data_respects_cropbox_and_rotate() {
        let _lock = PDFIUM_TEXT_LOCK.lock().unwrap();
        let Ok(pdfium) = init_pdfium() else {
            return;
        };
        let fixture_path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../fixtures/lecture.pdf");
        let base = std::fs::read(&fixture_path).expect("read lecture.pdf");
        let mut pf0 = inkwell_core::pdf::PdfFile::open(base.clone()).expect("open lecture.pdf");
        let (orig_box, orig_rot) = pf0.page_box_and_rotate_at(0).expect("page 0 box/rot");
        assert_eq!(orig_rot, 0);

        let doc0 = pdfium.load_pdf_from_byte_slice(&base, None).expect("load base");
        let d0 = extract_page_text_data(&doc0, 0, Some(orig_box), orig_rot);
        let c0 = d0.chars.iter().find(|c| c.c == "F").expect("unrotated char F");

        // 1. Non-zero CropBox origin shifts extracted char canvas rects by (-crop_x0, crop_y0_delta).
        let crop_box = [orig_box[0] + 40.0, orig_box[1] + 30.0, orig_box[2] - 20.0, orig_box[3] - 50.0];
        let d_crop = extract_page_text_data(&doc0, 0, Some(crop_box), 0);
        let c_crop = d_crop.chars.iter().find(|c| c.char_index == c0.char_index).expect("cropped char F");
        assert!((c_crop.rect[0] - (c0.rect[0] - 40.0)).abs() < 0.5, "crop X shift: c0={:?} c_crop={:?}", c0.rect, c_crop.rect);
        assert!((c_crop.rect[1] - (c0.rect[1] - 50.0)).abs() < 0.5, "crop top shift: c0={:?} c_crop={:?}", c0.rect, c_crop.rect);

        // 2. Rotate 90° clockwise: (x, y) on unrotated W x H canvas rotates to (H - y, x).
        pf0.rotate_page(0, true).expect("rotate 90 CW");
        let rotated = pf0.finish();
        let pf_rot = inkwell_core::pdf::PdfFile::open(rotated.clone()).expect("open rotated");
        let (rot_box, rot_deg) = pf_rot.page_box_and_rotate_at(0).expect("rot box/rot");
        assert_eq!(rot_deg, 90);
        let doc_rot = pdfium.load_pdf_from_byte_slice(&rotated, None).expect("load rotated");
        let d_rot = extract_page_text_data(&doc_rot, 0, Some(rot_box), rot_deg);

        // Pick a unique word span present once in both unrotated and rotated extractions
        // (PDFium re-orders text characters/segments by visual reading order when rotated).
        let (s0, s_rot) = d0
            .spans
            .iter()
            .filter_map(|u| {
                let u_count = d0.spans.iter().filter(|x| x.text == u.text).count();
                let r_matches: Vec<_> = d_rot.spans.iter().filter(|x| x.text == u.text).collect();
                if u_count == 1 && r_matches.len() == 1 && u.text.len() >= 5 {
                    Some((u, r_matches[0]))
                } else {
                    None
                }
            })
            .next()
            .expect("unique matching word span in lecture.pdf");

        // 2. Rotate 90° clockwise: (x, y) on unrotated W x H canvas rotates to (H - y, x).
        let orig_h = orig_box[3] - orig_box[1];
        assert!(
            (s_rot.rect[0] - (orig_h - s0.rect[3])).abs() < 2.0,
            "rot X0 (text={:?}, orig_box={orig_box:?}): s0={:?} s_rot={:?}", s0.text, s0.rect, s_rot.rect
        );
        assert!(
            (s_rot.rect[1] - s0.rect[0]).abs() < 2.0,
            "rot Y0 (text={:?}, orig_box={orig_box:?}): s0={:?} s_rot={:?}", s0.text, s0.rect, s_rot.rect
        );
        assert!(!d_rot.chars.is_empty(), "char spans expected on rotated page");
    }
}
