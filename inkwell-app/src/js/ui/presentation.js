/* ============================================================================
 * ui/presentation.js — Chrome-free Presentation Mode
 *
 * A study / lecture stage: hides every panel, fits the active page to the whole
 * window, keeps the laser pointer one key away, supports arrow-key paging and a
 * blank-screen cut, and restores the exact zoom/pan/tool when you exit.
 * ========================================================================== */

import { state, $, emitZoomChanged, on } from '../core/state.js';
import { commands } from '../core/commands.js';
import * as sessions from '../core/sessions.js';
import { getViewport } from '../app/viewport-ref.js';
import { closeDrawer } from './drawers.js';
import { hidePropPopover, syncDocumentChrome, updateToolbarUI } from './toolbar.js';
import * as navigation from '../workspace/navigation.js';
import * as toolManager from '../tools/tool-manager.js';
import * as compositor from '../render/compositor.js';

let _active = false;
let _blank = false;
let _prevTool = 'pen';
let _prevZoom = {
  zoom: 1,
  panX: 0,
  panY: 0,
  splitMode: false,
  splitRatio: 0.5,
  rightZoom: 1,
  rightPanX: 0,
  rightPanY: 0,
  page: 0,
  rightSheet: 0,
  leftPaneTabId: /** @type {string | null} */ (null),
  rightPaneTabId: /** @type {string | null} */ (null),
  drawingPane: 'left',
};
let _hudTimer = null;
let _initialized = false;

const MODAL_CANCEL_MAP = {
  confirmCloseModal: ['btnConfirmCloseCancel'],
  passwordModal: ['btnCancelPassword', 'btnClosePasswordModal'],
  confirmDeletePageModal: ['btnConfirmDeletePageCancel'],
  mergeModal: ['btnCancelMerge', 'btnCloseMergeModal'],
  mergePdfStudioModal: ['btnCancelMergeStudio', 'btnCloseMergeStudio'],
  imagesToPdfStudioModal: ['btnCancelImagesStudio', 'btnCloseImagesStudio'],
  pageToolsStudioModal: ['btnCancelPageToolsStudio', 'btnClosePageToolsStudio'],
  signatureModal: ['btnCancelSignature', 'btnCloseSignatureModal'],
  insertPageModal: ['btnCancelInsertPage', 'btnCloseInsertPageModal'],
  goToPageModal: ['btnCancelGoToPage', 'btnCloseGoToPageModal'],
  exportModal: ['btnCloseExportModal'],
  settingsModal: ['btnCloseSettingsModal'],
  shortcutsModal: ['btnCloseShortcutsModal'],
  onboardingTour: ['btnTourSkip'],
};

function dismissVisibleModals() {
  const overlays = document.querySelectorAll('.modal-overlay:not(.hidden), .modal-backdrop:not(.hidden), #onboardingTour:not(.hidden)');
  overlays.forEach(node => {
    const el = /** @type {HTMLElement} */ (node);
    const knownBtnIds = MODAL_CANCEL_MAP[el.id] || [];
    let clicked = false;
    for (const btnId of knownBtnIds) {
      const btn = $(btnId);
      if (btn) {
        btn.click();
        clicked = true;
        break;
      }
    }
    if (!clicked) {
      const fallbackBtn = /** @type {HTMLElement | null} */ (
        el.querySelector('button[id*="Cancel"], button[id*="Close"], .drawer-close-btn, .settings-close-btn')
      );
      if (fallbackBtn && typeof fallbackBtn.click === 'function') {
        fallbackBtn.click();
      }
    }
    if (!el.classList.contains('hidden')) {
      el.classList.add('hidden');
    }
  });
}

export function isPresentationActive() {
  return _active;
}

function viewport() {
  return getViewport();
}

function currentPageInfo() {
  const pi = (state.pageInfos || [])[state.leftSheet || 0] || (state.pageInfos || [])[0];
  return pi || { width_pt: 595, height_pt: 842 };
}

function fitCurrentPage() {
  const vp = viewport();
  const stage = $('stage');
  if (!vp || !stage) return;
  const pi = currentPageInfo();
  const widthPt = Math.max(1, pi.width_pt || 595);
  const heightPt = Math.max(1, pi.height_pt || 842);
  vp.updateStageRect();
  const bounds = vp.getPaneBounds('left');
  const margin = 28;
  const zoom = Math.max(0.15, Math.min(8, Math.min(
    Math.max(80, bounds.width - margin) / widthPt,
    Math.max(80, bounds.height - margin) / heightPt
  )));
  const layout = typeof vp.getPageLayout === 'function' ? vp.getPageLayout(state.leftSheet || 0) : null;
  const centerX = layout ? layout.x + widthPt / 2 : widthPt / 2;
  const centerY = layout ? layout.y + heightPt / 2 : heightPt / 2;
  vp.zoom = zoom;
  vp.panX = Math.round(bounds.width / 2 - centerX * zoom);
  vp.panY = Math.round(bounds.height / 2 - centerY * zoom);
  if (typeof vp.onChange === 'function') vp.onChange();
  emitZoomChanged(vp);
  compositor.scheduleRedrawTiles();
  compositor.scheduleRedrawAll();
}

export function updatePresentationHud() {
  const total = (state.pageInfos || []).length || 1;
  const page = Math.min(total, Math.max(1, (state.leftSheet || 0) + 1));
  const label = $('presentPageLabel');
  if (label) label.textContent = `${page} / ${total}`;
  const blankBtn = $('btnPresentBlank');
  if (blankBtn) {
    blankBtn.classList.toggle('active', _blank);
    blankBtn.textContent = _blank ? 'Show Page' : 'Blank';
  }
}

function showHud() {
  const hud = $('presentationHud');
  if (hud) hud.classList.remove('present-hud-dim');
  clearTimeout(_hudTimer);
  _hudTimer = setTimeout(() => {
    if (_active && hud) hud.classList.add('present-hud-dim');
  }, 2600);
}

export function presentationNext() {
  if (!_active) return;
  const vp = viewport();
  const next = Math.min((state.pageInfos || []).length - 1, (state.leftSheet || 0) + 1);
  if (next === (state.leftSheet || 0)) return;
  navigation.goToPage(next, 'left', vp);
  fitCurrentPage();
  updatePresentationHud();
  showHud();
}

export function presentationPrev() {
  if (!_active) return;
  const vp = viewport();
  const prev = Math.max(0, (state.leftSheet || 0) - 1);
  if (prev === (state.leftSheet || 0)) return;
  navigation.goToPage(prev, 'left', vp);
  fitCurrentPage();
  updatePresentationHud();
  showHud();
}

export function togglePresentationBlank() {
  if (!_active) return;
  _blank = !_blank;
  document.body.classList.toggle('presentation-blank', _blank);
  const overlay = $('presentationBlank');
  if (overlay) overlay.classList.toggle('hidden', !_blank);
  updatePresentationHud();
  showHud();
}

export function enterPresentation() {
  if (_active) return;
  const vp = viewport();
  _active = true;
  _blank = false;
  state.presentationMode = true;
  _prevTool = state.activeTool || 'pen';
  if (vp) {
    const splitTabs = sessions.getSplitPaneTabIds();
    _prevZoom = {
      zoom: vp.zoom,
      panX: vp.panX,
      panY: vp.panY,
      splitMode: !!vp.splitMode,
      splitRatio: vp.splitRatio || 0.5,
      rightZoom: vp.rightZoom,
      rightPanX: vp.rightPanX,
      rightPanY: vp.rightPanY,
      page: typeof vp.getActivePageInView === 'function' ? vp.getActivePageInView('left') : 0,
      rightSheet: state.rightSheet || 0,
      leftPaneTabId: splitTabs.left || null,
      rightPaneTabId: splitTabs.right || null,
      drawingPane: state.drawingPane || 'left',
    };
  }

  closeDrawer();
  // Starting a presentation should cancel transient dialogs cleanly so pending
  // confirmation/password promises resolve rather than being stranded.
  dismissVisibleModals();
  hidePropPopover();

  // Presentation is single-page by definition; leave split view temporarily.
  if (vp && vp.splitMode) {
    commands.execute('view.toggleSplit');
  }

  document.body.classList.add('presentation-mode');
  document.body.classList.remove('presentation-blank');
  const overlay = $('presentationBlank');
  if (overlay) overlay.classList.add('hidden');
  const hud = $('presentationHud');
  if (hud) hud.classList.remove('hidden');

  try { toolManager.setTool('laser'); } catch (_) {}

  // Let the flex layout settle after the chrome disappears before measuring.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      compositor.resize();
      fitCurrentPage();
      updatePresentationHud();
      showHud();
    });
  });
}

export function exitPresentation() {
  if (!_active) return;
  _active = false;
  _blank = false;
  state.presentationMode = false;
  document.body.classList.remove('presentation-mode', 'presentation-blank');
  const overlay = $('presentationBlank');
  if (overlay) overlay.classList.add('hidden');
  const hud = $('presentationHud');
  if (hud) hud.classList.add('hidden');

  try { toolManager.setTool(_prevTool || 'pen'); } catch (_) {}

  const vp = viewport();
  const exitSlide = vp && typeof vp.getActivePageInView === 'function' ? vp.getActivePageInView('left') : null;
  const saved = { ..._prevZoom };
  requestAnimationFrame(() => {
    compositor.resize();
    if (saved.splitMode && vp && !vp.splitMode) {
      commands.execute('view.toggleSplit');
      state.rightSheet = saved.rightSheet || 0;
      if (saved.splitRatio) {
        vp.splitRatio = saved.splitRatio;
        const divider = $('splitDivider');
        if (divider) divider.style.left = `${(saved.splitRatio * 100).toFixed(2)}%`;
      }
      const leftTabValid = saved.leftPaneTabId && sessions.getTab(saved.leftPaneTabId) ? saved.leftPaneTabId : null;
      const rightTabValid = saved.rightPaneTabId && sessions.getTab(saved.rightPaneTabId) ? saved.rightPaneTabId : null;
      if (leftTabValid || rightTabValid) {
        sessions.setSplitPaneTab('left', leftTabValid, vp);
        sessions.setSplitPaneTab('right', rightTabValid, vp);
        syncDocumentChrome();
      }
      state.drawingPane = saved.drawingPane || 'left';
      const rightEl = $('rightPanePageNum');
      if (rightEl) rightEl.textContent = `${(state.rightSheet || 0) + 1}`;
    }
    if (vp) {
      vp.zoom = saved.zoom || 1;
      vp.panX = saved.panX || 0;
      vp.panY = saved.panY || 0;
      vp.rightZoom = saved.rightZoom || vp.zoom;
      vp.rightPanX = saved.rightPanX || 0;
      vp.rightPanY = saved.rightPanY || 0;
      if (exitSlide !== null && saved.page !== undefined && exitSlide !== saved.page) {
        navigation.goToPage(exitSlide, 'left', vp, false);
      } else if (typeof vp.onChange === 'function') {
        vp.onChange();
      }
    }
    compositor.scheduleRedrawTiles();
    compositor.scheduleRedrawAll();
  });
}

export function togglePresentation() {
  if (_active) exitPresentation();
  else enterPresentation();
}

function handlePresentationKey(e) {
  if (!_active) return;
  const key = e.key;

  if (key === 'Escape' || key === 'F5') {
    e.preventDefault();
    e.stopPropagation();
    exitPresentation();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'PageDown' || key === ' ' || key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    if (_blank) togglePresentationBlank();
    else presentationNext();
    return;
  }
  if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp' || key === 'Backspace') {
    e.preventDefault();
    e.stopPropagation();
    if (_blank) togglePresentationBlank();
    else presentationPrev();
    return;
  }
  if (key === 'b' || key === 'B' || key === '.') {
    e.preventDefault();
    e.stopPropagation();
    togglePresentationBlank();
    return;
  }
  if (key === 'l' || key === 'L' || key === 'k' || key === 'K') {
    e.preventDefault();
    e.stopPropagation();
    try { toolManager.setTool('laser'); updateToolbarUI(); } catch (_) {}
    showHud();
    return;
  }
  if (key === 'p' || key === 'P') {
    e.preventDefault();
    e.stopPropagation();
    try { toolManager.setTool('pen'); updateToolbarUI(); } catch (_) {}
    showHud();
    return;
  }
  if (key === 'm' || key === 'M' || key === 'h' || key === 'H') {
    e.preventDefault();
    e.stopPropagation();
    try { toolManager.setTool('highlighter'); updateToolbarUI(); } catch (_) {}
    showHud();
    return;
  }
  if (key === 'e' || key === 'E') {
    e.preventDefault();
    e.stopPropagation();
    try { toolManager.setTool('eraser'); updateToolbarUI(); } catch (_) {}
    showHud();
    return;
  }

  // Presentation is a stage: single-key tool shortcuts must not fire and
  // silently change the pen while the audience is watching.
  if (key.length === 1 || key === 'F1') {
    e.preventDefault();
    e.stopPropagation();
  }
}

export function initPresentation() {
  if (_initialized) return;
  _initialized = true;

  $('btnPresentPrev') && $('btnPresentPrev').addEventListener('click', presentationPrev);
  $('btnPresentNext') && $('btnPresentNext').addEventListener('click', presentationNext);
  $('btnPresentBlank') && $('btnPresentBlank').addEventListener('click', togglePresentationBlank);
  $('btnPresentExit') && $('btnPresentExit').addEventListener('click', exitPresentation);

  const wakeHud = () => { if (_active) showHud(); };
  const stage = $('stage');
  if (stage) {
    stage.addEventListener('pointermove', wakeHud, { passive: true });
  }
  const blankOverlay = $('presentationBlank');
  if (blankOverlay) {
    blankOverlay.addEventListener('pointermove', wakeHud, { passive: true });
  }

  window.addEventListener('keydown', handlePresentationKey, true);
  window.addEventListener('resize', () => {
    if (_active) requestAnimationFrame(() => { fitCurrentPage(); showHud(); });
  });

  // Keep the HUD page number honest while the user scrolls with a pen/touch/wheel.
  window.addEventListener('inkwell:active-page', updatePresentationHud);
  on('pageChanged', updatePresentationHud);
  on('activePagesChanged', updatePresentationHud);
}
