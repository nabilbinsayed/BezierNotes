/* ============================================================================
 * workspace/links.js — PDF Hyperlink Discovery, Hit-Testing & Activation
 * Handles /Link annotations (URI external links + internal GoTo page jumps).
 * ========================================================================== */

import { state, emit } from '../core/state.js';
import * as ipc from '../core/ipc.js';
import * as navigation from './navigation.js';

const _pendingFetches = new Set();

export async function ensurePageLinks(sheetIndex) {
  if (!state) return [];
  if (!state.pageLinks) state.pageLinks = {};
  const sheet = Number(sheetIndex) || 0;
  if (Object.prototype.hasOwnProperty.call(state.pageLinks, sheet)) {
    return state.pageLinks[sheet];
  }
  const pi = state.pageInfos && state.pageInfos[sheet];
  if (state.isWelcomeMode || !pi || pi.canvas || !state.currentDocPath) {
    state.pageLinks[sheet] = [];
    return [];
  }

  const gen = state.docGeneration;
  const key = `${gen}:${sheet}`;
  if (_pendingFetches.has(key)) {
    return state.pageLinks[sheet] || [];
  }

  _pendingFetches.add(key);
  try {
    const links = await ipc.getPageLinks(sheet);
    if (state.docGeneration !== gen) return [];
    state.pageLinks[sheet] = Array.isArray(links) ? links : [];
    return state.pageLinks[sheet];
  } finally {
    _pendingFetches.delete(key);
  }
}

export function prefetchVisiblePageLinks(viewport) {
  if (!viewport || typeof viewport.getVisiblePages !== 'function' || state.isWelcomeMode) return;
  const panes = viewport.splitMode ? ['left', 'right'] : ['left'];
  const seen = new Set();
  for (const pane of panes) {
    const pages = viewport.getVisiblePages(pane);
    for (const pl of pages) {
      if (!seen.has(pl.sheet)) {
        seen.add(pl.sheet);
        ensurePageLinks(pl.sheet);
      }
    }
  }
}

export function findLinkAtPageCoord(sheetIndex, px, py) {
  if (!state || !state.pageLinks) return null;
  const links = state.pageLinks[sheetIndex];
  if (!Array.isArray(links) || !links.length) return null;
  const pad = 1.5;
  for (let i = 0; i < links.length; i++) {
    const item = links[i];
    if (!item || !Array.isArray(item.rect) || item.rect.length !== 4) continue;
    const [x0, y0, x1, y1] = item.rect;
    if (px >= x0 - pad && px <= x1 + pad && py >= y0 - pad && py <= y1 + pad) {
      return {
        sheet: sheetIndex,
        rect: item.rect,
        uri: item.uri || null,
        target_page: (typeof item.target_page === 'number') ? item.target_page : null,
      };
    }
  }
  return null;
}

export function findLinkAtWorld(wx, wy, viewport, pane = undefined) {
  if (!viewport || !state.pageInfos || !state.pageInfos.length) return null;
  const coord = viewport.worldToPage(wx, wy, pane);
  const pl = viewport.getPageLayout(coord.sheet, pane);
  if (!pl) return null;
  const localPx = wx - pl.x;
  const localPy = wy - pl.y;
  if (localPx < -2 || localPy < -2 || localPx > pl.width + 2 || localPy > pl.height + 2) {
    return null;
  }
  ensurePageLinks(coord.sheet);
  return findLinkAtPageCoord(coord.sheet, localPx, localPy);
}

export function activateLink(link, pane = 'left', viewport = null) {
  if (!link) return false;
  if (typeof link.target_page === 'number' && Number.isFinite(link.target_page)) {
    const totalPages = state.pageInfos ? state.pageInfos.length : 0;
    if (link.target_page >= 0 && link.target_page < totalPages) {
      const targetPane = (pane === 'right' && viewport && viewport.splitMode) ? 'right' : 'left';
      const curSheet = targetPane === 'right' ? (state.rightSheet || 0) : (state.leftSheet || 0);
      navigation.pushNav(curSheet, targetPane);
      navigation.goToPage(link.target_page, targetPane, viewport, true);
      return true;
    }
    emit('toast', { message: 'Link destination page is outside this document.', type: 'info' });
    return false;
  }
  if (typeof link.uri === 'string' && link.uri.length > 0) {
    ipc.openExternalUrl(link.uri).catch(err => {
      emit('toast', {
        message: 'Could not open external link: ' + (err && err.message ? err.message : String(err)),
        type: 'error',
      });
    });
    return true;
  }
  return false;
}
