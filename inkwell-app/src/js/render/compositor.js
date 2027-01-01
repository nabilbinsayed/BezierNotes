/* ============================================================================
 * render/compositor.js — Multi-Canvas Pipeline Compositor for Inkwell
 * Coordinates the triple-canvas pipeline: Tiles (LOD) -> Dry (Committed) -> Wet (Active Inking).
 * Reads document state; never mutates document state.
 * ========================================================================== */

import { state, on } from '../core/state.js';
import * as documentOps from '../core/document.js';
import * as sessions from '../core/sessions.js';
import * as templates from './templates.js';
import * as tiles from './tiles.js';
import * as overlays from './overlays.js';
import * as ipc from '../core/ipc.js';
import { noteFont } from '../core/note-font.js';

let _tilesCanvas, _highlightsCanvas, _dryCanvas, _wetCanvas;
let _tctx, _hctx, _dctx, _wctx;
let _viewport = null;
let _stageRect = null;

let _frameRafPending = false;
let _needTilesFrame = false;
let _needDryFrame = false;
const _afterFrameHooks = [];
let _redrawTilesEpoch = 0;

export function initCompositor({ tilesCanvas, highlightsCanvas = null, dryCanvas, wetCanvas, viewport }) {
  _tilesCanvas = tilesCanvas;
  _highlightsCanvas = highlightsCanvas || (typeof document !== 'undefined' ? document.getElementById('highlights') : null);
  _dryCanvas = dryCanvas;
  _wetCanvas = wetCanvas;
  _viewport = viewport;

  _tctx = makeCtx(_tilesCanvas);
  _hctx = makeCtx(_highlightsCanvas);
  _dctx = makeCtx(_dryCanvas);
  _wctx = makeCtx(_wetCanvas);

  if (typeof tiles.setOnPageDarkDetected === 'function') {
    tiles.setOnPageDarkDetected((docId, page) => {
      invalidateDryPageCache(page, docId);
      scheduleRedrawAll();
    });
  }

  on('documentLoaded', (/** @type {{ pageInfos?: any[] }} */ { pageInfos } = {}) => {
    invalidateDryPageCache();
    _boundsMemo.clear();
    _lastLookaheadKey = '';
    if (Array.isArray(pageInfos) && pageInfos.length > 0) {
      ensureStageCanvasesSized(true);
    }
    if (_viewport && Array.isArray(pageInfos)) {
      const rightTab = _viewport.splitMode ? sessions.getTabForPane('right') : null;
      const activeId = sessions.getActiveTabId();
      const activeInSeparateRight = !!(rightTab && rightTab.id === activeId && Array.isArray(_viewport.rightPageLayouts));
      if (typeof _viewport.syncLayoutForPane === 'function') {
        _viewport.syncLayoutForPane(activeInSeparateRight ? 'right' : 'left', pageInfos);
      } else if (!activeInSeparateRight) {
        _viewport.updateDocumentLayout(pageInfos);
      }
    }
  });

  on('tabsChanged', () => {
    invalidateDryPageCache();
    _boundsMemo.clear();
    _lastLookaheadKey = '';
    if (state.pageInfos && state.pageInfos.length > 0) {
      ensureStageCanvasesSized(true);
    }
    scheduleRedrawTiles();
    redrawAll();
  });

  on('documentChanged', (/** @type {{ type?: string, payload?: any }} */ { type, payload } = {}) => {
    // Fast O(1) incremental update for newly committed opaque pen strokes:
    // paint the stroke straight into any cached #dry bitmap(s) for its sheet
    // instead of blowing away a 2,000-stroke page cache on every pen-up.
    if (type === 'add_stroke' && payload && payload.stroke) {
      const s = payload.stroke;
      if (s.kind !== 'highlighter' && !s.shape) {
        const sheet = s.sheet || 0;
        const sLayer = s.layer || 0;
        const sHasZ = typeof (s.zOrder ?? s.z_order) === 'number';
        let hasAboveContent = sHasZ;
        if (!hasAboveContent) {
          const txts = state.textObjects || [];
          for (let i = 0; i < txts.length; i++) {
            const t = txts[i];
            if (t && !t.deleted && (t.sheet || 0) === sheet && t.text) {
              hasAboveContent = true;
              break;
            }
          }
        }
        const imgs = state.images || [];
        if (!hasAboveContent) {
          for (let i = 0; i < imgs.length; i++) {
            const im = imgs[i];
            if (im && !im.deleted && (im.sheet || 0) === sheet &&
                ((im.layer || 0) > sLayer || Boolean(im.aboveInk || im.above_ink) ||
                 typeof (im.zOrder ?? im.z_order) === 'number')) {
              hasAboveContent = true;
              break;
            }
          }
        }
        if (!hasAboveContent) {
          const strokes = documentOps.getStrokesForSheet(sheet) || [];
          for (let i = 0; i < strokes.length; i++) {
            const other = strokes[i];
            if (other && !other.deleted && ((other.layer || 0) > sLayer || typeof (other.zOrder ?? other.z_order) === 'number')) {
              hasAboveContent = true;
              break;
            }
          }
        }
        if (!hasAboveContent && paintStrokeIntoDryCache(s)) {
          return;
        }
      }
    }
    // Every other stroke/image/text/page mutation invalidates the cached #dry
    // page bitmaps; pure pan/scroll/pinch frames reuse them untouched.
    invalidateDryPageCache();
    if (type && type.includes('page')) {
      const activeDocId = state.activeSessionId || 'primary';
      const minPage = (type === 'insert_page' && Number.isInteger(payload?.pageIndex))
        ? payload.pageIndex
        : (type === 'delete_page' && Number.isInteger(payload?.pageIndex))
          ? payload.pageIndex
          : (type === 'duplicate_page' && Number.isInteger(payload?.targetIndex))
            ? payload.targetIndex
            : (type === 'rotate_page' && Number.isInteger(payload?.pageIndex))
              ? payload.pageIndex
              : 0;
      if (typeof tiles.evictTilesForDocFromPage === 'function') {
        tiles.evictTilesForDocFromPage(activeDocId, minPage);
      } else {
        tiles.evictTilesForDoc(activeDocId);
      }
      _lastLookaheadKey = '';
    }
  });
}

export function getCanvases() {
  return { tilesCanvas: _tilesCanvas, highlightsCanvas: _highlightsCanvas, dryCanvas: _dryCanvas, wetCanvas: _wetCanvas };
}

export function getContexts() {
  _wetCanvasDirty = true;
  return { tctx: _tctx, hctx: _hctx, dctx: _dctx, wctx: _wctx };
}

export function isSheetDarkPaper(sheet = 0, docId = null, pi = null) {
  const info = pi || (state.pageInfos && state.pageInfos[sheet]);
  if (info && templates.isDarkPaper(info.template)) return true;
  const resolvedDocId = docId || state.activeSessionId || 'primary';
  return typeof tiles.isPageDetectedDark === 'function'
    ? tiles.isPageDetectedDark(resolvedDocId, sheet)
    : false;
}

function isCanvasCssInvertActive() {
  if (!_tilesCanvas || !_tilesCanvas.classList || _lastNativeDark === 'true') return false;
  return _tilesCanvas.classList.contains('reading-mode-dark')
    || _tilesCanvas.classList.contains('reading-mode-system-dark');
}

function effectiveStrokeDarkPaper(sheet = 0, docId = null, pi = null) {
  // When canvas-wide CSS invert is active (mixed white + dark pages on screen),
  // keep black strokes un-inverted so CSS invert(1) flips them ONCE to crisp
  // light ink instead of double-inverting back to black.
  return isSheetDarkPaper(sheet, docId, pi) && !isCanvasCssInvertActive();
}

export function makeCtx(canvas) {
  if (!canvas) return null;
  return canvas.getContext('2d', { desynchronized: true, alpha: true });
}

export function updateStageRect() {
  const stageEl = (typeof document !== 'undefined') ? document.getElementById('stage') : null;
  if (stageEl) {
    _stageRect = stageEl.getBoundingClientRect();
  } else if (_wetCanvas) {
    _stageRect = _wetCanvas.getBoundingClientRect();
  }
  if (_viewport && _viewport.updateStageRect) {
    _viewport.updateStageRect();
  }
}

export function getStageRect() {
  return _stageRect;
}

export function paneBounds(pane = 'left') {
  if (_viewport && typeof _viewport.getPaneBounds === 'function') {
    return _viewport.getPaneBounds(pane);
  }
  const stageEl = (typeof document !== 'undefined') ? document.getElementById('stage') : null;
  const r = stageEl ? stageEl.getBoundingClientRect() : (_stageRect || { width: 800, height: 600 });
  const width = r.width > 0 ? r.width : 800;
  const height = r.height > 0 ? r.height : 600;
  if (!_viewport || !_viewport.splitMode) return { x: 0, y: 0, width, height };
  const ratio = _viewport.splitRatio || 0.5;
  const splitX = Math.round(width * ratio);
  return pane === 'right' ? { x: splitX, y: 0, width: Math.max(100, width - splitX), height } : { x: 0, y: 0, width: Math.max(100, splitX), height };
}

export function visiblePanes() {
  return _viewport && _viewport.splitMode ? ['left', 'right'] : ['left'];
}

export function paneForEvent(e) {
  const stageEl = (typeof document !== 'undefined') ? document.getElementById('stage') : null;
  const r = _stageRect || (stageEl ? stageEl.getBoundingClientRect() : { left: 0, width: window.innerWidth });
  if (_viewport && typeof _viewport.paneAtScreenX === 'function') {
    return _viewport.paneAtScreenX(e.clientX - r.left);
  }
  const ratio = (_viewport && _viewport.splitRatio) || 0.5;
  return _viewport && _viewport.splitMode && (e.clientX - r.left > r.width * ratio) ? 'right' : 'left';
}

export function paneTransform(ctx, pane = 'left') {
  if (!ctx || !_viewport) return;
  const isRight = pane === 'right' && _viewport.splitMode;
  ctx.translate(isRight ? _viewport.rightPanX : _viewport.panX, isRight ? _viewport.rightPanY : _viewport.panY);
  ctx.scale(isRight ? _viewport.rightZoom : _viewport.zoom, isRight ? _viewport.rightZoom : _viewport.zoom);
}

export function clipToPane(ctx, pane = 'left') {
  if (!ctx) return;
  const bounds = paneBounds(pane);
  ctx.beginPath();
  ctx.rect(bounds.x, bounds.y, bounds.width, bounds.height);
  ctx.clip();
}

let _stageBuffersActive = false;
let _highlightsAllocated = false;
let _wetCanvasDirty = false;
let _highlightsReleaseTimer = null;
const HIGHLIGHTS_IDLE_RELEASE_MS = 4000;

function hasOpenDocument() {
  return !state.isWelcomeMode && Array.isArray(state.pageInfos) && state.pageInfos.length > 0;
}

function sizeCanvas(c, w, h) {
  if (!c) return null;
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  c.style.width = '100%';
  c.style.height = '100%';
  const ctx = makeCtx(c);
  if (ctx && w > 0 && h > 0) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(state.dpr, state.dpr);
  }
  return ctx;
}

function cancelHighlightsReleaseTimer() {
  if (_highlightsReleaseTimer) {
    clearTimeout(_highlightsReleaseTimer);
    _highlightsReleaseTimer = null;
  }
}

function releaseHighlightsCanvas() {
  cancelHighlightsReleaseTimer();
  if (!_highlightsCanvas) return;
  if (_highlightsCanvas.width !== 0 || _highlightsCanvas.height !== 0) {
    _highlightsCanvas.width = 0;
    _highlightsCanvas.height = 0;
  }
  if (_highlightsCanvas.style) {
    _highlightsCanvas.style.display = 'none';
  }
  _highlightsAllocated = false;
  _highlightsCanvasHasContent = false;
}

function scheduleReleaseHighlightsCanvas() {
  if (!_highlightsAllocated && !_highlightsCanvasHasContent) return;
  if (_highlightsCanvasHasContent && _hctx && _highlightsCanvas && _highlightsCanvas.width > 0 && _highlightsCanvas.height > 0) {
    _hctx.setTransform(1, 0, 0, 1, 0, 0);
    _hctx.clearRect(0, 0, _highlightsCanvas.width, _highlightsCanvas.height);
    _hctx.scale(state.dpr, state.dpr);
    _highlightsCanvasHasContent = false;
  }
  if (_highlightsReleaseTimer) return;
  _highlightsReleaseTimer = setTimeout(() => {
    _highlightsReleaseTimer = null;
    if (!_highlightsCanvasHasContent) {
      releaseHighlightsCanvas();
    }
  }, HIGHLIGHTS_IDLE_RELEASE_MS);
}

function ensureHighlightsCanvasSized() {
  if (!_highlightsCanvas) return false;
  cancelHighlightsReleaseTimer();
  // O(1) hot-path guard: never force a DOM layout reflow on scroll/pan frames
  // when the highlights surface is already allocated at the current stage size.
  if (_highlightsAllocated && _stageBuffersActive && _highlightsCanvas.width > 0 && _highlightsCanvas.height > 0) {
    return true;
  }
  if (!_stageRect || _stageRect.width <= 0 || _stageRect.height <= 0) {
    updateStageRect();
  }
  const r = _stageRect;
  if (!r || r.width <= 0 || r.height <= 0) return false;
  const w = Math.round(r.width * state.dpr);
  const h = Math.round(r.height * state.dpr);
  if (!(w > 0 && h > 0)) return false;
  if (_highlightsCanvas.style && _highlightsCanvas.style.display === 'none') {
    _highlightsCanvas.style.display = '';
  }
  if (!_highlightsAllocated || _highlightsCanvas.width !== w || _highlightsCanvas.height !== h) {
    _hctx = sizeCanvas(_highlightsCanvas, w, h);
    _highlightsAllocated = !!_hctx;
  }
  return _highlightsAllocated;
}

export function ensureStageCanvasesSized(force = false) {
  // O(1) hot-path guard: when stage canvases are already active, skip
  // getBoundingClientRect() completely so 60/120 Hz scroll frames trigger zero
  // synchronous layout reflows. Window/container resizes flow through resize().
  if (_stageBuffersActive && !force) return;
  updateStageRect();
  const r = _stageRect;
  if (!r || r.width <= 0 || r.height <= 0) return;
  state.dpr = Math.min(2.0, Math.max(1, window.devicePixelRatio || 1));
  const w = Math.round(r.width * state.dpr);
  const h = Math.round(r.height * state.dpr);
  if (!(w > 0 && h > 0)) return;
  for (const c of [_tilesCanvas, _dryCanvas, _wetCanvas]) {
    if (c && c.style && c.style.display === 'none') c.style.display = '';
  }
  const needResize = !_stageBuffersActive ||
    (_tilesCanvas && (_tilesCanvas.width !== w || _tilesCanvas.height !== h)) ||
    (_dryCanvas && (_dryCanvas.width !== w || _dryCanvas.height !== h)) ||
    (_wetCanvas && (_wetCanvas.width !== w || _wetCanvas.height !== h));
  if (!needResize) return;

  _tctx = sizeCanvas(_tilesCanvas, w, h);
  _dctx = sizeCanvas(_dryCanvas, w, h);
  _wctx = sizeCanvas(_wetCanvas, w, h);
  if (_highlightsAllocated || _highlightsCanvasHasContent) {
    if (_highlightsCanvas && _highlightsCanvas.style) _highlightsCanvas.style.display = '';
    _hctx = sizeCanvas(_highlightsCanvas, w, h);
    _highlightsAllocated = !!_hctx;
  } else {
    releaseHighlightsCanvas();
  }
  _stageBuffersActive = true;
}

/**
 * Free all full-viewport stage canvas backing stores and their WebKit
 * compositing surfaces when returning to the Welcome screen (no document open),
 * reclaiming 50–100+ MiB in WebKitGTK.
 */
export function releaseStageBuffers() {
  cancelHighlightsReleaseTimer();
  invalidateDryPageCache();
  _boundsMemo.clear();
  _lastLookaheadKey = '';
  for (const c of [_tilesCanvas, _highlightsCanvas, _dryCanvas, _wetCanvas]) {
    if (!c) continue;
    c.width = 0;
    c.height = 0;
  }
  if (_highlightsCanvas && _highlightsCanvas.style) {
    _highlightsCanvas.style.display = 'none';
  }
  _stageBuffersActive = false;
  _highlightsAllocated = false;
  _dryCanvasHasContent = false;
  _highlightsCanvasHasContent = false;
  _wetCanvasDirty = false;
}

export function resize() {
  updateStageRect();
  const r = _stageRect;
  if (!r || r.width <= 0 || r.height <= 0) return;
  state.dpr = Math.min(2.0, Math.max(1, window.devicePixelRatio || 1));

  if (!hasOpenDocument()) {
    releaseStageBuffers();
    return;
  }

  for (const c of [_tilesCanvas, _dryCanvas, _wetCanvas]) {
    if (c && c.style && c.style.display === 'none') c.style.display = '';
  }
  const w = Math.round(r.width * state.dpr);
  const h = Math.round(r.height * state.dpr);
  const needResize = !_stageBuffersActive ||
    (_tilesCanvas && (_tilesCanvas.width !== w || _tilesCanvas.height !== h)) ||
    (_dryCanvas && (_dryCanvas.width !== w || _dryCanvas.height !== h)) ||
    (_wetCanvas && (_wetCanvas.width !== w || _wetCanvas.height !== h));
  if (!needResize) return;

  _tctx = sizeCanvas(_tilesCanvas, w, h);
  _dctx = sizeCanvas(_dryCanvas, w, h);
  _wctx = sizeCanvas(_wetCanvas, w, h);
  if (_highlightsAllocated || _highlightsCanvasHasContent) {
    if (_highlightsCanvas && _highlightsCanvas.style) _highlightsCanvas.style.display = '';
    _hctx = sizeCanvas(_highlightsCanvas, w, h);
    _highlightsAllocated = !!_hctx;
  } else {
    releaseHighlightsCanvas();
  }
  _stageBuffersActive = true;

  // Repaint #tiles synchronously alongside #dry: ResizeObserver runs after rAF
  // and right before paint, so deferring redrawTiles() to the next rAF would
  // leave #tiles blank (PDF vanished, only drawings visible) on every frame of
  // drawer slide-out transitions or window resizes. Clear queued redraw flags
  // so viewport.handleResize()'s rAF doesn't double-paint the same frame.
  _needTilesFrame = false;
  _needDryFrame = false;
  redrawTiles();
  redrawAll();
}

/**
 * Unified single-rAF frame scheduler: keeps `#tiles` (PDF), `#dry` (ink), and
 * viewport chrome updates in exact pixel lockstep on the same vsync callback,
 * preventing 1-frame ink-vs-PDF drift during fast scrolling.
 */
export function scheduleFrame({ tiles: wantTiles = false, dry: wantDry = false, afterFrame = null } = {}) {
  if (wantTiles) _needTilesFrame = true;
  if (wantDry) _needDryFrame = true;
  if (typeof afterFrame === 'function' && !_afterFrameHooks.includes(afterFrame)) {
    _afterFrameHooks.push(afterFrame);
  }
  if (_frameRafPending) return;
  _frameRafPending = true;
  requestAnimationFrame(() => {
    const doTiles = _needTilesFrame;
    const doDry = _needDryFrame;
    const hooks = _afterFrameHooks.length ? _afterFrameHooks.splice(0) : null;
    _needTilesFrame = false;
    _needDryFrame = false;
    _frameRafPending = false;
    try {
      if (doTiles) redrawTiles();
      if (doDry) redrawAll();
      if (hooks) {
        for (let i = 0; i < hooks.length; i++) hooks[i]();
      }
    } finally {
      if ((_needTilesFrame || _needDryFrame || _afterFrameHooks.length) && !_frameRafPending) {
        scheduleFrame();
      }
    }
  });
}

export function scheduleRedrawTiles() {
  scheduleFrame({ tiles: true });
}

export function getTilesEpoch() {
  return _redrawTilesEpoch;
}

function paneModel(pane = 'left') {
  const tab = (pane === 'right' && _viewport && _viewport.splitMode)
    ? sessions.getTabForPane('right')
    : sessions.getTabForPane('left');
  if (!tab || tab.id === sessions.getActiveTabId()) {
    return {
      docId: state.activeSessionId || 'primary',
      pageInfos: state.pageInfos || [],
      images: state.images || [],
      textObjects: state.textObjects || [],
      sheetLayers: state.sheetLayers || {},
      strokesForSheet: sheet => documentOps.getStrokesForSheet(sheet),
      isLayerVisible: (sheet, layerIdx) => documentOps.isLayerVisible(sheet, layerIdx),
      isActive: true,
    };
  }
  return {
    docId: tab.id,
    pageInfos: tab.pageInfos || [],
    images: tab.images || [],
    textObjects: tab.textObjects || [],
    sheetLayers: tab.sheetLayers || {},
    strokesForSheet: sheet => {
      if (!tab._strokesBySheet) {
        const bySheet = new Map();
        for (const s of (tab.strokes || [])) {
          if (!s || s.deleted) continue;
          const k = s.sheet || 0;
          let bucket = bySheet.get(k);
          if (!bucket) {
            bucket = [];
            bySheet.set(k, bucket);
          }
          bucket.push(s);
        }
        tab._strokesBySheet = bySheet;
      }
      return tab._strokesBySheet.get(sheet) || [];
    },
    isLayerVisible: (sheet, layerIdx) => {
      const list = tab.sheetLayers && tab.sheetLayers[sheet];
      if (!Array.isArray(list) || !list.length) return true;
      const l = list[layerIdx || 0];
      return !l || l.visible !== false;
    },
    isActive: false,
  };
}

let _lastMotionSig = '';
let _lastZoomSig = '';
let _lastMotionPanX = 0;
let _lastMotionPanY = 0;
let _lastMotionRightPanY = 0;
let _lastMotionTs = 0;
let _scrollVelocityEma = 0;

export function redrawTiles() {
  if (!_tctx || !_tilesCanvas || !_viewport) return;
  if (!hasOpenDocument()) return;
  ensureStageCanvasesSized();
  if (!_tilesCanvas.width || !_tilesCanvas.height) return;
  const zoomSig = `${Math.round(_viewport.zoom * 1000)}|${_viewport.splitMode ? Math.round(_viewport.rightZoom * 1000) : ''}`;
  if ((_lastZoomSig && zoomSig !== _lastZoomSig) || _viewport._nativePinch) {
    tiles.notifyZoomActivity(() => {
      if (_viewport) scheduleRedrawTiles();
    });
  }
  _lastZoomSig = zoomSig;
  const curPanX = _viewport.panX || 0;
  const curPanY = _viewport.panY || 0;
  const curRightPanY = _viewport.splitMode ? (_viewport.rightPanY || 0) : 0;
  const motionSig = `${Math.round(curPanX)},${Math.round(curPanY)},${zoomSig}|${_viewport.splitMode ? `${Math.round(_viewport.rightPanX || 0)},${Math.round(curRightPanY)}` : ''}`;
  if (_lastMotionSig && motionSig !== _lastMotionSig) {
    const nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const dtMs = nowMs - _lastMotionTs;
    const dist = Math.hypot(curPanX - _lastMotionPanX, curPanY - _lastMotionPanY) + Math.abs(curRightPanY - _lastMotionRightPanY);
    if (dtMs > 0 && dtMs < 160) {
      const instVel = (dist * 1000) / Math.max(8, dtMs);
      _scrollVelocityEma = _scrollVelocityEma > 0 ? (_scrollVelocityEma * 0.55 + instVel * 0.45) : instVel;
    } else {
      // Discrete jump (PgDown / goToPage / single wheel click): stay at 0 so
      // full-res starts immediately; fast-scroll deferral engages on sustained motion.
      _scrollVelocityEma = 0;
    }
    _lastMotionTs = nowMs;
    tiles.notifyScrollActivity(_scrollVelocityEma, () => {
      _scrollVelocityEma = 0;
      if (_viewport) scheduleRedrawTiles();
    });
  }
  _lastMotionPanX = curPanX;
  _lastMotionPanY = curPanY;
  _lastMotionRightPanY = curRightPanY;
  _lastMotionSig = motionSig;

  const drawEpoch = ++_redrawTilesEpoch;
  _tctx.setTransform(1, 0, 0, 1, 0, 0);
  _tctx.clearRect(0, 0, _tilesCanvas.width, _tilesCanvas.height);
  if ('imageSmoothingQuality' in _tctx) {
    _tctx.imageSmoothingQuality = (tiles.isScrollActive() || tiles.isZoomActive()) ? 'low' : 'medium';
  }

  const panes = visiblePanes();
  const models = {};
  const visibleByPane = {};
  let allOnScreenDarkTemplate = panes.length > 0;
  let sawOnScreenPage = false;

  // Pass 1: inspect ONLY pages actually intersecting the viewport (zero 96px
  // overscan bleed) so scrolling onto a dark page immediately disables the
  // canvas-wide CSS invert filter instead of double-inverting it to white.
  for (const pane of panes) {
    const model = paneModel(pane);
    models[pane] = model;
    if (typeof _viewport.syncLayoutForPane === 'function') {
      _viewport.syncLayoutForPane(pane, model.pageInfos);
    }
    const visiblePages = _viewport.getVisiblePages(pane, 96);
    visibleByPane[pane] = visiblePages;
    const bounds = paneBounds(pane);
    for (const pl of visiblePages) {
      const [, sy0] = _viewport.worldToScreen(pl.x, pl.y, pane);
      const [, sy1] = _viewport.worldToScreen(pl.x, pl.y + pl.height, pane);
      if (sy1 <= bounds.y || sy0 >= bounds.y + bounds.height) continue;
      sawOnScreenPage = true;
      const pi = model.pageInfos && model.pageInfos[pl.sheet];
      if (!isSheetDarkPaper(pl.sheet, model.docId, pi)) allOnScreenDarkTemplate = false;
    }
  }

  const nativeDark = sawOnScreenPage && allOnScreenDarkTemplate ? 'true' : 'false';
  if (nativeDark !== _lastNativeDark) {
    _lastNativeDark = nativeDark;
    const stageEl = typeof document !== 'undefined' ? document.getElementById('stage') : null;
    for (const c of [_tilesCanvas, _highlightsCanvas, _dryCanvas, _wetCanvas, stageEl]) {
      if (c && c.dataset) {
        if (nativeDark === 'true') c.dataset.nativeDark = 'true';
        else delete c.dataset.nativeDark;
      }
    }
    if (
      _tilesCanvas
      && (_tilesCanvas.classList.contains('reading-mode-dark') || _tilesCanvas.classList.contains('reading-mode-system-dark'))
    ) {
      invalidateDryPageCache();
      scheduleFrame({ dry: true });
    }
  }

  // Pass 2: paint page paper backgrounds; if mixed light + dark pages are on
  // screen while CSS invert is active, pre-invert dark template pages so CSS
  // invert(1) restores their harmonized dark shade without double-inverting.
  const cssInvertActive = isCanvasCssInvertActive();
  const curReadingMode = state.readingMode || 'normal';
  for (const pane of panes) {
    const model = models[pane];
    const visiblePages = visibleByPane[pane] || [];
    const bounds = paneBounds(pane);
    const z = (pane === 'right' && _viewport.splitMode) ? _viewport.rightZoom : _viewport.zoom;
    _tctx.save();
    _tctx.setTransform(1, 0, 0, 1, 0, 0);
    _tctx.scale(state.dpr, state.dpr);
    clipToPane(_tctx, pane);
    for (const pl of visiblePages) {
      const pi = model.pageInfos && model.pageInfos[pl.sheet];
      const [, sy0] = _viewport.worldToScreen(pl.x, pl.y, pane);
      const [, sy1] = _viewport.worldToScreen(pl.x, pl.y + pl.height, pane);
      if (sy1 < bounds.y - 24 || sy0 > bounds.y + bounds.height + 24) continue;
      const skipOpaquePaperFill = tiles.hasCachedFullPageTile(pl.sheet, pi, z, state.dpr, model.docId);
      const pageIsDark = isSheetDarkPaper(pl.sheet, model.docId, pi);
      templates.drawPageBackground(_tctx, pl, _viewport, pi, state.dpr, pane, {
        skipOpaquePaperFill,
        readingMode: curReadingMode,
        preInvertForCssFilter: cssInvertActive && pageIsDark,
      });
    }
    _tctx.restore();
  }

  const isCurrentEpoch = () => drawEpoch === _redrawTilesEpoch;
  const missing = [];
  const visibleKeys = new Set();
  for (const pane of panes) {
    const model = models[pane];
    const visiblePages = visibleByPane[pane];
    if (!visiblePages || !visiblePages.length) continue;
    const bounds = paneBounds(pane);
    for (const pl of visiblePages) {
      const pi = model.pageInfos && model.pageInfos[pl.sheet];
      if (!pi) continue;
      tiles.redrawTilesForPage(
        _tctx, pane, pi, pl, _viewport, state.dpr, bounds, clipToPane, isCurrentEpoch, missing, model.docId, visibleKeys,
      );
    }
    if (!isCurrentEpoch()) return;
  }

  tiles.setVisibleTileKeys(visibleKeys);
  tiles.evictTileCache();

  // Always update the visible queue (even when empty, so Tier-1 lookahead can
  // immediately pump upcoming pages into GPU memory).
  tiles.fetchMissingTiles(missing, () => {
    if (_viewport) scheduleRedrawTiles();
  });

  // Continuously prefetch upcoming pages directly into frontend GPU memory
  // in scroll direction (never debounced away by continuous scrolling).
  scheduleLookaheadPrefetch(panes, visibleByPane, models);
}

let _lastNativeDark = null;
let _lastPrefetchPanY = 0;
let _lastScrollDir = 1; // +1 = down, -1 = up
let _lastLookaheadKey = '';

function isPageCurrentlyVisible(sheet) {
  if (!_viewport || sheet == null) return false;
  const panes = visiblePanes();
  for (let i = 0; i < panes.length; i++) {
    const vis = _viewport.getVisiblePages(panes[i]);
    for (let j = 0; j < vis.length; j++) {
      if (vis[j].sheet === sheet) return true;
    }
  }
  return false;
}

/**
 * Continuously prefetch adjacent pages directly into the frontend GPU
 * `ImageBitmap` cache in the active scroll direction:
 *   - Tier 1 (full-res): `+1, +2, +3, -1` (or `-1, -2, -3, +1` scrolling up)
 *   - Tier 2 (512px fast preview): `+4..+8, -2..-3` (or `-4..-8, +2..+3`)
 * Visible misses always preempt lookahead.
 */
function scheduleLookaheadPrefetch(panes, visibleByPane, models) {
  if (!_viewport || state.presentationMode || state.cur) {
    if (_lastLookaheadKey !== '') {
      _lastLookaheadKey = '';
      tiles.scheduleLookaheadPages([], []);
    }
    return;
  }

  const curPanY = _viewport.panY;
  if (Math.abs(curPanY - _lastPrefetchPanY) > 0.5) {
    _lastScrollDir = curPanY > _lastPrefetchPanY ? -1 : 1;
    _lastPrefetchPanY = curPanY;
  }
  const scrollingUp = _lastScrollDir < 0;

  // Build compact signature of visible sheet range + zoom + scroll dir so
  // pure intra-page pan/scroll frames skip rebuilding lookahead target arrays.
  let lookKey = `${scrollingUp ? 'u' : 'd'}:${state.dpr || 1}:${_viewport.splitMode ? 1 : 0}`;
  for (let p = 0; p < panes.length; p++) {
    const pane = panes[p];
    const model = models[pane];
    const vis = visibleByPane[pane];
    const z = (pane === 'right' && _viewport.splitMode) ? _viewport.rightZoom : _viewport.zoom;
    const len = vis ? vis.length : 0;
    const first = len ? vis[0].sheet : -1;
    const last = len ? vis[len - 1].sheet : -1;
    lookKey += `|${model ? model.docId : ''}:${model && model.pageInfos ? model.pageInfos.length : 0}:${first}-${last}:${Math.round(z * 100)}`;
  }
  if (lookKey === _lastLookaheadKey) return;
  _lastLookaheadKey = lookKey;

  const fullTargets = [];
  const previewTargets = [];
  for (let p = 0; p < panes.length; p++) {
    const pane = panes[p];
    const model = models[pane];
    const pageInfos = model && model.pageInfos;
    if (!pageInfos || !pageInfos.length) continue;
    const vis = visibleByPane[pane];
    if (!vis || !vis.length) continue;

    let firstVis = vis[0].sheet;
    let lastVis = vis[0].sheet;
    for (let i = 1; i < vis.length; i++) {
      if (vis[i].sheet < firstVis) firstVis = vis[i].sheet;
      if (vis[i].sheet > lastVis) lastVis = vis[i].sheet;
    }

    const zoom = (pane === 'right' && _viewport.splitMode) ? _viewport.rightZoom : _viewport.zoom;
    const pushTarget = (arr, idx) => {
      if (idx < 0 || idx >= pageInfos.length) return;
      const pi = pageInfos[idx];
      if (!pi || pi.canvas || pi.blank || templates.hasCustomPaperColor(pi.template)) return;
      arr.push({
        sheet: idx,
        width_pt: pi.width_pt || 595,
        height_pt: pi.height_pt || 842,
        zoom,
        dpr: state.dpr || 1,
        docId: model.docId,
      });
    };

    if (scrollingUp) {
      pushTarget(fullTargets, firstVis - 1);
      pushTarget(fullTargets, firstVis - 2);
      if (!_viewport.splitMode) {
        for (let k = 3; k <= 6; k++) pushTarget(previewTargets, firstVis - k);
        pushTarget(previewTargets, lastVis + 1);
      }
    } else {
      pushTarget(fullTargets, lastVis + 1);
      pushTarget(fullTargets, lastVis + 2);
      if (!_viewport.splitMode) {
        for (let k = 3; k <= 6; k++) pushTarget(previewTargets, lastVis + k);
        pushTarget(previewTargets, firstVis - 1);
      }
    }
  }

  tiles.scheduleLookaheadPages(fullTargets, previewTargets, result => {
    if (result && _viewport && isPageCurrentlyVisible(result.page)) {
      scheduleRedrawTiles();
    }
  });
}

export function scheduleRedrawAll() {
  scheduleFrame({ dry: true });
}

// ---------------------------------------------------------------------------
// Offscreen per-page #dry bitmap cache
// ---------------------------------------------------------------------------
// Panning/scrolling with 300+ strokes per page previously re-rasterized every
// vector ribbon on every frame (5–18 ms/frame). A page rendered at the current
// quantized scale is cached offscreen, so a pure pan frame becomes N single
// `drawImage` blits (< 0.3 ms/page, effectively O(1) in annotation count).
const _dryPageCache = new Map(); // cacheKey -> { cacheKey, canvas, ctx, versionKey, scale, targetW, targetH, bytes, lastUsed }
let _pinnedDryKeys = new Set();
const _drySheetVersions = new Map(); // sheet -> invalidation counter
let _dryGlobalVersion = 1;
let _dryRenderCount = 0;

const DRY_CACHE_MAX_PAGES = 4;
const DRY_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const DRY_CACHE_MAX_SCALE = 3.0; // device pixels per layout point
const DRY_CACHE_MIN_STROKES = 32; // Below this, direct vector draw is <0.15ms and saves 10-25 MiB/page!
const _lastPaneRenderScale = { left: 0, right: 0 };
let _dryZoomSettleTimer = null;

function scheduleDryZoomSettle() {
  if (_dryZoomSettleTimer) clearTimeout(_dryZoomSettleTimer);
  _dryZoomSettleTimer = setTimeout(() => {
    _dryZoomSettleTimer = null;
    if (_viewport) scheduleRedrawAll();
  }, 110);
}

/**
 * Incrementally paint a newly committed opaque pen stroke into any up-to-date
 * cached offscreen #dry page bitmap(s) for its sheet. Returns true if the cache
 * stays valid (either painted into cached bitmaps or no stale bitmap exists),
 * avoiding full 2,000-stroke page re-rasterizations on every pen-up.
 */
function paintStrokeIntoDryCache(stroke) {
  if (!stroke || !window.Ink || typeof window.Ink.drawStroke !== 'function') return false;
  const sheet = stroke.sheet || 0;
  if (!documentOps.isLayerVisible(sheet, stroke.layer || 0)) return true;
  if (!_viewport) return false;
  const activePane = (_viewport.splitMode && state.drawingPane === 'right') ? 'right' : 'left';
  const pl = _viewport.getPageLayout(sheet, activePane);
  if (!pl) return false;

  // Check if the stroke fits inside the page rectangle; if it spills into the
  // margin, it is rendered by the overflow vector pass on top of the cached
  // in-bounds bitmap, so the cached in-bounds bitmap itself stays untouched!
  const b = stroke.bbox;
  const eps = 0.5;
  const margin = (stroke.base_width || 2) / 2;
  const fitsInPage = !!(b && Number.isFinite(b[0]) &&
    (b[0] - margin) >= -eps && (b[1] - margin) >= -eps &&
    (b[2] + margin) <= pl.width + eps && (b[3] + margin) <= pl.height + eps);
  if (!fitsInPage) return true;

  const docId = state.activeSessionId || 'primary';
  const nativeDarkPage = isSheetDarkPaper(sheet, docId);
  const preInvertForCssFilter = isCanvasCssInvertActive() && nativeDarkPage;
  const darkPaper = effectiveStrokeDarkPaper(sheet, docId);
  const prefix = `${docId}:${sheet}:`;
  for (const [key, entry] of _dryPageCache) {
    if (!key.startsWith(prefix) || !entry || !entry.ctx) continue;
    const offCtx = entry.ctx;
    offCtx.save();
    offCtx.setTransform(1, 0, 0, 1, 0, 0);
    offCtx.scale(entry.scale, entry.scale);
    offCtx.globalCompositeOperation = 'source-over';
    offCtx.globalAlpha = 1.0;
    window.Ink.drawStroke(offCtx, stroke, { darkPaper, preInvertForCssFilter });
    offCtx.restore();
    entry.lastUsed = performance.now();
  }
  return true;
}

/**
 * Find any already-cached, version-fresh offscreen #dry bitmap for `(docId, sheet)`
 * at another scale so active pinch/wheel zoom frames can GPU-scale the bitmap
 * smoothly at 60/120 fps instead of re-rasterizing thousands of strokes per frame.
 */
function findCachedDryPageFallback(docId, sheet, pi) {
  const prefix = `${docId || 'primary'}:${sheet}:`;
  const invTag = isCanvasCssInvertActive() ? 'inv' : 'std';
  const expectedVerPrefix = `${docId || 'primary'}:${_dryGlobalVersion}:${_drySheetVersions.get(sheet) || 0}:${(pi && pi.template) ? pi.template : 'blank'}:${invTag}:`;
  let best = null;
  for (const [key, entry] of _dryPageCache) {
    if (!key.startsWith(prefix) || !entry || !entry.canvas) continue;
    if (!entry.versionKey || !entry.versionKey.startsWith(expectedVerPrefix)) continue;
    if (!best || entry.scale > best.scale) best = entry;
  }
  return best;
}

/**
 * Invalidate the cached #dry page bitmap(s).
 * @param {number|null} sheet  specific page sheet, or null/undefined for all
 */
export function invalidateDryPageCache(sheet = null, docId = null) {
  if (sheet === null || sheet === undefined) {
    _dryGlobalVersion++;
    _drySheetVersions.clear();
    _boundsMemo.clear();
    _pinnedDryKeys.clear();
    for (const entry of _dryPageCache.values()) releaseDryEntry(entry);
    _dryPageCache.clear();
    return;
  }
  const prev = _drySheetVersions.get(sheet) || 0;
  _drySheetVersions.set(sheet, prev + 1);
  for (const key of Array.from(_boundsMemo.keys())) {
    if (docId ? key === `${docId}:${sheet}` : key.endsWith(`:${sheet}`)) _boundsMemo.delete(key);
  }
  const exactPrefix = docId ? `${docId}:${sheet}:` : null;
  const needle = `:${sheet}:`;
  const altPrefix = `${sheet}:`;
  for (const key of Array.from(_dryPageCache.keys())) {
    if (exactPrefix ? !key.startsWith(exactPrefix) : (!key.includes(needle) && !key.startsWith(altPrefix))) continue;
    releaseDryEntry(_dryPageCache.get(key));
    _dryPageCache.delete(key);
    _pinnedDryKeys.delete(key);
  }
}

export function getDryPageCacheSize() {
  return _dryPageCache.size;
}

/** Number of full page-bitmap rasterizations since load — a test/debug hook. */
export function getDryPageRenderCount() {
  return _dryRenderCount;
}

/** Diagnostics snapshot of the #dry page cache (test/debug aid). */
export function getDryPageCacheDebug() {
  const entries = [];
  for (const [key, entry] of _dryPageCache) {
    entries.push({ key, versionKey: entry.versionKey, bytes: entry.bytes, w: entry.targetW, h: entry.targetH });
  }
  return {
    globalVersion: _dryGlobalVersion,
    sheetVersions: Object.fromEntries(_drySheetVersions),
    renderCount: _dryRenderCount,
    entries,
  };
}

function releaseDryEntry(entry) {
  if (!entry || !entry.canvas) return;
  try {
    entry.canvas.width = 0;
    entry.canvas.height = 0;
  } catch (_) { /* canvas already disposed */ }
}

function evictDryPageCache() {
  let totalBytes = 0;
  for (const entry of _dryPageCache.values()) totalBytes += entry.bytes;
  if (_dryPageCache.size <= DRY_CACHE_MAX_PAGES && (_dryPageCache.size <= 1 || totalBytes <= DRY_CACHE_MAX_BYTES)) {
    return;
  }
  // Never evict dry page bitmaps pinned by the currently visible frame: at
  // renderScale=3.0 (150% @ 2x DPR), two visible annotated A4 pages total
  // ~36 MiB (> 32 MiB) and would otherwise ping-pong re-rasterize on every pan.
  for (const [key, entry] of _dryPageCache.entries()) {
    if (_dryPageCache.size <= DRY_CACHE_MAX_PAGES && (_dryPageCache.size <= 1 || totalBytes <= DRY_CACHE_MAX_BYTES)) {
      break;
    }
    if (_pinnedDryKeys.has(key)) continue;
    _dryPageCache.delete(key);
    totalBytes = Math.max(0, totalBytes - (entry ? entry.bytes : 0));
    releaseDryEntry(entry);
  }
}

function dryCacheVersionKey(docId, sheet, pi, targetW, targetH) {
  const template = (pi && pi.template) ? pi.template : 'blank';
  const invTag = isCanvasCssInvertActive() ? 'inv' : 'std';
  return `${docId || 'primary'}:${_dryGlobalVersion}:${_drySheetVersions.get(sheet) || 0}:${template}:${invTag}:${targetW}x${targetH}`;
}

function itemWithinPage(x0, y0, x1, y1, w, h) {
  const eps = 0.5;
  return x0 >= -eps && y0 >= -eps && x1 <= w + eps && y1 <= h + eps;
}

function strokeWithinPage(s, w, h) {
  if ((!s.bbox || !Number.isFinite(s.bbox[0])) && s.points && s.points.length && window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
    s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
  }
  if (!s.bbox || !Number.isFinite(s.bbox[0])) return false;
  const margin = (s.base_width || 2) / 2;
  return itemWithinPage(s.bbox[0] - margin, s.bbox[1] - margin, s.bbox[2] + margin, s.bbox[3] + margin, w, h);
}

/**
 * Render one page's annotations (template guidelines, images, text, ink) in
 * page-local coordinates. The caller applies the page translate/scale.
 * When `filterMode` is `'inBounds'`, only items fitting inside `[0..w, 0..h]`
 * are drawn (for the page-sized offscreen bitmap cache). When `'overflow'`,
 * only items extending into the page margin are drawn (drawn as vectors
 * alongside the cached bitmap so margin ink stays crisp without disqualifying
 * the other 2,000 in-bounds strokes from caching).
 */
function drawPageContent(ctx, pl, pi, model = null, filterMode = 'all', opts = null) {
  const active = !model || model.isActive;
  const imgList = active ? (state.images || []) : (model.images || []);
  const txtList = active ? (state.textObjects || []) : (model.textObjects || []);
  const pageW = pl.width;
  const pageH = pl.height;
  const inBoundsOnly = filterMode === 'inBounds';
  const overflowOnly = filterMode === 'overflow';
  const drawMode = (opts && opts.drawMode) || 'all'; // 'all' | 'opaque' | 'highlights'
  const nativeDarkPage = isSheetDarkPaper(pl.sheet, model && model.docId, pi);
  const preInvertGuidelines = isCanvasCssInvertActive() && nativeDarkPage;
  const isDarkPage = nativeDarkPage && !isCanvasCssInvertActive();

  // 0. Page template guidelines (always inside page bounds)
  if (drawMode !== 'highlights' && !overflowOnly && pi && pi.template && pi.template !== 'blank') {
    templates.drawPageTemplateGuidelines(ctx, pi.template, pageW, pageH, { preInvertForCssFilter: preInvertGuidelines });
  }

  const sheetStrokes = (window.Ink && typeof window.Ink.drawStroke === 'function')
    ? (active ? documentOps.getStrokesForSheet(pl.sheet) : model.strokesForSheet(pl.sheet))
    : [];
  const layerVisible = active
    ? (sheet, layerIdx) => documentOps.isLayerVisible(sheet, layerIdx)
    : (sheet, layerIdx) => model.isLayerVisible(sheet, layerIdx);

  // Determine highest layer index present across layers config, images, and strokes.
  const configuredLayers = active
    ? documentOps.getLayersForSheet(pl.sheet).length
    : ((model && model.sheetLayers && model.sheetLayers[pl.sheet] && model.sheetLayers[pl.sheet].length) || 1);
  let maxLayer = Math.max(0, configuredLayers - 1);
  for (const img of imgList) {
    if (!img.deleted && img.sheet === pl.sheet && (img.layer || 0) > maxLayer) maxLayer = img.layer || 0;
  }
  for (const s of sheetStrokes) {
    if (!s.deleted && (s.layer || 0) > maxLayer) maxLayer = s.layer || 0;
  }

  const drawSingleImage = (img) => {
    if (inBoundsOnly || overflowOnly) {
      const fits = itemWithinPage(img.x, img.y, img.x + img.width, img.y + img.height, pageW, pageH);
      if (inBoundsOnly ? !fits : fits) return;
    }
    if (active && state.transformMode && (state.selectedImages || []).some(si => String(si.id) === String(img.id))) {
      return;
    }
    let el = img._el;
    const url = img.dataUrl || img.data_url;
    if (!el && url && typeof Image !== 'undefined' && /^data:image\/(png|jpe?g|webp|gif|bmp);base64,/i.test(url)) {
      el = new Image();
      el.onload = () => {
        invalidateDryPageCache(img.sheet);
        scheduleRedrawAll();
      };
      el.src = url;
      img._el = el;
    }
    if (el && el.complete && el.naturalWidth > 0) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1.0;
      try {
        ctx.drawImage(el, img.x, img.y, img.width, img.height);
      } catch (_) {}
    }
  };

  const drawSingleStroke = (s) => {
    const isMultiplyHighlight = s.kind === 'highlighter' && !isDarkPage;
    if (drawMode === 'opaque' && isMultiplyHighlight) return;
    if (drawMode === 'highlights' && !isMultiplyHighlight) return;
    if (inBoundsOnly || overflowOnly) {
      const fits = strokeWithinPage(s, pageW, pageH);
      if (inBoundsOnly ? !fits : fits) return;
    } else if (s.bbox) {
      const margin = s.base_width || (s.kind === 'highlighter' ? 16 : 4);
      if (
        s.bbox[2] < -margin ||
        s.bbox[0] > pageW + margin ||
        s.bbox[3] < -margin ||
        s.bbox[1] > pageH + margin
      ) {
        return;
      }
    }
    if (s.kind !== 'highlighter') {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1.0;
    }
    window.Ink.drawStroke(ctx, s, { darkPaper: isDarkPage, preInvertForCssFilter: preInvertGuidelines });
  };

  // Render strictly layer-by-layer (Layer 0 at bottom -> higher layers on top).
  // Fast zero-allocation path when no object on this layer carries an explicit
  // `zOrder`/`z_order`: draws in canonical natural tiers (Below-ink images ->
  // Highlighters -> Pen/Shape strokes -> Above-ink images) without allocating
  // wrapper objects or sorting thousands of strokes.
  for (let layerIdx = 0; layerIdx <= maxLayer; layerIdx++) {
    if (!layerVisible(pl.sheet, layerIdx)) continue;
    let hasExplicitZ = false;
    let hasLayerImages = false;
    if (drawMode !== 'highlights') {
      for (let i = 0; i < imgList.length; i++) {
        const img = imgList[i];
        if (img.deleted || img.sheet !== pl.sheet || (img.layer || 0) !== layerIdx) continue;
        hasLayerImages = true;
        const zr = img.zOrder ?? img.z_order;
        if (typeof zr === 'number' && Number.isFinite(zr)) {
          hasExplicitZ = true;
          break;
        }
      }
    }
    if (!hasExplicitZ) {
      for (let i = 0; i < sheetStrokes.length; i++) {
        const s = sheetStrokes[i];
        if (s.deleted || (s.layer || 0) !== layerIdx) continue;
        const zr = s.zOrder ?? s.z_order;
        if (typeof zr === 'number' && Number.isFinite(zr)) {
          hasExplicitZ = true;
          break;
        }
      }
    }

    if (!hasExplicitZ) {
      if (hasLayerImages) {
        for (let i = 0; i < imgList.length; i++) {
          const img = imgList[i];
          if (img.deleted || img.sheet !== pl.sheet || (img.layer || 0) !== layerIdx) continue;
          if (!(img.aboveInk || img.above_ink)) drawSingleImage(img);
        }
      }
      let anyHighlighter = false;
      for (let i = 0; i < sheetStrokes.length; i++) {
        const s = sheetStrokes[i];
        if (s.deleted || (s.layer || 0) !== layerIdx) continue;
        if (s.kind === 'highlighter') {
          anyHighlighter = true;
          const isMultiplyHighlight = !isDarkPage;
          if (drawMode === 'opaque' && isMultiplyHighlight) continue;
          drawSingleStroke(s);
        }
      }
      if (drawMode !== 'highlights') {
        for (let i = 0; i < sheetStrokes.length; i++) {
          const s = sheetStrokes[i];
          if (s.deleted || (s.layer || 0) !== layerIdx) continue;
          if (anyHighlighter && s.kind === 'highlighter') continue;
          drawSingleStroke(s);
        }
        if (hasLayerImages) {
          for (let i = 0; i < imgList.length; i++) {
            const img = imgList[i];
            if (img.deleted || img.sheet !== pl.sheet || (img.layer || 0) !== layerIdx) continue;
            if (img.aboveInk || img.above_ink) drawSingleImage(img);
          }
        }
      }
      continue;
    }

    /** @type {Array<{ kind: 'image' | 'stroke', z: number, seq: number, item: any }>} */
    const layerItems = [];
    let seq = 0;
    if (drawMode !== 'highlights') {
      for (const img of imgList) {
        if (img.deleted || img.sheet !== pl.sheet || (img.layer || 0) !== layerIdx) continue;
        layerItems.push({ kind: 'image', z: documentOps.getEffectiveZ(img, 'image'), seq: seq++, item: img });
      }
    }
    for (const s of sheetStrokes) {
      if (s.deleted || (s.layer || 0) !== layerIdx) continue;
      const isMultiplyHighlight = s.kind === 'highlighter' && !isDarkPage;
      if (drawMode === 'opaque' && isMultiplyHighlight) continue;
      if (drawMode === 'highlights' && !isMultiplyHighlight) continue;
      layerItems.push({ kind: 'stroke', z: documentOps.getEffectiveZ(s, 'stroke'), seq: seq++, item: s });
    }
    layerItems.sort((a, b) => (a.z - b.z) || (a.seq - b.seq));
    for (const entry of layerItems) {
      if (entry.kind === 'image') {
        drawSingleImage(entry.item);
      } else {
        drawSingleStroke(entry.item);
      }
    }
  }

  if (drawMode === 'highlights') return;

  // 5. Direct in-place text objects (always crisp & legible on top)
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1.0;
  if (txtList.length) {
    for (const t of txtList) {
      if (!t.deleted && t.sheet === pl.sheet && t.text) {
        if (inBoundsOnly || overflowOnly) {
          const tw = t.width || Math.max(120, (t.text || '').length * 8);
          const th = t.height || 32;
          const fits = itemWithinPage(t.x, t.y, t.x + tw, t.y + th, pageW, pageH);
          if (inBoundsOnly ? !fits : fits) continue;
        }
        if (active && state.transformMode && (state.selectedTextObjects || []).some(st => String(st.id) === String(t.id))) {
          continue;
        }
        ctx.save();
        ctx.fillStyle = t.color || '#141724';
        const size = t.fontSize || t.font_size || 16;
        ctx.font = noteFont(size, t.bold, t.italic);
        ctx.textBaseline = 'top';
        const lines = (t.text || '').split('\n');
        const lineHeight = size * 1.35;
        lines.forEach((line, idx) => {
          ctx.fillText(line, t.x, t.y + idx * lineHeight);
        });
        ctx.restore();
      }
    }
  }
}

const _boundsMemo = new Map(); // `${docId}:${sheet}` -> { key, within }

/**
 * Whether every annotation on this page lies inside the page rectangle.
 * Memoized by `(version, counts, page dims)` so cached pan frames check it in
 * O(1) instead of scanning thousands of strokes per frame.
 */
function pageContentWithinBounds(pl, model = null) {
  const active = !model || model.isActive;
  const w = pl.width;
  const h = pl.height;
  const docId = model ? model.docId : (state.activeSessionId || 'primary');
  const strokeList = active ? documentOps.getStrokesForSheet(pl.sheet) : model.strokesForSheet(pl.sheet);
  const imgList = active ? (state.images || []) : (model.images || []);
  const txtList = active ? (state.textObjects || []) : (model.textObjects || []);

  const memoSlot = `${docId}:${pl.sheet}`;
  const memoKey = `${_dryGlobalVersion}:${_drySheetVersions.get(pl.sheet) || 0}:${strokeList.length}:${imgList.length}:${txtList.length}:${w}x${h}`;
  const cached = _boundsMemo.get(memoSlot);
  if (cached && cached.key === memoKey) {
    return cached.within;
  }

  let within = true;
  for (let i = 0; i < strokeList.length; i++) {
    const s = strokeList[i];
    if (s.deleted) continue;
    if (!strokeWithinPage(s, w, h)) {
      within = false;
      break;
    }
  }

  if (within) {
    for (let i = 0; i < imgList.length; i++) {
      const img = imgList[i];
      if (img.deleted || (img.sheet || 0) !== pl.sheet) continue;
      if (!itemWithinPage(img.x, img.y, img.x + img.width, img.y + img.height, w, h)) {
        within = false;
        break;
      }
    }
  }

  if (within) {
    for (let i = 0; i < txtList.length; i++) {
      const t = txtList[i];
      if (t.deleted || (t.sheet || 0) !== pl.sheet) continue;
      const tw = t.width || Math.max(120, (t.text || '').length * 8);
      const th = t.height || 32;
      if (!itemWithinPage(t.x, t.y, t.x + tw, t.y + th, w, h)) {
        within = false;
        break;
      }
    }
  }

  if (_boundsMemo.size > 512) _boundsMemo.clear();
  _boundsMemo.set(memoSlot, { key: memoKey, within });
  return within;
}

function shouldCacheDryPage(pl, model = null) {
  const active = !model || model.isActive;
  const strokeList = active ? documentOps.getStrokesForSheet(pl.sheet) : model.strokesForSheet(pl.sheet);
  if (strokeList && strokeList.length >= DRY_CACHE_MIN_STROKES) return true;
  const imgList = active ? (state.images || []) : (model.images || []);
  for (let i = 0; i < imgList.length; i++) {
    const img = imgList[i];
    if (img && !img.deleted && (img.sheet || 0) === pl.sheet) return true;
  }
  const txtList = active ? (state.textObjects || []) : (model.textObjects || []);
  let txtCount = 0;
  for (let i = 0; i < txtList.length; i++) {
    const t = txtList[i];
    if (t && !t.deleted && (t.sheet || 0) === pl.sheet && t.text) {
      if (++txtCount >= 8) return true;
    }
  }
  return false;
}

/**
 * Return a cached offscreen canvas for one page at `z`, rendering it on miss.
 * Component-space bitmap caching keeps pan frames pixel-identical to the vector
 * path at the same zoom because the canvas is rendered at exactly
 * `pl.width * z * dpr` device pixels and blitted 1:1.
 */
function getOrRenderDryPage(pl, pi, z, model = null, pinnedKeys = null) {
  if (typeof document === 'undefined' || !document.createElement) return null;
  const docId = model ? model.docId : (state.activeSessionId || 'primary');
  const sheet = pl.sheet;
  const renderScale = z * state.dpr;
  if (!(renderScale > 0.01)) return null;
  const targetW = Math.max(1, Math.round(pl.width * renderScale));
  const targetH = Math.max(1, Math.round(pl.height * renderScale));
  const versionKey = dryCacheVersionKey(docId, sheet, pi, targetW, targetH);
  // One entry per (docId, page, scale): a split view with independent zooms or
  // two different documents keeps variants cached instead of re-rasterising.
  const cacheKey = `${docId}:${sheet}:${targetW}x${targetH}`;
  if (pinnedKeys) pinnedKeys.add(cacheKey);

  const existing = _dryPageCache.get(cacheKey);
  if (existing && existing.versionKey === versionKey && existing.canvas) {
    // Refresh LRU position.
    _dryPageCache.delete(cacheKey);
    _dryPageCache.set(cacheKey, existing);
    return existing;
  }

  const canvas = existing && existing.canvas ? existing.canvas : document.createElement('canvas');
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const offCtx = canvas.getContext('2d', { alpha: true });
  if (!offCtx) return null;
  _dryRenderCount++;
  offCtx.setTransform(1, 0, 0, 1, 0, 0);
  offCtx.clearRect(0, 0, targetW, targetH);
  offCtx.save();
  offCtx.scale(renderScale, renderScale);
  drawPageContent(offCtx, pl, pi, model, 'inBounds', { drawMode: _hctx ? 'opaque' : 'all' });
  offCtx.restore();

  const entry = {
    cacheKey,
    canvas,
    ctx: offCtx,
    versionKey,
    scale: renderScale,
    targetW,
    targetH,
    bytes: targetW * targetH * 4,
    lastUsed: performance.now(),
  };
  _dryPageCache.set(cacheKey, entry);
  if (!pinnedKeys) {
    evictDryPageCache();
  }
  return entry;
}

/**
 * Test/debug hook: whether the page's annotations fit inside the page-sized
 * offscreen bitmap, i.e. whether the cached fast path can be used.
 */
export function isPageCacheable(sheetIndex) {
  if (!_viewport || typeof _viewport.getPageLayout !== 'function') return false;
  const pl = _viewport.getPageLayout(sheetIndex);
  if (!pl) return false;
  return pageContentWithinBounds(pl);
}

let _dryCanvasHasContent = false;
let _highlightsCanvasHasContent = false;

export function redrawAll() {
  if (!_dctx || !_dryCanvas || !_viewport) return;
  if (!hasOpenDocument()) return;
  ensureStageCanvasesSized();
  if (!_dryCanvas.width || !_dryCanvas.height) return;

  const panes = visiblePanes();
  const hasGlobalOverlays = !!(
    state.textSelection ||
    (state.searchQuery && state.searchResults && state.searchResults.length) ||
    (state.mergeHighlight && Date.now() <= state.mergeHighlight.until) ||
    (state.selectedStrokes && state.selectedStrokes.length) ||
    (state.selectedImages && state.selectedImages.length) ||
    (state.selectedTextObjects && state.selectedTextObjects.length) ||
    state.lassoPath ||
    state.hoveredLink ||
    state.transformMode
  );

  // Fast path for scrolling over plain/unannotated PDF pages: if nothing needs
  // to be painted onto #dry or #highlights and both are already clean, skip
  // full-screen clearRect so WebKitGTK/Cairo does not re-composite at 60Hz.
  let anyDryContent = hasGlobalOverlays;
  let anyHighlightContent = false;
  const modelsByPane = {};
  const visibleByPane = {};
  if (state.inkVisible) {
    for (let p = 0; p < panes.length; p++) {
      const pane = panes[p];
      const model = paneModel(pane);
      if (typeof _viewport.syncLayoutForPane === 'function') {
        _viewport.syncLayoutForPane(pane, model.pageInfos);
      }
      const vis = _viewport.getVisiblePages(pane, 24);
      modelsByPane[pane] = model;
      visibleByPane[pane] = vis;
      if ((model.images && model.images.length) || (model.textObjects && model.textObjects.length)) {
        anyDryContent = true;
      }
      for (let i = 0; i < vis.length; i++) {
        const pl = vis[i];
        const pi = model.pageInfos && model.pageInfos[pl.sheet];
        const isDarkPage = isSheetDarkPaper(pl.sheet, model.docId, pi);
        if (pi && pi.template && pi.template !== 'blank') {
          anyDryContent = true;
        }
        const strokes = model.strokesForSheet ? model.strokesForSheet(pl.sheet) : [];
        if (strokes && strokes.length > 0) {
          for (let j = 0; j < strokes.length; j++) {
            const st = strokes[j];
            if (!st || st.deleted) continue;
            if (_hctx && st.kind === 'highlighter' && !isDarkPage) {
              anyHighlightContent = true;
            } else {
              anyDryContent = true;
            }
            if (anyDryContent && anyHighlightContent) break;
          }
        }
      }
    }
  }
  if (!anyDryContent && !_dryCanvasHasContent && !anyHighlightContent && !_highlightsCanvasHasContent) {
    if (_highlightsAllocated) scheduleReleaseHighlightsCanvas();
    if (_pinnedDryKeys.size > 0 || _dryPageCache.size > DRY_CACHE_MAX_PAGES) {
      _pinnedDryKeys.clear();
      evictDryPageCache();
    }
    if (!state.cur) clearWetIfDirty();
    return;
  }

  if (_highlightsCanvas) {
    if (anyHighlightContent) {
      if (ensureHighlightsCanvasSized() && _hctx) {
        _hctx.setTransform(1, 0, 0, 1, 0, 0);
        _hctx.clearRect(0, 0, _highlightsCanvas.width, _highlightsCanvas.height);
        _hctx.scale(state.dpr, state.dpr);
        _highlightsCanvasHasContent = true;
      }
    } else if (_highlightsAllocated || _highlightsCanvasHasContent) {
      // Clear immediately and defer freeing the GPU backing store until
      // highlighters stay off-screen for 4s so scrolling past highlighted pages
      // never triggers per-page GPU surface alloc/destroy or layer rebuilds.
      scheduleReleaseHighlightsCanvas();
    }
  }

  _dctx.setTransform(1, 0, 0, 1, 0, 0);
  _dctx.clearRect(0, 0, _dryCanvas.width, _dryCanvas.height);
  _dctx.scale(state.dpr, state.dpr);
  _dryCanvasHasContent = anyDryContent;

  if (!state.cur) {
    clearWetIfDirty();
  }

  if (!state.inkVisible) {
    if (_pinnedDryKeys.size > 0) {
      _pinnedDryKeys.clear();
      evictDryPageCache();
    }
    return;
  }

  // Live lasso transforms must always use the exact vector path: the selected
  // objects are hidden from #dry while being dragged, which a page bitmap
  // cannot represent.
  const transformActive = !!state.transformMode;
  const dryDrawOpts = { drawMode: _hctx ? 'opaque' : 'all' };
  const visibleDryKeys = new Set();

  for (const pane of panes) {
    const model = modelsByPane[pane] || paneModel(pane);
    const visiblePages = visibleByPane[pane] || _viewport.getVisiblePages(pane, 24);
    const bounds = paneBounds(pane);
    const z = pane === 'right' && _viewport.splitMode ? _viewport.rightZoom : _viewport.zoom;
    const renderScale = z * state.dpr;
    const dpr = state.dpr || 1;
    const blitDryCanvasCropped = (srcCanvas, psx, psy, dstW, dstH, align1to1) => {
      if (!srcCanvas || !(dstW > 0) || !(dstH > 0)) return;
      const drawX = align1to1 ? (Math.round(psx * dpr) / dpr) : psx;
      const drawY = align1to1 ? (Math.round(psy * dpr) / dpr) : psy;
      const vx0 = Math.max(drawX, bounds.x);
      const vy0 = Math.max(drawY, bounds.y);
      const vx1 = Math.min(drawX + dstW, bounds.x + bounds.width);
      const vy1 = Math.min(drawY + dstH, bounds.y + bounds.height);
      if (vx1 <= vx0 || vy1 <= vy0) return;
      const srcTotalW = srcCanvas.width || 0;
      const srcTotalH = srcCanvas.height || 0;
      if (srcTotalW > 1 && srcTotalH > 1 &&
          (vx0 > drawX + 1 || vy0 > drawY + 1 || vx1 < drawX + dstW - 1 || vy1 < drawY + dstH - 1)) {
        const srcX = ((vx0 - drawX) / dstW) * srcTotalW;
        const srcY = ((vy0 - drawY) / dstH) * srcTotalH;
        const srcW = ((vx1 - vx0) / dstW) * srcTotalW;
        const srcH = ((vy1 - vy0) / dstH) * srcTotalH;
        if (srcW > 0.5 && srcH > 0.5) {
          _dctx.drawImage(srcCanvas, srcX, srcY, srcW, srcH, vx0, vy0, vx1 - vx0, vy1 - vy0);
          return;
        }
      }
      _dctx.drawImage(srcCanvas, drawX, drawY, dstW, dstH);
    };
    // A zoom gesture changes the bitmap scale every frame; allocating a fresh
    // full-page canvas per frame would churn tens of MB. Render vectors directly
    // while the scale is moving and start caching on the first settled frame.
    const zoomSettled = Math.abs(renderScale - _lastPaneRenderScale[pane]) < 1e-4;
    _lastPaneRenderScale[pane] = renderScale;
    const canUsePageCache = !transformActive && zoomSettled && renderScale <= DRY_CACHE_MAX_SCALE;

    // Pass A: Multiply highlighters on #highlights (sits directly over #tiles
    // with CSS mix-blend-mode: multiply so black PDF text stays razor-sharp on top).
    if (_hctx && anyHighlightContent) {
      _hctx.save();
      clipToPane(_hctx, pane);
      for (const pl of visiblePages) {
        const pi = model.pageInfos && model.pageInfos[pl.sheet];
        if (isSheetDarkPaper(pl.sheet, model.docId, pi)) continue;
        const [psx, psy] = _viewport.worldToScreen(pl.x, pl.y, pane);
        _hctx.save();
        _hctx.translate(psx, psy);
        _hctx.scale(z, z);
        drawPageContent(_hctx, pl, pi, model, 'all', { drawMode: 'highlights' });
        _hctx.restore();
      }
      _hctx.restore();
    }

    _dctx.save();
    clipToPane(_dctx, pane);

    for (const pl of visiblePages) {
      const pi = model.pageInfos && model.pageInfos[pl.sheet];
      const [psx, psy] = _viewport.worldToScreen(pl.x, pl.y, pane);
      const wantCache = !transformActive && shouldCacheDryPage(pl, model);
      const withinBounds = wantCache && pageContentWithinBounds(pl, model);

      if (canUsePageCache && wantCache) {
        // Hybrid cache: cache all in-bounds strokes into the page bitmap, and
        // only vector-draw the rare strokes/objects spilling into the margin.
        const entry = getOrRenderDryPage(pl, pi, z, model, visibleDryKeys);
        if (entry) {
          _dctx.globalCompositeOperation = 'source-over';
          _dctx.globalAlpha = 1.0;
          try {
            blitDryCanvasCropped(entry.canvas, psx, psy, pl.width * z, pl.height * z, true);
          } catch (_) { /* disposed bitmap — next redraw re-renders */ }
          if (!withinBounds) {
            _dctx.save();
            _dctx.translate(psx, psy);
            _dctx.scale(z, z);
            drawPageContent(_dctx, pl, pi, model, 'overflow', dryDrawOpts);
            _dctx.restore();
          }
          continue;
        }
      } else if (wantCache && !zoomSettled) {
        // Actively zooming: GPU-scale an existing cached bitmap for this page
        // at 60/120 fps and schedule a crisp settled pass. Once zoom settles
        // above DRY_CACHE_MAX_SCALE (e.g. >150% on 2x HiDPI), fall through to
        // crisp vector rendering instead of keeping an upscaled blurry bitmap.
        const fallback = findCachedDryPageFallback(model.docId, pl.sheet, pi);
        if (fallback) {
          if (fallback.cacheKey) visibleDryKeys.add(fallback.cacheKey);
          _dctx.globalCompositeOperation = 'source-over';
          _dctx.globalAlpha = 1.0;
          try {
            blitDryCanvasCropped(fallback.canvas, psx, psy, pl.width * z, pl.height * z, false);
          } catch (_) { /* disposed bitmap */ }
          if (!withinBounds) {
            _dctx.save();
            _dctx.translate(psx, psy);
            _dctx.scale(z, z);
            drawPageContent(_dctx, pl, pi, model, 'overflow', dryDrawOpts);
            _dctx.restore();
          }
          scheduleDryZoomSettle();
          continue;
        }
        scheduleDryZoomSettle();
      }

      _dctx.save();
      _dctx.translate(psx, psy);
      _dctx.scale(z, z);
      drawPageContent(_dctx, pl, pi, model, 'all', dryDrawOpts);
      _dctx.restore();
    }
    _dctx.restore();
  }

  _pinnedDryKeys = visibleDryKeys;
  evictDryPageCache();

  const activeTabId = sessions.getActiveTabId();
  const activePanes = visiblePanes().filter(pane => {
    const paneTab = sessions.getTabForPane(pane);
    return !paneTab || !activeTabId || paneTab.id === activeTabId;
  });

  // 4. Persistent text selection, search, merge highlights, and UI-only Study Tape
  overlays.drawPersistentTextSelectionHighlights(_dctx, state, _viewport, state.dpr, activePanes, clipToPane);
  overlays.drawSearchHighlights(_dctx, state, _viewport, state.dpr, activePanes, clipToPane);
  overlays.drawMergeHighlights(_dctx, state, _viewport, state.dpr, activePanes, clipToPane);
  overlays.drawStudyTapes(_dctx, state, _viewport, state.dpr, activePanes, clipToPane);

  // Draw selection / lasso & hovered link overlays on wet layer (clipped per visible pane)
  const hasWetOverlays = !!(
    state.lassoPath ||
    state.hoveredLink ||
    (state.selectedStrokes && state.selectedStrokes.length) ||
    (state.selectedImages && state.selectedImages.length) ||
    (state.selectedTextObjects && state.selectedTextObjects.length)
  );
  if (hasWetOverlays) {
    _wetCanvasDirty = true;
    for (const pane of activePanes) {
      overlays.drawSelectionOverlay(_wctx, state, _viewport, state.dpr, pane, clipToPane);
      overlays.drawHoveredLinkOverlay(_wctx, state, _viewport, state.dpr, pane, clipToPane);
    }
  }
}

export function drawCommittedStroke(stroke) {
  if (!_dctx || !_viewport || !stroke) return;
  const sheet = stroke.sheet || 0;
  const isDarkPage = isSheetDarkPaper(sheet);
  const useHighlightsLayer = !!(stroke.kind === 'highlighter' && !isDarkPage && _highlightsCanvas);
  if (useHighlightsLayer) {
    ensureHighlightsCanvasSized();
  }
  const targetCtx = (useHighlightsLayer && _hctx) ? _hctx : _dctx;
  if (targetCtx === _hctx) {
    _highlightsCanvasHasContent = true;
  } else {
    _dryCanvasHasContent = true;
  }
  // For highlighter/shape commits (which cannot be painted incrementally onto
  // the top of the cached #dry page bitmap), drop the sheet cache. For opaque
  // pen strokes, `documentChanged` already painted the stroke into any cached
  // bitmap(s) for this sheet in O(1), so pan frames stay cached!
  if (stroke.kind === 'highlighter' || stroke.shape) {
    invalidateDryPageCache(sheet);
  }
  const activeTabId = sessions.getActiveTabId();
  for (const pane of visiblePanes()) {
    const tabForPane = sessions.getTabForPane(pane);
    if (tabForPane && activeTabId && tabForPane.id !== activeTabId) continue;
    const pl = _viewport.getPageLayout(sheet, pane);
    targetCtx.save();
    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    targetCtx.scale(state.dpr, state.dpr);
    clipToPane(targetCtx, pane);
    const [psx, psy] = _viewport.worldToScreen(pl.x, pl.y, pane);
    const z = pane === 'right' && _viewport.splitMode ? _viewport.rightZoom : _viewport.zoom;
    targetCtx.translate(psx, psy);
    targetCtx.scale(z, z);
    if (window.Ink && typeof window.Ink.drawStroke === 'function') {
      const preInv = isCanvasCssInvertActive() && isSheetDarkPaper(sheet, activeTabId);
      window.Ink.drawStroke(targetCtx, stroke, {
        darkPaper: effectiveStrokeDarkPaper(sheet, activeTabId),
        preInvertForCssFilter: preInv,
      });
    }
    targetCtx.restore();
  }
}

function clearWetIfDirty() {
  if (!_wetCanvasDirty || !_wctx || !_wetCanvas) return;
  _wctx.setTransform(1, 0, 0, 1, 0, 0);
  _wctx.clearRect(0, 0, _wetCanvas.width, _wetCanvas.height);
  _wctx.scale(state.dpr, state.dpr);
  _wetCanvasDirty = false;
}

export function clearWet() {
  if (!_wctx || !_wetCanvas) return;
  _wctx.setTransform(1, 0, 0, 1, 0, 0);
  _wctx.clearRect(0, 0, _wetCanvas.width, _wetCanvas.height);
  _wctx.scale(state.dpr, state.dpr);
  // Tools often call clearWet() right before painting onto wctx; keeping
  // _wetCanvasDirty=true ensures the next steady-state scroll frame sweeps
  // once and then skips clearing #wet on all subsequent scroll frames.
  _wetCanvasDirty = true;
}

/**
 * Render a single document page (PDF underlay + template + images + text + ink)
 * into a standalone offscreen canvas for printing.
 */
export async function renderPageForPrint(sheetIndex, maxPx = 1600) {
  if (typeof document === 'undefined') return null;
  const pi = state.pageInfos && state.pageInfos[sheetIndex];
  if (!pi) return null;
  const wPt = pi.width_pt || 595.0;
  const hPt = pi.height_pt || 842.0;
  const scale = Math.max(1.0, Math.min(2.5, maxPx / Math.max(wPt, hPt)));
  const outW = Math.max(1, Math.round(wPt * scale));
  const outH = Math.max(1, Math.round(hPt * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  canvas.className = 'print-page-canvas';
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  ctx.save();
  const printParsed = templates.parseTemplateSpec(pi.template);
  ctx.fillStyle = printParsed.paperHex;
  ctx.fillRect(0, 0, outW, outH);

  // Rasterize full PDF base page when available
  if (!pi.canvas && !pi.blank && !templates.hasCustomPaperColor(pi.template)) {
    try {
      const px = Math.min(2048, Math.max(outW, outH));
      const tile = await tiles.fetchTile(sheetIndex, [0, 0, wPt, hPt], px, state.activeSessionId || 'primary');
      if (tile && tile.data) {
        ctx.drawImage(tile.data, 0, 0, outW, outH);
      }
    } catch (_) { /* blank/mock fallback renders annotations cleanly */ }
  }

  ctx.scale(scale, scale);
  drawPageContent(ctx, { sheet: sheetIndex, x: 0, y: 0, width: wPt, height: hPt }, pi);
  ctx.restore();
  return canvas;
}
