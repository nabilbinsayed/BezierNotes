/* ============================================================================
 * ui/drawers/outline.js — Document Outline / TOC Drawer
 * ========================================================================== */

import { state, $, escapeHtml } from '../../core/state.js';
import { getGoToPageCallback, getTargetNavPane } from './shared.js';

export function renderOutline() {
  const container = $('outlineList');
  const emptyState = $('outlineEmptyState');
  if (!container) return;

  const outline = state.outline || [];
  if (!outline.length) {
    container.innerHTML = '';
    if (emptyState) emptyState.classList.remove('hidden');
    return;
  }

  if (emptyState) emptyState.classList.add('hidden');

  function renderTree(nodes, depth = 0) {
    return nodes.map(node => {
      const hasChildren = node.children && node.children.length > 0;
      const targetPage = node.page_index != null ? node.page_index : null;
      const pageLabel = targetPage != null ? `p. ${targetPage + 1}` : '';
      const childrenHtml = hasChildren ? `<div class="outline-children">${renderTree(node.children, depth + 1)}</div>` : '';

      return `
        <div class="outline-item" data-page="${targetPage != null ? targetPage : ''}">
          <div class="outline-header" data-page="${targetPage != null ? targetPage : ''}">
            <button class="outline-toggle ${hasChildren ? '' : 'leaf'}" title="Toggle section">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m6 9 6 6 6-6"/></svg>
            </button>
            <span class="outline-title" title="${escapeHtml(node.title)}">${escapeHtml(node.title)}</span>
            ${pageLabel ? `<span class="outline-page-badge">${pageLabel}</span>` : ''}
          </div>
          ${childrenHtml}
        </div>
      `;
    }).join('');
  }

  container.innerHTML = renderTree(outline);

  container.querySelectorAll('.outline-header').forEach(node => {
    const header = /** @type {HTMLElement} */ (node);
    header.addEventListener('click', e => {
      if (/** @type {HTMLElement | null} */ (e.target)?.closest('.outline-toggle')) return;
      const pageStr = header.dataset.page;
      const goToPage = getGoToPageCallback();
      if (pageStr !== '' && typeof goToPage === 'function') {
        const pageIdx = parseInt(pageStr, 10);
        if (!isNaN(pageIdx)) {
          const targetPane = getTargetNavPane();
          goToPage(pageIdx, targetPane);
          container.querySelectorAll('.outline-item').forEach(el => el.classList.remove('active'));
          header.closest('.outline-item').classList.add('active');
        }
      }
    });
  });

  container.querySelectorAll('.outline-toggle').forEach(toggleBtn => {
    toggleBtn.addEventListener('click', e => {
      e.stopPropagation();
      toggleBtn.classList.toggle('collapsed');
      const item = toggleBtn.closest('.outline-item');
      if (item) {
        const children = item.querySelector(':scope > .outline-children');
        if (children) {
          children.classList.toggle('hidden');
        }
      }
    });
  });
}
