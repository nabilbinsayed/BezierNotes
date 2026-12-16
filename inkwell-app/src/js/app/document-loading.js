/**
 * Turning an opened PDF into session state, plus the open/new-whiteboard flows and their progress UI.
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { stockForKey } from '../ui/cardstock.js';
import { state, $, escapeHtml, on, emitZoomChanged } from '../core/state.js';
import * as commandsModule from '../core/commands.js';
import * as documentOps from '../core/document.js';
import * as ipc from '../core/ipc.js';
import * as sessions from '../core/sessions.js';
import * as compositor from '../render/compositor.js';
import * as navigation from '../workspace/navigation.js';
import * as links from '../workspace/links.js';
import * as scrollbar from '../workspace/scrollbar.js';
import * as annotations from '../workspace/annotations.js';
import * as toast from '../ui/toast.js';
import * as toolbar from '../ui/toolbar.js';
import * as drawers from '../ui/drawers.js';
import { getViewport } from '../app/viewport-ref.js';
import { checkForConflictCopies, hideConflictBanner } from '../ui/merge.js';
import { showExternalChangeBanner } from '../ui/external-change.js';
import * as shapesModel from '../core/shapes-model.js';
import * as forms from '../workspace/forms.js';
import * as toolManager from '../tools/tool-manager.js';
import { finishFirstRun } from '../ui/first-run.js';

export const RECENT_FILES_KEY = 'inkwell.recentFiles';
export const DOC_VIEW_STATE_KEY = 'inkwell.docViewState';
export const REOPEN_LAST_KEY = 'inkwell.reopenLast';
const MAX_RECENT_FILES = 10;

export function loadRecentFiles() {
  try {
    const raw = localStorage.getItem(RECENT_FILES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(item => item && typeof item.path === 'string' && item.path.length > 0)
      : [];
  } catch (_) {
    return [];
  }
}

function saveRecentFiles(list) {
  state.recentFiles = list;
  try {
    localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(list));
  } catch (_) {}
}

export function recordRecentFile(pathStr, title = null) {
  if (!pathStr || typeof pathStr !== 'string') return;
  const cleanName = title || pathStr.split(/[\\/]/).pop() || 'Document.pdf';
  const next = [
    { path: pathStr, title: cleanName, lastOpened: Date.now() },
    ...loadRecentFiles().filter(entry => entry.path !== pathStr),
  ].slice(0, MAX_RECENT_FILES);
  saveRecentFiles(next);
  renderRecentFiles();
}

export function removeRecentFile(pathStr) {
  const next = loadRecentFiles().filter(entry => entry.path !== pathStr);
  saveRecentFiles(next);
  renderRecentFiles();
}

export function clearRecentFiles() {
  saveRecentFiles([]);
  renderRecentFiles();
}

function formatRecentAge(ts) {
  if (!ts) return '';
  const diffS = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffS < 60) return 'Just now';
  if (diffS < 3600) return `${Math.floor(diffS / 60)}m ago`;
  if (diffS < 86400) return `${Math.floor(diffS / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function renderRecentFiles() {
  const container = $('recentFilesContainer');
  const listEl = $('recentFilesList');
  if (!container || !listEl) return;
  const items = loadRecentFiles();
  state.recentFiles = items;
  if (!items.length) {
    container.classList.add('hidden');
    listEl.innerHTML = '';
    return;
  }
  container.classList.remove('hidden');
  listEl.textContent = '';
  const frag = document.createDocumentFragment();
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'recent-file-item';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.dataset.path = String(item.path || '');
    row.title = String(item.path || '');
    row.dataset.stock = stockForKey(item.path);

    const stockDot = document.createElement('span');
    stockDot.className = 'recent-file-stock';
    stockDot.setAttribute('aria-hidden', 'true');

    const info = document.createElement('div');
    info.className = 'recent-file-info';

    const nameEl = document.createElement('span');
    nameEl.className = 'recent-file-name';
    nameEl.textContent = item.title || String(item.path || '').split(/[\\/]/).pop() || 'Document.pdf';

    const pathEl = document.createElement('span');
    pathEl.className = 'recent-file-path';
    pathEl.textContent = String(item.path || '');

    info.appendChild(nameEl);
    info.appendChild(pathEl);

    const timeEl = document.createElement('span');
    timeEl.className = 'recent-file-time';
    timeEl.textContent = formatRecentAge(item.lastOpened);

    row.appendChild(stockDot);
    row.appendChild(info);
    row.appendChild(timeEl);
    frag.appendChild(row);
  }
  listEl.appendChild(frag);

  const recentsEl = /** @type {any} */ (listEl);
  if (!recentsEl._inkwellRecentsBound) {
    recentsEl._inkwellRecentsBound = true;
    const activateItem = async (el) => {
      const p = el.getAttribute('data-path');
      if (!p) return;
      await openPdfWithPasswordFlow(p);
    };
    listEl.addEventListener('click', e => {
      const item = /** @type {HTMLElement | null} */ (e.target)?.closest('.recent-file-item');
      if (item) activateItem(item);
    });
    listEl.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = /** @type {HTMLElement | null} */ (e.target)?.closest('.recent-file-item');
      if (item) {
        e.preventDefault();
        activateItem(item);
      }
    });
  }
}

export function saveCurrentDocViewState() {
  const key = state.currentDocPath;
  if (!key || state.isWelcomeMode || !state.pageInfos || !state.pageInfos.length) return;
  const vp = getViewport();
  try {
    const raw = localStorage.getItem(DOC_VIEW_STATE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[key] = {
      page: state.leftSheet || 0,
      zoom: vp ? Number(vp.zoom.toFixed(4)) : 1.0,
      rightPage: state.rightSheet || 0,
      splitMode: !!(vp && vp.splitMode),
      updatedAt: Date.now(),
    };
    // Keep up to the 50 most recent per-doc view records
    const entries = Object.entries(map).sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0)).slice(0, 50);
    localStorage.setItem(DOC_VIEW_STATE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch (_) {}
}

export function loadDocViewState(pathStr) {
  if (!pathStr) return null;
  try {
    const raw = localStorage.getItem(DOC_VIEW_STATE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    return map[pathStr] || null;
  } catch (_) {
    return null;
  }
}

let _confirmDiscardPromise = null;
export function confirmDiscardIfDirty(actionLabel = 'continue') {
  const hasDoc = !state.isWelcomeMode && !!(state.pageInfos && state.pageInfos.length);
  if (!hasDoc || !state.isDirty) return Promise.resolve(true);
  const modal = $('confirmCloseModal');
  if (!modal) return Promise.resolve(true);
  if (_confirmDiscardPromise) return _confirmDiscardPromise;

  const docName = state.currentDocTitle || (state.currentDocPath ? state.currentDocPath.split(/[\\/]/).pop() : 'this document');
  const msgEl = $('confirmCloseMsg');
  if (msgEl) {
    msgEl.textContent = `Do you want to save your changes to "${docName}" before you ${actionLabel}?`;
  }

  _confirmDiscardPromise = new Promise(resolve => {
    const btnSave = $('btnConfirmCloseSave');
    const btnDiscard = $('btnConfirmCloseDiscard');
    const btnCancel = $('btnConfirmCloseCancel');

    const cleanup = () => {
      modal.classList.add('hidden');
      btnSave && btnSave.removeEventListener('click', onSave);
      btnDiscard && btnDiscard.removeEventListener('click', onDiscard);
      btnCancel && btnCancel.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      window.removeEventListener('keydown', onKey);
      _confirmDiscardPromise = null;
    };

    const onSave = async () => {
      cleanup();
      const saved = await commandsModule.commands.execute('file.save');
      resolve(!!saved);
    };
    const onDiscard = () => {
      cleanup();
      state.isDirty = false;
      toolbar.updateSaveStatusUI('saved');
      resolve(true);
    };
    const onCancel = () => {
      cleanup();
      resolve(false);
    };
    const onBackdrop = e => {
      if (e.target === modal) onCancel();
    };
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };

    btnSave && btnSave.addEventListener('click', onSave);
    btnDiscard && btnDiscard.addEventListener('click', onDiscard);
    btnCancel && btnCancel.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    window.addEventListener('keydown', onKey);
    modal.classList.remove('hidden');
  });
  return _confirmDiscardPromise;
}

export function promptPdfPassword(displayName, isRetry = false, { title = 'Password Required', subtitle = null, submitText = 'Unlock PDF' } = {}) {
  const modal = $('passwordModal');
  const form = $('passwordForm');
  const input = /** @type {HTMLInputElement | null} */ ($('passwordInput'));
  const titleEl = $('passwordModalTitle');
  const submitEl = $('btnSubmitPassword');
  const docEl = $('passwordModalDocName');
  const errEl = $('passwordErrorMsg');
  const btnCancel = $('btnCancelPassword');
  const btnClose = $('btnClosePasswordModal');
  if (!modal || !form || !input) return Promise.resolve(null);

  if (titleEl) titleEl.textContent = title;
  if (submitEl) submitEl.textContent = submitText;
  if (docEl) docEl.textContent = subtitle || (displayName ? `Enter password for "${displayName}"` : 'Enter password to unlock this PDF');
  if (errEl) errEl.classList.toggle('hidden', !isRetry);
  input.value = '';
  modal.classList.remove('hidden');
  requestAnimationFrame(() => { input.focus(); });

  return new Promise(resolve => {
    const cleanup = () => {
      modal.classList.add('hidden');
      form.removeEventListener('submit', onSubmit);
      btnCancel && btnCancel.removeEventListener('click', onCancel);
      btnClose && btnClose.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      window.removeEventListener('keydown', onKey);
    };
    const onSubmit = e => {
      e.preventDefault();
      const val = input.value;
      cleanup();
      resolve(val);
    };
    const onCancel = () => {
      cleanup();
      resolve(null);
    };
    const onBackdrop = e => {
      if (e.target === modal) onCancel();
    };
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };

    form.addEventListener('submit', onSubmit);
    btnCancel && btnCancel.addEventListener('click', onCancel);
    btnClose && btnClose.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    window.addEventListener('keydown', onKey);
  });
}

function isPasswordError(err) {
  const s = typeof err === 'string' ? err : ((err && err.message) || '');
  if (s === 'WRONG_PASSWORD') return 'wrong';
  if (s === 'PASSWORD_REQUIRED' || s.startsWith('PASSWORD_REQUIRED:')) return 'required';
  return null;
}

function hasOpenDocument() {
  return !state.isWelcomeMode && !!(state.pageInfos && state.pageInfos.length);
}

function refreshUiAfterTabActivation(tab) {
  const vp = getViewport();
  $('welcomeDropzone') && $('welcomeDropzone').classList.add('hidden');
  const encBanner = $('encryptedPdfBanner');
  if (encBanner) encBanner.classList.toggle('hidden', !tab || tab.sidecarState !== 'locked_encrypted');
  const extBanner = $('externalChangeBanner');
  if (extBanner) {
    if (tab && tab.externalChangePending) {
      showExternalChangeBanner();
    } else {
      extBanner.classList.add('hidden');
    }
  }
  hideConflictBanner();
  navigation.resetNavHistory();
  if (state.inkLocked) {
    toolManager.setTool('pan', { isUserSwitch: false });
  }
  scrollbar.updateDocScrollbar(vp);
  toolbar.syncDocumentChrome();
  toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
  drawers.renderOutline();
  drawers.resetSearchUI();
  drawers.renderBookmarks();
  if (state.activeDrawer === 'thumbnails') drawers.renderThumbnails();
  else if (state.activeDrawer === 'layers') drawers.renderLayers();
  annotations.resetAnnotationsView();
  const pageBadge = $('badgeThumbnails');
  if (pageBadge) pageBadge.textContent = String((state.pageInfos && state.pageInfos.length) || 1);
  annotations.scheduleAnnotationRefresh();
  if (vp) emitZoomChanged(vp);
  if (vp) links.prefetchVisiblePageLinks(vp);
  if (tab && tab.path) forms.loadForm();
  else forms.clearForm();
  compositor.invalidateDryPageCache();
  compositor.scheduleRedrawTiles();
  compositor.redrawAll();
}

on('tabFocusedFromPane', ({ tab }) => {
  if (tab && tab.id === sessions.getActiveTabId()) {
    refreshUiAfterTabActivation(tab);
  }
});

export async function switchToTab(tabId) {
  const target = sessions.getTab(tabId);
  if (!target) return false;
  if (tabId === sessions.getActiveTabId()) {
    refreshUiAfterTabActivation(target);
    return true;
  }
  saveCurrentDocViewState();
  const vp = getViewport();
  sessions.activateTab(tabId, vp);
  await ipc.setActiveSession(tabId);
  ipc.seedJournalSeq(target.journalSeqBase || 0);
  refreshUiAfterTabActivation(target);
  return true;
}

export async function pinTabToRightPane(tabId) {
  const vp = getViewport();
  if (!vp) return false;
  const target = sessions.getTab(tabId);
  if (!target) return false;
  const splitTabs = sessions.getSplitPaneTabIds();
  if (vp.splitMode && splitTabs.right === tabId) {
    // Unpinning returns right pane to mirroring left/active doc
    sessions.setSplitPaneTab('right', null, vp);
    vp.clearRightDocumentLayout();
    vp.updateDocumentLayout(state.pageInfos || []);
    if (typeof navigation.fitPageInPanes === 'function') {
      navigation.fitPageInPanes(vp, compositor.getStageRect(), state.pageInfos?.[state.leftSheet || 0], state.pageInfos?.[state.rightSheet || 0]);
    }
    toolbar.syncDocumentChrome();
    return true;
  }

  // Ensure left pane stays on another open tab if we are pinning the active tab, or keep active on left
  const activeId = sessions.getActiveTabId();
  if (!vp.splitMode) {
    vp.toggleSplitMode();
    state.splitMode = vp.splitMode;
  }
  if (tabId === activeId) {
    const other = sessions.listTabs().find(t => t.id !== tabId);
    if (other) {
      sessions.setSplitPaneTab('left', other.id, vp);
    }
  } else {
    sessions.setSplitPaneTab('left', activeId, vp);
  }
  sessions.setSplitPaneTab('right', tabId, vp);
  const leftTab = sessions.getTabForPane('left');
  if (leftTab) {
    vp.updateDocumentLayout(leftTab.pageInfos || []);
  }
  vp.setRightDocumentLayout(target.pageInfos || []);
  vp.rightZoom = target.rightZoom || target.zoom || vp.zoom;
  vp.fitPage(
    target.pageInfos?.[0]?.width_pt || 595,
    target.pageInfos?.[0]?.height_pt || 842,
    'right',
  );
  $('btnRailSplit') && $('btnRailSplit').classList.toggle('active', vp.splitMode);
  $('btnZoomSplit') && $('btnZoomSplit').classList.toggle('active', vp.splitMode);
  const divider = $('splitDivider');
  if (divider) {
    divider.classList.remove('hidden');
    divider.style.left = `${((vp.splitRatio || 0.5) * 100).toFixed(2)}%`;
  }
  const cluster = $('splitPageNavCluster');
  if (cluster) cluster.classList.remove('hidden');
  toolbar.syncDocumentChrome();
  if (typeof window.updatePaneHighlights === 'function') window.updatePaneHighlights();
  compositor.scheduleFrame({ tiles: true, dry: true });
  return true;
}

toolbar.setTabHandlers({
  onSwitch: id => { switchToTab(id); },
  onClose: id => { closeTabById(id); },
  onPinRight: id => { pinTabToRightPane(id); },
});

export async function openPdfWithPasswordFlow(pathStr, title = null, { restoreShelved = false, skipDirtyCheck = false, replaceActive = false, forceReload = false } = {}) {
  if (!pathStr) return false;
  if (!restoreShelved && !replaceActive) {
    const existing = sessions.findTabByPath(pathStr);
    if (existing) {
      await switchToTab(existing.id);
      if (!forceReload) return true;
      replaceActive = true;
      skipDirtyCheck = true;
    }
  }
  const openInNewTab = !replaceActive && hasOpenDocument();
  if (!skipDirtyCheck && !openInNewTab && replaceActive) {
    const okToProceed = await confirmDiscardIfDirty('open another document');
    if (!okToProceed) return false;
  }
  saveCurrentDocViewState();
  const displayName = title || pathStr.split('\\').pop().split('/').pop() || 'Document.pdf';
  let password = null;
  let retry = false;

  while (true) {
    showOpenProgress('Reading document…');
    try {
      const res = await ipc.openPdf(pathStr, { restoreShelved, password, newSession: openInNewTab });
      hideOpenProgress();
      if (res) {
        handlePdfLoadResult(displayName, pathStr, res);
        return true;
      }
      return false;
    } catch (e) {
      hideOpenProgress();
      const pwKind = isPasswordError(e);
      if (pwKind) {
        const entered = await promptPdfPassword(displayName, retry || pwKind === 'wrong');
        if (entered === null) return false;
        password = entered;
        retry = true;
        continue;
      }
      const msg = friendlyError(e);
      if (msg && /does not exist/i.test(String(e))) {
        removeRecentFile(pathStr);
        toast.showToast(`File not found and removed from recents: ${displayName}`, 'error');
      } else if (msg) {
        toast.showToast('Could not open the PDF: ' + msg, 'error');
      }
      return false;
    }
  }
}

export async function openPdfBytesWithFlow(name, bytes) {
  if (!bytes || !bytes.length) return false;
  const openInNewTab = hasOpenDocument();
  saveCurrentDocViewState();

  let password = null;
  let retry = false;
  while (true) {
    showOpenProgress('Loading dropped PDF…');
    try {
      const res = await ipc.openPdfBytes(name, bytes, password, { newSession: openInNewTab });
      hideOpenProgress();
      if (res) {
        handlePdfLoadResult(name, null, res);
        toast.showToast(`Opened ${name}`, 'success');
        return true;
      }
      return false;
    } catch (e) {
      hideOpenProgress();
      const pwKind = isPasswordError(e);
      if (pwKind) {
        const entered = await promptPdfPassword(name, retry || pwKind === 'wrong');
        if (entered === null) return false;
        password = entered;
        retry = true;
        continue;
      }
      const msg = friendlyError(e);
      if (msg) toast.showToast('Could not open PDF: ' + msg, 'error');
      return false;
    }
  }
}

export async function closeTabById(tabId = null) {
  const targetId = tabId || sessions.getActiveTabId();
  if (targetId && targetId !== sessions.getActiveTabId()) {
    await switchToTab(targetId);
  }
  const okToClose = await confirmDiscardIfDirty('close it');
  if (!okToClose) return false;
  saveCurrentDocViewState();
  const vp = getViewport();
  if (targetId) {
    try {
      await ipc.closeSession(targetId);
    } catch (err) {
      console.warn('[inkwell/doc] closeSession error:', err);
    }
    const { closed, nextTab } = sessions.closeTab(targetId, vp);
    if (closed && nextTab) {
      await ipc.setActiveSession(nextTab.id);
      if (vp && !vp.splitMode && sessions.getSplitPaneTabIds().right === null) {
        vp.clearRightDocumentLayout();
      }
      refreshUiAfterTabActivation(nextTab);
      return true;
    }
  } else {
    try {
      await ipc.closeDocument();
    } catch (err) {
      console.warn('[inkwell/doc] closeDocument error:', err);
    }
  }
  if (vp) {
    vp.clearRightDocumentLayout();
    if (vp.splitMode) {
      vp.splitMode = false;
      state.splitMode = false;
      $('splitDivider') && $('splitDivider').classList.add('hidden');
      $('splitPageNavCluster') && $('splitPageNavCluster').classList.add('hidden');
      $('btnRailSplit') && $('btnRailSplit').classList.remove('active');
      $('btnZoomSplit') && $('btnZoomSplit').classList.remove('active');
    }
  }
  state.currentDocPath = null;
  state.currentDocTitle = null;
  state.outline = [];
  state.bookmarks = [];
  state.pageLinks = {};
  state.hoveredLink = null;
  state.inkLocked = false;
  state.inkLockedReason = '';
  state.isDirty = false;
  state.externalChangePending = false;
  state.isWelcomeMode = true;
  documentOps.setDocument({
    pageInfos: [],
    strokes: [],
    images: [],
    textObjects: [],
    outline: [],
    bookmarks: [],
  });
  forms.clearForm();
  hideConflictBanner();
  $('externalChangeBanner') && $('externalChangeBanner').classList.add('hidden');
  $('encryptedPdfBanner') && $('encryptedPdfBanner').classList.add('hidden');
  drawers.closeDrawer();
  renderRecentFiles();
  $('welcomeDropzone') && $('welcomeDropzone').classList.remove('hidden');
  toolbar.updateSaveStatusUI('saved');
  toolbar.syncDocumentChrome();
  return true;
}

export async function closeActiveDocument() {
  return closeTabById(sessions.getActiveTabId());
}

export function handlePdfLoadResult(title, pathStr, res, { preserveAnnotations = false, restoreSavedView = true } = {}) {
  if (!res) { hideOpenProgress(); return; }
  if (!preserveAnnotations && sessions.getActiveTabId()) {
    saveCurrentDocViewState();
    sessions.syncActiveTabFromState(getViewport());
  }
  ipc.seedJournalSeq(res.journal_seq_base || 0);
  hideOpenProgress();
  // Capture the live annotation lists BEFORE setDocument replaces them, so a
  // non-destructive reload can keep every unsaved stroke/image/note.
  const liveStrokes = preserveAnnotations ? (state.strokes || []).slice() : null;
  const liveImages = preserveAnnotations ? (state.images || []).slice() : null;
  const liveTexts = preserveAnnotations ? (state.textObjects || []).slice() : null;
  const liveBookmarks = preserveAnnotations ? (state.bookmarks || []).slice() : null;
  const liveLayers = preserveAnnotations ? Object.keys(state.sheetLayers || {}).sort((a, b) => Number(a) - Number(b)).map(k => state.sheetLayers[k]) : null;
  const pageInfos = res.page_infos || (Array.isArray(res) ? res : []);
  // Plan 095: shapes live in the stroke list as shape strokes.
  const loadedStrokes = (res.loaded_strokes || []).map(s => {
    const zRaw = s.zOrder ?? s.z_order;
    const zVal = typeof zRaw === 'number' && Number.isFinite(zRaw) ? zRaw : null;
    return zVal !== null ? { ...s, zOrder: zVal, z_order: zVal } : s;
  }).concat((res.loaded_shapes || []).map(shapesModel.fromBackendShape));
  const loadedImages = (res.loaded_images || []).map(im => {
    const zRaw = im.zOrder ?? im.z_order;
    const zVal = typeof zRaw === 'number' && Number.isFinite(zRaw) ? zRaw : null;
    return {
      ...im,
      dataUrl: im.dataUrl || im.data_url || '',
      data_url: im.dataUrl || im.data_url || '',
      layer: typeof im.layer === 'number' ? im.layer : 0,
      aboveInk: Boolean(im.aboveInk ?? im.above_ink),
      above_ink: Boolean(im.aboveInk ?? im.above_ink),
      zOrder: zVal,
      z_order: zVal,
    };
  });
  const loadedTexts = res.loaded_texts || [];
  const outline = res.outline || [];
  const bookmarks = (res.bookmarks || []).map(b => ({
    id: b.id,
    page: b.page,
    label: b.label,
    createdAt: b.created_at || b.createdAt || Date.now(),
  }));

  state.outline = outline;
  state.bookmarks = bookmarks;
  state.currentDocPath = pathStr;
  state.currentDocTitle = title;
  state.isWelcomeMode = false;

  if (!preserveAnnotations) {
    state.externalChangePending = false;
    state.pageLinks = {};
    state.hoveredLink = null;
    $('externalChangeBanner') && $('externalChangeBanner').classList.add('hidden');
    hideConflictBanner();
    navigation.resetNavHistory();
  }

  documentOps.setDocument({
    pageInfos,
    strokes: liveStrokes || loadedStrokes,
    images: liveImages || loadedImages,
    textObjects: liveTexts || loadedTexts,
    outline,
    bookmarks: liveBookmarks || bookmarks,
    sheetLayers: liveLayers || res.layers || null,
  });

  const sidecarState = res.sidecar_state || 'ok';
  state.inkLocked = sidecarState === 'newer' || sidecarState === 'unreadable' || sidecarState === 'locked_encrypted';
  state.inkLockedReason = state.inkLocked ? (res.sidecar_detail || 'This file is open read-only.') : '';
  const encBanner = $('encryptedPdfBanner');
  if (encBanner) encBanner.classList.toggle('hidden', sidecarState !== 'locked_encrypted');
  if (state.inkLocked) {
    toolManager.setTool('pan', { isUserSwitch: false });
    toast.showToast(state.inkLockedReason, 'error');
  } else if (sidecarState === 'stale') {
    toast.showToast('This PDF was changed by another app since BezierNotes last saved it. Your ink was restored from BezierNotes data.', 'info');
  } else if (sidecarState === 'recovered_inklist') {
    toast.showToast('Recovered ink strokes from PDF annotations (BezierNotes sidecar was absent).', 'info');
  }

  if (preserveAnnotations) {
    // Kept annotations are by definition not yet on disk.
    state.isDirty = true;
    toolbar.updateSaveStatusUI('dirty');
    ipc.setDocumentDirty(true, res.session_id || state.activeSessionId || null);
  }

  const vp = getViewport();
  sessions.registerAndActivateTab({
    id: res.session_id || state.activeSessionId || 'primary',
    title,
    path: pathStr,
    isDirty: state.isDirty,
    editSeq: state.editSeq,
    inkLocked: state.inkLocked,
    inkLockedReason: state.inkLockedReason,
    sidecarState,
    pageInfos,
    strokes: state.strokes,
    images: state.images,
    textObjects: state.textObjects,
    outline,
    bookmarks: state.bookmarks,
    sheetLayers: state.sheetLayers,
    journalSeqBase: res.journal_seq_base || 0,
  }, vp, { syncPrevious: false });

  if (vp && pageInfos.length > 0) {
    vp.updateDocumentLayout(pageInfos);
    vp.fitPage(pageInfos[0].width_pt, pageInfos[0].height_pt, 'left');
  }

  $('welcomeDropzone') && $('welcomeDropzone').classList.add('hidden');
  let startPage = 0;
  const savedView = (!preserveAnnotations && restoreSavedView && pathStr) ? loadDocViewState(pathStr) : null;
  if (savedView && typeof savedView.page === 'number' && savedView.page >= 0 && savedView.page < pageInfos.length) {
    startPage = savedView.page;
  }
  navigation.goToPage(startPage, 'left', getViewport(), false);
  if (savedView && typeof savedView.zoom === 'number' && savedView.zoom >= 0.15 && savedView.zoom <= 10.0 && getViewport()) {
    const vp = getViewport();
    const layout = vp.getPageLayout(startPage);
    if (layout) {
      vp.setZoom(savedView.zoom, null, 'left');
      vp.centerDocument(layout.width, layout.height, 'left', true);
      vp.scrollToPage(startPage, 'left');
    }
  }
  sessions.syncActiveTabFromState(getViewport());
  scrollbar.updateDocScrollbar(getViewport());
  if (pathStr) recordRecentFile(pathStr, title);
  toolbar.syncDocumentChrome();
  drawers.renderOutline();
  drawers.resetSearchUI();
  drawers.renderBookmarks();
  annotations.resetAnnotationsView();
  const pageBadge = $('badgeThumbnails');
  if (pageBadge) pageBadge.textContent = String(pageInfos.length || 1);
  annotations.scheduleAnnotationRefresh();
  if (getViewport()) emitZoomChanged(getViewport());

  const totalRecovered = (res.recovered_strokes || 0) + (res.recovered_images || 0) + (res.recovered_texts || 0);
  if (totalRecovered > 0) {
    toast.showToast(`Restored ${totalRecovered} items from crash recovery log`, 'info');
  }
  if (res.recovery_warning) {
    toast.showToast('Crash recovery was incomplete: ' + res.recovery_warning, 'error');
  }

  // Changes set aside by "Don't Save" on the last quit (Plan 090): offered,
  // never applied silently. Restoring reopens the file with them replayed;
  // edits made since opening are journalled too, so nothing is lost.
  const shelved = res.shelved_journal_entries || 0;
  if (shelved > 0 && pathStr) {
    toast.showToast(
      `You chose not to save ${shelved} change${shelved === 1 ? '' : 's'} when you last closed this file.`,
      'info',
      { actions: [{ label: 'Restore them', onClick: () => restoreShelvedChanges(title, pathStr) }] },
    );
  }

  // A document is open: the getting-started cards have done their job.
  finishFirstRun();

  // The PDF's own form fields (Plan 096).
  if (pathStr) setTimeout(() => { forms.loadForm(); }, 300);
  else forms.clearForm();
  if (getViewport()) links.prefetchVisiblePageLinks(getViewport());

  if (!window.__inkwellPageLinksListenerAttached) {
    window.__inkwellPageLinksListenerAttached = true;
    on('pageChanged', () => {
      if (getViewport()) links.prefetchVisiblePageLinks(getViewport());
    });
  }

  // Conflict copies left by a sync client (Plan 092): offered, never merged silently.
  if (pathStr) setTimeout(() => { checkForConflictCopies(); }, 600);

  const warm = () => {
    const t0 = performance.now();
    for (const s of state.strokes || []) {
      if (!s.deleted && !s._cachedPath2D && window.Ink && typeof window.Ink.getPath2D === 'function') {
        s._cachedPath2D = window.Ink.getPath2D(s);
        if (typeof window.Ink.computeStrokeBbox === 'function') {
          s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
        }
        if (performance.now() - t0 > 8) {
          setTimeout(warm, 32);
          return;
        }
      }
    }
  };
  setTimeout(warm, 200);
}

// ---- External file modification guard (cloud sync / other editors) ----

export async function openFileTrigger() {
  const openInNewTab = hasOpenDocument();
  const invoke = ipc.getInvoke();
  if (invoke) {
    showOpenProgress('Reading document…');
    try {
      const res = await ipc.openPdfDialog({ newSession: openInNewTab });
      if (res && res[0]) {
        const pathStr = res[0];
        const r = res[1] || {};
        const title = pathStr.split('\\').pop().split('/').pop();
        saveCurrentDocViewState();
        showOpenProgress('Preparing page layout…');
        handlePdfLoadResult(title, pathStr, r);
      }
    } catch (e) {
      hideOpenProgress();
      const errStr = typeof e === 'string' ? e : ((e && e.message) || '');
      if (errStr.startsWith('PASSWORD_REQUIRED:')) {
        const pathStr = errStr.slice('PASSWORD_REQUIRED:'.length);
        await openPdfWithPasswordFlow(pathStr, null, { skipDirtyCheck: true });
        return;
      }
      const msg = friendlyError(e);
      if (msg && e !== 'No file selected') {
        toast.showToast('Could not open the PDF: ' + msg, 'error');
      }
    } finally {
      hideOpenProgress();
    }
    return;
  }
  $('pdfFileInput') && $('pdfFileInput').click();
}

export function friendlyError(e) {
  if (typeof e === 'string') {
    if (/CANCELLED/i.test(e)) return null;
    if (/lock|denied|permission/i.test(e)) return 'File is locked — close it in other apps and retry.';
    if (/No document open|No PDF/i.test(e)) return 'Open a document first.';
    return e;
  }
  return (e && e.message) ? e.message : 'Unexpected error';
}

export function showOpenProgress(message = 'Preparing page layout…') {
  const overlay = $('openProgressOverlay');
  const msg = $('openProgressMsg');
  if (msg) msg.textContent = message;
  if (overlay) overlay.classList.remove('hidden');
}

export function hideOpenProgress() {
  const overlay = $('openProgressOverlay');
  if (overlay) overlay.classList.add('hidden');
}

export async function createNewWhiteboard({ skipDirtyCheck = false, widthPt = 842.0, heightPt = 595.0, template = 'blank' } = {}) {
  const openInNewTab = hasOpenDocument();
  if (!skipDirtyCheck && !openInNewTab) {
    const okToProceed = await confirmDiscardIfDirty('start a new whiteboard');
    if (!okToProceed) return;
  }
  saveCurrentDocViewState();
  const w = Number.isFinite(Number(widthPt)) && Number(widthPt) >= 72 ? Number(widthPt) : 842.0;
  const h = Number.isFinite(Number(heightPt)) && Number(heightPt) >= 72 ? Number(heightPt) : 595.0;
  const tpl = (typeof template === 'string' && template.trim()) ? template.trim() : 'blank';
  try {
    const res = await ipc.newWhiteboard({ newSession: openInNewTab, widthPt: w, heightPt: h, template: tpl !== 'blank' ? tpl : null });
    if (res) {
      if (Array.isArray(res.page_infos) && res.page_infos[0] && tpl !== 'blank' && !res.page_infos[0].template) {
        res.page_infos[0].template = tpl;
      }
      handlePdfLoadResult('Untitled Note', null, res);
      toast.showToast('Created new note', 'success');
      return;
    }
  } catch (e) {
    const msg = friendlyError(e);
    if (msg) toast.showToast('Failed to create note: ' + msg, 'error');
  }
  // Immediate client fallback so document layout is active on first render
  handlePdfLoadResult('Untitled Note', null, {
    page_infos: [{ page_index: 0, width_pt: w, height_pt: h, template: tpl }],
    loaded_strokes: [],
    loaded_images: [],
    loaded_texts: [],
    outline: [],
  });
}

/** Reopen `pathStr` with the changes "Don't Save" set aside folded back in. */
export async function restoreShelvedChanges(title, pathStr) {
  showOpenProgress('Restoring set-aside changes…');
  try {
    const res = await ipc.openPdf(pathStr, { restoreShelved: true });
    if (res) {
      handlePdfLoadResult(title, pathStr, res);
      toast.showToast('Restored the changes you had set aside', 'success');
    }
  } catch (err) {
    const msg = friendlyError(err);
    if (msg) toast.showToast('Could not restore: ' + msg, 'error');
  } finally {
    hideOpenProgress();
  }
}

export async function unlockActiveEncryptedDocument() {
  try {
    const res = await ipc.unlockEncryptedDocument(state.activeSessionId);
    state.inkLocked = false;
    state.inkLockedReason = '';
    state.currentDocPath = null;
    state.isDirty = true;
    if (res && res.suggested_name && (!state.currentDocTitle || !state.currentDocTitle.includes('(Unlocked)'))) {
      state.currentDocTitle = res.suggested_name.replace(/\.pdf$/i, '');
    }
    const activeTab = sessions.getActiveTab();
    if (activeTab) {
      activeTab.inkLocked = false;
      activeTab.inkLockedReason = '';
      activeTab.sidecarState = 'ok';
      activeTab.path = null;
      activeTab.isDirty = true;
      activeTab.title = state.currentDocTitle || activeTab.title;
    }
    sessions.syncActiveTabFromState(getViewport());
    $('encryptedPdfBanner') && $('encryptedPdfBanner').classList.add('hidden');
    toolbar.updateSaveStatusUI('dirty');
    toolbar.syncDocumentChrome();
    toolManager.setTool('pen', { isUserSwitch: false });
    toast.showToast('Unlocked editable copy. Use Save As to write an unencrypted copy.', 'success');
  } catch (err) {
    const msg = friendlyError(err);
    if (msg) toast.showToast('Could not unlock encrypted PDF: ' + msg, 'error');
  }
}

export async function saveActiveProtectedCopy() {
  const baseName = (state.currentDocTitle || 'Document').replace(/\.pdf$/i, '');
  const password = await promptPdfPassword(state.currentDocTitle, false, {
    title: 'Save Password-Protected Copy',
    subtitle: `Enter password to encrypt "${baseName} (Protected).pdf"`,
    submitText: 'Save Protected Copy',
  });
  if (password === null) return;
  if (!password.trim()) {
    toast.showToast('Password cannot be empty.', 'error');
    return;
  }
  try {
    const outPath = await ipc.saveReencryptedPdf({
      userPassword: password,
      strokes: state.strokes,
      images: state.images,
      texts: state.textObjects,
      defaultName: `${baseName} (Protected).pdf`,
      docId: state.activeSessionId,
    });
    if (outPath) {
      toast.showToast(`Saved password-protected PDF: ${outPath.split(/[\\/]/).pop()}`, 'success');
    }
  } catch (err) {
    const msg = friendlyError(err);
    if (msg) toast.showToast(msg, 'error');
  }
}
