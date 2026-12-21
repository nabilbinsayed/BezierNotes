/* ============================================================================
 * ui/command-palette.js — Searchable Command Palette & Shortcuts Modal for Inkwell
 * Provides quick global command launching with fuzzy search and key navigation.
 * ========================================================================== */

import { $, escapeHtml } from '../core/state.js';
import * as commandsModule from '../core/commands.js';

let _selectedIndex = 0;
let _currentMatches = [];

export function openCommandPalette() {
  const modal = $('cmdPaletteModal');
  const input = /** @type {HTMLInputElement | null} */ ($('cmdPaletteInput'));
  if (!modal || !input) return;

  modal.classList.remove('hidden');
  input.value = '';
  input.setAttribute('aria-expanded', 'true');
  _selectedIndex = 0;
  filterCommands('');
  input.focus();
}

export function closeCommandPalette() {
  const modal = $('cmdPaletteModal');
  const input = /** @type {HTMLInputElement | null} */ ($('cmdPaletteInput'));
  if (modal) modal.classList.add('hidden');
  if (input) {
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
}

export function initCommandPalette() {
  const modal = $('cmdPaletteModal');
  const input = /** @type {HTMLInputElement | null} */ ($('cmdPaletteInput'));
  const list = $('cmdPaletteResults');
  if (!modal || !input) return;

  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', 'cmdPaletteResults');
  input.setAttribute('aria-expanded', 'false');
  if (list) {
    list.setAttribute('role', 'listbox');
    if (!list.getAttribute('aria-label')) list.setAttribute('aria-label', 'Matching commands');
  }

  modal.addEventListener('click', e => {
    if (e.target === modal) {
      closeCommandPalette();
    }
  });

  input.addEventListener('input', e => {
    _selectedIndex = 0;
    filterCommands(/** @type {HTMLInputElement} */ (e.target).value);
  });

  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (_currentMatches.length > 0) {
        _selectedIndex = (_selectedIndex + 1) % _currentMatches.length;
        updateSelectionHighlight();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (_currentMatches.length > 0) {
        _selectedIndex = (_selectedIndex - 1 + _currentMatches.length) % _currentMatches.length;
        updateSelectionHighlight();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (_currentMatches.length > 0 && _currentMatches[_selectedIndex]) {
        const cmd = _currentMatches[_selectedIndex];
        closeCommandPalette();
        commandsModule.commands.execute(cmd.id);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCommandPalette();
    }
  });

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && modal && !modal.classList.contains('hidden')) {
      closeCommandPalette();
    }
  });
}

function updateSelectionHighlight() {
  const list = $('cmdPaletteResults');
  const input = /** @type {HTMLInputElement | null} */ ($('cmdPaletteInput'));
  if (!list) return;
  const items = list.querySelectorAll('.cmd-item');
  let activeId = '';
  items.forEach((item, idx) => {
    const isSelected = idx === _selectedIndex;
    item.classList.toggle('selected', isSelected);
    item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    if (isSelected) {
      activeId = item.id || '';
      item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  });
  if (input) {
    if (activeId) input.setAttribute('aria-activedescendant', activeId);
    else input.removeAttribute('aria-activedescendant');
  }
}

export function filterCommands(query) {
  const list = $('cmdPaletteResults');
  const input = /** @type {HTMLInputElement | null} */ ($('cmdPaletteInput'));
  if (!list) return;
  if (!list.getAttribute('role')) list.setAttribute('role', 'listbox');

  const allCmds = commandsModule.commands.getAll();
  const q = (query || '').toLowerCase().trim();

  _currentMatches = allCmds.filter(cmd => {
    if (!q) return true;
    return cmd.title.toLowerCase().includes(q) || (cmd.category && cmd.category.toLowerCase().includes(q));
  });

  if (!_currentMatches.length) {
    list.innerHTML = `<div class="cmd-empty-state">No matching commands for "${escapeHtml(query)}"</div>`;
    if (input) input.removeAttribute('aria-activedescendant');
    return;
  }

  list.innerHTML = _currentMatches.map((cmd, idx) => {
    const isSelected = idx === _selectedIndex;
    const shortcutHtml = cmd.shortcut ? `<kbd class="cmd-shortcut">${escapeHtml(Array.isArray(cmd.shortcut) ? cmd.shortcut.join(' / ') : cmd.shortcut)}</kbd>` : '';
    return `
      <div id="cmd-item-${idx}" class="cmd-item ${isSelected ? 'selected' : ''}" role="option" aria-selected="${isSelected ? 'true' : 'false'}" data-index="${idx}">
        <div class="cmd-item-main">
          <span class="cmd-item-title">${escapeHtml(cmd.title)}</span>
          <span class="cmd-item-cat">${escapeHtml(cmd.category)}</span>
        </div>
        ${shortcutHtml}
      </div>
    `;
  }).join('');

  if (input) {
    input.setAttribute('aria-activedescendant', `cmd-item-${_selectedIndex}`);
  }

  list.querySelectorAll('.cmd-item').forEach(item => {
    item.addEventListener('click', () => {
      const idx = parseInt(item.getAttribute('data-index'), 10);
      if (!isNaN(idx) && _currentMatches[idx]) {
        closeCommandPalette();
        commandsModule.commands.execute(_currentMatches[idx].id);
      }
    });
  });
}
