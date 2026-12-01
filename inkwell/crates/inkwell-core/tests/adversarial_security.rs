use inkwell_core::codec::{self, CodecError, MAGIC, VERSION};
use inkwell_core::pdfobj::skip_value;

// ===========================================================================
// 1. Adversarial Varints and Codec Bounds
// ===========================================================================

#[test]
fn test_varint_shift_overflow_and_bit63_saturation() {
    // 10-byte varint where all bytes have MSB set
    let bad_10_bytes = [0x80; 10];
    let mut pos = 0;
    assert!(matches!(codec::get_uvarint(&bad_10_bytes, &mut pos), Err(CodecError::Truncated)));
    assert_eq!(pos, 10);

    // 11-byte varint
    let bad_11_bytes = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01];
    let mut pos = 0;
    assert!(matches!(codec::get_uvarint(&bad_11_bytes, &mut pos), Err(CodecError::Truncated)));

    // Shift == 63 with valid payload (0 or 1)
    let valid_shift63_zero = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00];
    let mut pos = 0;
    assert!(codec::get_uvarint(&valid_shift63_zero, &mut pos).is_ok());

    let valid_shift63_one = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01];
    let mut pos = 0;
    assert_eq!(codec::get_uvarint(&valid_shift63_one, &mut pos).unwrap(), 1u64 << 63);

    // Shift == 63 with invalid payload (2..127) -> bit overflow in u64
    for b in 2u8..=0x7F {
        let invalid_shift63 = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, b];
        let mut pos = 0;
        assert!(
            matches!(codec::get_uvarint(&invalid_shift63, &mut pos), Err(CodecError::Truncated)),
            "payload byte {b} at shift 63 must be rejected"
        );
    }
}

#[test]
fn test_varint_truncated_buffers() {
    let mut pos = 0;
    assert!(matches!(codec::get_uvarint(&[], &mut pos), Err(CodecError::Truncated)));

    for len in 1..9 {
        let truncated = vec![0x80; len];
        let mut pos = 0;
        assert!(
            matches!(codec::get_uvarint(&truncated, &mut pos), Err(CodecError::Truncated)),
            "buffer of length {len} with continuous 0x80 must error as truncated"
        );
    }
}

#[test]
fn test_codec_decode_oversized_stroke_count_and_bounded_allocation() {
    // Construct a payload with valid MAGIC, VERSION, and u64::MAX stroke count
    let mut bad_payload = Vec::new();
    bad_payload.extend_from_slice(MAGIC); // MAGIC
    bad_payload.push(VERSION); // VERSION
    codec::put_uvarint(&mut bad_payload, u64::MAX); // Count = 18446744073709551615
    // Payload abruptly ends after count

    let res = codec::decode(&bad_payload);
    assert!(matches!(res, Err(CodecError::Truncated)));

    // Construct a payload with count = 1_000_000_000
    let mut bad_payload2 = Vec::new();
    bad_payload2.extend_from_slice(MAGIC);
    bad_payload2.push(VERSION);
    codec::put_uvarint(&mut bad_payload2, 1_000_000_000);

    let res2 = codec::decode(&bad_payload2);
    assert!(matches!(res2, Err(CodecError::Truncated)));
}

#[test]
fn test_codec_decode_oversized_sample_count_and_bounded_allocation() {
    // Construct a payload with 1 stroke, but stroke sample count = u64::MAX
    let mut bad_payload = Vec::new();
    bad_payload.extend_from_slice(MAGIC);
    bad_payload.push(VERSION);
    codec::put_uvarint(&mut bad_payload, 1); // 1 stroke
    bad_payload.extend_from_slice(&[0u8; 16]); // ID (16 bytes)
    bad_payload.push(1); // ToolKind::Pen
    bad_payload.extend_from_slice(&[0u8; 3]); // RGB (3 bytes)
    codec::put_uvarint(&mut bad_payload, 100); // base_width
    codec::put_uvarint(&mut bad_payload, 1000); // gamma
    codec::put_uvarint(&mut bad_payload, 200); // min_ratio
    codec::put_uvarint(&mut bad_payload, u64::MAX); // Sample count = u64::MAX

    let res = codec::decode(&bad_payload);
    assert!(matches!(res, Err(CodecError::Truncated)));
}

#[test]
fn test_varint_zigzag_roundtrip_extremes() {
    for val in [i64::MIN, i64::MIN + 1, -1000000, -1, 0, 1, 1000000, i64::MAX - 1, i64::MAX] {
        let mut buf = Vec::new();
        codec::put_varint(&mut buf, val);
        let mut pos = 0;
        let decoded = codec::get_varint(&buf, &mut pos).expect("decode varint");
        assert_eq!(decoded, val, "zigzag roundtrip failed for {val}");
        assert_eq!(pos, buf.len());
    }
}

// ===========================================================================
// 2. Adversarial PDF Object Token and Slicing Bounds
// ===========================================================================

#[test]
fn test_pdfobj_skip_value_fuzzing_and_clamp() {
    let adversarial_cases: &[&[u8]] = &[
        b"",
        b"<",
        b"<<",
        b"<<<",
        b">>>",
        b"(",
        b"((((",
        b"()()(((",
        b"(\\",
        b"(\\\\",
        b"(\\\\",
        b"[",
        b"[[[[",
        b"[/ / /",
        b"/",
        b"//",
        b"///",
        b"<< /A (unterminated string",
        b"<< /Nested << /Deeper << /Unclosed 123",
        b"[ << /Key (val) >> <ABC 123 ]",
        b"123 0 R",
        b"123",
        b"   ",
        b"\x00\xFF\xFE\xFD",
    ];

    for &input in adversarial_cases {
        let end = skip_value(input, 0);
        assert!(
            end <= input.len(),
            "skip_value must clamp to input.len() (len={}, returned={}) for input {:?}",
            input.len(),
            end,
            String::from_utf8_lossy(input)
        );
    }
}

// ===========================================================================
// 3. Corpus & Malformed Input Regression Tests (PdfFile::open, read_sidecar, Wal::replay)
// ===========================================================================

#[test]
fn hostile_fuzz_seeds_never_panic_core_parsers() {
    let malformed: &[&[u8]] = &[
        b"",
        b"%PDF-1.7\n%%EOF\n",
        b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n999999\n%%EOF\n",
        b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1000000 /First -5 /Length 4 >>\nstream\nabcd\nendstream\nendobj\nstartxref\n9\n%%EOF\n",
        b"\x00\xFF\xFE\xFD%PDF-2.0\nxref\n0 999999999\n",
        b"IWAL\x01\xFF\xFF\xFF\xFF\xFF",
    ];
    for &seed in malformed {
        let _ = inkwell_core::PdfFile::open(seed.to_vec());
        let _ = inkwell_core::pdf::read_sidecar(seed);
    }

    let dir = tempfile::tempdir().unwrap();
    for (i, &seed) in malformed.iter().enumerate() {
        let p = dir.path().join(format!("seed_{i}.wal"));
        std::fs::write(&p, seed).unwrap();
        let _ = inkwell_core::wal::Wal::replay(&p);
    }
}

// ===========================================================================
// 5. Hostile PDF Parsing Bounds (Plan 102)
// ===========================================================================

/// A classic-xref PDF whose objects are `1 0 obj ... endobj`, `2 0 obj ...`, in
/// order, with `/Root 1 0 R`.
fn tiny_pdf(objects: &[&str]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", i + 1, body).as_bytes());
    }
    let xref = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
    for off in &offsets {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).as_bytes(),
    );
    out
}

#[test]
fn tiny_pdf_helper_builds_a_readable_file() {
    let bytes = tiny_pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources <<>> >>",
    ]);
    assert_eq!(inkwell_core::PdfFile::open(bytes).unwrap().page_count(), 1);
}

#[test]
fn a_negative_xref_stream_length_is_an_error_not_a_panic() {
    let mut bytes = b"%PDF-1.7\n".to_vec();
    bytes.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 3 0 R >>\nendobj\n");
    let xref_off = bytes.len();
    bytes.extend_from_slice(
        b"2 0 obj\n<< /Type /XRef /Size 2 /W [1 2 1] /Root 1 0 R /Length -1 >>\nstream\nxx\nendstream\nendobj\n",
    );
    bytes.extend_from_slice(format!("startxref\n{xref_off}\n%%EOF\n").as_bytes());
    assert!(inkwell_core::PdfFile::open(bytes).is_err());
}

#[test]
fn a_negative_sidecar_stream_length_is_reported_as_corrupt() {
    let bytes = tiny_pdf(&[
        "<< /Type /Catalog /Pages 2 0 R /Inkw_Doc 4 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources <<>> >>",
        "<< /Length -1 >>\nstream\nxx\nendstream",
    ]);
    assert!(matches!(
        inkwell_core::pdf::read_sidecar(&bytes),
        Ok(inkwell_core::SidecarStatus::Corrupt(_))
    ));
}

#[test]
fn a_huge_predictor_columns_value_is_an_error_not_an_allocation() {
    for cols in ["4000000000", "-1"] {
        let mut bytes = b"%PDF-1.7\n".to_vec();
        bytes.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 3 0 R >>\nendobj\n");
        let xref_off = bytes.len();
        bytes.extend_from_slice(
            format!(
                "2 0 obj\n<< /Type /XRef /Size 2 /W [1 2 1] /Root 1 0 R /Length 2 /DecodeParms << /Predictor 12 /Columns {cols} >> >>\nstream\nxx\nendstream\nendobj\n"
            )
            .as_bytes(),
        );
        bytes.extend_from_slice(format!("startxref\n{xref_off}\n%%EOF\n").as_bytes());
        assert!(
            inkwell_core::PdfFile::open(bytes).is_err(),
            "Columns {cols} must be rejected"
        );
    }
}

#[test]
fn a_page_tree_that_lists_a_node_twice_is_rejected_quickly() {
    let bytes = tiny_pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [2 0 R 2 0 R] /Count 2 >>",
    ]);
    let started = std::time::Instant::now();
    assert!(inkwell_core::PdfFile::open(bytes).is_err());
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "cyclic page tree rejection took too long: {:?}",
        started.elapsed()
    );
}

#[test]
fn objstm_non_monotonic_offsets_rejected() {
    let stm_body = b"1 10 2 0   << /Type /Catalog >> << /Type /Pages >>";
    let mut bytes = b"%PDF-1.7\n".to_vec();
    let off1 = bytes.len();
    bytes.extend_from_slice(
        format!(
            "1 0 obj\n<< /Type /ObjStm /N 2 /First 11 /Length {} >>\nstream\n",
            stm_body.len()
        )
        .as_bytes(),
    );
    bytes.extend_from_slice(stm_body);
    bytes.extend_from_slice(b"\nendstream\nendobj\n");

    let mut row_bytes = Vec::new();
    // obj 1 -> in ObjStm 1 index 0; obj 2 -> in ObjStm 1 index 1
    row_bytes.extend_from_slice(&[2, 0, 1, 0]);
    row_bytes.extend_from_slice(&[2, 0, 1, 1]);
    let xref_off = bytes.len();
    bytes.extend_from_slice(
        format!(
            "3 0 obj\n<< /Type /XRef /Size 4 /Index [1 2] /W [1 2 1] /Root 1 0 R /Length {} >>\nstream\n",
            row_bytes.len()
        )
        .as_bytes(),
    );
    bytes.extend_from_slice(&row_bytes);
    bytes.extend_from_slice(b"\nendstream\nendobj\n");
    // Also add obj 1 at off1 via Prev? Easier: place ObjStm as obj 10 in classic table?
    // Even simpler: include obj 1 in classic xref and Index [1 1] pointing to InStream? No, XRef needs obj 1 offset.
    // Put ObjStm as obj 4 in the same XRef stream with Index [1 3]:
    let _ = off1;
    let mut full = b"%PDF-1.7\n".to_vec();
    let stm_off = full.len();
    full.extend_from_slice(
        format!(
            "4 0 obj\n<< /Type /ObjStm /N 2 /First 11 /Length {} >>\nstream\n",
            stm_body.len()
        )
        .as_bytes(),
    );
    full.extend_from_slice(stm_body);
    full.extend_from_slice(b"\nendstream\nendobj\n");
    let mut rows = Vec::new();
    rows.extend_from_slice(&[2, 0, 4, 0]); // obj 1 -> stm 4 idx 0
    rows.extend_from_slice(&[2, 0, 4, 1]); // obj 2 -> stm 4 idx 1
    rows.extend_from_slice(&[0, 0, 0, 0]); // obj 3 -> free
    rows.extend_from_slice(&[1, (stm_off >> 8) as u8, (stm_off & 0xff) as u8, 0]); // obj 4 -> at stm_off
    let xoff = full.len();
    full.extend_from_slice(
        format!(
            "5 0 obj\n<< /Type /XRef /Size 6 /Index [1 4] /W [1 2 1] /Root 1 0 R /Length {} >>\nstream\n",
            rows.len()
        )
        .as_bytes(),
    );
    full.extend_from_slice(&rows);
    full.extend_from_slice(b"\nendstream\nendobj\nstartxref\n");
    full.extend_from_slice(format!("{xoff}\n%%EOF\n").as_bytes());
    let _ = xref_off;
    assert!(inkwell_core::PdfFile::open(full).is_err());
}

#[test]
fn xref_index_u64_max_overflow_rejected() {
    let mut bytes = b"%PDF-1.7\n".to_vec();
    bytes.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
    let xref_off = bytes.len();
    bytes.extend_from_slice(
        b"3 0 obj\n<< /Type /XRef /Size 4 /Index [18446744073709551615 2] /W [1 1 1] /Root 1 0 R /Length 6 >>\nstream\n\x01\x09\x00\x01\x09\x00\nendstream\nendobj\n",
    );
    bytes.extend_from_slice(format!("startxref\n{xref_off}\n%%EOF\n").as_bytes());
    assert!(inkwell_core::PdfFile::open(bytes).is_err());
}

#[test]
fn pdfobj_dict_inner_handles_hex_strings_and_unterminated_dicts() {
    let d = b"<< /A <AB>>>";
    // `<< /A <AB>>>` has `<AB>` as value followed by `>>` closing the dict.
    let (s, e) = inkwell_core::pdfobj::dict_inner(d, 0).expect("dict with hex string");
    assert_eq!(&d[s..e], b" /A <AB>");
    assert!(inkwell_core::pdfobj::dict_inner(b"<< /A 1", 0).is_err());
}

#[test]
fn non_ascii_6_byte_hex_color_does_not_panic() {
    let bytes = tiny_pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources <<>> >>",
    ]);
    let mut doc = inkwell_core::Document::for_pdf(1);
    doc.upsert_text(
        0,
        inkwell_core::doc::TextObject {
            id: "txt_nonascii".into(),
            sheet: 0,
            x: 50.0,
            y: 50.0,
            text: "hi".into(),
            font_size: 14.0,
            color: "ééé".into(),
            bold: false,
            italic: false,
            width: 80.0,
            height: 24.0,
        },
    );
    let mut pf = inkwell_core::PdfFile::open(bytes).unwrap();
    pf.write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP)
        .expect("6-byte UTF-8 color string must fall back safely without panicking");
}
