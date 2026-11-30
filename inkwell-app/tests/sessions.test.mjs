import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { state } from '../src/js/core/state.js';
import * as history from '../src/js/core/history.js';
import * as sessions from '../src/js/core/sessions.js';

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
});
