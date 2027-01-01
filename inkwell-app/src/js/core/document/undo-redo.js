/* ============================================================================
 * core/document/undo-redo.js — Domain Undo & Redo Dispatch
 * ========================================================================== */

import { state } from '../state.js';
import * as history from '../history.js';
import { notifyMutation, rebuildStrokesBySheet } from './mutations.js';
import { applyTransformSnapshot } from './objects.js';
import { applyShapeStyle, applyStrokeColor, applyAnnotations } from './strokes.js';
import { insertPageAtIndex, deletePageAtIndex, reorderPageAtIndex, rotatePageAtIndex } from './pages.js';
import { deleteLayer, restoreDeletedLayer } from './layers.js';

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
  } else if (tx.type === 'recolor_strokes') {
    for (const it of (tx.strokeItems || [])) applyStrokeColor(it.stroke, it.beforeRgb);
    for (const it of (tx.textItems || [])) it.textObj.color = it.beforeColor;
    history.pushRedo(tx);
    notifyMutation('undo_recolor_strokes', {
      strokes: (tx.strokeItems || []).map(i => i.stroke),
      textObjects: (tx.textItems || []).map(i => i.textObj),
    });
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
    if (Array.isArray(tx.layers) && tx.layers.length) {
      if (!state.sheetLayers || typeof state.sheetLayers !== 'object') state.sheetLayers = {};
      state.sheetLayers[tx.pageIndex] = tx.layers.map(l => ({ ...l }));
    }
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
  } else if (tx.type === 'delete_layer') {
    restoreDeletedLayer(tx);
    history.pushRedo(tx);
    notifyMutation('undo_delete_layer', tx);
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
  } else if (tx.type === 'recolor_strokes') {
    for (const it of (tx.strokeItems || [])) applyStrokeColor(it.stroke, it.afterRgb);
    for (const it of (tx.textItems || [])) it.textObj.color = it.afterColor;
    history.pushUndoRaw(tx);
    notifyMutation('redo_recolor_strokes', {
      strokes: (tx.strokeItems || []).map(i => i.stroke),
      textObjects: (tx.textItems || []).map(i => i.textObj),
    });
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
    if (Array.isArray(tx.clonedLayers) && tx.clonedLayers.length) {
      if (!state.sheetLayers || typeof state.sheetLayers !== 'object') state.sheetLayers = {};
      state.sheetLayers[tx.targetIndex] = tx.clonedLayers.map(l => ({ ...l }));
    }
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
  } else if (tx.type === 'delete_layer') {
    deleteLayer(tx.sheet, tx.index, { recordHistory: false });
    history.pushUndoRaw(tx);
    notifyMutation('redo_delete_layer', tx);
  }

  return true;
}
