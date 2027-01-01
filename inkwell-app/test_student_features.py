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

        # 1. Library Pinned Folder Bar visible on welcome view
        h.check("Library folder bar visible on Welcome shelf", pg.locator("#libraryFolderBar").is_visible())
        h.check("Pin Folder button visible on Welcome shelf", pg.locator("#btnLibPinFolder").is_visible())

        # Open a blank whiteboard cleanly through the real UI
        h.ensure_whiteboard_ready()

        # 2. Page Color defaults to 'normal' (WYSIWYG) and supports 'theme' (Match Theme)
        cur_rm = pg.evaluate("() => document.body.dataset.readingMode || 'normal'")
        h.check("Page Color defaults to WYSIWYG 'normal'", cur_rm == "normal", f"got '{cur_rm}'")
        pg.locator("#btnRailReadingMode").click(force=True)
        pg.wait_for_timeout(120)
        theme_swatch = pg.locator("#readingModePopover [data-reading-mode='theme']")
        h.check("Match Theme swatch visible in Page Color popover", theme_swatch.is_visible())
        theme_swatch.click()
        pg.wait_for_timeout(120)
        after_rm = pg.evaluate("() => document.body.dataset.readingMode")
        h.check("Clicking Match Theme sets readingMode='theme'", after_rm == "theme", f"got '{after_rm}'")
        pg.locator("#btnRailReadingMode").click(force=True)
        pg.wait_for_timeout(120)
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

        h.check("Zero external network requests", len(external_requests) == 0, f"reqs={external_requests}")
        h.check("Zero page/console errors", len(h.errors) == 0, f"errors={h.errors}")

        passed = sum(1 for r in h.results if r)
        failed = len(h.results) - passed
        print(f"\nResults: {passed} passed, {failed} failed")
        return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(run_tests())
