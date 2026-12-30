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
  activeTool: 'pan',     // 'pan', 'pen', 'highlighter', 'eraser', 'lasso', 'ruler', 'rect', 'ellipse', 'laser', 'text', 'textSelect'
  prevTool: 'pen',        // restored after spring-loaded key release
  lastActiveTool: 'eraser', // previously used tool for Space quick-toggle
  lastUsedTool: 'rect',
  /** @type {string | null} */
  springKey: null,        // which key is spring-held right now
  isSpacePressed: false,  // whether spacebar is currently held down
  /** @type {number | null} */
  spaceDownTime: null,    // performance.now() timestamp when spacebar was pressed
  /** @type {string | null} */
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
      const v = parseFloat(localStorage.getItem('inkwell.pressureGamma') || '');
      return Number.isFinite(v) ? Math.max(0.4, Math.min(2.4, v)) : 1.0;
    } catch (_) {
      return 1.0;
    }
  })(),
  inkSmoothing: (() => {
    try {
      const raw = localStorage.getItem('inkwell.inkSmoothing');
      if (raw === null || raw === '') return 0.55;
      const v = parseFloat(raw);
      return Number.isFinite(v) ? Math.max(0.0, Math.min(1.0, v)) : 0.55;
    } catch (_) {
      return 0.55;
    }
  })(),

  // Document Objects (Authoritative Data Model)
  /** @type {StrokeRecord[]} */
  strokes: [],           // [{id, kind, rgb, base_width, points[], deleted, sheet}, ...]
  /** @type {ImageObject[]} */
  images: [],            // [{id, sheet, x, y, width, height, dataUrl, _el, deleted}, ...]
  /** @type {TextObject[]} */
  textObjects: [],       // [{id, sheet, x, y, text, fontSize, color, bold, italic, width, height, deleted}, ...]
  /** @type {Record<number, any>} */
  pageTextSpans: {},     // { [sheet: number]: [{ text, rect: [x0, y0, x1, y1], page_index }] }
  /** @type {Record<number, any>} */
  pageTextData: {},      // { [sheet: number]: { page_index, text, lines[], chars[], spans[] } }
  /** @type {Record<number, Promise<any>>} */
  pageTextLoading: {},   // { [sheet: number]: Promise<any> }
  pageLayoutEpoch: 0,    // bumped on page insert/delete/reorder/rotate to discard stale async fetches
  useCoalescedEvents: true,
  /** @type {PageInfo[]} */
  pageInfos: [],         // [{page_index, width_pt, height_pt, template?}, ...]
  /** @type {Record<number, any[]>} */
  sheetLayers: {},       // { [sheet: number]: [{ name, visible, locked }] }
  activeLayerIndex: 0,   // active layer index for newly drawn ink strokes
  /** @type {any[]} */
  outline: [],           // hierarchical outline [{ title, page_index, children }]
  /** @type {any[]} */
  bookmarks: [],         // [{ id, page, label, createdAt }]

  // Selection State
  /** @type {StrokeRecord[]} */
  selectedStrokes: [],
  /** @type {ImageObject[]} */
  selectedImages: [],
  /** @type {TextObject[]} */
  selectedTextObjects: [],
  /** @type {any[]} */
  selectedTextSpans: [],
  selectedTextString: '',
  /** @type {any} */
  textSelection: null,   // { sheet, startCharIdx, endCharIdx, text, rects[], chars[] }
  /** @type {any} */
  textSelectAnchor: null, // { sheet, charIndex, time, clickCount }
  /** @type {any} */
  textSelectPending: null, // { sheet, px, py, currentPx, currentPy, time, clickCount, isDown }
  isSelectingText: false,
  /** @type {any} */
  activeTextEditorObj: null,

  // Workspace, Panes & Sheets
  leftSheet: 0,          // active PDF page index for left pane
  rightSheet: 0,         // active PDF page index for right pane
  /** Last page explicitly interacted with or navigated to per pane (used by Alt+N quick insert). */
  lastInteractedSheetByPane: /** @type {{ left: number | null, right: number | null }} */ ({ left: null, right: null }),
  drawingPane: 'left',
  activePane: 'left',
  splitMode: false,
  dpr: 1,
  inkVisible: true,
  continuousScroll: true,
  presentationMode: false,

  // Transient Gesture / Interaction State
  /** @type {any} */
  cur: null,             // current in-progress Stroke instance
  isErasing: false,
  /** @type {'partial' | 'stroke'} */
  eraserMode: (() => {
    try {
      const saved = typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
        ? localStorage.getItem('inkwell.eraserMode')
        : null;
      return saved === 'stroke' ? 'stroke' : 'partial';
    } catch (_) {
      return 'partial';
    }
  })(),
  eraserRadius: (() => {
    try {
      const raw = typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
        ? localStorage.getItem('inkwell.eraserRadius')
        : null;
      const n = raw != null ? parseFloat(raw) : NaN;
      return Number.isFinite(n) ? Math.max(4, Math.min(48, n)) : 14;
    } catch (_) {
      return 14;
    }
  })(),
  /** @type {any} */
  handDownPt: null,
  /** @type {any} */
  handStartWorldPt: null,
  /** @type {any} */
  shapeAnchor: null,
  /** @type {any} */
  shapeStart: null,
  /** @type {any} */
  shapeEnd: null,
  /** @type {any} */
  _lastShapeWorldPt: null,
  /** @type {string | null} */
  shapeKind: null,       // 'rect' | 'ellipse' | 'line'
  /** @type {number[][] | null} */
  lassoPath: null,       // [[wx, wy], ...] for freeform lasso polygon
  /** @type {string | null} */
  transformMode: null,   // 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
  /** @type {any} */
  transformStartPt: null,
  /** @type {any} */
  transformInitialBounds: null,
  /** @type {any} */
  transformInitialStrokes: null,
  /** @type {any} */
  transformInitialImages: null,
  /** @type {any} */
  transformInitialTextObjects: null,
  transformHasMoved: false,
  transformDuplicate: false,
  /** @type {any} */
  _lastLassoWorldPt: null,
  /** @type {string | null} */
  _lastLassoPane: null,
  /** @type {any} */
  laserPos: null,
  /** @type {any} */
  laserTimer: null,
  /** @type {any[]} */
  laserPoints: [],
  /** @type {any} */
  streamline: null,

  // Smart Ink — hold still at the end of a freehand stroke to snap to a shape
  smartShapeHoldEnabled: (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function')
    ? localStorage.getItem('inkwell.smartShapeHold') !== '0'
    : true,
  /** @type {any} */
  holdSnappedShape: null,  // { kind, corners, anchor } while a snap preview is live
  /** @type {any} */
  preSnapRawPts: null,     // raw samples kept for Esc / continue-drawing revert

  // Document Navigation & Welcome State
  /** @type {any[]} */
  recentFiles: [],
  isWelcomeMode: true,

  // Drawers & Navigation
  /** @type {string | null} */
  activeDrawer: null,    // 'thumbnails' | 'outline' | 'bookmarks' | 'search' | 'docinfo' | 'layers' | 'settings'
  /** @type {any[]} */
  navHistory: [],
  navIndex: -1,

  // Search
  searchQuery: '',
  /** @type {any[]} */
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
  /** @type {any} */
  mergeHighlight: null,
  /** @type {number | null} */
  lastSavedAt: null,

  // Wave 4B: Hyperlinks, Page Layout Mode, and Tablet Pane Lock (F8)
  /** @type {Record<number, any[]>} */
  pageLinks: {},         // { [sheet]: Array<{ page_index, rect, uri, target_page }> }
  /** @type {any} */
  hoveredLink: null,     // { sheet, rect, uri, target_page }
  layoutMode: (typeof localStorage !== 'undefined' && ['continuous', 'single', 'facing'].includes(localStorage.getItem('inkwell.layoutMode') || ''))
    ? (localStorage.getItem('inkwell.layoutMode') || 'continuous')
    : 'continuous',
  tabletPaneLock: typeof localStorage !== 'undefined' && localStorage.getItem('inkwell.tabletPaneLock') === '1',

  // Wave 2B & Wave 3: Multi-PDF session id & Huion H640P tilt / remappable barrel buttons
  /** @type {string | null} */
  activeSessionId: 'primary',
  /** @type {string | null} */
  currentDocPath: null,
  /** @type {string | null} */
  currentDocTitle: null,
  stylusButton1Action: (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' && ['eraser', 'lasso', 'pan', 'none'].includes(localStorage.getItem('inkwell.stylusBtn1') || ''))
    ? (localStorage.getItem('inkwell.stylusBtn1') || 'eraser')
    : 'eraser',
  stylusButton2Action: (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function' && ['eraser', 'lasso', 'pan', 'none'].includes(localStorage.getItem('inkwell.stylusBtn2') || ''))
    ? (localStorage.getItem('inkwell.stylusBtn2') || 'lasso')
    : 'lasso',
  /** @type {any} */
  _strokesBySheet: null,
  /** @type {any} */
  _strokesById: null,
  stylusTiltX: 0,
  stylusTiltY: 0,
  /** @type {string | null} */
  nativeStylusBackend: null,
  /** @type {string} */
  nativeStylusPath: '',
  /** @type {string} */
  annotAuthor: (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function')
    ? (localStorage.getItem('inkwell.annotAuthor') || '')
    : '',
};
