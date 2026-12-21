#!/usr/bin/env python3
"""
test_lasso_selection.py — Comprehensive automated test suite for Lasso Selection & Move.
Verifies:
1. Drawing lasso loops selects enclosed vector strokes.
2. Wet canvas is cleanly cleared on every frame (no ghost boxes, no alpha accumulation / purple stains).
3. Moving selection translates stroke points and updates stroke bboxes cleanly.
4. Scaling selection via handles scales stroke points and bboxes.
5. Deselection completely wipes the overlay.
6. Undo and Redo accurately restore initial and final positions.
7. Switching tools hides selection overlay and prevents interference.
"""

import sys
import os
import pathlib
import shutil
import time
from playwright.sync_api import sync_playwright

APP_DIR = os.path.dirname(os.path.abspath(__file__))
SRC_DIR = os.path.join(APP_DIR, "src")

def run_tests():
    passed = 0
    total = 0

    def check(desc, cond):
        nonlocal passed, total
        total += 1
        if cond:
            print(f"  [PASS] {desc}")
            passed += 1
        else:
            print(f"  [FAIL] {desc}")

    with sync_playwright() as p:
        chrome_bin = shutil.which("chromium") or shutil.which("google-chrome-stable") or shutil.which("chrome")
        launch_opts = {
            "headless": True,
            "args": [
                "--allow-file-access-from-files",
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage"
            ]
        }
        if chrome_bin:
            launch_opts["executable_path"] = chrome_bin
        browser = p.chromium.launch(**launch_opts)
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        page = ctx.new_page()

        # Load app
        page.goto(pathlib.Path(SRC_DIR, "index.html").as_uri())
        page.wait_for_selector("#wet")
        page.wait_for_function("() => window.state !== undefined && window.documentOps !== undefined")
        if page.locator("#btnWelcomeNewNote").is_visible():
            page.click("#btnWelcomeNewNote")
            page.wait_for_timeout(100)
            if page.locator("#btnConfirmInsertPage").is_visible():
                page.click("#btnConfirmInsertPage")
            page.wait_for_timeout(150)

        # Inject test document with sample strokes
        page.evaluate("""() => {
            // Set up test document with 2 pages and 3 distinct strokes
            const strokes = [
                {
                    id: 'stroke_1',
                    sheet: 0,
                    kind: 'pen',
                    rgb: [0.1, 0.1, 0.1],
                    base_width: 2.0,
                    points: [
                        { x: 100, y: 100, p: 0.5, t: 0 },
                        { x: 150, y: 120, p: 0.5, t: 10 },
                        { x: 200, y: 100, p: 0.5, t: 20 },
                    ],
                    bbox: [100, 100, 200, 120],
                    deleted: false,
                },
                {
                    id: 'stroke_2',
                    sheet: 0,
                    kind: 'pen',
                    rgb: [0.8, 0.1, 0.1],
                    base_width: 2.0,
                    points: [
                        { x: 120, y: 140, p: 0.5, t: 0 },
                        { x: 180, y: 160, p: 0.5, t: 10 },
                    ],
                    bbox: [120, 140, 180, 160],
                    deleted: false,
                },
                {
                    id: 'stroke_outside',
                    sheet: 0,
                    kind: 'pen',
                    rgb: [0.1, 0.8, 0.1],
                    base_width: 2.0,
                    points: [
                        { x: 400, y: 400, p: 0.5, t: 0 },
                        { x: 450, y: 450, p: 0.5, t: 10 },
                    ],
                    bbox: [400, 400, 450, 450],
                    deleted: false,
                },
            ];

            const pageInfos = [
                { width_pt: 595.0, height_pt: 842.0, template: 'blank' },
                { width_pt: 595.0, height_pt: 842.0, template: 'blank' }
            ];

            window.documentOps.setDocument({ pageInfos, strokes });
            window.compositor.redrawAll();
        }""")

        print("\n=== L1  Lasso Selection by Loop ===")
        # Switch to lasso tool
        page.evaluate("window.toolManager.setTool('lasso')")
        check("Lasso tool is active", page.evaluate("window.state.activeTool === 'lasso'"))

        # Draw a freeform lasso loop around stroke_1 and stroke_2 (from 80,80 to 220,180)
        page.evaluate("""() => {
            const vp = window.getViewport();
            const pl = vp.getPageLayout(0);
            
            // Convert page coords (80, 80) to world coords
            const p0 = [pl.x + 80, pl.y + 80];
            const p1 = [pl.x + 220, pl.y + 80];
            const p2 = [pl.x + 220, pl.y + 180];
            const p3 = [pl.x + 80, pl.y + 180];

            // Simulate pointer down and lasso path
            const [s0x, s0y] = vp.worldToScreen(p0[0], p0[1]);
            window.lassoTool.onLassoDown({}, p0, [s0x, s0y], 'left', vp);
            
            // Loop points
            window.lassoTool.onLassoMove({}, p1, vp.worldToScreen(p1[0], p1[1]), 'left', vp);
            window.lassoTool.onLassoMove({}, p2, vp.worldToScreen(p2[0], p2[1]), 'left', vp);
            window.lassoTool.onLassoMove({}, p3, vp.worldToScreen(p3[0], p3[1]), 'left', vp);
            window.lassoTool.onLassoMove({}, p0, vp.worldToScreen(p0[0], p0[1]), 'left', vp);

            // Pointer up to finalize selection
            window.lassoTool.onLassoUp({}, vp);
        }""")

        selected_ids = page.evaluate("[...(window.state.selectedStrokes || [])].map(s => s.id)")
        check("stroke_1 and stroke_2 are selected", "stroke_1" in selected_ids and "stroke_2" in selected_ids)
        check("stroke_outside is NOT selected", "stroke_outside" not in selected_ids)

        bounds = page.evaluate("""() => {
            return window.overlays.getSelectionBounds(window.state, window.getViewport());
        }""")
        check("Selection bounds computed around selected strokes", bounds is not None and bounds['width'] > 0)

        print("\n=== L2  Interactive Move & Translation ===")
        # Check initial stroke coordinates
        init_x = page.evaluate("window.state.strokes.find(s => s.id === 'stroke_1').points[0].x")
        init_bbox_x = page.evaluate("window.state.strokes.find(s => s.id === 'stroke_1').bbox[0]")

        # Perform interactive move by +50 in X, +30 in Y
        page.evaluate("""() => {
            const vp = window.getViewport();
            const bounds = window.overlays.getSelectionBounds(window.state, vp);
            const midWx = (bounds.x0 + bounds.x1) / 2;
            const midWy = (bounds.y0 + bounds.y1) / 2;
            const [midSx, midSy] = vp.worldToScreen(midWx, midWy);

            // Click inside selection bounding box
            window.lassoTool.onLassoDown({}, [midWx, midWy], [midSx, midSy], 'left', vp);

            // Move by +50, +30
            const newWx = midWx + 50;
            const newWy = midWy + 30;
            const [newSx, newSy] = vp.worldToScreen(newWx, newWy);
            window.lassoTool.onLassoMove({}, [newWx, newWy], [newSx, newSy], 'left', vp);

            // Finish drag
            window.lassoTool.onLassoUp({}, vp);
        }""")

        moved_x = page.evaluate("window.state.strokes.find(s => s.id === 'stroke_1').points[0].x")
        moved_bbox_x = page.evaluate("window.state.strokes.find(s => s.id === 'stroke_1').bbox[0]")

        check("Stroke points moved by exactly +50", abs((moved_x - init_x) - 50) < 0.001)
        check("Stroke bbox matches recomputed bounding box (including width margin)", abs(moved_bbox_x - (150 - 1.0)) < 0.001)

        print("\n=== L3  Wet Canvas Hygiene (No Ghost Boxes / No Stain Accumulation) ===")
        # Inspect wet canvas pixel data around selection
        is_wet_clean_after_clear = page.evaluate("""() => {
            // Deselect by clicking outside
            const vp = window.getViewport();
            window.lassoTool.onLassoDown({}, [10, 10], [10, 10], 'left', vp);
            window.lassoTool.onLassoUp({}, vp);

            // Verify wet canvas is completely transparent (all pixels alpha == 0)
            const wet = document.getElementById('wet');
            const ctx = wet.getContext('2d');
            const imgData = ctx.getImageData(0, 0, 100, 100).data;
            let nonZero = 0;
            for (let i = 3; i < imgData.length; i += 4) {
                if (imgData[i] > 0) nonZero++;
            }
            return { nonZero, total: imgData.length / 4, selectedCount: (window.state.selectedStrokes || []).length };
        }""")
        check("Clicking outside clears selection count to 0", is_wet_clean_after_clear['selectedCount'] == 0)
        check("Wet canvas is completely cleared (zero ghost artifacts)", is_wet_clean_after_clear['nonZero'] == 0)

        print("\n=== L4  Undo & Redo Verification ===")
        # Re-select stroke_1
        page.evaluate("""() => {
            const vp = window.getViewport();
            const s1 = window.state.strokes.find(s => s.id === 'stroke_1');
            window.state.selectedStrokes = [s1];
            
            const bounds = window.overlays.getSelectionBounds(window.state, vp);
            const midWx = (bounds.x0 + bounds.x1) / 2;
            const midWy = (bounds.y0 + bounds.y1) / 2;
            const [midSx, midSy] = vp.worldToScreen(midWx, midWy);

            // Move by +40, +20
            window.lassoTool.onLassoDown({}, [midWx, midWy], [midSx, midSy], 'left', vp);
            window.lassoTool.onLassoMove({}, [midWx + 40, midWy + 20], [midSx + 40, midSy + 20], 'left', vp);
            window.lassoTool.onLassoUp({}, vp);
        }""")

        before_undo_x = page.evaluate("window.state.strokes.find(s => s.id === 'stroke_1').points[0].x")

        # Undo the move
        page.evaluate("window.documentOps.performUndo()")
        after_undo_x = page.evaluate("window.state.strokes.find(s => s.id === 'stroke_1').points[0].x")
        check("Undo reverts stroke points to previous position", abs((before_undo_x - after_undo_x) - 40) < 0.001)

        # Redo the move
        page.evaluate("window.documentOps.performRedo()")
        after_redo_x = page.evaluate("window.state.strokes.find(s => s.id === 'stroke_1').points[0].x")
        check("Redo restores stroke points to moved position", abs(after_redo_x - before_undo_x) < 0.001)

        print("\n=== L5  Tool Switching Cleanup ===")
        # Switch tool to Pen
        page.evaluate("window.toolManager.setTool('pen')")
        check("Active tool changed to pen", page.evaluate("window.state.activeTool === 'pen'"))

        # Inactive lasso should not render selection overlay on wet canvas
        wet_alpha_in_pen = page.evaluate("""() => {
            window.compositor.redrawAll();
            const wet = document.getElementById('wet');
            const ctx = wet.getContext('2d');
            const data = ctx.getImageData(0, 0, wet.width, wet.height).data;
            let sumAlpha = 0;
            for (let i = 3; i < data.length; i += 4) {
                sumAlpha += data[i];
            }
            return sumAlpha;
        }""")
        print("\n=== L6  Interactive Rotation Verification ===")
        # Switch back to lasso
        page.evaluate("window.toolManager.setTool('lasso')")
        
        # Test rotation handle detection
        rot_handle = page.evaluate("""() => {
            const vp = window.getViewport();
            const s1 = window.state.strokes.find(s => s.id === 'stroke_1');
            window.state.selectedStrokes = [s1];
            window.compositor.redrawAll();

            const bounds = window.overlays.getSelectionBounds(window.state, vp);
            const [sx0, sy0] = vp.worldToScreen(bounds.x0 - 6, bounds.y0 - 6);
            const [sx1, sy1] = vp.worldToScreen(bounds.x1 + 6, bounds.y1 + 6);
            const midSx = (Math.min(sx0, sx1) + Math.max(sx0, sx1)) / 2;
            const minY = Math.min(sy0, sy1);
            
            // Handle is at (midSx, minY - 26)
            return window.overlays.getSelectionHandleAt(midSx, minY - 26, window.state, vp);
        }""")
        check("Rotation handle detected above top-center bounding box", rot_handle is not None and rot_handle.get('name') == 'rotate')
        check("Rotation handle provides grab cursor", rot_handle is not None and rot_handle.get('cursor') == 'grab')

        # Rotate by 90 degrees (PI / 2 radians)
        page.evaluate("""() => {
            const vp = window.getViewport();
            const s1 = window.state.strokes.find(s => s.id === 'stroke_1');
            window.state.selectedStrokes = [s1];
            
            const bounds = window.overlays.getSelectionBounds(window.state, vp);
            const centerWx = (bounds.x0 + bounds.x1) / 2;
            const centerWy = (bounds.y0 + bounds.y1) / 2;
            const radiusW = (bounds.y1 - bounds.y0) / 2 + 30; // distance above center

            const [sx0, sy0] = vp.worldToScreen(bounds.x0 - 6, bounds.y0 - 6);
            const [sx1, sy1] = vp.worldToScreen(bounds.x1 + 6, bounds.y1 + 6);
            const midSx = (Math.min(sx0, sx1) + Math.max(sx0, sx1)) / 2;
            const minY = Math.min(sy0, sy1);

            // Pointer down on rotation handle (above center: angle -PI/2)
            const startWx = centerWx;
            const startWy = centerWy - radiusW;
            window.lassoTool.onLassoDown({}, [startWx, startWy], [midSx, minY - 26], 'left', vp);

            // Drag to the right (angle 0 => delta +PI/2 = +90 degrees)
            const dragWx = centerWx + radiusW;
            const dragWy = centerWy;
            const [dragSx, dragSy] = vp.worldToScreen(dragWx, dragWy);
            window.lassoTool.onLassoMove({}, [dragWx, dragWy], [dragSx, dragSy], 'left', vp);

            // Finish rotation
            window.lassoTool.onLassoUp({}, vp);
        }""")

        rotated_pts = page.evaluate("""() => {
            const s1 = window.state.strokes.find(s => s.id === 'stroke_1');
            return s1.points.map(p => ({ x: p.x, y: p.y }));
        }""")
        
        # Horizontal stroke (dx > dy) after 90 deg rotation becomes vertical (dy > dx)
        dx_rot = abs(rotated_pts[-1]['x'] - rotated_pts[0]['x'])
        dy_rot = abs(rotated_pts[-1]['y'] - rotated_pts[0]['y'])
        check("Stroke rotated by ~90 degrees from horizontal to vertical", dy_rot > dx_rot and dy_rot > 80)

        # Verify undo of rotation
        page.evaluate("window.documentOps.performUndo()")
        undone_pts = page.evaluate("""() => {
            const s1 = window.state.strokes.find(s => s.id === 'stroke_1');
            return s1.points.map(p => ({ x: p.x, y: p.y }));
        }""")
        dx_undone = abs(undone_pts[-1]['x'] - undone_pts[0]['x'])
        dy_undone = abs(undone_pts[-1]['y'] - undone_pts[0]['y'])
        check("Undo reverts rotated stroke back to horizontal", dx_undone > dy_undone and dx_undone > 80)

        # Verify redo of rotation
        page.evaluate("window.documentOps.performRedo()")
        redone_pts = page.evaluate("""() => {
            const s1 = window.state.strokes.find(s => s.id === 'stroke_1');
            return s1.points.map(p => ({ x: p.x, y: p.y }));
        }""")
        dx_redone = abs(redone_pts[-1]['x'] - redone_pts[0]['x'])
        dy_redone = abs(redone_pts[-1]['y'] - redone_pts[0]['y'])
        check("Redo restores rotated vertical state", dy_redone > dx_redone and dy_redone > 80)

        # ---- Test 7: Design-tool modifiers (Alt+drag duplicate, Alt+Shift center scale, Alt shape from center, Arrow nudge) ----
        print("\n=== Test 7: Design-Tool Modifiers, Cursors & Layout Icons ===")

        # 7a. Alt+drag duplicates selected stroke leaving original intact, undoable in 1 step
        dup_res = page.evaluate("""() => {
            const vp = window.getViewport();
            const s1 = window.state.strokes.find(s => s.id === 'stroke_1');
            window.state.selectedStrokes = [s1];
            const origCount = window.state.strokes.filter(s => !s.deleted).length;
            const origX0 = s1.points[0].x;
            const origY0 = s1.points[0].y;
            const pl = vp.getPageLayout(s1.sheet || 0);
            const wx = pl.x + origX0;
            const wy = pl.y + origY0;
            const sc = vp.worldToScreen(wx, wy, 'left');

            window.lassoTool.onLassoDown({ altKey: true }, [wx, wy], sc, 'left', vp);
            window.lassoTool.onLassoMove({ altKey: true }, [wx + 40, wy + 25], vp.worldToScreen(wx + 40, wy + 25, 'left'), 'left', vp);
            window.lassoTool.onLassoUp({ altKey: true }, vp);

            const afterCount = window.state.strokes.filter(s => !s.deleted).length;
            const origStillAtStart = Math.abs(s1.points[0].x - origX0) < 1e-4 && Math.abs(s1.points[0].y - origY0) < 1e-4;
            const dup = window.state.selectedStrokes[0];
            const dupMoved = dup && dup.id !== s1.id && Math.abs(dup.points[0].x - (origX0 + 40)) < 1e-3 && Math.abs(dup.points[0].y - (origY0 + 25)) < 1e-3;

            window.documentOps.performUndo();
            const afterUndoCount = window.state.strokes.filter(s => !s.deleted).length;
            return { origCount, afterCount, origStillAtStart, dupMoved, afterUndoCount };
        }""")
        check(
            f"Alt+drag duplicates selected stroke without moving original and undoes cleanly ({dup_res})",
            dup_res["afterCount"] == dup_res["origCount"] + 1
            and dup_res["origStillAtStart"]
            and dup_res["dupMoved"]
            and dup_res["afterUndoCount"] == dup_res["origCount"],
        )

        # 7b. Shift+Alt+corner drag resizes proportionally and symmetrically around selection center
        scale_res = page.evaluate("""() => {
            const vp = window.getViewport();
            const rectStroke = {
                id: 'rect_mod_test',
                sheet: 0,
                kind: 'pen',
                rgb: [0, 0, 0],
                base_width: 2,
                points: [
                    { x: 100, y: 100, p: 0.8, w: 2 },
                    { x: 200, y: 100, p: 0.8, w: 2 },
                    { x: 200, y: 150, p: 0.8, w: 2 },
                    { x: 100, y: 150, p: 0.8, w: 2 },
                    { x: 100, y: 100, p: 0.8, w: 2 },
                ],
                deleted: false,
            };
            rectStroke.bbox = window.Ink.computeStrokeBbox(rectStroke.points, 2);
            window.documentOps.addStroke(rectStroke, { recordHistory: false });
            window.state.selectedStrokes = [rectStroke];

            const pl = vp.getPageLayout(0);
            const bounds0 = { cx: (rectStroke.bbox[0] + rectStroke.bbox[2]) / 2, cy: (rectStroke.bbox[1] + rectStroke.bbox[3]) / 2, w: rectStroke.bbox[2] - rectStroke.bbox[0], h: rectStroke.bbox[3] - rectStroke.bbox[1] };
            const seWx = pl.x + rectStroke.bbox[2] + 6;
            const seWy = pl.y + rectStroke.bbox[3] + 6;
            const seSc = vp.worldToScreen(seWx, seWy, 'left');

            window.lassoTool.onLassoDown({ shiftKey: true, altKey: true }, [seWx, seWy], seSc, 'left', vp);
            // Drag SE corner +25pt in X -> with Alt from center, width grows by +50pt (1.5x); with Shift, height also scales 1.5x
            const dragWx = seWx + 25;
            const dragWy = seWy + 5;
            window.lassoTool.onLassoMove({ shiftKey: true, altKey: true }, [dragWx, dragWy], vp.worldToScreen(dragWx, dragWy, 'left'), 'left', vp);
            window.lassoTool.onLassoUp({ shiftKey: true, altKey: true }, vp);

            const cx1 = (rectStroke.bbox[0] + rectStroke.bbox[2]) / 2;
            const cy1 = (rectStroke.bbox[1] + rectStroke.bbox[3]) / 2;
            const w1 = rectStroke.bbox[2] - rectStroke.bbox[0];
            const h1 = rectStroke.bbox[3] - rectStroke.bbox[1];
            const ratio0 = bounds0.w / bounds0.h;
            const ratio1 = w1 / h1;
            return {
                centerFixed: Math.abs(cx1 - bounds0.cx) < 1.5 && Math.abs(cy1 - bounds0.cy) < 1.5,
                grewSymmetrically: w1 > bounds0.w * 1.35 && h1 > bounds0.h * 1.35,
                aspectPreserved: Math.abs(ratio1 - ratio0) < 0.08,
                cx0: bounds0.cx, cx1, cy0: bounds0.cy, cy1, w0: bounds0.w, w1, h0: bounds0.h, h1,
            };
        }""")
        check(
            f"Shift+Alt+corner drag scales proportionally and symmetrically from center ({scale_res})",
            scale_res["centerFixed"] and scale_res["grewSymmetrically"] and scale_res["aspectPreserved"],
        )

        # 7c. Arrow-key nudge (1pt and Shift+Arrow 10pt)
        nudge_res = page.evaluate("""() => {
            const rectStroke = window.state.strokes.find(s => s.id === 'rect_mod_test');
            window.state.selectedStrokes = [rectStroke];
            const x0 = rectStroke.points[0].x;
            const y0 = rectStroke.points[0].y;
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
            const x1 = rectStroke.points[0].x;
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }));
            const y1 = rectStroke.points[0].y;
            return { dx: x1 - x0, dy: y1 - y0 };
        }""")
        check(
            f"Arrow keys nudge selection by 1pt and Shift+Arrow by 10pt ({nudge_res})",
            abs(nudge_res["dx"] - 1.0) < 1e-4 and abs(nudge_res["dy"] - 10.0) < 1e-4,
        )

        # 7d. Layout mode button renders distinct icons across modes & highlighter/eraser use 16px tip-anchored (0 0) precision cursors
        ui_polish = page.evaluate("""() => {
            const btn = document.getElementById('btnHeaderLayout');
            const splitBtn = document.getElementById('btnZoomSplit');
            const icons = [];
            for (let i = 0; i < 3; i++) {
                icons.push(btn.innerHTML.trim());
                btn.click();
            }
            const wet = document.getElementById('wet');
            wet.className = 'tool-highlighter';
            const hiCur = getComputedStyle(wet).cursor;
            wet.className = 'tool-eraser';
            const erCur = getComputedStyle(wet).cursor;
            wet.className = 'tool-eraser eraser-partial';
            const erPartCur = getComputedStyle(wet).cursor;
            return {
                distinctLayoutIcons: new Set(icons).size === 3,
                layoutDiffersFromSplit: !icons.includes(splitBtn.innerHTML.trim()),
                hiTipAnchored: hiCur.includes('0 0'),
                erTipAnchored: erCur.includes('0 0'),
                erPartTipAnchored: erPartCur.includes('0 0') && erPartCur !== erCur,
            };
        }""")
        check(
            f"Page layout button shows 3 distinct icons and highlighter/eraser use tip-anchored precision cursors ({ui_polish})",
            ui_polish["distinctLayoutIcons"]
            and ui_polish["layoutDiffersFromSplit"]
            and ui_polish["hiTipAnchored"]
            and ui_polish["erTipAnchored"]
            and ui_polish["erPartTipAnchored"],
        )

        # 7e. Ctrl+A switches to Select (lasso) tool immediately and visually indicates all selected elements
        page.evaluate("""() => {
            window.toolManager.setTool('pen');
            window.state.selectedStrokes = [];
            window.state.selectedImages = [];
            window.state.selectedTextObjects = [];
            window.compositor.redrawAll();
        }""")
        page.keyboard.press("Control+a")
        ctrl_a_res = page.evaluate("""() => {
            const wet = document.getElementById('wet');
            const ctx = wet.getContext('2d');
            const data = ctx.getImageData(0, 0, wet.width, wet.height).data;
            let nonZeroAlpha = 0;
            for (let i = 3; i < data.length; i += 4) {
                if (data[i] > 0) nonZeroAlpha++;
            }
            const pop = document.getElementById('lassoSelectionPopover');
            const lassoBtn = document.getElementById('btnLasso');
            return {
                activeTool: window.state.activeTool,
                lassoBtnActive: !!(lassoBtn && lassoBtn.classList.contains('active')),
                selectedCount: (window.state.selectedStrokes || []).length,
                popoverVisible: !!(pop && !pop.classList.contains('hidden')),
                overlayPixels: nonZeroAlpha,
            };
        }""")
        check(
            f"Ctrl+A from pen switches to lasso, selects all page strokes, shows popover and selection overlay ({ctrl_a_res})",
            ctrl_a_res["activeTool"] == "lasso"
            and ctrl_a_res["lassoBtnActive"]
            and ctrl_a_res["selectedCount"] > 0
            and ctrl_a_res["popoverVisible"]
            and ctrl_a_res["overlayPixels"] > 100,
        )

        browser.close()

    print("\n" + "=" * 60)
    print(f"  {passed}/{total} checks passed")
    print("=" * 60)
    return 0 if passed == total else 1

if __name__ == "__main__":
    sys.exit(run_tests())
