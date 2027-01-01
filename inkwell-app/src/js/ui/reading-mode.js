/**
 * Smooth PDF Page Color modes: 'normal' | 'dark' | 'system'.
 * - 'normal' (default): true WYSIWYG PDF paper regardless of app theme.
 * - 'dark': clean neutral dark inverted paper (#141416 bg / #e6e6ea text).
 * - 'system': opt-in exact system/Omarchy palette recolor using 100% standard
 *   CSS `invert(1) hue-rotate(180deg)` + `multiply`/`screen` blend layers
 *   (no SVG `url(#...)` filters, so WebKitGTK, Safari, and Chromium/WebView2
 *   render identically at GPU speed while preserving hues).
 * Display-only recoloring — never alters saved PDF bytes.
 */

import { state, $ } from '../core/state.js';
import * as toast from '../ui/toast.js';
import * as compositor from '../render/compositor.js';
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

/** @param {number} r @param {number} g @param {number} b */
function unitToRgbCss(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  return `rgb(${c(r)}, ${c(g)}, ${c(b)})`;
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
 * Configure the two pure-CSS `multiply` / `screen` blend layers so white PDF
 * paper maps to exact active theme `bg` (`--chrome`) and black text maps to
 * exact `fg` (`--text-main`). For pure `#000000`/`#ffffff` (e.g. vantablack)
 * or `#ffffff`/`#000000`, both layers are no-ops and stay hidden.
 * @param {boolean} active
 * @returns {boolean} whether the resolved system palette is dark
 */
export function syncSystemPageTints(active) {
  const tintA = $('systemPageTintA');
  const tintB = $('systemPageTintB');
  if (!active) {
    if (tintA) tintA.classList.add('hidden');
    if (tintB) tintB.classList.add('hidden');
    return false;
  }

  const { bg, fg, isDark } = resolveSystemPageEndpoints();
  if (!tintA || !tintB) return isDark;

  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  if (isDark) {
    // After CSS `invert(1) hue-rotate(180deg)`: paper=0, text=1.
    // Multiply by m = (fg - bg) / (1 - bg), then screen with bg:
    //   p=0 -> bg, p=1 -> fg (exact affine remap, hue preserved).
    const mr = clamp01((fg[0] - bg[0]) / Math.max(0.001, 1 - bg[0]));
    const mg = clamp01((fg[1] - bg[1]) / Math.max(0.001, 1 - bg[1]));
    const mb = clamp01((fg[2] - bg[2]) / Math.max(0.001, 1 - bg[2]));
    const needMul = mr < 0.996 || mg < 0.996 || mb < 0.996;
    const needScreen = bg[0] > 0.004 || bg[1] > 0.004 || bg[2] > 0.004;

    tintA.style.mixBlendMode = 'multiply';
    tintA.style.backgroundColor = unitToRgbCss(mr, mg, mb);
    tintA.classList.toggle('hidden', !needMul);

    tintB.style.mixBlendMode = 'screen';
    tintB.style.backgroundColor = unitToRgbCss(bg[0], bg[1], bg[2]);
    tintB.classList.toggle('hidden', !needScreen);
  } else {
    // Light theme (no invert): paper=1, text=0.
    // Screen with s = fg / bg, then multiply with bg:
    //   p=1 -> bg, p=0 -> fg (exact affine remap, hue preserved).
    const sr = clamp01(fg[0] / Math.max(0.001, bg[0]));
    const sg = clamp01(fg[1] / Math.max(0.001, bg[1]));
    const sb = clamp01(fg[2] / Math.max(0.001, bg[2]));
    const needScreen = sr > 0.004 || sg > 0.004 || sb > 0.004;
    const needMul = bg[0] < 0.996 || bg[1] < 0.996 || bg[2] < 0.996;

    tintA.style.mixBlendMode = 'screen';
    tintA.style.backgroundColor = unitToRgbCss(sr, sg, sb);
    tintA.classList.toggle('hidden', !needScreen);

    tintB.style.mixBlendMode = 'multiply';
    tintB.style.backgroundColor = unitToRgbCss(bg[0], bg[1], bg[2]);
    tintB.classList.toggle('hidden', !needMul);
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

  const isSystem = effectiveMode === 'system';
  const sysIsDark = syncSystemPageTints(isSystem);

  const shouldAnimate = animate && prevMode !== effectiveMode && typeof window !== 'undefined';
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

  if (typeof compositor.invalidateDryPageCache === 'function') {
    compositor.invalidateDryPageCache();
  }
  if (typeof compositor.scheduleFrame === 'function') {
    compositor.scheduleFrame({ tiles: true, dry: true });
  }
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

  // Only re-sync tints when the user explicitly chose Page Color: System.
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
