import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal browser/Tauri stubs before importing tiles.js
const closedBitmaps = [];
/** @type {(cmd: string, args?: any) => Promise<any>} */
let mockInvokeHandler = async () => null;
const mockWindow = {
  __TAURI__: {
    core: {
      /** @param {string} cmd @param {any} [args] */
      invoke: (cmd, args) => mockInvokeHandler(cmd, args),
    },
  },
  devicePixelRatio: 2,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};
globalThis.window = /** @type {any} */ (mockWindow);
globalThis.global = globalThis;
globalThis.ImageData = /** @type {any} */ (class ImageData {
  constructor(data, width, height) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
});
globalThis.Blob = /** @type {any} */ (class Blob {
  constructor(parts, opts) {
    this.parts = parts;
    this.type = opts && opts.type;
  }
});
globalThis.createImageBitmap = async (src) => {
  const rec = {
    width: src && src.width ? src.width : 1,
    height: src && src.height ? src.height : 1,
    closed: false,
    close() {
      this.closed = true;
      closedBitmaps.push(this);
    },
  };
  return rec;
};

const tiles = await import('../src/js/render/tiles.js');

const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0]);

function makeNoopCtx() {
  return {
    save() {},
    restore() {},
    setTransform() {},
    scale() {},
    beginPath() {},
    rect() {},
    clip() {},
    drawImage() {},
  };
}

function makeViewport(zoom = 2.02) {
  return {
    zoom,
    rightZoom: zoom,
    splitMode: false,
    screenToWorld(sx, sy) { return [sx / zoom, sy / zoom]; },
    worldToScreen(wx, wy) { return [wx * zoom, wy * zoom]; },
  };
}

test('pinned 202% HiDPI 2x2 A4 sub-tiles (>28 MiB) never evict each other', async () => {
  tiles.clearTileCache();
  closedBitmaps.length = 0;

  const docId = 'doc1';
  const pageInfo = { width_pt: 595, height_pt: 842 };
  const pl = { sheet: 1, x: 0, y: 0, width: 595, height: 842 };
  const vp = makeViewport(2.02);
  const dpr = 2.0;

  // Verify the reproduction hits the exact deep-zoom 2048px 2x2 grid (>28 MiB)
  assert.equal(tiles.quantizeFullPagePx(pageInfo.width_pt, pageInfo.height_pt, vp.zoom, dpr), 0);
  const px = tiles.quantizeTilePx(vp.zoom, dpr);
  assert.equal(px, 2048);

  const rects = [
    [0, 0, 512, 512],     // 16.00 MiB
    [512, 0, 595, 512],   //  2.59 MiB
    [0, 512, 512, 842],   // 10.31 MiB
    [512, 512, 595, 842], //  1.67 MiB (total = 30.57 MiB > 28 MiB)
  ];

  mockInvokeHandler = async (cmd) => {
    if (cmd === 'render_tile') return FAKE_PNG;
    return null;
  };

  // Simulate compositor frame 1 collecting visible pinned keys
  const pinnedKeys = new Set();
  const missing = [];
  tiles.redrawTilesForPage(
    makeNoopCtx(), 'left', pageInfo, pl, vp, dpr,
    { x: 0, y: 0, width: 1400, height: 1800 },
    null, () => true, missing, docId, pinnedKeys,
  );
  assert.equal(missing.length, 4);
  assert.equal(pinnedKeys.size, 4);

  tiles.setVisibleTileKeys(pinnedKeys);

  // Fetch all 4 tiles; total decoded bytes = 30.57 MiB > TILE_CACHE_MAX_BYTES (28 MiB)
  for (const r of rects) {
    const res = await tiles.fetchTile(pl.sheet, r, px, docId, 1);
    assert.ok(res && res.data);
  }
  tiles.evictTileCache();

  // All 4 visible tiles must remain cached and none may be closed/evicted
  assert.equal(tiles.getTileCacheSize(), 4);
  assert.equal(closedBitmaps.length, 0);

  // Next redraw reports zero missing tiles (no ping-pong dance)
  const missingAfter = [];
  tiles.redrawTilesForPage(
    makeNoopCtx(), 'left', pageInfo, pl, vp, dpr,
    { x: 0, y: 0, width: 1400, height: 1800 },
    null, () => true, missingAfter, docId, new Set(),
  );
  assert.equal(missingAfter.length, 0);

  // Once the user scrolls away and unpins the tiles, eviction trims back <= 28 MiB
  tiles.setVisibleTileKeys(new Set());
  tiles.evictTileCache();
  assert.ok(tiles.getTileCacheSize() < 4, 'unpinned tiles should evict down to budget');
  assert.ok(closedBitmaps.length > 0, 'evicted bitmaps should be closed');
});

test('full-page underlay stays pinned while sub-tiles load and unpins once sharp grid arrives', async () => {
  tiles.clearTileCache();
  closedBitmaps.length = 0;

  const docId = 'doc2';
  const pageInfo = { width_pt: 595, height_pt: 842 };
  const pl = { sheet: 0, x: 0, y: 0, width: 595, height: 842 };
  const fullRect = [0, 0, 595, 842];
  const dpr = 2.0;

  mockInvokeHandler = async (cmd) => {
    if (cmd === 'render_tile') return FAKE_PNG;
    return null;
  };

  // Seed a 2400px full-page underlay (~17 MiB)
  await tiles.fetchTile(pl.sheet, fullRect, 2400, docId, 1);

  const vp = makeViewport(2.02);
  const pinnedLoading = new Set();
  const missingLoading = [];
  tiles.redrawTilesForPage(
    makeNoopCtx(), 'left', pageInfo, pl, vp, dpr,
    { x: 0, y: 0, width: 1400, height: 1800 },
    null, () => true, missingLoading, docId, pinnedLoading,
  );
  const fullKey = `${docId}:${pl.sheet}:${fullRect.join(',')}:2400`;
  assert.equal(missingLoading.length, 4);
  assert.ok(pinnedLoading.has(fullKey), 'underlay must stay pinned while sub-tiles are missing');

  // Once all 4 sub-tiles arrive, redraw should unpin the full-page underlay
  tiles.setVisibleTileKeys(pinnedLoading);
  for (const m of missingLoading) {
    await tiles.fetchTile(m.sheet, m.rect, m.px, m.docId, 1);
  }
  const pinnedReady = new Set();
  const missingReady = [];
  tiles.redrawTilesForPage(
    makeNoopCtx(), 'left', pageInfo, pl, vp, dpr,
    { x: 0, y: 0, width: 1400, height: 1800 },
    null, () => true, missingReady, docId, pinnedReady,
  );
  assert.equal(missingReady.length, 0);
  assert.ok(!pinnedReady.has(fullKey), 'underlay should unpin once all visible sub-tiles are cached');

  tiles.setVisibleTileKeys(pinnedReady);
  tiles.evictTileCache();
  assert.equal(tiles.getTileCacheSize(), 4, 'only the 4 sharp visible sub-tiles should remain');
});

test('lookahead requests are skipped when pinned visible tiles fill the budget', async () => {
  tiles.clearTileCache();
  closedBitmaps.length = 0;

  let fetchCount = 0;
  mockInvokeHandler = async (cmd) => {
    if (cmd === 'render_tile') {
      fetchCount += 1;
      return FAKE_PNG;
    }
    return null;
  };

  // Fill >28 MiB with two pinned 2048x2048 tiles (32 MiB)
  const docId = 'doc3';
  const k1 = `${docId}:0:0,0,512,512:2048`;
  const k2 = `${docId}:1:0,0,512,512:2048`;
  tiles.setVisibleTileKeys([k1, k2]);
  await tiles.fetchTile(0, [0, 0, 512, 512], 2048, docId, 1);
  await tiles.fetchTile(1, [0, 0, 512, 512], 2048, docId, 1);
  assert.equal(tiles.getTileCacheSize(), 2);

  const countBefore = fetchCount;
  tiles.scheduleLookaheadPages(
    [{ sheet: 2, width_pt: 595, height_pt: 842, zoom: 1.0, dpr: 2.0, docId }],
    [],
  );
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fetchCount, countBefore, 'lookahead must pause while over budget on pinned tiles');
});

test('deep-zoom backend prefetch_page pauses when over budget and caps at 1 page when under budget', async () => {
  tiles.clearTileCache();
  closedBitmaps.length = 0;

  let prefetchCalls = 0;
  mockInvokeHandler = async (cmd) => {
    if (cmd === 'render_tile') return FAKE_PNG;
    if (cmd === 'prefetch_page') {
      prefetchCalls += 1;
      return true;
    }
    return null;
  };

  // Fill >28 MiB with two pinned 2048x2048 tiles (32 MiB)
  const docId = 'doc4';
  const k1 = `${docId}:0:0,0,512,512:2048`;
  const k2 = `${docId}:1:0,0,512,512:2048`;
  tiles.setVisibleTileKeys([k1, k2]);
  await tiles.fetchTile(0, [0, 0, 512, 512], 2048, docId, 1);
  await tiles.fetchTile(1, [0, 0, 512, 512], 2048, docId, 1);

  tiles.scheduleLookaheadPages(
    [
      { sheet: 2, width_pt: 595, height_pt: 842, zoom: 2.02, dpr: 2.0, docId },
      { sheet: 3, width_pt: 595, height_pt: 842, zoom: 2.02, dpr: 2.0, docId },
    ],
    [],
  );
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(prefetchCalls, 0, 'deep-zoom backend prefetch_page must pause when pinned visible tiles fill budget');

  // Once under budget, at most 1 nearest adjacent deep-zoom page is prefetched
  tiles.clearTileCache();
  tiles.scheduleLookaheadPages(
    [
      { sheet: 2, width_pt: 595, height_pt: 842, zoom: 2.02, dpr: 2.0, docId },
      { sheet: 3, width_pt: 595, height_pt: 842, zoom: 2.02, dpr: 2.0, docId },
    ],
    [],
  );
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(prefetchCalls, 1, 'deep-zoom backend prefetch_page must cap at 1 adjacent page');
});
