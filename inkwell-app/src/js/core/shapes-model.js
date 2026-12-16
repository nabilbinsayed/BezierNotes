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
