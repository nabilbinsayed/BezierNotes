import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { state } from '../src/js/core/state.js';
import * as history from '../src/js/core/history.js';
import * as sessions from '../src/js/core/sessions.js';
import { setDocument, resetTransientDocumentState } from '../src/js/core/document/pages.js';

function makeFakeViewport() {
  return {
    zoom: 1.0,
    panX: 0,
    panY: 0,
    rightZoom: 1.0,
    rightPanX: 0,
    rightPanY: 0,
    splitMode: false,
    pageLayouts: [],
    rightPageLayouts: null,
    updateDocumentLayout(infos) {
      this.pageLayouts = (infos || []).map((pi, i) => ({
        sheet: i,
        x: 0,
        y: i * 866,
        width: pi.width_pt || 595,
        height: pi.height_pt || 842,
      }));
    },
    setRightDocumentLayout(infos) {
      this.rightPageLayouts = (infos || []).map((pi, i) => ({
        sheet: i,
        x: 0,
        y: i * 866,
        width: pi.width_pt || 595,
        height: pi.height_pt || 842,
      }));
    },
    clearRightDocumentLayout() {
      this.rightPageLayouts = null;
    },
  };
}

describe('core/sessions multi-PDF tabs & split view', () => {
  beforeEach(() => {
    sessions.resetSessions();
    state.strokes = [];
    state.images = [];
    state.textObjects = [];
    state.pageInfos = [];
    state.isDirty = false;
    state.currentDocPath = null;
    state.currentDocTitle = null;
    history.clearHistory();
  });

  it('snapshots and restores strokes, history, and dirty flag independently per tab', () => {
    const vp = makeFakeViewport();
    sessions.registerAndActivateTab({
      id: 'primary',
      title: 'A.pdf',
      path: '/tmp/A.pdf',
      pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
      strokes: [{ id: 's1', sheet: 0, points: [{ x: 1, y: 1, p: 0.5, t: 0 }] }],
    }, vp);
    state.strokes = sessions.getActiveTab().strokes;
    state.pageInfos = sessions.getActiveTab().pageInfos;
    state.isDirty = true;
    history.pushTransaction({ type: 'addStroke', id: 's1' });
    vp.zoom = 1.75;

    sessions.registerAndActivateTab({
      id: 'doc-2',
      title: 'B.pdf',
      path: '/tmp/B.pdf',
      pageInfos: [
        { page_index: 0, width_pt: 800, height_pt: 600 },
        { page_index: 1, width_pt: 800, height_pt: 600 },
      ],
      strokes: [{ id: 's2', sheet: 0, points: [{ x: 2, y: 2, p: 0.5, t: 0 }] }],
    }, vp);
    sessions.applyTabToState(sessions.getTab('doc-2'), vp);

    assert.equal(state.currentDocTitle, 'B.pdf');
    assert.equal(state.strokes.length, 1);
    assert.equal(state.strokes[0].id, 's2');
    assert.equal(state.isDirty, false);
    assert.equal(history.canUndo(), false);

    // Switch back to A.pdf and confirm state restores cleanly
    sessions.activateTab('primary', vp);
    assert.equal(state.currentDocTitle, 'A.pdf');
    assert.equal(state.strokes[0].id, 's1');
    assert.equal(state.isDirty, true);
    assert.equal(history.canUndo(), true);
    assert.equal(vp.zoom, 1.75);
  });

  it('pins two separate PDFs in split view and closes back to remaining tab', () => {
    const vp = makeFakeViewport();
    sessions.registerAndActivateTab({
      id: 'primary',
      title: 'Left.pdf',
      path: '/tmp/Left.pdf',
      pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
    }, vp);
    sessions.registerAndActivateTab({
      id: 'doc-2',
      title: 'Right.pdf',
      path: '/tmp/Right.pdf',
      pageInfos: [{ page_index: 0, width_pt: 842, height_pt: 595 }],
    }, vp);
    sessions.applyTabToState(sessions.getTab('doc-2'), vp);

    vp.splitMode = true;
    sessions.setSplitPaneTab('left', 'primary', vp);
    sessions.setSplitPaneTab('right', 'doc-2', vp);

    assert.equal(sessions.getTabForPane('left').title, 'Left.pdf');
    assert.equal(sessions.getTabForPane('right').title, 'Right.pdf');
    assert.equal(vp.rightPageLayouts.length, 1);
    assert.equal(vp.rightPageLayouts[0].width, 842);

    const { closed, nextTab } = sessions.closeTab('doc-2', vp);
    assert.equal(closed, true);
    assert.equal(nextTab.id, 'primary');
    assert.equal(vp.rightPageLayouts, null);
    assert.equal(state.currentDocTitle, 'Left.pdf');
  });

  it('preserves Tab A path, strokes, dirty flag, and undo stack across handlePdfLoadResult sequence', () => {
    const vp = makeFakeViewport();
    const tabAStrokes = [{ id: 'sA', sheet: 0, points: [{ x: 5, y: 5, p: 0.6, t: 0 }] }];
    setDocument({
      pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
      strokes: tabAStrokes,
    });
    state.currentDocPath = '/tmp/TabA.pdf';
    state.currentDocTitle = 'TabA.pdf';
    state.isDirty = true;
    state.pageTextData = { 0: { text: 'Tab A text' } };
    state.searchQuery = 'Tab';
    history.pushTransaction({ type: 'addStroke', id: 'sA' });
    sessions.registerAndActivateTab({
      id: 'primary',
      title: 'TabA.pdf',
      path: '/tmp/TabA.pdf',
      isDirty: true,
      pageInfos: state.pageInfos,
      strokes: state.strokes,
    }, vp, { syncPrevious: false });

    // Simulate opening Tab B via handlePdfLoadResult:
    // 1. Snapshot outgoing Tab A BEFORE mutating global state
    sessions.syncActiveTabFromState(vp);
    // 2. Mutate state + setDocument for Tab B
    state.currentDocPath = '/tmp/TabB.pdf';
    state.currentDocTitle = 'TabB.pdf';
    setDocument({
      pageInfos: [{ page_index: 0, width_pt: 800, height_pt: 600 }],
      strokes: [{ id: 'sB', sheet: 0, points: [{ x: 1, y: 1, p: 0.4, t: 0 }] }],
    });
    // 3. Register Tab B with syncPrevious: false so Tab A is not clobbered
    sessions.registerAndActivateTab({
      id: 'doc-2',
      title: 'TabB.pdf',
      path: '/tmp/TabB.pdf',
      isDirty: false,
      pageInfos: state.pageInfos,
      strokes: state.strokes,
    }, vp, { syncPrevious: false });

    const tabA = sessions.getTab('primary');
    assert.equal(tabA.path, '/tmp/TabA.pdf');
    assert.equal(tabA.title, 'TabA.pdf');
    assert.equal(tabA.isDirty, true);
    assert.equal(tabA.strokes.length, 1);
    assert.equal(tabA.strokes[0].id, 'sA');
    assert.equal(tabA.historySnap.undo.length, 1);

    // Transient pageTextData & searchQuery were cleared on Tab B load
    assert.deepEqual(state.pageTextData, {});
    assert.equal(state.searchQuery, '');

    // Mutate transient state on Tab B, then switch to Tab A and verify transient state resets
    state.pageTextData = { 0: { text: 'Tab B stale text' } };
    state.mergeHighlight = { ids: new Set(['sB']), until: Date.now() + 5000 };
    sessions.activateTab('primary', vp);
    assert.equal(state.currentDocPath, '/tmp/TabA.pdf');
    assert.equal(state.strokes[0].id, 'sA');
    assert.equal(history.canUndo(), true);
    assert.deepEqual(state.pageTextData, {});
    assert.equal(state.mergeHighlight, null);

    // Direct resetTransientDocumentState helper clears stale text data
    state.pageTextData = { 0: { text: 'stale' } };
    resetTransientDocumentState();
    assert.deepEqual(state.pageTextData, {});
  });

  it('restores active tab pageLayouts when exiting separate-PDF split view and preserves navHistory per tab', () => {
    const vp = makeFakeViewport();
    sessions.registerAndActivateTab({
      id: 'tab-left',
      title: 'vector-test.pdf',
      path: '/tmp/vector-test.pdf',
      pageInfos: [{ page_index: 0, width_pt: 842, height_pt: 595 }],
    }, vp);
    state.pageInfos = sessions.getActiveTab().pageInfos;
    state.navHistory = [{ sheet: 0, pane: 'left' }];
    state.navIndex = 0;

    sessions.registerAndActivateTab({
      id: 'tab-right',
      title: 'BN-mergetest.pdf',
      path: '/tmp/BN-mergetest.pdf',
      pageInfos: [
        { page_index: 0, width_pt: 400, height_pt: 700 },
        { page_index: 1, width_pt: 450, height_pt: 650 },
        { page_index: 2, width_pt: 400, height_pt: 700 },
      ],
    }, vp);
    sessions.applyTabToState(sessions.getTab('tab-right'), vp);
    state.navHistory = [{ sheet: 0, pane: 'left' }, { sheet: 2, pane: 'left' }];
    state.navIndex = 1;

    // Pin tab-left on left and active tab-right on right
    vp.splitMode = true;
    sessions.setSplitPaneTab('left', 'tab-left', vp);
    sessions.setSplitPaneTab('right', 'tab-right', vp);
    assert.equal(vp.pageLayouts.length, 1);
    assert.equal(vp.pageLayouts[0].width, 842);
    assert.equal(vp.rightPageLayouts.length, 3);
    assert.equal(vp.rightPageLayouts[0].width, 400);

    // Exiting split view must restore vp.pageLayouts to the active tab (tab-right), NOT leave tab-left!
    sessions.setSplitPaneTab('left', null, vp);
    sessions.setSplitPaneTab('right', null, vp);
    vp.splitMode = false;
    assert.equal(vp.rightPageLayouts, null);
    assert.equal(vp.pageLayouts.length, 3);
    assert.equal(vp.pageLayouts[0].width, 400);
    assert.equal(vp.pageLayouts[0].height, 700);

    // Switching tabs preserves each tab's navHistory & navIndex independently
    sessions.activateTab('tab-left', vp);
    assert.equal(state.navHistory.length, 1);
    assert.equal(state.navIndex, 0);
    sessions.activateTab('tab-right', vp);
    assert.equal(state.navHistory.length, 2);
    assert.equal(state.navIndex, 1);
  });

  it('swaps left and right split-pane tabs and viewport layouts cleanly', () => {
    const vp = makeFakeViewport();
    sessions.registerAndActivateTab({
      id: 'tab-a',
      title: 'A.pdf',
      path: '/tmp/A.pdf',
      pageInfos: [{ page_index: 0, width_pt: 800, height_pt: 600 }],
    }, vp);
    state.pageInfos = sessions.getActiveTab().pageInfos;
    sessions.registerAndActivateTab({
      id: 'tab-b',
      title: 'B.pdf',
      path: '/tmp/B.pdf',
      pageInfos: [
        { page_index: 0, width_pt: 500, height_pt: 700 },
        { page_index: 1, width_pt: 500, height_pt: 700 },
      ],
    }, vp);
    state.pageInfos = sessions.getActiveTab().pageInfos;
    sessions.applyTabToState(sessions.getTab('tab-a'), vp);

    vp.splitMode = true;
    sessions.setSplitPaneTab('left', 'tab-a', vp);
    sessions.setSplitPaneTab('right', 'tab-b', vp);
    assert.equal(sessions.getTabForPane('left').id, 'tab-a');
    assert.equal(sessions.getTabForPane('right').id, 'tab-b');
    assert.equal(vp.pageLayouts.length, 1);
    assert.equal(vp.rightPageLayouts.length, 2);

    const res = sessions.swapSplitPanes(vp);
    assert.equal(res.swapped, true);
    assert.equal(res.separate, true);
    assert.equal(sessions.getTabForPane('left').id, 'tab-b');
    assert.equal(sessions.getTabForPane('right').id, 'tab-a');
    assert.equal(vp.pageLayouts.length, 2);
    assert.equal(vp.pageLayouts[0].width, 500);
    assert.equal(vp.rightPageLayouts.length, 1);
    assert.equal(vp.rightPageLayouts[0].width, 800);
  });

  it('updateActiveDocumentLayout updates rightPageLayouts in separate-PDF split view without clobbering left pane', () => {
    const vp = makeFakeViewport();
    sessions.registerAndActivateTab({
      id: 'tab-left',
      title: 'Book.pdf',
      path: '/tmp/Book.pdf',
      pageInfos: [
        { page_index: 0, width_pt: 595, height_pt: 842 },
        { page_index: 1, width_pt: 595, height_pt: 842 },
        { page_index: 2, width_pt: 595, height_pt: 842 },
        { page_index: 3, width_pt: 595, height_pt: 842 },
      ],
    }, vp);
    state.pageInfos = sessions.getActiveTab().pageInfos;
    sessions.registerAndActivateTab({
      id: 'tab-right',
      title: 'crashed.pdf',
      path: '/tmp/crashed.pdf',
      pageInfos: [
        { page_index: 0, width_pt: 842, height_pt: 595 },
        { page_index: 1, width_pt: 842, height_pt: 595 },
      ],
    }, vp);
    sessions.applyTabToState(sessions.getTab('tab-right'), vp);

    vp.splitMode = true;
    sessions.setSplitPaneTab('left', 'tab-left', vp);
    sessions.setSplitPaneTab('right', 'tab-right', vp);
    assert.equal(vp.pageLayouts.length, 4);
    assert.equal(vp.rightPageLayouts.length, 2);

    // Simulate Alt+N inserting page 3 into the right-pane active document
    state.pageInfos.push({ page_index: 2, width_pt: 842, height_pt: 595, blank: true });
    sessions.updateActiveDocumentLayout(vp, state.pageInfos);

    assert.equal(vp.rightPageLayouts.length, 3, 'right pane layout must immediately include the inserted page');
    assert.equal(vp.pageLayouts.length, 4, 'left pane layout must not be clobbered');
  });
});
