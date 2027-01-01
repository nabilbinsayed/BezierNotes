/**
 * Smooth PDF Page Color modes: 'normal' | 'dark' | 'system'.
 * - 'normal' (default): true WYSIWYG PDF paper regardless of app theme.
 * - 'dark': clean neutral dark inverted paper (#141416 bg / #e6e6ea text).
 * - 'system': opt-in GPU SVG feColorMatrix recolor mapping white paper -> exact
 *   active system/Omarchy background and black text -> exact system foreground
 *   while preserving hues of colored links, diagrams, and annotations.
 * Display-only filter recoloring — never alters saved PDF bytes.
 */

import { state, $ } from '../core/state.js';
import * as toast from '../ui/toast.js';
import { getSystemThemeInfo, resolvedTheme } from './theme.js';

const VALID_MODES = ['normal', 'dark', 'system'];
const LABELS = {
  normal: 'Original',
  dark: 'Dark',
  system: 'System',
};

let _transitionTimer = null;
let _themeListenerBound = false;

function clearTransitionClass() {
  for (const id of ['tiles', 'dry', 'wet']) {
    const el = $(id);
    if (el) el.classList.remove('reading-mode-transitioning');
  }
}

/** @param {string} raw @returns {[number, number, number] | null} */
function parseCssColor(raw) {
  const s = String(raw || '').trim();
  const hex = s.match(/^#([0-9a-fA-F]{6})$/);
  if (hex) {
    const h = hex[1];
    return [
      parseInt(h.slice(0, 2), 16) / 255,
      parseInt(h.slice(2, 4), 16) / 255,
      parseInt(h.slice(4, 6), 16) / 255,
    ];
  }
  const rgb = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  if (rgb) {
    return [
      Math.max(0, Math.min(255, Number(rgb[1]))) / 255,
      Math.max(0, Math.min(255, Number(rgb[2]))) / 255,
      Math.max(0, Math.min(255, Number(rgb[3]))) / 255,
    ];
  }
  return null;
}

function resolveSystemPageEndpoints() {
  const sysInfo = getSystemThemeInfo();
  const rootStyle = typeof window !== 'undefined' && document.documentElement
    ? window.getComputedStyle(document.documentElement)
    : null;

  const bgCss = rootStyle ? rootStyle.getPropertyValue('--chrome') : '';
  const fgCss = rootStyle ? rootStyle.getPropertyValue('--text-main') : '';
  const isDarkTheme = resolvedTheme() === 'dark';

  /** @type {[number, number, number]} */
  const fallbackBg = isDarkTheme ? [0.094, 0.094, 0.11] : [0.984, 0.98, 0.973];
  /** @type {[number, number, number]} */
  const fallbackFg = isDarkTheme ? [0.92, 0.92, 0.94] : [0.09, 0.09, 0.11];

  const bg = parseCssColor(bgCss)
    || (sysInfo?.palette?.background ? parseCssColor(sysInfo.palette.background) : null)
    || fallbackBg;
  const fg = parseCssColor(fgCss)
    || (sysInfo?.palette?.foreground ? parseCssColor(sysInfo.palette.foreground) : null)
    || fallbackFg;

  const bgLum = 0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2];
  const fgLum = 0.2126 * fg[0] + 0.7152 * fg[1] + 0.0722 * fg[2];
  return { bg, fg, isDark: bgLum < fgLum };
}

/**
 * Update the GPU SVG `<filter id="bezierSystemPageFilter">` so white PDF paper
 * maps exactly to the active system/app background (`--chrome`) and black text
 * maps exactly to `--text-main`, while preserving hues of colored content.
 * @returns {boolean} whether the resolved system palette is dark
 */
export function syncSystemPageFilter() {
  const { bg, fg, isDark } = resolveSystemPageEndpoints();
  const invEl = $('bezierSysInvert');
  const hueEl = $('bezierSysHue');
  const remapEl = $('bezierSysRemap');
  if (!invEl || !hueEl || !remapEl) return isDark;

  const f = (n) => Number(n).toFixed(4);
  if (isDark) {
    // 1) Luminance-preserving invert + 180deg hue rotate:
    //    white (1,1,1) -> (0,0,0), black (0,0,0) -> (1,1,1), colors keep hue.
    // 2) Affine map [0..1] -> [bg..fg].
    invEl.setAttribute('values', '-1 0 0 0 1  0 -1 0 0 1  0 0 -1 0 1  0 0 0 1 0');
    hueEl.setAttribute('values', '180');
    const sr = fg[0] - bg[0];
    const sg = fg[1] - bg[1];
    const sb = fg[2] - bg[2];
    remapEl.setAttribute(
      'values',
      `${f(sr)} 0 0 0 ${f(bg[0])}  0 ${f(sg)} 0 0 ${f(bg[1])}  0 0 ${f(sb)} 0 ${f(bg[2])}  0 0 0 1 0`,
    );
  } else {
    // Light palette: no inversion; directly map black -> fg and white -> bg.
    invEl.setAttribute('values', '1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 1 0');
    hueEl.setAttribute('values', '0');
    const sr = bg[0] - fg[0];
    const sg = bg[1] - fg[1];
    const sb = bg[2] - fg[2];
    remapEl.setAttribute(
      'values',
      `${f(sr)} 0 0 0 ${f(fg[0])}  0 ${f(sg)} 0 0 ${f(fg[1])}  0 0 ${f(sb)} 0 ${f(fg[2])}  0 0 0 1 0`,
    );
  }
  return isDark;
}

export function setReadingMode(mode, { animate = true } = {}) {
  const effectiveMode = VALID_MODES.includes(mode) ? mode : 'normal';
  const prevMode = state.readingMode || 'normal';
  state.readingMode = effectiveMode;
  try {
    localStorage.setItem('inkwell.readingMode', effectiveMode);
  } catch (_) {}

  if (typeof document !== 'undefined' && document.body) {
    document.body.dataset.readingMode = effectiveMode;
  }

  const sysIsDark = effectiveMode === 'system' ? syncSystemPageFilter() : false;

  const shouldAnimate = animate && prevMode !== effectiveMode && effectiveMode !== 'system' && prevMode !== 'system' && typeof window !== 'undefined';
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

  const isDark = effectiveMode === 'dark';
  const isSystem = effectiveMode === 'system';
  for (const id of ['tiles', 'highlights', 'dry', 'wet']) {
    const el = $(id);
    if (!el) continue;
    el.classList.toggle('reading-mode-dark', isDark);
    el.classList.toggle('reading-mode-system', isSystem && id !== 'highlights');
    el.classList.toggle('reading-mode-system-dark', isSystem && sysIsDark);
    if (id === 'tiles') {
      el.classList.remove('reading-mode-sepia');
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
    btnLabel.textContent = `Page Color: ${LABELS[effectiveMode] || 'Original'}`;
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
  const cycleMap = { normal: 'dark', dark: 'system', system: 'normal' };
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
  const themePop = $('themePopover');
  if (themePop) themePop.classList.add('hidden');
  const themeBtn = $('btnRailTheme');
  if (themeBtn) themeBtn.setAttribute('aria-expanded', 'false');

  const rect = btn.getBoundingClientRect();
  pop.classList.remove('hidden');
  btn.setAttribute('aria-expanded', 'true');
  const popH = pop.offsetHeight || 170;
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
    if (!VALID_MODES.includes(stored)) {
      stored = 'normal';
      localStorage.setItem('inkwell.readingMode', 'normal');
    }
  } catch (_) {}
  setReadingMode(stored, { animate: false });

  // Only re-sync the GPU SVG filter when the user explicitly chose Page Color: System.
  // In Original (WYSIWYG) and Dark modes, app/system theme switches NEVER touch page color.
  if (!_themeListenerBound && typeof window !== 'undefined') {
    _themeListenerBound = true;
    window.addEventListener('bezier:themechange', () => {
      if (state.readingMode === 'system') {
        setReadingMode('system', { animate: false });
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
