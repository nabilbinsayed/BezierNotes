/* ============================================================================
 * tools/pen.js — Fountain Pen & Chisel Highlighter Interaction Adapter
 * Captures low-latency pointer input, applies One-Euro/Streamline filtering,
 * paints to the wet canvas, and commits vector strokes to the document.
 * ========================================================================== */

import { state, warnDurability, emit } from '../core/state.js';
import * as documentOps from '../core/document.js';
import * as ipc from '../core/ipc.js';
import * as compositor from '../render/compositor.js';
import { latency, recordDraw } from '../dev/latency.js';
import * as shapesModel from '../core/shapes-model.js';
import { resolvePressure, resetPressureDynamics, isNativeStylusDown } from './tool-manager.js';

// ---- Incremental wet-stroke geometry -------------------------------------
// Freezing the completed prefix of a long stroke into Path2D chunks means each
// pointer sample only re-tessellates the live tail instead of the whole stroke.
const WET_CHUNK_POINTS = 32;
// Trailing points that the online tail smoother still mutates; never freeze
// into this window or the wet preview would diverge from the committed stroke.
const WET_TAIL_KEEP = 3;

let _wetLayer = null; // { canvas, ctx, scaleKey, psx, psy, covered, hasClipped }
const _tailBuf = [];

// ---- Hold-to-Snap (smart shape recognition) ------------------------------
const HOLD_SNAP_MS = 380;
const HOLD_SNAP_STILL_PX = 2.8;
const HOLD_SNAP_STILL_PX2 = HOLD_SNAP_STILL_PX * HOLD_SNAP_STILL_PX;
const HOLD_SNAP_ESCAPE_PX = 14;
const HOLD_SNAP_LABELS = {
  line: 'line',
  rect: 'rectangle',
  ellipse: 'ellipse',
  triangle: 'triangle',
};

let _holdTimer = null;
let _holdAnchorX = NaN;
let _holdAnchorY = NaN;
let _holdLastMoveMs = 0;
const _holdContext = { pane: null, viewport: null, baseW: 3.0 };

function clearHoldSnapTimer() {
  if (_holdTimer) {
    clearTimeout(_holdTimer);
    _holdTimer = null;
  }
}

export function cancelHoldSnapTimer() {
  clearHoldSnapTimer();
}

function canHoldSnap() {
  return state.smartShapeHoldEnabled !== false &&
    (state.activeTool === 'pen' || state.activeTool === 'highlighter') &&
    !!state.cur && !state.holdSnappedShape;
}

function resetHoldSnapState() {
  clearHoldSnapTimer();
  _holdAnchorX = NaN;
  _holdAnchorY = NaN;
  _holdLastMoveMs = 0;
  _holdContext.pane = null;
  _holdContext.viewport = null;
  state.holdSnappedShape = null;
  state.preSnapRawPts = null;
}

function onHoldTimerFired() {
  _holdTimer = null;
  if (!canHoldSnap()) return;
  const remaining = HOLD_SNAP_MS - (performance.now() - _holdLastMoveMs);
  if (remaining > 8) {
    _holdTimer = setTimeout(onHoldTimerFired, remaining);
    return;
  }
  tryHoldSnap();
}

/**
 * Arm the dwell timer: it only fires after the pen has been stationary at the
 * same spot for HOLD_SNAP_MS, so fast writing and cursive can never snap.
 * Uses a single lazily-rescheduled timer instead of clearTimeout/setTimeout on
 * every 240 Hz raw pointer sample.
 */
function updateHoldAnchor(px, py, pane, viewport, baseW) {
  if (!canHoldSnap()) return;
  if (_holdAnchorX === _holdAnchorX) {
    const dx = px - _holdAnchorX;
    const dy = py - _holdAnchorY;
    if (dx * dx + dy * dy <= HOLD_SNAP_STILL_PX2) return;
  }
  _holdAnchorX = px;
  _holdAnchorY = py;
  _holdLastMoveMs = performance.now();
  _holdContext.pane = pane;
  _holdContext.viewport = viewport;
  _holdContext.baseW = baseW;
  if (_holdTimer === null) {
    _holdTimer = setTimeout(onHoldTimerFired, HOLD_SNAP_MS);
  }
}

function tryHoldSnap() {
  if (!_holdContext.viewport || !state.cur || state.holdSnappedShape) return;
  const rawPts = state.cur.points;
  if (!rawPts || rawPts.length < 6) return;
  if (!window.Ink || typeof window.Ink.recognizeFreehandShape !== 'function') return;

  const recognized = window.Ink.recognizeFreehandShape(rawPts, _holdContext.baseW);
  if (!recognized || !recognized.points || recognized.points.length < 2) return;

  const lastRaw = rawPts[rawPts.length - 1];
  state.preSnapRawPts = rawPts.map(p => ({ ...p }));
  state.cur.points = recognized.points.map(p => ({ ...p }));
  state.cur.bbox = window.Ink.computeStrokeBbox(state.cur.points, _holdContext.baseW);
  state.cur._wetChunks = [];
  state.cur._wetChunkedIndex = 0;
  resetWetChunkLayer();
  state.holdSnappedShape = {
    kind: recognized.kind,
    corners: recognized.corners || null,
    anchor: { x: lastRaw.x, y: lastRaw.y },
  };
  const label = HOLD_SNAP_LABELS[recognized.kind] || recognized.kind;
  emit('toast', { message: `Snapped to ${label} — lift to keep, Esc to undo`, type: 'success' });
  renderActiveWetStroke(_holdContext.pane, _holdContext.viewport);
}

/**
 * Restore the raw freehand samples for the live stroke (Esc before lifting, or
 * continuing to draw after a closed shape snapped).
 */
export function revertHoldSnap(viewport) {
  if (!state.cur || !state.holdSnappedShape) return false;
  const vp = viewport || _holdContext.viewport;
  if (state.preSnapRawPts && state.preSnapRawPts.length) {
    state.cur.points = state.preSnapRawPts.map(p => ({ ...p }));
  }
  state.cur._wetChunks = [];
  state.cur._wetChunkedIndex = 0;
  resetWetChunkLayer();
  state.holdSnappedShape = null;
  state.preSnapRawPts = null;
  _holdAnchorX = NaN;
  _holdAnchorY = NaN;
  if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
    state.cur.bbox = window.Ink.computeStrokeBbox(state.cur.points, state.cur.base_width);
  }
  if (vp) renderActiveWetStroke(state.drawingPane || 'left', vp);
  return true;
}

/**
 * Feed a new sample into a live snapped preview.
 * @returns {boolean} true when the sample was consumed by the snap preview
 */
function handleSnappedMove(px, py, baseW, pane, viewport) {
  const snapped = state.holdSnappedShape;
  if (!snapped || !state.cur) return false;

  if (snapped.kind === 'line' && window.Ink && typeof window.Ink.shapeLinePoints === 'function') {
    const start = (snapped.corners && snapped.corners[0]) || snapped.anchor;
    if (start) {
      state.cur.points = window.Ink.shapeLinePoints(start, { x: px, y: py }, baseW);
      state.cur._wetChunks = [];
      state.cur._wetChunkedIndex = 0;
      resetWetChunkLayer();
      state.cur.bbox = window.Ink.computeStrokeBbox(state.cur.points, baseW);
      renderActiveWetStroke(pane, viewport);
      return true;
    }
  }

  const anchor = snapped.anchor;
  if (anchor && Math.hypot(px - anchor.x, py - anchor.y) > HOLD_SNAP_ESCAPE_PX) {
    // The user kept drawing: hand the raw stroke back and keep going freehand.
    revertHoldSnap(viewport);
    return false;
  }
  return true;
}

/**
 * Drop the frozen-prefix raster layer. Called on every stroke start/end so a
 * new stroke can never inherit the previous stroke's accumulated chunks.
 */
export function resetWetChunkLayer() {
  if (_wetLayer) {
    _wetLayer.scaleKey = null;
    _wetLayer.covered = 0;
    _wetLayer.hasClipped = false;
  }
}

function wetLayerFor(wctx) {
  if (!wctx || !wctx.canvas) return null;
  const w = wctx.canvas.width;
  const h = wctx.canvas.height;
  if (!(w > 0 && h > 0)) return null;
  let layer = _wetLayer;
  if (!layer || layer.canvas.width !== w || layer.canvas.height !== h) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return null;
    layer = _wetLayer = { canvas, ctx, scaleKey: null, psx: 0, psy: 0, covered: 0, hasClipped: false };
  }
  return layer;
}

export function onPenDown(e, ptWorld, pane, viewport) {
  const isHighlighter = state.activeTool === 'highlighter';
  const pageCoord = viewport.worldToPage(ptWorld[0], ptWorld[1]);
  const activeSheet = pageCoord.sheet;
  const activeLayer = documentOps.getActiveLayerIndex(activeSheet);
  if (!documentOps.isLayerVisible(activeSheet, activeLayer)) {
    emit('toast', { message: 'Active layer is hidden. Unhide or select another layer to draw.', type: 'warning' });
    return;
  }
  if (documentOps.isLayerLocked(activeSheet, activeLayer)) {
    emit('toast', { message: 'Active layer is locked. Unlock or select another layer to draw.', type: 'warning' });
    return;
  }

  const baseW = state.baseWidth || (isHighlighter ? 16.0 : 3.0);
  const strokeGamma = isHighlighter ? 1.0 : Math.max(0.4, Math.min(2.4, state.pressureGamma || 1.0));
  const zDown = pane === 'right' && viewport.splitMode ? viewport.rightZoom : viewport.zoom;
  const zoomScale = Math.max(0.5, Math.min(3.0, zDown || 1.0));
  if (window.Ink && typeof window.Ink.Stroke === 'function') {
    state.cur = new window.Ink.Stroke({
      kind: isHighlighter ? 'highlighter' : 'pen',
      rgb: state.color,
      baseWidth: baseW,
      gamma: strokeGamma,
      minCutoff: 12.0,
      beta: 0.22 / zoomScale,
      dCutoff: 16.0,
    });
  } else {
    state.cur = {
      id: 's_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      kind: isHighlighter ? 'highlighter' : 'pen',
      rgb: state.color,
      base_width: baseW,
      gamma: strokeGamma,
      points: [],
      deleted: false,
    };
  }
  state.cur.base_width = baseW;
  state.cur.gamma = strokeGamma;
  state.cur.sheet = activeSheet;
  state.cur.layer = activeLayer;
  state.cur._wetChunks = [];
  state.cur._wetChunkedIndex = 0;
  state.cur._pSmooth = null;
  resetWetChunkLayer();
  // Pre-warm the frozen-prefix layer on pen-down so chunk #1 never stalls a pointermove.
  const { wctx } = compositor.getContexts();
  if (wctx && !isHighlighter) wetLayerFor(wctx);
  resetHoldSnapState();
  state.drawingPane = pane;
  state.penWarmup = 0;
  state.streamline = null;
  resetPressureDynamics();

  consumeSample(e, ptWorld, pane, viewport, true, e);
}

export function onPenMove(e, ptWorld, pane, viewport, options = {}) {
  if (!state.cur) return;
  const rawBtns = (options.rawEvent && typeof options.rawEvent.buttons === 'number')
    ? options.rawEvent.buttons
    : (e ? e.buttons : undefined);
  const nativeDown = isNativeStylusDown();
  if (e && e.buttons === 0 && !rawBtns && !nativeDown) {
    onPenUp(e, viewport);
    return;
  }
  const shouldRender = options.render !== false;
  const rawEvent = options.rawEvent || e;
  consumeSample(e, ptWorld, pane, viewport, shouldRender, rawEvent);
}

export function onPenUp(e, viewport) {
  if (!state.cur) return;
  const snapped = state.holdSnappedShape;
  const stroke = snappedToShape(state.cur, snapped) || state.cur;
  state.cur = null;
  state.streamline = null;
  state.penWarmup = 0;
  stroke._wetChunks = [];
  stroke._wetChunkedIndex = 0;
  resetWetChunkLayer();
  resetHoldSnapState();

  if (stroke.points && stroke.points.length > 0) {
    if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
      stroke.bbox = window.Ink.computeStrokeBbox(stroke.points, stroke.base_width);
    }
    if (window.Ink && typeof window.Ink.getPath2D === 'function') {
      stroke._cachedPath2D = window.Ink.getPath2D(stroke);
    }

    // Add to authoritative document state and record history transaction
    documentOps.addStroke(stroke, { recordHistory: true });

    // Asynchronous WAL journal commit
    ipc.commitStroke(stroke.sheet, stroke.kind, stroke.rgb, stroke.base_width, stroke.points, stroke.id, stroke.gamma, stroke.layer ?? 0)
      .then(serverId => { if (serverId) stroke.id = String(serverId); })
      .catch(err => {
        console.warn('[inkwell/pen] commitStroke WAL error:', err);
        warnDurability('Stroke may not persist: ' + err);
      });
    compositor.clearWet();
    compositor.drawCommittedStroke(stroke);
  } else {
    compositor.clearWet();
  }
}

/**
 * Plan 095: a hold-to-snap result becomes a parametric shape (with the same
 * id, colour and width), so it can be edited as a shape. Null if `snapped`
 * is not a shape this can describe.
 */
function snappedToShape(stroke, snapped) {
  if (!snapped || !stroke || !stroke.points || stroke.points.length < 2) return null;
  return shapesModel.recognizedToShapeStroke({
    id: stroke.id,
    sheet: stroke.sheet || 0,
    rgb: stroke.rgb,
    width: stroke.base_width || 3.0,
    opacity: stroke.kind === 'highlighter' ? 0.42 : 1,
    pts: stroke.points,
    recognized: snapped,
  });
}

export function onPenCancel() {
  state.cur = null;
  state.streamline = null;
  state.penWarmup = 0;
  resetWetChunkLayer();
  resetHoldSnapState();
  compositor.clearWet();
}

function consumeSample(e, ptWorld, pane, viewport, shouldRender = true, rawEvent = e) {
  if (!state.cur || !viewport) return;
  const pl = viewport.getPageLayout(state.cur.sheet || 0);
  const px = pl ? (ptWorld[0] - pl.x) : ptWorld[0];
  const py = pl ? (ptWorld[1] - pl.y) : ptWorld[1];

  state.penWarmup = (state.penWarmup || 0) + 1;
  let p = resolvePressure(e);
  // Suppress isolated single-sample entry spike without crushing gentle strokes.
  if (state.penWarmup === 1 && p > 0.85) {
    p = 0.55;
  }
  const prevP = state.cur._pSmooth;
  if (prevP == null) {
    state.cur._pSmooth = p;
  } else {
    const pAlpha = p >= prevP ? 0.55 : 0.35;
    state.cur._pSmooth = prevP + pAlpha * (p - prevP);
  }
  p = state.cur._pSmooth;

  const t = e.timeStamp || performance.now();
  const z = pane === 'right' && viewport.splitMode ? viewport.rightZoom : viewport.zoom;
  const zoomScale = Math.max(0.5, Math.min(3.0, z || 1.0));

  let sx = px;
  let sy = py;
  if (state.cur && state.cur._fx && state.cur._fy) {
    state.cur._fx.beta = 0.22 / zoomScale;
    state.cur._fy.beta = 0.22 / zoomScale;
    sx = state.cur._fx.filter(px, t);
    sy = state.cur._fy.filter(py, t);
  }

  consumeFilteredPoint(sx, sy, p, t, pane, viewport, shouldRender, rawEvent, z);
}

function consumeFilteredPoint(px, py, p, t, pane, viewport, shouldRender = true, rawEvent = null, zoom = null) {
  if (!state.cur) return;

  const activeBaseW = state.cur.base_width || state.cur.baseWidth || state.baseWidth || 3.0;
  if (state.holdSnappedShape && handleSnappedMove(px, py, activeBaseW, pane, viewport)) {
    return;
  }

  const pts = state.cur.points;
  const lastPt = pts && pts.length > 0 ? pts[pts.length - 1] : null;
  const z = zoom || (pane === 'right' && viewport.splitMode ? viewport.rightZoom : viewport.zoom) || 1.0;
  const zoomScale = Math.max(0.5, Math.min(3.0, z));
  const minStep = Math.max(0.10, Math.min(0.30, 0.22 / zoomScale));
  if (lastPt) {
    const sdx = px - lastPt.x;
    const sdy = py - lastPt.y;
    if (sdx * sdx + sdy * sdy < minStep * minStep) {
      return;
    }
  }

  const isHighlighter = state.cur.kind === 'highlighter';
  const baseW = state.cur.base_width || state.cur.baseWidth || state.baseWidth || 3.0;
  const gamma = isHighlighter ? 1.0 : Math.max(0.4, Math.min(2.4, state.pressureGamma || 1.0));
  const clampedP = p < 0 ? 0 : (p > 1 ? 1 : p);
  const c = gamma === 1.0 ? clampedP : Math.pow(clampedP, gamma);
  const w = isHighlighter ? baseW : baseW * (0.30 + 0.70 * c);
  const pt = { x: px, y: py, p, w, t };
  if (!state.cur.points) state.cur.points = [];
  state.cur.points.push(pt);

  // Smooth continuous corner-preserving tail fairing on pts[pts.length - 2]
  if (state.cur.points.length >= 3) {
    const curPts = state.cur.points;
    const len = curPts.length;
    const p0 = curPts[len - 3];
    const p1 = curPts[len - 2];
    const v0x = p1.x - p0.x, v0y = p1.y - p0.y;
    const v1x = px - p1.x, v1y = py - p1.y;
    const l0_2 = v0x * v0x + v0y * v0y;
    const l1_2 = v1x * v1x + v1y * v1y;
    const cosAngle = (l0_2 > 0.01 && l1_2 > 0.01) ? ((v0x * v1x + v0y * v1y) / Math.sqrt(l0_2 * l1_2)) : 1.0;
    const turnWeight = Math.max(0, Math.min(1, (cosAngle - 0.1) / 0.7));
    if (turnWeight > 0.01) {
      const fairAlpha = 0.72 * turnWeight;
      const fx = 0.25 * p0.x + 0.5 * p1.x + 0.25 * px;
      const fy = 0.25 * p0.y + 0.5 * p1.y + 0.25 * py;
      p1.x += (fx - p1.x) * fairAlpha;
      p1.y += (fy - p1.y) * fairAlpha;
      const w0 = p0.w || baseW, w1 = p1.w || baseW;
      p1.w = 0.2 * w0 + 0.6 * w1 + 0.2 * w;
    }
  }

  const r = w * 0.5;
  if (!state.cur.bbox) {
    state.cur.bbox = [px - r, py - r, px + r, py + r];
  } else {
    const b = state.cur.bbox;
    if (px - r < b[0]) b[0] = px - r;
    if (py - r < b[1]) b[1] = py - r;
    if (px + r > b[2]) b[2] = px + r;
    if (py + r > b[3]) b[3] = py + r;
  }

  if (shouldRender) {
    renderActiveWetStroke(pane, viewport, rawEvent);
  }

  // Arm (or re-arm) the Hold-to-Snap dwell timer at the latest resting point.
  updateHoldAnchor(px, py, pane, viewport, activeBaseW);
}

export function renderActiveWetStroke(pane, viewport, rawEvent = null) {
  // Plan 094: the only cost of latency instrumentation when it is off.
  if (!latency.enabled) {
    drawActiveWetStroke(pane, viewport, rawEvent);
    return;
  }
  const drawStart = performance.now();
  drawActiveWetStroke(pane, viewport, rawEvent);
  recordDraw(rawEvent, drawStart);
}

function drawActiveWetStroke(pane, viewport, rawEvent) {
  const { wctx } = compositor.getContexts();
  if (!wctx || !state.cur || !viewport) return;

  const rawPts = state.cur.points;
  if (!rawPts || rawPts.length === 0) return;

  const isHighlighter = state.cur.kind === 'highlighter';
  const baseW = state.cur.base_width || state.cur.baseWidth || state.baseWidth || 3.0;
  const pl = viewport.getPageLayout(state.cur.sheet || 0);
  const [psx, psy] = viewport.worldToScreen(pl.x, pl.y, pane);
  const z = pane === 'right' && viewport.splitMode ? viewport.rightZoom : viewport.zoom;

  // 1. Gather predicted points for zero-latency stylus tracking (kept out of rawPts copy!)
  let predictedPts = null;
  if (rawEvent && typeof rawEvent.getPredictedEvents === 'function') {
    try {
      const preds = rawEvent.getPredictedEvents();
      if (preds && preds.length > 0) {
        const stageEl = (typeof document !== 'undefined') ? document.getElementById('stage') : null;
        const r = compositor.getStageRect() || (stageEl ? stageEl.getBoundingClientRect() : null);
        if (r) {
          predictedPts = [];
          const lastPt = rawPts[rawPts.length - 1];
          for (let k = 0; k < preds.length; k++) {
            const predEvt = preds[k];
            const wx = viewport.screenToWorld(predEvt.clientX - r.left, predEvt.clientY - r.top, pane);
            predictedPts.push({
              x: pl ? (wx[0] - pl.x) : wx[0],
              y: pl ? (wx[1] - pl.y) : wx[1],
              p: lastPt.p,
              w: lastPt.w,
              t: predEvt.timeStamp || performance.now(),
            });
          }
        }
      }
    } catch (_) {}
  }

  const hasTracer = !!(window.Ink && typeof window.Ink.traceRibbonContour === 'function');
  // Highlighters are excluded: their 0.42-alpha multiply fills would double-
  // darken wherever consecutive chunks overlap.
  const useChunking = hasTracer && typeof Path2D !== 'undefined' && !isHighlighter;
  const fillStyle = state.cur.cssColor || `rgb(${Math.round(state.cur.rgb[0] * 255)},${Math.round(state.cur.rgb[1] * 255)},${Math.round(state.cur.rgb[2] * 255)})`;

  // Full-canvas clearRect lets Chromium/Skia's overdraw optimization discard
  // the prior unpresented PaintOpBuffer in O(1) at 240+ Hz instead of
  // accumulating deferred ops across partial clears.
  compositor.clearWet();
  wctx.save();
  compositor.clipToPane(wctx, pane);
  wctx.translate(psx, psy);
  wctx.scale(z, z);

  if (isHighlighter) {
    wctx.globalCompositeOperation = 'multiply';
    wctx.globalAlpha = 0.42;
  }
  wctx.fillStyle = fillStyle;

  if (useChunking) {
    const chunks = state.cur._wetChunks || (state.cur._wetChunks = []);
    let chunkedIndex = state.cur._wetChunkedIndex || 0;

    // Freeze every fully-settled 32-point prefix segment into a reusable Path2D.
    while (rawPts.length - WET_TAIL_KEEP - chunkedIndex >= WET_CHUNK_POINTS) {
      const end = chunkedIndex + WET_CHUNK_POINTS;
      // Two points of back-overlap preserve the exact seam tangent across chunks.
      const chunkPts = rawPts.slice(Math.max(0, chunkedIndex - 2), end);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < chunkPts.length; i++) {
        const pt = chunkPts[i];
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      const pad = baseW * 1.5 + 2;
      try {
        const p2d = new Path2D();
        window.Ink.traceRibbonContour(p2d, chunkPts, baseW);
        chunks.push({ path: p2d, minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad });
      } catch (err) {
        console.warn('[inkwell/pen] wet chunk tessellation failed, falling back to full trace:', err);
        chunks.length = 0;
        chunkedIndex = 0;
        break;
      }
      chunkedIndex = end;
    }
    state.cur._wetChunkedIndex = chunkedIndex;

    if (chunks.length) {
      const dpr = state.dpr || 1;
      const cw = wctx.canvas.width;
      const ch = wctx.canvas.height;
      const layer = wetLayerFor(wctx);
      const scaleKey = layer
        ? `${pane}|${z.toFixed(4)}|${dpr}|${cw}x${ch}`
        : null;

      if (layer) {
        const panned = layer.psx !== psx || layer.psy !== psy;
        let needReset = layer.scaleKey !== scaleKey || (panned && layer.hasClipped);

        if (!needReset && panned && layer.covered < chunks.length) {
          for (let i = layer.covered; i < chunks.length; i++) {
            const c = chunks[i];
            if ((layer.psx + c.minX * z) * dpr < 0 ||
                (layer.psy + c.minY * z) * dpr < 0 ||
                (layer.psx + c.maxX * z) * dpr > cw ||
                (layer.psy + c.maxY * z) * dpr > ch) {
              needReset = true;
              break;
            }
          }
        }

        if (needReset) {
          layer.ctx.setTransform(1, 0, 0, 1, 0, 0);
          layer.ctx.clearRect(0, 0, cw, ch);
          layer.scaleKey = scaleKey;
          layer.psx = psx;
          layer.psy = psy;
          layer.covered = 0;
          layer.hasClipped = false;
        }

        // Only the chunks frozen since the last frame are rasterized.
        if (layer.covered < chunks.length) {
          const lctx = layer.ctx;
          lctx.setTransform(1, 0, 0, 1, 0, 0);
          lctx.scale(dpr, dpr);
          lctx.translate(layer.psx, layer.psy);
          lctx.scale(z, z);
          lctx.fillStyle = fillStyle;
          lctx.globalCompositeOperation = 'source-over';
          lctx.globalAlpha = 1.0;
          for (let i = layer.covered; i < chunks.length; i++) {
            const c = chunks[i];
            if ((layer.psx + c.minX * z) * dpr < 0 ||
                (layer.psy + c.minY * z) * dpr < 0 ||
                (layer.psx + c.maxX * z) * dpr > cw ||
                (layer.psy + c.maxY * z) * dpr > ch) {
              layer.hasClipped = true;
            }
            try { lctx.fill(c.path); } catch (_) { /* keep the stroke live */ }
          }
          layer.covered = chunks.length;
        }
        // Single device-space blit shifted by pan delta -> per-frame cost independent of stroke length.
        wctx.save();
        wctx.setTransform(1, 0, 0, 1, 0, 0);
        wctx.drawImage(layer.canvas, (psx - layer.psx) * dpr, (psy - layer.psy) * dpr);
        wctx.restore();
      } else {
        for (const chunk of chunks) {
          try { wctx.fill(chunk.path); } catch (_) { /* keep the stroke live */ }
        }
      }
    }

    // Live tail only into reusable buffer (zero slice allocation per sample)
    const tailStart = Math.max(0, chunkedIndex - 2);
    _tailBuf.length = 0;
    for (let i = tailStart; i < rawPts.length; i++) _tailBuf.push(rawPts[i]);
    if (predictedPts && predictedPts.length) {
      for (let i = 0; i < predictedPts.length; i++) _tailBuf.push(predictedPts[i]);
    }
    if (_tailBuf.length) {
      wctx.beginPath();
      window.Ink.traceRibbonContour(wctx, _tailBuf, baseW);
      wctx.fill();
    }
    wctx.restore();
    return;
  }

  const renderPts = (predictedPts && predictedPts.length) ? rawPts.concat(predictedPts) : rawPts;
  wctx.beginPath();
  if (hasTracer) {
    window.Ink.traceRibbonContour(wctx, renderPts, baseW);
  } else if (renderPts.length === 1) {
    wctx.arc(renderPts[0].x, renderPts[0].y, (renderPts[0].w || baseW) / 2, 0, Math.PI * 2);
  }
  wctx.fill();
  wctx.restore();
}
