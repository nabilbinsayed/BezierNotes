use std::path::PathBuf;

fn main() {
    tauri_build::build();

    // Auto-copy platform-specific PDFium shared library into the cargo output directory (target/{profile}/)
    // so the app can find it at runtime without manual setup.
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let workspace_root = manifest_dir.join("..").join("..");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let lib_filename = match target_os.as_str() {
        "linux" => "libpdfium.so",
        "macos" => "libpdfium.dylib",
        _ => "pdfium.dll",
    };

    let src_lib = workspace_root.join("bin").join(lib_filename);

    // OUT_DIR is target/<profile>/build/<pkg>-<hash>/out (older Cargo) or
    // target/<profile>/build/<pkg>/<hash>/out (Cargo 1.100+). Find the
    // enclosing `build` directory rather than assuming a fixed ancestor depth
    // so we always copy into target/<profile>/.
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let profile_dir = out_dir
        .ancestors()
        .find(|p| p.file_name().is_some_and(|n| n == "build"))
        .and_then(|p| p.parent())
        .or_else(|| out_dir.ancestors().nth(3))
        .expect("OUT_DIR has unexpected layout")
        .to_path_buf();
    let dst_lib = profile_dir.join(lib_filename);

    if src_lib.exists() && !files_identical(&src_lib, &dst_lib) {
        // Never overwrite an active shared library in-place (on Linux,
        // `fs::copy` opens the destination with O_TRUNC and corrupts mmap'd
        // GOT/RELRO pages of any running inkwell-app process). Write to a
        // sibling temp file and atomically rename so running processes keep
        // their old inode safely mapped.
        let tmp_lib = profile_dir.join(format!(".{lib_filename}.tmp.{}", std::process::id()));
        match std::fs::copy(&src_lib, &tmp_lib).and_then(|_| std::fs::rename(&tmp_lib, &dst_lib)) {
            Ok(()) => {
                println!(
                    "cargo:warning=Copied {lib_filename} to {:?}",
                    dst_lib
                );
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp_lib);
                // Non-fatal: warn but don't break the build.
                println!(
                    "cargo:warning=Could not copy {lib_filename} from {:?} to {:?}: {}",
                    src_lib, dst_lib, e
                );
            }
        }
    }

    // Re-run this script if source libraries or any nested frontend files in ../src change.
    println!("cargo:rerun-if-changed=../../bin/pdfium.dll");
    println!("cargo:rerun-if-changed=../../bin/libpdfium.so");
    println!("cargo:rerun-if-changed=../../bin/libpdfium.dylib");
    println!("cargo:rerun-if-changed=build.rs");
    emit_rerun_recursive(&manifest_dir.join("..").join("src"));
}

fn files_identical(src: &std::path::Path, dst: &std::path::Path) -> bool {
    let (Ok(sm), Ok(dm)) = (std::fs::metadata(src), std::fs::metadata(dst)) else {
        return false;
    };
    if sm.len() != dm.len() {
        return false;
    }
    match (std::fs::read(src), std::fs::read(dst)) {
        (Ok(sb), Ok(db)) => sb == db,
        _ => false,
    }
}

fn emit_rerun_recursive(dir: &std::path::Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                emit_rerun_recursive(&path);
            } else {
                println!("cargo:rerun-if-changed={}", path.display());
            }
        }
    }
}
