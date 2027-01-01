import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SHAPE_LABELS,
  buildShapePrimitives,
  fromBackendShape,
  toBackendShape,
} from '../src/js/core/shapes-model.js';
import {
  IDENTITY_MATRIX,
  parseSvgTransform,
  svgPathToPdfCmds,
  svgRectToPdfCmds,
  hexToRgbUnit,
} from '../src/js/core/svg-to-pdf.js';

test('STEM shape presets emit valid multi-primitive descriptors that round-trip through backend shape codec', () => {
  const stemPresets = ['axes', 'numberLine', 'benzene', 'resistor', 'grid'];
  for (const preset of stemPresets) {
    assert.ok(SHAPE_LABELS[preset], `Preset ${preset} should exist in SHAPE_LABELS`);
    const prims = buildShapePrimitives(preset, 100, 100, 300, 240, 2.0);
    if (preset === 'resistor') {
      assert.equal(prims.length, 1);
      assert.equal(prims[0].shapeKind, 'polyline');
      assert.ok(prims[0].points.length >= 8, 'Resistor zigzag should have >=8 vertices');
    } else {
      assert.ok(Array.isArray(prims) && prims.length >= 2, `Preset ${preset} should emit >=2 primitives`);
    }
    for (let i = 0; i < prims.length; i++) {
      const p = prims[i];
      assert.ok(p.points.length >= 2, `${preset}[${i}] should have >=2 points`);
      const rec = {
        id: `test_${preset}_${i}`,
        sheet: 0,
        kind: 'pen',
        rgb: [0.1, 0.2, 0.3],
        base_width: 2.0,
        points: p.points.map(([x, y]) => ({ x, y, w: 2.0, p: 0.5, t: 0, sk: p.shapeKind })),
        shape: {
          kind: p.shapeKind,
          fill: null,
          opacity: 1,
          dash: p.dash || null,
          cornerRadius: p.cornerRadius || 0,
          arrowStart: !!p.arrowStart,
          arrowEnd: !!p.arrowEnd,
        },
      };
      const backend = toBackendShape(rec);
      assert.ok(backend, `${preset}[${i}] should serialize to backend shape`);
      const back = fromBackendShape(backend);
      assert.ok(back && back.shape, `${preset}[${i}] should deserialize back`);
    }
  }
});

test('svg-to-pdf converts SVG paths (M/L/H/V/C/Q/Z), transforms, and rects into PDF operators', () => {
  const m = parseSvgTransform('translate(10, 20) scale(2, -2)');
  const cmds = svgPathToPdfCmds('M 0 0 L 10 0 Q 10 10 0 10 Z', m);
  assert.ok(cmds.includes('10 20 m'), `Expected transformed moveTo, got: ${cmds}`);
  assert.ok(cmds.includes('30 20 l'), `Expected transformed lineTo, got: ${cmds}`);
  assert.ok(cmds.includes(' c '), `Expected quadratic curve elevated to cubic, got: ${cmds}`);
  assert.ok(cmds.endsWith('h f'), `Expected closed fill, got: ${cmds}`);

  const rectCmds = svgRectToPdfCmds(0, 0, 50, 4, IDENTITY_MATRIX);
  assert.equal(rectCmds, '0 0 m 50 0 l 50 4 l 0 4 l h f');

  const [r, g, b] = hexToRgbUnit('#1d4ed8');
  assert.ok(Math.abs(r - 0x1d / 255) < 1e-4);
  assert.ok(Math.abs(g - 0x4e / 255) < 1e-4);
  assert.ok(Math.abs(b - 0xd8 / 255) < 1e-4);
});
