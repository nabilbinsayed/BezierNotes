// Colours for canvas overlays. Canvas cannot read CSS variables directly, so
// resolve them from <html> and refresh on 'bezier:themechange'.

/** @type {{ selection: string, selectionRgb: string } | null} */
let _cache = null;

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('bezier:themechange', () => { _cache = null; });
}

function read() {
  if (typeof getComputedStyle !== 'function' || typeof document === 'undefined') {
    return { selection: '#2b5fc9', selectionRgb: '43, 95, 201' };
  }
  const cs = getComputedStyle(document.documentElement);
  // Selection sits on white paper in both themes, so it uses one fixed colour.
  const selection = cs.getPropertyValue('--selection-ink').trim() || '#2b5fc9';
  const rgb = cs.getPropertyValue('--selection-rgb').trim() || '43, 95, 201';
  return { selection, selectionRgb: rgb };
}

/** Stroke colour for selection boxes and handles on the page. */
export function selectionColor() {
  if (!_cache) _cache = read();
  return _cache.selection;
}

/** Translucent fill for selection boxes. */
export function selectionFill(alpha = 0.12) {
  if (!_cache) _cache = read();
  return `rgba(${_cache.selectionRgb}, ${alpha})`;
}
