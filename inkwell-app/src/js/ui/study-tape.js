/**
 * ui/study-tape.js — UI-Only Active Recall Study Tape
 *
 * Lets students cover formulas, definitions, or exam answers with matte gold
 * study-tape strips, tap/click any strip to peel & peek, and hide/reveal all
 * strips on the page in one click. Stored strictly locally per document —
 * never written into the PDF, never dirties the save state, never prints.
 */

import { state, $, on } from '../core/state.js';
import * as compositor from '../render/compositor.js';
import * as toast from './toast.js';

const STORAGE_KEY = 'bezier.studyTape.v1';

/** @returns {string} */
function currentDocKey() {
  return String(state.currentDocPath || state.currentDocTitle || 'untitled').trim() || 'untitled';
}

/** @returns {Record<string, Array<{ id: string, sheet: number, x: number, y: number, w: number, h: number, revealed?: boolean }>>} */
function loadStore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveStore() {
  try {
    const store = loadStore();
    const key = currentDocKey();
    const list = Array.isArray(state.studyTapes) ? state.studyTapes : [];
    if (list.length > 0) {
      store[key] = list.map(t => ({
        id: t.id,
        sheet: t.sheet,
        x: t.x,
        y: t.y,
        w: t.w,
        h: t.h,
        revealed: Boolean(t.revealed),
      }));
    } else {
      delete store[key];
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch (_) {}
}

export function loadStudyTapesForCurrentDoc() {
  const store = loadStore();
  const list = store[currentDocKey()];
  state.studyTapes = Array.isArray(list)
    ? list.filter(t => t && Number.isFinite(t.x) && Number.isFinite(t.y) && t.w > 2 && t.h > 2)
    : [];
  state.studyTapeDraft = null;
  syncStudyTapeUI();
  compositor.redrawAll();
}

export function addStudyTape(sheet, x0, y0, x1, y1) {
  const x = Math.min(x0, x1);
  const y = Math.min(y0, y1);
  const w = Math.abs(x1 - x0);
  const h = Math.abs(y1 - y0);
  if (w < 8 || h < 6) return null;
  const tape = {
    id: 'tape_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    sheet,
    x,
    y,
    w,
    h,
    revealed: false,
  };
  if (!Array.isArray(state.studyTapes)) state.studyTapes = [];
  state.studyTapes.push(tape);
  saveStore();
  syncStudyTapeUI();
  compositor.redrawAll();
  return tape;
}

export function findStudyTapeAtPageCoord(sheet, px, py) {
  const list = Array.isArray(state.studyTapes) ? state.studyTapes : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i];
    if (t.sheet !== sheet) continue;
    if (px >= t.x && px <= t.x + t.w && py >= t.y && py <= t.y + t.h) {
      return t;
    }
  }
  return null;
}

export function toggleStudyTapeReveal(tapeId) {
  const list = Array.isArray(state.studyTapes) ? state.studyTapes : [];
  const t = list.find(item => item.id === tapeId);
  if (!t) return false;
  t.revealed = !t.revealed;
  saveStore();
  syncStudyTapeUI();
  compositor.redrawAll();
  return true;
}

export function deleteStudyTape(tapeId) {
  if (!Array.isArray(state.studyTapes)) return false;
  const before = state.studyTapes.length;
  state.studyTapes = state.studyTapes.filter(t => t.id !== tapeId);
  if (state.studyTapes.length === before) return false;
  saveStore();
  syncStudyTapeUI();
  compositor.redrawAll();
  return true;
}

export function setAllStudyTapesRevealed(revealed) {
  const list = Array.isArray(state.studyTapes) ? state.studyTapes : [];
  for (const t of list) t.revealed = Boolean(revealed);
  saveStore();
  syncStudyTapeUI();
  compositor.redrawAll();
}

export function clearPageStudyTapes(sheet) {
  if (!Array.isArray(state.studyTapes)) return;
  const before = state.studyTapes.length;
  state.studyTapes = state.studyTapes.filter(t => t.sheet !== sheet);
  if (state.studyTapes.length !== before) {
    saveStore();
    syncStudyTapeUI();
    compositor.redrawAll();
    toast.showToast(`Cleared study tape on page ${sheet + 1}`, 'info');
  }
}

let _barDismissed = false;

export function setStudyTapeMode(enabled) {
  state.studyTapeMode = Boolean(enabled);
  if (state.studyTapeMode) _barDismissed = false;
  state.studyTapeDraft = null;
  syncStudyTapeUI();
  compositor.redrawAll();
  if (state.studyTapeMode) {
    toast.showToast('Study Tape mode: drag to cover answers · tap strips to peek · Alt+click to remove', 'info');
  }
}

export function toggleStudyTapeMode() {
  setStudyTapeMode(!state.studyTapeMode);
}

export function syncStudyTapeUI() {
  const bar = $('studyTapeBar');
  const list = Array.isArray(state.studyTapes) ? state.studyTapes : [];
  const showBar = !state.isWelcomeMode && (Boolean(state.studyTapeMode) || (list.length > 0 && !_barDismissed));
  if (bar) {
    bar.classList.toggle('hidden', !showBar);
  }
  const drawBtn = $('btnStudyTapeDraw');
  if (drawBtn) {
    drawBtn.classList.toggle('active', Boolean(state.studyTapeMode));
    drawBtn.setAttribute('aria-pressed', state.studyTapeMode ? 'true' : 'false');
  }
  const toggleBtn = /** @type {HTMLButtonElement | null} */ ($('btnStudyTapeRevealAll'));
  if (toggleBtn) {
    const anyHidden = list.some(t => !t.revealed);
    toggleBtn.textContent = anyHidden ? 'Peek All' : 'Cover All';
    toggleBtn.dataset.nextState = anyHidden ? 'reveal' : 'cover';
    toggleBtn.disabled = list.length === 0;
  }
  const countEl = $('studyTapeCount');
  if (countEl) {
    countEl.textContent = list.length ? `${list.length}` : '0';
  }
}

export function initStudyTape() {
  state.studyTapes = state.studyTapes || [];
  state.studyTapeMode = false;
  state.studyTapeDraft = null;

  $('btnMoreStudyTape') && $('btnMoreStudyTape').addEventListener('click', () => {
    $('moreOptionsMenu')?.classList.add('hidden');
    toggleStudyTapeMode();
  });
  $('btnStudyTapeDraw') && $('btnStudyTapeDraw').addEventListener('click', () => {
    toggleStudyTapeMode();
  });
  $('btnStudyTapeRevealAll') && $('btnStudyTapeRevealAll').addEventListener('click', e => {
    const btn = /** @type {HTMLElement} */ (e.currentTarget);
    setAllStudyTapesRevealed(btn.dataset.nextState !== 'cover');
  });
  $('btnStudyTapeClearPage') && $('btnStudyTapeClearPage').addEventListener('click', () => {
    const sheet = (state.splitMode && state.drawingPane === 'right')
      ? (state.rightSheet || 0)
      : (state.leftSheet || 0);
    clearPageStudyTapes(sheet);
  });
  $('btnStudyTapeDone') && $('btnStudyTapeDone').addEventListener('click', () => {
    _barDismissed = true;
    setStudyTapeMode(false);
  });

  on('documentLoaded', () => {
    _barDismissed = false;
    loadStudyTapesForCurrentDoc();
  });
  on('activePaneChanged', () => syncStudyTapeUI());
  syncStudyTapeUI();
}
