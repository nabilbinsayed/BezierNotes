//! Reproducible Rust core performance benchmark for BezierNotes:
//! - Ink RDP simplification (`ink::simplify`)
//! - Ribbon geometry generation (`ink::ribbon_path`)
//! - Incremental PDF save (`PdfFile::open` + `write_document` + `finish`) with 1,000 strokes + image
//! - Sidecar encode & decode (`doc::encode_sidecar`, `pdf::read_sidecar`)
//! - Reconcile on open (`PdfFile::reconcile_with_live_annots`)
//!
//! Run: `cargo run --release -q -p inkwell-core --example bench_core`

use std::time::Instant;

use inkwell_core::doc::{Document, ImageObject};
use inkwell_core::ink::{ribbon_path, simplify, Brush, IdGen, Sample, Stroke, ToolKind};
use inkwell_core::pdf::{self, PdfFile};

fn make_strokes(count: usize, samples_per_stroke: usize) -> Vec<Stroke> {
    let mut ids = IdGen::seeded(0xC0FF_EE42);
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let mut samples = Vec::with_capacity(samples_per_stroke);
        let row = (i / 25) as f64;
        let col = (i % 25) as f64;
        let x0 = 36.0 + col * 20.0;
        let y0 = 36.0 + row * 18.0;
        for k in 0..samples_per_stroke {
            let t = k as f64;
            let x = x0 + t * 0.65;
            let y = y0 + (t * 0.35).sin() * 4.2 + (t * 0.11).cos() * 1.5;
            let p = 0.35 + 0.45 * (t * 0.17).sin().abs();
            samples.push(Sample::new(x, y, p, t * 4.0));
        }
        out.push(Stroke {
            id: ids.next_id(),
            kind: if i % 10 == 0 { ToolKind::Highlighter } else { ToolKind::Pen },
            rgb: [0.1, 0.15, 0.25],
            brush: Brush {
                base_width: if i % 10 == 0 { 14.0 } else { 2.2 },
                gamma: 1.0,
                min_ratio: if i % 10 == 0 { 1.0 } else { 0.30 },
            },
            samples,
        });
    }
    out
}

fn median_ms<F: FnMut()>(iters: usize, mut f: F) -> f64 {
    f(); // warmup
    let mut times = Vec::with_capacity(iters);
    for _ in 0..iters {
        let t0 = Instant::now();
        f();
        times.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    times.sort_by(|a, b| a.total_cmp(b));
    times[times.len() / 2]
}

fn main() {
    let base = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/lecture.pdf"
    ))
    .expect("read fixture lecture.pdf");

    let strokes_1k = make_strokes(1000, 48);

    // 1. RDP simplification on 1,000 strokes (48 samples each)
    let mut simplified_total = 0usize;
    let simplify_ms = median_ms(7, || {
        let mut tot = 0;
        for s in &strokes_1k {
            tot += simplify(&s.samples, 0.06).len();
        }
        simplified_total = tot;
    });

    // 2. Ribbon path generation on 1,000 strokes
    let mut cmd_total = 0usize;
    let ribbon_ms = median_ms(7, || {
        let mut tot = 0;
        for s in &strokes_1k {
            tot += ribbon_path(s, 16).len();
        }
        cmd_total = tot;
    });

    // 3. Build a realistic 1,000-stroke annotated Document
    let page_count = PdfFile::open(base.clone()).expect("open").page_count();
    let mut doc = Document::for_pdf(page_count);
    for (i, s) in strokes_1k.iter().enumerate() {
        let sheet = i % page_count.max(1);
        doc.push_stroke(sheet, s.clone());
    }
    // Tiny valid 1x1 PNG data URL (plus realistic save flow)
    doc.push_image(
        0,
        ImageObject {
            id: "img_bench_1".into(),
            sheet: 0,
            x: 50.0,
            y: 50.0,
            width: 120.0,
            height: 80.0,
            data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==".into(),
            ..Default::default()
        },
    );

    // 4. Sidecar encode
    let mut sidecar_len = 0usize;
    let sidecar_encode_ms = median_ms(7, || {
        let buf = inkwell_core::doc::encode_sidecar(&doc);
        sidecar_len = buf.len();
    });

    // 5. Full incremental PDF save (PdfFile::open + write_document + finish)
    let mut saved_bytes = Vec::new();
    let save_ms = median_ms(5, || {
        let mut pf = PdfFile::open(base.clone()).expect("open");
        pf.write_document(&doc, pdf::DEFAULT_GROUP).expect("write");
        saved_bytes = pf.finish();
    });

    // 6. Sidecar read + reconcile on saved PDF
    let read_sidecar_ms = median_ms(7, || {
        let st = pdf::read_sidecar(&saved_bytes).expect("read_sidecar");
        assert!(matches!(st, pdf::SidecarStatus::Ok(_)));
    });

    let reconcile_ms = median_ms(5, || {
        let st = pdf::read_sidecar(&saved_bytes).expect("read_sidecar");
        let pdf::SidecarStatus::Ok(d) = st else { panic!("expected Ok") };
        let pf = PdfFile::open(saved_bytes.clone()).expect("open saved");
        let (rec, _) = pf.reconcile_with_live_annots(Some(d));
        assert_eq!(rec.stroke_count(), 1000);
    });

    println!(
        "{{\n  \"simplify_1k_ms\": {:.3},\n  \"simplify_pts\": {},\n  \"ribbon_path_1k_ms\": {:.3},\n  \"ribbon_cmds\": {},\n  \"sidecar_encode_1k_ms\": {:.3},\n  \"sidecar_bytes\": {},\n  \"pdf_save_1k_ms\": {:.3},\n  \"pdf_saved_bytes\": {},\n  \"read_sidecar_1k_ms\": {:.3},\n  \"reconcile_1k_ms\": {:.3}\n}}",
        simplify_ms,
        simplified_total,
        ribbon_ms,
        cmd_total,
        sidecar_encode_ms,
        sidecar_len,
        save_ms,
        saved_bytes.len(),
        read_sidecar_ms,
        reconcile_ms,
    );
}
