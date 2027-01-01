#!/usr/bin/env python3
"""Verify annotation dock geometry: true right-middle centering, zero overlap
with zoom/scroll controls, popover alignment, and free-drag with snapping."""

import pathlib
import shutil
import sys
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent
URL = (ROOT / "src" / "index.html").as_uri()


def rects_overlap(a, b, pad=0):
    return not (
        a["right"] + pad <= b["left"]
        or a["left"] - pad >= b["right"]
        or a["bottom"] + pad <= b["top"]
        or a["top"] - pad >= b["bottom"]
    )


def run_tests():
    passed = 0
    failed = 0

    def check(cond, msg):
        nonlocal passed, failed
        if cond:
            passed += 1
            print(f"  [PASS] {msg}", flush=True)
        else:
            failed += 1
            print(f"  [FAIL] {msg}", flush=True)

    print("\n=== Dock Positioning & Free-Drag Geometry Tests ===")
    with sync_playwright() as p:
        chrome_bin = shutil.which("chromium") or shutil.which("google-chrome-stable") or shutil.which("chrome")
        opts = {
            "headless": True,
            "args": [
                "--allow-file-access-from-files",
                "--force-device-scale-factor=1",
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage",
            ],
        }
        if chrome_bin:
            opts["executable_path"] = chrome_bin
        browser = p.chromium.launch(**opts)
        context = browser.new_context(viewport={"width": 1280, "height": 720})
        page = context.new_page()
        page.goto(URL, wait_until="domcontentloaded")
        page.wait_for_timeout(400)

        # Exit welcome mode so the stage, dock, zoom controls, and scroll btn are visible.
        page.evaluate("""() => {
          document.body.classList.remove('welcome-mode');
          const d = document.getElementById('welcomeDropzone');
          if (d) d.classList.add('hidden');
        }""")
        page.wait_for_timeout(150)

        def measure(sel):
            return page.evaluate("""(sel) => {
              const el = document.querySelector(sel);
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
            }""", sel)

        # 1. Right-middle centering and zero overlap with zoom/scroll-top/popover
        page.evaluate("""() => {
          const sel = document.getElementById('selectDockPosition');
          sel.value = 'right';
          sel.dispatchEvent(new Event('change'));
        }""")
        page.wait_for_timeout(200)
        stage = measure("#stage")
        dock = measure("#floatingDock")
        zoom = measure("#zoomControl")
        scroll_btn = measure("#btnScrollTop")
        check(
            abs(dock["cy"] - stage["cy"]) <= 6,
            f"right dock is vertically centered in stage (dock cy={dock['cy']:.1f}, stage cy={stage['cy']:.1f})",
        )
        check(
            stage["right"] - dock["right"] >= 16 and stage["right"] - dock["right"] <= 40,
            f"right dock hugs right edge cleanly (gap={stage['right'] - dock['right']:.1f}px)",
        )
        check(
            not rects_overlap(dock, zoom, pad=2),
            f"right dock does not overlap zoom control (dock right={dock['right']:.1f} left={dock['left']:.1f}, zoom right={zoom['right']:.1f})",
        )
        check(
            not rects_overlap(dock, scroll_btn, pad=2),
            f"right dock does not overlap scroll-to-top button",
        )

        # Check tool popover aligns vertically with right-middle dock
        page.evaluate("""() => {
          const pop = document.getElementById('propPopover');
          if (pop) pop.classList.remove('hidden');
        }""")
        page.wait_for_timeout(150)
        pop = measure("#propPopover")
        check(
            pop is not None and abs(pop["cy"] - dock["cy"]) <= 12,
            f"popover aligns with right-middle dock (pop cy={pop['cy']:.1f}, dock cy={dock['cy']:.1f})",
        )
        check(
            pop is not None and pop["right"] < dock["left"],
            f"popover sits cleanly to the left of right dock (pop right={pop['right']:.1f}, dock left={dock['left']:.1f})",
        )
        page.evaluate("""() => { document.getElementById('propPopover')?.classList.add('hidden'); }""")

        # 2. Free-drag from right dock to interior of stage -> stays floating
        handle = measure("#btnDockDragHandle")
        target_x = stage["left"] + stage["width"] * 0.42
        target_y = stage["top"] + stage["height"] * 0.30
        page.mouse.move(handle["cx"], handle["cy"])
        page.mouse.down()
        page.mouse.move(target_x, target_y, steps=10)
        page.mouse.up()
        page.wait_for_timeout(150)
        pos_after_free = page.evaluate("() => document.body.dataset.dockPosition")
        dock_free = measure("#floatingDock")
        check(
            pos_after_free == "free",
            f"dropping in stage interior sets data-dock-position='free' (got {pos_after_free!r})",
        )
        check(
            dock_free["width"] > dock_free["height"],
            f"free-floating dock is horizontal pill ({dock_free['width']:.0f}x{dock_free['height']:.0f})",
        )

        # 3. Drag free dock close to right edge -> shows snap-right preview and snaps to right-middle
        handle_free = measure("#btnDockDragHandle")
        page.mouse.move(handle_free["cx"], handle_free["cy"])
        page.mouse.down()
        page.mouse.move(stage["right"] - 14, stage["cy"], steps=12)
        preview_cls = page.evaluate("() => document.getElementById('dockSnapPreview')?.className || ''")
        preview_rect = measure("#dockSnapPreview")
        check(
            "snap-right" in preview_cls and "hidden" not in preview_cls,
            f"dragging near right edge shows snap-right preview ({preview_cls})",
        )
        check(
            preview_rect is not None and abs(preview_rect["cy"] - stage["cy"]) <= 6,
            f"snap-right preview is centered at right-middle (preview cy={preview_rect['cy']:.1f}, stage cy={stage['cy']:.1f})",
        )
        page.mouse.up()
        page.wait_for_timeout(150)
        pos_after_snap = page.evaluate("() => document.body.dataset.dockPosition")
        dock_snapped = measure("#floatingDock")
        check(
            pos_after_snap == "right" and abs(dock_snapped["cy"] - stage["cy"]) <= 6,
            f"dropping on snap-right snaps dock to right-middle (pos={pos_after_snap!r}, cy={dock_snapped['cy']:.1f})",
        )

        # 4. Left-middle dock check
        page.evaluate("""() => {
          const sel = document.getElementById('selectDockPosition');
          sel.value = 'left';
          sel.dispatchEvent(new Event('change'));
        }""")
        page.wait_for_timeout(150)
        dock_left = measure("#floatingDock")
        check(
            abs(dock_left["cy"] - stage["cy"]) <= 6 and dock_left["left"] - stage["left"] <= 30,
            f"left dock is vertically centered on left edge (cy={dock_left['cy']:.1f}, gap={dock_left['left'] - stage['left']:.1f}px)",
        )

        # 5. Double-click grip cycles edges cleanly
        handle_left = measure("#btnDockDragHandle")
        page.mouse.dblclick(handle_left["cx"], handle_left["cy"])
        page.wait_for_timeout(150)
        pos_after_dbl = page.evaluate("() => document.body.dataset.dockPosition")
        check(
            pos_after_dbl == "top",
            f"double-clicking grip cycles left -> top (got {pos_after_dbl!r})",
        )

        browser.close()

    print(f"Summary: {passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(run_tests())
