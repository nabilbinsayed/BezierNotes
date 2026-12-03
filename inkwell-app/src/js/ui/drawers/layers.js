/* ============================================================================
 * ui/drawers/layers.js — Sheet Layers Drawer (F5)
 * ========================================================================== */

import { icon } from '../icons.js';
import { state, $, escapeHtml, on, warnDurability } from '../../core/state.js';
import * as ipc from '../../core/ipc.js';
import * as compositor from '../../render/compositor.js';
import * as documentOps from '../../core/document.js';

function currentLayersSheet() {
  return (state.splitMode && state.drawingPane === 'right') ? (state.rightSheet || 0) : (state.leftSheet || 0);
}

function syncLayersToBackendAndCanvas(sheet) {
  const layers = documentOps.getLayersForSheet(sheet);
  ipc.setSheetLayers(sheet, layers).catch(err => {
    warnDurability('Layer sync error: ' + err);
  });
  compositor.invalidateDryPageCache(sheet);
  compositor.scheduleRedrawAll();
  renderLayers();
}

export function renderLayers() {
  const listEl = $('layersList');
  if (!listEl) return;
  const sheet = currentLayersSheet();
  const labelEl = $('layersSheetLabel');
  if (labelEl) labelEl.textContent = `Page ${sheet + 1}`;

  const layers = documentOps.getLayersForSheet(sheet);
  const activeIdx = documentOps.getActiveLayerIndex(sheet);

  listEl.innerHTML = layers.map((layer, idx) => {
    const isActive = idx === activeIdx;
    const visLabel = layer.visible ? 'Hide layer' : 'Show layer';
    const lockLabel = layer.locked ? 'Unlock layer' : 'Lock layer';
    const delDisabled = layers.length <= 1 ? ' disabled' : '';
    return `
      <div class="layer-row${isActive ? ' active' : ''}" data-layer-idx="${idx}" role="listitem">
        <button type="button" class="layer-select-btn" data-layer-action="select" data-layer-idx="${idx}" aria-label="Select layer ${escapeHtml(layer.name)}">${escapeHtml(layer.name)}</button>
        <button type="button" class="layer-action-btn layer-vis-btn" data-layer-action="toggle-vis" data-layer-idx="${idx}" aria-pressed="${!layer.visible}" title="${visLabel}" aria-label="${visLabel}">${layer.visible ? icon('eye', 15) : icon('eyeOff', 15)}</button>
        <button type="button" class="layer-action-btn layer-lock-btn" data-layer-action="toggle-lock" data-layer-idx="${idx}" aria-pressed="${!!layer.locked}" title="${lockLabel}" aria-label="${lockLabel}">${layer.locked ? icon('lock', 15) : icon('unlock', 15)}</button>
        <button type="button" class="layer-action-btn layer-rename-btn" data-layer-action="rename" data-layer-idx="${idx}" title="Rename layer" aria-label="Rename layer ${escapeHtml(layer.name)}">${icon('pencil', 14)}</button>
        <button type="button" class="layer-action-btn layer-del-btn" data-layer-action="delete" data-layer-idx="${idx}" title="Delete layer" aria-label="Delete layer ${escapeHtml(layer.name)}"${delDisabled}>${icon('x', 14)}</button>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('[data-layer-action]').forEach(node => {
    const btn = /** @type {HTMLElement} */ (node);
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.layerIdx);
      const action = btn.dataset.layerAction;
      if (action === 'select') {
        documentOps.setActiveLayer(sheet, idx);
        renderLayers();
      } else if (action === 'toggle-vis') {
        documentOps.toggleLayerVisibility(sheet, idx);
        syncLayersToBackendAndCanvas(sheet);
      } else if (action === 'toggle-lock') {
        documentOps.toggleLayerLock(sheet, idx);
        syncLayersToBackendAndCanvas(sheet);
      } else if (action === 'rename') {
        const row = btn.closest('.layer-row');
        const selectBtn = row && row.querySelector('.layer-select-btn');
        if (!selectBtn) return;
        const currentName = layers[idx]?.name || `Layer ${idx + 1}`;
        const input = document.createElement('input');
        input.type = 'text';
        input.value = currentName;
        input.className = 'layer-select-btn';
        input.setAttribute('aria-label', 'Layer name');
        let finished = false;
        const finish = commit => {
          if (finished) return;
          finished = true;
          if (commit && documentOps.renameLayer(sheet, idx, input.value)) {
            syncLayersToBackendAndCanvas(sheet);
          } else {
            renderLayers();
          }
        };
        input.addEventListener('keydown', ev => {
          if (ev.key === 'Enter') finish(true);
          else if (ev.key === 'Escape') finish(false);
        });
        input.addEventListener('blur', () => finish(true));
        selectBtn.replaceWith(input);
        input.focus();
        input.select();
      } else if (action === 'delete') {
        if (documentOps.deleteLayer(sheet, idx)) {
          syncLayersToBackendAndCanvas(sheet);
        }
      }
    });
  });
}

export function bindLayerEvents() {
  const addBtn = $('btnAddLayer');
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      const sheet = currentLayersSheet();
      documentOps.addLayer(sheet);
      syncLayersToBackendAndCanvas(sheet);
    });
  }
  on('documentLoaded', () => {
    if (state.activeDrawer === 'layers') renderLayers();
  });
  on('layersChanged', () => {
    if (state.activeDrawer === 'layers') renderLayers();
  });
}
