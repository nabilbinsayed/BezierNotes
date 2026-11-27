/**
 * Turning an opened PDF into session state, plus the open/new-whiteboard flows and their progress UI.
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { state, $, escapeHtml, on } from '../core/state.js';
import * as commandsModule from '../core/commands.js';
import * as documentOps from '../core/document.js';
import * as ipc from '../core/ipc.js';
import * as navigation from '../workspace/navigation.js';
import * as links from '../workspace/links.js';
import * as scrollbar from '../workspace/scrollbar.js';
import * as annotations from '../workspace/annotations.js';
import * as toast from '../ui/toast.js';
import * as toolbar from '../ui/toolbar.js';
import * as drawers from '../ui/drawers.js';
import { getViewport } from '../app/viewport-ref.js';
import { checkForConflictCopies, hideConflictBanner } from '../ui/merge.js';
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
  listEl.innerHTML = items.map(item => `
    <div class="recent-file-item" role="button" tabindex="0" data-path="${escapeHtml(item.path)}" title="${escapeHtml(item.path)}">
      <div class="recent-file-info">
        <span class="recent-file-name">${escapeHtml(item.title || item.path.split(/[\\/]/).pop() || 'Document.pdf')}</span>
        <span class="recent-file-path">${escapeHtml(item.path)}</span>
      </div>
      <span class="recent-file-time">${escapeHtml(formatRecentAge(item.lastOpened))}</span>
    </div>
  `).join('');

  if (!listEl._inkwellRecentsBound) {
    listEl._inkwellRecentsBound = true;
    const activateItem = async (el) => {
      const p = el.getAttribute('data-path');
      if (!p) return;
      await openPdfWithPasswordFlow(p);
    };
    listEl.addEventListener('click', e => {
      const item = e.target.closest('.recent-file-item');
      if (item) activateItem(item);
    });
    listEl.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target.closest('.recent-file-item');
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

export function promptPdfPassword(displayName, isRetry = false) {
  const modal = $('passwordModal');
  const form = $('passwordForm');
  const input = $('passwordInput');
  const docEl = $('passwordModalDocName');
  const errEl = $('passwordErrorMsg');
  const btnCancel = $('btnCancelPassword');
  const btnClose = $('btnClosePasswordModal');
  if (!modal || !form || !input) return Promise.resolve(null);

  if (docEl) docEl.textContent = displayName ? `Enter password for "${displayName}"` : 'Enter password to unlock this PDF';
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

export async function openPdfWithPasswordFlow(pathStr, title = null, { restoreShelved = false, skipDirtyCheck = false } = {}) {
  if (!pathStr) return false;
  if (!skipDirtyCheck) {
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
      const res = await ipc.openPdf(pathStr, { restoreShelved, password });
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
  const okToProceed = await confirmDiscardIfDirty('open another document');
  if (!okToProceed) return false;
  saveCurrentDocViewState();

  let password = null;
  let retry = false;
  while (true) {
    showOpenProgress('Loading dropped PDF…');
    try {
      const res = await ipc.openPdfBytes(name, bytes, password);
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

export async function closeActiveDocument() {
  const okToClose = await confirmDiscardIfDirty('close it');
  if (!okToClose) return false;
  saveCurrentDocViewState();
  try {
    await ipc.closeDocument();
  } catch (err) {
    console.warn('[inkwell/doc] closeDocument error:', err);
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
  drawers.closeDrawer();
  renderRecentFiles();
  $('welcomeDropzone') && $('welcomeDropzone').classList.remove('hidden');
  toolbar.updateSaveStatusUI('saved');
  toolbar.syncDocumentChrome();
  return true;
}

export function handlePdfLoadResult(title, pathStr, res, { preserveAnnotations = false, restoreSavedView = true } = {}) {
  if (!res) { hideOpenProgress(); return; }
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
  const loadedStrokes = (res.loaded_strokes || []).concat((res.loaded_shapes || []).map(shapesModel.fromBackendShape));
  const loadedImages = res.loaded_images || [];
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
    ipc.setDocumentDirty(true);
  }

  if (getViewport() && pageInfos.length > 0) {
    getViewport().updateDocumentLayout(pageInfos);
    getViewport().fitPage(pageInfos[0].width_pt, pageInfos[0].height_pt, 'left');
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
  if (typeof window.emitZoomChanged === 'function' && getViewport()) {
    window.emitZoomChanged(getViewport());
  }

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
  const okToProceed = await confirmDiscardIfDirty('open another document');
  if (!okToProceed) return;
  const invoke = ipc.getInvoke();
  if (invoke) {
    showOpenProgress('Reading document…');
    try {
      const res = await ipc.openPdfDialog();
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

export async function createNewWhiteboard({ skipDirtyCheck = false } = {}) {
  if (!skipDirtyCheck) {
    const okToProceed = await confirmDiscardIfDirty('start a new whiteboard');
    if (!okToProceed) return;
  }
  saveCurrentDocViewState();
  try {
    const res = await ipc.newWhiteboard();
    if (res) {
      handlePdfLoadResult('Untitled Note', null, res);
      toast.showToast('Created new whiteboard PDF', 'success');
      return;
    }
  } catch (e) {
    const msg = friendlyError(e);
    if (msg) toast.showToast('Failed to create whiteboard: ' + msg, 'error');
  }
  // Immediate client fallback so document layout is active on first render
  handlePdfLoadResult('Untitled Note', null, {
    page_infos: [{ page_index: 0, width_pt: 842.0, height_pt: 595.0, template: 'blank' }],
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
