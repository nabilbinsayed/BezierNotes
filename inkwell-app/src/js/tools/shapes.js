/* ============================================================================
 * tools/shapes.js — Geometric Shapes Tool Adapter for Inkwell
 * Generates exact vector rectangles, ellipses, and ruler lines without curve distortion.
 * ========================================================================== */

import { state, warnDurability } from '../core/state.js';
import * as documentOps from '../core/document.js';
import * as ipc from '../core/ipc.js';
import * as compositor from '../render/compositor.js';
import * as overlays from '../render/overlays.js';
import * as shapesModel from '../core/shapes-model.js';

export function onShapeDown(e, ptWorld, pane, viewport) {
  state.shapeAnchor = [ptWorld[0], ptWorld[1]];
  state.shapeStart = [ptWorld[0], ptWorld[1]];
  state.shapeEnd = [ptWorld[0], ptWorld[1]];
  state._lastShapeWorldPt = [ptWorld[0], ptWorld[1]];
  state.drawingPane = pane;
}

export function onShapeMove(e, ptWorld, pane, viewport) {
  const anchor = state.shapeAnchor || state.shapeStart;
  if (!anchor) return;
  state._lastShapeWorldPt = [ptWorld[0], ptWorld[1]];

  const ax = anchor[0];
  const ay = anchor[1];
  let dx = ptWorld[0] - ax;
  let dy = ptWorld[1] - ay;
  const kind = state.shapeKind || 'rect';

  // Hold Shift to constrain proportions (square/circle/regular polygon) or 15° line/arrow angles
  if (e && e.shiftKey) {
    if (shapesModel.LINEAR_SHAPE_KINDS.has(kind)) {
      const dist = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      const snapped = Math.round(angle / (Math.PI / 12)) * (Math.PI / 12);
      dx = dist * Math.cos(snapped);
      dy = dist * Math.sin(snapped);
    } else {
      const size = Math.max(Math.abs(dx), Math.abs(dy));
      dx = dx >= 0 ? size : -size;
      dy = dy >= 0 ? size : -size;
    }
  }

  // Hold Alt to draw symmetrically from the initial click center
  if (e && e.altKey) {
    state.shapeStart = [ax - dx, ay - dy];
    state.shapeEnd = [ax + dx, ay + dy];
  } else {
    state.shapeStart = [ax, ay];
    state.shapeEnd = [ax + dx, ay + dy];
  }

  compositor.clearWet();
  const { wctx } = compositor.getContexts();
  if (wctx) {
    overlays.drawShapeOverlay(wctx, state, viewport, state.dpr, pane, compositor.clipToPane);
  }
}

export function refreshActiveShapeModifiers(e, viewport) {
  if (!state.shapeAnchor || !state._lastShapeWorldPt || !viewport) return false;
  onShapeMove(e, state._lastShapeWorldPt, state.drawingPane || 'left', viewport);
  return true;
}

export function onShapeUp(e, viewport) {
  if (!state.shapeStart || !state.shapeEnd) return;
  const start = state.shapeStart;
  const end = state.shapeEnd;
  state.shapeAnchor = null;
  state.shapeStart = null;
  state.shapeEnd = null;
  state._lastShapeWorldPt = null;

  const pane = state.drawingPane || 'left';
  const pageCoord = viewport.worldToPage(start[0], start[1], pane);
  const activeSheet = pageCoord.sheet;
  const pl = viewport.getPageLayout(activeSheet, pane);

  const px0 = start[0] - pl.x;
  const py0 = start[1] - pl.y;
  const px1 = end[0] - pl.x;
  const py1 = end[1] - pl.y;

  const dx = px1 - px0;
  const dy = py1 - py0;
  if (Math.hypot(dx, dy) < 4) {
    compositor.clearWet();
    return;
  }

  const kind = state.shapeKind || 'rect';
  const width = state.baseWidth || 1.6;
  const layer = documentOps.getActiveLayerIndex(activeSheet);
  const rgb = state.color || [0.08, 0.09, 0.14];
  const primitives = shapesModel.buildShapePrimitives(kind, px0, py0, px1, py1, width);
  const strokes = primitives.map(geom => shapesModel.makeShapeStroke({
    kind: geom.shapeKind,
    sheet: activeSheet,
    layer,
    points: geom.points,
    rgb,
    width,
    cornerRadius: geom.cornerRadius,
    dash: geom.dash,
    arrowStart: geom.arrowStart,
    arrowEnd: geom.arrowEnd,
  }));

  if (strokes.length === 1) {
    documentOps.addStroke(strokes[0], { recordHistory: true });
  } else if (strokes.length > 1) {
    documentOps.addObjectsBatch({ strokes }, { recordHistory: true });
  }
  for (const stroke of strokes) {
    ipc.journalShapeMutation('upsert', shapesModel.toBackendShape(stroke)).catch(err => {
      console.warn('[inkwell/shapes] shape journal error:', err);
      warnDurability('Shape may not persist: ' + err);
    });
  }

  compositor.clearWet();
  compositor.redrawAll();
}
