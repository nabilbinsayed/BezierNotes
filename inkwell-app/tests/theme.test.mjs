import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = /** @type {any} */ ({
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => { store.clear(); },
});

const styleMap = new Map();
const attrs = new Map();
const rootStyle = {
  setProperty(k, v) { styleMap.set(k, v); },
  removeProperty(k) { styleMap.delete(k); },
  get length() { return styleMap.size; },
  [Symbol.iterator]() { return styleMap.keys(); },
};
// Support index lookup matching CSSStyleDeclaration
const rootStyleProxy = new Proxy(rootStyle, {
  get(target, prop) {
    if (typeof prop === 'string' && /^\d+$/.test(prop)) {
      return [...styleMap.keys()][Number(prop)];
    }
    return target[prop];
  },
});

const events = [];
globalThis.document = /** @type {any} */ ({
  documentElement: {
    style: rootStyleProxy,
    setAttribute: (k, v) => { attrs.set(k, v); },
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => { attrs.delete(k); },
  },
});
globalThis.CustomEvent = /** @type {any} */ (class {
  constructor(type) { this.type = type; }
});
globalThis.window = /** @type {any} */ ({
  __TAURI__: undefined,
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  dispatchEvent: (ev) => { events.push(ev.type); },
});

const theme = await import('../src/js/ui/theme.js');

const OLD_BONE = {
  source: 'omarchy',
  mode: 'dark',
  name: 'old-bone',
  palette: {
    background: '#14120f',
    darkBackground: '#0e0c0a',
    darkerBackground: '#090807',
    lighterBackground: '#26231e',
    foreground: '#e6dac2',
    darkForeground: '#a89f8c',
    muted: '#7f7767',
    accent: '#e6dac2',
    selection: '#46302a',
    red: '#ff5a42',
    green: '#9fc0a6',
    yellow: '#e3cb97',
  },
};

const LIGHT_THEME = {
  source: 'omarchy',
  mode: 'light',
  name: 'paper-day',
  palette: {
    background: '#f8f6f1',
    foreground: '#17171b',
    accent: '#2338d6',
  },
};

test('buildOmarchyCssVars maps dark old-bone palette with dark ink on light accent', () => {
  const vars = theme.buildOmarchyCssVars(OLD_BONE);
  assert.ok(vars);
  assert.equal(vars['--chrome'], '#14120f');
  assert.equal(vars['--shelf-bg'], '#0e0c0a');
  assert.equal(vars['--desk'], '#090807');
  assert.equal(vars['--hover'], '#26231e');
  assert.equal(vars['--text-main'], '#e6dac2');
  assert.equal(vars['--accent'], '#e6dac2');
  assert.equal(vars['--on-fill'], '#14120f');
  assert.equal(vars['--accent-rgb'], '230, 218, 194');
  assert.equal(vars['--selected'], '#46302a');
  assert.equal(vars['--paper'], undefined);
});

test('buildOmarchyCssVars handles light themes with light ink on dark accent', () => {
  const vars = theme.buildOmarchyCssVars(LIGHT_THEME);
  assert.ok(vars);
  assert.equal(vars['--chrome'], '#f8f6f1');
  assert.equal(vars['--on-fill'], '#faf6ec');
  assert.equal(vars['--accent'], '#2338d6');
});

test('applySystemThemeInfo syncs live, respects Omarchy toggle, and clears on forced light/dark', () => {
  store.clear();
  styleMap.clear();
  attrs.clear();

  theme.applySystemThemeInfo(OLD_BONE);
  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(attrs.get('data-theme-source'), 'omarchy');
  assert.equal(styleMap.get('--chrome'), '#14120f');

  // Switch live to a light Omarchy theme
  theme.applySystemThemeInfo(LIGHT_THEME);
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(styleMap.get('--chrome'), '#f8f6f1');

  // Disable Omarchy palette sync -> still matches light/dark, clears palette vars
  theme.setSyncOmarchyPalette(false);
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(attrs.get('data-theme-source'), undefined);
  assert.equal(styleMap.size, 0);

  // Re-enable palette sync, then force dark mode manually -> clears Omarchy vars
  theme.setSyncOmarchyPalette(true);
  assert.equal(styleMap.get('--chrome'), '#f8f6f1');
  theme.setThemePreference('dark');
  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(attrs.get('data-theme-source'), undefined);
  assert.equal(styleMap.size, 0);

  // Back to system with non-Omarchy OS event (e.g. Windows/macOS)
  theme.setThemePreference('system');
  theme.applySystemThemeInfo({ source: 'os', mode: 'dark', name: null, palette: null });
  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(attrs.get('data-theme-source'), undefined);
  assert.equal(styleMap.size, 0);
});
