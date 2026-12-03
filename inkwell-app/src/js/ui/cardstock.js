// "Course Pack" cardstock: every open document gets a cover colour, like the
// coloured card covers on photocopied course packs. The active document's
// stock is written to <html data-stock>, which retints the rail, active tab,
// current tool and selection (see css/01-tokens-base.css).

export const STOCKS = /** @type {const} */ (['goldenrod', 'sky', 'salmon', 'mint', 'lilac']);

/** @type {Map<string, string>} */
const _assigned = new Map();

/** Stable stock for a file path or title, so a file keeps its colour across sessions. */
export function stockForKey(key) {
  const s = String(key || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return STOCKS[(h >>> 0) % STOCKS.length];
}

/**
 * Stock for an open tab. Prefers the file's stable colour, but picks the next
 * free one when another open tab already wears it, so open packs stay distinct.
 * @param {{ id: string, path?: string | null, title?: string | null }} tab
 * @param {Array<{ id: string }>} openTabs
 */
export function stockForTab(tab, openTabs) {
  const openIds = new Set(openTabs.map(t => t.id));
  for (const id of [..._assigned.keys()]) if (!openIds.has(id)) _assigned.delete(id);
  const existing = _assigned.get(tab.id);
  if (existing) return existing;
  const taken = new Set(_assigned.values());
  const preferred = stockForKey(tab.path || tab.title || tab.id);
  let pick = preferred;
  if (taken.has(preferred) && taken.size < STOCKS.length) {
    const start = STOCKS.indexOf(/** @type {any} */ (preferred));
    for (let i = 1; i < STOCKS.length; i++) {
      const cand = STOCKS[(start + i) % STOCKS.length];
      if (!taken.has(cand)) { pick = cand; break; }
    }
  }
  _assigned.set(tab.id, pick);
  return pick;
}

/** @param {string} stock 'none' when no document is open. */
export function setActiveStock(stock) {
  const root = document.documentElement;
  if (root.getAttribute('data-stock') !== stock) {
    root.setAttribute('data-stock', stock);
    window.dispatchEvent(new CustomEvent('bezier:themechange'));
  }
}
