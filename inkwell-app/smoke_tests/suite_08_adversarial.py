"""Consolidated adversarial boundary & stress tests from legacy M1/M3 harnesses."""

from __future__ import annotations

import math

from .harness import SmokeHarness

NAME = "adversarial"


def run(h: SmokeHarness) -> None:
    """Execute consolidated adversarial checks across input, text selection, zoom, tools & overlays."""
    pg = h.pg
    check = h.check

    print("\n=== T46 Consolidated Adversarial Boundaries & Stress ===", flush=True)

    # 1. Spacebar chatter, repeated keydowns, blur cancellation, Hold >=350ms revert, & Space+'E' interleaving
    space_res = pg.evaluate("""(async () => {
      const { state } = await import('./js/core/state.js');
      const { commands } = await import('./js/core/commands.js');
      const toolManager = await import('./js/tools/tool-manager.js');

      await commands.execute('tool.select', 'highlighter');
      await commands.execute('tool.select', 'pen');
      toolManager.cancelSpringKeys();

      // 20 rapid Space taps should keep alternating valid non-pan tools
      for (let i = 0; i < 20; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
      }
      const after20Taps = state.activeTool;

      // Repeated keydowns without keyup must not corrupt spaceToolBefore; blur restores cleanly
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      for (let i = 0; i < 5; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', repeat: true, bubbles: true }));
      }
      const duringRepeat = state.activeTool;
      window.dispatchEvent(new Event('blur'));
      const afterBlur = state.activeTool;

      // Space inside focused <input> is ignored
      const inp = document.createElement('input');
      document.body.appendChild(inp);
      inp.focus();
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
      const afterInputSpace = state.activeTool;
      inp.remove();

      // Spring 'E' + Space interleaving returns to non-pan tool
      await commands.execute('tool.select', 'pen');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', bubbles: true }));
      const eDown = state.activeTool;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      const spaceAndE = state.activeTool;
      window.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'e', code: 'KeyE', bubbles: true }));
      const afterBothUp = state.activeTool;
      toolManager.cancelSpringKeys();

      return { after20Taps, duringRepeat, afterBlur, afterInputSpace, eDown, spaceAndE, afterBothUp };
    })()""")
    check("spacebar chatter, repeat/blur recovery, input isolation, and 'E'+Space interleaving hold invariants",
          space_res["after20Taps"] == "pen"
          and space_res["duringRepeat"] == "pan"
          and space_res["afterBlur"] == "pen"
          and space_res["afterInputSpace"] == "pen"
          and space_res["eDown"] == "eraser"
          and space_res["spaceAndE"] == "pan"
          and space_res["afterBothUp"] != "pan",
          f"res={space_res}")

    # 2. Text selection adversarial cases: empty page, single-char, reverse drag, OOB clamping, IPC failure
    text_res = pg.evaluate("""(async () => {
      const { state } = await import('./js/core/state.js');
      const textSel = await import('./js/workspace/text-selection.js');

      const origTextData = state.pageTextData;
      const origInvoke = window.__TAURI__.core.invoke;
      try {
        // Empty page
        state.pageTextData = { 0: { page_index: 0, text: '', lines: [], chars: [] } };
        const emptyHit = textSel.findCharAndOffsetAtPageCoord(0, 100, 100);
        const emptySel = textSel.computeTextSelectionRanges(0, 0, 1);
        const emptyWord = textSel.expandSelectionToWord(0, 0);

        // Single character page
        state.pageTextData = {
          0: {
            page_index: 0,
            text: 'Z',
            chars: [{ c: 'Z', char_index: 0, line_index: 0, rect: [50, 50, 62, 68] }],
            lines: [{ line_index: 0, page_index: 0, text: 'Z', start_char_index: 0, end_char_index: 1, rect: [50, 50, 62, 68], chars: [{ c: 'Z', char_index: 0, line_index: 0, rect: [50, 50, 62, 68] }] }],
          },
        };
        const singleHit = textSel.findCharAndOffsetAtPageCoord(0, 55, 58);
        const singleSel = textSel.computeTextSelectionRanges(0, 0, 0);
        const singleWord = textSel.expandSelectionToWord(0, 0);

        // Multi-line reverse drag + out-of-bounds clamping
        state.pageTextData = {
          0: {
            page_index: 0,
            text: 'AB\\nCD',
            chars: [
              { c: 'A', char_index: 0, line_index: 0, rect: [50, 50, 60, 66] },
              { c: 'B', char_index: 1, line_index: 0, rect: [60, 50, 70, 66] },
              { c: 'C', char_index: 2, line_index: 1, rect: [50, 80, 60, 96] },
              { c: 'D', char_index: 3, line_index: 1, rect: [60, 80, 70, 96] },
            ],
            lines: [
              { line_index: 0, page_index: 0, text: 'AB', start_char_index: 0, end_char_index: 2, rect: [50, 50, 70, 66], chars: [{ c: 'A', char_index: 0, line_index: 0, rect: [50, 50, 60, 66] }, { c: 'B', char_index: 1, line_index: 0, rect: [60, 50, 70, 66] }] },
              { line_index: 1, page_index: 0, text: 'CD', start_char_index: 2, end_char_index: 4, rect: [50, 80, 70, 96], chars: [{ c: 'C', char_index: 2, line_index: 1, rect: [50, 80, 60, 96] }, { c: 'D', char_index: 3, line_index: 1, rect: [60, 80, 70, 96] }] },
            ],
          },
        };
        const revSel = textSel.computeTextSelectionRanges(0, 2, 0);
        const oobLeft = textSel.findCharAndOffsetAtPageCoord(0, 5, 58, { maxDist: Infinity });
        const oobRight = textSel.findCharAndOffsetAtPageCoord(0, 400, 58, { maxDist: Infinity });
        const oobSheet = textSel.findCharAndOffsetAtPageCoord(999, 55, 58);

        // Simulated get_page_text_data IPC failure returns null cleanly
        delete state.pageTextData[0];
        if (state.pageTextLoading) delete state.pageTextLoading[0];
        window.__TAURI__.core.invoke = async (cmd, args) => {
          if (cmd === 'get_page_text_data') throw new Error('simulated failure');
          return await origInvoke(cmd, args);
        };
        const failedRes = await textSel.ensurePageTextData(0);

        return {
          emptyOk: emptyHit === null && emptySel === null && emptyWord === null,
          singleOk: singleHit?.char?.c === 'Z' && singleSel?.text === 'Z' && singleWord?.text === 'Z',
          revText: revSel ? revSel.text : null,
          revRects: revSel ? revSel.rects.length : 0,
          oobLeftChar: oobLeft?.char?.c,
          oobRightChar: oobRight?.char?.c,
          oobSheet,
          failedRes,
        };
      } finally {
        window.__TAURI__.core.invoke = origInvoke;
        state.pageTextData = origTextData;
        if (state.pageTextLoading) delete state.pageTextLoading[0];
      }
    })()""")
    check("empty/single-char/reverse/OOB text selection and IPC failure degrade safely",
          text_res["emptyOk"]
          and text_res["singleOk"]
          and text_res["revText"] == "AB\nC"
          and text_res["revRects"] == 2
          and text_res["oobLeftChar"] == "A"
          and text_res["oobRightChar"] == "B"
          and text_res["oobSheet"] is None
          and text_res["failedRes"] is None,
          f"res={text_res}")

    # 3. Zoom clamping [0.15, 10.0], fuzzing, screenToWorld/worldToScreen round-trip, & split zoom independence
    zoom_res = pg.evaluate("""(async () => {
      const { commands } = await import('./js/core/commands.js');
      const { state } = await import('./js/core/state.js');
      const vp = window.getViewport();
      const origZoom = vp.zoom;
      const origPanX = vp.panX;
      const origPanY = vp.panY;
      try {
        for (let i = 0; i < 40; i++) vp.zoomIn(null, 'left');
        const maxZ = vp.zoom;
        for (let i = 0; i < 60; i++) vp.zoomOut(null, 'left');
        const minZ = vp.zoom;

        for (const bad of [0, -5, 999, NaN, Infinity]) {
          vp.setZoom(bad, null, 'left');
        }
        const fuzzedZ = vp.zoom;

        let maxErr = 0;
        for (const z of [0.15, 1.0, 10.0]) {
          vp.setZoom(z, null, 'left');
          const [sx, sy] = vp.worldToScreen(123.5, 456.25, 'left');
          const [wx, wy] = vp.screenToWorld(sx, sy, 'left');
          maxErr = Math.max(maxErr, Math.hypot(wx - 123.5, wy - 456.25));
        }

        // Independent split-pane zoom
        if (!vp.splitMode) await commands.execute('view.toggleSplit');
        vp.setZoom(1.5, null, 'left');
        vp.setZoom(0.8, null, 'right');
        const leftZ = vp.zoom;
        const rightZ = vp.rightZoom;
        if (vp.splitMode) await commands.execute('view.toggleSplit');

        return { maxZ, minZ, fuzzedZ, maxErr, leftZ, rightZ, activeTool: state.activeTool };
      } finally {
        vp.setZoom(origZoom, null, 'left');
        vp.panX = origPanX;
        vp.panY = origPanY;
      }
    })()""")
    check("zoom clamps [0.15, 10.0], survives fuzzing, round-trips coords, and splits independently",
          0.15 <= zoom_res["minZ"] <= 0.2
          and 9.5 <= zoom_res["maxZ"] <= 10.0
          and math.isfinite(zoom_res["fuzzedZ"])
          and 0.1 <= zoom_res["fuzzedZ"] <= 16.0
          and zoom_res["maxErr"] < 1e-6
          and abs(zoom_res["leftZ"] - 1.5) < 1e-6
          and abs(zoom_res["rightZ"] - 0.8) < 1e-6,
          f"res={zoom_res}")

    # 4. 72-pair tool transition matrix, 100 rapid transitions, command palette wrap/fuzz, radial toggle
    ui_res = pg.evaluate("""(async () => {
      const { commands } = await import('./js/core/commands.js');
      const { state } = await import('./js/core/state.js');
      const toolManager = await import('./js/tools/tool-manager.js');
      const wet = document.getElementById('wet');

      const tools = ['pen', 'highlighter', 'eraser', 'lasso', 'textSelect', 'rect', 'ruler', 'laser', 'text'];
      let matrixOk = true;
      for (const a of tools) {
        for (const b of tools) {
          if (a === b) continue;
          toolManager.setTool(a);
          toolManager.setTool(b);
          if (state.activeTool !== b || state.lastActiveTool !== a) matrixOk = false;
        }
      }

      let rapidOk = true;
      const allTools = [...tools, 'pan'];
      for (let i = 0; i < 100; i++) {
        const t = allTools[(i * 7) % allTools.length];
        toolManager.setTool(t);
        if (state.activeTool !== t || !wet?.classList.contains(`tool-${t}`)) rapidOk = false;
      }

      // Command palette ArrowUp/ArrowDown wrapping & XSS query fuzzing
      await commands.execute('view.commandPalette');
      const input = document.getElementById('cmdPaletteInput');
      const list = document.getElementById('cmdPaletteResults');
      let fuzzOk = false;
      let wrapOk = false;
      if (input && list) {
        input.value = '<img src=x onerror=window.__xss=1>';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        fuzzOk = !window.__xss && !!document.getElementById('cmdPaletteModal');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const count = list.querySelectorAll('.cmd-item').length;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
        const wrappedUpIdx = Array.from(list.querySelectorAll('.cmd-item')).findIndex(el => el.classList.contains('selected'));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        const wrappedDownIdx = Array.from(list.querySelectorAll('.cmd-item')).findIndex(el => el.classList.contains('selected'));
        wrapOk = count > 1 && wrappedUpIdx === count - 1 && wrappedDownIdx === 0;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }

      // Radial menu rapid open/close via 'q' / Escape leaves clean closed state
      const radial = document.getElementById('radialMenu');
      for (let i = 0; i < 15; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', code: 'KeyQ', bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      }
      const radialHidden = !radial || radial.classList.contains('hidden');

      toolManager.setTool('pen');
      return { matrixOk, rapidOk, fuzzOk, wrapOk, radialHidden };
    })()""")
    check("72-pair tool matrix, 100 rapid switches, command palette wrap/XSS, and radial toggle hold",
          ui_res["matrixOk"]
          and ui_res["rapidOk"]
          and ui_res["fuzzOk"]
          and ui_res["wrapOk"]
          and ui_res["radialHidden"],
          f"res={ui_res}")
