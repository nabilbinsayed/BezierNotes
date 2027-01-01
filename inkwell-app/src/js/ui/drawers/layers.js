/* ============================================================================
 * ui/drawers/layers.js — Sheet Layers Drawer (F5)
 * ========================================================================== */

import { icon } from '../icons.js';
import { state, $, escapeHtml, on, warnDurability } from '../../core/state.js';
import * as ipc from '../../core/ipc.js';
import * as compositor from '../../render/compositor.js';
import * as documentOps from '../../core/document.js';
import * as commandsModule from '../../core/commands.js';
import * as toast from '../toast.js';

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

function layerContentSummary(sheet, idx) {
  let strokeCount = 0;
  let shapeCount = 0;
  let imgCount = 0;
  for (const s of (state.strokes || [])) {
    if (s && !s.deleted && (s.sheet || 0) === sheet && (s.layer || 0) === idx) {
      if (s.shape) shapeCount++;
      else strokeCount++;
    }
  }
  for (const img of (state.images || [])) {
    if (img && !img.deleted && (img.sheet || 0) === sheet && (img.layer || 0) === idx) {
      imgCount++;
    }
  }
  const parts = [];
  if (imgCount) parts.push(`${imgCount} ${imgCount === 1 ? 'image' : 'images'}`);
  if (shapeCount) parts.push(`${shapeCount} ${shapeCount === 1 ? 'shape' : 'shapes'}`);
  if (strokeCount) parts.push(`${strokeCount} ${strokeCount === 1 ? 'stroke' : 'strokes'}`);
  return parts.length ? parts.join(' · ') : 'Empty';
}

function journalSheetLayerObjects(sheet) {
  const pending = [];
  for (const img of (state.images || [])) {
    if (img && !img.deleted && (img.sheet || 0) === sheet) {
      pending.push(
        Promise.resolve(ipc.journalImageMutation('upsert', img)).catch(err => {
          warnDurability('Layer image sync error: ' + err);
        })
      );
    }
  }
  for (const s of (state.strokes || [])) {
    if (s && !s.deleted && (s.sheet || 0) === sheet) {
      pending.push(
        ipc.commitStroke(
          s.sheet ?? 0,
          s.kind || s.tool || 'pen',
          s.rgb,
          s.base_width || s.baseWidth || 1.6,
          s.points,
          s.id,
          s.gamma ?? null,
          s.layer ?? 0,
          s.zOrder ?? s.z_order ?? null,
        ).catch(err => {
          warnDurability('Layer stroke sync error: ' + err);
        })
      );
    }
  }
  return Promise.allSettled(pending);
}

export function renderLayers() {
  const listEl = $('layersList');
  if (!listEl) return;
  const sheet = currentLayersSheet();
  const labelEl = $('layersSheetLabel');
  if (labelEl) labelEl.textContent = `Page ${sheet + 1}`;

  const layers = documentOps.getLayersForSheet(sheet);
  const activeIdx = documentOps.getActiveLayerIndex(sheet);

  listEl.textContent = '';
  const frag = document.createDocumentFragment();
  // Display highest layer on top (matching visual stacking order) down to Layer 0 at bottom.
  for (let idx = layers.length - 1; idx >= 0; idx--) {
    const layer = layers[idx];
    const isActive = idx === activeIdx;
    const visLabel = layer.visible ? 'Hide layer' : 'Show layer';
    const lockLabel = layer.locked ? 'Unlock layer' : 'Lock layer';
    const layerName = String(layer.name || `Layer ${idx + 1}`);

    const row = document.createElement('div');
    row.className = isActive ? 'layer-row active' : 'layer-row';
    row.dataset.layerIdx = String(idx);
    row.setAttribute('role', 'listitem');

    const headerRow = document.createElement('div');
    headerRow.className = 'layer-row-header';

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'layer-select-btn';
    selectBtn.dataset.layerAction = 'select';
    selectBtn.dataset.layerIdx = String(idx);
    selectBtn.setAttribute('aria-label', `Select layer ${layerName}`);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'layer-name-text';
    nameSpan.textContent = layerName;

    const metaSpan = document.createElement('span');
    metaSpan.className = 'layer-meta-text';
    metaSpan.textContent = layerContentSummary(sheet, idx);

    selectBtn.appendChild(nameSpan);
    selectBtn.appendChild(metaSpan);

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'layer-action-btn layer-up-btn';
    upBtn.dataset.layerAction = 'move-up';
    upBtn.dataset.layerIdx = String(idx);
    upBtn.title = 'Move layer higher (in front)';
    upBtn.setAttribute('aria-label', `Move layer ${layerName} higher`);
    if (idx >= layers.length - 1) upBtn.disabled = true;
    upBtn.innerHTML = icon('chevronUp', 14);

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'layer-action-btn layer-down-btn';
    downBtn.dataset.layerAction = 'move-down';
    downBtn.dataset.layerIdx = String(idx);
    downBtn.title = 'Move layer lower (behind)';
    downBtn.setAttribute('aria-label', `Move layer ${layerName} lower`);
    if (idx <= 0) downBtn.disabled = true;
    downBtn.innerHTML = icon('chevronDown', 14);

    headerRow.appendChild(selectBtn);
    if (layers.length > 1) {
      headerRow.appendChild(upBtn);
      headerRow.appendChild(downBtn);
    }

    const actionsRow = document.createElement('div');
    actionsRow.className = 'layer-row-actions';

    const visBtn = document.createElement('button');
    visBtn.type = 'button';
    visBtn.className = 'layer-action-btn layer-vis-btn';
    visBtn.dataset.layerAction = 'toggle-vis';
    visBtn.dataset.layerIdx = String(idx);
    visBtn.title = visLabel;
    visBtn.setAttribute('aria-label', `${visLabel} ${layerName}`);
    visBtn.innerHTML = layer.visible ? icon('eye', 15) : icon('eyeOff', 15);

    const lockBtn = document.createElement('button');
    lockBtn.type = 'button';
    lockBtn.className = 'layer-action-btn layer-lock-btn';
    lockBtn.dataset.layerAction = 'toggle-lock';
    lockBtn.dataset.layerIdx = String(idx);
    lockBtn.title = lockLabel;
    lockBtn.setAttribute('aria-label', `${lockLabel} ${layerName}`);
    lockBtn.innerHTML = layer.locked ? icon('lock', 15) : icon('unlock', 15);

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'layer-action-btn layer-rename-btn';
    renameBtn.dataset.layerAction = 'rename';
    renameBtn.dataset.layerIdx = String(idx);
    renameBtn.title = 'Rename layer';
    renameBtn.setAttribute('aria-label', `Rename layer ${layerName}`);
    renameBtn.innerHTML = icon('pencil', 14);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'layer-action-btn layer-del-btn';
    delBtn.dataset.layerAction = 'delete';
    delBtn.dataset.layerIdx = String(idx);
    delBtn.title = 'Delete layer';
    delBtn.setAttribute('aria-label', `Delete layer ${layerName}`);
    if (layers.length <= 1) delBtn.disabled = true;
    delBtn.innerHTML = icon('x', 14);

    actionsRow.appendChild(visBtn);
    actionsRow.appendChild(lockBtn);
    actionsRow.appendChild(renameBtn);
    actionsRow.appendChild(delBtn);

    row.appendChild(headerRow);
    row.appendChild(actionsRow);
    frag.appendChild(row);
  }
  listEl.appendChild(frag);

  listEl.querySelectorAll('[data-layer-action]').forEach(node => {
    const btn = /** @type {HTMLElement} */ (node);
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.layerIdx);
      const action = btn.dataset.layerAction;
      if (action === 'select') {
        documentOps.setActiveLayer(sheet, idx);
        renderLayers();
      } else if (action === 'move-up') {
        if (documentOps.reorderLayer(sheet, idx, idx + 1)) {
          compositor.invalidateDryPageCache(sheet);
          compositor.scheduleRedrawAll();
          renderLayers();
          journalSheetLayerObjects(sheet).then(() => {
            ipc.setSheetLayers(sheet, documentOps.getLayersForSheet(sheet)).catch(err => {
              warnDurability('Layer sync error: ' + err);
            });
          });
        }
      } else if (action === 'move-down') {
        if (documentOps.reorderLayer(sheet, idx, idx - 1)) {
          compositor.invalidateDryPageCache(sheet);
          compositor.scheduleRedrawAll();
          renderLayers();
          journalSheetLayerObjects(sheet).then(() => {
            ipc.setSheetLayers(sheet, documentOps.getLayersForSheet(sheet)).catch(err => {
              warnDurability('Layer sync error: ' + err);
            });
          });
        }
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
        input.className = 'layer-rename-input';
        input.setAttribute('aria-label', 'Layer name');
        let finished = false;
        const finish = (commit, restoreFocus = false) => {
          if (finished) return;
          finished = true;
          if (commit && documentOps.renameLayer(sheet, idx, input.value)) {
            syncLayersToBackendAndCanvas(sheet);
          } else {
            renderLayers();
          }
          if (restoreFocus) {
            const nextBtn = listEl.querySelector(`.layer-row[data-layer-idx="${idx}"] .layer-select-btn`);
            if (nextBtn instanceof HTMLElement) nextBtn.focus();
          }
        };
        input.addEventListener('keydown', ev => {
          if (ev.key === 'Enter') {
            ev.stopPropagation();
            ev.preventDefault();
            finish(true, true);
          } else if (ev.key === 'Escape') {
            ev.stopPropagation();
            ev.preventDefault();
            finish(false, true);
          }
        });
        input.addEventListener('blur', () => finish(true, false));
        selectBtn.replaceWith(input);
        input.focus();
        input.select();
      } else if (action === 'delete') {
        const deletedName = layers[idx]?.name || `Layer ${idx + 1}`;
        if (documentOps.deleteLayer(sheet, idx)) {
          compositor.invalidateDryPageCache(sheet);
          compositor.scheduleRedrawAll();
          renderLayers();
          toast.showToast(`Deleted "${deletedName}"`, 'info', {
            actions: [
              {
                label: 'Undo',
                onClick: () => {
                  commandsModule.commands.execute('edit.undo');
                  compositor.invalidateDryPageCache(sheet);
                  compositor.scheduleRedrawAll();
                  renderLayers();
                },
              },
            ],
          });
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
  on('documentChanged', () => {
    if (state.activeDrawer === 'layers') renderLayers();
  });
  on('pageChanged', () => {
    if (state.activeDrawer === 'layers') renderLayers();
  });
  on('activePaneChanged', () => {
    if (state.activeDrawer === 'layers') renderLayers();
  });
  on('activePagesChanged', () => {
    if (state.activeDrawer === 'layers') renderLayers();
  });
}
