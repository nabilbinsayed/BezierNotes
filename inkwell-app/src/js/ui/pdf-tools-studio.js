/**
 * ui/pdf-tools-studio.js — Interactive visual studios for PDF Tools:
 *   1. Merge PDFs Studio (cover thumbnails, drag & button reorder, per-PDF page ranges)
 *   2. Images to PDF Studio (thumbnails, live 90° rotation, drag & button reorder, page layout)
 *   3. Visual Split / Extract / PNG Export Studio (live clickable page grid, Shift+Click range,
 *      quick presets, synced custom range input, Flatten & DPI pixel preview)
 *
 * All dynamic labels/filenames are rendered with textContent (no innerHTML XSS sinks).
 */

import { state, $, emit } from '../core/state.js';
import * as ipc from '../core/ipc.js';
import * as toast from './toast.js';
import {
  computeAnnotatedPages,
  exportPagesPngWithDialog,
  exportPdfWithDialog,
  parsePageRangeSpec,
  prepareAllImagesForSave,
  splitPdfIntoFilesWithDialog,
} from './export-modal.js';
import { drawThumbnailCanvas } from './drawers/thumbnails.js';
import {
  friendlyError,
  handlePdfLoadResult,
  hideOpenProgress,
  openPdfWithPasswordFlow,
  showOpenProgress,
} from '../app/document-loading.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function makeSvg(paths, size = 15, strokeWidth = 2) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function hasOpenDocument() {
  return !state.isWelcomeMode && Array.isArray(state.pageInfos) && state.pageInfos.length > 0;
}

/** Format a sorted 0-based page index list back into compact 1-based range text (e.g. "1-3, 5, 8-10"). */
export function formatPageIndicesToSpec(indices) {
  if (!Array.isArray(indices) || indices.length === 0) return '';
  const sorted = Array.from(new Set(indices.filter(n => Number.isInteger(n) && n >= 0))).sort((a, b) => a - b);
  if (!sorted.length) return '';
  const parts = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      parts.push(start === prev ? `${start + 1}` : `${start + 1}-${prev + 1}`);
      start = sorted[i];
      prev = sorted[i];
    }
  }
  parts.push(start === prev ? `${start + 1}` : `${start + 1}-${prev + 1}`);
  return parts.join(', ');
}

// ============================================================================
// 1. MERGE PDFs STUDIO
// ============================================================================

/** @type {Array<{id: string, kind: 'current'|'path', path: string|null, name: string, pageCount: number, fileSize: number, thumbnailDataUrl: string|null, pageRange: string}>} */
let _mergeItems = [];
let _mergeDragIdx = -1;
let _mergeBound = false;
let _mergeBusy = false;

function uid(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function countPagesForMergeItem(item) {
  const raw = (item.pageRange || '').trim();
  if (!raw || raw.toLowerCase() === 'all') return item.pageCount || 0;
  const parsed = parsePageRangeSpec(raw, item.pageCount || 0);
  return parsed.length;
}

function renderMergeStudio() {
  const list = $('mergeStudioList');
  const empty = $('mergeStudioEmpty');
  const summary = $('mergeStudioSummary');
  const confirmBtn = /** @type {HTMLButtonElement | null} */ ($('btnMergeStudioRun'));
  const addCurBtn = $('btnMergeStudioAddCurrent');
  if (!list) return;

  const hasCurrentAlready = _mergeItems.some(it => it.kind === 'current');
  if (addCurBtn) {
    addCurBtn.classList.toggle('hidden', !hasOpenDocument() || hasCurrentAlready);
  }

  list.textContent = '';
  if (_mergeItems.length === 0) {
    if (empty) empty.classList.remove('hidden');
  } else {
    if (empty) empty.classList.add('hidden');
    const frag = document.createDocumentFragment();
    _mergeItems.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = 'studio-item-card';
      card.draggable = true;
      card.dataset.index = String(idx);

      card.addEventListener('dragstart', e => {
        _mergeDragIdx = idx;
        card.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(idx));
        }
      });
      card.addEventListener('dragend', () => {
        _mergeDragIdx = -1;
        card.classList.remove('dragging');
        list.querySelectorAll('.studio-item-card').forEach(el => el.classList.remove('drag-target'));
      });
      card.addEventListener('dragover', e => {
        e.preventDefault();
        if (_mergeDragIdx !== -1 && _mergeDragIdx !== idx) {
          card.classList.add('drag-target');
        }
      });
      card.addEventListener('dragleave', () => card.classList.remove('drag-target'));
      card.addEventListener('drop', e => {
        e.preventDefault();
        card.classList.remove('drag-target');
        if (_mergeDragIdx !== -1 && _mergeDragIdx !== idx) {
          const [moved] = _mergeItems.splice(_mergeDragIdx, 1);
          _mergeItems.splice(idx, 0, moved);
          renderMergeStudio();
        }
      });

      const orderBadge = document.createElement('span');
      orderBadge.className = 'studio-order-badge';
      orderBadge.textContent = String(idx + 1);

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'studio-thumb-box';
      if (item.thumbnailDataUrl) {
        const img = document.createElement('img');
        img.src = item.thumbnailDataUrl;
        img.alt = `Cover preview of ${item.name}`;
        img.className = 'studio-thumb-img';
        thumbWrap.appendChild(img);
      } else {
        thumbWrap.appendChild(makeSvg(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'], 20, 1.8));
      }

      const info = document.createElement('div');
      info.className = 'studio-item-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'studio-item-name-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'studio-item-name';
      nameEl.textContent = item.name;
      nameEl.title = item.path || item.name;
      nameRow.appendChild(nameEl);

      if (item.kind === 'current') {
        const tag = document.createElement('span');
        tag.className = 'studio-pill-badge accent';
        tag.textContent = 'Open PDF';
        nameRow.appendChild(tag);
      }

      const meta = document.createElement('div');
      meta.className = 'studio-item-meta';
      const sizeStr = formatBytes(item.fileSize);
      meta.textContent = `${item.pageCount} page${item.pageCount === 1 ? '' : 's'}${sizeStr ? ` · ${sizeStr}` : ''}`;

      const rangeRow = document.createElement('div');
      rangeRow.className = 'studio-item-range-row';
      const rangeLbl = document.createElement('span');
      rangeLbl.className = 'studio-range-label';
      rangeLbl.textContent = 'Pages:';
      const rangeInput = document.createElement('input');
      rangeInput.type = 'text';
      rangeInput.className = 'studio-range-input';
      rangeInput.placeholder = `All (1–${item.pageCount || 1})`;
      rangeInput.value = item.pageRange || '';
      rangeInput.setAttribute('aria-label', `Page range for ${item.name}`);
      rangeInput.addEventListener('input', () => {
        item.pageRange = rangeInput.value;
        updateMergeSummary();
      });
      rangeRow.appendChild(rangeLbl);
      rangeRow.appendChild(rangeInput);

      info.appendChild(nameRow);
      info.appendChild(meta);
      info.appendChild(rangeRow);

      const controls = document.createElement('div');
      controls.className = 'studio-item-controls';

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'studio-icon-btn';
      upBtn.title = 'Move up';
      upBtn.setAttribute('aria-label', `Move ${item.name} up`);
      upBtn.disabled = idx === 0;
      upBtn.appendChild(makeSvg(['m18 15-6-6-6 6'], 15));
      upBtn.addEventListener('click', () => {
        if (idx > 0) {
          const tmp = _mergeItems[idx - 1];
          _mergeItems[idx - 1] = _mergeItems[idx];
          _mergeItems[idx] = tmp;
          renderMergeStudio();
        }
      });

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'studio-icon-btn';
      downBtn.title = 'Move down';
      downBtn.setAttribute('aria-label', `Move ${item.name} down`);
      downBtn.disabled = idx === _mergeItems.length - 1;
      downBtn.appendChild(makeSvg(['m6 9 6 6 6-6'], 15));
      downBtn.addEventListener('click', () => {
        if (idx < _mergeItems.length - 1) {
          const tmp = _mergeItems[idx + 1];
          _mergeItems[idx + 1] = _mergeItems[idx];
          _mergeItems[idx] = tmp;
          renderMergeStudio();
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'studio-icon-btn danger';
      delBtn.title = 'Remove';
      delBtn.setAttribute('aria-label', `Remove ${item.name}`);
      delBtn.appendChild(makeSvg(['M18 6 6 18', 'M6 6l12 12'], 14));
      delBtn.addEventListener('click', () => {
        _mergeItems.splice(idx, 1);
        renderMergeStudio();
      });

      controls.appendChild(upBtn);
      controls.appendChild(downBtn);
      controls.appendChild(delBtn);

      card.appendChild(orderBadge);
      card.appendChild(thumbWrap);
      card.appendChild(info);
      card.appendChild(controls);
      frag.appendChild(card);
    });
    list.appendChild(frag);
  }

  updateMergeSummary();
  if (confirmBtn) {
    confirmBtn.disabled = _mergeBusy || _mergeItems.length < 2;
  }
  if (summary && _mergeItems.length === 0) {
    summary.textContent = 'Add at least 2 PDFs to merge';
  }
}

function updateMergeSummary() {
  const summary = $('mergeStudioSummary');
  const confirmBtn = /** @type {HTMLButtonElement | null} */ ($('btnMergeStudioRun'));
  const totalPages = _mergeItems.reduce((acc, it) => acc + countPagesForMergeItem(it), 0);
  if (summary) {
    if (_mergeItems.length === 0) {
      summary.textContent = 'Add at least 2 PDFs to merge';
    } else if (_mergeItems.length === 1) {
      summary.textContent = `1 PDF (${totalPages} pages) — add 1 more PDF to merge`;
    } else {
      summary.textContent = `${_mergeItems.length} PDFs · ${totalPages} total page${totalPages === 1 ? '' : 's'} · Drag or use arrows to reorder`;
    }
  }
  if (confirmBtn) {
    confirmBtn.disabled = _mergeBusy || _mergeItems.length < 2 || totalPages === 0;
  }
}

async function addCurrentDocToMergeStudio() {
  if (!hasOpenDocument()) return;
  if (_mergeItems.some(it => it.kind === 'current')) return;
  try {
    const prev = await ipc.inspectCurrentPdfPreview();
    if (prev) {
      _mergeItems.unshift({
        id: uid('cur'),
        kind: 'current',
        path: null,
        name: prev.name || state.currentDocTitle || 'Current Document.pdf',
        pageCount: prev.pageCount || (state.pageInfos ? state.pageInfos.length : 1),
        fileSize: prev.fileSize || 0,
        thumbnailDataUrl: prev.thumbnailDataUrl || null,
        pageRange: '',
      });
      renderMergeStudio();
    }
  } catch (err) {
    // Fallback without backend thumbnail (e.g. smoke test stub)
    _mergeItems.unshift({
      id: uid('cur'),
      kind: 'current',
      path: null,
      name: state.currentDocTitle || 'Current Document.pdf',
      pageCount: (state.pageInfos && state.pageInfos.length) || 1,
      fileSize: 0,
      thumbnailDataUrl: null,
      pageRange: '',
    });
    renderMergeStudio();
  }
}

async function pickAndAddPdfsToMergeStudio() {
  try {
    const picked = await ipc.pickPdfFilesWithPreviews();
    if (!Array.isArray(picked) || picked.length === 0) return;
    for (const p of picked) {
      _mergeItems.push({
        id: uid('pdf'),
        kind: 'path',
        path: p.path || null,
        name: p.name || 'Document.pdf',
        pageCount: p.pageCount || 1,
        fileSize: p.fileSize || 0,
        thumbnailDataUrl: p.thumbnailDataUrl || null,
        pageRange: '',
      });
    }
    renderMergeStudio();
  } catch (err) {
    const msg = friendlyError(err);
    if (msg && msg !== 'CANCELLED') toast.showToast('Could not add PDFs: ' + msg, 'error');
  }
}

async function runMergeStudio() {
  if (_mergeBusy || _mergeItems.length < 2) return;
  _mergeBusy = true;
  renderMergeStudio();
  try {
    const hasCurrent = _mergeItems.some(it => it.kind === 'current');
    const res = await ipc.mergeOrderedPdfsDialog({
      items: _mergeItems.map(it => ({
        kind: it.kind,
        path: it.path,
        pageRange: (it.pageRange || '').trim() || null,
      })),
      strokes: hasCurrent ? state.strokes : undefined,
      images: hasCurrent ? prepareAllImagesForSave() : undefined,
      texts: hasCurrent ? state.textObjects : undefined,
    });
    if (res && res.path) {
      closeMergeStudio();
      toast.showToast(
        `Merged ${res.sourceCount || _mergeItems.length} PDFs (${res.pageCount || 0} pages)`,
        'success',
      );
      await openPdfWithPasswordFlow(res.path, null, { forceReload: true });
    }
  } catch (err) {
    const msg = friendlyError(err);
    if (msg && msg !== 'CANCELLED') toast.showToast('Merge failed: ' + msg, 'error');
  } finally {
    _mergeBusy = false;
    renderMergeStudio();
  }
}

export function closeMergeStudio() {
  const modal = $('mergePdfStudioModal');
  if (modal) modal.classList.add('hidden');
}

function ensureMergeStudioBound() {
  if (_mergeBound) return;
  _mergeBound = true;
  const modal = $('mergePdfStudioModal');
  $('btnCloseMergeStudio') && $('btnCloseMergeStudio').addEventListener('click', closeMergeStudio);
  $('btnCancelMergeStudio') && $('btnCancelMergeStudio').addEventListener('click', closeMergeStudio);
  $('btnMergeStudioAddFiles') && $('btnMergeStudioAddFiles').addEventListener('click', pickAndAddPdfsToMergeStudio);
  $('btnMergeStudioAddCurrent') && $('btnMergeStudioAddCurrent').addEventListener('click', addCurrentDocToMergeStudio);
  $('btnMergeStudioRun') && $('btnMergeStudioRun').addEventListener('click', runMergeStudio);
  if (modal) {
    modal.addEventListener('click', e => {
      if (e.target === modal) closeMergeStudio();
    });
  }
}

export function isMergeStudioOpen() {
  const modal = $('mergePdfStudioModal');
  return !!(modal && !modal.classList.contains('hidden'));
}

export async function addPdfPathsToMergeStudio(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return false;
  try {
    const previews = await ipc.inspectPdfPathsWithPreviews(paths);
    if (!Array.isArray(previews) || previews.length === 0) return false;
    for (const p of previews) {
      _mergeItems.push({
        id: uid('pdf'),
        kind: 'path',
        path: p.path || null,
        name: p.name || 'Document.pdf',
        pageCount: p.pageCount || 1,
        fileSize: p.fileSize || 0,
        thumbnailDataUrl: p.thumbnailDataUrl || null,
        pageRange: '',
      });
    }
    renderMergeStudio();
    toast.showToast(`Added ${previews.length} PDF${previews.length === 1 ? '' : 's'} to Merge Studio`, 'info');
    return true;
  } catch (err) {
    const msg = friendlyError(err);
    if (msg && msg !== 'CANCELLED') toast.showToast('Could not add dropped PDFs: ' + msg, 'error');
    return false;
  }
}

export async function openMergePdfStudio({ includeCurrent = false } = {}) {
  ensureMergeStudioBound();
  _mergeItems = [];
  const modal = $('mergePdfStudioModal');
  if (modal) modal.classList.remove('hidden');
  renderMergeStudio();
  if (includeCurrent && hasOpenDocument()) {
    await addCurrentDocToMergeStudio();
  }
}

// ============================================================================
// 2. IMAGES TO PDF STUDIO
// ============================================================================

/** @type {Array<{id: string, path: string, name: string, width: number, height: number, fileSize: number, thumbnailDataUrl: string, rotateDeg: number}>} */
let _imageItems = [];
let _imgDragIdx = -1;
let _imgBound = false;
let _imgBusy = false;

function renderImagesStudio() {
  const grid = $('imagesStudioGrid');
  const empty = $('imagesStudioEmpty');
  const summary = $('imagesStudioSummary');
  const confirmBtn = /** @type {HTMLButtonElement | null} */ ($('btnImagesStudioRun'));
  if (!grid) return;

  grid.textContent = '';
  if (_imageItems.length === 0) {
    if (empty) empty.classList.remove('hidden');
  } else {
    if (empty) empty.classList.add('hidden');
    const frag = document.createDocumentFragment();
    _imageItems.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = 'studio-image-card';
      card.draggable = true;
      card.dataset.index = String(idx);

      card.addEventListener('dragstart', e => {
        _imgDragIdx = idx;
        card.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(idx));
        }
      });
      card.addEventListener('dragend', () => {
        _imgDragIdx = -1;
        card.classList.remove('dragging');
        grid.querySelectorAll('.studio-image-card').forEach(el => el.classList.remove('drag-target'));
      });
      card.addEventListener('dragover', e => {
        e.preventDefault();
        if (_imgDragIdx !== -1 && _imgDragIdx !== idx) card.classList.add('drag-target');
      });
      card.addEventListener('dragleave', () => card.classList.remove('drag-target'));
      card.addEventListener('drop', e => {
        e.preventDefault();
        card.classList.remove('drag-target');
        if (_imgDragIdx !== -1 && _imgDragIdx !== idx) {
          const [moved] = _imageItems.splice(_imgDragIdx, 1);
          _imageItems.splice(idx, 0, moved);
          renderImagesStudio();
        }
      });

      const topBar = document.createElement('div');
      topBar.className = 'studio-image-top';
      const badge = document.createElement('span');
      badge.className = 'studio-order-badge';
      badge.textContent = `Page ${idx + 1}`;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'studio-icon-btn sm danger';
      delBtn.title = 'Remove image';
      delBtn.setAttribute('aria-label', `Remove ${item.name}`);
      delBtn.appendChild(makeSvg(['M18 6 6 18', 'M6 6l12 12'], 13));
      delBtn.addEventListener('click', () => {
        _imageItems.splice(idx, 1);
        renderImagesStudio();
      });
      topBar.appendChild(badge);
      topBar.appendChild(delBtn);

      const previewBox = document.createElement('div');
      previewBox.className = 'studio-image-preview';
      const img = document.createElement('img');
      img.src = item.thumbnailDataUrl;
      img.alt = item.name;
      img.className = 'studio-image-thumb';
      if (item.rotateDeg) {
        img.style.transform = `rotate(${item.rotateDeg}deg)`;
      }
      previewBox.appendChild(img);

      const nameEl = document.createElement('div');
      nameEl.className = 'studio-image-name';
      nameEl.textContent = item.name;
      nameEl.title = item.path;

      const metaEl = document.createElement('div');
      metaEl.className = 'studio-image-meta';
      const rotated = item.rotateDeg % 180 !== 0;
      const w = rotated ? item.height : item.width;
      const h = rotated ? item.width : item.height;
      metaEl.textContent = `${w} × ${h} px${item.rotateDeg ? ` · ${item.rotateDeg}°` : ''}`;

      const ctrlRow = document.createElement('div');
      ctrlRow.className = 'studio-image-controls';

      const leftBtn = document.createElement('button');
      leftBtn.type = 'button';
      leftBtn.className = 'studio-icon-btn sm';
      leftBtn.title = 'Move earlier';
      leftBtn.setAttribute('aria-label', `Move ${item.name} left`);
      leftBtn.disabled = idx === 0;
      leftBtn.appendChild(makeSvg(['m15 18-6-6 6-6'], 14));
      leftBtn.addEventListener('click', () => {
        if (idx > 0) {
          const tmp = _imageItems[idx - 1];
          _imageItems[idx - 1] = _imageItems[idx];
          _imageItems[idx] = tmp;
          renderImagesStudio();
        }
      });

      const rotBtn = document.createElement('button');
      rotBtn.type = 'button';
      rotBtn.className = 'studio-icon-btn sm';
      rotBtn.title = 'Rotate 90° clockwise';
      rotBtn.setAttribute('aria-label', `Rotate ${item.name} 90 degrees`);
      rotBtn.appendChild(makeSvg(['M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8', 'M21 3v5h-5'], 14));
      rotBtn.addEventListener('click', () => {
        item.rotateDeg = (item.rotateDeg + 90) % 360;
        renderImagesStudio();
      });

      const rightBtn = document.createElement('button');
      rightBtn.type = 'button';
      rightBtn.className = 'studio-icon-btn sm';
      rightBtn.title = 'Move later';
      rightBtn.setAttribute('aria-label', `Move ${item.name} right`);
      rightBtn.disabled = idx === _imageItems.length - 1;
      rightBtn.appendChild(makeSvg(['m9 18 6-6-6-6'], 14));
      rightBtn.addEventListener('click', () => {
        if (idx < _imageItems.length - 1) {
          const tmp = _imageItems[idx + 1];
          _imageItems[idx + 1] = _imageItems[idx];
          _imageItems[idx] = tmp;
          renderImagesStudio();
        }
      });

      ctrlRow.appendChild(leftBtn);
      ctrlRow.appendChild(rotBtn);
      ctrlRow.appendChild(rightBtn);

      card.appendChild(topBar);
      card.appendChild(previewBox);
      card.appendChild(nameEl);
      card.appendChild(metaEl);
      card.appendChild(ctrlRow);
      frag.appendChild(card);
    });
    grid.appendChild(frag);
  }

  if (summary) {
    summary.textContent = _imageItems.length === 0
      ? 'Add PNG or JPEG images to build a PDF'
      : `${_imageItems.length} image${_imageItems.length === 1 ? '' : 's'} → ${_imageItems.length}-page PDF · Drag cards or use arrows to reorder`;
  }
  if (confirmBtn) {
    confirmBtn.disabled = _imgBusy || _imageItems.length === 0;
  }
}

async function pickAndAddImagesToStudio() {
  try {
    const picked = await ipc.pickImageFilesWithPreviews();
    if (!Array.isArray(picked) || picked.length === 0) return;
    for (const p of picked) {
      _imageItems.push({
        id: uid('img'),
        path: p.path,
        name: p.name || 'Image',
        width: p.width || 0,
        height: p.height || 0,
        fileSize: p.fileSize || 0,
        thumbnailDataUrl: p.thumbnailDataUrl || '',
        rotateDeg: 0,
      });
    }
    renderImagesStudio();
  } catch (err) {
    const msg = friendlyError(err);
    if (msg && msg !== 'CANCELLED') toast.showToast('Could not add images: ' + msg, 'error');
  }
}

async function runImagesStudio() {
  if (_imgBusy || _imageItems.length === 0) return;
  _imgBusy = true;
  renderImagesStudio();
  try {
    const modeSel = /** @type {HTMLSelectElement | null} */ ($('imagesStudioPageMode'));
    const pageMode = modeSel ? modeSel.value : 'fit-image';
    const res = await ipc.imagesToPdfOrderedDialog({
      items: _imageItems.map(it => ({ path: it.path, rotateDeg: it.rotateDeg || 0 })),
      pageMode,
    });
    if (res && res.path) {
      closeImagesToPdfStudio();
      toast.showToast(
        `Created ${res.pageCount || _imageItems.length}-page PDF from images`,
        'success',
      );
      await openPdfWithPasswordFlow(res.path, null, { forceReload: true });
    }
  } catch (err) {
    const msg = friendlyError(err);
    if (msg && msg !== 'CANCELLED') toast.showToast('Images to PDF failed: ' + msg, 'error');
  } finally {
    _imgBusy = false;
    renderImagesStudio();
  }
}

export function closeImagesToPdfStudio() {
  const modal = $('imagesToPdfStudioModal');
  if (modal) modal.classList.add('hidden');
}

function ensureImagesStudioBound() {
  if (_imgBound) return;
  _imgBound = true;
  const modal = $('imagesToPdfStudioModal');
  $('btnCloseImagesStudio') && $('btnCloseImagesStudio').addEventListener('click', closeImagesToPdfStudio);
  $('btnCancelImagesStudio') && $('btnCancelImagesStudio').addEventListener('click', closeImagesToPdfStudio);
  $('btnImagesStudioAddFiles') && $('btnImagesStudioAddFiles').addEventListener('click', pickAndAddImagesToStudio);
  $('btnImagesStudioRun') && $('btnImagesStudioRun').addEventListener('click', runImagesStudio);
  if (modal) {
    modal.addEventListener('click', e => {
      if (e.target === modal) closeImagesToPdfStudio();
    });
  }
}

export function isImagesStudioOpen() {
  const modal = $('imagesToPdfStudioModal');
  return !!(modal && !modal.classList.contains('hidden'));
}

export async function addImagePathsToImagesStudio(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return false;
  try {
    const previews = await ipc.inspectImagePathsWithPreviews(paths);
    if (!Array.isArray(previews) || previews.length === 0) return false;
    for (const p of previews) {
      _imageItems.push({
        id: uid('img'),
        path: p.path,
        name: p.name || 'Image',
        width: p.width || 0,
        height: p.height || 0,
        fileSize: p.fileSize || 0,
        thumbnailDataUrl: p.thumbnailDataUrl || '',
        rotateDeg: 0,
      });
    }
    renderImagesStudio();
    toast.showToast(`Added ${previews.length} image${previews.length === 1 ? '' : 's'} to Images Studio`, 'info');
    return true;
  } catch (err) {
    const msg = friendlyError(err);
    if (msg && msg !== 'CANCELLED') toast.showToast('Could not add dropped images: ' + msg, 'error');
    return false;
  }
}

export function openImagesToPdfStudio() {
  ensureImagesStudioBound();
  _imageItems = [];
  const modal = $('imagesToPdfStudioModal');
  if (modal) modal.classList.remove('hidden');
  renderImagesStudio();
}

// ============================================================================
// 3. VISUAL SPLIT, EXTRACT & PNG EXPORT STUDIO (OPEN PDF)
// ============================================================================

/** @type {'extract'|'split'|'png'} */
let _pageStudioMode = 'extract';
/** @type {Set<number>} */
let _selectedPages = new Set();
let _lastClickedPage = -1;
let _pngDpi = 200;
let _pageStudioBound = false;
let _pageStudioBusy = false;
/** @type {IntersectionObserver | null} */
let _pageStudioObserver = null;

function totalDocPages() {
  return (state.pageInfos && state.pageInfos.length) || 0;
}

function getSortedSelection() {
  const total = totalDocPages();
  return Array.from(_selectedPages).filter(p => p >= 0 && p < total).sort((a, b) => a - b);
}

function syncRangeInputFromSelection() {
  const input = /** @type {HTMLInputElement | null} */ ($('pageToolsRangeInput'));
  if (!input) return;
  input.value = formatPageIndicesToSpec(getSortedSelection());
}

function updatePageStudioChrome() {
  const total = totalDocPages();
  const sel = getSortedSelection();
  const count = sel.length;

  // Mode tab active states
  document.querySelectorAll('#pageToolsModeTabs .studio-mode-tab').forEach(btn => {
    const el = /** @type {HTMLElement} */ (btn);
    const active = el.dataset.mode === _pageStudioMode;
    el.classList.toggle('active', active);
    el.setAttribute('aria-selected', String(active));
  });

  // Contextual options
  const pdfOpts = $('pageToolsPdfOptions');
  const pngOpts = $('pageToolsPngOptions');
  if (pdfOpts) pdfOpts.classList.toggle('hidden', _pageStudioMode === 'png');
  if (pngOpts) pngOpts.classList.toggle('hidden', _pageStudioMode !== 'png');

  // DPI pills & pixel estimate
  document.querySelectorAll('#pageToolsDpiPills .studio-dpi-pill').forEach(btn => {
    const el = /** @type {HTMLElement} */ (btn);
    const active = Number(el.dataset.dpi) === _pngDpi;
    el.classList.toggle('active', active);
    el.setAttribute('aria-pressed', String(active));
  });
  const pxHint = $('pageToolsPngPixelHint');
  if (pxHint && state.pageInfos && state.pageInfos.length) {
    const sampleIdx = sel.length ? sel[0] : (state.leftSheet || 0);
    const pi = state.pageInfos[sampleIdx] || state.pageInfos[0];
    const scale = _pngDpi / 72;
    const pw = (pi && (pi.width_pt || pi.w)) || 595;
    const ph = (pi && (pi.height_pt || pi.h)) || 842;
    const w = Math.min(4096, Math.round(pw * scale));
    const h = Math.min(4096, Math.round(ph * scale));
    pxHint.textContent = `Output: ~${w} × ${h} px per page`;
  }

  // Annotated chip badge
  const annChip = $('btnPageToolsSelAnnotated');
  if (annChip) {
    const annCount = computeAnnotatedPages().length;
    annChip.textContent = `Annotated (${annCount})`;
  }

  // Thumbnail card visual selection states
  const grid = $('pageToolsThumbGrid');
  if (grid) {
    grid.querySelectorAll('.studio-page-tile').forEach(node => {
      const tile = /** @type {HTMLElement} */ (node);
      const idx = Number(tile.dataset.page);
      const isSelected = _selectedPages.has(idx);
      tile.classList.toggle('selected', isSelected);
      tile.setAttribute('aria-pressed', String(isSelected));
    });
  }

  // Summary & primary CTA button
  const summary = $('pageToolsStudioSummary');
  if (summary) {
    summary.textContent = `${count} of ${total} page${total === 1 ? '' : 's'} selected · Click to toggle, Shift+click for range`;
  }
  const runBtn = /** @type {HTMLButtonElement | null} */ ($('btnPageToolsStudioRun'));
  if (runBtn) {
    runBtn.disabled = _pageStudioBusy || count === 0;
    if (_pageStudioMode === 'extract') {
      runBtn.textContent = count > 0 ? `Extract ${count} Page${count === 1 ? '' : 's'} to PDF…` : 'Extract to PDF…';
    } else if (_pageStudioMode === 'split') {
      runBtn.textContent = count > 0 ? `Split into ${count} PDF File${count === 1 ? '' : 's'}…` : 'Split into 1-Page PDFs…';
    } else {
      runBtn.textContent = count > 0 ? `Export ${count} Page${count === 1 ? '' : 's'} as PNG…` : 'Export as PNG…';
    }
  }
}

function renderPageToolsThumbnailGrid() {
  const grid = $('pageToolsThumbGrid');
  if (!grid) return;
  const pages = state.pageInfos || [];
  const annotatedSet = new Set(computeAnnotatedPages());
  grid.textContent = '';

  const frag = document.createDocumentFragment();
  /** @type {Array<{canvas: HTMLCanvasElement, idx: number}>} */
  const toDraw = [];

  pages.forEach((pi, idx) => {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'studio-page-tile' + (_selectedPages.has(idx) ? ' selected' : '');
    tile.dataset.page = String(idx);
    tile.setAttribute('aria-pressed', String(_selectedPages.has(idx)));
    tile.setAttribute('aria-label', `Page ${idx + 1}`);

    const check = document.createElement('span');
    check.className = 'studio-page-check';
    check.appendChild(makeSvg(['M20 6 9 17l-5-5'], 12, 2.8));

    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'studio-page-canvas-wrap';
    const canvas = document.createElement('canvas');
    canvas.className = 'studio-page-canvas';
    const pw = (pi && (pi.width_pt || pi.w)) || 595;
    const ph = (pi && (pi.height_pt || pi.h)) || 842;
    const ratio = ph / Math.max(1, pw);
    const cw = 96;
    const ch = Math.max(54, Math.min(144, Math.round(cw * ratio)));
    canvas.width = cw;
    canvas.height = ch;
    canvasWrap.appendChild(canvas);
    toDraw.push({ canvas, idx });

    const labelRow = document.createElement('div');
    labelRow.className = 'studio-page-label-row';
    const numEl = document.createElement('span');
    numEl.className = 'studio-page-num';
    numEl.textContent = `Page ${idx + 1}`;
    labelRow.appendChild(numEl);

    if (annotatedSet.has(idx)) {
      const dot = document.createElement('span');
      dot.className = 'studio-page-ann-dot';
      dot.title = 'Has annotations';
      labelRow.appendChild(dot);
    }

    tile.appendChild(check);
    tile.appendChild(canvasWrap);
    tile.appendChild(labelRow);

    tile.addEventListener('click', e => {
      if (e.shiftKey && _lastClickedPage >= 0 && _lastClickedPage < pages.length) {
        const lo = Math.min(_lastClickedPage, idx);
        const hi = Math.max(_lastClickedPage, idx);
        const selectState = !_selectedPages.has(idx);
        for (let p = lo; p <= hi; p++) {
          if (selectState) _selectedPages.add(p);
          else _selectedPages.delete(p);
        }
      } else if (_selectedPages.has(idx)) {
        _selectedPages.delete(idx);
      } else {
        _selectedPages.add(idx);
      }
      _lastClickedPage = idx;
      syncRangeInputFromSelection();
      updatePageStudioChrome();
    });

    frag.appendChild(tile);
  });

  grid.appendChild(frag);
  updatePageStudioChrome();

  if (_pageStudioObserver) {
    _pageStudioObserver.disconnect();
    _pageStudioObserver = null;
  }

  // Render the first visible page tiles immediately so modal open never waits
  // on a delayed IntersectionObserver pass in WebKitGTK.
  const eagerCount = Math.min(12, toDraw.length);
  for (let i = 0; i < eagerCount; i++) {
    drawThumbnailCanvas(toDraw[i].canvas, toDraw[i].idx);
  }

  // Lazily draw remaining thumbnails as tiles scroll into view.
  const remaining = toDraw.slice(eagerCount);
  if (remaining.length > 0 && typeof IntersectionObserver !== 'undefined') {
    const scrollRoot = grid.closest('.studio-scroll-area') || null;
    const obs = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const c = /** @type {HTMLCanvasElement} */ (entry.target);
        const pIdx = Number(c.dataset.renderIdx);
        obs.unobserve(c);
        if (!Number.isNaN(pIdx)) drawThumbnailCanvas(c, pIdx);
      }
    }, { root: scrollRoot, rootMargin: '140px' });
    _pageStudioObserver = obs;
    for (const item of remaining) {
      item.canvas.dataset.renderIdx = String(item.idx);
      obs.observe(item.canvas);
    }
  } else {
    for (const item of remaining.slice(0, 12)) {
      drawThumbnailCanvas(item.canvas, item.idx);
    }
  }
}

async function runPageToolsStudio() {
  const sel = getSortedSelection();
  if (_pageStudioBusy || sel.length === 0) return;
  _pageStudioBusy = true;
  updatePageStudioChrome();
  try {
    const flattenCb = /** @type {HTMLInputElement | null} */ ($('pageToolsFlattenCb'));
    const flatten = !!(flattenCb && flattenCb.checked);
    closePageToolsStudio();
    if (_pageStudioMode === 'extract') {
      await exportPdfWithDialog({ selectedPages: sel, flatten });
    } else if (_pageStudioMode === 'split') {
      await splitPdfIntoFilesWithDialog({ selectedPages: sel, flatten });
    } else {
      await exportPagesPngWithDialog({ selectedPages: sel, dpi: _pngDpi });
    }
  } finally {
    _pageStudioBusy = false;
  }
}

export function closePageToolsStudio() {
  if (_pageStudioObserver) {
    _pageStudioObserver.disconnect();
    _pageStudioObserver = null;
  }
  const modal = $('pageToolsStudioModal');
  if (modal) modal.classList.add('hidden');
}

function ensurePageStudioBound() {
  if (_pageStudioBound) return;
  _pageStudioBound = true;
  const modal = $('pageToolsStudioModal');
  $('btnClosePageToolsStudio') && $('btnClosePageToolsStudio').addEventListener('click', closePageToolsStudio);
  $('btnCancelPageToolsStudio') && $('btnCancelPageToolsStudio').addEventListener('click', closePageToolsStudio);
  $('btnPageToolsStudioRun') && $('btnPageToolsStudioRun').addEventListener('click', runPageToolsStudio);

  document.querySelectorAll('#pageToolsModeTabs .studio-mode-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const m = /** @type {'extract'|'split'|'png'} */ (/** @type {HTMLElement} */ (btn).dataset.mode || 'extract');
      _pageStudioMode = m;
      updatePageStudioChrome();
    });
  });

  document.querySelectorAll('#pageToolsDpiPills .studio-dpi-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      const d = Number(/** @type {HTMLElement} */ (btn).dataset.dpi);
      if (d === 150 || d === 200 || d === 300) {
        _pngDpi = d;
        updatePageStudioChrome();
      }
    });
  });

  const applySelection = (indices) => {
    _selectedPages = new Set(indices);
    _lastClickedPage = -1;
    syncRangeInputFromSelection();
    updatePageStudioChrome();
  };

  $('btnPageToolsSelAll') && $('btnPageToolsSelAll').addEventListener('click', () => {
    applySelection(Array.from({ length: totalDocPages() }, (_, i) => i));
  });
  $('btnPageToolsSelAnnotated') && $('btnPageToolsSelAnnotated').addEventListener('click', () => {
    applySelection(computeAnnotatedPages());
  });
  $('btnPageToolsSelCurrent') && $('btnPageToolsSelCurrent').addEventListener('click', () => {
    applySelection([state.leftSheet || 0]);
  });
  $('btnPageToolsSelOdd') && $('btnPageToolsSelOdd').addEventListener('click', () => {
    applySelection(Array.from({ length: totalDocPages() }, (_, i) => i).filter(i => i % 2 === 0));
  });
  $('btnPageToolsSelEven') && $('btnPageToolsSelEven').addEventListener('click', () => {
    applySelection(Array.from({ length: totalDocPages() }, (_, i) => i).filter(i => i % 2 === 1));
  });
  $('btnPageToolsSelClear') && $('btnPageToolsSelClear').addEventListener('click', () => {
    applySelection([]);
  });

  const rangeInput = /** @type {HTMLInputElement | null} */ ($('pageToolsRangeInput'));
  if (rangeInput) {
    rangeInput.addEventListener('input', () => {
      const parsed = parsePageRangeSpec(rangeInput.value, totalDocPages());
      _selectedPages = new Set(parsed);
      updatePageStudioChrome();
    });
  }

  if (modal) {
    modal.addEventListener('click', e => {
      if (e.target === modal) closePageToolsStudio();
    });
  }
}

/**
 * Open the visual page-selection studio for the currently open PDF.
 * @param {'extract'|'split'|'png'} mode
 */
export function openPageToolsStudio(mode = 'extract') {
  if (!hasOpenDocument()) {
    toast.showToast('Open a PDF first to use page tools', 'info');
    return false;
  }
  ensurePageStudioBound();
  _pageStudioMode = mode;
  const total = totalDocPages();
  _selectedPages = new Set(Array.from({ length: total }, (_, i) => i));
  _lastClickedPage = -1;
  syncRangeInputFromSelection();
  const modal = $('pageToolsStudioModal');
  if (modal) modal.classList.remove('hidden');
  renderPageToolsThumbnailGrid();
  return true;
}

/**
 * Start a document-bound tool (Split or PNG) straight from the Welcome screen:
 * lets the user pick a PDF, opens it, and launches the visual studio right away.
 * @param {'extract'|'split'|'png'} mode
 */
export async function pickPdfAndOpenPageStudio(mode = 'extract') {
  const openInNewTab = hasOpenDocument();
  showOpenProgress('Reading document…');
  try {
    const res = await ipc.openPdfDialog({ newSession: openInNewTab });
    if (!res || !res[0]) {
      hideOpenProgress();
      return false;
    }
    const pathStr = res[0];
    const result = res[1] || null;
    if (!result) {
      hideOpenProgress();
      return false;
    }
    const title = pathStr.split('\\').pop().split('/').pop() || 'Document.pdf';
    showOpenProgress('Preparing page layout…');
    handlePdfLoadResult(title, pathStr, result);
    if (hasOpenDocument()) {
      openPageToolsStudio(mode);
      return true;
    }
    return false;
  } catch (err) {
    hideOpenProgress();
    const errStr = typeof err === 'string' ? err : ((err && err.message) || '');
    if (errStr.startsWith('PASSWORD_REQUIRED:')) {
      const pwPath = errStr.slice('PASSWORD_REQUIRED:'.length);
      const opened = await openPdfWithPasswordFlow(pwPath, null, { skipDirtyCheck: true });
      if (opened && hasOpenDocument()) {
        openPageToolsStudio(mode);
        return true;
      }
      return false;
    }
    const msg = friendlyError(err);
    if (msg && msg !== 'CANCELLED') toast.showToast('Could not open PDF: ' + msg, 'error');
    return false;
  } finally {
    hideOpenProgress();
  }
}

// Escape closes whichever PDF studio modal is currently open.
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if ($('mergePdfStudioModal') && !$('mergePdfStudioModal').classList.contains('hidden')) {
      closeMergeStudio();
    } else if ($('imagesToPdfStudioModal') && !$('imagesToPdfStudioModal').classList.contains('hidden')) {
      closeImagesToPdfStudio();
    } else if ($('pageToolsStudioModal') && !$('pageToolsStudioModal').classList.contains('hidden')) {
      closePageToolsStudio();
    }
  });
}

// Keep TypeScript happy when emit isn't used directly.
void emit;
