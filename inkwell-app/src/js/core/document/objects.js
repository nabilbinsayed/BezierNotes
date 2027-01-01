/* ============================================================================
 * core/document/objects.js — Image, Text Note, Batch & Transform Operations
 * ========================================================================== */

import { state, emit } from '../state.js';
import * as history from '../history.js';
import { noteFont } from '../note-font.js';
import { notifyMutation, rebuildStrokesBySheet } from './mutations.js';
import { isLayerVisible, isLayerLocked, getLayersForSheet } from './layers.js';

export function isImageInteractable(img) {
  if (!img || img.deleted) return false;
  const sheet = img.sheet || 0;
  const layer = img.layer || 0;
  return isLayerVisible(sheet, layer) && !isLayerLocked(sheet, layer);
}

/**
 * Canonical per-layer stacking order unifying images, strokes, and parametric
 * shapes (`None` / `null` falls back to natural tier: Below Ink image -100,
 * Highlighter 0, Pen/Shape 100, Above Ink image 200).
 * @param {any} item
 * @param {'image' | 'stroke'} kind
 */
export function getEffectiveZ(item, kind) {
  const zRaw = item && (item.zOrder ?? item.z_order);
  if (typeof zRaw === 'number' && Number.isFinite(zRaw)) return zRaw;
  if (kind === 'image') {
    return (item && (item.aboveInk || item.above_ink)) ? 200 : -100;
  }
  return (item && item.kind === 'highlighter') ? 0 : 100;
}

function layerZExtents(sheet, layer) {
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const img of (state.images || [])) {
    if (!img || img.deleted || (img.sheet || 0) !== sheet || (img.layer || 0) !== layer) continue;
    const z = getEffectiveZ(img, 'image');
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  for (const s of (state.strokes || [])) {
    if (!s || s.deleted || (s.sheet || 0) !== sheet || (s.layer || 0) !== layer) continue;
    const z = getEffectiveZ(s, 'stroke');
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return {
    minZ: Number.isFinite(minZ) ? minZ : -100,
    maxZ: Number.isFinite(maxZ) ? maxZ : 100,
  };
}

/** Update layer index and/or above-ink z-order on one or more images. */
export function setImageLayerProps(images, { layer = undefined, aboveInk = undefined } = {}) {
  const list = Array.isArray(images) ? images.filter(im => im && !im.deleted) : [];
  if (!list.length) return [];
  const changed = [];
  for (const img of list) {
    let dirty = false;
    if (typeof layer === 'number' && Number.isFinite(layer)) {
      const sheetLayers = getLayersForSheet(img.sheet || 0);
      const clamped = Math.max(0, Math.min(Math.floor(layer), Math.max(0, sheetLayers.length - 1)));
      if ((img.layer || 0) !== clamped) {
        img.layer = clamped;
        dirty = true;
      }
    }
    if (typeof aboveInk === 'boolean') {
      const prev = Boolean(img.aboveInk || img.above_ink);
      const { minZ, maxZ } = layerZExtents(img.sheet || 0, img.layer || 0);
      const targetZ = aboveInk ? Math.max(maxZ + 1, 200) : Math.min(minZ - 1, -100);
      if (prev !== aboveInk || (img.zOrder ?? img.z_order) !== targetZ) {
        img.aboveInk = aboveInk;
        img.above_ink = aboveInk;
        img.zOrder = targetZ;
        img.z_order = targetZ;
        dirty = true;
      }
    }
    if (dirty) changed.push(img);
  }
  if (changed.length) {
    notifyMutation('update_image_layer', { images: changed });
  }
  return changed;
}

/**
 * Unified Front / Back stacking for any mix of selected images, shapes, and
 * strokes within each object's `(sheet, layer)`. Putting a shape behind an
 * image (or an image in front of a shape) on the same layer works immediately
 * and persists across saves.
 */
export function reorderSelectionInLayer({ images = [], strokes = [] } = {}, direction = 'front') {
  const selImgs = Array.isArray(images) ? images.filter(im => im && !im.deleted) : [];
  const selStrokes = Array.isArray(strokes) ? strokes.filter(s => s && !s.deleted) : [];
  if (!selImgs.length && !selStrokes.length) return { images: [], strokes: [] };

  /** @type {Map<string, { sheet: number, layer: number, imgs: any[], strokes: any[] }>} */
  const groups = new Map();
  const addToGroup = (sheet, layer, bucket, item) => {
    const key = `${sheet}:${layer}`;
    let g = groups.get(key);
    if (!g) {
      g = { sheet, layer, imgs: [], strokes: [] };
      groups.set(key, g);
    }
    g[bucket].push(item);
  };
  for (const img of selImgs) addToGroup(img.sheet || 0, img.layer || 0, 'imgs', img);
  for (const s of selStrokes) addToGroup(s.sheet || 0, s.layer || 0, 'strokes', s);

  const changedImgs = [];
  const changedStrokes = [];
  const isFront = direction === 'front' || direction === 'forward';

  for (const g of groups.values()) {
    const { minZ, maxZ } = layerZExtents(g.sheet, g.layer);
    const items = [
      ...g.imgs.map(item => ({ kind: /** @type {'image'} */ ('image'), item, z: getEffectiveZ(item, 'image') })),
      ...g.strokes.map(item => ({ kind: /** @type {'stroke'} */ ('stroke'), item, z: getEffectiveZ(item, 'stroke') })),
    ];
    items.sort((a, b) => a.z - b.z);

    if (isFront) {
      let nextZ = Math.max(maxZ, 100) + 1;
      for (const entry of items) {
        entry.item.zOrder = nextZ;
        entry.item.z_order = nextZ;
        if (entry.kind === 'image') {
          entry.item.aboveInk = true;
          entry.item.above_ink = true;
          changedImgs.push(entry.item);
        } else {
          changedStrokes.push(entry.item);
        }
        nextZ += 1;
      }
    } else {
      let nextZ = Math.min(minZ, -100) - items.length;
      for (const entry of items) {
        entry.item.zOrder = nextZ;
        entry.item.z_order = nextZ;
        if (entry.kind === 'image') {
          entry.item.aboveInk = false;
          entry.item.above_ink = false;
          changedImgs.push(entry.item);
        } else {
          changedStrokes.push(entry.item);
        }
        nextZ += 1;
      }
    }
  }

  if (changedImgs.length && Array.isArray(state.images) && state.images.length > 1) {
    const idSet = new Set(changedImgs.map(im => String(im.id)));
    const rest = state.images.filter(im => !idSet.has(String(im.id)));
    const picked = state.images.filter(im => idSet.has(String(im.id)));
    state.images = isFront ? [...rest, ...picked] : [...picked, ...rest];
  }
  if (changedStrokes.length && Array.isArray(state.strokes) && state.strokes.length > 1) {
    const idSet = new Set(changedStrokes.map(s => String(s.id)));
    const rest = state.strokes.filter(s => !idSet.has(String(s.id)));
    const picked = state.strokes.filter(s => idSet.has(String(s.id)));
    state.strokes = isFront ? [...rest, ...picked] : [...picked, ...rest];
    rebuildStrokesBySheet();
  }

  if (changedImgs.length || changedStrokes.length) {
    notifyMutation('reorder_selection_z', { images: changedImgs, strokes: changedStrokes, direction });
  }
  return { images: changedImgs, strokes: changedStrokes };
}

/** Reorder selected image(s) within `state.images` ('front' | 'back' | 'forward' | 'backward'). */
export function reorderImages(images, direction) {
  const list = Array.isArray(images) ? images.filter(im => im && !im.deleted) : [];
  if (!list.length || !Array.isArray(state.images) || state.images.length < 2) return false;
  const idSet = new Set(list.map(im => String(im.id)));
  let moved = false;

  if (direction === 'front') {
    const rest = state.images.filter(im => !idSet.has(String(im.id)));
    const picked = state.images.filter(im => idSet.has(String(im.id)));
    state.images = [...rest, ...picked];
    moved = true;
  } else if (direction === 'back') {
    const rest = state.images.filter(im => !idSet.has(String(im.id)));
    const picked = state.images.filter(im => idSet.has(String(im.id)));
    state.images = [...picked, ...rest];
    moved = true;
  } else if (direction === 'forward') {
    for (let i = state.images.length - 2; i >= 0; i--) {
      if (idSet.has(String(state.images[i].id)) && !idSet.has(String(state.images[i + 1].id))) {
        const tmp = state.images[i + 1];
        state.images[i + 1] = state.images[i];
        state.images[i] = tmp;
        moved = true;
      }
    }
  } else if (direction === 'backward') {
    for (let i = 1; i < state.images.length; i++) {
      if (idSet.has(String(state.images[i].id)) && !idSet.has(String(state.images[i - 1].id))) {
        const tmp = state.images[i - 1];
        state.images[i - 1] = state.images[i];
        state.images[i] = tmp;
        moved = true;
      }
    }
  }

  if (moved) {
    notifyMutation('reorder_images', { images: list, direction });
  }
  return moved;
}

const SAFE_RASTER_IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,[A-Za-z0-9+/=\s]+$/i;

export function isSafeRasterDataUrl(url, maxLen = 10 * 1024 * 1024) {
  return typeof url === 'string' && url.length > 0 && url.length <= maxLen && SAFE_RASTER_IMAGE_DATA_URL_RE.test(url);
}

export function ensureImageElement(img, onLoaded) {
  if (!img) return null;
  const url = img.dataUrl || img.data_url;
  if (!isSafeRasterDataUrl(url)) return null;
  img.dataUrl = url;
  img.data_url = url;

  if (typeof Image === 'undefined') return null;

  if (!img._el || img._el.src !== url) {
    const el = new Image();
    el.onload = () => {
      if (typeof onLoaded === 'function') {
        onLoaded(img);
      } else {
        emit('requestRedraw', {});
      }
    };
    el.src = url;
    img._el = el;
  }
  return img._el;
}

export function upsertImage(imageObj, { recordHistory = true, isNew = false } = {}) {
  if (!imageObj || !imageObj.id) return;
  if (!state.images) state.images = [];

  imageObj.deleted = false;
  const url = imageObj.dataUrl || imageObj.data_url || '';
  imageObj.dataUrl = url;
  imageObj.data_url = url;
  imageObj.layer = typeof imageObj.layer === 'number' && Number.isFinite(imageObj.layer) ? imageObj.layer : 0;
  imageObj.aboveInk = Boolean(imageObj.aboveInk ?? imageObj.above_ink);
  imageObj.above_ink = imageObj.aboveInk;
  if (imageObj.latex) {
    imageObj.latex = String(imageObj.latex);
    const lc = imageObj.latexColor || imageObj.latex_color || '#111111';
    imageObj.latexColor = lc;
    imageObj.latex_color = lc;
  }
  const vap = imageObj.vectorAp || imageObj.vector_ap || null;
  if (vap) {
    imageObj.vectorAp = vap;
    imageObj.vector_ap = vap;
  }
  ensureImageElement(imageObj);

  const existingIdx = state.images.findIndex(img => String(img.id) === String(imageObj.id));
  if (existingIdx >= 0) {
    state.images[existingIdx] = imageObj;
  } else {
    state.images.push(imageObj);
  }

  if (recordHistory && isNew) {
    history.pushTransaction({
      type: 'add_image',
      image: imageObj,
    });
  }

  notifyMutation('upsert_image', { image: imageObj, isNew });
  return imageObj;
}

export function deleteImage(imageId, { recordHistory = true } = {}) {
  if (!imageId || !state.images) return null;
  const img = state.images.find(im => String(im.id) === String(imageId));
  if (!img || img.deleted) return null;

  img.deleted = true;

  if (recordHistory) {
    history.pushTransaction({
      type: 'delete_image',
      image: img,
    });
  }

  notifyMutation('delete_image', { image: img });
  return img;
}

// ---- Text Note Operations ----

export function upsertTextObject(textObj, { recordHistory = true, isNew = false } = {}) {
  if (!textObj || !textObj.id) return;
  if (!state.textObjects) state.textObjects = [];

  textObj.deleted = false;
  if (!textObj.width || !textObj.height) {
    const fontSize = textObj.fontSize || 16;
    const lines = (textObj.text || '').split('\n');
    let maxLineW = 100;
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.font = noteFont(fontSize, textObj.bold, textObj.italic);
        for (const line of lines) {
          const w = ctx.measureText(line).width;
          if (w > maxLineW) maxLineW = w;
        }
      }
    }
    textObj.width = Math.max(10, maxLineW + 16);
    textObj.height = Math.max(20, lines.length * fontSize * 1.35 + 8);
  }

  const existingIdx = state.textObjects.findIndex(t => String(t.id) === String(textObj.id));
  if (existingIdx >= 0) {
    state.textObjects[existingIdx] = textObj;
  } else {
    state.textObjects.push(textObj);
  }

  if (recordHistory && isNew) {
    history.pushTransaction({
      type: 'add_text_object',
      textObj,
    });
  }

  notifyMutation('upsert_text', { textObj, isNew });
  return textObj;
}

export function deleteTextObject(textId, { recordHistory = true } = {}) {
  if (!textId || !state.textObjects) return null;
  const t = state.textObjects.find(txt => String(txt.id) === String(textId));
  if (!t || t.deleted) return null;

  t.deleted = true;

  if (recordHistory) {
    history.pushTransaction({
      type: 'delete_text_object',
      textObj: t,
    });
  }

  notifyMutation('delete_text', { textObj: t });
  return t;
}

// ---- Multi-Object Batch Insertion, Deletion & Transformations ----

export function addObjectsBatch({ strokes = [], images = [], textObjects = [] }, { recordHistory = true } = {}) {
  if (!state.strokes) state.strokes = [];
  if (!state.images) state.images = [];
  if (!state.textObjects) state.textObjects = [];

  for (const s of strokes) {
    s.deleted = false;
    state.strokes.push(s);
  }
  for (const img of images) {
    img.deleted = false;
    state.images.push(img);
  }
  for (const t of textObjects) {
    t.deleted = false;
    state.textObjects.push(t);
  }

  if (strokes.length) rebuildStrokesBySheet();

  if (recordHistory) {
    history.pushTransaction({
      type: 'add_objects',
      strokes: [...strokes],
      images: [...images],
      textObjects: [...textObjects],
    });
  }

  notifyMutation('add_objects', { strokes, images, textObjects });
  return { strokes, images, textObjects };
}

/**
 * @param {{ strokes?: StrokeRecord[], images?: ImageObject[], textObjects?: TextObject[] }} batch
 * @param {{ recordHistory?: boolean }} [opts]
 */
export function deleteObjectsBatch({ strokes = [], images = [], textObjects = [] }, { recordHistory = true } = {}) {
  const deletedStrokes = [];
  const deletedImages = [];
  const deletedTexts = [];

  for (const s of strokes) {
    if (!s.deleted) {
      s.deleted = true;
      deletedStrokes.push(s);
    }
  }
  for (const img of images) {
    if (!img.deleted) {
      img.deleted = true;
      deletedImages.push(img);
    }
  }
  for (const t of textObjects) {
    if (!t.deleted) {
      t.deleted = true;
      deletedTexts.push(t);
    }
  }

  if (deletedStrokes.length || deletedImages.length || deletedTexts.length) {
    if (deletedStrokes.length) rebuildStrokesBySheet();
    if (recordHistory) {
      history.pushTransaction({
        type: 'delete_objects',
        strokes: deletedStrokes,
        images: deletedImages,
        textObjects: deletedTexts,
      });
    }
    notifyMutation('delete_objects', {
      strokes: deletedStrokes,
      images: deletedImages,
      textObjects: deletedTexts,
    });
  }
}

function snapshotTransformedStroke(s) {
  const snap = {
    id: s.id,
    sheet: s.sheet ?? 0,
    layer: s.layer ?? 0,
    kind: s.kind || s.tool || 'pen',
    rgb: s.rgb || [0, 0, 0],
    base_width: s.base_width || s.baseWidth || 1.6,
    points: s.points.map(p => ({ ...p })),
  };
  if (s.shape) snap.shape = JSON.parse(JSON.stringify(s.shape));
  if (s.textMarkup) snap.textMarkup = JSON.parse(JSON.stringify(s.textMarkup));
  return snap;
}

function snapshotTransformedImage(img) {
  return { id: img.id, sheet: img.sheet ?? 0, layer: img.layer ?? 0, x: img.x, y: img.y, width: img.width, height: img.height };
}

function snapshotTransformedText(t) {
  return { id: t.id, sheet: t.sheet ?? 0, x: t.x, y: t.y, fontSize: t.fontSize, width: t.width, height: t.height };
}

export function applyTransformSnapshot(tx, isUndo) {
  const strokeSnaps = (isUndo ? tx.initialStrokes : tx.finalStrokes) || [];
  const imageSnaps = (isUndo ? tx.initialImages : tx.finalImages) || [];
  const textSnaps = (isUndo ? tx.initialTextObjects : tx.finalTextObjects) || [];

  const updatedStrokes = [];
  for (const snap of strokeSnaps) {
    const s = state.strokes.find(st => st.id === snap.id);
    if (s) {
      s.points = snap.points.map(p => ({ ...p }));
      if (snap.sheet !== undefined) s.sheet = snap.sheet;
      if (snap.layer !== undefined) s.layer = snap.layer;
      if (snap.kind) s.kind = snap.kind;
      if (snap.rgb) s.rgb = snap.rgb;
      if (snap.base_width) s.base_width = snap.base_width;
      if (snap.shape) s.shape = JSON.parse(JSON.stringify(snap.shape));
      if (snap.textMarkup) s.textMarkup = JSON.parse(JSON.stringify(snap.textMarkup));
      else delete s.textMarkup;
      s._cachedPath2D = null;
      if (s.shape && window.Ink && typeof window.Ink.shapeBbox === 'function' && typeof window.Ink.shapeOf === 'function') {
        s.bbox = window.Ink.shapeBbox(window.Ink.shapeOf(s));
      } else if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
        s.bbox = window.Ink.computeStrokeBbox(s.points || [], s.base_width);
      }
      updatedStrokes.push(s);
    } else {
      updatedStrokes.push(snap);
    }
  }
  rebuildStrokesBySheet();

  const updatedImages = [];
  for (const snap of imageSnaps) {
    const img = (state.images || []).find(im => im.id === snap.id);
    if (img) {
      if (snap.sheet !== undefined) img.sheet = snap.sheet;
      if (snap.layer !== undefined) img.layer = snap.layer;
      img.x = snap.x; img.y = snap.y;
      img.width = snap.width; img.height = snap.height;
      updatedImages.push(img);
    } else {
      updatedImages.push(snap);
    }
  }

  const updatedTexts = [];
  for (const snap of textSnaps) {
    const t = (state.textObjects || []).find(txt => txt.id === snap.id);
    if (t) {
      if (snap.sheet !== undefined) t.sheet = snap.sheet;
      t.x = snap.x; t.y = snap.y;
      if (snap.fontSize) {
        t.fontSize = snap.fontSize;
        t.font_size = snap.fontSize;
      }
      if (snap.width) t.width = snap.width;
      if (snap.height) t.height = snap.height;
      updatedTexts.push(t);
    } else {
      updatedTexts.push(snap);
    }
  }

  return { strokes: updatedStrokes, images: updatedImages, textObjects: updatedTexts };
}

export function commitTransform({ initialStrokes = [], initialImages = [], initialTextObjects = [], finalStrokes = [], finalImages = [], finalTextObjects = [] }, { recordHistory = true } = {}) {
  if (recordHistory) {
    history.pushTransaction({
      type: 'transform_objects',
      initialStrokes: initialStrokes.map(snapshotTransformedStroke),
      initialImages: initialImages.map(snapshotTransformedImage),
      initialTextObjects: initialTextObjects.map(snapshotTransformedText),
      finalStrokes: finalStrokes.map(snapshotTransformedStroke),
      finalImages: finalImages.map(snapshotTransformedImage),
      finalTextObjects: finalTextObjects.map(snapshotTransformedText),
    });
  }

  notifyMutation('transform_objects', {
    strokes: state.selectedStrokes,
    images: state.selectedImages,
    textObjects: state.selectedTextObjects,
  });
}
