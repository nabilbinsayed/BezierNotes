/* ============================================================================
 * ui/library.js — Course / Notebook Library View (Pinned OS Folders,
 * Favorites, New Notebook in Folder, and Cross-PDF Full-Text Search).
 * Pure File-over-App: folders stay on disk, never copied into a proprietary DB.
 * ========================================================================== */

import * as ipc from '../core/ipc.js';
import { $ } from '../core/state.js';
import { isSafeRasterDataUrl } from '../core/document/objects.js';
import { showToast } from './toast.js';

const FOLDERS_STORAGE_KEY = 'bezier.libraryFolders.v1';
const FAVORITES_STORAGE_KEY = 'bezier.libraryFavorites.v1';

/** @typedef {{ path: string, label: string, pinnedAt: number }} PinnedFolder */

/** @type {'recent' | 'favorites' | string} */
let _activeTab = 'recent';
/** @type {PinnedFolder[]} */
let _folders = [];
/** @type {Set<string>} */
let _favorites = new Set();
/** @type {Map<string, { dataUrl: string | null, pageCount: number }>} */
const _thumbCache = new Map();
/** @type {((path: string, pageIndex?: number | null) => Promise<void>) | null} */
let _onOpenFile = null;
let _searchSeq = 0;

function loadPinnedFolders() {
  try {
    const raw = localStorage.getItem(FOLDERS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(f => f && typeof f.path === 'string' && f.path.trim().length > 0)
      .map(f => ({
        path: f.path.trim(),
        label: String(f.label || folderBasename(f.path)),
        pinnedAt: Number(f.pinnedAt) || Date.now(),
      }));
  } catch (_) {
    return [];
  }
}

function savePinnedFolders() {
  try {
    localStorage.setItem(FOLDERS_STORAGE_KEY, JSON.stringify(_folders));
  } catch (_) {}
}

function loadFavorites() {
  try {
    const raw = localStorage.getItem(FAVORITES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter(p => typeof p === 'string' && p.length > 0) : []);
  } catch (_) {
    return new Set();
  }
}

function saveFavorites() {
  try {
    localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify([..._favorites]));
  } catch (_) {}
}

function folderBasename(p) {
  const parts = String(p || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || p || 'Folder';
}

function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatModAge(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - n) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days}d ago`;
  return new Date(n).toLocaleDateString();
}

export function isFavoritePath(path) {
  return _favorites.has(String(path || ''));
}

export function toggleFavoritePath(path) {
  const p = String(path || '');
  if (!p) return false;
  if (_favorites.has(p)) {
    _favorites.delete(p);
  } else {
    _favorites.add(p);
  }
  saveFavorites();
  renderFolderPills();
  if (_activeTab === 'favorites') {
    void renderActiveLibraryTab();
  }
  return _favorites.has(p);
}

function renderFolderPills() {
  const recentBtn = $('btnLibTabRecent');
  const favBtn = $('btnLibTabFavorites');
  const pillsWrap = $('libraryPinnedFolderPills');
  if (!recentBtn || !pillsWrap) return;

  recentBtn.classList.toggle('active', _activeTab === 'recent');
  if (favBtn) {
    favBtn.classList.toggle('hidden', _favorites.size === 0 && _activeTab !== 'favorites');
    favBtn.classList.toggle('active', _activeTab === 'favorites');
  }

  pillsWrap.textContent = '';
  for (const folder of _folders) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'library-folder-pill' + (_activeTab === folder.path ? ' active' : '');
    pill.dataset.libTab = folder.path;
    pill.title = folder.path;

    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('width', '14');
    icon.setAttribute('height', '14');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '2');
    icon.setAttribute('stroke-linecap', 'round');
    icon.setAttribute('stroke-linejoin', 'round');
    icon.setAttribute('aria-hidden', 'true');
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pathEl.setAttribute('d', 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 8 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z');
    icon.appendChild(pathEl);

    const label = document.createElement('span');
    label.textContent = folder.label;

    const unpin = document.createElement('span');
    unpin.className = 'library-folder-unpin';
    unpin.setAttribute('role', 'button');
    unpin.setAttribute('aria-label', `Unpin ${folder.label}`);
    unpin.title = 'Unpin folder';
    unpin.textContent = '×';
    unpin.addEventListener('click', (e) => {
      e.stopPropagation();
      _folders = _folders.filter(f => f.path !== folder.path);
      savePinnedFolders();
      if (_activeTab === folder.path) _activeTab = 'recent';
      renderFolderPills();
      void renderActiveLibraryTab();
      showToast(`Unpinned ${folder.label}`, 'info');
    });

    pill.appendChild(icon);
    pill.appendChild(label);
    pill.appendChild(unpin);
    pill.addEventListener('click', () => {
      _activeTab = folder.path;
      renderFolderPills();
      void renderActiveLibraryTab();
    });
    pillsWrap.appendChild(pill);
  }
}

function hydrateFolderThumbnails(gridEl, paths) {
  const missing = paths.filter(p => p && !_thumbCache.has(p));
  if (!missing.length) return;
  // Fetch in batches of 12 (matching backend MAX_BATCH)
  const batch = missing.slice(0, 12);
  ipc.getRecentPdfThumbnails(batch, 260)
    .then(results => {
      if (!Array.isArray(results)) return;
      for (const rec of results) {
        if (!rec || typeof rec.path !== 'string') continue;
        _thumbCache.set(rec.path, {
          dataUrl: isSafeRasterDataUrl(rec.thumbnail_data_url) ? rec.thumbnail_data_url : null,
          pageCount: Number(rec.page_count) || 0,
        });
      }
      if (!gridEl) return;
      for (const card of gridEl.querySelectorAll('.recent-file-item')) {
        const p = card.getAttribute('data-path') || '';
        const entry = _thumbCache.get(p);
        if (!entry || !entry.dataUrl) continue;
        const cover = card.querySelector('.recent-file-cover');
        if (!cover || cover.querySelector('.recent-cover-thumb-wrap')) continue;
        const wrap = document.createElement('div');
        wrap.className = 'recent-cover-thumb-wrap loaded';
        const img = document.createElement('img');
        img.className = 'recent-cover-thumb';
        img.alt = '';
        img.decoding = 'async';
        img.draggable = false;
        img.src = entry.dataUrl;
        wrap.appendChild(img);
        cover.appendChild(wrap);
      }
      if (missing.length > 12) {
        hydrateFolderThumbnails(gridEl, missing.slice(12));
      }
    })
    .catch(() => {});
}

function buildLibraryCard(file) {
  const card = document.createElement('div');
  card.className = 'recent-file-item';
  card.setAttribute('role', 'button');
  card.tabIndex = 0;
  card.dataset.path = file.path;
  card.title = file.path;

  const cover = document.createElement('div');
  cover.className = 'recent-file-cover';

  // Crisp archival paper sheet placeholder underneath thumbnail (matches Recent shelf)
  const paper = document.createElement('div');
  paper.className = 'recent-cover-page';
  paper.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 4; i++) {
    const ln = document.createElement('span');
    ln.className = 'recent-cover-line' + (i === 0 ? ' title' : i === 3 ? ' short' : '');
    paper.appendChild(ln);
  }
  cover.appendChild(paper);

  const favBtn = document.createElement('button');
  favBtn.type = 'button';
  favBtn.className = 'library-fav-btn' + (_favorites.has(file.path) ? ' is-fav' : '');
  favBtn.title = _favorites.has(file.path) ? 'Remove from Favorites' : 'Add to Favorites';
  favBtn.setAttribute('aria-label', favBtn.title);
  favBtn.textContent = _favorites.has(file.path) ? '★' : '☆';
  favBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const nowFav = toggleFavoritePath(file.path);
    favBtn.classList.toggle('is-fav', nowFav);
    favBtn.textContent = nowFav ? '★' : '☆';
    favBtn.title = nowFav ? 'Remove from Favorites' : 'Add to Favorites';
  });
  cover.appendChild(favBtn);

  const cached = _thumbCache.get(file.path);
  if (cached && cached.dataUrl) {
    const wrap = document.createElement('div');
    wrap.className = 'recent-cover-thumb-wrap loaded';
    const img = document.createElement('img');
    img.className = 'recent-cover-thumb';
    img.alt = '';
    img.src = cached.dataUrl;
    wrap.appendChild(img);
    cover.appendChild(wrap);
  }

  const info = document.createElement('div');
  info.className = 'recent-file-info';

  const nameRow = document.createElement('div');
  nameRow.className = 'recent-file-name-row';
  const nameEl = document.createElement('span');
  nameEl.className = 'recent-file-name';
  nameEl.textContent = file.name || folderBasename(file.path);
  nameRow.appendChild(nameEl);

  const subRow = document.createElement('div');
  subRow.className = 'shelf-card-sub';
  const leftMeta = document.createElement('span');
  leftMeta.className = 'recent-file-path';
  leftMeta.textContent = file.relative_dir || formatFileSize(file.size_bytes);
  const rightMeta = document.createElement('span');
  rightMeta.className = 'recent-file-time';
  rightMeta.textContent = formatModAge(file.modified_ms);
  subRow.appendChild(leftMeta);
  subRow.appendChild(rightMeta);

  info.appendChild(nameRow);
  info.appendChild(subRow);
  card.appendChild(cover);
  card.appendChild(info);

  const activate = () => {
    if (_onOpenFile) void _onOpenFile(file.path, null);
  };
  card.addEventListener('click', activate);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate();
    }
  });
  return card;
}

function clearSearchResultsUI() {
  const hitsEl = $('librarySearchHits');
  const statusEl = $('librarySearchStatus');
  const clearBtn = $('btnLibContentSearchClear');
  if (hitsEl) {
    hitsEl.textContent = '';
    hitsEl.classList.add('hidden');
  }
  if (statusEl) {
    statusEl.textContent = '';
    statusEl.classList.add('hidden');
  }
  if (clearBtn) clearBtn.classList.add('hidden');
}

async function runCrossPdfSearch() {
  if (_activeTab === 'recent' || _activeTab === 'favorites') return;
  const input = /** @type {HTMLInputElement | null} */ ($('inputLibContentSearch'));
  const hitsEl = $('librarySearchHits');
  const statusEl = $('librarySearchStatus');
  const clearBtn = $('btnLibContentSearchClear');
  const q = input ? input.value.trim() : '';
  if (!q) {
    clearSearchResultsUI();
    return;
  }
  const token = ++_searchSeq;
  if (clearBtn) clearBtn.classList.remove('hidden');
  if (statusEl) {
    statusEl.textContent = `Searching PDFs for "${q}"…`;
    statusEl.classList.remove('hidden');
  }
  if (hitsEl) {
    hitsEl.textContent = '';
    hitsEl.classList.add('hidden');
  }
  try {
    const res = await ipc.searchLibraryFolder(_activeTab, q, 60);
    if (token !== _searchSeq) return;
    const hits = Array.isArray(res?.hits) ? res.hits : [];
    const scanned = Number(res?.searched_files) || 0;
    if (statusEl) {
      statusEl.textContent = hits.length
        ? `${hits.length}${res?.truncated ? '+' : ''} match${hits.length === 1 ? '' : 'es'} across ${scanned} PDF${scanned === 1 ? '' : 's'}`
        : `No matches for "${q}" across ${scanned} PDF${scanned === 1 ? '' : 's'}.`;
      statusEl.classList.remove('hidden');
    }
    if (!hitsEl || !hits.length) return;
    const frag = document.createDocumentFragment();
    for (const hit of hits) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'library-search-hit';
      btn.setAttribute('role', 'listitem');
      const head = document.createElement('div');
      head.className = 'library-search-hit-head';
      const fname = document.createElement('span');
      fname.textContent = hit.file_name || folderBasename(hit.path);
      const pg = document.createElement('span');
      pg.className = 'library-search-hit-page';
      pg.textContent = `Page ${(Number(hit.page_index) || 0) + 1}`;
      head.appendChild(fname);
      head.appendChild(pg);

      const snip = document.createElement('div');
      snip.className = 'library-search-hit-snippet';
      snip.textContent = hit.snippet || '';

      btn.appendChild(head);
      btn.appendChild(snip);
      btn.addEventListener('click', () => {
        if (_onOpenFile) void _onOpenFile(hit.path, Number(hit.page_index) || 0);
      });
      frag.appendChild(btn);
    }
    hitsEl.appendChild(frag);
    hitsEl.classList.remove('hidden');
  } catch (err) {
    if (token !== _searchSeq) return;
    if (statusEl) {
      statusEl.textContent = `Search failed: ${err}`;
      statusEl.classList.remove('hidden');
    }
  }
}

export async function renderActiveLibraryTab() {
  const recentSection = $('recentFilesContainer');
  const folderSection = $('libraryFolderView');
  const gridEl = $('libraryFolderGrid');
  const emptyEl = $('libraryFolderEmpty');
  const headingEl = $('libraryFolderHeading');
  const pathSubEl = $('libraryFolderPathSub');
  const searchForm = $('libraryContentSearchForm');
  const newBtn = $('btnLibNewNotebook');
  const refreshBtn = $('btnLibRefreshFolder');
  const newForm = $('libraryNewNotebookForm');
  if (!recentSection || !folderSection || !gridEl) return;

  if (_activeTab === 'recent') {
    recentSection.classList.remove('hidden');
    folderSection.classList.add('hidden');
    return;
  }

  recentSection.classList.add('hidden');
  folderSection.classList.remove('hidden');
  if (newForm) newForm.classList.add('hidden');
  clearSearchResultsUI();
  const searchInput = /** @type {HTMLInputElement | null} */ ($('inputLibContentSearch'));
  if (searchInput) searchInput.value = '';

  if (_activeTab === 'favorites') {
    if (headingEl) headingEl.textContent = 'Favorite Notebooks';
    if (pathSubEl) pathSubEl.textContent = '';
    if (searchForm) searchForm.classList.add('hidden');
    if (newBtn) newBtn.classList.add('hidden');
    if (refreshBtn) refreshBtn.classList.add('hidden');

    gridEl.textContent = '';
    const favList = [..._favorites].map(p => ({
      path: p,
      name: folderBasename(p),
      relative_dir: '',
      size_bytes: 0,
      modified_ms: 0,
    }));
    if (emptyEl) {
      emptyEl.textContent = 'Star any notebook to keep it here.';
      emptyEl.classList.toggle('hidden', favList.length > 0);
    }
    const frag = document.createDocumentFragment();
    for (const f of favList) frag.appendChild(buildLibraryCard(f));
    gridEl.appendChild(frag);
    hydrateFolderThumbnails(gridEl, favList.map(f => f.path));
    return;
  }

  const folder = _folders.find(f => f.path === _activeTab);
  if (!folder) {
    _activeTab = 'recent';
    renderFolderPills();
    void renderActiveLibraryTab();
    return;
  }

  if (headingEl) headingEl.textContent = folder.label;
  if (pathSubEl) {
    pathSubEl.textContent = folder.path;
    pathSubEl.title = folder.path;
  }
  if (searchForm) searchForm.classList.remove('hidden');
  if (newBtn) newBtn.classList.remove('hidden');
  if (refreshBtn) refreshBtn.classList.remove('hidden');

  gridEl.textContent = '';
  if (emptyEl) {
    emptyEl.textContent = 'Scanning folder…';
    emptyEl.classList.remove('hidden');
  }

  try {
    const files = await ipc.scanLibraryFolder(folder.path);
    if (_activeTab !== folder.path) return;
    if (emptyEl) {
      emptyEl.textContent = 'No PDF files found in this folder.';
      emptyEl.classList.toggle('hidden', files.length > 0);
    }
    const frag = document.createDocumentFragment();
    for (const f of files) frag.appendChild(buildLibraryCard(f));
    gridEl.appendChild(frag);
    hydrateFolderThumbnails(gridEl, files.map(f => f.path));
  } catch (err) {
    if (_activeTab !== folder.path) return;
    if (emptyEl) {
      emptyEl.textContent = `Could not read folder: ${err}`;
      emptyEl.classList.remove('hidden');
    }
  }
}

/**
 * Initialize Pinned OS Folders, Favorites, and Cross-PDF Search in the Library view.
 * @param {{ onOpenFile: (path: string, pageIndex?: number | null) => Promise<void> }} opts
 */
export function initLibraryFolders({ onOpenFile }) {
  _onOpenFile = onOpenFile;
  _folders = loadPinnedFolders();
  _favorites = loadFavorites();
  renderFolderPills();

  const recentBtn = $('btnLibTabRecent');
  const favBtn = $('btnLibTabFavorites');
  const pinBtn = $('btnLibPinFolder');
  const refreshBtn = $('btnLibRefreshFolder');
  const newBtn = $('btnLibNewNotebook');
  const newForm = $('libraryNewNotebookForm');
  const newInput = /** @type {HTMLInputElement | null} */ ($('inputLibNewNotebookName'));
  const newTpl = /** @type {HTMLSelectElement | null} */ ($('selectLibNewNotebookTpl'));
  const newCancel = $('btnLibNewNotebookCancel');
  const searchForm = $('libraryContentSearchForm');
  const searchInput = /** @type {HTMLInputElement | null} */ ($('inputLibContentSearch'));
  const searchClear = $('btnLibContentSearchClear');

  if (recentBtn) {
    recentBtn.addEventListener('click', () => {
      _activeTab = 'recent';
      renderFolderPills();
      void renderActiveLibraryTab();
    });
  }
  if (favBtn) {
    favBtn.addEventListener('click', () => {
      _activeTab = 'favorites';
      renderFolderPills();
      void renderActiveLibraryTab();
    });
  }
  if (pinBtn) {
    pinBtn.addEventListener('click', async () => {
      try {
        const picked = await ipc.pickLibraryFolderDialog();
        if (!picked) return;
        const normalized = String(picked).trim();
        if (!normalized) return;
        if (!_folders.some(f => f.path === normalized)) {
          _folders.push({
            path: normalized,
            label: folderBasename(normalized),
            pinnedAt: Date.now(),
          });
          savePinnedFolders();
        }
        _activeTab = normalized;
        renderFolderPills();
        await renderActiveLibraryTab();
        showToast(`Pinned folder "${folderBasename(normalized)}"`, 'success');
      } catch (err) {
        if (String(err) !== 'CANCELLED') {
          showToast(`Could not pin folder: ${err}`, 'error');
        }
      }
    });
  }
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => void renderActiveLibraryTab());
  }
  if (newBtn && newForm && newInput) {
    newBtn.addEventListener('click', () => {
      newForm.classList.toggle('hidden');
      if (!newForm.classList.contains('hidden')) {
        const stamp = new Date().toISOString().slice(0, 10);
        newInput.value = `Notes ${stamp}`;
        newInput.focus();
        newInput.select();
      }
    });
  }
  if (newCancel && newForm) {
    newCancel.addEventListener('click', () => newForm.classList.add('hidden'));
  }
  if (newForm && newInput) {
    newForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (_activeTab === 'recent' || _activeTab === 'favorites') return;
      const name = newInput.value.trim();
      if (!name) {
        showToast('Enter a notebook title first', 'info');
        return;
      }
      const tpl = newTpl ? newTpl.value : 'blank';
      try {
        const createdPath = await ipc.createNotebookInFolder(_activeTab, name, {
          template: tpl === 'blank' ? null : tpl,
        });
        newForm.classList.add('hidden');
        showToast(`Created ${folderBasename(createdPath)}`, 'success');
        if (_onOpenFile) await _onOpenFile(createdPath, 0);
      } catch (err) {
        showToast(String(err), 'error');
      }
    });
  }
  if (searchForm) {
    searchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void runCrossPdfSearch();
    });
  }
  if (searchClear && searchInput) {
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      clearSearchResultsUI();
      searchInput.focus();
    });
  }
}
