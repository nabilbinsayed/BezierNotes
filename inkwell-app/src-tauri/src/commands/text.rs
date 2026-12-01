//! PDF text: search, per-page spans and character data, and the outline.

use super::*;

#[derive(Debug, Serialize, Deserialize)]
pub struct SearchResultItem {
    pub page_index: usize,
    pub snippet: String,
    pub match_count: usize,
}

fn is_word_boundary(chars: &[char], idx_opt: Option<usize>) -> bool {
    match idx_opt.and_then(|i| chars.get(i)) {
        None => true,
        Some(c) => !(c.is_alphanumeric() || *c == '_'),
    }
}

fn search_page_text(
    page_text: &str,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
) -> Option<(String, usize)> {
    if page_text.is_empty() || query.is_empty() {
        return None;
    }
    let orig_chars: Vec<char> = page_text.chars().collect();
    let q_chars: Vec<char> = if case_sensitive {
        query.chars().collect()
    } else {
        query.chars().flat_map(|c| c.to_lowercase()).collect()
    };
    if q_chars.is_empty() {
        return None;
    }

    // Build folded char stream alongside each folded char's source index in
    // `orig_chars` so Unicode case-folding expansions (e.g. 'İ' -> "i\u{307}")
    // never desynchronise snippet slicing bounds.
    let mut folded: Vec<char> = Vec::with_capacity(orig_chars.len());
    let mut orig_map: Vec<usize> = Vec::with_capacity(orig_chars.len());
    for (orig_idx, &ch) in orig_chars.iter().enumerate() {
        if case_sensitive {
            folded.push(ch);
            orig_map.push(orig_idx);
        } else {
            for lc in ch.to_lowercase() {
                folded.push(lc);
                orig_map.push(orig_idx);
            }
        }
    }

    let q_len = q_chars.len();
    if folded.len() < q_len {
        return None;
    }

    let mut first_orig_range: Option<(usize, usize)> = None;
    let mut match_count = 0usize;
    let mut i = 0usize;
    while i + q_len <= folded.len() {
        if folded[i..i + q_len] == q_chars[..] {
            let orig_start = orig_map[i];
            let orig_end = orig_map[i + q_len - 1] + 1;
            let boundary_ok = !whole_word
                || (is_word_boundary(&orig_chars, orig_start.checked_sub(1))
                    && is_word_boundary(&orig_chars, Some(orig_end)));
            if boundary_ok {
                if first_orig_range.is_none() {
                    first_orig_range = Some((orig_start, orig_end));
                }
                match_count += 1;
                i += q_len;
                continue;
            }
        }
        i += 1;
    }

    let (m_start, m_end) = first_orig_range?;
    let start = m_start.saturating_sub(40).min(orig_chars.len());
    let end = (m_end + 40).min(orig_chars.len()).max(start);
    let snippet_str: String = orig_chars[start..end].iter().collect();
    let snippet = format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        snippet_str.replace('\n', " "),
        if end < orig_chars.len() { "…" } else { "" }
    );
    Some((snippet, match_count))
}

fn search_pdf_blocking(
    state: &AppState,
    sess: &DocSession,
    query: String,
    case_sensitive: bool,
    whole_word: bool,
) -> Result<Vec<SearchResultItem>, String> {
    let query_trimmed = query.trim();
    if query_trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let bytes = sess
        .pdf_bytes
        .lock()
        .map_err(|e| format!("Lock error: {e}"))?
        .clone()
        .ok_or("No PDF loaded")?;

    let known_pages = sess
        .page_dimensions
        .lock()
        .ok()
        .map(|d| d.len())
        .unwrap_or(0);

    // Check if all pages already exist in cache before touching PDFium.
    let all_cached = known_pages > 0
        && (0..known_pages).all(|i| cached_page_text(sess, i as u32).is_some());

    if all_cached {
        let mut results = Vec::new();
        for i in 0..known_pages {
            if let Some(data) = cached_page_text(sess, i as u32) {
                if let Some((snippet, match_count)) =
                    search_page_text(&data.text, query_trimmed, case_sensitive, whole_word)
                {
                    results.push(SearchResultItem {
                        page_index: i,
                        snippet,
                        match_count,
                    });
                }
            }
        }
        return Ok(results);
    }

    let pdf_meta = PdfFile::open(bytes.to_vec()).ok();
    let pdfium_guard = state.pdfium.lock().map_err(|e| format!("Lock error: {e}"))?;
    let pdfium = pdfium_guard.as_ref().ok_or("PDFium not available")?;
    let doc = load_pdfium_doc(pdfium, &bytes, sess)
        .map_err(|e| format!("PDFium load error: {e:?}"))?;

    let mut results = Vec::new();
    let n_pages = doc.pages().len() as usize;

    for i in 0..n_pages {
        let page_index = i as u32;
        // Reuse the memoized page text model: a full-document search must not
        // re-parse every page through PDFium on each keystroke.
        let data = match cached_page_text(sess, page_index) {
            Some(cached) => cached,
            None => {
                let (page_box, rotate) = pdf_meta
                    .as_ref()
                    .and_then(|pf| pf.page_box_and_rotate_at(i))
                    .map(|(b, r)| (Some(b), r))
                    .unwrap_or((None, 0));
                let extracted = inkwell_pdf::extract_page_text_data(&doc, page_index, page_box, rotate);
                store_page_text(sess, page_index, extracted)
            }
        };
        if let Some((snippet, match_count)) =
            search_page_text(&data.text, query_trimmed, case_sensitive, whole_word)
        {
            results.push(SearchResultItem {
                page_index: i,
                snippet,
                match_count,
            });
        }
    }

    Ok(results)
}

#[tauri::command]
pub async fn search_pdf(
    query: String,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<Vec<SearchResultItem>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let cs = case_sensitive.unwrap_or(false);
    let ww = whole_word.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        search_pdf_blocking(&state, &sess, query, cs, ww)
    })
    .await
    .map_err(|e| format!("Search task failed: {e}"))?
}

#[tauri::command]
pub async fn get_page_text_spans(
    page_index: usize,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<Vec<inkwell_pdf::TextSpan>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        if let Some(cached) = cached_page_text(&sess, page_index as u32) {
            return Ok(cached.spans.clone());
        }

        let bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();
        let Some(bytes) = bytes_opt else {
            return Ok(Vec::new());
        };

        let (page_box, rotate) = page_box_and_rotate(&bytes, page_index);
        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        let pdfium = pdfium_guard.as_ref().ok_or("PDFium not available")?;

        let doc = load_pdfium_doc(pdfium, &bytes, &sess)
            .map_err(|e| format!("PDFium load error: {e:?}"))?;

        let data = inkwell_pdf::extract_page_text_data(&doc, page_index as u32, page_box, rotate);
        let spans = data.spans.clone();
        store_page_text(&sess, page_index as u32, data);
        Ok(spans)
    })
    .await
    .map_err(|e| format!("Text span task failed: {e}"))?
}

#[tauri::command]
pub async fn get_page_text_data(
    page_index: usize,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<inkwell_pdf::PageTextData, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        if let Some(cached) = cached_page_text(&sess, page_index as u32) {
            return Ok((*cached).clone());
        }

        let bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();
        let Some(bytes) = bytes_opt else {
            return Ok(inkwell_pdf::PageTextData {
                page_index,
                text: String::new(),
                lines: Vec::new(),
                chars: Vec::new(),
                spans: Vec::new(),
            });
        };

        let (page_box, rotate) = page_box_and_rotate(&bytes, page_index);
        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        let pdfium = pdfium_guard.as_ref().ok_or("PDFium not available")?;

        let doc = load_pdfium_doc(pdfium, &bytes, &sess)
            .map_err(|e| format!("PDFium load error: {e:?}"))?;

        let data = inkwell_pdf::extract_page_text_data(&doc, page_index as u32, page_box, rotate);
        Ok((*store_page_text(&sess, page_index as u32, data)).clone())
    })
    .await
    .map_err(|e| format!("Text data task failed: {e}"))?
}

#[tauri::command]
pub async fn get_pdf_outline(
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<Vec<inkwell_pdf::TocItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let bytes = lock_or_recover(&sess.pdf_bytes, "pdf_bytes")
            .clone()
            .ok_or("No PDF loaded")?;

        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        let pdfium = pdfium_guard.as_ref().ok_or("PDFium not available")?;

        let doc = load_pdfium_doc(pdfium, &bytes, &sess)
            .map_err(|e| format!("PDFium load error: {e:?}"))?;

        Ok(inkwell_pdf::extract_outline(&doc))
    })
    .await
    .map_err(|e| format!("Outline task failed: {e}"))?
}

fn page_box_and_rotate(bytes: &[u8], page_index: usize) -> (Option<[f64; 4]>, i32) {
    PdfFile::open(bytes.to_vec())
        .ok()
        .and_then(|pf| pf.page_box_and_rotate_at(page_index))
        .map(|(b, r)| (Some(b), r))
        .unwrap_or((None, 0))
}

#[tauri::command]
pub async fn get_page_links(
    page_index: usize,
    doc_id: Option<String>,
    app: tauri::AppHandle,
) -> Result<Vec<inkwell_pdf::PdfLinkItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<AppState>();
        let sess = state.existing_session(doc_id.as_deref())?;
        let bytes_opt = lock_or_recover(&sess.pdf_bytes, "pdf_bytes").clone();
        let Some(bytes) = bytes_opt else {
            return Ok(Vec::new());
        };
        let (page_box, rotate) = page_box_and_rotate(&bytes, page_index);

        let pdfium_guard = lock_or_recover(&state.pdfium, "pdfium");
        let pdfium = pdfium_guard.as_ref().ok_or("PDFium not available")?;
        let doc = load_pdfium_doc(pdfium, &bytes, &sess)
            .map_err(|e| format!("PDFium load error: {e:?}"))?;

        Ok(inkwell_pdf::extract_page_links(&doc, page_index as u32, page_box, rotate))
    })
    .await
    .map_err(|e| format!("Page links task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::search_page_text;

    #[test]
    fn search_page_text_handles_case_whole_word_and_unicode_expansion() {
        let text = "İİİİİ Hello World hello catalog cat Cat_1 cat";

        let expanded = search_page_text(text, "İİİİİ", false, false).expect("case-fold expansion match");
        assert_eq!(expanded.1, 1);

        // Matches after 5x 'İ' (10 folded chars -> 5 source chars) must still slice exact source bounds.
        let shifted = search_page_text("İİİİİ end", "end", false, false).expect("post-expansion slice");
        assert_eq!(shifted.1, 1);
        assert_eq!(shifted.0, "İİİİİ end");

        let sensitive = search_page_text(text, "Hello", true, false).expect("case-sensitive match");
        assert_eq!(sensitive.1, 1);
        assert_eq!(
            search_page_text(text, "hello", false, false).expect("case-insensitive").1,
            2
        );

        let any_cat = search_page_text(text, "cat", false, false).expect("substring cat");
        assert_eq!(any_cat.1, 4);

        let whole_cat = search_page_text(text, "cat", false, true).expect("whole-word cat");
        assert_eq!(whole_cat.1, 2);

        let exact_whole = search_page_text(text, "Cat_1", true, true).expect("underscore part of word");
        assert_eq!(exact_whole.1, 1);
    }

    #[test]
    fn search_page_text_matches_greek_sigma_consistently() {
        let text = "Τεστ ΑΣ τέλος";
        let res = search_page_text(text, "ΑΣ", false, true).expect("symmetric char fold");
        assert_eq!(res.1, 1);
    }
}
