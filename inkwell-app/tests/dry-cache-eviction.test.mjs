import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM & canvas stubs for testing compositor _dryPageCache pinning under Node.
const createdOffscreenCanvases = [];

function make2dCtx(canvas) {
  return {
    canvas,
    globalCompositeOperation: 'source-over',
    globalAlpha: 1.0,
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    save() {},
    restore() {},
    setTransform() {},
    scale() {},
    translate() {},
    clearRect() {},
    fillRect() {},
    beginPath() {},
    rect() {},
    clip() {},
    drawImage() {},
    fillText() {},
  };
}

function makeCanvas(w = 1200, h = 1600) {
  const c = {
    width: w,
    height: h,
    style: { width: '100%', height: '100%', display: '' },
    dataset: {},
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 600, height: 800 };
    },
    getContext() {
      return make2dCtx(this);
    },
  };
  return c;
}

const stageRect = { left: 0, top: 0, width: 600, height: 800 };
let stageRectReads = 0;
globalThis.window = /** @type {any} */ ({
  devicePixelRatio: 2.0,
  innerWidth: 600,
  innerHeight: 800,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  Ink: {
    drawStroke() {},
    computeStrokeBbox(pts, baseW = 2) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const p of pts || []) {
        if (p.x < x0) x0 = p.x;
        if (p.y < y0) y0 = p.y;
        if (p.x > x1) x1 = p.x;
        if (p.y > y1) y1 = p.y;
      }
      const m = baseW / 2;
      return [x0 - m, y0 - m, x1 + m, y1 + m];
    },
  },
});
globalThis.global = globalThis;
globalThis.document = /** @type {any} */ ({
  getElementById(id) {
    if (id === 'stage') {
      return {
        getBoundingClientRect: () => {
          stageRectReads += 1;
          return stageRect;
        },
      };
    }
    return null;
  },
  createElement(tag) {
    if (tag === 'canvas') {
      const c = makeCanvas(0, 0);
      createdOffscreenCanvases.push(c);
      return c;
    }
    return {};
  },
});
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);

const { state } = await import('../src/js/core/state.js');
const documentOps = await import('../src/js/core/document.js');
const compositor = await import('../src/js/render/compositor.js');

function makeAnnotatedStrokes(sheet, count = 40) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      id: `s_${sheet}_${i}`,
      sheet,
      layer: 0,
      kind: 'pen',
      rgb: [0.1, 0.2, 0.3],
      base_width: 2.0,
      deleted: false,
      points: [
        { x: 40 + i * 2, y: 40, p: 0.5 },
        { x: 80 + i * 2, y: 90, p: 0.5 },
      ],
      bbox: [38 + i * 2, 38, 82 + i * 2, 92],
    });
  }
  return out;
}

test('two simultaneously visible annotated A4 pages at renderScale=3.0 (>32 MiB) stay pinned without ping-pong re-rasterization', () => {
  createdOffscreenCanvases.length = 0;
  const pageInfos = [
    { page_index: 0, width_pt: 595, height_pt: 842, template: 'blank' },
    { page_index: 1, width_pt: 595, height_pt: 842, template: 'blank' },
  ];
  const layouts = [
    { sheet: 0, x: 0, y: 0, width: 595, height: 842 },
    { sheet: 1, x: 0, y: 862, width: 595, height: 842 },
  ];
  let visiblePages = [layouts[0], layouts[1]];

  const viewport = {
    zoom: 1.5, // 1.5 * 2.0 DPR = 3.0 renderScale -> each A4 page is 1785x2526x4 = 18.0 MiB (2 pages = 36 MiB > 32 MiB)
    rightZoom: 1.5,
    panX: 0,
    panY: 0,
    splitMode: false,
    updateStageRect() {},
    syncLayoutForPane() {},
    updateDocumentLayout() {},
    getVisiblePages() {
      return visiblePages;
    },
    getPageLayout(sheet) {
      return layouts[sheet] || layouts[0];
    },
    getPaneBounds() {
      return { x: 0, y: 0, width: 600, height: 800 };
    },
    worldToScreen(wx, wy) {
      return [wx * this.zoom + this.panX, wy * this.zoom + this.panY];
    },
  };

  const tilesCanvas = makeCanvas(1200, 1600);
  const highlightsCanvas = makeCanvas(1200, 1600);
  const dryCanvas = makeCanvas(1200, 1600);
  const wetCanvas = makeCanvas(1200, 1600);
  compositor.initCompositor({ tilesCanvas, highlightsCanvas, dryCanvas, wetCanvas, viewport });

  state.isWelcomeMode = false;
  state.inkVisible = true;
  state.dpr = 2.0;
  state.activeSessionId = 'doc-dry-pin';
  documentOps.setDocument({
    pageInfos,
    strokes: [...makeAnnotatedStrokes(0, 40), ...makeAnnotatedStrokes(1, 40)],
    images: [],
    textObjects: [],
    outline: [],
    bookmarks: [],
  });
  compositor.invalidateDryPageCache();

  // First redrawAll settles renderScale (3.0); second redrawAll caches both pages.
  compositor.redrawAll();
  const rendersBeforeSettled = compositor.getDryPageRenderCount();
  compositor.redrawAll();
  const rendersAfterCacheFill = compositor.getDryPageRenderCount();

  assert.equal(rendersAfterCacheFill - rendersBeforeSettled, 2, 'both visible annotated pages should rasterize once');
  assert.equal(compositor.getDryPageCacheSize(), 2, 'both pinned pages (>32 MiB combined) must remain in _dryPageCache');

  // Simulate 10 consecutive pan frames with both pages visible: zero extra rasterizations
  // and ZERO forced DOM layout reflows (getBoundingClientRect)!
  const rectReadsBeforePan = stageRectReads;
  for (let i = 0; i < 10; i++) {
    viewport.panY -= 12;
    compositor.redrawAll();
  }
  assert.equal(
    stageRectReads,
    rectReadsBeforePan,
    'steady-state scroll/pan frames must not call getBoundingClientRect() and force layout reflow',
  );
  assert.equal(
    compositor.getDryPageRenderCount(),
    rendersAfterCacheFill,
    'panning while both >32 MiB pages are visible must not ping-pong evict or re-rasterize',
  );
  assert.equal(compositor.getDryPageCacheSize(), 2);

  // Scroll past page 0 so only page 1 is visible: page 0 must unpin and evict immediately!
  visiblePages = [layouts[1]];
  compositor.redrawAll();
  assert.equal(compositor.getDryPageCacheSize(), 1, 'scrolled-away page must unpin and evict back <= 32 MiB');
  const evicted = createdOffscreenCanvases.filter(c => c.width === 0 && c.height === 0);
  assert.ok(evicted.length >= 1, 'evicted offscreen canvas backing store must be zeroed');
});
