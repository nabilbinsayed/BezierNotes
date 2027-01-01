#!/usr/bin/env python3
"""Focused Playwright verification for:
- Pinned OS Folders Library bar on Welcome shelf
- Instant Page Color 'Match Theme' (WYSIWYG default)
- STEM shape presets in Shapes popover
- UI-only Active Recall Study Tape (zero dirty state)
- Offline Vector LaTeX Equation Modal (MathJax SVG -> vector PDF paths, zero network)
"""

import sys
from smoke_tests.harness import SmokeHarness


def run_tests() -> int:
    print("\n=== Student Workflow Features Playwright Suite ===")
    with SmokeHarness() as h:
        pg = h.pg
        assert pg is not None

        external_requests = []
        pg.on(
            "request",
            lambda req: external_requests.append(req.url)
            if req.url.startswith("http://") or req.url.startswith("https://")
            else None,
        )

        pg.goto(h.url)
        pg.wait_for_timeout(500)

        # 1. Library Pinned Folder Bar visible & folder card grid geometry stays compact (never giant strip!)
        h.check("Library folder bar visible on Welcome shelf", pg.locator("#libraryFolderBar").is_visible())
        h.check("Pin Folder button visible on Welcome shelf", pg.locator("#btnLibPinFolder").is_visible())
        card_geom = pg.evaluate("""async () => {
            const orig = window.__TAURI__.core.invoke;
            window.__TAURI__.core.invoke = async (cmd, args) => {
                if (cmd === 'scan_library_folder') {
                    return [{
                        path: '/tmp/course/Vectors.pdf',
                        name: 'Vectors.pdf',
                        relative_dir: '',
                        size_bytes: 204800,
                        modified_ms: Date.now() - 60000,
                    }];
                }
                if (cmd === 'get_recent_pdf_thumbnails') {
                    const c = document.createElement('canvas');
                    c.width = 200; c.height = 280;
                    const ctx = c.getContext('2d');
                    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 200, 280);
                    return [{ path: '/tmp/course/Vectors.pdf', page_count: 10, thumbnail_data_url: c.toDataURL('image/png') }];
                }
                return orig(cmd, args);
            };
            localStorage.setItem('bezier.libraryFolders.v1', JSON.stringify([
                { path: '/tmp/course', label: 'Vectors Course', pinnedAt: Date.now() }
            ]));
            const { initLibraryFolders } = await import('./js/ui/library.js');
            initLibraryFolders({ onOpenFile: async () => {} });
            const pill = document.querySelector('#libraryPinnedFolderPills .library-folder-pill');
            if (pill) pill.click();
            await new Promise(r => setTimeout(r, 200));
            const card = document.querySelector('#libraryFolderGrid .recent-file-item');
            const cover = card ? card.querySelector('.recent-file-cover') : null;
            const thumb = card ? card.querySelector('.recent-cover-thumb-wrap') : null;
            const res = {
                cardW: card ? Math.round(card.getBoundingClientRect().width) : 0,
                coverW: cover ? Math.round(cover.getBoundingClientRect().width) : 0,
                coverH: cover ? Math.round(cover.getBoundingClientRect().height) : 0,
                thumbW: thumb ? Math.round(thumb.getBoundingClientRect().width) : 0,
                thumbH: thumb ? Math.round(thumb.getBoundingClientRect().height) : 0,
            };
            const back = document.getElementById('btnLibTabRecent');
            if (back) back.click();
            return res;
        }""")
        h.check(
            "Pinned folder card has compact shelf width (160..280px, never full-row strip)",
            160 <= card_geom["cardW"] <= 280,
            f"geom={card_geom}",
        )
        h.check(
            "Pinned folder card cover has portrait shelf height (170..320px)",
            170 <= card_geom["coverH"] <= 320,
            f"geom={card_geom}",
        )

        # Open a blank whiteboard cleanly through the real UI
        h.ensure_whiteboard_ready()

        # 2. App Theme popover owns System/Light/Dark and NEVER shifts PDF Page Color
        cur_rm = pg.evaluate("() => document.body.dataset.readingMode || 'normal'")
        h.check("Page Color defaults to WYSIWYG 'normal'", cur_rm == "normal", f"got '{cur_rm}'")
        pg.locator("#btnRailTheme").click(force=True)
        pg.wait_for_timeout(120)
        h.check("App Theme popover opens from #btnRailTheme", pg.locator("#themePopover").is_visible())
        h.check(
            "App Theme popover contains System, Light, and Dark options",
            pg.locator("#themePopover [data-theme-pref='system']").is_visible()
            and pg.locator("#themePopover [data-theme-pref='light']").is_visible()
            and pg.locator("#themePopover [data-theme-pref='dark']").is_visible(),
        )
        pg.locator("#themePopover [data-theme-pref='dark']").click()
        pg.wait_for_timeout(120)
        after_dark_theme = pg.evaluate("""() => ({
            uiTheme: document.documentElement.getAttribute('data-theme'),
            readingMode: document.body.dataset.readingMode,
            tilesDark: document.getElementById('tiles').classList.contains('reading-mode-dark'),
        })""")
        h.check(
            "Switching App Theme to Dark keeps PDF page WYSIWYG (never inverts page)",
            after_dark_theme["uiTheme"] == "dark"
            and after_dark_theme["readingMode"] == "normal"
            and not after_dark_theme["tilesDark"],
            f"state={after_dark_theme}",
        )
        pg.locator("#btnRailTheme").click(force=True)
        pg.wait_for_timeout(100)
        pg.locator("#themePopover [data-theme-pref='system']").click()
        pg.wait_for_timeout(100)

        # Keep App Theme in Dark while verifying Page Color -> System dark-theme inversion + multiply/screen blend
        pg.locator("#btnRailTheme").click(force=True)
        pg.wait_for_timeout(100)
        pg.locator("#themePopover [data-theme-pref='dark']").click()
        pg.wait_for_timeout(100)

        # Page Color popover has strictly 3 presets: Original, Dark, and System
        pg.locator("#btnRailReadingMode").click(force=True)
        pg.wait_for_timeout(120)
        h.check(
            "Page Color popover has strictly Original / Dark / System options",
            pg.locator("#readingModePopover [data-reading-mode='normal']").is_visible()
            and pg.locator("#readingModePopover [data-reading-mode='dark']").is_visible()
            and pg.locator("#readingModePopover [data-reading-mode='system']").is_visible()
            and pg.locator("#readingModePopover .reading-mode-card").count() == 3,
        )
        pg.locator("#readingModePopover [data-reading-mode='system']").click()
        pg.wait_for_timeout(120)
        sys_page = pg.evaluate("""() => {
            const tiles = document.getElementById('tiles');
            const filter = getComputedStyle(tiles).filter || '';
            const tintA = document.getElementById('systemPageTintA');
            const tintB = document.getElementById('systemPageTintB');
            return {
                hasClass: tiles.classList.contains('reading-mode-system'),
                hasDarkInvert: tiles.classList.contains('reading-mode-system-dark'),
                filter,
                noSvgUrl: !filter.includes('url('),
                tintAMode: tintA ? tintA.style.mixBlendMode : '',
                tintBMode: tintB ? tintB.style.mixBlendMode : '',
            };
        }""")
        h.check(
            "Clicking Page Color -> System applies pure CSS invert + multiply/screen blend (no SVG url filter)",
            sys_page["hasClass"]
            and sys_page["hasDarkInvert"]
            and sys_page["noSvgUrl"]
            and "invert" in sys_page["filter"]
            and sys_page["tintAMode"] == "multiply"
            and sys_page["tintBMode"] == "screen",
            f"sys_page={sys_page}",
        )
        pg.locator("#btnRailTheme").click(force=True)
        pg.wait_for_timeout(100)
        pg.locator("#themePopover [data-theme-pref='system']").click()
        pg.wait_for_timeout(100)

        # Verify dark template page inserted after a white page NEVER double-inverts to white
        dark_page_res = pg.evaluate("""async () => {
            const theme = await import('./js/ui/theme.js');
            const compositor = await import('./js/render/compositor.js');
            const { state } = await import('./js/core/state.js');
            const { getViewport } = await import('./js/app/viewport-ref.js');
            const vp = getViewport();
            theme.setThemePreference('system');
            theme.applySystemThemeInfo({
                source: 'omarchy', mode: 'dark', name: 'vantablack',
                palette: { background: '#000000', darkBackground: '#090909', darkerBackground: '#070707', lighterBackground: '#1a1a1a', foreground: '#ffffff' }
            });
            const origInfos = state.pageInfos.slice();
            state.pageInfos = [
                { page_index: 0, width_pt: 842, height_pt: 595, blank: true, template: null },
                { page_index: 1, width_pt: 842, height_pt: 595, blank: true, template: 'blank@obsidian' },
            ];
            let soloNativeDark = null;
            let mixedNativeDark = null;
            if (vp) {
                vp.updateDocumentLayout(state.pageInfos);
                // Scroll straight to Page 2 (Obsidian dark) while Page 1 sits just above inside 96px overscan
                const pl2 = vp.getPageLayout(1, 'left');
                vp.panY = -(pl2.y * vp.zoom) + 20;
                compositor.redrawTiles();
                soloNativeDark = document.getElementById('tiles').dataset.nativeDark || null;
                // Now scroll halfway between Page 1 (white) and Page 2 (Obsidian) -> mixed mode
                vp.panY = -(pl2.y * vp.zoom) + 320;
                compositor.redrawTiles();
                mixedNativeDark = document.getElementById('tiles').dataset.nativeDark || null;
                // Restore original page infos
                state.pageInfos = origInfos;
                vp.updateDocumentLayout(state.pageInfos);
                vp.panY = 20;
                compositor.redrawTiles();
            }
            return { soloNativeDark, mixedNativeDark };
        }""")
        h.check(
            "Dark template page after white page sets nativeDark=true (no 96px overscan bleed / double-invert)",
            dark_page_res["soloNativeDark"] == "true" and dark_page_res["mixedNativeDark"] is None,
            f"res={dark_page_res}",
        )
        pg.locator("#btnRailReadingMode").click(force=True)
        pg.wait_for_timeout(100)
        pg.locator("#readingModePopover [data-reading-mode='dark']").click()
        pg.wait_for_timeout(120)
        h.check(
            "Explicitly clicking Page Color -> Dark darkens page cleanly",
            pg.evaluate("() => document.getElementById('tiles').classList.contains('reading-mode-dark')"),
        )
        pg.locator("#btnRailReadingMode").click(force=True)
        pg.wait_for_timeout(100)
        pg.locator("#readingModePopover [data-reading-mode='normal']").click()
        pg.wait_for_timeout(80)

        # 3. STEM shape presets in Shapes popover
        for kind in ("axes", "numberLine", "benzene", "resistor", "grid"):
            loc = pg.locator(f"#shapeKindRow [data-shape='{kind}']")
            h.check(f"STEM shape button '{kind}' exists in Shapes popover", loc.count() == 1)

        # 4. UI-only Active Recall Study Tape (never dirties document!)
        pg.evaluate("""() => {
            window.__inkwell_state && (window.__inkwell_state.isDirty = false);
        }""")
        pg.keyboard.press("Alt+t")
        pg.wait_for_timeout(150)
        h.check("Alt+T opens Study Tape floating bar", pg.locator("#studyTapeBar").is_visible())

        stage_box = pg.locator("#wet").bounding_box()
        assert stage_box is not None
        x0 = stage_box["x"] + stage_box["width"] * 0.40
        y0 = stage_box["y"] + stage_box["height"] * 0.35
        pg.mouse.move(x0, y0)
        pg.mouse.down()
        pg.mouse.move(x0 + 140, y0 + 44, steps=6)
        pg.mouse.up()
        pg.wait_for_timeout(150)

        tape_count_text = (pg.locator("#studyTapeCount").text_content() or "").strip()
        h.check("Dragging in Study Tape mode creates 1 tape", tape_count_text == "1", f"count='{tape_count_text}'")
        dirty_text = (pg.locator("#btnHeaderSave").text_content() or "").strip()
        is_dirty_cls = pg.locator("#btnHeaderSave").evaluate("el => el.classList.contains('is-dirty')")
        h.check("Adding Study Tape does not mark document dirty", not is_dirty_cls and "Unsaved" not in dirty_text, f"status='{dirty_text}'")

        pg.locator("#btnStudyTapeDone").click()
        pg.wait_for_timeout(100)
        h.check("Done closes Study Tape bar", not pg.locator("#studyTapeBar").is_visible())

        # 5. Offline Vector LaTeX Equation Modal (MathJax SVG -> vectorAp)
        pg.keyboard.press("Alt+m")
        pg.wait_for_timeout(200)
        h.check("Alt+M opens LaTeX Equation modal", pg.locator("#latexModal").is_visible())
        pg.wait_for_selector("#latexPreviewBox svg", timeout=15000)
        path_count = pg.locator("#latexPreviewBox svg path").count()
        use_count = pg.locator("#latexPreviewBox svg use").count()
        h.check("Offline MathJax renders live SVG <path> & <use> glyphs", path_count > 0 and use_count > 0, f"paths={path_count}, uses={use_count}")

        # Capture the journal_image_mutation call emitted on submit
        pg.evaluate("""() => {
            window.__lastMathImg = null;
            const orig = window.__TAURI__.core.invoke;
            window.__TAURI__.core.invoke = async (cmd, args) => {
                if (cmd === 'journal_image_mutation' && args && args.image && args.image.latex) {
                    window.__lastMathImg = args.image;
                }
                return orig(cmd, args);
            };
        }""")
        pg.locator("#btnLatexSubmit").click()
        pg.wait_for_timeout(500)
        h.check("Submitting equation closes modal", not pg.locator("#latexModal").is_visible())

        math_img = pg.evaluate("""() => {
            const m = window.__lastMathImg;
            return m ? {
                latex: m.latex,
                hasPng: String(m.data_url || '').startsWith('data:image/png;base64,'),
                hasVectorAp: !!(m.vector_ap && m.vector_ap.cmds && m.vector_ap.cmds.includes(' m ') && m.vector_ap.cmds.includes(' f')),
                cmdLen: m.vector_ap ? m.vector_ap.cmds.length : 0,
            } : null;
        }""")
        h.check("Inserted math equation journaled to WAL with latex metadata", math_img is not None)
        if math_img:
            h.check("Equation carries 4x HiDPI PNG preview for canvas", math_img["hasPng"])
            h.check(
                "Equation carries pure vector PDF path commands",
                math_img["hasVectorAp"] and math_img["cmdLen"] > 50,
                f"cmdLen={math_img['cmdLen']}",
            )

        # 6. Lasso Copy/Duplicate + Recolor selected strokes + clean layer dropdown (no double border)
        lasso_color_res = pg.evaluate("""async () => {
            const { state } = await import('./js/core/state.js');
            const documentOps = await import('./js/core/document.js');
            const clipboard = await import('./js/core/clipboard.js');
            const toolManager = await import('./js/tools/tool-manager.js');
            const popovers = await import('./js/ui/popovers.js');
            const origStroke = documentOps.addStroke({
                id: 'lasso_orig_1',
                sheet: 0,
                kind: 'pen',
                rgb: [1, 1, 1],
                base_width: 3,
                points: [
                    { x: 120, y: 120, w: 3, p: 0.7, t: 0 },
                    { x: 220, y: 160, w: 3, p: 0.7, t: 16 },
                ],
            }, { recordHistory: true });
            toolManager.setTool('lasso');
            state.selectedStrokes = [origStroke];
            state.selectedImages = [];
            state.selectedTextObjects = [];
            clipboard.duplicateSelection(0, 24);
            popovers.updateLassoSelectionPopover();
            const copiedStroke = state.selectedStrokes[0];
            const btnColor = document.getElementById('btnLassoColor');
            const layerWrap = document.querySelector('#lassoImageLayerControls .bn-select-wrap.popover-layer-select');
            const wrapBorder = layerWrap ? getComputedStyle(layerWrap).borderTopWidth : '0px';
            return {
                copiedDistinct: !!copiedStroke && copiedStroke.id !== origStroke.id,
                btnVisible: !!btnColor && !btnColor.classList.contains('hidden'),
                wrapBorder,
                origRgbBefore: [...origStroke.rgb],
                copiedRgbBefore: copiedStroke ? [...copiedStroke.rgb] : null,
                copiedId: copiedStroke ? copiedStroke.id : null,
            };
        }""")
        h.check("Lasso Duplicate creates independent stroke copy", lasso_color_res["copiedDistinct"])
        h.check("Lasso Color button is visible for selected ink strokes", lasso_color_res["btnVisible"])
        h.check(
            "Lasso layer select wrapper has no double border",
            lasso_color_res["wrapBorder"] == "0px",
            f"wrapBorder={lasso_color_res['wrapBorder']}",
        )
        pg.locator("#btnLassoColor").click()
        pg.wait_for_timeout(120)
        h.check("Clicking Lasso Color opens color palette popover", pg.locator("#lassoColorPopover").is_visible())
        pg.locator("#lassoColorPopover [data-lasso-color='#dc2626']").click()
        pg.wait_for_timeout(120)
        after_recolor = pg.evaluate("""async (copiedId) => {
            const { state } = await import('./js/core/state.js');
            const documentOps = await import('./js/core/document.js');
            const orig = state.strokes.find(s => s.id === 'lasso_orig_1');
            const copy = state.strokes.find(s => s.id === copiedId);
            const after = {
                origStayedWhite: orig && orig.rgb[0] === 1 && orig.rgb[1] === 1 && orig.rgb[2] === 1,
                copyIsRed: copy && copy.rgb[0] > 0.85 && copy.rgb[1] < 0.2 && copy.rgb[2] < 0.2,
                popHidden: document.getElementById('lassoColorPopover').classList.contains('hidden'),
            };
            documentOps.performUndo();
            after.undoRestoredWhite = copy && copy.rgb[0] === 1 && copy.rgb[1] === 1 && copy.rgb[2] === 1;
            documentOps.performRedo();
            after.redoRestoredRed = copy && copy.rgb[0] > 0.85 && copy.rgb[1] < 0.2 && copy.rgb[2] < 0.2;
            return after;
        }""", lasso_color_res["copiedId"])
        h.check(
            "Recoloring copied stroke turns copy red while original stays white, with undo/redo",
            after_recolor["origStayedWhite"]
            and after_recolor["copyIsRed"]
            and after_recolor["popHidden"]
            and after_recolor["undoRestoredWhite"]
            and after_recolor["redoRestoredRed"],
            f"res={after_recolor}",
        )

        h.check("Zero external network requests", len(external_requests) == 0, f"reqs={external_requests}")
        h.check("Zero page/console errors", len(h.errors) == 0, f"errors={h.errors}")

        passed = sum(1 for r in h.results if r)
        failed = len(h.results) - passed
        print(f"\nResults: {passed} passed, {failed} failed")
        return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(run_tests())
