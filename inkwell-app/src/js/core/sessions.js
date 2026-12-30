/* ============================================================================
 * core/sessions.js — Multi-Document Tab & Separate-PDF Split-Pane Registry
 * Strictly depends only on core/state.js and core/history.js so
 * tools/lint_boundaries.js core-isolation rules remain satisfied.
 * ========================================================================== */

import { state, emit } from './state.js';
import * as history from './history.js';
import { resetTransientDocumentState } from './document/pages.js';

/** @type {any[]} */
const _tabs = [];
/** @type {string | null} */
let _activeTabId = null;
/** @type {string | null} */
let _leftPaneTabId = null;
/** @type {string | null} */
let _rightPaneTabId = null;
let _fallbackNonce = 1;

function nextFallbackId() {
  return `tab-${_fallbackNonce++}`;
}

export function normalizeSheetLayers(pageInfos, sheetLayersInput) {
  const out = {};
  if (sheetLayersInput && typeof sheetLayersInput === 'object' && !Array.isArray(sheetLayersInput)) {
    for (const [k, v] of Object.entries(sheetLayersInput)) {
      if (Array.isArray(v)) out[Number(k)] = v;
    }
    return out;
  }
  const n = Math.max(Array.isArray(pageInfos) ? pageInfos.length : 0, Array.isArray(sheetLayersInput) ? sheetLayersInput.length : 0);
  for (let i = 0; i < n; i++) {
    const arr = Array.isArray(sheetLayersInput) ? sheetLayersInput[i] : null;
    out[i] = Array.isArray(arr) && arr.length
      ? arr.map(l => ({ name: String(l?.name || 'Ink'), visible: l?.visible !== false, locked: !!l?.locked }))
      : [{ name: 'Ink', visible: true, locked: false }];
  }
  return out;
}

export function createTab(init = {}) {
  const id = init.id || nextFallbackId();
  const pageInfos = Array.isArray(init.pageInfos) ? init.pageInfos : [];
  const tab = {
    id,
    title: init.title || (init.path ? init.path.split(/[\\/]/).pop() : 'Untitled.pdf'),
    path: init.path || null,
    isDirty: !!init.isDirty,
    editSeq: Number(init.editSeq || 0),
    docGeneration: Number(init.docGeneration || 0),
    inkLocked: !!init.inkLocked,
    inkLockedReason: init.inkLockedReason || '',
    sidecarState: init.sidecarState || 'ok',
    externalChangePending: !!init.externalChangePending,
    pageInfos,
    strokes: Array.isArray(init.strokes) ? init.strokes : [],
    images: Array.isArray(init.images) ? init.images : [],
    textObjects: Array.isArray(init.textObjects) ? init.textObjects : [],
    outline: Array.isArray(init.outline) ? init.outline : [],
    bookmarks: Array.isArray(init.bookmarks) ? init.bookmarks : [],
    sheetLayers: normalizeSheetLayers(pageInfos, init.sheetLayers),
    activeLayerIndex: Number(init.activeLayerIndex || 0),
    pageLinks: init.pageLinks && typeof init.pageLinks === 'object' ? { ...init.pageLinks } : {},
    navHistory: Array.isArray(init.navHistory) ? init.navHistory.slice() : [],
    navIndex: typeof init.navIndex === 'number' ? init.navIndex : -1,
    historySnap: init.historySnap || { undo: [], redo: [] },
    leftSheet: Number(init.leftSheet || 0),
    rightSheet: Number(init.rightSheet || 0),
    zoom: Number(init.zoom || 1.0),
    panX: Number(init.panX || 0),
    panY: Number(init.panY || 0),
    rightZoom: Number(init.rightZoom || init.zoom || 1.0),
    rightPanX: Number(init.rightPanX || 0),
    rightPanY: Number(init.rightPanY || 0),
    journalSeqBase: Number(init.journalSeqBase || 0),
  };

  const existingIdx = _tabs.findIndex(t => t.id === id);
  if (existingIdx >= 0) {
    _tabs[existingIdx] = tab;
  } else {
    _tabs.push(tab);
  }
  return tab;
}

export function getTab(id) {
  if (!id) return null;
  return _tabs.find(t => t.id === id) || null;
}

export function getActiveTabId() {
  return _activeTabId;
}

export function getActiveTab() {
  return getTab(_activeTabId);
}

export function listTabs() {
  return _tabs.slice();
}

export function findTabByPath(pathStr) {
  if (!pathStr) return null;
  return _tabs.find(t => t.path === pathStr) || null;
}

export function getSplitPaneTabIds() {
  return { left: _leftPaneTabId, right: _rightPaneTabId };
}

/** @param {any} [viewport] */
export function syncActiveTabFromState(viewport = null) {
  const tab = getActiveTab();
  if (!tab) return null;
  tab.title = state.currentDocTitle || tab.title;
  tab.path = state.currentDocPath ?? null;
  tab.isDirty = !!state.isDirty;
  tab.editSeq = state.editSeq || 0;
  tab.docGeneration = state.docGeneration || 0;
  tab.inkLocked = !!state.inkLocked;
  tab.inkLockedReason = state.inkLockedReason || '';
  tab.externalChangePending = !!state.externalChangePending;
  tab.pageInfos = Array.isArray(state.pageInfos) ? state.pageInfos : [];
  tab.strokes = Array.isArray(state.strokes) ? state.strokes : [];
  tab._strokesBySheet = null;
  tab.images = Array.isArray(state.images) ? state.images : [];
  tab.textObjects = Array.isArray(state.textObjects) ? state.textObjects : [];
  tab.outline = Array.isArray(state.outline) ? state.outline : [];
  tab.bookmarks = Array.isArray(state.bookmarks) ? state.bookmarks : [];
  tab.sheetLayers = state.sheetLayers || {};
  tab.activeLayerIndex = state.activeLayerIndex || 0;
  tab.pageLinks = state.pageLinks || {};
  tab.navHistory = Array.isArray(state.navHistory) ? state.navHistory.slice() : [];
  tab.navIndex = typeof state.navIndex === 'number' ? state.navIndex : -1;
  tab.historySnap = history.snapshotHistory();
  if (viewport) {
    const separateRight = !!(viewport.splitMode && _rightPaneTabId && _rightPaneTabId !== (_leftPaneTabId || _activeTabId));
    if (separateRight && tab.id === _rightPaneTabId) {
      tab.rightSheet = state.rightSheet || 0;
      tab.rightZoom = viewport.rightZoom || viewport.zoom || 1.0;
      tab.rightPanX = viewport.rightPanX || 0;
      tab.rightPanY = viewport.rightPanY || 0;
    } else {
      tab.leftSheet = state.leftSheet || 0;
      tab.rightSheet = state.rightSheet || 0;
      tab.zoom = viewport.zoom || 1.0;
      tab.panX = viewport.panX || 0;
      tab.panY = viewport.panY || 0;
      if (!separateRight) {
        tab.rightZoom = viewport.rightZoom || viewport.zoom || 1.0;
        tab.rightPanX = viewport.rightPanX || 0;
        tab.rightPanY = viewport.rightPanY || 0;
      }
    }
  } else {
    tab.leftSheet = state.leftSheet || 0;
    tab.rightSheet = state.rightSheet || 0;
  }
  return tab;
}

/** @param {any} tab @param {any} [viewport] */
export function applyTabToState(tab, viewport = null) {
  if (!tab) return;
  _activeTabId = tab.id;
  state.activeSessionId = tab.id;
  state.currentDocTitle = tab.title;
  state.currentDocPath = tab.path;
  state.isWelcomeMode = false;
  state.isDirty = !!tab.isDirty;
  state.editSeq = tab.editSeq || 0;
  state.docGeneration = (state.docGeneration || 0) + 1;
  tab.docGeneration = state.docGeneration;
  state.inkLocked = !!tab.inkLocked;
  state.inkLockedReason = tab.inkLockedReason || '';
  state.externalChangePending = !!tab.externalChangePending;
  state.pageInfos = tab.pageInfos || [];
  state.strokes = tab.strokes || [];
  state.images = tab.images || [];
  state.textObjects = tab.textObjects || [];
  state.outline = tab.outline || [];
  state.bookmarks = tab.bookmarks || [];
  state.sheetLayers = tab.sheetLayers || {};
  state.activeLayerIndex = tab.activeLayerIndex || 0;
  state.pageLinks = tab.pageLinks || {};
  state._strokesBySheet = null;
  state._strokesById = null;
  resetTransientDocumentState();
  state.navHistory = Array.isArray(tab.navHistory) ? tab.navHistory.slice() : [];
  state.navIndex = typeof tab.navIndex === 'number' ? tab.navIndex : (state.navHistory.length ? state.navHistory.length - 1 : -1);
  state.leftSheet = tab.leftSheet || 0;
  state.rightSheet = tab.rightSheet || 0;
  history.restoreHistory(tab.historySnap);

  if (viewport) {
    const leftTab = _leftPaneTabId ? getTab(_leftPaneTabId) : null;
    const rightTab = _rightPaneTabId ? getTab(_rightPaneTabId) : null;
    const splitSeparate = !!(viewport.splitMode && rightTab && (!leftTab || rightTab.id !== leftTab.id) && (_leftPaneTabId || _tabs.length > 1));
    if (splitSeparate) {
      const resolvedLeft = leftTab || (tab.id !== rightTab.id ? tab : _tabs.find(t => t.id !== rightTab.id) || tab);
      viewport.updateDocumentLayout(resolvedLeft.pageInfos || []);
      if (typeof viewport.setRightDocumentLayout === 'function') {
        viewport.setRightDocumentLayout(rightTab.pageInfos || []);
      }
    } else {
      if (typeof viewport.clearRightDocumentLayout === 'function') {
        viewport.clearRightDocumentLayout();
      }
      viewport.updateDocumentLayout(state.pageInfos);
      viewport.zoom = tab.zoom || 1.0;
      viewport.panX = tab.panX || 0;
      viewport.panY = tab.panY || 0;
      viewport.rightZoom = tab.rightZoom || tab.zoom || 1.0;
      viewport.rightPanX = tab.rightPanX || 0;
      viewport.rightPanY = tab.rightPanY || 0;
    }
  }
  emit('tabsChanged', { activeTabId: _activeTabId, tabs: listTabs() });
}

/** @param {any} [init] @param {any} [viewport] */
export function registerAndActivateTab(init = {}, viewport = null, { syncPrevious = true } = {}) {
  if (syncPrevious && _activeTabId) {
    syncActiveTabFromState(viewport);
  }
  const tab = createTab(init);
  _activeTabId = tab.id;
  state.activeSessionId = tab.id;
  if (_leftPaneTabId && !getTab(_leftPaneTabId)) _leftPaneTabId = null;
  if (_rightPaneTabId && !getTab(_rightPaneTabId)) _rightPaneTabId = null;
  emit('tabsChanged', { activeTabId: _activeTabId, tabs: listTabs() });
  return tab;
}

/** @param {string} id @param {any} [viewport] */
export function activateTab(id, viewport = null) {
  const target = getTab(id);
  if (!target) return null;
  if (_activeTabId && _activeTabId !== id) {
    syncActiveTabFromState(viewport);
  }
  applyTabToState(target, viewport);
  return target;
}

/** @param {string} pane @param {string | null} tabId @param {any} [viewport] */
export function setSplitPaneTab(pane, tabId, viewport = null) {
  const validId = tabId && getTab(tabId) ? tabId : null;
  if (pane === 'right') {
    _rightPaneTabId = validId;
  } else if (pane === 'left') {
    _leftPaneTabId = validId;
  }
  if (viewport) {
    const leftTab = getTabForPane('left');
    const rightTab = getTabForPane('right');
    if (viewport.splitMode && rightTab && leftTab && rightTab.id !== leftTab.id) {
      viewport.updateDocumentLayout(leftTab.pageInfos || []);
      if (typeof viewport.setRightDocumentLayout === 'function') {
        viewport.setRightDocumentLayout(rightTab.pageInfos || []);
      }
    } else {
      if (typeof viewport.clearRightDocumentLayout === 'function') {
        viewport.clearRightDocumentLayout();
      }
      viewport.updateDocumentLayout(state.pageInfos || []);
    }
  }
  emit('tabsChanged', { activeTabId: _activeTabId, leftPaneTabId: _leftPaneTabId, rightPaneTabId: _rightPaneTabId, tabs: listTabs() });
}

export function getTabForPane(pane = 'left') {
  if (pane === 'right' && _rightPaneTabId) {
    const t = getTab(_rightPaneTabId);
    if (t) return t;
  }
  if (pane === 'left' && _leftPaneTabId) {
    const t = getTab(_leftPaneTabId);
    if (t) return t;
  }
  return getActiveTab();
}

/**
 * Swap the left and right split-pane assignments (both separate-PDF tabs and
 * same-document views) while keeping viewport layouts synchronized.
 * @param {any} [viewport]
 */
export function swapSplitPanes(viewport = null) {
  const leftTab = getTabForPane('left');
  const rightTab = getTabForPane('right');
  const isSeparate = !!(leftTab && rightTab && leftTab.id !== rightTab.id);

  if (isSeparate) {
    _leftPaneTabId = rightTab.id;
    _rightPaneTabId = leftTab.id;
    if (viewport) {
      viewport.updateDocumentLayout(rightTab.pageInfos || []);
      if (typeof viewport.setRightDocumentLayout === 'function') {
        viewport.setRightDocumentLayout(leftTab.pageInfos || []);
      }
    }
  }

  emit('tabsChanged', {
    activeTabId: _activeTabId,
    leftPaneTabId: _leftPaneTabId,
    rightPaneTabId: _rightPaneTabId,
    tabs: listTabs(),
  });
  return { swapped: true, separate: isSeparate };
}

/** @param {string} id @param {any} [viewport] */
export function closeTab(id, viewport = null) {
  const idx = _tabs.findIndex(t => t.id === id);
  if (idx < 0) return { closed: false, nextTab: getActiveTab() };
  _tabs.splice(idx, 1);
  if (_leftPaneTabId === id) _leftPaneTabId = null;
  if (_rightPaneTabId === id) _rightPaneTabId = null;
  /** @type {any} */
  let nextTab = null;
  if (_activeTabId === id) {
    nextTab = _tabs[idx] || _tabs[idx - 1] || null;
    _activeTabId = nextTab ? nextTab.id : null;
    if (nextTab) {
      applyTabToState(nextTab, viewport);
    } else {
      state.activeSessionId = 'primary';
      if (viewport && typeof viewport.clearRightDocumentLayout === 'function') {
        viewport.clearRightDocumentLayout();
      }
      emit('tabsChanged', { activeTabId: null, tabs: [] });
    }
  } else {
    nextTab = getActiveTab();
    if (viewport && typeof viewport.clearRightDocumentLayout === 'function') {
      const rightTab = getTabForPane('right');
      if (!viewport.splitMode || !rightTab || rightTab.id === _activeTabId) {
        viewport.clearRightDocumentLayout();
        viewport.updateDocumentLayout(state.pageInfos || []);
      }
    }
    emit('tabsChanged', { activeTabId: _activeTabId, tabs: listTabs() });
  }
  return { closed: true, nextTab };
}

export function resetSessions() {
  _tabs.length = 0;
  _activeTabId = null;
  _leftPaneTabId = null;
  _rightPaneTabId = null;
  _fallbackNonce = 1;
  state.activeSessionId = 'primary';
}

/**
 * Recompute viewport page layouts for whichever pane displays the active
 * document. In separate-PDF split view when the active tab is pinned to the
 * right pane, updates `rightPageLayouts` without clobbering the left pane.
 * @param {any} viewport
 * @param {any[]} [pageInfos]
 */
export function updateActiveDocumentLayout(viewport, pageInfos = state.pageInfos) {
  if (!viewport || !Array.isArray(pageInfos)) return;
  const activeId = getActiveTabId();
  const rightTab = viewport.splitMode ? getTabForPane('right') : null;
  const leftTab = viewport.splitMode ? getTabForPane('left') : null;
  const activeInSeparateRight = !!(
    rightTab
    && rightTab.id === activeId
    && Array.isArray(viewport.rightPageLayouts)
    && (!leftTab || leftTab.id !== rightTab.id)
  );
  if (activeInSeparateRight && typeof viewport.setRightDocumentLayout === 'function') {
    viewport.setRightDocumentLayout(pageInfos);
  } else if (typeof viewport.updateDocumentLayout === 'function') {
    viewport.updateDocumentLayout(pageInfos);
  }
}
