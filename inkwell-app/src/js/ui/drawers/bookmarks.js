/* ============================================================================
 * ui/drawers/bookmarks.js — User Bookmarks Drawer
 * ========================================================================== */

import { icon } from '../icons.js';
import { state, $, emit } from '../../core/state.js';
import { getGoToPageCallback, getTargetNavPane } from './shared.js';

export function bindBookmarkEvents() {
  const addCurrentPageBookmark = () => {
    const activePage = state.leftSheet != null ? state.leftSheet : 0;
    if (!state.bookmarks) state.bookmarks = [];
    const exists = state.bookmarks.some(b => b.page === activePage);
    if (exists) {
      emit('toast', { message: `Page ${activePage + 1} is already bookmarked`, type: 'info' });
      return;
    }
    state.bookmarks.push({
      id: 'bm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      page: activePage,
      label: `Page ${activePage + 1}`,
      createdAt: Date.now(),
    });
    state.isDirty = true;
    emit('documentChanged', { type: 'bookmark_change' });
    renderBookmarks();
    emit('toast', { message: `Bookmarked Page ${activePage + 1}`, type: 'success' });
  };

  $('btnAddBookmark') && $('btnAddBookmark').addEventListener('click', addCurrentPageBookmark);
  $('btnOutlineAddBookmark') && $('btnOutlineAddBookmark').addEventListener('click', addCurrentPageBookmark);
}

export function renderBookmarks() {
  const list = $('bookmarksList');
  if (!list) return;

  const bookmarks = state.bookmarks || [];
  if (!bookmarks.length) {
    list.innerHTML = `
      <div class="drawer-empty-state">
        <div class="empty-state-icon">${icon('bookmark', 28)}</div>
        <div class="empty-state-title">No Bookmarks Yet</div>
        <div class="empty-state-desc">Click "Bookmark Current Page" above to save quick reference points.</div>
      </div>
    `;
    return;
  }

  list.textContent = '';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  for (const bm of bookmarks) {
    const card = document.createElement('div');
    card.className = 'bookmark-card' + (bm.page === state.leftSheet ? ' active' : '');
    card.dataset.page = String(bm.page);
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'button');

    const info = document.createElement('div');
    info.className = 'bookmark-info';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'bookmark-title';
    titleSpan.textContent = bm.label || `Page ${bm.page + 1}`;

    const metaSpan = document.createElement('span');
    metaSpan.className = 'bookmark-meta';
    metaSpan.textContent = `Page ${bm.page + 1}`;

    info.appendChild(titleSpan);
    info.appendChild(metaSpan);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'bookmark-delete-btn';
    delBtn.title = 'Remove Bookmark';
    delBtn.dataset.id = String(bm.id ?? '');

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.5');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M18 6 6 18M6 6l12 12');
    svg.appendChild(path);
    delBtn.appendChild(svg);

    const activateBookmarkCard = () => {
      const pageIdx = parseInt(card.dataset.page, 10);
      const goToPage = getGoToPageCallback();
      if (!isNaN(pageIdx) && typeof goToPage === 'function') {
        const targetPane = getTargetNavPane();
        goToPage(pageIdx, targetPane);
        list.querySelectorAll('.bookmark-card').forEach(c => c.classList.remove('active'));
        card.classList.add('active');
      }
    };

    card.addEventListener('click', e => {
      if (/** @type {HTMLElement | null} */ (e.target)?.closest('.bookmark-delete-btn')) return;
      activateBookmarkCard();
    });

    card.addEventListener('keydown', e => {
      if (/** @type {HTMLElement | null} */ (e.target)?.closest('.bookmark-delete-btn')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activateBookmarkCard();
      }
    });

    delBtn.addEventListener('click', e => {
      e.stopPropagation();
      const bmId = delBtn.dataset.id;
      if (!bmId) return;
      state.bookmarks = (state.bookmarks || []).filter(b => String(b.id) !== String(bmId));
      state.isDirty = true;
      emit('documentChanged', { type: 'bookmark_change' });
      renderBookmarks();
      emit('toast', { message: 'Bookmark removed', type: 'info' });
    });

    card.appendChild(info);
    card.appendChild(delBtn);
    list.appendChild(card);
  }
}
