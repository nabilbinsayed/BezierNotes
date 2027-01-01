/* ============================================================================
 * render/tiles.js — Level-of-Detail (LOD) Tile & Atomic Full-Page Cache
 * Renders whole pages atomically up to 3072px (eliminating piecemeal 4-tile
 * pop-in even on widescreen HiDPI slides), decodes compact lossless PNGs off
 * the main thread, cancels stale epochs on fast flick-scrolling, and runs
 * 2-tier directional lookahead (full-res nearest + wide 512px preview cushion).
 * ========================================================================== */

import * as ipc from '../core/ipc.js';
import { hasCustomPaperColor } from './templates.js';

export const TILE_PT = 512;
export const TILE_CACHE_MAX = 48;
export const TILE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const THUMB_CACHE_MAX = 24;
export const FULL_PAGE_MAX_PX = 3072;
export const PREVIEW_PX = 512;
const FULL_PAGE_LOD_STEPS = [512, 768, 1024, 1280, 1600, 1920, 2160, 2560, 3072];
const TILE_LOD_STEPS = [256, 512, 768, 1024, 1536, 2048];
const TILE_MAX_INFLIGHT = 4;
const LOOKAHEAD_MAX_INFLIGHT = 1;
const SCROLL_LOOKAHEAD_QUIET_MS = 120;

const tileCache = new Map();
const tileByteSizes = new Map();
let tileCacheBytes = 0;
let _pinnedTileKeys = new Set();
const tilesPending = new Map();
const lookaheadPending = new Map();
const thumbCache = new Map();
const thumbPending = new Map();
const _backendPrefetchedAt = new Map();
/** Per-(docId, page) auto-detected dark PDF page flag (sampled once on decode). */
const _pageDarkMap = new Map();
let _darkSampleCanvas = null;
let _darkSampleCtx = null;
let _onPageDarkDetected = null;
let tileRenderError = null;
let _cacheGeneration = 0;
let _visibleEpoch = 1;
let _lastVisibleSig = '';
const _staleRetryCounts = new Map();
const MAX_STALE_TILE_RETRIES = 2;
let _tileQueue = [];
let _lookaheadQueue = [];
let _visibleInflight = 0;
let _lookaheadInflight = 0;
let _tileQueueReadyCb = null;
let _lookaheadReadyCb = null;
let _scrollActiveUntil = 0;
let _scrollQuietTimer = null;
let _scrollQuietCb = null;
let _fastScrollUntil = 0;
let _zoomActiveUntil = 0;
let _zoomQuietTimer = null;
let _zoomQuietCb = null;
const ZOOM_TILE_SETTLE_MS = 110;
const FAST_SCROLL_PX_PER_SEC = 1200;

/**
 * Signal active scroll/pinch motion so heavy full-res lookahead decodes (>512px)
 * yield to smooth 60/120 Hz frames and resume automatically once motion settles.
 * When scrolling rapidly (`pxPerSec >= 1200`), also defers heavy (>512px) visible
 * upgrades for pages that already have a preview/fallback so fast flick-scrolling
 * stays locked at 60/120 FPS and snaps crisp as soon as motion slows.
 */
export function notifyScrollActivity(pxPerSec = 0, onSettled = null) {
  const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  _scrollActiveUntil = now + SCROLL_LOOKAHEAD_QUIET_MS;
  if (pxPerSec >= FAST_SCROLL_PX_PER_SEC) {
    _fastScrollUntil = now + ZOOM_TILE_SETTLE_MS;
  }
  if (typeof onSettled === 'function') _scrollQuietCb = onSettled;
  if (_scrollQuietTimer) clearTimeout(_scrollQuietTimer);
  _scrollQuietTimer = setTimeout(() => {
    _scrollQuietTimer = null;
    const cb = _scrollQuietCb;
    if (typeof cb === 'function') cb();
    pumpTileQueue();
  }, SCROLL_LOOKAHEAD_QUIET_MS + 12);
}

/**
 * Signal active zoom/pinch scale motion so intermediate throwaway LOD upgrades
 * (when a page already has a cached fallback bitmap being GPU-scaled smoothly)
 * wait until zoom settles instead of decoding 5–6 intermediate bitmaps mid-pinch.
 */
export function notifyZoomActivity(onSettled = null) {
  const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  _zoomActiveUntil = now + ZOOM_TILE_SETTLE_MS;
  if (typeof onSettled === 'function') _zoomQuietCb = onSettled;
  if (_zoomQuietTimer) clearTimeout(_zoomQuietTimer);
  _zoomQuietTimer = setTimeout(() => {
    _zoomQuietTimer = null;
    const cb = _zoomQuietCb;
    if (typeof cb === 'function') cb();
  }, ZOOM_TILE_SETTLE_MS + 10);
}

export function isScrollActive() {
  const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  return now < _scrollActiveUntil;
}

export function isFastScrolling() {
  const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  return now < _fastScrollUntil;
}

export function isZoomActive() {
  const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  return now < _zoomActiveUntil;
}

/**
 * True when an opaque full-page tile (exact LOD or full-page fallback) is
 * already cached for `(docId, sheetIdx)`, letting the compositor skip the
 * redundant white background fill underneath it.
 */
export function hasCachedFullPageTile(sheetIdx, pi, zoom, dpr, docId = null) {
  if (!pi || hasCustomPaperColor(pi.template) || pi.canvas || pi.blank) return false;
  const fullRect = [0, 0, pi.width_pt, pi.height_pt];
  const fullPx = quantizeFullPagePx(pi.width_pt, pi.height_pt, zoom, dpr);
  if (fullPx > 0) {
    if (tileCache.has(tileCacheKey(docId, sheetIdx, fullRect, fullPx))) return true;
    return !!findCachedTileFallbackEntry(sheetIdx, fullRect, docId, fullPx, true);
  }
  return !!findCachedTileFallbackEntry(sheetIdx, fullRect, docId, FULL_PAGE_MAX_PX + 1, true);
}

export function getTileCacheSize() {
  return tileCache.size;
}

export function getLastTileError() {
  return tileRenderError;
}

function closeBitmap(val) {
  if (val && val._bitmap && typeof val._bitmap.close === 'function') {
    val._bitmap.close();
  } else if (val && typeof val.close === 'function') {
    val.close();
  }
}

function evictMapCache(cacheMap, maxEntries, isStageTile = false) {
  if (!isStageTile) {
    if (cacheMap.size <= maxEntries) return;
    let count = cacheMap.size - maxEntries;
    for (const [key, val] of cacheMap.entries()) {
      if (count-- <= 0) break;
      closeBitmap(val);
      cacheMap.delete(key);
    }
    return;
  }
  if (cacheMap.size <= maxEntries && (cacheMap.size <= 1 || tileCacheBytes <= TILE_CACHE_MAX_BYTES)) {
    return;
  }
  // Never evict tiles pinned by the currently visible frame: at deep zoom
  // (e.g. 202% HiDPI) a single page's 2x2 sub-tile set can exceed the 28 MiB
  // budget, and evicting a visible tile triggers an infinite re-fetch ping-pong.
  for (const [key, val] of cacheMap.entries()) {
    if (cacheMap.size <= maxEntries && (cacheMap.size <= 1 || tileCacheBytes <= TILE_CACHE_MAX_BYTES)) {
      break;
    }
    if (_pinnedTileKeys.has(key)) continue;
    closeBitmap(val);
    cacheMap.delete(key);
    const sz = tileByteSizes.get(key) || 0;
    tileByteSizes.delete(key);
    tileCacheBytes = Math.max(0, tileCacheBytes - sz);
  }
}

/**
 * Pin the tile keys currently visible/needed on screen so LRU eviction never
 * drops active tiles mid-frame (preventing deep-zoom eviction thrashing).
 * @param {Iterable<string>|null|undefined} keys
 */
export function setVisibleTileKeys(keys) {
  _pinnedTileKeys = keys ? new Set(keys) : new Set();
}

export function evictTileCache() {
  evictMapCache(tileCache, TILE_CACHE_MAX, true);
}

function clearBitmapMap(cacheMap, pendingMap, isStageTile = false) {
  for (const val of cacheMap.values()) {
    closeBitmap(val);
  }
  cacheMap.clear();
  pendingMap.clear();
  if (isStageTile) {
    tileByteSizes.clear();
    tileCacheBytes = 0;
    lookaheadPending.clear();
    _backendPrefetchedAt.clear();
  }
}

export function clearThumbnailCache() {
  clearBitmapMap(thumbCache, thumbPending, false);
}

/**
 * Release every cached tile/thumbnail ImageBitmap belonging to a closed tab
 * immediately so closing a document frees WebKit GPU/RAM right away.
 */
export function evictTilesForDoc(docId) {
  if (!docId) return;
  const prefix = `${docId}:`;
  for (const [key, val] of Array.from(tileCache.entries())) {
    if (!key.startsWith(prefix)) continue;
    closeBitmap(val);
    tileCache.delete(key);
    const sz = tileByteSizes.get(key) || 0;
    tileByteSizes.delete(key);
    tileCacheBytes = Math.max(0, tileCacheBytes - sz);
  }
  for (const [key, val] of Array.from(thumbCache.entries())) {
    if (!key.startsWith(prefix)) continue;
    closeBitmap(val);
    thumbCache.delete(key);
  }
  for (const key of Array.from(_backendPrefetchedAt.keys())) {
    if (key.startsWith(prefix)) _backendPrefetchedAt.delete(key);
  }
  for (const key of Array.from(_pinnedTileKeys)) {
    if (key.startsWith(prefix)) _pinnedTileKeys.delete(key);
  }
  for (const key of Array.from(_pageDarkMap.keys())) {
    if (key.startsWith(prefix)) _pageDarkMap.delete(key);
  }
  _tileQueue = _tileQueue.filter(item => item && item.docId !== docId);
  _lookaheadQueue = _lookaheadQueue.filter(item => item && item.docId !== docId);
}

/**
 * Evict cached tiles and thumbnails for a single document starting at
 * `minPageIndex` (inclusive). Preserves all cached tiles for other open tabs
 * (e.g. the opposite split pane) and all earlier pages (`< minPageIndex`),
 * eliminating full-window flicker when inserting or editing pages.
 */
export function evictTilesForDocFromPage(docId, minPageIndex = 0) {
  if (!docId) return;
  const minPage = Number.isInteger(minPageIndex) && minPageIndex > 0 ? minPageIndex : 0;
  const prefix = `${docId}:`;
  const keyMatchesFrom = (key) => {
    if (!key.startsWith(prefix)) return false;
    if (minPage === 0) return true;
    const rest = key.slice(prefix.length);
    const sep = rest.indexOf(':');
    const pageNum = parseInt(sep >= 0 ? rest.slice(0, sep) : rest, 10);
    return !Number.isFinite(pageNum) || pageNum >= minPage;
  };
  for (const [key, val] of Array.from(tileCache.entries())) {
    if (!keyMatchesFrom(key)) continue;
    closeBitmap(val);
    tileCache.delete(key);
    const sz = tileByteSizes.get(key) || 0;
    tileByteSizes.delete(key);
    tileCacheBytes = Math.max(0, tileCacheBytes - sz);
  }
  for (const [key, val] of Array.from(thumbCache.entries())) {
    if (!keyMatchesFrom(key)) continue;
    closeBitmap(val);
    thumbCache.delete(key);
  }
  for (const key of Array.from(tilesPending.keys())) {
    if (keyMatchesFrom(key)) tilesPending.delete(key);
  }
  for (const key of Array.from(thumbPending.keys())) {
    if (keyMatchesFrom(key)) thumbPending.delete(key);
  }
  for (const key of Array.from(_backendPrefetchedAt.keys())) {
    if (keyMatchesFrom(key)) _backendPrefetchedAt.delete(key);
  }
  for (const key of Array.from(_pinnedTileKeys)) {
    if (keyMatchesFrom(key)) _pinnedTileKeys.delete(key);
  }
  for (const key of Array.from(_pageDarkMap.keys())) {
    if (keyMatchesFrom(key)) _pageDarkMap.delete(key);
  }
  _tileQueue = _tileQueue.filter(item => !(item && item.docId === docId && (item.sheet ?? 0) >= minPage));
  _lookaheadQueue = _lookaheadQueue.filter(item => !(item && item.docId === docId && (item.sheet ?? 0) >= minPage));
}

export function setOnPageDarkDetected(cb) {
  _onPageDarkDetected = typeof cb === 'function' ? cb : null;
}

export function isPageDetectedDark(docId, page) {
  const key = `${docId || 'active'}:${page}`;
  return _pageDarkMap.get(key) === true;
}

function detectDarkPageFromBitmap(docId, page, bitmap, isFullPage = true) {
  if (!isFullPage || !bitmap || typeof document === 'undefined') return;
  const key = `${docId || 'active'}:${page}`;
  if (_pageDarkMap.has(key)) return;
  try {
    if (!_darkSampleCanvas) {
      _darkSampleCanvas = document.createElement('canvas');
      _darkSampleCanvas.width = 16;
      _darkSampleCanvas.height = 16;
      _darkSampleCtx = _darkSampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!_darkSampleCtx) return;
    _darkSampleCtx.clearRect(0, 0, 16, 16);
    _darkSampleCtx.drawImage(bitmap, 0, 0, 16, 16);
    const data = _darkSampleCtx.getImageData(0, 0, 16, 16).data;
    let sumL = 0;
    let darkCount = 0;
    let opaqueCount = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 16) continue;
      opaqueCount++;
      const l = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      sumL += l;
      if (l < 85) darkCount++;
    }
    if (opaqueCount === 0) return;
    const avgL = sumL / opaqueCount;
    const isDark = avgL < 96 || (darkCount / opaqueCount) >= 0.60;
    _pageDarkMap.set(key, isDark);
    if (isDark && _onPageDarkDetected) {
      _onPageDarkDetected(docId || 'active', page);
    }
  } catch (_) {
    // Headless / synthetic test bitmaps without pixel readback: skip silently.
  }
}

export function clearTileCache() {
  _cacheGeneration += 1;
  _visibleEpoch += 1;
  _lastVisibleSig = '';
  _staleRetryCounts.clear();
  _pinnedTileKeys.clear();
  _pageDarkMap.clear();
  _tileQueue.length = 0;
  _lookaheadQueue.length = 0;
  clearBitmapMap(tileCache, tilesPending, true);
  clearBitmapMap(thumbCache, thumbPending, false);
}

export function tileGridForRect(rx0, ry0, rx1, ry1) {
  const tiles = [];
  const tx0 = Math.floor(rx0 / TILE_PT);
  const ty0 = Math.floor(ry0 / TILE_PT);
  const tx1 = Math.ceil(rx1 / TILE_PT);
  const ty1 = Math.ceil(ry1 / TILE_PT);
  for (let ty = ty0; ty < ty1; ty++) {
    for (let tx = tx0; tx < tx1; tx++) {
      tiles.push({
        tx, ty,
        rect: [tx * TILE_PT, ty * TILE_PT, (tx + 1) * TILE_PT, (ty + 1) * TILE_PT],
      });
    }
  }
  return tiles;
}

export function quantizeTilePx(zoom, dpr) {
  const effDpr = Math.min(2.0, Math.max(1.0, dpr || 1));
  const targetPx = TILE_PT * zoom * effDpr;
  if (targetPx <= 384) return 256;
  if (targetPx <= 640) return 512;
  if (targetPx <= 896) return 768;
  if (targetPx <= 1280) return 1024;
  if (targetPx <= 1792) return 1536;
  return 2048;
}

/**
 * Compute the quantized max-side pixel resolution for an atomic full-page
 * render. Returns `0` when the page exceeds `FULL_PAGE_MAX_PX` (3072px) at the
 * current zoom/DPR so the caller switches cleanly to the 512pt sub-tile grid.
 */
export function quantizeFullPagePx(pageW, pageH, zoom, dpr) {
  const rw = Math.max(1.0, pageW || 595);
  const rh = Math.max(1.0, pageH || 842);
  const effDpr = Math.min(2.0, Math.max(1.0, dpr || 1));
  // Pages whose both dimensions <= 512pt share render_tile's 512pt base span.
  if (rw <= TILE_PT && rh <= TILE_PT) {
    const px = quantizeTilePx(zoom, effDpr);
    return (Math.max(rw, rh) * (px / TILE_PT) <= FULL_PAGE_MAX_PX) ? px : 0;
  }
  const targetPx = Math.max(rw, rh) * zoom * effDpr;
  if (targetPx > FULL_PAGE_MAX_PX) return 0;
  for (let i = 0; i < FULL_PAGE_LOD_STEPS.length; i++) {
    const step = FULL_PAGE_LOD_STEPS[i];
    if (step >= targetPx * 0.94) return step;
  }
  return FULL_PAGE_MAX_PX;
}

function tileCacheKey(docId, page, rect, px) {
  const prefix = docId || 'active';
  return `${prefix}:${page}:${rect.join(',')}:${px}`;
}

function findCachedTileFallbackEntry(sheetIdx, tr, docId = null, targetPx = 512, isFullPage = false) {
  const lodSteps = isFullPage ? FULL_PAGE_LOD_STEPS : TILE_LOD_STEPS;
  let best = null;
  let bestKey = null;
  let bestScore = Infinity;
  for (let i = 0; i < lodSteps.length; i++) {
    const altPx = lodSteps[i];
    if (altPx === targetPx) continue;
    const altKey = tileCacheKey(docId, sheetIdx, tr, altPx);
    const hit = tileCache.get(altKey);
    if (!hit) continue;
    // Prefer higher-res downscaling over blurry upscaling, and closest LOD first.
    const diff = Math.abs(altPx - targetPx);
    const score = altPx > targetPx ? diff * 0.8 : diff * 1.25;
    if (score < bestScore) {
      bestScore = score;
      best = hit;
      bestKey = altKey;
    }
  }
  // Small full-page rects (<=512pt) also check TILE_LOD_STEPS (e.g. 256/1536/2048).
  if (!best && isFullPage) {
    for (let i = 0; i < TILE_LOD_STEPS.length; i++) {
      const altPx = TILE_LOD_STEPS[i];
      if (altPx === targetPx) continue;
      const altKey = tileCacheKey(docId, sheetIdx, tr, altPx);
      const hit = tileCache.get(altKey);
      if (!hit) continue;
      const diff = Math.abs(altPx - targetPx);
      const score = altPx > targetPx ? diff * 0.8 : diff * 1.25;
      if (score < bestScore) {
        bestScore = score;
        best = hit;
        bestKey = altKey;
      }
    }
  }
  return best ? { key: bestKey, data: best } : null;
}

export function findCachedTileFallback(sheetIdx, tr, docId = null, targetPx = 512, isFullPage = false) {
  const entry = findCachedTileFallbackEntry(sheetIdx, tr, docId, targetPx, isFullPage);
  return entry ? entry.data : null;
}

function decodeBlobToImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

function fetchCachedTileInto(page, rect, px, cacheMap, pendingMap, maxEntries, docId = null, { isStageTile = false, isFullPage = true, priority = null, epoch = null } = {}) {
  const key = tileCacheKey(docId, page, rect, px);
  if (cacheMap.has(key)) {
    const val = cacheMap.get(key);
    cacheMap.delete(key);
    cacheMap.set(key, val);
    return Promise.resolve({ key, page, data: val });
  }
  if (pendingMap.has(key)) return pendingMap.get(key);

  const generation = _cacheGeneration;
  const task = (async () => {
    try {
      const raw = await ipc.fetchTile(page, rect, px, docId, priority, epoch);
      if (!raw || generation !== _cacheGeneration) return null;
      // Skip decoding/caching low-priority lookahead tiles when the visible
      // working set already fills or exceeds the stage tile cache budget.
      if (isStageTile && priority === 'low' && !_pinnedTileKeys.has(key) &&
          (tileCacheBytes >= TILE_CACHE_MAX_BYTES || cacheMap.size >= maxEntries)) {
        return null;
      }

      const rw = Math.max(1.0, rect[2] - rect[0]);
      const rh = Math.max(1.0, rect[3] - rect[1]);
      const baseSpan = (rw <= 512.0 && rh <= 512.0) ? 512.0 : Math.max(rw, rh);
      const scale = px / baseSpan;
      const tileW = Math.round(rw * scale) || 1;
      const tileH = Math.round(rh * scale) || 1;
      const expectedBytes = tileW * tileH * 4;

      let bytesView = null;
      if (raw instanceof ArrayBuffer) {
        bytesView = new Uint8Array(raw);
      } else if (ArrayBuffer.isView(raw)) {
        bytesView = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      } else if (Array.isArray(raw)) {
        bytesView = Uint8Array.from(raw);
      } else if (raw && typeof raw === 'object' && raw.buffer) {
        bytesView = new Uint8Array(raw.buffer, raw.byteOffset || 0, raw.byteLength);
      }

      const byteLen = bytesView ? bytesView.byteLength : 0;
      // Empty body signals that the Rust worker dropped a stale-epoch or
      // preempted low-priority request. If this visible tile is still pinned
      // on screen, retry up to MAX_STALE_TILE_RETRIES times (advancing the
      // visible epoch so the retry outranks the backend's render_epoch) while
      // preventing any unbounded IPC retry loop.
      if (byteLen === 0) {
        if (isStageTile && priority !== 'low' && _pinnedTileKeys.has(key)) {
          const prevRetries = _staleRetryCounts.get(key) || 0;
          if (prevRetries < MAX_STALE_TILE_RETRIES) {
            _staleRetryCounts.set(key, prevRetries + 1);
            _visibleEpoch += 1;
            return { key, page, data: null, retry: true };
          }
        }
        return null;
      }

      const isPng = byteLen >= 8 &&
        bytesView[0] === 0x89 && bytesView[1] === 0x50 &&
        bytesView[2] === 0x4E && bytesView[3] === 0x47;

      let bitmap = null;
      if (isPng) {
        const blob = new Blob([bytesView], { type: 'image/png' });
        if (typeof createImageBitmap === 'function') {
          try {
            bitmap = await createImageBitmap(blob);
          } catch (_) {
            bitmap = await decodeBlobToImage(blob);
          }
        } else {
          bitmap = await decodeBlobToImage(blob);
        }
      } else {
        if (!bytesView || byteLen !== expectedBytes) {
          throw new Error(`Invalid tile buffer: expected ${expectedBytes} RGBA bytes (${tileW}x${tileH}), got ${byteLen}`);
        }
        const rgbaData = new Uint8ClampedArray(bytesView.buffer, bytesView.byteOffset, bytesView.byteLength);
        const imgData = new ImageData(rgbaData, tileW, tileH);
        if (typeof createImageBitmap === 'function') {
          try {
            bitmap = await createImageBitmap(imgData);
          } catch (e) {
            console.warn('[inkwell/tiles] createImageBitmap failed, falling back to canvas:', e);
          }
        }
        if (!bitmap) {
          const off = document.createElement('canvas');
          off.width = tileW;
          off.height = tileH;
          const offCtx = off.getContext('2d');
          if (offCtx) {
            offCtx.putImageData(imgData, 0, 0);
            bitmap = off;
          }
        }
      }

      if (generation !== _cacheGeneration) {
        closeBitmap(bitmap);
        return null;
      }
      if (cacheMap.has(key)) {
        closeBitmap(bitmap);
        return { key, page, data: cacheMap.get(key) };
      }
      cacheMap.set(key, bitmap);
      if (isStageTile) {
        _staleRetryCounts.delete(key);
        tileByteSizes.set(key, expectedBytes);
        tileCacheBytes += expectedBytes;
        detectDarkPageFromBitmap(docId, page, bitmap, isFullPage);
      }
      evictMapCache(cacheMap, maxEntries, isStageTile);
      tileRenderError = null;
      return { key, page, data: bitmap };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (priority !== 'low') {
        console.error('[inkwell/tiles] fetchTile error:', msg);
        if (generation === _cacheGeneration) tileRenderError = msg;
      }
      return null;
    } finally {
      if (pendingMap.get(key) === task) pendingMap.delete(key);
    }
  })();

  pendingMap.set(key, task);
  return task;
}

export async function fetchTile(page, rect, px, docId = null, epoch = null, isFullPage = true) {
  return fetchCachedTileInto(page, rect, px, tileCache, tilesPending, TILE_CACHE_MAX, docId, { isStageTile: true, isFullPage, epoch });
}

export async function fetchThumbnailTile(page, pw, ph, px, docId = null) {
  return fetchCachedTileInto(page, [0, 0, pw, ph], px, thumbCache, thumbPending, THUMB_CACHE_MAX, docId, { isStageTile: false });
}

/**
 * Blit one tile bitmap. The caller is responsible for having applied the DPR
 * transform, the pane clip and the page-rectangle clip, so this is a single
 * `drawImage` with a sub-pixel seam fudge — no per-tile save/clip/restore.
 * When `bounds` is provided, source-crops to the visible viewport intersection
 * to avoid sampling off-screen regions of 12–27 MiB HiDPI bitmaps.
 */
export function blitTileBitmap(ctx, data, tr, pl, pane, viewport, seamlessFullPage = false, bounds = null) {
  const [sx0, sy0] = viewport.worldToScreen(pl.x + tr[0], pl.y + tr[1], pane);
  const [sx1, sy1] = viewport.worldToScreen(pl.x + tr[2], pl.y + tr[3], pane);
  const fudge = seamlessFullPage ? 0 : 0.6;
  const dw = (sx1 - sx0) + fudge;
  const dh = (sy1 - sy0) + fudge;
  if (!(dw > 0) || !(dh > 0)) return;
  try {
    const srcTotalW = data.naturalWidth || data.width || 0;
    const srcTotalH = data.naturalHeight || data.height || 0;
    if (bounds && srcTotalW > 1 && srcTotalH > 1) {
      const dstX1 = sx0 + dw;
      const dstY1 = sy0 + dh;
      const vx0 = Math.max(sx0, bounds.x);
      const vy0 = Math.max(sy0, bounds.y);
      const vx1 = Math.min(dstX1, bounds.x + bounds.width);
      const vy1 = Math.min(dstY1, bounds.y + bounds.height);
      if (vx1 <= vx0 || vy1 <= vy0) return;
      if (vx0 > sx0 + 1 || vy0 > sy0 + 1 || vx1 < dstX1 - 1 || vy1 < dstY1 - 1) {
        const srcX = ((vx0 - sx0) / dw) * srcTotalW;
        const srcY = ((vy0 - sy0) / dh) * srcTotalH;
        const srcW = ((vx1 - vx0) / dw) * srcTotalW;
        const srcH = ((vy1 - vy0) / dh) * srcTotalH;
        if (srcW > 0.5 && srcH > 0.5) {
          ctx.drawImage(data, srcX, srcY, srcW, srcH, vx0, vy0, vx1 - vx0, vy1 - vy0);
          return;
        }
      }
    }
    ctx.drawImage(data, sx0, sy0, dw, dh);
  } catch (_) { /* tainted/closed bitmap — next redraw retries */ }
}

/**
 * Standalone tile draw (kept for external callers): applies its own pane and
 * page clips. Per-frame paths should use `redrawTilesForPage`, which hoists
 * both clips once per page.
 */
export function drawTileData(ctx, data, tr, pl, pane, pi, viewport, dpr, clipPaneFn) {
  if (!ctx || !data || !viewport || !pl) return;
  if (pi && (hasCustomPaperColor(pi.template) || pi.canvas || pi.blank)) return;

  const [pageX0, pageY0] = viewport.worldToScreen(pl.x, pl.y, pane);
  const [pageX1, pageY1] = viewport.worldToScreen(
    pl.x + (pi ? pi.width_pt : pl.width),
    pl.y + (pi ? pi.height_pt : pl.height),
    pane,
  );

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);
  ctx.beginPath();
  ctx.rect(pageX0, pageY0, pageX1 - pageX0, pageY1 - pageY0);
  ctx.clip();
  blitTileBitmap(ctx, data, tr, pl, pane, viewport);
  ctx.restore();
}

/**
 * Synchronously blit every cached tile (or atomic full-page bitmap) visible on
 * `pl` and collect misses into `missingOut` for background fetch. Returns
 * immediately: no IPC, no awaiting, so scroll frames never stall on PDFium.
 */
export function redrawTilesForPage(ctx, pane, pi, pl, viewport, dpr, bounds, clipPaneFn, isCurrentEpoch = () => true, missingOut = null, docId = null, pinnedOut = null) {
  if (!ctx || !viewport || !pl || !pi) return;
  // tinted/dark paper, blank notebook pages, and canvas pages (Plan 097) have no PDF underlay to rasterise
  if (hasCustomPaperColor(pi.template) || pi.canvas || pi.blank) return;

  const [wx0, wy0] = viewport.screenToWorld(bounds.x, bounds.y, pane);
  const [wx1, wy1] = viewport.screenToWorld(bounds.x + bounds.width, bounds.y + bounds.height, pane);
  const rx0 = Math.max(0, wx0 - pl.x);
  const ry0 = Math.max(0, wy0 - pl.y);
  const rx1 = Math.min(pi.width_pt, wx1 - pl.x);
  const ry1 = Math.min(pi.height_pt, wy1 - pl.y);
  if (rx1 <= rx0 || ry1 <= ry0) return;

  const zoom = pane === 'right' && viewport.splitMode ? viewport.rightZoom : viewport.zoom;
  const fullPx = quantizeFullPagePx(pi.width_pt, pi.height_pt, zoom, dpr);
  const fullRect = [0, 0, pi.width_pt, pi.height_pt];

  const [pageX0, pageY0] = viewport.worldToScreen(pl.x, pl.y, pane);
  const [pageX1, pageY1] = viewport.worldToScreen(pl.x + pi.width_pt, pl.y + pi.height_pt, pane);

  // Hoisted clipping: pane bounds + page rectangle, applied once per page.
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);
  ctx.beginPath();
  ctx.rect(pageX0, pageY0, pageX1 - pageX0, pageY1 - pageY0);
  ctx.clip();

  if (fullPx > 0) {
    // Atomic full-page fast path: 1 IPC, 1 ImageBitmap, 1 drawImage — never
    // renders halfway through in separate quadrants.
    const fullKey = tileCacheKey(docId, pl.sheet, fullRect, fullPx);
    if (pinnedOut) pinnedOut.add(fullKey);
    const cached = tileCache.get(fullKey);
    if (cached) {
      tileCache.delete(fullKey);
      tileCache.set(fullKey, cached);
      if (isCurrentEpoch()) blitTileBitmap(ctx, cached, fullRect, pl, pane, viewport, true, bounds);
      ctx.restore();
      return;
    }

    const fallbackEntry = findCachedTileFallbackEntry(pl.sheet, fullRect, docId, fullPx, true);
    if (fallbackEntry) {
      if (pinnedOut && fallbackEntry.key) pinnedOut.add(fallbackEntry.key);
      if (isCurrentEpoch()) blitTileBitmap(ctx, fallbackEntry.data, fullRect, pl, pane, viewport, true, bounds);
    }

    if (missingOut) {
      const [scx, scy] = viewport.worldToScreen(pl.x + pi.width_pt * 0.5, pl.y + pi.height_pt * 0.5, pane);
      const dx = scx - (bounds.x + bounds.width * 0.5);
      const dy = scy - (bounds.y + bounds.height * 0.5);
      const dist2 = dx * dx + dy * dy;
      // Cold page jump at high resolution: queue a fast 512px preview first so
      // the page snaps in within ~15 ms instead of showing blank white while
      // full-res renders. During fast flick-scrolling or active pinch/zoom,
      // skip queueing heavy full-res upgrades until motion slows/settles (110ms)
      // so UHD/integrated GPUs never stall decoding throwaway 15-27 MiB pages.
      const deferHeavyUpgrade = (isFastScrolling() || isZoomActive()) && fullPx > PREVIEW_PX;
      if (!fallbackEntry && fullPx >= 1280) {
        if (pinnedOut) pinnedOut.add(tileCacheKey(docId, pl.sheet, fullRect, PREVIEW_PX));
        missingOut.push({
          sheet: pl.sheet,
          rect: fullRect,
          px: PREVIEW_PX,
          docId,
          drewFallback: false,
          isPreview: true,
          isFullPage: true,
          dist2,
        });
      }
      if (!(deferHeavyUpgrade && (fallbackEntry || fullPx >= 1280))) {
        missingOut.push({
          sheet: pl.sheet,
          rect: fullRect,
          px: fullPx,
          docId,
          drewFallback: !!fallbackEntry,
          isPreview: false,
          isFullPage: true,
          dist2,
        });
      }
    }
    ctx.restore();
    return;
  }

  // Deep-zoom path (> 3072px full page): blit any cached full-page bitmap first
  // as a seamless underlay so zooming in never flashes blank white.
  const fullUnderlayEntry = findCachedTileFallbackEntry(pl.sheet, fullRect, docId, FULL_PAGE_MAX_PX + 1, true);
  if (fullUnderlayEntry && isCurrentEpoch()) {
    blitTileBitmap(ctx, fullUnderlayEntry.data, fullRect, pl, pane, viewport, true, bounds);
  }

  const gridTiles = tileGridForRect(rx0, ry0, rx1, ry1);
  if (!gridTiles.length) {
    ctx.restore();
    return;
  }
  const px = quantizeTilePx(zoom, dpr);
  let anySubTileMissing = false;

  for (const gt of gridTiles) {
    const tr = [
      Math.max(0, gt.rect[0]),
      Math.max(0, gt.rect[1]),
      Math.min(pi.width_pt, gt.rect[2]),
      Math.min(pi.height_pt, gt.rect[3]),
    ];
    if (tr[2] <= tr[0] || tr[3] <= tr[1]) continue;

    const trKey = tileCacheKey(docId, pl.sheet, tr, px);
    if (pinnedOut) pinnedOut.add(trKey);
    const cached = tileCache.get(trKey);
    if (cached) {
      tileCache.delete(trKey);
      tileCache.set(trKey, cached);
      if (isCurrentEpoch()) blitTileBitmap(ctx, cached, tr, pl, pane, viewport, false, bounds);
      continue;
    }

    anySubTileMissing = true;
    const fallbackEntry = findCachedTileFallbackEntry(pl.sheet, tr, docId, px, false);
    if (fallbackEntry) {
      if (pinnedOut && fallbackEntry.key) pinnedOut.add(fallbackEntry.key);
      if (isCurrentEpoch()) blitTileBitmap(ctx, fallbackEntry.data, tr, pl, pane, viewport, false, bounds);
    }

    if (missingOut) {
      const cx = (tr[0] + tr[2]) * 0.5;
      const cy = (tr[1] + tr[3]) * 0.5;
      const [scx, scy] = viewport.worldToScreen(pl.x + cx, pl.y + cy, pane);
      const dx = scx - (bounds.x + bounds.width * 0.5);
      const dy = scy - (bounds.y + bounds.height * 0.5);
      missingOut.push({
        sheet: pl.sheet,
        rect: tr,
        px,
        docId,
        drewFallback: !!(fallbackEntry || fullUnderlayEntry),
        isPreview: false,
        isFullPage: false,
        dist2: dx * dx + dy * dy,
      });
    }
  }

  // Keep the full-page underlay pinned only while sub-tiles are still loading,
  // releasing it once the full sharp grid is cached.
  if (anySubTileMissing && pinnedOut && fullUnderlayEntry && fullUnderlayEntry.key) {
    pinnedOut.add(fullUnderlayEntry.key);
  }

  ctx.restore();
}

function pumpTileQueue() {
  // Tier 0: visible pages/tiles for the current epoch always dispatch immediately
  // without waiting on stale off-screen requests from earlier scroll epochs.
  // During active pinch/zoom, skip intermediate LOD upgrades for pages that
  // already have a cached fallback being GPU-scaled smoothly (they upgrade in
  // one shot as soon as zoom settles). During active scroll, cap concurrent
  // heavy full-res upgrades so multiple 14–27 MiB GPU uploads don't stack.
  const scrollingNow = isScrollActive();
  const fastScrollingNow = isFastScrolling();
  const zoomingNow = isZoomActive();
  const maxVisibleInflight = (scrollingNow && _tileQueue.length > 0 && _tileQueue[0] && _tileQueue[0].drewFallback && _tileQueue[0].px > 1280)
    ? 1
    : TILE_MAX_INFLIGHT;
  while (_visibleInflight < maxVisibleInflight && _tileQueue.length > 0) {
    if ((zoomingNow || fastScrollingNow) && _tileQueue[0] && _tileQueue[0].drewFallback && _tileQueue[0].px > PREVIEW_PX) {
      // Drop throwaway mid-pinch / fast-flick LOD upgrades; settle timer triggers final crisp LOD.
      _tileQueue.shift();
      continue;
    }
    const next = _tileQueue.shift();
    if (!next) break;
    const key = tileCacheKey(next.docId, next.sheet, next.rect, next.px);
    if (tileCache.has(key) || tilesPending.has(key)) continue;
    // Avoid double-fetching when an identical lookahead request is already in flight:
    // attach our ready callback to the existing lookahead promise instead.
    if (lookaheadPending.has(key)) {
      const cb = _tileQueueReadyCb;
      lookaheadPending.get(key).then(result => {
        if (result && result.data && typeof cb === 'function') cb(result);
        else if (_pinnedTileKeys.has(key) && !tileCache.has(key) && typeof cb === 'function') cb({ key, retry: true });
      });
      continue;
    }
    const reqEpoch = _visibleEpoch;
    _visibleInflight += 1;
    const cb = _tileQueueReadyCb;
    fetchTile(next.sheet, next.rect, next.px, next.docId, reqEpoch, next.isFullPage !== false)
      .then(result => {
        if (result && (result.data || result.retry) && typeof cb === 'function') cb(result);
      })
      .finally(() => {
        _visibleInflight = Math.max(0, _visibleInflight - 1);
        pumpTileQueue();
      });
  }

  // Tier 1 & 2: continuous directional lookahead into frontend GPU ImageBitmap
  // cache (nearest full-res pages first, then wide 512px preview cushion).
  // Pause lookahead when pinned visible tiles already fill or exceed the cache budget,
  // and defer heavy (>512px) lookahead decodes during active scroll/zoom motion so
  // large createImageBitmap + GPU texture uploads never hitch 60/120 Hz frames.
  while (
    !zoomingNow &&
    _tileQueue.length === 0 &&
    _visibleInflight === 0 &&
    _lookaheadInflight < LOOKAHEAD_MAX_INFLIGHT &&
    _lookaheadQueue.length > 0 &&
    tileCacheBytes < TILE_CACHE_MAX_BYTES &&
    tileCache.size < TILE_CACHE_MAX
  ) {
    let pickIdx = 0;
    if (scrollingNow) {
      // While scrolling, only dispatch lightweight <=512px previews; heavy
      // full-res lookahead resumes automatically once motion settles (120ms).
      pickIdx = _lookaheadQueue.findIndex(item => item && item.px <= PREVIEW_PX);
      if (pickIdx < 0) break;
    }
    const [next] = _lookaheadQueue.splice(pickIdx, 1);
    if (!next) break;
    const key = tileCacheKey(next.docId, next.sheet, next.rect, next.px);
    if (tileCache.has(key) || tilesPending.has(key) || lookaheadPending.has(key)) continue;
    const reqEpoch = _visibleEpoch;
    _lookaheadInflight += 1;
    const cb = _lookaheadReadyCb;
    fetchCachedTileInto(next.sheet, next.rect, next.px, tileCache, lookaheadPending, TILE_CACHE_MAX, next.docId, {
      isStageTile: true,
      priority: 'low',
      epoch: reqEpoch,
    })
      .then(result => {
        if (result && result.data && typeof cb === 'function') cb(result);
      })
      .finally(() => {
        _lookaheadInflight = Math.max(0, _lookaheadInflight - 1);
        pumpTileQueue();
      });
  }
}

/**
 * Visible-first, epoch-cancelling tile fetch scheduler.
 * When the visible page set changes, increments `_visibleEpoch` so the Rust
 * RenderWorker drops all queued off-screen pages immediately and starts the
 * newly visible page without waiting behind dead pages.
 */
export function fetchMissingTiles(missing, onTileReady) {
  if (!missing || !missing.length) {
    _tileQueue.length = 0;
    pumpTileQueue();
    return;
  }
  _tileQueueReadyCb = onTileReady;
  const seen = new Set();
  const nextQueue = [];
  for (let i = 0; i < missing.length; i++) {
    const m = missing[i];
    const key = tileCacheKey(m.docId, m.sheet, m.rect, m.px);
    if (seen.has(key) || tileCache.has(key)) continue;
    seen.add(key);
    nextQueue.push(m);
  }
  // Instant cold-jump previews first, then blank pages, then fallback upgrades;
  // closest to viewport center first within each tier.
  nextQueue.sort((a, b) => {
    if (!!a.isPreview !== !!b.isPreview) return a.isPreview ? -1 : 1;
    if (!!a.drewFallback !== !!b.drewFallback) return a.drewFallback ? 1 : -1;
    return (a.dist2 || 0) - (b.dist2 || 0);
  });

  // Build visible signature from non-preview targets (including full-res px so
  // rapid zoom changes still cancel stale intermediate LODs), falling back to
  // preview targets only when no full-res target is queued. That way finishing
  // a 512px preview never bumps `_visibleEpoch` while its full-res companion
  // for the same page is still rendering.
  const sigParts = [];
  const sigSeen = new Set();
  const hasPrimary = nextQueue.some(m => !m.isPreview);
  for (let i = 0; i < nextQueue.length; i++) {
    const m = nextQueue[i];
    if (hasPrimary && m.isPreview) continue;
    const pk = `${m.docId || ''}:${m.sheet}:${m.px}`;
    if (!sigSeen.has(pk)) {
      sigSeen.add(pk);
      sigParts.push(pk);
    }
  }
  const sig = sigParts.join('|');
  if (sig && sig !== _lastVisibleSig) {
    _lastVisibleSig = sig;
    _visibleEpoch += 1;
  }
  _tileQueue = nextQueue;
  pumpTileQueue();
}

/**
 * Continuously prefetch upcoming pages directly into the frontend GPU
 * `tileCache` in scroll direction:
 *   - `fullTargets`: nearest pages (`+1, +2, +3, -1`) at full target LOD.
 *   - `previewTargets`: wider cushion (`+4..+8, -2..-3`) at fast `512px` LOD
 *     so fast flick-scrolling lands on instant pages with zero white flashes.
 */
export function scheduleLookaheadPages(fullTargets, previewTargets = [], onLookaheadReady = null) {
  _lookaheadReadyCb = onLookaheadReady;
  const seen = new Set();
  const nextQueue = [];
  const now = Date.now();

  if (Array.isArray(fullTargets)) {
    let deepZoomPrefetched = 0;
    for (let i = 0; i < fullTargets.length; i++) {
      const t = fullTargets[i];
      if (!t || t.sheet == null) continue;
      const fullPx = quantizeFullPagePx(t.width_pt, t.height_pt, t.zoom, t.dpr);
      if (fullPx <= 0) {
        // Deep-zoom page (> 3072px): skip backend raw-RGBA prefetch while the
        // visible set already fills the frontend budget, and warm at most 1
        // nearest adjacent page so we never thrash the backend 2-slot raw cache.
        if (
          deepZoomPrefetched >= 1 ||
          tileCacheBytes >= TILE_CACHE_MAX_BYTES ||
          tileCache.size >= TILE_CACHE_MAX
        ) {
          continue;
        }
        const tilePx = quantizeTilePx(t.zoom, t.dpr);
        const bkey = `${t.docId || 'active'}:${t.sheet}:${tilePx}`;
        if (now - (_backendPrefetchedAt.get(bkey) || 0) >= 8000) {
          if (_backendPrefetchedAt.size > 256) {
            for (const [k, ts] of _backendPrefetchedAt) {
              if (now - ts >= 8000) _backendPrefetchedAt.delete(k);
            }
            if (_backendPrefetchedAt.size > 256) _backendPrefetchedAt.clear();
          }
          _backendPrefetchedAt.set(bkey, now);
          deepZoomPrefetched += 1;
          ipc.prefetchPage(t.sheet, tilePx, t.docId).catch(() => {});
        }
        continue;
      }
      const rect = [0, 0, t.width_pt, t.height_pt];
      const key = tileCacheKey(t.docId, t.sheet, rect, fullPx);
      if (seen.has(key) || tileCache.has(key) || tilesPending.has(key) || lookaheadPending.has(key)) continue;
      seen.add(key);
      nextQueue.push({ sheet: t.sheet, rect, px: fullPx, docId: t.docId });
    }
  }

  if (Array.isArray(previewTargets)) {
    for (let i = 0; i < previewTargets.length; i++) {
      const t = previewTargets[i];
      if (!t || t.sheet == null) continue;
      const rect = [0, 0, t.width_pt, t.height_pt];
      // Skip preview if this page already has ANY cached full-page LOD.
      if (findCachedTileFallback(t.sheet, rect, t.docId, 0, true)) continue;
      const key = tileCacheKey(t.docId, t.sheet, rect, PREVIEW_PX);
      if (seen.has(key) || tileCache.has(key) || tilesPending.has(key) || lookaheadPending.has(key)) continue;
      seen.add(key);
      nextQueue.push({ sheet: t.sheet, rect, px: PREVIEW_PX, docId: t.docId });
    }
  }

  _lookaheadQueue = nextQueue;
  pumpTileQueue();
}
