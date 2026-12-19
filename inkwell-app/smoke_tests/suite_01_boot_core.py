"""Boot, tools, spacebar pan, text selection, page transactions, tool suite, and UI polish (T1-T4.7)."""

from __future__ import annotations

from .harness import SmokeHarness

NAME = 'boot_core'


def run(h: SmokeHarness) -> None:
    """Execute the boot_core smoke suite."""
    pg = h.pg
    check = h.check
    errors = h.errors
    URL = h.url

    # -------------------------------------------------------------
    # T1: Boot & ES Module Loading
    # -------------------------------------------------------------
    print("\n=== T1  Boot & ES Module Loading ===", flush=True)
    pg.goto(URL)
    pg.wait_for_timeout(500)

    check("page loads with no JS errors", not errors, str(errors[:2]))
    check("triple canvases initialized",
          pg.evaluate("!!(document.getElementById('tiles') && document.getElementById('dry') && document.getElementById('wet'))"))
    check("stage element mounted",
          pg.evaluate("document.getElementById('stage').clientWidth > 400"))
    check("Tauri invoke stub connected",
          pg.evaluate("!!(window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function')"))

    # Initialize a new whiteboard document if welcome overlay is active
    welcome_btn = pg.locator("#btnWelcomeNewNote")
    if welcome_btn.count() > 0 and welcome_btn.is_visible():
        welcome_btn.click()
        pg.wait_for_timeout(150)
        confirm_btn = pg.locator("#btnConfirmInsertPage")
        if confirm_btn.count() > 0 and confirm_btn.is_visible():
            confirm_btn.click()
        pg.wait_for_timeout(300)

    # -------------------------------------------------------------
    # T2: Tool Switching & State Machine
    # -------------------------------------------------------------
    print("\n=== T2  Tool Switching & State Machine ===", flush=True)
    tool_buttons = [
        ('btnDockPen', 'pen'),
        ('btnDockHighlighter', 'highlighter'),
        ('btnDockEraser', 'eraser'),
        ('btnDockLasso', 'lasso'),
        ('btnDockTextSelect', 'textSelect'),
        ('btnDockShapes', 'rect'),
        ('btnDockText', 'text'),
        ('btnDockLaser', 'laser'),
        ('btnDockPan', 'pan'),
    ]
    tool_switch_ok = True
    for btn_id, expected_tool in tool_buttons:
        btn = pg.locator(f"#{btn_id}")
        if btn.count() != 1:
            tool_switch_ok = False
            check(f"dock button #{btn_id} exists", False, f"found count={btn.count()}")
            continue
        btn.click(force=True)
        pg.wait_for_timeout(40)
        active = pg.evaluate("window.state.activeTool")
        has_active_cls = pg.evaluate(f"document.getElementById('{btn_id}').classList.contains('active')")
        if str(active).lower() != expected_tool.lower() or not has_active_cls:
            tool_switch_ok = False
            check(f"tool switch to {expected_tool}", False, f"actual={active}, hasClass={has_active_cls}")
    if tool_switch_ok:
        check("all 9 dock tools toggle with correct state machine mapping and active CSS class", True)

    # Tool history tracking verification
    pg.evaluate("window.toolManager.setTool('pen')")
    pen_cursor = pg.evaluate("window.getComputedStyle(document.getElementById('wet')).cursor")
    check("getComputedStyle(#wet.tool-pen).cursor uses scale-invariant (0, 0) tip hotspot", "0 0" in pen_cursor or "0px 0px" in pen_cursor, f"cursor={pen_cursor}")

    pg.evaluate("window.toolManager.setTool('highlighter')")
    last_act_1 = pg.evaluate("window.state.lastActiveTool")
    check("tool history tracks pen as lastActiveTool after switching to highlighter", last_act_1 == "pen", f"actual={last_act_1}")

    pg.evaluate("window.toolManager.setTool('eraser')")
    last_act_2 = pg.evaluate("window.state.lastActiveTool")
    check("tool history tracks highlighter as lastActiveTool after switching to eraser", last_act_2 == "highlighter", f"actual={last_act_2}")

    # -------------------------------------------------------------
    # T3: Spacebar Quick-Toggle & Hold-to-Pan
    # -------------------------------------------------------------
    print("\n=== T3  Spacebar Quick-Toggle & Hold-to-Pan ===", flush=True)
    # 1. Quick tap (<250ms) toggles between current tool (eraser) and last active tool (highlighter)
    pg.keyboard.down("Space")
    tool_during_space = pg.evaluate("window.state.activeTool")
    check("pressing Space engages pan mode", tool_during_space == "pan", f"tool={tool_during_space}")
    pg.wait_for_timeout(50)
    pg.keyboard.up("Space")
    pg.wait_for_timeout(50)
    tool_after_tap = pg.evaluate("window.state.activeTool")
    check("quick-tap Space (<250ms) toggles to last active tool (highlighter)", tool_after_tap == "highlighter", f"tool={tool_after_tap}")

    # Second quick tap toggles back to eraser
    pg.keyboard.down("Space")
    pg.wait_for_timeout(50)
    pg.keyboard.up("Space")
    pg.wait_for_timeout(50)
    tool_after_second_tap = pg.evaluate("window.state.activeTool")
    check("second quick-tap Space toggles back to previous tool (eraser)", tool_after_second_tap == "eraser", f"tool={tool_after_second_tap}")

    # 2. Hold Space (>=250ms) and pan canvas
    box = pg.locator("#wet").bounding_box()
    cx, cy = box["x"] + 300, box["y"] + 300
    init_pan_x = pg.evaluate("window.getViewport().panX")

    pg.keyboard.down("Space")
    pg.wait_for_timeout(100)
    pg.mouse.move(cx, cy)
    pg.mouse.down()
    pg.mouse.move(cx - 100, cy)
    pg.mouse.up()
    pg.wait_for_timeout(100)
    panned_pan_x = pg.evaluate("window.getViewport().panX")
    check("dragging during Space hold updates viewport pan coordinates", panned_pan_x != init_pan_x, f"init={init_pan_x} panned={panned_pan_x}")

    pg.keyboard.up("Space")
    pg.wait_for_timeout(50)
    tool_after_hold_pan = pg.evaluate("window.state.activeTool")
    check("releasing Space after pan reverts tool to eraser", tool_after_hold_pan == "eraser", f"tool={tool_after_hold_pan}")

    # 3. Left-click drag in Pan mode updates viewport pan
    pg.evaluate("window.toolManager.setTool('pan')")
    cur_pan_x = pg.evaluate("window.getViewport().panX")
    pg.mouse.move(cx, cy)
    pg.mouse.down()
    pg.mouse.move(cx + 80, cy)
    pg.mouse.up()
    pg.wait_for_timeout(50)
    moved_pan_x = pg.evaluate("window.getViewport().panX")
    check("left-click canvas drag in Pan mode updates viewport pan", moved_pan_x != cur_pan_x, f"cur={cur_pan_x} moved={moved_pan_x}")

    # -------------------------------------------------------------
    # T4: PDF Text Selection, Highlights & Clipboard
    # -------------------------------------------------------------
    print("\n=== T4  PDF Text Selection, Highlights & Clipboard ===", flush=True)
    pg.locator("#btnDockTextSelect").click(force=True)
    pg.wait_for_timeout(50)
    check("textSelect tool is active", pg.evaluate("window.state.activeTool === 'textSelect'"))

    # Preload page text data in state
    pg.evaluate("import('./js/workspace/text-selection.js').then(ts => ts.ensurePageTextData(0))")
    pg.wait_for_timeout(100)

    # Compute screen coordinates for text on page 0 and drag select
    screen_pt = pg.evaluate("""
    (() => {
      const vp = window.getViewport();
      const pl = vp.getPageLayout(0);
      const s0 = vp.worldToScreen(pl.x + 55, pl.y + 60, 'left');
      const s1 = vp.worldToScreen(pl.x + 160, pl.y + 60, 'left');
      const stageRect = document.getElementById('wet').getBoundingClientRect();
      return {
        x0: stageRect.left + s0[0],
        y0: stageRect.top + s0[1],
        x1: stageRect.left + s1[0],
        y1: stageRect.top + s1[1]
      };
    })()
    """)
    pg.mouse.move(screen_pt["x0"], screen_pt["y0"])
    pg.mouse.down()
    pg.wait_for_timeout(50)
    pg.mouse.move(screen_pt["x1"], screen_pt["y1"])
    pg.wait_for_timeout(50)
    pg.mouse.up()
    pg.wait_for_timeout(100)

    has_sel = pg.evaluate("!!(window.state.textSelection && window.state.selectedTextString)")
    drag_text = pg.evaluate("window.state.selectedTextString || ''")
    check("canvas drag selection creates selection range and rects", has_sel and len(drag_text) > 0, f"text='{drag_text}'")

    pop_visible = pg.evaluate("!document.getElementById('textSelectionPopover').classList.contains('hidden')")
    check("selection popover appears with Copy button", pop_visible and pg.locator("#btnTextCopy").count() == 1)

    # Copy via Ctrl+C shortcut
    pg.keyboard.press("Control+c")
    pg.wait_for_timeout(100)
    copied = pg.evaluate("navigator.clipboard.readText()")
    check("Ctrl+C / clipboard copy copies selected text accurately", copied == drag_text and len(copied) > 0, f"copied='{copied}'")

    # Multi-line character indexing is respected across line breaks
    pg.evaluate("""
    import('./js/workspace/text-selection.js').then(async ts => {
      await ts.ensurePageTextData(0);
      const sel = ts.computeTextSelectionRanges(0, 0, 16);
      window.state.textSelection = sel;
      window.state.selectedTextString = sel ? sel.text : '';
    })
    """)
    pg.wait_for_timeout(100)
    sel_text = pg.evaluate("window.state.selectedTextString")
    check("multi-line character indexing is respected across line breaks",
          "Hello InkWell" in sel_text and "Sec" in sel_text, f"selected='{sel_text}'")

    # Word expansion boundary checking (multi-line isolation)
    word_expand_res = pg.evaluate("""
    import('./js/workspace/text-selection.js').then(async ts => {
      await ts.ensurePageTextData(0);
      const w0 = ts.expandSelectionToWord(0, 0);
      const w1 = ts.expandSelectionToWord(0, 8);
      const w2 = ts.expandSelectionToWord(0, 14);
      return {
        w0: w0 ? w0.text : '',
        w1: w1 ? w1.text : '',
        w2: w2 ? w2.text : ''
      };
    })
    """)
    check("expandSelectionToWord isolates word boundaries without bleeding across lines",
          word_expand_res["w0"] == "Hello" and word_expand_res["w1"] == "InkWell" and word_expand_res["w2"] == "Second",
          f"w0='{word_expand_res.get('w0')}', w1='{word_expand_res.get('w1')}', w2='{word_expand_res.get('w2')}'")

    # T4.1: Escape key dismisses text selection and closes popover
    pg.keyboard.press("Escape")
    pg.wait_for_timeout(50)
    esc_cleared = pg.evaluate("!window.state.textSelection && !window.state.selectedTextString && document.getElementById('textSelectionPopover').classList.contains('hidden')")
    check("Escape key dismisses text selection and closes popover", esc_cleared)

    # T4.2: Single click without drag does not leave a single-character selection trapped
    pg.mouse.move(screen_pt["x0"], screen_pt["y0"])
    pg.mouse.click(screen_pt["x0"], screen_pt["y0"])
    pg.wait_for_timeout(50)
    click_not_trapped = pg.evaluate("!window.state.textSelection && document.getElementById('textSelectionPopover').classList.contains('hidden')")
    check("single click deselects and does not leave trapped character selection", click_not_trapped)

    # T4.3: Switching tools away from textSelect clears selection and hides popover
    pg.mouse.move(screen_pt["x0"], screen_pt["y0"])
    pg.mouse.down()
    pg.mouse.move(screen_pt["x1"], screen_pt["y1"])
    pg.mouse.up()
    pg.wait_for_timeout(50)
    pg.locator("#btnDockPen").click()
    pg.wait_for_timeout(50)
    tool_switch_cleared = pg.evaluate("window.state.activeTool === 'pen' && !window.state.textSelection && document.getElementById('textSelectionPopover').classList.contains('hidden')")
    check("switching tool away from textSelect clears selection and hides popover", tool_switch_cleared)
    pg.locator("#btnDockTextSelect").click()
    pg.wait_for_timeout(50)

    # -------------------------------------------------------------
    # T4.4: Plan 073 Precision Text Selection & Markup Annotations
    # -------------------------------------------------------------
    # 1. Clicking outside margin returns null without false-snapping
    margin_hit = pg.evaluate("""
    import('./js/workspace/text-selection.js').then(async ts => {
      await ts.ensurePageTextData(0);
      const hitRight = ts.findCharAndOffsetAtPageCoord(0, 350, 60);
      const hitBelow = ts.findCharAndOffsetAtPageCoord(0, 100, 150);
      return { hitRight, hitBelow };
    })
    """)
    check("margin click outside text bounds returns null without false-snapping",
          margin_hit["hitRight"] is None and margin_hit["hitBelow"] is None,
          f"res={margin_hit}")

    # 2. Cross-page selection ranges spanning sheet 0 and sheet 1
    cross_page_sel = pg.evaluate("""
    import('./js/workspace/text-selection.js').then(async ts => {
      await ts.ensurePageTextData(0);
      await ts.ensurePageTextData(1);
      const sel = ts.computeTextSelectionRanges(0, 0, 5, 1);
      return {
        hasText: !!(sel && sel.text),
        sheet0Rects: sel ? sel.rects.filter(r => r.sheet === 0).length : 0,
        sheet1Rects: sel ? sel.rects.filter(r => r.sheet === 1).length : 0,
        text: sel ? sel.text : ''
      };
    })
    """)
    check("computeTextSelectionRanges across pages returns rects on both sheets",
          cross_page_sel["hasText"] and cross_page_sel["sheet0Rects"] > 0 and cross_page_sel["sheet1Rects"] > 0,
          f"res={cross_page_sel}")

    # 3. Text markup buttons visible, functional, and undoable
    markup_res = pg.evaluate("""
    import('./js/workspace/text-selection.js').then(async ts => {
      await ts.ensurePageTextData(0);
      const sel = ts.computeTextSelectionRanges(0, 0, 10, 0);
      window.state.textSelection = sel;
      window.state.selectedTextString = sel ? sel.text : '';

      const btnHi = document.getElementById('btnTextHighlight');
      const btnUnder = document.getElementById('btnTextUnderline');
      const btnStrike = document.getElementById('btnTextStrikethrough');

      const buttonsVisible = !btnHi.classList.contains('hidden') &&
                             !btnUnder.classList.contains('hidden') &&
                             !btnStrike.classList.contains('hidden');

      const initialStrokes = (window.state.strokes || []).filter(s => !s.deleted).length;

      // Apply highlight
      window.applyTextSelectionMarkup('highlight');
      const strokesAfterHi = (window.state.strokes || []).filter(s => !s.deleted);
      const hiCount = strokesAfterHi.length - initialStrokes;
      const lastStroke = strokesAfterHi[strokesAfterHi.length - 1];

      // Undo
      const doc = await import('./js/core/document.js');
      doc.performUndo();
      const strokesAfterUndo = (window.state.strokes || []).filter(s => !s.deleted).length;

      return {
        buttonsVisible,
        hiCreated: hiCount > 0,
        strokeKind: lastStroke ? lastStroke.kind : null,
        undoSuccess: strokesAfterUndo === initialStrokes
      };
    })
    """)
    check("text markup buttons visible, generate vector strokes, and undo cleanly",
          markup_res["buttonsVisible"] and markup_res["hiCreated"] and
          markup_res["strokeKind"] == 'highlighter' and markup_res["undoSuccess"],
          f"res={markup_res}")

    # 4. Multi-line search match partitioning
    search_partition_res = pg.evaluate("""
    import('./js/ui/drawers.js').then(async drawers => {
      const searchRects = await drawers.buildSearchRects('llSec', [{ page_index: 0, snippet: 'llSec' }]);
      return {
        count: searchRects.length,
        lines: searchRects.map(r => r.lineIndex)
      };
    })
    """)
    check("buildSearchRects partitions multi-line hits into multiple per-line rects",
          search_partition_res["count"] == 2 and search_partition_res["lines"] == [0, 1],
          f"res={search_partition_res}")

    # -------------------------------------------------------------
    # T4.5: Plan 074 Undoable Page Transactions & Bookmark Durability
    # -------------------------------------------------------------
    print("\n=== T4.5 Plan 074 Undoable Page Transactions & Bookmark Durability ===", flush=True)
    page_ops_undo_res = pg.evaluate("""
    import('./js/core/document.js').then(async doc => {
      const origPages = window.state.pageInfos.length;

      // 1. Insert page & undo/redo
      const insertedIdx = doc.insertPageAtIndex(1, { page_index: 1, width_pt: 500, height_pt: 700 });
      const pagesAfterInsert = window.state.pageInfos.length;
      doc.performUndo();
      const pagesAfterUndoInsert = window.state.pageInfos.length;
      doc.performRedo();
      const pagesAfterRedoInsert = window.state.pageInfos.length;

      // Clean up the inserted page so we're back to origPages
      doc.performUndo();

      // 2. Delete page & undo/redo
      // Insert a dummy page first so we don't violate single page constraint
      doc.insertPageAtIndex(1, { page_index: 1, width_pt: 500, height_pt: 700 }, { recordHistory: false });
      const countBeforeDelete = window.state.pageInfos.length;
      doc.deletePageAtIndex(1);
      const countAfterDelete = window.state.pageInfos.length;
      doc.performUndo();
      const countAfterUndoDelete = window.state.pageInfos.length;
      doc.performRedo();
      const countAfterRedoDelete = window.state.pageInfos.length;

      // 3. Reorder page & undo/redo
      // We have countAfterRedoDelete pages. Let's insert another to have at least 2 pages.
      if (window.state.pageInfos.length < 2) {
        doc.insertPageAtIndex(1, { page_index: 1, width_pt: 500, height_pt: 700 }, { recordHistory: false });
      }
      window.state.pageInfos[0].tag = 'page0';
      window.state.pageInfos[1].tag = 'page1';
      doc.reorderPageAtIndex(0, 1);
      const orderAfterReorder = [window.state.pageInfos[0].tag, window.state.pageInfos[1].tag];
      doc.performUndo();
      const orderAfterUndoReorder = [window.state.pageInfos[0].tag, window.state.pageInfos[1].tag];
      doc.performRedo();
      const orderAfterRedoReorder = [window.state.pageInfos[0].tag, window.state.pageInfos[1].tag];

      // Clean up back to origPages
      while (window.state.pageInfos.length > origPages) {
        window.state.pageInfos.pop();
      }

      return {
        pagesAfterInsert,
        pagesAfterUndoInsert,
        pagesAfterRedoInsert,
        origPages,
        countBeforeDelete,
        countAfterDelete,
        countAfterUndoDelete,
        countAfterRedoDelete,
        orderAfterReorder,
        orderAfterUndoReorder,
        orderAfterRedoReorder
      };
    })
    """)
    check("page operations insert, delete, and reorder support full undo/redo transactions",
          page_ops_undo_res["pagesAfterInsert"] == page_ops_undo_res["origPages"] + 1 and
          page_ops_undo_res["pagesAfterUndoInsert"] == page_ops_undo_res["origPages"] and
          page_ops_undo_res["pagesAfterRedoInsert"] == page_ops_undo_res["origPages"] + 1 and
          page_ops_undo_res["countAfterDelete"] == page_ops_undo_res["countBeforeDelete"] - 1 and
          page_ops_undo_res["countAfterUndoDelete"] == page_ops_undo_res["countBeforeDelete"] and
          page_ops_undo_res["countAfterRedoDelete"] == page_ops_undo_res["countBeforeDelete"] - 1 and
          page_ops_undo_res["orderAfterReorder"] == ["page1", "page0"] and
          page_ops_undo_res["orderAfterUndoReorder"] == ["page0", "page1"] and
          page_ops_undo_res["orderAfterRedoReorder"] == ["page1", "page0"],
          f"res={page_ops_undo_res}")

    bookmark_serialize_res = pg.evaluate("""
    import('./js/core/ipc.js').then(async ipc => {
      window.state.bookmarks = [
        { id: 'bm_test_1', page: 0, label: 'Intro Page', createdAt: 123456789 },
        { id: 'bm_test_2', page: 1, label: 'Summary', createdAt: 987654321 }
      ];

      let capturedPayload = null;
      const originalInvoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (cmd, args) => {
        if (cmd === 'save_pdf' || cmd === 'save_pdf_dialog') {
          capturedPayload = args;
          return { success: true };
        }
        return originalInvoke ? originalInvoke(cmd, args) : null;
      };

      try {
        await ipc.savePdf('dummy_test_path.pdf');
      } finally {
        window.__TAURI__.core.invoke = originalInvoke;
      }

      return {
        captured: !!capturedPayload,
        bookmarkCount: capturedPayload && capturedPayload.bookmarks ? capturedPayload.bookmarks.length : 0,
        firstBm: capturedPayload && capturedPayload.bookmarks ? capturedPayload.bookmarks[0] : null
      };
    })
    """)
    check("savePdf serializes state.bookmarks correctly to backend IPC payload",
          bookmark_serialize_res["captured"] and bookmark_serialize_res["bookmarkCount"] == 2 and
          bookmark_serialize_res["firstBm"]["label"] == "Intro Page",
          f"res={bookmark_serialize_res}")

    # -------------------------------------------------------------
    # T4.6: Plan 075 Tool Suite (Text Note Editing, Arrow & Triangle Shapes, Page Rotation)
    # -------------------------------------------------------------
    print("\n=== T4.6 Plan 075 Tool Suite (Text Notes, Shapes & Page Rotation) ===", flush=True)
    tool_suite_res = pg.evaluate("""
    Promise.all([
      import('./js/tools/text.js'),
      import('./js/tools/shapes.js'),
      import('./js/core/document.js')
    ]).then(async ([textTool, shapesTool, docOps]) => {
      // 1. Text tool: clicking existing note does not duplicate
      if (!window.state.textObjects) window.state.textObjects = [];
      const testNote = {
        id: 'txt_test_suite_1',
        sheet: 0,
        x: 100,
        y: 100,
        text: 'Hello InkWell',
        fontSize: 16,
        color: '#141724',
        bold: false,
        italic: false,
        width: 140,
        height: 32,
        deleted: false
      };
      window.state.textObjects.push(testNote);
      const noteCountBefore = window.state.textObjects.filter(t => !t.deleted).length;

      const mockViewport = {
        worldToPage: (x, y) => ({ sheet: 0, pageX: x, pageY: y }),
        getPageLayout: (sheet) => ({ x: 0, y: 0, w: 612, h: 792, sheet }),
        worldToScreen: (wx, wy, pane) => [wx, wy],
        pageToScreen: (px, py, pane) => [px, py],
        zoom: 1.0
      };

      // Click on the existing note
      textTool.onTextToolClick({ clientX: 110, clientY: 110 }, [110, 110], 'left', mockViewport);
      const noteCountAfter = window.state.textObjects.filter(t => !t.deleted).length;
      const editorVisible = !document.getElementById('inlineTextEditor').classList.contains('hidden');
      const editorText = document.getElementById('inlineTextarea') ? document.getElementById('inlineTextarea').value : '';
      textTool.cancelEditing();

      // 2. Shapes: arrow and triangle commit valid strokes
      if (!window.state.strokes) window.state.strokes = [];
      const strokesCountBefore = (window.state.strokes || []).filter(s => !s.deleted).length;

      // Draw arrow
      window.state.shapeKind = 'arrow';
      window.state.shapeStart = [50, 50];
      window.state.shapeEnd = [150, 150];
      shapesTool.onShapeUp({}, mockViewport);

      // Draw triangle
      window.state.shapeKind = 'triangle';
      window.state.shapeStart = [200, 200];
      window.state.shapeEnd = [300, 300];
      shapesTool.onShapeUp({}, mockViewport);

      const strokesCountAfter = (window.state.strokes || []).filter(s => !s.deleted).length;

      // 3. Page rotate: rotatePageAtIndex rotates dimensions and stroke points
      const origW = window.state.pageInfos[0].width_pt;
      const origH = window.state.pageInfos[0].height_pt;
      const dummyStroke = {
        id: 'stroke_rotate_test',
        sheet: 0,
        kind: 'pen',
        rgb: [1, 0, 0],
        cssColor: '#ff0000',
        base_width: 2,
        points: [{ x: 10, y: 20, p: 0.8, w: 2 }],
        color: '#ff0000',
        width: 2,
        deleted: false
      };
      window.state.strokes.push(dummyStroke);

      docOps.rotatePageAtIndex(0, true);
      const rotW = window.state.pageInfos[0].width_pt;
      const rotH = window.state.pageInfos[0].height_pt;
      const rotPoint = { ...dummyStroke.points[0] };

      docOps.performUndo();
      const undoW = window.state.pageInfos[0].width_pt;
      const undoH = window.state.pageInfos[0].height_pt;
      const undoPoint = { ...dummyStroke.points[0] };

      // Clean up test objects so subsequent tests run on clean slate
      window.state.textObjects = (window.state.textObjects || []).filter(t => t.id !== 'txt_test_suite_1');
      window.state.strokes = (window.state.strokes || []).filter(s => s.id !== 'stroke_rotate_test');

      return {
        noteCountBefore,
        noteCountAfter,
        editorVisible,
        editorText,
        shapesAdded: strokesCountAfter - strokesCountBefore,
        origW,
        origH,
        rotW,
        rotH,
        rotPoint,
        undoW,
        undoH,
        undoPoint
      };
    })
    """)
    check("text tool edits existing note without duplicating notes",
          tool_suite_res["noteCountBefore"] == tool_suite_res["noteCountAfter"] and
          tool_suite_res["editorVisible"] and tool_suite_res["editorText"] == "Hello InkWell",
          f"res={tool_suite_res}")
    check("shapes tool successfully commits arrow and triangle vector strokes",
          tool_suite_res["shapesAdded"] == 2,
          f"added={tool_suite_res['shapesAdded']}")
    check("rotatePageAtIndex rotates page dimensions and stroke geometry with undo",
          tool_suite_res["rotW"] == tool_suite_res["origH"] and
          tool_suite_res["rotH"] == tool_suite_res["origW"] and
          abs(tool_suite_res["rotPoint"]["x"] - (tool_suite_res["origH"] - 20)) < 1e-4 and
          abs(tool_suite_res["rotPoint"]["y"] - 10) < 1e-4 and
          tool_suite_res["undoW"] == tool_suite_res["origW"] and
          tool_suite_res["undoH"] == tool_suite_res["origH"] and
          abs(tool_suite_res["undoPoint"]["x"] - 10) < 1e-4 and
          abs(tool_suite_res["undoPoint"]["y"] - 20) < 1e-4,
          f"res={tool_suite_res}")

    # -------------------------------------------------------------
    # T4.7: Plan 076 UI Polish, Customizable Shortcuts & Dark Reading Mode
    # -------------------------------------------------------------
    print("\n=== T4.7 Plan 076 UI Polish, Shortcuts & Reading Mode ===", flush=True)

    # 1. Ctrl+F opens search drawer
    pg.keyboard.press("Control+f")
    pg.wait_for_timeout(100)
    search_drawer_open = pg.evaluate("!document.getElementById('drawerSearch').classList.contains('hidden')")
    check("Ctrl+F shortcut opens Search drawer", search_drawer_open)
    pg.evaluate("window.drawers.closeDrawer()")
    pg.wait_for_timeout(50)

    # 2. openGoToPageModal sets total display and max
    goto_modal_res = pg.evaluate("""
    (() => {
      window.toolbar.openGoToPageModal();
      const modalVisible = !document.getElementById('goToPageModal').classList.contains('hidden');
      const totalDisplay = document.getElementById('goToPageTotalDisplay') ? document.getElementById('goToPageTotalDisplay').textContent : '';
      const inputMax = document.getElementById('goToPageInput') ? document.getElementById('goToPageInput').max : '';
      const pageCount = window.state.pageInfos ? window.state.pageInfos.length : 1;
      window.toolbar.closeGoToPageModal();
      return { modalVisible, totalDisplay, inputMax, expected: String(pageCount) };
    })()
    """)
    check("openGoToPageModal sets #goToPageTotalDisplay and input.max to pageInfos.length",
          goto_modal_res["modalVisible"] and
          goto_modal_res["totalDisplay"] == goto_modal_res["expected"] and
          goto_modal_res["inputMax"] == goto_modal_res["expected"],
          f"res={goto_modal_res}")

    # 3. Customizable shortcuts persistence and rebinding
    rebind_res = pg.evaluate("""
    (() => {
      const origShortcut = window.commands.get('tool.pen')?.shortcut;
      window.commands.setCommandShortcut('tool.pen', 'Ctrl+Shift+Alt+P');
      const stored = localStorage.getItem('inkwell.keymap');
      const storedObj = stored ? JSON.parse(stored) : {};
      const newShortcutInReg = window.commands.get('tool.pen')?.shortcut;

      // Revert back so we don't pollute other tests
      window.commands.setCommandShortcut('tool.pen', origShortcut);
      window.commands.resetKeybindings();

      return {
        hasStored: Object.prototype.hasOwnProperty.call(storedObj, 'tool.pen'),
        storedVal: storedObj['tool.pen'],
        newShortcutInReg
      };
    })()
    """)
    check("setCommandShortcut persists keymap override to localStorage and CommandRegistry",
          rebind_res["hasStored"] and rebind_res["storedVal"] == "Ctrl+Shift+Alt+P" and
          rebind_res["newShortcutInReg"] == "Ctrl+Shift+Alt+P",
          f"res={rebind_res}")

    # 4. Generalized spring-loaded tool key (holding m > 220ms reverts to toolBefore)
    spring_key_res = pg.evaluate("""
    (() => {
      window.toolManager.setTool('pen');
      const beforeTool = window.state.activeTool; // 'pen'

      // Simulate holding 'm' for 300ms
      window.toolManager.handleSpringKeyDown('m');
      const activeDuringHold = window.state.activeTool; // 'highlighter'

      return new Promise(resolve => {
        setTimeout(() => {
          window.toolManager.handleSpringKeyUp('m');
          const activeAfterRelease = window.state.activeTool; // should revert to 'pen'
          resolve({ beforeTool, activeDuringHold, activeAfterRelease });
        }, 250);
      });
    })()
    """)
    check("holding spring key m > 220ms temporarily switches tool and reverts on release",
          spring_key_res["beforeTool"] == "pen" and
          spring_key_res["activeDuringHold"] == "highlighter" and
          spring_key_res["activeAfterRelease"] == "pen",
          f"res={spring_key_res}")

    # 5. Reading mode cycling and canvas classes
    reading_mode_res = pg.evaluate("""
    (() => {
      const tiles = document.getElementById('tiles');
      window.setReadingMode('normal');
      const normDark = tiles.classList.contains('reading-mode-dark');
      const normSepia = tiles.classList.contains('reading-mode-sepia');

      window.commands.execute('view.cycleReadingMode'); // normal -> dark
      const darkDark = tiles.classList.contains('reading-mode-dark');
      const darkSepia = tiles.classList.contains('reading-mode-sepia');

      window.commands.execute('view.cycleReadingMode'); // dark -> sepia
      const sepiaDark = tiles.classList.contains('reading-mode-dark');
      const sepiaSepia = tiles.classList.contains('reading-mode-sepia');

      window.commands.execute('view.cycleReadingMode'); // sepia -> normal
      const backDark = tiles.classList.contains('reading-mode-dark');
      const backSepia = tiles.classList.contains('reading-mode-sepia');

      return {
        normOk: !normDark && !normSepia,
        darkOk: darkDark && !darkSepia,
        sepiaOk: !sepiaDark && sepiaSepia,
        backOk: !backDark && !backSepia
      };
    })()
    """)
    check("view.cycleReadingMode cycles #tiles between normal, reading-mode-dark, and reading-mode-sepia",
          reading_mode_res["normOk"] and reading_mode_res["darkOk"] and
          reading_mode_res["sepiaOk"] and reading_mode_res["backOk"],
          f"res={reading_mode_res}")

