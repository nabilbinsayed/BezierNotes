/* ============================================================================
 * ui/drawers/pdf-tools.js — Dedicated Left-Sidebar PDF Tools Drawer
 * Shows ONLY tools compatible with the currently open PDF document.
 * ========================================================================== */

import { state, $, emit } from '../../core/state.js';
import * as ipc from '../../core/ipc.js';
import * as documentOps from '../../core/document.js';
import * as compositor from '../../render/compositor.js';
import { computeAnnotatedPages, exportOriginalPdfWithDialog } from '../export-modal.js';
import { openMergePdfStudio, openPageToolsStudio } from '../pdf-tools-studio.js';
import { getGoToPageCallback, getTargetNavPane } from './shared.js';
import { renderThumbnails } from './thumbnails.js';

let _bound = false;

function hasOpenPdf() {
  return !state.isWelcomeMode && Array.isArray(state.pageInfos) && state.pageInfos.length > 0;
}

function activePageIndex() {
  return (state.splitMode && state.drawingPane === 'right')
    ? (state.rightSheet || 0)
    : (state.leftSheet || 0);
}

function isActivePageCanvas() {
  const pi = state.pageInfos && state.pageInfos[activePageIndex()];
  return !!(pi && (pi.canvas || pi.kind === 'canvas'));
}

export function renderPdfToolsDrawer() {
  const emptyEl = $('pdfToolsEmptyState');
  const bodyEl = $('pdfToolsActiveBody');
  const summaryEl = $('pdfToolsDocSummary');
  const rotBtn = /** @type {HTMLButtonElement | null} */ ($('btnPdfToolRotatePage'));
  const dupBtn = /** @type {HTMLButtonElement | null} */ ($('btnPdfToolDuplicatePage'));
  const canvasNote = $('pdfToolsCanvasNote');
  if (!emptyEl || !bodyEl) return;

  const open = hasOpenPdf();
  emptyEl.classList.toggle('hidden', open);
  bodyEl.classList.toggle('hidden', !open);
  if (!open) return;

  const total = state.pageInfos.length;
  const annotated = computeAnnotatedPages().length;
  const pageIdx = activePageIndex();
  const title = state.currentDocTitle
    || (state.currentDocPath ? state.currentDocPath.split(/[\\/]/).pop() : 'Untitled.pdf');
  if (summaryEl) {
    summaryEl.textContent = `${title} · ${total} page${total === 1 ? '' : 's'} · ${annotated} annotated`;
  }

  const isCanvas = isActivePageCanvas();
  if (rotBtn) rotBtn.disabled = isCanvas;
  if (dupBtn) dupBtn.disabled = isCanvas;
  const marginR = /** @type {HTMLButtonElement | null} */ ($('btnPdfToolMarginRight'));
  const marginL = /** @type {HTMLButtonElement | null} */ ($('btnPdfToolMarginLeft'));
  if (marginR) marginR.disabled = isCanvas;
  if (marginL) marginL.disabled = isCanvas;
  if (canvasNote) {
    canvasNote.classList.toggle('hidden', !isCanvas);
  }
  const pageLbl = $('pdfToolsCurrentPageLabel');
  if (pageLbl) {
    pageLbl.textContent = `Current page (${pageIdx + 1} / ${total})`;
  }
}

export function bindPdfToolsDrawerEvents() {
  if (_bound) return;
  _bound = true;

  $('btnPdfToolMerge') && $('btnPdfToolMerge').addEventListener('click', () => {
    openMergePdfStudio({ includeCurrent: true });
  });
  $('btnPdfToolExtract') && $('btnPdfToolExtract').addEventListener('click', () => {
    openPageToolsStudio('extract');
  });
  $('btnPdfToolSplit') && $('btnPdfToolSplit').addEventListener('click', () => {
    openPageToolsStudio('split');
  });
  $('btnPdfToolExportPng') && $('btnPdfToolExportPng').addEventListener('click', () => {
    openPageToolsStudio('png');
  });
  $('btnPdfToolOriginal') && $('btnPdfToolOriginal').addEventListener('click', () => {
    exportOriginalPdfWithDialog();
  });

  $('btnPdfToolInsertPage') && $('btnPdfToolInsertPage').addEventListener('click', () => {
    const btn = $('btnAddPage');
    if (btn) btn.click();
  });
  $('btnPdfToolRotatePage') && $('btnPdfToolRotatePage').addEventListener('click', async () => {
    if (!hasOpenPdf() || isActivePageCanvas()) return;
    const idx = activePageIndex();
    try {
      await ipc.rotatePage(idx, true);
      documentOps.rotatePageAtIndex(idx, true);
      const goToPage = getGoToPageCallback();
      if (typeof goToPage === 'function') goToPage(idx, getTargetNavPane());
      renderThumbnails();
      compositor.scheduleRedrawTiles();
      compositor.redrawAll();
      renderPdfToolsDrawer();
      emit('toast', { message: `Page ${idx + 1} rotated 90°`, type: 'success' });
    } catch (err) {
      emit('toast', { message: 'Failed to rotate page: ' + err, type: 'error' });
    }
  });
  $('btnPdfToolDuplicatePage') && $('btnPdfToolDuplicatePage').addEventListener('click', async () => {
    if (!hasOpenPdf() || isActivePageCanvas()) return;
    const idx = activePageIndex();
    try {
      const res = await ipc.duplicatePage(idx);
      const targetIdx = documentOps.duplicatePageAtIndex(idx, res);
      const goToPage = getGoToPageCallback();
      if (typeof goToPage === 'function' && targetIdx >= 0) goToPage(targetIdx, getTargetNavPane());
      renderThumbnails();
      renderPdfToolsDrawer();
      emit('toast', { message: `Page ${idx + 1} duplicated`, type: 'success' });
    } catch (err) {
      emit('toast', { message: 'Failed to duplicate page: ' + err, type: 'error' });
    }
  });
  $('btnPdfToolOrganizePages') && $('btnPdfToolOrganizePages').addEventListener('click', () => {
    const thumbBtn = $('btnRailThumbnails');
    if (thumbBtn) thumbBtn.click();
  });

  const runExpandMargin = async (side) => {
    if (!hasOpenPdf() || isActivePageCanvas()) return;
    const idx = activePageIndex();
    const pi = state.pageInfos && state.pageInfos[idx];
    const baseW = (pi && (pi.width_pt || pi.width)) || 595.0;
    const delta = Math.round(Math.max(120, Math.min(360, baseW * 0.35)));
    const leftPt = side === 'left' ? delta : 0;
    const rightPt = side === 'right' ? delta : 0;
    try {
      const updated = await ipc.expandPageMargin(idx, leftPt, rightPt);
      documentOps.expandPageMarginAtIndex(idx, leftPt, rightPt, updated && updated.width_pt);
      const goToPage = getGoToPageCallback();
      if (typeof goToPage === 'function') goToPage(idx, getTargetNavPane());
      renderThumbnails();
      compositor.scheduleRedrawTiles();
      compositor.redrawAll();
      renderPdfToolsDrawer();
      emit('toast', {
        message: `Expanded page ${idx + 1} ${side} margin (+${delta} pt)`,
        type: 'success',
      });
    } catch (err) {
      emit('toast', { message: 'Failed to expand page margin: ' + err, type: 'error' });
    }
  };
  $('btnPdfToolMarginRight') && $('btnPdfToolMarginRight').addEventListener('click', () => runExpandMargin('right'));
  $('btnPdfToolMarginLeft') && $('btnPdfToolMarginLeft').addEventListener('click', () => runExpandMargin('left'));
}
