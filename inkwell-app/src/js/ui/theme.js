// Colour theme preference: 'system' follows the OS, or force 'light' / 'dark'.
// js/theme-boot.js applies the stored choice before first paint.

const STORAGE_KEY = 'bezier.theme';
const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

/** @returns {'system' | 'light' | 'dark'} */
export function getThemePreference() {
  let v = null;
  try { v = localStorage.getItem(STORAGE_KEY); } catch (_) { /* storage blocked */ }
  return v === 'light' || v === 'dark' ? v : 'system';
}

/** @returns {'light' | 'dark'} */
export function resolvedTheme() {
  const pref = getThemePreference();
  if (pref !== 'system') return pref;
  return media && media.matches ? 'dark' : 'light';
}

function apply() {
  document.documentElement.setAttribute('data-theme', resolvedTheme());
  window.dispatchEvent(new CustomEvent('bezier:themechange'));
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
  if (media) media.addEventListener('change', () => { if (getThemePreference() === 'system') apply(); });
}
