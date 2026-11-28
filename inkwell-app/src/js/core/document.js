/* ============================================================================
 * core/document.js — Authoritative Document Domain Operations for Inkwell
 * Owns document mutations (strokes, images, text, pages) and transaction records.
 * Does not own Tauri IPC transport or rendering logic directly.
 * ========================================================================== */

import { state, emit } from './state.js';
import * as history from './history.js';
import { noteFont } from './note-font.js';
import { recognizedToShapeStroke } from './shapes-model.js';

let _mutationListener = null;

/**
 * Register a listener for persistence (WAL journaling, dirty flags) and compositor invalidation.
 * @param {Function} listener (type, payload) => void
 */
export function setMutationListener(listener) {
  _mutationListener = listener;
}

function notifyMutation(type, payload) {
  state.isDirty = true;
  state.editSeq += 1;
  if (typeof _mutationListener === 'function') {
    try {
      _mutationListener(type, payload);
    } catch (e) {
      console.warn('[inkwell/document] Mutation listener error:', e);
    }
  }
  emit('documentChanged', { type, payload });
}

// ---- Strokes Operations ----

export function rebuildStrokesBySheet() {
  const map = new Map();
  const byId = new Map();
  for (const s of state.strokes || []) {
    if (!s) continue;
    if (s.id != null) byId.set(String(s.id), s);
    if (!s.deleted) {
      const sheet = s.sheet || 0;
      if (!map.has(sheet)) map.set(sheet, []);
      map.get(sheet).push(s);
    }
  }
  state._strokesBySheet = map;
  state._strokesById = byId;
}

export function getStrokesForSheet(sheetIndex) {
  if (!state._strokesBySheet) {
    rebuildStrokesBySheet();
  }
  return state._strokesBySheet.get(sheetIndex) || [];
}

export function addStroke(stroke, { recordHistory = true } = {}) {
  if (!stroke) return;
  if (!state.strokes) state.strokes = [];
  
  stroke.deleted = false;
  state.strokes.push(stroke);

  if (!state._strokesBySheet) state._strokesBySheet = new Map();
  const sheet = stroke.sheet || 0;
  if (!state._strokesBySheet.has(sheet)) state._strokesBySheet.set(sheet, []);
  state._strokesBySheet.get(sheet).push(stroke);

  if (!state._strokesById) state._strokesById = new Map();
  if (stroke.id != null) state._strokesById.set(String(stroke.id), stroke);

  if (recordHistory) {
    history.pushTransaction({
      type: 'add_stroke',
      stroke,
    });
  }

  notifyMutation('add_stroke', { stroke });
  return stroke;
}

export function deleteStrokes(strokeIds, { recordHistory = true } = {}) {
  if (!strokeIds || !strokeIds.length) return [];
  const idSet = new Set(strokeIds.map(String));
  const deletedStrokes = [];

  for (const s of state.strokes) {
    if (!s.deleted && idSet.has(String(s.id))) {
      s.deleted = true;
      deletedStrokes.push(s);
    }
  }

  if (deletedStrokes.length > 0) {
    rebuildStrokesBySheet();
    if (recordHistory) {
      history.pushTransaction({
        type: 'erase_strokes',
        strokes: deletedStrokes,
      });
    }
    notifyMutation('erase_strokes', { strokes: deletedStrokes });
  }

  return deletedStrokes;
}

/**
 * Replace strokes with the vector fragments that survived a partial erase.
 * The removal and the additions are recorded as ONE `erase_strokes`
 * transaction carrying `addedStrokes`, so a single undo restores the original
 * geometry exactly.
 *
 * @param {Array<object>} removedStrokes strokes to hide
 * @param {Array<object>} addedStrokes fragments to add
 */
export function replaceStrokesWithFragments(removedStrokes = [], addedStrokes = [], { recordHistory = true } = {}) {
  const removed = [];
  for (const s of (removedStrokes || [])) {
    if (!s) continue;
    s.deleted = true;
    removed.push(s);
  }
  const added = [];
  for (const f of (addedStrokes || [])) {
    if (!f) continue;
    f.deleted = false;
    if (!state.strokes.includes(f)) state.strokes.push(f);
    added.push(f);
  }
  if (!removed.length && !added.length) return { removed, added };

  rebuildStrokesBySheet();
  if (recordHistory) {
    history.pushTransaction({
      type: 'erase_strokes',
      strokes: removed,
      addedStrokes: added,
    });
  }
  notifyMutation('erase_strokes', { strokes: removed, addedStrokes: added });
  return { removed, added };
}

/** Convenience wrapper for a single split stroke. */
export function replaceStrokeWithFragments(oldStroke, newStrokes = [], { recordHistory = true } = {}) {
  return replaceStrokesWithFragments([oldStroke], newStrokes, { recordHistory });
}

export function clearPageInk(sheetIndex, { recordHistory = true } = {}) {
  const strokesOnSheet = (state.strokes || []).filter(s => !s.deleted && (s.sheet || 0) === sheetIndex);
  if (!strokesOnSheet.length) return [];

  for (const s of strokesOnSheet) {
    s.deleted = true;
  }

  rebuildStrokesBySheet();

  if (recordHistory) {
    history.pushTransaction({
      type: 'erase_strokes',
      strokes: strokesOnSheet,
    });
  }

  notifyMutation('erase_strokes', { strokes: strokesOnSheet });
  return strokesOnSheet;
}

export function ensureImageElement(img, onLoaded) {
  if (!img) return null;
  const url = img.dataUrl || img.data_url;
  if (!url) return null;
  img.dataUrl = url;
  img.data_url = url;

  if (typeof Image === 'undefined') return null;

  if (!img._el || img._el.src !== url) {
    const el = new Image();
    el.onload = () => {
      if (typeof onLoaded === 'function') {
        onLoaded(img);
      } else {
        emit('requestRedraw', {});
      }
    };
    el.src = url;
    img._el = el;
  }
  return img._el;
}

export function upsertImage(imageObj, { recordHistory = true, isNew = false } = {}) {
  if (!imageObj || !imageObj.id) return;
  if (!state.images) state.images = [];

  imageObj.deleted = false;
  const url = imageObj.dataUrl || imageObj.data_url || '';
  imageObj.dataUrl = url;
  imageObj.data_url = url;
  ensureImageElement(imageObj);

  const existingIdx = state.images.findIndex(img => String(img.id) === String(imageObj.id));
  if (existingIdx >= 0) {
    state.images[existingIdx] = imageObj;
  } else {
    state.images.push(imageObj);
  }

  if (recordHistory && isNew) {
    history.pushTransaction({
      type: 'add_image',
      image: imageObj,
    });
  }

  notifyMutation('upsert_image', { image: imageObj, isNew });
  return imageObj;
}

export function deleteImage(imageId, { recordHistory = true } = {}) {
  if (!imageId || !state.images) return null;
  const img = state.images.find(im => String(im.id) === String(imageId));
  if (!img || img.deleted) return null;

  img.deleted = true;

  if (recordHistory) {
    history.pushTransaction({
      type: 'delete_image',
      image: img,
    });
  }

  notifyMutation('delete_image', { image: img });
  return img;
}

// ---- Text Note Operations ----

export function upsertTextObject(textObj, { recordHistory = true, isNew = false } = {}) {
  if (!textObj || !textObj.id) return;
  if (!state.textObjects) state.textObjects = [];

  textObj.deleted = false;
  if (!textObj.width || !textObj.height) {
    const fontSize = textObj.fontSize || 16;
    const lines = (textObj.text || '').split('\n');
    let maxLineW = 100;
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.font = noteFont(fontSize, textObj.bold, textObj.italic);
        for (const line of lines) {
          const w = ctx.measureText(line).width;
          if (w > maxLineW) maxLineW = w;
        }
      }
    }
    textObj.width = Math.max(10, maxLineW + 16);
    textObj.height = Math.max(20, lines.length * fontSize * 1.35 + 8);
  }

  const existingIdx = state.textObjects.findIndex(t => String(t.id) === String(textObj.id));
  if (existingIdx >= 0) {
    state.textObjects[existingIdx] = textObj;
  } else {
    state.textObjects.push(textObj);
  }

  if (recordHistory && isNew) {
    history.pushTransaction({
      type: 'add_text_object',
      textObj,
    });
  }

  notifyMutation('upsert_text', { textObj, isNew });
  return textObj;
}

export function deleteTextObject(textId, { recordHistory = true } = {}) {
  if (!textId || !state.textObjects) return null;
  const t = state.textObjects.find(txt => String(txt.id) === String(textId));
  if (!t || t.deleted) return null;

  t.deleted = true;

  if (recordHistory) {
    history.pushTransaction({
      type: 'delete_text_object',
      textObj: t,
    });
  }

  notifyMutation('delete_text', { textObj: t });
  return t;
}

// ---- Multi-Object Batch Insertion, Deletion & Transformations ----

export function addObjectsBatch({ strokes = [], images = [], textObjects = [] }, { recordHistory = true } = {}) {
  if (!state.strokes) state.strokes = [];
  if (!state.images) state.images = [];
  if (!state.textObjects) state.textObjects = [];

  for (const s of strokes) {
    s.deleted = false;
    state.strokes.push(s);
  }
  for (const img of images) {
    img.deleted = false;
    state.images.push(img);
  }
  for (const t of textObjects) {
    t.deleted = false;
    state.textObjects.push(t);
  }

  if (strokes.length) rebuildStrokesBySheet();

  if (recordHistory) {
    history.pushTransaction({
      type: 'add_objects',
      strokes: [...strokes],
      images: [...images],
      textObjects: [...textObjects],
    });
  }

  notifyMutation('add_objects', { strokes, images, textObjects });
  return { strokes, images, textObjects };
}

export function deleteObjectsBatch({ strokes = [], images = [], textObjects = [] }, { recordHistory = true } = {}) {
  const deletedStrokes = [];
  const deletedImages = [];
  const deletedTexts = [];

  for (const s of strokes) {
    if (!s.deleted) {
      s.deleted = true;
      deletedStrokes.push(s);
    }
  }
  for (const img of images) {
    if (!img.deleted) {
      img.deleted = true;
      deletedImages.push(img);
    }
  }
  for (const t of textObjects) {
    if (!t.deleted) {
      t.deleted = true;
      deletedTexts.push(t);
    }
  }

  if (deletedStrokes.length || deletedImages.length || deletedTexts.length) {
    if (deletedStrokes.length) rebuildStrokesBySheet();
    if (recordHistory) {
      history.pushTransaction({
        type: 'delete_objects',
        strokes: deletedStrokes,
        images: deletedImages,
        textObjects: deletedTexts,
      });
    }
    notifyMutation('delete_objects', {
      strokes: deletedStrokes,
      images: deletedImages,
      textObjects: deletedTexts,
    });
  }
}

function snapshotTransformedStroke(s) {
  const snap = {
    id: s.id,
    sheet: s.sheet ?? 0,
    kind: s.kind || s.tool || 'pen',
    rgb: s.rgb || [0, 0, 0],
    base_width: s.base_width || s.baseWidth || 1.6,
    points: s.points.map(p => ({ ...p })),
  };
  if (s.shape) snap.shape = JSON.parse(JSON.stringify(s.shape));
  return snap;
}

function snapshotTransformedImage(img) {
  return { id: img.id, sheet: img.sheet ?? 0, x: img.x, y: img.y, width: img.width, height: img.height };
}

function snapshotTransformedText(t) {
  return { id: t.id, sheet: t.sheet ?? 0, x: t.x, y: t.y, fontSize: t.fontSize, width: t.width, height: t.height };
}

function applyTransformSnapshot(tx, isUndo) {
  const strokeSnaps = (isUndo ? tx.initialStrokes : tx.finalStrokes) || [];
  const imageSnaps = (isUndo ? tx.initialImages : tx.finalImages) || [];
  const textSnaps = (isUndo ? tx.initialTextObjects : tx.finalTextObjects) || [];

  const updatedStrokes = [];
  for (const snap of strokeSnaps) {
    const s = state.strokes.find(st => st.id === snap.id);
    if (s) {
      s.points = snap.points.map(p => ({ ...p }));
      if (snap.sheet !== undefined) s.sheet = snap.sheet;
      if (snap.kind) s.kind = snap.kind;
      if (snap.rgb) s.rgb = snap.rgb;
      if (snap.base_width) s.base_width = snap.base_width;
      if (snap.shape) s.shape = JSON.parse(JSON.stringify(snap.shape));
      s._cachedPath2D = null;
      if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
        s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
      }
      updatedStrokes.push(s);
    } else {
      updatedStrokes.push(snap);
    }
  }
  rebuildStrokesBySheet();

  const updatedImages = [];
  for (const snap of imageSnaps) {
    const img = (state.images || []).find(im => im.id === snap.id);
    if (img) {
      if (snap.sheet !== undefined) img.sheet = snap.sheet;
      img.x = snap.x; img.y = snap.y;
      img.width = snap.width; img.height = snap.height;
      updatedImages.push(img);
    } else {
      updatedImages.push(snap);
    }
  }

  const updatedTexts = [];
  for (const snap of textSnaps) {
    const t = (state.textObjects || []).find(txt => txt.id === snap.id);
    if (t) {
      if (snap.sheet !== undefined) t.sheet = snap.sheet;
      t.x = snap.x; t.y = snap.y;
      if (snap.fontSize) {
        t.fontSize = snap.fontSize;
        t.font_size = snap.fontSize;
      }
      if (snap.width) t.width = snap.width;
      if (snap.height) t.height = snap.height;
      updatedTexts.push(t);
    } else {
      updatedTexts.push(snap);
    }
  }

  return { strokes: updatedStrokes, images: updatedImages, textObjects: updatedTexts };
}

export function commitTransform({ initialStrokes = [], initialImages = [], initialTextObjects = [], finalStrokes = [], finalImages = [], finalTextObjects = [] }, { recordHistory = true } = {}) {
  if (recordHistory) {
    history.pushTransaction({
      type: 'transform_objects',
      initialStrokes: initialStrokes.map(snapshotTransformedStroke),
      initialImages: initialImages.map(snapshotTransformedImage),
      initialTextObjects: initialTextObjects.map(snapshotTransformedText),
      finalStrokes: finalStrokes.map(snapshotTransformedStroke),
      finalImages: finalImages.map(snapshotTransformedImage),
      finalTextObjects: finalTextObjects.map(snapshotTransformedText),
    });
  }

  notifyMutation('transform_objects', {
    strokes: state.selectedStrokes,
    images: state.selectedImages,
    textObjects: state.selectedTextObjects,
  });
}

// ---- Layers Management (F5) ----

function normalizeLayerList(list) {
  if (!Array.isArray(list) || list.length === 0) {
    return [{ name: 'Ink', visible: true, locked: false }];
  }
  return list.map((l, i) => ({
    name: String((l && l.name) ? l.name : (i === 0 ? 'Ink' : `Layer ${i + 1}`)),
    visible: !(l && l.visible === false),
    locked: !!(l && l.locked),
  }));
}

export function getLayersForSheet(sheet = 0) {
  if (!state.sheetLayers || typeof state.sheetLayers !== 'object') {
    state.sheetLayers = {};
  }
  if (!Array.isArray(state.sheetLayers[sheet]) || state.sheetLayers[sheet].length === 0) {
    state.sheetLayers[sheet] = [{ name: 'Ink', visible: true, locked: false }];
  }
  return state.sheetLayers[sheet];
}

export function getActiveLayerIndex(sheet = 0) {
  const layers = getLayersForSheet(sheet);
  const idx = Number(state.activeLayerIndex) || 0;
  return Math.max(0, Math.min(idx, layers.length - 1));
}

export function isLayerVisible(sheet = 0, layerIndex = 0) {
  const layers = getLayersForSheet(sheet);
  const layer = layers[layerIndex || 0];
  return !layer || layer.visible !== false;
}

export function isLayerLocked(sheet = 0, layerIndex = 0) {
  const layers = getLayersForSheet(sheet);
  const layer = layers[layerIndex || 0];
  return !!(layer && layer.locked);
}

export function isStrokeInteractable(stroke) {
  if (!stroke || stroke.deleted) return false;
  const sheet = stroke.sheet || 0;
  const layer = stroke.layer || 0;
  return isLayerVisible(sheet, layer) && !isLayerLocked(sheet, layer);
}

export function setActiveLayer(sheet, idx) {
  const layers = getLayersForSheet(sheet);
  const clamped = Math.max(0, Math.min(Number(idx) || 0, layers.length - 1));
  state.activeLayerIndex = clamped;
  emit('layersChanged', { sheet, layers, activeLayerIndex: clamped });
  return clamped;
}

export function addLayer(sheet, name = '') {
  const layers = getLayersForSheet(sheet);
  const label = String(name || '').trim() || `Layer ${layers.length + 1}`;
  layers.push({ name: label, visible: true, locked: false });
  const newIdx = layers.length - 1;
  state.activeLayerIndex = newIdx;
  state.isDirty = true;
  emit('layersChanged', { sheet, layers, activeLayerIndex: newIdx });
  return newIdx;
}

export function renameLayer(sheet, idx, newName) {
  const layers = getLayersForSheet(sheet);
  if (idx < 0 || idx >= layers.length) return false;
  const trimmed = String(newName || '').trim();
  if (!trimmed) return false;
  layers[idx].name = trimmed;
  state.isDirty = true;
  emit('layersChanged', { sheet, layers, activeLayerIndex: getActiveLayerIndex(sheet) });
  return true;
}

export function toggleLayerVisibility(sheet, idx) {
  const layers = getLayersForSheet(sheet);
  if (idx < 0 || idx >= layers.length) return false;
  layers[idx].visible = !layers[idx].visible;
  state.isDirty = true;
  emit('layersChanged', { sheet, layers, activeLayerIndex: getActiveLayerIndex(sheet) });
  return layers[idx].visible;
}

export function toggleLayerLock(sheet, idx) {
  const layers = getLayersForSheet(sheet);
  if (idx < 0 || idx >= layers.length) return false;
  layers[idx].locked = !layers[idx].locked;
  state.isDirty = true;
  emit('layersChanged', { sheet, layers, activeLayerIndex: getActiveLayerIndex(sheet) });
  return layers[idx].locked;
}

export function reorderLayer(sheet, fromIdx, toIdx) {
  const layers = getLayersForSheet(sheet);
  if (fromIdx < 0 || toIdx < 0 || fromIdx >= layers.length || toIdx >= layers.length || fromIdx === toIdx) {
    return false;
  }
  const [moved] = layers.splice(fromIdx, 1);
  layers.splice(toIdx, 0, moved);
  const mapLayer = l => {
    const cur = l || 0;
    if (cur === fromIdx) return toIdx;
    if (fromIdx < toIdx) {
      if (cur > fromIdx && cur <= toIdx) return cur - 1;
    } else if (cur >= toIdx && cur < fromIdx) {
      return cur + 1;
    }
    return cur;
  };
  for (const s of state.strokes || []) {
    if (!s.deleted && (s.sheet || 0) === sheet) {
      s.layer = mapLayer(s.layer);
    }
  }
  state.activeLayerIndex = mapLayer(state.activeLayerIndex || 0);
  state.isDirty = true;
  emit('layersChanged', { sheet, layers, activeLayerIndex: state.activeLayerIndex });
  return true;
}

export function deleteLayer(sheet, idx) {
  const layers = getLayersForSheet(sheet);
  if (layers.length <= 1 || idx < 0 || idx >= layers.length) return false;
  layers.splice(idx, 1);
  for (const s of state.strokes || []) {
    if (!s.deleted && (s.sheet || 0) === sheet) {
      const cur = s.layer || 0;
      if (cur === idx) {
        s.deleted = true;
      } else if (cur > idx) {
        s.layer = cur - 1;
      }
    }
  }
  if ((state.activeLayerIndex || 0) >= layers.length) {
    state.activeLayerIndex = layers.length - 1;
  } else if ((state.activeLayerIndex || 0) > idx) {
    state.activeLayerIndex -= 1;
  }
  rebuildStrokesBySheet();
  state.isDirty = true;
  emit('layersChanged', { sheet, layers, activeLayerIndex: state.activeLayerIndex });
  return true;
}

function shiftSheetLayersOnInsert(insertIdx, seedLayers = null) {
  const next = {};
  for (const k of Object.keys(state.sheetLayers || {})) {
    const idx = Number(k);
    if (!Number.isInteger(idx)) continue;
    next[idx >= insertIdx ? idx + 1 : idx] = state.sheetLayers[k];
  }
  next[insertIdx] = normalizeLayerList(seedLayers);
  state.sheetLayers = next;
}

function shiftSheetLayersOnDelete(pageIdx) {
  const next = {};
  for (const k of Object.keys(state.sheetLayers || {})) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx === pageIdx) continue;
    next[idx > pageIdx ? idx - 1 : idx] = state.sheetLayers[k];
  }
  state.sheetLayers = next;
}

function shiftSheetLayersOnReorder(mapIndexFn) {
  const next = {};
  for (const k of Object.keys(state.sheetLayers || {})) {
    const idx = Number(k);
    if (!Number.isInteger(idx)) continue;
    next[mapIndexFn(idx)] = state.sheetLayers[k];
  }
  state.sheetLayers = next;
}

// ---- Document Setup & Page Management ----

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
  state.selectedStrokes = [];
  state.selectedImages = [];
  state.selectedTextObjects = [];
  state.isDirty = false;

  // Clear PDF text layer caches, selection, and search state
  state.pageTextData = {};
  state.pageTextSpans = {};
  state.pageTextLoading = {};
  state.selectedTextSpans = [];
  state.selectedTextString = '';
  state.textSelection = null;
  state.textSelectAnchor = null;
  state.textSelectPending = null;
  state.isSelectingText = false;
  state.searchQuery = '';
  state.searchResults = [];
  state.activeSearchMatch = 0;
  state.isSearching = false;

  rebuildStrokesBySheet();
  history.clearHistory();
  emit('documentLoaded', { pageInfos, strokesCount: strokes.length });
}

function shapeStyleOf(s) {
  return { rgb: [...(s.rgb || [0, 0, 0])], base_width: s.base_width, shape: JSON.parse(JSON.stringify(s.shape)) };
}

function applyShapeStyle(s, style) {
  s.rgb = [...style.rgb];
  s.base_width = style.base_width;
  s.shape = JSON.parse(JSON.stringify(style.shape));
  for (const p of s.points || []) {
    p.w = s.base_width;
    p.sk = s.shape.kind;
  }
  if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
    s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
  }
  s._cachedPath2D = null;
}

/**
 * Restyle shapes (Plan 095) as one undo step. `change(style)` edits a copy of
 * each shape's { rgb, base_width, shape } in place; shapes it leaves equal are
 * not touched.
 */
export function restyleShapes(shapes, change, { recordHistory = true } = {}) {
  const items = [];
  for (const s of shapes) {
    if (!s || !s.shape || s.deleted) continue;
    const before = shapeStyleOf(s);
    const after = shapeStyleOf(s);
    change(after, s);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    applyShapeStyle(s, after);
    items.push({ id: s.id, stroke: s, before, after });
  }
  if (!items.length) return 0;
  if (recordHistory) history.pushTransaction({ type: 'restyle_shapes', items });
  notifyMutation('restyle_shapes', { strokes: items.map(i => i.stroke) });
  return items.length;
}

/**
 * Convert selected freehand ink strokes matching geometric shapes into
 * parametric shapes as one undo step (Plan 095).
 */
export function convertStrokesToShapes(strokes, { recordHistory = true } = {}) {
  const recognize = typeof window !== 'undefined' && window.Ink && window.Ink.recognizeFreehandShape;
  if (typeof recognize !== 'function') return [];
  const pairs = [];
  for (const s of (strokes || [])) {
    if (!s || s.deleted || s.shape || !Array.isArray(s.points) || s.points.length < 6) continue;
    const w = s.base_width || s.baseWidth || 1.6;
    const rec = recognize(s.points, w);
    if (!rec) continue;
    const shape = recognizedToShapeStroke({
      sheet: s.sheet || 0,
      rgb: s.rgb || [0.08, 0.09, 0.14],
      width: w,
      opacity: s.kind === 'highlighter' ? 0.42 : 1,
      pts: rec.points,
      recognized: rec,
    });
    s.deleted = true;
    state.strokes.push(shape);
    pairs.push({ before: s, after: shape });
  }
  if (!pairs.length) return [];
  rebuildStrokesBySheet();
  if (recordHistory) history.pushTransaction({ type: 'convert_to_shape', pairs });
  notifyMutation('convert_to_shape', { pairs });
  return pairs.map(p => p.after);
}

function snapshotAnnotations() {
  return {
    strokes: (state.strokes || []).slice(),
    images: (state.images || []).slice(),
    textObjects: (state.textObjects || []).slice(),
    bookmarks: (state.bookmarks || []).slice(),
  };
}

function applyAnnotations({ strokes = [], images = [], textObjects = [], bookmarks = [] }) {
  state.strokes = strokes;
  state.images = images.map(img => {
    const url = img.dataUrl || img.data_url || '';
    img.dataUrl = url;
    img.data_url = url;
    if (url) ensureImageElement(img);
    return img;
  });
  state.textObjects = textObjects.map(t => {
    const fs = t.fontSize || t.font_size || 16;
    t.fontSize = fs;
    t.font_size = fs;
    return t;
  });
  state.bookmarks = bookmarks;
  state.selectedStrokes = [];
  state.selectedImages = [];
  state.selectedTextObjects = [];
  rebuildStrokesBySheet();
}

/**
 * Replace every annotation at once, as one undo step: how a merge (Plan 092)
 * lands in the session. Pages are unchanged.
 */
export function replaceAnnotations(next, { recordHistory = true, label = '' } = {}) {
  const before = snapshotAnnotations();
  applyAnnotations(next);
  if (recordHistory) {
    history.pushTransaction({ type: 'replace_annotations', label, before, after: snapshotAnnotations() });
  }
  notifyMutation('replace_annotations', { label });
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
    if (s.sheet >= insertIdx) s.sheet += 1;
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
    if (s.sheet >= targetIndex) s.sheet += 1;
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

  // Clone strokes from sourceIndex
  const clonedStrokes = [];
  for (const s of state.strokes || []) {
    if (s.sheet === sourceIndex && !s.deleted) {
      const clone = {
        ...s,
        id: 'stk_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        sheet: targetIndex,
        points: (s.points || []).map(p => ({ ...p })),
        _cachedPath2D: null,
      };
      clonedStrokes.push(clone);
    }
  }
  state.strokes.push(...clonedStrokes);

  // Clone images from sourceIndex
  const clonedImages = [];
  for (const img of state.images || []) {
    if (img.sheet === sourceIndex && !img.deleted) {
      const clone = {
        ...img,
        id: 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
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
      const clone = {
        ...t,
        id: 'txt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        sheet: targetIndex,
      };
      clonedTexts.push(clone);
    }
  }
  state.textObjects.push(...clonedTexts);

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

  state.pageInfos.splice(pageIndex, 1);
  state.pageInfos.forEach((pi, idx) => {
    if (pi) {
      pi.page_index = idx;
      pi.pageIndex = idx;
    }
  });

  // Remove objects on deleted sheet and decrement sheet index for succeeding pages
  state.strokes = (state.strokes || []).filter(s => {
    if (s.sheet === pageIndex) return false;
    if (s.sheet > pageIndex) s.sheet -= 1;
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
      if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
        s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width || 1.6);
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

// ---- Undo / Redo Domain Dispatches ----

export function performUndo() {
  const tx = history.popUndo();
  if (!tx) return false;

  if (tx.type === 'replace_annotations') {
    applyAnnotations(tx.before);
    history.pushRedo(tx);
    notifyMutation('undo_replace_annotations', { label: tx.label });
  } else if (tx.type === 'form_value') {
    // Plan 096: the form overlay applies and journals it (main.js listener)
    history.pushRedo(tx);
    notifyMutation('undo_form_value', { name: tx.name, value: tx.before });
  } else if (tx.type === 'restyle_shapes') {
    for (const it of tx.items) applyShapeStyle(it.stroke, it.before);
    history.pushRedo(tx);
    notifyMutation('undo_restyle_shapes', { strokes: tx.items.map(i => i.stroke) });
  } else if (tx.type === 'convert_to_shape') {
    for (const p of tx.pairs) {
      p.after.deleted = true;
      p.before.deleted = false;
    }
    rebuildStrokesBySheet();
    history.pushRedo(tx);
    notifyMutation('undo_convert_to_shape', { pairs: tx.pairs });
  } else if (tx.type === 'add_stroke' && tx.stroke) {
    tx.stroke.deleted = true;
    rebuildStrokesBySheet();
    history.pushRedo(tx);
    notifyMutation('undo_add_stroke', { stroke: tx.stroke });
  } else if (tx.type === 'erase_strokes' && tx.strokes) {
    for (const s of tx.strokes) s.deleted = false;
    for (const f of (tx.addedStrokes || [])) f.deleted = true;
    rebuildStrokesBySheet();
    history.pushRedo(tx);
    notifyMutation('undo_erase_strokes', { strokes: tx.strokes, addedStrokes: tx.addedStrokes || [] });
  } else if (tx.type === 'delete_objects') {
    for (const s of (tx.strokes || [])) s.deleted = false;
    for (const img of (tx.images || [])) img.deleted = false;
    for (const t of (tx.textObjects || [])) t.deleted = false;
    rebuildStrokesBySheet();
    history.pushRedo(tx);
    notifyMutation('undo_delete_objects', tx);
  } else if (tx.type === 'add_objects') {
    for (const s of (tx.strokes || [])) s.deleted = true;
    for (const img of (tx.images || [])) img.deleted = true;
    for (const t of (tx.textObjects || [])) t.deleted = true;
    rebuildStrokesBySheet();
    history.pushRedo(tx);
    notifyMutation('undo_add_objects', tx);
  } else if (tx.type === 'add_image' && tx.image) {
    tx.image.deleted = true;
    history.pushRedo(tx);
    notifyMutation('undo_add_image', { image: tx.image });
  } else if (tx.type === 'delete_image' && tx.image) {
    tx.image.deleted = false;
    history.pushRedo(tx);
    notifyMutation('undo_delete_image', { image: tx.image });
  } else if (tx.type === 'add_text_object' && tx.textObj) {
    tx.textObj.deleted = true;
    history.pushRedo(tx);
    notifyMutation('undo_add_text_object', { textObj: tx.textObj });
  } else if (tx.type === 'delete_text_object' && tx.textObj) {
    tx.textObj.deleted = false;
    history.pushRedo(tx);
    notifyMutation('undo_delete_text_object', { textObj: tx.textObj });
  } else if (tx.type === 'transform_objects') {
    const updated = applyTransformSnapshot(tx, true);
    history.pushRedo(tx);
    notifyMutation('undo_transform_objects', { ...tx, ...updated });
  } else if (tx.type === 'insert_page') {
    deletePageAtIndex(tx.pageIndex, { recordHistory: false });
    history.pushRedo(tx);
    notifyMutation('undo_insert_page', { pageIndex: tx.pageIndex, pageInfo: tx.pageInfo });
  } else if (tx.type === 'duplicate_page') {
    deletePageAtIndex(tx.targetIndex, { recordHistory: false });
    history.pushRedo(tx);
    notifyMutation('undo_duplicate_page', tx);
  } else if (tx.type === 'delete_page') {
    insertPageAtIndex(tx.pageIndex, tx.pageInfo || { width_pt: 595.0, height_pt: 842.0 }, { recordHistory: false });
    if (tx.strokes) {
      for (const s of tx.strokes) {
        s.sheet = tx.pageIndex;
        s.deleted = false;
        state.strokes.push(s);
      }
    }
    if (tx.images) {
      for (const img of tx.images) {
        img.sheet = tx.pageIndex;
        img.deleted = false;
        state.images.push(img);
      }
    }
    if (tx.textObjects) {
      for (const t of tx.textObjects) {
        t.sheet = tx.pageIndex;
        t.deleted = false;
        state.textObjects.push(t);
      }
    }
    if (tx.bookmarks) {
      for (const bm of tx.bookmarks) {
        bm.page = tx.pageIndex;
        state.bookmarks.push(bm);
      }
    }
    rebuildStrokesBySheet();
    history.pushRedo(tx);
    notifyMutation('undo_delete_page', tx);
  } else if (tx.type === 'reorder_page') {
    reorderPageAtIndex(tx.toIndex, tx.fromIndex, { recordHistory: false });
    history.pushRedo(tx);
    notifyMutation('undo_reorder_page', { fromIndex: tx.toIndex, toIndex: tx.fromIndex });
  } else if (tx.type === 'rotate_page') {
    rotatePageAtIndex(tx.pageIndex, !tx.clockwise, { recordHistory: false });
    history.pushRedo(tx);
    notifyMutation('undo_rotate_page', { pageIndex: tx.pageIndex, clockwise: !tx.clockwise });
  }

  return true;
}

export function performRedo() {
  const tx = history.popRedo();
  if (!tx) return false;

  if (tx.type === 'replace_annotations') {
    applyAnnotations(tx.after);
    history.pushUndoRaw(tx);
    notifyMutation('redo_replace_annotations', { label: tx.label });
  } else if (tx.type === 'form_value') {
    history.pushUndoRaw(tx);
    notifyMutation('redo_form_value', { name: tx.name, value: tx.after });
  } else if (tx.type === 'restyle_shapes') {
    for (const it of tx.items) applyShapeStyle(it.stroke, it.after);
    history.pushUndoRaw(tx);
    notifyMutation('redo_restyle_shapes', { strokes: tx.items.map(i => i.stroke) });
  } else if (tx.type === 'convert_to_shape') {
    for (const p of tx.pairs) {
      p.before.deleted = true;
      p.after.deleted = false;
    }
    rebuildStrokesBySheet();
    history.pushUndoRaw(tx);
    notifyMutation('redo_convert_to_shape', { pairs: tx.pairs });
  } else if (tx.type === 'add_stroke' && tx.stroke) {
    tx.stroke.deleted = false;
    rebuildStrokesBySheet();
    history.pushUndoRaw(tx);
    notifyMutation('redo_add_stroke', { stroke: tx.stroke });
  } else if (tx.type === 'erase_strokes' && tx.strokes) {
    for (const s of tx.strokes) s.deleted = true;
    for (const f of (tx.addedStrokes || [])) f.deleted = false;
    rebuildStrokesBySheet();
    history.pushUndoRaw(tx);
    notifyMutation('redo_erase_strokes', { strokes: tx.strokes, addedStrokes: tx.addedStrokes || [] });
  } else if (tx.type === 'delete_objects') {
    for (const s of (tx.strokes || [])) s.deleted = true;
    for (const img of (tx.images || [])) img.deleted = true;
    for (const t of (tx.textObjects || [])) t.deleted = true;
    rebuildStrokesBySheet();
    history.pushUndoRaw(tx);
    notifyMutation('redo_delete_objects', tx);
  } else if (tx.type === 'add_objects') {
    for (const s of (tx.strokes || [])) s.deleted = false;
    for (const img of (tx.images || [])) img.deleted = false;
    for (const t of (tx.textObjects || [])) t.deleted = false;
    rebuildStrokesBySheet();
    history.pushUndoRaw(tx);
    notifyMutation('redo_add_objects', tx);
  } else if (tx.type === 'transform_objects') {
    const updated = applyTransformSnapshot(tx, false);
    history.pushUndoRaw(tx);
    notifyMutation('redo_transform_objects', { ...tx, ...updated });
  } else if (tx.type === 'add_image' && tx.image) {
    tx.image.deleted = false;
    history.pushUndoRaw(tx);
    notifyMutation('redo_add_image', { image: tx.image });
  } else if (tx.type === 'delete_image' && tx.image) {
    tx.image.deleted = true;
    history.pushUndoRaw(tx);
    notifyMutation('redo_delete_image', { image: tx.image });
  } else if (tx.type === 'add_text_object' && tx.textObj) {
    tx.textObj.deleted = false;
    history.pushUndoRaw(tx);
    notifyMutation('redo_add_text_object', { textObj: tx.textObj });
  } else if (tx.type === 'delete_text_object' && tx.textObj) {
    tx.textObj.deleted = true;
    history.pushUndoRaw(tx);
    notifyMutation('redo_delete_text_object', { textObj: tx.textObj });
  } else if (tx.type === 'insert_page') {
    insertPageAtIndex(tx.pageIndex, tx.pageInfo, { recordHistory: false });
    history.pushUndoRaw(tx);
    notifyMutation('redo_insert_page', { pageIndex: tx.pageIndex, pageInfo: tx.pageInfo });
  } else if (tx.type === 'duplicate_page') {
    insertPageAtIndex(tx.targetIndex, tx.pageInfo, { recordHistory: false });
    if (tx.clonedStrokes) {
      for (const s of tx.clonedStrokes) {
        s.sheet = tx.targetIndex;
        s.deleted = false;
        state.strokes.push(s);
      }
    }
    if (tx.clonedImages) {
      for (const img of tx.clonedImages) {
        img.sheet = tx.targetIndex;
        img.deleted = false;
        state.images.push(img);
      }
    }
    if (tx.clonedTexts) {
      for (const t of tx.clonedTexts) {
        t.sheet = tx.targetIndex;
        t.deleted = false;
        state.textObjects.push(t);
      }
    }
    rebuildStrokesBySheet();
    history.pushUndoRaw(tx);
    notifyMutation('redo_duplicate_page', tx);
  } else if (tx.type === 'delete_page') {
    deletePageAtIndex(tx.pageIndex, { recordHistory: false });
    history.pushUndoRaw(tx);
    notifyMutation('redo_delete_page', tx);
  } else if (tx.type === 'reorder_page') {
    reorderPageAtIndex(tx.fromIndex, tx.toIndex, { recordHistory: false });
    history.pushUndoRaw(tx);
    notifyMutation('redo_reorder_page', { fromIndex: tx.fromIndex, toIndex: tx.toIndex });
  } else if (tx.type === 'rotate_page') {
    rotatePageAtIndex(tx.pageIndex, tx.clockwise, { recordHistory: false });
    history.pushUndoRaw(tx);
    notifyMutation('redo_rotate_page', { pageIndex: tx.pageIndex, clockwise: tx.clockwise });
  }

  return true;
}
