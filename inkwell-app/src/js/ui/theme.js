// Colour theme preference: 'system' follows the OS (and desktop surface palettes
// from Omarchy / KDE Plasma / pywal when available), or force 'light' / 'dark'.
// Brand accent stays BezierNotes Gold by default; users may opt into 'system'
// accent color separately in Settings -> Appearance.

import { getSystemTheme, listenSystemThemeChanged } from '../core/ipc.js';

const STORAGE_KEY = 'bezier.theme';
const SYSTEM_PALETTE_KEY = 'bezier.syncSystemPalette';
const LEGACY_OMARCHY_KEY = 'bezier.syncOmarchyTheme';
const ACCENT_KEY = 'bezier.accentSource';
const CACHE_KEY = 'bezier.themeCache';
const MIGRATION_KEY = 'bezier.themeSyncV3';

const PALETTE_SOURCES = new Set(['omarchy', 'kde', 'pywal']);
const media = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;

/** @typedef {{ source: string, mode: string, name?: string | null, accent?: string | null, palette?: Record<string, string | null> | null }} SystemThemeInfo */

/** @type {SystemThemeInfo | null} */
let _systemInfo = null;
/** @type {string[]} */
let _appliedVarKeys = [];
/** @type {boolean} */
let _initialized = false;
/** @type {'light' | 'dark' | null} */
let _sessionOverride = null;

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

/** @param {string} accentHex @param {'light' | 'dark'} mode @param {[number, number, number]} bg @param {[number, number, number] | null} [selectionRgb] */
function buildAccentVars(accentHex, mode, bg, selectionRgb = null) {
  const accent = parseHex(accentHex);
  if (!accent) return {};
  const isDark = mode !== 'light';
  const darkInk = /** @type {[number, number, number]} */ ([20, 18, 15]);
  const lightInk = /** @type {[number, number, number]} */ ([250, 246, 236]);
  const onFill = contrastRatio(accent, darkInk) >= contrastRatio(accent, lightInk) ? darkInk : lightInk;
  const accentInk = contrastRatio(accent, bg) >= 4.0
    ? accent
    : mixRgb(accent, isDark ? [255, 255, 255] : [0, 0, 0], 0.35);
  const selection = selectionRgb || mixRgb(bg, accent, isDark ? 0.20 : 0.14);
  return {
    '--fill': toHex(accent),
    '--fill-hover': toHex(mixRgb(accent, onFill, 0.12)),
    '--on-fill': toHex(onFill),
    '--accent': toHex(accent),
    '--accent-rgb': rgbTriplet(accent),
    '--accent-soft': toHex(selection),
    '--selected': toHex(selection),
    '--accent-ink': toHex(accentInk),
    '--accent-fill': toHex(accent),
  };
}

/**
 * Derive contrast-safe BezierNotes CSS custom properties from a system palette
 * (Omarchy, KDE Plasma, or pywal). Accent overrides are only included when
 * `includeAccent` is true so BezierNotes Gold remains the default brand mark.
 * @param {SystemThemeInfo | null | undefined} info
 * @param {{ includeAccent?: boolean }} [opts]
 * @returns {Record<string, string> | null}
 */
export function buildSystemCssVars(info, { includeAccent = false } = {}) {
  if (!info) return null;
  const isDark = info.mode !== 'light';
  const mode = isDark ? 'dark' : 'light';
  /** @type {Record<string, string>} */
  const vars = {};

  if (info.palette && PALETTE_SOURCES.has(info.source)) {
    const p = info.palette;
    const bg = parseHex(p.background);
    const fg = parseHex(p.foreground);
    if (bg && fg) {
      const darkBg = parseHex(p.darkBackground || p.dark_background) || mixRgb(bg, [0, 0, 0], isDark ? 0.28 : 0.04);
      const darkerBg = parseHex(p.darkerBackground || p.darker_background) || mixRgb(bg, [0, 0, 0], isDark ? 0.44 : 0.08);
      const rawLighterBg = parseHex(p.lighterBackground || p.lighter_background);
      // Guard light themes whose `lighter_background` is actually a mid-gray (e.g. #c0c0c0 on #ffffff)
      const lighterBg = !isDark && rawLighterBg && luminance(rawLighterBg) < luminance(bg) - 0.16
        ? mixRgb(bg, fg, 0.06)
        : (rawLighterBg || mixRgb(bg, fg, isDark ? 0.1 : 0.05));
      const raised = isDark ? mixRgb(bg, lighterBg, 0.72) : mixRgb(bg, [255, 255, 255], 0.78);
      const pressed = isDark ? mixRgb(lighterBg, fg, 0.12) : mixRgb(bg, fg, 0.11);
      const line = mixRgb(bg, fg, isDark ? 0.15 : 0.12);
      const lineStrong = mixRgb(bg, fg, isDark ? 0.26 : 0.22);

      const secondaryRaw = parseHex(p.darkForeground || p.dark_foreground) || mixRgb(fg, bg, 0.24);
      const secondary = contrastRatio(secondaryRaw, bg) >= 4.5 ? secondaryRaw : mixRgb(fg, bg, 0.22);
      const dim = mixRgb(fg, bg, 0.34);
      const faint = mixRgb(fg, bg, 0.40);

      const danger = parseHex(p.red) || /** @type {[number, number, number]} */ (isDark ? [229, 87, 75] : [184, 50, 42]);
      const success = parseHex(p.green) || /** @type {[number, number, number]} */ (isDark ? [79, 181, 125] : [44, 132, 85]);
      const warning = parseHex(p.yellow) || /** @type {[number, number, number]} */ (isDark ? [217, 162, 58] : [183, 121, 31]);

      Object.assign(vars, {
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
      });

      if (includeAccent) {
        const accentHex = p.accent || info.accent;
        if (accentHex) {
          Object.assign(vars, buildAccentVars(accentHex, mode, bg, parseHex(p.selection)));
        }
      }
    }
  } else if (includeAccent && info.accent) {
    const defaultBg = /** @type {[number, number, number]} */ (isDark ? [24, 24, 28] : [251, 250, 248]);
    Object.assign(vars, buildAccentVars(info.accent, mode, defaultBg));
  }

  return Object.keys(vars).length > 0 ? vars : null;
}

/** Backwards-compatible alias. */
export function buildOmarchyCssVars(info, opts = { includeAccent: true }) {
  return buildSystemCssVars(info, opts);
}

function migrateLegacyThemeOverride() {
  try {
    if (localStorage.getItem(MIGRATION_KEY) === '1') return;
    // Clear legacy manual 'light'/'dark' overrides written before system theme
    // syncing existed so upgraded installs automatically follow OS / Omarchy.
    localStorage.removeItem(STORAGE_KEY);
    localStorage.setItem(MIGRATION_KEY, '1');
  } catch (_) {}
}

/** @returns {'system' | 'light' | 'dark'} */
export function getThemePreference() {
  let v = null;
  try { v = localStorage.getItem(STORAGE_KEY); } catch (_) { /* storage blocked */ }
  return v === 'light' || v === 'dark' ? v : 'system';
}

/** @returns {boolean} */
export function getSyncSystemPalette() {
  try {
    const v = localStorage.getItem(SYSTEM_PALETTE_KEY);
    if (v !== null) return v !== '0';
    return localStorage.getItem(LEGACY_OMARCHY_KEY) !== '0';
  } catch (_) {
    return true;
  }
}

/** @param {boolean} enabled */
export function setSyncSystemPalette(enabled) {
  try {
    localStorage.setItem(SYSTEM_PALETTE_KEY, enabled ? '1' : '0');
  } catch (e) {
    console.warn('[inkwell/theme] could not persist system palette setting:', e);
  }
  apply();
}

/** Backwards-compatible aliases. */
export const getSyncOmarchyPalette = getSyncSystemPalette;
export const setSyncOmarchyPalette = setSyncSystemPalette;

/** @returns {'gold' | 'system'} */
export function getAccentPreference() {
  try {
    return localStorage.getItem(ACCENT_KEY) === 'system' ? 'system' : 'gold';
  } catch (_) {
    return 'gold';
  }
}

/** @param {'gold' | 'system'} pref */
export function setAccentPreference(pref) {
  const normalized = pref === 'system' ? 'system' : 'gold';
  try {
    if (normalized === 'gold') localStorage.removeItem(ACCENT_KEY);
    else localStorage.setItem(ACCENT_KEY, 'system');
  } catch (e) {
    console.warn('[inkwell/theme] could not persist accent preference:', e);
  }
  apply();
}

/** @returns {SystemThemeInfo | null} */
export function getSystemThemeInfo() {
  return _systemInfo;
}

/** @returns {'light' | 'dark'} */
export function resolvedTheme() {
  if (_sessionOverride) return _sessionOverride;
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

function persistThemeCache(mode, vars, source) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      mode,
      source: source || null,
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
  const useSystemPalette = !_sessionOverride && pref === 'system' && getSyncSystemPalette() && _systemInfo && PALETTE_SOURCES.has(_systemInfo.source);
  const useSystemAccent = getAccentPreference() === 'system' && Boolean(_systemInfo?.accent || _systemInfo?.palette?.accent);

  /** @type {Record<string, string> | null} */
  let appliedVars = null;
  if (useSystemPalette) {
    appliedVars = buildSystemCssVars(_systemInfo, { includeAccent: useSystemAccent });
  } else if (useSystemAccent && _systemInfo) {
    const accentInfo = { ..._systemInfo, mode, palette: null };
    appliedVars = buildSystemCssVars(accentInfo, { includeAccent: true });
  }

  if (appliedVars) {
    for (const [k, v] of Object.entries(appliedVars)) {
      root.style.setProperty(k, v);
    }
    _appliedVarKeys = Object.keys(appliedVars);
    root.setAttribute('data-theme-source', useSystemPalette && _systemInfo ? _systemInfo.source : 'system-accent');
  } else {
    root.removeAttribute('data-theme-source');
  }

  if (pref === 'system') {
    persistThemeCache(mode, appliedVars, useSystemPalette && _systemInfo ? _systemInfo.source : null);
  }
  window.dispatchEvent(new CustomEvent('bezier:themechange'));
}

/** @param {SystemThemeInfo | null | undefined} info */
export function applySystemThemeInfo(info) {
  if (!info || typeof info !== 'object') return;
  const changed = !_systemInfo
    || _systemInfo.source !== info.source
    || _systemInfo.mode !== info.mode
    || _systemInfo.name !== info.name
    || _systemInfo.accent !== info.accent
    || JSON.stringify(_systemInfo.palette) !== JSON.stringify(info.palette);
  _systemInfo = info;
  // When the OS/Omarchy theme actually changes, clear any temporary rail flip
  // so automatic system syncing takes effect immediately.
  if (changed && _sessionOverride) {
    _sessionOverride = null;
  }
  apply();
}

/** @param {'system' | 'light' | 'dark'} pref */
export function setThemePreference(pref) {
  _sessionOverride = null;
  try {
    if (pref === 'system') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, pref);
  } catch (e) {
    console.warn('[inkwell/theme] could not persist theme preference:', e);
  }
  apply();
}

/**
 * Quick rail toggle: flips light/dark temporarily for this session without
 * permanently locking out automatic OS/Omarchy theme syncing.
 * @returns {'light' | 'dark'}
 */
export function toggleTheme() {
  const next = resolvedTheme() === 'dark' ? 'light' : 'dark';
  if (getThemePreference() === 'system') {
    _sessionOverride = next;
    apply();
  } else {
    setThemePreference(next);
  }
  return next;
}

export function initTheme() {
  migrateLegacyThemeOverride();
  apply();
  if (_initialized) return;
  _initialized = true;

  if (media) {
    media.addEventListener('change', () => {
      if (getThemePreference() === 'system' && (!_systemInfo || !PALETTE_SOURCES.has(_systemInfo.source))) {
        apply();
      }
    });
  }

  const refreshFromSystem = () => {
    void getSystemTheme().then((info) => {
      if (info) applySystemThemeInfo(info);
    });
  };
  refreshFromSystem();
  void listenSystemThemeChanged((info) => {
    if (info) applySystemThemeInfo(info);
  });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', refreshFromSystem);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshFromSystem();
    });
  }
}
