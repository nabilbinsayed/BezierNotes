// Colour theme preference: 'system' follows the OS (and Omarchy's active palette
// on Linux when enabled), or force 'light' / 'dark'.
// js/theme-boot.js applies the cached choice before first paint.

import { getSystemTheme, listenSystemThemeChanged } from '../core/ipc.js';

const STORAGE_KEY = 'bezier.theme';
const OMARCHY_SYNC_KEY = 'bezier.syncOmarchyTheme';
const CACHE_KEY = 'bezier.themeCache';
const media = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;

/** @typedef {{ source: string, mode: string, name?: string | null, palette?: Record<string, string | null> | null }} SystemThemeInfo */

/** @type {SystemThemeInfo | null} */
let _systemInfo = null;
/** @type {string[]} */
let _appliedVarKeys = [];
/** @type {boolean} */
let _initialized = false;

/** @param {string | null | undefined} hex @returns {[number, number, number] | null} */
function parseHex(hex) {
  if (typeof hex !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
  return /** @type {[number, number, number]} */ ([
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ]);
}

/** @param {[number, number, number]} rgb */
function toHex([r, g, b]) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** @param {[number, number, number]} rgb */
function rgbTriplet([r, g, b]) {
  return `${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}`;
}

/** @param {[number, number, number]} a @param {[number, number, number]} b @param {number} t */
function mixRgb(a, b, t) {
  return /** @type {[number, number, number]} */ ([
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ]);
}

/** @param {[number, number, number]} rgb */
function luminance(rgb) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

/** @param {[number, number, number]} a @param {[number, number, number]} b */
function contrastRatio(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * Derive contrast-safe BezierNotes CSS custom properties from an Omarchy
 * `colors.toml` payload. Returns `null` if the payload is not an Omarchy theme
 * or lacks required colors.
 * @param {SystemThemeInfo | null | undefined} info
 * @returns {Record<string, string> | null}
 */
export function buildOmarchyCssVars(info) {
  if (!info || info.source !== 'omarchy' || !info.palette) return null;
  const p = info.palette;
  const bg = parseHex(p.background);
  const fg = parseHex(p.foreground);
  if (!bg || !fg) return null;

  const isDark = info.mode !== 'light';
  const darkBg = parseHex(p.darkBackground || p.dark_background) || mixRgb(bg, [0, 0, 0], isDark ? 0.28 : 0.04);
  const darkerBg = parseHex(p.darkerBackground || p.darker_background) || mixRgb(bg, [0, 0, 0], isDark ? 0.44 : 0.08);
  const lighterBg = parseHex(p.lighterBackground || p.lighter_background) || mixRgb(bg, fg, isDark ? 0.1 : 0.05);
  const raised = isDark ? mixRgb(bg, lighterBg, 0.72) : mixRgb(bg, [255, 255, 255], 0.78);
  const pressed = isDark ? mixRgb(lighterBg, fg, 0.12) : mixRgb(bg, fg, 0.11);
  const line = mixRgb(bg, fg, isDark ? 0.15 : 0.12);
  const lineStrong = mixRgb(bg, fg, isDark ? 0.26 : 0.22);

  const secondaryRaw = parseHex(p.darkForeground || p.dark_foreground) || mixRgb(fg, bg, 0.24);
  const secondary = contrastRatio(secondaryRaw, bg) >= 4.5 ? secondaryRaw : mixRgb(fg, bg, 0.22);
  const dim = mixRgb(fg, bg, 0.34);
  const faint = mixRgb(fg, bg, 0.40);

  const accent = parseHex(p.accent) || fg;
  const selection = parseHex(p.selection) || mixRgb(bg, accent, isDark ? 0.20 : 0.14);
  const darkInk = /** @type {[number, number, number]} */ ([20, 18, 15]);
  const lightInk = /** @type {[number, number, number]} */ ([250, 246, 236]);
  const onFill = contrastRatio(accent, darkInk) >= contrastRatio(accent, lightInk) ? darkInk : lightInk;
  const accentInk = contrastRatio(accent, bg) >= 4.0
    ? accent
    : mixRgb(accent, isDark ? [255, 255, 255] : [0, 0, 0], 0.35);

  const danger = parseHex(p.red) || /** @type {[number, number, number]} */ (isDark ? [229, 87, 75] : [184, 50, 42]);
  const success = parseHex(p.green) || /** @type {[number, number, number]} */ (isDark ? [79, 181, 125] : [44, 132, 85]);
  const warning = parseHex(p.yellow) || /** @type {[number, number, number]} */ (isDark ? [217, 162, 58] : [183, 121, 31]);

  return {
    '--shelf-bg': toHex(darkBg),
    '--desk': toHex(isDark ? darkerBg : mixRgb(bg, fg, 0.06)),
    '--chrome': toHex(bg),
    '--raised': toHex(raised),
    '--sunken': toHex(darkBg),
    '--hover': toHex(lighterBg),
    '--pressed': toHex(pressed),
    '--line': toHex(line),
    '--line-strong': toHex(lineStrong),
    '--text-main': toHex(fg),
    '--text-secondary': toHex(secondary),
    '--text-dim': toHex(dim),
    '--text-faint': toHex(faint),
    '--fill': toHex(accent),
    '--fill-hover': toHex(mixRgb(accent, onFill, 0.12)),
    '--on-fill': toHex(onFill),
    '--accent': toHex(accent),
    '--accent-rgb': rgbTriplet(accent),
    '--accent-soft': toHex(selection),
    '--selected': toHex(selection),
    '--accent-ink': toHex(accentInk),
    '--accent-fill': toHex(accent),
    '--danger': toHex(danger),
    '--danger-text': toHex(mixRgb(danger, fg, 0.2)),
    '--danger-rgb': rgbTriplet(danger),
    '--success': toHex(success),
    '--success-text': toHex(mixRgb(success, fg, 0.2)),
    '--success-rgb': rgbTriplet(success),
    '--warning': toHex(warning),
    '--warning-text': toHex(mixRgb(warning, fg, 0.2)),
    '--warning-rgb': rgbTriplet(warning),
    '--fg-rgb': rgbTriplet(fg),
    '--panel-rgb': rgbTriplet(raised),
    '--muted-rgb': rgbTriplet(dim),
  };
}

/** @returns {'system' | 'light' | 'dark'} */
export function getThemePreference() {
  let v = null;
  try { v = localStorage.getItem(STORAGE_KEY); } catch (_) { /* storage blocked */ }
  return v === 'light' || v === 'dark' ? v : 'system';
}

/** @returns {boolean} */
export function getSyncOmarchyPalette() {
  try { return localStorage.getItem(OMARCHY_SYNC_KEY) !== '0'; } catch (_) { return true; }
}

/** @param {boolean} enabled */
export function setSyncOmarchyPalette(enabled) {
  try {
    localStorage.setItem(OMARCHY_SYNC_KEY, enabled ? '1' : '0');
  } catch (e) {
    console.warn('[inkwell/theme] could not persist Omarchy sync setting:', e);
  }
  apply();
}

/** @returns {SystemThemeInfo | null} */
export function getSystemThemeInfo() {
  return _systemInfo;
}

/** @returns {'light' | 'dark'} */
export function resolvedTheme() {
  const pref = getThemePreference();
  if (pref !== 'system') return pref;
  if (_systemInfo && (_systemInfo.mode === 'light' || _systemInfo.mode === 'dark') && _systemInfo.source !== 'none') {
    return /** @type {'light' | 'dark'} */ (_systemInfo.mode);
  }
  return media && media.matches ? 'dark' : 'light';
}

function clearAppliedVars(root) {
  for (const key of _appliedVarKeys) {
    root.style.removeProperty(key);
  }
  // Also clear any vars applied synchronously by theme-boot.js before init.
  if (root.style && typeof root.style.length === 'number') {
    const toRemove = [];
    for (let i = 0; i < root.style.length; i++) {
      const k = root.style[i];
      if (k && k.startsWith('--')) toRemove.push(k);
    }
    for (const k of toRemove) root.style.removeProperty(k);
  }
  _appliedVarKeys = [];
}

function persistThemeCache(mode, vars) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      mode,
      name: _systemInfo?.name || null,
      vars: vars || null,
    }));
  } catch (_) {}
}

function apply() {
  const root = document.documentElement;
  const pref = getThemePreference();
  const mode = resolvedTheme();
  root.setAttribute('data-theme', mode);

  clearAppliedVars(root);
  /** @type {Record<string, string> | null} */
  let omarchyVars = null;
  if (pref === 'system' && getSyncOmarchyPalette() && _systemInfo?.source === 'omarchy') {
    omarchyVars = buildOmarchyCssVars(_systemInfo);
    if (omarchyVars) {
      for (const [k, v] of Object.entries(omarchyVars)) {
        root.style.setProperty(k, v);
      }
      _appliedVarKeys = Object.keys(omarchyVars);
      root.setAttribute('data-theme-source', 'omarchy');
    } else {
      root.removeAttribute('data-theme-source');
    }
  } else {
    root.removeAttribute('data-theme-source');
  }

  if (pref === 'system') {
    persistThemeCache(mode, omarchyVars);
  }
  window.dispatchEvent(new CustomEvent('bezier:themechange'));
}

/** @param {SystemThemeInfo | null | undefined} info */
export function applySystemThemeInfo(info) {
  if (!info || typeof info !== 'object') return;
  _systemInfo = info;
  if (getThemePreference() === 'system') apply();
  else window.dispatchEvent(new CustomEvent('bezier:themechange'));
}

/** @param {'system' | 'light' | 'dark'} pref */
export function setThemePreference(pref) {
  try {
    if (pref === 'system') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, pref);
  } catch (e) {
    console.warn('[inkwell/theme] could not persist theme preference:', e);
  }
  apply();
}

/** @returns {'light' | 'dark'} */
export function toggleTheme() {
  const next = resolvedTheme() === 'dark' ? 'light' : 'dark';
  setThemePreference(next);
  return next;
}

export function initTheme() {
  apply();
  if (_initialized) return;
  _initialized = true;

  if (media) {
    media.addEventListener('change', () => {
      if (getThemePreference() === 'system' && (!_systemInfo || _systemInfo.source !== 'omarchy')) {
        apply();
      }
    });
  }

  // Pull live OS / Omarchy theme from the Rust backend and subscribe to updates.
  void getSystemTheme().then((info) => {
    if (info) applySystemThemeInfo(info);
  });
  void listenSystemThemeChanged((info) => {
    if (info) applySystemThemeInfo(info);
  });
}
