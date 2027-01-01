/**
 * Registration of every palette/shortcut command with the command registry.
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { state, $, on, emit, emitZoomChanged } from '../core/state.js';
import { updatePaneHighlights } from './ui-bindings.js';
import * as history from '../core/history.js';
import * as commandsModule from '../core/commands.js';
import * as documentOps from '../core/document.js';
import * as clipboard from '../core/clipboard.js';
import * as ipc from '../core/ipc.js';
import * as sessions from '../core/sessions.js';
import * as compositor from '../render/compositor.js';
import * as toolManager from '../tools/tool-manager.js';
import * as lassoTool from '../tools/lasso.js';
import * as navigation from '../workspace/navigation.js';
import * as scrollbar from '../workspace/scrollbar.js';
import * as textSelection from '../workspace/text-selection.js';
import * as annotations from '../workspace/annotations.js';
import * as toast from '../ui/toast.js';
import * as toolbar from '../ui/toolbar.js';
import { printDocument } from '../ui/print.js';
import * as popovers from '../ui/popovers.js';
import * as drawers from '../ui/drawers.js';
import * as contextMenu from '../ui/context-menu.js';
import * as commandPalette from '../ui/command-palette.js';
import * as signature from '../ui/signature.js';
import * as presentation from '../ui/presentation.js';
import {
  closeActiveDocument,
  createNewWhiteboard,
  friendlyError,
  openFileTrigger,
  recordRecentFile,
  toggleHomeView,
} from '../app/document-loading.js';
import { getViewport } from '../app/viewport-ref.js';
import { exportOriginalPdfWithDialog, exportPdfWithDialog, prepareAllImagesForSave } from '../ui/export-modal.js';
import { openInsertPageModal, openNewNoteModal } from '../ui/insert-page-modal.js';
import { quickInsertPageWithPrefs } from './ui-bindings.js';
import { cycleReadingMode } from '../ui/reading-mode.js';
import { toggleStudyTapeMode } from '../ui/study-tape.js';
import { openLatexModal } from '../ui/latex-modal.js';
import { toggleTheme } from '../ui/theme.js';
import { hideExternalChangeBanner } from '../ui/external-change.js';
import { noteFlushed } from './autosave.js';
import { toggleLatencyHud } from '../dev/hud.js';

// A manual Ctrl+S may overlap an autosave; the backend orders them.
let _savesInFlight = 0;

export function registerCoreCommands() {
  const reg = commandsModule.commands;

  // File commands
  reg.register({
    id: 'file.open',
    title: 'Open PDF Document',
    category: 'File',
    shortcut: 'Ctrl+O',
    execute: () => openFileTrigger(),
  });

  reg.register({
    id: 'file.newWhiteboard',
    title: 'New Note',
    category: 'File',
    shortcut: 'Ctrl+N',
    execute: () => openNewNoteModal(),
  });

  reg.register({
    id: 'file.insertPage',
    title: 'Insert Page…',
    category: 'Page',
    shortcut: 'Ctrl+Shift+N',
    execute: () => openInsertPageModal(),
  });

  reg.register({
    id: 'file.quickInsertPage',
    title: 'Quick Insert Page (Last Used Style)',
    category: 'Page',
    shortcut: 'Alt+N',
    execute: () => quickInsertPageWithPrefs(),
  });

  async function saveDocumentTarget({ targetPath = null, defaultName = null, silent = false, reason = 'manual', clearExternalBanner = false } = {}) {
    const editSeqAtSnapshot = state.editSeq;
    const docGenerationAtSnapshot = state.docGeneration;
    const sessionIdAtSnapshot = state.activeSessionId;
    _savesInFlight += 1;
    try {
      state.isSaving = true;
      toolbar.updateSaveStatusUI('saving');
      const imagesToSave = prepareAllImagesForSave();
      const savedPath = await ipc.savePdf(targetPath, state.strokes, imagesToSave, state.textObjects, { defaultName, docId: sessionIdAtSnapshot });
      if (state.docGeneration !== docGenerationAtSnapshot) {
        if (savedPath && sessionIdAtSnapshot) {
          const savedTab = sessions.getTab(sessionIdAtSnapshot);
          if (savedTab) {
            savedTab.path = savedPath;
            savedTab.title = savedPath.split(/[\\/]/).pop() || savedTab.title;
            if ((savedTab.editSeq ?? 0) === editSeqAtSnapshot) {
              savedTab.isDirty = false;
            }
            toolbar.syncDocumentChrome();
          }
        }
        return false;
      }
      if (savedPath) {
        if (clearExternalBanner && state.externalChangePending) {
          state.externalChangePending = false;
          hideExternalChangeBanner();
        }
        state.currentDocPath = savedPath;
        state.currentDocTitle = savedPath.split(/[\\/]/).pop();
        state.isDirty = state.editSeq !== editSeqAtSnapshot;
        state.lastSavedAt = Date.now();
        state.lastSaveReason = reason;
        noteFlushed(reason);
        recordRecentFile(savedPath, state.currentDocTitle);
        sessions.syncActiveTabFromState(getViewport());
        toolbar.syncDocumentChrome();
        emit('documentSaved', { path: savedPath, reason });
        toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
        if (!silent) toast.showToast('Document saved successfully', 'success');
        return true;
      }
      toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
      return false;
    } catch (e) {
      if (state.docGeneration !== docGenerationAtSnapshot) {
        return false;
      }
      toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
      const msg = friendlyError(e);
      if (msg && msg !== 'CANCELLED') {
        toast.showToast((silent ? 'Autosave failed: ' : 'Save failed: ') + msg, 'error');
      }
      return false;
    } finally {
      _savesInFlight -= 1;
      state.isSaving = _savesInFlight > 0;
    }
  }

  async function saveBackgroundSplitTab(tab) {
    if (!tab || !tab.id || tab.inkLocked) return false;
    if (!tab.isDirty && tab.path) return false;
    if (tab.externalChangePending) {
      toast.showToast(`"${tab.title || 'Split document'}" changed on disk — switch to its pane to save or reload`, 'warning');
      return false;
    }
    const tabEditSeqAtSnapshot = tab.editSeq ?? 0;
    try {
      const imagesToSave = prepareAllImagesForSave(tab.images || []);
      const savedPath = await ipc.savePdf(
        tab.path || null,
        tab.strokes || [],
        imagesToSave,
        tab.textObjects || [],
        {
          defaultName: tab.path ? null : (tab.title || 'Untitled.pdf'),
          docId: tab.id,
          sourceState: tab,
        },
      );
      if (savedPath) {
        tab.path = savedPath;
        tab.title = savedPath.split(/[\\/]/).pop() || tab.title;
        if ((tab.editSeq ?? 0) === tabEditSeqAtSnapshot) {
          tab.isDirty = false;
        }
        recordRecentFile(savedPath, tab.title);
        toolbar.syncDocumentChrome();
        return true;
      }
      return false;
    } catch (e) {
      const msg = friendlyError(e);
      if (msg && msg !== 'CANCELLED') {
        toast.showToast(`Save failed (${tab.title || 'split pane'}): ` + msg, 'error');
      }
      return false;
    }
  }

  reg.register({
    id: 'file.save',
    title: 'Save Document',
    category: 'File',
    shortcut: 'Ctrl+S',
    // opts.silent: autosave (no toast, never resolves the change-on-disk banner).
    // opts.saveAsCopyName: Save As with this name prefilled (banner "Save a copy").
    execute: async ({ silent = false, reason = 'manual', saveAsCopyName = null } = {}) => {
      const vp = getViewport();
      const leftTab = (vp && vp.splitMode) ? sessions.getTabForPane('left') : null;
      const rightTab = (vp && vp.splitMode) ? sessions.getTabForPane('right') : null;
      const activeId = sessions.getActiveTabId();
      const otherSplitTab = (!silent && !saveAsCopyName && leftTab && rightTab && leftTab.id !== rightTab.id)
        ? (activeId === leftTab.id ? rightTab : leftTab)
        : null;
      const shouldSaveOther = !!(otherSplitTab && !otherSplitTab.inkLocked && (otherSplitTab.isDirty || !otherSplitTab.path));

      const primarySaved = await saveDocumentTarget({
        targetPath: saveAsCopyName ? null : state.currentDocPath,
        defaultName: saveAsCopyName,
        silent: silent || shouldSaveOther,
        reason,
        clearExternalBanner: !silent && !saveAsCopyName,
      });

      if (!shouldSaveOther) return primarySaved;

      const otherSaved = await saveBackgroundSplitTab(otherSplitTab);
      if (!silent) {
        if (primarySaved && otherSaved) {
          toast.showToast('Saved both split-view documents', 'success');
        } else if (primarySaved || otherSaved) {
          toast.showToast('Document saved successfully', 'success');
        }
      }
      return primarySaved || otherSaved;
    },
  });

  reg.register({
    id: 'file.saveAs',
    title: 'Save Document As...',
    category: 'File',
    execute: () => saveDocumentTarget({
      targetPath: null,
      defaultName: state.currentDocTitle || 'Untitled.pdf',
      silent: false,
      reason: 'manual',
      clearExternalBanner: true,
    }),
  });

  reg.register({
    id: 'file.close',
    title: 'Close Document',
    category: 'File',
    shortcut: 'Ctrl+W',
    execute: () => closeActiveDocument(),
  });

  reg.register({
    id: 'file.reveal',
    title: 'Reveal in File Manager',
    category: 'File',
    execute: async () => {
      if (!state.currentDocPath) {
        toast.showToast('Save this document first to reveal it in the file manager.', 'info');
        return;
      }
      try {
        await ipc.revealInFileManager(state.currentDocPath);
      } catch (e) {
        toast.showToast('Could not open file manager: ' + friendlyError(e), 'error');
      }
    },
  });

  reg.register({
    id: 'doc.print',
    title: 'Print Document...',
    category: 'File',
    shortcut: 'Ctrl+P',
    execute: () => printDocument(),
  });

  reg.register({
    id: 'file.exportPdf',
    title: 'Export As New Copy...',
    category: 'File',
    shortcut: 'Ctrl+Shift+S',
    // Non-destructive: writes a copy through the export pipeline, so the live
    // document path, base bytes, WAL and dirty flag are left untouched.
    execute: () => exportPdfWithDialog({ selectedPages: null, flatten: false }),
  });

  reg.register({
    id: 'file.exportOriginal',
    title: 'Export Original PDF (Unannotated)...',
    category: 'File',
    execute: () => exportOriginalPdfWithDialog(),
  });

  reg.register({
    id: 'file.compactPdf',
    title: 'Compact / Optimize PDF…',
    category: 'File',
    execute: async () => {
      if (!state.pageInfos || !state.pageInfos.length) {
        toast.showToast('Open a document first before compacting.', 'info');
        return;
      }
      try {
        const imagesToSave = prepareAllImagesForSave();
        const res = await ipc.compactPdfDialog({
          strokes: state.strokes,
          images: imagesToSave,
          texts: state.textObjects,
        });
        if (res && res.path) {
          const beforeKb = Math.round((res.before_bytes || 0) / 1024);
          const afterKb = Math.round((res.after_bytes || 0) / 1024);
          const savedPct = res.before_bytes > 0
            ? Math.max(0, Math.round(((res.before_bytes - res.after_bytes) * 100) / res.before_bytes))
            : 0;
          const name = res.path.split(/[\\/]/).pop();
          toast.showToast(
            `Saved compacted PDF "${name}" (${beforeKb} KB → ${afterKb} KB, ${savedPct}% smaller)`,
            'success',
          );
        }
      } catch (e) {
        const msg = friendlyError(e);
        if (msg && msg !== 'CANCELLED') {
          toast.showToast('Compact PDF failed: ' + msg, 'error');
        }
      }
    },
  });

  // Edit commands
  reg.register({
    id: 'edit.undo',
    title: 'Undo',
    category: 'Edit',
    shortcut: 'Ctrl+Z',
    canExecute: () => history.canUndo(),
    execute: () => {
      documentOps.performUndo();
      compositor.redrawAll();
      toolbar.updateUndoRedoUI();
    },
  });

  reg.register({
    id: 'edit.redo',
    title: 'Redo',
    category: 'Edit',
    shortcut: ['Ctrl+Y', 'Ctrl+Shift+Z'],
    canExecute: () => history.canRedo(),
    execute: () => {
      documentOps.performRedo();
      compositor.redrawAll();
      toolbar.updateUndoRedoUI();
    },
  });

  reg.register({
    id: 'edit.copy',
    title: 'Copy Selection',
    category: 'Edit',
    shortcut: 'Ctrl+C',
    execute: () => {
      const hasPdfText = !!(state.selectedTextString || (state.textSelection && state.textSelection.text));
      if ((state.activeTool === 'pan' || state.activeTool === 'textSelect' || state.activeTool === 'textselect') && hasPdfText && textSelection.copySelectedPdfText()) {
        return;
      }
      if (clipboard.copySelection()) {
        toast.showToast('Copied to clipboard', 'info');
      }
    },
  });

  reg.register({
    id: 'edit.copySvg',
    title: 'Copy Selection as SVG (Obsidian / Vector)',
    category: 'Edit',
    shortcut: 'Ctrl+Alt+C',
    execute: () => {
      clipboard.copySelectionAsSvg();
    },
  });

  reg.register({
    id: 'edit.cut',
    title: 'Cut Selection',
    category: 'Edit',
    shortcut: 'Ctrl+X',
    execute: () => {
      if (clipboard.cutSelection()) {
        compositor.redrawAll();
        toast.showToast('Cut to clipboard', 'info');
      }
    },
  });

  reg.register({
    id: 'edit.convertToShape',
    title: 'Convert Selection to Parametric Shape',
    category: 'Edit',
    execute: () => {
      const sel = state.selectedStrokes || [];
      const created = documentOps.convertStrokesToShapes(sel);
      if (!created.length) {
        toast.showToast('No selected ink stroke matched a geometric shape', 'info');
        return;
      }
      state.selectedStrokes = sel.filter(s => s && !s.deleted).concat(created);
      popovers.updateLassoSelectionPopover();
      compositor.redrawAll();
      toast.showToast(`Converted ${created.length} stroke${created.length === 1 ? '' : 's'} to parametric shape`, 'success');
    },
  });

  reg.register({
    id: 'edit.paste',
    title: 'Paste',
    category: 'Edit',
    shortcut: 'Ctrl+V',
    execute: async () => {
      if (!state.pageInfos || !state.pageInfos.length) return;
      const vp = getViewport();
      const pane = state.drawingPane || 'left';
      const ctxTarget = contextMenu.getLastContextMenuTarget();
      const activeSheet = (ctxTarget && typeof ctxTarget.sheet === 'number')
        ? ctxTarget.sheet
        : (vp ? vp.getActivePageInView(pane) : 0);

      let targetPagePt = null;
      if (ctxTarget && ctxTarget.worldPt && vp) {
        const pl = vp.getPageLayout(activeSheet, pane);
        if (pl) {
          targetPagePt = {
            px: ctxTarget.worldPt[0] - pl.x,
            py: ctxTarget.worldPt[1] - pl.y,
          };
        }
      }

      const pasted = await clipboard.pasteFromSystemClipboard(activeSheet, targetPagePt);
      if (pasted) {
        compositor.redrawAll();
        toast.showToast('Pasted from clipboard', 'info');
      } else if (clipboard.hasClipboardContent()) {
        if (clipboard.pasteClipboard(activeSheet, 16, targetPagePt)) {
          compositor.redrawAll();
          toast.showToast('Pasted objects', 'info');
        }
      }
      if (ctxTarget) {
        contextMenu.clearLastContextMenuTarget();
      }
    },
  });

  reg.register({
    id: 'edit.duplicate',
    title: 'Duplicate Selection',
    category: 'Edit',
    shortcut: 'Ctrl+D',
    execute: () => {
      const activeSheet = getViewport() ? getViewport().getActivePageInView(state.drawingPane || 'left') : 0;
      if (clipboard.duplicateSelection(activeSheet)) {
        compositor.redrawAll();
      }
    },
  });

  reg.register({
    id: 'edit.delete',
    title: 'Delete Selection',
    category: 'Edit',
    shortcut: ['Delete', 'Backspace'],
    execute: () => {
      if (clipboard.deleteSelection()) {
        compositor.redrawAll();
      }
    },
  });

  reg.register({
    id: 'edit.selectAll',
    title: 'Select All on Page',
    category: 'Edit',
    shortcut: 'Ctrl+A',
    execute: () => {
      if (state.activeTool !== 'lasso') {
        toolManager.setTool('lasso');
        toolbar.updateToolbarUI();
      }
      if (state.activeTool === 'lasso') {
        lassoTool.selectAllOnCurrentPage(getViewport());
      }
    },
  });

  // Tool commands
  reg.register({ id: 'tool.pen', title: 'Fountain Pen', category: 'Tools', shortcut: 'P', execute: () => { toolManager.setTool('pen'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.highlighter', title: 'Highlighter', category: 'Tools', shortcut: 'M', execute: () => { toolManager.setTool('highlighter'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.eraser', title: 'Eraser', category: 'Tools', shortcut: 'E', execute: () => { toolManager.setTool('eraser'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.lasso', title: 'Lasso Select', category: 'Tools', shortcut: 'V', execute: () => { toolManager.setTool('lasso'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.rect', title: 'Rectangle Shape', category: 'Tools', shortcut: 'R', execute: () => { toolManager.setTool('rect'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.ellipse', title: 'Ellipse Shape', category: 'Tools', shortcut: 'O', execute: () => { toolManager.setTool('ellipse'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.line', title: 'Line / Ruler', category: 'Tools', shortcut: 'L', execute: () => { toolManager.setTool('line'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.shapes', title: 'Shapes Toggle', category: 'Tools', execute: () => {
    if (state.activeTool === 'rect') toolManager.setTool('ellipse');
    else if (state.activeTool === 'ellipse') toolManager.setTool('line');
    else toolManager.setTool('rect');
    toolbar.updateToolbarUI();
  } });
  reg.register({ id: 'tool.text', title: 'Sticky Note', category: 'Tools', shortcut: 'T', execute: () => { toolManager.setTool('text'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.textSelect', title: 'Text Selection', category: 'Tools', shortcut: 'S', execute: () => { toolManager.setTool('textSelect'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.laser', title: 'Laser Pointer', category: 'Tools', shortcut: 'K', execute: () => { toolManager.setTool('laser'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.pan', title: 'Hand / Pan Canvas', category: 'Tools', shortcut: 'H', execute: () => { toolManager.setTool('pan'); toolbar.updateToolbarUI(); } });
  reg.register({ id: 'tool.palette', title: 'Ink Color & Width Palette', category: 'Tools', shortcut: 'C', execute: () => { toolbar.togglePropPopover(); } });
  reg.register({ id: 'tool.signature', title: 'Signature & Stamp Studio', category: 'Tools', shortcut: 'I', execute: () => signature.openSignatureStudio('draw') });

  // Navigation commands
  reg.register({
    id: 'nav.nextPage',
    title: 'Next Page',
    category: 'Navigation',
    shortcut: ['PageDown', 'ArrowRight', ']'],
    execute: () => {
      const isRight = getViewport() && getViewport().splitMode && (state.drawingPane === 'right');
      const curSheet = isRight ? (state.rightSheet || 0) : (state.leftSheet || 0);
      navigation.goToPage(curSheet + 1, isRight ? 'right' : 'left', getViewport());
    },
  });

  reg.register({
    id: 'nav.prevPage',
    title: 'Previous Page',
    category: 'Navigation',
    shortcut: ['PageUp', 'ArrowLeft', '['],
    execute: () => {
      const isRight = getViewport() && getViewport().splitMode && (state.drawingPane === 'right');
      const curSheet = isRight ? (state.rightSheet || 0) : (state.leftSheet || 0);
      navigation.goToPage(curSheet - 1, isRight ? 'right' : 'left', getViewport());
    },
  });

  reg.register({
    id: 'nav.goToPage',
    title: 'Go to Page...',
    category: 'Navigation',
    shortcut: 'Ctrl+G',
    execute: () => {
      toolbar.openGoToPageModal();
    },
  });

  reg.register({
    id: 'nav.back',
    title: 'Navigate Back',
    category: 'Navigation',
    shortcut: 'Alt+ArrowLeft',
    execute: () => navigation.navBack(getViewport()),
  });

  reg.register({
    id: 'nav.forward',
    title: 'Navigate Forward',
    category: 'Navigation',
    shortcut: 'Alt+ArrowRight',
    execute: () => navigation.navForward(getViewport()),
  });

  reg.register({
    id: 'nav.search',
    title: 'Find in Document',
    category: 'Navigation',
    shortcut: 'Ctrl+F',
    execute: () => {
      drawers.openDrawer('search');
      const input = /** @type {HTMLInputElement | null} */ ($('drawerSearchInput'));
      if (input) {
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
      }
    },
  });

  reg.register({
    id: 'nav.searchNext',
    title: 'Next Search Match',
    category: 'Navigation',
    shortcut: 'F3',
    execute: () => drawers.nextSearchMatch(),
  });

  reg.register({
    id: 'nav.searchPrev',
    title: 'Previous Search Match',
    category: 'Navigation',
    shortcut: 'Shift+F3',
    execute: () => drawers.prevSearchMatch(),
  });

  // View commands
  reg.register({
    id: 'view.toggleSplit',
    title: 'Toggle Split View',
    category: 'View',
    shortcut: ['Ctrl+\\', 'Alt+S'],
    execute: () => {
      if (getViewport()) {
        const vp = getViewport();
        const entering = !vp.splitMode;
        const n = (state.pageInfos && state.pageInfos.length) || 1;
        let targetRightSheet = state.rightSheet || 0;
        if (entering) {
          sessions.setSplitPaneTab('left', null, vp);
          sessions.setSplitPaneTab('right', null, vp);
          vp.clearRightDocumentLayout();
          vp.updateDocumentLayout(state.pageInfos || []);
          targetRightSheet = Math.min(n - 1, (state.leftSheet || 0) + 1);
          state.rightSheet = targetRightSheet;
        } else {
          // If the user was focused on the right pane (e.g., separate-PDF split),
          // keep them on the page they were viewing in the active tab.
          if (state.drawingPane === 'right' || state.activePane === 'right') {
            state.leftSheet = Math.max(0, Math.min(n - 1, state.rightSheet || 0));
          } else {
            state.leftSheet = Math.max(0, Math.min(n - 1, state.leftSheet || 0));
          }
          state.drawingPane = 'left';
          state.activePane = 'left';
          vp.activePane = 'left';
          sessions.setSplitPaneTab('left', null, vp);
          sessions.setSplitPaneTab('right', null, vp);
          vp.clearRightDocumentLayout();
          vp.updateDocumentLayout(state.pageInfos || []);
        }
        vp.toggleSplitMode();
        state.splitMode = vp.splitMode;
        if (entering) {
          state.rightSheet = targetRightSheet;
        }
        compositor.updateStageRect();
        const stageR = compositor.getStageRect();
        if (typeof navigation !== 'undefined' && navigation.fitPageInPanes) {
          if (vp.splitMode) {
            const leftTab = sessions.getTabForPane('left');
            const rightTab = sessions.getTabForPane('right');
            const leftInfos = (leftTab && leftTab.pageInfos) || state.pageInfos;
            const rightInfos = (rightTab && rightTab.pageInfos) || state.pageInfos;
            const rightIdx = (rightTab && leftTab && rightTab.id !== leftTab.id) ? 0 : targetRightSheet;
            navigation.fitPageInPanes(
              vp,
              stageR,
              leftInfos ? leftInfos[state.leftSheet || 0] : null,
              rightInfos ? rightInfos[rightIdx] : null
            );
          } else {
            navigation.fitPageInPanes(
              vp,
              stageR,
              state.pageInfos ? state.pageInfos[state.leftSheet || 0] : null,
              null
            );
          }
        }
        compositor.invalidateDryPageCache();
        toolbar.syncDocumentChrome();
        if (typeof navigation !== 'undefined' && navigation.syncActivePagesFromViewport) {
          navigation.syncActivePagesFromViewport(vp);
        }
        $('btnRailSplit') && $('btnRailSplit').classList.toggle('active', getViewport().splitMode);
        $('btnZoomSplit') && $('btnZoomSplit').classList.toggle('active', getViewport().splitMode);
        const divider = $('splitDivider');
        if (divider) {
          if (getViewport().splitMode) {
            divider.classList.remove('hidden');
            divider.style.left = `${((getViewport().splitRatio || 0.5) * 100).toFixed(2)}%`;
          } else {
            divider.classList.add('hidden');
          }
        }
        const cluster = $('splitPageNavCluster');
        if (cluster) {
          if (getViewport().splitMode) cluster.classList.remove('hidden');
          else cluster.classList.add('hidden');
        }
        const leftEl = $('leftPanePageNum');
        if (leftEl) leftEl.textContent = `${(state.leftSheet || 0) + 1}`;
        const rightEl = $('rightPanePageNum');
        if (rightEl) rightEl.textContent = `${(state.rightSheet || 0) + 1}`;
        updatePaneHighlights();
        compositor.scheduleRedrawTiles();
        compositor.redrawAll();
      }
    },
  });

  reg.register({
    id: 'view.swapSplitPanes',
    title: 'Swap Split Panes',
    category: 'View',
    shortcut: 'Alt+Shift+S',
    execute: () => {
      const vp = getViewport();
      if (!vp || !vp.splitMode) return;
      compositor.updateStageRect();
      const leftB = vp.getPaneBounds('left');
      const rightB = vp.getPaneBounds('right');
      const midY = (vp.stageH || 600) / 2;
      const [leftCenterWx] = vp.screenToWorld(leftB.x + leftB.width / 2, midY, 'left');
      const [rightCenterWx] = vp.screenToWorld(rightB.x + rightB.width / 2, midY, 'right');

      const prevLeftZoom = vp.zoom;
      const prevRightZoom = vp.rightZoom;
      const prevLeftPanY = vp.panY;
      const prevRightPanY = vp.rightPanY;
      const prevLeftSheet = state.leftSheet || 0;
      const prevRightSheet = state.rightSheet || 0;

      sessions.swapSplitPanes(vp);

      state.leftSheet = prevRightSheet;
      state.rightSheet = prevLeftSheet;
      vp.zoom = prevRightZoom;
      vp.rightZoom = prevLeftZoom;
      vp.panX = vp.clampPanX(leftB.x + leftB.width / 2 - rightCenterWx * vp.zoom, 'left');
      vp.panY = vp.clampPanY(prevRightPanY, 'left');
      vp.rightPanX = vp.clampPanX(rightB.x + rightB.width / 2 - leftCenterWx * vp.rightZoom, 'right');
      vp.rightPanY = vp.clampPanY(prevLeftPanY, 'right');

      const nextPane = (state.drawingPane === 'right' || state.activePane === 'right') ? 'left' : 'right';
      state.drawingPane = nextPane;
      state.activePane = nextPane;
      vp.activePane = nextPane;

      compositor.invalidateDryPageCache();
      toolbar.syncDocumentChrome();
      updatePaneHighlights();
      emit('activePagesChanged', { left: state.leftSheet, right: state.rightSheet });
      emit('activePaneChanged', { pane: nextPane });
      emitZoomChanged(vp);
      compositor.scheduleRedrawTiles();
      compositor.redrawAll();
    },
  });

  reg.register({
    id: 'view.home',
    title: 'Home / Library & PDF Tools',
    category: 'View',
    shortcut: 'Alt+H',
    execute: () => toggleHomeView(),
  });

  reg.register({
    id: 'view.toggleFullscreen',
    title: 'Toggle Fullscreen',
    category: 'View',
    shortcut: 'F11',
    execute: () => toolbar.toggleFullscreen(),
  });

  reg.register({
    id: 'help.showOnboarding',
    title: 'Show Getting Started Guide',
    category: 'Help',
    execute: async () => {
      const fr = await import('../ui/first-run.js');
      fr.showOnboardingGuide();
    },
  });

  reg.register({
    id: 'help.about',
    title: 'About BezierNotes',
    category: 'Help',
    execute: () => toolbar.openSettingsModal('tabAbout'),
  });

  reg.register({
    id: 'help.checkUpdates',
    title: 'Check for Updates',
    category: 'Help',
    execute: async () => {
      const status = await (await import('./updates.js')).checkForUpdates({ force: true });
      if (status && !status.configured && !status.unsupportedReason) {
        toast.showToast(`Automatic updates aren't set up in this build (version ${status.current}).`, 'info');
      }
      return status;
    },
  });

  reg.register({
    id: 'help.openLogs',
    title: 'Open Logs Folder',
    category: 'Help',
    execute: async () => {
      try {
        const dir = await ipc.openLogsFolder();
        if (dir) toast.showToast(`Logs are in ${dir}`, 'info');
      } catch (err) {
        toast.showToast('Could not open the logs folder: ' + err, 'error');
      }
    },
  });

  reg.register({
    id: 'help.copyDiagnostics',
    title: 'Copy Diagnostic Info',
    category: 'Help',
    execute: async () => {
      try {
        const info = await ipc.diagnosticInfo();
        const text = `${info || ''}WebView: ${navigator.userAgent}\n`;
        const copied = await clipboard.writeTextToClipboard(text);
        if (!copied) throw new Error('Clipboard unavailable');
        toast.showToast('Diagnostic info copied: paste it into your bug report.', 'success');
        return text;
      } catch (err) {
        toast.showToast('Could not copy diagnostic info: ' + err, 'error');
        return null;
      }
    },
  });

  reg.register({
    id: 'page.addCanvas',
    title: 'Add Canvas Page (Infinite)',
    category: 'Pages',
    execute: async () => (await import('./ui-bindings.js')).addCanvasPage(),
  });

  reg.register({
    id: 'drawer.pdfTools',
    title: 'Open PDF Tools Sidebar',
    category: 'PDF Tools',
    execute: () => drawers.toggleDrawer('pdftools'),
  });

  reg.register({
    id: 'pdf.merge',
    title: 'Merge PDFs Studio…',
    category: 'PDF Tools',
    execute: async () => (await import('../ui/pdf-tools-studio.js')).openMergePdfStudio({ includeCurrent: false }),
  });

  reg.register({
    id: 'pdf.append',
    title: 'Append PDF to Current Document…',
    category: 'PDF Tools',
    execute: async () => (await import('../ui/pdf-tools-studio.js')).openMergePdfStudio({ includeCurrent: true }),
  });

  reg.register({
    id: 'pdf.imagesToPdf',
    title: 'Images to PDF Studio…',
    category: 'PDF Tools',
    execute: async () => (await import('../ui/pdf-tools-studio.js')).openImagesToPdfStudio(),
  });

  reg.register({
    id: 'pdf.splitExtract',
    title: 'Split / Extract Pages Studio…',
    category: 'PDF Tools',
    execute: async () => (await import('../ui/pdf-tools-studio.js')).openPageToolsStudio('extract'),
  });

  reg.register({
    id: 'pdf.splitFiles',
    title: 'Split Pages into Individual PDFs…',
    category: 'PDF Tools',
    execute: async () => (await import('../ui/pdf-tools-studio.js')).openPageToolsStudio('split'),
  });

  reg.register({
    id: 'pdf.exportPng',
    title: 'Export Pages as PNG Studio…',
    category: 'PDF Tools',
    execute: async () => (await import('../ui/pdf-tools-studio.js')).openPageToolsStudio('png'),
  });

  reg.register({
    id: 'view.latencyHud',
    title: 'Ink Latency HUD',
    category: 'View',
    shortcut: 'Ctrl+Shift+L',
    execute: () => toggleLatencyHud(),
  });

  reg.register({
    id: 'view.presentation',
    title: 'Presentation Mode',
    category: 'View',
    shortcut: 'F5',
    execute: () => presentation.togglePresentation(),
  });

  reg.register({
    id: 'view.zoomIn',
    title: 'Zoom In',
    category: 'View',
    shortcut: ['Ctrl+=', 'Ctrl+Shift+=', 'Ctrl++'],
    execute: () => {
      if (getViewport()) {
        const pane = (getViewport().splitMode && (state.drawingPane || getViewport().activePane)) ? (state.drawingPane || getViewport().activePane) : 'left';
        const bounds = compositor.paneBounds(pane);
        getViewport().zoomIn([bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], pane);
        emitZoomChanged(getViewport());
      }
    },
  });

  reg.register({
    id: 'view.zoomOut',
    title: 'Zoom Out',
    category: 'View',
    shortcut: 'Ctrl+-',
    execute: () => {
      if (getViewport()) {
        const pane = (getViewport().splitMode && (state.drawingPane || getViewport().activePane)) ? (state.drawingPane || getViewport().activePane) : 'left';
        const bounds = compositor.paneBounds(pane);
        getViewport().zoomOut([bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], pane);
        emitZoomChanged(getViewport());
      }
    },
  });

  reg.register({
    id: 'view.fitPage',
    title: 'Fit Page to Window',
    category: 'View',
    shortcut: 'Ctrl+0',
    execute: () => {
      if (getViewport() && state.pageInfos && state.pageInfos.length) {
        const pane = (getViewport().splitMode && (state.drawingPane || getViewport().activePane)) ? (state.drawingPane || getViewport().activePane) : 'left';
        const curSheet = (pane === 'right' && getViewport().splitMode) ? (state.rightSheet || 0) : (state.leftSheet || 0);
        const pi = state.pageInfos[curSheet] || state.pageInfos[0];
        getViewport().fitPage(pi.width_pt, pi.height_pt, pane);
        emitZoomChanged(getViewport());
      }
    },
  });

  reg.register({
    id: 'view.fitWidth',
    title: 'Fit Width to Window',
    category: 'View',
    shortcut: 'Ctrl+9',
    execute: () => {
      if (getViewport() && state.pageInfos && state.pageInfos.length) {
        const pane = (getViewport().splitMode && (state.drawingPane || getViewport().activePane)) ? (state.drawingPane || getViewport().activePane) : 'left';
        const curSheet = (pane === 'right' && getViewport().splitMode) ? (state.rightSheet || 0) : (state.leftSheet || 0);
        const pi = state.pageInfos[curSheet] || state.pageInfos[0];
        getViewport().fitWidth(pi.width_pt, pane);
        emitZoomChanged(getViewport());
      }
    },
  });

  reg.register({
    id: 'view.cycleReadingMode',
    title: 'Cycle PDF Reading Mode (Normal / Dark / Sepia)',
    category: 'View',
    shortcut: 'Ctrl+Shift+D',
    execute: () => cycleReadingMode(),
  });

  reg.register({
    id: 'view.dockBottom',
    title: 'Toolbar Position: Bottom',
    category: 'View',
    execute: () => toolbar.setDockPosition('bottom', { persist: true, announce: true }),
  });

  reg.register({
    id: 'view.dockTop',
    title: 'Toolbar Position: Top',
    category: 'View',
    execute: () => toolbar.setDockPosition('top', { persist: true, announce: true }),
  });

  reg.register({
    id: 'view.dockLeft',
    title: 'Toolbar Position: Left',
    category: 'View',
    execute: () => toolbar.setDockPosition('left', { persist: true, announce: true }),
  });

  reg.register({
    id: 'view.dockRight',
    title: 'Toolbar Position: Right',
    category: 'View',
    execute: () => toolbar.setDockPosition('right', { persist: true, announce: true }),
  });

  function applyLayoutMode(mode, { announce = true } = {}) {
    const vp = getViewport();
    const normalized = ['continuous', 'single', 'facing'].includes(mode) ? mode : 'continuous';
    state.layoutMode = normalized;
    if (vp && typeof vp.setLayoutMode === 'function') {
      vp.setLayoutMode(normalized, state.pageInfos);
      if (state.pageInfos && state.pageInfos.length) {
        compositor.updateStageRect();
        navigation.fitPageInPanes(
          vp,
          compositor.getStageRect(),
          state.pageInfos[state.leftSheet || 0],
          vp.splitMode ? state.pageInfos[state.rightSheet || 0] : null,
        );
      }
      scrollbar.updateDocScrollbar(vp);
    } else {
      try {
        localStorage.setItem('inkwell.layoutMode', normalized);
      } catch (_) {}
    }
    emit('layoutModeChanged', { mode: normalized });
    toolbar.syncLayoutModeUI();
    compositor.scheduleRedrawTiles();
    compositor.redrawAll();
    if (announce) {
      const names = {
        continuous: 'Continuous Scroll',
        single: 'Single Page Focus',
        facing: 'Two-Page Spread',
      };
      toast.showToast(`Page Layout: ${names[normalized] || normalized}`, 'info');
    }
    return normalized;
  }

  reg.register({
    id: 'view.layoutContinuous',
    title: 'Page Layout: Continuous Scroll',
    category: 'View',
    execute: () => applyLayoutMode('continuous'),
  });

  reg.register({
    id: 'view.layoutSingle',
    title: 'Page Layout: Single Page Focus',
    category: 'View',
    execute: () => applyLayoutMode('single'),
  });

  reg.register({
    id: 'view.layoutFacing',
    title: 'Page Layout: Two-Page Spread',
    category: 'View',
    execute: () => applyLayoutMode('facing'),
  });

  reg.register({
    id: 'view.cycleLayout',
    title: 'Cycle Page Layout Mode (Continuous / Spread / Single)',
    category: 'View',
    execute: () => {
      const order = ['continuous', 'facing', 'single'];
      const cur = state.layoutMode || 'continuous';
      const next = order[(order.indexOf(cur) + 1) % order.length];
      return applyLayoutMode(next);
    },
  });

  reg.register({
    id: 'input.toggleTabletPaneLock',
    title: 'Toggle Lock Stylus Area to Active Split Pane',
    category: 'Input',
    execute: () => {
      const next = toolManager.setTabletPaneLock(!state.tabletPaneLock);
      const cb = /** @type {HTMLInputElement | null} */ ($('cTabletPaneLock'));
      if (cb) cb.checked = next;
      toast.showToast(
        next
          ? 'Stylus tablet area locked to active split pane'
          : 'Stylus tablet area spans full window',
        'info',
      );
      return next;
    },
  });

  reg.register({
    id: 'view.toggleAnnotations',
    title: 'Annotations & Review Panel',
    category: 'View',
    shortcut: 'Ctrl+Shift+A',
    execute: () => drawers.toggleDrawer('annotations'),
  });

  reg.register({
    id: 'view.toggleTheme',
    title: 'Toggle Light / Dark Theme',
    category: 'View',
    execute: () => toggleTheme(),
  });

  reg.register({
    id: 'view.studyTape',
    title: 'Study Tape (Active Recall Overlay)',
    category: 'Study',
    shortcut: 'Alt+T',
    execute: () => toggleStudyTapeMode(),
  });

  reg.register({
    id: 'insert.latexMath',
    title: 'Insert LaTeX Equation',
    category: 'Insert',
    shortcut: 'Alt+M',
    execute: () => openLatexModal(),
  });

  const expandCurrentPageMargin = async (side) => {
    const pageIdx = state.leftSheet || 0;
    const pi = state.pageInfos && state.pageInfos[pageIdx];
    if (!pi || pi.canvas) {
      toast.showToast('Margin expansion is available on PDF pages only.', 'info');
      return;
    }
    if (state.inkLocked) {
      toast.showToast(typeof state.inkLocked === 'string' ? state.inkLocked : 'Document is locked for editing.', 'error');
      return;
    }
    const delta = Math.round(Math.max(120, Math.min(360, (pi.width_pt || 595) * 0.35)));
    const leftPt = side === 'left' ? delta : 0;
    const rightPt = side === 'right' ? delta : 0;
    try {
      const dims = await ipc.expandPageMargin(pageIdx, leftPt, rightPt);
      const newW = Array.isArray(dims) && Number.isFinite(dims[0]) ? dims[0] : (pi.width_pt || 595) + delta;
      documentOps.expandPageMarginAtIndex(pageIdx, leftPt, rightPt, newW);
      toast.showToast(`Expanded ${side} margin on page ${pageIdx + 1}`, 'success');
    } catch (e) {
      toast.showToast('Could not expand margin: ' + friendlyError(e), 'error');
    }
  };

  reg.register({
    id: 'page.expandMarginRight',
    title: 'Expand Page Right Margin (+Note Strip)',
    category: 'Page',
    execute: () => expandCurrentPageMargin('right'),
  });

  reg.register({
    id: 'page.expandMarginLeft',
    title: 'Expand Page Left Margin (+Note Strip)',
    category: 'Page',
    execute: () => expandCurrentPageMargin('left'),
  });

  // Modal commands
  reg.register({
    id: 'modal.commandPalette',
    title: 'Command Palette',
    category: 'General',
    shortcut: ['Ctrl+K', 'Ctrl+Shift+P'],
    execute: () => commandPalette.openCommandPalette(),
  });

  reg.register({
    id: 'modal.preferences',
    title: 'Preferences',
    category: 'General',
    shortcut: 'Ctrl+,',
    execute: () => toolbar.openSettingsModal(),
  });

  reg.register({
    id: 'modal.shortcuts',
    title: 'Keyboard Shortcuts',
    category: 'General',
    shortcut: ['?', 'F1'],
    execute: () => {
      $('shortcutsModal') && $('shortcutsModal').classList.remove('hidden');
    },
  });
}
