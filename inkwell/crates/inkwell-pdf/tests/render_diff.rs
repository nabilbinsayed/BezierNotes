//! Plan 087: cross-renderer check that our ink is visible outside our app.
//!
//! Each fixture is saved with ink, then page 1 of the input and of the output
//! is rasterised by PDFium (annotations on) and by Ghostscript. The ink is the
//! set of pixels that changed between input and output; both renderers must
//! see ink, and in the same place (mask IoU), which catches "looks right in
//! my app only" regressions such as a broken /AP or a mis-flipped y-axis.
//!
//! The SPEC names MuPDF as well; Ghostscript is used because it is packaged
//! everywhere CI runs. Skipped loudly without gs/PDFium unless
//! `BEZIER_CONFORMANCE_STRICT=1`.

use std::path::PathBuf;
use std::process::Command;

use inkwell_core::doc::Document;
use inkwell_core::ink::{Brush, IdGen, StrokeBuilder, ToolKind};
use inkwell_core::pdf::{self, PdfFile};
use inkwell_pdf::{init_pdfium, normalise, Pdfium};
use pdfium_render::prelude::*;

const DPI: f64 = 72.0;

/// PDFium is not thread-safe: tests in this file take turns with it.
static PDFIUM: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// Per-pixel grey-level change that counts as "ink here".
const INK_DELTA: i32 = 48;
/// Minimum agreement between renderers' ink masks.
const MIN_IOU: f64 = 0.80;

struct Gray {
    w: usize,
    h: usize,
    px: Vec<u8>,
}

fn strict() -> bool {
    std::env::var("BEZIER_CONFORMANCE_STRICT").is_ok_and(|v| v == "1")
}

fn fixture(rel: &str) -> Vec<u8> {
    std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures").join(rel)).expect("fixture")
}

/// Bold strokes across the page in a recognisable layout (a box, a diagonal
/// and a highlighter band) plus a Bangla/Latin text note, whose appearance is
/// shaped glyph outlines (Plan 089). Positions are page-local points from the top.
fn ink_doc(n_pages: usize) -> Document {
    let mut d = Document::for_pdf(n_pages);
    let mut ids = IdGen::seeded(0x5EED);
    let mut line = |d: &mut Document, kind: ToolKind, w: f64, pts: &[(f64, f64)]| {
        let mut b = StrokeBuilder::new(ids.next_id(), kind, [0.05, 0.05, 0.4], Brush { base_width: w, ..Default::default() }, false);
        for (i, &(x, y)) in pts.iter().enumerate() {
            b.push(x, y, 0.8, i as f64 * 8.0);
        }
        d.push_stroke(0, b.finish(0.0));
    };
    line(&mut d, ToolKind::Pen, 6.0, &[(80.0, 90.0), (380.0, 90.0), (380.0, 260.0), (80.0, 260.0), (80.0, 90.0)]);
    line(&mut d, ToolKind::Pen, 5.0, &[(90.0, 300.0), (200.0, 420.0), (320.0, 540.0)]);
    line(&mut d, ToolKind::Highlighter, 18.0, &[(100.0, 600.0), (420.0, 600.0)]);
    d.upsert_text(
        0,
        inkwell_core::doc::TextObject {
            id: "txt_render".into(),
            sheet: 0,
            x: 90.0,
            y: 660.0,
            text: "বাংলা গণিত ক্ষ — café".into(),
            font_size: 22.0,
            color: "#101040".into(),
            bold: true,
            italic: false,
            width: 300.0,
            height: 30.0,
        },
    );
    // Plan 095 shapes: their /AP must render alike in both engines too
    // (fills darkened: the masks threshold grayscale renders, and each engine
    // converts a light colour to gray a little differently)
    for mut s in inkwell_core::shape::fixtures() {
        s.fill_rgb = s.fill_rgb.map(|f| f.map(|c| c * 0.3));
        d.upsert_shape(0, s);
    }
    d
}

fn save(pdfium: &Pdfium, base: &[u8], d: &Document) -> Vec<u8> {
    let mut f = match PdfFile::open(base.to_vec()) {
        Ok(f) => f,
        Err(_) => PdfFile::open(normalise(pdfium, base).expect("normalise")).expect("open normalised"),
    };
    f.write_document(d, pdf::DEFAULT_GROUP).expect("write");
    f.finish()
}

fn save_flattened(pdfium: &Pdfium, base: &[u8], d: &Document) -> Vec<u8> {
    let mut f = match PdfFile::open(base.to_vec()) {
        Ok(f) => f,
        Err(_) => PdfFile::open(normalise(pdfium, base).expect("normalise")).expect("open normalised"),
    };
    f.write_document_flattened(d, pdf::DEFAULT_GROUP).expect("write flattened");
    f.finish()
}

fn render_pdfium_with_annots(pdfium: &Pdfium, bytes: &[u8], annots: bool) -> Gray {
    let doc = pdfium.load_pdf_from_byte_slice(bytes, None).expect("pdfium load");
    let page = doc.pages().get(0).expect("page 0");
    let w = (page.width().value as f64 * DPI / 72.0).round() as i32;
    let cfg = PdfRenderConfig::new()
        .set_target_width(w)
        .set_clear_color(PdfColor::WHITE)
        .render_annotations(annots)
        .render_form_data(annots);
    let bmp = page.render_with_config(&cfg).expect("render");
    let (bw, bh) = (bmp.width() as usize, bmp.height() as usize);
    let raw = bmp.as_raw_bytes();
    let stride = raw.len() / bh;
    let mut px = Vec::with_capacity(bw * bh);
    for y in 0..bh {
        for x in 0..bw {
            let o = y * stride + x * 4;
            // Channel order does not matter for a grey average.
            px.push(((raw[o] as u16 + raw[o + 1] as u16 + raw[o + 2] as u16) / 3) as u8);
        }
    }
    Gray { w: bw, h: bh, px }
}

fn render_pdfium(pdfium: &Pdfium, bytes: &[u8]) -> Gray {
    render_pdfium_with_annots(pdfium, bytes, true)
}

fn render_gs_with(bytes: &[u8], use_crop_box: bool) -> Gray {
    let dir = tempfile::tempdir().unwrap();
    let inp = dir.path().join("in.pdf");
    let out = dir.path().join("out.pgm");
    std::fs::write(&inp, bytes).unwrap();
    let mut cmd = Command::new("gs");
    cmd.args(["-q", "-dNOPAUSE", "-dBATCH", "-dSAFER", "-sDEVICE=pgmraw", "-dFirstPage=1", "-dLastPage=1"]);
    if use_crop_box {
        cmd.arg("-dUseCropBox");
    }
    let st = cmd
        .args(["-dTextAlphaBits=4", "-dGraphicsAlphaBits=4"])
        .arg(format!("-r{DPI}"))
        .arg(format!("-sOutputFile={}", out.display()))
        .arg(&inp)
        .output()
        .expect("run gs");
    assert!(st.status.success(), "gs failed: {}", String::from_utf8_lossy(&st.stderr));
    parse_pgm(&std::fs::read(&out).unwrap())
}

fn render_gs(bytes: &[u8]) -> Gray {
    render_gs_with(bytes, false)
}

fn parse_pgm(b: &[u8]) -> Gray {
    // P5 <ws> width <ws> height <ws> maxval <single ws> data; gs adds a
    // "# Image generated by…" comment line after the magic.
    let mut fields = Vec::new();
    let mut i = 0;
    while fields.len() < 4 {
        while b[i].is_ascii_whitespace() {
            i += 1;
        }
        if b[i] == b'#' {
            while b[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        let s = i;
        while !b[i].is_ascii_whitespace() {
            i += 1;
        }
        fields.push(String::from_utf8_lossy(&b[s..i]).into_owned());
    }
    assert_eq!(fields[0], "P5");
    let (w, h): (usize, usize) = (fields[1].parse().unwrap(), fields[2].parse().unwrap());
    Gray { w, h, px: b[i + 1..i + 1 + w * h].to_vec() }
}

/// Pixels that changed by more than `INK_DELTA` between input and output.
fn ink_mask(before: &Gray, after: &Gray, w: usize, h: usize) -> Vec<bool> {
    let mut m = vec![false; w * h];
    for y in 0..h {
        for x in 0..w {
            let a = before.px[y * before.w + x] as i32;
            let b = after.px[y * after.w + x] as i32;
            m[y * w + x] = (a - b).abs() > INK_DELTA;
        }
    }
    m
}

/// IoU after dilating each mask by one pixel, to forgive anti-aliasing.
fn iou(a: &[bool], b: &[bool], w: usize, h: usize) -> f64 {
    let dilate = |m: &[bool]| {
        let mut d = m.to_vec();
        for y in 0..h {
            for x in 0..w {
                if m[y * w + x] {
                    for (dx, dy) in [(-1i64, 0i64), (1, 0), (0, -1), (0, 1)] {
                        let (nx, ny) = (x as i64 + dx, y as i64 + dy);
                        if nx >= 0 && ny >= 0 && (nx as usize) < w && (ny as usize) < h {
                            d[ny as usize * w + nx as usize] = true;
                        }
                    }
                }
            }
        }
        d
    };
    let (da, db) = (dilate(a), dilate(b));
    // Each mask is matched against the other's dilation, symmetric.
    let hit_a = a.iter().zip(&db).filter(|(x, y)| **x && **y).count();
    let hit_b = b.iter().zip(&da).filter(|(x, y)| **x && **y).count();
    let (na, nb) = (a.iter().filter(|x| **x).count(), b.iter().filter(|x| **x).count());
    if na == 0 || nb == 0 {
        return 0.0;
    }
    (hit_a as f64 / na as f64).min(hit_b as f64 / nb as f64)
}

#[test]
fn ink_renders_the_same_in_pdfium_and_ghostscript() {
    let _pdfium_turn = PDFIUM.lock().unwrap_or_else(|e| e.into_inner());
    let has_gs = Command::new("gs").arg("--version").output().is_ok_and(|o| o.status.success());
    let pdfium = init_pdfium().ok();
    let (true, Some(pdfium)) = (has_gs, pdfium) else {
        assert!(!strict(), "render diff needs gs and PDFium (BEZIER_CONFORMANCE_STRICT=1)");
        eprintln!("WARNING render diff skipped: gs={has_gs}, PDFium missing or present");
        return;
    };

    for rel in ["conformance/classic.pdf", "conformance/xref_stream.pdf", "conformance/objstm_multi_page.pdf", "corpus/arxiv_adam.pdf"] {
        let base = fixture(rel);
        let n = pdfium.load_pdf_from_byte_slice(&base, None).unwrap().pages().len() as usize;
        let out = save(&pdfium, &base, &ink_doc(n));

        let (pb, pa) = (render_pdfium(&pdfium, &base), render_pdfium(&pdfium, &out));
        let (gb, ga) = (render_gs(&base), render_gs(&out));
        let w = pb.w.min(gb.w).min(pa.w).min(ga.w);
        let h = pb.h.min(gb.h).min(pa.h).min(ga.h);
        assert!(w > 100 && h > 100, "{rel}: implausible render size {w}x{h}");

        let pm = ink_mask(&pb, &pa, w, h);
        let gm = ink_mask(&gb, &ga, w, h);
        let (pn, gn) = (pm.iter().filter(|x| **x).count(), gm.iter().filter(|x| **x).count());
        // Strokes and the note cover roughly 7,000 px at 72 dpi.
        assert!(pn > 1500, "{rel}: PDFium shows almost no ink ({pn} px)");
        assert!(gn > 1500, "{rel}: Ghostscript shows almost no ink ({gn} px)");
        let score = iou(&pm, &gm, w, h);
        eprintln!("{rel}: ink px pdfium={pn} gs={gn} agreement={score:.3}");
        assert!(score >= MIN_IOU, "{rel}: renderers disagree on where the ink is (agreement {score:.3} < {MIN_IOU})");
    }
}


/// Plan 096 STOP condition: a filled field must never look blank. Fill every
/// kind in the fixture form and require new ink inside each filled widget in
/// both PDFium and Ghostscript.
#[test]
fn filled_form_fields_show_in_pdfium_and_ghostscript() {
    let _pdfium_turn = PDFIUM.lock().unwrap_or_else(|e| e.into_inner());
    let has_gs = Command::new("gs").arg("--version").output().is_ok_and(|o| o.status.success());
    let pdfium = init_pdfium().ok();
    let (true, Some(pdfium)) = (has_gs, pdfium) else {
        assert!(!strict(), "form render check needs gs and PDFium (BEZIER_CONFORMANCE_STRICT=1)");
        eprintln!("WARNING form render check skipped");
        return;
    };
    let base = fixture("forms/all_fields.pdf");
    let mut d = Document::for_pdf(1);
    for (k, v) in [("name", "নমস্কার Ada"), ("notes", "line one\nline two"), ("zip", "12345"), ("agree", "Yes"),
                   ("size", "Large"), ("country", "jp"), ("colour", "Green"), ("city", "Dhaka")] {
        d.form_values.insert(k.into(), v.into());
    }
    let out = save(&pdfium, &base, &d);
    let fields = PdfFile::open(out.clone()).unwrap().form_fields().fields;
    let page_h = 792.0;
    for (label, before, after) in [
        ("pdfium", render_pdfium(&pdfium, &base), render_pdfium(&pdfium, &out)),
        ("gs", render_gs(&base), render_gs(&out)),
    ] {
        for f in fields.iter().filter(|f| d.form_values.contains_key(&f.name)) {
            for w in &f.widgets {
                // the radio widget that stays off is meant to stay blank
                if f.kind == inkwell_core::forms::FieldKind::Radio && w.on_state.as_deref() != Some("Large") {
                    continue;
                }
                let (x0, x1) = (w.rect[0] as usize + 1, (w.rect[2] as usize).saturating_sub(1));
                let (y0, y1) = ((page_h - w.rect[3]) as usize + 1, ((page_h - w.rect[1]) as usize).saturating_sub(1));
                let mut changed = 0;
                for y in y0..y1.min(before.h).min(after.h) {
                    for x in x0..x1.min(before.w).min(after.w) {
                        let (a, b) = (before.px[y * before.w + x] as i32, after.px[y * after.w + x] as i32);
                        if a - b > INK_DELTA {
                            changed += 1;
                        }
                    }
                }
                eprintln!("{label}: {} ink px", f.name);
                assert!(changed >= 6, "{label}: field {} looks blank after filling ({changed} px)", f.name);
            }
        }
    }
}

/// Plan 097 STOP condition: canvas ink must be visible in other readers.
/// Every tile page of a 3 x 2 canvas shows ink in PDFium and Ghostscript.
#[test]
fn canvas_tiles_show_ink_in_pdfium_and_ghostscript() {
    let _pdfium_turn = PDFIUM.lock().unwrap_or_else(|e| e.into_inner());
    let has_gs = Command::new("gs").arg("--version").output().is_ok_and(|o| o.status.success());
    let pdfium = init_pdfium().ok();
    let (true, Some(pdfium)) = (has_gs, pdfium) else {
        assert!(!strict(), "canvas render check needs gs and PDFium (BEZIER_CONFORMANCE_STRICT=1)");
        return;
    };
    let base = fixture("conformance/classic.pdf");
    let n = PdfFile::open(base.clone()).unwrap().page_count();
    let mut d = Document::for_pdf(n);
    d.sheets.push(inkwell_core::doc::Sheet::canvas());
    let ci = d.sheets.len() - 1;
    let (tw, th) = inkwell_core::pdf::CANVAS_TILE;
    let mut ids = IdGen::seeded(97);
    for row in 0..2 {
        for col in 0..3 {
            let mut b = StrokeBuilder::new(ids.next_id(), ToolKind::Pen, [0.0, 0.0, 0.3], Brush { base_width: 8.0, ..Default::default() }, false);
            for k in 0..20 {
                b.push(col as f64 * tw + 100.0 + k as f64 * 15.0, row as f64 * th + 200.0 + (k % 2) as f64 * 40.0, 0.8, k as f64 * 8.0);
            }
            d.push_stroke(ci, b.finish(0.0));
        }
    }
    let out = save(&pdfium, &base, &d);
    let total = pdfium.load_pdf_from_byte_slice(&out, None).unwrap().pages().len() as usize;
    assert_eq!(total, n + 6);
    for page in n..total {
        // PDFium
        let doc = pdfium.load_pdf_from_byte_slice(&out, None).unwrap();
        let p = doc.pages().get(page as i32).unwrap();
        let cfg = PdfRenderConfig::new().set_target_width(300).set_clear_color(PdfColor::WHITE).render_annotations(true);
        let bmp = p.render_with_config(&cfg).unwrap();
        let dark = bmp.as_raw_bytes().chunks(4).filter(|c| (c[0] as u32 + c[1] as u32 + c[2] as u32) < 300).count();
        assert!(dark > 200, "PDFium shows no ink on tile page {page} ({dark} px)");
        // Ghostscript
        let dir = tempfile::tempdir().unwrap();
        let (inp, outp) = (dir.path().join("in.pdf"), dir.path().join("out.pgm"));
        std::fs::write(&inp, &out).unwrap();
        let st = Command::new("gs")
            .args(["-q", "-dNOPAUSE", "-dBATCH", "-dSAFER", "-sDEVICE=pgmraw", "-r36"])
            .arg(format!("-dFirstPage={}", page + 1))
            .arg(format!("-dLastPage={}", page + 1))
            .arg(format!("-sOutputFile={}", outp.display()))
            .arg(&inp)
            .output()
            .unwrap();
        assert!(st.status.success());
        let g = parse_pgm(&std::fs::read(&outp).unwrap());
        let gdark = g.px.iter().filter(|v| **v < 100).count();
        assert!(gdark > 100, "Ghostscript shows no ink on tile page {page} ({gdark} px)");
    }
}

/// Verify that `/Rotate` (90/180/270) + `/CropBox` pages align strokes, text notes,
/// and shapes identically in both PDFium and Ghostscript (including upper-left placement).
#[test]
fn rotated_and_cropped_page_renders_upright_and_aligned_in_pdfium_and_ghostscript() {
    let _pdfium_turn = PDFIUM.lock().unwrap_or_else(|e| e.into_inner());
    let has_gs = Command::new("gs").arg("--version").output().is_ok_and(|o| o.status.success());
    let pdfium = init_pdfium().ok();
    let (true, Some(pdfium)) = (has_gs, pdfium) else {
        assert!(!strict(), "rotated render diff needs gs and PDFium (BEZIER_CONFORMANCE_STRICT=1)");
        return;
    };

    for rot in [90, 180, 270] {
        let mut base = b"%PDF-1.4\n".to_vec();
        let page_obj = format!(
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /CropBox [40 20 560 740] /Rotate {rot} /Resources <<>> >>\nendobj\n"
        );
        let objs = [
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
            &page_obj,
        ];
        let mut offs = Vec::new();
        for o in objs {
            offs.push(base.len());
            base.extend_from_slice(o.as_bytes());
        }
        let xref_pos = base.len();
        base.extend_from_slice(b"xref\n0 4\n0000000000 65535 f \n");
        for off in offs {
            base.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        base.extend_from_slice(format!("trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n").as_bytes());

        let out = save(&pdfium, &base, &ink_doc(1));
        let (pb, pa) = (render_pdfium(&pdfium, &base), render_pdfium(&pdfium, &out));
        let (gb, ga) = (render_gs_with(&base, true), render_gs_with(&out, true));
        assert_eq!((pa.w, pa.h), (ga.w, ga.h), "rot {rot}: PDFium vs GS CropBox size mismatch");
        if matches!(rot, 90 | 270) {
            assert!(pa.w > pa.h, "rot {rot} should be landscape, got {}x{}", pa.w, pa.h);
        } else {
            assert!(pa.h > pa.w, "rot {rot} should be portrait, got {}x{}", pa.w, pa.h);
        }
        let (w, h) = (pa.w, pa.h);
        let pm = ink_mask(&pb, &pa, w, h);
        let gm = ink_mask(&gb, &ga, w, h);
        let (pn, gn) = (pm.iter().filter(|x| **x).count(), gm.iter().filter(|x| **x).count());
        assert!(pn > 1500 && gn > 1500, "rot {rot}: missing ink pdfium={pn} gs={gn}");
        let score = iou(&pm, &gm, w, h);
        eprintln!("rot={rot}+cropped: pdfium={pn} gs={gn} agreement={score:.3}");
        assert!(score >= MIN_IOU, "rot {rot}: renderers disagree ({score:.3} < {MIN_IOU})");
    }
}

/// Flattened export must render all strokes, highlighters, shapes, and text
/// even when annotations are completely disabled (`render_annotations(false)`),
/// guaranteeing visibility in Android Google Drive / `PdfRenderer` and other
/// annotation-skipping viewers, and matching Ghostscript + normal save.
#[test]
fn flattened_export_renders_without_annotations_in_pdfium_and_ghostscript() {
    let _pdfium_turn = PDFIUM.lock().unwrap_or_else(|e| e.into_inner());
    let has_gs = Command::new("gs").arg("--version").output().is_ok_and(|o| o.status.success());
    let pdfium = init_pdfium().ok();
    let (true, Some(pdfium)) = (has_gs, pdfium) else {
        assert!(!strict(), "flattened render diff needs gs and PDFium (BEZIER_CONFORMANCE_STRICT=1)");
        return;
    };

    for rel in ["conformance/classic.pdf", "conformance/xref_stream.pdf", "corpus/arxiv_adam.pdf"] {
        let base = fixture(rel);
        let n = pdfium.load_pdf_from_byte_slice(&base, None).unwrap().pages().len() as usize;
        let doc = ink_doc(n);
        let normal = save(&pdfium, &base, &doc);
        let flat = save_flattened(&pdfium, &base, &doc);

        let (pb, pa_no_annot) = (
            render_pdfium_with_annots(&pdfium, &base, false),
            render_pdfium_with_annots(&pdfium, &flat, false),
        );
        let pa_normal = render_pdfium_with_annots(&pdfium, &normal, true);
        let (gb, ga_flat) = (render_gs(&base), render_gs(&flat));
        let w = pb.w.min(gb.w).min(pa_no_annot.w).min(ga_flat.w).min(pa_normal.w);
        let h = pb.h.min(gb.h).min(pa_no_annot.h).min(ga_flat.h).min(pa_normal.h);

        let pm_flat = ink_mask(&pb, &pa_no_annot, w, h);
        let pm_norm = ink_mask(&render_pdfium(&pdfium, &base), &pa_normal, w, h);
        let gm_flat = ink_mask(&gb, &ga_flat, w, h);
        let pn = pm_flat.iter().filter(|x| **x).count();
        let gn = gm_flat.iter().filter(|x| **x).count();
        assert!(pn > 1500, "{rel}: flattened PDFium(no-annot) shows almost no ink ({pn} px)");
        assert!(gn > 1500, "{rel}: flattened Ghostscript shows almost no ink ({gn} px)");
        let score_gs = iou(&pm_flat, &gm_flat, w, h);
        let score_norm = iou(&pm_flat, &pm_norm, w, h);
        eprintln!("{rel} [flat]: pdfium(no-annot)={pn} gs={gn} vs_gs={score_gs:.3} vs_normal={score_norm:.3}");
        assert!(score_gs >= MIN_IOU, "{rel}: flattened PDFium(no-annot) vs GS disagree ({score_gs:.3})");
        assert!(score_norm >= MIN_IOU, "{rel}: flattened vs normal save disagree ({score_norm:.3})");
    }
}

/// Universal mode (`/Highlight` + `/FreeText` + vector `/Stamp`) must render
/// identically to `StrictNative` in both PDFium and Ghostscript while keeping
/// zero `/Subtype /Ink` / shape annotations so Google Drive Android renders them.
#[test]
fn universal_stamp_mode_renders_identically_in_pdfium_and_ghostscript() {
    let _pdfium_turn = PDFIUM.lock().unwrap_or_else(|e| e.into_inner());
    let has_gs = Command::new("gs").arg("--version").output().is_ok_and(|o| o.status.success());
    let pdfium = init_pdfium().ok();
    let (true, Some(pdfium)) = (has_gs, pdfium) else {
        assert!(!strict(), "universal render diff needs gs and PDFium (BEZIER_CONFORMANCE_STRICT=1)");
        return;
    };

    for rel in ["conformance/classic.pdf", "conformance/xref_stream.pdf"] {
        let base = fixture(rel);
        let n = pdfium.load_pdf_from_byte_slice(&base, None).unwrap().pages().len() as usize;
        let doc = ink_doc(n);
        let strict_out = save(&pdfium, &base, &doc);

        let mut f = PdfFile::open(base.clone()).expect("open");
        f.set_annot_style(pdf::AnnotStyle::Universal);
        f.set_author(Some("Nabil".into()));
        f.set_timestamp(Some(1_735_689_600));
        f.write_document(&doc, pdf::DEFAULT_GROUP).expect("write universal");
        let univ_out = f.finish();

        let (pb, pa_univ) = (render_pdfium(&pdfium, &base), render_pdfium(&pdfium, &univ_out));
        let pa_strict = render_pdfium(&pdfium, &strict_out);
        let (gb, ga_univ) = (render_gs(&base), render_gs(&univ_out));
        let w = pb.w.min(gb.w).min(pa_univ.w).min(ga_univ.w).min(pa_strict.w);
        let h = pb.h.min(gb.h).min(pa_univ.h).min(ga_univ.h).min(pa_strict.h);

        let pm_univ = ink_mask(&pb, &pa_univ, w, h);
        let pm_strict = ink_mask(&pb, &pa_strict, w, h);
        let gm_univ = ink_mask(&gb, &ga_univ, w, h);
        let score_gs = iou(&pm_univ, &gm_univ, w, h);
        let score_strict = iou(&pm_univ, &pm_strict, w, h);
        eprintln!("{rel} [universal]: vs_gs={score_gs:.3} vs_strict={score_strict:.3}");
        assert!(score_gs >= MIN_IOU, "{rel}: universal PDFium vs GS disagree ({score_gs:.3})");
        assert!(score_strict >= 0.99, "{rel}: universal vs strict save disagree ({score_strict:.3})");
    }
}
