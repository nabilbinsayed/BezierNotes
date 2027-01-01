/* ============================================================================
 * core/document.js — Authoritative Document Domain Operations (Barrel Facade)
 * Owns document mutations (strokes, images, text, pages) and transaction records.
 * Does not own Tauri IPC transport or rendering logic directly.
 * ========================================================================== */

export {
  setMutationListener,
  rebuildStrokesBySheet,
  getStrokesForSheet,
} from './document/mutations.js';

export {
  addStroke,
  deleteStrokes,
  replaceStrokesWithFragments,
  replaceStrokeWithFragments,
  clearPageInk,
  restyleShapes,
  recolorSelection,
  convertStrokesToShapes,
  setStrokesLayer,
  reorderStrokes,
  replaceAnnotations,
} from './document/strokes.js';

export {
  ensureImageElement,
  isImageInteractable,
  getEffectiveZ,
  setImageLayerProps,
  reorderSelectionInLayer,
  reorderImages,
  upsertImage,
  deleteImage,
  upsertTextObject,
  deleteTextObject,
  addObjectsBatch,
  deleteObjectsBatch,
  commitTransform,
} from './document/objects.js';

export {
  getLayersForSheet,
  getActiveLayerIndex,
  isLayerVisible,
  isLayerLocked,
  isStrokeInteractable,
  setActiveLayer,
  addLayer,
  renameLayer,
  toggleLayerVisibility,
  toggleLayerLock,
  reorderLayer,
  deleteLayer,
} from './document/layers.js';

export {
  setDocument,
  insertPageAtIndex,
  insertPage,
  duplicatePageAtIndex,
  deletePageAtIndex,
  reorderPageAtIndex,
  rotatePageAtIndex,
  expandPageMarginAtIndex,
} from './document/pages.js';

export {
  performUndo,
  performRedo,
} from './document/undo-redo.js';
