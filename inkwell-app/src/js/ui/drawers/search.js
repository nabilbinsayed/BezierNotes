/* ============================================================================
 * ui/drawers/search.js — Document & Note Text Search Drawer
 * ========================================================================== */

import { icon } from '../icons.js';
import { state, $, $input, escapeHtml } from '../../core/state.js';
import * as ipc from '../../core/ipc.js';
import * as textSelection from '../../workspace/text-selection.js';
import * as compositor from '../../render/compositor.js';
import { getViewport } from '../../app/viewport-ref.js';
import { getGoToPageCallback, getTargetNavPane } from './shared.js';

let _logicalMatches = [];
let _activeLogicalIdx = -1;

function getSearchOptions() {
  const caseBtn = $('btnSearchCase');
  const wordBtn = $('btnSearchWord');
  return {
    caseSensitive: !!(caseBtn && caseBtn.getAttribute('aria-pressed') === 'true'),
    wholeWord: !!(wordBtn && wordBtn.getAttribute('aria-pressed') === 'true'),
  };
}

function isWordCharStr(ch) {
  return !!ch && /[\p{L}\p{N}_]/u.test(ch);
}

function foldCharsWithMap(chars, caseSensitive) {
  let folded = '';
  const offsetMap = [];
  for (let ci = 0; ci < chars.length; ci++) {
    const raw = chars[ci].c || '';
    const seg = caseSensitive ? raw : raw.toLowerCase();
    for (let k = 0; k < seg.length; k++) {
      folded += seg[k];
      offsetMap.push(ci);
    }
  }
  return { folded, offsetMap };
}

function findFoldedMatchRanges(chars, qCmp, { caseSensitive = false, wholeWord = false } = {}) {
  const ranges = [];
  if (!chars || !chars.length || !qCmp) return ranges;
  const { folded, offsetMap } = foldCharsWithMap(chars, caseSensitive);
  let pos = 0;
  while ((pos = folded.indexOf(qCmp, pos)) !== -1) {
    const firstCharIdx = offsetMap[pos];
    const lastCharIdx = offsetMap[pos + qCmp.length - 1];
    const boundaryOk = !wholeWord
      || (!isWordCharStr(chars[firstCharIdx - 1] && chars[firstCharIdx - 1].c)
        && !isWordCharStr(chars[lastCharIdx + 1] && chars[lastCharIdx + 1].c));
    if (boundaryOk) {
      ranges.push({ firstCharIdx, lastCharIdx });
      pos += qCmp.length || 1;
    } else {
      pos += 1;
    }
  }
  return ranges;
}

function rebuildLogicalMatches() {
  const rects = state.searchResults || [];
  const groups = [];
  let lastId = null;
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    const gid = r.matchId != null ? r.matchId : `idx:${i}`;
    if (gid !== lastId) {
      lastId = gid;
      groups.push({
        matchId: r.matchId,
        firstRectIdx: i,
        pageIndex: r.pageIndex || 0,
        rect: r.rect,
        snippet: r.snippet || '',
      });
    }
  }
  _logicalMatches = groups;
  _activeLogicalIdx = groups.length ? 0 : -1;
  state.activeSearchMatch = groups.length ? groups[0].firstRectIdx : 0;
  updateSearchMatchUI();
}

function updateSearchMatchUI() {
  const total = _logicalMatches.length;
  const counterEl = $('searchMatchCounter');
  const prevBtn = /** @type {HTMLButtonElement | null} */ ($('btnSearchPrev'));
  const nextBtn = /** @type {HTMLButtonElement | null} */ ($('btnSearchNext'));
  if (counterEl) {
    counterEl.textContent = total > 0 && _activeLogicalIdx >= 0
      ? `${_activeLogicalIdx + 1} / ${total}`
      : '0 / 0';
  }
  if (prevBtn) prevBtn.disabled = total === 0;
  if (nextBtn) nextBtn.disabled = total === 0;

  const container = $('drawerSearchResults');
  if (container && total > 0 && _activeLogicalIdx >= 0) {
    const activePage = _logicalMatches[_activeLogicalIdx].pageIndex;
    container.querySelectorAll('.search-result-card').forEach(node => {
      const el = /** @type {HTMLElement} */ (node);
      const isActive = parseInt(el.dataset.page, 10) === activePage;
      el.classList.toggle('active', isActive);
      if (isActive && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
    });
  }
}

export function focusSearchMatch(logicalIdx, { scroll = true } = {}) {
  const total = _logicalMatches.length;
  if (!total) return;
  const wrapped = ((logicalIdx % total) + total) % total;
  _activeLogicalIdx = wrapped;
  const match = _logicalMatches[wrapped];
  state.activeSearchMatch = match.firstRectIdx;
  updateSearchMatchUI();

  if (scroll) {
    const vp = getViewport();
    const targetPane = getTargetNavPane();
    const currentPaneSheet = targetPane === 'right' ? (state.rightSheet || 0) : (state.leftSheet || 0);
    const goToPage = getGoToPageCallback();
    if (typeof goToPage === 'function' && currentPaneSheet !== match.pageIndex) {
      goToPage(match.pageIndex, targetPane);
    }
    if (vp && match.rect) {
      const pl = vp.getPageLayout(match.pageIndex);
      if (pl) {
        const isRight = targetPane === 'right' && vp.splitMode;
        const z = isRight ? vp.rightZoom : vp.zoom;
        const bounds = vp.getPaneBounds(targetPane);
        const [sx0, sy0] = vp.worldToScreen(pl.x + match.rect[0], pl.y + match.rect[1], targetPane);
        const [sx1, sy1] = vp.worldToScreen(pl.x + match.rect[2], pl.y + match.rect[3], targetPane);
        const outY = sy0 < bounds.y + 36 || sy1 > bounds.y + bounds.height - 36;
        const outX = sx0 < bounds.x + 12 || sx1 > bounds.x + bounds.width - 12;
        if (outY || outX) {
          const curPanX = isRight ? vp.rightPanX : vp.panX;
          const curPanY = isRight ? vp.rightPanY : vp.panY;
          const worldMidX = pl.x + (match.rect[0] + match.rect[2]) / 2;
          const worldMidY = pl.y + (match.rect[1] + match.rect[3]) / 2;
          const nextPanX = outX ? Math.round(bounds.x + bounds.width / 2 - worldMidX * z) : curPanX;
          const nextPanY = outY ? Math.round(bounds.y + bounds.height * 0.35 - worldMidY * z) : curPanY;
          vp.setPan(nextPanX, nextPanY, targetPane);
        }
      }
    }
  }
  compositor.redrawAll();
}

export function nextSearchMatch() {
  if (!_logicalMatches.length) return;
  focusSearchMatch(_activeLogicalIdx + 1, { scroll: true });
}

export function prevSearchMatch() {
  if (!_logicalMatches.length) return;
  focusSearchMatch(_activeLogicalIdx - 1, { scroll: true });
}

export function bindSearchEvents() {
  const input = $input('drawerSearchInput');
  const go = $('btnExecuteSearch');
  const prevBtn = $('btnSearchPrev');
  const nextBtn = $('btnSearchNext');
  const caseBtn = $('btnSearchCase');
  const wordBtn = $('btnSearchWord');

  if (go) {
    go.addEventListener('click', () => executeSearch());
  }
  if (prevBtn) {
    prevBtn.addEventListener('click', () => prevSearchMatch());
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => nextSearchMatch());
  }
  for (const toggleBtn of [caseBtn, wordBtn]) {
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        const nextPressed = toggleBtn.getAttribute('aria-pressed') !== 'true';
        toggleBtn.setAttribute('aria-pressed', nextPressed ? 'true' : 'false');
        if (input && input.value.trim()) executeSearch();
      });
    }
  }
  if (input) {
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const curVal = input.value.trim();
        if (curVal && curVal === state.searchQuery && _logicalMatches.length > 0) {
          if (e.shiftKey) prevSearchMatch();
          else nextSearchMatch();
        } else {
          executeSearch();
        }
      }
    });
  }
}

export function resetSearchUI() {
  _logicalMatches = [];
  _activeLogicalIdx = -1;
  state.searchQuery = '';
  state.searchResults = [];
  state.activeSearchMatch = 0;
  const input = $input('drawerSearchInput');
  if (input) input.value = '';
  updateSearchMatchUI();
  const container = $('drawerSearchResults');
  if (container) {
    container.innerHTML = `
      <div class="drawer-empty-state">
        <div class="empty-state-icon">${icon('search', 28)}</div>
        <div class="empty-state-title">Search Document Text</div>
        <div class="empty-state-desc">Type any keyword above and press Enter to search across all pages.</div>
      </div>
    `;
  }
}

export async function executeSearch() {
  const input = $input('drawerSearchInput');
  const q = (input && input.value || '').trim();
  const opts = getSearchOptions();
  state.searchQuery = q;
  state.searchResults = [];
  _logicalMatches = [];
  _activeLogicalIdx = -1;

  if (!q) {
    renderSearchResults([]);
    updateSearchMatchUI();
    compositor.redrawAll();
    return;
  }

  const results = await ipc.invokeTauri('search_pdf', {
    query: q,
    caseSensitive: opts.caseSensitive,
    wholeWord: opts.wholeWord,
  }).catch(err => {
    console.warn('[inkwell/drawers] search_pdf error:', err);
    return [];
  });

  const mergedByPage = new Map();
  for (const item of (results || [])) {
    mergedByPage.set(item.page_index, { ...item });
  }

  // Also search editable sticky/inline notes (`state.textObjects`).
  const qCmp = opts.caseSensitive ? q : q.toLowerCase();
  const noteRects = [];
  let nextMatchId = 100000;
  for (const t of (state.textObjects || [])) {
    if (!t || t.deleted || !t.text) continue;
    const rawChars = Array.from(t.text);
    const charObjs = rawChars.map(c => ({ c }));
    const ranges = findFoldedMatchRanges(charObjs, qCmp, opts);
    if (!ranges.length) continue;

    const sheetIdx = t.sheet || 0;
    const start = Math.max(0, ranges[0].firstCharIdx - 30);
    const end = Math.min(rawChars.length, ranges[0].lastCharIdx + 31);
    const snippet = `${start > 0 ? '…' : ''}${rawChars.slice(start, end).join('').replace(/\n/g, ' ')}${end < rawChars.length ? '…' : ''}`;
    const existing = mergedByPage.get(sheetIdx);
    if (existing) {
      existing.match_count = (existing.match_count || 1) + ranges.length;
    } else {
      mergedByPage.set(sheetIdx, {
        page_index: sheetIdx,
        snippet,
        match_count: ranges.length,
      });
    }
    const w = t.width || Math.max(60, rawChars.length * ((t.fontSize || 14) * 0.55));
    const h = t.height || ((t.fontSize || 14) * 1.4);
    for (let r = 0; r < ranges.length; r++) {
      noteRects.push({
        pageIndex: sheetIdx,
        lineIndex: -1,
        isNote: true,
        matchId: nextMatchId++,
        rect: [t.x || 0, t.y || 0, (t.x || 0) + w, (t.y || 0) + h],
        snippet,
      });
    }
  }

  const cardResults = Array.from(mergedByPage.values()).sort((a, b) => a.page_index - b.page_index);
  const pdfRects = await buildSearchRects(q, results || [], opts);
  const allRects = [...pdfRects, ...noteRects].sort((a, b) => a.pageIndex - b.pageIndex);

  state.searchResults = allRects.slice(0, 500);
  renderSearchResults(cardResults);
  rebuildLogicalMatches();
  if (_logicalMatches.length > 0) {
    focusSearchMatch(0, { scroll: true });
  } else {
    compositor.redrawAll();
  }
}

export async function buildSearchRects(q, results, opts = {}) {
  if (!q || !results || !results.length) return [];
  const { caseSensitive = false, wholeWord = false } = opts;
  const qCmp = caseSensitive ? q : q.toLowerCase();
  const searchRects = [];
  let nextMatchId = 0;

  const uniquePages = [...new Set(results.map(item => item.page_index))];
  await Promise.all(uniquePages.map(p => textSelection.ensurePageTextData(p)));

  for (const item of results) {
    const pageIndex = item.page_index;
    const pageData = await textSelection.ensurePageTextData(pageIndex);
    if (!pageData || !pageData.chars || !pageData.chars.length) continue;

    const chars = pageData.chars;
    const ranges = findFoldedMatchRanges(chars, qCmp, { caseSensitive, wholeWord });

    for (const { firstCharIdx, lastCharIdx } of ranges) {
      if (searchRects.length >= 500) break;
      const matchedChars = chars.slice(firstCharIdx, lastCharIdx + 1);
      if (matchedChars.length > 0) {
        const matchId = nextMatchId++;
        const lineGroups = new Map();
        for (const ch of matchedChars) {
          if (!ch.rect) continue;
          const lIdx = ch.line_index !== undefined ? ch.line_index : 0;
          if (!lineGroups.has(lIdx)) lineGroups.set(lIdx, []);
          lineGroups.get(lIdx).push(ch);
        }
        for (const [lIdx, lineChs] of lineGroups.entries()) {
          if (searchRects.length >= 500) break;
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const ch of lineChs) {
            minX = Math.min(minX, ch.rect[0]);
            minY = Math.min(minY, ch.rect[1]);
            maxX = Math.max(maxX, ch.rect[2]);
            maxY = Math.max(maxY, ch.rect[3]);
          }
          if (minX !== Infinity) {
            searchRects.push({
              pageIndex,
              lineIndex: lIdx,
              matchId,
              rect: [minX, minY, maxX, maxY],
              snippet: item.snippet,
            });
          }
        }
      }
    }
    if (searchRects.length >= 500) break;
  }
  return searchRects;
}

export function renderSearchResults(searchItems) {
  const container = $('drawerSearchResults');
  if (!container) return;

  if (!searchItems || !searchItems.length) {
    container.innerHTML = `
      <div class="drawer-empty-state">
        <div class="empty-state-icon">${icon('search', 28)}</div>
        <div class="empty-state-title">No Results Found</div>
        <div class="empty-state-desc">Try searching for a different term or keyword.</div>
      </div>
    `;
    return;
  }

  container.textContent = '';
  const frag = document.createDocumentFragment();
  searchItems.forEach((item, idx) => {
    const card = document.createElement('div');
    card.className = 'search-result-card';
    card.dataset.page = String(item.page_index);
    card.dataset.idx = String(idx);
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'button');

    const header = document.createElement('div');
    header.className = 'search-result-header';

    const pageBadge = document.createElement('span');
    pageBadge.className = 'search-page-badge';
    pageBadge.textContent = `Page ${item.page_index + 1}`;

    const matchCount = item.match_count || 1;
    const countSpan = document.createElement('span');
    countSpan.className = 'search-match-count';
    countSpan.textContent = `${matchCount} match${matchCount > 1 ? 'es' : ''}`;

    header.appendChild(pageBadge);
    header.appendChild(countSpan);

    const snippetEl = document.createElement('div');
    snippetEl.className = 'search-snippet';
    snippetEl.textContent = String(item.snippet || '');

    card.appendChild(header);
    card.appendChild(snippetEl);

    const activateSearchCard = () => {
      const pageStr = card.dataset.page;
      if (pageStr !== '') {
        const pageIdx = parseInt(pageStr, 10);
        if (!isNaN(pageIdx)) {
          const matchLogicalIdx = _logicalMatches.findIndex(m => m.pageIndex === pageIdx);
          const goToPage = getGoToPageCallback();
          if (matchLogicalIdx >= 0) {
            focusSearchMatch(matchLogicalIdx, { scroll: true });
          } else if (typeof goToPage === 'function') {
            goToPage(pageIdx, getTargetNavPane());
            container.querySelectorAll('.search-result-card').forEach(c => c.classList.remove('active'));
            card.classList.add('active');
          }
        }
      }
    };

    card.addEventListener('click', activateSearchCard);
    card.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activateSearchCard();
      }
    });

    frag.appendChild(card);
  });
  container.appendChild(frag);
}
