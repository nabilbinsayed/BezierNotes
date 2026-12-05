/**
 * Reproducible microbenchmark for BezierNotes frontend engine hot paths:
 * - Ink ribbon tessellation (traceRibbonContour, openPolylineToCubics, computeStrokeBbox)
 * - Viewport queries on a 1,000-page document (getVisiblePages, getActivePageInView, worldToPage)
 * - Eraser hit-testing on 10,000 strokes (200,000 samples)
 *
 * Run: node inkwell-app/bench_engine.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load ink.js and viewport.js in a clean VM sandbox with mock Path2D/Canvas
const noopPath = () => ({
  moveTo() {},
  lineTo() {},
  bezierCurveTo() {},
  quadraticCurveTo() {},
  arc() {},
  closePath() {},
});

const sandbox = {
  window: { state: { layoutMode: 'continuous' } },
  Math,
  console,
  performance,
  Float64Array,
  Uint8Array,
  Int32Array,
  Map,
  Set,
  Path2D: class MockPath2D {
    moveTo() {}
    lineTo() {}
    bezierCurveTo() {}
    quadraticCurveTo() {}
    arc() {}
    closePath() {}
  },
  crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'src/js/ink.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'src/js/viewport.js'), 'utf8'), sandbox);

const Ink = sandbox.window.Ink;
const ViewportManager = sandbox.window.ViewportManager;

// Deterministic PRNG (Mulberry32) so before/after runs use identical inputs
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bench(name, fn, { warmup = 3, iters = 9 } = {}) {
  for (let i = 0; i < warmup; i++) fn();
  const times = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  return { name, median_ms: +median.toFixed(3), min_ms: +times[0].toFixed(3) };
}

const rand = mulberry32(0xBEEF1234);

// 1. Ink ribbon tessellation (simulating live 32-pt wet tail + 200-pt committed stroke)
const tail32 = Array.from({ length: 32 }, (_, i) => ({
  x: 100 + i * 4.5,
  y: 200 + Math.sin(i * 0.35) * 18,
  w: 2.0 + Math.sin(i * 0.2) * 1.1,
  p: 0.5 + Math.sin(i * 0.2) * 0.3,
  t: i * 4,
}));

const stroke200 = Array.from({ length: 200 }, (_, i) => ({
  x: 50 + i * 2.5,
  y: 150 + Math.sin(i * 0.15) * 40 + Math.cos(i * 0.07) * 15,
  w: 2.2 + Math.sin(i * 0.1) * 1.2,
  p: 0.55 + Math.sin(i * 0.1) * 0.3,
  t: i * 4,
}));

const mockCtx = noopPath();

const resTail = bench('traceRibbonContour (32 pts x 5000)', () => {
  for (let i = 0; i < 5000; i++) {
    Ink.traceRibbonContour(mockCtx, tail32, 3.0, false);
  }
});

const resLong = bench('traceRibbonContour (200 pts x 1000)', () => {
  for (let i = 0; i < 1000; i++) {
    Ink.traceRibbonContour(mockCtx, stroke200, 3.0, false);
  }
});

const resCubics = bench('openPolylineToCubics (64 pts x 5000)', () => {
  for (let i = 0; i < 5000; i++) {
    Ink.openPolylineToCubics(stroke200.slice(0, 64));
  }
});

const resBbox = bench('computeStrokeBbox (200 pts x 5000)', () => {
  for (let i = 0; i < 5000; i++) {
    Ink.computeStrokeBbox(stroke200, 3.0);
  }
});

// 2. Viewport queries on a 1,000-page document
const vp = new ViewportManager(null);
vp.stageRect = { left: 0, top: 0, width: 1360, height: 860 };
const pages1000 = Array.from({ length: 1000 }, (_, i) => ({
  page_index: i,
  width_pt: 595,
  height_pt: 842,
}));
vp.updateDocumentLayout(pages1000);
vp.zoom = 1.0;
vp.panY = -430000; // around page 500

const resVis = bench('Viewport.getVisiblePages (1000 pages x 10000)', () => {
  let acc = 0;
  for (let i = 0; i < 10000; i++) {
    acc += vp.getVisiblePages('left').length;
  }
  if (acc === 0) throw new Error('impossible');
});

const resActive = bench('Viewport.getActivePageInView (1000 pages x 10000)', () => {
  let acc = 0;
  for (let i = 0; i < 10000; i++) {
    acc += vp.getActivePageInView('left');
  }
  if (acc === 0) throw new Error('impossible');
});

const resW2P = bench('Viewport.worldToPage (1000 pages x 10000)', () => {
  let acc = 0;
  for (let i = 0; i < 10000; i++) {
    const wy = (i % 1000) * 866 + 400;
    acc += vp.worldToPage(300, wy).sheet;
  }
  if (acc === 0) throw new Error('impossible');
});

// 3. Spatial eraser hit-testing (10,000 strokes x 20 samples, 2,000 queries)
const strokes10k = [];
for (let i = 0; i < 10000; i++) {
  const sx = rand() * 595;
  const sy = rand() * 842;
  const pts = [];
  for (let j = 0; j < 20; j++) {
    pts.push({ x: sx + j * 1.5, y: sy + Math.sin(j * 0.4) * 3, w: 2.4 });
  }
  strokes10k.push({
    id: 's' + i,
    sheet: 0,
    deleted: false,
    base_width: 2.4,
    points: pts,
    bbox: Ink.computeStrokeBbox(pts, 2.4),
  });
}

const queries = Array.from({ length: 2000 }, () => ({
  x: rand() * 595,
  y: rand() * 842,
  r: 14,
}));

// Baseline AABB scan over all 10k strokes (what eraser.js does today)
const resEraseLinear = bench('Eraser linear AABB scan (10k strokes x 2000 queries)', () => {
  let hits = 0;
  for (let q = 0; q < queries.length; q++) {
    const { x, y, r } = queries[q];
    for (let i = 0; i < strokes10k.length; i++) {
      const s = strokes10k[i];
      const b = s.bbox;
      if (b[2] < x - r || b[0] > x + r || b[3] < y - r || b[1] > y + r) continue;
      const pts = s.points;
      for (let j = 0; j < pts.length; j++) {
        const pt = pts[j];
        const er = r + pt.w * 0.5;
        const dx = x - pt.x, dy = y - pt.y;
        if (dx * dx + dy * dy <= er * er) {
          hits++;
          break;
        }
      }
    }
  }
  if (hits < 0) throw new Error('impossible');
}, { warmup: 1, iters: 5 });

// Spatial 2D hash grid (what eraser.js uses after optimization)
const GRID_CELL = 64;
const GRID_INV = 1 / GRID_CELL;
const cellKey = (cx, cy) => ((cx + 32768) & 0xffff) | (((cy + 32768) & 0xffff) << 16);
const grid = new Map();
for (let i = 0; i < strokes10k.length; i++) {
  const s = strokes10k[i];
  const b = s.bbox;
  const cx0 = Math.floor(b[0] * GRID_INV), cy0 = Math.floor(b[1] * GRID_INV);
  const cx1 = Math.floor(b[2] * GRID_INV), cy1 = Math.floor(b[3] * GRID_INV);
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      const k = cellKey(cx, cy);
      let bucket = grid.get(k);
      if (!bucket) { bucket = []; grid.set(k, bucket); }
      bucket.push(s);
    }
  }
}

let qStamp = 0;
const resEraseGrid = bench('Eraser 2D spatial grid (10k strokes x 2000 queries)', () => {
  let hits = 0;
  for (let q = 0; q < queries.length; q++) {
    const { x, y, r } = queries[q];
    qStamp++;
    const stamp = qStamp;
    const cx0 = Math.floor((x - r) * GRID_INV), cy0 = Math.floor((y - r) * GRID_INV);
    const cx1 = Math.floor((x + r) * GRID_INV), cy1 = Math.floor((y + r) * GRID_INV);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const bucket = grid.get(cellKey(cx, cy));
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi++) {
          const s = bucket[bi];
          if (s._st === stamp) continue;
          s._st = stamp;
          const b = s.bbox;
          if (b[2] < x - r || b[0] > x + r || b[3] < y - r || b[1] > y + r) continue;
          const pts = s.points;
          for (let j = 0; j < pts.length; j++) {
            const pt = pts[j];
            const er = r + pt.w * 0.5;
            const dx = x - pt.x, dy = y - pt.y;
            if (dx * dx + dy * dy <= er * er) {
              hits++;
              break;
            }
          }
        }
      }
    }
  }
  if (hits < 0) throw new Error('impossible');
}, { warmup: 1, iters: 5 });

const results = {
  traceRibbonContour_32x5000_ms: resTail.median_ms,
  traceRibbonContour_200x1000_ms: resLong.median_ms,
  openPolylineToCubics_64x5000_ms: resCubics.median_ms,
  computeStrokeBbox_200x5000_ms: resBbox.median_ms,
  viewport_getVisiblePages_1000p_10k_ms: resVis.median_ms,
  viewport_getActivePage_1000p_10k_ms: resActive.median_ms,
  viewport_worldToPage_1000p_10k_ms: resW2P.median_ms,
  eraser_linear_aabb_10k_2k_ms: resEraseLinear.median_ms,
  eraser_spatial_grid_10k_2k_ms: resEraseGrid.median_ms,
};

console.log(JSON.stringify(results, null, 2));
