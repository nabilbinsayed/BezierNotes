/**
 * Parametric shapes in the frontend (Plan 095).
 *
 * A shape lives in `state.strokes` as a stroke-like object with a `shape`
 * descriptor, so selection, lasso transforms, undo, delete and copy treat it
 * like ink. Its `points` are control points (see `ink.js`, "Parametric
 * shapes"), tagged `sk: kind`, which every affine edit maps exactly. The
 * backend stores it as an `inkwell_core::shape::ShapeObject`; these helpers
 * convert between the two.
 */

export const SHAPE_KINDS = ['line', 'arrow', 'rect', 'ellipse', 'polygon', 'polyline'];

export const LINEAR_SHAPE_KINDS = new Set(['line', 'ruler', 'dashedLine', 'arrow', 'doubleArrow', 'numberLine', 'resistor']);

export const SHAPE_LABELS = {
  rect: 'Rectangle',
  roundedRect: 'Rounded Rectangle',
  ellipse: 'Ellipse',
  triangle: 'Triangle',
  rightTriangle: 'Right Triangle',
  diamond: 'Diamond',
  parallelogram: 'Parallelogram',
  trapezoid: 'Trapezoid',
  pentagon: 'Pentagon',
  hexagon: 'Hexagon',
  star: 'Star',
  line: 'Line',
  ruler: 'Ruler',
  dashedLine: 'Dashed Line',
  arrow: 'Arrow',
  doubleArrow: 'Double Arrow',
  axes: '2D XY Axes',
  numberLine: 'Number Line',
  benzene: 'Benzene Ring',
  resistor: 'Circuit Resistor',
  grid: 'Coordinate Grid',
};

/**
 * Single source of truth for turning a drag box `(x0, y0) -> (x1, y1)` into
 * a parametric shape descriptor consumed by both live preview (`overlays.js`)
 * and committed shapes (`tools/shapes.js`). Every preset maps onto the 6
 * existing backend `ShapeKind` values for full PDF/CRDT/undo compatibility.
 * @param {string} preset
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1
 * @param {number} y1
 * @param {number} [width]
 * @returns {{ shapeKind: string, points: number[][], cornerRadius: number, dash: number[] | null, arrowStart: boolean, arrowEnd: boolean }}
 */
export function buildShapeGeometry(preset, x0, y0, x1, y1, width = 1.6) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const rx = Math.abs(dx) / 2;
  const ry = Math.abs(dy) / 2;

  const regularPolygon = (sides, startAngle = -Math.PI / 2) => {
    const pts = [];
    for (let i = 0; i < sides; i++) {
      const a = startAngle + (i * Math.PI * 2) / sides;
      pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
    }
    return pts;
  };

  switch (preset) {
    case 'rect':
      return {
        shapeKind: 'rect',
        points: [[cx, cy], [cx + rx, cy], [cx, cy + ry]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    case 'roundedRect':
      return {
        shapeKind: 'rect',
        points: [[cx, cy], [cx + rx, cy], [cx, cy + ry]],
        cornerRadius: Math.min(12, Math.max(2, Math.min(Math.abs(dx), Math.abs(dy)) * 0.2)),
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    case 'ellipse':
      return {
        shapeKind: 'ellipse',
        points: [[cx, cy], [cx + rx, cy], [cx, cy + ry]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    case 'triangle':
      return {
        shapeKind: 'polygon',
        points: [[cx, y0], [x1, y1], [x0, y1]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    case 'rightTriangle':
      return {
        shapeKind: 'polygon',
        points: [[x0, y0], [x1, y1], [x0, y1]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    case 'diamond':
      return {
        shapeKind: 'polygon',
        points: [[cx, y0], [x1, cy], [cx, y1], [x0, cy]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    case 'parallelogram': {
      const skew = dx * 0.22;
      return {
        shapeKind: 'polygon',
        points: [[x0 + skew, y0], [x1, y0], [x1 - skew, y1], [x0, y1]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    }
    case 'trapezoid': {
      const inset = dx * 0.18;
      return {
        shapeKind: 'polygon',
        points: [[x0 + inset, y0], [x1 - inset, y0], [x1, y1], [x0, y1]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    }
    case 'pentagon':
      return {
        shapeKind: 'polygon',
        points: regularPolygon(5),
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    case 'hexagon':
      return {
        shapeKind: 'polygon',
        points: regularPolygon(6),
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    case 'star': {
      const pts = [];
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const scale = i % 2 === 0 ? 1 : 0.42;
        pts.push([cx + Math.cos(a) * rx * scale, cy + Math.sin(a) * ry * scale]);
      }
      return {
        shapeKind: 'polygon',
        points: pts,
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
    }
    case 'dashedLine':
      return {
        shapeKind: 'line',
        points: [[x0, y0], [x1, y1]],
        cornerRadius: 0,
        dash: [Math.max(4, width * 3.2), Math.max(3, width * 2.2)],
        arrowStart: false,
        arrowEnd: false,
      };
    case 'arrow':
      return {
        shapeKind: 'arrow',
        points: [[x0, y0], [x1, y1]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: true,
      };
    case 'doubleArrow':
      return {
        shapeKind: 'arrow',
        points: [[x0, y0], [x1, y1]],
        cornerRadius: 0,
        dash: null,
        arrowStart: true,
        arrowEnd: true,
      };
    default:
      return {
        shapeKind: 'line',
        points: [[x0, y0], [x1, y1]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      };
  }
}

/**
 * Multi-primitive builder supporting both single shapes and grouped STEM
 * presets (2D XY Axes, Number Line, Benzene Ring, Circuit Resistor, Coordinate
 * Grid). Every emitted primitive maps onto the 6 existing backend `ShapeKind`
 * values — zero PDF schema changes required.
 * @param {string} preset
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1
 * @param {number} y1
 * @param {number} [width]
 * @returns {Array<{ shapeKind: string, points: number[][], cornerRadius: number, dash: number[] | null, arrowStart: boolean, arrowEnd: boolean }>}
 */
export function buildShapePrimitives(preset, x0, y0, x1, y1, width = 1.6) {
  const lx = Math.min(x0, x1);
  const rx = Math.max(x0, x1);
  const ty = Math.min(y0, y1);
  const by = Math.max(y0, y1);
  const w = rx - lx;
  const h = by - ty;
  const cx = (lx + rx) / 2;
  const cy = (ty + by) / 2;

  if (preset === 'axes') {
    const out = [
      // X-axis left -> right
      { shapeKind: 'arrow', points: [[lx, cy], [rx, cy]], cornerRadius: 0, dash: null, arrowStart: true, arrowEnd: true },
      // Y-axis bottom -> top
      { shapeKind: 'arrow', points: [[cx, by], [cx, ty]], cornerRadius: 0, dash: null, arrowStart: true, arrowEnd: true },
    ];
    const tick = Math.max(3, Math.min(7, Math.min(w, h) * 0.045));
    for (const frac of [0.2, 0.35, 0.65, 0.8]) {
      const tx = lx + w * frac;
      out.push({ shapeKind: 'line', points: [[tx, cy - tick], [tx, cy + tick]], cornerRadius: 0, dash: null, arrowStart: false, arrowEnd: false });
      const tyPos = ty + h * frac;
      out.push({ shapeKind: 'line', points: [[cx - tick, tyPos], [cx + tick, tyPos]], cornerRadius: 0, dash: null, arrowStart: false, arrowEnd: false });
    }
    return out;
  }

  if (preset === 'numberLine') {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const tick = Math.max(4, Math.min(10, len * 0.04));
    const out = [
      { shapeKind: 'arrow', points: [[x0, y0], [x1, y1]], cornerRadius: 0, dash: null, arrowStart: true, arrowEnd: true },
    ];
    for (let i = 1; i <= 7; i++) {
      const t = i / 8;
      const px = x0 + dx * t;
      const py = y0 + dy * t;
      const scale = i === 4 ? 1.45 : 1;
      out.push({
        shapeKind: 'line',
        points: [[px - nx * tick * scale, py - ny * tick * scale], [px + nx * tick * scale, py + ny * tick * scale]],
        cornerRadius: 0,
        dash: null,
        arrowStart: false,
        arrowEnd: false,
      });
    }
    return out;
  }

  if (preset === 'benzene') {
    const rOuterX = w / 2;
    const rOuterY = h / 2;
    const hexPts = [];
    for (let i = 0; i < 6; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / 6;
      hexPts.push([cx + Math.cos(a) * rOuterX, cy + Math.sin(a) * rOuterY]);
    }
    return [
      { shapeKind: 'polygon', points: hexPts, cornerRadius: 0, dash: null, arrowStart: false, arrowEnd: false },
      { shapeKind: 'ellipse', points: [[cx, cy], [cx + rOuterX * 0.56, cy], [cx, cy + rOuterY * 0.56]], cornerRadius: 0, dash: null, arrowStart: false, arrowEnd: false },
    ];
  }

  if (preset === 'resistor') {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const nx = -uy;
    const ny = ux;
    const amp = Math.max(5, Math.min(20, len * 0.12));
    const pts = [
      [x0, y0],
      [x0 + dx * 0.2, y0 + dy * 0.2],
    ];
    const peaks = 6;
    for (let i = 0; i < peaks; i++) {
      const t = 0.2 + ((i + 0.5) / peaks) * 0.6;
      const sign = i % 2 === 0 ? 1 : -1;
      pts.push([x0 + dx * t + nx * amp * sign, y0 + dy * t + ny * amp * sign]);
    }
    pts.push([x0 + dx * 0.8, y0 + dy * 0.8], [x1, y1]);
    return [{ shapeKind: 'polyline', points: pts, cornerRadius: 0, dash: null, arrowStart: false, arrowEnd: false }];
  }

  if (preset === 'grid') {
    const dash = [Math.max(3, width * 2.2), Math.max(2.5, width * 1.8)];
    /** @type {Array<{ shapeKind: string, points: number[][], cornerRadius: number, dash: number[] | null, arrowStart: boolean, arrowEnd: boolean }>} */
    const out = [
      { shapeKind: 'rect', points: [[cx, cy], [cx + w / 2, cy], [cx, cy + h / 2]], cornerRadius: 0, dash: null, arrowStart: false, arrowEnd: false },
    ];
    const cols = 4;
    const rows = 4;
    for (let c = 1; c < cols; c++) {
      const gx = lx + (w * c) / cols;
      out.push({ shapeKind: 'line', points: [[gx, ty], [gx, by]], cornerRadius: 0, dash, arrowStart: false, arrowEnd: false });
    }
    for (let r = 1; r < rows; r++) {
      const gy = ty + (h * r) / rows;
      out.push({ shapeKind: 'line', points: [[lx, gy], [rx, gy]], cornerRadius: 0, dash, arrowStart: false, arrowEnd: false });
    }
    return out;
  }

  return [buildShapeGeometry(preset, x0, y0, x1, y1, width)];
}

export function isShape(s) {
  return !!(s && s.shape && SHAPE_KINDS.includes(s.shape.kind));
}

function newId() {
  return 'shp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

/** A new shape stroke. `points` are `[x, y]` pairs in page space. */
export function makeShapeStroke({
  id = newId(), kind, sheet = 0, layer = 0, zOrder = null, points, rgb = [0.08, 0.09, 0.14], width = 1.6,
  fill = null, opacity = 1, dash = null, cornerRadius = 0, arrowStart = false, arrowEnd = false,
}) {
  const resolvedZ = typeof zOrder === 'number' && Number.isFinite(zOrder) ? zOrder : null;
  const s = {
    id,
    kind: 'pen',
    rgb: [...rgb],
    base_width: width,
    sheet,
    layer: Number(layer) || 0,
    zOrder: resolvedZ,
    z_order: resolvedZ,
    points: points.map(([x, y]) => ({ x, y, p: 1, w: width, sk: kind })),
    deleted: false,
    shape: { kind, fill: fill ? [...fill] : null, opacity, dash: dash ? [...dash] : null, cornerRadius, arrowStart, arrowEnd },
  };
  refreshShapeGeometry(s);
  return s;
}

/** Recompute cached bounds after the points or style changed. */
export function refreshShapeGeometry(s) {
  for (const p of s.points) {
    p.sk = s.shape.kind;
    p.w = s.base_width;
  }
  if (typeof window !== 'undefined' && window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
    s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
  }
  s._cachedPath2D = null;
  return s;
}

/** The backend's `ShapeObject` for a shape stroke. */
export function toBackendShape(s) {
  const d = s.shape;
  const zRaw = s.zOrder ?? s.z_order;
  return {
    id: String(s.id),
    sheet: s.sheet || 0,
    layer: s.layer || 0,
    z_order: typeof zRaw === 'number' && Number.isFinite(zRaw) ? Math.trunc(zRaw) : null,
    kind: d.kind,
    points: (s.points || []).map(p => [p.x, p.y]),
    stroke_rgb: s.rgb || [0.08, 0.09, 0.14],
    stroke_width: s.base_width || 1.6,
    fill_rgb: Array.isArray(d.fill) ? d.fill : null,
    opacity: d.opacity === undefined ? 1 : d.opacity,
    dash: Array.isArray(d.dash) && d.dash.length ? d.dash : null,
    corner_radius: d.cornerRadius || 0,
    arrow_start: !!d.arrowStart,
    arrow_end: !!d.arrowEnd,
  };
}

/** A shape stroke from the backend's `ShapeObject`. */
export function fromBackendShape(o) {
  return makeShapeStroke({
    id: o.id,
    kind: o.kind,
    sheet: o.sheet || 0,
    layer: o.layer || 0,
    zOrder: typeof o.z_order === 'number' ? o.z_order : null,
    points: o.points || [],
    rgb: o.stroke_rgb,
    width: o.stroke_width,
    fill: o.fill_rgb || null,
    opacity: o.opacity === undefined ? 1 : o.opacity,
    dash: o.dash || null,
    cornerRadius: o.corner_radius || 0,
    arrowStart: !!o.arrow_start,
    arrowEnd: !!o.arrow_end,
  });
}

/**
 * Build a parametric shape stroke from recognized geometry (`{ kind, corners, points }`)
 * and control/outline samples (`pts`). Reused by hold-to-snap and Convert to Shape.
 * @param {{ id?: string, sheet?: number, layer?: number, rgb?: number[], width?: number, opacity?: number, pts: any[], recognized: any }} opts
 */
export function recognizedToShapeStroke({ id = undefined, sheet = 0, layer = 0, rgb = [0.08, 0.09, 0.14], width = 1.6, opacity = 1, pts, recognized }) {
  if (!recognized || !Array.isArray(pts) || pts.length < 2) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  let kind, points;
  if (recognized.kind === 'line') {
    kind = 'line';
    points = [[pts[0].x, pts[0].y], [pts[pts.length - 1].x, pts[pts.length - 1].y]];
  } else if (recognized.kind === 'rect' || recognized.kind === 'ellipse') {
    kind = recognized.kind;
    points = [[cx, cy], [maxX, cy], [cx, maxY]];
  } else if (recognized.kind === 'triangle' && Array.isArray(recognized.corners) && recognized.corners.length >= 3) {
    kind = 'polygon';
    points = recognized.corners.slice(0, 3).map(c => [c.x !== undefined ? c.x : c[0], c.y !== undefined ? c.y : c[1]]);
  } else {
    return null;
  }
  return makeShapeStroke({ id, kind, sheet, layer, points, rgb, width, opacity });
}
