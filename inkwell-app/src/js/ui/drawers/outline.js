/* ============================================================================
 * ui/drawers/outline.js — Document Outline / TOC Drawer
 * ========================================================================== */

import { state, $ } from '../../core/state.js';
import { getGoToPageCallback, getTargetNavPane } from './shared.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function makeChevronSvg() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.5');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'm6 9 6 6 6-6');
  svg.appendChild(path);
  return svg;
}

export function renderOutline() {
  const container = $('outlineList');
  const emptyState = $('outlineEmptyState');
  if (!container) return;

  const outline = state.outline || [];
  container.textContent = '';
  if (!outline.length) {
    if (emptyState) emptyState.classList.remove('hidden');
    return;
  }

  if (emptyState) emptyState.classList.add('hidden');

  function buildNodes(nodes) {
    const frag = document.createDocumentFragment();
    for (const node of nodes) {
      const hasChildren = !!(node.children && node.children.length > 0);
      const targetPage = node.page_index != null ? node.page_index : null;

      const item = document.createElement('div');
      item.className = 'outline-item';
      item.dataset.page = targetPage != null ? String(targetPage) : '';

      const header = document.createElement('div');
      header.className = 'outline-header';
      header.dataset.page = targetPage != null ? String(targetPage) : '';
      header.setAttribute('tabindex', '0');
      header.setAttribute('role', 'button');

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = hasChildren ? 'outline-toggle' : 'outline-toggle leaf';
      toggleBtn.title = 'Toggle section';
      toggleBtn.appendChild(makeChevronSvg());
      toggleBtn.addEventListener('click', e => {
        e.stopPropagation();
        toggleBtn.classList.toggle('collapsed');
        const childrenEl = item.querySelector(':scope > .outline-children');
        if (childrenEl) childrenEl.classList.toggle('hidden');
      });

      const titleSpan = document.createElement('span');
      titleSpan.className = 'outline-title';
      const titleText = String(node.title || '');
      titleSpan.title = titleText;
      titleSpan.textContent = titleText;

      header.appendChild(toggleBtn);
      header.appendChild(titleSpan);

      if (targetPage != null) {
        const badge = document.createElement('span');
        badge.className = 'outline-page-badge';
        badge.textContent = `p. ${targetPage + 1}`;
        header.appendChild(badge);
      }

      const activateOutlineHeader = () => {
        const pageStr = header.dataset.page;
        const goToPage = getGoToPageCallback();
        if (pageStr !== '' && typeof goToPage === 'function') {
          const pageIdx = parseInt(pageStr, 10);
          if (!isNaN(pageIdx)) {
            const targetPane = getTargetNavPane();
            goToPage(pageIdx, targetPane);
            container.querySelectorAll('.outline-item').forEach(el => el.classList.remove('active'));
            item.classList.add('active');
          }
        }
      };

      header.addEventListener('click', e => {
        if (/** @type {HTMLElement | null} */ (e.target)?.closest('.outline-toggle')) return;
        activateOutlineHeader();
      });

      header.addEventListener('keydown', e => {
        if (/** @type {HTMLElement | null} */ (e.target)?.closest('.outline-toggle')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activateOutlineHeader();
        }
      });

      item.appendChild(header);

      if (hasChildren) {
        const childrenWrap = document.createElement('div');
        childrenWrap.className = 'outline-children';
        childrenWrap.appendChild(buildNodes(node.children));
        item.appendChild(childrenWrap);
      }

      frag.appendChild(item);
    }
    return frag;
  }

  container.appendChild(buildNodes(outline));
}
