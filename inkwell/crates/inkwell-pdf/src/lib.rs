pub mod normalise;
pub mod outline;
pub mod rasterizer;
pub mod text;

pub use normalise::normalise;
pub use outline::{extract_outline, TocItem};
pub use rasterizer::PdfiumRasterizer;
pub use text::{extract_text, extract_text_spans, extract_page_text_data, extract_page_links, TextSpan, CharSpan, TextLine, PageTextData, PdfLinkItem};

// Re-export core PDFium types so dependents don't need a direct pdfium_render dependency.
pub use pdfium_render::prelude::{Pdfium, PdfiumError};


#[cfg(target_os = "windows")]
const PDFIUM_FILENAMES: &[&str] = &["pdfium.dll"];

#[cfg(target_os = "linux")]
const PDFIUM_FILENAMES: &[&str] = &["libpdfium.so", "libpdfium.so.1"];

#[cfg(target_os = "macos")]
const PDFIUM_FILENAMES: &[&str] = &["libpdfium.dylib"];

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
const PDFIUM_FILENAMES: &[&str] = &["pdfium.dll", "libpdfium.so", "libpdfium.dylib"];

fn is_valid_pdfium_binary(path: &std::path::Path) -> bool {
    path.is_file() && path.metadata().map(|m| m.len() > 1024).unwrap_or(false)
}

/// Initialize PDFium binding by checking `PDFIUM_DLL_DIR`, the executable
/// directory and its known bundle subdirectories (plus Cargo `target/{debug,release}`
/// workspace `bin/` during local development), or the system library.
pub fn init_pdfium() -> Result<Pdfium, PdfiumError> {
    let mut candidate_paths = Vec::new();

    if let Ok(custom_dir) = std::env::var("PDFIUM_DLL_DIR") {
        let trimmed = custom_dir.trim();
        if !trimmed.is_empty() {
            let p = std::path::PathBuf::from(trimmed);
            candidate_paths.push(p.clone());
            candidate_paths.push(p.join("bin"));
            candidate_paths.push(p.join("lib"));
            candidate_paths.push(p.join("lib64"));
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidate_paths.push(dir.to_path_buf());
            candidate_paths.push(dir.join("bin"));
            candidate_paths.push(dir.join("lib"));
            candidate_paths.push(dir.join("lib64"));
            candidate_paths.push(dir.join("resources"));
            candidate_paths.push(dir.join("resources").join("bin"));
            candidate_paths.push(dir.join("resources").join("lib"));
            candidate_paths.push(dir.join("_up_").join("_up_").join("bin"));
            candidate_paths.push(dir.join("resources").join("_up_").join("_up_").join("bin"));

            // In Cargo test/dev builds (`target/{debug,release}` or `target/{debug,release}/{deps,examples}`),
            // also probe up to 2 ancestor levels for the profile dir and workspace `bin/`.
            let profile_dir = [Some(dir), dir.parent()]
                .into_iter()
                .flatten()
                .find(|p| {
                    p.file_name().is_some_and(|n| n == "debug" || n == "release")
                        && p.parent().is_some_and(|t| t.file_name().is_some_and(|n| n == "target"))
                });
            if let Some(prof) = profile_dir {
                candidate_paths.push(prof.to_path_buf());
                candidate_paths.push(prof.join("bin"));
                if let Some(ws_root) = prof.parent().and_then(|t| t.parent()) {
                    candidate_paths.push(ws_root.join("bin"));
                    if ws_root.file_name().is_some_and(|n| n == "inkwell") {
                        if let Some(repo_root) = ws_root.parent() {
                            candidate_paths.push(repo_root.join("bin"));
                        }
                    }
                }
            }
        }
    }

    for dir in &candidate_paths {
        for filename in PDFIUM_FILENAMES {
            let lib_path = dir.join(filename);
            if is_valid_pdfium_binary(&lib_path) {
                match Pdfium::bind_to_library(&lib_path) {
                    Ok(bindings) => {
                        eprintln!("Successfully loaded PDFium library from {:?}", lib_path);
                        return Ok(Pdfium::new(bindings));
                    }
                    Err(PdfiumError::PdfiumLibraryBindingsAlreadyInitialized) => {
                        return Ok(Pdfium::default());
                    }
                    Err(error) => eprintln!("Failed to load PDFium from {lib_path:?}: {error:?}"),
                }
            }
        }
    }

    match Pdfium::bind_to_system_library() {
        Ok(bindings) => Ok(Pdfium::new(bindings)),
        Err(PdfiumError::PdfiumLibraryBindingsAlreadyInitialized) => Ok(Pdfium::default()),
        Err(e) => Err(e),
    }
}

/// Initialize PDFium binding by probing a specific directory and its standard subdirectories.
pub fn init_pdfium_from_dir(dir: &std::path::Path) -> Result<Pdfium, PdfiumError> {
    let candidate_paths = [
        dir.to_path_buf(),
        dir.join("bin"),
        dir.join("lib"),
        dir.join("lib64"),
        dir.join("resources"),
        dir.join("resources").join("bin"),
        dir.join("resources").join("lib"),
        dir.join("_up_").join("_up_").join("bin"),
        dir.join("resources").join("_up_").join("_up_").join("bin"),
    ];

    for d in &candidate_paths {
        for filename in PDFIUM_FILENAMES {
            let lib_path = d.join(filename);
            if is_valid_pdfium_binary(&lib_path) {
                match Pdfium::bind_to_library(&lib_path) {
                    Ok(bindings) => {
                        eprintln!("Successfully loaded PDFium library from {:?}", lib_path);
                        return Ok(Pdfium::new(bindings));
                    }
                    Err(PdfiumError::PdfiumLibraryBindingsAlreadyInitialized) => {
                        return Ok(Pdfium::default());
                    }
                    Err(error) => eprintln!("Failed to load PDFium from {lib_path:?}: {error:?}"),
                }
            }
        }
    }

    Pdfium::bind_to_library(dir.join(PDFIUM_FILENAMES[0])).map(Pdfium::new)
}

