/* ============================================================================
 * ui/drawers/thumbnails.js — Lazy Page Thumbnails & Page Management Actions
 * ========================================================================== */

import { state, $, emit } from '../../core/state.js';
import * as templates from '../../render/templates.js';
import * as ipc from '../../core/ipc.js';
import * as compositor from '../../render/compositor.js';
import * as documentOps from '../../core/document.js';
import * as tiles from '../../render/tiles.js';
import { getGoToPageCallback, getTargetNavPane } from './shared.js';

async function handleDuplicatePage(idx) {
  try {
    const res = await ipc.duplicatePage(idx);
    const targetIdx = documentOps.duplicatePageAtIndex(idx, res);
    const goToPage = getGoToPageCallback();
    if (typeof goToPage === 'function' && targetIdx >= 0) {
      goToPage(targetIdx, getTargetNavPane());
    }
    renderThumbnails();
    emit('toast', { message: `Page ${idx + 1} duplicated`, type: 'success' });
  } catch (err) {
    console.error('[inkwell/drawers] duplicatePage error:', err);
    emit('toast', { message: 'Failed to duplicate page: ' + (err.message || err), type: 'error' });
  }
}

async function handleRotatePage(idx, clockwise = true) {
  try {
    await ipc.rotatePage(idx, clockwise);
    documentOps.rotatePageAtIndex(idx, clockwise);
    const goToPage = getGoToPageCallback();
    if (typeof goToPage === 'function') {
      goToPage(idx, getTargetNavPane());
    }
    renderThumbnails();
    compositor.scheduleRedrawTiles();
    compositor.redrawAll();
    emit('toast', { message: `Page ${idx + 1} rotated 90°`, type: 'success' });
  } catch (err) {
    console.error('[inkwell/drawers] rotatePage error:', err);
    emit('toast', { message: 'Failed to rotate page: ' + (err.message || err), type: 'error' });
  }
}

export function confirmDeletePageDialog(pageIndex) {
  return new Promise(resolve => {
    const modal = $('confirmDeletePageModal');
    const msg = $('confirmDeletePageMsg');
    const btnCancel = $('btnConfirmDeletePageCancel');
    const btnConfirm = $('btnConfirmDeletePageConfirm');

    if (!modal || !btnCancel || !btnConfirm) {
      resolve(window.confirm(`Are you sure you want to delete Page ${pageIndex + 1}?`));
      return;
    }

    if (msg) {
      msg.textContent = `Are you sure you want to delete Page ${pageIndex + 1}? This action cannot be undone.`;
    }

    modal.classList.remove('hidden');

    const cleanUp = () => {
      btnCancel.removeEventListener('click', onCancel);
      btnConfirm.removeEventListener('click', onConfirm);
      modal.removeEventListener('click', onBackdrop);
      window.removeEventListener('keydown', onKeyDown);
      modal.classList.add('hidden');
    };

    const onCancel = () => {
      cleanUp();
      resolve(false);
    };

    const onConfirm = () => {
      cleanUp();
      resolve(true);
    };

    const onBackdrop = (e) => {
      if (e.target === modal) {
        cleanUp();
        resolve(false);
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        cleanUp();
        resolve(false);
      }
    };

    btnCancel.addEventListener('click', onCancel);
    btnConfirm.addEventListener('click', onConfirm);
    modal.addEventListener('click', onBackdrop);
    window.addEventListener('keydown', onKeyDown);
  });
}

async function handleDeletePage(idx) {
  if (!state.pageInfos || state.pageInfos.length <= 1) {
    emit('toast', { message: 'Cannot delete the only remaining page', type: 'info' });
    return;
  }

  const confirmed = await confirmDeletePageDialog(idx);
  if (!confirmed) return;

  try {
    await ipc.deletePage(idx);
    documentOps.deletePageAtIndex(idx);
    const maxSheet = Math.max(0, state.pageInfos.length - 1);
    state.leftSheet = Math.min(state.leftSheet || 0, maxSheet);
    state.rightSheet = Math.min(state.rightSheet || 0, maxSheet);
    const targetPane = getTargetNavPane();
    const newPage = targetPane === 'right' ? state.rightSheet : state.leftSheet;
    const goToPage = getGoToPageCallback();
    if (typeof goToPage === 'function') {
      goToPage(newPage, targetPane);
    }
    renderThumbnails();
    emit('toast', { message: `Page ${idx + 1} deleted`, type: 'success' });
  } catch (err) {
    console.error('[inkwell/drawers] deletePage error:', err);
    emit('toast', { message: 'Failed to delete page: ' + (err.message || err), type: 'error' });
  }
}

async function handleReorderPage(fromIdx, toIdx) {
  if (fromIdx === toIdx) return;
  try {
    await ipc.reorderPages(fromIdx, toIdx);
    documentOps.reorderPageAtIndex(fromIdx, toIdx);
    const goToPage = getGoToPageCallback();
    if (typeof goToPage === 'function') {
      goToPage(toIdx, getTargetNavPane());
    }
    renderThumbnails();
    emit('toast', { message: `Page ${fromIdx + 1} moved to position ${toIdx + 1}`, type: 'success' });
  } catch (err) {
    console.error('[inkwell/drawers] reorderPage error:', err);
    emit('toast', { message: 'Failed to reorder page: ' + (err.message || err), type: 'error' });
  }
}

let _thumbObserver = null;
let _thumbQueue = new Map();
let _thumbFrame = null;
const MAX_RENDERED_THUMBS = 24;
const _visibleThumbs = new Set();
const _renderedThumbCards = new Map(); // idx -> card

function computeAnnotationCountsBySheet() {
  const counts = new Map();
  const bump = sheet => {
    const s = sheet || 0;
    counts.set(s, (counts.get(s) || 0) + 1);
  };
  for (const s of state.strokes || []) {
    if (!s.deleted) bump(s.sheet);
  }
  for (const t of state.textObjects || []) {
    if (!t.deleted) bump(t.sheet);
  }
  for (const im of state.images || []) {
    if (im.deleted) continue;
    const id = String(im.id || '');
    if (id.startsWith('template_bg_') || id.startsWith('img_template_bg_')) continue;
    bump(im.sheet);
  }
  return counts;
}

export async function drawThumbnailCanvas(canvas, idx, pi) {
  if (!pi) pi = (state.pageInfos && state.pageInfos[idx]) || { width_pt: 595, height_pt: 842 };
  const targetW = Number(canvas.dataset && canvas.dataset.thumbW) || canvas.width || 240;
  const targetH = Number(canvas.dataset && canvas.dataset.thumbH) || canvas.height ||
    Math.round(targetW * ((pi.height_pt || 842) / (pi.width_pt || 595)));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const thumbW = canvas.width;
  const thumbH = canvas.height;
  const pw = (pi && pi.width_pt > 0) ? pi.width_pt : 595;
  const ph = (pi && pi.height_pt > 0) ? pi.height_pt : 842;
  const scale = thumbW / pw;

  ctx.clearRect(0, 0, thumbW, thumbH);

  // 1. Background template (paper color + guidelines)
  const tmpl = (pi && pi.template) ? pi.template : 'blank';
  const parsedTpl = templates.parseTemplateSpec(tmpl);
  const isDark = parsedTpl.isDark;
  ctx.fillStyle = parsedTpl.paperHex;
  ctx.fillRect(0, 0, thumbW, thumbH);

  if (!parsedTpl.isPlainWhite) {
    ctx.save();
    ctx.scale(thumbW / pw, thumbH / ph);
    templates.drawPageTemplateGuidelines(ctx, tmpl, pw, ph);
    ctx.restore();
  }

  // Real PDF page content (not for non-white custom paper, blank notebook pages, or canvas pages)
  if (parsedTpl.paperHex.toLowerCase() === '#ffffff' && !pi.canvas && !pi.blank) {
    try {
      const baseSpan = (pw <= 512 && ph <= 512) ? 512 : Math.max(pw, ph);
      const px = Math.round((thumbW / pw) * baseSpan);   // backend output width = pw*px/baseSpan = thumbW
      const res = await tiles.fetchThumbnailTile(idx, pw, ph, px);
      const isDetachedFromDom = canvas.parentElement && !canvas.isConnected;
      if (!isDetachedFromDom && res && res.data) {
        ctx.drawImage(res.data, 0, 0, thumbW, thumbH);
      }
    } catch (e) {
      console.warn('[inkwell/thumb] page render failed', idx, e);
    }
  }

  const isDetachedFromDom = canvas.parentElement && !canvas.isConnected;
  if (isDetachedFromDom) return;

  // 2. Images on this sheet (loaded elements are cached on _el / element)
  const images = (state.images || []).filter(im => im.sheet === idx && !im.deleted);
  for (const im of images) {
    const el = im._el || im.element;
    if (!el || !el.complete || !el.naturalWidth) continue;
    try {
      ctx.drawImage(el, im.x * scale, im.y * scale, (im.width || 100) * scale, (im.height || 100) * scale);
    } catch (_) {}
  }

  // 3. Vector strokes on this sheet (spatial map first, filter fallback)
  const sheetStrokes = (state._strokesBySheet && state._strokesBySheet.get && state._strokesBySheet.get(idx)) ||
    (state.strokes || []).filter(s => s.sheet === idx && !s.deleted);
  ctx.save();
  ctx.scale(scale, scale);
  for (const st of sheetStrokes) {
    if (st.deleted) continue;
    if (window.Ink && typeof window.Ink.drawStroke === 'function') {
      window.Ink.drawStroke(ctx, st, 1.0);
    } else if (st.points && st.points.length) {
      ctx.save();
      const rgb = st.rgb || [0, 0, 0];
      ctx.strokeStyle = `rgb(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)})`;
      ctx.lineWidth = st.base_width || 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(st.points[0].x, st.points[0].y);
      for (let i = 1; i < st.points.length; i++) {
        ctx.lineTo(st.points[i].x, st.points[i].y);
      }
      ctx.stroke();
      ctx.restore();
    }
  }
  ctx.restore();

  // 4. Text notes on this sheet (wrap multi-line notes into the thumbnail)
  const texts = (state.textObjects || []).filter(t => t.sheet === idx && !t.deleted);
  for (const t of texts) {
    const fontSize = Math.max(6, (t.fontSize || 16) * scale);
    ctx.font = `${t.bold ? '700 ' : ''}${t.italic ? 'italic ' : ''}${fontSize}px Inter, sans-serif`;
    ctx.fillStyle = t.color || '#141724';
    ctx.textBaseline = 'top';
    const maxW = Math.max(20, thumbW - (t.x || 0) * scale - 4);
    const lines = String(t.text || '').split('\n').slice(0, 5);
    let ty = (t.y || 0) * scale;
    for (const line of lines) {
      const words = line.split(/(\s+)/);
      let current = '';
      for (const word of words) {
        const next = current + word;
        if (ctx.measureText(next).width > maxW && current) {
          ctx.fillText(current, (t.x || 0) * scale, ty);
          ty += fontSize * 1.3;
          current = word.trimStart();
        } else {
          current = next;
        }
      }
      if (current) {
        ctx.fillText(current, (t.x || 0) * scale, ty);
        ty += fontSize * 1.3;
      }
      if (ty > thumbH) break;
    }
  }
}

function pruneRenderedThumbnails() {
  if (_renderedThumbCards.size <= MAX_RENDERED_THUMBS) return;
  for (const [oldIdx, oldCard] of _renderedThumbCards) {
    if (_renderedThumbCards.size <= MAX_RENDERED_THUMBS) break;
    if (_visibleThumbs.has(oldIdx)) continue;
    _renderedThumbCards.delete(oldIdx);
    const oldCanvas = oldCard && oldCard.querySelector ? oldCard.querySelector('canvas.thumb-canvas') : null;
    if (oldCanvas) {
      oldCanvas.width = 0;
      oldCanvas.height = 0;
    }
    if (oldCard) {
      oldCard.classList.remove('thumb-rendered');
      if (_thumbObserver && oldCard.isConnected) _thumbObserver.observe(oldCard);
    }
  }
}

export function releaseThumbnailBuffers() {
  _thumbQueue.clear();
  for (const [, card] of _renderedThumbCards) {
    const c = card && card.querySelector ? card.querySelector('canvas.thumb-canvas') : null;
    if (c) {
      c.width = 0;
      c.height = 0;
    }
    if (card) card.classList.remove('thumb-rendered');
  }
  _renderedThumbCards.clear();
  tiles.clearThumbnailCache();
}

async function paintThumbJob(job) {
  if (!job || !job.card || !job.card.isConnected) return;
  await drawThumbnailCanvas(job.canvas, job.idx, job.pi);
  if (job.card && job.card.isConnected) {
    job.card.classList.add('thumb-rendered');
    _renderedThumbCards.delete(job.idx);
    _renderedThumbCards.set(job.idx, job.card);
    pruneRenderedThumbnails();
  }
}

/**
 * Paint visible thumbnails in small animation-frame budgets. Large notebooks
 * with hundreds of pages no longer block the first drawer open with a long
 * synchronous canvas rasterisation loop.
 */
function scheduleThumbPaint() {
  if (_thumbFrame) return;
  _thumbFrame = requestAnimationFrame(() => {
    _thumbFrame = null;
    let budget = 2;
    for (const [key, job] of _thumbQueue) {
      _thumbQueue.delete(key);
      paintThumbJob(job);
      if (--budget <= 0) break;
    }
    if (_thumbQueue.size) scheduleThumbPaint();
  });
}

function queueThumbnail(card, canvas, idx, pi, immediate = false) {
  const job = { card, canvas, idx, pi };
  if (immediate) {
    paintThumbJob(job);
    return;
  }
  _thumbQueue.set(`${idx}:${pi && pi.width_pt}:${pi && pi.height_pt}`, job);
  scheduleThumbPaint();
}

export function refreshThumbnailBadges() {
  const grid = $('thumbnailGrid');
  if (!grid) return;
  const countsBySheet = computeAnnotationCountsBySheet();
  grid.querySelectorAll('.thumb-card').forEach(card => {
    const idx = parseInt(card.getAttribute('data-page'), 10);
    if (Number.isNaN(idx)) return;
    const badge = card.querySelector('.thumb-anno-count');
    if (!badge) return;
    const n = countsBySheet.get(idx) || 0;
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.toggle('hidden', n === 0);
  });
  const railBadge = $('badgeThumbnails');
  if (railBadge) railBadge.textContent = String((state.pageInfos || []).length || 1);
}

export function updateThumbnailActiveCards() {
  const grid = $('thumbnailGrid');
  if (!grid) return;
  const isSplit = !!state.splitMode;
  grid.querySelectorAll('.thumb-card').forEach(card => {
    const idx = parseInt(card.getAttribute('data-page'), 10);
    const isLeft = (idx === state.leftSheet);
    const isRight = (isSplit && idx === state.rightSheet);
    const isActive = isLeft || isRight;
    card.classList.toggle('active', isActive);
    card.classList.toggle('active-left', isLeft);
    card.classList.toggle('active-right', isRight);
    card.setAttribute('aria-current', isActive ? 'page' : 'false');
  });
}

export function renderThumbnails() {
  const grid = $('thumbnailGrid');
  if (!grid || !state.pageInfos || !state.pageInfos.length) return;

  if (_thumbObserver) {
    _thumbObserver.disconnect();
    _thumbObserver = null;
  }
  _thumbQueue.clear();
  _visibleThumbs.clear();
  _renderedThumbCards.clear();

  grid.innerHTML = '';
  const pageCount = state.pageInfos.length;
  const countsBySheet = computeAnnotationCountsBySheet();
  const railBadge = $('badgeThumbnails');
  if (railBadge) railBadge.textContent = String(pageCount);

  const scrollRoot = grid.closest('.drawer-content');
  const observerRoot = (scrollRoot && scrollRoot.clientHeight > 0) ? scrollRoot : null;
  const observer = (typeof IntersectionObserver === 'function')
    ? new IntersectionObserver(entries => {
        for (const entry of entries) {
          const card = entry.target;
          const idx = parseInt(card.getAttribute('data-page'), 10);
          if (entry.isIntersecting) {
            _visibleThumbs.add(idx);
            const canvas = card.querySelector('canvas.thumb-canvas');
            const pi = state.pageInfos[idx];
            if (canvas && pi && !card.classList.contains('thumb-rendered')) {
              queueThumbnail(card, canvas, idx, pi, false);
            }
          } else {
            _visibleThumbs.delete(idx);
            const pi = state.pageInfos[idx];
            _thumbQueue.delete(`${idx}:${pi && pi.width_pt}:${pi && pi.height_pt}`);
          }
        }
      }, { root: observerRoot, rootMargin: '260px 0px' })
    : null;
  _thumbObserver = observer;

  state.pageInfos.forEach((pi, idx) => {
    const isLeft = (idx === state.leftSheet);
    const isRight = (state.splitMode && idx === state.rightSheet);
    let cardClasses = 'thumb-card';
    if (isLeft) cardClasses += ' active active-left';
    if (isRight) cardClasses += ' active active-right';
    const card = document.createElement('div');
    card.className = cardClasses;
    card.setAttribute('data-page', String(idx));
    card.setAttribute('draggable', 'true');
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `Page ${idx + 1}`);
    card.setAttribute('aria-current', (isLeft || isRight) ? 'page' : 'false');

    // Thumbnail Action Buttons Overlay
    const actions = document.createElement('div');
    actions.className = 'thumb-card-actions';

    const btnDup = document.createElement('button');
    btnDup.className = 'btn-thumb-act btn-thumb-duplicate';
    btnDup.title = 'Duplicate Page';
    btnDup.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
    btnDup.addEventListener('click', async e => {
      e.stopPropagation();
      await handleDuplicatePage(idx);
    });

    const btnRot = document.createElement('button');
    btnRot.className = 'btn-thumb-act btn-thumb-rotate';
    btnRot.title = 'Rotate Page 90°';
    btnRot.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>';
    btnRot.addEventListener('click', async e => {
      e.stopPropagation();
      await handleRotatePage(idx, true);
    });

    const btnDel = document.createElement('button');
    btnDel.className = 'btn-thumb-act btn-thumb-del';
    btnDel.title = 'Delete Page';
    if (state.pageInfos.length <= 1) {
      btnDel.disabled = true;
      btnDel.style.opacity = '0.35';
      btnDel.style.cursor = 'not-allowed';
    }
    btnDel.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>';
    btnDel.addEventListener('click', async e => {
      e.stopPropagation();
      await handleDeletePage(idx);
    });

    actions.appendChild(btnDup);
    actions.appendChild(btnRot);
    actions.appendChild(btnDel);
    card.appendChild(actions);

    // Thumbnail Canvas Preview (backing store allocated lazily when scrolled into view)
    const canvas = document.createElement('canvas');
    canvas.className = 'thumb-canvas';
    const thumbW = 240;
    const thumbH = Math.round(thumbW * ((pi.height_pt || 842) / (pi.width_pt || 595)));
    canvas.dataset.thumbW = String(thumbW);
    canvas.dataset.thumbH = String(thumbH);
    canvas.style.aspectRatio = `${thumbW} / ${thumbH}`;
    canvas.width = 0;
    canvas.height = 0;
    card.appendChild(canvas);

    // Annotation count badge
    const annoBadge = document.createElement('span');
    annoBadge.className = 'thumb-anno-count hidden';
    const annoCount = countsBySheet.get(idx) || 0;
    annoBadge.textContent = annoCount > 99 ? '99+' : String(annoCount);
    annoBadge.classList.toggle('hidden', annoCount === 0);
    card.appendChild(annoBadge);

    const label = document.createElement('div');
    label.className = 'thumb-label';
    label.textContent = `Page ${idx + 1}`;
    card.appendChild(label);

    const activateCard = () => {
      const targetPane = getTargetNavPane();
      const goToPage = getGoToPageCallback();
      if (typeof goToPage === 'function') {
        goToPage(idx, targetPane);
      }
      if (state.splitMode) {
        if (targetPane === 'right') {
          grid.querySelectorAll('.thumb-card.active-right').forEach(c => {
            c.classList.remove('active-right');
            if (!c.classList.contains('active-left')) {
              c.classList.remove('active');
              c.setAttribute('aria-current', 'false');
            }
          });
          card.classList.add('active', 'active-right');
          card.setAttribute('aria-current', 'page');
        } else {
          grid.querySelectorAll('.thumb-card.active-left').forEach(c => {
            c.classList.remove('active-left');
            if (!c.classList.contains('active-right')) {
              c.classList.remove('active');
              c.setAttribute('aria-current', 'false');
            }
          });
          card.classList.add('active', 'active-left');
          card.setAttribute('aria-current', 'page');
        }
      } else {
        grid.querySelectorAll('.thumb-card').forEach(c => {
          c.classList.remove('active', 'active-left', 'active-right');
          c.setAttribute('aria-current', 'false');
        });
        card.classList.add('active');
        card.setAttribute('aria-current', 'page');
      }
    };

    // Card click & keyboard navigation
    card.addEventListener('click', e => {
      if (/** @type {HTMLElement | null} */ (e.target)?.closest('.thumb-card-actions')) return;
      activateCard();
    });

    card.addEventListener('keydown', e => {
      if (/** @type {HTMLElement | null} */ (e.target)?.closest('.thumb-card-actions')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activateCard();
      }
    });

    // HTML5 Drag-and-Drop Reordering
    card.addEventListener('dragstart', e => {
      e.dataTransfer.setData('text/plain', String(idx));
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('dragging');
    });

    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      grid.querySelectorAll('.thumb-card').forEach(c => c.classList.remove('drag-over'));
    });

    card.addEventListener('dragover', e => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      card.classList.add('drag-over');
    });

    card.addEventListener('dragleave', () => {
      card.classList.remove('drag-over');
    });

    card.addEventListener('drop', async e => {
      e.preventDefault();
      card.classList.remove('drag-over');
      const fromStr = e.dataTransfer.getData('text/plain');
      const fromIdx = parseInt(fromStr, 10);
      const toIdx = idx;
      if (!isNaN(fromIdx) && fromIdx !== toIdx) {
        await handleReorderPage(fromIdx, toIdx);
      }
    });

    grid.appendChild(card);

    if (observer) {
      observer.observe(card);
      if (idx === (state.leftSheet || 0) || idx === 0) {
        queueThumbnail(card, canvas, idx, pi, true);
      }
    } else {
      queueThumbnail(card, canvas, idx, pi, idx < 2);
    }
  });

  // Keep the active page visible when the drawer opens on a deep page.
  requestAnimationFrame(() => {
    const active = grid.querySelector('.thumb-card.active');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  });
}
