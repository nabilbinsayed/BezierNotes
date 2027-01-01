"""WAL undo/redo, text isolation, split view, hardening, review, signatures, and presentation (T12-T19)."""

from __future__ import annotations

import math

from .harness import SmokeHarness

NAME = 'wal_split_features'


def run(h: SmokeHarness) -> None:
    """Execute the wal_split_features smoke suite."""
    pg = h.pg
    check = h.check

    # -------------------------------------------------------------
    # T12: WAL Undo/Redo IPC Synchronization
    # -------------------------------------------------------------
    print("\n=== T12 WAL Undo/Redo IPC Synchronization ===", flush=True)

    # 1. Text Object Undo / Redo
    pg.evaluate("""(() => {
        window.__walTextMutations = [];
        window.documentOps.addTextObject({
            id: 'txt_test_wal_1',
            sheet: 0,
            x: 120,
            y: 150,
            text: 'WAL undo/redo test note'
        });
    })()""")
    pg.wait_for_timeout(60)

    # Undo text addition -> expect journal_text_mutation op: 'delete'
    pg.evaluate("window.documentOps.performUndo()")
    pg.wait_for_timeout(60)

    last_text_undo = pg.evaluate("""(() => {
        const list = window.__walTextMutations || [];
        return list.length > 0 ? list[list.length - 1] : null;
    })()""")
    check("text undo journals delete mutation to WAL IPC",
          last_text_undo and last_text_undo.get("op") == "delete" and last_text_undo.get("textId") == "txt_test_wal_1",
          f"last_text_undo={last_text_undo}")

    # Redo text addition -> expect journal_text_mutation op: 'upsert'
    pg.evaluate("window.documentOps.performRedo()")
    pg.wait_for_timeout(60)

    last_text_redo = pg.evaluate("""(() => {
        const list = window.__walTextMutations || [];
        return list.length > 0 ? list[list.length - 1] : null;
    })()""")
    check("text redo journals upsert mutation to WAL IPC",
          last_text_redo and last_text_redo.get("op") == "upsert" and last_text_redo.get("text", {}).get("id") == "txt_test_wal_1",
          f"last_text_redo={last_text_redo}")

    # 2. Image Object Undo / Redo
    pg.evaluate("""(() => {
        window.__walImageMutations = [];
        window.documentOps.addImage({
            id: 'img_test_wal_1',
            sheet: 0,
            x: 200,
            y: 200,
            width: 100,
            height: 80,
            dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
        });
    })()""")
    pg.wait_for_timeout(60)

    # Undo image addition -> expect journal_image_mutation op: 'delete'
    pg.evaluate("window.documentOps.performUndo()")
    pg.wait_for_timeout(60)

    last_image_undo = pg.evaluate("""(() => {
        const list = window.__walImageMutations || [];
        return list.length > 0 ? list[list.length - 1] : null;
    })()""")
    check("image undo journals delete mutation to WAL IPC",
          last_image_undo and last_image_undo.get("op") == "delete" and last_image_undo.get("imageId") == "img_test_wal_1",
          f"last_image_undo={last_image_undo}")

    # Redo image addition -> expect journal_image_mutation op: 'upsert'
    pg.evaluate("window.documentOps.performRedo()")
    pg.wait_for_timeout(60)

    last_image_redo = pg.evaluate("""(() => {
        const list = window.__walImageMutations || [];
        return list.length > 0 ? list[list.length - 1] : null;
    })()""")
    check("image redo journals upsert mutation to WAL IPC",
          last_image_redo and last_image_redo.get("op") == "upsert" and last_image_redo.get("image", {}).get("id") == "img_test_wal_1",
          f"last_image_redo={last_image_redo}")

    # 3. Batch Delete Objects Undo / Redo
    pg.evaluate("""(() => {
        window.__walImageMutations = [];
        window.__walTextMutations = [];
        window.documentOps.deleteObjectsBatch({
            strokes: [],
            images: [{ id: 'img_batch_1', sheet: 0, x: 50, y: 50, width: 40, height: 40 }],
            textObjects: [{ id: 'txt_batch_1', sheet: 0, x: 60, y: 60, text: 'batch item' }]
        });
    })()""")
    pg.wait_for_timeout(60)

    # Undo batch delete -> expect upsert for image and text
    pg.evaluate("window.documentOps.performUndo()")
    pg.wait_for_timeout(60)

    batch_undo_img = pg.evaluate("window.__walImageMutations ? window.__walImageMutations.slice(-1)[0] : null")
    batch_undo_txt = pg.evaluate("window.__walTextMutations ? window.__walTextMutations.slice(-1)[0] : null")
    check("batch deletion undo journals upsert mutations to WAL IPC",
          batch_undo_img and batch_undo_img.get("op") == "upsert" and
          batch_undo_txt and batch_undo_txt.get("op") == "upsert",
          f"img={batch_undo_img} txt={batch_undo_txt}")

    # Redo batch delete -> expect delete for image and text
    pg.evaluate("window.documentOps.performRedo()")
    pg.wait_for_timeout(60)

    batch_redo_img = pg.evaluate("window.__walImageMutations ? window.__walImageMutations.slice(-1)[0] : null")
    batch_redo_txt = pg.evaluate("window.__walTextMutations ? window.__walTextMutations.slice(-1)[0] : null")
    check("batch deletion redo journals delete mutations to WAL IPC",
          batch_redo_img and batch_redo_img.get("op") == "delete" and batch_redo_img.get("imageId") == "img_batch_1" and
          batch_redo_txt and batch_redo_txt.get("op") == "delete" and batch_redo_txt.get("textId") == "txt_batch_1",
          f"img={batch_redo_img} txt={batch_redo_txt}")

    # 4. Transform Objects Undo / Redo
    pg.evaluate("""(() => {
        window.__walImageMutations = [];
        window.__walTextMutations = [];
        window.documentOps.commitTransform({
            initialStrokes: [],
            initialImages: [{ id: 'img_tr_1', x: 10, y: 10, width: 50, height: 50 }],
            initialTextObjects: [{ id: 'txt_tr_1', x: 20, y: 20, fontSize: 16 }],
            finalStrokes: [],
            finalImages: [{ id: 'img_tr_1', x: 100, y: 100, width: 80, height: 80 }],
            finalTextObjects: [{ id: 'txt_tr_1', x: 120, y: 120, fontSize: 20 }]
        });
    })()""")
    pg.wait_for_timeout(60)

    # Undo transform -> expect initial values upserted
    pg.evaluate("window.documentOps.performUndo()")
    pg.wait_for_timeout(60)

    tr_undo_img = pg.evaluate("window.__walImageMutations ? window.__walImageMutations.slice(-1)[0] : null")
    tr_undo_txt = pg.evaluate("window.__walTextMutations ? window.__walTextMutations.slice(-1)[0] : null")
    check("transform undo journals initial state upserts to WAL IPC",
          tr_undo_img and tr_undo_img.get("op") == "upsert" and tr_undo_img.get("image", {}).get("x") == 10 and
          tr_undo_txt and tr_undo_txt.get("op") == "upsert" and tr_undo_txt.get("text", {}).get("x") == 20,
          f"img={tr_undo_img} txt={tr_undo_txt}")

    # Redo transform -> expect final values upserted
    pg.evaluate("window.documentOps.performRedo()")
    pg.wait_for_timeout(60)

    tr_redo_img = pg.evaluate("window.__walImageMutations ? window.__walImageMutations.slice(-1)[0] : null")
    tr_redo_txt = pg.evaluate("window.__walTextMutations ? window.__walTextMutations.slice(-1)[0] : null")
    check("transform redo journals final state upserts to WAL IPC",
          tr_redo_img and tr_redo_img.get("op") == "upsert" and tr_redo_img.get("image", {}).get("x") == 100 and
          tr_redo_txt and tr_redo_txt.get("op") == "upsert" and tr_redo_txt.get("text", {}).get("x") == 120,
          f"img={tr_redo_img} txt={tr_redo_txt}")

    # 5. Batch Delete Forward Mutation
    pg.evaluate("""(() => {
        window.__walImageMutations = [];
        window.__walTextMutations = [];
        window.documentOps.deleteObjectsBatch({
            strokes: [],
            images: [{ id: 'img_fwd_del_1', sheet: 0, x: 50, y: 50, width: 40, height: 40 }],
            textObjects: [{ id: 'txt_fwd_del_1', sheet: 0, x: 60, y: 60, text: 'fwd item' }]
        });
    })()""")
    pg.wait_for_timeout(60)

    fwd_del_img = pg.evaluate("window.__walImageMutations ? window.__walImageMutations.slice(-1)[0] : null")
    fwd_del_txt = pg.evaluate("window.__walTextMutations ? window.__walTextMutations.slice(-1)[0] : null")
    check("forward batch deletion journals delete mutations to WAL IPC",
          fwd_del_img and fwd_del_img.get("op") == "delete" and fwd_del_img.get("imageId") == "img_fwd_del_1" and
          fwd_del_txt and fwd_del_txt.get("op") == "delete" and fwd_del_txt.get("textId") == "txt_fwd_del_1",
          f"img={fwd_del_img} txt={fwd_del_txt}")

    # 6. Transform Stroke Metadata Preservation
    pg.evaluate("""(() => {
        window.__committedStrokes = [];
        const originalStroke = {
            id: 'st_tr_meta_1',
            sheet: 1,
            kind: 'highlighter',
            rgb: [1.0, 0.9, 0.2],
            base_width: 8.0,
            points: [{ x: 10, y: 10, p: 0.5 }, { x: 20, y: 20, p: 0.5 }]
        };
        window.state.strokes.push(originalStroke);
        window.documentOps.commitTransform({
            initialStrokes: [originalStroke],
            initialImages: [],
            initialTextObjects: [],
            finalStrokes: [{
                ...originalStroke,
                points: [{ x: 50, y: 50, p: 0.5 }, { x: 60, y: 60, p: 0.5 }]
            }],
            finalImages: [],
            finalTextObjects: []
        });
    })()""")
    pg.wait_for_timeout(60)

    # Undo transform on stroke
    pg.evaluate("window.documentOps.performUndo()")
    pg.wait_for_timeout(60)

    tr_meta_stroke = pg.evaluate("""(() => {
        const s = window.state.strokes.find(st => st.id === 'st_tr_meta_1');
        return s ? { sheet: s.sheet, kind: s.kind, rgb: s.rgb, base_width: s.base_width, p0: s.points[0] } : null;
    })()""")
    check("transform undo cleanly restores stroke metadata (sheet, kind, rgb, base_width)",
          tr_meta_stroke and tr_meta_stroke["sheet"] == 1 and tr_meta_stroke["kind"] == "highlighter" and
          abs(tr_meta_stroke["base_width"] - 8.0) < 0.01 and tr_meta_stroke["p0"]["x"] == 10,
          f"stroke={tr_meta_stroke}")

    # -------------------------------------------------------------
    # T13: Document Text Layer Isolation & Page Shift Cache
    # -------------------------------------------------------------
    print("\n=== T13 Document Text Layer Isolation & Page Shift Cache ===", flush=True)
    # 1. Page text cache shifting on page insertion
    pg.evaluate("""(() => {
        window.state.pageTextData = {
            0: { page_index: 0, text: 'Page 0 text' },
            1: { page_index: 1, text: 'Page 1 text' }
        };
        window.state.pageTextSpans = {
            0: [{ text: 'Page 0 span', rect: [0, 0, 10, 10], page_index: 0 }],
            1: [{ text: 'Page 1 span', rect: [0, 0, 10, 10], page_index: 1 }]
        };
        window.documentOps.insertPageAtIndex(0, { page_index: 0, width_pt: 612, height_pt: 792 });
    })()""")
    pg.wait_for_timeout(60)

    shift_ok = pg.evaluate("""(() => {
        const d0 = window.state.pageTextData[0];
        const d1 = window.state.pageTextData[1];
        const d2 = window.state.pageTextData[2];
        const s0 = window.state.pageTextSpans[0];
        const s1 = window.state.pageTextSpans[1];
        const s2 = window.state.pageTextSpans[2];
        return d0 === undefined && d1?.text === 'Page 0 text' && d2?.text === 'Page 1 text' &&
               s0 === undefined && s1?.[0]?.text === 'Page 0 span' && s2?.[0]?.text === 'Page 1 span';
    })()""")
    check("inserting a page at index 0 shifts pageTextData and pageTextSpans", shift_ok)

    # 2. Text layer, selection, and search isolation on setDocument
    pg.evaluate("""(() => {
        window.state.pageTextData = { 0: { page_index: 0, text: 'Old doc text' } };
        window.state.pageTextSpans = { 0: [{ text: 'Old doc span' }] };
        window.state.pageTextLoading = { 0: Promise.resolve() };
        window.state.selectedTextSpans = [{ text: 'Old span' }];
        window.state.selectedTextString = 'Old span';
        window.state.textSelection = { sheet: 0, startCharIdx: 0, endCharIdx: 8, text: 'Old span' };
        window.state.textSelectAnchor = { sheet: 0, charIndex: 0 };
        window.state.textSelectPending = { sheet: 0 };
        window.state.isSelectingText = true;
        window.state.searchQuery = 'search term';
        window.state.searchResults = [{ sheet: 0, rects: [] }];
        window.state.activeSearchMatch = 1;
        window.state.isSearching = true;

        window.documentOps.setDocument({
            pageInfos: [
                { page_index: 0, width_pt: 612, height_pt: 792 },
                { page_index: 1, width_pt: 612, height_pt: 792 }
            ],
            strokes: []
        });
    })()""")
    pg.wait_for_timeout(60)

    doc_reset_res = pg.evaluate("""(() => {
        return {
            textDataEmpty: Object.keys(window.state.pageTextData || {}).length === 0,
            textSpansEmpty: Object.keys(window.state.pageTextSpans || {}).length === 0,
            textLoadingEmpty: Object.keys(window.state.pageTextLoading || {}).length === 0,
            selSpansEmpty: (window.state.selectedTextSpans || []).length === 0,
            selStringEmpty: window.state.selectedTextString === '',
            textSelNull: window.state.textSelection === null,
            textAnchorNull: window.state.textSelectAnchor === null,
            textPendingNull: window.state.textSelectPending === null,
            isSelectingFalse: window.state.isSelectingText === false,
            searchQueryEmpty: window.state.searchQuery === '',
            searchResultsEmpty: (window.state.searchResults || []).length === 0,
            activeSearchZero: window.state.activeSearchMatch === 0,
            isSearchingFalse: window.state.isSearching === false,
        };
    })()""")
    check("setDocument clears pageTextData and pageTextSpans cache",
          doc_reset_res["textDataEmpty"] and doc_reset_res["textSpansEmpty"] and doc_reset_res["textLoadingEmpty"],
          f"data={doc_reset_res}")
    check("setDocument clears textSelection and selection state",
          doc_reset_res["textSelNull"] and doc_reset_res["selStringEmpty"] and doc_reset_res["selSpansEmpty"] and doc_reset_res["isSelectingFalse"])
    check("setDocument clears searchResults and search query",
          doc_reset_res["searchResultsEmpty"] and doc_reset_res["searchQueryEmpty"] and doc_reset_res["isSearchingFalse"] and doc_reset_res["activeSearchZero"])

    # -------------------------------------------------------------
    # T15: Dual-Pane Split View Architecture & Synchronization
    # -------------------------------------------------------------
    print("\n=== T15 Dual-Pane Split View Architecture ===", flush=True)

    # 1. Toggling view.toggleSplit makes #splitDivider and #splitPageNavCluster visible and activates both buttons
    split_initial = pg.evaluate("""(() => {
        window.commands.execute('view.toggleSplit');
        const divider = document.getElementById('splitDivider');
        const cluster = document.getElementById('splitPageNavCluster');
        const btnRail = document.getElementById('btnRailSplit');
        const btnZoom = document.getElementById('btnZoomSplit');
        return {
            splitMode: window.getViewport().splitMode,
            dividerVisible: divider && !divider.classList.contains('hidden'),
            clusterVisible: cluster && !cluster.classList.contains('hidden'),
            railActive: btnRail && btnRail.classList.contains('active'),
            zoomActive: btnZoom && btnZoom.classList.contains('active'),
            zoom: window.getViewport().zoom,
            rightSheet: window.state.rightSheet,
        };
    })()""")
    check("toggling view.toggleSplit activates split mode, displays divider and buttons",
          split_initial["splitMode"] and split_initial["dividerVisible"] and split_initial["clusterVisible"] and
          split_initial["railActive"] and split_initial["zoomActive"],
          f"res={split_initial}")
    check("split toggle on page 1 sets viewport.zoom to a finite number and state.rightSheet == 1",
          math.isfinite(split_initial["zoom"]) and split_initial["zoom"] > 0 and split_initial["rightSheet"] == 1,
          f"res={split_initial}")

    # 2. Opening a drawer while in split mode preserves .active on #btnRailSplit
    drawer_split_ok = pg.evaluate("""(() => {
        window.drawers.openDrawer('thumbnails');
        const btnRail = document.getElementById('btnRailSplit');
        const stillActive = btnRail && btnRail.classList.contains('active');
        window.drawers.closeDrawer();
        return stillActive;
    })()""")
    check("opening a drawer in split mode preserves .active on #btnRailSplit", drawer_split_ok)

    # 3. Dragging #splitDivider updates _viewport.splitRatio, re-centers both panes,
    #    moves the right pane header bar with the divider, clips page backgrounds cleanly,
    #    and supports dblclick reset + keyboard resizing.
    divider_drag_ok = pg.evaluate("""(() => {
        const divider = document.getElementById('splitDivider');
        const stage = document.getElementById('stage');
        const rightBar = document.querySelector('.pane-nav-subcluster[data-pane="right"]');
        const vp = window.getViewport();
        const rect = stage.getBoundingClientRect();
        const initialLeftCenterWx = vp.screenToWorld(vp.getPaneBounds('left').width / 2, rect.height / 2, 'left')[0];
        const initialRightBounds = vp.getPaneBounds('right');
        const initialRightCenterWx = vp.screenToWorld(initialRightBounds.x + initialRightBounds.width / 2, rect.height / 2, 'right')[0];
        const initialRightPanX = vp.rightPanX;
        const paneBeforeDrag = window.state.drawingPane || 'left';

        // Simulate dragging to 25% (narrow left pane, wide right pane)
        const targetX25 = rect.left + rect.width * 0.25;
        divider.dispatchEvent(new PointerEvent('pointerdown', { clientX: rect.left + rect.width * 0.5, bubbles: true }));
        divider.dispatchEvent(new PointerEvent('pointermove', { clientX: targetX25, bubbles: true }));
        const ratioAt25 = vp.splitRatio;
        const rightPanAt25 = vp.rightPanX;
        const rightBarRectAt25 = rightBar ? rightBar.getBoundingClientRect() : null;
        const dividerRectAt25 = divider.getBoundingClientRect();
        const bLeft25 = vp.getPaneBounds('left');
        const bRight25 = vp.getPaneBounds('right');
        const leftCenterWx25 = vp.screenToWorld(bLeft25.x + bLeft25.width / 2, rect.height / 2, 'left')[0];
        const rightCenterWx25 = vp.screenToWorld(bRight25.x + bRight25.width / 2, rect.height / 2, 'right')[0];

        // Force synchronous tiles redraw at 25% to verify left page paper does not bleed into right pane
        window.compositor.redrawTiles();
        const tilesCanvas = document.getElementById('tiles');
        const tctx = tilesCanvas ? tilesCanvas.getContext('2d') : null;
        let paperBleedDetected = false;
        if (tctx && tilesCanvas) {
            const dpr = window.state.dpr || 1;
            const probeX = Math.min(tilesCanvas.width - 2, Math.round((bLeft25.width + 6) * dpr));
            const probeY = Math.round((rect.height * 0.5) * dpr);
            const [pr, pgc, pb, pa] = tctx.getImageData(probeX, probeY, 1, 1).data;
            // Right pane page is centered far to the right of divider+6px; probe pixel must be transparent (no left paper bleed)
            const [rPageX0] = vp.worldToScreen(vp.getPageLayout(window.state.rightSheet || 0, 'right').x, 0, 'right');
            if (bLeft25.width + 12 < rPageX0 && pa > 20 && pr > 200 && pgc > 200 && pb > 200) {
                paperBleedDetected = true;
            }
        }

        // Continue dragging to 60%
        const targetX60 = rect.left + rect.width * 0.6;
        divider.dispatchEvent(new PointerEvent('pointermove', { clientX: targetX60, bubbles: true }));
        divider.dispatchEvent(new PointerEvent('pointerup', { clientX: targetX60, bubbles: true }));

        const ratioAfterDrag = vp.splitRatio;
        const leftWidthAfterDrag = window.compositor.paneBounds('left').width;
        const expectedW = Math.round(rect.width * 0.6);
        const rightBarRectAt60 = rightBar ? rightBar.getBoundingClientRect() : null;
        const dividerRectAt60 = divider.getBoundingClientRect();
        const paneUnchanged = (window.state.drawingPane || 'left') === paneBeforeDrag;

        // Keyboard ArrowLeft step from 0.60 -> 0.55
        divider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        const ratioAfterKey = vp.splitRatio;

        // Test double-click reset to 0.5
        divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        const ratioAfterDblClick = vp.splitRatio;

        return {
            dragRatioNear25: Math.abs(ratioAt25 - 0.25) < 0.05,
            dragRatioNear60: Math.abs(ratioAfterDrag - 0.6) < 0.05,
            widthMatchesDrag: Math.abs(leftWidthAfterDrag - expectedW) < 5,
            rightPanShifted: Math.abs(rightPanAt25 - initialRightPanX) > 20,
            centersPreserved: Math.abs(leftCenterWx25 - initialLeftCenterWx) < 5 && Math.abs(rightCenterWx25 - initialRightCenterWx) < 5,
            rightBarTracksDivider: !!rightBarRectAt25 && !!rightBarRectAt60 &&
                rightBarRectAt25.left >= dividerRectAt25.left &&
                rightBarRectAt60.left >= dividerRectAt60.left &&
                (rightBarRectAt60.left - rightBarRectAt25.left) > rect.width * 0.25,
            noPaperBleed: !paperBleedDetected,
            paneUnchanged,
            keyMovedLeft: Math.abs(ratioAfterKey - 0.55) < 0.02,
            resetToHalf: ratioAfterDblClick === 0.5,
        };
    })()""")
    check("dragging #splitDivider updates splitRatio, centers panes, tracks header bars, clips paper, and resets on dblclick",
          divider_drag_ok["dragRatioNear25"] and divider_drag_ok["dragRatioNear60"] and
          divider_drag_ok["widthMatchesDrag"] and divider_drag_ok["rightPanShifted"] and
          divider_drag_ok["centersPreserved"] and divider_drag_ok["rightBarTracksDivider"] and
          divider_drag_ok["noPaperBleed"] and divider_drag_ok["paneUnchanged"] and
          divider_drag_ok["keyMovedLeft"] and divider_drag_ok["resetToHalf"],
          f"res={divider_drag_ok}")

    # 4. Navigating panes and per-pane independent zoom
    split_nav_zoom_ok = pg.evaluate("""(() => {
        if (!window.getViewport().splitMode) {
            window.commands.execute('view.toggleSplit'); // ensure split mode is on
        }
        const vp = window.getViewport();
        const leftEl = document.getElementById('leftPanePageNum');
        const rightEl = document.getElementById('rightPanePageNum');
        const hlLeft = document.getElementById('paneHighlightLeft');
        const hlRight = document.getElementById('paneHighlightRight');

        // Test pointerdown pane activation
        const stage = document.getElementById('stage');
        const r = stage.getBoundingClientRect();
        stage.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width * 0.75, clientY: r.top + 50, bubbles: true }));
        const activePaneAfterClick = window.state.drawingPane;
        const rightHlActive = hlRight && hlRight.classList.contains('pane-active');

        // Set 4 pages so we can navigate
        window.documentOps.setDocument({
            pageInfos: [
                { page_index: 0, width_pt: 612, height_pt: 792 },
                { page_index: 1, width_pt: 612, height_pt: 792 },
                { page_index: 2, width_pt: 612, height_pt: 792 },
                { page_index: 3, width_pt: 612, height_pt: 792 }
            ],
            strokes: []
        });
        if (!window.getViewport().splitMode) {
            window.commands.execute('view.toggleSplit');
        }

        // Test right pane navigation button
        const btnRightNext = document.getElementById('btnRightPaneNext');
        if (btnRightNext) btnRightNext.click();
        const rightBadgeAfterNext = rightEl ? rightEl.textContent : '';

        // Test per-pane independent zoom
        const zoomLeftBefore = vp.zoom;
        const btnRightZoomIn = document.getElementById('btnRightZoomIn');
        if (btnRightZoomIn) btnRightZoomIn.click();
        const zoomLeftAfterRightZoom = vp.zoom;
        const zoomRightAfterZoom = vp.rightZoom;
        const leftZoomUnaffected = (zoomLeftBefore === zoomLeftAfterRightZoom);
        const rightZoomIncreased = (zoomRightAfterZoom > zoomLeftBefore);

        // Test btnRightZoomFit fits right pane without resetting left zoom
        const btnRightZoomFit = document.getElementById('btnRightZoomFit');
        if (btnRightZoomFit) btnRightZoomFit.click();
        const zoomLeftAfterRightFit = vp.zoom;
        const leftZoomStillUnaffected = (zoomLeftBefore === zoomLeftAfterRightFit);

        // Test split thumbnail integration and active card highlighting
        window.drawers.renderThumbnails();
        const card0 = document.querySelector('.thumb-card[data-page="0"]');
        const card2 = document.querySelector('.thumb-card[data-page="2"]');
        const card0IsLeft = card0 && card0.classList.contains('active-left');
        const card2IsRight = card2 && card2.classList.contains('active-right');

        // Test thumbnail click targeting active pane (right pane active)
        const card3 = document.querySelector('.thumb-card[data-page="3"]');
        if (card3) card3.click();
        const rightSheetAfterThumbClick = window.state.rightSheet;
        const leftSheetAfterThumbClick = window.state.leftSheet;

        // Toggle split off and restore original 2-page document fixture
        window.commands.execute('view.toggleSplit');
        const splitOff = !window.getViewport().splitMode;
        const dividerHidden = document.getElementById('splitDivider').classList.contains('hidden');

        window.documentOps.setDocument({
            pageInfos: [
                { page_index: 0, width_pt: 612, height_pt: 792 },
                { page_index: 1, width_pt: 612, height_pt: 792 }
            ],
            strokes: []
        });

        return {
            activePaneAfterClick,
            rightHlActive,
            rightBadgeAfterNext,
            leftZoomUnaffected,
            rightZoomIncreased,
            leftZoomStillUnaffected,
            card0IsLeft,
            card2IsRight,
            rightSheetAfterThumbClick,
            leftSheetAfterThumbClick,
            splitOff,
            dividerHidden
        };
    })()""")
    check("clicking stage right pane activates drawingPane and pane highlight",
          split_nav_zoom_ok["activePaneAfterClick"] == 'right' and split_nav_zoom_ok["rightHlActive"],
          f"res={split_nav_zoom_ok}")
    check("navigating right pane updates #rightPanePageNum badge to page 3",
          split_nav_zoom_ok["rightBadgeAfterNext"] == '3',
          f"res={split_nav_zoom_ok}")
    check("per-pane zoom in and fit buttons isolate zoom to target pane without altering other pane",
          split_nav_zoom_ok["leftZoomUnaffected"] and split_nav_zoom_ok["rightZoomIncreased"] and split_nav_zoom_ok["leftZoomStillUnaffected"],
          f"res={split_nav_zoom_ok}")
    check("split view highlights left and right page cards with distinct active-left and active-right indicators",
          split_nav_zoom_ok["card0IsLeft"] and split_nav_zoom_ok["card2IsRight"],
          f"res={split_nav_zoom_ok}")
    check("clicking a thumbnail card navigates the currently active pane in split view",
          split_nav_zoom_ok["rightSheetAfterThumbClick"] == 3 and split_nav_zoom_ok["leftSheetAfterThumbClick"] == 0,
          f"res={split_nav_zoom_ok}")

    # 5. Trackpad gesturestart / gesturechange updates zoom without throwing relY ReferenceError
    gesture_res = pg.evaluate("""(() => {
        const vp = window.getViewport();
        const initialZoom = vp.zoom;
        const gStart = new Event('gesturestart', { bubbles: true, cancelable: true });
        gStart.clientX = 300;
        gStart.clientY = 300;
        window.dispatchEvent(gStart);

        const gChange = new Event('gesturechange', { bubbles: true, cancelable: true });
        gChange.clientX = 300;
        gChange.clientY = 300;
        gChange.scale = 1.5;
        window.dispatchEvent(gChange);

        const zoomed = vp.zoom;

        const gEnd = new Event('gestureend', { bubbles: true, cancelable: true });
        window.dispatchEvent(gEnd);

        // Reset zoom back to initial
        vp.setZoom(initialZoom, [300, 300], 'left');

        return {
            initialZoom,
            zoomed,
            zoomIncreased: zoomed > initialZoom * 1.4,
            hasCancelFunc: typeof window.cancelPendingTouchStroke === 'function'
        };
    })()""")
    check("trackpad gesturestart/change zooms cleanly without relY ReferenceError",
          gesture_res["zoomIncreased"] and gesture_res["hasCancelFunc"],
          f"res={gesture_res}")

    # 6. Two-finger touch pinch zooms viewport and commits zero strokes to document
    touch_pinch_res = pg.evaluate("""(() => {
        const vp = window.getViewport();
        const stage = document.getElementById('stage');
        const wetCanvas = document.getElementById('wet');
        const initialStrokes = (window.state.strokes || []).length;
        const initialZoom = vp.zoom;

        // Finger 1 down on wetCanvas
        wetCanvas.dispatchEvent(new PointerEvent('pointerdown', {
            pointerId: 101, pointerType: 'touch', clientX: 200, clientY: 200, bubbles: true
        }));

        // Finger 2 down on wetCanvas (triggers pinch arbitration)
        wetCanvas.dispatchEvent(new PointerEvent('pointerdown', {
            pointerId: 102, pointerType: 'touch', clientX: 300, clientY: 200, bubbles: true
        }));

        const isPinchingDuring = vp.isPinching;

        // Move fingers apart
        window.dispatchEvent(new PointerEvent('pointermove', {
            pointerId: 101, pointerType: 'touch', clientX: 150, clientY: 200, bubbles: true
        }));
        window.dispatchEvent(new PointerEvent('pointermove', {
            pointerId: 102, pointerType: 'touch', clientX: 350, clientY: 200, bubbles: true
        }));

        const zoomAfterPinch = vp.zoom;

        // Release fingers
        window.dispatchEvent(new PointerEvent('pointerup', {
            pointerId: 101, pointerType: 'touch', clientX: 150, clientY: 200, bubbles: true
        }));
        window.dispatchEvent(new PointerEvent('pointerup', {
            pointerId: 102, pointerType: 'touch', clientX: 350, clientY: 200, bubbles: true
        }));

        const strokesAfter = (window.state.strokes || []).length;
        const finalPinching = vp.isPinching;

        // Reset zoom
        vp.setZoom(initialZoom, [200, 200], 'left');

        return {
            isPinchingDuring,
            zoomIncreased: zoomAfterPinch > initialZoom * 1.5,
            zeroStrokesCommitted: strokesAfter === initialStrokes,
            pinchCleanedUp: !finalPinching
        };
    })()""")
    check("two-finger touch pinch scales viewport and commits zero unwanted strokes",
          touch_pinch_res["isPinchingDuring"] and touch_pinch_res["zoomIncreased"] and
          touch_pinch_res["zeroStrokesCommitted"] and touch_pinch_res["pinchCleanedUp"],
          f"res={touch_pinch_res}")

    # -------------------------------------------------------------
    # T16: Regression & Edge Case Hardening (Waves 069-076)
    # -------------------------------------------------------------
    print("\n=== T16 Regression & Edge Case Hardening (Waves 069-076) ===", flush=True)

    # 1. Chisel stroke tool path delegation
    chisel_path_res = pg.evaluate("""(() => {
        const s = {
            id: 'test_chisel_1',
            tool: 'chisel',
            kind: 'chisel',
            base_width: 12,
            points: [{ x: 30, y: 30, p: 0.5 }, { x: 70, y: 70, p: 0.8 }, { x: 110, y: 80, p: 0.6 }]
        };
        const p2d = window.Ink && typeof window.Ink.getPath2D === 'function' ? window.Ink.getPath2D(s) : null;
        return {
            hasGetPath2D: !!(window.Ink && typeof window.Ink.getPath2D === 'function'),
            isPath2D: p2d instanceof Path2D
        };
    })()""")
    check("chisel stroke tool delegates correctly to getChiselPath2D returning Path2D instance",
          chisel_path_res["hasGetPath2D"] and chisel_path_res["isPath2D"],
          f"res={chisel_path_res}")

    # 2. Escape key dismisses confirmDeletePageModal
    modal_esc_res = pg.evaluate("""(async () => {
        const modal = document.getElementById('confirmDeletePageModal');
        const drawers = await import('./js/ui/drawers.js');
        if (!modal || typeof drawers.confirmDeletePageDialog !== 'function') {
            return { modalFound: false, hasFunc: !!(drawers && drawers.confirmDeletePageDialog) };
        }
        const dialogPromise = drawers.confirmDeletePageDialog(1);
        const isOpen = !modal.classList.contains('hidden');

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const resolvedResult = await dialogPromise;
        const isClosed = modal.classList.contains('hidden');

        return {
            modalFound: true,
            hasFunc: true,
            isOpen,
            resolvedResult,
            isClosed
        };
    })()""")
    check("Escape key dismisses confirmDeletePageModal and resolves dialog to false",
          modal_esc_res.get("modalFound") and modal_esc_res.get("isOpen") and
          modal_esc_res.get("resolvedResult") is False and modal_esc_res.get("isClosed"),
          f"res={modal_esc_res}")

    # 3. Page layout coordinate aliases and dimensions
    pl_coords_res = pg.evaluate("""(() => {
        const vp = window.getViewport();
        const pl = vp.pageLayouts && vp.pageLayouts[0];
        if (!pl) return { hasLayout: false };
        return {
            hasLayout: true,
            hasWidth: typeof pl.width === 'number' && !isNaN(pl.width) && pl.width > 0,
            hasHeight: typeof pl.height === 'number' && !isNaN(pl.height) && pl.height > 0,
            hasW: typeof pl.w === 'number' && !isNaN(pl.w) && pl.w > 0,
            hasH: typeof pl.h === 'number' && !isNaN(pl.h) && pl.h > 0,
            wEqualsWidth: pl.w === pl.width,
            hEqualsHeight: pl.h === pl.height
        };
    })()""")
    check("viewport pageLayouts provides consistent width/w and height/h dimensions for coordinate arithmetic",
          pl_coords_res.get("hasLayout") and pl_coords_res.get("hasWidth") and
          pl_coords_res.get("hasW") and pl_coords_res.get("wEqualsWidth") and
          pl_coords_res.get("hEqualsHeight"),
          f"res={pl_coords_res}")

    # -------------------------------------------------------------
    # T17: Annotation Review & Markdown Summary
    # -------------------------------------------------------------
    print("\n=== T17 Annotation Review & Markdown Summary ===", flush=True)

    # Earlier isolation tests reduce the document to a single page; restore a
    # second page so cross-page review and presentation paging are testable.
    pg.evaluate("""(async () => {
        const doc = await import('./js/core/document.js');
        if ((window.state.pageInfos || []).length < 2) {
            doc.insertPageAtIndex(1, { page_index: 1, width_pt: 595, height_pt: 842 }, { recordHistory: false });
            if (window.getViewport()) window.getViewport().updateDocumentLayout(window.state.pageInfos);
        }
    })()""")
    pg.wait_for_timeout(150)

    # Seed one deterministic text note and one extra ink stroke.
    pg.evaluate("""(async () => {
        const doc = await import('./js/core/document.js');
        doc.addObjectsBatch({
            strokes: [{
                id: 'ink_t17_1', sheet: 0, kind: 'pen', rgb: [0.18, 0.25, 0.55], base_width: 2.2,
                points: [{x: 120, y: 520, p: 0.7}, {x: 210, y: 545, p: 0.7}, {x: 300, y: 530, p: 0.7}],
                deleted: false
            }],
            textObjects: [
                {id: 'note_t17_1', sheet: 0, x: 120, y: 600, text: 'T17 unique review note about eigenvalues', fontSize: 16, color: '#141724', bold: false, italic: false, width: 260, height: 30},
                {id: 'note_t17_2', sheet: 1, x: 140, y: 260, text: 'Second page reminder for T17', fontSize: 16, color: '#1d4ed8', bold: false, italic: false, width: 240, height: 30}
            ]
        });
    })()""")
    pg.wait_for_timeout(250)

    total_annotations = pg.evaluate("window.annotationsPanel.annotationCount()")
    pg.evaluate("window.drawers.openDrawer('annotations')")
    pg.wait_for_timeout(300)
    drawer_cards = pg.locator("#annotationList .annotation-card").count()
    badge_count = pg.locator("#badgeAnnotations").count()
    aria_label = pg.get_attribute("#btnRailAnnotations", "aria-label") or ""
    check("annotation review lists every annotation and reflects the count in its aria-label (no badge pill)",
          drawer_cards == total_annotations and badge_count == 0 and f"({total_annotations} annotation" in aria_label,
          f"cards={drawer_cards} total={total_annotations} badge_count={badge_count} aria={aria_label!r}")

    pg.locator('#annotationFilterChips .annotation-filter-chip[data-filter="note"]').click()
    pg.wait_for_timeout(150)
    note_categories = pg.eval_on_selector_all("#annotationList .annotation-card", "els => [...new Set(els.map(e => e.dataset.category))]")
    note_cards = pg.locator("#annotationList .annotation-card").count()
    check("annotation type filter isolates text notes", note_categories == ["note"] and note_cards >= 2, f"cats={note_categories} n={note_cards}")

    pg.locator('#annotationFilterChips .annotation-filter-chip[data-filter="all"]').click()
    pg.fill("#annotationSearchInput", "eigenvalues")
    pg.wait_for_timeout(220)
    search_cards = pg.locator("#annotationList .annotation-card").count()
    search_text = pg.inner_text("#annotationList")
    check("annotation search matches note content", search_cards == 1 and "eigenvalues" in search_text, f"n={search_cards}")
    pg.fill("#annotationSearchInput", "")
    pg.wait_for_timeout(180)

    # Jump-to selects the underlying object and navigates to its page.
    pg.locator('.annotation-card[data-annotation-id="note_t17_2"]').click()
    pg.wait_for_timeout(250)
    focus_res = pg.evaluate("({ sel: window.state.selectedTextObjects.map(t => t.id), page: window.state.leftSheet, tool: window.state.activeTool })")
    check("clicking a review item jumps to the page and selects the object",
          focus_res["sel"] == ["note_t17_2"] and focus_res["page"] == 1 and focus_res["tool"] == "lasso",
          f"res={focus_res}")

    # Edit button opens the inline text editor for a review note.
    pg.eval_on_selector('.annotation-card[data-annotation-id="note_t17_1"] .annotation-edit', "el => el.click()")
    pg.wait_for_timeout(250)
    edit_res = pg.evaluate("""(() => ({
        visible: !document.getElementById('inlineTextEditor').classList.contains('hidden'),
        value: document.getElementById('inlineTextarea').value
    }))()""")
    pg.evaluate("import('./js/tools/text.js').then(t => t.cancelEditing())")
    pg.wait_for_timeout(100)
    check("review notes expose an inline editor with the original text",
          edit_res["visible"] and "eigenvalues" in edit_res["value"], f"res={edit_res}")

    # Markdown summary copy path.
    pg.locator("#btnAnnotationSummary").click()
    pg.wait_for_timeout(250)
    summary = pg.evaluate("navigator.clipboard.readText()")
    check("copy summary exports a page-grouped Markdown digest",
          summary.startswith("# Annotations") and "## Page 1" in summary and "eigenvalues" in summary,
          f"len={len(summary)}")

    # Delete from the review list, then undo restores it.
    count_before_delete = pg.evaluate("window.annotationsPanel.annotationCount()")
    pg.eval_on_selector('.annotation-card[data-annotation-id="note_t17_2"] .annotation-delete', "el => el.click()")
    pg.wait_for_timeout(250)
    count_after_delete = pg.evaluate("window.annotationsPanel.annotationCount()")
    pg.evaluate("window.commands.execute('edit.undo')")
    pg.wait_for_timeout(250)
    count_after_undo = pg.evaluate("window.annotationsPanel.annotationCount()")
    check("deleting a review item is undoable",
          count_after_delete == count_before_delete - 1 and count_after_undo == count_before_delete,
          f"before={count_before_delete} after={count_after_delete} undo={count_after_undo}")
    pg.evaluate("window.drawers.closeDrawer()")
    pg.wait_for_timeout(150)

    # -------------------------------------------------------------
    # T18: Signature & Stamp Studio
    # -------------------------------------------------------------
    print("\n=== T18 Signature & Stamp Studio ===", flush=True)
    pg.locator("#btnDockSignature").click()
    pg.wait_for_timeout(250)
    pad_box = pg.locator("#signaturePad").bounding_box()
    pg.mouse.move(pad_box["x"] + 70, pad_box["y"] + 140)
    pg.mouse.down()
    for i in range(26):
        pg.mouse.move(pad_box["x"] + 70 + i * 13, pad_box["y"] + 140 - 30 * math.sin(i / 3.2))
    pg.mouse.up()
    pg.wait_for_timeout(150)
    placeholder_hidden = pg.evaluate("document.getElementById('sigPadPlaceholder').classList.contains('hidden')")
    pg.locator("#btnSigInsert").click()
    pg.wait_for_timeout(650)
    sig_res = pg.evaluate("""(() => {
        const imgs = window.state.images || [];
        const sig = imgs[imgs.length - 1] || null;
        return {
            found: !!sig && String(sig.id).startsWith('signature_'),
            kind: sig ? sig.kind : null,
            selected: (window.state.selectedImages || []).length === 1,
            modalClosed: document.getElementById('signatureModal').classList.contains('hidden'),
            saved: window.signatureStudio.getSavedSignatureCount()
        };
    })()""")
    check("drawn signature inserts as a real PDF image, selects it, and is saved locally",
          placeholder_hidden and sig_res["found"] and sig_res["kind"] == "signature" and
          sig_res["selected"] and sig_res["modalClosed"] and sig_res["saved"] >= 1,
          f"res={sig_res}")

    pg.locator("#btnDockSignature").click()
    pg.wait_for_timeout(200)
    pg.locator('.sig-tab[data-sig-tab="stamp"]').click()
    pg.wait_for_timeout(200)
    stamp_cards = pg.locator(".sig-stamp-card").count()
    pg.locator(".sig-stamp-card").first.click()
    pg.locator("#btnSigInsert").click()
    pg.wait_for_timeout(500)
    stamp_res = pg.evaluate("""(() => {
        const imgs = window.state.images || [];
        const stamp = imgs[imgs.length - 1] || null;
        const anno = window.annotationsPanel.collectAnnotations().filter(a => a.category === 'image');
        return {
            found: !!stamp && String(stamp.id).startsWith('stamp_'),
            label: stamp ? stamp.label : null,
            kind: stamp ? stamp.kind : null,
            imageAnnotations: anno.length
        };
    })()""")
    check("stamp presets insert as labelled PDF images and appear in the review list",
          stamp_cards == 8 and stamp_res["found"] and stamp_res["kind"] == "stamp" and
          stamp_res["label"] == "APPROVED" and stamp_res["imageAnnotations"] >= 2,
          f"cards={stamp_cards} res={stamp_res}")

    # -------------------------------------------------------------
    # T19: Presentation Mode
    # -------------------------------------------------------------
    print("\n=== T19 Presentation Mode ===", flush=True)
    pg.evaluate("window.navigation.goToPage(0, 'left', window.getViewport(), false)")
    pg.wait_for_timeout(120)
    pg.keyboard.press("F5")
    pg.wait_for_timeout(650)
    present_on = pg.evaluate("""(() => ({
        flag: window.state.presentationMode,
        bodyClass: document.body.classList.contains('presentation-mode'),
        hud: !document.getElementById('presentationHud').classList.contains('hidden'),
        headerHidden: document.getElementById('topHeader').offsetParent === null,
        railHidden: document.getElementById('navRail').offsetParent === null,
        label: document.getElementById('presentPageLabel').textContent
    }))()""")
    check("presentation mode hides chrome, fits the page and shows the stage HUD",
          present_on["flag"] and present_on["bodyClass"] and present_on["hud"] and
          present_on["headerHidden"] and present_on["railHidden"], f"res={present_on}")

    pg.keyboard.press("ArrowRight")
    pg.wait_for_timeout(500)
    after_next = pg.evaluate("({ page: window.state.leftSheet, label: document.getElementById('presentPageLabel').textContent })")
    check("presentation arrow keys page the document and keep the HUD honest",
          after_next["page"] == 1 and after_next["label"].startswith("2 /"), f"res={after_next}")

    pg.keyboard.press("b")
    pg.wait_for_timeout(200)
    blank_on = pg.evaluate("document.body.classList.contains('presentation-blank') && !document.getElementById('presentationBlank').classList.contains('hidden')")
    pg.keyboard.press("b")
    pg.wait_for_timeout(150)
    blank_off = pg.evaluate("!document.body.classList.contains('presentation-blank')")
    check("presentation blank-screen cut toggles both ways", blank_on and blank_off, f"on={blank_on} off={blank_off}")

    pg.keyboard.press("Escape")
    pg.wait_for_timeout(450)
    present_off = pg.evaluate("""(() => ({
        flag: window.state.presentationMode,
        bodyClass: document.body.classList.contains('presentation-mode'),
        hudHidden: document.getElementById('presentationHud').classList.contains('hidden'),
        tool: window.state.activeTool
    }))()""")
    check("Escape exits presentation and restores the working stage",
          not present_off["flag"] and not present_off["bodyClass"] and present_off["hudHidden"] and
          present_off["tool"] in ("pen", "lasso", "highlighter", "eraser", "text", "laser", "rect", "ellipse", "line"),
          f"res={present_off}")

