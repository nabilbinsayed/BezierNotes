/* ============================================================================
 * ui/context-menu.js — Context Menus for Inkwell Canvas & Selection
 * Provides right-click contextual actions (Cut, Copy, Paste, Duplicate, Delete).
 * ========================================================================== */

import { state, $ } from '../core/state.js';
import * as clipboard from '../core/clipboard.js';
import * as commandsModule from '../core/commands.js';

let _lastContextMenuTarget = null;
/** @type {HTMLElement | null} */
let _prevFocus = null;

export function getLastContextMenuTarget() {
  return _lastContextMenuTarget;
}

export function clearLastContextMenuTarget() {
  _lastContextMenuTarget = null;
}

/** @param {HTMLElement} menu */
function getEnabledMenuItems(menu) {
  return /** @type {HTMLElement[]} */ (
    Array.from(menu.querySelectorAll('.ctx-menu-item')).filter(el =>
      !el.classList.contains('hidden') &&
      !el.classList.contains('disabled') &&
      el.getAttribute('aria-disabled') !== 'true'
    )
  );
}

/** @param {HTMLElement | null} item */
function isItemDisabled(item) {
  return !item || item.classList.contains('disabled') || item.getAttribute('aria-disabled') === 'true';
}

export function showContextMenu(screenX, screenY, contextInfo = {}) {
  const menu = $('canvasContextMenu');
  if (!menu) return;

  _lastContextMenuTarget = {
    screenX,
    screenY,
    ...contextInfo,
  };

  const active = /** @type {HTMLElement | null} */ (document.activeElement);
  if (active && !menu.contains(active)) {
    _prevFocus = active;
  }

  // Dynamically update enabled/disabled and visible states BEFORE measuring
  const hasSelection = (state.selectedStrokes && state.selectedStrokes.length > 0) ||
                       (state.selectedImages && state.selectedImages.length > 0) ||
                       (state.selectedTextObjects && state.selectedTextObjects.length > 0);
  const hasTextSelection = !!(state.selectedTextString && state.selectedTextString.length > 0);
  const canCopy = hasSelection || hasTextSelection;
  const canPaste = clipboard.hasClipboardContent() || true;

  const setItemEnabled = (id, enabled) => {
    const item = $(id);
    if (item) {
      item.classList.toggle('disabled', !enabled);
      item.setAttribute('aria-disabled', String(!enabled));
    }
  };

  setItemEnabled('ctxMenuCut', hasSelection);
  setItemEnabled('ctxMenuCopy', canCopy);
  setItemEnabled('ctxMenuCopySvg', hasSelection);
  setItemEnabled('ctxMenuDuplicate', hasSelection);
  setItemEnabled('ctxMenuDelete', hasSelection);
  setItemEnabled('ctxMenuPaste', canPaste);
  setItemEnabled('ctxMenuSelectAll', true);
  const convertible = typeof window !== 'undefined' && window.Ink &&
    typeof window.Ink.recognizeFreehandShape === 'function' &&
    (state.selectedStrokes || []).some(s => s && !s.deleted && !s.shape &&
      Array.isArray(s.points) && s.points.length >= 6 &&
      window.Ink.recognizeFreehandShape(s.points, s.base_width || 1.6));
  const convItem = $('ctxMenuConvertToShape');
  if (convItem) convItem.classList.toggle('hidden', !convertible);
  setItemEnabled('ctxMenuConvertToShape', !!convertible);

  const selImgs = (state.selectedImages || []).filter(im => im && !im.deleted);
  const selStrokes = (state.selectedStrokes || []).filter(s => s && !s.deleted);
  const hasSelImg = selImgs.length > 0;
  const hasOrderable = hasSelImg || selStrokes.length > 0;
  const allAbove = hasSelImg && selImgs.every(im => Boolean(im.aboveInk || im.above_ink));
  const toggleAboveItem = $('ctxMenuImageToggleAbove');
  if (toggleAboveItem) toggleAboveItem.classList.toggle('hidden', !hasSelImg);
  const toggleAboveLbl = $('ctxMenuImageToggleAboveLabel');
  if (toggleAboveLbl) toggleAboveLbl.textContent = allAbove ? 'Send Below Ink' : 'Bring Above Ink';
  const frontItem = $('ctxMenuImageFront');
  if (frontItem) frontItem.classList.toggle('hidden', !hasOrderable);
  const backItem = $('ctxMenuImageBack');
  if (backItem) backItem.classList.toggle('hidden', !hasOrderable);

  // Reveal invisibly to measure actual rendered dimensions so tall menus never clip
  menu.style.visibility = 'hidden';
  menu.classList.remove('hidden');
  const w = menu.offsetWidth || 190;
  const h = menu.offsetHeight || 240;
  const x = Math.max(10, Math.min(window.innerWidth - w - 10, screenX));
  const y = Math.max(10, Math.min(window.innerHeight - h - 10, screenY));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.style.visibility = '';

  const firstItem = getEnabledMenuItems(menu)[0];
  if (firstItem && typeof firstItem.focus === 'function') {
    firstItem.focus();
  }
}

export function hideContextMenu() {
  const menu = $('canvasContextMenu');
  const hadFocus = !!(menu && menu.contains(document.activeElement));
  if (menu) menu.classList.add('hidden');
  const prev = _prevFocus;
  _prevFocus = null;
  if (hadFocus && prev && prev.isConnected && typeof prev.focus === 'function') {
    try { prev.focus(); } catch (_) {}
  }
}

export function initContextMenu() {
  const menu = $('canvasContextMenu');
  if (menu) {
    if (!menu.getAttribute('role')) menu.setAttribute('role', 'menu');
    menu.querySelectorAll('.ctx-menu-item').forEach(item => {
      if (!item.getAttribute('role')) item.setAttribute('role', 'menuitem');
      if (!item.hasAttribute('tabindex')) item.setAttribute('tabindex', '-1');
    });

    menu.addEventListener('keydown', e => {
      if (menu.classList.contains('hidden')) return;
      const items = getEnabledMenuItems(menu);
      if (!items.length) return;
      const curIdx = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        const nextIdx = curIdx >= 0 ? (curIdx + 1) % items.length : 0;
        items[nextIdx].focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const prevIdx = curIdx >= 0 ? (curIdx - 1 + items.length) % items.length : items.length - 1;
        items[prevIdx].focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        items[0].focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        items[items.length - 1].focus();
      } else if (e.key === 'Enter' || e.key === ' ') {
        const active = /** @type {HTMLElement | null} */ (document.activeElement);
        if (active && menu.contains(active) && active.classList.contains('ctx-menu-item') && !isItemDisabled(active)) {
          e.preventDefault();
          e.stopPropagation();
          active.click();
        }
      }
    });
  }

  const bindItem = (id, handler) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('click', () => {
      if (isItemDisabled(el)) return;
      handler();
    });
  };

  bindItem('ctxMenuCut', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.cut');
  });

  bindItem('ctxMenuCopy', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.copy');
  });

  bindItem('ctxMenuCopySvg', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.copySvg');
  });

  bindItem('ctxMenuPaste', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.paste');
  });

  bindItem('ctxMenuDuplicate', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.duplicate');
  });

  bindItem('ctxMenuSelectAll', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.selectAll');
  });

  bindItem('ctxMenuDelete', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.delete');
  });

  bindItem('ctxMenuConvertToShape', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.convertToShape');
  });

  bindItem('ctxMenuImageToggleAbove', async () => {
    hideContextMenu();
    const { toggleSelectedImagesAboveInk } = await import('./popovers.js');
    toggleSelectedImagesAboveInk();
  });

  bindItem('ctxMenuImageFront', async () => {
    hideContextMenu();
    const { moveSelectedObjectsOrder } = await import('./popovers.js');
    moveSelectedObjectsOrder('front');
  });

  bindItem('ctxMenuImageBack', async () => {
    hideContextMenu();
    const { moveSelectedObjectsOrder } = await import('./popovers.js');
    moveSelectedObjectsOrder('back');
  });
}
