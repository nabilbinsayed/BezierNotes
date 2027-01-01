import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = /** @type {any} */ ({
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => { store.clear(); },
});

const dockEl = /** @type {any} */ ({ dataset: {}, style: {} });
globalThis.document = /** @type {any} */ ({
  body: { dataset: {} },
  getElementById: (id) => (id === 'floatingDock' ? dockEl : null),
  querySelectorAll: () => [],
});
globalThis.window = /** @type {any} */ ({
  addEventListener: () => {},
  removeEventListener: () => {},
});

const toolbar = await import('../src/js/ui/toolbar.js');

test('pickDockEdgeFromPoint selects the nearest normalized edge of the stage', () => {
  const stage = { left: 100, top: 50, width: 1000, height: 600 };
  assert.equal(toolbar.pickDockEdgeFromPoint(600, 620, stage), 'bottom');
  assert.equal(toolbar.pickDockEdgeFromPoint(600, 70, stage), 'top');
  assert.equal(toolbar.pickDockEdgeFromPoint(130, 350, stage), 'left');
  assert.equal(toolbar.pickDockEdgeFromPoint(1070, 350, stage), 'right');
});

test('resolveDockDrop snaps near edges, snaps gently to center lines, and allows free placement', () => {
  const stage = { left: 100, top: 50, width: 1000, height: 600 };
  assert.deepEqual(toolbar.resolveDockDrop(600, 620, stage), { mode: 'edge', edge: 'bottom' });
  assert.deepEqual(toolbar.resolveDockDrop(600, 75, stage), { mode: 'edge', edge: 'top' });
  assert.deepEqual(toolbar.resolveDockDrop(125, 350, stage), { mode: 'edge', edge: 'left' });
  assert.deepEqual(toolbar.resolveDockDrop(1075, 350, stage), { mode: 'edge', edge: 'right' });

  // Interior free placement
  assert.deepEqual(toolbar.resolveDockDrop(350, 200, stage), { mode: 'free', nx: 0.25, ny: 0.25 });

  // Magnetic center guides inside the interior
  assert.deepEqual(toolbar.resolveDockDrop(608, 200, stage), { mode: 'free', nx: 0.5, ny: 0.25 });
  assert.deepEqual(toolbar.resolveDockDrop(350, 360, stage), { mode: 'free', nx: 0.25, ny: 0.5 });
});

test('clampDockCoords keeps a free-floating dock inside stage margins', () => {
  assert.deepEqual(toolbar.clampDockCoords(-40, -10, 400, 54, 1000, 600), { left: 8, top: 8 });
  assert.deepEqual(toolbar.clampDockCoords(900, 700, 400, 54, 1000, 600), { left: 592, top: 538 });
  assert.deepEqual(toolbar.clampDockCoords(250, 120, 400, 54, 1000, 600), { left: 250, top: 120 });
});

test('setDockPosition and setDockFreePosition persist, update DOM datasets, and clear cleanly', () => {
  store.clear();
  assert.equal(toolbar.getDockPosition(), 'bottom');

  assert.equal(toolbar.setDockPosition('left'), 'left');
  assert.equal(toolbar.getDockPosition(), 'left');
  assert.equal(document.body.dataset.dockPosition, 'left');
  assert.equal(dockEl.dataset.dockPosition, 'left');

  toolbar.setDockFreePosition(0.3, 0.7);
  assert.equal(toolbar.getDockPosition(), 'free');
  assert.deepEqual(toolbar.getDockFreePosition(), { nx: 0.3, ny: 0.7 });
  assert.equal(document.body.dataset.dockPosition, 'free');

  assert.equal(toolbar.setDockPosition('right'), 'right');
  assert.equal(toolbar.getDockPosition(), 'right');
  assert.equal(toolbar.getDockFreePosition(), null);

  assert.equal(toolbar.setDockPosition('bogus'), 'bottom');
  assert.equal(toolbar.getDockPosition(), 'bottom');
  assert.equal(document.body.dataset.dockPosition, 'bottom');
});

test('cycleDockPosition rotates through bottom -> left -> top -> right -> bottom and recovers from free', () => {
  store.clear();
  toolbar.setDockPosition('bottom');
  assert.equal(toolbar.cycleDockPosition(), 'left');
  assert.equal(toolbar.cycleDockPosition(), 'top');
  assert.equal(toolbar.cycleDockPosition(), 'right');
  assert.equal(toolbar.cycleDockPosition(), 'bottom');

  toolbar.setDockFreePosition(0.4, 0.4);
  assert.equal(toolbar.cycleDockPosition(), 'bottom');
});
