/* ============================================================================
 * tools/eraser.js — Precision Stroke Eraser Adapter for Inkwell
 * Supports Whole-Stroke erase (default) and Partial split erase, which
 * partitions a stroke into surviving true-vector ribbon fragments around the
 * eraser disc (never a raster mask).
 * ========================================================================== */

import { state, warnDurability } from '../core/state.js';
import * as documentOps from '../core/document.js';
import * as ipc from '../core/ipc.js';
import * as compositor from '../render/compositor.js';

let erasedInGesture = new Set();
let erasedStrokesInGesture = new Set();
// Snapshot of every live stroke at gesture start. Used to consolidate a whole
// erase gesture (including repeated fragment splits) into ONE undo entry.
let _gestureSnapshot = null;
/** @type {[number, number] | null} */
let _lastEraseWorld = null;

// ---- Uniform 2D spatial hash grid for O(1) eraser hit-testing ------------
const GRID_CELL = 64;
const GRID_INV = 1 / GRID_CELL;
const GRID_MIN_STROKES = 48; // below this count, linear AABB is already sub-microsecond
let _gridSheet = -1;
let _gridEditSeq = -1;
let _gridStrokeCount = -1;
let _gridSourceRef = null;
/** @type {Map<number, any[]> | null} */
let _gridCells = null;
let _queryStamp = 0;

function cellKey(cx, cy) {
  return ((cx + 32768) & 0xffff) | (((cy + 32768) & 0xffff) << 16);
}

function insertStrokeIntoGrid(grid, s) {
  if (!s || s.deleted) return;
  let b = s.bbox;
  if (!b && window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
    b = s.bbox = window.Ink.computeStrokeBbox(s.points || s._pts || [], s.base_width);
  }
  if (!b || !Number.isFinite(b[0])) return;
  const cx0 = Math.floor(b[0] * GRID_INV);
  const cy0 = Math.floor(b[1] * GRID_INV);
  const cx1 = Math.floor(b[2] * GRID_INV);
  const cy1 = Math.floor(b[3] * GRID_INV);
  // Guard against absurdly huge bounding boxes flooding the grid
  if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 4096) return;
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      const k = cellKey(cx, cy);
      let bucket = grid.get(k);
      if (!bucket) {
        bucket = [];
        grid.set(k, bucket);
      }
      bucket.push(s);
    }
  }
}

function getGridForSheet(sheet, sheetStrokes) {
  if (!sheetStrokes || sheetStrokes.length < GRID_MIN_STROKES) return null;
  if (_gridCells && _gridSheet === sheet && _gridEditSeq === state.editSeq &&
      _gridStrokeCount === sheetStrokes.length && _gridSourceRef === sheetStrokes) {
    return _gridCells;
  }
  const grid = new Map();
  for (let i = 0; i < sheetStrokes.length; i++) {
    insertStrokeIntoGrid(grid, sheetStrokes[i]);
  }
  _gridCells = grid;
  _gridSheet = sheet;
  _gridEditSeq = state.editSeq;
  _gridStrokeCount = sheetStrokes.length;
  _gridSourceRef = sheetStrokes;
  return grid;
}

function invalidateEraserGrid() {
  _gridCells = null;
  _gridSheet = -1;
}

function drawEraserReticle(ptWorld, pane, viewport) {
  if (!viewport || !ptWorld) return;
  const { wctx } = compositor.getContexts();
  if (!wctx) return;
  const z = (pane === 'right' && viewport.splitMode) ? viewport.rightZoom : viewport.zoom;
  const partial = state.eraserMode === 'partial';
  const rScreen = partial
    ? Math.max(4, Math.min(64, state.eraserRadius || 14))
    : Math.max(8, 14);
  const [sx, sy] = viewport.worldToScreen(ptWorld[0], ptWorld[1], pane);
  compositor.clearWet();
  wctx.save();
  compositor.clipToPane(wctx, pane);
  wctx.beginPath();
  wctx.arc(sx, sy, rScreen, 0, Math.PI * 2);
  wctx.fillStyle = partial ? 'rgba(201, 154, 50, 0.14)' : 'rgba(220, 68, 55, 0.14)';
  wctx.fill();
  wctx.lineWidth = 1.5;
  wctx.strokeStyle = partial ? 'rgba(201, 154, 50, 0.85)' : 'rgba(220, 68, 55, 0.85)';
  if (!partial) wctx.setLineDash([3, 3]);
  wctx.stroke();
  wctx.restore();
  void z;
}

export function onEraserDown(e, ptWorld, pane, viewport) {
  state.isErasing = true;
  erasedInGesture.clear();
  erasedStrokesInGesture.clear();
  _lastEraseWorld = ptWorld ? [ptWorld[0], ptWorld[1]] : null;
  _gestureSnapshot = new Map();
  for (const s of (state.strokes || [])) {
    if (!s.deleted) _gestureSnapshot.set(String(s.id), s);
  }
  eraseStrokesAt(ptWorld, pane, viewport);
  drawEraserReticle(ptWorld, pane, viewport);
}

export function onEraserMove(e, ptWorld, pane, viewport) {
  if (!state.isErasing || !ptWorld) return;
  // Sweep along the drag segment so fast swipes never skip over thin strokes.
  if (_lastEraseWorld && viewport) {
    const z = (pane === 'right' && viewport.splitMode) ? viewport.rightZoom : viewport.zoom;
    const stepWorld = Math.max(2, ((state.eraserRadius || 14) * 0.45) / Math.max(0.25, z || 1));
    const dx = ptWorld[0] - _lastEraseWorld[0];
    const dy = ptWorld[1] - _lastEraseWorld[1];
    const dist = Math.hypot(dx, dy);
    if (dist > stepWorld) {
      const steps = Math.min(32, Math.ceil(dist / stepWorld));
      for (let i = 1; i < steps; i++) {
        const t = i / steps;
        eraseStrokesAt([_lastEraseWorld[0] + dx * t, _lastEraseWorld[1] + dy * t], pane, viewport);
      }
    }
  }
  eraseStrokesAt(ptWorld, pane, viewport);
  _lastEraseWorld = [ptWorld[0], ptWorld[1]];
  drawEraserReticle(ptWorld, pane, viewport);
}

export function onEraserUp() {
  state.isErasing = false;
  _lastEraseWorld = null;
  compositor.clearWet();
  commitErasedStrokes();
}

/**
 * Consolidate everything the gesture changed into a single undoable
 * transaction plus matching WAL journal calls.
 */
function commitErasedStrokes() {
  const snapshot = _gestureSnapshot;
  _gestureSnapshot = null;
  erasedInGesture.clear();
  erasedStrokesInGesture.clear();
  if (!snapshot) return;

  const removed = [];
  for (const [id, s] of snapshot) {
    if (s.deleted) removed.push(s);
  }

  // Surviving fragments are strokes created during the gesture.
  const added = [];
  for (const s of (state.strokes || [])) {
    const id = String(s.id);
    if (!s.deleted && !snapshot.has(id)) added.push(s);
  }
  if (!removed.length && !added.length) return;

  // Intermediate fragments (created and then erased again inside the same
  // gesture) are not part of the transaction: drop them entirely.
  state.strokes = state.strokes.filter(s => {
    if (snapshot.has(String(s.id))) return true;
    return !s.deleted;
  });

  // Restore the pre-gesture state so the document transaction records the true
  // "before" and "after" geometry.
  for (const s of removed) s.deleted = false;

  documentOps.replaceStrokesWithFragments(removed, added, { recordHistory: true });

  for (const s of removed) {
    ipc.deleteStroke(s.id).catch(err => {
      console.warn('[inkwell/eraser] deleteStroke error:', err);
      warnDurability('Erase may not persist: ' + err);
    });
  }
  for (const f of added) {
    ipc.commitStroke(
      f.sheet,
      f.kind || 'pen',
      f.rgb,
      f.base_width || 1.6,
      f.points,
      f.id,
      f.gamma != null ? f.gamma : 1.0,
      f.layer ?? 0,
      f.zOrder ?? f.z_order ?? null,
    )
      .then(serverId => { if (serverId) f.id = String(serverId); })
      .catch(err => {
        console.warn('[inkwell/eraser] commitStroke (fragment) error:', err);
        warnDurability('Erase fragment may not persist: ' + err);
      });
  }
  compositor.scheduleRedrawAll();
}

export function eraseStrokesAt(ptWorld, pane, viewport) {
  if (!viewport) return;
  if (!_gestureSnapshot) {
    _gestureSnapshot = new Map();
    for (const s of (state.strokes || [])) {
      if (!s.deleted) _gestureSnapshot.set(String(s.id), s);
    }
  }

  const wx = ptWorld[0];
  const wy = ptWorld[1];

  const pageCoord = viewport.worldToPage(wx, wy, pane);
  const activeSheet = pageCoord ? pageCoord.sheet : 0;
  const sheetStrokes = documentOps.getStrokesForSheet(activeSheet);
  if (!sheetStrokes || !sheetStrokes.length) return;

  const pl = viewport.getPageLayout(activeSheet, pane);
  const pxLocal = wx - pl.x;
  const pyLocal = wy - pl.y;

  const z = (pane === 'right' && viewport.splitMode) ? viewport.rightZoom : viewport.zoom;
  const partial = state.eraserMode === 'partial';
  const discRadius = Math.max(2, (state.eraserRadius || 14) / z);
  const radius = partial ? discRadius : Math.max(8, 14 / z);
  let hitAny = false;
  let splitAny = false;

  // Gather candidate strokes via the 2D spatial hash grid (O(1) on dense pages)
  const grid = getGridForSheet(activeSheet, sheetStrokes);
  let candidates;
  if (grid) {
    _queryStamp += 1;
    const stamp = _queryStamp;
    candidates = [];
    const cx0 = Math.floor((pxLocal - radius) * GRID_INV);
    const cy0 = Math.floor((pyLocal - radius) * GRID_INV);
    const cx1 = Math.floor((pxLocal + radius) * GRID_INV);
    const cy1 = Math.floor((pyLocal + radius) * GRID_INV);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const bucket = grid.get(cellKey(cx, cy));
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const s = bucket[b];
          if (s._eraseStamp === stamp) continue;
          s._eraseStamp = stamp;
          candidates.push(s);
        }
      }
    }
  } else {
    candidates = sheetStrokes;
  }

  const newFragments = [];
  const candLen = candidates.length;
  for (let c = 0; c < candLen; c++) {
    const s = candidates[c];
    if (!documentOps.isStrokeInteractable(s)) continue;

    // Fast AABB bounding box rejection in page-local coordinates
    const b = s.bbox;
    if (b) {
      if (b[2] < pxLocal - radius || b[0] > pxLocal + radius ||
          b[3] < pyLocal - radius || b[1] > pyLocal + radius) {
        continue;
      }
    }

    // Precise segment proximity test (squared distance — zero Math.hypot in hot loop)
    const pts = window.Ink && window.Ink.hitPoints ? window.Ink.hitPoints(s) : (s.points || []);
    const defaultHalfW = (s.base_width || 1.6) * 0.5;
    let hit = false;
    let prevX = 0, prevY = 0;
    for (let i = 0; i < pts.length; i++) {
      const pt = pts[i];
      const sx = pt.x !== undefined ? pt.x : pt[0];
      const sy = pt.y !== undefined ? pt.y : pt[1];
      const effectiveR = radius + (pt.w !== undefined ? pt.w * 0.5 : defaultHalfW);
      const effR2 = effectiveR * effectiveR;
      const dx = pxLocal - sx;
      const dy = pyLocal - sy;
      if (dx * dx + dy * dy <= effR2) {
        hit = true;
        break;
      }

      if (i > 0 && distToSegmentSq(pxLocal, pyLocal, prevX, prevY, sx, sy) <= effR2) {
        hit = true;
        break;
      }
      prevX = sx;
      prevY = sy;
    }

    if (!hit) continue;

    // A shape is erased whole: splitting its control points would not split
    // the shape (Plan 095).
    if (partial && !s.shape) {
      const fragments = splitStrokeByCircle(s, pxLocal, pyLocal, discRadius);
      if (fragments && fragments.length) {
        s.deleted = true;
        for (let fi = 0; fi < fragments.length; fi++) newFragments.push(fragments[fi]);
        erasedInGesture.add(s.id);
        erasedStrokesInGesture.add(s);
        hitAny = true;
        splitAny = true;
        continue;
      }
      if (fragments && fragments.length === 0) {
        s.deleted = true;
        erasedInGesture.add(s.id);
        erasedStrokesInGesture.add(s);
        hitAny = true;
        continue;
      }
    }

    s.deleted = true;
    erasedInGesture.add(s.id);
    erasedStrokesInGesture.add(s);
    hitAny = true;
  }

  if (newFragments.length) {
    for (let i = 0; i < newFragments.length; i++) {
      const f = newFragments[i];
      state.strokes.push(f);
      sheetStrokes.push(f);
      if (state._strokesById && f.id != null) state._strokesById.set(String(f.id), f);
      if (grid) insertStrokeIntoGrid(grid, f);
    }
    _gridStrokeCount = sheetStrokes.length;
  }

  if (hitAny) {
    if (!state.isErasing) {
      invalidateEraserGrid();
      commitErasedStrokes();
    } else {
      compositor.invalidateDryPageCache(activeSheet);
      compositor.scheduleRedrawAll();
      if (splitAny) compositor.scheduleRedrawTiles();
    }
  }
}

/**
 * Split a stroke into the vector fragments that survive an eraser disc.
 *
 * Long segments are first subdivided so the split lands exactly on the disc
 * boundary, then the dense polyline is partitioned into runs that stay outside
 * the disc. Each crossing gets an exact circle/segment intersection so the
 * fragment caps sit precisely on the eraser edge.
 *
 * @param {StrokeRecord} stroke stroke record with page-local `points`
 * @param {number} cx eraser centre X (page-local)
 * @param {number} cy eraser centre Y (page-local)
 * @param {number} r  eraser radius (page-local)
 * @returns {Array|null} surviving stroke records (empty when fully erased),
 *          or null when the stroke has no usable geometry
 */
export function splitStrokeByCircle(stroke, cx, cy, r) {
  const pts = stroke && (stroke.points || stroke._pts);
  if (!pts || pts.length < 2) return null;

  const radius = Math.max(0.5, r || 0);
  const step = Math.max(1.2, Math.min(2.5, radius * 0.35));
  const baseW = stroke.base_width || stroke.baseWidth || 1.6;
  const defaultW = baseW;
  const widthAt = (p, fallback) => (p && p.w !== undefined && !isNaN(p.w)) ? p.w : fallback;

  // 1. Densify so long straight segments cannot skip over the disc.
  const dense = [];
  dense.push({ x: pts[0].x, y: pts[0].y, w: widthAt(pts[0], defaultW), p: pts[0].p });
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    const pieces = len > step ? Math.ceil(len / step) : 1;
    const wa = widthAt(a, defaultW);
    const wb = widthAt(b, defaultW);
    for (let k = 1; k <= pieces; k++) {
      const t = k / pieces;
      dense.push({
        x: a.x + dx * t,
        y: a.y + dy * t,
        w: wa + (wb - wa) * t,
        p: a.p !== undefined && b.p !== undefined ? a.p + (b.p - a.p) * t : a.p,
      });
    }
  }

  // 2. Exact circle/segment intersection (null when the segment misses the disc).
  const crossing = (a, b) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const fx = a.x - cx;
    const fy = a.y - cy;
    const qa = dx * dx + dy * dy;
    if (qa < 1e-9) return null;
    const qb = 2 * (fx * dx + fy * dy);
    const qc = fx * fx + fy * fy - radius * radius;
    const disc = qb * qb - 4 * qa * qc;
    if (disc < 0) return null;
    const sq = Math.sqrt(disc);
    const roots = [(-qb - sq) / (2 * qa), (-qb + sq) / (2 * qa)];
    for (const t of roots) {
      if (t >= 0 && t <= 1) {
        return {
          x: a.x + dx * t,
          y: a.y + dy * t,
          w: widthAt(a, defaultW) + (widthAt(b, defaultW) - widthAt(a, defaultW)) * t,
          p: a.p !== undefined && b.p !== undefined ? a.p + (b.p - a.p) * t : a.p,
        };
      }
    }
    return null;
  };

  const inside = (p) => Math.hypot(p.x - cx, p.y - cy) <= radius;

  // 3. Partition into outside runs.
  const runs = [];
  let current = null;
  let prevWasInside = null;
  for (let i = 0; i < dense.length; i++) {
    const p = dense[i];
    const isInside = inside(p);
    if (!isInside) {
      if (current === null) {
        current = [];
        if (prevWasInside === true) {
          const cap = crossing(dense[i - 1], p);
          if (cap) current.push(cap);
        }
      }
      current.push(p);
    } else if (current !== null) {
      const cap = crossing(dense[i - 1], p);
      if (cap) current.push(cap);
      runs.push(current);
      current = null;
    }
    prevWasInside = isInside;
  }
  if (current !== null) runs.push(current);

  // 4. Drop degenerate slivers and build real vector stroke records.
  const fragments = [];
  for (const runPts of runs) {
    if (runPts.length < 2) continue;
    let arc = 0;
    for (let i = 1; i < runPts.length; i++) {
      arc += Math.hypot(runPts[i].x - runPts[i - 1].x, runPts[i].y - runPts[i - 1].y);
    }
    if (arc < 1.5) continue;
    const record = (window.Ink && typeof window.Ink.buildStrokeRecord === 'function')
      ? window.Ink.buildStrokeRecord(runPts, stroke.rgb, baseW, stroke.sheet || 0, stroke.kind || 'pen')
      : null;
    if (record) {
      record.layer = stroke.layer || 0;
      if (stroke.gamma != null) record.gamma = stroke.gamma;
      if (stroke.zOrder != null) record.zOrder = stroke.zOrder;
      if (stroke.z_order != null) record.z_order = stroke.z_order;
      // Do not copy `stroke.textMarkup`: split fragments must render from their
      // cut `points`, not the original full-length text-markup capsule rect.
      fragments.push(record);
    }
  }
  return fragments;
}

function distToSegmentSq(px, py, x1, y1, x2, y2) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const l2 = vx * vx + vy * vy;
  if (l2 === 0) {
    const dx = px - x1;
    const dy = py - y1;
    return dx * dx + dy * dy;
  }
  let t = ((px - x1) * vx + (py - y1) * vy) / l2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = px - (x1 + t * vx);
  const dy = py - (y1 + t * vy);
  return dx * dx + dy * dy;
}
