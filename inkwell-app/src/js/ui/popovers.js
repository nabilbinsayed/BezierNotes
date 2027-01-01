/**
 * Floating popovers for text selection and lasso selection.
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { state, $, on, warnDurability } from '../core/state.js';
import * as commandsModule from '../core/commands.js';
import * as overlays from '../render/overlays.js';
import { getViewport } from '../app/viewport-ref.js';
import * as documentOps from '../core/document.js';
import * as ipc from '../core/ipc.js';
import * as compositor from '../render/compositor.js';
import * as signature from './signature.js';
import * as toast from './toast.js';

// worldToScreen() returns stage-local coordinates, but the popovers are
// position: fixed, so placement needs the stage's viewport offset.
function stageOrigin() {
  const stageEl = $('stage');
  const r = compositor.getStageRect() || (stageEl ? stageEl.getBoundingClientRect() : null);
  return r ? [r.left, r.top] : [0, 0];
}

function placePopover(pop, sx, syTop, syBottom, minPadX, { topGap = 10, bottomGap = 10 } = {}) {
  const [ox, oy] = stageOrigin();
  const halfW = Math.max(minPadX, Math.ceil((pop.offsetWidth || 0) / 2) + 12);
  const clampedX = Math.max(halfW, Math.min(window.innerWidth - halfW, ox + sx));
  pop.style.left = clampedX + 'px';
  const popH = pop.offsetHeight || 44;
  if (oy + syTop - topGap - popH >= 12) {
    pop.style.top = (oy + syTop - topGap) + 'px';
    pop.style.transform = 'translate(-50%, -100%)';
  } else {
    pop.style.top = (oy + syBottom + bottomGap) + 'px';
    pop.style.transform = 'translate(-50%, 0)';
  }
}

let _textPopVisible = false;
let _lassoPopVisible = false;

export function updateTextSelectionPopover() {
  const sel = state.textSelection;
  const active = !!(sel && sel.text && sel.text.trim() && (state.activeTool === 'pan' || state.activeTool === 'textSelect' || state.activeTool === 'textselect') && sel.rects && sel.rects.length > 0);
  if (!active && !_textPopVisible) return;
  const pop = $('textSelectionPopover');
  if (!pop) return;
  if (active) {
    if (getViewport()) {
      const pl = getViewport().getPageLayout(sel.sheet);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const r of sel.rects) {
        if (r.rect) {
          if (r.rect[0] < minX) minX = r.rect[0];
          if (r.rect[1] < minY) minY = r.rect[1];
          if (r.rect[2] > maxX) maxX = r.rect[2];
          if (r.rect[3] > maxY) maxY = r.rect[3];
        }
      }
      if (!Number.isFinite(minX)) {
        pop.classList.add('hidden');
        _textPopVisible = false;
        return;
      }
      const midX = (minX + maxX) / 2;
      const pane = state.activePane || state.drawingPane || 'left';
      const [sx, syTop] = getViewport().worldToScreen(pl.x + midX, pl.y + minY, pane);
      const [, syBottom] = getViewport().worldToScreen(pl.x + midX, pl.y + maxY, pane);

      if (syBottom < 30 || syTop > window.innerHeight - 30) {
        pop.classList.add('hidden');
        _textPopVisible = false;
        return;
      }

      placePopover(pop, sx, syTop, syBottom, 120);
    }
    pop.classList.remove('hidden');
    _textPopVisible = true;
  } else {
    pop.classList.add('hidden');
    _textPopVisible = false;
  }
}

export function updateLassoSelectionPopover() {
  const isLasso = state.activeTool === 'lasso';
  const hasSelection = isLasso && !state.transformMode && ((state.selectedStrokes && state.selectedStrokes.some(s => !s.deleted)) ||
                       (state.selectedImages && state.selectedImages.some(img => !img.deleted)) ||
                       (state.selectedTextObjects && state.selectedTextObjects.some(t => !t.deleted)));
  if (!hasSelection && !_lassoPopVisible) return;
  const pop = $('lassoSelectionPopover');
  if (!pop) return;
  if (hasSelection && getViewport()) {
    const bounds = overlays.getSelectionBounds(state, getViewport());
    if (!bounds || !Number.isFinite(bounds.x0)) {
      pop.classList.add('hidden');
      _lassoPopVisible = false;
      return;
    }
    const pad = 6;
    const midX = (bounds.x0 + bounds.x1) / 2;
    const pane = state.activePane || state.drawingPane || 'left';
    const [sx, syTop] = getViewport().worldToScreen(midX, bounds.y0 - pad, pane);
    const [, syBottom] = getViewport().worldToScreen(midX, bounds.y1 + pad, pane);

    if (syBottom < 30 || syTop > window.innerHeight - 30) {
      pop.classList.add('hidden');
      _lassoPopVisible = false;
      return;
    }

    updateShapeStyleControls();
    updateLassoColorControls();
    updateImageLayerControls();
    pop.classList.remove('hidden');
    // Leave generous clearance above the 26 px top rotation stalk + 6 px knob
    // (and below the bottom corner rotation arcs when flipped beneath).
    placePopover(pop, sx, syTop, syBottom, 160, { topGap: 46, bottomGap: 32 });
    _lassoPopVisible = true;
  } else {
    hideLassoColorPopover();
    pop.classList.add('hidden');
    _lassoPopVisible = false;
  }
}

// ---- Shape style (Plan 095) ----

const CLOSED = ['rect', 'ellipse', 'polygon'];

function selectedShapes() {
  return (state.selectedStrokes || []).filter(s => s && s.shape && !s.deleted);
}

function shapeControlState(shapes) {
  const closed = shapes.filter(s => CLOSED.includes(s.shape.kind));
  const rects = shapes.filter(s => s.shape.kind === 'rect');
  const lines = shapes.filter(s => s.shape.kind === 'line' || s.shape.kind === 'arrow');
  const all = (list, f) => list.length > 0 && list.every(f);
  return {
    fill: { show: closed.length > 0, on: all(closed, s => Array.isArray(s.shape.fill)) },
    dash: { show: shapes.length > 0, on: all(shapes, s => Array.isArray(s.shape.dash) && s.shape.dash.length > 0) },
    round: { show: rects.length > 0, on: all(rects, s => (s.shape.cornerRadius || 0) > 0) },
    arrow: { show: lines.length > 0, on: all(lines, s => !!s.shape.arrowEnd) },
    closed, rects, lines,
  };
}

function rgbToHex(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return '#141724';
  return '#' + rgb.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0')).join('');
}

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [+(((n >> 16) & 255) / 255).toFixed(4), +(((n >> 8) & 255) / 255).toFixed(4), +((n & 255) / 255).toFixed(4)];
}

function updateShapeStyleControls() {
  const group = $('lassoShapeStyle');
  if (!group) return;
  const shapes = selectedShapes();
  group.classList.toggle('hidden', shapes.length === 0);
  if (!shapes.length) return;
  const st = shapeControlState(shapes);
  for (const [id, key] of [['btnShapeFill', 'fill'], ['btnShapeDash', 'dash'], ['btnShapeRound', 'round'], ['btnShapeArrow', 'arrow']]) {
    const b = $(id);
    if (!b) continue;
    b.classList.toggle('hidden', !st[key].show);
    b.setAttribute('aria-pressed', st[key].on ? 'true' : 'false');
  }
  const strokeInp = /** @type {HTMLInputElement | null} */ ($('inputShapeStrokeColor'));
  if (strokeInp) strokeInp.value = rgbToHex(shapes[0].rgb);
  const fillInp = /** @type {HTMLInputElement | null} */ ($('inputShapeFillColor'));
  if (fillInp) {
    fillInp.classList.toggle('hidden', !st.fill.show);
    const fillRgb = st.closed[0]?.shape.fill || shapes[0].rgb.map(c => +(c * 0.25 + 0.75).toFixed(3));
    fillInp.value = rgbToHex(fillRgb);
  }
}

function restyle(targets, change) {
  if (documentOps.restyleShapes(targets, change)) {
    compositor.scheduleRedrawAll();
    updateShapeStyleControls();
  }
}

/** Toggle a style across the selected shapes (on for all unless all have it). */
export function toggleShapeStyle(key) {
  const shapes = selectedShapes();
  const st = shapeControlState(shapes);
  if (key === 'fill') {
    const on = !st.fill.on;
    restyle(st.closed, style => {
      // a light tint of the outline colour keeps the outline readable
      style.shape.fill = on ? style.rgb.map(c => +(c * 0.25 + 0.75).toFixed(3)) : null;
    });
  } else if (key === 'dash') {
    const on = !st.dash.on;
    restyle(shapes, style => {
      const w = Math.max(1, style.base_width || 1.6);
      style.shape.dash = on ? [+(w * 3).toFixed(2), +(w * 2).toFixed(2)] : null;
    });
  } else if (key === 'round') {
    const on = !st.round.on;
    restyle(st.rects, (style, s) => {
      const [c, a, b] = s.points;
      const half = Math.min(Math.hypot(a.x - c.x, a.y - c.y), Math.hypot(b.x - c.x, b.y - c.y));
      style.shape.cornerRadius = on ? +Math.min(12, half * 0.35).toFixed(2) : 0;
    });
  } else if (key === 'arrow') {
    const on = !st.arrow.on;
    restyle(st.lines, style => {
      style.shape.arrowEnd = on;
      style.shape.kind = on ? 'arrow' : 'line';
    });
  } else if (key === 'pen') {
    restyle(shapes, style => {
      style.rgb = [...(state.color || style.rgb)];
      style.base_width = state.baseWidth || style.base_width;
    });
  }
}

function selectedImagesList() {
  return (state.selectedImages || []).filter(im => im && !im.deleted);
}

function selectedStrokesList() {
  return (state.selectedStrokes || []).filter(s => s && !s.deleted);
}

function selectedTextObjectsList() {
  return (state.selectedTextObjects || []).filter(t => t && !t.deleted);
}

function selectionPrimaryHex() {
  const strokes = selectedStrokesList();
  if (strokes.length > 0 && Array.isArray(strokes[0].rgb)) {
    return rgbToHex(strokes[0].rgb);
  }
  const texts = selectedTextObjectsList();
  if (texts.length > 0 && typeof texts[0].color === 'string') {
    return texts[0].color;
  }
  return rgbToHex(state.color);
}

export function hideLassoColorPopover() {
  const pop = $('lassoColorPopover');
  const btn = $('btnLassoColor');
  if (pop) pop.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

export function updateLassoColorControls() {
  const btn = $('btnLassoColor');
  if (!btn) return;
  const strokes = selectedStrokesList();
  const texts = selectedTextObjectsList();
  const show = strokes.length > 0 || texts.length > 0;
  btn.classList.toggle('hidden', !show);
  if (!show) {
    hideLassoColorPopover();
    return;
  }
  const hex = selectionPrimaryHex();
  const dot = $('lassoColorDot');
  if (dot) dot.style.backgroundColor = hex;
  const customInp = /** @type {HTMLInputElement | null} */ ($('inputLassoCustomColor'));
  if (customInp && /^#[0-9a-f]{6}$/i.test(hex)) customInp.value = hex;
  const colorPop = $('lassoColorPopover');
  if (colorPop) {
    colorPop.querySelectorAll('.lasso-color-swatch').forEach(sw => {
      const swColor = (sw.getAttribute('data-lasso-color') || '').toLowerCase();
      sw.classList.toggle('active', swColor === hex.toLowerCase());
    });
  }
}

export function applyColorToSelection(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return 0;
  const strokes = selectedStrokesList();
  const texts = selectedTextObjectsList();
  const count = documentOps.recolorSelection(strokes, /** @type {[number, number, number]} */ (rgb), {
    textObjects: texts,
    recordHistory: true,
  });
  if (count > 0) {
    updateLassoColorControls();
    updateShapeStyleControls();
  }
  return count;
}

function toggleLassoColorPopover() {
  const pop = $('lassoColorPopover');
  const btn = $('btnLassoColor');
  if (!pop || !btn) return;
  const opening = pop.classList.contains('hidden');
  if (!opening) {
    hideLassoColorPopover();
    return;
  }
  updateLassoColorControls();
  pop.classList.remove('hidden');
  btn.setAttribute('aria-expanded', 'true');
  const rect = btn.getBoundingClientRect();
  const popW = pop.offsetWidth || 224;
  const popH = pop.offsetHeight || 116;
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left + rect.width / 2 - popW / 2));
  const top = rect.bottom + 8 + popH <= window.innerHeight - 12
    ? rect.bottom + 8
    : Math.max(12, rect.top - popH - 8);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

export function updateImageLayerControls() {
  const wrap = $('lassoImageLayerControls');
  if (!wrap) return;
  const imgs = selectedImagesList();
  const strokes = selectedStrokesList();
  const hasAny = imgs.length > 0 || strokes.length > 0;
  wrap.classList.toggle('hidden', !hasAny);
  if (!hasAny) return;

  const aboveBtn = $('btnImageAboveInk');
  if (aboveBtn) {
    aboveBtn.classList.toggle('hidden', imgs.length === 0);
    if (imgs.length > 0) {
      const allAbove = imgs.every(im => Boolean(im.aboveInk || im.above_ink));
      aboveBtn.classList.toggle('active', allAbove);
      aboveBtn.setAttribute('aria-pressed', String(allAbove));
      const span = aboveBtn.querySelector('span');
      if (span) span.textContent = allAbove ? 'Above Ink' : 'Below Ink';
    }
  }

  const layerSel = /** @type {HTMLSelectElement | null} */ ($('selectImageLayer'));
  if (layerSel) {
    const first = imgs[0] || strokes[0];
    const sheet = first ? (first.sheet || 0) : 0;
    const layers = documentOps.getLayersForSheet(sheet);
    layerSel.textContent = '';
    layers.forEach((l, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = l.name || `Layer ${idx + 1}`;
      layerSel.appendChild(opt);
    });
    const curLayer = Math.max(0, Math.min((first && first.layer) || 0, Math.max(0, layers.length - 1)));
    layerSel.value = String(curLayer);
  }
}

export function toggleSelectedImagesAboveInk() {
  const imgs = selectedImagesList();
  if (!imgs.length) return;
  const nextAbove = !imgs.every(im => Boolean(im.aboveInk || im.above_ink));
  const changed = documentOps.setImageLayerProps(imgs, { aboveInk: nextAbove });
  for (const img of changed) {
    ipc.journalImageMutation('upsert', img).catch(err => {
      console.warn('[inkwell/popovers] journalImageMutation failed:', err);
      warnDurability('Image layer change may not persist: ' + (err && err.message ? err.message : err));
    });
  }
  compositor.invalidateDryPageCache();
  compositor.scheduleRedrawAll();
  updateImageLayerControls();
}

export function moveSelectedObjectsOrder(direction) {
  const imgs = selectedImagesList();
  const strokes = selectedStrokesList();
  if (!imgs.length && !strokes.length) return;
  const { images: changedImgs, strokes: changedStrokes } = documentOps.reorderSelectionInLayer(
    { images: imgs, strokes },
    direction,
  );
  for (const img of changedImgs) {
    ipc.journalImageMutation('upsert', img).catch(err => {
      console.warn('[inkwell/popovers] journalImageMutation reorder failed:', err);
      warnDurability('Layer order change may not persist: ' + (err && err.message ? err.message : err));
    });
  }
  for (const s of changedStrokes) {
    ipc.commitStroke(
      s.sheet ?? 0,
      s.kind || s.tool || 'pen',
      s.rgb,
      s.base_width || s.baseWidth || 1.6,
      s.points,
      s.id,
      s.gamma ?? null,
      s.layer ?? 0,
      s.zOrder ?? s.z_order ?? null,
    ).catch(err => {
      console.warn('[inkwell/popovers] commitStroke reorder failed:', err);
      warnDurability('Layer order change may not persist: ' + (err && err.message ? err.message : err));
    });
  }
  if (changedImgs.length || changedStrokes.length) {
    compositor.invalidateDryPageCache();
    compositor.scheduleRedrawAll();
    updateImageLayerControls();
  }
}

export function moveSelectedImagesOrder(direction) {
  moveSelectedObjectsOrder(direction);
}

export function initLassoSelectionPopover() {
  $('btnImageAboveInk') && $('btnImageAboveInk').addEventListener('click', () => {
    toggleSelectedImagesAboveInk();
  });
  const layerSel = /** @type {HTMLSelectElement | null} */ ($('selectImageLayer'));
  if (layerSel) {
    layerSel.addEventListener('change', () => {
      const imgs = selectedImagesList();
      const strokes = selectedStrokesList();
      const idx = parseInt(layerSel.value, 10);
      if ((!imgs.length && !strokes.length) || Number.isNaN(idx)) return;
      let anyChanged = false;
      if (imgs.length) {
        const changedImgs = documentOps.setImageLayerProps(imgs, { layer: idx });
        for (const img of changedImgs) {
          ipc.journalImageMutation('upsert', img).catch(err => {
            console.warn('[inkwell/popovers] journalImageMutation layer assign failed:', err);
            warnDurability('Layer assignment may not persist: ' + (err && err.message ? err.message : err));
          });
          anyChanged = true;
        }
      }
      if (strokes.length) {
        const changedStrokes = documentOps.setStrokesLayer(strokes, idx);
        for (const s of changedStrokes) {
          ipc.commitStroke(
            s.sheet ?? 0,
            s.kind || s.tool || 'pen',
            s.rgb,
            s.base_width || s.baseWidth || 1.6,
            s.points,
            s.id,
            s.gamma ?? null,
            s.layer ?? 0,
          ).catch(err => {
            console.warn('[inkwell/popovers] commitStroke layer assign failed:', err);
            warnDurability('Layer assignment may not persist: ' + (err && err.message ? err.message : err));
          });
          anyChanged = true;
        }
      }
      if (anyChanged) {
        compositor.invalidateDryPageCache();
        compositor.scheduleRedrawAll();
        updateImageLayerControls();
      }
    });
  }
  $('btnImageBringFront') && $('btnImageBringFront').addEventListener('click', () => {
    moveSelectedObjectsOrder('front');
  });
  $('btnImageSendBack') && $('btnImageSendBack').addEventListener('click', () => {
    moveSelectedObjectsOrder('back');
  });
  on('layersChanged', () => {
    updateImageLayerControls();
  });
  for (const [id, key] of [['btnShapeFill', 'fill'], ['btnShapeDash', 'dash'], ['btnShapeRound', 'round'], ['btnShapeArrow', 'arrow'], ['btnShapePenStyle', 'pen']]) {
    const b = $(id);
    if (b) b.addEventListener('click', () => toggleShapeStyle(key));
  }
  const strokeInp = /** @type {HTMLInputElement | null} */ ($('inputShapeStrokeColor'));
  if (strokeInp) {
    strokeInp.addEventListener('change', () => {
      const rgb = hexToRgb(strokeInp.value);
      if (rgb) restyle(selectedShapes(), style => { style.rgb = rgb; });
    });
  }
  const fillInp = /** @type {HTMLInputElement | null} */ ($('inputShapeFillColor'));
  if (fillInp) {
    fillInp.addEventListener('change', () => {
      const rgb = hexToRgb(fillInp.value);
      if (!rgb) return;
      const st = shapeControlState(selectedShapes());
      restyle(st.closed, style => { style.shape.fill = rgb; });
    });
  }
  $('btnLassoColor') && $('btnLassoColor').addEventListener('click', e => {
    e.stopPropagation();
    toggleLassoColorPopover();
  });
  const lassoColorPop = $('lassoColorPopover');
  if (lassoColorPop) {
    lassoColorPop.querySelectorAll('.lasso-color-swatch').forEach(sw => {
      sw.addEventListener('click', () => {
        const rgb = hexToRgb(sw.getAttribute('data-lasso-color'));
        if (rgb) applyColorToSelection(/** @type {[number, number, number]} */ (rgb));
        hideLassoColorPopover();
      });
    });
    const usePenBtn = $('btnLassoUsePenColor');
    if (usePenBtn) {
      usePenBtn.addEventListener('click', () => {
        if (Array.isArray(state.color) && state.color.length >= 3) {
          applyColorToSelection(/** @type {[number, number, number]} */ (state.color));
        }
        hideLassoColorPopover();
      });
    }
    const customInp = /** @type {HTMLInputElement | null} */ ($('inputLassoCustomColor'));
    if (customInp) {
      customInp.addEventListener('change', () => {
        const rgb = hexToRgb(customInp.value);
        if (rgb) applyColorToSelection(/** @type {[number, number, number]} */ (rgb));
        hideLassoColorPopover();
      });
    }
    document.addEventListener('click', e => {
      if (lassoColorPop.classList.contains('hidden')) return;
      const target = /** @type {Node | null} */ (e.target);
      const btn = $('btnLassoColor');
      if (target && (lassoColorPop.contains(target) || (btn && btn.contains(target)))) return;
      hideLassoColorPopover();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !lassoColorPop.classList.contains('hidden')) {
        hideLassoColorPopover();
      }
    });
  }
  on('selectionCleared', () => hideLassoColorPopover());
  on('toolChanged', () => hideLassoColorPopover());

  $('btnLassoCopy') && $('btnLassoCopy').addEventListener('click', () => {
    commandsModule.commands.execute('edit.copy');
  });
  $('btnLassoCopySvg') && $('btnLassoCopySvg').addEventListener('click', () => {
    commandsModule.commands.execute('edit.copySvg');
  });
  $('btnLassoSaveStamp') && $('btnLassoSaveStamp').addEventListener('click', () => {
    saveSelectionAsStamp();
  });
  $('btnLassoDuplicate') && $('btnLassoDuplicate').addEventListener('click', () => {
    commandsModule.commands.execute('edit.duplicate');
  });
  $('btnLassoDelete') && $('btnLassoDelete').addEventListener('click', () => {
    commandsModule.commands.execute('edit.delete');
  });
}

function saveSelectionAsStamp() {
  const strokes = (state.selectedStrokes || []).filter(s => s && !s.deleted);
  if (!strokes.length) {
    toast.showToast('Select ink or shapes first to save as a stamp', 'info');
    return;
  }
  const Ink = /** @type {any} */ (window).Ink;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of strokes) {
    const bb = s.bbox || (Ink && Ink.computeStrokeBbox ? Ink.computeStrokeBbox(s.points || [], s.base_width) : null);
    if (bb && Number.isFinite(bb[0])) {
      minX = Math.min(minX, bb[0]);
      minY = Math.min(minY, bb[1]);
      maxX = Math.max(maxX, bb[2]);
      maxY = Math.max(maxY, bb[3]);
    }
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return;
  const pad = 8;
  const wPt = Math.max(16, (maxX - minX) + pad * 2);
  const hPt = Math.max(16, (maxY - minY) + pad * 2);
  const scale = Math.min(3, Math.max(1.5, 480 / Math.max(wPt, hPt)));
  const c = document.createElement('canvas');
  c.width = Math.max(32, Math.round(wPt * scale));
  c.height = Math.max(32, Math.round(hPt * scale));
  const ctx = c.getContext('2d');
  if (!ctx) return;
  ctx.scale(scale, scale);
  ctx.translate(-minX + pad, -minY + pad);
  for (const s of strokes) {
    const rgb = s.rgb || [0.08, 0.09, 0.14];
    const css = `rgb(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)})`;
    ctx.save();
    if (s.shape && Ink && typeof Ink.drawShapeStroke === 'function') {
      Ink.drawShapeStroke(ctx, s, css);
    } else if (Ink && typeof Ink.getStrokePath2D === 'function') {
      const path = Ink.getStrokePath2D(s);
      if (path) {
        ctx.fillStyle = css;
        ctx.globalAlpha = s.kind === 'highlighter' ? 0.35 : 1;
        ctx.fill(path);
      }
    }
    ctx.restore();
  }
  const dataUrl = c.toDataURL('image/png');
  const ok = signature.saveCustomStampFromDataUrl(dataUrl, 'Vector Stamp', wPt / hPt);
  if (ok) {
    toast.showToast('Saved selection to Signature & Stamp Studio (press I to reuse)', 'success');
  } else {
    toast.showToast('Selection is too large to save as a stamp', 'warning');
  }
}
