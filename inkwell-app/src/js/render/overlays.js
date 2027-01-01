/* ============================================================================
 * render/overlays.js — Visual Overlays Engine for Inkwell
 * Renders selection bounding boxes, 8-handle grips, laser trails, and shapes.
 * Read-only with respect to document state.
 * ========================================================================== */

import { selectionColor, selectionFill } from './theme-colors.js';
import { buildShapePrimitives, LINEAR_SHAPE_KINDS } from '../core/shapes-model.js';

export function getSelectionBounds(state, viewport, pane = undefined) {
  if (!state || !viewport) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let hasItems = false;

  if (state.selectedStrokes && state.selectedStrokes.length) {
    for (const s of state.selectedStrokes) {
      if (s.deleted) continue;
      const pl = viewport.getPageLayout(s.sheet || 0, pane);
      // O(1) cached AABB (page-local) — the per-point scan below is only a
      // fallback for strokes that somehow never got a bbox computed.
      if (!s.bbox && typeof window !== 'undefined' && window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
        s.bbox = window.Ink.computeStrokeBbox(s.points || s._pts || [], s.base_width);
      }
      if (s.bbox && Number.isFinite(s.bbox[0])) {
        const wx0 = pl.x + s.bbox[0];
        const wy0 = pl.y + s.bbox[1];
        const wx1 = pl.x + s.bbox[2];
        const wy1 = pl.y + s.bbox[3];
        minX = Math.min(minX, wx0);
        minY = Math.min(minY, wy0);
        maxX = Math.max(maxX, wx1);
        maxY = Math.max(maxY, wy1);
        hasItems = true;
        continue;
      }
      const halfW = (s.base_width || 2) / 2;
      for (const pt of s.points) {
        const w = (pt.w !== undefined ? pt.w / 2 : halfW) || halfW;
        const wx = pl.x + pt.x;
        const wy = pl.y + pt.y;
        minX = Math.min(minX, wx - w); minY = Math.min(minY, wy - w);
        maxX = Math.max(maxX, wx + w); maxY = Math.max(maxY, wy + w);
        hasItems = true;
      }
    }
  }

  if (state.selectedImages && state.selectedImages.length) {
    for (const img of state.selectedImages) {
      if (img.deleted) continue;
      const pl = viewport.getPageLayout(img.sheet || 0, pane);
      const wx0 = pl.x + img.x;
      const wy0 = pl.y + img.y;
      const wx1 = wx0 + img.width;
      const wy1 = wy0 + img.height;
      minX = Math.min(minX, wx0); minY = Math.min(minY, wy0);
      maxX = Math.max(maxX, wx1); maxY = Math.max(maxY, wy1);
      hasItems = true;
    }
  }

  if (state.selectedTextObjects && state.selectedTextObjects.length) {
    for (const t of state.selectedTextObjects) {
      if (t.deleted) continue;
      const pl = viewport.getPageLayout(t.sheet || 0, pane);
      const wx0 = pl.x + t.x;
      const wy0 = pl.y + t.y;
      const wx1 = wx0 + (t.width || 120);
      const wy1 = wy0 + (t.height || 32);
      minX = Math.min(minX, wx0); minY = Math.min(minY, wy0);
      maxX = Math.max(maxX, wx1); maxY = Math.max(maxY, wy1);
      hasItems = true;
    }
  }

  if (!hasItems) return null;
  if (minX >= maxX) { minX -= 4; maxX += 4; }
  if (minY >= maxY) { minY -= 4; maxY += 4; }
  return { x0: minX, y0: minY, x1: maxX, y1: maxY, width: maxX - minX, height: maxY - minY };
}

const VERTEX_SHAPE_KINDS = ['line', 'arrow', 'polygon', 'polyline'];

export function editableShapeVertices(state, viewport, pane = 'left') {
  if (!state || !viewport) return [];
  const hasOthers = (state.selectedImages && state.selectedImages.some(i => !i.deleted)) ||
                    (state.selectedTextObjects && state.selectedTextObjects.some(t => !t.deleted));
  const active = (state.selectedStrokes || []).filter(s => s && !s.deleted);
  if (hasOthers || active.length !== 1) return [];
  const s = active[0];
  if (!s.shape || !VERTEX_SHAPE_KINDS.includes(s.shape.kind) || !Array.isArray(s.points)) return [];
  const pl = viewport.getPageLayout(s.sheet || 0, pane);
  if (!pl) return [];
  return s.points.map((pt, vertexIndex) => {
    const [x, y] = viewport.worldToScreen(pl.x + pt.x, pl.y + pt.y, pane);
    return { vertexIndex, x, y };
  });
}

const ROTATE_CURSORS = (() => {
  const make = (deg) => {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='21' height='21' viewBox='0 0 21 21'><g transform='rotate(${deg} 10.5 10.5)' fill='none' stroke-linecap='round' stroke-linejoin='round'><path d='M6.5 14A6.5 6.5 0 0 1 14 6.5' stroke='%23ffffff' stroke-width='3.5'/><path d='M6.5 14A6.5 6.5 0 0 1 14 6.5' stroke='%23111827' stroke-width='1.7'/><path d='M4.7 11.7L6.5 14.7L9.2 12.7M11.7 4.7L14.7 6.5L12.7 9.2' stroke='%23ffffff' stroke-width='2.8'/><path d='M4.7 11.7L6.5 14.7L9.2 12.7M11.7 4.7L14.7 6.5L12.7 9.2' stroke='%23111827' stroke-width='1.4'/></g></svg>`;
    return `url("data:image/svg+xml,${svg}") 10 10, grab`;
  };
  return {
    nw: make(0),
    ne: make(90),
    se: make(180),
    sw: make(270),
    top: make(45),
  };
})();

const CORNER_ROTATE_OFFSET = 15;

/**
 * Draw subtle curved rotation-arc grips just outside all four corners of a
 * selection box so rotation is always reachable from any corner (Figma-style),
 * even if the top edge sits near the viewport boundary or action popover.
 */
export function drawCornerRotateHandles(ctx, minX, minY, maxX, maxY, strokeStyle) {
  const corners = [
    { cx: minX, cy: minY, start: -Math.PI * 0.92, end: -Math.PI * 0.58 }, // nw
    { cx: maxX, cy: minY, start: -Math.PI * 0.42, end: -Math.PI * 0.08 }, // ne
    { cx: maxX, cy: maxY, start:  Math.PI * 0.08, end:  Math.PI * 0.42 }, // se
    { cx: minX, cy: maxY, start:  Math.PI * 0.58, end:  Math.PI * 0.92 }, // sw
  ];
  const r = 13;
  ctx.save();
  ctx.setLineDash([]);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const c of corners) {
    // Subtle dark/light halo so the arc reads crisply on both dark and light paper
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = 3.4;
    ctx.beginPath();
    ctx.arc(c.cx, c.cy, r, c.start, c.end);
    ctx.stroke();

    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(c.cx, c.cy, r, c.start, c.end);
    ctx.stroke();

    // Small tangent arrowheads at both ends of the arc
    const drawTip = (ang, dir) => {
      const tx = c.cx + Math.cos(ang) * r;
      const ty = c.cy + Math.sin(ang) * r;
      const tan = ang + dir * (Math.PI / 2);
      const wing = 3.3;
      ctx.beginPath();
      ctx.moveTo(tx + Math.cos(tan - 2.45) * wing, ty + Math.sin(tan - 2.45) * wing);
      ctx.lineTo(tx, ty);
      ctx.lineTo(tx + Math.cos(tan + 2.45) * wing, ty + Math.sin(tan + 2.45) * wing);
      ctx.stroke();
    };
    drawTip(c.start, -1);
    drawTip(c.end, 1);
  }
  ctx.restore();
}

export function getSelectionHandleAt(screenX, screenY, state, viewport, pane = 'left') {
  const vertices = editableShapeVertices(state, viewport, pane);
  for (const v of vertices) {
    if (Math.hypot(screenX - v.x, screenY - v.y) <= 12) {
      return { name: 'vertex', vertexIndex: v.vertexIndex, x: v.x, y: v.y, cursor: 'crosshair' };
    }
  }

  const bounds = getSelectionBounds(state, viewport, pane);
  if (!bounds) return null;
  const pad = 6;
  const [sx0, sy0] = viewport.worldToScreen(bounds.x0 - pad, bounds.y0 - pad, pane);
  const [sx1, sy1] = viewport.worldToScreen(bounds.x1 + pad, bounds.y1 + pad, pane);
  const minX = Math.min(sx0, sx1);
  const maxX = Math.max(sx0, sx1);
  const minY = Math.min(sy0, sy1);
  const maxY = Math.max(sy0, sy1);
  const midSx = (minX + maxX) / 2;
  const midSy = (minY + maxY) / 2;

  const handles = [
    { name: 'nw', x: minX, y: minY, cursor: 'nwse-resize' },
    { name: 'n',  x: midSx, y: minY, cursor: 'ns-resize' },
    { name: 'ne', x: maxX, y: minY, cursor: 'nesw-resize' },
    { name: 'e',  x: maxX, y: midSy, cursor: 'ew-resize' },
    { name: 'se', x: maxX, y: maxY, cursor: 'nwse-resize' },
    { name: 's',  x: midSx, y: maxY, cursor: 'ns-resize' },
    { name: 'sw', x: minX, y: maxY, cursor: 'nesw-resize' },
    { name: 'w',  x: minX, y: midSy, cursor: 'ew-resize' },
  ];

  // 1. Corner & edge resize handles (tested before outer corner rotate zones
  //    so grabbing a corner dot always resizes cleanly without fighting rotate)
  for (const h of handles) {
    if (Math.hypot(screenX - h.x, screenY - h.y) <= 10) {
      return h;
    }
  }

  // 2. Four outer corner rotation zones (Figma/Illustrator-style)
  const cornerRotates = [
    { corner: 'nw', cx: minX, cy: minY, sx: -1, sy: -1 },
    { corner: 'ne', cx: maxX, cy: minY, sx:  1, sy: -1 },
    { corner: 'se', cx: maxX, cy: maxY, sx:  1, sy:  1 },
    { corner: 'sw', cx: minX, cy: maxY, sx: -1, sy:  1 },
  ];
  for (const cr of cornerRotates) {
    const rx = cr.cx + cr.sx * CORNER_ROTATE_OFFSET;
    const ry = cr.cy + cr.sy * CORNER_ROTATE_OFFSET;
    const distFromCenter = Math.hypot(screenX - rx, screenY - ry);
    const dx = screenX - cr.cx;
    const dy = screenY - cr.cy;
    const distFromCorner = Math.hypot(dx, dy);
    const inOutwardQuadrant = (dx * cr.sx >= -2) && (dy * cr.sy >= -2);
    if (distFromCenter <= 13 || (inOutwardQuadrant && distFromCorner > 10 && distFromCorner <= 26)) {
      return { name: 'rotate', corner: cr.corner, x: rx, y: ry, cursor: ROTATE_CURSORS[cr.corner] };
    }
  }

  // 3. Top-center rotation handle
  const rotStalkLen = 26;
  const rotHandleY = minY - rotStalkLen;
  if (Math.hypot(screenX - midSx, screenY - rotHandleY) <= 14) {
    return { name: 'rotate', corner: 'top', x: midSx, y: rotHandleY, cursor: 'grab' };
  }

  // 4. Move area: full interior plus boundary padding
  if (screenX >= minX - 4 && screenX <= maxX + 4 && screenY >= minY - 4 && screenY <= maxY + 4) {
    return { name: 'move', cursor: 'move' };
  }
  return null;
}

export function drawSelectionOverlay(ctx, state, viewport, dpr, pane = 'left', clipPaneFn = null) {
  if (!ctx || !state || !viewport) return;
  if (state.activeTool !== 'lasso') return;

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);

  // 1. Freeform lasso drawing in progress
  if (state.lassoPath && state.lassoPath.length > 1) {
    ctx.strokeStyle = 'rgba(99, 102, 241, 0.9)';
    ctx.fillStyle = 'rgba(99, 102, 241, 0.12)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);

    ctx.beginPath();
    const [startSx, startSy] = viewport.worldToScreen(state.lassoPath[0][0], state.lassoPath[0][1], pane);
    ctx.moveTo(startSx, startSy);
    for (let i = 1; i < state.lassoPath.length; i++) {
      const [sx, sy] = viewport.worldToScreen(state.lassoPath[i][0], state.lassoPath[i][1], pane);
      ctx.lineTo(sx, sy);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // 2. Selection bounding box with 8 transform handles + rotation handle
  const bounds = getSelectionBounds(state, viewport, pane);
  if (bounds) {
    const pad = 6;
    const [sx0, sy0] = viewport.worldToScreen(bounds.x0 - pad, bounds.y0 - pad, pane);
    const [sx1, sy1] = viewport.worldToScreen(bounds.x1 + pad, bounds.y1 + pad, pane);
    const minX = Math.min(sx0, sx1);
    const maxX = Math.max(sx0, sx1);
    const minY = Math.min(sy0, sy1);
    const maxY = Math.max(sy0, sy1);
    const midSx = (minX + maxX) / 2;
    const midSy = (minY + maxY) / 2;

    // Bounding rectangle
    ctx.strokeStyle = selectionColor();
    ctx.fillStyle = selectionFill();
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.rect(minX, minY, maxX - minX, maxY - minY);
    ctx.fill();
    ctx.stroke();

    // Rotation stalk and handle
    const rotStalkLen = 26;
    const rotHandleY = minY - rotStalkLen;

    ctx.save();
    ctx.strokeStyle = selectionColor();
    ctx.lineWidth = 1.5;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(midSx, minY);
    ctx.lineTo(midSx, rotHandleY);
    ctx.stroke();

    ctx.fillStyle = selectionColor();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(midSx, rotHandleY, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // If currently rotating, display real-time angle badge
    if (state.transformMode === 'rotate' && state.transformCurrentAngle !== null && state.transformCurrentAngle !== undefined) {
      let deg = Math.round(state.transformCurrentAngle * 180 / Math.PI) % 360;
      if (deg < 0) deg += 360;
      ctx.font = 'bold 11px Inter, -apple-system, system-ui, sans-serif';
      const label = `${deg}°`;
      const txtW = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(midSx - txtW / 2 - 6, rotHandleY - 24, txtW + 12, 18, 4);
      } else {
        ctx.rect(midSx - txtW / 2 - 6, rotHandleY - 24, txtW + 12, 18);
      }
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, midSx, rotHandleY - 15);
    }
    ctx.restore();

    // 4-corner rotation arc grips + top-center rotation handle
    drawCornerRotateHandles(ctx, minX, minY, maxX, maxY, selectionColor());

    // 8 transform handles
    const handlePts = [
      [minX, minY], [midSx, minY], [maxX, minY],
      [maxX, midSy], [maxX, maxY], [midSx, maxY],
      [minX, maxY], [minX, midSy]
    ];

    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = selectionColor();
    ctx.lineWidth = 2;
    ctx.setLineDash([]);

    for (const [hx, hy] of handlePts) {
      ctx.beginPath();
      ctx.arc(hx, hy, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Per-vertex / endpoint handles for a single selected line/arrow/polygon/polyline (Plan 095)
    const vertices = editableShapeVertices(state, viewport, pane);
    if (vertices.length) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#059669';
      ctx.lineWidth = 2;
      for (const v of vertices) {
        ctx.beginPath();
        ctx.arc(v.x, v.y, 6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  ctx.restore();
}

export function drawShapeOverlay(ctx, state, viewport, dpr, pane = 'left', clipPaneFn) {
  if (!ctx || !state || !state.shapeStart || !state.shapeEnd || !viewport) return;
  const [sx0, sy0] = viewport.worldToScreen(state.shapeStart[0], state.shapeStart[1], pane);
  const [sx1, sy1] = viewport.worldToScreen(state.shapeEnd[0], state.shapeEnd[1], pane);
  const z = (pane === 'right' && viewport.splitMode) ? (viewport.rightZoom || viewport.zoom) : viewport.zoom;

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);

  const color = state.color ? `rgb(${state.color.map(v => Math.round(v * 255)).join(',')})` : '#141724';
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = (state.baseWidth || 1.6) * z;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash([]);
  ctx.beginPath();

  const kind = state.shapeKind || 'rect';
  const strokeW = (state.baseWidth || 1.6) * z;
  const primitives = buildShapePrimitives(kind, sx0, sy0, sx1, sy1, strokeW);

  const drawArrowHead = (tipX, tipY, fromX, fromY) => {
    const angle = Math.atan2(tipY - fromY, tipX - fromX);
    const arrowLen = Math.max(10, strokeW * 4.5);
    const wingAngle = 28 * Math.PI / 180;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX - arrowLen * Math.cos(angle - wingAngle), tipY - arrowLen * Math.sin(angle - wingAngle));
    ctx.lineTo(tipX - arrowLen * Math.cos(angle + wingAngle), tipY - arrowLen * Math.sin(angle + wingAngle));
    ctx.closePath();
    ctx.fill();
  };

  for (const geom of primitives) {
    ctx.setLineDash(geom.dash ? geom.dash : []);
    ctx.beginPath();
    if (geom.shapeKind === 'rect') {
      const [c, p1, p2] = geom.points;
      const rw = Math.abs(p1[0] - c[0]) * 2;
      const rh = Math.abs(p2[1] - c[1]) * 2;
      const lx = c[0] - rw / 2;
      const ly = c[1] - rh / 2;
      if (geom.cornerRadius > 0 && ctx.roundRect) {
        ctx.roundRect(lx, ly, rw, rh, geom.cornerRadius);
      } else {
        ctx.rect(lx, ly, rw, rh);
      }
      ctx.stroke();
    } else if (geom.shapeKind === 'ellipse') {
      const [c, p1, p2] = geom.points;
      ctx.ellipse(c[0], c[1], Math.abs(p1[0] - c[0]), Math.abs(p2[1] - c[1]), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (geom.shapeKind === 'polygon' || geom.shapeKind === 'polyline') {
      const pts = geom.points;
      if (pts.length >= 2) {
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        if (geom.shapeKind === 'polygon') ctx.closePath();
        ctx.stroke();
      }
    } else {
      const a = geom.points[0] || [sx0, sy0];
      const b = geom.points[1] || [sx1, sy1];
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
      if (geom.arrowEnd) drawArrowHead(b[0], b[1], a[0], a[1]);
      if (geom.arrowStart) drawArrowHead(a[0], a[1], b[0], b[1]);
    }
  }

  // Draw crisp angle and length pill HUD for straightedge/ruler/arrow/line
  if (LINEAR_SHAPE_KINDS.has(kind)) {
    const wdx = state.shapeEnd[0] - state.shapeStart[0];
    const wdy = state.shapeEnd[1] - state.shapeStart[1];
    const lengthPt = Math.hypot(wdx, wdy);
    let angleDeg = (Math.atan2(wdy, wdx) * 180 / Math.PI);
    if (angleDeg < 0) angleDeg += 360;

    const midX = (sx0 + sx1) / 2;
    const midY = (sy0 + sy1) / 2;
    const pillText = `${angleDeg.toFixed(1)}° • ${Math.round(lengthPt)}pt`;

    ctx.font = '600 11px Inter, system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const metrics = ctx.measureText(pillText);
    const pw = metrics.width + 16;
    const ph = 22;
    const px = midX - pw / 2;
    const py = midY - ph / 2 - 16;

    ctx.save();
    ctx.fillStyle = 'rgba(20, 23, 36, 0.88)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(px, py, pw, ph, 11) : ctx.rect(px, py, pw, ph);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.fillText(pillText, midX, py + ph / 2);
    ctx.restore();
  }

  ctx.restore();
}

export function drawLaserPointer(ctx, state, viewport, dpr, pane = 'left') {
  if (!ctx || !state || !state.laserPoints || !state.laserPoints.length || !viewport) return;
  const now = Date.now();
  const maxAge = 1200; // ms

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);

  if (viewport.splitMode && typeof viewport.getPaneBounds === 'function') {
    const b = viewport.getPaneBounds(pane);
    ctx.beginPath();
    ctx.rect(b.x, b.y, b.width, b.height);
    ctx.clip();
  }

  for (let i = 0; i < state.laserPoints.length; i++) {
    const pt = state.laserPoints[i];
    const age = now - pt.time;
    if (age > maxAge) continue;
    const life = 1 - (age / maxAge);

    const [sx, sy] = viewport.worldToScreen(pt.x, pt.y, pane);
    const radius = Math.max(2, (pt.radius || 6) * life);

    ctx.beginPath();
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(239, 68, 68, ${life * 0.85})`;
    ctx.shadowColor = '#ef4444';
    ctx.shadowBlur = 12 * life;
    ctx.fill();
  }

  ctx.restore();
}

export function drawPersistentTextSelectionHighlights(ctx, state, viewport, dpr, panes, clipPaneFn) {
  if (!ctx || !state || !state.textSelection || !state.textSelection.rects || !state.textSelection.rects.length || !viewport) return;
  const sel = state.textSelection;
  const paneList = panes || ['left'];

  for (const pane of paneList) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);
    if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);
    for (const r of sel.rects) {
      const sheetIdx = r.sheet !== undefined ? r.sheet : sel.sheet;
      const pl = viewport.getPageLayout(sheetIdx, pane);
      if (!pl) continue;
      const [sx0, sy0] = viewport.worldToScreen(pl.x + r.rect[0], pl.y + r.rect[1], pane);
      const [sx1, sy1] = viewport.worldToScreen(pl.x + r.rect[2], pl.y + r.rect[3], pane);
      const w = sx1 - sx0;
      const h = sy1 - sy0;

      ctx.fillStyle = selectionFill(0.28);
      ctx.strokeStyle = selectionFill(0.7);
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(sx0, sy0, w, h, 2);
      } else {
        ctx.rect(sx0, sy0, w, h);
      }
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }
}

export function drawSearchHighlights(ctx, state, viewport, dpr, panes, clipPaneFn) {
  if (!ctx || !state || !state.searchQuery || !state.searchResults || !state.searchResults.length || !viewport) return;
  const activeMatch = state.searchResults[state.activeSearchMatch];
  const paneList = panes || ['left'];

  for (const pane of paneList) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);
    if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);

    for (let i = 0; i < state.searchResults.length; i++) {
      const res = state.searchResults[i];
      const pl = viewport.getPageLayout(res.pageIndex || 0, pane);
      if (!pl) continue;
      const [sx0, sy0] = viewport.worldToScreen(pl.x + res.rect[0], pl.y + res.rect[1], pane);
      const [sx1, sy1] = viewport.worldToScreen(pl.x + res.rect[2], pl.y + res.rect[3], pane);

      const isCurrent = (res === activeMatch) || (activeMatch && activeMatch.matchId != null && res.matchId === activeMatch.matchId);
      ctx.fillStyle = isCurrent ? 'rgba(234, 179, 8, 0.65)' : 'rgba(250, 204, 21, 0.35)';
      ctx.strokeStyle = isCurrent ? '#ca8a04' : 'rgba(202, 138, 4, 0.5)';
      ctx.lineWidth = 1;

      ctx.fillRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
      ctx.strokeRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
    }
    ctx.restore();
  }
}


/**
 * After a merge (Plan 092), briefly highlight the ink that came from the
 * other copy so the user can see what arrived.
 */
export function drawMergeHighlights(ctx, state, viewport, dpr, panes, clipPaneFn) {
  const hl = state && state.mergeHighlight;
  if (!ctx || !hl || !viewport || Date.now() > hl.until) return;
  const paneList = panes || ['left'];
  for (const pane of paneList) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);
    if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);
    ctx.fillStyle = 'rgba(20, 184, 166, 0.18)';
    ctx.strokeStyle = 'rgba(13, 148, 136, 0.75)';
    ctx.lineWidth = 1.5;
    for (const s of state.strokes || []) {
      if (s.deleted || !hl.ids.has(String(s.id)) || !s.points || !s.points.length) continue;
      const pl = viewport.getPageLayout(s.sheet || 0, pane);
      if (!pl) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of s.points) {
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
        x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
      const pad = (s.base_width || 2) + 4;
      const [sx0, sy0] = viewport.worldToScreen(pl.x + x0 - pad, pl.y + y0 - pad, pane);
      const [sx1, sy1] = viewport.worldToScreen(pl.x + x1 + pad, pl.y + y1 + pad, pane);
      ctx.fillRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
      ctx.strokeRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
    }
    ctx.restore();
  }
}

export function drawHoveredLinkOverlay(ctx, state, viewport, dpr, pane = 'left', clipPaneFn = null) {
  const link = state && state.hoveredLink;
  if (!ctx || !link || !viewport || !link.rect) return;
  const pl = viewport.getPageLayout(link.sheet || 0, pane);
  if (!pl) return;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);
  const [sx0, sy0] = viewport.worldToScreen(pl.x + link.rect[0], pl.y + link.rect[1], pane);
  const [sx1, sy1] = viewport.worldToScreen(pl.x + link.rect[2], pl.y + link.rect[3], pane);
  ctx.fillStyle = selectionFill(0.1);
  ctx.strokeStyle = selectionFill(0.65);
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(sx0, sy0, sx1 - sx0, sy1 - sy0, 3);
  } else {
    ctx.rect(sx0, sy0, sx1 - sx0, sy1 - sy0);
  }
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * Render UI-only Active Recall Study Tape strips (never written into the PDF).
 * Covered strips show a crisp matte-gold cardstock mask; peeked/revealed strips
 * fade to a faint dashed frame so the underlying content is crystal clear.
 */
export function drawStudyTapes(ctx, state, viewport, dpr, panes, clipPaneFn) {
  const list = Array.isArray(state && state.studyTapes) ? state.studyTapes : [];
  const draft = state && state.studyTapeDraft;
  if (!ctx || !viewport || (!list.length && !draft)) return;
  const paneList = panes || ['left'];
  for (const pane of paneList) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);
    if (typeof clipPaneFn === 'function') clipPaneFn(ctx, pane);

    const drawRect = (sheet, x, y, w, h, revealed, isDraft) => {
      const pl = viewport.getPageLayout(sheet || 0, pane);
      if (!pl) return;
      const [sx0, sy0] = viewport.worldToScreen(pl.x + x, pl.y + y, pane);
      const [sx1, sy1] = viewport.worldToScreen(pl.x + x + w, pl.y + y + h, pane);
      const rw = sx1 - sx0;
      const rh = sy1 - sy0;
      if (rw < 2 || rh < 2) return;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') ctx.roundRect(sx0, sy0, rw, rh, 4);
      else ctx.rect(sx0, sy0, rw, rh);
      if (isDraft) {
        ctx.fillStyle = 'rgba(217, 178, 83, 0.35)';
        ctx.strokeStyle = 'rgba(158, 115, 24, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (revealed) {
        ctx.fillStyle = 'rgba(217, 178, 83, 0.08)';
        ctx.strokeStyle = 'rgba(158, 115, 24, 0.55)';
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.fillStyle = '#e5cf94';
        ctx.strokeStyle = '#a47d24';
        ctx.lineWidth = 1.25;
        ctx.fill();
        ctx.stroke();
        // Subtle diagonal hatch texture so tape looks unmistakable from real PDF boxes
        ctx.save();
        ctx.clip();
        ctx.strokeStyle = 'rgba(115, 80, 11, 0.14)';
        ctx.lineWidth = 1;
        const step = 10;
        for (let d = -rh; d < rw + rh; d += step) {
          ctx.beginPath();
          ctx.moveTo(sx0 + d, sy0);
          ctx.lineTo(sx0 + d - rh, sy1);
          ctx.stroke();
        }
        ctx.restore();
      }
    };

    for (const t of list) {
      drawRect(t.sheet, t.x, t.y, t.w, t.h, Boolean(t.revealed), false);
    }
    if (draft) {
      drawRect(
        draft.sheet,
        Math.min(draft.x0, draft.x1),
        Math.min(draft.y0, draft.y1),
        Math.abs(draft.x1 - draft.x0),
        Math.abs(draft.y1 - draft.y0),
        false,
        true,
      );
    }
    ctx.restore();
  }
}
