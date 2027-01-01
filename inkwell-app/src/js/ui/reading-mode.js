/**
 * Smooth PDF reading modes: 'normal' | 'sepia' | 'dark' | 'theme'.
 * - 'normal' (default): true WYSIWYG PDF colors regardless of app theme.
 * - 'sepia': warm archival paper tint.
 * - 'dark': warm charcoal night paper.
 * - 'theme': opt-in sync with active app/system theme (original paper in light,
 *   smoothly inverted night paper in dark).
 * Display-only CSS filter recoloring — never alters saved PDF bytes.
 */

import { state, $ } from '../core/state.js';
import * as toast from '../ui/toast.js';
import { resolvedTheme } from './theme.js';

const VALID_MODES = ['normal', 'sepia', 'dark', 'theme'];
const LABELS = {
  normal: 'Original',
  sepia: 'Warm Paper',
  dark: 'Night',
  theme: 'Match Theme',
};

let _transitionTimer = null;
let _themeListenerBound = false;

function clearTransitionClass() {
  for (const id of ['tiles', 'dry', 'wet']) {
    const el = $(id);
    if (el) el.classList.remove('reading-mode-transitioning');
  }
}

function effectiveVisualMode(mode) {
  if (mode === 'theme') {
    return resolvedTheme() === 'dark' ? 'dark' : 'normal';
  }
  return mode;
}

export function setReadingMode(mode, { animate = true } = {}) {
  const effectiveMode = VALID_MODES.includes(mode) ? mode : 'normal';
  const prevVisual = effectiveVisualMode(state.readingMode || 'normal');
  const nextVisual = effectiveVisualMode(effectiveMode);
  state.readingMode = effectiveMode;
  try {
    localStorage.setItem('inkwell.readingMode', effectiveMode);
  } catch (_) {}

  if (typeof document !== 'undefined' && document.body) {
    document.body.dataset.readingMode = effectiveMode;
  }

  const shouldAnimate = animate && prevVisual !== nextVisual && typeof window !== 'undefined';
  if (_transitionTimer) {
    clearTimeout(_transitionTimer);
    _transitionTimer = null;
  }
  if (shouldAnimate) {
    for (const id of ['tiles', 'dry', 'wet']) {
      const el = $(id);
      if (el) el.classList.add('reading-mode-transitioning');
    }
    const tilesEl = $('tiles');
    if (tilesEl) void tilesEl.offsetWidth;
  }

  const isDark = nextVisual === 'dark';
  const isSepia = nextVisual === 'sepia';
  for (const id of ['tiles', 'highlights', 'dry', 'wet']) {
    const el = $(id);
    if (!el) continue;
    el.classList.toggle('reading-mode-dark', isDark);
    if (id === 'tiles') {
      el.classList.toggle('reading-mode-sepia', isSepia);
    }
  }

  if (shouldAnimate) {
    _transitionTimer = setTimeout(() => {
      _transitionTimer = null;
      clearTransitionClass();
    }, 320);
  } else {
    clearTransitionClass();
  }

  const select = /** @type {HTMLSelectElement | null} */ ($('selectReadingMode'));
  if (select) select.value = effectiveMode;

  const btnLabel = $('btnMoreReadingModeLabel');
  if (btnLabel) {
    btnLabel.textContent = `Reading Mode: ${LABELS[effectiveMode] || 'Original'}`;
  }

  const railBtn = $('btnRailReadingMode');
  if (railBtn) {
    const active = effectiveMode !== 'normal';
    railBtn.classList.toggle('active', active);
    railBtn.title = `Page Color: ${LABELS[effectiveMode] || 'Original'} (Ctrl+Shift+D)`;
  }

  document.querySelectorAll('#readingModePopover .reading-mode-card').forEach(card => {
    const isSelected = card.getAttribute('data-reading-mode') === effectiveMode;
    card.setAttribute('aria-checked', isSelected ? 'true' : 'false');
  });
}

export function cycleReadingMode() {
  const current = state.readingMode || 'normal';
  const cycleMap = { normal: 'dark', dark: 'sepia', sepia: 'theme', theme: 'normal' };
  const next = cycleMap[current] || 'normal';
  setReadingMode(next, { animate: true });
  toast.showToast(`Page Color: ${LABELS[next]}`, 'info');
}

export function hideReadingModePopover() {
  const pop = $('readingModePopover');
  const btn = $('btnRailReadingMode');
  if (pop) pop.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

export function toggleReadingModePopover() {
  const pop = $('readingModePopover');
  const btn = $('btnRailReadingMode');
  if (!pop || !btn) return;
  const opening = pop.classList.contains('hidden');
  if (!opening) {
    hideReadingModePopover();
    return;
  }
  const rect = btn.getBoundingClientRect();
  pop.classList.remove('hidden');
  btn.setAttribute('aria-expanded', 'true');
  const popH = pop.offsetHeight || 200;
  const maxBottom = Math.max(12, window.innerHeight - popH - 12);
  const top = Math.max(12, Math.min(maxBottom, rect.bottom - popH));
  pop.style.top = `${Math.round(top)}px`;
  pop.style.bottom = 'auto';
  pop.style.left = `${Math.round(rect.right + 10)}px`;
}

export function initReadingMode() {
  let stored = 'normal';
  try {
    stored = localStorage.getItem('inkwell.readingMode') || 'normal';
  } catch (_) {}
  setReadingMode(stored, { animate: false });

  if (!_themeListenerBound && typeof window !== 'undefined') {
    _themeListenerBound = true;
    window.addEventListener('bezier:themechange', () => {
      if (state.readingMode === 'theme') {
        setReadingMode('theme', { animate: true });
      }
    });
  }

  const btn = $('btnRailReadingMode');
  const pop = $('readingModePopover');
  if (btn && pop) {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      toggleReadingModePopover();
    });
    pop.querySelectorAll('.reading-mode-card').forEach(card => {
      card.addEventListener('click', () => {
        const mode = card.getAttribute('data-reading-mode') || 'normal';
        setReadingMode(mode, { animate: true });
        toast.showToast(`Page Color: ${LABELS[mode] || 'Original'}`, 'info');
        hideReadingModePopover();
      });
    });
    document.addEventListener('click', e => {
      if (pop.classList.contains('hidden')) return;
      const target = /** @type {Node | null} */ (e.target);
      if (target && (pop.contains(target) || btn.contains(target))) return;
      hideReadingModePopover();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !pop.classList.contains('hidden')) {
        hideReadingModePopover();
      }
    });
  }
}
