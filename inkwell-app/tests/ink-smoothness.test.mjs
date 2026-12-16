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
const { buildNativeBridgeSamples, bridgeTimestampMs, resolvePressure } = await import('../src/js/tools/tool-manager.js');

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

test('OneEuro2D keeps circular loops isotropic while crushing 60 Hz digitizer tremor', () => {
  const f = new Ink.OneEuro2D();
  const dt = 1000 / 233;
  const rx = [];
  const ry = [];
  for (let i = 0; i < 160; i++) {
    const t = i * dt;
    const ang = (2 * Math.PI * 6 * t) / 1000;
    const out = f.filter(100 + 18 * Math.cos(ang), 100 + 18 * Math.sin(ang), t);
    if (i >= 40) {
      rx.push(Math.abs(out.x - 100));
      ry.push(Math.abs(out.y - 100));
    }
  }
  const peakX = Math.max(...rx);
  const peakY = Math.max(...ry);
  assert.ok(peakX >= 18 * 0.92 && peakY >= 18 * 0.92, `expected >= 92% loop amplitude, got x=${peakX.toFixed(2)} y=${peakY.toFixed(2)}`);
  assert.ok(Math.abs(peakX - peakY) / Math.max(peakX, peakY) < 0.02, `expected isotropic circle response, got x=${peakX.toFixed(2)} y=${peakY.toFixed(2)}`);

  // 60 Hz tremor damping (> 80% reduction)
  const ft = new Ink.OneEuro2D();
  let maxTrem = 0;
  for (let i = 0; i < 80; i++) {
    const t = i * dt;
    const out = ft.filter(50 + 0.4 * Math.sin((2 * Math.PI * 60 * t) / 1000), 50, t);
    if (i >= 20) maxTrem = Math.max(maxTrem, Math.abs(out.x - 50));
  }
  assert.ok(maxTrem < 0.12, `expected > 70% tremor suppression (< 0.12), got ${maxTrem.toFixed(3)}`);
});

test('polishStrokePoints eliminates wobble without shrinking loops, preserves sharp corners, and refines 60 Hz arcs', () => {
  // 1. Noisy 20 pt radius loop: Taubin fairing must reduce radial jitter without shrinking radius
  const noisyCircle = [];
  const N = 40;
  for (let i = 0; i <= N; i++) {
    const a = (i / N) * Math.PI * 2;
    const jitter = (i % 2 === 0 ? 1 : -1) * 1.1;
    const r = 20 + (i === 0 || i === N ? 0 : jitter);
    noisyCircle.push({
      x: 100 + r * Math.cos(a),
      y: 100 + r * Math.sin(a),
      p: 0.6 + (i % 2 === 0 ? 0.12 : -0.12),
      w: 3.0,
      t: i * 16,
    });
  }
  const radialRms = (arr) => {
    let sum = 0;
    let rSum = 0;
    for (const p of arr) {
      const r = Math.hypot(p.x - 100, p.y - 100);
      rSum += r;
      sum += (r - 20) * (r - 20);
    }
    return { rms: Math.sqrt(sum / arr.length), meanR: rSum / arr.length };
  };
  const before = radialRms(noisyCircle);
  const polishedCircle = Ink.polishStrokePoints(noisyCircle, { smoothing: 0.55, baseWidth: 3.0 });
  const after = radialRms(polishedCircle);
  assert.ok(after.rms < before.rms * 0.45, `expected >= 55% radial wobble reduction: before=${before.rms.toFixed(3)} after=${after.rms.toFixed(3)}`);
  assert.ok(Math.abs(after.meanR - 20) < 0.7, `expected non-shrinking loop radius ~20, got ${after.meanR.toFixed(2)}`);

  // 2. Sharp V corner must stay razor sharp (< 0.4 pt drift at apex)
  const vStroke = [];
  for (let i = 0; i <= 10; i++) vStroke.push({ x: i * 4, y: i * 6, p: 0.6, w: 2.5, t: i * 8 });
  for (let i = 1; i <= 10; i++) vStroke.push({ x: 40 + i * 4, y: 60 - i * 6, p: 0.6, w: 2.5, t: (10 + i) * 8 });
  const polishedV = Ink.polishStrokePoints(vStroke, { smoothing: 0.75, baseWidth: 2.5 });
  const apexDist = Math.min(...polishedV.map(p => Math.hypot(p.x - 40, p.y - 60)));
  assert.ok(apexDist < 0.4, `sharp V apex must stay locked (< 0.4 pt), got ${apexDist.toFixed(3)}`);

  // 3. Sparse 60 Hz 'o' (7 vertices) must subdivide into smooth low-angle chords
  const sparseO = [];
  for (let i = 0; i <= 7; i++) {
    const a = (i / 7) * Math.PI * 2;
    sparseO.push({ x: 50 + 12 * Math.cos(a), y: 50 + 12 * Math.sin(a), p: 0.65, w: 2.8, t: i * 16.7 });
  }
  const smoothO = Ink.polishStrokePoints(sparseO, { smoothing: 0.55, baseWidth: 2.8 });
  assert.ok(smoothO.length >= 16, `expected sparse 60 Hz loop to subdivide to >= 16 pts, got ${smoothO.length}`);
  let maxTurnDeg = 0;
  for (let i = 1; i < smoothO.length - 1; i++) {
    const a = smoothO[i - 1], b = smoothO[i], c = smoothO[i + 1];
    const v0x = b.x - a.x, v0y = b.y - a.y, v1x = c.x - b.x, v1y = c.y - b.y;
    const l0 = Math.hypot(v0x, v0y), l1 = Math.hypot(v1x, v1y);
    if (l0 > 0.2 && l1 > 0.2) {
      const cos = Math.max(-1, Math.min(1, (v0x * v1x + v0y * v1y) / (l0 * l1)));
      maxTurnDeg = Math.max(maxTurnDeg, (Math.acos(cos) * 180) / Math.PI);
    }
  }
  assert.ok(maxTurnDeg < 28, `expected smooth subdivided turns (< 28 deg), got ${maxTurnDeg.toFixed(1)} deg`);

  // 4. Lift-off reversal hook at the tail must be trimmed
  const hooked = [
    { x: 0, y: 0, p: 0.6, w: 2.5, t: 0 },
    { x: 8, y: 0, p: 0.6, w: 2.5, t: 10 },
    { x: 16, y: 0, p: 0.6, w: 2.5, t: 20 },
    { x: 24, y: 0, p: 0.5, w: 2.3, t: 30 },
    { x: 23.0, y: 1.0, p: 0.2, w: 1.4, t: 38 }, // tiny backward lift-off hook
  ];
  const unhooked = Ink.polishStrokePoints(hooked, { smoothing: 0.55, baseWidth: 2.5 });
  const tail = unhooked[unhooked.length - 1];
  assert.ok(Math.abs(tail.x - 24) < 0.2 && Math.abs(tail.y) < 0.2, `expected lift-off hook trimmed to (24, 0), got (${tail.x.toFixed(2)}, ${tail.y.toFixed(2)})`);
});

test('fairStrokeTail smooths trailing window without mutating endpoints or frozen prefix', () => {
  const pts = [];
  for (let i = 0; i < 14; i++) {
    pts.push({ x: i * 4, y: (i % 2 === 0 ? 0.8 : -0.8), p: 0.6, w: 3.0, t: i * 8 });
  }
  const frozenSnapshot = pts.slice(0, 8).map(p => ({ x: p.x, y: p.y }));
  const endSnapshot = { x: pts[13].x, y: pts[13].y };
  Ink.fairStrokeTail(pts, 6, 0.8, 3.0);

  // Prefix [0..7] and endpoint [13] must be completely untouched
  for (let i = 0; i < 8; i++) {
    assert.equal(pts[i].x, frozenSnapshot[i].x);
    assert.equal(pts[i].y, frozenSnapshot[i].y);
  }
  assert.equal(pts[13].x, endSnapshot.x);
  assert.equal(pts[13].y, endSnapshot.y);
  // Trailing interior points [8..12] must be damped closer to y=0
  const maxTailY = Math.max(...pts.slice(9, 13).map(p => Math.abs(p.y)));
  assert.ok(maxTailY < 0.72, `expected live tail damping (< 0.72), got ${maxTailY.toFixed(3)}`);
});

test('subdivideTailChord refines sparse 60 Hz curved chords online while leaving dense strokes and sharp corners untouched', () => {
  // Sparse curved arc (90 deg over 4 points -> chord ~12 pt, bend > 30 deg)
  const sparse = [
    { x: 0, y: 0, p: 0.5, w: 3, t: 0 },
    { x: 10, y: 1, p: 0.6, w: 3, t: 16 },
    { x: 18, y: 7, p: 0.7, w: 3, t: 32 },
    { x: 22, y: 17, p: 0.6, w: 3, t: 48 },
  ];
  const added = Ink.subdivideTailChord(sparse, 3.0);
  assert.ok(added >= 1 && sparse.length === 4 + added, `expected online curve subdivision, added=${added}`);

  // Dense 233 Hz points (1 pt spacing) -> 0 insertions
  const dense = [
    { x: 0, y: 0, p: 0.5, w: 3, t: 0 },
    { x: 1, y: 0.2, p: 0.5, w: 3, t: 4 },
    { x: 2, y: 0.6, p: 0.5, w: 3, t: 8 },
    { x: 3, y: 1.2, p: 0.5, w: 3, t: 12 },
  ];
  assert.equal(Ink.subdivideTailChord(dense, 3.0), 0);

  // Sharp 120 deg V corner -> 0 insertions (no corner rounding)
  const sharpV = [
    { x: 0, y: 0, p: 0.5, w: 3, t: 0 },
    { x: 10, y: 20, p: 0.5, w: 3, t: 16 },
    { x: 20, y: 0, p: 0.5, w: 3, t: 32 },
    { x: 30, y: -20, p: 0.5, w: 3, t: 48 },
  ];
  assert.equal(Ink.subdivideTailChord(sharpV, 3.0), 0);
});

test('polishStrokePoints fairs tight small handwriting loops (r=6pt) without corner-locking them', () => {
  const tightZero = [];
  const N = 10;
  for (let i = 0; i <= N; i++) {
    const a = (i / N) * Math.PI * 2;
    const jitter = (i === 0 || i === N) ? 0 : ((i % 2 === 0 ? 1 : -1) * 0.85);
    const r = 6.5 + jitter;
    tightZero.push({
      x: 50 + r * Math.cos(a),
      y: 50 + r * Math.sin(a),
      p: 0.55,
      w: 2.6,
      t: i * 16.7,
    });
  }
  const rms = (arr) => Math.sqrt(arr.reduce((acc, p) => {
    const d = Math.hypot(p.x - 50, p.y - 50) - 6.5;
    return acc + d * d;
  }, 0) / arr.length);
  const before = rms(tightZero);
  const polished = Ink.polishStrokePoints(tightZero, { smoothing: 0.55, baseWidth: 2.6 });
  const after = rms(polished);
  assert.ok(after < before * 0.55, `tight r=6.5pt loop must not be corner-locked: before=${before.toFixed(3)} after=${after.toFixed(3)}`);
  assert.ok(polished.length >= 24, `tight 60 Hz loop should refine into dense C2 points, got ${polished.length}`);
});

test('bridgeTimestampMs preserves relative dt across foreign epochs and bridged samples keep their own pressure', () => {
  // Foreign epoch (e.g. X11/GTK boot time or deterministic replay clock far from performance.now())
  const t0 = bridgeTimestampMs({ timeStamp: 9_000_000 });
  // Interleaved bridged native evdev sub-sample (already in performance.now() epoch)
  // must NOT clobber _domClockOffsetMs for subsequent foreign-epoch DOM events.
  const bridgedTs = performance.now();
  const tBridged = bridgeTimestampMs({ timeStamp: bridgedTs, _nativeBridgedPressure: true });
  assert.equal(tBridged, bridgedTs, 'bridged sample must keep its exact performance.now() timestamp');
  const t1 = bridgeTimestampMs({ timeStamp: 9_000_016.5 });
  const t2 = bridgeTimestampMs({ timeStamp: 9_000_033.0 });
  assert.ok(Math.abs((t1 - t0) - 16.5) < 0.05, `expected preserved dt=16.5ms after bridged sample, got ${t1 - t0}`);
  assert.ok(Math.abs((t2 - t1) - 16.5) < 0.05, `expected preserved dt=16.5ms, got ${t2 - t1}`);

  // Bridged native evdev sub-samples must retain their own historical pressure
  const pBridged = resolvePressure({ pressure: 0.23, _nativeBridgedPressure: true, pointerType: 'pen' });
  assert.ok(Math.abs(pBridged - 0.23) < 1e-6, `expected bridged pressure 0.23, got ${pBridged}`);
});

test('OneEuro2D guards against non-monotonic timestamps without disabling filtering', () => {
  const f = new Ink.OneEuro2D(2.34, 0.022, 9.3);
  f.filterXY(100, 100, 1000);
  f.filterXY(101, 100, 1004);
  // Out-of-order / backward timestamp must not divide by 1e-4 and snap raw jitter through
  f.filterXY(106, 100, 995);
  assert.ok(f.x < 103.5, `expected OneEuro2D to stay damped on non-monotonic timestamp, got x=${f.x.toFixed(2)}`);
});

test('traceRibbonContour emits round outer joins at sharp 90 deg and hairpin turns without spikes', () => {
  const ops = [];
  const target = {
    moveTo: (x, y) => ops.push(['moveTo', x, y]),
    lineTo: (x, y) => ops.push(['lineTo', x, y]),
    bezierCurveTo: (c1x, c1y, c2x, c2y, x, y) => ops.push(['bezierCurveTo', c1x, c1y, c2x, c2y, x, y]),
    arc: (x, y, r) => ops.push(['arc', x, y, r]),
    closePath: () => ops.push(['closePath']),
  };
  const sharp90 = [
    { x: 0, y: 0, w: 4 },
    { x: 40, y: 0, w: 4 },
    { x: 40, y: 40, w: 4 },
  ];
  Ink.traceRibbonContour(target, sharp90, 4.0, false);
  const bezierCount = ops.filter(o => o[0] === 'bezierCurveTo').length;
  // A 3-point sharp 90 deg corner should produce >= 2 outer arc segments + inner segments
  assert.ok(bezierCount >= 6, `expected round outer join arc segments (>= 6 cubics total), got ${bezierCount}`);
  for (const op of ops) {
    for (let i = 1; i < op.length; i++) {
      assert.ok(Number.isFinite(op[i]), 'all contour coordinates must be finite');
    }
  }
});
