/**
 * dev/qa-bridge.js — Dynamically loaded live QA / MCP bridge adapter.
 *
 * Loaded on demand only when a build with `--features qa-bridge` receives
 * an external QA socket request. Normal runs never load this file.
 */

import { state } from '../core/state.js';
import { getViewport } from '../app/viewport-ref.js';
import { commands } from '../core/commands.js';
import * as toolManager from '../tools/tool-manager.js';
import * as compositor from '../render/compositor.js';

function tauriInvoke(cmd, args) {
  const inv =
    (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) ||
    (window.__TAURI__ && window.__TAURI__.invoke);
  if (!inv) throw new Error('Tauri invoke unavailable');
  return inv(cmd, args);
}

const nextFrame = () => /** @type {Promise<void>} */ (new Promise(r => {
  let done = false;
  const finish = () => { if (!done) { done = true; r(); } };
  requestAnimationFrame(finish);
  setTimeout(finish, 120);
}));

function activeStrokes() {
  return (state.strokes || []).filter(s => s && !s.deleted);
}

function getStatePayload() {
  const st = state;
  const vp = getViewport();
  const logs = window.__bezierQaLogs || [];
  if (!st || !commands || !vp) {
    return { ready: false, errorCount: logs.length };
  }
  const active = activeStrokes();
  const sheets = Object.keys(st.sheetLayers || {}).length;
  return {
    ready: true,
    docPath: st.currentDocPath || null,
    docTitle: st.currentDocTitle || null,
    isWelcomeMode: !!st.isWelcomeMode,
    isDirty: !!st.isDirty,
    pageCount: (st.pageInfos || []).length,
    leftSheet: st.leftSheet || 0,
    rightSheet: st.rightSheet || 0,
    splitMode: !!st.splitMode,
    zoom: vp.splitMode && vp.activePane === 'right' ? vp.rightZoom : vp.zoom,
    activeTool: st.activeTool || null,
    activeLayerIndex: st.activeLayerIndex || 0,
    layerSheetsConfigured: sheets,
    layers: st.sheetLayers || {},
    strokeCount: active.filter(s => !s.shape).length,
    shapeCount: active.filter(s => !!s.shape).length,
    imageCount: (st.images || []).filter(i => i && !i.deleted).length,
    textCount: (st.textObjects || []).filter(t => t && !t.deleted).length,
    errorCount: logs.filter(l => l.level === '[FATAL]' || l.level === '[ERROR]' || l.level === '[REJECTION]').length,
    warnCount: logs.filter(l => l.level === '[WARN]').length,
  };
}

async function dispatchQaMethod(method, params = {}) {
  switch (method) {
    case 'get_state':
      return getStatePayload();

    case 'list_commands': {
      const reg = commands && commands._commands;
      if (!reg) return [];
      return Array.from(reg.values()).map(c => ({
        id: c.id,
        title: c.title,
        category: c.category || '',
        shortcut: c.shortcut || null,
      }));
    }

    case 'execute_command': {
      const id = String(params.id || '');
      if (!id) throw new Error('execute_command requires params.id');
      if (!commands) throw new Error('CommandRegistry not initialized');
      const result = await commands.execute(id);
      await nextFrame();
      return { executed: id, result: result === undefined ? null : result };
    }

    case 'open_pdf': {
      const path = String(params.path || '');
      if (!path) throw new Error('open_pdf requires params.path');
      const { openPdfWithPasswordFlow } = await import('../app/document-loading.js');
      const opened = await openPdfWithPasswordFlow(path, null, {
        skipDirtyCheck: params.skip_dirty_check !== false,
      });
      await nextFrame();
      await new Promise(r => setTimeout(r, 80));
      return {
        opened: !!opened,
        pageCount: (state.pageInfos || []).length,
        docPath: state.currentDocPath || null,
        docTitle: state.currentDocTitle || null,
      };
    }

    case 'save_pdf': {
      const outPath = params.out_path ? String(params.out_path) : (state.currentDocPath || null);
      if (!outPath) throw new Error('No open file path and no out_path provided');
      const ipc = await import('../core/ipc.js');
      const st = state;
      const savedPath = await ipc.savePdf(outPath, st.strokes, st.images, st.textObjects);
      return { savedPath };
    }

    case 'replay_stroke': {
      const points = Array.isArray(params.points) ? params.points : null;
      const strokes = Array.isArray(params.strokes)
        ? params.strokes
        : (points ? [{ samples: points }] : null);
      if (!strokes || !strokes.length) {
        throw new Error('replay_stroke requires params.points or params.strokes');
      }
      if (params.tool && toolManager) {
        toolManager.setTool(String(params.tool), { isUserSwitch: true });
      }
      if (typeof window.__bezierReplay !== 'function') {
        throw new Error('window.__bezierReplay unavailable');
      }
      const stats = await window.__bezierReplay({ strokes }, {
        speed: Number(params.speed) || 2,
      });
      await nextFrame();
      return { stats, strokeCount: activeStrokes().length };
    }

    case 'dom_action': {
      const action = String(params.action || 'query');
      const selector = String(params.selector || '');
      if (!selector) throw new Error('dom_action requires params.selector');
      const el = /** @type {HTMLElement | null} */ (document.querySelector(selector));
      if (!el) {
        if (action === 'click') throw new Error(`Element not found: ${selector}`);
        return { exists: false };
      }
      if (action === 'click') {
        el.click();
        await nextFrame();
        return { clicked: true, tag: el.tagName.toLowerCase(), id: el.id || null };
      }
      if (action === 'click_at') {
        const rect = el.getBoundingClientRect();
        const cx = rect.left + Number(params.x || 0);
        const cy = rect.top + Number(params.y || 0);
        const base = { bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: cx, clientY: cy, button: 0 };
        el.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1 }));
        el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }));
        await nextFrame();
        return { clickedAt: [cx, cy], tag: el.tagName.toLowerCase(), id: el.id || null };
      }
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        exists: true,
        tag: el.tagName.toLowerCase(),
        id: el.id || null,
        visible: cs.display !== 'none' && cs.visibility !== 'hidden' && rect.width > 0 && rect.height > 0,
        text: (el.textContent || '').trim().slice(0, 500),
        classes: Array.from(el.classList || []),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      };
    }

    case 'capture_stage': {
      if (compositor && typeof compositor.redrawTiles === 'function') {
        compositor.redrawTiles();
        await new Promise(r => setTimeout(r, 350));
        compositor.redrawTiles();
      }
      if (compositor && typeof compositor.redrawAll === 'function') {
        compositor.redrawAll();
      }
      await nextFrame();
      const tilesEl = /** @type {HTMLCanvasElement | null} */ (document.getElementById('tiles'));
      const dryEl = /** @type {HTMLCanvasElement | null} */ (document.getElementById('dry'));
      const wetEl = /** @type {HTMLCanvasElement | null} */ (document.getElementById('wet'));
      const base = tilesEl || dryEl || wetEl;
      if (!base || !base.width || !base.height) {
        throw new Error('Stage canvases are not initialized or have zero size');
      }
      const out = document.createElement('canvas');
      out.width = base.width;
      out.height = base.height;
      const ctx = out.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, out.width, out.height);
      for (const layerEl of [tilesEl, dryEl, wetEl]) {
        if (layerEl && layerEl.width > 0 && layerEl.height > 0) {
          ctx.drawImage(layerEl, 0, 0, out.width, out.height);
        }
      }
      const dataUrl = out.toDataURL('image/png');
      const b64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
      return { width: out.width, height: out.height, png_base64: b64 };
    }

    case 'get_logs': {
      const limit = Math.max(1, Math.min(200, Number(params.limit) || 50));
      const logs = window.__bezierQaLogs || [];
      return { logs: logs.slice(-limit), total: logs.length };
    }

    case 'quit':
      setTimeout(() => {
        tauriInvoke('force_close_window', {}).catch(() => {});
      }, 20);
      return { quitting: true };

    default:
      throw new Error(`Unknown QA bridge method: ${method}`);
  }
}

export async function handleQaRequest(reqId, method, params = {}) {
  try {
    const result = await dispatchQaMethod(method, params);
    await tauriInvoke('qa_bridge_reply', { id: reqId, ok: true, payload: result ?? null });
  } catch (err) {
    const message = err && err.stack ? err.stack : String(err);
    await tauriInvoke('qa_bridge_reply', { id: reqId, ok: false, payload: { error: message } });
  }
}
