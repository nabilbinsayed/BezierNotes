/* ============================================================================
 * core/document/pages.js — Document Initialization & Page Operations
 * ========================================================================== */

import { state, emit } from '../state.js';
import * as history from '../history.js';
import { notifyMutation, rebuildStrokesBySheet } from './mutations.js';
import { ensureImageElement } from './objects.js';
import {
  getLayersForSheet,
  normalizeLayerList,
  shiftSheetLayersOnInsert,
  shiftSheetLayersOnDelete,
  shiftSheetLayersOnReorder,
} from './layers.js';

export function resetTransientDocumentState() {
  state.pageTextData = {};
  state.pageTextSpans = {};
  state.pageTextLoading = {};
  state.selectedTextSpans = [];
  state.selectedTextString = '';
  state.textSelection = null;
  state.textSelectAnchor = null;
  state.textSelectPending = null;
  state.isSelectingText = false;
  state.activeTextEditorObj = null;
  state.searchQuery = '';
  state.searchResults = [];
  state.activeSearchMatch = 0;
  state.isSearching = false;
  state.mergeHighlight = null;
  state.hoveredLink = null;
  state.selectedStrokes = [];
  state.selectedImages = [];
  state.selectedTextObjects = [];
}

export function setDocument({ pageInfos = [], strokes = [], images = [], textObjects = [], outline = [], bookmarks = [], sheetLayers = null } = {}) {
  state.docGeneration += 1;
  state.pageInfos = pageInfos;
  state.strokes = strokes;
  state.sheetLayers = {};
  for (let i = 0; i < (pageInfos || []).length; i++) {
    if (Array.isArray(sheetLayers) && Array.isArray(sheetLayers[i])) {
      state.sheetLayers[i] = normalizeLayerList(sheetLayers[i]);
    } else {
      let maxLayer = 0;
      for (const s of strokes || []) {
        if (!s.deleted && (s.sheet || 0) === i && (s.layer || 0) > maxLayer) {
          maxLayer = s.layer || 0;
        }
      }
      state.sheetLayers[i] = Array.from({ length: maxLayer + 1 }, (_, li) => ({
        name: li === 0 ? 'Ink' : `Layer ${li + 1}`,
        visible: true,
        locked: false,
      }));
    }
  }
  state.activeLayerIndex = 0;
  state.images = (images || []).map(img => {
    const url = img.dataUrl || img.data_url || '';
    img.dataUrl = url;
    img.data_url = url;
    if (url) {
      ensureImageElement(img);
    }
    return img;
  });
  state.textObjects = (textObjects || []).map(t => {
    const fs = t.fontSize || t.font_size || 16;
    t.fontSize = fs;
    t.font_size = fs;
    return t;
  });
  state.outline = outline;
  state.bookmarks = bookmarks;
  state.isDirty = false;

  resetTransientDocumentState();

  rebuildStrokesBySheet();
  history.clearHistory();
  emit('documentLoaded', { pageInfos, strokesCount: strokes.length });
}

export function insertPageAtIndex(targetIndex, pageInfo, { recordHistory = true } = {}) {
  if (!state.pageInfos) state.pageInfos = [];
  const insertIdx = Math.max(0, Math.min(state.pageInfos.length, targetIndex));
  state.pageInfos.splice(insertIdx, 0, pageInfo);
  state.pageInfos.forEach((pi, idx) => {
    if (pi) {
      pi.page_index = idx;
      pi.pageIndex = idx;
    }
  });

  // Shift sheet index of any existing strokes, images, text, bookmarks on or after insertIdx
  for (const s of state.strokes || []) {
    const sh = s.sheet ?? 0;
    if (sh >= insertIdx) s.sheet = sh + 1;
  }
  for (const img of state.images || []) {
    if (img.sheet >= insertIdx) img.sheet += 1;
  }
  for (const t of state.textObjects || []) {
    if (t.sheet >= insertIdx) t.sheet += 1;
  }
  for (const bm of state.bookmarks || []) {
    if (bm.page >= insertIdx) bm.page += 1;
  }
  shiftSheetLayersOnInsert(insertIdx);

  // Shift cached page text data for indices >= insertIdx
  if (state.pageTextData && Object.keys(state.pageTextData).length > 0) {
    const newPageTextData = {};
    const newPageTextSpans = {};
    for (const key of Object.keys(state.pageTextData).map(Number).sort((a, b) => b - a)) {
      if (key >= insertIdx) {
        newPageTextData[key + 1] = state.pageTextData[key];
        if (state.pageTextSpans && state.pageTextSpans[key]) {
          newPageTextSpans[key + 1] = state.pageTextSpans[key];
        }
      } else {
        newPageTextData[key] = state.pageTextData[key];
        if (state.pageTextSpans && state.pageTextSpans[key]) {
          newPageTextSpans[key] = state.pageTextSpans[key];
        }
      }
    }
    state.pageTextData = newPageTextData;
    state.pageTextSpans = newPageTextSpans;
  }

  state.pageLinks = {};
  state.pageTextLoading = {};
  state.pageLayoutEpoch = (state.pageLayoutEpoch || 0) + 1;

  rebuildStrokesBySheet();
  if (recordHistory) {
    history.pushTransaction({
      type: 'insert_page',
      pageIndex: insertIdx,
      pageInfo: { ...pageInfo },
    });
  }
  notifyMutation('insert_page', { pageIndex: insertIdx, pageInfo });
  return insertIdx;
}

export function insertPage(afterIndex, pageInfo) {
  return insertPageAtIndex(afterIndex + 1, pageInfo);
}

export function duplicatePageAtIndex(sourceIndex, newPageInfo, { recordHistory = true } = {}) {
  if (!state.pageInfos || sourceIndex < 0 || sourceIndex >= state.pageInfos.length) return -1;
  const targetIndex = sourceIndex + 1;
  /** @type {Partial<PageInfo>} */
  const srcPi = state.pageInfos[sourceIndex] || {};
  const pageInfo = newPageInfo ? {
    page_index: targetIndex,
    pageIndex: targetIndex,
    width_pt: newPageInfo.width_pt || srcPi.width_pt || 595.0,
    height_pt: newPageInfo.height_pt || srcPi.height_pt || 842.0,
    template: srcPi.template || 'blank',
  } : {
    page_index: targetIndex,
    pageIndex: targetIndex,
    width_pt: srcPi.width_pt || 595.0,
    height_pt: srcPi.height_pt || 842.0,
    template: srcPi.template || 'blank',
  };

  state.pageInfos.splice(targetIndex, 0, pageInfo);
  state.pageInfos.forEach((pi, idx) => {
    if (pi) {
      pi.page_index = idx;
      pi.pageIndex = idx;
    }
  });

  // Shift existing objects on or after targetIndex
  for (const s of state.strokes || []) {
    const sh = s.sheet ?? 0;
    if (sh >= targetIndex) s.sheet = sh + 1;
  }
  for (const img of state.images || []) {
    if (img.sheet >= targetIndex) img.sheet += 1;
  }
  for (const t of state.textObjects || []) {
    if (t.sheet >= targetIndex) t.sheet += 1;
  }
  for (const bm of state.bookmarks || []) {
    if (bm.page >= targetIndex) bm.page += 1;
  }
  const clonedLayers = getLayersForSheet(sourceIndex).map(l => ({ ...l }));
  shiftSheetLayersOnInsert(targetIndex, clonedLayers);

  const idMap = (newPageInfo && newPageInfo.id_map) ? newPageInfo.id_map : null;

  // Clone strokes (and shapes) from sourceIndex using backend-returned IDs when
  // available so frontend, backend doc, and WAL share exact object IDs immediately.
  const clonedStrokes = [];
  for (const s of state.strokes || []) {
    if (s.sheet === sourceIndex && !s.deleted) {
      const oldId = String(s.id);
      const mappedId = s.shape
        ? (idMap && idMap.shapes && idMap.shapes[oldId])
        : (idMap && idMap.strokes && idMap.strokes[oldId]);
      const clone = {
        ...s,
        id: mappedId || ('stk_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
        _sourceId: oldId,
        sheet: targetIndex,
        points: (s.points || []).map(p => ({ ...p })),
        _cachedPath2D: null,
      };
      if (s.shape) clone.shape = { ...s.shape };
      const sAny = /** @type {any} */ (s);
      if (sAny.textMarkup) /** @type {any} */ (clone).textMarkup = { ...sAny.textMarkup };
      clonedStrokes.push(clone);
    }
  }
  state.strokes.push(...clonedStrokes);

  // Clone images from sourceIndex
  const clonedImages = [];
  for (const img of state.images || []) {
    if (img.sheet === sourceIndex && !img.deleted) {
      const oldId = String(img.id);
      const mappedId = idMap && idMap.images && idMap.images[oldId];
      const clone = {
        ...img,
        id: mappedId || ('img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
        _sourceId: oldId,
        sheet: targetIndex,
      };
      if (clone.dataUrl) ensureImageElement(clone);
      clonedImages.push(clone);
    }
  }
  state.images.push(...clonedImages);

  // Clone textObjects from sourceIndex
  const clonedTexts = [];
  for (const t of state.textObjects || []) {
    if (t.sheet === sourceIndex && !t.deleted) {
      const oldId = String(t.id);
      const mappedId = idMap && idMap.texts && idMap.texts[oldId];
      const clone = {
        ...t,
        id: mappedId || ('txt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
        _sourceId: oldId,
        sheet: targetIndex,
      };
      clonedTexts.push(clone);
    }
  }
  state.textObjects.push(...clonedTexts);

  state.pageLinks = {};
  state.pageTextLoading = {};
  state.pageLayoutEpoch = (state.pageLayoutEpoch || 0) + 1;

  rebuildStrokesBySheet();
  if (recordHistory) {
    history.pushTransaction({
      type: 'duplicate_page',
      sourceIndex,
      targetIndex,
      pageInfo: { ...pageInfo },
      clonedStrokes,
      clonedImages,
      clonedTexts,
      clonedLayers,
    });
  }
  notifyMutation('duplicate_page', { sourceIndex, targetIndex, pageInfo });
  return targetIndex;
}

export function deletePageAtIndex(pageIndex, { recordHistory = true } = {}) {
  if (!state.pageInfos || state.pageInfos.length <= 1) return false;
  if (pageIndex < 0 || pageIndex >= state.pageInfos.length) return false;

  const deletedPageInfo = state.pageInfos[pageIndex] ? { ...state.pageInfos[pageIndex] } : null;
  const deletedStrokes = (state.strokes || []).filter(s => s.sheet === pageIndex && !s.deleted).map(s => ({ ...s }));
  const deletedImages = (state.images || []).filter(img => img.sheet === pageIndex && !img.deleted).map(img => ({ ...img }));
  const deletedTexts = (state.textObjects || []).filter(t => t.sheet === pageIndex && !t.deleted).map(t => ({ ...t }));
  const deletedBookmarks = (state.bookmarks || []).filter(bm => bm.page === pageIndex).map(bm => ({ ...bm }));
  const deletedLayers = (state.sheetLayers && Array.isArray(state.sheetLayers[pageIndex]))
    ? state.sheetLayers[pageIndex].map(l => ({ ...l }))
    : null;

  state.pageInfos.splice(pageIndex, 1);
  state.pageInfos.forEach((pi, idx) => {
    if (pi) {
      pi.page_index = idx;
      pi.pageIndex = idx;
    }
  });

  // Remove objects on deleted sheet and decrement sheet index for succeeding pages
  state.strokes = (state.strokes || []).filter(s => {
    const sh = s.sheet ?? 0;
    if (sh === pageIndex) return false;
    if (sh > pageIndex) s.sheet = sh - 1;
    return true;
  });

  state.images = (state.images || []).filter(img => {
    if (img.sheet === pageIndex) return false;
    if (img.sheet > pageIndex) img.sheet -= 1;
    return true;
  });

  state.textObjects = (state.textObjects || []).filter(t => {
    if (t.sheet === pageIndex) return false;
    if (t.sheet > pageIndex) t.sheet -= 1;
    return true;
  });

  state.bookmarks = (state.bookmarks || []).filter(bm => {
    if (bm.page === pageIndex) return false;
    if (bm.page > pageIndex) bm.page -= 1;
    return true;
  });
  shiftSheetLayersOnDelete(pageIndex);

  state.pageTextData = {};
  state.pageTextSpans = {};
  state.pageLinks = {};
  state.pageTextLoading = {};
  state.pageLayoutEpoch = (state.pageLayoutEpoch || 0) + 1;

  rebuildStrokesBySheet();
  if (recordHistory) {
    history.pushTransaction({
      type: 'delete_page',
      pageIndex,
      pageInfo: deletedPageInfo,
      strokes: deletedStrokes,
      images: deletedImages,
      textObjects: deletedTexts,
      bookmarks: deletedBookmarks,
      layers: deletedLayers,
    });
  }
  notifyMutation('delete_page', { pageIndex });
  return true;
}

export function reorderPageAtIndex(fromIndex, toIndex, { recordHistory = true } = {}) {
  if (!state.pageInfos || fromIndex < 0 || fromIndex >= state.pageInfos.length ||
      toIndex < 0 || toIndex >= state.pageInfos.length || fromIndex === toIndex) {
    return false;
  }

  const [movedPage] = state.pageInfos.splice(fromIndex, 1);
  state.pageInfos.splice(toIndex, 0, movedPage);
  state.pageInfos.forEach((pi, idx) => {
    if (pi) {
      pi.page_index = idx;
      pi.pageIndex = idx;
    }
  });

  function mapIndex(idx) {
    if (idx === fromIndex) return toIndex;
    if (fromIndex < toIndex) {
      if (idx > fromIndex && idx <= toIndex) return idx - 1;
    } else {
      if (idx >= toIndex && idx < fromIndex) return idx + 1;
    }
    return idx;
  }

  for (const s of state.strokes || []) {
    s.sheet = mapIndex(s.sheet);
  }
  for (const img of state.images || []) {
    img.sheet = mapIndex(img.sheet);
  }
  for (const t of state.textObjects || []) {
    t.sheet = mapIndex(t.sheet);
  }
  for (const bm of state.bookmarks || []) {
    bm.page = mapIndex(bm.page);
  }
  shiftSheetLayersOnReorder(mapIndex);

  state.pageTextData = {};
  state.pageTextSpans = {};
  state.pageLinks = {};
  state.pageTextLoading = {};
  state.pageLayoutEpoch = (state.pageLayoutEpoch || 0) + 1;

  rebuildStrokesBySheet();
  if (recordHistory) {
    history.pushTransaction({
      type: 'reorder_page',
      fromIndex,
      toIndex,
    });
  }
  notifyMutation('reorder_page', { fromIndex, toIndex });
  return true;
}

export function rotatePageAtIndex(pageIndex, clockwise = true, { recordHistory = true } = {}) {
  if (!state.pageInfos || pageIndex < 0 || pageIndex >= state.pageInfos.length) {
    return false;
  }

  const pi = state.pageInfos[pageIndex];
  const origW = pi.width_pt || 595.0;
  const origH = pi.height_pt || 842.0;

  pi.width_pt = origH;
  pi.height_pt = origW;
  if (pi.width) pi.width = origH;
  if (pi.height) pi.height = origW;

  // Rotate strokes on this sheet
  for (const s of state.strokes || []) {
    if (s.sheet === pageIndex && !s.deleted) {
      for (const p of s.points || []) {
        const ox = p.x !== undefined ? p.x : p[0];
        const oy = p.y !== undefined ? p.y : p[1];
        if (clockwise) {
          p.x = origH - oy;
          p.y = ox;
        } else {
          p.x = oy;
          p.y = origW - ox;
        }
      }
      const sAny = /** @type {any} */ (s);
      const tm = sAny.textMarkup || sAny.text_markup;
      if (tm && Array.isArray(tm.rect) && tm.rect.length >= 4) {
        const [rx0, ry0, rx1, ry1] = tm.rect;
        const corners = [
          [rx0, ry0], [rx1, ry0], [rx1, ry1], [rx0, ry1],
        ].map(([cx, cy]) => clockwise ? [origH - cy, cx] : [cy, origW - cx]);
        const nx0 = Math.min(...corners.map(c => c[0]));
        const ny0 = Math.min(...corners.map(c => c[1]));
        const nx1 = Math.max(...corners.map(c => c[0]));
        const ny1 = Math.max(...corners.map(c => c[1]));
        tm.rect = [nx0, ny0, nx1, ny1];
      }
      if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
        s.bbox = window.Ink.computeStrokeBbox(s.points || [], s.base_width || 1.6);
      }
      s._cachedPath2D = null;
    }
  }

  // Rotate images on this sheet
  for (const img of state.images || []) {
    if (img.sheet === pageIndex && !img.deleted) {
      const ox = img.x;
      const oy = img.y;
      const ow = img.width;
      const oh = img.height;
      if (clockwise) {
        img.x = origH - oy - oh;
        img.y = ox;
        img.width = oh;
        img.height = ow;
      } else {
        img.x = oy;
        img.y = origW - ox - ow;
        img.width = oh;
        img.height = ow;
      }
    }
  }

  // Rotate textObjects on this sheet
  for (const t of state.textObjects || []) {
    if (t.sheet === pageIndex && !t.deleted) {
      const ox = t.x;
      const oy = t.y;
      const ow = t.width || 120;
      const oh = t.height || 30;
      if (clockwise) {
        t.x = origH - oy - oh;
        t.y = ox;
        t.width = oh;
        t.height = ow;
      } else {
        t.x = oy;
        t.y = origW - ox - ow;
        t.width = oh;
        t.height = ow;
      }
    }
  }

  if (state.pageTextData) delete state.pageTextData[pageIndex];
  if (state.pageTextSpans) delete state.pageTextSpans[pageIndex];
  if (state.pageLinks) delete state.pageLinks[pageIndex];
  if (state.pageTextLoading) delete state.pageTextLoading[pageIndex];
  state.pageLayoutEpoch = (state.pageLayoutEpoch || 0) + 1;

  rebuildStrokesBySheet();
  if (recordHistory) {
    history.pushTransaction({
      type: 'rotate_page',
      pageIndex,
      clockwise,
    });
  }
  notifyMutation('rotate_page', { pageIndex, clockwise });
  return true;
}

/**
 * Update local page dimensions and shift page-local annotations horizontally
 * after an incremental left/right margin expansion.
 * @param {number} pageIndex
 * @param {number} leftPt
 * @param {number} rightPt
 * @param {number} [newWidthPt]
 */
export function expandPageMarginAtIndex(pageIndex, leftPt = 0, rightPt = 0, newWidthPt = undefined) {
  if (!state.pageInfos || pageIndex < 0 || pageIndex >= state.pageInfos.length) {
    return false;
  }
  const pi = state.pageInfos[pageIndex];
  const origW = pi.width_pt || pi.width || 595.0;
  const nextW = (typeof newWidthPt === 'number' && Number.isFinite(newWidthPt) && newWidthPt > 0)
    ? newWidthPt
    : (origW + Math.max(0, leftPt) + Math.max(0, rightPt));

  pi.width_pt = nextW;
  if (pi.width) pi.width = nextW;

  if (leftPt > 0) {
    for (const s of state.strokes || []) {
      if (s.sheet === pageIndex && !s.deleted) {
        for (const p of s.points || []) {
          if (p.x !== undefined) p.x += leftPt;
          else if (Array.isArray(p)) p[0] += leftPt;
        }
        const sAny = /** @type {any} */ (s);
        const tm = sAny.textMarkup || sAny.text_markup;
        if (tm && Array.isArray(tm.rect) && tm.rect.length >= 4) {
          tm.rect = [tm.rect[0] + leftPt, tm.rect[1], tm.rect[2] + leftPt, tm.rect[3]];
        }
        if (typeof window !== 'undefined' && window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
          s.bbox = window.Ink.computeStrokeBbox(s.points || [], s.base_width || 1.6);
        }
        s._cachedPath2D = null;
      }
    }
    for (const img of state.images || []) {
      if (img.sheet === pageIndex && !img.deleted) img.x += leftPt;
    }
    for (const t of state.textObjects || []) {
      if (t.sheet === pageIndex && !t.deleted) t.x += leftPt;
    }
  }

  if (state.pageTextData) delete state.pageTextData[pageIndex];
  if (state.pageTextSpans) delete state.pageTextSpans[pageIndex];
  if (state.pageLinks) delete state.pageLinks[pageIndex];
  if (state.pageTextLoading) delete state.pageTextLoading[pageIndex];
  state.pageLayoutEpoch = (state.pageLayoutEpoch || 0) + 1;

  rebuildStrokesBySheet();
  notifyMutation('expand_page_margin', { pageIndex, leftPt, rightPt });
  return true;
}
