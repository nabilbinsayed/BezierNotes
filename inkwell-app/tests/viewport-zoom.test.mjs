import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const viewportSrc = fs.readFileSync(path.join(__dirname, '../src/js/viewport.js'), 'utf8');

function loadViewportEnv({ modalOpen = false, hitElement = null } = {}) {
  const zoomEvents = [];
  const listeners = new Map();
  const doc = {
    documentElement: {},
    body: {},
    querySelector(sel) {
      if (sel === '.modal-overlay:not(.hidden)') return modalOpen ? {} : null;
      return null;
    },
    elementFromPoint() {
      return hitElement;
    },
  };
  const win = {
    innerWidth: 1400,
    innerHeight: 900,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, evt) {
      for (const fn of (listeners.get(type) || [])) fn(evt);
    },
    emitZoomChanged(vp) {
      zoomEvents.push({ zoom: vp.zoom, rightZoom: vp.rightZoom });
    },
  };
  const context = vm.createContext({
    window: win,
    document: doc,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    Math,
    Number,
    Map,
    Array,
    console,
  });
  vm.runInContext(viewportSrc, context);
  return {
    ViewportManager: win.ViewportManager,
    computeWheelZoomFactor: win.computeWheelZoomFactor,
    zoomEvents,
    win,
  };
}

function makeViewport(opts = {}) {
  const env = loadViewportEnv(opts);
  let changes = 0;
  const vp = new env.ViewportManager(() => { changes += 1; });
  vp.stageRect = { left: 100, top: 40, width: 1200, height: 860 };
  vp.updateDocumentLayout([{ width_pt: 612, height_pt: 792 }]);
  vp.zoom = 1.0;
  vp.panX = 300;
  vp.panY = 50;
  return { vp, getChanges: () => changes, ...env };
}

test('computeWheelZoomFactor: WebKitGTK and Chromium mouse wheel notches zoom gently (~10.5%)', () => {
  const { computeWheelZoomFactor } = loadViewportEnv();

  // WebKitGTK Linux mouse wheel: |deltaY| = floor(H^(2/3)) across common window heights
  for (const [dy, stageH] of [[-40, 260], [-93, 900], [-105, 1080], [-128, 1440]]) {
    const gainIn = computeWheelZoomFactor(dy, 0, 0, stageH);
    const gainOut = computeWheelZoomFactor(-dy, 0, 0, stageH);
    assert.ok(gainIn >= 1.08 && gainIn <= 1.14, `Expected gentle ~10.5% zoom for dy=${dy}, H=${stageH}, got ${gainIn}`);
    assert.ok(Math.abs(gainIn * gainOut - 1.0) < 1e-9, `Expected exact reversibility for dy=${dy}`);
  }

  // Chromium / WebView2 discrete mouse wheel (100px / 120px per notch, 240px = 2 notches)
  for (const dy of [-100, -120]) {
    const gain = computeWheelZoomFactor(dy, 0, 0, 900);
    assert.ok(gain >= 1.08 && gain <= 1.14, `Expected gentle ~10.5% zoom for dy=${dy}, got ${gain}`);
  }
  const twoNotches = computeWheelZoomFactor(-240, 0, 0, 900);
  assert.ok(twoNotches >= 1.18 && twoNotches <= 1.28, `Expected ~22% for 2 notches (dy=-240), got ${twoNotches}`);

  // DOM_DELTA_LINE (1 and 3 lines) and DOM_DELTA_PAGE (1 page)
  const line3 = computeWheelZoomFactor(-3, 1, 0, 900);
  assert.ok(line3 >= 1.08 && line3 <= 1.15, `Expected gentle 3-line zoom, got ${line3}`);
  const page1 = computeWheelZoomFactor(-1, 2, 0, 900);
  assert.ok(page1 >= 1.10 && page1 <= 1.20, `Expected gentle 1-page zoom, got ${page1}`);

  // Continuous precision touchpad pinch / smooth trackpad Ctrl+scroll
  const smoothSmall = computeWheelZoomFactor(-5, 0, 0, 900);
  assert.ok(smoothSmall > 1.02 && smoothSmall < 1.08, `Expected smooth small zoom, got ${smoothSmall}`);
  const smooth20 = computeWheelZoomFactor(-20, 0, 0, 900);
  assert.ok(smooth20 >= 1.15 && smooth20 <= 1.35, `Expected smooth dy=-20 zoom in [1.15, 1.35], got ${smooth20}`);

  // Non-finite / zero safety
  assert.equal(computeWheelZoomFactor(0, 0, 0, 900), 1.0);
  assert.equal(computeWheelZoomFactor(Number.NaN, 0, 0, 900), 1.0);
});

test('ViewportManager.handleNativePinch: zooms smoothly around cursor anchor with zero drift', () => {
  const { vp, zoomEvents } = makeViewport();
  // Cursor at client (500, 340) -> stage-relative (400, 300)
  const relX = 400;
  const relY = 300;
  const worldBefore = vp.screenToWorld(relX, relY, 'left');

  assert.equal(vp.handleNativePinch({ phase: 'begin', scale: 1.0, x: 500, y: 340, fingers: 2 }), true);
  assert.equal(vp.handleNativePinch({ phase: 'update', scale: 1.5, x: 500, y: 340, fingers: 2 }), true);
  assert.ok(Math.abs(vp.zoom - 1.5) < 1e-6);

  const worldAt15 = vp.screenToWorld(relX, relY, 'left');
  assert.ok(Math.abs(worldAt15[0] - worldBefore[0]) < 1e-4, 'World X must stay locked under pinch cursor');
  assert.ok(Math.abs(worldAt15[1] - worldBefore[1]) < 1e-4, 'World Y must stay locked under pinch cursor');

  // Cumulative scale returns to 1.0 -> exact original zoom with zero drift
  assert.equal(vp.handleNativePinch({ phase: 'update', scale: 1.0, x: 500, y: 340, fingers: 2 }), true);
  assert.ok(Math.abs(vp.zoom - 1.0) < 1e-6);
  assert.equal(vp.handleNativePinch({ phase: 'end', scale: 1.0, x: 500, y: 340, fingers: 2 }), true);
  assert.ok(zoomEvents.length >= 2);
});

test('ViewportManager.handleNativePinch: cancel restores pre-gesture zoom and pan', () => {
  const { vp } = makeViewport();
  const z0 = vp.zoom;
  const px0 = vp.panX;
  const py0 = vp.panY;

  vp.handleNativePinch({ phase: 'begin', scale: 1.0, x: 500, y: 340, fingers: 2 });
  vp.handleNativePinch({ phase: 'update', scale: 1.22, x: 500, y: 340, fingers: 2 });
  assert.ok(vp.zoom > 1.2);

  assert.equal(vp.handleNativePinch({ phase: 'cancel', scale: 1.0, x: 500, y: 340, fingers: 2 }), true);
  assert.ok(Math.abs(vp.zoom - z0) < 1e-6);
  assert.ok(Math.abs(vp.panX - px0) < 1e-6);
  assert.ok(Math.abs(vp.panY - py0) < 1e-6);
});

test('ViewportManager.handleNativePinch: respects split view panes, modals, and non-stage overlays', () => {
  // Split view: pinching on right half zooms rightZoom only
  const { vp } = makeViewport();
  vp.splitMode = true;
  vp.zoom = 1.0;
  vp.rightZoom = 1.0;
  vp.rightPanX = 700;
  vp.rightPanY = 50;
  // stageRect.left = 100, width = 1200 -> midpoint at clientX = 700; clientX = 1000 is right pane
  vp.handleNativePinch({ phase: 'begin', scale: 1.0, x: 1000, y: 300, fingers: 2 });
  vp.handleNativePinch({ phase: 'update', scale: 1.6, x: 1000, y: 300, fingers: 2 });
  vp.handleNativePinch({ phase: 'end', scale: 1.6, x: 1000, y: 300, fingers: 2 });
  assert.ok(Math.abs(vp.zoom - 1.0) < 1e-6, 'Left pane zoom should remain unchanged');
  assert.ok(Math.abs(vp.rightZoom - 1.6) < 1e-6, 'Right pane zoom should scale to 1.6');

  // Open modal blocks pinch
  const modalEnv = makeViewport({ modalOpen: true });
  assert.equal(modalEnv.vp.handleNativePinch({ phase: 'begin', scale: 1.0, x: 500, y: 300, fingers: 2 }), false);
  assert.equal(modalEnv.vp.handleNativePinch({ phase: 'update', scale: 1.5, x: 500, y: 300, fingers: 2 }), false);
  assert.equal(modalEnv.vp.zoom, 1.0);

  // Non-stage UI overlay (e.g. left drawer) ignores pinch
  const drawerHit = { id: '', closest: (sel) => sel.includes('.left-drawer') ? {} : null };
  const drawerEnv = makeViewport({ hitElement: drawerHit });
  assert.equal(drawerEnv.vp.handleNativePinch({ phase: 'begin', scale: 1.0, x: 120, y: 300, fingers: 2 }), false);
  assert.equal(drawerEnv.vp.handleNativePinch({ phase: 'update', scale: 1.8, x: 120, y: 300, fingers: 2 }), false);
  assert.equal(drawerEnv.vp.zoom, 1.0);
});

test('macOS Safari gesture events mute duplicate Ctrl+wheel and UI Ctrl+wheel still prevents chrome zoom', () => {
  const env = makeViewport();
  const stageEl = {
    id: 'stage',
    getBoundingClientRect: () => ({ left: 100, top: 40, width: 1200, height: 860 }),
    contains: () => true,
  };
  env.vp.attachListeners(stageEl);

  // macOS Safari emits both gesturechange and synthetic wheel(ctrlKey: true)
  let wheelPrevented = false;
  env.win.dispatch('gesturestart', { preventDefault() {}, clientX: 500, clientY: 340, target: stageEl });
  env.win.dispatch('gesturechange', { preventDefault() {}, clientX: 500, clientY: 340, scale: 1.5, target: stageEl });
  env.win.dispatch('wheel', {
    preventDefault() { wheelPrevented = true; },
    ctrlKey: true, metaKey: false, deltaY: -20, deltaX: 0, deltaMode: 0,
    clientX: 500, clientY: 340, target: stageEl,
  });
  assert.equal(wheelPrevented, true, 'Synthetic wheel during Safari gesture must still call preventDefault');
  assert.ok(Math.abs(env.vp.zoom - 1.5) < 1e-6, `Expected zoom=1.5 without double-zoom, got ${env.vp.zoom}`);
  env.win.dispatch('gestureend', { preventDefault() {} });

  // Ctrl+wheel over a sidebar drawer prevents browser/WebView2 chrome zoom without zooming the document
  const drawerEl = { id: '', closest: (sel) => sel.includes('.left-drawer') ? {} : null };
  let drawerPrevented = false;
  env.win.dispatch('wheel', {
    preventDefault() { drawerPrevented = true; },
    ctrlKey: true, metaKey: false, deltaY: -100, deltaX: 0, deltaMode: 0,
    clientX: 120, clientY: 300, target: drawerEl,
  });
  assert.equal(drawerPrevented, true, 'Ctrl+wheel over non-stage UI must call preventDefault to stop WebView2 chrome zoom');
  assert.ok(Math.abs(env.vp.zoom - 1.5) < 1e-6, 'Document zoom must remain unchanged when pinching over sidebar');
});
