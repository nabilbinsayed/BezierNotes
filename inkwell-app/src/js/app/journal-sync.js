/**
 * app/journal-sync.js — Declarative mapping from document mutation events to
 * backend WAL journal calls and post-mutation viewport/drawer sync.
 */

function commitStrokeEntry(ipc, journaled, s, type) {
  if (!s) return;
  journaled(
    ipc.commitStroke(
      s.sheet ?? 0,
      s.kind || s.tool || 'pen',
      s.rgb,
      s.base_width || s.baseWidth || 1.6,
      s.points,
      s.id,
      s.gamma ?? null,
      s.layer ?? 0,
    ),
    type,
  );
}

function journalBatchUpsert(ipc, journaled, { strokes = [], images = [], textObjects = [] }, type) {
  for (const s of strokes) commitStrokeEntry(ipc, journaled, s, type);
  for (const img of images) if (img) journaled(ipc.journalImageMutation('upsert', img), type);
  for (const t of textObjects) if (t) journaled(ipc.journalTextMutation('upsert', t), type);
}

function journalBatchDelete(ipc, journaled, { strokes = [], images = [], textObjects = [] }, type) {
  for (const s of strokes) if (s && s.id) journaled(ipc.deleteStroke(s.id), type);
  for (const img of images) if (img) journaled(ipc.journalImageMutation('delete', img), type);
  for (const t of textObjects) if (t) journaled(ipc.journalTextMutation('delete', t), type);
}

function syncPageStructureViews({ viewport, drawers, compositor, state, includeBookmarks = false, includeTiles = false }) {
  if (viewport) viewport.updateDocumentLayout(state.pageInfos);
  drawers.renderThumbnails();
  if (includeBookmarks) drawers.renderBookmarks();
  if (includeTiles) compositor.scheduleRedrawTiles();
  compositor.redrawAll();
}

export const JOURNAL_HANDLERS = {
  add_stroke: (data, ctx) => {
    const s = data.stroke;
    if (s) {
      if (!s.bbox && typeof window !== 'undefined' && window.Ink && window.Ink.computeStrokeBbox) {
        s.bbox = window.Ink.computeStrokeBbox(s.points || [], s.base_width);
      }
      ctx.growCanvasForBounds(s.sheet || 0, s.bbox);
    }
  },
  redo_add_stroke: (data, ctx, type) => {
    const s = data.stroke;
    if (s) {
      if (!s.bbox && typeof window !== 'undefined' && window.Ink && window.Ink.computeStrokeBbox) {
        s.bbox = window.Ink.computeStrokeBbox(s.points || [], s.base_width);
      }
      ctx.growCanvasForBounds(s.sheet || 0, s.bbox);
      commitStrokeEntry(ctx.ipc, ctx.journaled, s, type);
    }
  },
  undo_add_stroke: (data, ctx, type) => {
    if (data.stroke && data.stroke.id) {
      ctx.journaled(ctx.ipc.deleteStroke(data.stroke.id), type);
    }
  },
  undo_erase_strokes: (data, ctx, type) => {
    for (const s of (data.strokes || [])) commitStrokeEntry(ctx.ipc, ctx.journaled, s, type);
    for (const f of (data.addedStrokes || [])) {
      if (f && f.id) ctx.journaled(ctx.ipc.deleteStroke(f.id), `${type} (fragment)`);
    }
  },
  redo_erase_strokes: (data, ctx, type) => {
    for (const s of (data.strokes || [])) {
      if (s && s.id) ctx.journaled(ctx.ipc.deleteStroke(s.id), type);
    }
    for (const f of (data.addedStrokes || [])) commitStrokeEntry(ctx.ipc, ctx.journaled, f, `${type} (fragment)`);
  },
  undo_form_value: (data, ctx) => {
    ctx.forms.applyValue(data.name, data.value, 'form_value_sync');
  },
  redo_form_value: (data, ctx) => {
    ctx.forms.applyValue(data.name, data.value, 'form_value_sync');
  },
  restyle_shapes: (data, ctx, type) => {
    for (const s of (data.strokes || [])) commitStrokeEntry(ctx.ipc, ctx.journaled, s, type);
    ctx.compositor.scheduleRedrawAll();
  },
  undo_restyle_shapes: (data, ctx, type) => JOURNAL_HANDLERS.restyle_shapes(data, ctx, type),
  redo_restyle_shapes: (data, ctx, type) => JOURNAL_HANDLERS.restyle_shapes(data, ctx, type),
  convert_to_shape: (data, ctx, type) => {
    for (const p of (data.pairs || [])) {
      if (p.before?.id) ctx.journaled(ctx.ipc.deleteStroke(p.before.id), type);
      if (p.after) commitStrokeEntry(ctx.ipc, ctx.journaled, p.after, type);
    }
    ctx.compositor.scheduleRedrawAll();
  },
  redo_convert_to_shape: (data, ctx, type) => JOURNAL_HANDLERS.convert_to_shape(data, ctx, type),
  undo_convert_to_shape: (data, ctx, type) => {
    for (const p of (data.pairs || [])) {
      if (p.after?.id) ctx.journaled(ctx.ipc.deleteStroke(p.after.id), type);
      if (p.before) commitStrokeEntry(ctx.ipc, ctx.journaled, p.before, type);
    }
    ctx.compositor.scheduleRedrawAll();
  },
  replace_annotations: (_data, ctx) => {
    ctx.drawers.renderBookmarks();
    ctx.compositor.scheduleRedrawAll();
    ctx.ipc.setDocumentDirty(true);
  },
  undo_replace_annotations: (data, ctx) => JOURNAL_HANDLERS.replace_annotations(data, ctx),
  redo_replace_annotations: (data, ctx) => JOURNAL_HANDLERS.replace_annotations(data, ctx),
  bookmark_change: (_data, ctx) => {
    ctx.ipc.setDocumentDirty(true);
  },
  undo_add_image: (data, ctx, type) => {
    if (data.image) ctx.journaled(ctx.ipc.journalImageMutation('delete', data.image), type);
  },
  redo_delete_image: (data, ctx, type) => JOURNAL_HANDLERS.undo_add_image(data, ctx, type),
  undo_delete_image: (data, ctx, type) => {
    if (data.image) ctx.journaled(ctx.ipc.journalImageMutation('upsert', data.image), type);
  },
  redo_add_image: (data, ctx, type) => JOURNAL_HANDLERS.undo_delete_image(data, ctx, type),
  undo_add_text_object: (data, ctx, type) => {
    if (data.textObj) ctx.journaled(ctx.ipc.journalTextMutation('delete', data.textObj), type);
  },
  redo_delete_text_object: (data, ctx, type) => JOURNAL_HANDLERS.undo_add_text_object(data, ctx, type),
  undo_delete_text_object: (data, ctx, type) => {
    if (data.textObj) ctx.journaled(ctx.ipc.journalTextMutation('upsert', data.textObj), type);
  },
  redo_add_text_object: (data, ctx, type) => JOURNAL_HANDLERS.undo_delete_text_object(data, ctx, type),
  add_objects: (data, ctx, type) => journalBatchUpsert(ctx.ipc, ctx.journaled, data, type),
  undo_delete_objects: (data, ctx, type) => journalBatchUpsert(ctx.ipc, ctx.journaled, data, type),
  redo_add_objects: (data, ctx, type) => journalBatchUpsert(ctx.ipc, ctx.journaled, data, type),
  delete_objects: (data, ctx, type) => journalBatchDelete(ctx.ipc, ctx.journaled, data, type),
  redo_delete_objects: (data, ctx, type) => journalBatchDelete(ctx.ipc, ctx.journaled, data, type),
  undo_add_objects: (data, ctx, type) => journalBatchDelete(ctx.ipc, ctx.journaled, data, type),
  transform_objects: (data, ctx, type) => journalBatchUpsert(ctx.ipc, ctx.journaled, data, type),
  undo_transform_objects: (data, ctx, type) => {
    journalBatchUpsert(ctx.ipc, ctx.journaled, {
      strokes: data.strokes || data.initialStrokes || [],
      images: data.images || data.initialImages || [],
      textObjects: data.textObjects || data.initialTextObjects || [],
    }, type);
  },
  redo_transform_objects: (data, ctx, type) => {
    journalBatchUpsert(ctx.ipc, ctx.journaled, {
      strokes: data.strokes || data.finalStrokes || [],
      images: data.images || data.finalImages || [],
      textObjects: data.textObjects || data.finalTextObjects || [],
    }, type);
  },
  undo_insert_page: (data, ctx) => {
    const pIdx = data.pageIndex !== undefined ? data.pageIndex : data.targetIndex;
    if (pIdx !== undefined) {
      ctx.ipc.deletePage(pIdx).catch(err => console.warn('[inkwell/main] deletePage ipc error:', err));
    }
    syncPageStructureViews(ctx);
  },
  redo_delete_page: (data, ctx) => JOURNAL_HANDLERS.undo_insert_page(data, ctx),
  undo_duplicate_page: (data, ctx) => {
    const pIdx = data.targetIndex !== undefined ? data.targetIndex : data.pageIndex;
    if (pIdx !== undefined) {
      ctx.ipc.deletePage(pIdx).catch(err => console.warn('[inkwell/main] deletePage ipc error:', err));
    }
    syncPageStructureViews(ctx);
  },
  undo_delete_page: (data, ctx, type) => {
    const pi = data.pageInfo || {};
    const pIdx = data.pageIndex !== undefined ? data.pageIndex : 0;
    if (pi.canvas) {
      ctx.ipc.addCanvasPage(pIdx).catch(err => console.warn('[inkwell/main] addCanvasPage ipc error:', err));
    } else {
      ctx.ipc.insertBlankPage(pIdx, pi.width_pt || 595.0, pi.height_pt || 842.0).catch(err => console.warn('[inkwell/main] insertBlankPage ipc error:', err));
    }
    journalBatchUpsert(ctx.ipc, ctx.journaled, {
      strokes: data.strokes || [],
      images: data.images || [],
      textObjects: data.textObjects || [],
    }, type);
    syncPageStructureViews({ ...ctx, includeBookmarks: true });
  },
  redo_insert_page: (data, ctx, type) => JOURNAL_HANDLERS.undo_delete_page(data, ctx, type),
  redo_duplicate_page: (data, ctx, type) => {
    const pi = data.pageInfo || {};
    const pIdx = data.targetIndex !== undefined ? data.targetIndex : 0;
    ctx.ipc.insertBlankPage(pIdx, pi.width_pt || 595.0, pi.height_pt || 842.0).catch(err => console.warn('[inkwell/main] redo duplicate insertBlankPage ipc error:', err));
    journalBatchUpsert(ctx.ipc, ctx.journaled, {
      strokes: data.clonedStrokes || [],
      images: data.clonedImages || [],
      textObjects: data.clonedTexts || [],
    }, type);
    syncPageStructureViews(ctx);
  },
  undo_reorder_page: (data, ctx) => {
    ctx.ipc.reorderPages(data.fromIndex, data.toIndex).catch(err => console.warn('[inkwell/main] reorderPages ipc error:', err));
    syncPageStructureViews(ctx);
  },
  redo_reorder_page: (data, ctx) => JOURNAL_HANDLERS.undo_reorder_page(data, ctx),
  rotate_page: (_data, ctx) => {
    syncPageStructureViews({ ...ctx, includeTiles: true });
  },
  undo_rotate_page: (data, ctx) => {
    ctx.ipc.rotatePage(data.pageIndex, data.clockwise).catch(err => console.warn('[inkwell/main] rotatePage ipc error:', err));
    syncPageStructureViews({ ...ctx, includeTiles: true });
  },
  redo_rotate_page: (data, ctx) => JOURNAL_HANDLERS.undo_rotate_page(data, ctx),
};

export function journalDocumentChange(evt, ctx) {
  if (!evt || !evt.type) return false;
  const handler = JOURNAL_HANDLERS[evt.type];
  if (!handler) return false;
  handler(evt.payload || {}, ctx, evt.type);
  return true;
}
