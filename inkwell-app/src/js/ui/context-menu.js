/* ============================================================================
 * ui/context-menu.js — Context Menus for Inkwell Canvas & Selection
 * Provides right-click contextual actions (Cut, Copy, Paste, Duplicate, Delete).
 * ========================================================================== */

import { $ } from '../core/state.js';
import * as commandsModule from '../core/commands.js';

let _lastContextMenuTarget = null;

export function getLastContextMenuTarget() {
  return _lastContextMenuTarget;
}

export function clearLastContextMenuTarget() {
  _lastContextMenuTarget = null;
}

export function showContextMenu(screenX, screenY, contextInfo = {}) {
  const menu = $('canvasContextMenu');
  if (!menu) return;

  _lastContextMenuTarget = {
    screenX,
    screenY,
    ...contextInfo,
  };

  const w = 190;
  const h = 240;
  const x = Math.max(10, Math.min(window.innerWidth - w - 10, screenX));
  const y = Math.max(10, Math.min(window.innerHeight - h - 10, screenY));

  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  // Dynamically update enabled/disabled states of context menu items
  import('../core/state.js').then(({ state }) => {
    import('../core/clipboard.js').then(clipboard => {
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
    });
  });

  menu.classList.remove('hidden');
}

export function hideContextMenu() {
  const menu = $('canvasContextMenu');
  if (menu) menu.classList.add('hidden');
}

export function initContextMenu() {
  $('ctxMenuCut') && $('ctxMenuCut').addEventListener('click', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.cut');
  });

  $('ctxMenuCopy') && $('ctxMenuCopy').addEventListener('click', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.copy');
  });

  $('ctxMenuCopySvg') && $('ctxMenuCopySvg').addEventListener('click', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.copySvg');
  });

  $('ctxMenuPaste') && $('ctxMenuPaste').addEventListener('click', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.paste');
  });

  $('ctxMenuDuplicate') && $('ctxMenuDuplicate').addEventListener('click', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.duplicate');
  });

  $('ctxMenuSelectAll') && $('ctxMenuSelectAll').addEventListener('click', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.selectAll');
  });

  $('ctxMenuDelete') && $('ctxMenuDelete').addEventListener('click', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.delete');
  });

  $('ctxMenuConvertToShape') && $('ctxMenuConvertToShape').addEventListener('click', () => {
    hideContextMenu();
    commandsModule.commands.execute('edit.convertToShape');
  });

  $('ctxMenuImageToggleAbove') && $('ctxMenuImageToggleAbove').addEventListener('click', async () => {
    hideContextMenu();
    const { toggleSelectedImagesAboveInk } = await import('./popovers.js');
    toggleSelectedImagesAboveInk();
  });

  $('ctxMenuImageFront') && $('ctxMenuImageFront').addEventListener('click', async () => {
    hideContextMenu();
    const { moveSelectedObjectsOrder } = await import('./popovers.js');
    moveSelectedObjectsOrder('front');
  });

  $('ctxMenuImageBack') && $('ctxMenuImageBack').addEventListener('click', async () => {
    hideContextMenu();
    const { moveSelectedObjectsOrder } = await import('./popovers.js');
    moveSelectedObjectsOrder('back');
  });
}
