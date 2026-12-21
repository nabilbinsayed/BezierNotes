//! `beziernotes` headless CLI (`info`, `validate`, `export`, `merge`).

use inkwell_core::clock::{self, DeviceIdentity};
use inkwell_core::merge;
use inkwell_core::pdf::{self, PdfFile, SidecarStatus, DEFAULT_GROUP};
use inkwell_core::SheetKind;
use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "\
usage:
  beziernotes info <file.pdf>
  beziernotes validate <file.pdf>
  beziernotes export <file.pdf> -o <out.pdf> [--flatten] [--strict-native] [--author <name>]
  beziernotes compact <file.pdf> [-o <out.pdf>] [--strict-native]
  beziernotes merge <a.pdf> <b.pdf> -o <out.pdf>";

fn read_bytes(p: &PathBuf) -> Result<Vec<u8>, String> {
    std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()))
}

fn cli_hostname() -> String {
    if let Ok(h) = std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")) {
        let t = h.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    if let Ok(raw) = std::fs::read_to_string("/etc/hostname") {
        let t = raw.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    String::new()
}

fn cmd_info(args: &[String]) -> Result<(), String> {
    let [file] = args else {
        return Err("usage: beziernotes info <file.pdf>".into());
    };
    let path = PathBuf::from(file);
    let bytes = read_bytes(&path)?;
    let pdf = PdfFile::open(bytes.clone()).map_err(|e| format!("{}: {e}", path.display()))?;
    let pages = pdf.page_count();
    let real_pages = pdf.real_page_count();
    let base_len = pdf::writable_base(&bytes).len();
    let status = pdf::read_sidecar(&bytes).map_err(|e| format!("sidecar error: {e}"))?;

    let (status_label, doc_opt) = match status {
        SidecarStatus::Ok(doc) => ("ok", Some(doc)),
        SidecarStatus::Absent => ("absent", None),
        SidecarStatus::Stale(doc) => ("stale", Some(doc)),
        SidecarStatus::Corrupt(reason) => {
            println!("file: {}", path.display());
            println!("pages: {pages} (real: {real_pages})");
            println!("sidecar: corrupt ({reason})");
            println!("base_bytes: {base_len} / {}", bytes.len());
            return Ok(());
        }
        SidecarStatus::TooNew(v) => {
            println!("file: {}", path.display());
            println!("pages: {pages} (real: {real_pages})");
            println!("sidecar: too_new (v{v})");
            println!("base_bytes: {base_len} / {}", bytes.len());
            return Ok(());
        }
    };

    println!("file: {}", path.display());
    println!("pages: {pages} (real: {real_pages})");
    println!("sidecar: {status_label}");
    println!("base_bytes: {base_len} / {}", bytes.len());

    if let Some(doc) = doc_opt {
        let canvas_sheets = doc.sheets.iter().filter(|s| s.kind == SheetKind::FreeCanvas).count();
        let strokes = doc.stroke_count();
        let shapes: usize = doc.sheets.iter().map(|s| s.shapes.len()).sum();
        let texts: usize = doc.sheets.iter().map(|s| s.text_objects.len()).sum();
        let images: usize = doc.sheets.iter().map(|s| s.images.len()).sum();
        let bookmarks = doc.bookmarks.len();
        println!("schema: {}", inkwell_core::doc::SIDECAR_VERSION);
        println!("generation: {}", doc.generation);
        println!("sheets: {} (canvas: {canvas_sheets})", doc.sheets.len());
        println!("strokes: {strokes}, shapes: {shapes}, texts: {texts}, images: {images}, bookmarks: {bookmarks}");
        let mut device_ids: Vec<String> = doc
            .peers
            .iter()
            .map(|(id, peer)| format!("0x{id:016x} ({})", peer.label))
            .collect();
        if device_ids.is_empty() {
            device_ids.push(format!("none (input: {})", doc.device.model));
        }
        println!("devices: {}", device_ids.join(", "));
    }
    Ok(())
}

fn cmd_validate(args: &[String]) -> Result<(), String> {
    let [file] = args else {
        return Err("usage: beziernotes validate <file.pdf>".into());
    };
    let path = PathBuf::from(file);
    let bytes = read_bytes(&path)?;
    let _pdf = PdfFile::open(bytes.clone()).map_err(|e| format!("invalid PDF: {e}"))?;
    let base = pdf::writable_base(&bytes);
    if base.is_empty() {
        return Err("writable base is empty".into());
    }
    if base.len() != bytes.len() {
        PdfFile::open(base.to_vec()).map_err(|e| format!("corrupt writable base: {e}"))?;
    }
    match pdf::read_sidecar(&bytes).map_err(|e| format!("sidecar read error: {e}"))? {
        SidecarStatus::Ok(_) | SidecarStatus::Absent | SidecarStatus::Stale(_) => {
            println!("valid: {}", path.display());
            Ok(())
        }
        SidecarStatus::Corrupt(reason) => Err(format!("corrupt sidecar: {reason}")),
        SidecarStatus::TooNew(v) => Err(format!("unsupported newer sidecar version v{v}")),
    }
}

fn cmd_export(args: &[String]) -> Result<(), String> {
    let mut input: Option<PathBuf> = None;
    let mut out: Option<PathBuf> = None;
    let mut flatten = false;
    let mut strict_native = false;
    let mut author: Option<String> = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "-o" | "--output" => {
                let val = it.next().ok_or("usage: beziernotes export <file.pdf> -o <out.pdf> [--flatten] [--strict-native] [--author <name>]")?;
                out = Some(PathBuf::from(val));
            }
            "--flatten" => flatten = true,
            "--strict-native" => strict_native = true,
            "--author" => {
                let val = it.next().ok_or("--author requires a value")?;
                author = Some(val.clone());
            }
            _ if input.is_none() => input = Some(PathBuf::from(a)),
            other => return Err(format!("unexpected argument: {other}")),
        }
    }
    let (Some(in_path), Some(out_path)) = (input, out) else {
        return Err("usage: beziernotes export <file.pdf> -o <out.pdf> [--flatten] [--strict-native] [--author <name>]".into());
    };
    let bytes = read_bytes(&in_path)?;
    let opened = PdfFile::open(bytes.clone()).map_err(|e| format!("{}: {e}", in_path.display()))?;
    let doc = match pdf::read_sidecar(&bytes).map_err(|e| format!("sidecar error: {e}"))? {
        SidecarStatus::Ok(d) | SidecarStatus::Stale(d) => d,
        SidecarStatus::Absent => opened.recover_ink_from_annots().0,
        SidecarStatus::Corrupt(reason) => return Err(format!("cannot export: corrupt sidecar ({reason})")),
        SidecarStatus::TooNew(v) => return Err(format!("cannot export: unsupported newer format v{v}")),
    };

    let base = pdf::writable_base(&bytes);
    let mut writer = PdfFile::open(base.to_vec()).map_err(|e| format!("base PDF error: {e}"))?;
    writer.set_annot_style(if strict_native {
        pdf::AnnotStyle::StrictNative
    } else {
        pdf::AnnotStyle::Universal
    });
    if author.is_none() {
        author = std::env::var("USER")
            .or_else(|_| std::env::var("USERNAME"))
            .ok()
            .filter(|s| !s.trim().is_empty());
    }
    writer.set_author(author);
    let now_s = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .ok();
    writer.set_timestamp(now_s);
    if flatten {
        writer
            .write_document_flattened(&doc, DEFAULT_GROUP)
            .map_err(|e| format!("flattened export error: {e}"))?;
    } else {
        writer
            .write_document(&doc, DEFAULT_GROUP)
            .map_err(|e| format!("export error: {e}"))?;
    }
    let out_bytes = writer.finish();
    inkwell_core::wal::atomic_write(&out_path, &out_bytes)
        .map_err(|e| format!("{}: {e}", out_path.display()))?;
    println!(
        "exported {} ({} strokes, flatten={flatten}) -> {}",
        in_path.display(),
        doc.stroke_count(),
        out_path.display()
    );
    Ok(())
}

fn parse_merge(args: &[String]) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let mut inputs = Vec::new();
    let mut out = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "-o" | "--output" => out = Some(PathBuf::from(it.next().ok_or(USAGE)?)),
            _ => inputs.push(PathBuf::from(a)),
        }
    }
    match (inputs.as_slice(), out) {
        ([a, b], Some(o)) => Ok((a.clone(), b.clone(), o)),
        _ => Err("usage: beziernotes merge <a.pdf> <b.pdf> -o <out.pdf>".into()),
    }
}

fn cmd_merge(args: &[String]) -> Result<(), String> {
    let (a, b, out) = parse_merge(args)?;
    let (ba, bb) = (read_bytes(&a)?, read_bytes(&b)?);
    let host = cli_hostname();
    // Stamps only what a copy saved before Plan 091 left unstamped.
    let me = DeviceIdentity {
        id: clock::derive_u128(&[b"beziernotes-cli", host.as_bytes()]) as u64 | 1,
        label: format!(
            "BezierNotes CLI on {}",
            if host.is_empty() { "this computer" } else { &host }
        ),
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (bytes, report) = merge::merge_files(&ba, &bb, &me, now).map_err(|e| e.to_string())?;
    inkwell_core::wal::atomic_write(&out, &bytes)
        .map_err(|e| format!("{}: {e}", out.display()))?;
    println!(
        "merged into {}: {} added from {}, {} removed, {} changed, {} conflict(s), {} page(s) kept because of ink",
        out.display(),
        report.added.len(),
        b.display(),
        report.removed.len(),
        report.changed.len(),
        report.conflicts.len(),
        report.pages_kept_by_ink.len()
    );
    for c in &report.conflicts {
        let won = match c.winner {
            merge::Side::Ours => "first",
            merge::Side::Theirs => "second",
        };
        println!(
            "  conflict {}: kept the {won} file's version ({:?} vs {:?})",
            c.id, c.ours, c.theirs
        );
    }
    Ok(())
}

fn repack_base_with_qpdf(base: &[u8]) -> Option<Vec<u8>> {
    let dir = std::env::temp_dir();
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let in_tmp = dir.join(format!("bn-compact-in-{pid}-{nanos}.pdf"));
    let out_tmp = dir.join(format!("bn-compact-out-{pid}-{nanos}.pdf"));
    if inkwell_core::wal::atomic_write(&in_tmp, base).is_err() {
        return None;
    }
    let status = std::process::Command::new("qpdf")
        .args(["--object-streams=generate", "--recompress-flate", "--compress-streams=y"])
        .arg(&in_tmp)
        .arg(&out_tmp)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    let result = match status {
        Ok(st) if st.success() || st.code() == Some(3) => std::fs::read(&out_tmp).ok(),
        _ => None,
    };
    let _ = std::fs::remove_file(&in_tmp);
    let _ = std::fs::remove_file(&out_tmp);
    result.filter(|b| !b.is_empty() && PdfFile::open(b.clone()).is_ok())
}

fn cmd_compact(args: &[String]) -> Result<(), String> {
    let mut input: Option<PathBuf> = None;
    let mut out: Option<PathBuf> = None;
    let mut strict_native = false;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "-o" | "--output" => {
                let val = it.next().ok_or("usage: beziernotes compact <file.pdf> [-o <out.pdf>] [--strict-native]")?;
                out = Some(PathBuf::from(val));
            }
            "--strict-native" => strict_native = true,
            _ if input.is_none() => input = Some(PathBuf::from(a)),
            other => return Err(format!("unexpected argument: {other}")),
        }
    }
    let Some(in_path) = input else {
        return Err("usage: beziernotes compact <file.pdf> [-o <out.pdf>] [--strict-native]".into());
    };
    let out_path = out.unwrap_or_else(|| in_path.clone());
    let bytes = read_bytes(&in_path)?;
    let before = bytes.len();
    let opened = PdfFile::open(bytes.clone()).map_err(|e| format!("{}: {e}", in_path.display()))?;
    let doc = match pdf::read_sidecar(&bytes).map_err(|e| format!("sidecar error: {e}"))? {
        SidecarStatus::Ok(d) | SidecarStatus::Stale(d) => d,
        SidecarStatus::Absent => opened.recover_ink_from_annots().0,
        SidecarStatus::Corrupt(reason) => return Err(format!("cannot compact: corrupt sidecar ({reason})")),
        SidecarStatus::TooNew(v) => return Err(format!("cannot compact: unsupported newer format v{v}")),
    };

    let base = pdf::writable_base(&bytes);
    let repacked = repack_base_with_qpdf(base);
    let base_bytes = repacked.as_deref().unwrap_or(base);
    let mut writer = PdfFile::open(base_bytes.to_vec()).map_err(|e| format!("base PDF error: {e}"))?;
    writer.set_annot_style(if strict_native {
        pdf::AnnotStyle::StrictNative
    } else {
        pdf::AnnotStyle::Universal
    });
    writer
        .write_document(&doc, DEFAULT_GROUP)
        .map_err(|e| format!("compact write error: {e}"))?;
    let out_bytes = writer.finish();
    let after = out_bytes.len();
    inkwell_core::wal::atomic_write(&out_path, &out_bytes)
        .map_err(|e| format!("{}: {e}", out_path.display()))?;
    let saved = before.saturating_sub(after);
    let pct = if before > 0 { (saved as f64 * 100.0) / before as f64 } else { 0.0 };
    println!(
        "compacted {} -> {} ({before} -> {after} bytes, saved {saved} bytes / {pct:.1}%, qpdf={})",
        in_path.display(),
        out_path.display(),
        repacked.is_some()
    );
    Ok(())
}

fn run(args: &[String]) -> Result<(), String> {
    let Some((cmd, rest)) = args.split_first() else {
        return Err(USAGE.into());
    };
    match cmd.as_str() {
        "info" => cmd_info(rest),
        "validate" => cmd_validate(rest),
        "export" => cmd_export(rest),
        "compact" => cmd_compact(rest),
        "merge" => cmd_merge(rest),
        "-h" | "--help" | "help" => {
            println!("{USAGE}");
            Ok(())
        }
        other => Err(format!("unknown subcommand {other:?}\n{USAGE}")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("beziernotes: {e}");
            ExitCode::FAILURE
        }
    }
}
