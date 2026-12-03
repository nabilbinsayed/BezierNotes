// Theme-aware colours for canvas overlays. Canvas cannot read CSS variables
// directly, so resolve them from <html> and refresh when the theme or the
// active document's cardstock changes ('bezier:themechange').

/** @type {{ selection: string, selectionRgb: string } | null} */
let _cache = null;

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('bezier:themechange', () => { _cache = null; });
}

function read() {
  if (typeof getComputedStyle !== 'function' || typeof document === 'undefined') {
    return { selection: '#5a4208', selectionRgb: '224, 174, 60' };
  }
  const cs = getComputedStyle(document.documentElement);
  // Selection sits on white paper in both themes, so use the light-theme ink
  // step of the current cardstock: dark enough to read on paper.
  const selection = cs.getPropertyValue('--stock-ink-l').trim() || '#5a4208';
  const rgb = cs.getPropertyValue('--stock-rgb').trim() || '224, 174, 60';
  return { selection, selectionRgb: rgb };
}

/** Stroke colour for selection boxes and handles on the page. */
export function selectionColor() {
  if (!_cache) _cache = read();
  return _cache.selection;
}

/** Translucent fill for selection boxes, tinted by the document's cardstock. */
export function selectionFill(alpha = 0.12) {
  if (!_cache) _cache = read();
  return `rgba(${_cache.selectionRgb}, ${alpha})`;
}
