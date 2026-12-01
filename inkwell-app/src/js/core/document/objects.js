/* ============================================================================
 * core/document/objects.js — Image, Text Note, Batch & Transform Operations
 * ========================================================================== */

import { state, emit } from '../state.js';
import * as history from '../history.js';
import { noteFont } from '../note-font.js';
import { notifyMutation, rebuildStrokesBySheet } from './mutations.js';

export function ensureImageElement(img, onLoaded) {
  if (!img) return null;
  const url = img.dataUrl || img.data_url;
  if (!url) return null;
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
    kind: s.kind || s.tool || 'pen',
    rgb: s.rgb || [0, 0, 0],
    base_width: s.base_width || s.baseWidth || 1.6,
    points: s.points.map(p => ({ ...p })),
  };
  if (s.shape) snap.shape = JSON.parse(JSON.stringify(s.shape));
  return snap;
}

function snapshotTransformedImage(img) {
  return { id: img.id, sheet: img.sheet ?? 0, x: img.x, y: img.y, width: img.width, height: img.height };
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
      if (snap.kind) s.kind = snap.kind;
      if (snap.rgb) s.rgb = snap.rgb;
      if (snap.base_width) s.base_width = snap.base_width;
      if (snap.shape) s.shape = JSON.parse(JSON.stringify(snap.shape));
      s._cachedPath2D = null;
      if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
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
