/* ============================================================================
 * core/document/layers.js — Per-Sheet Layer Management (F5)
 * ========================================================================== */

import { state, emit } from '../state.js';
import * as history from '../history.js';
import { notifyMutation, rebuildStrokesBySheet } from './mutations.js';

export function normalizeLayerList(list) {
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
  notifyMutation('layers_meta', { sheet, layers });
  emit('layersChanged', { sheet, layers, activeLayerIndex: newIdx });
  return newIdx;
}

export function renameLayer(sheet, idx, newName) {
  const layers = getLayersForSheet(sheet);
  if (idx < 0 || idx >= layers.length) return false;
  const trimmed = String(newName || '').trim();
  if (!trimmed) return false;
  layers[idx].name = trimmed;
  notifyMutation('layers_meta', { sheet, layers });
  emit('layersChanged', { sheet, layers, activeLayerIndex: getActiveLayerIndex(sheet) });
  return true;
}

export function toggleLayerVisibility(sheet, idx) {
  const layers = getLayersForSheet(sheet);
  if (idx < 0 || idx >= layers.length) return false;
  layers[idx].visible = !layers[idx].visible;
  notifyMutation('layers_meta', { sheet, layers });
  emit('layersChanged', { sheet, layers, activeLayerIndex: getActiveLayerIndex(sheet) });
  return layers[idx].visible;
}

export function toggleLayerLock(sheet, idx) {
  const layers = getLayersForSheet(sheet);
  if (idx < 0 || idx >= layers.length) return false;
  layers[idx].locked = !layers[idx].locked;
  notifyMutation('layers_meta', { sheet, layers });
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
  for (const img of state.images || []) {
    if (!img.deleted && (img.sheet || 0) === sheet) {
      img.layer = mapLayer(img.layer);
    }
  }
  state.activeLayerIndex = mapLayer(state.activeLayerIndex || 0);
  notifyMutation('layers_meta', { sheet, layers });
  emit('layersChanged', { sheet, layers, activeLayerIndex: state.activeLayerIndex });
  return true;
}

export function deleteLayer(sheet, idx, { recordHistory = true } = {}) {
  const layers = getLayersForSheet(sheet);
  if (layers.length <= 1 || idx < 0 || idx >= layers.length) return false;
  const prevActive = state.activeLayerIndex || 0;
  const [removedLayer] = layers.splice(idx, 1);
  const deletedStrokes = [];
  const shiftedStrokes = [];
  for (const s of state.strokes || []) {
    if (!s.deleted && (s.sheet || 0) === sheet) {
      const cur = s.layer || 0;
      if (cur === idx) {
        s.deleted = true;
        deletedStrokes.push(s);
      } else if (cur > idx) {
        s.layer = cur - 1;
        shiftedStrokes.push(s);
      }
    }
  }
  const deletedImages = [];
  const shiftedImages = [];
  for (const img of state.images || []) {
    if (!img.deleted && (img.sheet || 0) === sheet) {
      const cur = img.layer || 0;
      if (cur === idx) {
        img.deleted = true;
        deletedImages.push(img);
      } else if (cur > idx) {
        img.layer = cur - 1;
        shiftedImages.push(img);
      }
    }
  }
  if ((state.activeLayerIndex || 0) >= layers.length) {
    state.activeLayerIndex = layers.length - 1;
  } else if ((state.activeLayerIndex || 0) > idx) {
    state.activeLayerIndex -= 1;
  }
  rebuildStrokesBySheet();
  const payload = {
    sheet,
    index: idx,
    removedLayer: { ...removedLayer },
    prevActive,
    deletedStrokes,
    deletedImages,
    shiftedStrokes,
    shiftedImages,
  };
  if (recordHistory) {
    history.pushTransaction({ type: 'delete_layer', ...payload });
  }
  notifyMutation('delete_layer', payload);
  emit('layersChanged', { sheet, layers, activeLayerIndex: state.activeLayerIndex });
  return true;
}

export function restoreDeletedLayer(tx) {
  const layers = getLayersForSheet(tx.sheet);
  const insertAt = Math.max(0, Math.min(tx.index, layers.length));
  layers.splice(insertAt, 0, { ...(tx.removedLayer || { name: `Layer ${insertAt + 1}`, visible: true, locked: false }) });
  for (const s of state.strokes || []) {
    if (!s.deleted && (s.sheet || 0) === tx.sheet && (s.layer || 0) >= insertAt) {
      s.layer = (s.layer || 0) + 1;
    }
  }
  for (const img of state.images || []) {
    if (!img.deleted && (img.sheet || 0) === tx.sheet && (img.layer || 0) >= insertAt) {
      img.layer = (img.layer || 0) + 1;
    }
  }
  for (const s of (tx.deletedStrokes || [])) {
    s.deleted = false;
    s.layer = insertAt;
  }
  for (const img of (tx.deletedImages || [])) {
    img.deleted = false;
    img.layer = insertAt;
  }
  state.activeLayerIndex = Math.max(0, Math.min(tx.prevActive ?? insertAt, layers.length - 1));
  rebuildStrokesBySheet();
  emit('layersChanged', { sheet: tx.sheet, layers, activeLayerIndex: state.activeLayerIndex });
}

/** @param {number} insertIdx @param {any[] | null} [seedLayers] */
export function shiftSheetLayersOnInsert(insertIdx, seedLayers = null) {
  const next = {};
  for (const k of Object.keys(state.sheetLayers || {})) {
    const idx = Number(k);
    if (!Number.isInteger(idx)) continue;
    next[idx >= insertIdx ? idx + 1 : idx] = state.sheetLayers[k];
  }
  next[insertIdx] = normalizeLayerList(seedLayers);
  state.sheetLayers = next;
}

export function shiftSheetLayersOnDelete(pageIdx) {
  const next = {};
  for (const k of Object.keys(state.sheetLayers || {})) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx === pageIdx) continue;
    next[idx > pageIdx ? idx - 1 : idx] = state.sheetLayers[k];
  }
  state.sheetLayers = next;
}

export function shiftSheetLayersOnReorder(mapIndexFn) {
  const next = {};
  for (const k of Object.keys(state.sheetLayers || {})) {
    const idx = Number(k);
    if (!Number.isInteger(idx)) continue;
    next[mapIndexFn(idx)] = state.sheetLayers[k];
  }
  state.sheetLayers = next;
}
