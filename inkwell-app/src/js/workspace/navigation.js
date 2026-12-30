/* ============================================================================
 * workspace/navigation.js — Document Page Navigation & History for Inkwell
 * Handles page jumps, fit-to-width/panes, and breadcrumb navigation history.
 * ========================================================================== */

import { state, $, emit, emitZoomChanged } from '../core/state.js';
import * as sessions from '../core/sessions.js';
import * as compositor from '../render/compositor.js';
import * as forms from './forms.js';

const MAX_NAV_HISTORY = 64;

function pageInfosForPane(pane, viewport) {
  const isRight = pane === 'right' && viewport && viewport.splitMode;
  const tab = sessions.getTabForPane(isRight ? 'right' : 'left');
  if (tab && tab.id !== sessions.getActiveTabId() && Array.isArray(tab.pageInfos)) {
    return tab.pageInfos;
  }
  return state.pageInfos || [];
}

function navList() {
  if (!Array.isArray(state.navHistory)) state.navHistory = [];
  return state.navHistory;
}

function navIdx() {
  const list = navList();
  if (typeof state.navIndex !== 'number' || !Number.isFinite(state.navIndex)) {
    state.navIndex = list.length - 1;
  }
  if (state.navIndex >= list.length) state.navIndex = list.length - 1;
  if (state.navIndex < -1) state.navIndex = -1;
  return state.navIndex;
}

export function canNavBack() {
  return navIdx() > 0;
}

export function canNavForward() {
  const list = navList();
  const idx = navIdx();
  return idx >= 0 && idx < list.length - 1;
}

export function updateNavButtonsUI() {
  const list = navList();
  const idx = navIdx();
  const backBtn = /** @type {HTMLButtonElement | null} */ ($('btnNavBack'));
  const fwdBtn = /** @type {HTMLButtonElement | null} */ ($('btnNavForward'));
  if (backBtn) {
    const canBack = idx > 0;
    backBtn.disabled = !canBack;
    backBtn.setAttribute('aria-disabled', canBack ? 'false' : 'true');
    if (canBack) {
      const prev = list[idx - 1];
      const pageNum = (typeof prev === 'number' ? prev : prev.sheet) + 1;
      backBtn.title = `Back to page ${pageNum} (Alt+←)`;
    } else {
      backBtn.title = 'Back in navigation history (Alt+←)';
    }
  }
  if (fwdBtn) {
    const canFwd = idx >= 0 && idx < list.length - 1;
    fwdBtn.disabled = !canFwd;
    fwdBtn.setAttribute('aria-disabled', canFwd ? 'false' : 'true');
    if (canFwd) {
      const next = list[idx + 1];
      const pageNum = (typeof next === 'number' ? next : next.sheet) + 1;
      fwdBtn.title = `Forward to page ${pageNum} (Alt+→)`;
    } else {
      fwdBtn.title = 'Forward in navigation history (Alt+→)';
    }
  }
}

export function resetNavHistory(initialSheet = null) {
  if (typeof initialSheet === 'number' && Number.isInteger(initialSheet) && initialSheet >= 0) {
    state.navHistory = [{ sheet: initialSheet, pane: 'left' }];
    state.navIndex = 0;
  } else {
    state.navHistory = [];
    state.navIndex = -1;
  }
  updateNavButtonsUI();
}

export function getTargetPane(viewport = null) {
  const split = viewport ? !!viewport.splitMode : !!state.splitMode;
  return (split && (state.activePane === 'right' || state.drawingPane === 'right')) ? 'right' : 'left';
}

export function pushNav(sheet, pane = 'left') {
  if (typeof sheet !== 'number' || !Number.isInteger(sheet) || sheet < 0) return;
  const targetPane = pane === 'right' ? 'right' : 'left';
  const list = navList();
  let idx = navIdx();
  const cur = idx >= 0 ? list[idx] : null;
  if (cur && cur.sheet === sheet && cur.pane === targetPane) {
    updateNavButtonsUI();
    return;
  }
  if (idx < list.length - 1) {
    list.splice(idx + 1);
  }
  list.push({ sheet, pane: targetPane });
  if (list.length > MAX_NAV_HISTORY) {
    list.splice(0, list.length - MAX_NAV_HISTORY);
  }
  state.navIndex = list.length - 1;
  updateNavButtonsUI();
}

export function navBack(viewport) {
  const list = navList();
  const idx = navIdx();
  if (idx > 0 && viewport) {
    state.navIndex = idx - 1;
    const entry = list[state.navIndex];
    const pane = (typeof entry === 'object' && entry.pane === 'right' && viewport.splitMode) ? 'right' : 'left';
    const infos = pageInfosForPane(pane, viewport);
    const maxSheet = Math.max(0, (infos ? infos.length : 1) - 1);
    const rawSheet = typeof entry === 'number' ? entry : entry.sheet;
    const sheet = Math.max(0, Math.min(maxSheet, rawSheet));
    goToPage(sheet, pane, viewport, false);
    updateNavButtonsUI();
  }
}

export function navForward(viewport) {
  const list = navList();
  const idx = navIdx();
  if (idx >= 0 && idx < list.length - 1 && viewport) {
    state.navIndex = idx + 1;
    const entry = list[state.navIndex];
    const pane = (typeof entry === 'object' && entry.pane === 'right' && viewport.splitMode) ? 'right' : 'left';
    const infos = pageInfosForPane(pane, viewport);
    const maxSheet = Math.max(0, (infos ? infos.length : 1) - 1);
    const rawSheet = typeof entry === 'number' ? entry : entry.sheet;
    const sheet = Math.max(0, Math.min(maxSheet, rawSheet));
    goToPage(sheet, pane, viewport, false);
    updateNavButtonsUI();
  }
}

export function goToPage(pageIdx, pane = 'left', viewport = null, recordNav = true) {
  const isRight = pane === 'right' && viewport && viewport.splitMode;
  const resolvedPane = isRight ? 'right' : 'left';
  const panePageInfos = pageInfosForPane(resolvedPane, viewport);
  if (!panePageInfos || pageIdx < 0 || pageIdx >= panePageInfos.length) return;
  if (viewport && typeof viewport.syncLayoutForPane === 'function') {
    viewport.syncLayoutForPane(resolvedPane, panePageInfos);
  }
  if (recordNav) {
    // Always record the page the user is jumping *from* (including after manual
    // scrolling) so Back immediately returns to where they came from on the very first jump.
    const prevSheet = (viewport && typeof viewport.getActivePageInView === 'function')
      ? viewport.getActivePageInView(resolvedPane)
      : (isRight ? (state.rightSheet || 0) : (state.leftSheet || 0));
    if (prevSheet !== pageIdx) {
      pushNav(prevSheet, resolvedPane);
    }
    pushNav(pageIdx, resolvedPane);
  }
  if (isRight) {
    state.rightSheet = pageIdx;
  } else {
    state.leftSheet = pageIdx;
  }
  if (state.lastInteractedSheetByPane) {
    state.lastInteractedSheetByPane[resolvedPane] = pageIdx;
  }

  if (viewport) {
    viewport.scrollToPage(pageIdx, pane);
  }

  emit('pageChanged', { pageIndex: pageIdx, pane: resolvedPane, totalPages: panePageInfos.length });
  if (viewport && viewport.splitMode) {
    emit('activePagesChanged', { left: state.leftSheet, right: state.rightSheet });
  }
  forms.positionFormOverlays();
  compositor.scheduleRedrawTiles();
  compositor.redrawAll();
}

export function fitPageInPanes(viewport, stageRect, piLeft = state.pageInfos[state.leftSheet], piRight = state.pageInfos[state.rightSheet], targetPane = null) {
  if (!piLeft || !viewport) return;
  if (!stageRect) compositor.updateStageRect();
  const r = stageRect || compositor.getStageRect() || { width: 800, height: 600 };
  const stageW = r.width;
  const stageH = r.height;
  const margin = 40;

  const maxW = viewport.maxDocWidth || piLeft.width_pt || 595.0;

  if (viewport.splitMode && piRight) {
    const leftW = Math.round(stageW * (viewport.splitRatio || 0.5));
    const rightW = stageW - leftW;
    const availLeftW = Math.max(100, leftW - margin);
    const availRightW = Math.max(100, rightW - margin);
    const availH = Math.max(100, stageH - margin);

    const leftPageW = (piLeft && piLeft.width_pt) || maxW;
    const rightPageW = (piRight && piRight.width_pt) || maxW;
    const fitZoomLeft = Math.max(0.2, Math.min(4.0, Math.min(availLeftW / leftPageW, availH / (piLeft.height_pt || 842.0))));
    const fitZoomRight = Math.max(0.2, Math.min(4.0, Math.min(availRightW / rightPageW, availH / (piRight.height_pt || 842.0))));

    const layoutLeft = viewport.getPageLayout(state.leftSheet || 0, 'left');
    const layoutRight = viewport.getPageLayout(state.rightSheet || 0, 'right');
    const centerPanX = (paneOffset, paneW, layout, fallbackW, z) => {
      const lx = layout ? layout.x : 0;
      const lw = layout ? layout.width : fallbackW;
      return Math.round(paneOffset + paneW / 2 - (lx + lw / 2) * z);
    };

    if (targetPane === 'left') {
      viewport.zoom = fitZoomLeft;
      viewport.panX = centerPanX(0, leftW, layoutLeft, leftPageW, fitZoomLeft);
      viewport.panY = Math.round(-(layoutLeft ? layoutLeft.y : 0) * fitZoomLeft + 30);
    } else if (targetPane === 'right') {
      viewport.rightZoom = fitZoomRight;
      viewport.rightPanX = centerPanX(leftW, rightW, layoutRight, rightPageW, fitZoomRight);
      viewport.rightPanY = Math.round(-(layoutRight ? layoutRight.y : 0) * fitZoomRight + 30);
    } else {
      const fitZoom = Math.min(fitZoomLeft, fitZoomRight);
      viewport.zoom = fitZoom;
      viewport.rightZoom = fitZoom;

      viewport.panX = centerPanX(0, leftW, layoutLeft, leftPageW, fitZoom);
      viewport.panY = Math.round(-(layoutLeft ? layoutLeft.y : 0) * fitZoom + 30);

      viewport.rightPanX = centerPanX(leftW, rightW, layoutRight, rightPageW, fitZoom);
      viewport.rightPanY = Math.round(-(layoutRight ? layoutRight.y : 0) * fitZoom + 30);
    }
  } else {
    const availW = Math.max(100, stageW - margin);
    const availH = Math.max(100, stageH - margin);
    const activeSheet = state.leftSheet || 0;
    const baseLayout = viewport.getPageLayout(activeSheet);
    const rowBounds = (viewport.layoutMode === 'facing' && typeof viewport.getRowBoundsForSheet === 'function')
      ? viewport.getRowBoundsForSheet(activeSheet)
      : baseLayout;
    const pageW = (rowBounds && rowBounds.width) || (piLeft && piLeft.width_pt) || maxW;
    const pageH = (rowBounds && rowBounds.height) || (piLeft && piLeft.height_pt) || 842.0;
    const fitZoom = Math.max(0.2, Math.min(4.0, Math.min(availW / pageW, availH / pageH)));
    viewport.zoom = fitZoom;
    viewport.panX = Math.round(stageW / 2 - ((rowBounds ? rowBounds.x : 0) + pageW / 2) * fitZoom);
    viewport.panY = Math.round(-(rowBounds ? rowBounds.y : 0) * fitZoom + 30);
  }

  emitZoomChanged(viewport);
  forms.positionFormOverlays();
  compositor.scheduleRedrawTiles();
  compositor.redrawAll();
}

export function syncActivePagesFromViewport(viewport) {
  if (!viewport || !state.pageInfos || !state.pageInfos.length) return;
  const leftActive = viewport.getActivePageInView('left');
  const rightActive = viewport.splitMode ? viewport.getActivePageInView('right') : leftActive;
  let changed = false;

  if (state.leftSheet !== leftActive) {
    state.leftSheet = leftActive;
    changed = true;
  }
  if (viewport.splitMode && state.rightSheet !== rightActive) {
    state.rightSheet = rightActive;
    changed = true;
  }

  if (changed) {
    emit('activePagesChanged', { left: state.leftSheet, right: state.rightSheet });
  }
}
