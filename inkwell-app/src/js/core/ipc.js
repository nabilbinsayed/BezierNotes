/* ============================================================================
 * core/ipc.js — Tauri v2 Backend Transport & Bridge for Inkwell
 * Bridges JavaScript frontend to Rust backend commands and WAL journaler.
 * Keeps Tauri-specific invocation logic isolated from other domain modules.
 * ========================================================================== */

import { state, warnDurability } from './state.js';
import { isShape, toBackendShape } from './shapes-model.js';

export function getInvoke() {
  if (typeof window === 'undefined') return null;
  if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
    return window.__TAURI__.core.invoke;
  }
  if (window.__TAURI__ && window.__TAURI__.invoke) {
    return window.__TAURI__.invoke;
  }
  if (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke) {
    return window.__TAURI_INTERNALS__.invoke;
  }
  return null;
}

export async function invokeTauri(command, args = {}) {
  const invoke = getInvoke();
  if (!invoke) {
    // Graceful fallback for non-Tauri / test environments
    return null;
  }
  return await invoke(command, args);
}

// ---- Document File Operations ----

/**
 * @param {string} pathStr
 * @param {{restoreShelved?: boolean, password?: string | null, newSession?: boolean, docId?: string | null, isRecoveredBlank?: boolean}} [options]
 *   restoreShelved brings back the changes set aside by "Don't Save" on the last quit (Plan 090).
 */
export async function openPdf(pathStr, { restoreShelved = false, password = null, newSession = false, docId = null, isRecoveredBlank = false } = {}) {
  return await invokeTauri('open_pdf', { pathStr, restoreShelved, password, newSession, docId, isRecoveredBlank });
}

/**
 * Return sessions that should be automatically restored after an unexpected crash.
 * @returns {Promise<Array<{session_id: string, path: string, title: string, is_blank: boolean, is_dirty: boolean, active: boolean, wal_path: string}>>}
 */
export async function getCrashRecoverySessions() {
  if (!getInvoke()) return [];
  const res = await invokeTauri('get_crash_recovery_sessions');
  return Array.isArray(res) ? res : [];
}

// ---- Journal sequence numbers (Plan 090) ----
// Every journalled mutation is numbered here, after the JS state already holds
// it. A save sends the number its snapshot reflects, and the backend trims
// only journal records at or below it, so edits made while a save runs stay
// recoverable whatever order the IPC calls arrive in.
let journalSeq = 0;

function nextJournalSeq() {
  journalSeq += 1;
  return journalSeq;
}

/** The newest journal sequence number handed out so far. */
export function currentJournalSeq() {
  return journalSeq;
}

/** Seed the sequence counter from the backend after opening or webview reload (Plan 101). */
export function seedJournalSeq(base) {
  if (Number.isFinite(base) && base > journalSeq) {
    journalSeq = base;
  }
}

export async function openPdfDialog({ newSession = false, docId = null } = {}) {
  return await invokeTauri('open_pdf_dialog', { newSession, docId });
}

export async function openPdfBytes(name, bytes, password = null, { newSession = false, docId = null } = {}) {
  return await invokeTauri('open_pdf_bytes', { name, bytes, password, newSession, docId });
}

export async function closeDocument(docId = null) {
  return await invokeTauri('close_document', { docId });
}

export async function setActiveSession(docId) {
  if (!docId || !getInvoke()) return docId;
  return await invokeTauri('set_active_session', { docId });
}

export async function closeSession(docId) {
  if (!docId || !getInvoke()) return null;
  return await invokeTauri('close_session', { docId });
}

export async function getDocumentInfo(docId = null) {
  return await invokeTauri('get_document_info', { docId });
}

export function buildSavePayload(strokes, images, texts, sourceState = state) {
  const src = sourceState || state;
  const all = strokes || [];
  const payload = {
    // Plan 095: shapes travel separately, as the backend's ShapeObjects
    shapes: all.filter(s => isShape(s) && !s.deleted).map(toBackendShape),
    strokes: all.filter(s => !isShape(s)).map(s => ({
      id: String(s.id),
      kind: s.kind || 'pen',
      rgb: s.rgb || [0.08, 0.09, 0.14],
      base_width: s.base_width || 1.6,
      gamma: s.gamma != null ? s.gamma : (s.kind === 'highlighter' ? 1.0 : (state.pressureGamma || 1.0)),
      sheet: s.sheet || 0,
      deleted: !!s.deleted,
      layer: s.layer || 0,
      z_order: typeof (s.zOrder ?? s.z_order) === 'number' && Number.isFinite(s.zOrder ?? s.z_order)
        ? Math.trunc(s.zOrder ?? s.z_order)
        : null,
      text_markup: s.textMarkup || s.text_markup || null,
      points: (s.points || []).map(p => ({
        x: p.x !== undefined ? p.x : (p[0] !== undefined ? p[0] : 0),
        y: p.y !== undefined ? p.y : (p[1] !== undefined ? p[1] : 0),
        w: p.w ?? (p.p !== undefined ? p.p : (p[2] !== undefined ? p[2] : 0.5)),
        p: p.p !== undefined ? p.p : (p[2] !== undefined ? p[2] : 0.5),
        t: p.t !== undefined ? p.t : (p[3] !== undefined ? p[3] : 0),
      })),
    })),
    images: (images || []).filter(img => img && !img.deleted).map(img => ({
      id: String(img.id),
      sheet: img.sheet || 0,
      x: img.x || 0,
      y: img.y || 0,
      width: img.width || 0,
      height: img.height || 0,
      data_url: img.dataUrl || img.data_url || '',
      layer: img.layer || 0,
      above_ink: !!(img.aboveInk || img.above_ink),
      z_order: typeof (img.zOrder ?? img.z_order) === 'number' && Number.isFinite(img.zOrder ?? img.z_order)
        ? Math.trunc(img.zOrder ?? img.z_order)
        : null,
      latex: img.latex || null,
      latex_color: img.latexColor || img.latex_color || null,
      vector_ap: img.vectorAp || img.vector_ap || null,
    })),
    texts: (texts || []).filter(t => !t.deleted).map(t => ({
      id: String(t.id),
      sheet: t.sheet || 0,
      x: t.x || 0,
      y: t.y || 0,
      text: t.text || '',
      font_size: t.fontSize || t.font_size || 16,
      color: t.color || '#141724',
      bold: !!t.bold,
      italic: !!t.italic,
      width: t.width || 120,
      height: t.height || 30,
    })),
    bookmarks: (src.bookmarks || []).map(b => ({
      id: String(b.id),
      page: Number(b.page) || 0,
      label: String(b.label || ''),
      created_at: Number(b.createdAt || b.created_at || 0),
    })),
    layers: (() => {
      const sheetCount = Math.max((src.pageInfos || []).length, 1);
      return Array.from({ length: sheetCount }, (_, i) => {
        const list = (src.sheetLayers && Array.isArray(src.sheetLayers[i]) && src.sheetLayers[i].length > 0)
          ? src.sheetLayers[i]
          : [{ name: 'Ink', visible: true, locked: false }];
        return list.map(l => ({
          name: String(l?.name || 'Ink'),
          visible: l?.visible !== false,
          locked: !!l?.locked,
        }));
      });
    })(),
    authorName: (state.annotAuthor && state.annotAuthor.trim()) ? state.annotAuthor.trim() : null,
    pageTemplates: (src.pageInfos || []).map(pi =>
      (pi && !pi.canvas && pi.template && pi.template !== 'blank') ? String(pi.template) : null
    ),
  };
  return payload;
}

/**
 * Save the session. `journalSeq` must be read when the payload is built
 * (it is, synchronously, below). `defaultName` prefills the Save As dialog.
 */
export async function savePdf(pathStr, strokes, images, texts, { defaultName = null, docId = null, sourceState = state } = {}) {
  const payload = buildSavePayload(strokes, images, texts, sourceState);
  payload.journalSeq = journalSeq;
  payload.docId = docId || state.activeSessionId || null;
  if (!pathStr) {
    return await invokeTauri('save_pdf_dialog', { ...payload, defaultName });
  }
  return await invokeTauri('save_pdf', { outPathStr: pathStr, ...payload });
}

export async function unlockEncryptedDocument(docId = null) {
  return await invokeTauri('unlock_encrypted_document', {
    docId: docId || state.activeSessionId || null,
  });
}

/**
 * @param {{
 *   outPathStr?: string | null,
 *   userPassword: string,
 *   ownerPassword?: string | null,
 *   strokes: any[],
 *   images: any[],
 *   texts: any[],
 *   defaultName?: string | null,
 *   docId?: string | null,
 * }} options
 */
export async function saveReencryptedPdf({
  outPathStr = null,
  userPassword,
  ownerPassword = null,
  strokes,
  images,
  texts,
  defaultName = null,
  docId = null,
}) {
  const payload = buildSavePayload(strokes, images, texts);
  return await invokeTauri('save_reencrypted_pdf', {
    outPathStr,
    userPassword,
    ownerPassword,
    images: payload.images,
    strokes: payload.strokes,
    texts: payload.texts,
    bookmarks: payload.bookmarks,
    shapes: payload.shapes,
    layers: payload.layers,
    authorName: payload.authorName,
    defaultName,
    docId: docId || state.activeSessionId || null,
  });
}

/** Conflict copies of the open file left by sync clients (Plan 092), newest first. */
export async function findConflictSiblings() {
  const docId = state.activeSessionId || null;
  return await invokeTauri('find_conflict_siblings', { docId });
}

/** What merging `otherPath` (null = the open file as it is on disk) would do. */
export async function previewMerge(otherPath) {
  const docId = state.activeSessionId || null;
  const payload = buildSavePayload(state.strokes, state.images, state.textObjects);
  return await invokeTauri('preview_merge', { otherPath: otherPath || null, docId, ...payload });
}

/** Merge it into the session; `takeOurs`/`takeTheirs` flip notes edited on both sides. */
export async function applyMerge(otherPath, { takeOurs = [], takeTheirs = [] } = {}) {
  const docId = state.activeSessionId || null;
  const payload = buildSavePayload(state.strokes, state.images, state.textObjects);
  return await invokeTauri('apply_merge', { otherPath: otherPath || null, takeOurs, takeTheirs, docId, ...payload });
}

/** Move a merged conflict copy to the OS trash. */
export async function trashConflictCopy(path) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('trash_conflict_copy', { path, docId });
}

/** Journal a shape created/edited ('upsert', with its ShapeObject) or deleted ('remove'). */
export async function journalShapeMutation(op, shape, shapeId = null) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('journal_shape_mutation', {
    op, shape: shape || null, shapeId: shapeId || (shape ? shape.id : null), seq: nextJournalSeq(), docId,
  });
}

/** The auto-updater's status: { configured, current, available, notes } (Plan 098). */
export async function checkForUpdate() {
  return await invokeTauri('check_for_update', {});
}

/** Download, verify and install the available update, then restart. */
export async function installUpdate() {
  return await invokeTauri('install_update', {});
}

/** Append an error to the local crash log (Plan 098). */
export async function logFrontendError(message, source = null) {
  return await invokeTauri('log_frontend_error', { message, source });
}

/** Open the folder holding the local logs; resolves to its path. */
export async function openLogsFolder() {
  return await invokeTauri('open_logs_folder', {});
}

/** Version, OS, PDFium and log location, for bug reports. */
export async function diagnosticInfo() {
  return await invokeTauri('diagnostic_info', {});
}

/** Append or insert an infinite canvas page (Plan 097 / Wave 0); returns its page info. */
export async function addCanvasPage(index = null) {
  const docId = state.activeSessionId || null;
  const args = { seq: nextJournalSeq(), docId };
  if (index !== null && index !== undefined) args.index = index;
  return await invokeTauri('add_canvas_page', args);
}

/** The open PDF's form fields (Plan 096). */
export async function getFormFields() {
  const docId = state.activeSessionId || null;
  return await invokeTauri('get_form_fields', { docId });
}

/** Set a form field's value (journalled; written into the PDF at the next save). */
export async function setFormValue(name, value) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('set_form_value', { name, value, seq: nextJournalSeq(), docId });
}

/**
 * Plan 113: Repack & compact the active PDF to a new file via dialog.
 * @param {{strokes?: any[], images?: any[], texts?: any[]}} [options]
 */
export async function compactPdfDialog({ strokes, images, texts } = {}) {
  const docId = state.activeSessionId || null;
  const payload = buildSavePayload(
    strokes || state.strokes,
    images || state.images,
    texts || state.textObjects,
  );
  return await invokeTauri('compact_pdf_dialog', { ...payload, docId });
}

/**
 * Export a crisp vector flattened PDF to a private scratch file and open it for system printing.
 * @param {{strokes?: any[], images?: any[], texts?: any[]}} [options]
 */
export async function printPdfSystem({ strokes, images, texts } = {}) {
  const docId = state.activeSessionId || null;
  const payload = buildSavePayload(
    strokes || state.strokes,
    images || state.images,
    texts || state.textObjects,
  );
  return await invokeTauri('print_pdf_system', {
    images: payload.images,
    strokes: payload.strokes,
    texts: payload.texts,
    bookmarks: payload.bookmarks,
    shapes: payload.shapes,
    layers: payload.layers,
    pageTemplates: payload.pageTemplates,
    authorName: payload.authorName,
    docId,
  });
}

/** Ask the backend's FlushPolicy whether to autosave now; returns a reason or null. */
export async function autosaveTick(dirty, sinceInputS, sinceFlushS, focusLost) {
  return await invokeTauri('autosave_tick', { dirty, sinceInputS, sinceFlushS, focusLost });
}

/**
 * Export a copy of the document with optional page subsetting and flattening.
 * Never mutates the live session's PDF bytes, path or WAL on the backend.
 * @param {{selectedPages?: number[]|null, flatten?: boolean, strokes?: any[], images?: any[], texts?: any[]}} options
 */
export async function exportPdfCustom({ selectedPages = null, flatten = false, strokes, images, texts } = {}) {
  const payload = buildSavePayload(
    strokes || state.strokes,
    images || state.images,
    texts || state.textObjects,
  );
  return await invokeTauri('export_pdf_custom_dialog', {
    ...payload,
    selectedPages: Array.isArray(selectedPages) && selectedPages.length ? selectedPages : null,
    flatten: !!flatten,
    docId: state.activeSessionId || null,
  });
}

export async function exportOriginalPdfDialog() {
  return await invokeTauri('export_original_pdf_dialog', {
    docId: state.activeSessionId || null,
  });
}

/**
 * Merge 2+ PDF files from disk (or append 1+ PDFs to the active document when
 * `includeCurrent` is true) into a new standard PDF.
 * @param {{includeCurrent?: boolean, strokes?: any[], images?: any[], texts?: any[]}} options
 */
export async function mergePdfsDialog({ includeCurrent = false, strokes, images, texts } = {}) {
  const args = {
    includeCurrent: !!includeCurrent,
    docId: includeCurrent ? (state.activeSessionId || null) : null,
  };
  if (includeCurrent) {
    Object.assign(
      args,
      buildSavePayload(
        strokes || state.strokes,
        images || state.images,
        texts || state.textObjects,
      ),
    );
  }
  return await invokeTauri('merge_pdfs_dialog', args);
}

/** Open multi-PDF picker and return cover thumbnail previews + metadata. */
export async function pickPdfFilesWithPreviews() {
  return await invokeTauri('pick_pdf_files_with_previews', {});
}

/** Build cover thumbnail previews + metadata for dropped local PDF paths. */
export async function inspectPdfPathsWithPreviews(paths) {
  return await invokeTauri('inspect_pdf_paths_with_previews', {
    paths: Array.isArray(paths) ? paths : [],
  });
}

/** Fetch best-effort page-1 cover thumbnails for Home Page recent PDFs. */
export async function getRecentPdfThumbnails(paths, maxPx = 280) {
  try {
    const res = await invokeTauri('get_recent_pdf_thumbnails', {
      paths: Array.isArray(paths) ? paths : [],
      maxPx,
    });
    return Array.isArray(res) ? res : [];
  } catch (_) {
    return [];
  }
}

/** Return cover thumbnail preview + page count for the currently open session document. */
export async function inspectCurrentPdfPreview() {
  return await invokeTauri('inspect_current_pdf_preview', {
    docId: state.activeSessionId || null,
  });
}

/**
 * Merge an ordered list of PDF sources (each `{ kind: 'current'|'path', path?, pageRange? }`)
 * into a new standard PDF.
 * @param {{items: Array<{kind: string, path?: string|null, pageRange?: string|null}>, strokes?: any[], images?: any[], texts?: any[]}} options
 */
export async function mergeOrderedPdfsDialog({ items, strokes, images, texts }) {
  const hasCurrent = Array.isArray(items) && items.some(it => it && it.kind === 'current');
  const args = {
    items: Array.isArray(items) ? items : [],
    docId: hasCurrent ? (state.activeSessionId || null) : null,
  };
  if (hasCurrent) {
    Object.assign(
      args,
      buildSavePayload(
        strokes || state.strokes,
        images || state.images,
        texts || state.textObjects,
      ),
    );
  }
  return await invokeTauri('merge_ordered_pdfs_dialog', args);
}

/** Open multi-image picker and return dimensions + crisp thumbnails. */
export async function pickImageFilesWithPreviews() {
  return await invokeTauri('pick_image_files_with_previews', {});
}

/** Build dimensions + crisp thumbnails for dropped local image paths. */
export async function inspectImagePathsWithPreviews(paths) {
  return await invokeTauri('inspect_image_paths_with_previews', {
    paths: Array.isArray(paths) ? paths : [],
  });
}

/**
 * Build a multi-page PDF from ordered images with per-image rotation and page layout mode.
 * @param {{items: Array<{path: string, rotateDeg?: number}>, pageMode?: string}} options
 */
export async function imagesToPdfOrderedDialog({ items, pageMode = 'fit-image' }) {
  return await invokeTauri('images_to_pdf_ordered_dialog', {
    items: Array.isArray(items) ? items : [],
    pageMode,
  });
}

/** Convert 1+ PNG/JPEG images from disk into a multi-page standard PDF. */
export async function imagesToPdfDialog() {
  return await invokeTauri('images_to_pdf_dialog', {});
}

/** Convert dropped PNG/JPEG image paths into a multi-page standard PDF. */
export async function imagesToPdfFromPathsDialog(paths) {
  return await invokeTauri('images_to_pdf_from_paths_dialog', { paths: Array.isArray(paths) ? paths : [] });
}

/** Read a dropped local raster image as a base64 data URL for insertion onto the active page. */
export async function readDroppedImageDataUrl(path) {
  return await invokeTauri('read_dropped_image_data_url', { path });
}

/**
 * Export selected pages (or all pages) of the active document as PNG image(s).
 * @param {{selectedPages?: number[]|null, dpi?: number, strokes?: any[], images?: any[], texts?: any[]}} options
 */
export async function exportPagesPngDialog({ selectedPages = null, dpi = 200, strokes, images, texts } = {}) {
  const payload = buildSavePayload(
    strokes || state.strokes,
    images || state.images,
    texts || state.textObjects,
  );
  return await invokeTauri('export_pages_png_dialog', {
    ...payload,
    selectedPages: Array.isArray(selectedPages) && selectedPages.length ? selectedPages : null,
    dpi: Number.isFinite(Number(dpi)) ? Number(dpi) : 200,
    docId: state.activeSessionId || null,
  });
}

/**
 * Split selected pages (or all pages) into individual 1-page PDF files in a chosen folder.
 * @param {{selectedPages?: number[]|null, flatten?: boolean, strokes?: any[], images?: any[], texts?: any[]}} options
 */
export async function splitPdfIntoFilesDialog({ selectedPages = null, flatten = false, strokes, images, texts } = {}) {
  const payload = buildSavePayload(
    strokes || state.strokes,
    images || state.images,
    texts || state.textObjects,
  );
  return await invokeTauri('split_pdf_into_files_dialog', {
    ...payload,
    selectedPages: Array.isArray(selectedPages) && selectedPages.length ? selectedPages : null,
    flatten: !!flatten,
    docId: state.activeSessionId || null,
  });
}

export async function loadKeymap() {
  return await invokeTauri('load_keymap', {});
}

export async function saveKeymap(keymapObj) {
  if (!getInvoke()) return false;
  return await invokeTauri('save_keymap', { keymapJson: JSON.stringify(keymapObj || {}) });
}

/**
 * Ask the backend whether the open PDF's backing file changed on disk
 * (cloud sync, external editor, git checkout).
 * @returns {Promise<boolean>}
 */
export async function checkExternalFileChange() {
  const invoke = getInvoke();
  if (!invoke) return false;
  const docId = state.activeSessionId || null;
  try {
    return !!(await invokeTauri('check_external_file_change', { docId }));
  } catch (err) {
    console.warn('[inkwell/ipc] check_external_file_change failed:', err);
    return false;
  }
}

export async function newWhiteboard({ newSession = false, docId = null, widthPt = null, heightPt = null, template = null } = {}) {
  return await invokeTauri('create_blank_document', { newSession, docId, widthPt, heightPt, template });
}

export async function insertBlankPage(afterIndex = 0, widthPt = 595.0, heightPt = 842.0, template = null) {
  return await invokeTauri('insert_blank_page', { index: afterIndex, widthPt, heightPt, template, seq: nextJournalSeq(), docId: state.activeSessionId || null });
}

export async function getPageLinks(pageIndex, docId = null) {
  if (!getInvoke()) return [];
  try {
    const links = await invokeTauri('get_page_links', { pageIndex, docId: docId || state.activeSessionId || null });
    return Array.isArray(links) ? links : [];
  } catch (e) {
    const msg = e && e.message ? String(e.message) : String(e || '');
    if (!(e instanceof TypeError) && !msg.includes('not a function')) {
      console.warn('[inkwell/ipc] get_page_links error:', e);
    }
    return [];
  }
}

export async function openExternalUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('Blocked unsafe or unsupported URL scheme');
  }
  if (!getInvoke()) {
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    }
    return false;
  }
  await invokeTauri('open_external_url', { url });
  return true;
}

// ---- LOD Tile Rasterization ----

export async function fetchTile(pageIndex, rect, px, docId = null, priority = null, epoch = null) {
  const args = { page: pageIndex, rect, px, docId: docId || state.activeSessionId || null };
  if (priority) args.priority = priority;
  if (epoch != null && epoch > 0) args.epoch = epoch;
  return await invokeTauri('render_tile', args);
}

/**
 * Warm the backend full-page bitmap cache without transferring pixels.
 * Used for high-zoom lookahead where individual sub-tiles are fetched on demand.
 */
export async function prefetchPage(pageIndex, px, docId = null, scale = null) {
  const args = { page: pageIndex, px, docId: docId || state.activeSessionId || null };
  if (scale != null && Number.isFinite(scale)) args.scale = scale;
  return await invokeTauri('prefetch_page', args);
}

// ---- Vector Stroke Persistence ----

/**
 * @param {number} sheet
 * @param {string} tool
 * @param {number[]} rgb
 * @param {number} baseWidth
 * @param {InkPoint[]} points
 * @param {string | number | null} [clientId]
 * @param {number | null} [gamma]
 * @param {number | null} [layer]
 */
export async function commitStroke(sheet, tool, rgb, baseWidth, points, clientId = null, gamma = null, layer = null, zOrder = null) {
  const docId = state.activeSessionId || null;
  // Shapes ride in the stroke list (Plan 095). Every path that commits a
  // stroke (create, transform, erase, undo, paste) commits a shape through
  // here too; journal it as the shape it is.
  const idKey = clientId !== null ? String(clientId) : null;
  const cachedStroke = idKey !== null
    ? (state._strokesById?.get(idKey) || (state.strokes || []).find(s => String(s.id) === idKey))
    : null;
  const resolvedZ = (typeof zOrder === 'number' && Number.isFinite(zOrder))
    ? Math.trunc(zOrder)
    : (cachedStroke && typeof (cachedStroke.zOrder ?? cachedStroke.z_order) === 'number' && Number.isFinite(cachedStroke.zOrder ?? cachedStroke.z_order)
      ? Math.trunc(cachedStroke.zOrder ?? cachedStroke.z_order)
      : null);
  if (cachedStroke && isShape(cachedStroke)) {
    const resolvedShapeLayer = layer != null ? (Number(layer) || 0) : (cachedStroke.layer || 0);
    const shape = toBackendShape({
      ...cachedStroke,
      sheet: sheet || 0,
      layer: resolvedShapeLayer,
      zOrder: resolvedZ,
      z_order: resolvedZ,
      rgb: rgb || cachedStroke.rgb,
      base_width: baseWidth || cachedStroke.base_width,
      points: points || cachedStroke.points,
    });
    await invokeTauri('journal_shape_mutation', {
      op: 'upsert',
      shape,
      shapeId: shape ? shape.id : null,
      seq: nextJournalSeq(),
      docId,
    });
    return idKey;
  }
  const liveStroke = cachedStroke;
  const resolvedGamma = gamma != null
    ? gamma
    : (liveStroke && liveStroke.gamma != null
      ? liveStroke.gamma
      : (tool === 'highlighter' ? 1.0 : (state.pressureGamma || 1.0)));
  const resolvedLayer = layer != null
    ? Number(layer) || 0
    : (liveStroke && liveStroke.layer != null ? Number(liveStroke.layer) || 0 : (state.activeLayerIndex || 0));
  const samplesPayload = (points || []).map(pt => ({
    x: pt.x !== undefined ? pt.x : pt[0],
    y: pt.y !== undefined ? pt.y : pt[1],
    pressure: pt.p !== undefined ? pt.p : (pt[2] !== undefined ? pt[2] : 0.5),
    t_ms: pt.t !== undefined ? pt.t : (pt[3] !== undefined ? pt[3] : 0),
  }));

  return await invokeTauri('commit_stroke', {
    seq: nextJournalSeq(),
    sheet: sheet || 0,
    tool: tool || 'pen',
    rgb: rgb || [0.08, 0.09, 0.14],
    baseWidth: baseWidth || 1.6,
    samples: samplesPayload,
    clientId: clientId ? String(clientId) : null,
    gamma: resolvedGamma,
    layer: resolvedLayer,
    zOrder: resolvedZ,
    docId,
  });
}

export async function setSheetLayers(sheet, layers) {
  const docId = state.activeSessionId || null;
  const payload = (Array.isArray(layers) && layers.length > 0 ? layers : [{ name: 'Ink', visible: true, locked: false }])
    .map(l => ({
      name: String(l?.name || 'Ink'),
      visible: l?.visible !== false,
      locked: !!l?.locked,
    }));
  return await invokeTauri('set_sheet_layers', {
    sheet: sheet || 0,
    layers: payload,
    docId,
  });
}

export async function deleteStroke(strokeIdStr) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('delete_stroke', { strokeIdStr: String(strokeIdStr), seq: nextJournalSeq(), docId });
}

// ---- WAL Mutation Journaling (Images & Text) ----

export function journalImageMutation(op, imgObj) {
  if (!imgObj) return Promise.resolve(false);
  const docId = state.activeSessionId || null;
  if (op === 'add' || op === 'upsert') {
    const url = imgObj.dataUrl || imgObj.data_url || '';
    return invokeTauri('journal_image_mutation', {
      seq: nextJournalSeq(),
      op: 'upsert',
      docId,
      image: {
        id: String(imgObj.id),
        sheet: imgObj.sheet || 0,
        x: imgObj.x ?? 0,
        y: imgObj.y ?? 0,
        width: imgObj.width ?? 0,
        height: imgObj.height ?? 0,
        data_url: url,
        layer: imgObj.layer || 0,
        above_ink: !!(imgObj.aboveInk || imgObj.above_ink),
        z_order: typeof (imgObj.zOrder ?? imgObj.z_order) === 'number' && Number.isFinite(imgObj.zOrder ?? imgObj.z_order)
          ? Math.trunc(imgObj.zOrder ?? imgObj.z_order)
          : null,
        latex: imgObj.latex || null,
        latex_color: imgObj.latexColor || imgObj.latex_color || null,
        vector_ap: imgObj.vectorAp || imgObj.vector_ap || null,
      },
      imageId: null,
    }).catch(e => {
      console.warn('[inkwell/ipc] journal_image_mutation error:', e);
      warnDurability('Change journal unavailable — unsaved work at risk');
      return false;
    });
  } else if (op === 'delete' || op === 'remove') {
    return invokeTauri('journal_image_mutation', {
      seq: nextJournalSeq(),
      op: 'delete',
      docId,
      image: null,
      imageId: String(imgObj.id),
    }).catch(e => {
      console.warn('[inkwell/ipc] journal_image_mutation error:', e);
      warnDurability('Change journal unavailable — unsaved work at risk');
      return false;
    });
  }
  return Promise.resolve(false);
}

export function journalTextMutation(op, textObj) {
  if (!textObj) return Promise.resolve(false);
  const docId = state.activeSessionId || null;
  if (op === 'add' || op === 'upsert') {
    return invokeTauri('journal_text_mutation', {
      seq: nextJournalSeq(),
      op: 'upsert',
      docId,
      text: {
        id: String(textObj.id),
        sheet: textObj.sheet || 0,
        x: textObj.x,
        y: textObj.y,
        text: textObj.text || '',
        font_size: textObj.fontSize || 16,
        color: textObj.color || '#141724',
        bold: !!textObj.bold,
        italic: !!textObj.italic,
        width: textObj.width || 120,
        height: textObj.height || 30,
      },
      textId: null,
    }).catch(e => {
      console.warn('[inkwell/ipc] journal_text_mutation error:', e);
      warnDurability('Change journal unavailable — unsaved work at risk');
      return false;
    });
  } else if (op === 'delete' || op === 'remove') {
    return invokeTauri('journal_text_mutation', {
      seq: nextJournalSeq(),
      op: 'delete',
      docId,
      text: null,
      textId: String(textObj.id),
    }).catch(e => {
      console.warn('[inkwell/ipc] journal_text_mutation error:', e);
      warnDurability('Change journal unavailable — unsaved work at risk');
      return false;
    });
  }
  return Promise.resolve(false);
}

// ---- Page Operations ----

export async function deletePage(pageIndex) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('delete_page', { index: pageIndex, seq: nextJournalSeq(), docId });
}

export async function reorderPages(fromIndex, toIndex) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('reorder_page', { fromIndex, toIndex, seq: nextJournalSeq(), docId });
}

export async function duplicatePage(pageIndex) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('duplicate_page', { index: pageIndex, seq: nextJournalSeq(), docId });
}

export async function rotatePage(pageIndex, clockwise = true) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('rotate_page', { index: pageIndex, clockwise, seq: nextJournalSeq(), docId });
}

export async function expandPageMargin(pageIndex, leftPt = 0, rightPt = 0) {
  const docId = state.activeSessionId || null;
  return await invokeTauri('expand_page_margin', {
    index: pageIndex,
    leftPt,
    rightPt,
    seq: nextJournalSeq(),
    docId,
  });
}

// ---- Native Stylus evdev Hardware Stream ----

export function initNativeStylusStream(onMessage) {
  if (typeof window === 'undefined') return;
  if (!window.__TAURI__ || !window.__TAURI__.core || !window.__TAURI__.core.invoke || !window.__TAURI__.core.Channel) {
    return;
  }

  try {
    const channel = new window.__TAURI__.core.Channel();
    channel.onmessage = (msg) => {
      if (typeof onMessage === 'function') {
        onMessage(msg);
      }
    };

    window.__TAURI__.core.invoke('start_stylus_stream', { channel })
      .catch(err => console.warn('[inkwell/ipc] Native stylus stream start error:', err));
  } catch (e) {
    console.warn('[inkwell/ipc] Native stylus stream init failed:', e);
  }
}

// ---- Frameless Window Actions ----

export async function minimizeWindow() {
  return await invokeTauri('minimize_window');
}

export async function toggleMaximizeWindow() {
  return await invokeTauri('toggle_maximize_window');
}

export async function closeWindow() {
  return await invokeTauri('close_window');
}

export async function setWindowTitle(title) {
  if (typeof document !== 'undefined') document.title = title;
  if (!getInvoke()) return false;
  return await invokeTauri('set_window_title', { title }).catch(() => false);
}

export async function revealInFileManager(pathStr) {
  if (!pathStr) return false;
  return await invokeTauri('reveal_in_file_manager', { pathStr });
}

export function setDocumentDirty(dirty, docId = null) {
  if (!getInvoke()) return Promise.resolve(false);
  return invokeTauri('set_document_dirty', { dirty: !!dirty, docId: docId || state.activeSessionId || null }).catch(err => {
    console.warn('[inkwell/ipc] set_document_dirty failed:', err);
    return false;
  });
}

/**
 * Write plain UTF-8 text via the native Tauri clipboard command.
 * Returns `true` when the native backend wrote to the OS clipboard, `false` otherwise.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function writeClipboardText(text) {
  if (typeof text !== 'string' || !text.length || !getInvoke()) return false;
  try {
    const res = await invokeTauri('write_clipboard_text', { text });
    return res === true;
  } catch (err) {
    console.warn('[inkwell/ipc] write_clipboard_text failed:', err);
    return false;
  }
}

/**
 * Read an image or plain UTF-8 text from the OS clipboard natively.
 * Returns `{ kind: 'image', data_url: string }`, `{ kind: 'text', text: string }`, or `null`.
 * @returns {Promise<{ kind: string, data_url?: string, text?: string } | null>}
 */
export async function readClipboardContent() {
  if (!getInvoke()) return null;
  try {
    const res = await invokeTauri('read_clipboard_content', {});
    return (res && typeof res === 'object') ? res : null;
  } catch (err) {
    console.warn('[inkwell/ipc] read_clipboard_content failed:', err);
    return null;
  }
}

/**
 * Write a raster image data URL to the OS clipboard natively.
 * @param {string} dataUrl
 * @returns {Promise<boolean>}
 */
export async function writeClipboardImage(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.length || !getInvoke()) return false;
  try {
    const res = await invokeTauri('write_clipboard_image', { dataUrl });
    return res === true;
  } catch (err) {
    console.warn('[inkwell/ipc] write_clipboard_image failed:', err);
    return false;
  }
}

/**
 * Fetch the active system theme (Omarchy palette + mode on Omarchy Linux,
 * gsettings on other Linux desktops, or `{ source: 'none' }` on Windows/macOS).
 * @returns {Promise<{ source: string, mode: string, name?: string | null, palette?: Record<string, string | null> | null } | null>}
 */
export async function getSystemTheme() {
  if (!getInvoke()) return null;
  try {
    return await invokeTauri('get_system_theme');
  } catch (err) {
    console.warn('[inkwell/ipc] get_system_theme failed:', err);
    return null;
  }
}

/**
 * Subscribe to live OS / Omarchy theme changes emitted by the backend.
 * @param {(info: any) => void} handler
 * @returns {Promise<(() => void) | null>}
 */
export async function listenSystemThemeChanged(handler) {
  const t = /** @type {any} */ (window).__TAURI__;
  const listenFn = t?.event?.listen;
  if (typeof listenFn !== 'function') return null;
  try {
    return await listenFn('system-theme-changed', (event) => {
      if (event && event.payload) handler(event.payload);
    });
  } catch (err) {
    console.warn('[inkwell/ipc] listen system-theme-changed failed:', err);
    return null;
  }
}

/**
 * Open the native folder picker for pinning a course/notebook OS folder.
 * @returns {Promise<string>}
 */
export async function pickLibraryFolderDialog() {
  return await invokeTauri('pick_library_folder_dialog', {});
}

/**
 * Scan a pinned OS folder (up to depth 2) for PDF notebooks.
 * @param {string} folderPath
 * @returns {Promise<Array<{ path: string, name: string, relative_dir: string, size_bytes: number, modified_ms: number }>>}
 */
export async function scanLibraryFolder(folderPath) {
  return await invokeTauri('scan_library_folder', { folderPath });
}

/**
 * Cross-PDF full-text search across all PDFs inside a pinned OS folder.
 * @param {string} folderPath
 * @param {string} query
 * @param {number} [maxResults]
 * @returns {Promise<{ hits: Array<{ path: string, file_name: string, page_index: number, snippet: string, match_count: number }>, searched_files: number, truncated: boolean }>}
 */
export async function searchLibraryFolder(folderPath, query, maxResults = 60) {
  return await invokeTauri('search_library_folder', { folderPath, query, maxResults });
}

/**
 * Create a fresh standard PDF notebook directly inside a pinned OS folder.
 * @param {string} folderPath
 * @param {string} fileName
 * @param {{ widthPt?: number, heightPt?: number, template?: string | null }} [opts]
 * @returns {Promise<string>}
 */
export async function createNotebookInFolder(folderPath, fileName, { widthPt = 595.28, heightPt = 841.89, template = null } = {}) {
  return await invokeTauri('create_notebook_in_folder', {
    folderPath,
    fileName,
    widthPt,
    heightPt,
    template,
  });
}

