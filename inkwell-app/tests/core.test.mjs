import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM/browser shims for pure core module testing in Node.
const _ls = new Map();
globalThis.localStorage = /** @type {any} */ ({
  getItem: (k) => (_ls.has(k) ? _ls.get(k) : null),
  setItem: (k, v) => _ls.set(k, String(v)),
  removeItem: (k) => _ls.delete(k),
  clear: () => _ls.clear(),
});
globalThis.window = /** @type {any} */ (globalThis);

const { state } = await import('../src/js/core/state.js');
const history = await import('../src/js/core/history.js');
const { commands } = await import('../src/js/core/commands.js');
const documentOps = await import('../src/js/core/document.js');
const { JOURNAL_HANDLERS, journalDocumentChange } = await import('../src/js/app/journal-sync.js');
const clipboard = await import('../src/js/core/clipboard.js');

test('history: push, undo, redo, depth cap, and clear', () => {
  history.clearHistory();
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);

  history.pushTransaction({ type: 't1', value: 1 });
  assert.equal(history.canUndo(), true);
  assert.equal(history.peekUndo().value, 1);

  const popped = history.popUndo();
  assert.equal(popped.value, 1);
  assert.equal(history.canUndo(), false);

  history.pushRedo(popped);
  assert.equal(history.canRedo(), true);
  assert.equal(history.popRedo().value, 1);

  // Pushing a new transaction clears redo and enforces MAX_HISTORY_DEPTH (100).
  history.pushRedo({ type: 'stale' });
  for (let i = 0; i < 110; i++) {
    history.pushTransaction({ type: 'cap', idx: i });
  }
  assert.equal(history.canRedo(), false);
  assert.equal(history.getHistoryLengths().undo, 100);

  history.clearHistory();
  assert.deepEqual(history.getHistoryLengths(), { undo: 0, redo: 0 });
});

test('commands: register, execute, conflict reassignment, reset, and matching', () => {
  commands.resetKeybindings();
  let ran = 0;
  commands.register({
    id: 'test.alpha',
    title: 'Alpha',
    shortcut: 'Ctrl+K',
    execute: () => { ran += 1; return 'ok'; },
  });
  commands.register({
    id: 'test.beta',
    title: 'Beta',
    shortcut: 'Ctrl+J',
    execute: () => {},
  });

  assert.equal(commands.execute('test.alpha'), 'ok');
  assert.equal(ran, 1);

  const match = commands.findMatchingShortcut({ ctrlKey: true, altKey: false, shiftKey: false, key: 'k' });
  assert.equal(match?.id, 'test.alpha');

  // Reassigning Beta to Ctrl+K steals the shortcut from Alpha.
  assert.equal(commands.setCommandShortcut('test.beta', 'Ctrl+K'), true);
  assert.equal(commands.get('test.alpha').shortcut, null);
  assert.equal(commands.get('test.beta').shortcut, 'Ctrl+K');

  commands.resetKeybindings();
  assert.equal(commands.get('test.alpha').shortcut, 'Ctrl+K');
  assert.equal(commands.get('test.beta').shortcut, 'Ctrl+J');

  let persisted = null;
  commands.setPersistenceHook((map) => { persisted = map; });
  assert.equal(commands.applyKeymapOverrides({ 'test.alpha': 'Ctrl+Shift+A' }), true);
  assert.equal(commands.get('test.alpha').shortcut, 'Ctrl+Shift+A');
  assert.deepEqual(commands.exportKeymapOverrides(), { 'test.alpha': 'Ctrl+Shift+A' });
  assert.deepEqual(persisted, { 'test.alpha': 'Ctrl+Shift+A' });
  commands.setPersistenceHook(null);
  commands.resetKeybindings();

  commands.unregister('test.alpha');
  commands.unregister('test.beta');
});

test('documentOps: addStroke, deleteStrokes, undo/redo invariants', () => {
  documentOps.setDocument({
    pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
    strokes: [],
    images: [],
    textObjects: [],
  });
  assert.equal(state.isDirty, false);

  const s1 = {
    id: 's_test_1',
    sheet: 0,
    kind: 'pen',
    rgb: [0, 0, 0],
    base_width: 2.0,
    points: [{ x: 10, y: 10, p: 0.5, w: 2.0 }, { x: 20, y: 20, p: 0.5, w: 2.0 }],
  };
  documentOps.addStroke(s1);
  assert.equal(state.isDirty, true);
  assert.equal(documentOps.getStrokesForSheet(0).length, 1);

  const undone = documentOps.performUndo();
  assert.equal(undone, true);
  assert.equal(documentOps.getStrokesForSheet(0).length, 0);

  const redone = documentOps.performRedo();
  assert.equal(redone, true);
  assert.equal(documentOps.getStrokesForSheet(0).length, 1);

  documentOps.deleteStrokes(['s_test_1']);
  assert.equal(documentOps.getStrokesForSheet(0).length, 0);
  assert.equal(documentOps.performUndo(), true);
  assert.equal(documentOps.getStrokesForSheet(0).length, 1);
});

test('journal-sync: every handler dispatches expected IPC calls', () => {
  const calls = [];
  const fakeCtx = {
    ipc: {
      commitStroke: (...a) => { calls.push(['commitStroke', ...a]); return Promise.resolve(); },
      deleteStroke: (id) => { calls.push(['deleteStroke', id]); return Promise.resolve(); },
      journalImageMutation: (op, img) => { calls.push(['journalImage', op, img.id]); return Promise.resolve(); },
      journalTextMutation: (op, txt) => { calls.push(['journalText', op, txt.id]); return Promise.resolve(); },
      deletePage: (i) => { calls.push(['deletePage', i]); return Promise.resolve(); },
      addCanvasPage: (i) => { calls.push(['addCanvasPage', i]); return Promise.resolve(); },
      insertBlankPage: (i) => { calls.push(['insertBlankPage', i]); return Promise.resolve(); },
      reorderPages: (a, b) => { calls.push(['reorderPages', a, b]); return Promise.resolve(); },
      rotatePage: (i, cw) => { calls.push(['rotatePage', i, cw]); return Promise.resolve(); },
      setDocumentDirty: (v) => { calls.push(['setDocumentDirty', v]); },
    },
    journaled: (p) => p,
    forms: { applyValue: (n, v) => calls.push(['applyFormValue', n, v]) },
    compositor: {
      scheduleRedrawAll: () => calls.push(['scheduleRedrawAll']),
      scheduleRedrawTiles: () => calls.push(['scheduleRedrawTiles']),
      redrawAll: () => calls.push(['redrawAll']),
    },
    drawers: {
      renderThumbnails: () => calls.push(['renderThumbnails']),
      renderBookmarks: () => calls.push(['renderBookmarks']),
    },
    state: { pageInfos: [{ page_index: 0 }] },
    viewport: { updateDocumentLayout: () => calls.push(['updateDocumentLayout']) },
    growCanvasForBounds: () => calls.push(['growCanvasForBounds']),
  };

  assert.ok(Object.keys(JOURNAL_HANDLERS).length >= 25);

  const sampleStroke = { id: 's1', sheet: 0, kind: 'pen', rgb: [0, 0, 0], base_width: 2, points: [] };
  const sampleImg = { id: 'i1', sheet: 0 };
  const sampleTxt = { id: 't1', sheet: 0 };

  journalDocumentChange({ type: 'undo_add_stroke', payload: { stroke: sampleStroke } }, fakeCtx);
  assert.deepEqual(calls.pop(), ['deleteStroke', 's1']);

  journalDocumentChange({ type: 'redo_add_stroke', payload: { stroke: sampleStroke } }, fakeCtx);
  assert.equal(calls.some(c => c[0] === 'commitStroke' && c[6] === 's1'), true);

  calls.length = 0;
  journalDocumentChange({
    type: 'add_objects',
    payload: { strokes: [sampleStroke], images: [sampleImg], textObjects: [sampleTxt] },
  }, fakeCtx);
  assert.deepEqual(calls.map(c => c[0]), ['commitStroke', 'journalImage', 'journalText']);

  assert.equal(journalDocumentChange({ type: 'unknown_noop' }, fakeCtx), false);
});

test('documentOps: layer CRUD, visibility, lock, reorder, delete, and page shifts', () => {
  documentOps.setDocument({
    pageInfos: [
      { page_index: 0, width_pt: 595, height_pt: 842 },
      { page_index: 1, width_pt: 595, height_pt: 842 },
    ],
    strokes: [],
    images: [],
    textObjects: [],
    sheetLayers: [
      [{ name: 'Base Ink', visible: true, locked: false }],
      [{ name: 'Page 2 Ink', visible: true, locked: false }],
    ],
  });

  assert.equal(documentOps.getLayersForSheet(0).length, 1);
  assert.equal(documentOps.getLayersForSheet(0)[0].name, 'Base Ink');

  const idx1 = documentOps.addLayer(0, 'Annotations');
  assert.equal(idx1, 1);
  assert.equal(state.activeLayerIndex, 1);

  const sL0 = { id: 'l0', sheet: 0, layer: 0, kind: 'pen', rgb: [0, 0, 0], base_width: 2, points: [] };
  const sL1 = { id: 'l1', sheet: 0, layer: 1, kind: 'pen', rgb: [1, 0, 0], base_width: 2, points: [] };
  documentOps.addStroke(sL0, { recordHistory: false });
  documentOps.addStroke(sL1, { recordHistory: false });

  assert.equal(documentOps.isStrokeInteractable(sL1), true);
  assert.equal(documentOps.toggleLayerLock(0, 1), true);
  assert.equal(documentOps.isStrokeInteractable(sL1), false);
  assert.equal(documentOps.toggleLayerVisibility(0, 1), false);
  assert.equal(documentOps.isLayerVisible(0, 1), false);

  assert.equal(documentOps.reorderLayer(0, 1, 0), true);
  assert.equal(sL1.layer, 0);
  assert.equal(sL0.layer, 1);
  assert.equal(documentOps.getLayersForSheet(0)[0].name, 'Annotations');

  // Insert blank page at index 1 shifts old page 1 layers to page 2.
  documentOps.insertPageAtIndex(1, { width_pt: 595, height_pt: 842 }, { recordHistory: false });
  assert.equal(documentOps.getLayersForSheet(2)[0].name, 'Page 2 Ink');

  // Deleting layer 0 marks its stroke deleted and decrements remaining layer index.
  assert.equal(documentOps.deleteLayer(0, 0), true);
  assert.equal(sL1.deleted, true);
  assert.equal(sL0.layer, 0);
  assert.equal(documentOps.deleteLayer(0, 0), false); // cannot delete last layer
});

test('documentOps: recolorSelection recolors strokes, shapes, and text as one undoable step and clears cssColor', () => {
  documentOps.setDocument({
    pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
    strokes: [],
    images: [],
    textObjects: [],
  });
  const s1 = { id: 'rc1', sheet: 0, kind: 'pen', rgb: [1, 1, 1], cssColor: 'rgb(255,255,255)', base_width: 2, points: [] };
  const s2 = {
    id: 'rc2',
    sheet: 0,
    kind: 'pen',
    rgb: [0, 0, 0],
    cssColor: 'rgb(0,0,0)',
    base_width: 2,
    points: [{ x: 10, y: 10, sk: 'line' }, { x: 40, y: 40, sk: 'line' }],
    shape: { kind: 'line', arrowEnd: false },
  };
  const t1 = { id: 'rt1', sheet: 0, x: 10, y: 10, text: 'hi', fontSize: 16, color: '#ffffff' };
  documentOps.addStroke(s1, { recordHistory: false });
  documentOps.addStroke(s2, { recordHistory: false });
  documentOps.upsertTextObject(t1, { recordHistory: false });

  const red = [0.8627, 0.149, 0.149];
  const changed = documentOps.recolorSelection([s1, s2], /** @type {[number, number, number]} */ (red), { textObjects: [t1] });
  assert.equal(changed, 3);
  assert.deepEqual(s1.rgb, red);
  assert.equal(s1.cssColor, null);
  assert.deepEqual(s2.rgb, red);
  assert.equal(s2.cssColor, null);
  assert.equal(t1.color, '#dc2626');

  // Calling again with same color is a no-op.
  assert.equal(documentOps.recolorSelection([s1, s2], /** @type {[number, number, number]} */ (red), { textObjects: [t1] }), 0);

  // Undo restores all three in one step.
  assert.equal(documentOps.performUndo(), true);
  assert.deepEqual(s1.rgb, [1, 1, 1]);
  assert.equal(s1.cssColor, null);
  assert.deepEqual(s2.rgb, [0, 0, 0]);
  assert.equal(t1.color, '#ffffff');

  // Redo re-applies all three in one step.
  assert.equal(documentOps.performRedo(), true);
  assert.deepEqual(s1.rgb, red);
  assert.deepEqual(s2.rgb, red);
  assert.equal(t1.color, '#dc2626');

  // Journal-sync dispatches commitStroke, journalShapeMutation, and journalTextMutation + cache invalidation.
  const calls = [];
  const ok = journalDocumentChange(
    { type: 'recolor_strokes', payload: { strokes: [s1, s2], textObjects: [t1] } },
    {
      ipc: {
        commitStroke: (...a) => { calls.push(['commitStroke', a[5]]); return Promise.resolve(); },
        journalShapeMutation: (op, sh) => { calls.push(['shape', op, sh.id]); return Promise.resolve(); },
        journalTextMutation: (op, t) => { calls.push(['text', op, t.id]); return Promise.resolve(); },
      },
      journaled: (p) => p,
      compositor: {
        invalidateDryPageCache: (sh) => calls.push(['invalidate', sh]),
        scheduleRedrawAll: () => calls.push(['redraw']),
      },
    },
  );
  assert.equal(ok, true);
  assert.deepEqual(calls, [
    ['commitStroke', 'rc1'],
    ['shape', 'upsert', 'rc2'],
    ['text', 'upsert', 'rt1'],
    ['invalidate', 0],
    ['redraw'],
  ]);
});

test('clipboard: pasteImageDataUrl rejects SVG and non-raster data URLs', async () => {
  assert.equal(clipboard.isSafeRasterImageDataUrl('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(clipboard.isSafeRasterImageDataUrl('data:image/svg+xml;base64,PHN2Zy8+'), false);
  assert.equal(clipboard.isSafeRasterImageDataUrl('https://evil.example/a.png'), false);
  assert.equal(
    await clipboard.pasteImageDataUrl('data:image/svg+xml;base64,PHN2Zy8+'),
    null,
  );
});

test('clipboard: copy/paste preserves layer, gamma, shape, textMarkup, and p.sk', () => {
  documentOps.setDocument({
    pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
    strokes: [],
    images: [],
    textObjects: [],
  });
  state.leftSheet = 0;

  const shapeStroke = {
    id: 'shp_copy_1',
    sheet: 0,
    kind: 'pen',
    rgb: [0.2, 0.3, 0.4],
    base_width: 2.5,
    layer: 2,
    gamma: 0.75,
    shape: { kind: 'rect', fill: [1, 1, 0], opacity: 0.5, dash: [4, 2], cornerRadius: 3, arrowStart: false, arrowEnd: false },
    points: [
      { x: 10, y: 20, p: 0.5, w: 2.5, t: 0, sk: 'rect' },
      { x: 60, y: 70, p: 0.5, w: 2.5, t: 10, sk: 'rect' },
    ],
  };
  const markupStroke = {
    id: 'mk_copy_1',
    sheet: 0,
    kind: 'highlighter',
    rgb: [1, 0.9, 0.2],
    base_width: 12,
    layer: 1,
    gamma: 1.0,
    textMarkup: { kind: 'highlight', rect: [15, 25, 95, 39] },
    points: [
      { x: 15, y: 32, p: 0.8, w: 12, t: 0 },
      { x: 95, y: 32, p: 0.8, w: 12, t: 20 },
    ],
  };
  documentOps.addStroke(shapeStroke, { recordHistory: false });
  documentOps.addStroke(markupStroke, { recordHistory: false });

  state.selectedStrokes = [shapeStroke, markupStroke];
  assert.equal(clipboard.copySelection(), true);

  assert.equal(clipboard.pasteClipboard(0, 16, { px: 200, py: 200 }), true);
  const pasted = state.strokes.filter((s) => s.id !== 'shp_copy_1' && s.id !== 'mk_copy_1');
  assert.equal(pasted.length, 2);

  const pastedShape = pasted.find((o) => !!o.shape);
  const pastedMarkup = pasted.find((o) => !!o.textMarkup);
  assert.ok(pastedShape, 'pasted shape missing');
  assert.equal(pastedShape.layer, 2);
  assert.equal(pastedShape.gamma, 0.75);
  assert.equal(pastedShape.shape?.kind, 'rect');
  assert.equal(pastedShape.points[0].sk, 'rect');

  assert.ok(pastedMarkup, 'pasted textMarkup missing');
  assert.equal(pastedMarkup.layer, 1);
  assert.equal(pastedMarkup.gamma, 1.0);
  assert.equal(pastedMarkup.textMarkup?.kind, 'highlight');
  assert.notDeepEqual(pastedMarkup.textMarkup?.rect, [15, 25, 95, 39]);

  documentOps.setDocument({ pageInfos: [], strokes: [], images: [], textObjects: [] });
});

test('clipboard: writeTextToClipboard prefers native Tauri backend and falls back cleanly', async () => {
  assert.equal(await clipboard.writeTextToClipboard(''), false);

  const origWindow = globalThis.window;
  const origNavigator = globalThis.navigator;
  try {
    let nativeArg = null;
    globalThis.window = /** @type {any} */ ({
      __TAURI__: {
        core: {
          invoke: async (cmd, args) => {
            if (cmd === 'write_clipboard_text') {
              nativeArg = args.text;
              return true;
            }
            return null;
          },
        },
      },
    });
    assert.equal(await clipboard.writeTextToClipboard('একটি স্কেলার'), true);
    assert.equal(nativeArg, 'একটি স্কেলার');

    // When native command returns null (non-Tauri/mock), fall back to navigator.clipboard.writeText
    let webCopied = null;
    globalThis.window = /** @type {any} */ ({
      __TAURI__: {
        core: { invoke: async () => null },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (t) => { webCopied = t; },
        },
      },
    });
    assert.equal(await clipboard.writeTextToClipboard('Line 1\nLine 2'), true);
    assert.equal(webCopied, 'Line 1\nLine 2');
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
    if (origNavigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNavigator });
  }
});

test('clipboard: pasteFromSystemClipboard pastes images from native Tauri backend', async () => {
  const origWindow = globalThis.window;
  const origImage = globalThis.Image;
  try {
    documentOps.setDocument({
      pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
      strokes: [],
      images: [],
      textObjects: [],
    });

    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    globalThis.Image = /** @type {any} */ (class FakeImage {
      constructor() {
        this.naturalWidth = 200;
        this.naturalHeight = 100;
        this.width = 200;
        this.height = 100;
        /** @type {(() => void) | null} */
        this.onload = null;
        /** @type {((e?: any) => void) | null} */
        this.onerror = null;
      }
      set src(v) {
        this._src = v;
        if (typeof this.onload === 'function') queueMicrotask(() => this.onload && this.onload());
      }
      get src() { return this._src; }
    });
    globalThis.window = /** @type {any} */ ({
      __TAURI__: {
        core: {
          invoke: async (cmd) => {
            if (cmd === 'read_clipboard_content') {
              return { kind: 'image', data_url: tinyPng };
            }
            return null;
          },
        },
      },
    });

    const ok = await clipboard.pasteFromSystemClipboard(0, { px: 250, py: 300 });
    assert.equal(ok, true);
    assert.equal(state.images.length, 1);
    assert.equal(state.images[0].dataUrl, tinyPng);
    assert.equal(state.selectedImages.length, 1);
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
    if (origImage === undefined) delete globalThis.Image;
    else globalThis.Image = origImage;
    documentOps.setDocument({ pageInfos: [], strokes: [], images: [], textObjects: [] });
  }
});

test('documentOps: deleteLayer is undoable and redoable with strokes & images', () => {
  documentOps.setDocument({
    pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
    strokes: [],
    images: [],
    textObjects: [],
    sheetLayers: [[{ name: 'Base', visible: true, locked: false }]],
  });
  documentOps.addLayer(0, 'Overlay');
  const s0 = { id: 's_base', sheet: 0, layer: 0, kind: 'pen', rgb: [0, 0, 0], base_width: 2, points: [] };
  const s1 = { id: 's_over', sheet: 0, layer: 1, kind: 'pen', rgb: [1, 0, 0], base_width: 2, points: [] };
  documentOps.addStroke(s0, { recordHistory: false });
  documentOps.addStroke(s1, { recordHistory: false });

  assert.equal(documentOps.deleteLayer(0, 1), true);
  assert.equal(documentOps.getLayersForSheet(0).length, 1);
  assert.equal(s1.deleted, true);

  assert.equal(documentOps.performUndo(), true);
  assert.equal(documentOps.getLayersForSheet(0).length, 2);
  assert.equal(documentOps.getLayersForSheet(0)[1].name, 'Overlay');
  assert.equal(s1.deleted, false);
  assert.equal(s1.layer, 1);

  assert.equal(documentOps.performRedo(), true);
  assert.equal(documentOps.getLayersForSheet(0).length, 1);
  assert.equal(s1.deleted, true);
});

test('documentOps: duplicatePageAtIndex adopts backend id_map and resets stale page caches', () => {
  documentOps.setDocument({
    pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
    strokes: [{ id: 's_orig', sheet: 0, layer: 0, kind: 'pen', rgb: [0, 0, 0], base_width: 2, points: [{ x: 1, y: 2, p: 0.5, t: 0 }] }],
    images: [{ id: 'img_orig', sheet: 0, x: 10, y: 10, width: 20, height: 20, dataUrl: '' }],
    textObjects: [{ id: 'txt_orig', sheet: 0, x: 10, y: 10, text: 'Hi', fontSize: 12, color: '#000', width: 60, height: 20 }],
  });
  state.pageLinks = { 0: [{ uri: 'https://example.com' }] };
  state.pageTextLoading = { 0: Promise.resolve(null) };
  const prevEpoch = state.pageLayoutEpoch || 0;

  const target = documentOps.duplicatePageAtIndex(0, {
    page_index: 1,
    width_pt: 595,
    height_pt: 842,
    id_map: {
      strokes: { s_orig: 's_backend_dup' },
      images: { img_orig: 'img_backend_dup' },
      texts: { txt_orig: 'txt_backend_dup' },
      shapes: {},
    },
  });
  assert.equal(target, 1);
  assert.equal(state.strokes.some(s => s.sheet === 1 && s.id === 's_backend_dup'), true);
  assert.equal(state.images.some(im => im.sheet === 1 && im.id === 'img_backend_dup'), true);
  assert.equal(state.textObjects.some(t => t.sheet === 1 && t.id === 'txt_backend_dup'), true);
  assert.deepEqual(state.pageLinks, {});
  assert.deepEqual(state.pageTextLoading, {});
  assert.ok((state.pageLayoutEpoch || 0) > prevEpoch);
});

test('journal-sync: redo_duplicate_page calls duplicatePage and delete_layer journals tombstones', async () => {
  const calls = [];
  const fakeCtx = {
    state: { sheetLayers: { 0: [{ name: 'Ink', visible: true, locked: false }] } },
    ipc: {
      commitStroke: (...a) => { calls.push(['commitStroke', a[5]]); return Promise.resolve(); },
      deleteStroke: (id) => { calls.push(['deleteStroke', id]); return Promise.resolve(); },
      journalImageMutation: (op, img) => { calls.push(['journalImage', op, img.id]); return Promise.resolve(); },
      journalTextMutation: () => Promise.resolve(),
      duplicatePage: (src) => { calls.push(['duplicatePage', src]); return Promise.resolve({ id_map: { strokes: {} } }); },
      insertBlankPage: () => { calls.push(['insertBlankPage']); return Promise.resolve(); },
      setSheetLayers: (sh) => { calls.push(['setSheetLayers', sh]); return Promise.resolve(); },
    },
    journaled: (p) => p,
    drawers: { renderThumbnails: () => {}, renderBookmarks: () => {} },
    toolbar: { updatePageIndicator: () => {}, syncDocumentChrome: () => {} },
    compositor: { clearTileCache: () => {}, invalidateDryPageCache: () => {}, scheduleRedrawTiles: () => {}, redrawAll: () => {} },
    getViewport: () => null,
  };

  journalDocumentChange({
    type: 'redo_duplicate_page',
    payload: { sourceIndex: 0, targetIndex: 1, pageInfo: { width_pt: 595, height_pt: 842 } },
  }, fakeCtx);
  await Promise.resolve();
  assert.deepEqual(calls, [['duplicatePage', 0]]);

  calls.length = 0;
  journalDocumentChange({
    type: 'delete_layer',
    payload: {
      sheet: 0,
      index: 1,
      deletedStrokes: [{ id: 'dead_s' }],
      deletedImages: [{ id: 'dead_im' }],
      shiftedStrokes: [],
      shiftedImages: [],
    },
  }, fakeCtx);
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(calls, [
    ['deleteStroke', 'dead_s'],
    ['journalImage', 'delete', 'dead_im'],
    ['setSheetLayers', 0],
  ]);
});
