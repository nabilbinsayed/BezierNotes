/* ============================================================================
 * core/state.js — Central document, workspace, and UI state for Inkwell
 * ========================================================================== */

export const $ = id => document.getElementById(id);
/** @returns {HTMLInputElement | null} */
export const $input = id => /** @type {HTMLInputElement | null} */ (document.getElementById(id));
/** @returns {HTMLSelectElement | null} */
export const $select = id => /** @type {HTMLSelectElement | null} */ (document.getElementById(id));
/** @returns {HTMLCanvasElement | null} */
export const $canvas = id => /** @type {HTMLCanvasElement | null} */ (document.getElementById(id));

export function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Lightweight Notification Event Emitter (strictly for UI notifications, not business control flow)
const _listeners = new Map();

export function on(event, callback) {
  if (!_listeners.has(event)) {
    _listeners.set(event, new Set());
  }
  _listeners.get(event).add(callback);
  return () => off(event, callback);
}

export function off(event, callback) {
  const set = _listeners.get(event);
  if (set) {
    set.delete(callback);
    if (set.size === 0) _listeners.delete(event);
  }
}

export function emit(event, data) {
  const set = _listeners.get(event);
  if (set) {
    for (const cb of set) {
      try {
        cb(data);
      } catch (err) {
        console.error(`[inkwell/state] Error in event listener for '${event}':`, err);
      }
    }
  }
}

export function emitZoomChanged(vp) {
  if (!vp) return;
  const z = vp.splitMode && vp.activePane === 'right' ? vp.rightZoom : vp.zoom;
  emit('zoomChanged', { zoom: z });
}

let _lastToastAt = 0;
export function warnDurability(message) {
  const now = Date.now();
  if (now - _lastToastAt < 4000) return; // dedupe storms
  _lastToastAt = now;
  emit('toast', { message, type: 'error' });
}

export const state = {
  // Tool Modes & Properties
  activeTool: 'pen',     // 'pen', 'highlighter', 'eraser', 'lasso', 'ruler', 'rect', 'ellipse', 'laser', 'text', 'textSelect', 'pan'
  prevTool: 'pen',        // restored after spring-loaded key release
  lastActiveTool: 'eraser', // previously used tool for Space quick-toggle
  lastUsedTool: 'rect',
  springKey: null,        // which key is spring-held right now
  isSpacePressed: false,  // whether spacebar is currently held down
  spaceDownTime: null,    // performance.now() timestamp when spacebar was pressed
  spaceToolBefore: null,  // activeTool prior to spacebar hold
  spaceDidPan: false,     // whether user dragged/panned while spacebar was held
  color: [0.08, 0.09, 0.14],
  penColor: [0.08, 0.09, 0.14],
  highlighterColor: [0.99, 0.93, 0.28],
  textColor: '#141724',
  shapesColor: [0.08, 0.09, 0.14],
  penWidth: 3.0,
  highlighterWidth: 16.0,
  baseWidth: 3.0,
  pressureGamma: (() => {
    try {
      const v = parseFloat(localStorage.getItem('inkwell.pressureGamma'));
      return Number.isFinite(v) ? Math.max(0.4, Math.min(2.4, v)) : 1.0;
    } catch (_) {
      return 1.0;
    }
  })(),

  // Document Objects (Authoritative Data Model)
  strokes: [],           // [{id, kind, rgb, base_width, points[], deleted, sheet}, ...]
  images: [],            // [{id, sheet, x, y, width, height, dataUrl, _el, deleted}, ...]
  textObjects: [],       // [{id, sheet, x, y, text, fontSize, color, bold, italic, width, height, deleted}, ...]
  pageTextSpans: {},     // { [sheet: number]: [{ text, rect: [x0, y0, x1, y1], page_index }] }
  pageTextData: {},      // { [sheet: number]: { page_index, text, lines[], chars[], spans[] } }
  pageTextLoading: {},   // { [sheet: number]: Promise<any> }
  pageInfos: [],         // [{page_index, width_pt, height_pt, template?}, ...]
  sheetLayers: {},       // { [sheet: number]: [{ name, visible, locked }] }
  activeLayerIndex: 0,   // active layer index for newly drawn ink strokes
  outline: [],           // hierarchical outline [{ title, page_index, children }]
  bookmarks: [],         // [{ id, page, label, createdAt }]

  // Selection State
  selectedStrokes: [],
  selectedImages: [],
  selectedTextObjects: [],
  selectedTextSpans: [],
  selectedTextString: '',
  textSelection: null,   // { sheet, startCharIdx, endCharIdx, text, rects[], chars[] }
  textSelectAnchor: null, // { sheet, charIndex, time, clickCount }
  textSelectPending: null, // { sheet, px, py, currentPx, currentPy, time, clickCount, isDown }
  isSelectingText: false,
  activeTextEditorObj: null,

  // Workspace, Panes & Sheets
  leftSheet: 0,          // active PDF page index for left pane
  rightSheet: 0,         // active PDF page index for right pane
  drawingPane: 'left',
  activePane: 'left',
  splitMode: false,
  dpr: 1,
  inkVisible: true,
  continuousScroll: true,
  presentationMode: false,

  // Transient Gesture / Interaction State
  cur: null,             // current in-progress Stroke instance
  isErasing: false,
  eraserMode: 'stroke',  // 'stroke' (whole stroke) | 'partial' (segment split)
  eraserRadius: 12,      // partial-eraser disc radius in points
  handDownPt: null,
  handStartWorldPt: null,
  shapeStart: null,
  shapeEnd: null,
  shapeKind: null,       // 'rect' | 'ellipse' | 'line'
  lassoPath: null,       // [[wx, wy], ...] for freeform lasso polygon
  transformMode: null,   // 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
  transformStartPt: null,
  transformInitialBounds: null,
  transformInitialStrokes: null,
  transformInitialImages: null,
  transformInitialTextObjects: null,
  laserPos: null,
  laserTimer: null,
  laserPoints: [],
  streamline: null,

  // Smart Ink — hold still at the end of a freehand stroke to snap to a shape
  smartShapeHoldEnabled: (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function')
    ? localStorage.getItem('inkwell.smartShapeHold') !== '0'
    : true,
  holdSnappedShape: null,  // { kind, corners, anchor } while a snap preview is live
  preSnapRawPts: null,     // raw samples kept for Esc / continue-drawing revert

  // Document Navigation & Welcome State
  recentFiles: [],
  isWelcomeMode: true,

  // Drawers & Navigation
  activeDrawer: null,    // 'thumbnails' | 'outline' | 'bookmarks' | 'search' | 'docinfo' | 'layers' | 'settings'
  navHistory: [],
  navIndex: -1,

  // Search
  searchQuery: '',
  searchResults: [],
  activeSearchMatch: 0,
  isSearching: false,

  // Persistence & Save State (History stacks moved to history.js)
  isDirty: false,
  inkLocked: false,
  inkLockedReason: '',
  isSaving: false,
  // Policy-driven autosave (Plan 090, app/autosave.js); set at startup.
  autosaveEnabled: true,
  // Incremented by every document mutation; a save leaves the document dirty
  // when it moved while the save was running.
  editSeq: 0,
  // Incremented on every document switch (setDocument) so late async results
  // from an earlier document cannot land in the new one.
  docGeneration: 0,
  // The open file changed on disk and the user has not yet chosen Reload /
  // Keep mine / Save a copy: no autosave may overwrite it meanwhile.
  externalChangePending: false,
  // Incoming ink highlighted briefly after a merge (Plan 092): { ids: Set, until }.
  mergeHighlight: null,
  lastSavedAt: null,

  // Wave 4B: Hyperlinks, Page Layout Mode, and Tablet Pane Lock (F8)
  pageLinks: {},         // { [sheet]: Array<{ page_index, rect, uri, target_page }> }
  hoveredLink: null,     // { sheet, rect, uri, target_page }
  layoutMode: (typeof localStorage !== 'undefined' && ['continuous', 'single', 'facing'].includes(localStorage.getItem('inkwell.layoutMode')))
    ? localStorage.getItem('inkwell.layoutMode')
    : 'continuous',
  tabletPaneLock: typeof localStorage !== 'undefined' && localStorage.getItem('inkwell.tabletPaneLock') === '1',

  // Wave 2B & Wave 3: Multi-PDF session id & Huion H640P tilt / remappable barrel buttons
  activeSessionId: 'primary',
  currentDocPath: null,
  currentDocTitle: null,
  stylusButton1Action: (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' && ['eraser', 'lasso', 'pan', 'none'].includes(localStorage.getItem('inkwell.stylusBtn1')))
    ? localStorage.getItem('inkwell.stylusBtn1')
    : 'eraser',
  stylusButton2Action: (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' && ['eraser', 'lasso', 'pan', 'none'].includes(localStorage.getItem('inkwell.stylusBtn2')))
    ? localStorage.getItem('inkwell.stylusBtn2')
    : 'lasso',
  stylusTiltX: 0,
  stylusTiltY: 0,
};
