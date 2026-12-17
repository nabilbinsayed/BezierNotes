"""Context menu, radial menu, command palette, touch/a11y, drawers, synthetic pen, and zoom (T5-T11)."""

from __future__ import annotations

import math

from .harness import SmokeHarness

NAME = 'menus_drawers_ink'


def run(h: SmokeHarness) -> None:
    """Execute the menus_drawers_ink smoke suite."""
    pg = h.pg
    ctx = h.ctx
    check = h.check
    errors = h.errors

    # -------------------------------------------------------------
    # T5: Canvas Context Menu & Tool Triggering
    # -------------------------------------------------------------
    print("\n=== T5  Canvas Context Menu & Tool Triggering ===", flush=True)
    pg.locator("#wet").click(button="right", position={"x": 250, "y": 250})
    pg.wait_for_timeout(100)
    ctx_visible = pg.evaluate("!document.getElementById('canvasContextMenu').classList.contains('hidden')")
    ctx_items_ok = pg.evaluate("""
    !!(document.getElementById('ctxMenuCopy') &&
       document.getElementById('ctxMenuCopySvg') &&
       document.getElementById('ctxMenuCut') &&
       document.getElementById('ctxMenuPaste') &&
       document.getElementById('ctxMenuDuplicate') &&
       document.getElementById('ctxMenuDelete'))
    """)
    check("right-click on canvas opens context menu with action items", ctx_visible and ctx_items_ok)

    # Click outside dismisses context menu
    box = pg.locator("#wet").bounding_box()
    pg.mouse.click(box["x"] + 10, box["y"] + 10)
    pg.wait_for_timeout(50)
    ctx_hidden = pg.evaluate("document.getElementById('canvasContextMenu').classList.contains('hidden')")
    check("clicking outside dismisses canvas context menu", ctx_hidden)

    # Plan 065: Vector Clipping to Obsidian & LaTeX (SVG Serializer)
    svg_export_ok = pg.evaluate("""async () => {
        const { state } = await import('./js/core/state.js');
        const clipboard = await import('./js/core/clipboard.js');
        const mockStroke = {
            id: 'stk_svg_test_1',
            sheet: 0,
            kind: 'pen',
            rgb: [0.1, 0.2, 0.3],
            base_width: 2.5,
            points: [
                { x: 100, y: 100, p: 0.5, w: 2.5 },
                { x: 150, y: 120, p: 0.7, w: 3.0 },
                { x: 200, y: 160, p: 0.8, w: 3.2 }
            ],
            deleted: false
        };
        state.selectedStrokes = [mockStroke];
        state.selectedImages = [];
        state.selectedTextObjects = [];

        const svgStr = clipboard.serializeSelectionToSvg();
        if (!svgStr || !svgStr.includes('<svg') || !svgStr.includes('<path')) {
            return { ok: false, reason: 'Missing svg or path tags', svg: svgStr };
        }
        const parser = new DOMParser();
        const doc = parser.parseFromString(svgStr, 'image/svg+xml');
        const parseError = doc.querySelector('parsererror');
        if (parseError) {
            return { ok: false, reason: 'XML parse error: ' + parseError.textContent };
        }
        const pathEl = doc.querySelector('path');
        const d = pathEl ? pathEl.getAttribute('d') : null;
        if (!d || !d.startsWith('M')) {
            return { ok: false, reason: 'Invalid path d attribute: ' + d };
        }
        return { ok: true, hasSvgBtn: !!document.getElementById('btnLassoCopySvg') };
    }""")
    check("serializeSelectionToSvg produces valid, well-formed SVG vector path",
          svg_export_ok.get('ok') and svg_export_ok.get('hasSvgBtn'), str(svg_export_ok))

    # -------------------------------------------------------------
    # T6: Radial Tool Menu
    # -------------------------------------------------------------
    print("\n=== T6  Radial Tool Menu ===", flush=True)
    pg.evaluate("import('./js/ui/radial-menu.js').then(rm => rm.showRadialMenu(300, 300))")
    pg.wait_for_timeout(50)
    radial_visible = pg.evaluate("!document.getElementById('radialMenu').classList.contains('hidden')")
    check("showRadialMenu displays radial menu overlay", radial_visible)

    radial_items_count = pg.locator(".radial-item").count()
    check("query selector .radial-item finds interactive radial slots", radial_items_count >= 4, f"count={radial_items_count}")

    eraser_item = pg.locator(".radial-item[data-tool='eraser']")
    eraser_item.click(force=True)
    pg.wait_for_timeout(50)
    active_after_radial = pg.evaluate("window.state.activeTool")
    radial_closed = pg.evaluate("document.getElementById('radialMenu').classList.contains('hidden')")
    check("clicking .radial-item switches tool accurately and closes menu",
          active_after_radial == "eraser" and radial_closed, f"tool={active_after_radial}")

    # -------------------------------------------------------------
    # T7: Command Palette
    # -------------------------------------------------------------
    print("\n=== T7  Command Palette ===", flush=True)
    pg.keyboard.press("Control+K")
    pg.wait_for_timeout(100)
    cmd_open = pg.evaluate("!document.getElementById('cmdPaletteModal').classList.contains('hidden')")
    check("Ctrl+K opens command palette modal", cmd_open)

    pg.keyboard.press("ArrowDown")
    pg.wait_for_timeout(50)
    sel_idx_1 = pg.evaluate("document.querySelector('.cmd-item.selected') ? document.querySelector('.cmd-item.selected').getAttribute('data-index') : null")
    check("ArrowDown navigates selection to next command item", sel_idx_1 == "1", f"index={sel_idx_1}")

    pg.keyboard.press("ArrowUp")
    pg.wait_for_timeout(50)
    sel_idx_0 = pg.evaluate("document.querySelector('.cmd-item.selected') ? document.querySelector('.cmd-item.selected').getAttribute('data-index') : null")
    check("ArrowUp navigates selection back to top command item", sel_idx_0 == "0", f"index={sel_idx_0}")

    pg.keyboard.press("Escape")
    pg.wait_for_timeout(50)
    cmd_closed = pg.evaluate("document.getElementById('cmdPaletteModal').classList.contains('hidden')")
    check("Escape key dismisses command palette", cmd_closed)

    # -------------------------------------------------------------
    # T8: Touch Target & Accessibility Ergonomics (F13-F15)
    # -------------------------------------------------------------
    print("\n=== T8  Touch Target & Accessibility Ergonomics (F13-F15) ===", flush=True)
    # Compact button hit expansion verification
    compact_buttons = [
        ("#btnNavBack", ".header-icon-btn"),
        ("#btnNavForward", ".header-icon-btn"),
        ("#btnHeaderSave", ".header-icon-btn"),
        ("#btnHeaderPrevPage", ".nav-cluster-btn"),
        ("#btnZoomIn", ".zoom-dock-btn"),
        ("#btnCloseDrawer", ".drawer-close-btn"),
    ]
    all_pseudo_ok = True
    for sel, cls in compact_buttons:
        info = pg.evaluate(f"""() => {{
            const el = document.querySelector('{sel}');
            if (!el) return null;
            const cs = window.getComputedStyle(el, '::before');
            return {{
                minWidth: cs.minWidth,
                minHeight: cs.minHeight,
                position: cs.position
            }};
        }}""")
        if not info or info['minWidth'] != '44px' or info['minHeight'] != '44px' or info['position'] != 'absolute':
            all_pseudo_ok = False
            check(f"{sel} has 44x44px pseudo hit area", False, f"info={info}")
    if all_pseudo_ok:
        check("compact buttons expand to >= 44x44px via ::before pseudo-elements", True)

    # Outer hit-test dispatch triggers click
    outer_hit_ok = pg.evaluate("""() => {
        const btn = document.querySelector('#btnHeaderSave');
        let clicked = false;
        const listener = () => { clicked = true; };
        btn.addEventListener('click', listener);
        const rect = btn.getBoundingClientRect();
        const tapX = rect.left + rect.width / 2;
        const tapY = rect.top - 3;
        const targetEl = document.elementFromPoint(tapX, tapY);
        const evt = new MouseEvent('click', { clientX: tapX, clientY: tapY, bubbles: true });
        if (targetEl) targetEl.dispatchEvent(evt);
        btn.removeEventListener('click', listener);
        return clicked;
    }""")
    check("hit-testing outer pseudo-element area triggers button click", outer_hit_ok)

    # Focus visible outline rules verification
    focus_visible_rule_exists = pg.evaluate("""() => {
        const rules = Array.from(document.styleSheets).flatMap(sheet => {
            try { return Array.from(sheet.cssRules); } catch (e) { return []; }
        });
        return rules.some(r =>
            r.selectorText &&
            r.selectorText.includes(':focus-visible') &&
            r.style.outlineStyle === 'solid' && parseFloat(r.style.outlineWidth) >= 2 &&
            r.style.outlineColor.includes('var(--text-main)')
        );
    }""")
    check("universal :focus-visible high-contrast outline rules present in stylesheet", focus_visible_rule_exists)

    # Glassmorphic toast ARIA attributes
    toast_aria_ok = pg.evaluate("""() => {
        window.showToast('Test status notification', 'info');
        window.showToast('Test error notification', 'error');
        const tc = document.getElementById('toastContainer');
        const toasts = document.querySelectorAll('.toast');
        const infoToast = toasts[toasts.length - 2];
        const errorToast = toasts[toasts.length - 1];
        return {
            containerAria: tc ? tc.getAttribute('aria-live') === 'polite' : false,
            infoRole: infoToast ? infoToast.getAttribute('role') === 'status' : false,
            errorRole: errorToast ? errorToast.getAttribute('role') === 'alert' : false,
        };
    }""")
    check("glassmorphic toast notifications implement ARIA polite/status/alert roles",
          toast_aria_ok['containerAria'] and toast_aria_ok['infoRole'] and toast_aria_ok['errorRole'])

    # -------------------------------------------------------------
    # T9: Navigation Rail & Drawer Panels
    # -------------------------------------------------------------
    print("\n=== T9  Navigation Rail & Drawer Panels ===", flush=True)
    drawers = ['btnRailThumbnails', 'btnRailOutline', 'btnRailSearch', 'btnRailBookmarks', 'btnRailDocInfo']
    for d in drawers:
        btn = pg.locator(f"#{d}")
        check(f"rail button #{d} exists", btn.count() == 1)
        if btn.count() > 0:
            btn.click(force=True)
            pg.wait_for_timeout(60)
    check("drawers toggle cleanly without exceptions", not errors, str(errors[:2]))

    # Page Insertion Modal & Thumbnail Synchronization
    pg.locator("#btnRailThumbnails").click(force=True)
    pg.wait_for_timeout(60)
    initial_pages = pg.evaluate("window.state.pageInfos ? window.state.pageInfos.length : 0")
    initial_thumbs = pg.locator("#thumbnailGrid .thumb-card").count()
    check("initial thumbnail cards match page count", initial_thumbs == initial_pages,
          f"pages={initial_pages} thumbs={initial_thumbs}")

    pg.locator("#btnHeaderAddPage").click(force=True)
    pg.wait_for_timeout(60)
    check("insert page modal opens", pg.evaluate("!document.getElementById('insertPageModal').classList.contains('hidden')"))
    pg.locator("#btnConfirmInsertPage").click(force=True)
    pg.wait_for_timeout(300)

    updated_pages = pg.evaluate("window.state.pageInfos ? window.state.pageInfos.length : 0")
    updated_thumbs = pg.locator("#thumbnailGrid .thumb-card").count()
    insert_error = any("Failed to insert page" in t for t in pg.locator(".toast-error").all_text_contents())

    check("page insertion increments state.pageInfos length",
          updated_pages == initial_pages + 1,
          f"before={initial_pages} after={updated_pages}")
    check("thumbnailGrid contains updated card count without TypeError",
          updated_thumbs == updated_pages and not insert_error,
          f"thumbs={updated_thumbs} pages={updated_pages} insertError={insert_error}")
    check("page insertion runs with zero console errors", not errors, str(errors[:2]))

    # Plan 064: Visual Thumbnails & Action Buttons Verification
    thumb_actions_ok = pg.evaluate("""() => {
        const cards = document.querySelectorAll('#thumbnailGrid .thumb-card');
        if (!cards.length) return false;
        return Array.from(cards).every(card => {
            const hasAct = !!card.querySelector('.thumb-card-actions');
            const hasDup = !!card.querySelector('.btn-thumb-duplicate');
            const hasDel = !!card.querySelector('.btn-thumb-del');
            const hasCanvas = !!card.querySelector('canvas.thumb-canvas');
            const isDraggable = card.getAttribute('draggable') === 'true';
            return hasAct && hasDup && hasDel && hasCanvas && isDraggable;
        });
    }""")
    check("thumbnail cards render preview canvases, action buttons, and drag attributes", thumb_actions_ok)

    # Plan 064: Bookmarks Workflow Verification
    pg.locator("#btnRailBookmarks").click(force=True)
    pg.wait_for_timeout(60)
    pg.locator("#btnAddBookmark").click(force=True)
    pg.wait_for_timeout(60)
    bm_count_after_add = pg.locator("#bookmarksList .bookmark-card").count()
    check("clicking #btnAddBookmark adds bookmark card to bookmarksList", bm_count_after_add >= 1, f"count={bm_count_after_add}")

    # Remove bookmark
    pg.locator("#bookmarksList .bookmark-delete-btn").first.click(force=True)
    pg.wait_for_timeout(60)
    bm_count_after_del = pg.locator("#bookmarksList .bookmark-card").count()
    check("clicking .bookmark-delete-btn removes bookmark from bookmarksList", bm_count_after_del == bm_count_after_add - 1, f"count={bm_count_after_del}")

    # Return to thumbnails
    pg.locator("#btnRailThumbnails").click(force=True)
    pg.wait_for_timeout(60)

    # -------------------------------------------------------------
    # T10: Synthetic Pen Input Pipeline
    # -------------------------------------------------------------
    print("\n=== T10 Synthetic Pen Input Pipeline ===", flush=True)
    pg.locator("#btnDockPen").click(force=True)
    pg.wait_for_timeout(50)

    cdp = ctx.new_cdp_session(pg)
    box = pg.locator("#wet").bounding_box()
    ox, oy = box["x"] + 100, box["y"] + 200

    cdp.send("Input.dispatchMouseEvent", {
        "type": "mousePressed", "x": ox, "y": oy, "button": "left",
        "buttons": 1, "pointerType": "pen", "force": 0.2, "clickCount": 1
    })
    for i in range(30):
        cdp.send("Input.dispatchMouseEvent", {
            "type": "mouseMoved", "x": ox + i * 8, "y": oy + 20 * math.sin(i / 5),
            "button": "left", "buttons": 1, "pointerType": "pen", "force": 0.4 + 0.5 * (i / 30)
        })
    cdp.send("Input.dispatchMouseEvent", {
        "type": "mouseReleased", "x": ox + 240, "y": oy,
        "button": "left", "buttons": 0, "pointerType": "pen", "force": 0.1
    })
    pg.wait_for_timeout(300)

    stroke_count = pg.evaluate("window.state.strokes ? window.state.strokes.length : 0")
    check("pen stroke committed to document state", stroke_count >= 1, f"strokes={stroke_count}")

    dry_pixels = pg.evaluate("document.getElementById('dry').toDataURL().length > 500")
    check("dry canvas composited ink bitmap", dry_pixels)

    # Pressure resolution & velocity dynamics verification
    browser_p = pg.evaluate("""() => {
        return window.resolvePressure({ pointerType: 'pen', pressure: 0.72 });
    }""")
    check("resolvePressure resolves browser hardware pen pressure", abs(browser_p - 0.72) < 0.01, f"p={browser_p}")

    velocity_dynamics = pg.evaluate("""() => {
        window.resetPressureDynamics();
        const pFast1 = window.resolvePressure({ clientX: 100, clientY: 100, timeStamp: 1000 });
        const pFast2 = window.resolvePressure({ clientX: 350, clientY: 100, timeStamp: 1050 });
        window.resetPressureDynamics();
        const pSlow1 = window.resolvePressure({ clientX: 100, clientY: 100, timeStamp: 2000 });
        const pSlow2 = window.resolvePressure({ clientX: 105, clientY: 100, timeStamp: 2100 });
        return { fast: pFast2, slow: pSlow2 };
    }""")
    check("velocity dynamics adjusts pressure: fast strokes taper thinner than slow strokes",
          velocity_dynamics['fast'] < velocity_dynamics['slow'],
          f"fast={velocity_dynamics['fast']:.3f} slow={velocity_dynamics['slow']:.3f}")

    page_label_check = pg.evaluate("""() => {
        const btnText = document.getElementById('btnPageDropdown').innerText.replace(/\\s+/g, ' ').trim();
        const num = document.getElementById('pageNumDisplay').textContent.trim();
        const total = document.getElementById('pageTotalDisplay').textContent.trim();
        return { btnText, num, total };
    }""")
    check("page dropdown displays clean non-duplicated 'Page X / Y' format",
          "Page Page" not in page_label_check['btnText'] and page_label_check['num'].isdigit(),
          f"text='{page_label_check['btnText']}' num={page_label_check['num']}")

    stylus_native_tool_exposed = pg.evaluate("typeof window.getLiveNativeTool === 'function'")
    check("stylus native tool accessor is exposed to window", stylus_native_tool_exposed)

    # Verify smooth cubic Bezier ribbon contour & corner preservation
    spline_contour_check = pg.evaluate("""() => {
        const pathOps = [];
        const mockTarget = {
            moveTo: (x, y) => pathOps.push(['moveTo', x, y]),
            lineTo: (x, y) => pathOps.push(['lineTo', x, y]),
            bezierCurveTo: (c1x, c1y, c2x, c2y, x, y) => pathOps.push(['bezierCurveTo', c1x, c1y, c2x, c2y, x, y]),
            arc: (x, y, r, a0, a1, ccw) => pathOps.push(['arc', x, y, r]),
            closePath: () => pathOps.push(['closePath']),
        };
        const arcPts = [
            { x: 10, y: 10, w: 2 }, { x: 30, y: 25, w: 2.5 },
            { x: 60, y: 30, w: 3 }, { x: 90, y: 20, w: 2.5 }, { x: 105, y: 5, w: 2 }
        ];
        window.Ink.traceRibbonContour(mockTarget, arcPts, 2.0);
        const hasBezier = pathOps.some(op => op[0] === 'bezierCurveTo');

        // Corner check: V shape
        const vPts = [
            { x: 10, y: 10, w: 2 }, { x: 20, y: 30, w: 2 },
            { x: 30, y: 50, w: 2 }, { x: 40, y: 30, w: 2 }, { x: 50, y: 10, w: 2 }
        ];
        const cubics = window.Ink.openPolylineToCubics(vPts);
        const vertexPreserved = cubics.length === 4 && Math.abs(cubics[1][2].y - 50) < 1e-4 && cubics[1][1].y <= 50;
        return { hasBezier, vertexPreserved, opsCount: pathOps.length };
    }""")
    check("curve interpolation emits cubic Beziers and preserves sharp vertices",
          spline_contour_check['hasBezier'] and spline_contour_check['vertexPreserved'],
          f"hasBezier={spline_contour_check['hasBezier']} vertexPreserved={spline_contour_check['vertexPreserved']}")

    # Verify solid dot marker does not emit hollow hole cutouts
    dot_marker_check = pg.evaluate("""() => {
        const pathOps = [];
        const mockTarget = {
            moveTo: (x, y) => pathOps.push(['moveTo', x, y]),
            lineTo: (x, y) => pathOps.push(['lineTo', x, y]),
            bezierCurveTo: (c1x, c1y, c2x, c2y, x, y) => pathOps.push(['bezierCurveTo', c1x, c1y, c2x, c2y, x, y]),
            arc: (x, y, r, a0, a1, ccw) => pathOps.push(['arc', x, y, r]),
            closePath: () => pathOps.push(['closePath']),
        };
        // Small 1.2px radius circular dot marker
        const dotPts = [];
        for (let i = 0; i <= 10; i++) {
            const theta = i / 10 * Math.PI * 2;
            dotPts.push({ x: 50 + 1.2 * Math.cos(theta), y: 50 + 1.2 * Math.sin(theta), w: 2.0 });
        }
        window.Ink.traceRibbonContour(mockTarget, dotPts, 2.0);
        const closeCount = pathOps.filter(op => op[0] === 'closePath').length;
        const moveCount = pathOps.filter(op => op[0] === 'moveTo').length;
        return { closeCount, moveCount };
    }""")
    check("small dot marker renders as solid contour without hollow cutout holes",
          dot_marker_check['closeCount'] == 1 and dot_marker_check['moveCount'] == 1,
          f"closeCount={dot_marker_check['closeCount']} moveCount={dot_marker_check['moveCount']}")

    # Verify turnaround normal stability (no fork/twist on hairpin turn)
    turnaround_check = pg.evaluate("""() => {
        const pathOps = [];
        const mockTarget = {
            moveTo: (x, y) => pathOps.push(['moveTo', x, y]),
            lineTo: (x, y) => pathOps.push(['lineTo', x, y]),
            bezierCurveTo: (c1x, c1y, c2x, c2y, x, y) => pathOps.push(['bezierCurveTo', c1x, c1y, c2x, c2y, x, y]),
            arc: (x, y, r, a0, a1, ccw) => pathOps.push(['arc', x, y, r]),
            closePath: () => pathOps.push(['closePath']),
        };
        const hairpinPts = [
            { x: 10, y: 100, w: 2 }, { x: 10, y: 50, w: 2 }, { x: 10, y: 20, w: 2 },
            { x: 10.2, y: 20.5, w: 2 }, { x: 10.5, y: 50, w: 2 }, { x: 10.5, y: 100, w: 2 }
        ];
        window.Ink.traceRibbonContour(mockTarget, hairpinPts, 2.0);
        let maxDev = 0;
        for (const op of pathOps) {
            if (op[0] === 'bezierCurveTo') {
                maxDev = Math.max(maxDev, Math.abs(op[1] - 10), Math.abs(op[3] - 10), Math.abs(op[5] - 10));
            }
        }
        return { maxDev, opsCount: pathOps.length };
    }""")
    check("turnaround apex normal remains bounded without split fork or twist",
          turnaround_check['maxDev'] < 5.0 and turnaround_check['opsCount'] > 0,
          f"maxDev={turnaround_check['maxDev']:.2f} opsCount={turnaround_check['opsCount']}")

    # Plan 070: #dry blend mode and zero commit-snap verification
    dry_blend_mode = pg.evaluate("window.getComputedStyle(document.getElementById('dry')).mixBlendMode")
    check("#dry computed style mixBlendMode is normal", dry_blend_mode == "normal", f"mode={dry_blend_mode}")

    stroke_snap_check = pg.evaluate("""() => {
        const vp = window.getViewport ? window.getViewport() : null;
        if (!vp || !window.penTool) return { ok: false, reason: 'missing vp or penTool' };
        const t0 = performance.now();
        window.penTool.onPenDown({ pressure: 0.5, timeStamp: t0 }, [50, 80], 'left', vp);
        for (let i = 1; i < 200; i++) {
            const x = 50 + i * 1.5;
            const y = 80 + Math.sin(i * 0.1) * 15;
            window.penTool.onPenMove(
                { pressure: 0.5, buttons: 1, timeStamp: t0 + i * 4 },
                [x, y],
                'left',
                vp,
                { render: false }
            );
        }
        const livePts = window.state.cur ? window.state.cur.points.map(p => ({ x: p.x, y: p.y })) : [];
        window.penTool.onPenUp({}, vp);
        const elapsed = performance.now() - t0;
        const committedStroke = window.state.strokes[window.state.strokes.length - 1];
        const committedPts = committedStroke ? committedStroke.points.map(p => ({ x: p.x, y: p.y })) : [];
        let maxDiff = 0;
        if (livePts.length === committedPts.length) {
            for (let i = 0; i < livePts.length; i++) {
                maxDiff = Math.max(maxDiff, Math.hypot(livePts[i].x - committedPts[i].x, livePts[i].y - committedPts[i].y));
            }
        } else {
            maxDiff = 999;
        }
        return { ok: true, maxDiff, elapsed, count: committedPts.length };
    }""")
    check("200-point stroke produces zero commit-snap and fast completion",
          stroke_snap_check.get('ok') and stroke_snap_check.get('maxDiff', 999) < 1e-4 and stroke_snap_check.get('elapsed', 999) < 150,
          f"maxDiff={stroke_snap_check.get('maxDiff')} elapsed={stroke_snap_check.get('elapsed'):.1f}ms count={stroke_snap_check.get('count')}")

    # -------------------------------------------------------------
    # T11: Zoom Controls & Percentage Readout
    # -------------------------------------------------------------
    print("\n=== T11 Zoom Controls & Percentage Readout ===", flush=True)
    btn_zoom_in = pg.locator("#btnZoomIn")
    btn_zoom_out = pg.locator("#btnZoomOut")
    check("zoom in and out buttons exist", btn_zoom_in.count() == 1 and btn_zoom_out.count() == 1)

    initial_zoom = pg.locator("#zoomLevelDisplay").text_content()
    pg.evaluate("document.getElementById('btnZoomIn').click()")
    pg.wait_for_timeout(100)
    zoom_in_text = pg.locator("#zoomLevelDisplay").text_content()
    check("zoom in updates zoom percentage readout", zoom_in_text != initial_zoom, f"initial={initial_zoom} zoomed={zoom_in_text}")

    pg.evaluate("document.getElementById('btnZoomOut').click()")
    pg.wait_for_timeout(100)
    zoom_out_text = pg.locator("#zoomLevelDisplay").text_content()
    check("zoom out restores zoom readout", zoom_out_text == initial_zoom, f"initial={initial_zoom} restored={zoom_out_text}")

    # Custom zoom input & popover dismissal
    pg.locator("#btnZoomMenu").click()
    pg.wait_for_timeout(50)
    check("zoom menu popover opens", pg.evaluate("!document.getElementById('zoomMenuPopover').classList.contains('hidden')"))

    pg.locator("#inputCustomZoom").fill("120")
    pg.locator("#btnApplyCustomZoom").click()
    pg.wait_for_timeout(100)

    custom_zoom_text = pg.locator("#zoomLevelDisplay").text_content()
    pop_closed = pg.evaluate("document.getElementById('zoomMenuPopover').classList.contains('hidden')")
    cur_zoom_val = pg.evaluate("window.getViewport().zoom")
    check("custom zoom applies 120% and closes zoom menu with zero errors",
          pop_closed and abs(cur_zoom_val - 1.2) < 0.05 and not errors,
          f"zoomText='{custom_zoom_text}', zoomVal={cur_zoom_val}, popClosed={pop_closed}")

    # Horizontal pan clamping on off-center focal zooms
    pan_clamping = pg.evaluate('''(() => {
        const vp = window.getViewport();
        // Zoom in with focal point far to the right (Step 3 verification)
        vp.setZoom(3.0, [2000, 500]);
        const panX1 = vp.panX;
        const clamped1 = vp.clampPanX(panX1, 'left');

        // Zoom out with focal point far to the left
        vp.setZoom(0.5, [-500, 0]);
        const panX2 = vp.panX;
        const clamped2 = vp.clampPanX(panX2, 'left');

        // Extreme off-center zoom with focal point far to the right
        vp.setZoom(4.0, [5000, 0]);
        const panX3 = vp.panX;
        const clamped3 = vp.clampPanX(panX3, 'left');

        // Restore viewport to normal view (reset to page 0, then fit page)
        window.navigation.goToPage(0, 'left', vp, false);
        vp.fitPage(595, 842, 'left');

        return {
            zoomInOk: panX1 === clamped1,
            zoomOutOk: panX2 === clamped2,
            extremeOk: panX3 === clamped3,
            panX1, clamped1,
            panX2, clamped2,
            panX3, clamped3
        };
    })()''')
    check("horizontal pan remains bounded by clampPanX during off-center focal zooms",
          pan_clamping["zoomInOk"] and pan_clamping["zoomOutOk"] and pan_clamping["extremeOk"],
          f"results={pan_clamping}")

    # Touchpad pinch zoom test (WheelEvent with ctrlKey=true, deltaMode=0)
    pinch_res = pg.evaluate("""(() => {
        const vp = window.getViewport();
        const z0 = vp.zoom;
        // Two-finger pinch out (zoom in): deltaY is negative, deltaMode is 0 (pixel)
        window.dispatchEvent(new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            clientX: 600,
            clientY: 400,
            deltaY: -20,
            deltaMode: 0,
            ctrlKey: true
        }));
        const zIn = vp.zoom;
        // Two-finger pinch in (zoom out): deltaY is positive, deltaMode is 0 (pixel)
        window.dispatchEvent(new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            clientX: 600,
            clientY: 400,
            deltaY: 20,
            deltaMode: 0,
            ctrlKey: true
        }));
        const zOut = vp.zoom;
        return { z0, zIn, zOut, inGain: zIn / z0, outRatio: zOut / zIn };
    })()""")
    check("touchpad pinch zoom scales smoothly and reversibly",
          pinch_res["zIn"] > pinch_res["z0"] and 1.15 <= pinch_res["inGain"] <= 1.50 and abs(pinch_res["zOut"] - pinch_res["z0"]) < 0.05,
          f"z0={pinch_res['z0']:.3f}, zIn={pinch_res['zIn']:.3f}, zOut={pinch_res['zOut']:.3f}, gain={pinch_res['inGain']:.2f}")

    # Notched mouse wheel Ctrl+wheel zoom (WebKitGTK 105px & Chromium 120px) stays controlled (~10.5% per tick)
    wheel_res = pg.evaluate("""(() => {
        const vp = window.getViewport();
        const z0 = vp.zoom;
        window.dispatchEvent(new WheelEvent('wheel', {
            bubbles: true, cancelable: true, clientX: 600, clientY: 400,
            deltaY: -105, deltaMode: 0, ctrlKey: true
        }));
        const zWebkit = vp.zoom;
        window.dispatchEvent(new WheelEvent('wheel', {
            bubbles: true, cancelable: true, clientX: 600, clientY: 400,
            deltaY: 105, deltaMode: 0, ctrlKey: true
        }));
        const zBack = vp.zoom;
        window.dispatchEvent(new WheelEvent('wheel', {
            bubbles: true, cancelable: true, clientX: 600, clientY: 400,
            deltaY: -120, deltaMode: 0, ctrlKey: true
        }));
        const zChrom = vp.zoom;
        vp.setZoom(z0, [600, 400], 'left');
        return {
            webkitGain: zWebkit / z0,
            chromGain: zChrom / z0,
            reversible: Math.abs(zBack - z0) < 0.01,
        };
    })()""")
    check("Ctrl+mouse wheel zooms in controlled ~10% steps on WebKitGTK and Chromium",
          1.06 <= wheel_res["webkitGain"] <= 1.16 and 1.06 <= wheel_res["chromGain"] <= 1.16 and wheel_res["reversible"],
          f"res={wheel_res}")

    # Native Linux GTK3 pinch bridge payload handling (begin/update/end & cancel rollback)
    native_pinch_res = pg.evaluate("""(() => {
        const vp = window.getViewport();
        const z0 = vp.zoom;
        const px0 = vp.panX;
        const py0 = vp.panY;
        const box = document.getElementById('stage').getBoundingClientRect();
        const cx = box.left + box.width / 2;
        const cy = box.top + box.height / 2;
        vp.handleNativePinch({ phase: 'begin', scale: 1.0, x: cx, y: cy, fingers: 2 });
        vp.handleNativePinch({ phase: 'update', scale: 1.4, x: cx, y: cy, fingers: 2 });
        const zPinched = vp.zoom;
        vp.handleNativePinch({ phase: 'end', scale: 1.4, x: cx, y: cy, fingers: 2 });

        // Cancelled pinch must roll back to pre-gesture state
        vp.handleNativePinch({ phase: 'begin', scale: 1.0, x: cx, y: cy, fingers: 2 });
        vp.handleNativePinch({ phase: 'update', scale: 1.8, x: cx, y: cy, fingers: 2 });
        vp.handleNativePinch({ phase: 'cancel', scale: 1.0, x: cx, y: cy, fingers: 2 });
        const zAfterCancel = vp.zoom;

        vp.setZoom(z0, [box.width / 2, box.height / 2], 'left');
        vp.setPan(px0, py0, 'left');
        return {
            gain: zPinched / z0,
            cancelRestored: Math.abs(zAfterCancel - zPinched) < 0.01,
        };
    })()""")
    check("native pinch bridge scales viewport accurately and rolls back on cancel",
          abs(native_pinch_res["gain"] - 1.4) < 0.02 and native_pinch_res["cancelRestored"],
          f"res={native_pinch_res}")

