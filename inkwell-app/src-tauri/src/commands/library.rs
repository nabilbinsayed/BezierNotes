//! Course / Notebook Library commands: pinned OS folder scanning, cross-PDF
//! full-text search, and creating new notebooks directly inside a folder.
//! Pure File-over-App: never copies user files into a proprietary database.

use super::*;
use std::time::UNIX_EPOCH;

const MAX_SCAN_FILES: usize = 200;
const MAX_SCAN_DEPTH: usize = 2;
const MAX_SEARCH_FILES: usize = 80;
const MAX_SEARCH_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PAGES_PER_FILE_SEARCH: usize = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryFolderFile {
    pub path: String,
    pub name: String,
    pub relative_dir: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibrarySearchHit {
    pub path: String,
    pub file_name: String,
    pub page_index: usize,
    pub snippet: String,
    pub match_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibrarySearchResponse {
    pub hits: Vec<LibrarySearchHit>,
    pub searched_files: usize,
    pub truncated: bool,
}

fn is_hidden_name(name: &std::ffi::OsStr) -> bool {
    name.to_str().is_some_and(|s| s.starts_with('.'))
}

fn collect_folder_pdfs(
    root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<LibraryFolderFile>,
) {
    if depth > MAX_SCAN_DEPTH || out.len() >= MAX_SCAN_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut subdirs: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let fname = entry.file_name();
        if is_hidden_name(&fname) {
            continue;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            if depth < MAX_SCAN_DEPTH {
                subdirs.push(path);
            }
            continue;
        }
        if !ft.is_file() {
            continue;
        }
        if !path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
        {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
            .unwrap_or(0);
        let rel_dir = dir
            .strip_prefix(root)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let name = fname.to_string_lossy().to_string();
        out.push(LibraryFolderFile {
            path: path.to_string_lossy().to_string(),
            name,
            relative_dir: rel_dir,
            size_bytes: meta.len(),
            modified_ms,
        });
        if out.len() >= MAX_SCAN_FILES {
            return;
        }
    }
    subdirs.sort();
    for sub in subdirs {
        if out.len() >= MAX_SCAN_FILES {
            break;
        }
        collect_folder_pdfs(root, &sub, depth + 1, out);
    }
}

pub(crate) fn scan_library_folder_inner(folder_path: &str) -> Result<Vec<LibraryFolderFile>, String> {
    let root = PathBuf::from(folder_path);
    refuse_parent_dir(&root, "library folder path")?;
    if !root.exists() || !root.is_dir() {
        return Err(format!("Folder does not exist: {}", root.display()));
    }
    let mut files = Vec::new();
    collect_folder_pdfs(&root, &root, 0, &mut files);
    files.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(files)
}

#[tauri::command]
pub async fn pick_library_folder_dialog(window: tauri::Window) -> Result<String, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        window.dialog().file().blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("Folder picker task failed: {e}"))?;

    match picked {
        Some(fp) => {
            let pb = fp.into_path().map_err(|e| e.to_string())?;
            Ok(pb.to_string_lossy().to_string())
        }
        None => Err("CANCELLED".to_string()),
    }
}

#[tauri::command]
pub async fn scan_library_folder(folder_path: String) -> Result<Vec<LibraryFolderFile>, String> {
    tauri::async_runtime::spawn_blocking(move || scan_library_folder_inner(&folder_path))
        .await
        .map_err(|e| format!("Scan library folder task failed: {e}"))?
}

pub(crate) fn search_library_folder_inner(
    state: &AppState,
    folder_path: &str,
    query: &str,
    max_results: usize,
) -> Result<LibrarySearchResponse, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(LibrarySearchResponse {
            hits: Vec::new(),
            searched_files: 0,
            truncated: false,
        });
    }
    let cap = max_results.clamp(1, 200);
    let files = scan_library_folder_inner(folder_path)?;
    let mut hits = Vec::new();
    let mut searched_files = 0usize;
    let mut truncated = false;

    for file in files.into_iter().take(MAX_SEARCH_FILES) {
        if file.size_bytes == 0 || file.size_bytes > MAX_SEARCH_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = std::fs::read(&file.path) else {
            continue;
        };
        searched_files += 1;

        // Lock PDFium per file so live viewport tile renders are never starved.
        let file_hits: Vec<LibrarySearchHit> = {
            let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
            let Some(pdfium) = pdfium_guard.as_ref() else {
                return Err("PDFium is unavailable, so cross-PDF search cannot run.".to_string());
            };
            let Ok(doc) = pdfium.load_pdf_from_byte_slice(&bytes, None) else {
                continue;
            };
            let n_pages = (doc.pages().len() as usize).min(MAX_PAGES_PER_FILE_SEARCH);
            let mut local = Vec::new();
            for page_idx in 0..n_pages {
                let Ok(page) = doc.pages().get((page_idx as u16).into()) else {
                    continue;
                };
                let Ok(txt) = page.text() else {
                    continue;
                };
                let page_text = txt.all();
                if let Some((snippet, match_count)) =
                    text::search_page_text(&page_text, q, false, false)
                {
                    local.push(LibrarySearchHit {
                        path: file.path.clone(),
                        file_name: file.name.clone(),
                        page_index: page_idx,
                        snippet,
                        match_count,
                    });
                    if hits.len() + local.len() >= cap {
                        truncated = true;
                        break;
                    }
                }
            }
            local
        };

        hits.extend(file_hits);
        if hits.len() >= cap {
            hits.truncate(cap);
            truncated = true;
            break;
        }
    }

    crate::trim_allocator();
    Ok(LibrarySearchResponse {
        hits,
        searched_files,
        truncated,
    })
}

#[tauri::command]
pub async fn search_library_folder(
    folder_path: String,
    query: String,
    max_results: Option<usize>,
    app: tauri::AppHandle,
) -> Result<LibrarySearchResponse, String> {
    let cap = max_results.unwrap_or(60).clamp(1, 200);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        search_library_folder_inner(state.inner(), &folder_path, &query, cap)
    })
    .await
    .map_err(|e| format!("Library search task failed: {e}"))?
}

fn sanitize_notebook_filename(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Notebook name cannot be empty.".to_string());
    }
    let cleaned: String = trimmed
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | '\0' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() {
        return Err("Notebook name contains no valid filename characters.".to_string());
    }
    if cleaned.to_lowercase().ends_with(".pdf") {
        Ok(cleaned)
    } else {
        Ok(format!("{cleaned}.pdf"))
    }
}

fn minimal_blank_pdf_bytes(w: f64, h: f64) -> Vec<u8> {
    let header = "%PDF-1.7\n";
    let obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
    let obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
    let obj3 = format!(
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {:.2} {:.2}] /Resources <<>> >>\nendobj\n",
        w, h
    );
    let off1 = header.len();
    let off2 = off1 + obj1.len();
    let off3 = off2 + obj2.len();
    let startxref = off3 + obj3.len();
    let xref_and_trailer = format!(
        "xref\n0 4\n0000000000 65535 f \n{:010} 00000 n \n{:010} 00000 n \n{:010} 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        off1, off2, off3, startxref
    );
    format!("{header}{obj1}{obj2}{obj3}{xref_and_trailer}").into_bytes()
}

pub(crate) fn create_notebook_in_folder_inner(
    folder_path: &str,
    file_name: &str,
    width_pt: f64,
    height_pt: f64,
    template: Option<&str>,
) -> Result<String, String> {
    let root = PathBuf::from(folder_path);
    refuse_parent_dir(&root, "library folder path")?;
    if !root.exists() || !root.is_dir() {
        return Err(format!("Folder does not exist: {}", root.display()));
    }
    if !width_pt.is_finite()
        || !height_pt.is_finite()
        || width_pt < 72.0
        || height_pt < 72.0
        || width_pt > 14400.0
        || height_pt > 14400.0
    {
        return Err("Invalid notebook page dimensions.".to_string());
    }

    let safe_name = sanitize_notebook_filename(file_name)?;
    let target = root.join(&safe_name);
    if target.exists() {
        return Err(format!("A file named \"{safe_name}\" already exists in this folder."));
    }

    let mut bytes = minimal_blank_pdf_bytes(width_pt, height_pt);
    let cleaned_tpl = template
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "blank");
    if let Some(tpl) = cleaned_tpl {
        let mut pf = PdfFile::open(bytes.clone())
            .map_err(|e| format!("Failed preparing template notebook: {e}"))?;
        let mut doc = Document::for_pdf(1);
        doc.sheets[0].template = Some(tpl.to_string());
        pf.write_document(&doc, 32)
            .map_err(|e| format!("Failed applying template to notebook: {e}"))?;
        bytes = pf.finish();
    }

    atomic_write(&target, &bytes)
        .map_err(|e| format!("Failed writing new notebook {}: {e}", target.display()))?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn create_notebook_in_folder(
    folder_path: String,
    file_name: String,
    width_pt: Option<f64>,
    height_pt: Option<f64>,
    template: Option<String>,
) -> Result<String, String> {
    let w = width_pt.unwrap_or(595.28);
    let h = height_pt.unwrap_or(841.89);
    tauri::async_runtime::spawn_blocking(move || {
        create_notebook_in_folder_inner(&folder_path, &file_name, w, h, template.as_deref())
    })
    .await
    .map_err(|e| format!("Create notebook task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "inkwell-lib-test-{name}-{}-{}",
            std::process::id(),
            SCRATCH_NONCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn scan_library_folder_finds_nested_pdfs_and_skips_hidden() {
        let root = temp_dir("scan");
        std::fs::write(root.join("lecture01.pdf"), minimal_blank_pdf_bytes(595.0, 842.0)).unwrap();
        std::fs::write(root.join("notes.txt"), b"ignore me").unwrap();
        std::fs::create_dir_all(root.join("Week 1")).unwrap();
        std::fs::write(
            root.join("Week 1").join("hw1.PDF"),
            minimal_blank_pdf_bytes(595.0, 842.0),
        )
        .unwrap();
        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::write(
            root.join(".hidden").join("secret.pdf"),
            minimal_blank_pdf_bytes(595.0, 842.0),
        )
        .unwrap();

        let files = scan_library_folder_inner(root.to_str().unwrap()).unwrap();
        let names: Vec<&str> = files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names.len(), 2);
        assert!(names.contains(&"lecture01.pdf"));
        assert!(names.contains(&"hw1.PDF"));
        let hw = files.iter().find(|f| f.name == "hw1.PDF").unwrap();
        assert_eq!(hw.relative_dir, "Week 1");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn create_notebook_in_folder_writes_valid_pdf_and_refuses_overwrite() {
        let root = temp_dir("create");
        let created = create_notebook_in_folder_inner(
            root.to_str().unwrap(),
            "Linear Algebra Lecture 5",
            595.28,
            841.89,
            Some("grid"),
        )
        .unwrap();
        let created_path = PathBuf::from(&created);
        assert!(created_path.exists());
        assert_eq!(
            created_path.file_name().and_then(|n| n.to_str()),
            Some("Linear Algebra Lecture 5.pdf")
        );

        let bytes = std::fs::read(&created_path).unwrap();
        let pf = PdfFile::open(bytes).unwrap();
        assert_eq!(pf.page_count(), 1);
        let sidecar = pf.read_sidecar_status().unwrap();
        let doc = match sidecar {
            SidecarStatus::Ok(d) => d,
            _ => panic!("expected Ok sidecar"),
        };
        assert_eq!(doc.sheets[0].template.as_deref(), Some("grid"));

        // Second create with same name must refuse overwrite.
        let dup = create_notebook_in_folder_inner(
            root.to_str().unwrap(),
            "Linear Algebra Lecture 5",
            595.28,
            841.89,
            None,
        );
        assert!(dup.is_err());

        let _ = std::fs::remove_dir_all(&root);
    }
}
