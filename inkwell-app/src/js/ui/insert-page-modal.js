/**
 * Unified Insert Page & New Note stationery dialog.
 * Persists the user's last choices in localStorage, supports curated + custom
 * paper colors, ruling patterns, spacing, and live canvas stationery preview.
 */

import { state, $ } from '../core/state.js';
import { getViewport } from '../app/viewport-ref.js';
import * as templates from '../render/templates.js';

const PREFS_KEY = 'inkwell.pageSetupPrefs';

const DEFAULT_PREFS = {
  position: 'after_current',
  size: 'match_current',
  newNoteSize: 'a4',
  customW: 595,
  customH: 842,
  orientation: 'landscape',
  pattern: 'blank',
  paper: 'white',
  customHex: '#f5f0ff',
  spacingMode: 'standard',
};

const SPACING_MULTIPLIERS = {
  compact: 0.78,
  standard: 1.0,
  wide: 1.28,
};

let _modalMode = 'insert'; // 'insert' | 'new-note'
let _targetPane = null;    // 'left' | 'right' | null
let _activePaper = 'white';
let _listenersBound = false;

export function getSavedPageSetupPrefs() {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return { ...DEFAULT_PREFS, ...parsed };
        }
      }
    }
  } catch (_) {}
  return { ...DEFAULT_PREFS };
}

export function savePageSetupPrefs(partial) {
  const next = { ...getSavedPageSetupPrefs(), ...partial };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    }
  } catch (_) {}
  return next;
}

export function getModalMode() {
  return _modalMode;
}

export function getModalTargetPane() {
  return _targetPane;
}

export function resolveSpacingPt(pattern, spacingMode) {
  const opt = templates.PATTERN_OPTIONS.find(p => p.id === (pattern === 'dark' ? 'grid' : pattern));
  const base = opt ? opt.defaultSpacing : 24;
  const mult = SPACING_MULTIPLIERS[spacingMode] || 1.0;
  return Math.max(6, Math.min(72, Math.round(base * mult)));
}

export function resolvePageDimensions(setup, curPageInfo = null) {
  let width = 595.0;
  let height = 842.0;
  const sizePreset = setup.size || 'a4';
  switch (sizePreset) {
    case 'match_current':
      width = (curPageInfo && curPageInfo.width_pt) || 842.0;
      height = (curPageInfo && curPageInfo.height_pt) || 595.0;
      break;
    case 'a4':
      width = 595.0; height = 842.0;
      break;
    case 'letter':
      width = 612.0; height = 792.0;
      break;
    case 'a3':
      width = 842.0; height = 1191.0;
      break;
    case 'legal':
      width = 612.0; height = 1008.0;
      break;
    case 'widescreen':
      width = 960.0; height = 540.0;
      break;
    case 'custom': {
      const w = Number(setup.customW);
      const h = Number(setup.customH);
      width = Number.isFinite(w) && w >= 72 ? w : 595.0;
      height = Number.isFinite(h) && h >= 72 ? h : 842.0;
      break;
    }
    default:
      width = 595.0; height = 842.0;
      break;
  }

  const orient = setup.orientation || 'landscape';
  if (sizePreset !== 'custom') {
    if (orient === 'landscape' && width < height) {
      const tmp = width; width = height; height = tmp;
    } else if (orient === 'portrait' && width > height) {
      const tmp = width; width = height; height = tmp;
    }
  }
  return { width, height };
}

function setPaperSelection(paperToken) {
  _activePaper = paperToken || 'white';
  const row = $('pagePaperColorRow');
  const customWrap = $('pageSetupCustomColorWrap');
  const customInput = /** @type {HTMLInputElement | null} */ ($('pageSetupCustomColor'));
  const colorLabel = $('pageSetupColorLabel');

  const isPreset = templates.PAPER_COLORS.some(c => c.id === _activePaper);
  if (row) {
    row.querySelectorAll('.paper-swatch[data-paper]').forEach(btn => {
      const active = isPreset && btn.getAttribute('data-paper') === _activePaper;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }
  if (customWrap) {
    customWrap.classList.toggle('active', !isPreset);
    if (!isPreset) {
      customWrap.style.background = _activePaper;
      if (customInput) customInput.value = _activePaper;
    } else {
      customWrap.style.background = '';
    }
  }
  if (colorLabel) {
    const presetObj = templates.PAPER_COLORS.find(c => c.id === _activePaper);
    colorLabel.textContent = presetObj ? presetObj.label : _activePaper.toUpperCase();
  }
}

export function readCurrentPageSetup() {
  const posSel = /** @type {HTMLSelectElement | null} */ ($('insertPositionSelect'));
  const sizeSel = /** @type {HTMLSelectElement | null} */ ($('insertPaperSizeSelect'));
  const wInput = /** @type {HTMLInputElement | null} */ ($('customPageWidth'));
  const hInput = /** @type {HTMLInputElement | null} */ ($('customPageHeight'));
  const orientEl = /** @type {HTMLInputElement | null} */ (document.querySelector('input[name="pageOrientation"]:checked'));
  const tplSel = /** @type {HTMLSelectElement | null} */ ($('insertTemplateSelect'));
  const spacingEl = /** @type {HTMLInputElement | null} */ (document.querySelector('input[name="pageSpacingMode"]:checked'));
  const customColorEl = /** @type {HTMLInputElement | null} */ ($('pageSetupCustomColor'));

  const pattern = tplSel ? tplSel.value : 'blank';
  const spacingMode = spacingEl ? spacingEl.value : 'standard';
  const spacingPt = resolveSpacingPt(pattern, spacingMode);
  const templateSpec = templates.formatTemplateSpec({
    pattern,
    paper: _activePaper,
    spacing: spacingMode === 'standard' ? null : spacingPt,
  });

  return {
    position: posSel ? posSel.value : 'after_current',
    size: sizeSel ? sizeSel.value : (_modalMode === 'new-note' ? 'a4' : 'match_current'),
    customW: parseFloat(wInput ? wInput.value : '595') || 595,
    customH: parseFloat(hInput ? hInput.value : '842') || 842,
    orientation: orientEl ? orientEl.value : 'landscape',
    pattern,
    paper: _activePaper,
    customHex: customColorEl ? customColorEl.value : '#f5f0ff',
    spacingMode,
    templateSpec,
  };
}

export function updatePageSetupPreview() {
  const setup = readCurrentPageSetup();
  const pane = _targetPane || state.drawingPane || 'left';
  const curSheet = getViewport() ? getViewport().getActivePageInView(pane) : 0;
  const curPageInfo = (state.pageInfos && state.pageInfos[curSheet]) || { width_pt: 842.0, height_pt: 595.0 };

  const spacingGroup = $('pageSpacingGroup');
  if (spacingGroup) {
    spacingGroup.classList.toggle('hidden', setup.pattern === 'blank' || setup.size === 'canvas');
  }

  const customRow = $('customDimRow');
  if (customRow) {
    customRow.classList.toggle('hidden', setup.size !== 'custom');
  }

  const previewCanvas = /** @type {HTMLCanvasElement | null} */ ($('pageSetupPreviewCanvas'));
  const dimsLabel = $('pageSetupPreviewDims');
  const styleLabel = $('pageSetupPreviewStyle');

  if (setup.size === 'canvas') {
    if (previewCanvas) templates.drawTemplatePreview(previewCanvas, 'dot', 842, 595);
    if (dimsLabel) dimsLabel.textContent = 'Infinite canvas · Grows as you draw';
    if (styleLabel) styleLabel.textContent = 'Dot Grid · Pure White';
    return;
  }

  const { width, height } = resolvePageDimensions(setup, curPageInfo);
  if (previewCanvas) {
    templates.drawTemplatePreview(previewCanvas, setup.templateSpec, width, height);
  }
  if (dimsLabel) {
    const orientText = width >= height ? 'Landscape' : 'Portrait';
    dimsLabel.textContent = `${Math.round(width)} × ${Math.round(height)} pt · ${orientText}`;
  }
  if (styleLabel) {
    styleLabel.textContent = templates.describeTemplateSpec(setup.templateSpec);
  }
}

function bindLivePreviewListeners() {
  if (_listenersBound) return;
  _listenersBound = true;

  const row = $('pagePaperColorRow');
  if (row) {
    row.querySelectorAll('.paper-swatch[data-paper]').forEach(btn => {
      btn.addEventListener('click', () => {
        const paper = btn.getAttribute('data-paper') || 'white';
        // If user was on legacy "dark" pattern and picks a light paper, switch pattern to grid so their light paper shows cleanly
        const tplSel = /** @type {HTMLSelectElement | null} */ ($('insertTemplateSelect'));
        if (tplSel && tplSel.value === 'dark' && paper !== 'slate' && paper !== 'obsidian') {
          tplSel.value = 'grid';
        }
        setPaperSelection(paper);
        updatePageSetupPreview();
      });
    });
  }

  const customColor = /** @type {HTMLInputElement | null} */ ($('pageSetupCustomColor'));
  if (customColor) {
    const onCustomPick = () => {
      const tplSel = /** @type {HTMLSelectElement | null} */ ($('insertTemplateSelect'));
      if (tplSel && tplSel.value === 'dark') {
        tplSel.value = 'grid';
      }
      setPaperSelection(customColor.value);
      updatePageSetupPreview();
    };
    customColor.addEventListener('input', onCustomPick);
    customColor.addEventListener('change', onCustomPick);
  }

  const tplSel = /** @type {HTMLSelectElement | null} */ ($('insertTemplateSelect'));
  if (tplSel) {
    tplSel.addEventListener('change', () => {
      if (tplSel.value === 'dark') {
        setPaperSelection('slate');
      }
      updatePageSetupPreview();
    });
  }

  const sizeSel = /** @type {HTMLSelectElement | null} */ ($('insertPaperSizeSelect'));
  if (sizeSel) sizeSel.addEventListener('change', updatePageSetupPreview);

  const wInput = $('customPageWidth');
  const hInput = $('customPageHeight');
  if (wInput) wInput.addEventListener('input', updatePageSetupPreview);
  if (hInput) hInput.addEventListener('input', updatePageSetupPreview);

  document.querySelectorAll('input[name="pageOrientation"], input[name="pageSpacingMode"]').forEach(el => {
    el.addEventListener('change', updatePageSetupPreview);
  });
}

function applyPrefsToForm(mode, pane) {
  bindLivePreviewListeners();
  const prefs = getSavedPageSetupPrefs();
  const vp = getViewport();
  const resolvedPane = pane || state.drawingPane || 'left';
  const curSheet = vp ? vp.getActivePageInView(resolvedPane) : 0;

  const titleEl = $('insertPageTitle');
  const subtitleEl = $('insertPageSubtitle');
  const confirmBtn = $('btnConfirmInsertPage');
  const posGroup = $('insertPositionGroup');
  const hintEl = $('pageSetupShortcutHint');

  const isNewNote = mode === 'new-note';
  if (titleEl) titleEl.textContent = isNewNote ? 'New note' : 'Insert page';
  if (subtitleEl) {
    if (isNewNote) {
      subtitleEl.textContent = 'Choose page size, orientation, and paper background';
    } else if (vp && vp.splitMode) {
      const paneLabel = resolvedPane === 'right' ? 'Right pane' : 'Left pane';
      subtitleEl.textContent = `Adding to ${paneLabel} · Choices are remembered for next time`;
    } else {
      subtitleEl.textContent = 'Your choices are remembered for next time';
    }
  }
  if (confirmBtn) confirmBtn.textContent = isNewNote ? 'Create note' : 'Insert page';
  if (posGroup) posGroup.classList.toggle('hidden', isNewNote);
  if (hintEl) hintEl.classList.toggle('hidden', isNewNote);

  const posSel = /** @type {HTMLSelectElement | null} */ ($('insertPositionSelect'));
  if (posSel) {
    if (posSel.options[0]) posSel.options[0].textContent = `After current page (${curSheet + 1})`;
    if (posSel.options[1]) posSel.options[1].textContent = `Before current page (${curSheet + 1})`;
    posSel.value = prefs.position || 'after_current';
  }

  const sizeSel = /** @type {HTMLSelectElement | null} */ ($('insertPaperSizeSelect'));
  if (sizeSel) {
    const matchOpt = /** @type {HTMLOptionElement | null} */ (sizeSel.querySelector('option[value="match_current"]'));
    const canvasOpt = /** @type {HTMLOptionElement | null} */ (sizeSel.querySelector('option[value="canvas"]'));
    if (matchOpt) matchOpt.hidden = isNewNote;
    if (canvasOpt) canvasOpt.hidden = isNewNote;
    if (isNewNote) {
      const chosen = (prefs.newNoteSize && prefs.newNoteSize !== 'match_current' && prefs.newNoteSize !== 'canvas')
        ? prefs.newNoteSize
        : 'a4';
      sizeSel.value = chosen;
    } else {
      sizeSel.value = prefs.size || 'match_current';
    }
  }

  const wInput = /** @type {HTMLInputElement | null} */ ($('customPageWidth'));
  const hInput = /** @type {HTMLInputElement | null} */ ($('customPageHeight'));
  if (wInput) wInput.value = String(prefs.customW || 595);
  if (hInput) hInput.value = String(prefs.customH || 842);

  const orientRadio = /** @type {HTMLInputElement | null} */ (
    document.querySelector(`input[name="pageOrientation"][value="${prefs.orientation || 'landscape'}"]`)
  );
  if (orientRadio) orientRadio.checked = true;

  const tplSel = /** @type {HTMLSelectElement | null} */ ($('insertTemplateSelect'));
  if (tplSel) tplSel.value = prefs.pattern || 'blank';

  const spacingRadio = /** @type {HTMLInputElement | null} */ (
    document.querySelector(`input[name="pageSpacingMode"][value="${prefs.spacingMode || 'standard'}"]`)
  );
  if (spacingRadio) spacingRadio.checked = true;

  const customColorInput = /** @type {HTMLInputElement | null} */ ($('pageSetupCustomColor'));
  if (customColorInput && prefs.customHex) customColorInput.value = prefs.customHex;

  setPaperSelection(prefs.paper || 'white');
  updatePageSetupPreview();
}

export function openInsertPageModal({ pane = null } = {}) {
  const modal = $('insertPageModal');
  if (!modal) return;
  _modalMode = 'insert';
  _targetPane = pane || state.drawingPane || 'left';
  applyPrefsToForm('insert', _targetPane);
  modal.classList.remove('hidden');
}

export function openNewNoteModal() {
  const modal = $('insertPageModal');
  if (!modal) return;
  _modalMode = 'new-note';
  _targetPane = null;
  applyPrefsToForm('new-note', null);
  modal.classList.remove('hidden');
}

export function closeInsertPageModal() {
  const modal = $('insertPageModal');
  if (modal) modal.classList.add('hidden');
}
