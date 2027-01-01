use inkwell_core::codec;
use inkwell_core::doc::{Document, SheetKind};
use inkwell_core::ink::*;
use inkwell_core::pdf::{self, PdfFile, SidecarStatus};
use inkwell_core::wal::{self, FlushPolicy, FlushReason, FlushSignals, Wal, WalEntry};

fn fixture() -> Vec<u8> {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/lecture.pdf");
    std::fs::read(p).unwrap_or_else(|e| panic!("run tools/make_fixture.py first: {e}"))
}

/// A handwriting-like stroke with a realistic pressure envelope.
///
/// `seed` varies the shape AND the pressure profile per stroke. Real handwriting
/// never repeats the same envelope; synthetic data that does will understate how
/// many distinct pressure values a document actually contains.
fn synth_seeded(id: u128, y0: f64, n: usize, kind: ToolKind, seed: u32) -> Stroke {
    let brush = Brush {
        base_width: if kind == ToolKind::Highlighter { 14.0 } else { 2.6 },
        gamma: 0.85 + (seed % 5) as f64 * 0.09,
        ..Default::default()
    };
    let s = seed as f64;
    let mut b = StrokeBuilder::new(id, kind, [0.1, 0.1, 0.3], brush, true);
    for i in 0..n {
        let t = i as f64 / (n - 1) as f64;
        let x = 70.0 + t * (380.0 + s * 11.0);
        let y = y0 + 6.0 * (t * (23.0 + s)).sin() + 2.5 * (t * (57.0 + s * 3.0)).sin();
        // asymmetric envelope + per-stroke ripple: no two strokes share a curve
        let env = (std::f64::consts::PI * t.powf(0.8 + s * 0.03)).sin().powf(0.55);
        let ripple = 0.88 + 0.12 * (t * (9.0 + s * 1.7) + s).sin();
        let p = env * ripple * 0.95 + 0.04;
        b.push(x, y, p.clamp(0.02, 1.0), i as f64 * 4.3);
    }
    b.finish(0.0)
}

fn synth(id: u128, y0: f64, n: usize, kind: ToolKind) -> Stroke {
    synth_seeded(id, y0, n, kind, 1)
}

/// Distinct pressure levels across a document, at 10-bit resolution.
fn pressure_levels(d: &Document) -> usize {
    d.sheets
        .iter()
        .flat_map(|s| s.strokes())
        .flat_map(|s| s.samples.iter())
        .map(|s| (s.p * 1024.0) as u16)
        .collect::<std::collections::HashSet<_>>()
        .len()
}

fn sample_doc(n_strokes: usize) -> Document {
    let mut d = Document::for_pdf(1);
    d.device = inkwell_core::doc::DeviceInfo {
        model: "Huion H640P".into(),
        report_hz: 233.0,
        tilt: false,
    };
    let mut ids = IdGen::seeded(0xC0FFEE);
    for i in 0..n_strokes {
        let kind = if i == 0 { ToolKind::Highlighter } else { ToolKind::Pen };
        d.push_stroke(0, synth_seeded(ids.next_id(), 700.0 - i as f64 * 26.0, 260, kind, i as u32 + 1));
    }
    d.generation = 1;
    d
}

// ===========================================================================
// codec
// ===========================================================================

#[test]
fn codec_roundtrips_within_quantisation_error() {
    let doc = sample_doc(6);
    let strokes: Vec<Stroke> = doc.sheets[0].strokes().cloned().collect();
    let bytes = codec::encode(&strokes);
    let back = codec::decode(&bytes).expect("decode");

    assert_eq!(back.len(), strokes.len());
    for (a, b) in strokes.iter().zip(&back) {
        assert_eq!(a.id, b.id, "stroke identity must survive exactly");
        assert_eq!(a.kind, b.kind);
        assert_eq!(a.samples.len(), b.samples.len());
        for (x, y) in a.samples.iter().zip(&b.samples) {
            assert!((x.x - y.x).abs() <= 1.0 / codec::QUANT, "x drift {} vs {}", x.x, y.x);
            assert!((x.y - y.y).abs() <= 1.0 / codec::QUANT, "y drift");
            assert!((x.p - y.p).abs() <= 1.0 / codec::PQUANT + 1e-9, "pressure drift");
            assert!((x.t - y.t).abs() <= 1.0 / codec::TQUANT, "time drift");
        }
    }
}

#[test]
fn codec_rejects_garbage_instead_of_panicking() {
    assert!(codec::decode(b"").is_err());
    assert!(codec::decode(b"NOPE").is_err());
    let mut v = codec::encode(&[synth(1, 500.0, 20, ToolKind::Pen)]);
    v[4] = 99; // bogus version
    assert!(codec::decode(&v).is_err());
    let good = codec::encode(&[synth(1, 500.0, 200, ToolKind::Pen)]);
    for cut in [6, 30, good.len() / 2, good.len() - 1] {
        assert!(codec::decode(&good[..cut]).is_err(), "truncation at {cut} must error");
    }
}

#[test]
fn codec_rejects_overflowing_varint_and_bounds_allocation() {
    // 10 consecutive bytes with MSB set (varint shift overflow >= 64 bits)
    let bad_varint = [0xFF; 10];
    let mut pos = 0;
    assert!(codec::get_uvarint(&bad_varint, &mut pos).is_err());

    // Shift == 63 with payload > 1
    let bad_shift63 = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02];
    let mut pos2 = 0;
    assert!(codec::get_uvarint(&bad_shift63, &mut pos2).is_err());
}

#[test]
fn pdfobj_skip_value_bounds_checks_and_clamps() {
    use inkwell_core::pdfobj::skip_value;

    // Trailing backslash inside string
    let trailing_escape = b"(\\ ";
    assert!(skip_value(trailing_escape, 0) <= trailing_escape.len());

    // Unterminated dict
    let unterminated_dict = b"<< /Key 123";
    assert!(skip_value(unterminated_dict, 0) <= unterminated_dict.len());

    // Unterminated hex string
    let unterminated_hex = b"<ABC";
    assert!(skip_value(unterminated_hex, 0) <= unterminated_hex.len());

    // Unterminated array
    let unterminated_arr = b"[ 1 2 3";
    assert!(skip_value(unterminated_arr, 0) <= unterminated_arr.len());

    // Abrupt end after slash
    let slash = b"/";
    assert!(skip_value(slash, 0) <= slash.len());
}

#[test]
fn codec_size_is_about_four_bytes_per_sample() {
    let doc = sample_doc(10);
    let strokes: Vec<Stroke> = doc.sheets[0].strokes().cloned().collect();
    let n: usize = strokes.iter().map(|s| s.samples.len()).sum();
    let raw = codec::encode(&strokes).len();
    let per = raw as f64 / n as f64;
    println!("codec: {n} samples -> {raw} bytes ({per:.2} bytes/sample, uncompressed)");
    assert!(per < 6.0, "codec regressed to {per:.2} bytes/sample");
    // extrapolate a genuinely dense page
    let page_kb = per * 60_000.0 / 1024.0;
    println!("  a densely handwritten page (60k samples) ~= {page_kb:.0} KB before zlib");
    assert!(page_kb < 400.0);
}

// ===========================================================================
// ink maths
// ===========================================================================

#[test]
fn ribbon_width_tracks_pressure() {
    let b = Brush::default();
    assert!(b.width_for(1.0) > b.width_for(0.5));
    assert!(b.width_for(0.5) > b.width_for(0.0));
    assert!(b.width_for(0.0) > 0.0, "zero pressure must still have a hairline");

    let s = synth(1, 500.0, 200, ToolKind::Pen);
    let poly = ribbon_outline(&s, 8);
    assert!(poly.len() > s.samples.len(), "outline has both sides plus caps");
    // the ribbon must be measurably thicker in the middle than at the ends
    let mid = s.samples[s.samples.len() / 2];
    let end = s.samples[1];
    assert!(s.brush.width_for(mid.p) > s.brush.width_for(end.p) * 1.5);
}

#[test]
fn single_sample_stroke_renders_as_a_dot_not_nothing() {
    let mut b = StrokeBuilder::new(1, ToolKind::Pen, [0.0; 3], Brush::default(), false);
    b.push(10.0, 10.0, 0.8, 0.0);
    let s = b.finish(0.0);
    let poly = ribbon_outline(&s, 8);
    assert!(poly.len() > 8, "a tap must still produce a fillable shape");
}

#[test]
fn empty_stroke_is_harmless() {
    let s = Stroke::new(1, ToolKind::Pen, [0.0; 3], Brush::default());
    assert!(ribbon_outline(&s, 8).is_empty());
    assert!(s.bbox().is_none());
}

#[test]
fn warmup_suppresses_the_pen_down_pressure_spike() {
    let mut b = StrokeBuilder::new(1, ToolKind::Pen, [0.0; 3], Brush::default(), false);
    b.push(0.0, 0.0, 1.0, 0.0); // tablet lies on entry
    b.push(1.0, 0.0, 1.0, 4.3);
    b.push(2.0, 0.0, 1.0, 8.6);
    let s = b.finish(0.0);
    assert!(s.samples[0].p < 0.4, "first sample must be clamped, was {}", s.samples[0].p);
    assert!(s.samples[2].p > s.samples[0].p, "pressure must then be allowed to rise");
}

#[test]
fn simplify_keeps_endpoints_and_reduces_points() {
    let s = synth(1, 500.0, 600, ToolKind::Pen);
    let before = s.samples.len();
    let after = simplify(&s.samples, 0.4);
    assert!(after.len() < before, "{} -> {}", before, after.len());
    assert_eq!(after.first().unwrap().x, s.samples.first().unwrap().x);
    assert_eq!(after.last().unwrap().x, s.samples.last().unwrap().x);
    println!("simplify: {before} -> {} points", after.len());
}

#[test]
fn one_euro_smooths_noise_but_tracks_the_signal() {
    let mut f = OneEuro::default();
    let mut out = Vec::new();
    for i in 0..400 {
        let t = i as f64 * 4.3;
        let noise = if i % 2 == 0 { 1.4 } else { -1.4 };
        out.push(f.filter(i as f64 * 0.5 + noise, t));
    }
    // jitter must shrink
    let raw_jitter = 2.8;
    let filt: f64 = out.windows(3).map(|w| (w[1] - (w[0] + w[2]) / 2.0).abs()).sum::<f64>()
        / (out.len() - 2) as f64;
    assert!(filt < raw_jitter / 2.0, "filtered jitter {filt:.3} not much better than raw");
    // and it must still be following the ramp, not stuck
    assert!(out[399] > out[100], "filter lost the signal");
}

// ===========================================================================
// PDF: the three layers
// ===========================================================================

#[test]
fn appending_preserves_the_original_bytes_exactly() {
    let orig = fixture();
    let mut f = PdfFile::open(orig.clone()).unwrap();
    f.write_document(&sample_doc(6), pdf::DEFAULT_GROUP).unwrap();
    let out = f.finish();

    assert!(out.len() > orig.len());
    assert_eq!(&out[..orig.len()], &orig[..], "append-only guarantee violated");
    assert!(out.ends_with(b"%%EOF\n"));
}

#[test]
fn sidecar_survives_the_pdf_round_trip() {
    let mut f = PdfFile::open(fixture()).unwrap();
    let doc = sample_doc(8);
    f.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let out = f.finish();

    match pdf::read_sidecar(&out).unwrap() {
        SidecarStatus::Ok(back) => {
            assert_eq!(back.stroke_count(), doc.stroke_count());
            assert_eq!(back.sample_count(), doc.sample_count());
            assert_eq!(back.device.model, "Huion H640P");
            assert!(!back.device.tilt, "H640P has no tilt; must not be invented");
            assert!(matches!(back.sheets[0].kind, SheetKind::BoundedPage { source_pdf_page: 0 }));
            // Pressure must survive the round trip essentially intact. Asserting
            // a *ratio* against the source rather than an absolute count keeps
            // this honest regardless of how varied the test data happens to be.
            let src = pressure_levels(&doc);
            let got = pressure_levels(&back);
            println!("pressure levels: {src} in -> {got} out");
            assert!(got * 100 >= src * 90, "round trip collapsed pressure: {src} -> {got}");
            assert!(got > 200, "test data too uniform to be meaningful ({got} levels)");
            let kinds: std::collections::HashSet<ToolKind> =
                back.sheets[0].strokes().map(|s| s.kind).collect();
            assert_eq!(kinds.len(), 2, "tool identity lost");
        }
        other => panic!("expected Ok sidecar, got {}", status_name(&other)),
    }
}

#[test]
fn flattened_export_is_read_only_but_still_standard_vector_pdf() {
    let mut f = PdfFile::open(fixture()).unwrap();
    let doc = sample_doc(6);
    f.write_document_flattened(&doc, pdf::DEFAULT_GROUP).unwrap();
    let out = f.finish();

    // No editable sidecar / private catalog markers survive a flattened export.
    assert_eq!(count(&out, b"/Inkw_Doc"), 0, "flattened PDF must not be editable");
    assert_eq!(count(&out, b"/EmbeddedFiles"), 0);
    assert!(matches!(pdf::read_sidecar(&out).unwrap(), SidecarStatus::Absent));

    // All vector ink is flattened directly into Page /Contents as standard
    // Form XObjects rather than left in editable /Ink annotations.
    assert_eq!(count(&out, b"/Subtype /Ink"), 0, "flattened PDF must not leave editable /Ink annotations");
    assert_eq!(count(&out, b"/Inkw_Sid"), 0, "flattened PDF must not carry /Inkw_Sid markers");
    assert!(count(&out, b"/Subtype /Form /FormType 1 /BBox [0 0 ") >= 1, "flattened ink must emit zero-origin Form XObjects");
    assert!(count(&out, b"/InkwX") >= 1, "flattened page /Resources must bind flattened Form XObjects");
}

#[test]
fn flattened_export_on_already_saved_pdf_strips_previous_sidecar_and_annots() {
    let mut f1 = PdfFile::open(fixture()).unwrap();
    let doc = sample_doc(4);
    f1.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let saved = f1.finish();
    assert!(matches!(pdf::read_sidecar(&saved).unwrap(), SidecarStatus::Ok(_)));

    let mut f2 = PdfFile::open(saved.clone()).unwrap();
    f2.write_document_flattened(&doc, pdf::DEFAULT_GROUP).unwrap();
    let flat = f2.finish();

    assert_eq!(&flat[..saved.len()], &saved[..], "must stay append-only");
    assert!(
        matches!(pdf::read_sidecar(&flat).unwrap(), SidecarStatus::Absent),
        "flattening an already-saved PDF must hide the old sidecar from the catalog"
    );
    assert!(count(&flat, b"/InkwX") >= 1, "flattened vectors must be bound in page /Resources");
}

#[test]
fn flattened_export_still_preserves_the_original_bytes() {
    let orig = fixture();
    let mut f = PdfFile::open(orig.clone()).unwrap();
    f.write_document_flattened(&sample_doc(4), pdf::DEFAULT_GROUP).unwrap();
    let out = f.finish();
    assert_eq!(&out[..orig.len()], &orig[..], "flattened export must stay append-only");
    assert!(out.ends_with(b"%%EOF\n"));
}

#[test]
fn multiple_generations_do_not_duplicate_our_objects() {
    // gen 1
    let mut f = PdfFile::open(fixture()).unwrap();
    let d1 = sample_doc(4);
    f.write_document(&d1, pdf::DEFAULT_GROUP).unwrap();
    let g1 = f.finish();

    // gen 2: user added more strokes
    let mut f = PdfFile::open(g1.clone()).unwrap();
    let mut d2 = sample_doc(9);
    d2.generation = 2;
    f.write_document(&d2, pdf::DEFAULT_GROUP).unwrap();
    let g2 = f.finish();

    assert_eq!(&g2[..g1.len()], &g1[..], "gen 2 must append, not rewrite");

    // The catalog must not accumulate duplicate private keys -- readers pick the
    // FIRST definition, so a duplicate silently serves stale data. We hit this
    // exact bug in the Python proof.
    let occurrences = count(&g2, b"/Inkw_Doc");
    assert_eq!(occurrences, 2, "one /Inkw_Doc per generation, found {occurrences}");

    match pdf::read_sidecar(&g2).unwrap() {
        SidecarStatus::Ok(back) => assert_eq!(
            back.generation, 2,
            "reader must see the NEWEST generation, not the stale first one"
        ),
        other => panic!("expected Ok, got {}", status_name(&other)),
    }
}

#[test]
fn plain_pdf_reports_absent_rather_than_failing() {
    match pdf::read_sidecar(&fixture()).unwrap() {
        SidecarStatus::Absent => {}
        other => panic!("a plain PDF must be Absent, got {}", status_name(&other)),
    }
}

#[test]
fn interop_layer_is_present_for_third_party_readers() {
    let mut f = PdfFile::open(fixture()).unwrap();
    f.write_document(&sample_doc(6), 2).unwrap(); // group=2 -> 3 annots
    let out = f.finish();
    assert_eq!(count(&out, b"/Subtype /Ink"), 3, "expected one annot per group");
    assert_eq!(count(&out, b"/AP <<"), 3, "every annot needs an appearance stream");
    assert!(count(&out, b"/InkList") == 3);
    assert!(count(&out, b"/BM /Multiply") >= 1, "highlighter needs a multiply blend");
    assert!(count(&out, b"/EmbeddedFiles") == 1);
    assert!(count(&out, b"/AFRelationship") == 1);
}

#[test]
fn malformed_xref_streams_are_refused_not_corrupted() {
    // startxref points at an xref stream with no /W and garbage data: real
    // xref streams are supported (Plan 088), broken ones must still error.
    let mut fake = b"%PDF-1.7\n1 0 obj\n<< /Type /XRef /Size 2 /Root 2 0 R >>\nstream\nx\nendstream\nendobj\n".to_vec();
    let off = fake.len();
    fake.extend_from_slice(format!("startxref\n{off}\n%%EOF\n").as_bytes());
    assert!(PdfFile::open(fake).is_err(), "must not silently accept a malformed xref stream");
}

// ===========================================================================
// crash safety
// ===========================================================================

#[test]
fn torn_write_recovers_to_the_previous_generation() {
    let mut f = PdfFile::open(fixture()).unwrap();
    f.write_document(&sample_doc(4), pdf::DEFAULT_GROUP).unwrap();
    let g1 = f.finish();

    let mut f = PdfFile::open(g1.clone()).unwrap();
    let mut d2 = sample_doc(9);
    d2.generation = 2;
    f.write_document(&d2, pdf::DEFAULT_GROUP).unwrap();
    let g2 = f.finish();

    // simulate power loss at many points inside generation 2
    for frac in [0.05, 0.25, 0.5, 0.75, 0.95, 0.999] {
        let cut = g1.len() + ((g2.len() - g1.len()) as f64 * frac) as usize;
        let torn = &g2[..cut];
        let rec = pdf::recover_truncated(torn).expect("recovery must find an EOF");
        assert_eq!(rec, &g1[..], "recovery at {frac} did not land on gen 1");
        match pdf::read_sidecar(rec).unwrap() {
            SidecarStatus::Ok(d) => assert_eq!(d.stroke_count(), 4, "gen 1 ink must survive"),
            other => panic!("recovered file unreadable: {}", status_name(&other)),
        }
    }
}

// ===========================================================================
// WAL
// ===========================================================================

#[test]
fn wal_replays_every_intact_record() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("doc.wal");
    let mut w = Wal::open(&p).unwrap();
    let strokes: Vec<Stroke> = (0..12).map(|i| synth(i as u128 + 1, 400.0, 120, ToolKind::Pen)).collect();
    for (i, s) in strokes.iter().enumerate() {
        w.append(&WalEntry::Added { sheet: i % 2, stroke: s.clone() }).unwrap();
    }
    w.append(&WalEntry::Removed(strokes[3].id)).unwrap();
    w.append(&WalEntry::PageInserted { index: 1, width_pt: 595.0, height_pt: 842.0 }).unwrap();

    let back = Wal::replay(&p).unwrap();
    assert_eq!(back.len(), 14);
    match &back[0] {
        WalEntry::Added { sheet, stroke } => {
            assert_eq!(*sheet, 0);
            assert_eq!(stroke.id, strokes[0].id);
        }
        _ => panic!("wrong entry kind"),
    }
    match &back[1] {
        WalEntry::Added { sheet, stroke } => {
            assert_eq!(*sheet, 1);
            assert_eq!(stroke.id, strokes[1].id);
        }
        _ => panic!("wrong entry kind"),
    }
    assert_eq!(back[12], WalEntry::Removed(strokes[3].id));
    assert_eq!(back[13], WalEntry::PageInserted { index: 1, width_pt: 595.0, height_pt: 842.0 });
}

#[test]
fn wal_drops_only_the_torn_final_record() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("doc.wal");
    {
        let mut w = Wal::open(&p).unwrap();
        for i in 0..6 {
            w.append(&WalEntry::Added { sheet: 0, stroke: synth(i as u128 + 1, 400.0, 90, ToolKind::Pen) }).unwrap();
        }
    }
    let full = std::fs::read(&p).unwrap();
    let intact = Wal::replay(&p).unwrap().len();
    assert_eq!(intact, 6);

    // chop bytes off the end: we must always keep 5 of 6, never lose more
    for drop in 1..40 {
        if drop >= full.len() {
            break;
        }
        let torn = &full[..full.len() - drop];
        std::fs::write(&p, torn).unwrap();
        let n = Wal::replay(&p).unwrap().len();
        assert!(n >= 5, "dropping {drop} bytes lost {} records", 6 - n);
        assert!(n <= 6);
    }
}

#[test]
fn wal_truncate_resets_after_a_successful_pdf_write() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("doc.wal");
    let mut w = Wal::open(&p).unwrap();
    w.append(&WalEntry::Added { sheet: 0, stroke: synth(1, 400.0, 50, ToolKind::Pen) }).unwrap();
    assert_eq!(Wal::replay(&p).unwrap().len(), 1);
    w.truncate().unwrap();
    assert_eq!(Wal::replay(&p).unwrap().len(), 0);
}

#[test]
fn wal_replays_all_mutation_types_including_images_text_and_pages() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("all_mutations.wal");
    let mut w = Wal::open(&p).unwrap();

    let stroke = synth(42, 300.0, 80, ToolKind::Highlighter);
    w.append(&WalEntry::Added { sheet: 2, stroke: stroke.clone() }).unwrap();
    w.append(&WalEntry::Removed(42)).unwrap();
    w.append(&WalEntry::PageInserted { index: 1, width_pt: 612.0, height_pt: 792.0 }).unwrap();
    w.append(&WalEntry::PageDeleted { index: 3 }).unwrap();
    w.append(&WalEntry::PageReordered { from_index: 0, to_index: 2 }).unwrap();
    w.append(&WalEntry::PageRotated { index: 1, clockwise: true }).unwrap();
    w.append(&WalEntry::PageDuplicated { index: 2 }).unwrap();
    w.append(&WalEntry::ImageAdded {
        sheet: 0,
        id: "img_test_1".to_string(),
        x: 100.0,
        y: 150.0,
        width: 200.0,
        height: 120.0,
        data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==".to_string(),
        layer: 0,
        above_ink: false,
        z_order: None,
        latex: None,
        latex_color: None,
        vector_ap: None,
    }).unwrap();
    w.append(&WalEntry::ImageRemoved { id: "img_test_1".to_string() }).unwrap();
    w.append(&WalEntry::TextUpsert {
        sheet: 1,
        id: "txt_test_1".to_string(),
        x: 50.0,
        y: 60.0,
        text: "Sample handwritten note".to_string(),
        font_size: 14.0,
        color: "#ff0000".to_string(),
        bold: true,
        italic: false,
        width: 150.0,
        height: 28.0,
    }).unwrap();
    w.append(&WalEntry::TextRemoved { id: "txt_test_1".to_string() }).unwrap();

    let replayed = Wal::replay(&p).unwrap();
    assert_eq!(replayed.len(), 11);
    match &replayed[0] {
        WalEntry::Added { sheet, stroke: s } => {
            assert_eq!(*sheet, 2);
            assert_eq!(s.id, 42);
            assert_eq!(s.kind, ToolKind::Highlighter);
        }
        other => panic!("expected Added, got {other:?}"),
    }
    assert_eq!(replayed[1], WalEntry::Removed(42));
    assert_eq!(replayed[2], WalEntry::PageInserted { index: 1, width_pt: 612.0, height_pt: 792.0 });
    assert_eq!(replayed[3], WalEntry::PageDeleted { index: 3 });
    assert_eq!(replayed[4], WalEntry::PageReordered { from_index: 0, to_index: 2 });
    assert_eq!(replayed[5], WalEntry::PageRotated { index: 1, clockwise: true });
    assert_eq!(replayed[6], WalEntry::PageDuplicated { index: 2 });
    match &replayed[7] {
        WalEntry::ImageAdded { id, sheet, x, .. } => {
            assert_eq!(id, "img_test_1");
            assert_eq!(*sheet, 0);
            assert_eq!(*x, 100.0);
        }
        other => panic!("expected ImageAdded, got {other:?}"),
    }
    assert_eq!(replayed[8], WalEntry::ImageRemoved { id: "img_test_1".to_string() });
    match &replayed[9] {
        WalEntry::TextUpsert { id, text, bold, .. } => {
            assert_eq!(id, "txt_test_1");
            assert_eq!(text, "Sample handwritten note");
            assert!(*bold);
        }
        other => panic!("expected TextUpsert, got {other:?}"),
    }
    assert_eq!(replayed[10], WalEntry::TextRemoved { id: "txt_test_1".to_string() });
}

#[test]
fn missing_wal_is_not_an_error() {
    assert_eq!(Wal::replay("/nonexistent/path/x.wal").unwrap().len(), 0);
}

#[test]
fn a_torn_journal_tail_does_not_hide_records_appended_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("torn.wal");
    {
        let mut w = Wal::open(&p).unwrap();
        for id in 1..=3u128 {
            w.append(&WalEntry::Added { sheet: 0, stroke: synth(id, 300.0, 40, ToolKind::Pen) }).unwrap();
        }
    }
    let full_len = std::fs::metadata(&p).unwrap().len();
    let f = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
    f.set_len(full_len - 7).unwrap();
    drop(f);

    let mut w = Wal::open(&p).unwrap();
    w.append(&WalEntry::Added { sheet: 0, stroke: synth(4, 300.0, 40, ToolKind::Pen) }).unwrap();
    w.append(&WalEntry::Added { sheet: 0, stroke: synth(5, 300.0, 40, ToolKind::Pen) }).unwrap();
    drop(w);

    let entries = Wal::replay(&p).unwrap();
    assert_eq!(entries.len(), 4);
    let ids: Vec<u128> = entries
        .iter()
        .map(|e| match e {
            WalEntry::Added { stroke, .. } => stroke.id,
            other => panic!("unexpected entry: {other:?}"),
        })
        .collect();
    assert_eq!(ids, vec![1, 2, 4, 5]);
}

#[test]
fn opening_a_journal_with_a_torn_tail_shortens_the_file_to_the_last_good_record() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("shorten.wal");
    {
        let mut w = Wal::open(&p).unwrap();
        w.append(&WalEntry::Added { sheet: 0, stroke: synth(1, 300.0, 40, ToolKind::Pen) }).unwrap();
        w.append(&WalEntry::Added { sheet: 0, stroke: synth(2, 300.0, 40, ToolKind::Pen) }).unwrap();
    }
    let len2 = std::fs::metadata(&p).unwrap().len();
    {
        let mut w = Wal::open(&p).unwrap();
        w.append(&WalEntry::Added { sheet: 0, stroke: synth(3, 300.0, 40, ToolKind::Pen) }).unwrap();
    }
    let full_len = std::fs::metadata(&p).unwrap().len();
    assert!(full_len > len2);
    let f = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
    f.set_len(full_len - 7).unwrap();
    drop(f);

    let w = Wal::open(&p).unwrap();
    drop(w);
    assert_eq!(std::fs::metadata(&p).unwrap().len(), len2);
}

#[test]
fn trimming_still_works_after_a_torn_tail_was_repaired() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("trim_after_torn.wal");
    {
        let mut w = Wal::open(&p).unwrap();
        for id in 1..=3u128 {
            w.append(&WalEntry::Added { sheet: 0, stroke: synth(id, 300.0, 40, ToolKind::Pen) }).unwrap();
        }
    }
    let full_len = std::fs::metadata(&p).unwrap().len();
    let f = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
    f.set_len(full_len - 7).unwrap();
    drop(f);

    let mut w = Wal::open(&p).unwrap();
    w.append_seq(&WalEntry::Added { sheet: 0, stroke: synth(4, 300.0, 40, ToolKind::Pen) }, 5).unwrap();
    w.append_seq(&WalEntry::Added { sheet: 0, stroke: synth(5, 300.0, 40, ToolKind::Pen) }, 6).unwrap();
    let kept = w.truncate_through(5).unwrap();
    assert_eq!(kept, 1);

    let entries = Wal::replay(&p).unwrap();
    assert_eq!(entries.len(), 1);
    match &entries[0] {
        WalEntry::Added { stroke, .. } => assert_eq!(stroke.id, 5),
        other => panic!("unexpected entry: {other:?}"),
    }
}

#[test]
fn an_intact_journal_is_not_modified_by_open() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("intact.wal");
    {
        let mut w = Wal::open(&p).unwrap();
        w.append(&WalEntry::Added { sheet: 0, stroke: synth(1, 300.0, 40, ToolKind::Pen) }).unwrap();
        w.append(&WalEntry::Added { sheet: 0, stroke: synth(2, 300.0, 40, ToolKind::Pen) }).unwrap();
    }
    let before = std::fs::read(&p).unwrap();
    let w = Wal::open(&p).unwrap();
    drop(w);
    let after = std::fs::read(&p).unwrap();
    assert_eq!(after, before);
}


// ===========================================================================
// autosave policy
// ===========================================================================

#[test]
fn flush_policy_avoids_hammering_cloud_sync() {
    let p = FlushPolicy::default();
    let dirty = FlushSignals { dirty: true, ..Default::default() };

    // actively writing: do NOT flush
    assert_eq!(p.decide(dirty, 0.5, 5.0), None);
    assert_eq!(p.decide(dirty, 3.0, 19.0), None);
    // user paused
    assert_eq!(p.decide(dirty, 21.0, 30.0), Some(FlushReason::Idle));
    // never let it go too long even while busy
    assert_eq!(p.decide(dirty, 1.0, 200.0), Some(FlushReason::MaxInterval));
    // nothing to save
    assert_eq!(p.decide(FlushSignals::default(), 999.0, 999.0), None);
    // explicit and close always win over idleness
    assert_eq!(
        p.decide(FlushSignals { dirty: true, explicit: true, ..Default::default() }, 0.0, 0.0),
        Some(FlushReason::Explicit)
    );
    assert_eq!(
        p.decide(FlushSignals { dirty: true, closing: true, ..Default::default() }, 0.0, 0.0),
        Some(FlushReason::Closing)
    );
    assert_eq!(
        p.decide(FlushSignals { dirty: true, focus_lost: true, ..Default::default() }, 0.0, 0.0),
        Some(FlushReason::FocusLost)
    );
}

#[test]
fn atomic_write_leaves_no_temp_files_and_replaces_content() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("notes.pdf");
    wal::atomic_write(&target, b"first").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"first");
    wal::atomic_write(&target, b"second-and-longer").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"second-and-longer");

    let leftovers: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.contains("inkwell-tmp"))
        .collect();
    assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");
}

#[cfg(unix)]
#[test]
fn atomic_write_keeps_the_permissions_of_the_file_it_replaces() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("private.pdf");
    std::fs::write(&target, b"old").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();

    wal::atomic_write(&target, b"new").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"new");
    let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "permissions must remain 0600");
}

#[cfg(unix)]
#[test]
fn atomic_write_through_a_symlink_updates_the_real_file_and_keeps_the_link() {
    let dir = tempfile::tempdir().unwrap();
    let real_dir = dir.path().join("real");
    std::fs::create_dir_all(&real_dir).unwrap();
    let real_file = real_dir.join("notes.pdf");
    std::fs::write(&real_file, b"old").unwrap();
    let link = dir.path().join("notes.pdf");
    std::os::unix::fs::symlink(&real_file, &link).unwrap();

    wal::atomic_write(&link, b"new").unwrap();
    assert!(
        std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink(),
        "symlink must not be replaced by a regular file"
    );
    assert_eq!(std::fs::read(&real_file).unwrap(), b"new");
    for d in [dir.path(), real_dir.as_path()] {
        let leftovers: Vec<_> = std::fs::read_dir(d)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("inkwell-tmp"))
            .collect();
        assert!(leftovers.is_empty(), "no temp files may remain in {d:?}: {leftovers:?}");
    }
}

#[test]
fn atomic_write_to_a_path_without_a_file_name_is_an_error_not_a_panic() {
    assert!(wal::atomic_write(std::path::Path::new("/"), b"x").is_err());
    assert!(wal::atomic_write(std::path::Path::new(".."), b"x").is_err());
}

#[test]
fn pdf_size_remains_compact_for_dense_strokes() {
    let base = fixture();
    let base_len = base.len();
    let mut f = PdfFile::open(base).unwrap();
    let mut doc = Document::for_pdf(1);
    let mut ids = IdGen::seeded(0xC0FFEE);
    for i in 0..100 {
        let kind = if i == 0 { ToolKind::Highlighter } else { ToolKind::Pen };
        let brush = Brush {
            base_width: if kind == ToolKind::Highlighter { 14.0 } else { 2.6 },
            gamma: 1.0,
            ..Default::default()
        };
        let mut b = StrokeBuilder::new(ids.next_id(), kind, [0.1, 0.1, 0.3], brush, true);
        for j in 0..260 {
            let t = j as f64 / 259.0;
            let x = 70.0 + t * 380.0;
            let y = 700.0 - i as f64 * 6.0 + (t * 20.0).sin() * 5.0;
            let p = 0.5 + 0.3 * (t * 10.0).sin();
            b.push(x, y, p, j as f64 * 4.0);
        }
        doc.push_stroke(0, b.finish(0.4));
    }
    f.write_document(&doc, 64).unwrap();
    let final_bytes = f.finish();
    let added_bytes = final_bytes.len() - base_len;
    println!("100 realistic handwritten strokes added only {} bytes ({:.2} KB)", added_bytes, added_bytes as f64 / 1024.0);
    assert!(added_bytes < 75 * 1024, "PDF size inflated: {} bytes added (expected < 75 KB)", added_bytes);
}

#[test]
fn test_pdf_fill_rule_uses_nonzero_winding_f() {
    let mut f = PdfFile::open(fixture()).unwrap();
    let doc = sample_doc(1);
    f.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let bytes = f.finish();

    let mut found_content = false;
    for obj_num in 1..=50 {
        if let Ok(stream_bytes) = pdf::read_stream(&bytes, obj_num) {
            if inkwell_core::pdfobj::find(&stream_bytes, b"h f Q", 0).is_some() {
                found_content = true;
            }
            assert!(
                inkwell_core::pdfobj::find(&stream_bytes, b"h f* Q", 0).is_none(),
                "Stream object {obj_num} must not contain even-odd rule 'h f* Q'"
            );
        }
    }
    assert!(found_content, "Expected appearance stream with 'h f Q' non-zero winding fill");
}

#[test]
fn test_sidecar_roundtrip_with_images_and_text() {
    let mut doc = Document::for_pdf(2);
    let mut ids = IdGen::seeded(0x1234);

    // 1. Add a stroke
    let mut b = StrokeBuilder::new(ids.next_id(), ToolKind::Pen, [0.0, 0.0, 0.0], Brush::default(), true);
    b.push(10.0, 20.0, 0.5, 0.0);
    b.push(30.0, 40.0, 0.8, 10.0);
    doc.push_stroke(0, b.finish(0.4));

    // 2. Add an image
    doc.push_image(0, inkwell_core::doc::ImageObject {
        id: "img_test_1".to_string(),
        sheet: 0,
        x: 100.0,
        y: 150.0,
        width: 200.0,
        height: 120.0,
        data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==".to_string(),
        ..Default::default()
    });

    // 3. Add a sticky note text object
    doc.upsert_text(1, inkwell_core::doc::TextObject {
        id: "txt_test_1".to_string(),
        sheet: 1,
        x: 50.0,
        y: 80.0,
        text: "Formula:\nE = mc^2".to_string(),
        font_size: 14.0,
        color: "#ff0000".to_string(),
        bold: true,
        italic: false,
        width: 120.0,
        height: 40.0,
    });

    // Encode sidecar
    let sidecar_bytes = inkwell_core::doc::encode_sidecar(&doc);
    assert!(!sidecar_bytes.is_empty());

    // Decode sidecar
    let decoded = inkwell_core::doc::decode_sidecar(&sidecar_bytes).unwrap();
    assert_eq!(decoded.sheets.len(), 2);

    // Verify stroke
    assert_eq!(decoded.sheets[0].stroke_count(), 1);

    // Verify image
    assert_eq!(decoded.sheets[0].images.len(), 1);
    let img = &decoded.sheets[0].images[0];
    assert_eq!(img.id, "img_test_1");
    assert_eq!(img.x, 100.0);
    assert_eq!(img.y, 150.0);
    assert_eq!(img.width, 200.0);
    assert_eq!(img.height, 120.0);

    // Verify text
    assert_eq!(decoded.sheets[1].text_objects.len(), 1);
    let txt = &decoded.sheets[1].text_objects[0];
    assert_eq!(txt.id, "txt_test_1");
    assert_eq!(txt.text, "Formula:\nE = mc^2");
    assert_eq!(txt.font_size, 14.0);
    assert!(txt.bold);
    assert!(!txt.italic);
}

#[test]
fn test_legacy_v1_sidecar_backwards_compatibility() {
    let skeleton = serde_json::json!({
        "generation": 1,
        "device": { "model": "test", "report_hz": 60.0, "tilt": false },
        "sheets": [
            {
                "kind": { "BoundedPage": { "source_pdf_page": 0 } },
                "layers": [{ "name": "Ink", "visible": true }]
            }
        ],
        "viewports": [{ "sheet": 0, "pan": [0.0, 0.0], "zoom": 1.0 }],
        "layer_stroke_counts": [[0]]
    });
    let json = serde_json::to_vec(&skeleton).unwrap();
    let payload = inkwell_core::codec::encode(&[]);

    let mut buf = Vec::new();
    buf.extend_from_slice(b"IWDC");
    buf.push(1); // version 1
    buf.extend_from_slice(&(json.len() as u32).to_le_bytes());
    buf.extend_from_slice(&json);
    buf.extend_from_slice(&payload);

    let decoded = inkwell_core::doc::decode_sidecar(&buf).unwrap();
    assert_eq!(decoded.sheets.len(), 1);
    assert!(decoded.sheets[0].images.is_empty());
    assert!(decoded.sheets[0].text_objects.is_empty());
}

#[test]
fn test_pdf_file_incremental_save_with_images_and_text() {
    let mut f = PdfFile::open(fixture()).unwrap();
    let mut doc = Document::for_pdf(1);
    let mut ids = IdGen::seeded(0xABCD);

    // 1. Add stroke
    let mut b = StrokeBuilder::new(ids.next_id(), ToolKind::Pen, [0.1, 0.2, 0.3], Brush::default(), true);
    b.push(50.0, 50.0, 0.6, 0.0);
    b.push(60.0, 70.0, 0.7, 10.0);
    doc.push_stroke(0, b.finish(0.4));

    // 2. Add image
    doc.push_image(0, inkwell_core::doc::ImageObject {
        id: "img_test_1".to_string(),
        sheet: 0,
        x: 100.0,
        y: 100.0,
        width: 150.0,
        height: 100.0,
        data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==".to_string(),
        ..Default::default()
    });

    // 3. Add text
    doc.upsert_text(0, inkwell_core::doc::TextObject {
        id: "txt_test_1".to_string(),
        sheet: 0,
        x: 80.0,
        y: 250.0,
        text: "Meeting Notes:\n- Item 1\n- Item 2".to_string(),
        font_size: 16.0,
        color: "#08090e".to_string(),
        bold: true,
        italic: false,
        width: 200.0,
        height: 80.0,
    });

    // Write generation 1
    f.write_document(&doc, 64).unwrap();
    let gen1_bytes = f.finish();

    // Verify PDF structures in gen 1
    assert!(inkwell_core::pdfobj::find(&gen1_bytes, b"/Subtype /Stamp", 0).is_some(), "Expected /Stamp annotation");
    assert!(inkwell_core::pdfobj::find(&gen1_bytes, b"/Subtype /FreeText", 0).is_some(), "Expected /FreeText annotation");
    assert!(inkwell_core::pdfobj::find(&gen1_bytes, b"/Inkw_Sid (img_test_1)", 0).is_some(), "Expected img_test_1 annotation tag");
    assert!(inkwell_core::pdfobj::find(&gen1_bytes, b"/Inkw_Sid (txt_test_1)", 0).is_some(), "Expected txt_test_1 annotation tag");

    // Verify sidecar extraction
    match pdf::read_sidecar(&gen1_bytes).unwrap() {
        SidecarStatus::Ok(d) => {
            assert_eq!(d.sheets[0].stroke_count(), 1);
            assert_eq!(d.sheets[0].images.len(), 1);
            assert_eq!(d.sheets[0].images[0].id, "img_test_1");
            assert_eq!(d.sheets[0].text_objects.len(), 1);
            assert_eq!(d.sheets[0].text_objects[0].id, "txt_test_1");
        }
        ref other => panic!("Expected SidecarStatus::Ok, got {}", status_name(other)),
    }

    // Generation 2: Open saved bytes, update text, delete image, and re-save
    let mut f2 = PdfFile::open(gen1_bytes).unwrap();
    doc.remove_image("img_test_1");
    doc.upsert_text(0, inkwell_core::doc::TextObject {
        id: "txt_test_1".to_string(),
        sheet: 0,
        x: 80.0,
        y: 250.0,
        text: "Updated Notes:\n- Item Done".to_string(),
        font_size: 16.0,
        color: "#08090e".to_string(),
        bold: true,
        italic: false,
        width: 200.0,
        height: 80.0,
    });

    f2.write_document(&doc, 64).unwrap();
    let gen2_bytes = f2.finish();

    // Verify sidecar in generation 2
    match pdf::read_sidecar(&gen2_bytes).unwrap() {
        SidecarStatus::Ok(d2) => {
            assert_eq!(d2.sheets[0].stroke_count(), 1);
            assert_eq!(d2.sheets[0].images.len(), 0, "Image should be deleted in gen 2");
            assert_eq!(d2.sheets[0].text_objects.len(), 1);
            assert_eq!(d2.sheets[0].text_objects[0].text, "Updated Notes:\n- Item Done");
        }
        ref other => panic!("Expected SidecarStatus::Ok in gen 2, got {}", status_name(other)),
    }
}

#[test]
fn image_and_text_annots_carry_inkwell_creator_tag() {
    let mut f = PdfFile::open(fixture()).unwrap();
    let mut doc = Document::for_pdf(1);

    doc.push_image(0, inkwell_core::doc::ImageObject {
        id: "img_creator_test".to_string(),
        sheet: 0,
        x: 50.0,
        y: 50.0,
        width: 100.0,
        height: 100.0,
        data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==".to_string(),
        ..Default::default()
    });

    doc.upsert_text(0, inkwell_core::doc::TextObject {
        id: "txt_creator_test".to_string(),
        sheet: 0,
        x: 60.0,
        y: 200.0,
        text: "Creator tag test note".to_string(),
        font_size: 14.0,
        color: "#111111".to_string(),
        bold: false,
        italic: false,
        width: 150.0,
        height: 40.0,
    });

    f.write_document(&doc, 64).unwrap();
    let bytes = f.finish();

    let stamp_pos = inkwell_core::pdfobj::find(&bytes, b"/Subtype /Stamp", 0).expect("stamp annot");
    let stamp_slice = &bytes[stamp_pos..stamp_pos + 250.min(bytes.len() - stamp_pos)];
    assert!(
        inkwell_core::pdfobj::find(stamp_slice, b"/T (Inkwell)", 0).is_some(),
        "Stamp annot must carry /T (Inkwell)"
    );

    let text_pos = inkwell_core::pdfobj::find(&bytes, b"/Subtype /FreeText", 0).expect("text annot");
    let text_slice = &bytes[text_pos..text_pos + 250.min(bytes.len() - text_pos)];
    assert!(
        inkwell_core::pdfobj::find(text_slice, b"/T (Inkwell)", 0).is_some(),
        "FreeText annot must carry /T (Inkwell)"
    );
}

#[test]
fn test_transparent_image_smask_generation() {
    let mut doc = Document::for_pdf(1);
    let img_buf = image::RgbaImage::from_raw(2, 2, vec![
        255, 0, 0, 128,
        0, 255, 0, 64,
        0, 0, 255, 200,
        255, 255, 0, 100,
    ]).unwrap();
    let mut png_bytes = Vec::new();
    img_buf.write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png).unwrap();
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
    let png_base64 = format!("data:image/png;base64,{b64}");

    doc.sheets[0].images.push(inkwell_core::doc::ImageObject {
        id: "img_trans_1".to_string(),
        sheet: 0,
        x: 50.0,
        y: 50.0,
        width: 100.0,
        height: 100.0,
        data_url: png_base64,
        ..Default::default()
    });

    let mut f = PdfFile::open(fixture()).unwrap();
    f.write_document(&doc, 64).unwrap();
    let bytes = f.finish();

    // Verify /SMask is present in the generated PDF
    assert!(
        inkwell_core::pdfobj::find(&bytes, b"/SMask", 0).is_some(),
        "Transparent image must generate /SMask soft mask"
    );
    assert!(
        inkwell_core::pdfobj::find(&bytes, b"/DeviceGray", 0).is_some(),
        "Soft mask XObject must use /DeviceGray color space"
    );
}

#[test]
fn test_trailer_info_and_id_generation() {
    let base = fixture();
    let mut f = PdfFile::open(base.clone()).unwrap();
    let doc = Document::for_pdf(1);
    f.write_document(&doc, 64).unwrap();
    let gen1_bytes = f.finish();

    // Verify trailer has /Size, /Root, /Prev, and /ID
    let tr_idx = inkwell_core::pdfobj::find(&gen1_bytes, b"trailer", 0).unwrap();
    let trailer_str = String::from_utf8_lossy(&gen1_bytes[tr_idx..]);
    assert!(trailer_str.contains("/Root"));
    assert!(trailer_str.contains("/ID ["));

    // Verify second generation ID is updated on next save
    let mut f2 = PdfFile::open(gen1_bytes.clone()).unwrap();
    f2.write_document(&doc, 64).unwrap();
    let gen2_bytes = f2.finish();

    let tr_idx2 = inkwell_core::pdfobj::find(&gen2_bytes, b"trailer", 0).unwrap();
    let trailer_str2 = String::from_utf8_lossy(&gen2_bytes[tr_idx2..]);
    assert!(trailer_str2.contains("/ID ["));
}

#[test]
fn test_unicode_text_annot_utf16be() {
    let mut doc = Document::for_pdf(1);
    doc.sheets[0].text_objects.push(inkwell_core::doc::TextObject {
        id: "txt_unicode_1".to_string(),
        sheet: 0,
        x: 100.0,
        y: 100.0,
        text: "InkWell 墨水池 Notes 🚀".to_string(),
        font_size: 16.0,
        color: "#141724".to_string(),
        bold: false,
        italic: false,
        width: 150.0,
        height: 40.0,
    });

    let mut f = PdfFile::open(fixture()).unwrap();
    f.write_document(&doc, 64).unwrap();
    let bytes = f.finish();

    // Verify /Contents starts with UTF-16BE BOM <FEFF...
    assert!(
        inkwell_core::pdfobj::find(&bytes, b"/Contents <FEFF", 0).is_some(),
        "Non-ASCII text annotation must encode /Contents as UTF-16BE hex string with BOM"
    );
}

#[test]
fn test_annotation_layering_order_preserves_ink_visibility() {
    let mut doc = Document::for_pdf(1);

    let png_base64 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==".to_string();

    // 1. Template background image
    doc.sheets[0].images.push(inkwell_core::doc::ImageObject {
        id: "template_bg_0_dark".to_string(),
        sheet: 0,
        x: 0.0,
        y: 0.0,
        width: 595.0,
        height: 842.0,
        data_url: png_base64.clone(),
        ..Default::default()
    });

    // 2. User embedded image
    doc.sheets[0].images.push(inkwell_core::doc::ImageObject {
        id: "user_diagram_1".to_string(),
        sheet: 0,
        x: 100.0,
        y: 100.0,
        width: 200.0,
        height: 200.0,
        data_url: png_base64,
        ..Default::default()
    });

    // 3. Ink stroke (drawn on top of template and image)
    doc.sheets[0].layers[0].strokes.push(Stroke {
        id: 0x9999,
        kind: ToolKind::Pen,
        rgb: [1.0, 1.0, 1.0],
        brush: Brush { base_width: 2.0, gamma: 1.0, min_ratio: 0.2 },
        samples: vec![
            Sample { x: 120.0, y: 120.0, p: 0.5, t: 0.0 },
            Sample { x: 135.0, y: 135.0, p: 0.5, t: 0.05 },
            Sample { x: 150.0, y: 150.0, p: 0.5, t: 0.10 },
            Sample { x: 165.0, y: 165.0, p: 0.5, t: 0.15 },
            Sample { x: 180.0, y: 180.0, p: 0.5, t: 0.20 },
        ],
    });

    // 4. Text annotation
    doc.sheets[0].text_objects.push(inkwell_core::doc::TextObject {
        id: "txt_label_1".to_string(),
        sheet: 0,
        x: 150.0,
        y: 150.0,
        text: "Important Figure".to_string(),
        font_size: 14.0,
        color: "#ffffff".to_string(),
        bold: true,
        italic: false,
        width: 120.0,
        height: 30.0,
    });

    let mut f = PdfFile::open(fixture()).unwrap();
    f.write_document(&doc, 64).unwrap();
    let bytes = f.finish();

    // Extract the page /Annots array
    let annots_idx = inkwell_core::pdfobj::find(&bytes, b"/Annots [", 0).expect("Annots array present");
    let end_idx = inkwell_core::pdfobj::find(&bytes, b"]", annots_idx).expect("Annots array closed");
    let annots_slice = String::from_utf8_lossy(&bytes[annots_idx..end_idx]);
    let toks: Vec<&str> = annots_slice
        .split_whitespace()
        .map(|t| t.trim_matches(|c| c == '[' || c == ']' || c == '/'))
        .filter(|t| !t.is_empty() && *t != "Annots")
        .collect();
    let mut annot_refs = Vec::new();
    let mut i = 0;
    while i + 2 < toks.len() {
        if toks[i + 2] == "R" {
            if let Ok(n) = toks[i].parse::<u32>() {
                annot_refs.push(n);
            }
            i += 3;
        } else {
            i += 1;
        }
    }

    let get_obj_content = |num: u32| -> String {
        let (start, _) = inkwell_core::pdfobj::find_object(&bytes, num).unwrap();
        let end = inkwell_core::pdfobj::skip_value(&bytes, start);
        String::from_utf8_lossy(&bytes[start..end]).to_string()
    };

    assert_eq!(annot_refs.len(), 4, "Must have exactly 4 annotations: template, image, stroke, text");

    let a0 = get_obj_content(annot_refs[0]);
    let a1 = get_obj_content(annot_refs[1]);
    let a2 = get_obj_content(annot_refs[2]);
    let a3 = get_obj_content(annot_refs[3]);

    assert!(a0.contains("template_bg_0_dark"), "0th annotation must be template background, got: {a0}");
    assert!(a1.contains("user_diagram_1"), "1st annotation must be user image, got: {a1}");
    assert!(a2.contains("/Subtype /Ink"), "2nd annotation must be vector ink stroke (drawn on top of images), got: {a2}");
    assert!(a3.contains("/Subtype /FreeText"), "3rd annotation must be text annotation, got: {a3}");
}

#[test]
fn test_cross_sheet_move_deduplication() {
    let mut doc = Document::for_pdf(2);
    let img = inkwell_core::doc::ImageObject {
        id: "img_test_1".to_string(),
        sheet: 0,
        x: 10.0,
        y: 20.0,
        width: 100.0,
        height: 100.0,
        data_url: "data:image/png;base64,abc".to_string(),
        ..Default::default()
    };
    doc.push_image(0, img.clone());
    assert_eq!(doc.sheets[0].images.len(), 1);
    assert_eq!(doc.sheets[1].images.len(), 0);

    // Move to sheet 1
    doc.push_image(1, img);
    assert_eq!(doc.sheets[0].images.len(), 0, "Image must be removed from sheet 0 on cross-sheet move");
    assert_eq!(doc.sheets[1].images.len(), 1, "Image must be present on sheet 1");

    let txt = inkwell_core::doc::TextObject {
        id: "txt_test_1".to_string(),
        sheet: 0,
        x: 50.0,
        y: 60.0,
        text: "Note 1".to_string(),
        font_size: 14.0,
        color: "#000000".to_string(),
        bold: false,
        italic: false,
        width: 80.0,
        height: 20.0,
    };
    doc.upsert_text(0, txt.clone());
    assert_eq!(doc.sheets[0].text_objects.len(), 1);
    assert_eq!(doc.sheets[1].text_objects.len(), 0);

    // Move to sheet 1
    doc.upsert_text(1, txt);
    assert_eq!(doc.sheets[0].text_objects.len(), 0, "Text must be removed from sheet 0 on cross-sheet move");
    assert_eq!(doc.sheets[1].text_objects.len(), 1, "Text must be present on sheet 1");
}

#[test]
fn test_bookmarks_roundtrip_sidecar_and_pdf() {
    let mut doc = Document::for_pdf(3);
    doc.bookmarks = vec![
        inkwell_core::doc::Bookmark {
            id: "bm_1".to_string(),
            page: 0,
            label: "Chapter 1".to_string(),
            created_at: 1000,
        },
        inkwell_core::doc::Bookmark {
            id: "bm_2".to_string(),
            page: 2,
            label: "Chapter 3".to_string(),
            created_at: 2000,
        },
    ];

    let mut f = PdfFile::open(fixture()).unwrap();
    f.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let bytes = f.finish();

    match pdf::read_sidecar(&bytes).unwrap() {
        SidecarStatus::Ok(loaded_doc) => {
            assert_eq!(loaded_doc.bookmarks.len(), 2);
            assert_eq!(loaded_doc.bookmarks[0].label, "Chapter 1");
            assert_eq!(loaded_doc.bookmarks[0].page, 0);
            assert_eq!(loaded_doc.bookmarks[1].label, "Chapter 3");
            assert_eq!(loaded_doc.bookmarks[1].page, 2);
        }
        other => panic!("Expected SidecarStatus::Ok, got: {}", status_name(&other)),
    }
}

#[test]
fn test_duplicate_page_distinct_ids() {
    let mut doc = Document::for_pdf(1);
    let stroke = synth(1001, 10.0, 5, ToolKind::Pen);
    doc.push_stroke(0, stroke);
    doc.push_image(0, inkwell_core::doc::ImageObject {
        id: "orig_img_1".to_string(),
        sheet: 0,
        x: 10.0,
        y: 10.0,
        width: 50.0,
        height: 50.0,
        data_url: "data:image/png;base64,123".to_string(),
        ..Default::default()
    });
    doc.upsert_text(0, inkwell_core::doc::TextObject {
        id: "orig_txt_1".to_string(),
        sheet: 0,
        x: 20.0,
        y: 20.0,
        text: "Note".to_string(),
        font_size: 16.0,
        color: "#000000".to_string(),
        bold: false,
        italic: false,
        width: 100.0,
        height: 30.0,
    });

    let dup_idx = doc.duplicate_sheet(0).expect("duplicate sheet");
    assert_eq!(dup_idx, 1);
    assert_eq!(doc.sheets.len(), 2);

    let s0_stroke_id = doc.sheets[0].strokes().next().unwrap().id;
    let s1_stroke_id = doc.sheets[1].strokes().next().unwrap().id;
    assert_ne!(s0_stroke_id, s1_stroke_id, "Cloned stroke must have distinct ID");

    let s0_img_id = &doc.sheets[0].images[0].id;
    let s1_img_id = &doc.sheets[1].images[0].id;
    assert_ne!(s0_img_id, s1_img_id, "Cloned image must have distinct ID");
    assert_eq!(doc.sheets[1].images[0].sheet, 1);

    let s0_txt_id = &doc.sheets[0].text_objects[0].id;
    let s1_txt_id = &doc.sheets[1].text_objects[0].id;
    assert_ne!(s0_txt_id, s1_txt_id, "Cloned text must have distinct ID");
    assert_eq!(doc.sheets[1].text_objects[0].sheet, 1);

    // Ensure mutating/moving on sheet 1 does NOT delete from sheet 0
    doc.push_image(1, inkwell_core::doc::ImageObject {
        id: s1_img_id.clone(),
        sheet: 1,
        x: 100.0,
        y: 100.0,
        width: 60.0,
        height: 60.0,
        data_url: "data:image/png;base64,456".to_string(),
        ..Default::default()
    });
    assert_eq!(doc.sheets[0].images.len(), 1, "Sheet 0 image must remain intact");
    assert_eq!(doc.sheets[0].images[0].id, "orig_img_1");
    assert_eq!(doc.sheets[1].images.len(), 1);
}

// ===========================================================================
// helpers
// ===========================================================================

fn count(hay: &[u8], needle: &[u8]) -> usize {
    let mut n = 0;
    let mut i = 0;
    while let Some(p) = inkwell_core::pdfobj::find(hay, needle, i) {
        n += 1;
        i = p + 1;
    }
    n
}

fn status_name(s: &SidecarStatus) -> String {
    match s {
        SidecarStatus::Ok(_) => "Ok".into(),
        SidecarStatus::Absent => "Absent".into(),
        SidecarStatus::Corrupt(e) => format!("Corrupt({e})"),
        SidecarStatus::Stale(_) => "Stale".into(),
        SidecarStatus::TooNew(v) => format!("TooNew({v})"),
    }
}

#[test]
fn clean_pdf_sidecar_lookup_short_circuits_without_parsing_the_trailer() {
    // A plain PDF has no /Inkw_Doc marker. Opening a multi-megabyte textbook
    // should not walk its trailer/object table looking for a sidecar that
    // cannot exist; the marker check returns Absent before any parsing.
    let bytes = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
    match pdf::read_sidecar(bytes).expect("sidecar probe must not fail") {
        SidecarStatus::Absent => {}
        other => panic!("expected Absent for a clean PDF, got {}", status_name(&other)),
    }
}

#[test]
fn sweep_removes_only_foreign_well_formed_temps() {
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("notes.pdf");
    std::fs::write(&target, b"pdf").unwrap();
    let foreign = dir.path().join(".notes.pdf.inkwell-tmp-999999-3");
    let own = dir.path().join(format!(".notes.pdf.inkwell-tmp-{}-0", std::process::id()));
    let lookalike = dir.path().join(".notes.pdf.inkwell-tmp-backup");
    let other_doc = dir.path().join(".other.pdf.inkwell-tmp-999999-3");
    for p in [&foreign, &own, &lookalike, &other_doc] {
        std::fs::write(p, b"x").unwrap();
    }
    // Too young: nothing goes.
    assert_eq!(wal::sweep_orphan_temps(&target, Duration::from_secs(3600)), 0);
    assert_eq!(wal::sweep_orphan_temps(&target, Duration::ZERO), 1);
    assert!(!foreign.exists());
    assert!(own.exists() && lookalike.exists() && other_doc.exists() && target.exists());
}

#[test]
fn truncate_through_keeps_edits_made_during_a_save() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("j.bin");
    let mut w = Wal::open(&p).unwrap();
    let s = |id: u128| synth(id, 400.0, 30, ToolKind::Pen);
    w.append_seq(&WalEntry::Added { sheet: 0, stroke: s(1) }, 1).unwrap();
    w.append_seq(&WalEntry::Added { sheet: 0, stroke: s(3) }, 3).unwrap(); // arrived early
    w.append_seq(&WalEntry::Added { sheet: 0, stroke: s(2) }, 2).unwrap();
    w.append_seq(&WalEntry::Removed(1), 4).unwrap();
    // A save snapshotted at seq 2: records 1 and 2 are covered, 3 and 4 are not.
    assert_eq!(w.truncate_through(2).unwrap(), 2);
    let ids: Vec<String> = Wal::replay(&p)
        .unwrap()
        .iter()
        .map(|e| match e {
            WalEntry::Added { stroke, .. } => format!("add{}", stroke.id),
            WalEntry::Removed(id) => format!("rm{id}"),
            _ => "other".into(),
        })
        .collect();
    assert_eq!(ids, vec!["add3", "rm1"]);
    // Appending after a partial truncate still works and is still tracked.
    w.append_seq(&WalEntry::Added { sheet: 0, stroke: s(5) }, 5).unwrap();
    assert_eq!(w.truncate_through(5).unwrap(), 0);
    assert!(Wal::replay(&p).unwrap().is_empty());
}

#[test]
fn reopened_journal_counts_leftover_records_as_covered() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("j.bin");
    {
        let mut w = Wal::open(&p).unwrap();
        w.append_seq(&WalEntry::Added { sheet: 0, stroke: synth(9, 300.0, 20, ToolKind::Pen) }, 7).unwrap();
    } // crash: the record survives
    let mut w = Wal::open(&p).unwrap();
    assert_eq!(w.records_written(), 1);
    w.append_seq(&WalEntry::Removed(9), 1).unwrap();
    // The leftover was replayed into the document at open, so any save covers it.
    assert_eq!(w.truncate_through(0).unwrap(), 1);
    assert!(matches!(Wal::replay(&p).unwrap()[..], [WalEntry::Removed(9)]));
}

fn annotated_with_newer_version() -> Vec<u8> {
    let mut doc = Document::for_pdf(1);
    doc.push_stroke(0, synth(100, 200.0, 8, ToolKind::Pen));
    let mut f = PdfFile::open(fixture()).unwrap();
    f.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let mut bytes = f.finish();

    let needle = b"/Inkw_Ver 1\n";
    let replacement = b"/Inkw_Ver 9\n";
    assert_eq!(count(&bytes, needle), 1, "expected exactly one /Inkw_Ver 1\\n marker");
    let pos = inkwell_core::pdfobj::find(&bytes, needle, 0).expect("needle position");
    bytes[pos..pos + needle.len()].copy_from_slice(replacement);
    bytes
}

#[test]
fn a_file_from_a_newer_format_version_is_reported_too_new_not_empty() {
    let patched = annotated_with_newer_version();
    match pdf::read_sidecar(&patched).unwrap() {
        SidecarStatus::TooNew(v) => assert_eq!(v, 9),
        other => panic!("Expected SidecarStatus::TooNew(9), got {}", status_name(&other)),
    }
}

#[test]
fn the_previous_generation_is_still_rebased_away_when_the_sidecar_is_too_new() {
    let patched = annotated_with_newer_version();
    assert!(
        inkwell_core::pdf::writable_base(&patched).len() < patched.len(),
        "writable_base strips unreadable prior generation; app-level ink_locked gate is essential"
    );
}

#[test]
fn a_sidecar_whose_stroke_counts_do_not_match_its_layers_is_corrupt_not_misfiled() {
    let mut doc = Document::for_pdf(2);
    doc.push_stroke(0, synth(10, 200.0, 20, ToolKind::Pen));
    doc.push_stroke(1, synth(11, 200.0, 20, ToolKind::Pen));
    let encoded = inkwell_core::doc::encode_sidecar(&doc);

    let jlen = u32::from_le_bytes([encoded[5], encoded[6], encoded[7], encoded[8]]) as usize;
    let jend = 9 + jlen;
    let json_str = std::str::from_utf8(&encoded[9..jend]).expect("utf-8 skeleton json");
    let needle = "\"layer_stroke_counts\":[[1],[1]]";
    assert!(json_str.contains(needle), "expected {needle} in skeleton");
    let patched_json = json_str.replacen(needle, "\"layer_stroke_counts\":[[2]]", 1);

    let mut mutated = Vec::with_capacity(encoded.len());
    mutated.extend_from_slice(&encoded[..5]);
    mutated.extend_from_slice(&(patched_json.len() as u32).to_le_bytes());
    mutated.extend_from_slice(patched_json.as_bytes());
    mutated.extend_from_slice(&encoded[jend..]);

    assert!(inkwell_core::doc::decode_sidecar(&mutated).is_err());
}

#[test]
fn an_id_array_without_spaces_stays_a_two_element_array_after_saving() {
    let mut bytes = b"%PDF-1.7\n".to_vec();
    let objs = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources <<>> >>\nendobj\n",
    ];
    let mut offsets = Vec::new();
    for obj in objs {
        offsets.push(bytes.len());
        bytes.extend_from_slice(obj.as_bytes());
    }
    let xref_off = bytes.len();
    bytes.extend_from_slice(b"xref\n0 4\n0000000000 65535 f \n");
    for off in offsets {
        bytes.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    bytes.extend_from_slice(
        format!(
            "trailer\n<< /Size 4 /Root 1 0 R /ID[<0102030405060708090a0b0c0d0e0f10><1112131415161718191a1b1c1d1e1f20>] >>\nstartxref\n{xref_off}\n%%EOF\n"
        )
        .as_bytes(),
    );

    let mut f = PdfFile::open(bytes).unwrap();
    f.write_document(&Document::for_pdf(1), pdf::DEFAULT_GROUP).unwrap();
    let saved = f.finish();
    let tail_text = String::from_utf8_lossy(&saved);
    let after_id = tail_text.rsplit("/ID ").next().expect("trailer /ID");
    let up_to_bracket = after_id.split(']').next().expect("closing ]");
    assert!(
        up_to_bracket.starts_with("[ <0102030405060708090a0b0c0d0e0f10> <"),
        "expected space-separated permanent ID, got {up_to_bracket:?}"
    );
    assert_eq!(
        up_to_bracket.bytes().filter(|&b| b == b'<').count(),
        2,
        "ISO 32000 /ID array must have exactly two elements, got {up_to_bracket:?}"
    );
}

#[test]
fn cropbox_intersects_mediabox_and_rotate_inherits_across_all_quadrants() {
    let mut bytes = b"%PDF-1.7\n".to_vec();
    let objs = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 600 800] /Rotate 90 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /CropBox [-50 40 700 760] /Resources <<>> >>\nendobj\n",
    ];
    let mut offsets = Vec::new();
    for obj in objs {
        offsets.push(bytes.len());
        bytes.extend_from_slice(obj.as_bytes());
    }
    let xref_off = bytes.len();
    bytes.extend_from_slice(b"xref\n0 4\n0000000000 65535 f \n");
    for off in offsets {
        bytes.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    bytes.extend_from_slice(
        format!("trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{xref_off}\n%%EOF\n").as_bytes(),
    );

    let file = PdfFile::open(bytes).unwrap();
    let b = file.page_box_at(0).unwrap();
    // CropBox intersected with MediaBox [0 0 600 800] -> [0, 40, 600, 760]
    assert_eq!(b, [0.0, 40.0, 600.0, 760.0]);
    assert_eq!(file.page_rotate_at(0), Some(90));
    // Displayed width/height swaps at Rotate 90: (720, 600)
    assert_eq!(file.page_size_displayed_at(0), Some((720.0, 600.0)));

    for rot in [0, 90, 180, 270] {
        let (xp, yp) = pdf::canvas_to_pdf_pt(120.5, 45.25, b, rot);
        let (xc, yc) = pdf::pdf_to_canvas_pt(xp, yp, b, rot);
        assert!((xc - 120.5).abs() < 1e-9 && (yc - 45.25).abs() < 1e-9, "rot {rot}: ({xc}, {yc})");

        let cr = [30.0, 50.0, 180.0, 220.0];
        let pr = pdf::canvas_rect_to_pdf(cr, b, rot);
        let back = pdf::pdf_rect_to_canvas(pr, b, rot);
        for k in 0..4 {
            assert!((back[k] - cr[k]).abs() < 1e-9, "rect rot {rot}[{k}]: {} != {}", back[k], cr[k]);
        }
    }
}

#[test]
fn highlighters_are_emitted_before_opaque_pens_even_across_group_chunks() {
    let base = fixture();
    let mut f = PdfFile::open(base.clone()).unwrap();
    let mut doc = Document::for_pdf(1);
    let mut ids = IdGen::seeded(0xFACE);
    // Write a pen stroke first, then a highlighter after it. With group=1 they sit in
    // separate /Ink annotations; the highlighter /GSm must appear before the opaque /GSn.
    let mut pen = StrokeBuilder::new(ids.next_id(), ToolKind::Pen, [0.0, 0.0, 0.0], Brush::default(), false);
    pen.push(100.0, 100.0, 0.7, 0.0);
    pen.push(200.0, 100.0, 0.7, 10.0);
    doc.push_stroke(0, pen.finish(0.0));

    let mut hl = StrokeBuilder::new(ids.next_id(), ToolKind::Highlighter, [1.0, 1.0, 0.0], Brush { base_width: 14.0, min_ratio: 1.0, gamma: 1.0 }, false);
    hl.push(100.0, 100.0, 0.5, 0.0);
    hl.push(200.0, 100.0, 0.5, 10.0);
    doc.push_stroke(0, hl.finish(0.0));

    f.write_document(&doc, 1).unwrap();
    let saved = f.finish();
    let tail = &saved[base.len()..];
    let mul_pos = inkwell_core::pdfobj::find(tail, b"/BM /Multiply", 0).expect("highlighter Multiply GState");
    let pen_annot_pos = String::from_utf8_lossy(tail)
        .rfind("/Subtype /Ink")
        .expect("trailing pen /Ink annotation");
    assert!(mul_pos < pen_annot_pos, "highlighter annotation ({mul_pos}) must precede opaque pen annotation ({pen_annot_pos})");
}

#[test]
fn recovers_inklist_without_sidecar_and_resaves_without_duplication() {
    let header = b"%PDF-1.4\n";
    let obj1 = b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
    let obj2 = b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
    let obj3 = b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Rotate 90 /Annots [4 0 R 5 0 R] >>\nendobj\n";
    let obj4 = b"4 0 obj\n<< /Type /Annot /Subtype /Ink /Rect [95 195 105 405] /InkList [[100 200 100 400]] /C [0.9 0.1 0.1] /BS << /W 4.0 >> >>\nendobj\n";
    let obj5 = b"5 0 obj\n<< /Type /Annot /Subtype /Link /Rect [10 10 50 30] /A << /S /URI /URI (https://example.org) >> >>\nendobj\n";
    let mut pdf_bytes = header.to_vec();
    let mut offs = Vec::new();
    for o in [obj1.as_slice(), obj2, obj3, obj4, obj5] {
        offs.push(pdf_bytes.len());
        pdf_bytes.extend_from_slice(o);
    }
    let xref = pdf_bytes.len();
    pdf_bytes.extend_from_slice(b"xref\n0 6\n0000000000 65535 f \n");
    for off in offs {
        pdf_bytes.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    pdf_bytes.extend_from_slice(format!("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes());

    assert!(matches!(pdf::read_sidecar(&pdf_bytes).expect("sidecar"), SidecarStatus::Absent));
    let mut pf = PdfFile::open(pdf_bytes).expect("open");
    let (recovered_doc, has_foreign) = pf.recover_ink_from_annots();
    assert!(has_foreign);
    assert_eq!(recovered_doc.stroke_count(), 1);
    let s = recovered_doc.sheets[0].strokes().next().unwrap();
    assert!((s.brush.base_width - 4.0).abs() < 1e-6);
    let (cx0, cy0) = pdf::pdf_to_canvas_pt(100.0, 200.0, [0.0, 0.0, 600.0, 800.0], 90);
    assert!((s.samples[0].x - cx0).abs() < 1e-4 && (s.samples[0].y - cy0).abs() < 1e-4);

    // Re-saving with set_replace_imported_ink(true) keeps /Link and replaces foreign /Ink cleanly
    pf.set_replace_imported_ink(true);
    pf.write_document(&recovered_doc, pdf::DEFAULT_GROUP).expect("resave");
    let saved = pf.finish();
    let tail_str = String::from_utf8_lossy(&saved[xref..]);
    assert!(String::from_utf8_lossy(&saved).contains("/Subtype /Link"));
    assert!(tail_str.contains("/Annots [5 0 R "), "expected kept 5 0 R link: {tail_str}");
    assert!(!tail_str.contains(" 4 0 R"), "old foreign /Ink 4 0 R must be replaced cleanly: {tail_str}");
    assert!(matches!(pdf::read_sidecar(&saved).expect("re-open saved"), SidecarStatus::Ok(d) if d.stroke_count() == 1));
}

#[test]
fn writes_real_highlight_underline_strikeout_annotations_with_quadpoints() {
    let base = fixture();
    let mut pf = PdfFile::open(base).expect("open");
    let mut doc = Document::for_pdf(pf.page_count());
    let mut ids = IdGen::seeded(777);

    let cases = [
        (inkwell_core::TextMarkupKind::Highlight, ToolKind::Highlighter, [1.0, 0.9, 0.2], [50.0, 100.0, 250.0, 114.0]),
        (inkwell_core::TextMarkupKind::Underline, ToolKind::Pen, [0.1, 0.2, 0.8], [50.0, 130.0, 220.0, 142.0]),
        (inkwell_core::TextMarkupKind::StrikeOut, ToolKind::Pen, [0.9, 0.1, 0.1], [50.0, 160.0, 200.0, 172.0]),
    ];
    for (mk_kind, t_kind, rgb, rect) in cases {
        let mut sb = StrokeBuilder::new(ids.next_id(), t_kind, rgb, Brush::default(), false);
        let cy = (rect[1] + rect[3]) * 0.5;
        sb.push(rect[0], cy, 0.8, 0.0);
        sb.push(rect[2], cy, 0.8, 16.0);
        let st = sb.finish(0.0);
        doc.sheets[0].stroke_markups.insert(
            st.id_hex(),
            inkwell_core::TextMarkupMeta { kind: mk_kind, rect },
        );
        doc.push_stroke(0, st);
    }

    pf.write_document(&doc, pdf::DEFAULT_GROUP).expect("write");
    let out = pf.finish();
    let out_str = String::from_utf8_lossy(&out);
    assert!(out_str.contains("/Subtype /Highlight"), "expected /Highlight");
    assert!(out_str.contains("/Subtype /Underline"), "expected /Underline");
    assert!(out_str.contains("/Subtype /StrikeOut"), "expected /StrikeOut");
    assert!(out_str.contains("/QuadPoints ["), "expected /QuadPoints");

    let SidecarStatus::Ok(reopened) = pdf::read_sidecar(&out).expect("sidecar") else {
        panic!("expected valid sidecar after text markups");
    };
    assert_eq!(reopened.sheets[0].stroke_markups.len(), 3);
}

#[test]
fn native_incremental_page_edits_preserve_prefix_and_nested_inheritance() {
    let orig = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/corpus/sample_multi_page.pdf"
    ))
    .expect("multi-page fixture");
    let orig_count = PdfFile::open(orig.clone()).unwrap().page_count();
    assert!(orig_count >= 2);

    // 1. Insert blank page
    let mut pf = PdfFile::open(orig.clone()).unwrap();
    pf.insert_blank_page(1, 500.0, 700.0).unwrap();
    let out_ins = pf.finish();
    assert!(out_ins.starts_with(&orig), "insert must preserve original prefix");
    let re_ins = PdfFile::open(out_ins.clone()).unwrap();
    assert_eq!(re_ins.page_count(), orig_count + 1);
    assert_eq!(re_ins.page_size_displayed_at(1), Some((500.0, 700.0)));

    // 2. Rotate page 1
    let mut pf_rot = PdfFile::open(out_ins.clone()).unwrap();
    let (rw, rh) = pf_rot.rotate_page(1, true).unwrap();
    assert_eq!((rw, rh), (500.0, 700.0));
    let out_rot = pf_rot.finish();
    assert!(out_rot.starts_with(&orig), "rotate must preserve original prefix");
    let re_rot = PdfFile::open(out_rot.clone()).unwrap();
    assert_eq!(re_rot.page_size_displayed_at(1), Some((700.0, 500.0)));

    // 3. Duplicate page 0
    let mut pf_dup = PdfFile::open(out_rot.clone()).unwrap();
    pf_dup.duplicate_page(0).unwrap();
    let out_dup = pf_dup.finish();
    assert!(out_dup.starts_with(&orig));
    assert_eq!(PdfFile::open(out_dup.clone()).unwrap().page_count(), orig_count + 2);

    // 4. Reorder page 0 -> 2
    let mut pf_reo = PdfFile::open(out_dup.clone()).unwrap();
    pf_reo.reorder_pages(0, 2).unwrap();
    let out_reo = pf_reo.finish();
    assert!(out_reo.starts_with(&orig));
    assert_eq!(PdfFile::open(out_reo.clone()).unwrap().page_count(), orig_count + 2);

    // 5. Delete page 1
    let mut pf_del = PdfFile::open(out_reo.clone()).unwrap();
    pf_del.delete_page(1).unwrap();
    let out_del = pf_del.finish();
    assert!(out_del.starts_with(&orig));
    assert_eq!(PdfFile::open(out_del).unwrap().page_count(), orig_count + 1);
}

#[test]
fn hidden_layers_skip_visual_annots_but_preserve_sidecar_and_merge() {
    let base = fixture();
    let mut pf = PdfFile::open(base).unwrap();
    let mut doc = Document::for_pdf(pf.page_count());
    let l1 = doc.add_layer(0, "Overlay").unwrap();
    doc.set_layer_visible(0, l1, false);
    doc.set_layer_locked(0, l1, true);

    let mut ids = IdGen::seeded(999);
    let mut push = |layer_idx: usize, x: f64| {
        let mut sb = StrokeBuilder::new(ids.next_id(), ToolKind::Pen, [0.1, 0.2, 0.8], Brush::default(), false);
        sb.push(x, 50.0, 0.7, 0.0);
        sb.push(x + 40.0, 80.0, 0.8, 10.0);
        doc.push_stroke_to_layer(0, layer_idx, sb.finish(0.0));
    };
    push(0, 20.0);
    push(l1, 100.0);

    pf.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let out = pf.finish();
    let out_str = String::from_utf8_lossy(&out);
    assert_eq!(out_str.matches("/Subtype /Ink").count(), 1, "hidden layer must not emit visual /Ink annot");

    let SidecarStatus::Ok(reopened) = pdf::read_sidecar(&out).unwrap() else {
        panic!("expected valid sidecar");
    };
    assert_eq!(reopened.sheets[0].layers.len(), 2);
    assert_eq!(reopened.sheets[0].layers[1].name, "Overlay");
    assert!(!reopened.sheets[0].layers[1].visible);
    assert!(reopened.sheets[0].layers[1].locked);
    assert_eq!(reopened.sheets[0].layers[1].strokes.len(), 1);
}

#[test]
fn ping_pong_reconciles_external_deletes_edits_and_foreign_annotations() {
    let base = fixture();
    let mut pf = PdfFile::open(base).unwrap();
    let mut doc = Document::for_pdf(pf.page_count());
    let mut ids = IdGen::seeded(4242);

    let mut mk_stroke = |y: f64| {
        let mut sb = StrokeBuilder::new(ids.next_id(), ToolKind::Pen, [0.1, 0.2, 0.7], Brush::default(), false);
        sb.push(60.0, y, 0.2, 0.0);
        sb.push(100.0, y + 3.0, 0.4, 8.0);
        sb.push(140.0, y + 6.0, 0.7, 16.0);
        sb.push(180.0, y + 10.0, 0.9, 24.0);
        sb.finish(0.0)
    };
    let s1 = mk_stroke(100.0);
    let s2 = mk_stroke(200.0);
    let s1_id = s1.id;
    let s2_id = s2.id;
    doc.push_stroke(0, s1);
    doc.push_stroke(0, s2);
    doc.upsert_text(
        0,
        inkwell_core::doc::TextObject {
            id: "txt_note1".into(),
            sheet: 0,
            x: 70.0,
            y: 300.0,
            text: "Before Drawboard".into(),
            font_size: 14.0,
            color: "#141724".into(),
            bold: false,
            italic: false,
            width: 140.0,
            height: 24.0,
        },
    );

    pf.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let gen1 = pf.finish();

    // Verify DEFAULT_GROUP = 1 wrote separate /Ink annotations for s1 and s2
    let gen1_str = String::from_utf8_lossy(&gen1);
    assert!(gen1_str.contains(&format!("/Inkw_Sid ({:032x})", s1_id)));
    assert!(gen1_str.contains(&format!("/Inkw_Sid ({:032x})", s2_id)));

    // Simulate an external editor (e.g. Drawboard PDF) modifying gen1:
    // - removes stroke s1's /Ink annot from the latest page /Annots
    // - edits txt_note1's /Contents in place to (Edited in Drawboard)
    // - appends foreign /Ink, /FreeText, /Highlight, /Square objects and a preserved /Link
    let mut sim = gen1.clone();
    let latest_annots_start = gen1_str.rfind("/Annots [").expect("latest /Annots");
    let latest_annots_end = latest_annots_start + gen1_str[latest_annots_start..].find(']').unwrap() + 1;
    let annots_slice = &gen1_str[latest_annots_start..latest_annots_end];
    let obj_refs: Vec<&str> = annots_slice
        .trim_start_matches("/Annots [")
        .trim_end_matches(']')
        .split_whitespace()
        .collect();
    // Filter out the /Inkw_Sid (s1) object ref
    let s1_marker = format!("/Inkw_Sid ({:032x})", s1_id);
    let mut kept_refs = Vec::new();
    for chunk in obj_refs.chunks(3) {
        if chunk.len() == 3 {
            let num: usize = chunk[0].parse().unwrap();
            let obj_hdr = format!("\n{num} 0 obj\n");
            let pos = gen1_str.rfind(&obj_hdr).unwrap_or(0);
            let end = gen1_str[pos..].find("\nendobj").map(|e| pos + e).unwrap_or(gen1_str.len());
            if !gen1_str[pos..end].contains(&s1_marker) {
                kept_refs.push(format!("{} 0 R", chunk[0]));
            }
        }
    }
    assert_eq!(kept_refs.len(), 2, "s2 and txt_note1 must remain: {kept_refs:?}");

    // Parse index to append incremental external edit (prev xref)
    let prev_xref = inkwell_core::pdfobj::last_startxref(&gen1).unwrap();
    let idx = inkwell_core::xref::ObjIndex::build(&mut sim).unwrap();
    let root_num = idx.trailer.root.unwrap();
    let page_num = PdfFile::open(gen1.clone()).unwrap().page_box_at(0).map(|_| 4u32).unwrap_or(4);
    let next_num = idx.trailer.size.max(idx.max_obj + 1);
    drop(sim);

    // Find actual page 0 object number & text annot object number via String search
    let f_probe = PdfFile::open(gen1.clone()).unwrap();
    let pbox = f_probe.page_box_at(0).unwrap();
    let page0_line = gen1_str.rfind("/Annots [").unwrap();
    let page0_obj_hdr = gen1_str[..page0_line].rfind(" 0 obj\n").unwrap();
    let page0_num_start = gen1_str[..page0_obj_hdr].rfind('\n').map(|p| p + 1).unwrap_or(0);
    let actual_page0_num: u32 = gen1_str[page0_num_start..page0_obj_hdr].trim().parse().unwrap();
    let _ = page_num;
    let _ = (root_num, pbox);

    // Find txt_note1 annot object number and build updated dict with /Contents (Edited in Drawboard)
    let txt_pos = gen1_str.rfind("/Inkw_Sid (txt_note1)").unwrap();
    let txt_hdr = gen1_str[..txt_pos].rfind(" 0 obj\n").unwrap();
    let txt_num_start = gen1_str[..txt_hdr].rfind('\n').map(|p| p + 1).unwrap_or(0);
    let txt_obj_num: u32 = gen1_str[txt_num_start..txt_hdr].trim().parse().unwrap();

    let o_link = next_num;
    let o_f_ink = next_num + 1;
    let o_f_ft = next_num + 2;
    let o_f_hl = next_num + 3;
    let o_f_sq = next_num + 4;

    let orig_page_dict_end = gen1_str[page0_line..].find("\nendobj").unwrap() + page0_line;
    let new_annots = format!(
        "/Annots [{} {o_link} 0 R {o_f_ink} 0 R {o_f_ft} 0 R {o_f_hl} 0 R {o_f_sq} 0 R]",
        kept_refs.join(" ")
    );
    let mut new_page_dict = gen1_str[page0_obj_hdr + 7..orig_page_dict_end].to_string();
    new_page_dict = new_page_dict.replacen(annots_slice, &new_annots, 1);

    let orig_txt_end = gen1_str[txt_hdr..].find("\nendobj").unwrap() + txt_hdr;
    let new_txt_dict = gen1_str[txt_hdr + 7..orig_txt_end]
        .replacen("/Contents (Before Drawboard)", "/Contents (Edited in Drawboard)", 1);

    let mut ext = gen1.clone();
    if !ext.ends_with(b"\n") {
        ext.push(b'\n');
    }
    let mut app_objs: Vec<(u32, Vec<u8>)> = vec![
        (actual_page0_num, new_page_dict.into_bytes()),
        (txt_obj_num, new_txt_dict.into_bytes()),
        (o_link, b"<< /Type /Annot /Subtype /Link /Rect [10 10 50 30] /A << /S /URI /URI (https://drawboard.com) >> >>".to_vec()),
        (o_f_ink, b"<< /Type /Annot /Subtype /Ink /Rect [40 40 160 160] /InkList [[50 500 150 520]] /C [0.8 0.1 0.1] /BS << /W 3.0 >> >>".to_vec()),
        (o_f_ft, b"<< /Type /Annot /Subtype /FreeText /Rect [200 600 340 630] /Contents (Drawboard Note) /DA (/Helv 14 Tf 0 0 1 rg) >>".to_vec()),
        (o_f_hl, b"<< /Type /Annot /Subtype /Highlight /Rect [100 700 220 715] /QuadPoints [100 715 220 715 100 700 220 700] /C [1 1 0] >>".to_vec()),
        (o_f_sq, b"<< /Type /Annot /Subtype /Square /Rect [300 400 380 460] /C [0 0.6 0] /BS << /W 2.5 >> >>".to_vec()),
    ];
    let mut offs = Vec::new();
    for (num, body) in &mut app_objs {
        offs.push((*num, ext.len()));
        ext.extend_from_slice(format!("{num} 0 obj\n").as_bytes());
        ext.extend_from_slice(body);
        ext.extend_from_slice(b"\nendobj\n");
    }
    let xref_pos = ext.len();
    ext.extend_from_slice(b"xref\n0 1\n0000000000 65535 f \n");
    for (num, off) in &offs {
        ext.extend_from_slice(format!("{num} 1\n{off:010} 00000 n \n").as_bytes());
    }
    ext.extend_from_slice(format!("trailer\n<< /Size {} /Root {root_num} 0 R /Prev {prev_xref} >>\nstartxref\n{xref_pos}\n%%EOF\n", o_f_sq + 1).as_bytes());

    // Reopen in BezierNotes with reconcile_with_live_annots
    let sidecar_doc = match pdf::read_sidecar(&ext).unwrap() {
        SidecarStatus::Ok(d) | SidecarStatus::Stale(d) => Some(d),
        other => panic!("expected readable sidecar, got {}", status_name(&other)),
    };
    let mut reopened_pf = PdfFile::open(ext.clone()).unwrap();
    let (reconciled, report) = reopened_pf.reconcile_with_live_annots(sidecar_doc);
    assert!(report.imported_foreign_any, "foreign Drawboard annots must be imported");
    assert_eq!(report.pruned_strokes, 1, "externally deleted stroke s1 must be pruned");
    assert!(reconciled.sheets[0].strokes().all(|s| s.id != s1_id), "s1 must stay deleted");
    let kept_s2 = reconciled.sheets[0].strokes().find(|s| s.id == s2_id).expect("s2 preserved");
    assert_ne!(kept_s2.samples[0].p, kept_s2.samples.last().unwrap().p, "s2 must keep 10-bit pressure data");

    // Edited own FreeText + imported foreign Ink, Markup, FreeText, Square
    assert!(reconciled.sheets[0].text_objects.iter().any(|t| t.id == "txt_note1" && t.text == "Edited in Drawboard"));
    assert!(reconciled.sheets[0].text_objects.iter().any(|t| t.text == "Drawboard Note"));
    assert!(reconciled.sheets[0].shapes.iter().any(|sh| sh.kind == inkwell_core::shape::ShapeKind::Rect));
    assert!(!reconciled.sheets[0].stroke_markups.is_empty(), "foreign /Highlight imported as TextMarkup");
    assert_eq!(reconciled.sheets[0].strokes().count(), 3, "s2 + foreign ink + foreign highlight");

    // Re-saving in BezierNotes must replace imported foreign annots cleanly without duplicating and preserve /Link
    reopened_pf.set_replace_imported_ink(true);
    reopened_pf.write_document(&reconciled, pdf::DEFAULT_GROUP).unwrap();
    let gen2 = reopened_pf.finish();
    let gen2_str = String::from_utf8_lossy(&gen2);
    assert!(gen2_str.contains("https://drawboard.com"), "/Link must survive re-save");
    let latest_annots_start2 = gen2_str.rfind("/Annots [").unwrap();
    let latest_annots_end2 = latest_annots_start2 + gen2_str[latest_annots_start2..].find(']').unwrap() + 1;
    let link_ref = format!("{o_link} 0 R");
    assert!(gen2_str[latest_annots_start2..latest_annots_end2].contains(&link_ref));
    let f_sq_ref = format!("{o_f_sq} 0 R");
    assert!(!gen2_str[latest_annots_start2..latest_annots_end2].contains(&f_sq_ref), "old foreign /Square replaced cleanly");
}

#[test]
fn freetext_roundtrip_has_zero_position_drift_even_with_long_narrow_and_non_ascii_text() {
    use inkwell_core::doc::TextObject;
    let base = fixture();
    let mut doc = Document::for_pdf(1);
    doc.sheets[0].text_objects.push(TextObject {
        id: "txt_narrow_long".into(),
        sheet: 0,
        x: 72.0,
        y: 120.0,
        text: "Supercalifragilisticexpialidocious\ncafé বাংলা".into(),
        font_size: 14.0,
        color: "#112233".into(),
        bold: false,
        italic: false,
        width: 20.0,
        height: 12.0,
    });
    let mut pf = PdfFile::open(base).unwrap();
    pf.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let saved = pf.finish();

    let sidecar_doc = match pdf::read_sidecar(&saved).unwrap() {
        SidecarStatus::Ok(d) | SidecarStatus::Stale(d) => Some(d),
        _ => panic!("expected readable sidecar"),
    };
    let reopened = PdfFile::open(saved).unwrap();
    let (reconciled, report) = reopened.reconcile_with_live_annots(sidecar_doc);
    assert_eq!(report.updated_objects, 0, "FreeText reopen must have zero position drift");
    assert_eq!(report.pruned_texts, 0);
    let txt = &reconciled.sheets[0].text_objects[0];
    assert!((txt.x - 72.0).abs() < 1e-6 && (txt.y - 120.0).abs() < 1e-6);
}

#[test]
fn stripped_inkw_sid_falls_back_to_nm_or_foreign_without_silent_drop() {
    use inkwell_core::doc::{ImageObject, TextMarkupKind, TextMarkupMeta, TextObject};
    use inkwell_core::shape::{ShapeKind, ShapeObject};

    // tiny 1x1 PNG data URL
    let png_1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    let mut doc = Document::for_pdf(1);
    let s_ink = synth(0x1111_2222, 100.0, 6, ToolKind::Pen);
    let s_mk = synth(0x3333_4444, 150.0, 4, ToolKind::Highlighter);
    let mk_hex = s_mk.id_hex();
    doc.push_stroke(0, s_ink);
    doc.push_stroke(0, s_mk);
    doc.sheets[0].stroke_markups.insert(
        mk_hex.clone(),
        TextMarkupMeta { kind: TextMarkupKind::Highlight, rect: [60.0, 140.0, 180.0, 156.0] },
    );
    doc.upsert_shape(0, ShapeObject {
        id: "rect_nm".into(),
        sheet: 0,
        layer: 0,
        z_order: None,
        kind: ShapeKind::Rect,
        points: vec![[50.0, 50.0], [120.0, 90.0]],
        stroke_rgb: [0.0, 0.0, 0.0],
        stroke_width: 2.0,
        fill_rgb: None,
        opacity: 1.0,
        dash: None,
        corner_radius: 0.0,
        arrow_start: false,
        arrow_end: false,
    });
    doc.upsert_text(0, TextObject {
        id: "txt_nm".into(),
        sheet: 0,
        x: 80.0,
        y: 220.0,
        text: "NM Fallback Note".into(),
        font_size: 12.0,
        color: "#000000".into(),
        bold: false,
        italic: false,
        width: 120.0,
        height: 24.0,
    });
    doc.push_image(0, ImageObject {
        id: "img_nm".into(),
        sheet: 0,
        x: 200.0,
        y: 200.0,
        width: 40.0,
        height: 40.0,
        data_url: png_1x1.into(),
        ..Default::default()
    });

    let mut pf = PdfFile::open(fixture()).unwrap();
    pf.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let mut saved = pf.finish();

    // Strip all /Inkw_Sid keys (preserving length with spaces so xref offsets remain exact)
    let key = b"/Inkw_Sid";
    let mut idx = 0;
    while let Some(pos) = saved[idx..].windows(key.len()).position(|w| w == key) {
        let abs = idx + pos;
        saved[abs..abs + key.len()].copy_from_slice(b"/Dead_Sid");
        idx = abs + key.len();
    }

    let sidecar_doc = match pdf::read_sidecar(&saved).unwrap() {
        SidecarStatus::Ok(d) | SidecarStatus::Stale(d) => Some(d),
        _ => panic!("expected sidecar"),
    };
    let reopened = PdfFile::open(saved).unwrap();
    let (reconciled, report) = reopened.reconcile_with_live_annots(sidecar_doc);
    assert_eq!(report.pruned_strokes, 0);
    assert_eq!(report.pruned_shapes, 0);
    assert_eq!(report.pruned_texts, 0);
    assert_eq!(reconciled.sheets[0].strokes().count(), 2);
    assert!(reconciled.sheets[0].stroke_markups.contains_key(&mk_hex));
    assert_eq!(reconciled.sheets[0].shapes.len(), 1);
    assert_eq!(reconciled.sheets[0].text_objects.len(), 1);
    assert_eq!(reconciled.sheets[0].images.len(), 1);

    // Part B: own /T (Inkwell) annotation with neither /Inkw_Sid nor /NM falls through to foreign recovery
    let o1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
    let o2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
    let o3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [4 0 R] >>\nendobj\n";
    let o4 = "4 0 obj\n<< /Type /Annot /Subtype /Ink /F 4 /Rect [40 700 120 740] /InkList [[50 710 110 730]] /C [1 0 0] /BS << /W 2 /S /S >> /T (Inkwell) >>\nendobj\n";
    let mut raw_pdf = Vec::from("%PDF-1.4\n");
    let mut offs = vec![0usize];
    for o in [o1, o2, o3, o4] {
        offs.push(raw_pdf.len());
        raw_pdf.extend_from_slice(o.as_bytes());
    }
    let xref = raw_pdf.len();
    raw_pdf.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
    for off in &offs[1..] {
        raw_pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    raw_pdf.extend_from_slice(format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes());

    let raw_pf = PdfFile::open(raw_pdf).unwrap();
    let (raw_rec, raw_rep) = raw_pf.reconcile_with_live_annots(None);
    assert!(raw_rep.imported_foreign_any);
    assert_eq!(raw_rec.sheets[0].strokes().count(), 1);
}

#[test]
fn reconcile_parses_utf16be_and_nested_parens_and_names_kids_preserve_utf16be() {
    let o1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Names 5 0 R >>\nendobj\n";
    let o2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
    let o3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [4 0 R] >>\nendobj\n";
    let o4 = "4 0 obj\n<< /Type /Annot /Subtype /FreeText /F 4 /Rect [50 650 220 720] /T (Reviewer) /Contents (Note \\(a (b) c\\) <FEFF>) /DA (/Helv 12 Tf 0 0 0 rg) >>\nendobj\n";
    let o5 = "5 0 obj\n<< /EmbeddedFiles 6 0 R >>\nendobj\n";
    // Name tree root with /Kids cycle back-ref + child leaf 7 containing UTF-16BE attachment name
    let o6 = "6 0 obj\n<< /Kids [7 0 R 6 0 R] >>\nendobj\n";
    let o7 = "7 0 obj\n<< /Names [<FEFF00630061006600E9> 8 0 R] >>\nendobj\n";
    let o8 = "8 0 obj\n<< /Type /Filespec /F (caf.txt) >>\nendobj\n";
    let mut base = Vec::from("%PDF-1.4\n");
    let mut offs = vec![0usize];
    for o in [o1, o2, o3, o4, o5, o6, o7, o8] {
        offs.push(base.len());
        base.extend_from_slice(o.as_bytes());
    }
    let xref = base.len();
    base.extend_from_slice(b"xref\n0 9\n0000000000 65535 f \n");
    for off in &offs[1..] {
        base.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    base.extend_from_slice(format!("trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes());

    let mut pf = PdfFile::open(base).unwrap();
    let (mut doc, _rep) = pf.reconcile_with_live_annots(None);
    assert_eq!(doc.sheets[0].text_objects[0].text, "Note (a (b) c) <FEFF>");

    pf.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let saved = pf.finish();
    let saved_str = String::from_utf8_lossy(&saved);
    assert!(saved_str.contains("<FEFF00630061006600E9> 8 0 R"), "UTF-16BE /Kids attachment entry lost: {saved_str}");
    assert!(saved_str.contains("(inkwell.doc)"));
    assert!(PdfFile::open(saved).is_ok());
    let _ = &mut doc;
}

#[test]
fn nan_corner_radius_and_layer_lock_and_rotation_preserve_invariants() {
    use inkwell_core::clock::DeviceIdentity;
    use inkwell_core::doc::{Sheet, TextMarkupKind, TextMarkupMeta};
    use inkwell_core::shape::{ShapeKind, ShapeObject};

    // 1. NaN corner_radius emits finite PDF coords without NaN
    let mut doc = Document::for_pdf(1);
    doc.upsert_shape(0, ShapeObject {
        id: "nan_rect".into(),
        sheet: 0,
        layer: 0,
        z_order: None,
        kind: ShapeKind::Rect,
        points: vec![[20.0, 20.0], [100.0, 80.0]],
        stroke_rgb: [0.1, 0.2, 0.3],
        stroke_width: 2.0,
        fill_rgb: None,
        opacity: 1.0,
        dash: None,
        corner_radius: f64::NAN,
        arrow_start: false,
        arrow_end: false,
    });
    let mut pf = PdfFile::open(fixture()).unwrap();
    pf.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let saved = pf.finish();
    let s = String::from_utf8_lossy(&saved);
    assert!(!s.contains("NaN") && !s.contains("inf"));

    // 2. layer.locked advances CRDT clocks in restamp
    let dev = DeviceIdentity { id: 1, label: "dev".into() };
    let mut lock_doc = Document::for_pdf(1);
    lock_doc.assign_base_page_ids(b"lock-test");
    lock_doc.restamp(&dev, 100);
    let page_id = lock_doc.sheets[0].page_id;
    let clock_before = lock_doc.clocks.get(&inkwell_core::clock::ObjectId::Page(page_id)).map(|c| c.modified.lamport).unwrap_or(0);
    lock_doc.sheets[0].layers[0].locked = true;
    lock_doc.restamp(&dev, 101);
    let clock_after = lock_doc.clocks.get(&inkwell_core::clock::ObjectId::Page(page_id)).map(|c| c.modified.lamport).unwrap_or(0);
    assert!(clock_after > clock_before, "toggling layer.locked must advance page clock");

    // 3. duplicate_sheet remaps markups; erase_strokes_near / remove_stroke prune markups
    let mut mk_doc = Document::for_pdf(1);
    let s1 = synth(0xAA01, 50.0, 4, ToolKind::Highlighter);
    let s2 = synth(0xBB02, 200.0, 4, ToolKind::Highlighter);
    let h1 = s1.id_hex();
    let h2 = s2.id_hex();
    mk_doc.push_stroke(0, s1);
    mk_doc.push_stroke(0, s2);
    mk_doc.sheets[0].stroke_markups.insert(h1.clone(), TextMarkupMeta { kind: TextMarkupKind::Highlight, rect: [70.0, 45.0, 450.0, 55.0] });
    mk_doc.sheets[0].stroke_markups.insert(h2.clone(), TextMarkupMeta { kind: TextMarkupKind::Underline, rect: [70.0, 195.0, 450.0, 205.0] });
    let dup_idx = mk_doc.duplicate_sheet(0).unwrap();
    assert_eq!(mk_doc.sheets[dup_idx].stroke_markups.len(), 2);
    for st in mk_doc.sheets[dup_idx].strokes() {
        assert!(mk_doc.sheets[dup_idx].stroke_markups.contains_key(&st.id_hex()));
    }
    let erased = mk_doc.erase_strokes_near(0, 70.0, 50.0, 10.0);
    assert!(erased.contains(&0xAA01));
    assert!(!mk_doc.sheets[0].stroke_markups.contains_key(&h1));
    assert!(mk_doc.sheets[0].stroke_markups.contains_key(&h2));

    // 4. Sheet::rotate_contents rotates shapes & markups CW and back CCW
    let mut sh = Sheet::bounded(0);
    sh.shapes.push(ShapeObject {
        id: "r1".into(),
        sheet: 0,
        layer: 0,
        z_order: None,
        kind: ShapeKind::Line,
        points: vec![[100.0, 200.0], [150.0, 260.0]],
        stroke_rgb: [0.0, 0.0, 0.0],
        stroke_width: 1.0,
        fill_rgb: None,
        opacity: 1.0,
        dash: None,
        corner_radius: 0.0,
        arrow_start: false,
        arrow_end: false,
    });
    sh.stroke_markups.insert("aa".into(), TextMarkupMeta { kind: TextMarkupKind::Highlight, rect: [10.0, 20.0, 50.0, 40.0] });
    sh.rotate_contents(500.0, 700.0, true);
    assert!((sh.shapes[0].points[0][0] - 500.0).abs() < 1e-6);
    assert!((sh.shapes[0].points[0][1] - 100.0).abs() < 1e-6);
    sh.rotate_contents(700.0, 500.0, false);
    assert!((sh.shapes[0].points[0][0] - 100.0).abs() < 1e-6);
    assert!((sh.shapes[0].points[0][1] - 200.0).abs() < 1e-6);
    assert_eq!(sh.stroke_markups["aa"].rect, [10.0, 20.0, 50.0, 40.0]);
}

#[test]
fn format_pdf_date_handles_epoch_leap_year_and_utc() {
    assert_eq!(pdf::format_pdf_date(0), "D:19700101000000Z");
    assert_eq!(pdf::format_pdf_date(1_709_208_000), "D:20240229120000Z");
    assert_eq!(pdf::format_pdf_date(1_735_689_600), "D:20250101000000Z");
}

#[test]
fn native_annotations_emit_standard_subtypes_and_stamp_author_metadata() {
    let mut doc = Document::for_pdf(1);
    let pen = synth(0x1001, 100.0, 8, ToolKind::Pen);
    let hl_mk = synth(0x1002, 160.0, 4, ToolKind::Highlighter);
    let ul_mk = synth(0x1003, 210.0, 4, ToolKind::Pen);
    let hl_hex = hl_mk.id_hex();
    let ul_hex = ul_mk.id_hex();
    doc.push_stroke(0, pen);
    doc.push_stroke(0, hl_mk);
    doc.push_stroke(0, ul_mk);
    doc.sheets[0].stroke_markups.insert(
        hl_hex,
        inkwell_core::doc::TextMarkupMeta {
            kind: inkwell_core::doc::TextMarkupKind::Highlight,
            rect: [60.0, 150.0, 260.0, 170.0],
        },
    );
    doc.sheets[0].stroke_markups.insert(
        ul_hex,
        inkwell_core::doc::TextMarkupMeta {
            kind: inkwell_core::doc::TextMarkupKind::Underline,
            rect: [60.0, 200.0, 260.0, 215.0],
        },
    );
    doc.upsert_shape(0, inkwell_core::shape::fixtures().into_iter().next().unwrap());
    doc.upsert_text(
        0,
        inkwell_core::doc::TextObject {
            id: "note_u1".into(),
            sheet: 0,
            x: 80.0,
            y: 300.0,
            text: "Native note".into(),
            font_size: 14.0,
            color: "#112233".into(),
            bold: false,
            italic: false,
            width: 140.0,
            height: 24.0,
        },
    );

    let mut f = PdfFile::open(fixture()).unwrap();
    f.set_author(Some("Nabil".into()));
    f.set_timestamp(Some(1_735_689_600));
    f.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let out = f.finish();

    // Every object emits its standard ISO 32000-1 subtype (zero /Stamp downgrade)
    assert_eq!(count(&out, b"/Subtype /Ink"), 1);
    assert_eq!(count(&out, b"/Subtype /Square"), 1);
    assert_eq!(count(&out, b"/Subtype /Underline"), 1);
    assert_eq!(count(&out, b"/Subtype /Highlight"), 1);
    assert_eq!(count(&out, b"/Subtype /FreeText"), 1);
    assert_eq!(count(&out, b"/Subtype /Stamp"), 0);
    // Author + timestamps + unambiguous bn_* /NM namespace
    assert!(count(&out, b"/T (Nabil)") >= 5);
    assert!(count(&out, b"/CreationDate (D:20250101000000Z)") >= 5);
    assert!(count(&out, b"/M (D:20250101000000Z)") >= 5);
    assert!(count(&out, b"/NM (bn_ink_") == 1);
    assert!(count(&out, b"/NM (bn_shp_") == 1);
    assert!(count(&out, b"/NM (bn_txt_") == 1);
    assert!(count(&out, b"/NM (bn_mk_") == 2);

    // Sidecar still round-trips losslessly
    let SidecarStatus::Ok(back) = pdf::read_sidecar(&out).unwrap() else {
        panic!("expected ok sidecar");
    };
    assert_eq!(back.stroke_count(), 3);
    assert_eq!(back.sheets[0].shapes.len(), 1);
    assert_eq!(back.sheets[0].text_objects.len(), 1);
}

#[test]
fn native_annot_deletions_and_moves_reconcile_even_without_inkw_sid() {
    let mut doc = Document::for_pdf(1);
    let s1 = synth(0xAA11, 120.0, 6, ToolKind::Pen);
    let s2 = synth(0xBB22, 240.0, 6, ToolKind::Pen);
    let s2_hex = s2.id_hex();
    doc.push_stroke(0, s1);
    doc.push_stroke(0, s2);
    let shape = inkwell_core::shape::fixtures().into_iter().next().unwrap();
    let orig_sh_x0 = shape.points[0][0];
    doc.upsert_shape(0, shape);

    let mut f = PdfFile::open(fixture()).unwrap();
    f.set_author(Some("Nabil".into()));
    f.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let saved = f.finish();

    // Simulate a 3rd-party editor (Drawboard/Acrobat) that:
    //  1) deleted s2's /Ink annotation (neutralize its /NM and /Inkw_Sid),
    //  2) stripped /Inkw_Sid from the remaining annotation dicts (leaving standard /NM),
    //  3) translated the shape's /Rect +30 pt in X.
    // Keep exact byte lengths so the PDF xref offsets stay intact without rewriting xref.
    fn replace_same_len(haystack: &mut [u8], needle: &[u8], repl: &[u8]) {
        assert!(repl.len() <= needle.len(), "replacement must fit within needle length");
        let mut padded = repl.to_vec();
        padded.resize(needle.len(), b' ');
        let mut pos = 0;
        while let Some(rel) = haystack[pos..].windows(needle.len()).position(|w| w == needle) {
            let at = pos + rel;
            haystack[at..at + needle.len()].copy_from_slice(&padded);
            pos = at + needle.len();
        }
    }

    let mut edited = saved.clone();
    let s2_nm = format!("/NM (bn_ink_{s2_hex})");
    let s2_nm_pos = edited
        .windows(s2_nm.len())
        .position(|w| w == s2_nm.as_bytes())
        .expect("s2 nm");
    let s2_obj_start = edited[..s2_nm_pos]
        .windows(b"<< /Type /Annot".len())
        .rposition(|w| w == b"<< /Type /Annot")
        .expect("s2 annot start");
    // Neutralize both subtype and /NM so s2 is neither live-own nor foreign /Ink.
    replace_same_len(&mut edited[s2_obj_start..s2_nm_pos], b"/Subtype /Ink", b"/Subtype /Pop");
    replace_same_len(&mut edited, s2_nm.as_bytes(), b"/NM (deleted_other)");
    // Strip /Inkw_Sid (same byte length `/X_No_Sid (`) so reconciliation MUST use /NM (bn_*)!
    replace_same_len(&mut edited, b"/Inkw_Sid (", b"/X_No_Sid (");

    // Shift the shape's /Rect x0 and x1 by +30.0 pt while keeping exact byte offsets
    let find_bytes = |hay: &[u8], needle: &[u8]| -> Option<usize> {
        hay.windows(needle.len()).position(|w| w == needle)
    };
    let sh_nm_pos = find_bytes(&edited, b"/NM (bn_shp_").expect("shape nm");
    let obj_start = edited[..sh_nm_pos]
        .windows(b"<< /Type /Annot".len())
        .rposition(|w| w == b"<< /Type /Annot")
        .expect("shape annot start");
    let rect_pos = find_bytes(&edited[obj_start..sh_nm_pos], b"/Rect [").expect("shape rect") + obj_start;
    let rect_end = edited[rect_pos..].iter().position(|&b| b == b']').expect("rect end") + rect_pos;
    let orig_rect_len = rect_end - rect_pos + 1;
    let rect_ascii = std::str::from_utf8(&edited[rect_pos + 7..rect_end]).expect("ascii rect");
    let nums: Vec<f64> = rect_ascii
        .split_whitespace()
        .map(|v| v.parse::<f64>().unwrap())
        .collect();
    let shifted_raw = format!(
        "/Rect [{:.1} {:.1} {:.1} {:.1}]",
        nums[0] + 30.0,
        nums[1],
        nums[2] + 30.0,
        nums[3]
    );
    assert!(shifted_raw.len() <= orig_rect_len, "shifted rect {shifted_raw} longer than {orig_rect_len}");
    let mut padded_rect = shifted_raw.into_bytes();
    padded_rect.resize(orig_rect_len, b' ');
    edited[rect_pos..=rect_end].copy_from_slice(&padded_rect);

    let sidecar = match pdf::read_sidecar(&edited).unwrap() {
        SidecarStatus::Ok(d) | SidecarStatus::Stale(d) => Some(d),
        _ => None,
    };
    let pf = PdfFile::open(edited).unwrap();
    let (reconciled, report) = pf.reconcile_with_live_annots(sidecar);
    assert_eq!(report.pruned_strokes, 1, "deleted /Ink stroke must be pruned");
    assert_eq!(reconciled.stroke_count(), 1, "surviving /Ink stroke must remain");
    assert_eq!(reconciled.sheets[0].shapes.len(), 1, "shape must survive via bn_shp_ /NM");
    assert!(
        (reconciled.sheets[0].shapes[0].points[0][0] - (orig_sh_x0 + 30.0)).abs() < 1.0,
        "moved shape must shift +30 pt (got {} vs {})",
        reconciled.sheets[0].shapes[0].points[0][0],
        orig_sh_x0 + 30.0
    );
}

#[test]
fn foreign_author_and_timestamp_metadata_survives_roundtrip() {
    // Build a minimal PDF containing a third-party /Highlight authored by "Senior Ali"
    let mut base = b"%PDF-1.4\n".to_vec();
    let objs = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Annots [4 0 R] >>\nendobj\n",
        "4 0 obj\n<< /Type /Annot /Subtype /Highlight /Rect [70 700 270 720] /QuadPoints [70 720 270 720 70 700 270 700] /C [1 0.95 0.2] /T (Senior Ali) /M (D:20250914103000+06'00') >>\nendobj\n",
    ];
    let mut offs = Vec::new();
    for o in objs {
        offs.push(base.len());
        base.extend_from_slice(o.as_bytes());
    }
    let xref_pos = base.len();
    base.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
    for off in offs {
        base.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    base.extend_from_slice(
        format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n").as_bytes(),
    );

    let pf = PdfFile::open(base.clone()).unwrap();
    let (mut doc, report) = pf.reconcile_with_live_annots(None);
    assert!(report.imported_foreign_any);
    assert_eq!(doc.stroke_count(), 1);
    let senior_hex = doc.sheets[0].layers[0].strokes[0].id_hex();
    let meta = doc.sheets[0].annot_meta.get(&senior_hex).expect("senior metadata preserved");
    assert_eq!(meta.author.as_deref(), Some("Senior Ali"));
    assert_eq!(meta.modified.as_deref(), Some("D:20250914103000+06'00'"));

    // Add a new stroke authored by Nabil and save
    doc.push_stroke(0, synth(0xCC33, 300.0, 5, ToolKind::Pen));
    let mut writer = PdfFile::open(base.clone()).unwrap();
    writer.set_replace_imported_ink(true);
    writer.set_author(Some("Nabil".into()));
    writer.set_timestamp(Some(1_735_689_600));
    writer.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let out = writer.finish();

    let tail = &out[base.len()..];
    // Senior's highlight keeps Senior Ali's author & date
    assert_eq!(count(tail, b"/Subtype /Highlight"), 1);
    assert_eq!(count(tail, b"/T (Senior Ali)"), 1);
    assert_eq!(count(tail, b"/M (D:20250914103000+06'00')"), 1);
    // Nabil's new stroke gets native /Ink + Nabil + new timestamp
    assert_eq!(count(tail, b"/Subtype /Ink"), 1);
    assert_eq!(count(tail, b"/T (Nabil)"), 1);
    assert_eq!(count(tail, b"/CreationDate (D:20250101000000Z)"), 1);
}

#[test]
fn strict_native_interop_emits_page_refs_exact_inklist_opacity_and_drawboard_fill_opacity() {
    use inkwell_core::ink::{Brush, Sample, Stroke};

    let mut doc = Document::for_pdf(1);
    doc.sheets[0].template = Some("ruled".to_string());

    // 1. 4-point pen stroke (even length: must keep final endpoint in /InkList)
    let mut s4 = Stroke::new(0xD101, ToolKind::Pen, [0.1, 0.2, 0.3], Brush::default());
    s4.samples = vec![
        Sample::new(100.0, 100.0, 0.6, 0.0),
        Sample::new(150.0, 120.0, 0.6, 8.0),
        Sample::new(200.0, 100.0, 0.6, 16.0),
        Sample::new(250.0, 180.0, 0.6, 24.0),
    ];
    doc.push_stroke(0, s4);

    // 2. Single-point dot (must emit >= 2 points in /InkList for third-party hit-testing)
    let mut dot = Stroke::new(0xD102, ToolKind::Pen, [0.0, 0.0, 0.0], Brush::default());
    dot.samples = vec![Sample::new(300.0, 300.0, 0.5, 0.0)];
    doc.push_stroke(0, dot);

    // 3. Highlighter stroke (must carry /CA 0.80 /BM /Multiply /Subj (Highlighter))
    doc.push_stroke(0, synth(0xD103, 220.0, 4, ToolKind::Highlighter));

    // 4. Translucent shape (must carry /CA 0.500 and /P)
    let mut sh = inkwell_core::shape::fixtures().into_iter().next().unwrap();
    sh.opacity = 0.5;
    doc.upsert_shape(0, sh);

    // 5. FreeText note (must carry /P, /Border [0 0 0], /DS, /Subj (Text Box))
    doc.upsert_text(
        0,
        inkwell_core::doc::TextObject {
            id: "txt_db".into(),
            sheet: 0,
            x: 80.0,
            y: 400.0,
            text: "Interoperable note".into(),
            font_size: 14.0,
            color: "#112233".into(),
            bold: false,
            italic: false,
            width: 140.0,
            height: 24.0,
        },
    );

    let mut f = PdfFile::open(fixture()).unwrap();
    f.write_document(&doc, pdf::DEFAULT_GROUP).unwrap();
    let out = f.finish();
    let tail = String::from_utf8_lossy(&out[fixture().len()..]);

    // Every annotation carries /P <page_num> 0 R (fixture page 0 is obj 5)
    assert!(tail.contains("/Subtype /Ink /P 5 0 R"), "ink missing /P");
    assert!(tail.contains("/Subtype /Square /P 5 0 R"), "shape missing /P");
    assert!(tail.contains("/Subtype /FreeText /P 5 0 R /F 4 /Border [0 0 0]"), "freetext missing /P or /Border");
    assert!(tail.contains("/DS (font: Helvetica 14.0pt; color:#112233;"), "freetext missing /DS");
    // Paper template is embedded directly into page /Contents (via /InkwX Form XObject),
    // NOT as a /Stamp annotation, so third-party readers (Moon+ Reader, Drawboard, Acrobat)
    // can never select or delete the paper background.
    assert!(tail.contains("/InkwX"), "template should be embedded in page /Resources + /Contents");
    assert!(!tail.contains("/Subtype /Stamp"), "template must not be emitted as a deletable /Stamp annotation");
    // Highlighter carries /BM /Multiply (opacity lives only in /AP so viewers never double-apply /CA)
    assert!(tail.contains("/BM /Multiply"), "highlighter missing /BM /Multiply");
    assert!(tail.contains("/Subj (Highlighter)"), "highlighter missing /Subj");
    // 4-point stroke preserved its endpoint x=250
    assert!(tail.contains("250 661.89"), "4-point /InkList dropped final endpoint: {tail}");
    // 1-point dot emitted 2 coordinate pairs (300 and 300.01)
    assert!(tail.contains("300 541.89 300.01 541.89"), "1-point dot /InkList must have 2 points");

    // Drawboard-style /Square with /CA 1, /IC, and /ca 0.302 imports translucent opacity
    // and flags imported_foreign_native_ink_or_shape = true.
    let mut db_pdf = b"%PDF-1.4\n".to_vec();
    let objs = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Annots [4 0 R] >>\nendobj\n",
        "4 0 obj\n<< /Type /Annot /Subtype /Square /P 3 0 R /F 4 /Rect [141 142 442 306] /C [1 1 1] /CA 1 /IC [0.98 0.2 0.22] /ca 0.302 /FillOpacity 0.302 /BS << /W 3 /S /S >> /Subj (Rectangle) /T (Drawboard User) >>\nendobj\n",
    ];
    let mut offs = Vec::new();
    for o in objs {
        offs.push(db_pdf.len());
        db_pdf.extend_from_slice(o.as_bytes());
    }
    let xref_pos = db_pdf.len();
    db_pdf.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
    for off in offs {
        db_pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    db_pdf.extend_from_slice(
        format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n").as_bytes(),
    );
    let pf = PdfFile::open(db_pdf).unwrap();
    let (imported, report) = pf.reconcile_with_live_annots(None);
    assert!(report.imported_foreign_any);
    assert_eq!(imported.sheets[0].shapes.len(), 1);
    assert!(
        (imported.sheets[0].shapes[0].opacity - 0.302).abs() < 0.01,
        "Drawboard /ca fill opacity should be imported, got {}",
        imported.sheets[0].shapes[0].opacity
    );
}
