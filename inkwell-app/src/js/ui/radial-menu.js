/* ============================================================================
 * ui/radial-menu.js — Floating Stylus Barrel Radial Quick Menu for Inkwell
 * 6-slot circular action dial for instantaneous pen, highlighter, eraser, lasso tool switching.
 * ========================================================================== */

import { state, $ } from '../core/state.js';
import * as toolManager from '../tools/tool-manager.js';
import * as commandsModule from '../core/commands.js';
import * as commandPalette from './command-palette.js';

/** @type {HTMLElement | null} */
let _prevFocus = null;

export function showRadialMenu(screenX, screenY) {
  const menu = $('radialMenu');
  if (!menu) return;

  const active = /** @type {HTMLElement | null} */ (document.activeElement);
  if (active && !menu.contains(active)) {
    _prevFocus = active;
  }

  const menuSize = 240;
  const x = Math.max(10, Math.min(window.innerWidth - menuSize - 10, screenX - menuSize / 2));
  const y = Math.max(10, Math.min(window.innerHeight - menuSize - 10, screenY - menuSize / 2));

  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.classList.remove('hidden');

  updateRadialActiveTool();

  const focusTarget = /** @type {HTMLElement | null} */ (
    menu.querySelector('.radial-item.active') || menu.querySelector('.radial-item')
  );
  if (focusTarget && typeof focusTarget.focus === 'function') {
    focusTarget.focus();
  }
}

export function hideRadialMenu({ restoreFocus = true } = {}) {
  const menu = $('radialMenu');
  if (menu) menu.classList.add('hidden');
  const prev = _prevFocus;
  _prevFocus = null;
  if (restoreFocus && prev && prev.isConnected && typeof prev.focus === 'function') {
    try { prev.focus(); } catch (_) {}
  }
}

export function initRadialMenu() {
  const menu = $('radialMenu');
  if (!menu) return;

  menu.setAttribute('role', 'menu');
  const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');

  const items = /** @type {HTMLElement[]} */ (Array.from(menu.querySelectorAll('.radial-item')));
  items.forEach(item => {
    item.setAttribute('role', 'menuitem');
    if (item.getAttribute('data-action') === 'palette') {
      const sc = item.querySelector('.radial-shortcut');
      if (sc) sc.textContent = isMac ? '⌘K' : 'Ctrl+K';
      item.title = isMac ? 'Command Palette (⌘K)' : 'Command Palette (Ctrl+K)';
    }
    item.addEventListener('click', e => {
      e.stopPropagation();
      const tool = item.getAttribute('data-tool');
      const action = item.getAttribute('data-action');
      if (tool) {
        toolManager.setTool(tool);
        hideRadialMenu();
      } else if (action === 'undo') {
        hideRadialMenu();
        commandsModule.commands.execute('edit.undo');
      } else if (action === 'palette') {
        hideRadialMenu({ restoreFocus: false });
        commandPalette.openCommandPalette();
      } else {
        hideRadialMenu();
      }
    });
  });

  menu.addEventListener('keydown', e => {
    if (menu.classList.contains('hidden') || !items.length) return;
    const curIdx = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      items[(curIdx + 1) % items.length].focus();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      items[(curIdx - 1 + items.length) % items.length].focus();
    }
  });

  window.addEventListener('pointerdown', e => {
    if (menu && !menu.contains(/** @type {Node | null} */ (e.target)) && !menu.classList.contains('hidden')) {
      hideRadialMenu();
    }
  });

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && menu && !menu.classList.contains('hidden')) {
      e.preventDefault();
      hideRadialMenu();
    }
  });
}

function updateRadialActiveTool() {
  const menu = $('radialMenu');
  if (!menu) return;
  const current = state.activeTool || 'pen';
  menu.querySelectorAll('.radial-item').forEach(item => {
    item.classList.toggle('active', item.getAttribute('data-tool') === current);
  });
}
