import test from 'node:test';
import assert from 'node:assert/strict';

const _ls = new Map();
globalThis.localStorage = /** @type {any} */ ({
  getItem: (k) => (_ls.has(k) ? _ls.get(k) : null),
  setItem: (k, v) => _ls.set(k, String(v)),
  removeItem: (k) => _ls.delete(k),
  clear: () => _ls.clear(),
});
globalThis.window = /** @type {any} */ (globalThis);
globalThis.document = globalThis.document || /** @type {any} */ ({
  getElementById: () => null,
  querySelectorAll: () => [],
});
globalThis.requestAnimationFrame = globalThis.requestAnimationFrame || ((cb) => setTimeout(cb, 0));

// @ts-ignore — ink.js is a classic global script loaded for side effects
await import('../src/js/ink.js');
const { Ink } = /** @type {any} */ (globalThis);
const { buildNativeBridgeSamples } = await import('../src/js/tools/tool-manager.js');

test('OneEuro preserves >= 90% amplitude on 8 Hz handwriting loop while damping 60 Hz tremor', () => {
  const fx = new Ink.OneEuro();
  const dt = 1000 / 233;

  // 1. 8 Hz cursive loop (radius 18 pt at ~900 pt/s peak) after initial warmup cycle
  const amps = [];
  for (let i = 0; i < 120; i++) {
    const t = i * dt;
    const raw = 100 + 18 * Math.sin((2 * Math.PI * 8 * t) / 1000);
    const out = fx.filter(raw, t);
    if (i >= 30) amps.push(Math.abs(out - 100));
  }
  const peakAmp = Math.max(...amps);
  assert.ok(peakAmp >= 18 * 0.90, `expected >= 90% amplitude (16.2), got ${peakAmp.toFixed(2)}`);

  // 2. High-frequency low-amplitude digitizer tremor (~60 Hz, 0.4 pt) should be noticeably attenuated
  const ft = new Ink.OneEuro();
  const tremDev = [];
  for (let i = 0; i < 80; i++) {
    const t = i * dt;
    const raw = 50 + 0.4 * Math.sin((2 * Math.PI * 60 * t) / 1000);
    const out = ft.filter(raw, t);
    if (i >= 20) tremDev.push(Math.abs(out - 50));
  }
  const maxTrem = Math.max(...tremDev);
  assert.ok(maxTrem < 0.35, `expected tremor damping (< 0.35), got ${maxTrem.toFixed(3)}`);
});

test('openPolylineToCubics clamps handle lengths cleanly and preserves sharp V vertices', () => {
  const vPts = [
    { x: 10, y: 10, w: 3 },
    { x: 20, y: 30, w: 3 },
    { x: 30, y: 50, w: 3 },
    { x: 40, y: 30, w: 3 },
    { x: 50, y: 10, w: 3 },
  ];
  const cubics = Ink.openPolylineToCubics(vPts);
  assert.equal(cubics.length, 4);
  assert.ok(Math.abs(cubics[1][2].y - 50) < 1e-4);
  assert.ok(cubics[1][1].y <= 50, 'V-shape apex control handle must not overshoot past y=50');

  // Uneven spacing: long segment followed by very short segment must keep handles <= 0.45 * segLen
  const uneven = [
    { x: 0, y: 0, w: 3 },
    { x: 80, y: 0, w: 3 },
    { x: 82, y: 4, w: 3 },
    { x: 140, y: 40, w: 3 },
  ];
  const uCubics = Ink.openPolylineToCubics(uneven);
  for (let i = 0; i < uCubics.length; i++) {
    const a = uneven[i];
    const b = uneven[i + 1];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    const [c1, c2] = uCubics[i];
    assert.ok(Math.hypot(c1.x - a.x, c1.y - a.y) <= 0.45 * segLen + 1e-6);
    assert.ok(Math.hypot(c2.x - b.x, c2.y - b.y) <= 0.45 * segLen + 1e-6);
  }
});

test('traceRibbonContour produces bounded finite contours on tight loops and hairpins', () => {
  const ops = [];
  const target = {
    moveTo: (x, y) => ops.push(['moveTo', x, y]),
    lineTo: (x, y) => ops.push(['lineTo', x, y]),
    bezierCurveTo: (c1x, c1y, c2x, c2y, x, y) => ops.push(['bezierCurveTo', c1x, c1y, c2x, c2y, x, y]),
    arc: (x, y, r) => ops.push(['arc', x, y, r]),
    closePath: () => ops.push(['closePath']),
  };

  const hairpin = [
    { x: 10, y: 100, w: 3 },
    { x: 10, y: 50, w: 3 },
    { x: 10, y: 20, w: 3 },
    { x: 10.2, y: 20.5, w: 3 },
    { x: 10.5, y: 50, w: 3 },
    { x: 10.5, y: 100, w: 3 },
  ];
  Ink.traceRibbonContour(target, hairpin, 3.0, false);
  let maxDev = 0;
  for (const op of ops) {
    for (let i = 1; i < op.length; i++) {
      assert.ok(Number.isFinite(op[i]), 'all contour coordinates must be finite');
    }
    if (op[0] === 'bezierCurveTo') {
      maxDev = Math.max(maxDev, Math.abs(op[1] - 10), Math.abs(op[3] - 10), Math.abs(op[5] - 10));
    }
  }
  assert.ok(ops.length > 0 && maxDev < 5.0, `hairpin contour must stay bounded, maxDev=${maxDev}`);
});

test('buildNativeBridgeSamples recovers sub-frame loop apex to < 0.5 px and rejects uncalibrated/outliers', () => {
  const scale = { scaleX: 1000, scaleY: 1000, count: 5 };
  const prev = { clientX: 100, clientY: 100, tMs: 100, xNorm: 0.1, yNorm: 0.1 };
  const cur = { clientX: 120, clientY: 100, tMs: 116, xNorm: 0.12, yNorm: 0.1 };

  const ring = [
    { tMs: 100, xNorm: 0.10, yNorm: 0.10, pressure: 0.25, down: true },
    { tMs: 104, xNorm: 0.105, yNorm: 0.108, pressure: 0.30, down: true },
    { tMs: 108, xNorm: 0.11, yNorm: 0.112, pressure: 0.34, down: true }, // apex at (110, 112)
    { tMs: 112, xNorm: 0.115, yNorm: 0.108, pressure: 0.32, down: true },
    { tMs: 116, xNorm: 0.12, yNorm: 0.10, pressure: 0.28, down: true },
  ];

  const bridge = buildNativeBridgeSamples(ring, prev, cur, scale);
  assert.equal(bridge.length, 3);
  const apex = bridge[1];
  assert.ok(Math.abs(apex.clientX - 110) < 0.5, `expected apex x ~ 110, got ${apex.clientX}`);
  assert.ok(Math.abs(apex.clientY - 112) < 0.5, `expected apex y ~ 112, got ${apex.clientY}`);

  // Reject uncalibrated scale (count < 3)
  assert.deepEqual(buildNativeBridgeSamples(ring, prev, cur, { scaleX: 1000, scaleY: 1000, count: 2 }), []);

  // Reject huge endpoint residual (> 40 px)
  assert.deepEqual(
    buildNativeBridgeSamples(ring, prev, { ...cur, clientX: 200 }, scale),
    [],
  );

  // Reject wild outlier ring jump
  const badRing = [
    ...ring.slice(0, 2),
    { tMs: 108, xNorm: 0.50, yNorm: 0.50, pressure: 0.34, down: true },
    ...ring.slice(3),
  ];
  assert.deepEqual(buildNativeBridgeSamples(badRing, prev, cur, scale), []);
});
