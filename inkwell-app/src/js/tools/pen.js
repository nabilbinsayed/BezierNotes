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
import { resolvePressure, resetPressureDynamics, isNativeStylusDown, bridgeTimestampMs } from './tool-manager.js';

// ---- Incremental wet-stroke geometry -------------------------------------
// Freezing the completed prefix of a long stroke into Path2D chunks means each
// pointer sample only re-tessellates the live tail instead of the whole stroke.
const WET_CHUNK_POINTS = 24;
// Trailing points that the online tail smoother still mutates; never freeze
// into this window or the wet preview would diverge from the committed stroke.
const WET_TAIL_KEEP = 12;

let _wetLayer = null; // { canvas, ctx, scaleKey, psx, psy, covered, hasClipped }
let _wetLayerIdleTimer = null;
const WET_LAYER_IDLE_DISPOSE_MS = 3000;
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
  state.cur._rawPts = null;
  state.cur._settledRawIdx = 0;
  state.cur._settledOutLen = 0;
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
    state.cur._rawPts = null;
    state.cur._settledRawIdx = 0;
    state.cur._settledOutLen = 0;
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
 * Immediately free the full-viewport offscreen wet-chunk backing canvas
 * (reclaims 15–30 MiB in WebKitGTK when idle or leaving a document).
 */
export function disposeWetChunkLayer() {
  if (_wetLayerIdleTimer) {
    clearTimeout(_wetLayerIdleTimer);
    _wetLayerIdleTimer = null;
  }
  if (_wetLayer) {
    try {
      if (_wetLayer.canvas) {
        _wetLayer.canvas.width = 0;
        _wetLayer.canvas.height = 0;
      }
    } catch (_) {}
    _wetLayer = null;
  }
}

/**
 * Drop the frozen-prefix raster layer. Called on every stroke start/end so a
 * new stroke can never inherit the previous stroke's accumulated chunks.
 * Schedules an idle release so continuous writing stays zero-alloc while
 * resting RAM drops immediately after lifting the pen.
 */
export function resetWetChunkLayer() {
  if (_wetLayer) {
    _wetLayer.scaleKey = null;
    _wetLayer.covered = 0;
    _wetLayer.hasClipped = false;
    if (_wetLayerIdleTimer) clearTimeout(_wetLayerIdleTimer);
    _wetLayerIdleTimer = setTimeout(() => {
      _wetLayerIdleTimer = null;
      if (!state.cur) disposeWetChunkLayer();
    }, WET_LAYER_IDLE_DISPOSE_MS);
  }
}

function wetLayerFor(wctx) {
  if (!wctx || !wctx.canvas) return null;
  if (_wetLayerIdleTimer) {
    clearTimeout(_wetLayerIdleTimer);
    _wetLayerIdleTimer = null;
  }
  const w = wctx.canvas.width;
  const h = wctx.canvas.height;
  if (!(w > 0 && h > 0)) return null;
  let layer = _wetLayer;
  if (!layer || layer.canvas.width !== w || layer.canvas.height !== h) {
    if (layer && layer.canvas) {
      layer.canvas.width = 0;
      layer.canvas.height = 0;
    }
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
  const pageCoord = viewport.worldToPage(ptWorld[0], ptWorld[1], pane);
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
  const smoothLevel = Number.isFinite(state.inkSmoothing) ? Math.max(0, Math.min(1, state.inkSmoothing)) : 0.55;
  const profile = (window.Ink && typeof window.Ink.smoothingProfile === 'function')
    ? window.Ink.smoothingProfile(smoothLevel, zoomScale)
    : { level: smoothLevel, enabled: smoothLevel > 0.01, minCutoff: 3.9, beta: 0.04 / zoomScale, dCutoff: 10.0, tailStrength: 0.71, polishPasses: 3, subdivideCurves: true };
  if (window.Ink && typeof window.Ink.Stroke === 'function') {
    state.cur = new window.Ink.Stroke({
      kind: isHighlighter ? 'highlighter' : 'pen',
      rgb: state.color,
      baseWidth: baseW,
      gamma: strokeGamma,
      smoothing: profile.enabled,
      minCutoff: profile.minCutoff,
      beta: profile.beta,
      dCutoff: profile.dCutoff,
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
  state.cur._rawPts = [];
  state.cur._settledRawIdx = 0;
  state.cur._settledOutLen = 0;
  state.cur._pSmooth = null;
  state.cur._lastPTime = null;
  state.cur._lastRawPt = null;
  state.cur._usedSyntheticPressure = false;
  state.cur._smoothLevel = smoothLevel;
  state.cur._smoothingProfile = profile;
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
  stroke._rawPts = null;
  stroke._settledRawIdx = 0;
  stroke._settledOutLen = 0;
  resetWetChunkLayer();
  resetHoldSnapState();

  if (stroke.points && stroke.points.length > 0) {
    // Live online fairing + curve subdivision already produced the exact smooth
    // geometry in-place while drawing, so pen-up commits with zero commit-snap.
    if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
      stroke.bbox = window.Ink.computeStrokeBbox(stroke.points, stroke.base_width);
    }
    if (window.Ink && typeof window.Ink.getPath2D === 'function') {
      stroke._cachedPath2D = window.Ink.getPath2D(stroke);
    }

    // Add to authoritative document state and record history transaction
    documentOps.addStroke(stroke, { recordHistory: true });

    // Asynchronous WAL journal commit (parametric hold-to-snap shapes must
    // use journalShapeMutation so their shape geometry survives reload/WAL).
    if (stroke.shape) {
      ipc.journalShapeMutation('upsert', shapesModel.toBackendShape(stroke))
        .catch(err => {
          console.warn('[inkwell/pen] journalShapeMutation WAL error:', err);
          warnDurability('Shape may not persist: ' + err);
        });
    } else {
      ipc.commitStroke(stroke.sheet, stroke.kind, stroke.rgb, stroke.base_width, stroke.points, stroke.id, stroke.gamma, stroke.layer ?? 0)
        .then(serverId => { if (serverId) stroke.id = String(serverId); })
        .catch(err => {
          console.warn('[inkwell/pen] commitStroke WAL error:', err);
          warnDurability('Stroke may not persist: ' + err);
        });
    }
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
    layer: stroke.layer ?? 0,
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

  const t = bridgeTimestampMs(e);
  state.penWarmup = (state.penWarmup || 0) + 1;
  let p = resolvePressure(e);
  if (state.pressureSource === 'velocity' || state.pressureSource === 'fallback') {
    state.cur._usedSyntheticPressure = true;
  } else if (state.pressureSource === 'native' || state.pressureSource === 'browser') {
    state.cur._usedSyntheticPressure = false;
  }
  // Suppress isolated single-sample entry spike without crushing gentle strokes.
  if (state.penWarmup === 1) {
    if (state.cur._usedSyntheticPressure && state.cur.kind !== 'highlighter') {
      p = Math.min(p, 0.34);
    } else if (p > 0.85) {
      p = 0.55;
    }
  }
  const prevP = state.cur._pSmooth;
  if (prevP == null) {
    state.cur._pSmooth = p;
  } else {
    // Sample-rate-invariant exponential pressure smoothing: kills 233 Hz stylus
    // spring chatter and 60 Hz velocity-dt jitter while keeping strokes responsive.
    const pDt = state.cur._lastPTime != null ? Math.max(1, Math.min(80, t - state.cur._lastPTime)) : 16;
    const tau = p >= prevP ? 26.0 : 40.0;
    const pAlpha = 1 - Math.exp(-pDt / tau);
    state.cur._pSmooth = prevP + pAlpha * (p - prevP);
  }
  state.cur._lastPTime = t;
  p = state.cur._pSmooth;
  state.cur._lastRawPt = { x: px, y: py, p, t };

  const z = pane === 'right' && viewport.splitMode ? viewport.rightZoom : viewport.zoom;
  const zoomScale = Math.max(0.5, Math.min(3.0, z || 1.0));

  let sx = px;
  let sy = py;
  const prof = state.cur._smoothingProfile;
  if (!prof || prof.enabled !== false) {
    const dynBeta = (prof && typeof prof.beta === 'number')
      ? prof.beta
      : (0.22 * Math.pow(0.12, state.cur._smoothLevel !== undefined ? state.cur._smoothLevel : 0.55)) / zoomScale;
    if (state.cur && state.cur._f2d) {
      state.cur._f2d.beta = dynBeta;
      state.cur._f2d.filterXY(px, py, t);
      sx = state.cur._f2d.x;
      sy = state.cur._f2d.y;
    } else if (state.cur && state.cur._fx && state.cur._fy) {
      state.cur._fx.beta = dynBeta;
      state.cur._fy.beta = dynBeta;
      sx = state.cur._fx.filter(px, t);
      sy = state.cur._fy.filter(py, t);
    }
  }

  consumeFilteredPoint(sx, sy, p, t, pane, viewport, shouldRender, rawEvent, z);
}

function consumeFilteredPoint(px, py, p, t, pane, viewport, shouldRender = true, rawEvent = null, zoom = null) {
  if (!state.cur) return;

  const activeBaseW = state.cur.base_width || state.cur.baseWidth || state.baseWidth || 3.0;
  if (state.holdSnappedShape && handleSnappedMove(px, py, activeBaseW, pane, viewport)) {
    return;
  }

  const rawPts = Array.isArray(state.cur._rawPts) ? state.cur._rawPts : null;
  const pts = rawPts || state.cur.points;
  const lastPt = pts && pts.length > 0 ? pts[pts.length - 1] : null;
  const z = zoom || (pane === 'right' && viewport.splitMode ? viewport.rightZoom : viewport.zoom) || 1.0;
  const zoomScale = Math.max(0.5, Math.min(3.0, z));
  const isHighlighter = state.cur.kind === 'highlighter';
  const baseW = state.cur.base_width || state.cur.baseWidth || state.baseWidth || 3.0;
  // Minimum point spacing scaled to stroke width & zoom prevents sub-quarter-px
  // micro-bunching from amplifying finite-difference normal noise onto the ribbon.
  const minStep = Math.max(0.18, Math.min(0.40, (Math.min(baseW, 5.0) * 0.11) / zoomScale));
  if (lastPt) {
    const sdx = px - lastPt.x;
    const sdy = py - lastPt.y;
    if (sdx * sdx + sdy * sdy < minStep * minStep) {
      return;
    }
  }

  const gamma = isHighlighter ? 1.0 : Math.max(0.4, Math.min(2.4, state.pressureGamma || 1.0));
  const clampedP = p < 0 ? 0 : (p > 1 ? 1 : p);
  const c = gamma === 1.0 ? clampedP : Math.pow(clampedP, gamma);
  const w = isHighlighter ? baseW : baseW * (0.30 + 0.70 * c);
  const pt = { x: px, y: py, p, w, t };
  if (!state.cur.points) state.cur.points = [];

  const prof = state.cur._smoothingProfile;
  const tailStrength = prof ? prof.tailStrength : 0.73;
  const bsplineBlend = prof && typeof prof.bsplineBlend === 'number'
    ? prof.bsplineBlend
    : (prof && prof.enabled === false ? 0 : 1.0);
  const subdivideCurves = !!(prof && prof.subdivideCurves);

  if (rawPts && window.Ink && typeof window.Ink.appendBSplineRange === 'function') {
    // True C2 Uniform Cubic B-Spline online evaluation:
    // Each span `[i -> i+1]` depends only on `[i-1, i, i+1, i+2]`, so everything
    // before `rawPts.length - 4` is 100% mathematically settled & immutable.
    // Zero Taubin kinks, zero commit-snap, ~4 us/sample!
    rawPts.push(pt);
    const settledRaw = state.cur._settledRawIdx || 0;
    const maxSafeSettled = rawPts.length - 4;
    let settledIdx = settledRaw;
    let settledOutLen = state.cur._settledOutLen || 0;
    if (maxSafeSettled > settledIdx) {
      state.cur.points.length = settledOutLen;
      window.Ink.appendBSplineRange(
        rawPts,
        settledIdx,
        maxSafeSettled,
        state.cur.points,
        baseW,
        bsplineBlend,
        settledIdx === 0 && settledOutLen === 0,
      );
      settledIdx = maxSafeSettled;
      settledOutLen = state.cur.points.length;
      state.cur._settledRawIdx = settledIdx;
      state.cur._settledOutLen = settledOutLen;
    }

    // Rebuild only the last <= 3 raw spans in O(1) so wet == committed bit-for-bit.
    state.cur.points.length = settledOutLen;
    window.Ink.appendBSplineRange(
      rawPts,
      settledIdx,
      rawPts.length - 1,
      state.cur.points,
      baseW,
      bsplineBlend,
      settledIdx === 0 && settledOutLen === 0,
    );
  } else {
    state.cur.points.push(pt);
    if (state.cur.points.length >= 3 && tailStrength > 0.01 && window.Ink) {
      if (typeof window.Ink.fairStrokeTail === 'function') {
        const chunked = state.cur._wetChunkedIndex || 0;
        const maxWindow = Math.min(WET_TAIL_KEEP, Math.max(0, state.cur.points.length - chunked - 1));
        if (maxWindow >= 2) {
          window.Ink.fairStrokeTail(state.cur.points, maxWindow, tailStrength, baseW);
        }
      }
      if (subdivideCurves && state.cur.points.length >= 4 && typeof window.Ink.subdivideTailChord === 'function') {
        window.Ink.subdivideTailChord(state.cur.points, baseW);
      }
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

  const darkPaper = isHighlighter && compositor.isSheetDarkPaper(state.cur.sheet || 0);
  if (wctx.canvas && wctx.canvas.dataset) {
    if (darkPaper) wctx.canvas.dataset.darkPaper = 'true';
    else delete wctx.canvas.dataset.darkPaper;
  }
  if (isHighlighter) {
    wctx.globalCompositeOperation = darkPaper ? 'source-over' : 'multiply';
    wctx.globalAlpha = darkPaper ? 0.36 : 0.80;
  }
  wctx.fillStyle = fillStyle;

  if (useChunking) {
    const chunks = state.cur._wetChunks || (state.cur._wetChunks = []);
    let chunkedIndex = state.cur._wetChunkedIndex || 0;

    // Freeze only inside the immutable settled prefix so wet chunks never
    // capture live-tail points that `appendSubdividedRange` still refines.
    const freezeCap = (state.cur._rawPts && typeof state.cur._settledOutLen === 'number')
      ? state.cur._settledOutLen
      : (rawPts.length - WET_TAIL_KEEP);
    while (freezeCap - chunkedIndex >= WET_CHUNK_POINTS) {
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
    window.Ink.traceRibbonContour(wctx, renderPts, baseW, isHighlighter);
  } else if (renderPts.length === 1) {
    wctx.arc(renderPts[0].x, renderPts[0].y, (renderPts[0].w || baseW) / 2, 0, Math.PI * 2);
  }
  wctx.fill();
  wctx.restore();
}
