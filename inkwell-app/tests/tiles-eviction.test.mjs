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

test('pinned deep-zoom HiDPI sub-tiles (>TILE_CACHE_MAX_BYTES) never evict each other', async () => {
  tiles.clearTileCache();
  closedBitmaps.length = 0;

  const docId = 'doc1';
  const pageInfo = { width_pt: 595, height_pt: 842 };
  const pl = { sheet: 1, x: 0, y: 0, width: 595, height: 842 };
  const vp = makeViewport(2.02);
  const dpr = 2.0;

  // Verify the reproduction hits the exact deep-zoom 2048px 2x2 grid
  assert.equal(tiles.quantizeFullPagePx(pageInfo.width_pt, pageInfo.height_pt, vp.zoom, dpr), 0);
  const px = tiles.quantizeTilePx(vp.zoom, dpr);
  assert.equal(px, 2048);

  const rects = [
    [0, 0, 512, 512],     // 16.00 MiB
    [512, 0, 595, 512],   //  2.59 MiB
    [0, 512, 512, 842],   // 10.31 MiB
    [512, 512, 595, 842], //  1.67 MiB (total per page = 30.57 MiB)
  ];

  mockInvokeHandler = async (cmd) => {
    if (cmd === 'render_tile') return FAKE_PNG;
    return null;
  };

  // Simulate compositor frame spanning 3 pages (~91.7 MiB > 64 MiB TILE_CACHE_MAX_BYTES)
  const pinnedKeys = new Set();
  const missing = [];
  for (const sheet of [0, 1, 2]) {
    tiles.redrawTilesForPage(
      makeNoopCtx(), 'left', pageInfo, { ...pl, sheet }, vp, dpr,
      { x: 0, y: 0, width: 1400, height: 1800 },
      null, () => true, missing, docId, pinnedKeys,
    );
  }
  assert.equal(missing.length, 12);
  assert.equal(pinnedKeys.size, 12);

  tiles.setVisibleTileKeys(pinnedKeys);

  // Fetch all 12 tiles (~91.7 MiB > 64 MiB TILE_CACHE_MAX_BYTES)
  for (const sheet of [0, 1, 2]) {
    for (const r of rects) {
      const res = await tiles.fetchTile(sheet, r, px, docId, 1);
      assert.ok(res && res.data);
    }
  }
  tiles.evictTileCache();

  // All 12 visible tiles must remain cached and none may be closed/evicted
  assert.equal(tiles.getTileCacheSize(), 12);
  assert.equal(closedBitmaps.length, 0);

  // Next redraw reports zero missing tiles (no ping-pong dance)
  const missingAfter = [];
  for (const sheet of [0, 1, 2]) {
    tiles.redrawTilesForPage(
      makeNoopCtx(), 'left', pageInfo, { ...pl, sheet }, vp, dpr,
      { x: 0, y: 0, width: 1400, height: 1800 },
      null, () => true, missingAfter, docId, new Set(),
    );
  }
  assert.equal(missingAfter.length, 0);

  // Once the user scrolls away and unpins the tiles, eviction trims back <= 64 MiB
  tiles.setVisibleTileKeys(new Set());
  tiles.evictTileCache();
  assert.ok(tiles.getTileCacheSize() < 12, 'unpinned tiles should evict down to budget');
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

  // Seed a 2160px full-page underlay (~12.6 MiB) plus 3 other 16 MiB tiles (~48 MiB) so total fits until sub-tiles load
  await tiles.fetchTile(pl.sheet, fullRect, 2160, docId, 1);
  for (let s = 1; s <= 3; s++) {
    await tiles.fetchTile(s, [0, 0, 512, 512], 2048, docId, 1);
  }

  const vp = makeViewport(2.02);
  const pinnedLoading = new Set([
    `${docId}:1:0,0,512,512:2048`,
    `${docId}:2:0,0,512,512:2048`,
    `${docId}:3:0,0,512,512:2048`,
  ]);
  const missingLoading = [];
  tiles.redrawTilesForPage(
    makeNoopCtx(), 'left', pageInfo, pl, vp, dpr,
    { x: 0, y: 0, width: 1400, height: 1800 },
    null, () => true, missingLoading, docId, pinnedLoading,
  );
  const fullKey = `${docId}:${pl.sheet}:${fullRect.join(',')}:2160`;
  assert.equal(missingLoading.length, 4);
  assert.ok(pinnedLoading.has(fullKey), 'underlay must stay pinned while sub-tiles are missing');

  // Once all 4 sub-tiles arrive, redraw should unpin the full-page underlay
  tiles.setVisibleTileKeys(pinnedLoading);
  for (const m of missingLoading) {
    await tiles.fetchTile(m.sheet, m.rect, m.px, m.docId, 1);
  }
  const pinnedReady = new Set([
    `${docId}:1:0,0,512,512:2048`,
    `${docId}:2:0,0,512,512:2048`,
    `${docId}:3:0,0,512,512:2048`,
  ]);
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
  assert.equal(tiles.getTileCacheSize(), 7, 'unpinned underlay should evict while the 7 pinned sharp tiles remain');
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

  // Fill >64 MiB with five pinned 2048x2048 tiles (80 MiB)
  const docId = 'doc3';
  const keys = [0, 1, 2, 3, 4].map(s => `${docId}:${s}:0,0,512,512:2048`);
  tiles.setVisibleTileKeys(keys);
  for (let s = 0; s < 5; s++) {
    await tiles.fetchTile(s, [0, 0, 512, 512], 2048, docId, 1);
  }
  assert.equal(tiles.getTileCacheSize(), 5);

  const countBefore = fetchCount;
  tiles.scheduleLookaheadPages(
    [{ sheet: 5, width_pt: 595, height_pt: 842, zoom: 1.0, dpr: 2.0, docId }],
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

  // Fill >64 MiB with five pinned 2048x2048 tiles (80 MiB)
  const docId = 'doc4';
  const keys = [0, 1, 2, 3, 4].map(s => `${docId}:${s}:0,0,512,512:2048`);
  tiles.setVisibleTileKeys(keys);
  for (let s = 0; s < 5; s++) {
    await tiles.fetchTile(s, [0, 0, 512, 512], 2048, docId, 1);
  }

  tiles.scheduleLookaheadPages(
    [
      { sheet: 5, width_pt: 595, height_pt: 842, zoom: 2.02, dpr: 2.0, docId },
      { sheet: 6, width_pt: 595, height_pt: 842, zoom: 2.02, dpr: 2.0, docId },
    ],
    [],
  );
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(prefetchCalls, 0, 'deep-zoom backend prefetch_page must pause when pinned visible tiles fill budget');

  // Once under budget, at most 1 nearest adjacent deep-zoom page is prefetched
  tiles.clearTileCache();
  tiles.scheduleLookaheadPages(
    [
      { sheet: 5, width_pt: 595, height_pt: 842, zoom: 2.02, dpr: 2.0, docId },
      { sheet: 6, width_pt: 595, height_pt: 842, zoom: 2.02, dpr: 2.0, docId },
    ],
    [],
  );
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(prefetchCalls, 1, 'deep-zoom backend prefetch_page must cap at 1 adjacent page');
});

test('fast scroll defers heavy full-res tiles in favor of 512px previews and upgrades on settle', async () => {
  tiles.clearTileCache();
  closedBitmaps.length = 0;

  const docId = 'doc5';
  const pageInfo = { width_pt: 595, height_pt: 842 };
  const pl = { sheet: 0, x: 0, y: 0, width: 595, height: 842 };
  const vp = makeViewport(1.25);
  const dpr = 2.0;

  let settledCalled = false;
  tiles.notifyScrollActivity(2400, () => { settledCalled = true; });
  assert.equal(tiles.isFastScrolling(), true);

  const missingFast = [];
  tiles.redrawTilesForPage(
    makeNoopCtx(), 'left', pageInfo, pl, vp, dpr,
    { x: 0, y: 0, width: 1200, height: 1400 },
    null, () => true, missingFast, docId, new Set(),
  );
  assert.equal(missingFast.length, 1, 'fast scroll should queue only the 512px preview on cold pages');
  assert.equal(missingFast[0].px, tiles.PREVIEW_PX);

  // Wait for settle timer (~132ms) and confirm full-res is now requested cleanly
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.equal(settledCalled, true, 'settle callback must fire once scroll motion stops');
  assert.equal(tiles.isFastScrolling(), false);

  const missingSettled = [];
  tiles.redrawTilesForPage(
    makeNoopCtx(), 'left', pageInfo, pl, vp, dpr,
    { x: 0, y: 0, width: 1200, height: 1400 },
    null, () => true, missingSettled, docId, new Set(),
  );
  assert.ok(missingSettled.some(m => m.px > tiles.PREVIEW_PX), 'settled frame must request full-res LOD');
});

test('stale-epoch empty drop for a still-pinned visible tile triggers onTileReady retry', async () => {
  tiles.clearTileCache();
  closedBitmaps.length = 0;

  const docId = 'doc-retry';
  const rect = [0, 0, 595, 842];
  const px = 1024;
  const key = `${docId}:0:${rect.join(',')}:${px}`;
  tiles.setVisibleTileKeys(new Set([key]));

  const origInvoke = globalThis.window.__TAURI__.core.invoke;
  let calls = 0;
  globalThis.window.__TAURI__.core.invoke = async (cmd) => {
    if (cmd === 'render_tile') {
      calls += 1;
      // Simulate Rust RenderWorker dropping a stale-epoch request (empty body).
      return new ArrayBuffer(0);
    }
    return origInvoke(cmd);
  };

  try {
    let retrySignals = 0;
    const kick = () => {
      tiles.fetchMissingTiles(
        [{ sheet: 0, rect, px, docId, drewFallback: false, isPreview: false, isFullPage: true, dist2: 0 }],
        (result) => {
          if (result && result.retry) {
            retrySignals += 1;
            kick();
          }
        },
      );
    };
    kick();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(retrySignals, 2, 'stale-epoch retries must stop after MAX_STALE_TILE_RETRIES (no infinite loop)');
    assert.equal(calls, 3, 'initial attempt + 2 bounded retries = 3 render_tile calls total');
  } finally {
    globalThis.window.__TAURI__.core.invoke = origInvoke;
  }
});
