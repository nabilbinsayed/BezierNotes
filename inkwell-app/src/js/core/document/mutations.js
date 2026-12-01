/* ============================================================================
 * core/document/mutations.js — Mutation Listener & Sheet Stroke Indexing
 * ========================================================================== */

import { state, emit } from '../state.js';

/** @type {Function | null} */
let _mutationListener = null;

/**
 * Register a listener for persistence (WAL journaling, dirty flags) and compositor invalidation.
 * @param {Function} listener (type, payload) => void
 */
export function setMutationListener(listener) {
  _mutationListener = listener;
}

export function notifyMutation(type, payload) {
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
