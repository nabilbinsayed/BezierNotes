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
};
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
  accent: '#e6dac2',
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

const LIGHT_KDE = {
  source: 'kde',
  mode: 'light',
  name: 'BreezeLight',
  accent: '#2338d6',
  palette: {
    background: '#f8f6f1',
    foreground: '#17171b',
    accent: '#2338d6',
  },
};

test('buildSystemCssVars keeps BezierNotes Gold untouched by default and maps surfaces cleanly', () => {
  const vars = theme.buildSystemCssVars(OLD_BONE);
  assert.ok(vars);
  assert.equal(vars['--chrome'], '#14120f');
  assert.equal(vars['--shelf-bg'], '#0e0c0a');
  assert.equal(vars['--desk'], '#090807');
  assert.equal(vars['--hover'], '#26231e');
  assert.equal(vars['--text-main'], '#e6dac2');
  assert.equal(vars['--accent'], undefined);
  assert.equal(vars['--paper'], undefined);
});

test('buildSystemCssVars includes contrast-safe accent only when opted in', () => {
  const darkVars = theme.buildSystemCssVars(OLD_BONE, { includeAccent: true });
  assert.ok(darkVars);
  assert.equal(darkVars['--accent'], '#e6dac2');
  assert.equal(darkVars['--on-fill'], '#14120f');
  assert.equal(darkVars['--selected'], '#46302a');

  const lightVars = theme.buildSystemCssVars(LIGHT_KDE, { includeAccent: true });
  assert.ok(lightVars);
  assert.equal(lightVars['--on-fill'], '#faf6ec');
  assert.equal(lightVars['--accent'], '#2338d6');
});

test('applySystemThemeInfo syncs live surfaces, defaults to gold accent, and supports accent-only OSes', () => {
  store.clear();
  styleMap.clear();
  attrs.clear();

  theme.applySystemThemeInfo(OLD_BONE);
  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(attrs.get('data-theme-source'), 'omarchy');
  assert.equal(styleMap.get('--chrome'), '#14120f');
  assert.equal(styleMap.get('--accent'), undefined);

  // Opt in to system accent -> applies Omarchy accent immediately
  theme.setAccentPreference('system');
  assert.equal(styleMap.get('--accent'), '#e6dac2');

  // Switch live to light KDE theme
  theme.applySystemThemeInfo(LIGHT_KDE);
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(attrs.get('data-theme-source'), 'kde');
  assert.equal(styleMap.get('--chrome'), '#f8f6f1');
  assert.equal(styleMap.get('--accent'), '#2338d6');

  // Turn off surface palette sync while keeping system accent -> only accent stays
  theme.setSyncSystemPalette(false);
  assert.equal(styleMap.get('--chrome'), undefined);
  assert.equal(styleMap.get('--accent'), '#2338d6');
  assert.equal(attrs.get('data-theme-source'), 'system-accent');

  // Restore brand gold accent -> all custom vars cleared
  theme.setAccentPreference('gold');
  assert.equal(styleMap.size, 0);
  assert.equal(attrs.get('data-theme-source'), undefined);

  // Accent-only OS (e.g. Windows / GNOME 47+ / macOS)
  theme.applySystemThemeInfo({ source: 'windows', mode: 'dark', name: null, accent: '#0078d4', palette: null });
  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(styleMap.size, 0);
  theme.setAccentPreference('system');
  assert.equal(styleMap.get('--accent'), '#0078d4');
  assert.equal(styleMap.get('--chrome'), undefined);
});

test('initTheme clears legacy manual theme override once so syncing becomes automatic', () => {
  store.clear();
  styleMap.clear();
  attrs.clear();
  store.set('bezier.theme', 'light');
  store.set('bezier.themeSyncV2', '1');
  theme.initTheme();
  assert.equal(store.get('bezier.theme'), undefined);
  assert.equal(store.get('bezier.themeSyncV3'), '1');
  assert.equal(theme.getThemePreference(), 'system');

  // Verify vantablack pure-black Omarchy palette applies cleanly
  theme.applySystemThemeInfo({
    source: 'omarchy',
    mode: 'dark',
    name: 'vantablack',
    accent: '#8d8d8d',
    palette: {
      background: '#000000',
      darkBackground: '#090909',
      darkerBackground: '#070707',
      lighterBackground: '#1a1a1a',
      foreground: '#ffffff',
      muted: '#7a7a7a',
      accent: '#8d8d8d',
      selection: '#1a1a1a',
    },
  });
  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(attrs.get('data-theme-source'), 'omarchy');
  assert.equal(styleMap.get('--chrome'), '#000000');
  assert.equal(styleMap.get('--shelf-bg'), '#090909');
  assert.equal(styleMap.get('--text-main'), '#ffffff');
});

test('toggleTheme is temporary in system mode and yields immediately when OS/Omarchy theme changes', () => {
  store.clear();
  styleMap.clear();
  attrs.clear();
  theme.applySystemThemeInfo(OLD_BONE);
  assert.equal(attrs.get('data-theme'), 'dark');

  // Quick rail flip -> light temporarily, without writing a permanent lock
  theme.toggleTheme();
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(theme.getThemePreference(), 'system');
  assert.equal(store.get('bezier.theme'), undefined);

  // OS/Omarchy switches theme -> automatic syncing resumes immediately
  theme.applySystemThemeInfo({
    source: 'omarchy',
    mode: 'light',
    name: 'white',
    accent: '#6e6e6e',
    palette: { background: '#ffffff', lighterBackground: '#c0c0c0', foreground: '#000000' },
  });
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(attrs.get('data-theme-source'), 'omarchy');
  // Light-theme hover guard prevents harsh #c0c0c0 hover on #ffffff
  assert.notEqual(styleMap.get('--hover'), '#c0c0c0');
});
