/* ============================================================================
 * workspace/navigation.js — Document Page Navigation & History for Inkwell
 * Handles page jumps, fit-to-width/panes, and breadcrumb navigation history.
 * ========================================================================== */

import { state, emit } from '../core/state.js';
import * as compositor from '../render/compositor.js';
import * as forms from './forms.js';

const _navHistory = [];
let _navIndex = -1;

export function resetNavHistory() {
  _navHistory.length = 0;
  _navIndex = -1;
  if (state) {
    state.navHistory = [];
    state.navIndex = -1;
  }
}

export function getTargetPane(viewport = null) {
  const split = viewport ? !!viewport.splitMode : !!state.splitMode;
  return (split && (state.activePane === 'right' || state.drawingPane === 'right')) ? 'right' : 'left';
}

export function pushNav(sheet, pane = 'left') {
  const targetPane = pane === 'right' ? 'right' : 'left';
  const cur = _navHistory[_navIndex];
  if (_navIndex >= 0 && cur && cur.sheet === sheet && cur.pane === targetPane) return;
  if (_navIndex < _navHistory.length - 1) {
    _navHistory.splice(_navIndex + 1);
  }
  _navHistory.push({ sheet, pane: targetPane });
  _navIndex = _navHistory.length - 1;
}

export function navBack(viewport) {
  if (_navIndex > 0 && viewport) {
    _navIndex--;
    const entry = _navHistory[_navIndex];
    const sheet = typeof entry === 'number' ? entry : entry.sheet;
    const pane = (typeof entry === 'object' && entry.pane === 'right' && viewport.splitMode) ? 'right' : 'left';
    goToPage(sheet, pane, viewport, false);
  }
}

export function navForward(viewport) {
  if (_navIndex < _navHistory.length - 1 && viewport) {
    _navIndex++;
    const entry = _navHistory[_navIndex];
    const sheet = typeof entry === 'number' ? entry : entry.sheet;
    const pane = (typeof entry === 'object' && entry.pane === 'right' && viewport.splitMode) ? 'right' : 'left';
    goToPage(sheet, pane, viewport, false);
  }
}

export function goToPage(pageIdx, pane = 'left', viewport = null, recordNav = true) {
  if (!state.pageInfos || pageIdx < 0 || pageIdx >= state.pageInfos.length) return;
  const isRight = pane === 'right' && viewport && viewport.splitMode;
  const resolvedPane = isRight ? 'right' : 'left';
  if (recordNav) {
    pushNav(pageIdx, resolvedPane);
  }
  if (isRight) {
    state.rightSheet = pageIdx;
  } else {
    state.leftSheet = pageIdx;
  }

  if (viewport) {
    viewport.scrollToPage(pageIdx, pane);
  }

  emit('pageChanged', { pageIndex: pageIdx, pane: isRight ? 'right' : 'left', totalPages: state.pageInfos.length });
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

  if (typeof window !== 'undefined' && typeof window.emitZoomChanged === 'function') {
    window.emitZoomChanged(viewport);
  }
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
