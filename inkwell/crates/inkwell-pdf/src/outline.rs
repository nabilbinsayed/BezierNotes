use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MAX_OUTLINE_DEPTH: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TocItem {
    pub title: String,
    pub page_index: Option<usize>,
    pub children: Vec<TocItem>,
}

fn extract_from_bookmark<'a>(
    bookmark: &PdfBookmark<'a>,
    visited: &mut HashSet<PdfBookmark<'a>>,
    depth: usize,
) -> Option<TocItem> {
    if depth >= MAX_OUTLINE_DEPTH || !visited.insert(bookmark.clone()) {
        return None;
    }

    let title = bookmark.title().unwrap_or_else(|| "Untitled".to_string());
    let page_index = bookmark.destination()
        .and_then(|d| d.page_index().ok())
        .map(|p| p as usize)
        .or_else(|| match bookmark.action() {
            Some(PdfAction::LocalDestination(local)) => {
                local.destination().ok().and_then(|d| d.page_index().ok()).map(|p| p as usize)
            }
            _ => None,
        });

    let mut children = Vec::new();
    let mut child = bookmark.first_child();
    while let Some(c) = child {
        if let Some(item) = extract_from_bookmark(&c, visited, depth + 1) {
            children.push(item);
        }
        child = c.next_sibling();
    }

    Some(TocItem {
        title,
        page_index,
        children,
    })
}

pub fn extract_outline(document: &PdfDocument<'_>) -> Vec<TocItem> {
    let mut items = Vec::new();
    let mut visited = HashSet::new();
    // Walk top-level siblings from root() rather than bookmarks().iter(),
    // because bookmarks().iter() performs a flat pre-order traversal of all
    // descendants and would duplicate every nested child at top level.
    let mut current = document.bookmarks().root();
    while let Some(bookmark) = current {
        if let Some(item) = extract_from_bookmark(&bookmark, &mut visited, 0) {
            items.push(item);
        }
        current = bookmark.next_sibling();
    }
    items
}
