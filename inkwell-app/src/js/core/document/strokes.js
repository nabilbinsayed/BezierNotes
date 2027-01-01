/* ============================================================================
 * core/document/strokes.js — Stroke, Shape & Bulk Annotation Operations
 * ========================================================================== */

import { state } from '../state.js';
import * as history from '../history.js';
import { recognizedToShapeStroke } from '../shapes-model.js';
import { notifyMutation, rebuildStrokesBySheet } from './mutations.js';
import { ensureImageElement } from './objects.js';
import { getLayersForSheet } from './layers.js';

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
 * @param {Array<StrokeRecord>} removedStrokes strokes to hide
 * @param {Array<StrokeRecord>} addedStrokes fragments to add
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

function shapeStyleOf(s) {
  return { rgb: [...(s.rgb || [0, 0, 0])], base_width: s.base_width, shape: JSON.parse(JSON.stringify(s.shape)) };
}

export function applyShapeStyle(s, style) {
  s.rgb = [...style.rgb];
  s.cssColor = null;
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

function rgbArrayEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 3 || b.length < 3) return false;
  return Math.abs(a[0] - b[0]) < 1e-3 && Math.abs(a[1] - b[1]) < 1e-3 && Math.abs(a[2] - b[2]) < 1e-3;
}

function rgbUnitToHex(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return '#141724';
  return '#' + rgb.slice(0, 3)
    .map(v => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0'))
    .join('');
}

export function applyStrokeColor(s, rgb) {
  s.rgb = [...rgb];
  s.cssColor = null;
}

/**
 * Recolor any selection of freehand ink strokes, highlighters, parametric
 * shapes, and/or text objects as a single undoable transaction.
 * @param {any[]} strokes
 * @param {[number, number, number]} rgb
 * @param {{ textObjects?: any[], recordHistory?: boolean }} [opts]
 * @returns {number} count of objects whose color changed
 */
export function recolorSelection(strokes, rgb, { textObjects = [], recordHistory = true } = {}) {
  if (!Array.isArray(rgb) || rgb.length < 3) return 0;
  const nextRgb = [
    Math.max(0, Math.min(1, Number(rgb[0]))),
    Math.max(0, Math.min(1, Number(rgb[1]))),
    Math.max(0, Math.min(1, Number(rgb[2]))),
  ];
  const nextHex = rgbUnitToHex(nextRgb);
  const strokeItems = [];
  for (const s of (strokes || [])) {
    if (!s || s.deleted) continue;
    const beforeRgb = Array.isArray(s.rgb) ? [...s.rgb] : [0.08, 0.09, 0.14];
    if (rgbArrayEqual(beforeRgb, nextRgb)) continue;
    applyStrokeColor(s, nextRgb);
    strokeItems.push({ id: s.id, stroke: s, beforeRgb, afterRgb: [...nextRgb] });
  }
  const textItems = [];
  for (const t of (textObjects || [])) {
    if (!t || t.deleted) continue;
    const beforeColor = String(t.color || '#141724');
    if (beforeColor.toLowerCase() === nextHex.toLowerCase()) continue;
    t.color = nextHex;
    textItems.push({ id: t.id, textObj: t, beforeColor, afterColor: nextHex });
  }
  const total = strokeItems.length + textItems.length;
  if (!total) return 0;
  if (recordHistory) {
    history.pushTransaction({ type: 'recolor_strokes', strokeItems, textItems });
  }
  notifyMutation('recolor_strokes', {
    strokes: strokeItems.map(i => i.stroke),
    textObjects: textItems.map(i => i.textObj),
  });
  return total;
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
      layer: s.layer || 0,
      rgb: s.rgb || [0.08, 0.09, 0.14],
      width: w,
      opacity: s.kind === 'highlighter' ? 0.42 : 1,
      pts: rec.points,
      recognized: rec,
    });
    if (!shape) continue;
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

export function applyAnnotations({ strokes = [], images = [], textObjects = [], bookmarks = [] }) {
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

/** Assign one or more strokes / parametric shapes to a target layer index. */
export function setStrokesLayer(strokes, layerIdx) {
  const list = Array.isArray(strokes) ? strokes.filter(s => s && !s.deleted) : [];
  if (!list.length || typeof layerIdx !== 'number' || !Number.isFinite(layerIdx)) return [];
  const changed = [];
  for (const s of list) {
    const sheetLayers = getLayersForSheet(s.sheet || 0);
    const clamped = Math.max(0, Math.min(Math.floor(layerIdx), Math.max(0, sheetLayers.length - 1)));
    if ((s.layer || 0) !== clamped) {
      s.layer = clamped;
      changed.push(s);
    }
  }
  if (changed.length) {
    notifyMutation('update_strokes_layer', { strokes: changed });
  }
  return changed;
}

/** Reorder selected strokes / parametric shapes within `state.strokes` ('front' | 'back'). */
export function reorderStrokes(strokes, direction) {
  const list = Array.isArray(strokes) ? strokes.filter(s => s && !s.deleted) : [];
  if (!list.length || !Array.isArray(state.strokes) || state.strokes.length < 2) return false;
  const idSet = new Set(list.map(s => String(s.id)));
  let moved = false;

  if (direction === 'front') {
    const rest = state.strokes.filter(s => !idSet.has(String(s.id)));
    const picked = state.strokes.filter(s => idSet.has(String(s.id)));
    state.strokes = [...rest, ...picked];
    moved = true;
  } else if (direction === 'back') {
    const rest = state.strokes.filter(s => !idSet.has(String(s.id)));
    const picked = state.strokes.filter(s => idSet.has(String(s.id)));
    state.strokes = [...picked, ...rest];
    moved = true;
  }

  if (moved) {
    rebuildStrokesBySheet();
    notifyMutation('reorder_strokes', { strokes: list, direction });
  }
  return moved;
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
