use inkwell_core::pdf::{self, PdfFile, SidecarStatus, DEFAULT_GROUP};
use inkwell_core::{Brush, Document, Sample, Stroke, ToolKind};
use std::process::Command;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_beziernotes")
}

fn make_annotated_pdf(stroke_id: u128, x_offset: f64) -> Vec<u8> {
    let base = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/lecture.pdf"
    ))
    .expect("lecture.pdf fixture");
    let pages = PdfFile::open(base.clone()).unwrap().page_count();
    let mut doc = Document::for_pdf(pages);
    let mut s = Stroke::new(stroke_id, ToolKind::Pen, [0.1, 0.2, 0.9], Brush::default());
    s.samples.push(Sample::new(30.0 + x_offset, 40.0, 0.7, 0.0));
    s.samples.push(Sample::new(90.0 + x_offset, 70.0, 0.8, 12.0));
    doc.push_stroke(0, s);
    let mut pdf = PdfFile::open(base).unwrap();
    pdf.write_document(&doc, DEFAULT_GROUP).unwrap();
    pdf.finish()
}

#[test]
fn cli_info_validate_export_and_merge() {
    let dir = tempfile::tempdir().unwrap();
    let doc_a = dir.path().join("a.pdf");
    let doc_b = dir.path().join("b.pdf");
    std::fs::write(&doc_a, make_annotated_pdf(0x1111, 0.0)).unwrap();
    std::fs::write(&doc_b, make_annotated_pdf(0x2222, 40.0)).unwrap();

    // info
    let info_out = Command::new(bin()).args(["info"]).arg(&doc_a).output().unwrap();
    assert!(info_out.status.success(), "info failed: {}", String::from_utf8_lossy(&info_out.stderr));
    let info_txt = String::from_utf8_lossy(&info_out.stdout);
    assert!(info_txt.contains("sidecar: ok"), "unexpected info output: {info_txt}");
    assert!(info_txt.contains("strokes: 1"), "unexpected info output: {info_txt}");

    // validate (valid + truncated)
    let val_ok = Command::new(bin()).args(["validate"]).arg(&doc_a).output().unwrap();
    assert!(val_ok.status.success());

    let truncated = dir.path().join("truncated.pdf");
    let raw = std::fs::read(&doc_a).unwrap();
    std::fs::write(&truncated, &raw[..raw.len() / 2]).unwrap();
    let val_bad = Command::new(bin()).args(["validate"]).arg(&truncated).output().unwrap();
    assert!(!val_bad.status.success(), "truncated PDF must fail validate");

    // export editable & flattened
    let exp_edit = dir.path().join("edit.pdf");
    let exp_flat = dir.path().join("flat.pdf");
    let out_e = Command::new(bin())
        .args(["export"])
        .arg(&doc_a)
        .args(["-o"])
        .arg(&exp_edit)
        .output()
        .unwrap();
    assert!(out_e.status.success(), "editable export failed: {}", String::from_utf8_lossy(&out_e.stderr));
    assert!(matches!(
        pdf::read_sidecar(&std::fs::read(&exp_edit).unwrap()).unwrap(),
        SidecarStatus::Ok(_)
    ));

    let out_f = Command::new(bin())
        .args(["export"])
        .arg(&doc_a)
        .args(["-o"])
        .arg(&exp_flat)
        .arg("--flatten")
        .output()
        .unwrap();
    assert!(out_f.status.success(), "flattened export failed: {}", String::from_utf8_lossy(&out_f.stderr));
    assert!(matches!(
        pdf::read_sidecar(&std::fs::read(&exp_flat).unwrap()).unwrap(),
        SidecarStatus::Absent
    ));

    // merge
    let merged = dir.path().join("merged.pdf");
    let out_m = Command::new(bin())
        .args(["merge"])
        .arg(&doc_a)
        .arg(&doc_b)
        .args(["-o"])
        .arg(&merged)
        .output()
        .unwrap();
    assert!(out_m.status.success(), "merge failed: {}", String::from_utf8_lossy(&out_m.stderr));
    let SidecarStatus::Ok(merged_doc) = pdf::read_sidecar(&std::fs::read(&merged).unwrap()).unwrap() else {
        panic!("merged file must carry valid sidecar");
    };
    assert_eq!(merged_doc.stroke_count(), 2);

    // compact (Plan 113)
    let compacted = dir.path().join("compact.pdf");
    let out_c = Command::new(bin())
        .args(["compact"])
        .arg(&doc_a)
        .args(["-o"])
        .arg(&compacted)
        .output()
        .unwrap();
    assert!(out_c.status.success(), "compact failed: {}", String::from_utf8_lossy(&out_c.stderr));
    let compact_bytes = std::fs::read(&compacted).unwrap();
    let SidecarStatus::Ok(compact_doc) = pdf::read_sidecar(&compact_bytes).unwrap() else {
        panic!("compacted file must carry valid sidecar");
    };
    assert_eq!(compact_doc.stroke_count(), 1);
}
