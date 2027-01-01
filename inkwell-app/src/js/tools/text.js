/* ============================================================================
 * tools/text.js — Interactive Sticky Notes & Inline Text Editor Adapter for Inkwell
 * Creates editable floating keyboard text notes and updates document text objects.
 * ========================================================================== */

import { state, $, emit } from '../core/state.js';
import * as documentOps from '../core/document.js';
import * as ipc from '../core/ipc.js';
import * as compositor from '../render/compositor.js';

let _activeEditingObj = null;
let _activeEditingOriginalStyle = null;
let _isNewNote = false;
let _activeEditingZoom = 1.0;

export function onTextToolClick(e, ptWorld, pane, viewport) {
  if (_activeEditingObj) {
    commitEditing();
    return;
  }
  const pageCoord = viewport.worldToPage(ptWorld[0], ptWorld[1], pane);
  const activeSheet = pageCoord.sheet;
  const pl = viewport.getPageLayout(activeSheet, pane);
  const px = ptWorld[0] - pl.x;
  const py = ptWorld[1] - pl.y;

  // Check if clicking directly on an existing non-deleted text note on activeSheet
  const hit = (state.textObjects || []).find(t => {
    if (t.deleted || t.sheet !== activeSheet) return false;
    const w = t.width || 140;
    const h = t.height || 32;
    return px >= t.x - 6 && px <= t.x + w + 6 && py >= t.y - 6 && py <= t.y + h + 6;
  });

  if (hit) {
    _isNewNote = false;
    startEditing(hit, viewport, pane);
    return;
  }

  const newTextObj = {
    id: 'txt_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    sheet: activeSheet,
    x: px,
    y: py,
    text: '',
    fontSize: 16,
    color: state.textColor || '#141724',
    bold: false,
    italic: false,
    width: 140,
    height: 32,
    deleted: false,
  };

  _isNewNote = true;
  startEditing(newTextObj, viewport, pane);
}

export function startEditing(textObj, viewport, pane = 'left', options = {}) {
  _activeEditingObj = textObj;
  _activeEditingOriginalStyle = textObj ? {
    fontSize: textObj.fontSize,
    bold: textObj.bold,
    italic: textObj.italic,
    color: textObj.color,
  } : null;
  if (options && options.isNew !== undefined) _isNewNote = !!options.isNew;
  const editor = $('inlineTextEditor');
  const textarea = /** @type {HTMLTextAreaElement | null} */ ($('inlineTextarea'));
  if (!editor || !textarea || !viewport) return;

  const pl = viewport.getPageLayout(textObj.sheet || 0, pane);
  const [sx, sy] = viewport.worldToScreen(pl.x + textObj.x, pl.y + textObj.y, pane);
  const z = (pane === 'right' && viewport.splitMode) ? (viewport.rightZoom || 1) : (viewport.zoom || 1);
  _activeEditingZoom = Math.max(0.25, z);

  editor.classList.remove('hidden');
  const stageEl = $('stage');
  const stageW = stageEl && stageEl.clientWidth > 0 ? stageEl.clientWidth : (typeof window !== 'undefined' ? window.innerWidth : 1024);
  const stageH = stageEl && stageEl.clientHeight > 0 ? stageEl.clientHeight : (typeof window !== 'undefined' ? window.innerHeight : 768);
  const edW = Math.max(editor.offsetWidth || 220, 220);
  const edH = Math.max(editor.offsetHeight || 110, 110);
  const clampedX = Math.max(8, Math.min(Math.max(8, stageW - edW - 8), sx));
  const clampedY = Math.max(8, Math.min(Math.max(8, stageH - edH - 8), sy));

  editor.style.left = `${clampedX}px`;
  editor.style.top = `${clampedY}px`;

  const fontSize = textObj.fontSize || 16;
  textarea.value = textObj.text || '';
  textarea.style.fontSize = `${Math.round(fontSize * _activeEditingZoom * 10) / 10}px`;
  textarea.style.color = textObj.color || '#141724';
  textarea.style.fontWeight = textObj.bold ? 'bold' : 'normal';
  textarea.style.fontStyle = textObj.italic ? 'italic' : 'normal';

  const lbl = $('lblTextSize');
  if (lbl) lbl.textContent = `${fontSize}pt`;
  const btnBold = $('btnTextBold');
  if (btnBold) btnBold.classList.toggle('active', !!textObj.bold);
  const btnItalic = $('btnTextItalic');
  if (btnItalic) btnItalic.classList.toggle('active', !!textObj.italic);
  document.querySelectorAll('.text-color-swatch').forEach(sw => {
    sw.classList.toggle('active', sw.getAttribute('data-color') === (textObj.color || '#141724'));
  });

  requestAnimationFrame(() => {
    textarea.focus();
    textarea.select();
  });
}

export function commitEditing() {
  const editor = $('inlineTextEditor');
  const textarea = /** @type {HTMLTextAreaElement | null} */ ($('inlineTextarea'));
  if (!editor || !textarea || !_activeEditingObj) return;

  const val = textarea.value.trim();
  editor.classList.add('hidden');

  if (val.length === 0) {
    if (!_isNewNote) {
      documentOps.deleteTextObject(_activeEditingObj.id, { recordHistory: true });
      ipc.journalTextMutation('delete', _activeEditingObj);
    }
  } else {
    _activeEditingObj.text = val;
    documentOps.upsertTextObject(_activeEditingObj, { recordHistory: true, isNew: _isNewNote });
    ipc.journalTextMutation('upsert', _activeEditingObj);
  }

  _activeEditingObj = null;
  _activeEditingOriginalStyle = null;
  _isNewNote = false;
  compositor.redrawAll();
}

export function cancelEditing() {
  const editor = $('inlineTextEditor');
  if (editor) editor.classList.add('hidden');
  if (_activeEditingObj && !_isNewNote && _activeEditingOriginalStyle) {
    _activeEditingObj.fontSize = _activeEditingOriginalStyle.fontSize;
    _activeEditingObj.bold = _activeEditingOriginalStyle.bold;
    _activeEditingObj.italic = _activeEditingOriginalStyle.italic;
    _activeEditingObj.color = _activeEditingOriginalStyle.color;
  }
  _activeEditingObj = null;
  _activeEditingOriginalStyle = null;
  _isNewNote = false;
}

export function changeFontSize(delta) {
  if (!_activeEditingObj) return;
  const cur = _activeEditingObj.fontSize || 16;
  const next = Math.max(8, Math.min(72, cur + delta));
  _activeEditingObj.fontSize = next;
  const lbl = $('lblTextSize');
  if (lbl) lbl.textContent = `${next}pt`;
  const textarea = $('inlineTextarea');
  if (textarea) textarea.style.fontSize = `${Math.round(next * _activeEditingZoom * 10) / 10}px`;
}

export function toggleBold() {
  if (!_activeEditingObj) return;
  _activeEditingObj.bold = !_activeEditingObj.bold;
  const textarea = $('inlineTextarea');
  if (textarea) textarea.style.fontWeight = _activeEditingObj.bold ? 'bold' : 'normal';
  const btn = $('btnTextBold');
  if (btn) btn.classList.toggle('active', _activeEditingObj.bold);
}

export function toggleItalic() {
  if (!_activeEditingObj) return;
  _activeEditingObj.italic = !_activeEditingObj.italic;
  const textarea = $('inlineTextarea');
  if (textarea) textarea.style.fontStyle = _activeEditingObj.italic ? 'italic' : 'normal';
  const btn = $('btnTextItalic');
  if (btn) btn.classList.toggle('active', _activeEditingObj.italic);
}

export function setColor(hex) {
  if (!_activeEditingObj) return;
  _activeEditingObj.color = hex;
  state.textColor = hex;
  const textarea = $('inlineTextarea');
  if (textarea) textarea.style.color = hex;
  document.querySelectorAll('.text-color-swatch').forEach(sw => {
    sw.classList.toggle('active', sw.getAttribute('data-color') === hex);
  });
}

export function deleteActiveTextBox() {
  if (!_activeEditingObj) return;
  const editor = $('inlineTextEditor');
  if (editor) editor.classList.add('hidden');
  if (!_isNewNote) {
    documentOps.deleteTextObject(_activeEditingObj.id, { recordHistory: true });
    ipc.journalTextMutation('delete', _activeEditingObj);
  }
  _activeEditingObj = null;
  _isNewNote = false;
  compositor.redrawAll();
}

export function initTextToolbar() {
  $('btnTextSizeDec') && $('btnTextSizeDec').addEventListener('click', () => changeFontSize(-2));
  $('btnTextSizeInc') && $('btnTextSizeInc').addEventListener('click', () => changeFontSize(2));
  $('btnTextBold') && $('btnTextBold').addEventListener('click', () => toggleBold());
  $('btnTextItalic') && $('btnTextItalic').addEventListener('click', () => toggleItalic());
  $('btnTextDeleteBox') && $('btnTextDeleteBox').addEventListener('click', () => deleteActiveTextBox());

  document.querySelectorAll('.text-color-swatch').forEach(sw => {
    sw.addEventListener('click', () => {
      const color = sw.getAttribute('data-color');
      if (color) setColor(color);
    });
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initTextToolbar);
  } else {
    initTextToolbar();
  }
}
