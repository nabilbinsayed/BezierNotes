/* ============================================================================
 * main.js — Main Application Bootstrap & UI Wiring for Inkwell
 * Pure lifecycle orchestrator: connects UI controls, commands, viewport & tools.
 * ========================================================================== */

import { state, $, on, emit, warnDurability } from './core/state.js';
import * as commandsModule from './core/commands.js';
import * as documentOps from './core/document.js';
import * as ipc from './core/ipc.js';
import * as latencyModule from './dev/latency.js';
import * as forms from './workspace/forms.js';
import { initFirstRun } from './ui/first-run.js';
import { initUpdates } from './app/updates.js';
import * as compositor from './render/compositor.js';
import * as tiles from './render/tiles.js';
import * as overlays from './render/overlays.js';
import * as toolManager from './tools/tool-manager.js';
import * as penTool from './tools/pen.js';
import * as lassoTool from './tools/lasso.js';
import * as navigation from './workspace/navigation.js';
import * as scrollbar from './workspace/scrollbar.js';
import * as textSelection from './workspace/text-selection.js';
import * as annotations from './workspace/annotations.js';
import * as toast from './ui/toast.js';
import * as toolbar from './ui/toolbar.js';
import * as drawers from './ui/drawers.js';
import * as radialMenu from './ui/radial-menu.js';
import * as contextMenu from './ui/context-menu.js';
import * as commandPalette from './ui/command-palette.js';
import * as signature from './ui/signature.js';
import * as presentation from './ui/presentation.js';
import { preloadNoteFonts } from './core/note-font.js';
import { registerCoreCommands } from './app/commands-registry.js';
import {
  REOPEN_LAST_KEY,
  createNewWhiteboard,
  friendlyError,
  hideOpenProgress,
  loadRecentFiles,
  openPdfWithPasswordFlow,
  renderRecentFiles,
} from './app/document-loading.js';
import { bindAllUIEvents, growCanvasForBounds } from './app/ui-bindings.js';
import { attachKeyboardShortcuts } from './input/keyboard.js';
import { attachPointerHandlers } from './input/pointer-router.js';
import { exportPdfWithDialog, exportWithSelectedOptions, parsePageRangeSpec } from './ui/export-modal.js';
import { checkForExternalChanges, hideExternalChangeBanner, reloadExternalPdf, showExternalChangeBanner } from './ui/external-change.js';
import { updateLassoSelectionPopover, updateTextSelectionPopover } from './ui/popovers.js';
import { cycleReadingMode, initReadingMode, setReadingMode } from './ui/reading-mode.js';
import { renderShortcutsEditor } from './ui/shortcuts-editor.js';
import { getViewport, setViewport } from './app/viewport-ref.js';
import { initAutosave } from './app/autosave.js';

let _viewport = null;

// Journalling is fire-and-forget for latency, never fire-and-ignore.
function journaled(promise, what) {
  if (promise && typeof promise.catch === 'function') {
    promise.catch(err => {
      console.warn(`[inkwell/main] ${what} journal error:`, err);
      warnDurability('Change journal unavailable — unsaved work at risk');
    });
  }
}

window.addEventListener('DOMContentLoaded', async () => {
  const tilesCanvas = $('tiles');
  const dryCanvas = $('dry');
  const wetCanvas = $('wet');

  if (typeof window.ViewportManager === 'function') {
    _viewport = new window.ViewportManager(() => {
      navigation.syncActivePagesFromViewport(_viewport);
      compositor.scheduleRedrawTiles();
      compositor.scheduleRedrawAll();
      scrollbar.updateDocScrollbar(_viewport);
      updateTextSelectionPopover();
      updateLassoSelectionPopover();
      forms.positionFormOverlays();
    });
    setViewport(_viewport);
    _viewport.attachListeners($('stage'));
  }

  compositor.initCompositor({ tilesCanvas, dryCanvas, wetCanvas, viewport: _viewport });
  initAutosave();
  // Notes drawn before the web fonts load use a fallback face; repaint once they arrive.
  preloadNoteFonts(() => {
    compositor.invalidateDryPageCache();
    compositor.redrawAll();
  });
  compositor.resize();

  drawers.setGoToPageCallback((pageIdx, pane) => {
    if (_viewport) _viewport.updateDocumentLayout(state.pageInfos);
    navigation.goToPage(pageIdx, pane, _viewport);
  });
  drawers.initDrawers();
  annotations.initAnnotations(_viewport);
  signature.initSignatureStudio();
  presentation.initPresentation();

  registerCoreCommands();
  toolbar.initToolbar(_viewport);
  scrollbar.initDocScrollbar(_viewport);
  radialMenu.initRadialMenu();
  contextMenu.initContextMenu();
  commandPalette.initCommandPalette();

  bindAllUIEvents();
  initReadingMode();
  window.onSettingsModalOpened = () => renderShortcutsEditor();
  attachPointerHandlers(wetCanvas);
  attachKeyboardShortcuts();
  toolManager.initStylusIntegration();

  window.addEventListener('resize', () => {
    compositor.resize();
    updatePaneHighlights();
  });
  window.addEventListener('scroll', () => compositor.updateStageRect(), { passive: true });

  const stageEl = $('stage');
  if (typeof ResizeObserver !== 'undefined' && stageEl) {
    new ResizeObserver(() => {
      compositor.resize();
      updatePaneHighlights();
    }).observe(stageEl);
  }

  // Passive state listeners
  on('toast', payload => toast.showToast(payload.message, payload.type));
  on('toolChanged', payload => {
    toolbar.updateToolbarUI();
    if (payload && (payload.tool === 'textSelect' || payload.tool === 'textselect' || payload.tool === 'highlighter')) {
      textSelection.preloadNearbyPageText(state.leftSheet, _viewport);
    }
    if (payload && payload.tool !== 'lasso') {
      state.lassoPath = null;
    }
    if (payload && payload.tool !== 'textSelect' && payload.tool !== 'textselect') {
      textSelection.clearTextSelection();
      const pop = $('textSelectionPopover');
      if (pop) pop.classList.add('hidden');
    }
    updateLassoSelectionPopover();
    compositor.clearWet();
    compositor.redrawAll();
  });
  on('historyChanged', () => toolbar.updateUndoRedoUI());
  on('pageChanged', payload => {
    const pageDisplay = $('pageNumDisplay');
    if (pageDisplay) {
      pageDisplay.textContent = `${payload.pageIndex + 1}`;
    }
    const totalDisplay = $('pageTotalDisplay');
    if (totalDisplay) {
      totalDisplay.textContent = `${payload.totalPages || 1}`;
    }
    if (payload.pane === 'right') {
      const rightEl = $('rightPanePageNum');
      if (rightEl) rightEl.textContent = `${payload.pageIndex + 1}`;
    } else {
      const leftEl = $('leftPanePageNum');
      if (leftEl) leftEl.textContent = `${payload.pageIndex + 1}`;
    }
    scrollbar.updateDocScrollbar(_viewport);
  });
  on('activePagesChanged', ({ left, right }) => {
    presentation.updatePresentationHud();
    const leftEl = $('leftPanePageNum');
    if (leftEl) leftEl.textContent = `${(left !== undefined ? left : 0) + 1}`;
    const rightEl = $('rightPanePageNum');
    if (rightEl) rightEl.textContent = `${(right !== undefined ? right : 0) + 1}`;
    const activeSheet = (state.activePane === 'right' && state.splitMode)
      ? (right !== undefined ? right : 0)
      : (left !== undefined ? left : 0);
    const pageDisplay = $('pageNumDisplay');
    if (pageDisplay) pageDisplay.textContent = `${activeSheet + 1}`;
    const totalDisplay = $('pageTotalDisplay');
    if (totalDisplay) totalDisplay.textContent = `${(state.pageInfos || []).length || 1}`;
    const hudPageEl = $('pageNum');
    if (hudPageEl) hudPageEl.textContent = `${activeSheet + 1}`;
    if (state.activeDrawer === 'thumbnails') {
      drawers.updateThumbnailActiveCards();
    } else if (state.activeDrawer === 'docinfo') {
      drawers.renderDocInfo();
    }
  });
  on('activePaneChanged', () => {
    updatePaneHighlights();
    const activeSheet = (state.activePane === 'right' && state.splitMode)
      ? (state.rightSheet || 0)
      : (state.leftSheet || 0);
    const pageDisplay = $('pageNumDisplay');
    if (pageDisplay) pageDisplay.textContent = `${activeSheet + 1}`;
    const hudPageEl = $('pageNum');
    if (hudPageEl) hudPageEl.textContent = `${activeSheet + 1}`;
    if (typeof window.emitZoomChanged === 'function' && _viewport) {
      window.emitZoomChanged(_viewport);
    }
    if (state.activeDrawer === 'thumbnails') {
      drawers.updateThumbnailActiveCards();
    } else if (state.activeDrawer === 'docinfo') {
      drawers.renderDocInfo();
    }
  });
  on('zoomChanged', payload => {
    const el = $('zoomLevelDisplay');
    if (el && payload && typeof payload.zoom === 'number') {
      el.textContent = Math.round(payload.zoom * 100) + '%';
    }
    toolbar.updateZoomMenuActive();
  });
  on('selectionChanged', () => {
    updateTextSelectionPopover();
    updateLassoSelectionPopover();
  });
  on('selectionCleared', () => {
    updateTextSelectionPopover();
    updateLassoSelectionPopover();
  });
  on('documentChanged', evt => {
    toolbar.updateSaveStatusUI('dirty');
    annotations.scheduleAnnotationRefresh();
    const pagesBadge = $('badgeThumbnails');
    if (pagesBadge) pagesBadge.textContent = String((state.pageInfos || []).length || 1);
    if (state.activeDrawer === 'thumbnails' && !state._thumbBadgeTimer) {
      state._thumbBadgeTimer = setTimeout(() => {
        state._thumbBadgeTimer = null;
        drawers.refreshThumbnailBadges();
      }, 450);
    }
    if (!evt) return;
    const type = evt.type;
    const data = evt.payload || {};

    if ((type === 'add_stroke' || type === 'redo_add_stroke') && data.stroke) {
      const s = data.stroke;
      if (!s.bbox && window.Ink && window.Ink.computeStrokeBbox) s.bbox = window.Ink.computeStrokeBbox(s.points || [], s.base_width);
      growCanvasForBounds(s.sheet || 0, s.bbox);
    }

    if (type === 'undo_form_value' || type === 'redo_form_value') {
      forms.applyValue(data.name, data.value, 'form_value_sync');
    }

    if (type && type.endsWith('restyle_shapes')) {
      // Plan 095: journal each restyled shape (commitStroke routes shapes).
      for (const s of (data.strokes || [])) {
        journaled(
          ipc.commitStroke(s.sheet ?? 0, s.kind || 'pen', s.rgb, s.base_width, s.points, s.id),
          type,
        );
      }
      compositor.scheduleRedrawAll();
    } else if (type === 'convert_to_shape' || type === 'redo_convert_to_shape') {
      for (const p of (data.pairs || [])) {
        if (p.before?.id) {
          journaled(ipc.deleteStroke(p.before.id), type);
        }
        const a = p.after;
        if (a) {
          journaled(
            ipc.commitStroke(a.sheet ?? 0, a.kind || 'pen', a.rgb, a.base_width || 1.6, a.points, a.id),
            type,
          );
        }
      }
      compositor.scheduleRedrawAll();
    } else if (type === 'undo_convert_to_shape') {
      for (const p of (data.pairs || [])) {
        if (p.after?.id) {
          journaled(ipc.deleteStroke(p.after.id), type);
        }
        const b = p.before;
        if (b) {
          journaled(
            ipc.commitStroke(b.sheet ?? 0, b.kind || b.tool || 'pen', b.rgb, b.base_width || b.baseWidth || 1.6, b.points, b.id),
            type,
          );
        }
      }
      compositor.scheduleRedrawAll();
    }

    if (type && type.endsWith('replace_annotations')) {
      // A merge or its undo swapped every annotation (Plan 092).
      drawers.renderBookmarks();
      compositor.scheduleRedrawAll();
      ipc.setDocumentDirty(true);
    } else if (type === 'bookmark_change') {
      ipc.setDocumentDirty(true);
    }

    if (type === 'undo_add_stroke') {
      if (data.stroke && data.stroke.id) {
        journaled(ipc.deleteStroke(data.stroke.id), type);
      }
    } else if (type === 'undo_erase_strokes') {
      if (Array.isArray(data.strokes)) {
        for (const s of data.strokes) {
          if (s) {
            journaled(
              ipc.commitStroke(s.sheet, s.kind || s.tool || 'pen', s.rgb, s.base_width || s.baseWidth || 1.6, s.points, s.id),
              type,
            );
          }
        }
      }
      // Fragments created by a partial erase must be withdrawn from the journal.
      for (const f of (data.addedStrokes || [])) {
        if (f && f.id) {
          journaled(ipc.deleteStroke(f.id), `${type} (fragment)`);
        }
      }
    } else if (type === 'redo_add_stroke') {
      if (data.stroke) {
        const s = data.stroke;
        journaled(
          ipc.commitStroke(s.sheet, s.kind || s.tool || 'pen', s.rgb, s.base_width || s.baseWidth || 1.6, s.points, s.id),
          type,
        );
      }
    } else if (type === 'redo_erase_strokes') {
      if (Array.isArray(data.strokes)) {
        for (const s of data.strokes) {
          if (s && s.id) {
            journaled(ipc.deleteStroke(s.id), type);
          }
        }
      }
      // Re-apply the split fragments that the original erase produced.
      for (const f of (data.addedStrokes || [])) {
        if (f) {
          journaled(
            ipc.commitStroke(f.sheet ?? 0, f.kind || 'pen', f.rgb, f.base_width || f.baseWidth || 1.6, f.points, f.id),
            `${type} (fragment)`,
          );
        }
      }
    } else if (type === 'undo_add_image' || type === 'redo_delete_image') {
      if (data.image) journaled(ipc.journalImageMutation('delete', data.image), type);
    } else if (type === 'undo_delete_image' || type === 'redo_add_image') {
      if (data.image) journaled(ipc.journalImageMutation('upsert', data.image), type);
    } else if (type === 'undo_add_text_object' || type === 'redo_delete_text_object') {
      if (data.textObj) journaled(ipc.journalTextMutation('delete', data.textObj), type);
    } else if (type === 'undo_delete_text_object' || type === 'redo_add_text_object') {
      if (data.textObj) journaled(ipc.journalTextMutation('upsert', data.textObj), type);
    } else if (type === 'add_objects' || type === 'undo_delete_objects' || type === 'redo_add_objects') {
      for (const s of (data.strokes || [])) {
        if (s) journaled(ipc.commitStroke(s.sheet ?? 0, s.kind || s.tool || 'pen', s.rgb, s.base_width || s.baseWidth || 1.6, s.points, s.id), type);
      }
      for (const img of (data.images || [])) {
        if (img) journaled(ipc.journalImageMutation('upsert', img), type);
      }
      for (const t of (data.textObjects || [])) {
        if (t) journaled(ipc.journalTextMutation('upsert', t), type);
      }
    } else if (type === 'delete_objects' || type === 'redo_delete_objects' || type === 'undo_add_objects') {
      for (const s of (data.strokes || [])) {
        if (s && s.id) journaled(ipc.deleteStroke(s.id), type);
      }
      for (const img of (data.images || [])) {
        if (img) journaled(ipc.journalImageMutation('delete', img), type);
      }
      for (const t of (data.textObjects || [])) {
        if (t) journaled(ipc.journalTextMutation('delete', t), type);
      }
    } else if (type === 'transform_objects') {
      for (const s of (data.strokes || [])) {
        if (s) journaled(ipc.commitStroke(s.sheet ?? 0, s.kind || s.tool || 'pen', s.rgb, s.base_width || s.baseWidth || 1.6, s.points, s.id), type);
      }
      for (const img of (data.images || [])) {
        if (img) journaled(ipc.journalImageMutation('upsert', img), type);
      }
      for (const t of (data.textObjects || [])) {
        if (t) journaled(ipc.journalTextMutation('upsert', t), type);
      }
    } else if (type === 'undo_transform_objects' || type === 'redo_transform_objects') {
      const isUndo = type === 'undo_transform_objects';
      const strokeList = data.strokes || (isUndo ? data.initialStrokes : data.finalStrokes);
      const imageList = data.images || (isUndo ? data.initialImages : data.finalImages);
      const textList = data.textObjects || (isUndo ? data.initialTextObjects : data.finalTextObjects);

      for (const s of (strokeList || [])) {
        if (s) journaled(ipc.commitStroke(s.sheet ?? 0, s.kind || s.tool || 'pen', s.rgb, s.base_width || s.baseWidth || 1.6, s.points, s.id), type);
      }
      for (const img of (imageList || [])) {
        if (img) journaled(ipc.journalImageMutation('upsert', img), type);
      }
      for (const t of (textList || [])) {
        if (t) journaled(ipc.journalTextMutation('upsert', t), type);
      }
    } else if (type === 'undo_insert_page' || type === 'redo_delete_page') {
      const pIdx = data.pageIndex !== undefined ? data.pageIndex : data.targetIndex;
      if (pIdx !== undefined) {
        ipc.deletePage(pIdx).catch(err => console.warn('[inkwell/main] deletePage ipc error:', err));
      }
      if (_viewport) _viewport.updateDocumentLayout(state.pageInfos);
      drawers.renderThumbnails();
      compositor.redrawAll();
    } else if (type === 'undo_duplicate_page') {
      const pIdx = data.targetIndex !== undefined ? data.targetIndex : data.pageIndex;
      if (pIdx !== undefined) {
        ipc.deletePage(pIdx).catch(err => console.warn('[inkwell/main] deletePage ipc error:', err));
      }
      if (_viewport) _viewport.updateDocumentLayout(state.pageInfos);
      drawers.renderThumbnails();
      compositor.redrawAll();
    } else if (type === 'undo_delete_page' || type === 'redo_insert_page') {
      const pi = data.pageInfo || {};
      const pIdx = data.pageIndex !== undefined ? data.pageIndex : 0;
      if (pi.canvas) {
        ipc.addCanvasPage(pIdx).catch(err => console.warn('[inkwell/main] addCanvasPage ipc error:', err));
      } else {
        ipc.insertBlankPage(pIdx, pi.width_pt || 595.0, pi.height_pt || 842.0).catch(err => console.warn('[inkwell/main] insertBlankPage ipc error:', err));
      }
      if (data.strokes) {
        for (const s of data.strokes) {
          if (s) journaled(ipc.commitStroke(s.sheet ?? 0, s.kind || s.tool || 'pen', s.rgb, s.base_width || s.baseWidth || 1.6, s.points, s.id), type);
        }
      }
      if (data.images) {
        for (const img of data.images) {
          if (img) journaled(ipc.journalImageMutation('upsert', img), type);
        }
      }
      if (data.textObjects) {
        for (const t of data.textObjects) {
          if (t) journaled(ipc.journalTextMutation('upsert', t), type);
        }
      }
      if (_viewport) _viewport.updateDocumentLayout(state.pageInfos);
      drawers.renderThumbnails();
      drawers.renderBookmarks();
      compositor.redrawAll();
    } else if (type === 'redo_duplicate_page') {
      const pi = data.pageInfo || {};
      const pIdx = data.targetIndex !== undefined ? data.targetIndex : 0;
      ipc.insertBlankPage(pIdx, pi.width_pt || 595.0, pi.height_pt || 842.0).catch(err => console.warn('[inkwell/main] redo duplicate insertBlankPage ipc error:', err));
      if (data.clonedStrokes) {
        for (const s of data.clonedStrokes) {
          if (s) journaled(ipc.commitStroke(s.sheet ?? 0, s.kind || s.tool || 'pen', s.rgb, s.base_width || s.baseWidth || 1.6, s.points, s.id), type);
        }
      }
      if (data.clonedImages) {
        for (const img of data.clonedImages) {
          if (img) journaled(ipc.journalImageMutation('upsert', img), type);
        }
      }
      if (data.clonedTexts) {
        for (const t of data.clonedTexts) {
          if (t) journaled(ipc.journalTextMutation('upsert', t), type);
        }
      }
      if (_viewport) _viewport.updateDocumentLayout(state.pageInfos);
      drawers.renderThumbnails();
      compositor.redrawAll();
    } else if (type === 'undo_reorder_page' || type === 'redo_reorder_page') {
      ipc.reorderPages(data.fromIndex, data.toIndex).catch(err => console.warn('[inkwell/main] reorderPages ipc error:', err));
      if (_viewport) _viewport.updateDocumentLayout(state.pageInfos);
      drawers.renderThumbnails();
      compositor.redrawAll();
    } else if (type === 'rotate_page' || type === 'undo_rotate_page' || type === 'redo_rotate_page') {
      if (type !== 'rotate_page') {
        ipc.rotatePage(data.pageIndex, data.clockwise).catch(err => console.warn('[inkwell/main] rotatePage ipc error:', err));
      }
      if (_viewport) _viewport.updateDocumentLayout(state.pageInfos);
      drawers.renderThumbnails();
      compositor.scheduleRedrawTiles();
      compositor.redrawAll();
    }
  });

  // Quit with unsaved changes Tauri event listener
  if (typeof window !== 'undefined' && window.__TAURI__?.event?.listen) {
    window.__TAURI__.event.listen('app-save-and-close', async () => {
      if (state.externalChangePending) {
        toast.showToast(
          'This file changed on disk. Choose Merge, Reload, Keep mine, or Save a copy before quitting.',
          'error',
        );
        return;
      }
      try {
        const saved = await commandsModule.commands.execute('file.save');
        if (saved) {
          if (window.forceCloseWindow) await window.forceCloseWindow();
          else window.close();
        }
      } catch (e) {
        const msg = friendlyError(e);
        if (msg) toast.showToast('Could not save on exit: ' + msg, 'error');
      }
    });

    // A damaged PDF had to be rewritten to save into it; say where the
    // untouched original went.
    window.__TAURI__.event.listen('pdf-repaired', (event) => {
      const backup = String(event?.payload || '');
      const name = backup.split(/[\\/]/).pop() || 'a backup copy';
      toast.showToast(`This PDF was damaged and has been repaired on save. The original is kept as ${name}`, 'warning');
    });

    window.__TAURI__.event.listen('journal-problem', (event) => {
      console.warn('[inkwell/main] journal problem:', event?.payload);
      toast.showToast('Crash protection is not working right now. Saving your document…', 'error');
      // The PDF itself is the only durable copy left: write it now.
      if (state.currentDocPath) commandsModule.commands.execute('file.save', { silent: true, reason: 'journal-problem' });
    });
  }

  // Global compatibility bridges
  window.state = state;
  window.__inkwellForms = forms;
  forms.initForms();
  initFirstRun();
  initUpdates();

  // Local crash log (Plan 098): uncaught errors go to the log file too.
  let _loggedErrors = 0;
  const logError = (message, source) => {
    if (++_loggedErrors > 50 || !ipc.getInvoke()) return;
    ipc.logFrontendError(String(message).slice(0, 4000), source).catch(() => {});
  };
  window.addEventListener('error', e => logError(e.error && e.error.stack ? e.error.stack : e.message, `${e.filename || ''}:${e.lineno || 0}`));
  window.addEventListener('unhandledrejection', e => logError(e.reason && e.reason.stack ? e.reason.stack : e.reason, 'unhandledrejection'));
  // Plan 094: synthetic stylus replay and latency numbers, for test_latency.py
  // and for measuring by hand from the devtools console.
  window.__bezierReplay = async (capture, opts) => (await import('./dev/replay.js')).replay(capture, opts);
  window.__bezierLatency = latencyModule;
  window.commands = commandsModule.commands;
  window.toolManager = toolManager;
  window.documentOps = Object.assign({}, documentOps, {
    addTextObject: (textObj, opts) => documentOps.upsertTextObject(textObj, { recordHistory: true, isNew: true, ...opts }),
    addImage: (imageObj, opts) => documentOps.upsertImage(imageObj, { recordHistory: true, isNew: true, ...opts }),
  });
  window.compositor = compositor;
  window.overlays = overlays;
  window.lassoTool = lassoTool;
  window.penTool = penTool;
  window.toolbar = toolbar;
  window.drawers = drawers;
  window.annotationsPanel = annotations;
  window.signatureStudio = signature;
  window.presentation = presentation;
  window.navigation = navigation;
  window.emit = emit;
  window.getViewport = getViewport;
  window.undo = () => commandsModule.commands.execute('edit.undo');
  window.redo = () => commandsModule.commands.execute('edit.redo');
  window.showToast = toast.showToast;
  window.forceCloseWindow = () => ipc.invokeTauri('force_close_window');
  window.parsePageRangeSpec = parsePageRangeSpec;
  window.checkForExternalChanges = checkForExternalChanges;
  window.reloadExternalPdf = reloadExternalPdf;
  window.showExternalChangeBanner = showExternalChangeBanner;
  window.hideExternalChangeBanner = hideExternalChangeBanner;
  window.exportPdfWithDialog = exportPdfWithDialog;
  window.exportWithSelectedOptions = exportWithSelectedOptions;
  window.scheduleRedrawTiles = compositor.scheduleRedrawTiles;
  window.scheduleRedrawAll = compositor.scheduleRedrawAll;
  window.redrawAll = compositor.redrawAll;
  window.emitZoomChanged = (vp) => {
    if (!vp) return;
    const z = vp.splitMode && vp.activePane === 'right' ? vp.rightZoom : vp.zoom;
    emit('zoomChanged', { zoom: z });
  };
  window.cycleReadingMode = cycleReadingMode;
  window.setReadingMode = setReadingMode;

  window.addEventListener('pointerdown', e => {
    const ctxM = $('canvasContextMenu');
    if (ctxM && !ctxM.contains(e.target) && !ctxM.classList.contains('hidden')) {
      contextMenu.hideContextMenu();
    }
    const propPop = $('propPopover');
    const dockBtn = $('btnDockAddPreset');
    const penBtn = $('btnDockPen');
    const hiBtn = $('btnDockHighlighter');
    const isToggleBtn = (dockBtn && dockBtn.contains(e.target))
      || (penBtn && penBtn.contains(e.target) && state.activeTool === 'pen')
      || (hiBtn && hiBtn.contains(e.target) && state.activeTool === 'highlighter');
    if (propPop && !propPop.classList.contains('hidden')) {
      if (!propPop.contains(e.target) && !isToggleBtn) {
        toolbar.hidePropPopover();
      }
    }
  }, true);

  renderRecentFiles();
  toolbar.syncDocumentChrome();

  // Plan 106 F3: Native Tauri drag-and-drop opens PDFs by real disk path
  // (preserving Save Target, WAL journaling, and Conflict Copy guards).
  if (window.__TAURI__ && window.__TAURI__.event && typeof window.__TAURI__.event.listen === 'function') {
    window.__TAURI__.event.listen('inkwell://file-drop', evt => {
      const paths = evt && evt.payload;
      if (Array.isArray(paths) && paths.length > 0 && typeof paths[0] === 'string') {
        openPdfWithPasswordFlow(paths[0]);
      }
    }).catch(err => console.warn('[inkwell] file-drop listener error:', err));
  }

  // Check for initial file passed via CLI argument or #cRestoreSession setting
  (async () => {
    try {
      const initFile = await ipc.invokeTauri('get_initial_file');
      if (initFile) {
        console.log('[inkwell] Opening initial file from CLI:', initFile);
        const opened = await openPdfWithPasswordFlow(initFile, null, { skipDirtyCheck: true });
        if (opened) return;
      }
    } catch (e) {
      hideOpenProgress();
      console.warn('[inkwell] Failed to check initial file:', e);
    }

    try {
      if (localStorage.getItem(REOPEN_LAST_KEY) === '1') {
        const recents = loadRecentFiles();
        if (recents.length > 0 && recents[0].path) {
          const reopened = await openPdfWithPasswordFlow(recents[0].path, recents[0].title, { skipDirtyCheck: true });
          if (reopened) return;
        }
      }
    } catch (e) {
      console.warn('[inkwell] Reopen last document failed:', e);
    }

    // Auto-initialize a blank note on startup if no document is loaded
    if (!state.currentDocPath && (!state.pageInfos || state.pageInfos.length === 0)) {
      createNewWhiteboard();
    }
  })();
});
