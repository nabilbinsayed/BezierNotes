/* ============================================================================
 * ui/toolbar.js — Complete Toolbar & UI Controls Binding for Inkwell
 * Binds floating dock, tool switches, color pickers, width sliders, modals & zoom.
 * ========================================================================== */

import { setActiveStock, stockForKey, stockForTab } from './cardstock.js';
import { state, $, $input, $select, $canvas, escapeHtml, emit, on } from '../core/state.js';
import * as ipc from '../core/ipc.js';
import * as toolManager from '../tools/tool-manager.js';
import * as commandsModule from '../core/commands.js';
import * as history from '../core/history.js';
import * as sessions from '../core/sessions.js';
import { cancelShortcutRecording } from './shortcuts-editor.js';
import { SHAPE_LABELS } from '../core/shapes-model.js';

let _tabHandlers = { onSwitch: null, onClose: null, onPinRight: null };
export function setTabHandlers(handlers = {}) {
  _tabHandlers = { ..._tabHandlers, ...handlers };
}

let _viewport = null;

export function setViewport(vp) {
  _viewport = vp;
}

export const DOCK_POSITIONS = /** @type {const} */ (['bottom', 'top', 'left', 'right']);
const DOCK_POS_STORAGE_KEY = 'inkwell.dockPosition';
const DOCK_FREE_STORAGE_KEY = 'inkwell.dockFreePos';
const DOCK_SNAP_EDGE_PX = 56;
const DOCK_SNAP_CENTER_PX = 18;
const DOCK_STAGE_MARGIN_PX = 8;

/** @typedef {'bottom' | 'top' | 'left' | 'right'} DockEdge */
/** @typedef {DockEdge | 'free'} DockPosition */

/**
 * Given a pointer coordinate and the stage bounding box, return the nearest
 * edge ('bottom' | 'top' | 'left' | 'right') using normalized distances so
 * wide and tall viewports feel balanced.
 * @param {number} clientX
 * @param {number} clientY
 * @param {{ left: number, top: number, width: number, height: number }} stageRect
 * @returns {DockEdge}
 */
export function pickDockEdgeFromPoint(clientX, clientY, stageRect) {
  if (!stageRect || !(stageRect.width > 0) || !(stageRect.height > 0)) return 'bottom';
  const nx = Math.max(0, Math.min(1, (clientX - stageRect.left) / stageRect.width));
  const ny = Math.max(0, Math.min(1, (clientY - stageRect.top) / stageRect.height));
  const dists = [
    { edge: /** @type {DockEdge} */ ('bottom'), d: 1 - ny },
    { edge: /** @type {DockEdge} */ ('top'), d: ny },
    { edge: /** @type {DockEdge} */ ('left'), d: nx },
    { edge: /** @type {DockEdge} */ ('right'), d: 1 - nx },
  ];
  dists.sort((a, b) => a.d - b.d);
  return dists[0].edge;
}

/**
 * Resolve a free-drag drop point against magnetic edge snap zones and subtle
 * horizontal/vertical center lines. Returns an edge snap target when close to
 * one of the 4 ideal edges, or `{ mode: 'free', nx, ny }` otherwise.
 * @param {number} clientX
 * @param {number} clientY
 * @param {{ left: number, top: number, width: number, height: number }} stageRect
 * @param {{ edgePx?: number, centerPx?: number }} [opts]
 * @returns {{ mode: 'edge', edge: DockEdge } | { mode: 'free', nx: number, ny: number }}
 */
export function resolveDockDrop(clientX, clientY, stageRect, opts = {}) {
  if (!stageRect || !(stageRect.width > 0) || !(stageRect.height > 0)) {
    return { mode: 'edge', edge: 'bottom' };
  }
  const edgePx = opts.edgePx ?? DOCK_SNAP_EDGE_PX;
  const centerPx = opts.centerPx ?? DOCK_SNAP_CENTER_PX;
  const rx = Math.max(0, Math.min(stageRect.width, clientX - stageRect.left));
  const ry = Math.max(0, Math.min(stageRect.height, clientY - stageRect.top));

  const edgeCandidates = /** @type {Array<{ edge: DockEdge, d: number }>} */ ([
    { edge: 'bottom', d: stageRect.height - ry },
    { edge: 'top', d: ry },
    { edge: 'left', d: rx },
    { edge: 'right', d: stageRect.width - rx },
  ]).filter(c => c.d <= edgePx);
  if (edgeCandidates.length > 0) {
    edgeCandidates.sort((a, b) => a.d - b.d);
    return { mode: 'edge', edge: edgeCandidates[0].edge };
  }

  let nx = rx / stageRect.width;
  let ny = ry / stageRect.height;
  if (Math.abs(rx - stageRect.width / 2) <= centerPx) nx = 0.5;
  if (Math.abs(ry - stageRect.height / 2) <= centerPx) ny = 0.5;
  return { mode: 'free', nx, ny };
}

/**
 * Clamp a free-floating dock's top-left pixel position inside the stage bounds.
 * @param {number} left
 * @param {number} top
 * @param {number} dockW
 * @param {number} dockH
 * @param {number} stageW
 * @param {number} stageH
 * @param {number} [margin]
 * @returns {{ left: number, top: number }}
 */
export function clampDockCoords(left, top, dockW, dockH, stageW, stageH, margin = DOCK_STAGE_MARGIN_PX) {
  const maxLeft = Math.max(margin, stageW - dockW - margin);
  const maxTop = Math.max(margin, stageH - dockH - margin);
  return {
    left: Math.round(Math.max(margin, Math.min(maxLeft, left))),
    top: Math.round(Math.max(margin, Math.min(maxTop, top))),
  };
}

/** @returns {{ nx: number, ny: number } | null} */
export function getDockFreePosition() {
  try {
    const raw = localStorage.getItem(DOCK_FREE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.nx === 'number' && Number.isFinite(parsed.nx) &&
      typeof parsed.ny === 'number' && Number.isFinite(parsed.ny)
    ) {
      return {
        nx: Math.max(0, Math.min(1, parsed.nx)),
        ny: Math.max(0, Math.min(1, parsed.ny)),
      };
    }
  } catch (_) {}
  return null;
}

/** @returns {DockPosition} */
export function getDockPosition() {
  try {
    const saved = localStorage.getItem(DOCK_POS_STORAGE_KEY);
    if (saved === 'free' && getDockFreePosition()) return 'free';
    if (saved && DOCK_POSITIONS.includes(/** @type {any} */ (saved))) {
      return /** @type {DockEdge} */ (saved);
    }
  } catch (_) {}
  return 'bottom';
}

function clearDockInlineCoords(dock) {
  if (!dock || !dock.style) return;
  dock.style.left = '';
  dock.style.top = '';
  dock.style.right = '';
  dock.style.bottom = '';
  dock.style.transform = '';
}

function clearPopoverInlineCoords() {
  const pop = $('propPopover');
  if (!pop || !pop.style) return;
  pop.style.left = '';
  pop.style.top = '';
  pop.style.right = '';
  pop.style.bottom = '';
  pop.style.transform = '';
}

function applyFreeDockCoords(nx, ny) {
  if (typeof document === 'undefined') return;
  const dock = $('floatingDock');
  const stageEl = $('stage');
  if (!dock || !dock.style || !stageEl || typeof stageEl.getBoundingClientRect !== 'function') return;
  const stageRect = stageEl.getBoundingClientRect();
  if (!(stageRect.width > 0) || !(stageRect.height > 0)) return;
  const dockW = dock.offsetWidth || 460;
  const dockH = dock.offsetHeight || 54;
  const clamped = clampDockCoords(
    nx * stageRect.width - dockW / 2,
    ny * stageRect.height - dockH / 2,
    dockW,
    dockH,
    stageRect.width,
    stageRect.height,
  );
  dock.style.left = `${clamped.left}px`;
  dock.style.top = `${clamped.top}px`;
  dock.style.right = 'auto';
  dock.style.bottom = 'auto';
  dock.style.transform = 'none';
  positionPopoverForFreeDock();
}

function positionPopoverForFreeDock() {
  if (typeof document === 'undefined' || getDockPosition() !== 'free') {
    clearPopoverInlineCoords();
    return;
  }
  const pop = $('propPopover');
  const dock = $('floatingDock');
  const stageEl = $('stage');
  if (!pop || !pop.style || pop.classList.contains('hidden') || !dock || !stageEl) return;
  if (typeof stageEl.getBoundingClientRect !== 'function' || typeof dock.getBoundingClientRect !== 'function') return;
  const stageRect = stageEl.getBoundingClientRect();
  const dockRect = dock.getBoundingClientRect();
  if (!(stageRect.width > 0) || !(stageRect.height > 0)) return;
  const popW = pop.offsetWidth || 312;
  const popH = pop.offsetHeight || 260;
  const dockCenterX = dockRect.left - stageRect.left + dockRect.width / 2;
  const dockTop = dockRect.top - stageRect.top;
  const dockBottom = dockRect.bottom - stageRect.top;
  const left = Math.max(12, Math.min(stageRect.width - popW - 12, dockCenterX - popW / 2));
  const spaceAbove = dockTop - 16;
  const spaceBelow = stageRect.height - dockBottom - 16;
  let top = spaceAbove >= popH || spaceAbove >= spaceBelow
    ? dockTop - popH - 12
    : dockBottom + 12;
  top = Math.max(12, Math.min(stageRect.height - popH - 12, top));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  pop.style.right = 'auto';
  pop.style.bottom = 'auto';
  pop.style.transform = 'none';
}

/**
 * Apply and persist the floating annotation dock edge position.
 * @param {string} pos
 * @param {{ persist?: boolean, announce?: boolean }} [opts]
 * @returns {DockEdge}
 */
export function setDockPosition(pos, { persist = true, announce = false } = {}) {
  const normalized = DOCK_POSITIONS.includes(/** @type {any} */ (pos))
    ? /** @type {DockEdge} */ (pos)
    : 'bottom';
  if (typeof document !== 'undefined') {
    if (document.body) document.body.dataset.dockPosition = normalized;
    const dock = $('floatingDock');
    if (dock) {
      dock.dataset.dockPosition = normalized;
      clearDockInlineCoords(dock);
    }
    clearPopoverInlineCoords();
  }
  if (persist) {
    try {
      localStorage.setItem(DOCK_POS_STORAGE_KEY, normalized);
      localStorage.removeItem(DOCK_FREE_STORAGE_KEY);
    } catch (_) {}
  }
  emit('dockPositionChanged', { position: normalized });
  if (announce) {
    const label = normalized.charAt(0).toUpperCase() + normalized.slice(1);
    emit('toast', { message: `Toolbar docked to ${label}`, type: 'info' });
  }
  return normalized;
}

/**
 * Place and persist the floating annotation dock at a free normalized stage coordinate.
 * @param {number} nx
 * @param {number} ny
 * @param {{ persist?: boolean, announce?: boolean }} [opts]
 * @returns {{ nx: number, ny: number }}
 */
export function setDockFreePosition(nx, ny, { persist = true, announce = false } = {}) {
  const clamped = {
    nx: Math.max(0, Math.min(1, Number.isFinite(nx) ? nx : 0.5)),
    ny: Math.max(0, Math.min(1, Number.isFinite(ny) ? ny : 0.85)),
  };
  if (persist) {
    try {
      localStorage.setItem(DOCK_POS_STORAGE_KEY, 'free');
      localStorage.setItem(DOCK_FREE_STORAGE_KEY, JSON.stringify(clamped));
    } catch (_) {}
  }
  if (typeof document !== 'undefined') {
    if (document.body) document.body.dataset.dockPosition = 'free';
    const dock = $('floatingDock');
    if (dock) dock.dataset.dockPosition = 'free';
    applyFreeDockCoords(clamped.nx, clamped.ny);
  }
  emit('dockPositionChanged', { position: 'free', ...clamped });
  if (announce) {
    emit('toast', { message: 'Toolbar set to floating — double-click grip to snap', type: 'info' });
  }
  return clamped;
}

export function cycleDockPosition() {
  const order = /** @type {const} */ (['bottom', 'left', 'top', 'right']);
  const cur = getDockPosition();
  const idx = order.indexOf(/** @type {any} */ (cur));
  const next = idx >= 0 ? order[(idx + 1) % order.length] : 'bottom';
  return setDockPosition(next, { persist: true, announce: true });
}

function bindDockPositioning() {
  const initialPos = getDockPosition();
  if (initialPos === 'free') {
    const coords = getDockFreePosition();
    if (coords) setDockFreePosition(coords.nx, coords.ny, { persist: false, announce: false });
    else setDockPosition('bottom', { persist: false, announce: false });
  } else {
    setDockPosition(initialPos, { persist: false, announce: false });
  }

  const handle = $('btnDockDragHandle');
  const dock = $('floatingDock');
  const preview = $('dockSnapPreview');
  if (!handle || !dock) return;

  window.addEventListener('resize', () => {
    if (getDockPosition() === 'free') {
      const coords = getDockFreePosition();
      if (coords) applyFreeDockCoords(coords.nx, coords.ny);
    }
  });
  on('toolSelected', () => {
    if (getDockPosition() === 'free') requestAnimationFrame(positionPopoverForFreeDock);
  });

  handle.addEventListener('dblclick', e => {
    e.preventDefault();
    e.stopPropagation();
    cycleDockPosition();
  });

  handle.addEventListener('keydown', e => {
    const map = {
      ArrowUp: 'top',
      ArrowDown: 'bottom',
      ArrowLeft: 'left',
      ArrowRight: 'right',
    };
    if (map[e.key]) {
      e.preventDefault();
      e.stopPropagation();
      setDockPosition(map[e.key], { persist: true, announce: true });
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      cycleDockPosition();
    }
  });

  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const prevPos = getDockPosition();
    const prevFree = getDockFreePosition();
    const stageEl = $('stage');
    const initDockRect = dock.getBoundingClientRect();
    let grabOffsetX = startX - initDockRect.left;
    let grabOffsetY = startY - initDockRect.top;
    let dragging = false;
    /** @type {{ mode: 'edge', edge: DockEdge } | { mode: 'free', nx: number, ny: number }} */
    let dropTarget = prevPos === 'free' && prevFree
      ? { mode: 'free', nx: prevFree.nx, ny: prevFree.ny }
      : { mode: 'edge', edge: /** @type {DockEdge} */ (prevPos === 'free' ? 'bottom' : prevPos) };

    try { handle.setPointerCapture(e.pointerId); } catch (_) {}

    const hidePreview = () => {
      if (preview) preview.classList.add('hidden');
    };
    const showEdgePreview = edge => {
      if (!preview) return;
      preview.classList.remove('hidden', 'snap-bottom', 'snap-top', 'snap-left', 'snap-right');
      preview.classList.add(`snap-${edge}`);
    };

    const onMove = ev => {
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 8) return;
      const stageRect = stageEl
        ? stageEl.getBoundingClientRect()
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      if (!dragging) {
        dragging = true;
        dock.classList.add('dock-dragging');
        if (prevPos === 'left' || prevPos === 'right') {
          // Switching from vertical to horizontal pill: anchor grab near the left handle.
          grabOffsetX = 18;
          grabOffsetY = 27;
        } else {
          grabOffsetX = Math.max(8, Math.min((initDockRect.width || 460) - 8, grabOffsetX));
          grabOffsetY = Math.max(8, Math.min((initDockRect.height || 54) - 8, grabOffsetY));
        }
        clearPopoverInlineCoords();
      }
      const dockW = dock.offsetWidth || 460;
      const dockH = dock.offsetHeight || 54;
      const desiredLeft = ev.clientX - stageRect.left - grabOffsetX;
      const desiredTop = ev.clientY - stageRect.top - grabOffsetY;
      const clamped = clampDockCoords(desiredLeft, desiredTop, dockW, dockH, stageRect.width, stageRect.height);

      dropTarget = resolveDockDrop(ev.clientX, ev.clientY, stageRect);
      if (dropTarget.mode === 'edge') {
        showEdgePreview(dropTarget.edge);
        dock.style.left = `${clamped.left}px`;
        dock.style.top = `${clamped.top}px`;
      } else {
        hidePreview();
        // Snap gently toward horizontal/vertical stage center when close.
        const snappedLeft = dropTarget.nx === 0.5 ? stageRect.width / 2 - dockW / 2 : clamped.left;
        const snappedTop = dropTarget.ny === 0.5 ? stageRect.height / 2 - dockH / 2 : clamped.top;
        const finalPos = clampDockCoords(snappedLeft, snappedTop, dockW, dockH, stageRect.width, stageRect.height);
        dock.style.left = `${finalPos.left}px`;
        dock.style.top = `${finalPos.top}px`;
        dropTarget = {
          mode: 'free',
          nx: (finalPos.left + dockW / 2) / stageRect.width,
          ny: (finalPos.top + dockH / 2) / stageRect.height,
        };
      }
      dock.style.right = 'auto';
      dock.style.bottom = 'auto';
      dock.style.transform = 'none';
    };

    const cleanup = commit => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      dock.classList.remove('dock-dragging');
      hidePreview();
      try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
      if (!dragging) return;
      if (!commit) {
        if (prevPos === 'free' && prevFree) setDockFreePosition(prevFree.nx, prevFree.ny, { persist: false, announce: false });
        else setDockPosition(prevPos === 'free' ? 'bottom' : prevPos, { persist: false, announce: false });
        return;
      }
      if (dropTarget.mode === 'edge') {
        setDockPosition(dropTarget.edge, { persist: true, announce: dropTarget.edge !== prevPos });
      } else {
        setDockFreePosition(dropTarget.nx, dropTarget.ny, { persist: true, announce: prevPos !== 'free' });
      }
    };

    const onUp = () => cleanup(true);
    const onCancel = () => cleanup(false);

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  });
}

export function initToolbar(viewport) {
  if (viewport) _viewport = viewport;
  bindDockPositioning();
  bindDockButtons();
  bindPropertyControls();
  bindUndoRedoButtons();
  bindZoomControls();
  bindModals();
  updateToolbarUI();
  updateUndoRedoUI();
  syncLayoutModeUI();
  renderCustomColorSwatches();
  on('toolPropertyChanged', () => syncColorUI());
  on('layoutModeChanged', () => syncLayoutModeUI());
  $('btnHeaderLayout') && $('btnHeaderLayout').addEventListener('click', () => {
    commandsModule.commands.execute('view.cycleLayout');
  });
}

export function updateToolbarUI() {
  const activeTool = state.activeTool || 'pan';

  // Update floating dock button states
  const toolButtonMap = {
    pen: $('btnDockPen'),
    highlighter: $('btnDockHighlighter'),
    eraser: $('btnDockEraser'),
    lasso: $('btnDockLasso'),
    pan: $('btnDockPan'),
    laser: $('btnDockLaser'),
    rect: $('btnDockShapes'),
    ellipse: $('btnDockShapes'),
    ruler: $('btnDockShapes'),
    line: $('btnDockShapes'),
    text: $('btnDockText'),
    textSelect: $('btnDockPan'),
    textselect: $('btnDockPan'),
  };

  document.querySelectorAll('.dock-btn').forEach(btn => {
    if (btn.id !== 'btnDockAddPreset') {
      btn.classList.remove('active');
    }
  });

  const dockToolButtons = new Set(Object.values(toolButtonMap).filter(Boolean));
  const activeBtn = toolButtonMap[activeTool] || null;
  dockToolButtons.forEach(btn => {
    const isActive = btn === activeBtn;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });

  const eraserBtn = $('btnDockEraser');
  if (eraserBtn) {
    const partial = state.eraserMode === 'partial';
    eraserBtn.title = partial
      ? 'Eraser — Partial split (click to switch to whole stroke)'
      : 'Eraser — Whole stroke (click to switch to partial split)';
    eraserBtn.setAttribute('aria-label', eraserBtn.title);
    eraserBtn.setAttribute('data-eraser-mode', state.eraserMode);
    eraserBtn.classList.toggle('eraser-partial', partial);
  }

  // Update legacy buttons if present
  const legacyMap = {
    pen: $('btnPen'),
    highlighter: $('btnHighlighter'),
    eraser: $('btnEraser'),
    lasso: $('btnLasso'),
    pan: $('btnPan'),
    laser: $('btnLaser'),
    rect: $('btnRect'),
    ellipse: $('btnEllipse'),
    ruler: $('btnRuler'),
    line: $('btnRuler'),
  };
  Object.entries(legacyMap).forEach(([tool, btn]) => {
    if (btn) btn.classList.toggle('active', tool === activeTool);
  });

  const curShape = state.shapeKind || (activeTool === 'ellipse' ? 'ellipse' : (activeTool === 'line' || activeTool === 'ruler') ? 'line' : 'rect');
  document.querySelectorAll('.btn-shape-select').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-shape') === curShape);
  });

  const shapesBtn = $('btnDockShapes');
  if (shapesBtn) {
    const iconSvg = shapesBtn.querySelector('.dock-icon');
    const shortcutSpan = shapesBtn.querySelector('.dock-shortcut');
    const label = SHAPE_LABELS[curShape] || 'Rectangle';
    const matchingSvg = document.querySelector(`.btn-shape-select[data-shape="${curShape}"] svg`);
    if (iconSvg && matchingSvg) {
      iconSvg.innerHTML = matchingSvg.innerHTML;
    }
    const sc = curShape === 'rect' ? 'R' : curShape === 'ellipse' ? 'O' : curShape === 'line' ? 'L' : '';
    const shapeTitle = sc ? `Shape: ${label} (${sc})` : `Shape: ${label}`;
    shapesBtn.title = shapeTitle;
    shapesBtn.setAttribute('aria-label', shapeTitle);
    if (shortcutSpan) shortcutSpan.textContent = sc;
  }

  syncColorUI();
  updateSaveStatusUI(state.isSaving ? 'saving' : (state.isDirty ? 'dirty' : 'saved'));
}

const QUICK_COLOR_PRESETS = {
  pen: ['#141724', '#ffffff', '#2563eb', '#dc2626'],
  highlighter: ['#fde047', '#86efac', '#93c5fd', '#f9a8d4'],
};

export function syncQuickColorPresets() {
  const wrap = $('quickColorPresets');
  if (!wrap) return;
  const palette = state.activeTool === 'highlighter'
    ? QUICK_COLOR_PRESETS.highlighter
    : QUICK_COLOR_PRESETS.pen;
  const activeHex = rgbToHex(state.color || [0.08, 0.09, 0.14]).toLowerCase();
  wrap.querySelectorAll('.quick-color-chip').forEach((node, idx) => {
    const btn = /** @type {HTMLElement} */ (node);
    const hex = palette[idx % palette.length];
    btn.setAttribute('data-color', hex);
    const label = state.activeTool === 'highlighter' ? `Highlighter ${hex}` : `Ink ${hex}`;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.classList.toggle('is-white-swatch', hex.toLowerCase() === '#ffffff');
    const dot = /** @type {HTMLElement | null} */ (btn.querySelector('.quick-color-dot'));
    if (dot) dot.style.background = hex;
    btn.classList.toggle('active', hex.toLowerCase() === activeHex);
  });
}

export function syncDocumentChrome() {
  const hasDoc = !state.isWelcomeMode && !!(state.pageInfos && state.pageInfos.length);
  const hasAnyOpenDoc = sessions.listTabs().length > 0 || !!(state.pageInfos && state.pageInfos.length);
  document.body.classList.toggle('welcome-mode', !hasDoc);
  const homeBtn = $('btnHeaderHome');
  if (homeBtn) {
    const onHome = !hasDoc;
    homeBtn.classList.toggle('active', onHome);
    homeBtn.setAttribute('aria-pressed', onHome ? 'true' : 'false');
    homeBtn.title = (onHome && hasAnyOpenDoc)
      ? 'Return to open document (Alt+H / Esc)'
      : 'Home / Library & PDF Tools (Alt+H)';
  }
  const backBtn = $('btnWelcomeBackToDoc');
  if (backBtn) {
    backBtn.classList.toggle('hidden', !(!hasDoc && hasAnyOpenDoc));
  }
  const rawName = state.currentDocTitle
    || (state.currentDocPath ? state.currentDocPath.split(/[\\/]/).pop() : null)
    || 'Untitled.pdf';
  const dirtyMark = (hasDoc && state.isDirty) ? '* ' : '';
  const windowTitle = hasDoc ? `${dirtyMark}${rawName} — BezierNotes` : 'BezierNotes — PDF Annotator';
  ipc.setWindowTitle(windowTitle);

  const tabList = $('tabList');
  if (tabList) {
    if (!tabList.getAttribute('role')) tabList.setAttribute('role', 'tablist');
    if (!tabList.getAttribute('aria-label')) tabList.setAttribute('aria-label', 'Open documents');
    const tabs = sessions.listTabs();
    const activeTabId = sessions.getActiveTabId();
    const splitTabs = sessions.getSplitPaneTabIds();
    const multiTab = tabs.length > 1;
    if (!hasDoc && tabs.length === 0) {
      tabList.textContent = '';
      setActiveStock('none');
    } else if (tabs.length === 0) {
      const fullTitle = String(state.currentDocPath || rawName);
      const stock = stockForKey(fullTitle);
      setActiveStock(stock);
      tabList.textContent = '';
      const pill = document.createElement('div');
      pill.className = 'active-doc-pill doc-tab active';
      pill.setAttribute('role', 'tab');
      pill.setAttribute('tabindex', '0');
      pill.setAttribute('aria-selected', 'true');
      pill.title = fullTitle;
      pill.dataset.stock = stock;

      const stockDot = document.createElement('span');
      stockDot.className = 'tab-stock';
      stockDot.setAttribute('aria-hidden', 'true');

      const titleSpan = document.createElement('span');
      titleSpan.className = 'active-doc-pill-title';
      titleSpan.textContent = dirtyMark + rawName;

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.id = 'btnActiveTabClose';
      closeBtn.className = 'active-doc-pill-close doc-tab-close';
      closeBtn.title = 'Close Document (Ctrl+W)';
      closeBtn.setAttribute('aria-label', 'Close document');
      closeBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
      closeBtn.addEventListener('click', e => {
        e.stopPropagation();
        commandsModule.commands.execute('file.close');
      });

      pill.appendChild(stockDot);
      pill.appendChild(titleSpan);
      pill.appendChild(closeBtn);
      tabList.appendChild(pill);
    } else {
      if (!hasDoc) setActiveStock('none');
      tabList.textContent = '';
      const frag = document.createDocumentFragment();
      for (const t of tabs) {
        const isActive = t.id === activeTabId;
        const stock = stockForTab(t, tabs);
        if (isActive && hasDoc) setActiveStock(stock);
        const tDirty = isActive ? !!state.isDirty : !!t.isDirty;
        const tMark = tDirty ? '* ' : '';
        const tName = t.title || (t.path ? t.path.split(/[\\/]/).pop() : 'Untitled.pdf');
        const tFull = String(t.path || tName);
        const isPinnedRight = !!(_viewport && _viewport.splitMode && splitTabs.right === t.id);

        const tabEl = document.createElement('div');
        tabEl.className = isActive ? 'active-doc-pill doc-tab active' : 'doc-tab';
        tabEl.setAttribute('role', 'tab');
        tabEl.setAttribute('tabindex', '0');
        tabEl.setAttribute('aria-selected', isActive ? 'true' : 'false');
        tabEl.dataset.tabId = String(t.id);
        tabEl.title = tFull;
        tabEl.dataset.stock = stock;

        const stockDot = document.createElement('span');
        stockDot.className = 'tab-stock';
        stockDot.setAttribute('aria-hidden', 'true');

        const titleSpan = document.createElement('span');
        titleSpan.className = isActive ? 'active-doc-pill-title' : 'doc-tab-title';
        titleSpan.textContent = tMark + tName;

        tabEl.appendChild(stockDot);
        tabEl.appendChild(titleSpan);

        if (multiTab) {
          const splitBtn = document.createElement('button');
          splitBtn.type = 'button';
          splitBtn.className = isPinnedRight ? 'doc-tab-split pinned' : 'doc-tab-split';
          splitBtn.dataset.splitTab = String(t.id);
          splitBtn.title = isPinnedRight ? 'Unpin from Right Split Pane' : 'Open Side-by-Side in Right Split Pane';
          splitBtn.setAttribute('aria-label', 'Split right pane');
          splitBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 3v18"/></svg>';
          tabEl.appendChild(splitBtn);
        }

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        if (isActive) closeBtn.id = 'btnActiveTabClose';
        closeBtn.className = 'active-doc-pill-close doc-tab-close';
        closeBtn.dataset.closeTab = String(t.id);
        closeBtn.title = 'Close Tab (Ctrl+W)';
        closeBtn.setAttribute('aria-label', 'Close tab');
        closeBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
        tabEl.appendChild(closeBtn);

        frag.appendChild(tabEl);
      }
      tabList.appendChild(frag);

      const tabEls = Array.from(tabList.querySelectorAll('.doc-tab[data-tab-id]'));
      tabEls.forEach((el, idx) => {
        const tid = el.getAttribute('data-tab-id');
        el.addEventListener('click', e => {
          const target = /** @type {HTMLElement | null} */ (e.target);
          if (target?.closest('[data-close-tab]') || target?.closest('[data-split-tab]')) return;
          if (_tabHandlers.onSwitch) _tabHandlers.onSwitch(tid);
        });
        el.addEventListener('keydown', e => {
          const ke = /** @type {KeyboardEvent} */ (e);
          const target = /** @type {HTMLElement | null} */ (ke.target);
          if (target?.closest('[data-close-tab]') || target?.closest('[data-split-tab]')) return;
          if (ke.key === 'Enter' || ke.key === ' ') {
            ke.preventDefault();
            if (_tabHandlers.onSwitch) _tabHandlers.onSwitch(tid);
          } else if (ke.key === 'ArrowRight' || ke.key === 'ArrowLeft' || ke.key === 'Home' || ke.key === 'End') {
            if (!tabEls.length) return;
            ke.preventDefault();
            let nextIdx = idx;
            if (ke.key === 'ArrowRight') nextIdx = (idx + 1) % tabEls.length;
            else if (ke.key === 'ArrowLeft') nextIdx = (idx - 1 + tabEls.length) % tabEls.length;
            else if (ke.key === 'Home') nextIdx = 0;
            else if (ke.key === 'End') nextIdx = tabEls.length - 1;
            const nextTid = tabEls[nextIdx]?.getAttribute('data-tab-id');
            if (nextTid && _tabHandlers.onSwitch) {
              Promise.resolve(_tabHandlers.onSwitch(nextTid)).then(() => {
                const fresh = /** @type {HTMLElement | null} */ (
                  tabList.querySelector(`.doc-tab[data-tab-id="${CSS.escape(nextTid)}"]`)
                );
                if (fresh && typeof fresh.focus === 'function') fresh.focus();
              }).catch(() => {});
            }
          }
        });
      });
      tabList.querySelectorAll('[data-split-tab]').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const tid = btn.getAttribute('data-split-tab');
          if (_tabHandlers.onPinRight) _tabHandlers.onPinRight(tid);
        });
      });
      tabList.querySelectorAll('[data-close-tab]').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const tid = btn.getAttribute('data-close-tab');
          if (_tabHandlers.onClose) _tabHandlers.onClose(tid);
          else commandsModule.commands.execute('file.close');
        });
      });
    }
  }
}

export function syncLayoutModeUI() {
  const mode = (state && ['continuous', 'single', 'facing'].includes(state.layoutMode))
    ? state.layoutMode
    : 'continuous';
  const splitActive = Boolean(_viewport && _viewport.splitMode);
  const labels = {
    continuous: 'Page Layout: Continuous Scroll (Click to cycle)',
    single: 'Page Layout: Single Page Focus (Click to cycle)',
    facing: splitActive
      ? 'Book Spread (2 Pages) — paused while Dual-Pane Split View is active'
      : 'Page Layout: Book Spread (2 Facing Pages · Click to cycle)',
  };
  const icons = {
    // Vertically stacked pages (continuous vertical flow)
    continuous: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2.5" width="14" height="11" rx="1.5"/><line x1="8.5" y1="6.5" x2="15.5" y2="6.5"/><line x1="8.5" y1="9.8" x2="13.5" y2="9.8"/><path d="M5 21.5v-3.5a1.5 1.5 0 0 1 1.5-1.5h11a1.5 1.5 0 0 1 1.5 1.5v3.5"/></svg>',
    // Single centered portrait page with folded corner
    single: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v4h4"/><line x1="9" y1="12" x2="15" y2="12"/><line x1="9" y1="16" x2="13.5" y2="16"/></svg>',
    // Open book two-page spread (distinct from dual-pane workspace split)
    facing: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 5.5A2.5 2.5 0 0 1 4.5 4H10a2 2 0 0 1 2 2v13.5a1.5 1.5 0 0 0-1.5-1.5H4a2 2 0 0 1-2-2V5.5z"/><path d="M22 5.5A2.5 2.5 0 0 0 19.5 4H14a2 2 0 0 0-2 2v13.5a1.5 1.5 0 0 1 1.5-1.5H20a2 2 0 0 0 2-2V5.5z"/></svg>',
  };
  const btn = $('btnHeaderLayout');
  if (btn) {
    btn.setAttribute('data-layout-mode', mode);
    btn.classList.toggle('active', mode !== 'continuous' && !(mode === 'facing' && splitActive));
    btn.style.opacity = (mode === 'facing' && splitActive) ? '0.55' : '';
    btn.title = labels[mode];
    btn.setAttribute('aria-label', labels[mode]);
    btn.innerHTML = icons[mode];
  }
  const sel = $select('selectLayoutMode');
  if (sel && sel.value !== mode) {
    sel.value = mode;
  }
}

export function updateSaveStatusUI(status) {
  const badge = $('docStatusBadge');
  const text = $('docStatusText');
  if (badge && text) {
    badge.classList.remove('dirty', 'saving');
    if (status === 'saving') {
      badge.classList.add('saving');
      text.textContent = 'Saving…';
    } else if (status === 'dirty') {
      badge.classList.add('dirty');
      text.textContent = 'Unsaved';
      badge.title = state.autosaveEnabled
        ? 'Changes are journalled; autosave writes the PDF after 20 s idle or when you switch away'
        : 'Autosave is off; press Ctrl+S to save';
    } else {
      text.textContent = 'Saved';
      if (state.lastSavedAt) {
        const at = new Date(state.lastSavedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const why = { idle: 'idle', focus: 'switched away', interval: '3-minute save', manual: 'saved by you' }[state.lastSaveReason] || '';
        badge.title = `Saved ${at}${why ? ' · ' + why : ''}`;
      }
    }
  }
  syncDocumentChrome();
}

export function updateUndoRedoUI() {
  const btnUndo = /** @type {HTMLButtonElement | null} */ ($('btnUndo'));
  const btnHeaderUndo = /** @type {HTMLButtonElement | null} */ ($('btnHeaderUndo'));
  const btnRedo = /** @type {HTMLButtonElement | null} */ ($('btnRedo'));
  const btnHeaderRedo = /** @type {HTMLButtonElement | null} */ ($('btnHeaderRedo'));

  const canU = history.canUndo();
  const canR = history.canRedo();

  if (btnUndo) {
    btnUndo.disabled = !canU;
    btnUndo.classList.toggle('disabled', !canU);
  }
  if (btnHeaderUndo) {
    btnHeaderUndo.disabled = !canU;
    btnHeaderUndo.classList.toggle('disabled', !canU);
  }
  if (btnRedo) {
    btnRedo.disabled = !canR;
    btnRedo.classList.toggle('disabled', !canR);
  }
  if (btnHeaderRedo) {
    btnHeaderRedo.disabled = !canR;
    btnHeaderRedo.classList.toggle('disabled', !canR);
  }
}

/**
 * Cycle the eraser between whole-stroke and partial (segment-splitting) erase.
 * Bound to a second click on the already-active eraser button.
 */
export function setEraserMode(mode, { announce = true } = {}) {
  const next = mode === 'stroke' ? 'stroke' : 'partial';
  state.eraserMode = next;
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem('inkwell.eraserMode', next);
    }
  } catch (_) {}
  const partial = next === 'partial';
  const btn = $('btnDockEraser');
  if (btn) {
    btn.title = partial
      ? 'Eraser — Partial split (click to switch to whole stroke)'
      : 'Eraser — Whole stroke (click to switch to partial split)';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('data-eraser-mode', next);
    btn.classList.toggle('eraser-partial', partial);
  }
  const wet = typeof document !== 'undefined' ? document.getElementById('wet') : null;
  if (wet) wet.classList.toggle('eraser-partial', partial);
  syncColorUI();
  if (announce) {
    emit('toast', {
      message: partial
        ? 'Eraser: Partial split — erases only where you touch'
        : 'Eraser: Whole stroke — erases the entire stroke',
      type: 'info',
    });
  }
  emit('toolPropertyChanged', { eraserMode: next });
  return next;
}

export function setEraserRadius(radius) {
  const r = Math.max(4, Math.min(48, Math.round(Number(radius) || 14)));
  state.eraserRadius = r;
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem('inkwell.eraserRadius', String(r));
    }
  } catch (_) {}
  syncColorUI();
  emit('toolPropertyChanged', { eraserRadius: r });
  return r;
}

export function toggleEraserMode() {
  return setEraserMode(state.eraserMode === 'partial' ? 'stroke' : 'partial', { announce: true });
}

function bindDockButtons() {
  // Eraser mode & size controls inside Tool Properties popover
  $('btnEraserModePartial') && $('btnEraserModePartial').addEventListener('click', () => {
    setEraserMode('partial', { announce: false });
  });
  $('btnEraserModeStroke') && $('btnEraserModeStroke').addEventListener('click', () => {
    setEraserMode('stroke', { announce: false });
  });
  document.querySelectorAll('.btn-eraser-size-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const r = parseFloat(btn.getAttribute('data-eraser-size'));
      if (!isNaN(r)) setEraserRadius(r);
    });
  });
  const eraserSizeSlider = $input('popoverEraserSizeSlider');
  if (eraserSizeSlider) {
    eraserSizeSlider.addEventListener('input', e => {
      const r = parseFloat(/** @type {HTMLInputElement} */ (e.target).value);
      if (!isNaN(r)) setEraserRadius(r);
    });
  }

  // Dock Tool Buttons
  $('btnDockPan') && $('btnDockPan').addEventListener('click', () => {
    toolManager.setTool('pan');
    updateToolbarUI();
  });

  $('btnDockLasso') && $('btnDockLasso').addEventListener('click', () => {
    toolManager.setTool('lasso');
    updateToolbarUI();
  });

  $('btnDockPen') && $('btnDockPen').addEventListener('click', () => {
    if (state.activeTool === 'pen') {
      togglePropPopover();
    } else {
      toolManager.setTool('pen');
      updateToolbarUI();
    }
  });

  $('btnDockHighlighter') && $('btnDockHighlighter').addEventListener('click', () => {
    if (state.activeTool === 'highlighter') {
      togglePropPopover();
    } else {
      toolManager.setTool('highlighter');
      updateToolbarUI();
    }
  });

  $('btnDockEraser') && $('btnDockEraser').addEventListener('click', () => {
    if (state.activeTool === 'eraser') {
      toggleEraserMode();
    } else {
      toolManager.setTool('eraser');
      updateToolbarUI();
    }
  });

  $('btnDockLaser') && $('btnDockLaser').addEventListener('click', () => {
    toolManager.setTool('laser');
    updateToolbarUI();
  });

  $('btnDockShapes') && $('btnDockShapes').addEventListener('click', () => {
    if (['rect', 'ellipse', 'line', 'ruler', 'shapes'].includes(state.activeTool)) {
      togglePropPopover();
    } else {
      const savedKind = state.shapeKind || 'rect';
      const routedTool = savedKind === 'ellipse' ? 'ellipse'
        : (savedKind === 'line' || savedKind === 'ruler') ? 'line'
          : 'rect';
      toolManager.setTool(routedTool);
      toolManager.setShapeKind(savedKind);
      emit('toast', { message: `Shape: ${SHAPE_LABELS[savedKind] || 'Rectangle'} — click again for all 15 shapes`, type: 'info' });
      updateToolbarUI();
    }
  });

  $('btnDockText') && $('btnDockText').addEventListener('click', () => {
    toolManager.setTool('text');
    emit('toast', { message: 'Text tool: Click canvas to add text', type: 'info' });
    updateToolbarUI();
  });

  $('btnDockTextSelect') && $('btnDockTextSelect').addEventListener('click', () => {
    toolManager.setTool('textSelect');
    updateToolbarUI();
  });

  $('btnDockAddPreset') && $('btnDockAddPreset').addEventListener('click', () => togglePropPopover());

  const quickPresets = $('quickColorPresets');
  if (quickPresets) {
    quickPresets.addEventListener('click', e => {
      const chip = /** @type {HTMLElement | null} */ (e.target)?.closest('.quick-color-chip');
      if (!chip) return;
      const colorStr = chip.getAttribute('data-color');
      const rgb = colorStr ? hexToRgb(colorStr) : null;
      if (!rgb) return;
      const paintTools = ['pen', 'highlighter', 'rect', 'ellipse', 'line', 'ruler', 'text'];
      if (!paintTools.includes(state.activeTool)) {
        toolManager.setTool('pen');
      }
      toolManager.setColor(rgb);
      updateToolbarUI();
    });
    syncQuickColorPresets();
  }

  // Legacy buttons if present
  $('btnPen') && $('btnPen').addEventListener('click', () => { toolManager.setTool('pen'); updateToolbarUI(); });
  $('btnHighlighter') && $('btnHighlighter').addEventListener('click', () => { toolManager.setTool('highlighter'); updateToolbarUI(); });
  $('btnEraser') && $('btnEraser').addEventListener('click', () => { toolManager.setTool('eraser'); updateToolbarUI(); });
  $('btnPan') && $('btnPan').addEventListener('click', () => { toolManager.setTool('pan'); updateToolbarUI(); });
  $('btnLasso') && $('btnLasso').addEventListener('click', () => { toolManager.setTool('lasso'); updateToolbarUI(); });
  $('btnLaser') && $('btnLaser').addEventListener('click', () => { toolManager.setTool('laser'); updateToolbarUI(); });
  $('btnRect') && $('btnRect').addEventListener('click', () => { toolManager.setTool('rect'); updateToolbarUI(); });
  $('btnEllipse') && $('btnEllipse').addEventListener('click', () => { toolManager.setTool('ellipse'); updateToolbarUI(); });
  $('btnRuler') && $('btnRuler').addEventListener('click', () => { toolManager.setTool('ruler'); updateToolbarUI(); });
}

export function togglePropPopover() {
  const pop = $('propPopover');
  if (pop) {
    pop.classList.toggle('hidden');
    if (!pop.classList.contains('hidden')) {
      syncColorUI();
      positionPopoverForFreeDock();
    }
  }
}

export function hidePropPopover() {
  const pop = $('propPopover');
  if (pop && !pop.classList.contains('hidden')) {
    pop.classList.add('hidden');
  }
}

function bindPropertyControls() {
  // Preset color swatches
  document.querySelectorAll('.dock-preset-chip, .swatch, .settings-color-swatch').forEach(chip => {
    chip.addEventListener('click', () => {
      const colorStr = chip.getAttribute('data-color');
      if (colorStr) {
        const rgb = hexToRgb(colorStr);
        if (rgb) toolManager.setColor(rgb);
        document.querySelectorAll('.swatch').forEach(s => s.classList.remove('active'));
        chip.classList.add('active');
      }
    });
  });

  // Color inputs
  $('colorPicker') && $('colorPicker').addEventListener('input', e => {
    const rgb = hexToRgb(/** @type {HTMLInputElement} */ (e.target).value);
    if (rgb) toolManager.setColor(rgb);
  });

  $('popoverCustomColorPicker') && $('popoverCustomColorPicker').addEventListener('input', e => {
    const rgb = hexToRgb(/** @type {HTMLInputElement} */ (e.target).value);
    if (rgb) toolManager.setColor(rgb);
  });

  // Persist a hand-picked colour into the first free custom slot once the user
  // settles on a value (change fires on picker close, not on every drag frame).
  $('popoverCustomColorPicker') && $('popoverCustomColorPicker').addEventListener('change', e => {
    const hex = String(/** @type {HTMLInputElement} */ (e.target).value || '').toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(hex)) return;
    const slots = loadCustomColors();
    if (slots.includes(hex)) return;
    const free = slots.indexOf(null);
    if (free >= 0) {
      slots[free] = hex;
      persistCustomColors(slots);
      renderCustomColorSwatches();
    }
  });

  // Stroke width sliders
  const sliders = [$('widthSlider'), $('popoverWidthSlider')];
  sliders.forEach(slider => {
    if (slider) {
      slider.addEventListener('input', e => {
        const w = parseFloat(/** @type {HTMLInputElement} */ (e.target).value);
        if (!isNaN(w)) {
          toolManager.setWidth(w);
          if ($('widthVal')) $('widthVal').textContent = w + ' pt';
          if ($('popoverWidthVal')) $('popoverWidthVal').textContent = w + ' pt';
        }
      });
    }
  });

  // Stroke smoothing / stabilization slider
  const smoothingSlider = $input('popoverSmoothingSlider');
  if (smoothingSlider) {
    smoothingSlider.addEventListener('input', e => {
      const pct = parseFloat(/** @type {HTMLInputElement} */ (e.target).value);
      if (!isNaN(pct)) {
        const clamped = Math.max(0, Math.min(100, pct));
        toolManager.setSmoothing(clamped / 100);
        const valEl = $('popoverSmoothingVal');
        if (valEl) valEl.textContent = formatSmoothingLabel(clamped);
      }
    });
  }

  // Width presets
  document.querySelectorAll('.btn-width-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const w = parseFloat(btn.getAttribute('data-width'));
      if (!isNaN(w)) {
        toolManager.setWidth(w);
        const popSlider = $input('popoverWidthSlider');
        if (popSlider) popSlider.value = String(w);
        if ($('popoverWidthVal')) $('popoverWidthVal').textContent = w + ' pt';
        document.querySelectorAll('.btn-width-preset').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
      }
    });
  });

  // Custom colour slots: empty = save current colour, filled = apply,
  // right-click / Shift-click = free the slot.
  document.querySelectorAll('.swatch-custom').forEach(btn => {
    btn.addEventListener('click', e => {
      const slot = Number(btn.getAttribute('data-slot'));
      if (Number.isNaN(slot)) return;
      const slots = loadCustomColors();
      if (btn.classList.contains('empty')) {
        e.stopPropagation();
        slots[slot] = rgbToHex(state.color || [0.08, 0.09, 0.14]);
        persistCustomColors(slots);
        renderCustomColorSwatches();
        emit('toast', { message: 'Colour saved to custom slot', type: 'success' });
      }
    });
    btn.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      const slot = Number(btn.getAttribute('data-slot'));
      if (Number.isNaN(slot)) return;
      const slots = loadCustomColors();
      if (slots[slot]) {
        slots[slot] = null;
        persistCustomColors(slots);
        renderCustomColorSwatches();
        emit('toast', { message: 'Custom colour slot cleared', type: 'info' });
      }
    });
  });

  // Shape kind selector
  document.querySelectorAll('.btn-shape-select').forEach(btn => {
    btn.addEventListener('click', () => {
      const shape = btn.getAttribute('data-shape');
      if (!shape) return;
      // Route every shape kind through a canvas tool that the pointer pipeline
      // understands, then set the exact geometry (setTool resets shapeKind for
      // rect/ellipse, so the order here is deliberate).
      const routedTool = shape === 'ellipse' ? 'ellipse'
        : (shape === 'line' || shape === 'ruler') ? 'line'
          : 'rect';
      toolManager.setTool(routedTool);
      toolManager.setShapeKind(shape);
      updateToolbarUI();
    });
  });

  $('btnClosePropPopover') && $('btnClosePropPopover').addEventListener('click', () => {
    hidePropPopover();
  });
}

function bindUndoRedoButtons() {
  $('btnUndo') && $('btnUndo').addEventListener('click', () => commandsModule.commands.execute('edit.undo'));
  $('btnHeaderUndo') && $('btnHeaderUndo').addEventListener('click', () => commandsModule.commands.execute('edit.undo'));
  $('btnRedo') && $('btnRedo').addEventListener('click', () => commandsModule.commands.execute('edit.redo'));
  $('btnHeaderRedo') && $('btnHeaderRedo').addEventListener('click', () => commandsModule.commands.execute('edit.redo'));

  history.setUndoRedoUiCallback(() => updateUndoRedoUI());
}

function bindZoomControls() {
  $('btnZoomIn') && $('btnZoomIn').addEventListener('click', () => {
    if (_viewport) {
      const pane = (_viewport.splitMode && (state.drawingPane || _viewport.activePane)) ? (state.drawingPane || _viewport.activePane) : 'left';
      const bounds = _viewport.getPaneBounds ? _viewport.getPaneBounds(pane) : { x: 0, y: 0, width: _viewport.stageW, height: _viewport.stageH };
      _viewport.zoomIn([bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], pane);
      emit('zoomChanged', { zoom: (pane === 'right' && _viewport.splitMode) ? _viewport.rightZoom : _viewport.zoom, pane });
    }
  });

  $('btnZoomOut') && $('btnZoomOut').addEventListener('click', () => {
    if (_viewport) {
      const pane = (_viewport.splitMode && (state.drawingPane || _viewport.activePane)) ? (state.drawingPane || _viewport.activePane) : 'left';
      const bounds = _viewport.getPaneBounds ? _viewport.getPaneBounds(pane) : { x: 0, y: 0, width: _viewport.stageW, height: _viewport.stageH };
      _viewport.zoomOut([bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], pane);
      emit('zoomChanged', { zoom: (pane === 'right' && _viewport.splitMode) ? _viewport.rightZoom : _viewport.zoom, pane });
    }
  });

  $('btnZoomFit') && $('btnZoomFit').addEventListener('click', () => {
    if (_viewport && state.pageInfos && state.pageInfos.length) {
      const pane = (_viewport.splitMode && (state.drawingPane || _viewport.activePane)) ? (state.drawingPane || _viewport.activePane) : 'left';
      const curSheet = (pane === 'right' && _viewport.splitMode) ? (state.rightSheet || 0) : (state.leftSheet || 0);
      const pi = state.pageInfos[curSheet] || state.pageInfos[0];
      const r = _viewport.stageRect || { width: 800, height: 600 };
      const bounds = _viewport.getPaneBounds ? _viewport.getPaneBounds(pane) : { width: r.width, height: r.height };
      const availW = Math.max(100, bounds.width - 48);
      const availH = Math.max(100, bounds.height - 48);
      const pageW = pi.width_pt || 595.0;
      const pageH = pi.height_pt || 842.0;
      const pageZoom = Math.min(availW / pageW, availH / pageH);
      const widthZoom = availW / pageW;

      const currentZoom = (pane === 'right' && _viewport.splitMode) ? _viewport.rightZoom : _viewport.zoom;
      // Toggle to fitWidth if already in fitPage, allowing widescreen displays to fill the page
      if (Math.abs(currentZoom - pageZoom) < 0.05 && widthZoom > pageZoom * 1.1) {
        _viewport.fitWidth(pageW, pane);
      } else {
        _viewport.fitPage(pageW, pageH, pane);
      }
      emit('zoomChanged', { zoom: (pane === 'right' && _viewport.splitMode) ? _viewport.rightZoom : _viewport.zoom, pane });
    }
  });

  $('btnFullscreen') && $('btnFullscreen').addEventListener('click', () => toggleFullscreen());

  $('btnZoomMenu') && $('btnZoomMenu').addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('zoomMenuPopover');
    if (pop) {
      pop.classList.toggle('hidden');
      if (!pop.classList.contains('hidden')) updateZoomMenuActive();
    }
  });

  document.querySelectorAll('.zoom-menu-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const zoomVal = btn.getAttribute('data-zoom');
      const pane = (_viewport && _viewport.splitMode && state.activePane === 'right') ? 'right' : 'left';
      const activeIdx = pane === 'right' ? (state.rightSheet || 0) : (state.leftSheet || 0);
      const pi = (state.pageInfos && (state.pageInfos[activeIdx] || state.pageInfos[0])) || null;
      if (zoomVal === 'fit-page') {
        if (_viewport && pi) {
          _viewport.fitPage(pi.width_pt, pi.height_pt, pane);
        }
      } else if (zoomVal === 'fit-width') {
        if (_viewport && pi) {
          _viewport.fitWidth(pi.width_pt, pane);
        }
      } else {
        const factor = parseFloat(zoomVal);
        if (!isNaN(factor) && _viewport) {
          const b = _viewport.getPaneBounds(pane);
          _viewport.setZoom(factor, [b.x + b.width / 2, b.y + b.height / 2], pane);
        }
      }
      updateZoomMenuActive();
      closeZoomMenu();
    });
  });

  document.addEventListener('click', (e) => {
    const target = /** @type {HTMLElement | null} */ (e.target);
    if (!target?.closest('#zoomMenuPopover') && !target?.closest('#btnZoomMenu')) {
      closeZoomMenu();
    }
  });
}

export function updateZoomMenuActive() {
  if (!_viewport) return;
  const pop = $('zoomMenuPopover');
  if (pop && pop.classList.contains('hidden')) return;
  const pane = (_viewport.splitMode && state.activePane === 'right') ? 'right' : 'left';
  const z = pane === 'right' ? _viewport.rightZoom : _viewport.zoom;
  document.querySelectorAll('.zoom-menu-item').forEach(btn => {
    const val = parseFloat(btn.getAttribute('data-zoom'));
    btn.classList.toggle('active', !isNaN(val) && Math.abs(val - z) < 0.015);
  });
}

export function closeZoomMenu() {
  const el = $('zoomMenuPopover');
  if (el) el.classList.add('hidden');
}

export function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
}

function bindModals() {
  // Settings modal
  $('btnHeaderSettings') && $('btnHeaderSettings').addEventListener('click', openSettingsModal);
  $('btnCloseSettingsModal') && $('btnCloseSettingsModal').addEventListener('click', closeSettingsModal);
  $('settingsModal') && $('settingsModal').addEventListener('click', e => {
    if (e.target === $('settingsModal')) closeSettingsModal();
  });

  document.querySelectorAll('.settings-nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-tab');
      if (tab) switchSettingsTab(tab);
    });
  });

  // Go to Page modal
  $('btnPageDropdown') && $('btnPageDropdown').addEventListener('click', () => openGoToPageModal());
  $('btnCloseGoToPageModal') && $('btnCloseGoToPageModal').addEventListener('click', () => closeGoToPageModal());
  $('btnCancelGoToPage') && $('btnCancelGoToPage').addEventListener('click', () => closeGoToPageModal());

  // Shortcuts modal
  $('btnCloseShortcutsModal') && $('btnCloseShortcutsModal').addEventListener('click', () => {
    $('shortcutsModal') && $('shortcutsModal').classList.add('hidden');
  });

  // Export modal
  $('btnHeaderExport') && $('btnHeaderExport').addEventListener('click', () => {
    $('exportModal') && $('exportModal').classList.remove('hidden');
  });
  $('btnCloseExportModal') && $('btnCloseExportModal').addEventListener('click', () => {
    $('exportModal') && $('exportModal').classList.add('hidden');
  });

  const btnSave = $('btnExportIncremental');
  if (btnSave) {
    const triggerSave = () => {
      $('exportModal')?.classList.add('hidden');
      commandsModule.commands.execute('file.save');
    };
    btnSave.addEventListener('click', triggerSave);
    btnSave.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        triggerSave();
      }
    });
  }

  const btnExportNew = $('btnExportFlattened');
  if (btnExportNew) {
    const triggerExport = () => {
      $('exportModal')?.classList.add('hidden');
      // Honour the range/flatten controls above the option cards.
      emit('requestExportSelected');
    };
    btnExportNew.addEventListener('click', triggerExport);
    btnExportNew.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        triggerExport();
      }
    });
  }
}

export function openSettingsModal(initialTab = null) {
  $('settingsModal') && $('settingsModal').classList.remove('hidden');
  if (typeof initialTab === 'string' && initialTab) {
    switchSettingsTab(initialTab);
  }
  emit('settingsModalOpened');
}

export function closeSettingsModal() {
  cancelShortcutRecording();
  $('settingsModal') && $('settingsModal').classList.add('hidden');
}

export function switchSettingsTab(tabName) {
  if (tabName !== 'tabShortcuts') cancelShortcutRecording();
  document.querySelectorAll('.settings-nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
  });
  document.querySelectorAll('.settings-tab-panel').forEach(panel => {
    const isMatch = panel.id === tabName || panel.getAttribute('data-panel') === tabName;
    panel.classList.toggle('active', isMatch);
    panel.classList.toggle('hidden', !isMatch);
  });
  if (tabName === 'tabShortcuts') {
    emit('settingsModalOpened');
  }
}

export function openGoToPageModal() {
  $('goToPageModal') && $('goToPageModal').classList.remove('hidden');
  const input = $input('goToPageInput');
  const total = (state.pageInfos && state.pageInfos.length) ? state.pageInfos.length : 1;
  const totalEl = $('goToPageTotalDisplay');
  if (totalEl) totalEl.textContent = String(total);
  if (input) {
    input.max = String(total);
    input.value = String((state.leftSheet || 0) + 1);
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }
}

export function closeGoToPageModal() {
  $('goToPageModal') && $('goToPageModal').classList.add('hidden');
}

function formatSmoothingLabel(pct) {
  const n = Math.round(Math.max(0, Math.min(100, pct)));
  if (n === 0) return '0% (Raw)';
  if (n >= 80) return `${n}% (Calligraphy)`;
  return `${n}%`;
}

function hexToRgb(hex) {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? [
    parseInt(result[1], 16) / 255,
    parseInt(result[2], 16) / 255,
    parseInt(result[3], 16) / 255
  ] : null;
}

export function rgbToHex(rgb) {
  if (!rgb || !Array.isArray(rgb) || rgb.length < 3) return '#141724';
  return '#' + rgb.map(v => Math.round(Math.max(0, Math.min(255, v * 255))).toString(16).padStart(2, '0')).join('');
}

export function drawStrokePreview() {
  const canvas = $canvas('strokePreviewCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const w = canvas.width;
  const h = canvas.height;
  const midY = h / 2;
  const isHighlighter = state.activeTool === 'highlighter';
  const baseW = state.baseWidth || (isHighlighter ? 16.0 : 1.6);
  const rgb = state.color || [0.08, 0.09, 0.14];
  const colorStr = `rgb(${rgb.map(v => Math.round(v * 255)).join(',')})`;

  // Paper-coloured strip keeps black ink visible on the dark inspector.
  ctx.fillStyle = '#f8fafc';
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(6, 3, w - 12, h - 6, 7);
  else ctx.rect(6, 3, w - 12, h - 6);
  ctx.fill();

  ctx.save();
  if (isHighlighter) {
    ctx.fillStyle = '#141724';
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Highlight behind text', w / 2, midY + 0.5);
    ctx.globalCompositeOperation = 'multiply';
    ctx.globalAlpha = 0.80;
    ctx.strokeStyle = colorStr;
    ctx.lineWidth = Math.min(h - 6, baseW);
    ctx.lineCap = 'round';
  } else {
    ctx.strokeStyle = colorStr;
    ctx.lineWidth = Math.min(h - 4, baseW);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }

  ctx.beginPath();
  if (isHighlighter) {
    ctx.moveTo(26, midY);
    ctx.lineTo(w - 26, midY);
  } else {
    ctx.moveTo(20, midY);
    ctx.bezierCurveTo(w * 0.35, midY - 7, w * 0.65, midY + 7, w - 20, midY);
  }
  ctx.stroke();
  ctx.restore();
}

const CUSTOM_COLORS_KEY = 'inkwell.customColors.v1';

export function loadCustomColors() {
  const fallback = [null, null, null, null];
  try {
    const raw = localStorage.getItem(CUSTOM_COLORS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return fallback;
    for (let i = 0; i < 4; i++) {
      fallback[i] = (typeof parsed[i] === 'string' && /^#[0-9a-fA-F]{6}$/.test(parsed[i])) ? parsed[i].toLowerCase() : null;
    }
    return fallback;
  } catch (e) {
    console.warn('[inkwell/toolbar] Could not load custom colours:', e);
    return fallback;
  }
}

export function persistCustomColors(slots) {
  try {
    localStorage.setItem(CUSTOM_COLORS_KEY, JSON.stringify(slots));
  } catch (e) {
    console.warn('[inkwell/toolbar] Could not save custom colours:', e);
  }
}

export function renderCustomColorSwatches() {
  const slots = loadCustomColors();
  document.querySelectorAll('.swatch-custom').forEach(node => {
    const btn = /** @type {HTMLElement} */ (node);
    const slot = Number(btn.getAttribute('data-slot'));
    const color = slots[slot];
    btn.classList.toggle('empty', !color);
    btn.classList.toggle('filled', !!color);
    if (color) {
      btn.style.background = color;
      btn.setAttribute('data-color', color);
      btn.classList.toggle('active', color === rgbToHex(state.color || [0.08, 0.09, 0.14]));
      btn.title = `Custom colour ${slot + 1} — right-click to remove`;
      btn.innerHTML = '<span class="custom-slot-fill"></span>';
    } else {
      btn.style.background = '';
      btn.removeAttribute('data-color');
      btn.title = `Empty custom slot ${slot + 1} — click to save the current colour`;
      btn.innerHTML = '<span class="custom-plus">+</span>';
    }
  });
  // Re-apply the generic swatch click binding to freshly rendered contents by
  // delegating from the grid instead of binding per element.
  const grid = /** @type {any} */ ($('customSwatchesGrid'));
  if (grid && !grid._inkwellDelegated) {
    grid._inkwellDelegated = true;
    grid.addEventListener('click', e => {
      const chip = /** @type {HTMLElement | null} */ (e.target)?.closest('.swatch-custom.filled');
      if (!chip) return;
      const colorStr = chip.getAttribute('data-color');
      if (!colorStr) return;
      const rgb = hexToRgb(colorStr);
      if (rgb) {
        toolManager.setColor(rgb);
        document.querySelectorAll('.swatch').forEach(s => s.classList.toggle('active', s === chip));
      }
    });
  }
}

export function syncColorUI(rgb) {
  const color = rgb || state.color || [0.08, 0.09, 0.14];
  const hex = rgbToHex(color);

  // 1. Sync custom color picker inputs
  const customPicker = $input('popoverCustomColorPicker');
  if (customPicker && customPicker.value.toLowerCase() !== hex.toLowerCase()) {
    customPicker.value = hex;
  }
  const colorPicker = $input('colorPicker');
  if (colorPicker && colorPicker.value.toLowerCase() !== hex.toLowerCase()) {
    colorPicker.value = hex;
  }

  // 2. Sync curated, quick preset, and custom color swatches
  syncQuickColorPresets();
  document.querySelectorAll('.color-swatches-grid .swatch, .swatch-custom[data-color], .dock-preset-chip, .settings-color-swatch, .quick-color-chip[data-color]').forEach(s => {
    const sColor = s.getAttribute('data-color');
    const isMatch = sColor && sColor.toLowerCase() === hex.toLowerCase();
    s.classList.toggle('active', !!isMatch);
  });

  // 3. Sync width sliders & labels
  const activeWidth = state.baseWidth || 1.6;
  const popSlider = $input('popoverWidthSlider');
  if (popSlider) popSlider.value = String(activeWidth);
  const mainSlider = $input('widthSlider');
  if (mainSlider) mainSlider.value = String(activeWidth);

  const popWidthVal = $('popoverWidthVal');
  if (popWidthVal) popWidthVal.textContent = activeWidth + ' pt';
  const widthVal = $('widthVal');
  if (widthVal) widthVal.textContent = activeWidth + ' pt';

  document.querySelectorAll('.btn-width-preset').forEach(b => {
    const pw = parseFloat(b.getAttribute('data-width'));
    b.classList.toggle('active', Math.abs(pw - activeWidth) < 0.1);
  });

  // 4. Update popover title according to active tool
  const isShapeTool = ['rect', 'ellipse', 'line', 'ruler', 'shapes'].includes(state.activeTool);
  const toolTitle = $('popoverToolTitle');
  if (toolTitle) {
    const toolTitles = {
      pen: 'Pen Properties',
      highlighter: 'Highlighter Properties',
      rect: 'Rectangle Properties',
      ellipse: 'Ellipse Properties',
      ruler: 'Line Properties',
      line: 'Line Properties',
      text: 'Text Note Properties',
      laser: 'Laser Properties',
      eraser: 'Eraser Properties',
      lasso: 'Lasso Properties',
    };
    if (isShapeTool && state.shapeKind) {
      toolTitle.textContent = `${SHAPE_LABELS[state.shapeKind] || 'Shape'} Properties`;
    } else {
      toolTitle.textContent = toolTitles[state.activeTool] || 'Tool Properties';
    }
  }

  // 5. Show the shape-kind selector only for geometry tools, smoothing for freehand ink,
  // and eraser controls only when the eraser tool is active.
  const isEraserTool = state.activeTool === 'eraser';
  const eraserSection = $('popoverEraserSection');
  if (eraserSection) eraserSection.style.display = isEraserTool ? '' : 'none';
  const previewWrap = $('popoverStrokePreviewWrap');
  if (previewWrap) previewWrap.style.display = isEraserTool ? 'none' : '';
  const widthSection = $('popoverWidthSection');
  if (widthSection) widthSection.style.display = isEraserTool ? 'none' : '';
  const colorSection = $('popoverColorSection');
  if (colorSection) colorSection.style.display = isEraserTool ? 'none' : '';

  if (isEraserTool) {
    const partial = state.eraserMode === 'partial';
    $('btnEraserModePartial')?.classList.toggle('active', partial);
    $('btnEraserModeStroke')?.classList.toggle('active', !partial);
    const sizeWrap = $('popoverEraserSizeWrap');
    if (sizeWrap) sizeWrap.style.display = partial ? '' : 'none';
    const r = Math.round(state.eraserRadius || 14);
    const rVal = $('popoverEraserSizeVal');
    if (rVal) rVal.textContent = `${r} px`;
    const rSlider = $input('popoverEraserSizeSlider');
    if (rSlider) rSlider.value = String(r);
    document.querySelectorAll('.btn-eraser-size-preset').forEach(b => {
      const pr = parseFloat(b.getAttribute('data-eraser-size'));
      b.classList.toggle('active', Math.abs(pr - r) < 0.5);
    });
  }

  const shapeSection = $('popoverShapeSection');
  if (shapeSection) shapeSection.style.display = isShapeTool ? '' : 'none';

  const isFreehandTool = state.activeTool === 'pen' || state.activeTool === 'highlighter';
  const smoothSection = $('popoverSmoothingSection');
  if (smoothSection) smoothSection.style.display = isFreehandTool ? '' : 'none';
  const smoothPct = Math.round((Number.isFinite(state.inkSmoothing) ? state.inkSmoothing : 0.55) * 100);
  const smoothSlider = $input('popoverSmoothingSlider');
  if (smoothSlider) smoothSlider.value = String(smoothPct);
  const smoothVal = $('popoverSmoothingVal');
  if (smoothVal) smoothVal.textContent = formatSmoothingLabel(smoothPct);

  // 6. Draw live stroke preview on a paper-white strip so dark inks stay visible.
  drawStrokePreview();
}

