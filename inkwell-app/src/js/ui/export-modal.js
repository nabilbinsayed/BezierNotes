/**
 * The export dialog: page-range parsing, annotated-page detection and the export calls (Plan 085).
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { state, $ } from '../core/state.js';
import * as ipc from '../core/ipc.js';
import * as templates from '../render/templates.js';
import * as annotations from '../workspace/annotations.js';
import * as toast from '../ui/toast.js';
import * as toolbar from '../ui/toolbar.js';
import { friendlyError, openPdfWithPasswordFlow } from '../app/document-loading.js';

export function prepareAllImagesForSave(imagesList = state.images) {
  // Paper templates are now emitted directly as deduplicated vector Form XObjects
  // by inkwell-core from `pageInfos[i].template` (Plan 113 #1) — no 2x PNG rasterization.
  return (imagesList || []).filter(img => !img.deleted && (!img.id || (!img.id.startsWith('template_bg_') && !img.id.startsWith('img_template_bg_'))));
}

/**
 * Parse a user page-range specification into sorted, deduplicated 0-based page
 * indices clamped to the document. Accepts "1-3, 5, 8-10" style input.
 * @param {string} specStr
 * @param {number} totalPages
 * @returns {number[]}
 */
export function parsePageRangeSpec(specStr, totalPages) {
  const total = Math.max(0, Number(totalPages) || 0);
  if (typeof specStr !== 'string' || !specStr.trim()) return [];
  const picked = new Set();
  for (const rawPart of specStr.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const match = part.match(/^(\d+)\s*(?:[-\u2013]\s*(\d+))?$/);
    if (!match) continue;
    let from = parseInt(match[1], 10);
    let to = match[2] !== undefined ? parseInt(match[2], 10) : from;
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    if (from > to) {
      const swap = from;
      from = to;
      to = swap;
    }
    for (let page = from; page <= to; page++) {
      const idx = page - 1;
      if (idx >= 0 && idx < total) picked.add(idx);
    }
  }
  return Array.from(picked).sort((a, b) => a - b);
}

/** Pages that actually carry user annotations (ink, images or text objects). */
export function computeAnnotatedPages() {
  const sheets = new Set();
  for (const s of (state.strokes || [])) {
    if (!s.deleted) sheets.add(s.sheet || 0);
  }
  for (const img of (state.images || [])) {
    if (img.deleted) continue;
    if (img.id && (img.id.startsWith('template_bg_') || img.id.startsWith('img_template_bg_'))) continue;
    sheets.add(img.sheet || 0);
  }
  for (const t of (state.textObjects || [])) {
    if (!t.deleted) sheets.add(t.sheet || 0);
  }
  return Array.from(sheets).sort((a, b) => a - b);
}

export function syncExportCustomInputVisibility() {
  const sel = /** @type {HTMLSelectElement | null} */ ($('exportRangeMode'));
  const input = /** @type {HTMLInputElement | null} */ ($('exportCustomRangeInput'));
  if (!sel || !input) return;
  input.classList.toggle('hidden', sel.value !== 'custom');
  if (sel.value === 'custom') {
    input.setAttribute('aria-hidden', 'false');
  } else {
    input.setAttribute('aria-hidden', 'true');
  }
}

/** Refresh the export modal's labels/hints when it opens or the filter changes. */
export function refreshExportModal() {
  const total = (state.pageInfos || []).length || 1;
  const annotated = computeAnnotatedPages();
  const sel = $('exportRangeMode');
  if (sel) {
    const option = sel.querySelector('option[value="annotated"]');
    if (option) option.textContent = `Annotated Pages Only (${annotated.length})`;
    const currentOption = sel.querySelector('option[value="current"]');
    if (currentOption) currentOption.textContent = `Current Page Only (${(state.leftSheet || 0) + 1})`;
  }
  const hint = $('exportRangeHint');
  if (hint) {
    hint.textContent = `${total} page${total === 1 ? '' : 's'} in this document · ${annotated.length} annotated`;
  }
  syncExportCustomInputVisibility();
}

/** Export the document to a new file without touching the live session. */
export async function exportPdfWithDialog({ selectedPages = null, flatten = false } = {}) {
  try {
    state.isSaving = true;
    toolbar.updateSaveStatusUI('saving');
    const imagesToSave = prepareAllImagesForSave();
    await ipc.exportPdfCustom({
      selectedPages,
      flatten,
      strokes: state.strokes,
      images: imagesToSave,
      texts: state.textObjects,
    });
    toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    toast.showToast(
      flatten ? 'Flattened read-only PDF exported' : 'PDF copy exported successfully',
      'success',
    );
    return true;
  } catch (e) {
    const msg = friendlyError(e);
    if (msg && msg !== 'CANCELLED') toast.showToast('Export failed: ' + msg, 'error');
    toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    return false;
  } finally {
    state.isSaving = false;
  }
}

function resolveSelectedExportPages() {
  const totalPages = (state.pageInfos || []).length || 1;
  const rangeEl = /** @type {HTMLSelectElement | null} */ ($('exportRangeMode'));
  const mode = rangeEl ? rangeEl.value : 'all';
  let selectedPages = null;

  if (mode === 'current') {
    selectedPages = [state.leftSheet || 0];
  } else if (mode === 'annotated') {
    selectedPages = computeAnnotatedPages();
  } else if (mode === 'custom') {
    const customInput = /** @type {HTMLInputElement | null} */ ($('exportCustomRangeInput'));
    selectedPages = parsePageRangeSpec(customInput ? customInput.value : '', totalPages);
  }

  if (Array.isArray(selectedPages) && selectedPages.length === 0) {
    toast.showToast('No pages match the selected export filter', 'warning');
    return { valid: false, selectedPages: null };
  }
  return { valid: true, selectedPages };
}

/** Apply the smart-export controls and dispatch the export. */
export async function exportWithSelectedOptions() {
  const { valid, selectedPages } = resolveSelectedExportPages();
  if (!valid) return false;

  const flattenCb = /** @type {HTMLInputElement | null} */ ($('exportFlattenCheckbox'));
  const flatten = !!(flattenCb && flattenCb.checked);
  $('exportModal') && $('exportModal').classList.add('hidden');
  return exportPdfWithDialog({ selectedPages, flatten });
}

/** Export selected pages as PNG image(s) without mutating the live session. */
export async function exportPagesPngWithDialog({ selectedPages = null, dpi = 200 } = {}) {
  try {
    state.isSaving = true;
    toolbar.updateSaveStatusUI('saving');
    const imagesToSave = prepareAllImagesForSave();
    const res = await ipc.exportPagesPngDialog({
      selectedPages,
      dpi,
      strokes: state.strokes,
      images: imagesToSave,
      texts: state.textObjects,
    });
    toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    const count = res && typeof res.pageCount === 'number' ? res.pageCount : 1;
    toast.showToast(
      count === 1 ? 'Exported page as PNG' : `Exported ${count} pages as PNG`,
      'success',
    );
    return res || true;
  } catch (e) {
    const msg = friendlyError(e);
    if (msg && msg !== 'CANCELLED') toast.showToast('PNG export failed: ' + msg, 'error');
    toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    return false;
  } finally {
    state.isSaving = false;
  }
}

export async function exportPngWithSelectedOptions() {
  const { valid, selectedPages } = resolveSelectedExportPages();
  if (!valid) return false;
  const dpiSel = /** @type {HTMLSelectElement | null} */ ($('exportPngDpiSelect'));
  const dpi = dpiSel ? parseInt(dpiSel.value, 10) || 200 : 200;
  $('exportModal') && $('exportModal').classList.add('hidden');
  return exportPagesPngWithDialog({ selectedPages, dpi });
}

/** Split selected pages into individual 1-page PDF files inside a chosen folder. */
export async function splitPdfIntoFilesWithDialog({ selectedPages = null, flatten = false } = {}) {
  try {
    state.isSaving = true;
    toolbar.updateSaveStatusUI('saving');
    const imagesToSave = prepareAllImagesForSave();
    const res = await ipc.splitPdfIntoFilesDialog({
      selectedPages,
      flatten,
      strokes: state.strokes,
      images: imagesToSave,
      texts: state.textObjects,
    });
    toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    const count = res && typeof res.pageCount === 'number' ? res.pageCount : 0;
    toast.showToast(`Split into ${count} separate PDF file${count === 1 ? '' : 's'}`, 'success');
    return res || true;
  } catch (e) {
    const msg = friendlyError(e);
    if (msg && msg !== 'CANCELLED') toast.showToast('Split PDF failed: ' + msg, 'error');
    toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    return false;
  } finally {
    state.isSaving = false;
  }
}

export async function splitPdfWithSelectedOptions() {
  const { valid, selectedPages } = resolveSelectedExportPages();
  if (!valid) return false;
  const flattenCb = /** @type {HTMLInputElement | null} */ ($('exportFlattenCheckbox'));
  const flatten = !!(flattenCb && flattenCb.checked);
  $('exportModal') && $('exportModal').classList.add('hidden');
  return splitPdfIntoFilesWithDialog({ selectedPages, flatten });
}

/** Merge 2+ PDFs from disk (or append 1+ PDFs onto the active document) and open the result. */
export async function mergePdfsWithDialog({ includeCurrent = false } = {}) {
  if (includeCurrent && (!state.pageInfos || !state.pageInfos.length || state.isWelcomeMode)) {
    toast.showToast('Open a PDF first to append pages to it', 'info');
    return false;
  }
  try {
    const imagesToSave = includeCurrent ? prepareAllImagesForSave() : undefined;
    const res = await ipc.mergePdfsDialog({
      includeCurrent,
      strokes: includeCurrent ? state.strokes : undefined,
      images: imagesToSave,
      texts: includeCurrent ? state.textObjects : undefined,
    });
    if (res && res.path) {
      const srcCount = res.sourceCount || 2;
      const pageCount = res.pageCount || 0;
      toast.showToast(
        `Merged ${srcCount} PDFs (${pageCount} page${pageCount === 1 ? '' : 's'})`,
        'success',
      );
      await openPdfWithPasswordFlow(res.path);
      return res;
    }
    return false;
  } catch (e) {
    const msg = friendlyError(e);
    if (msg && msg !== 'CANCELLED') toast.showToast('Merge failed: ' + msg, 'error');
    return false;
  }
}

/** Convert 1+ PNG/JPEG images into a multi-page PDF and open it immediately. */
export async function imagesToPdfWithDialog() {
  try {
    const res = await ipc.imagesToPdfDialog();
    if (res && res.path) {
      const pageCount = res.pageCount || 1;
      toast.showToast(
        `Created ${pageCount}-page PDF from image${pageCount === 1 ? '' : 's'}`,
        'success',
      );
      await openPdfWithPasswordFlow(res.path);
      return res;
    }
    return false;
  } catch (e) {
    const msg = friendlyError(e);
    if (msg && msg !== 'CANCELLED') toast.showToast('Images to PDF failed: ' + msg, 'error');
    return false;
  }
}

/** Open the Export modal pre-focused on custom page range extraction/splitting. */
export function openSplitExtractModal() {
  if (!state.pageInfos || !state.pageInfos.length || state.isWelcomeMode) {
    toast.showToast('Open a PDF first to split or extract pages', 'info');
    return false;
  }
  const modal = $('exportModal');
  if (!modal) return false;
  refreshExportModal();
  const rangeEl = /** @type {HTMLSelectElement | null} */ ($('exportRangeMode'));
  if (rangeEl) {
    rangeEl.value = 'custom';
    syncExportCustomInputVisibility();
  }
  modal.classList.remove('hidden');
  const input = /** @type {HTMLInputElement | null} */ ($('exportCustomRangeInput'));
  if (input) setTimeout(() => input.focus(), 40);
  return true;
}

/** Export the original pre-annotation PDF bytes without mutating the live session. */
export async function exportOriginalPdfWithDialog() {
  $('exportModal') && $('exportModal').classList.add('hidden');
  try {
    state.isSaving = true;
    toolbar.updateSaveStatusUI('saving');
    const outPath = await ipc.exportOriginalPdfDialog();
    toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    if (outPath) {
      toast.showToast('Original PDF exported successfully', 'success');
      return true;
    }
    return false;
  } catch (e) {
    const msg = friendlyError(e);
    if (msg && msg !== 'CANCELLED') toast.showToast('Export failed: ' + msg, 'error');
    toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    return false;
  } finally {
    state.isSaving = false;
  }
}
