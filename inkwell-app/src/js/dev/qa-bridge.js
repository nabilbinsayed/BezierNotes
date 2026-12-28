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
import * as tiles from '../render/tiles.js';
import * as documentOps from '../core/document.js';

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

    case 'bench_stress': {
      const scenario = String(params.scenario || 'scroll_sweep');
      const vp = getViewport();
      if (!vp) throw new Error('Viewport unavailable');
      const stageEl = document.getElementById('stage') || document.getElementById('wet');

      const pct = (arr, p) => {
        if (!arr.length) return 0;
        const sorted = arr.slice().sort((a, b) => a - b);
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
        return Number(sorted[idx].toFixed(2));
      };
      const summarizeDeltas = (dts) => {
        if (!dts.length) {
          return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, over20: 0, over33: 0, over50: 0 };
        }
        let over20 = 0;
        let over33 = 0;
        let over50 = 0;
        for (let i = 0; i < dts.length; i++) {
          if (dts[i] > 20) over20++;
          if (dts[i] > 33.4) over33++;
          if (dts[i] > 50) over50++;
        }
        return {
          count: dts.length,
          p50: pct(dts, 0.5),
          p95: pct(dts, 0.95),
          p99: pct(dts, 0.99),
          max: pct(dts, 1.0),
          over20,
          over33,
          over50,
        };
      };

      // Instrument Element.prototype.getBoundingClientRect during the workload
      // to catch any forced synchronous DOM layout reflow on scroll/pinch frames.
      const origGbcr = Element.prototype.getBoundingClientRect;
      let gbcrCalls = 0;
      /** @type {Record<string, number>} */
      const gbcrByEl = {};
      Element.prototype.getBoundingClientRect = function (...args) {
        gbcrCalls += 1;
        const tag = this.id ? `#${this.id}` : (this.className ? `.${String(this.className).split(' ')[0]}` : this.tagName);
        gbcrByEl[tag] = (gbcrByEl[tag] || 0) + 1;
        return origGbcr.apply(this, args);
      };

      // Probe whether Wayland/display vsync is delivering rAF callbacks (monitor
      // awake) or paused (DPMS sleep). When paused, fall back to a 60 Hz timer
      // that executes redrawTiles() + redrawAll() synchronously so we still
      // measure real WebKitGTK canvas draw, tile IPC/decode, and layout costs.
      const rafAlive = await new Promise((resolve) => {
        let settled = false;
        requestAnimationFrame(() => { if (!settled) { settled = true; resolve(true); } });
        setTimeout(() => { if (!settled) { settled = true; resolve(false); } }, 120);
      });

      const runRafLoop = (steps, stepFn) => new Promise((resolve) => {
        /** @type {number[]} */
        const dts = [];
        /** @type {number[]} */
        const workMs = [];
        let lastT = performance.now();
        let i = 0;
        const tick = (now) => {
          if (i > 0) dts.push(now - lastT);
          lastT = now;
          if (i >= steps) {
            resolve({ dts, workMs, rafAlive });
            return;
          }
          const t0 = performance.now();
          stepFn(i);
          if (!rafAlive) {
            compositor.redrawTiles();
            compositor.redrawAll();
          }
          workMs.push(performance.now() - t0);
          i += 1;
          if (rafAlive) {
            requestAnimationFrame(tick);
          } else {
            setTimeout(() => tick(performance.now()), 16);
          }
        };
        if (rafAlive) {
          requestAnimationFrame(tick);
        } else {
          setTimeout(() => tick(performance.now()), 16);
        }
      });

      try {
        if (scenario === 'scroll_sweep') {
          const zoom = Number(params.zoom) || 1.2;
          const steps = Math.max(10, Math.min(300, Number(params.steps) || 90));
          const deltaY = Number(params.deltaY) || 96;
          const mode = String(params.mode || 'trackpad'); // 'trackpad' | 'notched'
          vp.setZoom(zoom);
          vp.setPan(vp.panX, 30, 'left');
          compositor.redrawTiles();
          await new Promise(r => setTimeout(r, 600));

          gbcrCalls = 0;
          for (const k of Object.keys(gbcrByEl)) delete gbcrByEl[k];
          const epochStart = compositor.getTilesEpoch();
          const dryStart = compositor.getDryPageRenderCount();

          const { dts, workMs } = await runRafLoop(steps, (i) => {
            const dir = i < steps / 2 ? 1 : -1;
            const dy = dir * deltaY;
            if (mode === 'notched' && stageEl) {
              stageEl.dispatchEvent(new WheelEvent('wheel', {
                bubbles: true,
                cancelable: true,
                deltaY: dy,
                deltaMode: 0,
                clientX: 400,
                clientY: 400,
              }));
            } else {
              vp.setPan(vp.panX, vp.panY - dy, 'left');
            }
          });
          await new Promise(r => setTimeout(r, 250));
          return {
            scenario,
            zoom,
            mode,
            steps,
            dpr: state.dpr,
            raf: summarizeDeltas(dts),
            stepWork: summarizeDeltas(workMs),
            gbcrCalls,
            gbcrByEl,
            tileCacheSize: tiles.getTileCacheSize(),
            tileError: tiles.getLastTileError(),
            tilesEpochs: compositor.getTilesEpoch() - epochStart,
            dryRenders: compositor.getDryPageRenderCount() - dryStart,
            dryCacheSize: compositor.getDryPageCacheSize(),
            leftSheet: state.leftSheet,
          };
        }

        if (scenario === 'deep_zoom_pan') {
          const zoom = Number(params.zoom) || 2.02;
          const steps = Math.max(10, Math.min(180, Number(params.steps) || 60));
          vp.setZoom(zoom);
          vp.setPan(vp.panX, -200, 'left');
          compositor.redrawTiles();
          await new Promise(r => setTimeout(r, 900));

          // Idle stability check: tiles must NOT keep re-fetching when stationary!
          const epochIdleStart = compositor.getTilesEpoch();
          await new Promise(r => setTimeout(r, 700));
          const idleEpochDelta = compositor.getTilesEpoch() - epochIdleStart;

          gbcrCalls = 0;
          for (const k of Object.keys(gbcrByEl)) delete gbcrByEl[k];
          const { dts, workMs } = await runRafLoop(steps, (i) => {
            const dx = Math.sin(i * 0.2) * 18;
            const dy = i < steps / 2 ? 28 : -28;
            vp.setPan(vp.panX - dx, vp.panY - dy, 'left');
          });
          await new Promise(r => setTimeout(r, 300));
          return {
            scenario,
            zoom,
            dpr: state.dpr,
            idleEpochDelta,
            raf: summarizeDeltas(dts),
            stepWork: summarizeDeltas(workMs),
            gbcrCalls,
            gbcrByEl,
            tileCacheSize: tiles.getTileCacheSize(),
            tileError: tiles.getLastTileError(),
          };
        }

        if (scenario === 'annotated_scroll') {
          const pages = Math.min((state.pageInfos || []).length, Number(params.pages) || 6);
          const strokesPerPage = Number(params.strokesPerPage) || 80;
          const zoom = Number(params.zoom) || 1.5;
          const existing = (state.strokes || []).length;
          if (existing < pages * strokesPerPage) {
            for (let p = 0; p < pages; p++) {
              const pi = state.pageInfos[p] || { width_pt: 595, height_pt: 842 };
              const w = pi.width_pt || 595;
              const h = pi.height_pt || 842;
              for (let s = 0; s < strokesPerPage; s++) {
                const y0 = 30 + ((s * 9) % Math.max(100, h - 80));
                const x0 = 30 + ((s * 37) % Math.max(100, w - 160));
                documentOps.addStroke({
                  id: `bench_s_${p}_${s}`,
                  sheet: p,
                  layer: 0,
                  kind: 'pen',
                  rgb: [0.1, 0.2, 0.55],
                  base_width: 2.2,
                  deleted: false,
                  points: [
                    { x: x0, y: y0, p: 0.5 },
                    { x: x0 + 40, y: y0 + 12, p: 0.65 },
                    { x: x0 + 80, y: y0 + 4, p: 0.55 },
                    { x: x0 + 115, y: y0 + 18, p: 0.45 },
                  ],
                  bbox: [x0 - 2, y0 - 2, x0 + 117, y0 + 20],
                }, { recordHistory: false });
              }
              // Alternate pages carry multiply highlighters to stress #highlights lifecycle.
              if (p % 2 === 0) {
                for (let hi = 0; hi < 4; hi++) {
                  const hy = 90 + hi * 140;
                  documentOps.addStroke({
                    id: `bench_hl_${p}_${hi}`,
                    sheet: p,
                    layer: 0,
                    kind: 'highlighter',
                    rgb: [1.0, 0.9, 0.2],
                    base_width: 16,
                    deleted: false,
                    points: [
                      { x: 60, y: hy, p: 0.5 },
                      { x: 320, y: hy, p: 0.5 },
                    ],
                    bbox: [50, hy - 10, 330, hy + 10],
                  }, { recordHistory: false });
                }
              }
            }
          }

          vp.setZoom(zoom);
          vp.setPan(vp.panX, 30, 'left');
          compositor.redrawTiles();
          compositor.redrawAll();
          await new Promise(r => setTimeout(r, 400));
          compositor.redrawAll(); // settle dry cache
          await new Promise(r => setTimeout(r, 150));

          gbcrCalls = 0;
          for (const k of Object.keys(gbcrByEl)) delete gbcrByEl[k];
          const dryStart = compositor.getDryPageRenderCount();
          const steps = 100;
          const { dts, workMs } = await runRafLoop(steps, (i) => {
            const dir = i < steps / 2 ? 1 : -1;
            vp.setPan(vp.panX, vp.panY - dir * 64, 'left');
          });
          // Now straddle a page boundary between 2 annotated pages and pan 30 frames:
          // dryRenderCount MUST stay flat (zero >32 MiB eviction ping-pong).
          const pl1 = vp.getPageLayout(1);
          if (pl1) {
            vp.setPan(vp.panX, -(pl1.y * zoom) + 250, 'left');
            compositor.redrawAll();
            await new Promise(r => setTimeout(r, 60));
          }
          const straddleDryStart = compositor.getDryPageRenderCount();
          const straddle = await runRafLoop(30, (i) => {
            vp.setPan(vp.panX, vp.panY + (i % 2 === 0 ? -6 : 6), 'left');
          });
          return {
            scenario,
            zoom,
            dpr: state.dpr,
            totalStrokes: activeStrokes().length,
            raf: summarizeDeltas(dts),
            stepWork: summarizeDeltas(workMs),
            straddleRaf: summarizeDeltas(straddle.dts),
            dryRendersDuringSweep: compositor.getDryPageRenderCount() - dryStart,
            straddleDryRenders: compositor.getDryPageRenderCount() - straddleDryStart,
            dryCacheSize: compositor.getDryPageCacheSize(),
            gbcrCalls,
            gbcrByEl,
          };
        }

        if (scenario === 'pinch_sweep') {
          vp.setZoom(1.0);
          vp.setPan(vp.panX, 30, 'left');
          compositor.redrawAll();
          await new Promise(r => setTimeout(r, 250));
          compositor.redrawAll();

          gbcrCalls = 0;
          for (const k of Object.keys(gbcrByEl)) delete gbcrByEl[k];
          const dryStart = compositor.getDryPageRenderCount();
          vp.handleNativePinch({ phase: 'begin', scale: 1.0, x: 450, y: 400, fingers: 2 });
          const steps = 50;
          const { dts, workMs } = await runRafLoop(steps, (i) => {
            const t = i / (steps - 1);
            const scale = t < 0.5 ? (1.0 + t * 2.8) : (2.4 - (t - 0.5) * 2.8);
            vp.handleNativePinch({ phase: 'update', scale, x: 450, y: 400, fingers: 2 });
          });
          vp.handleNativePinch({ phase: 'end', scale: 1.0, x: 450, y: 400, fingers: 2 });
          await new Promise(r => setTimeout(r, 250));
          return {
            scenario,
            dpr: state.dpr,
            raf: summarizeDeltas(dts),
            stepWork: summarizeDeltas(workMs),
            dryRendersDuringPinch: compositor.getDryPageRenderCount() - dryStart,
            gbcrCalls,
            gbcrByEl,
          };
        }

        if (scenario === 'split_and_facing') {
          // 1. Facing Pages scroll sweep at 120% zoom
          vp.setLayoutMode('facing');
          vp.setZoom(1.2);
          vp.setPan(vp.panX, 30, 'left');
          compositor.redrawTiles();
          compositor.redrawAll();
          await new Promise(r => setTimeout(r, 500));
          gbcrCalls = 0;
          for (const k of Object.keys(gbcrByEl)) delete gbcrByEl[k];
          const facingDryStart = compositor.getDryPageRenderCount();
          const facing = await runRafLoop(60, (i) => {
            vp.setPan(vp.panX, vp.panY - (i < 30 ? 80 : -80), 'left');
          });
          const facingResult = {
            raf: summarizeDeltas(facing.dts),
            work: summarizeDeltas(facing.workMs),
            gbcrCalls,
            dryRenders: compositor.getDryPageRenderCount() - facingDryStart,
          };

          // 2. Split View (left 120%, right 202% deep zoom)
          vp.setLayoutMode('continuous');
          if (!vp.splitMode) vp.toggleSplitMode();
          vp.setZoom(1.2, null, 'left');
          vp.setZoom(2.02, null, 'right');
          compositor.redrawTiles();
          compositor.redrawAll();
          await new Promise(r => setTimeout(r, 700));
          const splitIdleStart = compositor.getTilesEpoch();
          await new Promise(r => setTimeout(r, 500));
          const splitIdleDelta = compositor.getTilesEpoch() - splitIdleStart;
          gbcrCalls = 0;
          for (const k of Object.keys(gbcrByEl)) delete gbcrByEl[k];
          const split = await runRafLoop(50, (i) => {
            vp.setPan(vp.panX, vp.panY - (i < 25 ? 60 : -60), 'left');
            vp.setPan(vp.rightPanX, vp.rightPanY - (i < 25 ? 24 : -24), 'right');
          });
          if (vp.splitMode) vp.toggleSplitMode();
          vp.setZoom(1.0);
          return {
            scenario,
            facing: facingResult,
            split: {
              raf: summarizeDeltas(split.dts),
              work: summarizeDeltas(split.workMs),
              idleEpochDelta: splitIdleDelta,
              gbcrCalls,
              tileCacheSize: tiles.getTileCacheSize(),
            },
          };
        }

        if (scenario === 'welcome_resize_return') {
          const { showHomeView, hideHomeView } = await import('../app/document-loading.js');
          showHomeView();
          await nextFrame();
          compositor.resize(); // simulates window resize while on Welcome -> releaseStageBuffers()
          await nextFrame();
          const tilesEl = /** @type {HTMLCanvasElement | null} */ (document.getElementById('tiles'));
          const dryEl = /** @type {HTMLCanvasElement | null} */ (document.getElementById('dry'));
          const wetEl = /** @type {HTMLCanvasElement | null} */ (document.getElementById('wet'));
          const whileHome = {
            tilesW: tilesEl ? tilesEl.width : -1,
            dryW: dryEl ? dryEl.width : -1,
            wetW: wetEl ? wetEl.width : -1,
            tilesDisplay: tilesEl ? tilesEl.style.display : null,
          };
          hideHomeView();
          await nextFrame();
          await new Promise(r => setTimeout(r, 150));
          const afterReturn = {
            tilesW: tilesEl ? tilesEl.width : -1,
            dryW: dryEl ? dryEl.width : -1,
            wetW: wetEl ? wetEl.width : -1,
            tilesDisplay: tilesEl ? tilesEl.style.display : null,
            dryDisplay: dryEl ? dryEl.style.display : null,
            wetDisplay: wetEl ? wetEl.style.display : null,
          };
          return { scenario, whileHome, afterReturn };
        }

        throw new Error(`Unknown bench_stress scenario: ${scenario}`);
      } finally {
        Element.prototype.getBoundingClientRect = origGbcr;
      }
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
