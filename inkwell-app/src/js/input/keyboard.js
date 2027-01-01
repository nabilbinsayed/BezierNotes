/**
 * Global keyboard shortcuts and spring-loaded keys.
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { state, $, on, emit } from '../core/state.js';
import * as commandsModule from '../core/commands.js';
import * as clipboard from '../core/clipboard.js';
import * as compositor from '../render/compositor.js';
import * as toolManager from '../tools/tool-manager.js';
import * as penTool from '../tools/pen.js';
import * as lassoTool from '../tools/lasso.js';
import * as shapesTool from '../tools/shapes.js';
import * as textSelection from '../workspace/text-selection.js';
import * as toast from '../ui/toast.js';
import * as toolbar from '../ui/toolbar.js';
import * as drawers from '../ui/drawers.js';
import * as radialMenu from '../ui/radial-menu.js';
import * as contextMenu from '../ui/context-menu.js';
import { hideHomeView } from '../app/document-loading.js';
import { getViewport } from '../app/viewport-ref.js';

export function attachKeyboardShortcuts() {
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      const modalDismissButtons = [
        ['mergeModal', 'btnCancelMerge', 'btnCloseMergeModal'],
        ['mergePdfStudioModal', 'btnCancelMergeStudio', 'btnCloseMergeStudio'],
        ['imagesToPdfStudioModal', 'btnCancelImagesStudio', 'btnCloseImagesStudio'],
        ['pageToolsStudioModal', 'btnCancelPageToolsStudio', 'btnClosePageToolsStudio'],
        ['confirmDeletePageModal', 'btnConfirmDeletePageCancel'],
        ['confirmCloseModal', 'btnConfirmCloseCancel'],
        ['passwordModal', 'btnCancelPassword', 'btnClosePasswordModal'],
        ['exportModal', 'btnCloseExportModal'],
        ['settingsModal', 'btnCloseSettingsModal'],
        ['shortcutsModal', 'btnCloseShortcutsModal'],
        ['goToPageModal', 'btnCancelGoToPage', 'btnCloseGoToPageModal'],
        ['insertPageModal', 'btnCancelInsertPage', 'btnCloseInsertPageModal'],
        ['signatureModal', 'btnCancelSignature', 'btnCloseSignatureModal'],
        ['cmdPaletteModal'],
      ];
      for (const [id, ...btnIds] of modalDismissButtons) {
        const el = $(id);
        if (el && !el.classList.contains('hidden')) {
          let clicked = false;
          for (const btnId of btnIds) {
            const btn = $(btnId);
            if (btn) {
              btn.click();
              clicked = true;
              break;
            }
          }
          if (!clicked || !el.classList.contains('hidden')) {
            el.classList.add('hidden');
          }
          e.preventDefault();
          return;
        }
      }
      // Esc before lifting the pen reverts a Hold-to-Snap preview to freehand.
      if (state.holdSnappedShape && penTool.revertHoldSnap) {
        if (penTool.revertHoldSnap(getViewport())) {
          e.preventDefault();
          return;
        }
      }

      const propPop = $('propPopover');
      if (propPop && !propPop.classList.contains('hidden')) {
        toolbar.hidePropPopover();
        e.preventDefault();
        return;
      }
      const zoomPop = $('zoomMenuPopover');
      if (zoomPop && !zoomPop.classList.contains('hidden')) {
        toolbar.closeZoomMenu();
        e.preventDefault();
        return;
      }
      const ctxMenu = $('canvasContextMenu');
      if (ctxMenu && !ctxMenu.classList.contains('hidden')) {
        contextMenu.hideContextMenu();
        e.preventDefault();
        return;
      }
      for (const [menuId, triggerId] of [['moreOptionsMenu', 'btnRailMore'], ['newDocMenu', 'btnNewDocMenu']]) {
        const menu = $(menuId);
        if (menu && !menu.classList.contains('hidden')) {
          menu.classList.add('hidden');
          const trigger = $(triggerId);
          if (trigger) trigger.setAttribute('aria-expanded', 'false');
          e.preventDefault();
          return;
        }
      }

      if (state.isWelcomeMode) {
        const activeEl = /** @type {HTMLElement | null} */ (document.activeElement);
        if (activeEl && activeEl.id === 'inputWelcomeFilter') {
          activeEl.blur();
          e.preventDefault();
          return;
        }
        if (hideHomeView()) {
          e.preventDefault();
          return;
        }
      }

      // Dismiss text selection on Escape
      if (state.textSelection || state.selectedTextString) {
        textSelection.clearTextSelection();
        const pop = $('textSelectionPopover');
        if (pop) pop.classList.add('hidden');
        compositor.redrawAll();
        e.preventDefault();
        return;
      }

      if (state.activeDrawer) {
        drawers.closeDrawer();
        e.preventDefault();
        return;
      }

      if (state.selectedStrokes?.length || state.selectedImages?.length || state.selectedTextObjects?.length) {
        state.selectedStrokes = [];
        state.selectedImages = [];
        state.selectedTextObjects = [];
        state.transformMode = null;
        state.lassoPath = null;
        emit('selectionCleared', {});
        compositor.clearWet();
        compositor.redrawAll();
        e.preventDefault();
        return;
      }
    }

    const activeEl = /** @type {HTMLElement | null} */ (document.activeElement);
    const isTyping = activeEl && (
      activeEl.tagName === 'INPUT' ||
      activeEl.tagName === 'TEXTAREA' ||
      activeEl.isContentEditable
    );
    if (isTyping) return;

    // Never fire global single-key or canvas shortcuts behind an open modal or onboarding tour.
    if (document.querySelector('.modal-overlay:not(.hidden), #onboardingTour:not(.hidden)')) {
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === ',') {
      e.preventDefault();
      toolbar.openSettingsModal();
      return;
    }

    if (e.key === '?' || e.key === 'F1') {
      e.preventDefault();
      $('shortcutsModal') && $('shortcutsModal').classList.remove('hidden');
      return;
    }

    if (e.key === 'q' || e.key === 'Q') {
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const pt = state._lastPointerScreenPt || [window.innerWidth / 2, window.innerHeight / 2];
        radialMenu.showRadialMenu(pt[0], pt[1]);
        return;
      }
    }

    if (e.key === 'Shift' || e.key === 'Alt') {
      const vp = getViewport();
      if (state.transformMode) {
        if (e.key === 'Alt') e.preventDefault();
        lassoTool.refreshActiveTransformModifiers(e, vp);
        return;
      }
      if (state.shapeAnchor) {
        if (e.key === 'Alt') e.preventDefault();
        shapesTool.refreshActiveShapeModifiers(e, vp);
        return;
      }
    }

    // Arrow-key nudging (1pt, or 10pt with Shift) when lasso objects are selected
    if (
      !e.ctrlKey && !e.metaKey && !e.altKey &&
      !state.presentationMode &&
      (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !document.querySelector('.modal-overlay:not(.hidden)') &&
      ((state.selectedStrokes && state.selectedStrokes.length > 0) ||
       (state.selectedImages && state.selectedImages.length > 0) ||
       (state.selectedTextObjects && state.selectedTextObjects.length > 0))
    ) {
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
      const dy = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
      if (lassoTool.nudgeSelection(dx, dy, getViewport())) {
        e.preventDefault();
        return;
      }
    }

    if (e.key === ' ' || e.code === 'Space') {
      toolManager.handleSpaceKeyDown(e);
      return;
    }

    // Spring-loaded modifier keys (e.g. holding 'e', 'm', 'v', 'h')
    if (!e.ctrlKey && !e.altKey && !e.metaKey) {
      toolManager.handleSpringKeyDown(e.key);
    }

    const cmd = commandsModule.commands.findMatchingShortcut(e);
    if (cmd) {
      e.preventDefault();
      commandsModule.commands.execute(cmd.id);
    }
  });

  window.addEventListener('keyup', e => {
    if (e.key === 'Shift' || e.key === 'Alt') {
      const vp = getViewport();
      if (state.transformMode) {
        lassoTool.refreshActiveTransformModifiers(e, vp);
        return;
      }
      if (state.shapeAnchor) {
        shapesTool.refreshActiveShapeModifiers(e, vp);
        return;
      }
    }
    if (e.key === ' ' || e.code === 'Space') {
      toolManager.handleSpaceKeyUp(e);
      return;
    }
    toolManager.handleSpringKeyUp(e.key);
  });

  window.addEventListener('blur', () => {
    toolManager.cancelSpringKeys();
    if (typeof window.cancelPendingTouchStroke === 'function') {
      window.cancelPendingTouchStroke();
    }
  });

  window.addEventListener('paste', async e => {
    const activeEl = /** @type {HTMLElement | null} */ (document.activeElement);
    const isTyping = activeEl && (
      activeEl.tagName === 'INPUT' ||
      activeEl.tagName === 'TEXTAREA' ||
      activeEl.isContentEditable
    );
    if (isTyping) return;

    // Do not paste onto the canvas behind an open modal or onboarding tour.
    if (document.querySelector('.modal-overlay:not(.hidden), #onboardingTour:not(.hidden)')) {
      return;
    }

    const activeSheet = getViewport() ? getViewport().getActivePageInView(state.drawingPane || 'left') : 0;
    let targetPagePt = null;
    if (getViewport()) {
      const pl = getViewport().getPageLayout(activeSheet);
      if (pl) {
        const [centerWx, centerWy] = getViewport().screenToWorld(window.innerWidth / 2, window.innerHeight / 2, state.drawingPane || 'left');
        targetPagePt = {
          px: Math.max(50, Math.min(pl.width - 50, centerWx - pl.x)),
          py: Math.max(50, Math.min(pl.height - 50, centerWy - pl.y)),
        };
      }
    }

    const handled = await clipboard.handlePasteEvent(e, activeSheet, targetPagePt);
    if (handled) {
      compositor.redrawAll();
      toast.showToast('Pasted from clipboard', 'info');
    }
  });
}

// ---- Application Bootstrap Lifecycle ----
