/* ============================================================================
 * main.js — Main Application Bootstrap & UI Wiring for Inkwell
 * Pure lifecycle orchestrator: connects UI controls, commands, viewport & tools.
 * ========================================================================== */

import { state, $, on, emit, emitZoomChanged, warnDurability } from './core/state.js';
import * as commandsModule from './core/commands.js';
import * as documentOps from './core/document.js';
import * as sessions from './core/sessions.js';
import * as clipboard from './core/clipboard.js';
import * as ipc from './core/ipc.js';
import * as latencyModule from './dev/latency.js';
import * as forms from './workspace/forms.js';
import { initFirstRun } from './ui/first-run.js';
import {
  addImagePathsToImagesStudio,
  addPdfPathsToMergeStudio,
  isImagesStudioOpen,
  isMergeStudioOpen,
  openImagesToPdfStudio,
} from './ui/pdf-tools-studio.js';
import { initTheme } from './ui/theme.js';
import { initCustomSelects } from './ui/custom-select.js';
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
  friendlyError,
  handlePdfLoadResult,
  hideOpenProgress,
  loadRecentFiles,
  openPdfWithPasswordFlow,
  renderRecentFiles,
  switchToTab,
} from './app/document-loading.js';
import { bindAllUIEvents, growCanvasForBounds, updatePaneHighlights } from './app/ui-bindings.js';
import { attachKeyboardShortcuts } from './input/keyboard.js';
import { attachPointerHandlers } from './input/pointer-router.js';
import { exportPdfWithDialog, exportWithSelectedOptions, parsePageRangeSpec } from './ui/export-modal.js';
import { checkForExternalChanges, hideExternalChangeBanner, reloadExternalPdf, showExternalChangeBanner } from './ui/external-change.js';
import { updateLassoSelectionPopover, updateTextSelectionPopover } from './ui/popovers.js';
import { cycleReadingMode, initReadingMode, setReadingMode } from './ui/reading-mode.js';
import { initStudyTape } from './ui/study-tape.js';
import { initLatexModal } from './ui/latex-modal.js';
import { initLibraryFolders } from './ui/library.js';
import { renderShortcutsEditor } from './ui/shortcuts-editor.js';
import { getViewport, setViewport } from './app/viewport-ref.js';
import { initAutosave } from './app/autosave.js';
import { journalDocumentChange } from './app/journal-sync.js';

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
  const highlightsCanvas = $('highlights');
  const dryCanvas = $('dry');
  const wetCanvas = $('wet');

  if (typeof window.ViewportManager === 'function') {
    const syncViewportOverlays = () => {
      scrollbar.updateDocScrollbar(_viewport);
      updateTextSelectionPopover();
      updateLassoSelectionPopover();
      forms.positionFormOverlays();
    };
    _viewport = new window.ViewportManager(() => {
      navigation.syncActivePagesFromViewport(_viewport);
      compositor.scheduleFrame({
        tiles: true,
        dry: true,
        afterFrame: syncViewportOverlays,
      });
    });
    setViewport(_viewport);
    _viewport.attachListeners($('stage'));
  }

  compositor.initCompositor({ tilesCanvas, highlightsCanvas, dryCanvas, wetCanvas, viewport: _viewport });
  initAutosave();
  // Notes drawn before the web fonts load use a fallback face; repaint once they arrive.
  preloadNoteFonts(() => {
    compositor.invalidateDryPageCache();
    compositor.redrawAll();
  });
  compositor.resize();

  drawers.setGoToPageCallback((pageIdx, pane) => {
    if (_viewport) sessions.updateActiveDocumentLayout(_viewport, state.pageInfos);
    navigation.goToPage(pageIdx, pane, _viewport);
  });
  drawers.initDrawers();
  annotations.initAnnotations(_viewport);
  signature.initSignatureStudio();
  presentation.initPresentation();

  registerCoreCommands();
  commandsModule.commands.setPersistenceHook(overrides => {
    if (ipc.getInvoke()) {
      ipc.saveKeymap(overrides).catch(err => console.warn('[inkwell] saveKeymap failed:', err));
    }
  });
  if (ipc.getInvoke()) {
    ipc.loadKeymap().then(raw => {
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            commandsModule.commands.applyKeymapOverrides(parsed);
          }
        } catch (err) {
          console.warn('[inkwell] Failed to parse disk keymap.json:', err);
        }
      } else {
        const existing = commandsModule.commands.exportKeymapOverrides();
        if (Object.keys(existing).length > 0) {
          ipc.saveKeymap(existing).catch(() => {});
        }
      }
    }).catch(err => console.warn('[inkwell] loadKeymap failed:', err));
  }
  toolbar.initToolbar(_viewport);
  scrollbar.initDocScrollbar(_viewport);
  radialMenu.initRadialMenu();
  contextMenu.initContextMenu();
  commandPalette.initCommandPalette();

  initTheme();
  initCustomSelects();
  bindAllUIEvents();
  initReadingMode();
  initStudyTape();
  initLatexModal();
  initLibraryFolders({
    onOpenFile: async (pathStr, pageIndex = null) => {
      await openPdfWithPasswordFlow(pathStr);
      if (typeof pageIndex === 'number' && Number.isFinite(pageIndex) && pageIndex >= 0 && _viewport) {
        navigation.goToPage(pageIndex, 'left', _viewport);
      }
    },
  });
  on('settingsModalOpened', () => renderShortcutsEditor());
  on('requestExportSelected', () => exportWithSelectedOptions());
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
    if (payload && (payload.tool === 'pan' || payload.tool === 'textSelect' || payload.tool === 'textselect' || payload.tool === 'highlighter')) {
      textSelection.preloadNearbyPageText(state.leftSheet, _viewport);
    }
    if (payload && payload.tool !== 'lasso') {
      state.lassoPath = null;
    }
    if (payload && payload.tool !== 'pan' && payload.tool !== 'textSelect' && payload.tool !== 'textselect') {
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
    if (state.activeTool === 'pan' || state.activeTool === 'textSelect' || state.activeTool === 'textselect') {
      textSelection.preloadNearbyPageText(payload.pageIndex, _viewport);
    }
    const totalDisplay = $('pageTotalDisplay');
    if (totalDisplay) {
      totalDisplay.textContent = `${payload.totalPages || 1}`;
    }
    const leftTotal = $('leftPanePageTotal');
    const rightTotal = $('rightPanePageTotal');
    const leftTab = sessions.getTabForPane('left');
    const rightTab = sessions.getTabForPane('right');
    const activeTotal = (state.pageInfos || []).length || 1;
    if (leftTotal) leftTotal.textContent = `${(leftTab && leftTab.pageInfos ? leftTab.pageInfos.length : activeTotal) || 1}`;
    if (rightTotal) rightTotal.textContent = `${(rightTab && rightTab.pageInfos ? rightTab.pageInfos.length : activeTotal) || 1}`;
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
    const leftTab = sessions.getTabForPane('left');
    const rightTab = sessions.getTabForPane('right');
    const activeTotal = (state.pageInfos || []).length || 1;
    const leftTotal = $('leftPanePageTotal');
    const rightTotal = $('rightPanePageTotal');
    if (leftTotal) leftTotal.textContent = `${(leftTab && leftTab.pageInfos ? leftTab.pageInfos.length : activeTotal) || 1}`;
    if (rightTotal) rightTotal.textContent = `${(rightTab && rightTab.pageInfos ? rightTab.pageInfos.length : activeTotal) || 1}`;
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
    emitZoomChanged(_viewport);
    if (state.activeDrawer === 'thumbnails') {
      drawers.updateThumbnailActiveCards();
    } else if (state.activeDrawer === 'docinfo') {
      drawers.renderDocInfo();
    }
  });
  let _lastZoomPctText = '';
  on('zoomChanged', payload => {
    const el = $('zoomLevelDisplay');
    if (el && payload && typeof payload.zoom === 'number') {
      const nextText = Math.round(payload.zoom * 100) + '%';
      if (nextText !== _lastZoomPctText) {
        _lastZoomPctText = nextText;
        el.textContent = nextText;
      }
    }
    toolbar.updateZoomMenuActive();
    if (_viewport && _viewport.splitMode) updatePaneHighlights();
  });
  on('selectionChanged', () => {
    updateTextSelectionPopover();
    updateLassoSelectionPopover();
  });
  on('selectionCleared', () => {
    updateTextSelectionPopover();
    updateLassoSelectionPopover();
  });
  on('requestToolSwitch', payload => {
    if (payload && payload.tool) {
      toolManager.setTool(payload.tool, { isUserSwitch: !!payload.isUserSwitch });
    }
  });
  on('requestToolbarSync', () => toolbar.updateToolbarUI());
  on('requestRedraw', () => compositor.scheduleRedrawAll());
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
    journalDocumentChange(evt, {
      ipc,
      journaled,
      forms,
      compositor,
      drawers,
      state,
      viewport: _viewport,
      growCanvasForBounds,
    });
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
  (/** @type {any} */ (window)).toolbar = toolbar;
  window.drawers = drawers;
  window.annotationsPanel = annotations;
  window.signatureStudio = signature;
  window.presentation = presentation;
  (/** @type {any} */ (window)).navigation = navigation;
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
  window.emitZoomChanged = emitZoomChanged;
  window.cycleReadingMode = cycleReadingMode;
  window.setReadingMode = setReadingMode;

  window.addEventListener('pointerdown', e => {
    const target = /** @type {Node | null} */ (e.target);
    const ctxM = $('canvasContextMenu');
    if (ctxM && !ctxM.contains(target) && !ctxM.classList.contains('hidden')) {
      contextMenu.hideContextMenu();
    }
    const propPop = $('propPopover');
    const dockBtn = $('btnDockAddPreset');
    const penBtn = $('btnDockPen');
    const hiBtn = $('btnDockHighlighter');
    const shapesBtn = $('btnDockShapes');
    const isToggleBtn = (dockBtn && dockBtn.contains(target))
      || (penBtn && penBtn.contains(target) && state.activeTool === 'pen')
      || (hiBtn && hiBtn.contains(target) && state.activeTool === 'highlighter')
      || (shapesBtn && shapesBtn.contains(target) && ['rect', 'ellipse', 'line', 'ruler', 'shapes'].includes(state.activeTool));
    if (propPop && !propPop.classList.contains('hidden')) {
      if (!propPop.contains(target) && !isToggleBtn) {
        toolbar.hidePropPopover();
      }
    }
  }, true);

  renderRecentFiles();
  toolbar.syncDocumentChrome();

  // Plan 106 F3: Native Tauri drag-and-drop opens PDFs by real disk path
  // (preserving Save Target, WAL journaling, and Conflict Copy guards).
  if (window.__TAURI__ && window.__TAURI__.event && typeof window.__TAURI__.event.listen === 'function') {
    // Native Linux GTK3 touchpad pinch-to-zoom bridge (pinch_linux.rs).
    window.__TAURI__.event.listen('inkwell://pinch', evt => {
      if (_viewport && evt && evt.payload) {
        _viewport.handleNativePinch(evt.payload);
      }
    }).catch(err => console.warn('[inkwell] pinch listener error:', err));

    window.__TAURI__.event.listen('inkwell://file-drop', async evt => {
      const paths = evt && evt.payload;
      if (!Array.isArray(paths) || paths.length === 0) return;
      if (isMergeStudioOpen()) {
        await addPdfPathsToMergeStudio(paths);
        return;
      }
      if (typeof paths[0] === 'string') {
        openPdfWithPasswordFlow(paths[0]);
      }
    }).catch(err => console.warn('[inkwell] file-drop listener error:', err));

    window.__TAURI__.event.listen('inkwell://image-drop', async evt => {
      const paths = evt && evt.payload;
      if (!Array.isArray(paths) || paths.length === 0) return;
      try {
        if (isImagesStudioOpen()) {
          await addImagePathsToImagesStudio(paths);
          return;
        }
        if (state.isWelcomeMode || !state.pageInfos || state.pageInfos.length === 0) {
          openImagesToPdfStudio();
          await addImagePathsToImagesStudio(paths);
          return;
        }
        const activeSheet = (state.splitMode && state.drawingPane === 'right')
          ? (state.rightSheet || 0)
          : (state.leftSheet || 0);
        let inserted = 0;
        for (const p of paths) {
          if (typeof p !== 'string') continue;
          const dataUrl = await ipc.readDroppedImageDataUrl(p);
          if (dataUrl) {
            const pasted = await clipboard.pasteImageDataUrl(dataUrl, activeSheet, null);
            if (pasted) inserted++;
          }
        }
        if (inserted > 0) {
          toast.showToast(`Inserted ${inserted} dropped image${inserted === 1 ? '' : 's'}`, 'success');
        }
      } catch (err) {
        const msg = String(err || '');
        if (!msg.includes('CANCELLED')) {
          toast.showToast('Image drop failed: ' + msg, 'error');
        }
      }
    }).catch(err => console.warn('[inkwell] image-drop listener error:', err));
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
      const recoveryEntries = await ipc.getCrashRecoverySessions();
      if (recoveryEntries.length > 0) {
        let openedCount = 0;
        let preferredTabId = null;
        for (const entry of recoveryEntries) {
          if (!entry || !entry.path) continue;
          try {
            if (entry.is_blank) {
              const res = await ipc.openPdf(entry.path, {
                newSession: openedCount > 0,
                isRecoveredBlank: true,
              });
              if (res) {
                handlePdfLoadResult(entry.title || 'Untitled Note', null, res);
                state.isDirty = true;
                const activeTab = sessions.getActiveTab();
                if (activeTab) {
                  activeTab.isDirty = true;
                  if (entry.active) preferredTabId = activeTab.id;
                }
                toolbar.updateSaveStatusUI('dirty');
                toolbar.syncDocumentChrome();
                openedCount++;
              }
            } else {
              const reopened = await openPdfWithPasswordFlow(entry.path, entry.title || null, { skipDirtyCheck: true });
              if (reopened) {
                const activeTab = sessions.getActiveTab();
                if (activeTab && entry.active) preferredTabId = activeTab.id;
                openedCount++;
              }
            }
          } catch (entryErr) {
            console.warn('[inkwell] Failed to recover session:', entry.path, entryErr);
          }
        }
        if (openedCount > 0) {
          if (preferredTabId && sessions.getActiveTab()?.id !== preferredTabId) {
            await switchToTab(preferredTabId);
          }
          toast.showToast(
            openedCount === 1
              ? 'Recovered your note from the previous session'
              : `Recovered ${openedCount} notes from the previous session`,
            'info',
          );
          return;
        }
      }
    } catch (e) {
      hideOpenProgress();
      console.warn('[inkwell] Crash recovery check failed:', e);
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

    // Default home page: keep the Welcome screen visible so users can open a
    // PDF, pick a recent document, or click "+ New note" explicitly.
    if (!state.currentDocPath && (!state.pageInfos || state.pageInfos.length === 0)) {
      state.isWelcomeMode = true;
      $('welcomeDropzone')?.classList.remove('hidden');
      renderRecentFiles();
      toolbar.syncDocumentChrome();
    }
  })();
});
