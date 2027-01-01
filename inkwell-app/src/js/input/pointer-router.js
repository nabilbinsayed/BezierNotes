/**
 * Pointer, pen and touch routing from the wet canvas to the active tool, plus panning.
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { state, $, on, emit } from '../core/state.js';
import * as ipc from '../core/ipc.js';
import * as sessions from '../core/sessions.js';
import * as compositor from '../render/compositor.js';
import * as overlays from '../render/overlays.js';
import * as toolManager from '../tools/tool-manager.js';
import * as penTool from '../tools/pen.js';
import * as eraserTool from '../tools/eraser.js';
import * as lassoTool from '../tools/lasso.js';
import * as shapesTool from '../tools/shapes.js';
import * as textTool from '../tools/text.js';
import * as laserTool from '../tools/laser.js';
import * as textSelection from '../workspace/text-selection.js';
import * as links from '../workspace/links.js';
import * as toolbar from '../ui/toolbar.js';
import * as contextMenu from '../ui/context-menu.js';
import * as studyTape from '../ui/study-tape.js';
import { openLatexModal } from '../ui/latex-modal.js';
import { getViewport } from '../app/viewport-ref.js';
import { updateLassoSelectionPopover, updateTextSelectionPopover } from '../ui/popovers.js';

export let _panState = {
  isDown: false,
  startClientX: 0,
  startClientY: 0,
  startPanX: 0,
  startPanY: 0,
  pane: 'left',
  clickedLink: null,
};

let _activeGesturePane = null;
let _activeGesturePointerId = null;
let _activeGestureTool = null;
let _prevPenMove = null;

export function cancelPendingTouchStroke() {
  if (typeof penTool.onPenCancel === 'function') {
    penTool.onPenCancel();
  }
  if (state.isErasing && typeof eraserTool.onEraserUp === 'function') {
    eraserTool.onEraserUp();
  }
  if (typeof lassoTool.cancelLasso === 'function') {
    lassoTool.cancelLasso();
  } else {
    state.lassoPath = null;
    state.transformMode = null;
  }
  if (typeof laserTool.clearLaser === 'function') {
    laserTool.clearLaser();
  }
  if (typeof toolManager.resetNativeBridge === 'function') {
    toolManager.resetNativeBridge();
  }
  state.isErasing = false;
  state.isStylusActive = false;
  state.isSelectingText = false;
  state.textSelectPending = null;
  state.shapeAnchor = null;
  state.shapeStart = null;
  state.shapeEnd = null;
  state._lastShapeWorldPt = null;
  _panState.isDown = false;
  _panState.clickedLink = null;
  _activeGesturePane = null;
  _activeGesturePointerId = null;
  _activeGestureTool = null;
  _prevPenMove = null;
  compositor.clearWet();
}
window.cancelPendingTouchStroke = cancelPendingTouchStroke;

export function attachPointerHandlers(wetCanvas) {
  if (!wetCanvas) return;

  function sameHoveredLink(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.sheet === b.sheet && a.uri === b.uri && a.target_page === b.target_page &&
      a.rect && b.rect && a.rect[0] === b.rect[0] && a.rect[1] === b.rect[1];
  }

  function updateLinkHover(e) {
    const tool = state.activeTool || 'pan';
    const allowHover = !state.isWelcomeMode && !state.cur && e && e.buttons === 0 &&
      e.pointerType !== 'touch' && (tool === 'pan' || e.ctrlKey || e.metaKey);
    let hit = null;
    let overText = false;
    if (allowHover && getViewport()) {
      const { ptWorld } = localXY(e);
      hit = links.findLinkAtWorld(ptWorld[0], ptWorld[1], getViewport());
      if (!hit && tool === 'pan' && !state.isSpacePressed) {
        const pageCoord = getViewport().worldToPage(ptWorld[0], ptWorld[1]);
        const cachedData = state.pageTextData && state.pageTextData[pageCoord.sheet];
        if (cachedData) {
          overText = !!textSelection.findCharAndOffsetAtPageCoord(
            pageCoord.sheet,
            pageCoord.px,
            pageCoord.py,
            { maxDist: 8 }
          );
        } else {
          textSelection.ensurePageTextData(pageCoord.sheet);
        }
      }
    }
    const prev = state.hoveredLink;
    if (!sameHoveredLink(prev, hit)) {
      state.hoveredLink = hit;
      if (hit) {
        wetCanvas.style.cursor = 'pointer';
        wetCanvas.title = hit.uri ? hit.uri : `Go to Page ${(hit.target_page || 0) + 1}`;
      } else {
        if (tool !== 'lasso') wetCanvas.style.cursor = overText ? 'text' : '';
        wetCanvas.title = '';
      }
      compositor.redrawAll();
    } else if (!hit && tool === 'pan' && !state.isSpacePressed) {
      const wantCursor = overText ? 'text' : '';
      if (wetCanvas.style.cursor !== wantCursor) {
        wetCanvas.style.cursor = wantCursor;
      }
    }
  }

  async function ensureTabFocusedForPane(pane) {
    const vp = getViewport();
    if (!vp || !vp.splitMode) return;
    const paneTab = sessions.getTabForPane(pane);
    if (paneTab && paneTab.id !== sessions.getActiveTabId()) {
      sessions.activateTab(paneTab.id, vp);
      ipc.seedJournalSeq(paneTab.journalSeqBase || 0);
      toolbar.syncDocumentChrome();
      toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
      try {
        await ipc.setActiveSession(paneTab.id);
      } catch (err) {
        console.warn('[inkwell/pointer] setActiveSession failed:', err);
      }
      emit('tabFocusedFromPane', { tab: paneTab });
    }
  }

  function isPenInput(e) {
    return !!(e && (e.pointerType === 'pen' || (typeof toolManager.isNativeStylusActive === 'function' && toolManager.isNativeStylusActive())));
  }

  function localXY(e, lockedPane = null, { focusPane = false } = {}) {
    const vp = getViewport();
    const forceTabletLock = !!(state.tabletPaneLock && vp && vp.splitMode && isPenInput(e));
    const pane = lockedPane || (forceTabletLock ? (state.drawingPane || state.activePane || 'left') : compositor.paneForEvent(e));
    if (focusPane && !lockedPane && !forceTabletLock) {
      ensureTabFocusedForPane(pane);
      if (state.activePane !== pane) {
        state.activePane = pane;
        state.drawingPane = pane;
        if (vp) vp.activePane = pane;
        emit('activePaneChanged', { pane });
      }
    }
    const r = compositor.getStageRect() || (($('stage') || wetCanvas).getBoundingClientRect());
    let relX = e.clientX - r.left;
    let relY = e.clientY - r.top;
    if (forceTabletLock && typeof toolManager.resolveLockedStylusPoint === 'function') {
      const mapped = toolManager.resolveLockedStylusPoint(e, pane, vp, r);
      if (mapped) {
        relX = mapped.relX;
        relY = mapped.relY;
      }
    }
    const wx = vp.screenToWorld(relX, relY, pane);
    return { ptWorld: wx, pane, screenPt: [relX, relY] };
  }

  // Extend an active text selection to the pointer's current character. Kept
  // out of the raw-input loop: this is character-distance scanning + a full
  // redraw, so it belongs on display-aligned pointermove events only.
  function handleTextSelectDrag(ptWorld) {
    if (!getViewport()) return;
    const activePane = _activeGesturePane || state.drawingPane || 'left';
    if (state.isSelectingText && state.textSelectAnchor) {
      const pageCoord = getViewport().worldToPage(ptWorld[0], ptWorld[1], activePane);
      const anchor = state.textSelectAnchor;
      const targetSheet = pageCoord.sheet;
      textSelection.ensurePageTextData(targetSheet).then(() => {
        const hit = textSelection.findCharAndOffsetAtPageCoord(targetSheet, pageCoord.px, pageCoord.py, { maxDist: 48 });
        if (hit) {
          state.textSelection = textSelection.computeTextSelectionRanges(anchor.sheet, anchor.charIndex, hit.charIndex, targetSheet);
          if (state.textSelection) state.selectedTextString = state.textSelection.text;
          compositor.redrawAll();
        }
      });
    } else if (state.textSelectPending && state.textSelectPending.isDown) {
      const pageCoord = getViewport().worldToPage(ptWorld[0], ptWorld[1], activePane);
      state.textSelectPending.px = pageCoord.px;
      state.textSelectPending.py = pageCoord.py;
    }
  }

  function isTextSelectTool() {
    if (_activeGestureTool === 'textSelect' || _activeGestureTool === 'textselect') return true;
    const t = state.activeTool || 'pan';
    return t === 'textSelect' || t === 'textselect' || t === 'pan';
  }

  function handleCanvasContextMenu(e) {
    // Never open the canvas object menu over floating UI chrome. Inputs keep
    // their native context menu; everything else in the stage is canvas-owned.
    const uiChrome = e.target && e.target.closest && e.target.closest(
      '#propPopover, #floatingDock, #zoomControl, #zoomMenuPopover, #splitPaneDocMenu, #textSelectionPopover, #lassoSelectionPopover, #lassoColorPopover, #inlineTextEditor, #presentationHud, #presentationBlank, #canvasContextMenu, #docScrollbar, .canvas-edge-nav-btn, .floating-scroll-btn, .modal-overlay, .welcome-dropzone'
    );
    if (uiChrome) {
      if (uiChrome.matches && uiChrome.matches('input, textarea, [contenteditable="true"]')) return;
      e.preventDefault();
      return;
    }
    e.preventDefault();
    if (isPenInput(e) && (e.button === 2 || e.buttons === 2 || (e.buttons & 2) !== 0)) {
      return;
    }
    const { ptWorld, pane, screenPt } = localXY(e, null, { focusPane: true });
    const bounds = overlays.getSelectionBounds(state, getViewport());
    const hasSelection = !!((state.selectedStrokes && state.selectedStrokes.length) ||
                            (state.selectedImages && state.selectedImages.length) ||
                            (state.selectedTextObjects && state.selectedTextObjects.length));

    let isInsideExistingSelection = false;
    if (bounds && hasSelection) {
      const pad = 8;
      if (ptWorld[0] >= bounds.x0 - pad && ptWorld[0] <= bounds.x1 + pad &&
          ptWorld[1] >= bounds.y0 - pad && ptWorld[1] <= bounds.y1 + pad) {
        isInsideExistingSelection = true;
      }
    }

    if (!isInsideExistingSelection) {
      // Check if user right-clicked on an unselected object
      const clicked = lassoTool.findObjectAtWorld(ptWorld[0], ptWorld[1], getViewport());
      if (clicked) {
        toolManager.setTool('lasso', { isUserSwitch: false });
        toolbar.updateToolbarUI();
        if (clicked.type === 'stroke') {
          state.selectedStrokes = [clicked.item];
          state.selectedImages = [];
          state.selectedTextObjects = [];
        } else if (clicked.type === 'image') {
          state.selectedStrokes = [];
          state.selectedImages = [clicked.item];
          state.selectedTextObjects = [];
        } else if (clicked.type === 'text') {
          state.selectedStrokes = [];
          state.selectedImages = [];
          state.selectedTextObjects = [clicked.item];
        }
        emit('selectionChanged', { strokes: state.selectedStrokes, images: state.selectedImages, textObjects: state.selectedTextObjects });
        compositor.clearWet();
        compositor.redrawAll();
      } else {
        // Right-clicked on empty canvas: clear object selection
        if (hasSelection) {
          state.selectedStrokes = [];
          state.selectedImages = [];
          state.selectedTextObjects = [];
          emit('selectionCleared', {});
          compositor.clearWet();
          compositor.redrawAll();
        }
      }
    }

    const pageCoord = getViewport() ? getViewport().worldToPage(ptWorld[0], ptWorld[1]) : { sheet: 0 };
    contextMenu.showContextMenu(e.clientX, e.clientY, {
      worldPt: ptWorld,
      screenPt,
      sheet: pageCoord.sheet,
      viewport: getViewport(),
    });
  }

  function blurActiveInput() {
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && activeEl !== document.body && activeEl !== wetCanvas) {
      activeEl.blur();
    }
    if (typeof window.getSelection === 'function') {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) sel.removeAllRanges();
    }
  }

  wetCanvas.addEventListener('contextmenu', handleCanvasContextMenu);
  wetCanvas.addEventListener('dragstart', e => e.preventDefault());
  wetCanvas.addEventListener('selectstart', e => e.preventDefault());
  wetCanvas.addEventListener('mousedown', e => {
    if (e.button !== 2) {
      blurActiveInput();
      // Prevents WebKitGTK native HTML5 canvas/selection drag-and-drop from
      // hijacking pen, highlighter, eraser, lasso, and pan drags.
      e.preventDefault();
    }
  });

  const stage = $('stage');
  if (stage) {
    stage.addEventListener('contextmenu', handleCanvasContextMenu);
    stage.addEventListener('dragstart', e => {
      const tgt = e.target;
      if (!(tgt instanceof Element) || !tgt.closest('input, textarea, [contenteditable="true"]')) {
        e.preventDefault();
      }
    });
    stage.addEventListener('pointerdown', e => {
      const tgt = e.target;
      if (tgt instanceof Element && tgt.closest(
        '#propPopover, #floatingDock, #studyTapeBar, #zoomControl, #zoomMenuPopover, #splitPaneDocMenu, #textSelectionPopover, #lassoSelectionPopover, #lassoColorPopover, #inlineTextEditor, #canvasContextMenu, #docScrollbar, .canvas-edge-nav-btn, .floating-scroll-btn, .pane-nav-subcluster, .external-change-banner'
      )) {
        return;
      }
      // Respect Tablet Pane Lock so a stylus stroke locked to Pane A never
      // switches the active tab/session to Pane B mid-stroke.
      if (state.tabletPaneLock && getViewport() && getViewport().splitMode && isPenInput(e)) {
        return;
      }
      const pane = compositor.paneForEvent(e);
      ensureTabFocusedForPane(pane);
      state.drawingPane = pane;
      state.activePane = pane;
      if (getViewport()) getViewport().activePane = pane;
      emit('activePaneChanged', { pane });
    });
  }

  wetCanvas.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch' && getViewport() && (getViewport().isPinching || getViewport().gestureOccurred || (getViewport().activeTouches && getViewport().activeTouches.size >= 2))) {
      cancelPendingTouchStroke();
      e.preventDefault();
      return;
    }
    if (isPenInput(e)) {
      state.isStylusActive = true;
      state.lastStylusTime = Date.now();
    } else if (e.pointerType === 'touch') {
      const wideContact = Number(e.width) >= 25 || Number(e.height) >= 25;
      const isPalm = state.isStylusActive || wideContact || (Date.now() - (state.lastStylusTime || 0) < 450);
      if (isPalm) {
        // Touch rejected while stylus is in active handwriting session or wide palm contact
        e.preventDefault();
        return;
      }
    }

    const isBarrelButton = (isPenInput(e) && (e.button === 2 || e.buttons === 2 || (e.buttons & 2) !== 0));
    if (e.button === 2 && !isBarrelButton) {
      // Right-click: do not initiate drawing, erasing, or lasso drag
      return;
    }
    blurActiveInput();
    if (typeof e.preventDefault === 'function') e.preventDefault();
    compositor.updateStageRect();
    toolbar.hidePropPopover();
    try { wetCanvas.setPointerCapture(e.pointerId); } catch (_) {}
    const { ptWorld, pane, screenPt } = localXY(e, null, { focusPane: true });
    _activeGesturePane = pane;
    _activeGesturePointerId = e.pointerId;
    state._lastPointerScreenPt = [e.clientX, e.clientY];
    const vpDown = getViewport();
    if (vpDown && typeof vpDown.worldToPage === 'function' && state.lastInteractedSheetByPane) {
      const hit = vpDown.worldToPage(ptWorld[0], ptWorld[1], pane);
      if (hit && Number.isInteger(hit.sheet) && hit.sheet >= 0) {
        state.lastInteractedSheetByPane[pane] = hit.sheet;
      }
    }
    const tool = state.activeTool || 'pan';

    if (tool !== 'textSelect' && tool !== 'textselect' && tool !== 'pan') {
      const pop = $('textSelectionPopover');
      if (pop) pop.classList.add('hidden');
    }

    const liveAction = typeof toolManager.getLiveNativeAction === 'function' ? toolManager.getLiveNativeAction() : null;
    const isTailEraser = !!(e && (e.buttons === 32 || e.button === 5));
    let effectiveTool = tool;
    if (liveAction && liveAction !== 'none') {
      effectiveTool = liveAction;
    } else if (isTailEraser) {
      effectiveTool = 'eraser';
    } else if (isBarrelButton && liveAction !== 'none') {
      const btn1 = state.stylusButton1Action || 'eraser';
      if (btn1 !== 'none') effectiveTool = btn1;
    }
    const isStylusOverride = effectiveTool !== tool;
    _activeGestureTool = effectiveTool;

    _panState.clickedLink = null;
    if (e.button === 0 && state.studyTapeMode && !isStylusOverride && getViewport()) {
      const pc = getViewport().worldToPage(ptWorld[0], ptWorld[1], pane);
      if (pc && pc.sheet >= 0) {
        const hitTape = studyTape.findStudyTapeAtPageCoord(pc.sheet, pc.px, pc.py);
        if (e.altKey && hitTape) {
          studyTape.deleteStudyTape(hitTape.id);
          _activeGesturePane = null;
          _activeGesturePointerId = null;
          try { wetCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
          return;
        }
        _activeGestureTool = 'studyTape';
        state.studyTapeDraft = { sheet: pc.sheet, x0: pc.px, y0: pc.py, x1: pc.px, y1: pc.py, hitId: hitTape ? hitTape.id : null };
        compositor.redrawAll();
        return;
      }
    }
    if (e.button === 0 && (e.ctrlKey || e.metaKey) && !isStylusOverride) {
      const ctrlLink = links.findLinkAtWorld(ptWorld[0], ptWorld[1], getViewport());
      if (ctrlLink && links.activateLink(ctrlLink, pane, getViewport())) {
        state.hoveredLink = null;
        wetCanvas.style.cursor = '';
        wetCanvas.title = '';
        _activeGesturePane = null;
        _activeGesturePointerId = null;
        try { wetCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
        return;
      }
    }

    if (effectiveTool === 'pan') {
      state.spaceDidPan = false;
      const isRight = (pane === 'right' && getViewport() && getViewport().splitMode);
      if (e.button === 0 && !state.isSpacePressed && getViewport() && Array.isArray(state.studyTapes) && state.studyTapes.length) {
        const pc = getViewport().worldToPage(ptWorld[0], ptWorld[1], pane);
        const hitTape = pc && pc.sheet >= 0 ? studyTape.findStudyTapeAtPageCoord(pc.sheet, pc.px, pc.py) : null;
        if (hitTape) {
          if (e.altKey) studyTape.deleteStudyTape(hitTape.id);
          else studyTape.toggleStudyTapeReveal(hitTape.id);
          _activeGesturePane = null;
          _activeGesturePointerId = null;
          try { wetCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
          return;
        }
      }
      const hitLink = (e.button === 0) ? links.findLinkAtWorld(ptWorld[0], ptWorld[1], getViewport(), pane) : null;

      // Smart Hand: clicking/dragging directly on PDF text selects text
      // (unless holding Space to force-pan, using touch, or clicking a link).
      if (!hitLink && e.button === 0 && !state.isSpacePressed && e.pointerType !== 'touch' && getViewport()) {
        const pageCoord = getViewport().worldToPage(ptWorld[0], ptWorld[1], pane);
        const cachedData = state.pageTextData && state.pageTextData[pageCoord.sheet];
        if (cachedData) {
          const hit = textSelection.findCharAndOffsetAtPageCoord(
            pageCoord.sheet,
            pageCoord.px,
            pageCoord.py,
            { maxDist: 10 }
          );
          if (hit) {
            const now = Date.now();
            _activeGestureTool = 'textSelect';
            const prevAnchor = state.textSelectAnchor;
            const nearPrev = !!(prevAnchor && prevAnchor.sheet === pageCoord.sheet &&
              Math.hypot(e.clientX - (prevAnchor.startX ?? e.clientX), e.clientY - (prevAnchor.startY ?? e.clientY)) < 12);
            const isDouble = nearPrev && (now - prevAnchor.time < 300);
            const isTriple = nearPrev && (now - prevAnchor.time < 600) && prevAnchor.clickCount === 2;
            if (isTriple) {
              state.textSelection = textSelection.expandSelectionToLine(pageCoord.sheet, hit.charIndex);
              state.textSelectAnchor = { sheet: pageCoord.sheet, charIndex: hit.charIndex, startX: e.clientX, startY: e.clientY, time: now, clickCount: 0 };
              state.isSelectingText = false;
              if (state.textSelection) state.selectedTextString = state.textSelection.text;
              compositor.redrawAll();
              updateTextSelectionPopover();
            } else if (isDouble) {
              state.textSelection = textSelection.expandSelectionToWord(pageCoord.sheet, hit.charIndex);
              state.textSelectAnchor = { sheet: pageCoord.sheet, charIndex: hit.charIndex, startX: e.clientX, startY: e.clientY, time: now, clickCount: 2 };
              state.isSelectingText = false;
              if (state.textSelection) state.selectedTextString = state.textSelection.text;
              compositor.redrawAll();
              updateTextSelectionPopover();
            } else {
              textSelection.clearTextSelection();
              state.isSelectingText = true;
              state.textSelectAnchor = { sheet: pageCoord.sheet, charIndex: hit.charIndex, startX: e.clientX, startY: e.clientY, time: now, clickCount: 1 };
              state.textSelection = textSelection.computeTextSelectionRanges(pageCoord.sheet, hit.charIndex, hit.charIndex);
              if (state.textSelection) state.selectedTextString = state.textSelection.text;
              compositor.redrawAll();
              const pop = $('textSelectionPopover');
              if (pop) pop.classList.add('hidden');
            }
            return;
          }
        } else {
          textSelection.ensurePageTextData(pageCoord.sheet);
        }
      }

      if (state.textSelection) {
        textSelection.clearTextSelection();
        state.isSelectingText = false;
        state.textSelectAnchor = null;
        updateTextSelectionPopover();
        compositor.redrawAll();
      }
      _panState = {
        isDown: true,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: getViewport() ? (isRight ? getViewport().rightPanX : getViewport().panX) : 0,
        startPanY: getViewport() ? (isRight ? getViewport().rightPanY : getViewport().panY) : 0,
        pane,
        clickedLink: hitLink,
      };
    } else if (effectiveTool === 'pen' || effectiveTool === 'highlighter') {
      if (typeof toolManager.resetNativeBridge === 'function') toolManager.resetNativeBridge();
      const nativeActive = typeof toolManager.isNativeStylusDown === 'function' && toolManager.isNativeStylusDown();
      if (isPenInput(e) || nativeActive) {
        const downT = typeof toolManager.bridgeTimestampMs === 'function'
          ? toolManager.bridgeTimestampMs(e)
          : (e.timeStamp || performance.now());
        if (typeof toolManager.recordBridgeAnchor === 'function') {
          toolManager.recordBridgeAnchor(e.clientX, e.clientY, downT);
        }
        _prevPenMove = { clientX: e.clientX, clientY: e.clientY, tMs: downT };
      } else {
        _prevPenMove = null;
      }
      penTool.onPenDown(e, ptWorld, pane, getViewport());
    } else if (effectiveTool === 'eraser') {
      eraserTool.onEraserDown(e, ptWorld, pane, getViewport());
    } else if (effectiveTool === 'lasso') {
      lassoTool.onLassoDown(e, ptWorld, screenPt, pane, getViewport());
      if (state.transformMode) updateLassoSelectionPopover();
    } else if (effectiveTool === 'rect' || effectiveTool === 'ellipse' || effectiveTool === 'ruler' || effectiveTool === 'line') {
      shapesTool.onShapeDown(e, ptWorld, pane, getViewport());
    } else if (tool === 'laser') {
      laserTool.onLaserDown(e, ptWorld, pane, getViewport());
    } else if (tool === 'text') {
      textTool.onTextToolClick(e, ptWorld, pane, getViewport());
    } else if (tool === 'textSelect' || tool === 'textselect') {
      const pageCoord = getViewport().worldToPage(ptWorld[0], ptWorld[1]);
      const now = Date.now();
      const cachedData = state.pageTextData && state.pageTextData[pageCoord.sheet];

      const performHit = (data) => {
        if (!data) return;
        const hit = textSelection.findCharAndOffsetAtPageCoord(pageCoord.sheet, pageCoord.px, pageCoord.py, { maxDist: 80 });
        if (hit) {
          const prevAnchor = state.textSelectAnchor;
          const isDouble = prevAnchor && (now - prevAnchor.time < 300) && (prevAnchor.sheet === pageCoord.sheet);
          const isTriple = prevAnchor && (now - prevAnchor.time < 600) && prevAnchor.clickCount === 2;
          if (isTriple) {
            state.textSelection = textSelection.expandSelectionToLine(pageCoord.sheet, hit.charIndex);
            state.textSelectAnchor = { sheet: pageCoord.sheet, charIndex: hit.charIndex, startX: e.clientX, startY: e.clientY, time: now, clickCount: 0 };
            state.isSelectingText = false;
            if (state.textSelection) state.selectedTextString = state.textSelection.text;
            compositor.redrawAll();
            updateTextSelectionPopover();
          } else if (isDouble) {
            state.textSelection = textSelection.expandSelectionToWord(pageCoord.sheet, hit.charIndex);
            state.textSelectAnchor = { sheet: pageCoord.sheet, charIndex: hit.charIndex, startX: e.clientX, startY: e.clientY, time: now, clickCount: 2 };
            state.isSelectingText = false;
            if (state.textSelection) state.selectedTextString = state.textSelection.text;
            compositor.redrawAll();
            updateTextSelectionPopover();
          } else {
            // Single click: clear any previous selection so user can unselect
            textSelection.clearTextSelection();
            state.isSelectingText = true;
            state.textSelectAnchor = { sheet: pageCoord.sheet, charIndex: hit.charIndex, startX: e.clientX, startY: e.clientY, time: now, clickCount: 1 };
            state.textSelection = textSelection.computeTextSelectionRanges(pageCoord.sheet, hit.charIndex, hit.charIndex);
            if (state.textSelection) state.selectedTextString = state.textSelection.text;
            compositor.redrawAll();
            const pop = $('textSelectionPopover');
            if (pop) pop.classList.add('hidden');
          }
        } else {
          // Clicked outside text or on blank page margin: clear selection
          textSelection.clearTextSelection();
          state.isSelectingText = false;
          state.textSelectAnchor = null;
          updateTextSelectionPopover();
        }
      };

      if (cachedData) {
        performHit(cachedData);
      } else {
        state.textSelectPending = { sheet: pageCoord.sheet, px: pageCoord.px, py: pageCoord.py, now, isDown: true, clientX: e.clientX, clientY: e.clientY };
        textSelection.ensurePageTextData(pageCoord.sheet).then(data => {
          if (state.textSelectPending && state.textSelectPending.isDown) {
            performHit(data);
          }
          state.textSelectPending = null;
        });
      }
    }  });

  const moveEvt = ('onpointerrawupdate' in window) ? 'pointerrawupdate' : 'pointermove';
  wetCanvas.addEventListener(moveEvt, e => {
    if (e.pointerType === 'touch' && getViewport() && (getViewport().isPinching || getViewport().gestureOccurred || (getViewport().activeTouches && getViewport().activeTouches.size >= 2))) {
      cancelPendingTouchStroke();
      return;
    }
    const tool = _activeGestureTool || state.activeTool || 'pan';
    // Text selection is display-rate work (character scanning + full redraw):
    // ignore high-frequency raw samples and let the pointermove listener below
    // drive it once per displayed frame.
    if (e.type === 'pointerrawupdate' && (tool === 'textSelect' || tool === 'textselect')) return;
    const coalesced = (state.useCoalescedEvents !== false && typeof e.getCoalescedEvents === 'function')
      ? e.getCoalescedEvents()
      : null;
    const events = (coalesced && coalesced.length) ? coalesced : [e];

    for (let i = 0; i < events.length; i++) {
      const subEvt = events[i];
      const { ptWorld, pane, screenPt } = localXY(subEvt, _activeGesturePane);

      if (state.isErasing) {
        eraserTool.onEraserMove(subEvt, ptWorld, pane, getViewport());
      } else if (tool === 'pan') {
        if (_panState.isDown && getViewport()) {
          const dx = subEvt.clientX - _panState.startClientX;
          const dy = subEvt.clientY - _panState.startClientY;
          getViewport().setPan(_panState.startPanX + dx, _panState.startPanY + dy, _panState.pane);
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
            state.spaceDidPan = true;
          }
        }
      } else if (tool === 'pen' || tool === 'highlighter') {
        const nativeDown = typeof toolManager.isNativeStylusDown === 'function' && toolManager.isNativeStylusDown();
        if (e.buttons === 0 && subEvt.buttons === 0 && !nativeDown) {
          if (state.cur) {
            _prevPenMove = null;
            if (typeof toolManager.resetNativeBridge === 'function') toolManager.resetNativeBridge();
            penTool.onPenUp(subEvt, getViewport());
          }
          continue;
        }
        const curTMs = typeof toolManager.bridgeTimestampMs === 'function'
          ? toolManager.bridgeTimestampMs(subEvt)
          : (subEvt.timeStamp || performance.now());
        const useNativeBridge = isPenInput(e) || nativeDown;
        if (
          state.cur &&
          useNativeBridge &&
          _prevPenMove &&
          typeof toolManager.drainNativeSubSamples === 'function'
        ) {
          // Always drain native 233 Hz sub-samples AND advance _bridgePrevAnchor
          // even across coalesced batches (events.length > 1) so the evdev bridge
          // never goes stale and silently drops back to 60 Hz.
          const subSamples = toolManager.drainNativeSubSamples(null, subEvt.clientX, subEvt.clientY, curTMs);
          for (let k = 0; k < subSamples.length; k++) {
            const subS = subSamples[k];
            const subLoc = localXY(subS, _activeGesturePane);
            penTool.onPenMove(subS, subLoc.ptWorld, subLoc.pane, getViewport(), { render: false, rawEvent: e });
          }
        } else if (state.cur && useNativeBridge && typeof toolManager.recordBridgeAnchor === 'function') {
          toolManager.recordBridgeAnchor(subEvt.clientX, subEvt.clientY, curTMs);
        }
        const isLastInBatch = (i === events.length - 1);
        penTool.onPenMove(subEvt, ptWorld, pane, getViewport(), { render: isLastInBatch, rawEvent: e });
        if (useNativeBridge) {
          _prevPenMove = { clientX: subEvt.clientX, clientY: subEvt.clientY, tMs: curTMs };
        }
      } else if (tool === 'eraser') {
        eraserTool.onEraserMove(subEvt, ptWorld, pane, getViewport());
      } else if (tool === 'lasso') {
        if (state.transformMode || state.lassoPath) {
          lassoTool.onLassoMove(subEvt, ptWorld, screenPt, pane, getViewport());
        } else {
          const handle = overlays.getSelectionHandleAt(screenPt[0], screenPt[1], state, getViewport(), pane);
          wetCanvas.style.cursor = handle ? handle.cursor : '';
        }
      } else if (tool === 'studyTape' && state.studyTapeDraft && getViewport()) {
        const pc = getViewport().worldToPage(ptWorld[0], ptWorld[1], pane);
        if (pc && pc.sheet === state.studyTapeDraft.sheet) {
          state.studyTapeDraft.x1 = pc.px;
          state.studyTapeDraft.y1 = pc.py;
          compositor.redrawAll();
        }
      } else if (tool === 'rect' || tool === 'ellipse' || tool === 'ruler' || tool === 'line') {
        shapesTool.onShapeMove(subEvt, ptWorld, pane, getViewport());
      } else if (tool === 'laser') {
        laserTool.onLaserMove(subEvt, ptWorld, pane, getViewport());
      } else if (tool === 'textSelect' || tool === 'textselect') {
        handleTextSelectDrag(ptWorld);
      }
    }
  });

  // Display-aligned text-selection drags and PDF hyperlink hover hints.
  // `pointerrawupdate` fires far more often than the compositor paints, so
  // both run at display rate on `pointermove`.
  if (moveEvt === 'pointerrawupdate') {
    wetCanvas.addEventListener('pointermove', e => {
      if (e.buttons === 0) updateLinkHover(e);
      if (!isTextSelectTool()) return;
      if (e.pointerType === 'touch' && getViewport() && (getViewport().isPinching || getViewport().gestureOccurred || (getViewport().activeTouches && getViewport().activeTouches.size >= 2))) return;
      if (!state.isSelectingText && !(state.textSelectPending && state.textSelectPending.isDown)) return;
      const { ptWorld } = localXY(e, _activeGesturePane);
      handleTextSelectDrag(ptWorld);
    });
  } else {
    wetCanvas.addEventListener('pointermove', e => {
      if (e.buttons === 0) updateLinkHover(e);
    });
  }

  wetCanvas.addEventListener('pointerleave', () => {
    if (state.hoveredLink) {
      state.hoveredLink = null;
      wetCanvas.style.cursor = '';
      wetCanvas.title = '';
      compositor.redrawAll();
    }
  });

  on('toolChanged', () => {
    if (state.hoveredLink) {
      state.hoveredLink = null;
      compositor.redrawAll();
    }
    wetCanvas.style.cursor = '';
    wetCanvas.title = '';
  });

  wetCanvas.addEventListener('pointerup', e => {
    if (e.pointerType === 'pen' || state.isStylusActive) {
      state.isStylusActive = false;
      state.lastStylusTime = Date.now();
    }
    if (e.pointerType === 'touch' && getViewport() && (getViewport().isPinching || getViewport().gestureOccurred || (getViewport().activeTouches && getViewport().activeTouches.size >= 2))) {
      cancelPendingTouchStroke();
      try { wetCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
      return;
    }
    const tool = _activeGestureTool || state.activeTool || 'pan';

    if (state.isErasing) {
      eraserTool.onEraserUp();
      _activeGestureTool = null;
      if (e.pointerId === _activeGesturePointerId || _activeGesturePointerId == null) {
        _activeGesturePane = null;
        _activeGesturePointerId = null;
      }
      try { wetCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
      return;
    }
    if (e.button === 2 && _activeGestureTool == null) {
      try { wetCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
      // Non-barrel right-click release: handled by contextmenu event
      return;
    }
    if (tool === 'pan') {
      const clickedLink = _panState.clickedLink;
      _panState.isDown = false;
      _panState.clickedLink = null;
      if (clickedLink && !state.spaceDidPan) {
        links.activateLink(clickedLink, _activeGesturePane || 'left', getViewport());
        updateLinkHover(e);
      }
    } else if (tool === 'pen' || tool === 'highlighter') {
      if (
        state.cur &&
        typeof e.clientX === 'number' &&
        typeof e.clientY === 'number' &&
        _prevPenMove &&
        Math.hypot(e.clientX - _prevPenMove.clientX, e.clientY - _prevPenMove.clientY) > 1.0
      ) {
        const { ptWorld: upWorld, pane: upPane } = localXY(e, _activeGesturePane);
        const lastPt = state.cur.points && state.cur.points.length ? state.cur.points[state.cur.points.length - 1] : null;
        const tailEvt = {
          clientX: e.clientX,
          clientY: e.clientY,
          pointerType: e.pointerType || 'pen',
          pressure: (typeof e.pressure === 'number' && e.pressure > 0) ? e.pressure : (lastPt ? lastPt.p : 0.2),
          timeStamp: e.timeStamp || performance.now(),
          buttons: 1,
        };
        penTool.onPenMove(tailEvt, upWorld, upPane, getViewport(), { render: false, rawEvent: e });
      }
      _prevPenMove = null;
      if (typeof toolManager.resetNativeBridge === 'function') toolManager.resetNativeBridge();
      penTool.onPenUp(e, getViewport());
    } else if (tool === 'eraser') {
      if (!state.isErasing) eraserTool.onEraserUp();
    } else if (tool === 'lasso') {
      lassoTool.onLassoUp(e, getViewport());
      updateLassoSelectionPopover();
    } else if (tool === 'studyTape') {
      const draft = state.studyTapeDraft;
      state.studyTapeDraft = null;
      if (draft) {
        const added = studyTape.addStudyTape(draft.sheet, draft.x0, draft.y0, draft.x1, draft.y1);
        if (!added && draft.hitId) {
          studyTape.toggleStudyTapeReveal(draft.hitId);
        } else if (!added) {
          compositor.redrawAll();
        }
      }
    } else if (tool === 'rect' || tool === 'ellipse' || tool === 'ruler' || tool === 'line') {
      shapesTool.onShapeUp(e, getViewport());
    } else if (tool === 'laser') {
      laserTool.onLaserUp();
    } else if (tool === 'textSelect' || tool === 'textselect') {
      if (state.textSelectPending) {
        state.textSelectPending.isDown = false;
      }
      state.isSelectingText = false;
      const anchor = state.textSelectAnchor;
      // If it was a single click without drag (distance < 5px and single character selected):
      if (anchor && anchor.clickCount === 1) {
        const dist = Math.hypot(e.clientX - (anchor.startX || e.clientX), e.clientY - (anchor.startY || e.clientY));
        if (dist < 5 && state.textSelection && state.textSelection.startCharIdx === state.textSelection.endCharIdx) {
          // Pure single click: unselect completely!
          textSelection.clearTextSelection();
        }
      }
      if (state.textSelection && state.textSelection.text && state.textSelection.text.trim()) {
        state.selectedTextString = state.textSelection.text;
        updateTextSelectionPopover();
      } else {
        textSelection.clearTextSelection();
        const pop = $('textSelectionPopover');
        if (pop) pop.classList.add('hidden');
      }
      // A pure click unselects, but its anchor must survive: the next
      // pointerdown reads its time and clickCount to detect a double/triple click.
      if (anchor && anchor.clickCount === 1 && !state.textSelection) {
        state.textSelectAnchor = anchor;
      }
      compositor.redrawAll();
    }
    if (e.pointerId === _activeGesturePointerId || _activeGesturePointerId == null) {
      _activeGesturePane = null;
      _activeGesturePointerId = null;
      _activeGestureTool = null;
    }
    try { wetCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
  });

  wetCanvas.addEventListener('pointercancel', e => {
    cancelPendingTouchStroke();
    try { wetCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
  });

  // Double-click any typed LaTeX equation box to reopen the editor losslessly.
  wetCanvas.addEventListener('dblclick', e => {
    if (state.isWelcomeMode || state.inkLocked || state.studyTapeMode) return;
    const tool = state.activeTool || 'pan';
    if (tool !== 'pan' && tool !== 'lasso') return;
    const vp = getViewport();
    if (!vp) return;
    const { ptWorld, pane } = localXY(e);
    const hit = vp.worldToPage ? vp.worldToPage(ptWorld.x, ptWorld.y, pane) : null;
    if (!hit || hit.sheet == null) return;
    const imgs = state.images || [];
    for (let i = imgs.length - 1; i >= 0; i--) {
      const im = imgs[i];
      if (!im || im.deleted || !im.latex || (im.sheet || 0) !== hit.sheet) continue;
      if (hit.x >= im.x && hit.x <= im.x + im.width && hit.y >= im.y && hit.y <= im.y + im.height) {
        e.preventDefault();
        e.stopPropagation();
        openLatexModal({ editImageObj: im });
        return;
      }
    }
  });

  window.addEventListener('pointermove', e => {
    state._lastPointerScreenPt = [e.clientX, e.clientY];
  });

  window.addEventListener('pointerup', e => {
    if (e.pointerType === 'pen') {
      state.isStylusActive = false;
    }
    if (_activeGesturePointerId != null && e.pointerId !== _activeGesturePointerId) {
      return;
    }
    _prevPenMove = null;
    if (typeof toolManager.resetNativeBridge === 'function') toolManager.resetNativeBridge();
    if (state.cur) {
      penTool.onPenUp(e, getViewport());
    }
    if (state.isErasing && typeof eraserTool.onEraserUp === 'function') {
      eraserTool.onEraserUp();
    }
    if (_panState.isDown) {
      _panState.isDown = false;
    }
    _activeGesturePane = null;
    _activeGesturePointerId = null;
    _activeGestureTool = null;
  });

  window.addEventListener('pointercancel', e => {
    if (_activeGesturePointerId != null && e.pointerId !== _activeGesturePointerId) {
      if (e.pointerType === 'pen') state.isStylusActive = false;
      return;
    }
    cancelPendingTouchStroke();
  });
}
