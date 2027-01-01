/* ============================================================================
 * tools/lasso.js — Freeform Lasso & 8-Handle Matrix Transform Engine for Inkwell
 * Selects strokes, images, and text objects; performs 2D affine scaling and dragging.
 * ========================================================================== */

import { selectionColor, selectionFill } from '../render/theme-colors.js';
import { state, emit, warnDurability } from '../core/state.js';
import * as documentOps from '../core/document.js';
import * as history from '../core/history.js';
import * as ipc from '../core/ipc.js';
import * as shapesModel from '../core/shapes-model.js';
import * as overlays from '../render/overlays.js';
import * as compositor from '../render/compositor.js';
import { noteFont } from '../core/note-font.js';

function cloneShapeDesc(s) {
  return s && s.shape ? { shape: JSON.parse(JSON.stringify(s.shape)) } : {};
}

function setSelectedStrokesHidden(hidden) {
  for (const s of (state.selectedStrokes || [])) {
    if (hidden) {
      if (typeof s.getPath2D === 'function') {
        s.getPath2D();
      } else if (!s._cachedPath2D && window.Ink && typeof window.Ink.getPath2D === 'function') {
        s._cachedPath2D = window.Ink.getPath2D(s);
      }
      if (s._origBbox === undefined) {
        s._origBbox = s.bbox;
      }
      s.bbox = [-999999, -999999, -999998, -999998];
    } else if (s._origBbox !== undefined) {
      s.bbox = s._origBbox;
      delete s._origBbox;
    }
  }
}

function beginInteractiveTransform(mode, vertexIndex, ptWorld, pane, viewport, e) {
  state.transformMode = mode;
  state.transformVertexIndex = mode === 'vertex' ? vertexIndex : null;
  state.transformStartPt = [ptWorld[0], ptWorld[1]];
  state._lastLassoWorldPt = [ptWorld[0], ptWorld[1]];
  state._lastLassoPane = pane;
  state.transformInitialBounds = overlays.getSelectionBounds(state, viewport);
  const ib = state.transformInitialBounds;
  if (ib) {
    state.transformCenterPt = [(ib.x0 + ib.x1) / 2, (ib.y0 + ib.y1) / 2];
    state.transformStartAngle = Math.atan2(ptWorld[1] - state.transformCenterPt[1], ptWorld[0] - state.transformCenterPt[0]);
  }
  state.transformCurrentAngle = 0;
  state.transformLastDx = 0;
  state.transformLastDy = 0;
  state.transformLastScaleX = 1.0;
  state.transformLastScaleY = 1.0;
  state.transformLastOriginX = ib ? ib.x0 : 0;
  state.transformLastOriginY = ib ? ib.y0 : 0;
  state.transformHasMoved = false;
  state.transformDuplicate = mode === 'move' && !!(e && e.altKey);
  state.transformInitialStrokes = (state.selectedStrokes || []).map(s => ({
    id: s.id,
    stroke: s,
    sheet: s.sheet ?? 0,
    layer: s.layer ?? 0,
    kind: s.kind || s.tool || 'pen',
    rgb: s.rgb || [0, 0, 0],
    base_width: s.base_width || s.baseWidth || 1.6,
    points: (s.points || s._pts || []).map(p => ({ ...p })),
    bbox: s.bbox ? [...s.bbox] : null,
    ...cloneShapeDesc(s),
  }));
  state.transformInitialImages = (state.selectedImages || []).map(img => ({
    id: img.id,
    image: img,
    sheet: img.sheet || 0,
    layer: img.layer || 0,
    x: img.x,
    y: img.y,
    width: img.width,
    height: img.height,
    dataUrl: img.dataUrl || img.data_url || '',
    data_url: img.dataUrl || img.data_url || '',
    aboveInk: !!(img.aboveInk || img.above_ink),
  }));
  state.transformInitialTextObjects = (state.selectedTextObjects || []).map(t => ({
    id: t.id,
    textObj: t,
    sheet: t.sheet || 0,
    x: t.x,
    y: t.y,
    fontSize: t.fontSize || 16,
    width: t.width || 140,
    height: t.height || 32,
  }));
  // Keep originals visible on #dry when Alt+dragging to duplicate; hide otherwise.
  setSelectedStrokesHidden(!state.transformDuplicate);
  compositor.redrawAll();
  renderWetTransform(pane, viewport);
}

export function onLassoDown(e, ptWorld, screenPt, pane, viewport) {
  const handle = overlays.getSelectionHandleAt(screenPt[0], screenPt[1], state, viewport, pane);
  
  if (handle) {
    // Begin interactive transform (move, rotate, or resize handle)
    beginInteractiveTransform(handle.name, handle.vertexIndex, ptWorld, pane, viewport, e);
    return;
  }

  // Click on single object to select (or begin moving already selected object)
  const clickedObj = findObjectAtWorld(ptWorld[0], ptWorld[1], viewport);
  if (clickedObj) {
    const isAlreadySelected = (clickedObj.type === 'stroke' && (state.selectedStrokes || []).includes(clickedObj.item)) ||
                              (clickedObj.type === 'image' && (state.selectedImages || []).includes(clickedObj.item)) ||
                              (clickedObj.type === 'text' && (state.selectedTextObjects || []).includes(clickedObj.item));
    if (isAlreadySelected) {
      // Start moving (or Alt+duplicating) existing selection
      beginInteractiveTransform('move', null, ptWorld, pane, viewport, e);
      return;
    }

    if (clickedObj.type === 'stroke') {
      state.selectedStrokes = [clickedObj.item];
      state.selectedImages = [];
      state.selectedTextObjects = [];
    } else if (clickedObj.type === 'image') {
      state.selectedStrokes = [];
      state.selectedImages = [clickedObj.item];
      state.selectedTextObjects = [];
    } else if (clickedObj.type === 'text') {
      state.selectedStrokes = [];
      state.selectedImages = [];
      state.selectedTextObjects = [clickedObj.item];
    }
    state.lassoPath = null;
    emit('selectionChanged', { strokes: state.selectedStrokes, images: state.selectedImages, textObjects: state.selectedTextObjects });
    // Alt+click directly on an unselected object selects & immediately begins Alt-duplicate drag
    if (e && e.altKey) {
      beginInteractiveTransform('move', null, ptWorld, pane, viewport, e);
      return;
    }
    compositor.clearWet();
    compositor.redrawAll();
    return;
  }

  // Start new freeform polygon lasso loop
  state.lassoPath = [[ptWorld[0], ptWorld[1]]];
  state.selectedStrokes = [];
  state.selectedImages = [];
  state.selectedTextObjects = [];
  emit('selectionCleared', {});
  compositor.clearWet();
  compositor.redrawAll();
}

export function onLassoMove(e, ptWorld, screenPt, pane, viewport) {
  if (state.transformMode && state.transformStartPt && state.transformInitialBounds) {
    state._lastLassoWorldPt = [ptWorld[0], ptWorld[1]];
    state._lastLassoPane = pane;
    applyInteractiveTransform(ptWorld, viewport, e);
    renderWetTransform(pane, viewport);
    return;
  }

  if (state.lassoPath) {
    const lp = state.lassoPath;
    const last = lp[lp.length - 1];
    const z = (pane === 'right' && viewport && viewport.splitMode) ? viewport.rightZoom : (viewport ? viewport.zoom : 1);
    const minStep = 2.0 / Math.max(0.25, z || 1);
    const dx = ptWorld[0] - last[0];
    const dy = ptWorld[1] - last[1];
    if (dx * dx + dy * dy < minStep * minStep) return;
    lp.push([ptWorld[0], ptWorld[1]]);
    // Lasso loop lives solely on #wet — repaint #wet directly instead of
    // re-compositing #dry on every 240 Hz pointerrawupdate.
    compositor.clearWet();
    const { wctx } = compositor.getContexts();
    if (wctx && viewport) {
      for (const p of compositor.visiblePanes()) {
        overlays.drawSelectionOverlay(wctx, state, viewport, state.dpr, p, compositor.clipToPane);
      }
    }
  }
}

export function cancelLasso() {
  const hadTransform = !!state.transformMode;
  const hadLasso = !!state.lassoPath;
  if (state.transformMode === 'vertex' && state.transformInitialVertexStroke) {
    const orig = state.transformInitialVertexStroke;
    const target = (state.selectedStrokes || []).find(s => s && String(s.id) === String(orig.id));
    if (target) {
      target.points = orig.points.map(p => ({ ...p }));
      if (orig.shape) target.shape = JSON.parse(JSON.stringify(orig.shape));
      target._cachedPath2D = null;
    }
  }
  state.lassoPath = null;
  state.transformMode = null;
  state.transformHasMoved = false;
  state.transformDuplicate = false;
  state.transformInitialBounds = null;
  state.transformInitialVertexStroke = null;
  state.transformLastDx = 0;
  state.transformLastDy = 0;
  state.transformCurrentAngle = 0;
  state.transformLastScaleX = 1.0;
  state.transformLastScaleY = 1.0;
  if (hadTransform || hadLasso) {
    compositor.clearWet();
    compositor.redrawAll();
  }
}

export function onLassoUp(e, viewport) {
  if (state.transformMode) {
    const mode = state.transformMode;
    const dx = Number.isFinite(state.transformLastDx) ? state.transformLastDx : 0;
    const dy = Number.isFinite(state.transformLastDy) ? state.transformLastDy : 0;
    const currentAngle = Number.isFinite(state.transformCurrentAngle) ? state.transformCurrentAngle : 0;
    const scaleX = (typeof state.transformLastScaleX === 'number' && Number.isFinite(state.transformLastScaleX) && state.transformLastScaleX > 0)
      ? state.transformLastScaleX
      : 1.0;
    const scaleY = (typeof state.transformLastScaleY === 'number' && Number.isFinite(state.transformLastScaleY) && state.transformLastScaleY > 0)
      ? state.transformLastScaleY
      : 1.0;
    const originX = (typeof state.transformLastOriginX === 'number' && Number.isFinite(state.transformLastOriginX))
      ? state.transformLastOriginX
      : (state.transformInitialBounds ? state.transformInitialBounds.x0 : 0);
    const originY = (typeof state.transformLastOriginY === 'number' && Number.isFinite(state.transformLastOriginY))
      ? state.transformLastOriginY
      : (state.transformInitialBounds ? state.transformInitialBounds.y0 : 0);
    const center = state.transformCenterPt;

    // Restore temporary bbox culling override
    setSelectedStrokesHidden(false);
    const isDuplicateMove = mode === 'move' && !!(state.transformDuplicate || (e && e.altKey));

    // Stationary click on a resize/rotate/vertex handle without dragging: no-op (never collapse or teleport).
    if (mode !== 'move' && !state.transformHasMoved) {
      clearTransformState();
      compositor.clearWet();
      compositor.redrawAll();
      return;
    }

    // Stationary click without drag: preserve selection if inside bounds, or select clicked object, or deselect
    if (mode === 'move' && Math.hypot(dx, dy) < 4) {
      const startPt = state.transformStartPt;
      const initBounds = state.transformInitialBounds;
      clearTransformState();

      const pad = 6;
      const isInsideBounds = startPt && initBounds &&
        startPt[0] >= initBounds.x0 - pad && startPt[0] <= initBounds.x1 + pad &&
        startPt[1] >= initBounds.y0 - pad && startPt[1] <= initBounds.y1 + pad;

      if (isInsideBounds) {
        compositor.clearWet();
        compositor.redrawAll();
        return;
      }

      const clicked = startPt ? findObjectAtWorld(startPt[0], startPt[1], viewport) : null;
      if (!clicked) {
        state.selectedStrokes = [];
        state.selectedImages = [];
        state.selectedTextObjects = [];
        emit('selectionCleared', {});
      } else {
        if (clicked.type === 'stroke') {
          state.selectedStrokes = [clicked.item];
          state.selectedImages = [];
          state.selectedTextObjects = [];
        } else if (clicked.type === 'image') {
          state.selectedStrokes = [];
          state.selectedImages = [clicked.item];
          state.selectedTextObjects = [];
        } else if (clicked.type === 'text') {
          state.selectedStrokes = [];
          state.selectedImages = [];
          state.selectedTextObjects = [clicked.item];
        }
        emit('selectionChanged', { strokes: state.selectedStrokes, images: state.selectedImages, textObjects: state.selectedTextObjects });
      }
      compositor.clearWet();
      compositor.redrawAll();
      return;
    }

    const maxSheetIdx = Math.max(0, (state.pageInfos || []).length - 1);
    const resolveTargetSheet = (wxCenter, wyCenter, fallbackSheet) => {
      if (!viewport || typeof viewport.worldToPage !== 'function') return fallbackSheet;
      const mapped = viewport.worldToPage(wxCenter, wyCenter);
      if (!mapped || !Number.isFinite(mapped.sheet)) return fallbackSheet;
      return Math.max(0, Math.min(maxSheetIdx, mapped.sheet));
    };

    // Alt+drag duplicate: leave originals untouched and create fresh cloned objects at (dx, dy)
    if (isDuplicateMove) {
      const newStrokes = [];
      const newImages = [];
      const newTexts = [];

      for (const s of (state.selectedStrokes || [])) {
        if (s.deleted) continue;
        const oldSheet = s.sheet || 0;
        const pts = (s.points || s._pts || []).map(p => ({ ...p, x: p.x + dx, y: p.y + dy }));
        const baseW = s.base_width || s.baseWidth || 1.6;
        let clonedMarkup;
        if (s.textMarkup) {
          clonedMarkup = JSON.parse(JSON.stringify(s.textMarkup));
          if (Array.isArray(clonedMarkup.rect) && clonedMarkup.rect.length === 4) {
            const [rx0, ry0, rx1, ry1] = clonedMarkup.rect;
            clonedMarkup.rect = [rx0 + dx, ry0 + dy, rx1 + dx, ry1 + dy];
          }
        }
        /** @type {any} */
        const clone = {
          id: 's_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          sheet: oldSheet,
          kind: s.kind || s.tool || 'pen',
          rgb: s.rgb ? [...s.rgb] : [0.08, 0.09, 0.14],
          base_width: baseW,
          points: pts,
          _pts: pts,
          deleted: false,
          ...(s.layer !== undefined ? { layer: s.layer } : {}),
          ...(s.gamma !== undefined ? { gamma: s.gamma } : {}),
          ...cloneShapeDesc(s),
          ...(clonedMarkup ? { textMarkup: clonedMarkup } : {}),
        };
        if (clone.shape && window.Ink && typeof window.Ink.shapeBbox === 'function' && typeof window.Ink.shapeOf === 'function') {
          clone.bbox = window.Ink.shapeBbox(window.Ink.shapeOf(clone));
        } else if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
          clone.bbox = window.Ink.computeStrokeBbox(clone.points, clone.base_width);
        }
        if (viewport && clone.bbox && clone.bbox.length === 4) {
          const oldPl = viewport.getPageLayout(oldSheet);
          const wxCenter = oldPl.x + (clone.bbox[0] + clone.bbox[2]) / 2;
          const wyCenter = oldPl.y + (clone.bbox[1] + clone.bbox[3]) / 2;
          const targetSheet = resolveTargetSheet(wxCenter, wyCenter, oldSheet);
          if (targetSheet !== oldSheet) {
            const newPl = viewport.getPageLayout(targetSheet);
            const shiftX = oldPl.x - newPl.x;
            const shiftY = oldPl.y - newPl.y;
            clone.points = clone.points.map(p => ({ ...p, x: p.x + shiftX, y: p.y + shiftY }));
            clone._pts = clone.points;
            if (clone.textMarkup && Array.isArray(clone.textMarkup.rect) && clone.textMarkup.rect.length === 4) {
              const [rx0, ry0, rx1, ry1] = clone.textMarkup.rect;
              clone.textMarkup.rect = [rx0 + shiftX, ry0 + shiftY, rx1 + shiftX, ry1 + shiftY];
            }
            clone.sheet = targetSheet;
            const maxLayer = Math.max(0, documentOps.getLayersForSheet(targetSheet).length - 1);
            if ((clone.layer || 0) > maxLayer) clone.layer = maxLayer;
            if (clone.shape && window.Ink && typeof window.Ink.shapeBbox === 'function' && typeof window.Ink.shapeOf === 'function') {
              clone.bbox = window.Ink.shapeBbox(window.Ink.shapeOf(clone));
            } else if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
              clone.bbox = window.Ink.computeStrokeBbox(clone.points, clone.base_width);
            }
          }
        }
        if (window.Ink && typeof window.Ink.getPath2D === 'function') {
          clone._cachedPath2D = window.Ink.getPath2D(clone);
        }
        documentOps.addStroke(clone, { recordHistory: false });
        if (clone.shape) {
          ipc.journalShapeMutation('upsert', shapesModel.toBackendShape(clone)).catch(err => {
            console.warn('[inkwell/lasso] alt-duplicate shape journal error:', err);
            warnDurability('Change journal unavailable — duplicated shape may not survive a crash');
          });
        } else {
          ipc.commitStroke(
            clone.sheet || 0,
            clone.kind || 'pen',
            clone.rgb || [0.08, 0.09, 0.14],
            clone.base_width || 1.6,
            clone.points || [],
            clone.id,
            clone.gamma ?? null,
            clone.layer ?? null,
          ).catch(err => {
            console.warn('[inkwell/lasso] alt-duplicate commitStroke error:', err);
            warnDurability('Change journal unavailable — duplicated stroke may not survive a crash');
          });
        }
        newStrokes.push(clone);
      }

      for (const img of (state.selectedImages || [])) {
        if (img.deleted) continue;
        const oldSheet = img.sheet || 0;
        let nx = img.x + dx;
        let ny = img.y + dy;
        let targetSheet = oldSheet;
        let layer = typeof img.layer === 'number' ? img.layer : 0;
        if (viewport) {
          const oldPl = viewport.getPageLayout(oldSheet);
          const wxCenter = oldPl.x + nx + (img.width || 0) / 2;
          const wyCenter = oldPl.y + ny + (img.height || 0) / 2;
          targetSheet = resolveTargetSheet(wxCenter, wyCenter, oldSheet);
          if (targetSheet !== oldSheet) {
            const newPl = viewport.getPageLayout(targetSheet);
            nx = (oldPl.x + nx) - newPl.x;
            ny = (oldPl.y + ny) - newPl.y;
            const maxLayer = Math.max(0, documentOps.getLayersForSheet(targetSheet).length - 1);
            if (layer > maxLayer) layer = maxLayer;
          }
        }
        const url = img.dataUrl || img.data_url || '';
        const clone = {
          id: 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          sheet: targetSheet,
          x: nx,
          y: ny,
          width: img.width,
          height: img.height,
          dataUrl: url,
          data_url: url,
          layer,
          aboveInk: !!(img.aboveInk || img.above_ink),
          above_ink: !!(img.aboveInk || img.above_ink),
          deleted: false,
        };
        if (url) documentOps.ensureImageElement(clone);
        documentOps.upsertImage(clone, { recordHistory: false, isNew: true });
        ipc.journalImageMutation('upsert', clone);
        newImages.push(clone);
      }

      for (const t of (state.selectedTextObjects || [])) {
        if (t.deleted) continue;
        const oldSheet = t.sheet || 0;
        let nx = t.x + dx;
        let ny = t.y + dy;
        let targetSheet = oldSheet;
        if (viewport) {
          const oldPl = viewport.getPageLayout(oldSheet);
          const wxCenter = oldPl.x + nx + (t.width || 120) / 2;
          const wyCenter = oldPl.y + ny + (t.height || 32) / 2;
          targetSheet = resolveTargetSheet(wxCenter, wyCenter, oldSheet);
          if (targetSheet !== oldSheet) {
            const newPl = viewport.getPageLayout(targetSheet);
            nx = (oldPl.x + nx) - newPl.x;
            ny = (oldPl.y + ny) - newPl.y;
          }
        }
        const clone = {
          id: 'txt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          sheet: targetSheet,
          x: nx,
          y: ny,
          text: t.text || '',
          fontSize: t.fontSize || 16,
          color: t.color || '#141724',
          bold: !!t.bold,
          italic: !!t.italic,
          width: t.width || 140,
          height: t.height || 32,
          deleted: false,
        };
        documentOps.upsertTextObject(clone, { recordHistory: false, isNew: true });
        ipc.journalTextMutation('upsert', clone);
        newTexts.push(clone);
      }

      if (newStrokes.length || newImages.length || newTexts.length) {
        history.pushTransaction({
          type: 'add_objects',
          strokes: newStrokes,
          images: newImages,
          textObjects: newTexts,
        });
        state.selectedStrokes = newStrokes;
        state.selectedImages = newImages;
        state.selectedTextObjects = newTexts;
        documentOps.rebuildStrokesBySheet();
        emit('selectionChanged', { strokes: newStrokes, images: newImages, textObjects: newTexts });
      }

      clearTransformState();
      compositor.clearWet();
      compositor.redrawAll();
      return;
    }

    // 1. Bake the affine transform into stroke points once
    if (state.transformInitialStrokes) {
      for (const init of state.transformInitialStrokes) {
        const s = init.stroke || (state.strokes || []).find(st => String(st.id) === String(init.id));
        if (s) {
          if (mode === 'vertex') {
            const idx = state.transformVertexIndex;
            s.points = init.points.map((p, i) => i === idx ? { ...p, x: p.x + dx, y: p.y + dy } : { ...p });
            if (s.textMarkup) delete s.textMarkup;
          } else if (mode === 'move') {
            s.points = init.points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy }));
            if (s.textMarkup && Array.isArray(s.textMarkup.rect) && s.textMarkup.rect.length === 4) {
              const [rx0, ry0, rx1, ry1] = s.textMarkup.rect;
              s.textMarkup.rect = [rx0 + dx, ry0 + dy, rx1 + dx, ry1 + dy];
            }
          } else if (mode === 'rotate') {
            if (center) {
              const cosA = Math.cos(currentAngle);
              const sinA = Math.sin(currentAngle);
              const pl = viewport.getPageLayout(s.sheet || 0);
              s.points = init.points.map(p => {
                const wx = pl.x + p.x;
                const wy = pl.y + p.y;
                const rx = center[0] + (wx - center[0]) * cosA - (wy - center[1]) * sinA;
                const ry = center[1] + (wx - center[0]) * sinA + (wy - center[1]) * cosA;
                return { ...p, x: rx - pl.x, y: ry - pl.y };
              });
            }
            if (s.textMarkup) delete s.textMarkup;
          } else {
            // Scale
            const pl = viewport.getPageLayout(s.sheet || 0);
            s.points = init.points.map(p => {
              const wx = pl.x + p.x;
              const wy = pl.y + p.y;
              const nwx = originX + (wx - originX) * scaleX;
              const nwy = originY + (wy - originY) * scaleY;
              return { ...p, x: nwx - pl.x, y: nwy - pl.y };
            });
            if (s.textMarkup && Array.isArray(s.textMarkup.rect) && s.textMarkup.rect.length === 4) {
              const [rx0, ry0, rx1, ry1] = s.textMarkup.rect;
              const ox = originX - pl.x;
              const oy = originY - pl.y;
              const nx0 = ox + (rx0 - ox) * scaleX;
              const nx1 = ox + (rx1 - ox) * scaleX;
              const ny0 = oy + (ry0 - oy) * scaleY;
              const ny1 = oy + (ry1 - oy) * scaleY;
              s.textMarkup.rect = [Math.min(nx0, nx1), Math.min(ny0, ny1), Math.max(nx0, nx1), Math.max(ny0, ny1)];
            }
          }
        }
      }
    }

    // Bake images
    if (state.transformInitialImages) {
      for (const init of state.transformInitialImages) {
        const img = init.image || (state.images || []).find(im => String(im.id) === String(init.id));
        if (img) {
          if (mode === 'move') {
            img.x = init.x + dx;
            img.y = init.y + dy;
          } else if (mode === 'rotate') {
            if (center) {
              const cosA = Math.cos(currentAngle);
              const sinA = Math.sin(currentAngle);
              const pl = viewport.getPageLayout(img.sheet || 0);
              const cx = pl.x + init.x + init.width / 2;
              const cy = pl.y + init.y + init.height / 2;
              const rcx = center[0] + (cx - center[0]) * cosA - (cy - center[1]) * sinA;
              const rcy = center[1] + (cx - center[0]) * sinA + (cy - center[1]) * cosA;
              img.x = rcx - pl.x - init.width / 2;
              img.y = rcy - pl.y - init.height / 2;
            }
          } else {
            const pl = viewport.getPageLayout(img.sheet || 0);
            const wx = pl.x + init.x;
            const wy = pl.y + init.y;
            const nwx = originX + (wx - originX) * scaleX;
            const nwy = originY + (wy - originY) * scaleY;
            img.x = nwx - pl.x;
            img.y = nwy - pl.y;
            img.width = Math.max(20, init.width * scaleX);
            img.height = Math.max(20, init.height * scaleY);
          }
        }
      }
    }

    // Bake text objects
    if (state.transformInitialTextObjects) {
      for (const init of state.transformInitialTextObjects) {
        const t = init.textObj || (state.textObjects || []).find(txt => String(txt.id) === String(init.id));
        if (t) {
          if (mode === 'move') {
            t.x = init.x + dx;
            t.y = init.y + dy;
          } else if (mode === 'rotate') {
            if (center) {
              const cosA = Math.cos(currentAngle);
              const sinA = Math.sin(currentAngle);
              const pl = viewport.getPageLayout(t.sheet || 0);
              const cx = pl.x + init.x + (t.width || 120) / 2;
              const cy = pl.y + init.y + (t.height || 32) / 2;
              const rcx = center[0] + (cx - center[0]) * cosA - (cy - center[1]) * sinA;
              const rcy = center[1] + (cx - center[0]) * sinA + (cy - center[1]) * cosA;
              t.x = rcx - pl.x - (t.width || 120) / 2;
              t.y = rcy - pl.y - (t.height || 32) / 2;
            }
          } else {
            const pl = viewport.getPageLayout(t.sheet || 0);
            const wx = pl.x + init.x;
            const wy = pl.y + init.y;
            const nwx = originX + (wx - originX) * scaleX;
            const nwy = originY + (wy - originY) * scaleY;
            t.x = nwx - pl.x;
            t.y = nwy - pl.y;
            const avgScale = (Math.abs(scaleX) + Math.abs(scaleY)) / 2;
            t.fontSize = Math.max(8, Math.min(72, Math.round((init.fontSize || 16) * avgScale)));
            t.width = Math.max(30, Math.round((init.width || 140) * Math.abs(scaleX)));
            t.height = Math.max(16, Math.round((init.height || 32) * Math.abs(scaleY)));
          }
        }
      }
    }

    // 2. Recompute exact bboxes, re-parent objects dragged across page boundaries,
    //    and invalidate cached Path2Ds so saved PDFs always attach every object to
    //    the page it visually sits on (never clipped outside an old page's MediaBox).
    for (const s of (state.selectedStrokes || [])) {
      if (s.shape && window.Ink && typeof window.Ink.shapeBbox === 'function' && typeof window.Ink.shapeOf === 'function') {
        s.bbox = window.Ink.shapeBbox(window.Ink.shapeOf(s));
      } else if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
        s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
      }
      if (viewport && s.bbox && s.bbox.length === 4) {
        const oldSheet = s.sheet || 0;
        const oldPl = viewport.getPageLayout(oldSheet);
        const wxCenter = oldPl.x + (s.bbox[0] + s.bbox[2]) / 2;
        const wyCenter = oldPl.y + (s.bbox[1] + s.bbox[3]) / 2;
        const targetSheet = resolveTargetSheet(wxCenter, wyCenter, oldSheet);
        if (targetSheet !== oldSheet) {
          const newPl = viewport.getPageLayout(targetSheet);
          const shiftX = oldPl.x - newPl.x;
          const shiftY = oldPl.y - newPl.y;
          s.points = (s.points || []).map(p => ({ ...p, x: p.x + shiftX, y: p.y + shiftY }));
          if (s.textMarkup && Array.isArray(s.textMarkup.rect) && s.textMarkup.rect.length === 4) {
            const [rx0, ry0, rx1, ry1] = s.textMarkup.rect;
            s.textMarkup.rect = [rx0 + shiftX, ry0 + shiftY, rx1 + shiftX, ry1 + shiftY];
          }
          s.sheet = targetSheet;
          const maxLayer = Math.max(0, documentOps.getLayersForSheet(targetSheet).length - 1);
          if ((s.layer || 0) > maxLayer) s.layer = maxLayer;
          if (s.shape && window.Ink && typeof window.Ink.shapeBbox === 'function' && typeof window.Ink.shapeOf === 'function') {
            s.bbox = window.Ink.shapeBbox(window.Ink.shapeOf(s));
          } else if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
            s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
          }
        }
      }
      s._cachedPath2D = null;
    }

    for (const img of (state.selectedImages || [])) {
      if (!viewport) continue;
      const oldSheet = img.sheet || 0;
      const oldPl = viewport.getPageLayout(oldSheet);
      const wxCenter = oldPl.x + img.x + (img.width || 0) / 2;
      const wyCenter = oldPl.y + img.y + (img.height || 0) / 2;
      const targetSheet = resolveTargetSheet(wxCenter, wyCenter, oldSheet);
      if (targetSheet !== oldSheet) {
        const newPl = viewport.getPageLayout(targetSheet);
        img.x = (oldPl.x + img.x) - newPl.x;
        img.y = (oldPl.y + img.y) - newPl.y;
        img.sheet = targetSheet;
        const maxLayer = Math.max(0, documentOps.getLayersForSheet(targetSheet).length - 1);
        if ((img.layer || 0) > maxLayer) img.layer = maxLayer;
      }
    }

    for (const t of (state.selectedTextObjects || [])) {
      if (!viewport) continue;
      const oldSheet = t.sheet || 0;
      const oldPl = viewport.getPageLayout(oldSheet);
      const wxCenter = oldPl.x + t.x + (t.width || 120) / 2;
      const wyCenter = oldPl.y + t.y + (t.height || 32) / 2;
      const targetSheet = resolveTargetSheet(wxCenter, wyCenter, oldSheet);
      if (targetSheet !== oldSheet) {
        const newPl = viewport.getPageLayout(targetSheet);
        t.x = (oldPl.x + t.x) - newPl.x;
        t.y = (oldPl.y + t.y) - newPl.y;
        t.sheet = targetSheet;
      }
    }

    documentOps.rebuildStrokesBySheet();

    // 3. Commit the transform transaction to history with both initial and final geometry
    documentOps.commitTransform({
      initialStrokes: state.transformInitialStrokes || [],
      initialImages: state.transformInitialImages || [],
      initialTextObjects: state.transformInitialTextObjects || [],
      finalStrokes: (state.selectedStrokes || []).map(s => ({
        id: s.id,
        sheet: s.sheet ?? 0,
        layer: s.layer ?? 0,
        kind: s.kind || s.tool || 'pen',
        rgb: s.rgb || [0, 0, 0],
        base_width: s.base_width || s.baseWidth || 1.6,
        points: s.points.map(p => ({ ...p })),
        ...cloneShapeDesc(s),
      })),
      finalImages: (state.selectedImages || []).map(img => ({
        id: img.id,
        sheet: img.sheet || 0,
        x: img.x,
        y: img.y,
        width: img.width,
        height: img.height,
        dataUrl: img.dataUrl || img.data_url || '',
        data_url: img.dataUrl || img.data_url || '',
        layer: img.layer || 0,
        aboveInk: !!(img.aboveInk || img.above_ink),
      })),
      finalTextObjects: (state.selectedTextObjects || []).map(t => ({
        id: t.id,
        sheet: t.sheet || 0,
        x: t.x,
        y: t.y,
        fontSize: t.fontSize,
        width: t.width,
        height: t.height,
      })),
    }, { recordHistory: true });

    clearTransformState();

    compositor.clearWet();
    compositor.redrawAll();
    return;
  }

  if (state.lassoPath && state.lassoPath.length > 2) {
    selectObjectsInPolygon(state.lassoPath, viewport);
    state.lassoPath = null;
    compositor.clearWet();
    compositor.redrawAll();
  } else {
    state.lassoPath = null;
    compositor.clearWet();
    compositor.redrawAll();
  }
}

export function selectAllOnCurrentPage(viewport) {
  if (!viewport) return;
  if (state.activeTool !== 'lasso') {
    emit('requestToolSwitch', { tool: 'lasso', isUserSwitch: true });
    emit('requestToolbarSync', {});
    if (state.activeTool !== 'lasso') return;
  }
  const activeSheet = viewport.getActivePageInView(state.drawingPane || 'left');
  state.lassoPath = null;
  state.transformMode = null;
  state.selectedStrokes = (state.strokes || []).filter(s => s.sheet === activeSheet && documentOps.isStrokeInteractable(s));
  state.selectedImages = (state.images || []).filter(img => img && img.sheet === activeSheet && documentOps.isImageInteractable(img));
  state.selectedTextObjects = (state.textObjects || []).filter(t => t && !t.deleted && t.sheet === activeSheet);

  emit('selectionChanged', { strokes: state.selectedStrokes, images: state.selectedImages, textObjects: state.selectedTextObjects });
  compositor.redrawAll();
}

function selectObjectsInPolygon(polygon, viewport) {
  const selectedStrokes = [];
  const selectedImages = [];
  const selectedTexts = [];

  // Lasso-polygon world AABB: reject whole strokes in O(1) before the O(V)
  // ray-casting test, which previously ran for every point of every stroke in
  // the entire document on each lasso release.
  let polyMinX = Infinity, polyMinY = Infinity, polyMaxX = -Infinity, polyMaxY = -Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const px = polygon[i][0], py = polygon[i][1];
    if (px < polyMinX) polyMinX = px;
    if (py < polyMinY) polyMinY = py;
    if (px > polyMaxX) polyMaxX = px;
    if (py > polyMaxY) polyMaxY = py;
  }

  // Only inspect sheets whose vertical range overlaps the lasso polygon AABB
  const layouts = viewport.layoutsForPane ? viewport.layoutsForPane(state.drawingPane || 'left') : (viewport.pageLayouts || []);
  const candidateSheets = [];
  if (layouts && layouts.length) {
    for (let i = 0; i < layouts.length; i++) {
      const pl = layouts[i];
      if (pl.y + pl.height >= polyMinY - 120 && pl.y <= polyMaxY + 120) {
        candidateSheets.push(pl.sheet);
      }
    }
  }
  const strokeGroups = candidateSheets.length
    ? candidateSheets.map(sh => documentOps.getStrokesForSheet(sh))
    : [state.strokes || []];

  for (let g = 0; g < strokeGroups.length; g++) {
    const list = strokeGroups[g];
    for (let si = 0; si < list.length; si++) {
      const s = list[si];
      if (!documentOps.isStrokeInteractable(s)) continue;
      const pl = viewport.getPageLayout(s.sheet || 0);
      if (!s.bbox && window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
        s.bbox = window.Ink.computeStrokeBbox(s.points || s._pts || [], s.base_width);
      }
      if (s.bbox) {
        if (pl.x + s.bbox[2] < polyMinX || pl.x + s.bbox[0] > polyMaxX ||
            pl.y + s.bbox[3] < polyMinY || pl.y + s.bbox[1] > polyMaxY) {
          continue;
        }
      }
      const pts = window.Ink && window.Ink.hitPoints ? window.Ink.hitPoints(s) : (s.points || s._pts || []);
      for (let pi = 0; pi < pts.length; pi++) {
        const pt = pts[pi];
        const wx = pl.x + pt.x;
        const wy = pl.y + pt.y;
        if (pointInPolygon(wx, wy, polygon)) {
          selectedStrokes.push(s);
          break;
        }
      }
    }
  }

  for (const img of (state.images || [])) {
    if (!documentOps.isImageInteractable(img)) continue;
    const pl = viewport.getPageLayout(img.sheet || 0);
    const cx = pl.x + img.x + img.width / 2;
    const cy = pl.y + img.y + img.height / 2;
    if (pointInPolygon(cx, cy, polygon)) {
      selectedImages.push(img);
    }
  }

  for (const t of (state.textObjects || [])) {
    if (t.deleted) continue;
    const pl = viewport.getPageLayout(t.sheet || 0);
    const cx = pl.x + t.x + (t.width || 120) / 2;
    const cy = pl.y + t.y + (t.height || 32) / 2;
    if (pointInPolygon(cx, cy, polygon)) {
      selectedTexts.push(t);
    }
  }

  state.selectedStrokes = selectedStrokes;
  state.selectedImages = selectedImages;
  state.selectedTextObjects = selectedTexts;

  emit('selectionChanged', { strokes: selectedStrokes, images: selectedImages, textObjects: selectedTexts });
}

function pointInPolygon(px, py, polygon) {
  if (!polygon || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0], yi = polygon[i][1];
    const xj = polygon[j][0], yj = polygon[j][1];
    const intersect = ((yi > py) !== (yj > py)) &&
                      (px < (xj - xi) * (py - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/** @returns {{ type: string, item: any } | null} */
export function findObjectAtWorld(wx, wy, viewport, radius = 10) {
  const pageCoord = viewport.worldToPage(wx, wy);
  const targetSheet = pageCoord.sheet;
  const pl = viewport.getPageLayout(targetSheet);

  // Top-to-bottom hit testing matching exact reverse visual paint order:
  // 1. Text objects (topmost)
  for (let i = (state.textObjects || []).length - 1; i >= 0; i--) {
    const t = state.textObjects[i];
    if (t.deleted || t.sheet !== targetSheet) continue;
    const x0 = pl.x + t.x;
    const y0 = pl.y + t.y;
    const w = t.width || 120;
    const h = t.height || 32;
    if (wx >= x0 - 4 && wx <= x0 + w + 4 && wy >= y0 - 4 && wy <= y0 + h + 4) {
      return { type: 'text', item: t };
    }
  }

  const px = wx - pl.x;
  const py = wy - pl.y;
  const sheetStrokes = documentOps.getStrokesForSheet(targetSheet);
  const sheetImgs = (state.images || []).filter(img => img && img.sheet === targetSheet && documentOps.isImageInteractable(img));
  let maxLayer = Math.max(0, documentOps.getLayersForSheet(targetSheet).length - 1);
  for (const img of sheetImgs) {
    if ((img.layer || 0) > maxLayer) maxLayer = img.layer || 0;
  }
  for (const s of sheetStrokes) {
    if (!s.deleted && (s.layer || 0) > maxLayer) maxLayer = s.layer || 0;
  }

  const hitTestImage = (img) => {
    const x0 = pl.x + img.x;
    const y0 = pl.y + img.y;
    return wx >= x0 && wx <= x0 + img.width && wy >= y0 && wy <= y0 + img.height;
  };

  const hitTestStroke = (s) => {
    if (!documentOps.isStrokeInteractable(s)) return false;
    if (!s.bbox && window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
      s.bbox = window.Ink.computeStrokeBbox(s.points || s._pts || [], s.base_width);
    }
    const pad = radius + (s.base_width || 4);
    if (s.bbox && (px < s.bbox[0] - pad || px > s.bbox[2] + pad ||
                   py < s.bbox[1] - pad || py > s.bbox[3] + pad)) {
      return false;
    }
    const pts = window.Ink && window.Ink.hitPoints ? window.Ink.hitPoints(s) : (s.points || s._pts || []);
    if (!pts.length) return false;
    if (s.shape && window.Ink && window.Ink.shapeContains && window.Ink.shapeContains(s, px, py)) {
      return true;
    }
    const defaultW = s.base_width || 2;
    for (let j = 0; j < pts.length; j++) {
      const sx = pts[j].x;
      const sy = pts[j].y;
      const er = radius + (pts[j].w || defaultW) * 0.5;
      const er2 = er * er;
      const dx = px - sx;
      const dy = py - sy;
      if (dx * dx + dy * dy <= er2) return true;
      if (j < pts.length - 1 && distToSegmentSq(px, py, sx, sy, pts[j + 1].x, pts[j + 1].y) <= er2) {
        return true;
      }
    }
    return false;
  };

  // 2. Walk layers top -> bottom. Within each layer, walk unified `(effectiveZ, naturalSeq)`
  //    in exact reverse of compositor paint order so clicks always hit the topmost visible object.
  for (let layerIdx = maxLayer; layerIdx >= 0; layerIdx--) {
    /** @type {Array<{ type: 'image' | 'stroke', z: number, seq: number, item: any }>} */
    const layerItems = [];
    let seq = 0;
    for (const img of sheetImgs) {
      if ((img.layer || 0) !== layerIdx) continue;
      layerItems.push({ type: 'image', z: documentOps.getEffectiveZ(img, 'image'), seq: seq++, item: img });
    }
    for (const s of sheetStrokes) {
      if (s.deleted || (s.layer || 0) !== layerIdx) continue;
      layerItems.push({ type: 'stroke', z: documentOps.getEffectiveZ(s, 'stroke'), seq: seq++, item: s });
    }
    layerItems.sort((a, b) => (a.z - b.z) || (a.seq - b.seq));
    for (let i = layerItems.length - 1; i >= 0; i--) {
      const entry = layerItems[i];
      if (entry.type === 'image') {
        if (hitTestImage(entry.item)) return { type: 'image', item: entry.item };
      } else {
        if (hitTestStroke(entry.item)) return { type: 'stroke', item: entry.item };
      }
    }
  }

  return null;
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

function applyInteractiveTransform(ptWorld, viewport, e) {
  const dx = ptWorld[0] - state.transformStartPt[0];
  const dy = ptWorld[1] - state.transformStartPt[1];
  const ib = state.transformInitialBounds;
  if (!ib) return;

  const mode = state.transformMode;
  state.transformHasMoved = true;

  if (mode === 'vertex') {
    const idx = state.transformVertexIndex;
    const init = (state.transformInitialStrokes || [])[0];
    const s = init?.stroke || (state.strokes || []).find(st => String(st.id) === String(init?.id));
    if (s && init && Number.isInteger(idx) && idx >= 0 && idx < init.points.length) {
      s.points = init.points.map((p, i) => i === idx ? { ...p, x: p.x + dx, y: p.y + dy } : { ...p });
      s._cachedPath2D = null;
    }
    state.transformLastDx = dx;
    state.transformLastDy = dy;
    state.transformCurrentAngle = 0;
    state.transformLastScaleX = 1.0;
    state.transformLastScaleY = 1.0;
  } else if (mode === 'move') {
    let moveDx = dx;
    let moveDy = dy;
    // Hold Alt while moving to duplicate instead of moving the original
    const wantDup = !!(e && e.altKey);
    if (wantDup !== !!state.transformDuplicate) {
      state.transformDuplicate = wantDup;
      setSelectedStrokesHidden(!wantDup);
      compositor.redrawAll();
    }
    // Hold Shift to constrain selection translation to horizontal or vertical axis
    if (e && e.shiftKey) {
      if (Math.abs(moveDx) >= Math.abs(moveDy)) {
        moveDy = 0;
      } else {
        moveDx = 0;
      }
    }
    state.transformLastDx = moveDx;
    state.transformLastDy = moveDy;
    state.transformCurrentAngle = 0;
    state.transformLastScaleX = 1.0;
    state.transformLastScaleY = 1.0;
  } else if (mode === 'rotate') {
    const center = state.transformCenterPt;
    if (!center) return;
    let dAngle = Math.atan2(ptWorld[1] - center[1], ptWorld[0] - center[0]) - state.transformStartAngle;
    
    // Hold Shift to snap rotation to 15-degree increments
    if (e && e.shiftKey) {
      const snap = Math.PI / 12; // 15 degrees
      dAngle = Math.round(dAngle / snap) * snap;
    }
    state.transformCurrentAngle = dAngle;
    state.transformLastDx = 0;
    state.transformLastDy = 0;
    state.transformLastScaleX = 1.0;
    state.transformLastScaleY = 1.0;
  } else {
    // 8-handle Scaling
    // - Shift + corner drag: lock aspect ratio proportionally
    // - Alt + corner/edge drag: scale symmetrically from selection center
    // - Shift + Alt + corner drag: proportional scale symmetrically from center
    const fromCenter = !!(e && e.altKey);
    const safeW = Math.max(1, ib.width);
    const safeH = Math.max(1, ib.height);
    const mult = fromCenter ? 2 : 1;
    const center = state.transformCenterPt || [(ib.x0 + ib.x1) / 2, (ib.y0 + ib.y1) / 2];

    let scaleX = 1.0;
    let scaleY = 1.0;
    let originX = fromCenter ? center[0] : ib.x0;
    let originY = fromCenter ? center[1] : ib.y0;

    if (mode.includes('e')) {
      scaleX = Math.max(0.1, (safeW + mult * dx) / safeW);
      originX = fromCenter ? center[0] : ib.x0;
    } else if (mode.includes('w')) {
      scaleX = Math.max(0.1, (safeW - mult * dx) / safeW);
      originX = fromCenter ? center[0] : ib.x1;
    }

    if (mode.includes('s')) {
      scaleY = Math.max(0.1, (safeH + mult * dy) / safeH);
      originY = fromCenter ? center[1] : ib.y0;
    } else if (mode.includes('n')) {
      scaleY = Math.max(0.1, (safeH - mult * dy) / safeH);
      originY = fromCenter ? center[1] : ib.y1;
    }

    // Hold Shift while dragging a corner handle to lock aspect ratio
    if (e && e.shiftKey && mode.length === 2) {
      const uniform = Math.abs(scaleX - 1.0) >= Math.abs(scaleY - 1.0) ? scaleX : scaleY;
      scaleX = uniform;
      scaleY = uniform;
    }

    state.transformLastDx = 0;
    state.transformLastDy = 0;
    state.transformCurrentAngle = 0;
    state.transformLastScaleX = scaleX;
    state.transformLastScaleY = scaleY;
    state.transformLastOriginX = originX;
    state.transformLastOriginY = originY;
  }
}

function clearTransformState() {
  state.transformMode = null;
  state.transformVertexIndex = null;
  state.transformStartPt = null;
  state.transformInitialBounds = null;
  state.transformCenterPt = null;
  state.transformStartAngle = null;
  state.transformCurrentAngle = 0;
  state.transformLastDx = 0;
  state.transformLastDy = 0;
  state.transformLastScaleX = 1.0;
  state.transformLastScaleY = 1.0;
  state.transformLastOriginX = undefined;
  state.transformLastOriginY = undefined;
  state.transformHasMoved = false;
  state.transformDuplicate = false;
  state.transformInitialStrokes = null;
  state.transformInitialImages = null;
  state.transformInitialTextObjects = null;
  state._lastLassoWorldPt = null;
}

/**
 * Re-evaluate live transform preview when Shift or Alt is pressed/released mid-drag.
 */
export function refreshActiveTransformModifiers(e, viewport) {
  if (!state.transformMode || !state.transformStartPt || !state.transformInitialBounds || !state._lastLassoWorldPt || !viewport) {
    return false;
  }
  applyInteractiveTransform(state._lastLassoWorldPt, viewport, e);
  renderWetTransform(state._lastLassoPane || state.drawingPane || 'left', viewport);
  return true;
}

/**
 * Nudge active lasso selection by (dx, dy) in page points with atomic undo/redo.
 */
export function nudgeSelection(dx, dy, viewport) {
  const strokes = (state.selectedStrokes || []).filter(s => s && !s.deleted);
  const images = (state.selectedImages || []).filter(img => img && !img.deleted);
  const texts = (state.selectedTextObjects || []).filter(t => t && !t.deleted);
  if (!strokes.length && !images.length && !texts.length) return false;

  const initialStrokes = strokes.map(s => ({
    id: s.id,
    stroke: s,
    sheet: s.sheet ?? 0,
    layer: s.layer ?? 0,
    kind: s.kind || s.tool || 'pen',
    rgb: s.rgb || [0, 0, 0],
    base_width: s.base_width || s.baseWidth || 1.6,
    points: (s.points || s._pts || []).map(p => ({ ...p })),
    ...cloneShapeDesc(s),
  }));
  const initialImages = images.map(img => ({
    id: img.id,
    image: img,
    sheet: img.sheet || 0,
    layer: img.layer || 0,
    x: img.x,
    y: img.y,
    width: img.width,
    height: img.height,
    dataUrl: img.dataUrl || img.data_url || '',
    data_url: img.dataUrl || img.data_url || '',
    aboveInk: !!(img.aboveInk || img.above_ink),
  }));
  const initialTextObjects = texts.map(t => ({
    id: t.id,
    textObj: t,
    sheet: t.sheet || 0,
    x: t.x,
    y: t.y,
    fontSize: t.fontSize || 16,
    width: t.width || 140,
    height: t.height || 32,
  }));

  for (const s of strokes) {
    s.points = (s.points || s._pts || []).map(p => ({ ...p, x: p.x + dx, y: p.y + dy }));
    s._pts = s.points;
    if (s.textMarkup && Array.isArray(s.textMarkup.rect) && s.textMarkup.rect.length === 4) {
      const [rx0, ry0, rx1, ry1] = s.textMarkup.rect;
      s.textMarkup.rect = [rx0 + dx, ry0 + dy, rx1 + dx, ry1 + dy];
    }
    if (s.shape && window.Ink && typeof window.Ink.shapeBbox === 'function' && typeof window.Ink.shapeOf === 'function') {
      s.bbox = window.Ink.shapeBbox(window.Ink.shapeOf(s));
    } else if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
      s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
    }
    s._cachedPath2D = null;
  }
  for (const img of images) {
    img.x += dx;
    img.y += dy;
  }
  for (const t of texts) {
    t.x += dx;
    t.y += dy;
  }

  documentOps.rebuildStrokesBySheet();
  documentOps.commitTransform({
    initialStrokes,
    initialImages,
    initialTextObjects,
    finalStrokes: strokes.map(s => ({
      id: s.id,
      sheet: s.sheet ?? 0,
      layer: s.layer ?? 0,
      kind: s.kind || s.tool || 'pen',
      rgb: s.rgb || [0, 0, 0],
      base_width: s.base_width || s.baseWidth || 1.6,
      points: s.points.map(p => ({ ...p })),
      ...cloneShapeDesc(s),
    })),
    finalImages: images.map(img => ({
      id: img.id,
      sheet: img.sheet || 0,
      x: img.x,
      y: img.y,
      width: img.width,
      height: img.height,
      dataUrl: img.dataUrl || img.data_url || '',
      data_url: img.dataUrl || img.data_url || '',
      layer: img.layer || 0,
      aboveInk: !!(img.aboveInk || img.above_ink),
    })),
    finalTextObjects: texts.map(t => ({
      id: t.id,
      sheet: t.sheet || 0,
      x: t.x,
      y: t.y,
      fontSize: t.fontSize,
      width: t.width,
      height: t.height,
    })),
  }, { recordHistory: true });

  emit('selectionChanged', { strokes, images, textObjects: texts });
  compositor.redrawAll();
  return true;
}

function renderWetTransform(pane, viewport) {
  compositor.clearWet();
  const { wctx } = compositor.getContexts();
  if (!wctx || !viewport) return;

  const ib = state.transformInitialBounds;
  if (!ib) return;

  const mode = state.transformMode;
  const dx = state.transformLastDx || 0;
  const dy = state.transformLastDy || 0;
  const currentAngle = state.transformCurrentAngle || 0;
  const currentScaleX = state.transformLastScaleX !== undefined ? state.transformLastScaleX : 1.0;
  const currentScaleY = state.transformLastScaleY !== undefined ? state.transformLastScaleY : 1.0;

  const center = state.transformCenterPt || [(ib.x0 + ib.x1) / 2, (ib.y0 + ib.y1) / 2];
  let originX = center[0];
  let originY = center[1];
  if (mode !== 'move' && mode !== 'rotate' && state.transformLastOriginX !== undefined) {
    originX = state.transformLastOriginX;
    originY = state.transformLastOriginY;
  }

  const activePane = pane || state.drawingPane || 'left';
  const z = (activePane === 'right' && viewport.splitMode) ? viewport.rightZoom : viewport.zoom;

  // Render selected strokes & images on wet canvas with 2D canvas matrix transformations
  const strokesBySheet = new Map();
  for (const s of (state.selectedStrokes || [])) {
    const sheet = s.sheet || 0;
    if (!strokesBySheet.has(sheet)) strokesBySheet.set(sheet, []);
    strokesBySheet.get(sheet).push(s);
  }

  const imagesBySheet = new Map();
  for (const img of (state.selectedImages || [])) {
    if (img.deleted) continue;
    const sheet = img.sheet || 0;
    if (!imagesBySheet.has(sheet)) imagesBySheet.set(sheet, []);
    imagesBySheet.get(sheet).push(img);
  }

  const textsBySheet = new Map();
  for (const t of (state.selectedTextObjects || [])) {
    if (t.deleted) continue;
    const sheet = t.sheet || 0;
    if (!textsBySheet.has(sheet)) textsBySheet.set(sheet, []);
    textsBySheet.get(sheet).push(t);
  }

  const allSheets = new Set([...strokesBySheet.keys(), ...imagesBySheet.keys(), ...textsBySheet.keys()]);
  for (const sheet of allSheets) {
    const pl = viewport.getPageLayout(sheet, activePane);
    if (!pl) continue;
    const [psx, psy] = viewport.worldToScreen(pl.x, pl.y, activePane);

    const cx = (mode === 'move') ? 0 : (originX - pl.x);
    const cy = (mode === 'move') ? 0 : (originY - pl.y);

    wctx.save();
    wctx.setTransform(1, 0, 0, 1, 0, 0);
    wctx.scale(state.dpr, state.dpr);
    compositor.clipToPane(wctx, activePane);

    wctx.translate(psx, psy);
    wctx.scale(z, z);

    if (mode === 'vertex') {
      // Vertex coordinates on `s.points` already track pointer motion.
    } else if (mode === 'move') {
      wctx.translate(dx, dy);
    } else {
      wctx.translate(cx, cy);
      wctx.rotate(currentAngle);
      wctx.scale(currentScaleX, currentScaleY);
      wctx.translate(-cx, -cy);
    }

    const sheetImages = imagesBySheet.get(sheet) || [];
    for (const img of sheetImages) {
      const el = img._el;
      if (el && el.complete && el.naturalWidth > 0) {
        try {
          wctx.drawImage(el, img.x, img.y, img.width, img.height);
        } catch (_) {}
      }
    }

    const sheetTexts = textsBySheet.get(sheet) || [];
    for (const t of sheetTexts) {
      if (!t.text) continue;
      wctx.save();
      wctx.fillStyle = t.color || '#141724';
      const size = t.fontSize || t.font_size || 16;
      wctx.font = noteFont(size, t.bold, t.italic);
      wctx.textBaseline = 'top';
      const lines = (t.text || '').split('\n');
      const lineHeight = size * 1.35;
      lines.forEach((line, idx) => {
        wctx.fillText(line, t.x, t.y + idx * lineHeight);
      });
      wctx.restore();
    }

    const sheetStrokes = strokesBySheet.get(sheet) || [];
    for (const s of sheetStrokes) {
      if (s.shape && window.Ink && typeof window.Ink.drawShape === 'function') {
        window.Ink.drawShape(wctx, s);
        continue;
      }
      const isHighlighter = s.kind === 'highlighter';
      if (isHighlighter) {
        const darkPaper = compositor.isSheetDarkPaper(sheet);
        wctx.save();
        wctx.globalCompositeOperation = darkPaper ? 'source-over' : 'multiply';
        wctx.globalAlpha = darkPaper ? 0.36 : 0.80;
      }
      wctx.fillStyle = s.cssColor || `rgb(${s.rgb.map(v => Math.round(v * 255)).join(',')})`;
      const p2d = (typeof s.getPath2D === 'function')
        ? s.getPath2D()
        : (s._cachedPath2D || (window.Ink && window.Ink.getPath2D && window.Ink.getPath2D(s)));
      if (p2d) {
        wctx.fill(p2d);
      }
      if (isHighlighter) {
        wctx.restore();
      }
    }
    wctx.restore();
  }

  if (mode === 'vertex') {
    const active = (state.selectedStrokes || []).find(s => s && !s.deleted);
    let liveBounds = ib;
    if (active && window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
      const pl = viewport.getPageLayout(active.sheet || 0);
      const sb = window.Ink.computeStrokeBbox(active.points, active.base_width);
      if (pl && sb) {
        liveBounds = { x0: pl.x + sb[0], y0: pl.y + sb[1], x1: pl.x + sb[2], y1: pl.y + sb[3], width: sb[2] - sb[0], height: sb[3] - sb[1] };
      }
    }
    drawTransformedSelectionOverlay(wctx, viewport, activePane, liveBounds, 'move', 0, 0, 0, 1, 1, originX, originY);
    const vertices = overlays.editableShapeVertices(state, viewport, activePane);
    if (vertices.length) {
      wctx.save();
      wctx.setTransform(1, 0, 0, 1, 0, 0);
      wctx.scale(state.dpr, state.dpr);
      compositor.clipToPane(wctx, activePane);
      wctx.fillStyle = '#ffffff';
      wctx.strokeStyle = '#059669';
      wctx.lineWidth = 2;
      for (const v of vertices) {
        wctx.beginPath();
        wctx.arc(v.x, v.y, 5, 0, Math.PI * 2);
        wctx.fill();
        wctx.stroke();
      }
      wctx.restore();
    }
  } else {
    // Draw selection bounding box and handles with affine transform
    drawTransformedSelectionOverlay(wctx, viewport, activePane, ib, mode, dx, dy, currentAngle, currentScaleX, currentScaleY, originX, originY);
  }
}

function drawTransformedSelectionOverlay(ctx, viewport, pane, ib, mode, dx, dy, currentAngle, scaleX, scaleY, originX, originY) {
  const pad = 6;
  const [sx0, sy0] = viewport.worldToScreen(ib.x0 - pad, ib.y0 - pad, pane);
  const [sx1, sy1] = viewport.worldToScreen(ib.x1 + pad, ib.y1 + pad, pane);
  const minX = Math.min(sx0, sx1);
  const maxX = Math.max(sx0, sx1);
  const minY = Math.min(sy0, sy1);
  const maxY = Math.max(sy0, sy1);
  const midSx = (minX + maxX) / 2;
  const midSy = (minY + maxY) / 2;

  const [origSx, origSy] = viewport.worldToScreen(originX, originY, pane);

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(state.dpr, state.dpr);
  compositor.clipToPane(ctx, pane);

  const z = (pane === 'right' && viewport.splitMode) ? viewport.rightZoom : viewport.zoom;

  if (mode === 'move') {
    ctx.translate(dx * z, dy * z);
  } else {
    ctx.translate(origSx, origSy);
    ctx.rotate(currentAngle);
    ctx.scale(scaleX, scaleY);
    ctx.translate(-origSx, -origSy);
  }

  // Bounding rectangle
  ctx.strokeStyle = selectionColor();
  ctx.fillStyle = selectionFill();
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  ctx.rect(minX, minY, maxX - minX, maxY - minY);
  ctx.fill();
  ctx.stroke();

  // Subtle '+' pill badge when Alt+dragging to duplicate
  if (mode === 'move' && state.transformDuplicate) {
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = selectionColor();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(maxX + 10, minY - 10, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(maxX + 6.5, minY - 10);
    ctx.lineTo(maxX + 13.5, minY - 10);
    ctx.moveTo(maxX + 10, minY - 13.5);
    ctx.lineTo(maxX + 10, minY - 6.5);
    ctx.stroke();
    ctx.restore();
  }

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

  if (mode === 'rotate' && currentAngle !== null && currentAngle !== undefined) {
    let deg = Math.round(currentAngle * 180 / Math.PI) % 360;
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

  // 4-corner rotation arc grips
  overlays.drawCornerRotateHandles(ctx, minX, minY, maxX, maxY, selectionColor());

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

  ctx.restore();
}
