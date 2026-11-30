"""Latency HUD, parametric shapes, forms, canvas pages, first-run, fonts, sidecar lock, and waves 1B-2A (T32-T40)."""

from __future__ import annotations

from .harness import SmokeHarness

NAME = 'shapes_forms_waves'


def run(h: SmokeHarness) -> None:
    """Execute the shapes_forms_waves smoke suite."""
    pg = h.pg
    check = h.check

    # -------------------------------------------------------------
    # T32: Latency HUD and replay (Plan 094)
    # -------------------------------------------------------------
    print("\n=== T32 Latency HUD & Replay ===", flush=True)
    pg.evaluate("document.querySelectorAll('.modal-overlay').forEach(m => m.classList.add('hidden')); window.toolManager.setTool('pen')")
    pg.locator("#wet").focus() if pg.locator("#wet").count() else None
    pg.keyboard.press("Control+Shift+L")
    pg.wait_for_timeout(100)
    hud_on = pg.evaluate("""(() => ({
      shown: !!document.getElementById('latencyHud') && !document.getElementById('latencyHud').classList.contains('hidden'),
      enabled: window.__bezierLatency.latency.enabled,
    }))()""")
    rep = pg.evaluate("""(async () => {
      const before = window.state.strokes.length;
      const s = await window.__bezierReplay({ strokes: [{ samples: Array.from({ length: 40 }, (_, i) => [i * 4, 100 + Math.sin(i / 4) * 20, 0.5, i * 4]) }] }, { speed: 4 });
      return { drawn: s.inputToDraw.count, committed: window.state.strokes.length - before, p99: s.inputToDraw.p99 };
    })()""")
    pg.keyboard.press("Control+Shift+L")
    pg.wait_for_timeout(100)
    hud_off = pg.evaluate("""({ hidden: document.getElementById('latencyHud').classList.contains('hidden'),
      enabled: window.__bezierLatency.latency.enabled })""")
    check("Ctrl+Shift+L shows the latency HUD and turns instrumentation on, and off again",
          hud_on["shown"] and hud_on["enabled"] and hud_off["hidden"] and not hud_off["enabled"], f"on={hud_on} off={hud_off}")
    check("replayed pen input is drawn through the real router and measured",
          rep["drawn"] >= 30 and rep["committed"] == 1 and rep["p99"] is not None, f"res={rep}")
    pg.evaluate("window.documentOps.performUndo(); window.state.isDirty = false")

    # -------------------------------------------------------------
    # T33: Parametric shapes (Plan 095)
    # -------------------------------------------------------------
    print("\n=== T33 Parametric Shapes ===", flush=True)
    shape_res = pg.evaluate("""(async () => {
      const out = {};
      const shapesModel = await import('./js/core/shapes-model.js');
      const shapesTool = await import('./js/tools/shapes.js');
      const popovers = await import('./js/ui/popovers.js');
      const lasso = await import('./js/tools/lasso.js');
      const { getViewport } = await import('./js/app/viewport-ref.js');
      const stub = window.__inkwell_stub;
      const journal = [], saves = [];
      stub.journal_shape_mutation = async (a) => { journal.push(a); return true; };
      stub.save_pdf = async (a) => { saves.push(a); return a.outPathStr; };

      // 1. The canvas port draws exactly what the Rust writer draws.
      const fx = await (await fetch('../../inkwell/crates/inkwell-core/tests/golden/shape_paths.json')).json();
      let worst = 0, mismatches = [];
      const close = (a, b) => { const d = Math.abs(a - b); worst = Math.max(worst, d); return d < 1e-9; };
      for (const c of fx) {
        const sh = window.Ink.shapeOf(shapesModel.fromBackendShape(c.shape));
        const got = window.Ink.shapeOutline(sh);
        const ok = got.length === c.outline.length && got.every((cmd, i) => cmd[0] === c.outline[i][0]
          && cmd.slice(1).every((v, k) => close(v, c.outline[i][k + 1])));
        const heads = window.Ink.shapeArrowHeads(sh);
        const hok = heads.length === c.heads.length && heads.every((h, i) => h.every((q, j) => close(q[0], c.heads[i][j][0]) && close(q[1], c.heads[i][j][1])));
        const bb = window.Ink.shapeBbox(sh);
        const bok = bb.every((v, i) => close(v, c.bbox[i]));
        if (!ok || !hok || !bok) mismatches.push(c.shape.id);
      }
      out.crossCheck = { cases: fx.length, mismatches, worst };

      // 2. Every shape tool kind creates a shape (not a sampled stroke) and journals it.
      const vp = getViewport();
      const pl = vp.getPageLayout(0);
      window.documentOps.setDocument({ pageInfos: window.state.pageInfos, strokes: [], images: [], textObjects: [], bookmarks: [] });
      const kinds = ['rect', 'ellipse', 'triangle', 'line', 'arrow'];
      kinds.forEach((k, i) => {
        window.state.shapeKind = k;
        const x = pl.x + 60 + i * 90, y = pl.y + 80;
        shapesTool.onShapeDown({}, [x, y], 'left', vp);
        shapesTool.onShapeMove({}, [x + 70, y + 50], 'left', vp);
        shapesTool.onShapeUp({}, vp);
      });
      await new Promise(r => setTimeout(r, 30));
      const made = window.state.strokes.filter(s => s.shape);
      out.created = made.map(s => s.shape.kind);
      out.journalled = journal.filter(j => j.op === 'upsert').map(j => j.shape.kind);
      out.controlPoints = made.map(s => s.points.length);

      // 3. A click on a rect's outline selects it; restyle; undo; redo.
      const rect = made.find(s => s.shape.kind === 'rect');
      const [c, a] = rect.points;
      const hit = lasso.findObjectAtWorld(pl.x + a.x, pl.y + c.y, vp);
      out.hitOutline = !!hit && hit.item === rect;
      out.missCentreUnfilled = (lasso.findObjectAtWorld(pl.x + c.x, pl.y + c.y, vp, 2) || {}).item !== rect;
      window.toolManager.setTool('lasso');
      window.state.selectedStrokes = [rect];
      popovers.updateLassoSelectionPopover();
      const group = document.getElementById('lassoShapeStyle');
      out.styleShown = !group.classList.contains('hidden');
      out.arrowHiddenForRect = document.getElementById('btnShapeArrow').classList.contains('hidden');
      const before = journal.length;
      document.getElementById('btnShapeFill').click();
      document.getElementById('btnShapeDash').click();
      document.getElementById('btnShapeRound').click();
      await new Promise(r => setTimeout(r, 20));
      out.styled = Array.isArray(rect.shape.fill) && Array.isArray(rect.shape.dash) && rect.shape.cornerRadius > 0;
      out.styleJournalled = journal.length - before >= 3 && journal[journal.length - 1].shape.corner_radius > 0;
      out.hitInsideFilled = (lasso.findObjectAtWorld(pl.x + c.x, pl.y + c.y, vp, 2) || {}).item === rect;
      window.documentOps.performUndo();
      out.undoOne = rect.shape.cornerRadius === 0 && Array.isArray(rect.shape.dash);
      window.documentOps.performRedo();
      out.redo = rect.shape.cornerRadius > 0;

      // 4. A lasso move (drag inside the selection) maps the control points.
      const cx0 = rect.points[0].x;
      const journalBeforeMove = journal.length;
      const at = (wx, wy) => ({ world: [wx, wy], screen: vp.worldToScreen(wx, wy, 'left') });
      const p0 = at(pl.x + rect.points[0].x, pl.y + rect.points[0].y);
      const p1 = at(p0.world[0] + 25, p0.world[1]);
      const ev = (sx, sy, buttons) => ({ clientX: sx, clientY: sy, buttons, button: 0, pointerType: 'mouse', shiftKey: false });
      lasso.onLassoDown(ev(p0.screen[0], p0.screen[1], 1), p0.world, p0.screen, 'left', vp);
      lasso.onLassoMove(ev(p1.screen[0], p1.screen[1], 1), p1.world, p1.screen, 'left', vp);
      lasso.onLassoUp(ev(p1.screen[0], p1.screen[1], 0), vp);
      await new Promise(r => setTimeout(r, 30));
      out.moved = Math.abs(rect.points[0].x - (cx0 + 25)) < 1e-6 && rect.points[0].sk === 'rect';
      out.moveJournalled = journal.slice(journalBeforeMove).some(j => j.op === 'upsert' && j.shape.id === rect.id
        && Math.abs(j.shape.points[0][0] - (cx0 + 25)) < 1e-6);

      // 5. Partial erase removes a shape whole.
      window.state.eraserMode = 'partial';
      const tri = made.find(s => s.shape.kind === 'polygon');
      const eraser = await import('./js/tools/eraser.js');
      eraser.eraseStrokesAt([pl.x + tri.points[1].x, pl.y + tri.points[1].y], 'left', vp);
      out.erasedWhole = tri.deleted === true && !window.state.strokes.some(s => !s.deleted && s !== tri && s.shape && s.shape.kind === 'polygon');
      window.state.eraserMode = 'stroke';

      // 6. Save sends shapes as ShapeObjects, not strokes; reopen restores them.
      window.state.currentDocPath = '/tmp/shapes.pdf';
      await window.commands.execute('file.save');
      const p = saves[saves.length - 1] || {};
      out.savedShapes = (p.shapes || []).map(s => s.kind).sort();
      out.noShapeStrokes = (p.strokes || []).length === 0;
      const loading = await import('./js/app/document-loading.js');
      loading.handlePdfLoadResult('shapes.pdf', '/tmp/shapes.pdf', {
        page_infos: window.state.pageInfos, loaded_strokes: [], loaded_shapes: p.shapes, outline: [] });
      const back = window.state.strokes.filter(s => s.shape && !s.deleted);
      out.reopened = back.map(s => s.shape.kind).sort();
      const r2 = back.find(s => s.shape.kind === 'rect');
      out.reopenedStyle = !!r2 && Array.isArray(r2.shape.fill) && r2.shape.cornerRadius > 0 && r2.points[0].sk === 'rect';

      // 7. Endpoint vertex handle drag on arrow + undo; colour pickers; convert-to-shape command.
      const overlays = await import('./js/render/overlays.js');
      const arrow = back.find(s => s.shape.kind === 'arrow');
      window.state.selectedStrokes = [arrow];
      popovers.updateLassoSelectionPopover();
      const av1x0 = arrow.points[1].x, av1y0 = arrow.points[1].y;
      const vp0 = vp.worldToScreen(pl.x + av1x0, pl.y + av1y0, 'left');
      const vHandle = overlays.getSelectionHandleAt(vp0[0], vp0[1], window.state, vp, 'left');
      out.vertexHandleHit = !!vHandle && vHandle.name === 'vertex' && vHandle.vertexIndex === 1;
      const vp1 = at(pl.x + av1x0 + 30, pl.y + av1y0 + 15);
      lasso.onLassoDown(ev(vp0[0], vp0[1], 1), [pl.x + av1x0, pl.y + av1y0], vp0, 'left', vp);
      lasso.onLassoMove(ev(vp1.screen[0], vp1.screen[1], 1), vp1.world, vp1.screen, 'left', vp);
      lasso.onLassoUp(ev(vp1.screen[0], vp1.screen[1], 0), vp);
      await new Promise(r => setTimeout(r, 20));
      out.vertexMoved = Math.abs(arrow.points[1].x - (av1x0 + 30)) < 1e-6 && Math.abs(arrow.points[1].y - (av1y0 + 15)) < 1e-6;
      window.documentOps.performUndo();
      out.vertexUndo = Math.abs(arrow.points[1].x - av1x0) < 1e-6 && Math.abs(arrow.points[1].y - av1y0) < 1e-6;

      window.state.selectedStrokes = [r2];
      popovers.updateLassoSelectionPopover();
      const sCol = document.getElementById('inputShapeStrokeColor');
      const fCol = document.getElementById('inputShapeFillColor');
      sCol.value = '#ef4444'; sCol.dispatchEvent(new Event('change'));
      fCol.value = '#10b981'; fCol.dispatchEvent(new Event('change'));
      await new Promise(r => setTimeout(r, 20));
      out.colorPickersApplied = r2.rgb[0] > 0.85 && Array.isArray(r2.shape.fill) && r2.shape.fill[1] > 0.6;

      const fhPts = Array.from({ length: 12 }, (_, i) => ({ x: 40 + i * 10, y: 380, p: 0.5 }));
      const fh = window.documentOps.addStroke({ id: 'fh_line', kind: 'pen', rgb: [0, 0, 0], base_width: 2, sheet: 0, points: fhPts }, { recordHistory: true });
      window.state.selectedStrokes = [fh];
      await window.commands.execute('edit.convertToShape');
      await new Promise(r => setTimeout(r, 20));
      const converted = window.state.strokes.find(s => !s.deleted && s.shape && s.id !== fh.id && s.shape.kind === 'line' && !back.includes(s));
      out.convertedToShape = fh.deleted === true && !!converted;
      window.documentOps.performUndo();
      out.convertUndo = fh.deleted === false && converted && converted.deleted === true;

      const hlPts = Array.from({ length: 12 }, (_, i) => ({ x: 40 + i * 10, y: 410, p: 0.5 }));
      const hl = window.documentOps.addStroke({ id: 'hl_line', kind: 'highlighter', rgb: [0.98, 0.85, 0.25], base_width: 14, sheet: 0, points: hlPts }, { recordHistory: true });
      window.state.selectedStrokes = [hl];
      await window.commands.execute('edit.convertToShape');
      await new Promise(r => setTimeout(r, 20));
      const convertedHl = window.state.strokes.find(s => !s.deleted && s.shape && s.id !== hl.id && s.shape.kind === 'line' && !back.includes(s) && s !== converted);
      out.convertedHlTranslucent = !!convertedHl && convertedHl.shape.opacity > 0.2 && convertedHl.shape.opacity < 0.6;
      window.documentOps.performUndo();

      window.toolManager.setTool('pen');
      window.state.selectedStrokes = [];
      window.documentOps.setDocument({ pageInfos: window.state.pageInfos, strokes: [], images: [], textObjects: [], bookmarks: [] });
      window.state.isDirty = false;
      return out;
    })()""")
    s = shape_res
    check("canvas shape geometry matches the Rust writer for every fixture",
          s["crossCheck"]["cases"] == 8 and not s["crossCheck"]["mismatches"], f"cc={s['crossCheck']}")
    check("each shape tool kind creates a parametric shape and journals it",
          s["created"] == ["rect", "ellipse", "polygon", "line", "arrow"] and s["journalled"] == s["created"]
          and s["controlPoints"] == [3, 3, 3, 2, 2], f"res={s}")
    check("shapes are hit on their outline (and inside only when filled)",
          s["hitOutline"] and s["missCentreUnfilled"] and s["hitInsideFilled"], f"res={s}")
    check("selection popover offers shape styles; fill, dash and rounding apply and are journalled",
          s["styleShown"] and s["arrowHiddenForRect"] and s["styled"] and s["styleJournalled"], f"res={s}")
    check("each restyle is one undo step, and redo restores it", s["undoOne"] and s["redo"], f"res={s}")
    check("a lasso move maps a shape's control points and journals the shape",
          s["moved"] and s["moveJournalled"], f"res={s}")
    check("a partial erase removes a shape whole", s["erasedWhole"], f"res={s}")
    check("save sends shapes as ShapeObjects; reopening restores kind and style",
          s["savedShapes"] == ["arrow", "ellipse", "line", "rect"] and s["noShapeStrokes"]
          and s["reopened"] == ["arrow", "ellipse", "line", "rect"] and s["reopenedStyle"], f"res={s}")
    check("vertex handles reshape endpoints with undo; color pickers and convert-to-shape work",
          s["vertexHandleHit"] and s["vertexMoved"] and s["vertexUndo"]
          and s["colorPickersApplied"] and s["convertedToShape"] and s["convertUndo"]
          and s["convertedHlTranslucent"], f"res={s}")

    # -------------------------------------------------------------
    # T34: PDF form filling (Plan 096)
    # -------------------------------------------------------------
    print("\n=== T34 Form Filling ===", flush=True)
    form_res = pg.evaluate("""(async () => {
      const forms = await import('./js/workspace/forms.js');
      const { getViewport } = await import('./js/app/viewport-ref.js');
      const stub = window.__inkwell_stub;
      const sets = [];
      const W = (page, order, x, y, w, h, on_state = null) => ({ page, order, x, y, w, h, on_state });
      const F = (name, kind, value, widgets, extra = {}) => Object.assign({ name, kind, value, rendered_value: value, options: [],
        read_only: false, multiline: false, comb: false, max_len: null, quadding: 0, font_size: 10, color: [0, 0, 0], widgets }, extra);
      stub.get_form_fields = async () => ({ has_scripts: true, xfa: false, fields: [
        F('city', 'text', '', [W(0, 3, 300, 60, 150, 20)], { quadding: 1 }),
        F('name', 'text', 'Ada', [W(0, 1, 60, 60, 200, 20)]),
        F('agree', 'checkbox', 'Off', [W(0, 2, 60, 100, 12, 12, 'Yes')]),
        F('size', 'radio', 'Off', [W(0, 4, 60, 140, 12, 12, 'Small'), W(0, 5, 90, 140, 12, 12, 'Large')]),
        F('country', 'combo', 'de', [W(0, 6, 60, 180, 120, 18)], { options: [['bd', 'Bangladesh'], ['de', 'Germany']] }),
        F('id', 'text', 'fixed', [W(0, 7, 60, 220, 100, 18)], { read_only: true }),
      ] });
      stub.set_form_value = async (a) => { sets.push(a); return true; };
      const out = {};
      // T33 ended with a document load, whose deferred form load must not
      // land in the middle of this test
      await new Promise(r => setTimeout(r, 500));
      await forms.loadForm();
      const els = Array.from(document.querySelectorAll('#formLayer .form-field'));
      out.count = els.length;
      out.tabOrder = els.map(e => e.dataset.field);
      out.chip = !document.getElementById('formChip').classList.contains('hidden');
      out.scriptNotice = Array.from(document.querySelectorAll('.toast')).some(t => /uses scripts/.test(t.textContent));

      // text: type (incl. Bangla), commit on change; pending until saved
      const name = els.find(e => e.dataset.field === 'name');
      name.focus(); name.value = 'নমস্কার Ada'; name.dispatchEvent(new Event('input')); name.dispatchEvent(new Event('change')); name.blur();
      out.textSet = sets.at(-1) && sets.at(-1).name === 'name' && sets.at(-1).value === 'নমস্কার Ada' && typeof sets.at(-1).seq === 'number';
      out.pending = name.classList.contains('pending');
      out.centred = els.find(e => e.dataset.field === 'city').style.textAlign === 'center';

      // checkbox and radio
      const agree = els.find(e => e.dataset.field === 'agree');
      agree.click();
      out.checked = agree.getAttribute('aria-checked') === 'true' && sets.at(-1).value === 'Yes';
      const radios = els.filter(e => e.dataset.field === 'size');
      radios[1].click();
      out.radio = radios[1].getAttribute('aria-checked') === 'true' && radios[0].getAttribute('aria-checked') === 'false' && sets.at(-1).value === 'Large';
      out.toggleTarget = agree.getBoundingClientRect().width >= 44 && agree.getBoundingClientRect().height >= 44;

      // choice and read-only
      const country = els.find(e => e.dataset.field === 'country');
      country.value = 'bd'; country.dispatchEvent(new Event('change'));
      out.choice = sets.at(-1).name === 'country' && sets.at(-1).value === 'bd';
      out.readOnly = els.find(e => e.dataset.field === 'id').readOnly === true;

      // undo / redo (each journalled)
      window.documentOps.performUndo();
      await new Promise(r => setTimeout(r, 10));
      out.undo = country.value === 'de' && sets.at(-1).value === 'de';
      window.documentOps.performRedo();
      await new Promise(r => setTimeout(r, 10));
      out.redo = country.value === 'bd' && sets.at(-1).value === 'bd';

      // a save makes the rendering current: no more pending covers
      forms.noteSaved();
      // covers stay ~400 ms while the new tiles arrive
      for (let i = 0; i < 30 && name.classList.contains('pending'); i++) await new Promise(r => setTimeout(r, 100));
      out.clearedAfterSave = !name.classList.contains('pending');

      // controls follow zoom and split view
      const vp = getViewport();
      const w0 = name.getBoundingClientRect().width;
      vp.setZoom ? vp.setZoom(vp.zoom * 1.5) : (vp.zoom *= 1.5);
      forms.positionFormOverlays();
      out.followsZoom = Math.abs(name.getBoundingClientRect().width - w0 * 1.5) < 2;

      vp.toggleSplitMode();
      forms.positionFormOverlays();
      const rightName = document.querySelector('#formLayer .form-field[data-pane="right"][data-field="name"]');
      const leftClip = document.querySelector('#formLayer .form-pane-clip[data-pane="left"]');
      const rightClip = document.querySelector('#formLayer .form-pane-clip[data-pane="right"]');
      const formLayerZ = Number(getComputedStyle(document.getElementById('formLayer')).zIndex || 0);
      const dividerZ = Number(getComputedStyle(document.getElementById('splitDivider')).zIndex || 0);
      out.splitRightShown = !!rightName;
      out.splitClipped = !!leftClip && !!rightClip
        && getComputedStyle(leftClip).overflow === 'hidden'
        && getComputedStyle(rightClip).overflow === 'hidden'
        && Math.abs(leftClip.getBoundingClientRect().width - vp.getPaneBounds('left').width) < 2
        && Math.abs(rightClip.getBoundingClientRect().width - vp.getPaneBounds('right').width) < 2
        && formLayerZ < dividerZ;
      if (rightName) {
        rightName.value = 'SplitEdit';
        rightName.dispatchEvent(new Event('input'));
        await new Promise(r => setTimeout(r, 10));
        out.splitSynced = name.value === 'SplitEdit';
      } else {
        out.splitSynced = false;
      }
      vp.toggleSplitMode();
      forms.positionFormOverlays();
      out.splitCleaned = !document.querySelector('#formLayer .form-field[data-pane="right"]');

      forms.clearForm();
      document.querySelectorAll('.toast').forEach(t => t.remove());
      window.state.isDirty = false;
      return out;
    })()""")
    f = form_res
    check("form fields get controls in the form's tab order, with a fill chip and a script notice",
          f["count"] == 7 and f["tabOrder"] == ["name", "agree", "city", "size", "size", "country", "id"]
          and f["chip"] and f["scriptNotice"], f"res={f}")
    check("typing (Bangla too) sets and journals a text field, shown as pending until saved",
          f["textSet"] and f["pending"] and f["centred"], f"res={f}")
    check("checkbox toggles; radios are exclusive; 44 px hit area", f["checked"] and f["radio"] and f["toggleTarget"], f"res={f}")
    check("choice fields set their export value; read-only fields can't be edited", f["choice"] and f["readOnly"], f"res={f}")
    check("form edits undo and redo, journalled each way", f["undo"] and f["redo"], f"res={f}")
    check("after a save the page rendering shows values (no covers); controls follow zoom",
          f["clearedAfterSave"] and f["followsZoom"], f"res={f}")
    check("split view renders synced right-pane form overlays and cleans them up",
          f["splitRightShown"] and f["splitClipped"] and f["splitSynced"] and f["splitCleaned"], f"res={f}")

    # -------------------------------------------------------------
    # T35: Infinite canvas pages (Plan 097)
    # -------------------------------------------------------------
    print("\n=== T35 Canvas Pages ===", flush=True)
    canvas_res = pg.evaluate("""(async () => {
      const stub = window.__inkwell_stub;
      const out = {};
      const tileReqs = [], textReqs = [], inserts = [];
      const realTile = stub.render_tile;
      stub.render_tile = async (a) => { tileReqs.push(a.pageIndex ?? a.page_index ?? a.page); return realTile(a); };
      stub.get_page_text_data_orig = stub.get_page_text_data;
      stub.get_page_text_data = async (a) => { textReqs.push(a.pageIndex); return stub.get_page_text_data_orig(a); };
      stub.add_canvas_page = async () => ({ page_index: 0, width_pt: 595, height_pt: 842, template: 'dot', canvas: true });
      stub.insert_blank_page = async (a) => { inserts.push(a); return { page_index: a.index, width_pt: a.widthPt, height_pt: a.heightPt }; };
      window.documentOps.setDocument({ pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }, { page_index: 1, width_pt: 595, height_pt: 842 }],
        strokes: [], images: [], textObjects: [], bookmarks: [] });
      const { getViewport } = await import('./js/app/viewport-ref.js');
      getViewport().updateDocumentLayout(window.state.pageInfos);

      await window.commands.execute('page.addCanvas');
      const pis = window.state.pageInfos;
      out.added = pis.length === 3 && pis[2].canvas === true && pis[2].template === 'dot';

      // no PDF tiles or text for the canvas page
      tileReqs.length = 0;
      const comp = await import('./js/render/compositor.js');
      comp.redrawTiles();
      await new Promise(r => setTimeout(r, 300));
      out.noCanvasTiles = !tileReqs.includes(2);
      const ts = await import('./js/workspace/text-selection.js');
      out.noCanvasText = (await ts.ensurePageTextData(2)) === null && !textReqs.includes(2);

      // ink near the right/bottom edge grows the canvas
      const w0 = pis[2].width_pt, h0 = pis[2].height_pt;
      window.documentOps.addStroke({ id: 'cv1', kind: 'pen', rgb: [0, 0, 0], base_width: 2, sheet: 2,
        points: [{ x: 500, y: 760, p: 0.5 }, { x: 560, y: 800, p: 0.5 }] }, { recordHistory: true });
      out.grew = pis[2].width_pt > w0 && pis[2].height_pt > h0;

      // a PDF page added "at the end" goes before the canvas
      const modal = document.getElementById('insertPageModal');
      document.getElementById('insertPaperSizeSelect').value = 'a4';
      document.getElementById('insertPositionSelect').value = 'document_end';
      document.getElementById('insertPageForm').dispatchEvent(new Event('submit', { cancelable: true }));
      await new Promise(r => setTimeout(r, 100));
      out.insertBeforeCanvas = inserts.length === 1 && inserts[0].index === 2 && window.state.pageInfos[3].canvas === true;
      out.canvasOption = !!document.querySelector('#insertPaperSizeSelect option[value="canvas"]');

      // adding a canvas page is undoable and redoable, and undo of middle canvas delete preserves index
      const addedIndices = [];
      stub.add_canvas_page = async (a) => {
        addedIndices.push(a && a.index !== undefined ? a.index : null);
        return { page_index: a && a.index !== undefined ? a.index : 0, width_pt: 595, height_pt: 842, template: 'dot', canvas: true };
      };
      stub.delete_page = async () => null;
      window.documentOps.setDocument({ pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }, { page_index: 1, width_pt: 595, height_pt: 842 }],
        strokes: [], images: [], textObjects: [], bookmarks: [] });
      getViewport().updateDocumentLayout(window.state.pageInfos);
      await window.commands.execute('page.addCanvas');
      const lenWithCanvas = window.state.pageInfos.length;
      window.documentOps.performUndo();
      await new Promise(r => setTimeout(r, 80));
      const lenAfterUndo = window.state.pageInfos.length;
      window.documentOps.performRedo();
      await new Promise(r => setTimeout(r, 80));
      await window.commands.execute('page.addCanvas');
      window.documentOps.deletePageAtIndex(2, { recordHistory: true });
      await new Promise(r => setTimeout(r, 40));
      addedIndices.length = 0;
      window.documentOps.performUndo();
      await new Promise(r => setTimeout(r, 80));
      out.canvasUndoRedo = lenWithCanvas === 3 && lenAfterUndo === 2
        && window.state.pageInfos.length === 4 && window.state.pageInfos[2].canvas === true
        && addedIndices[0] === 2;

      stub.render_tile = realTile;
      stub.get_page_text_data = stub.get_page_text_data_orig;
      window.documentOps.setDocument({ pageInfos: [{ page_index: 0, width_pt: 595, height_pt: 842 }, { page_index: 1, width_pt: 595, height_pt: 842 }],
        strokes: [], images: [], textObjects: [], bookmarks: [] });
      getViewport().updateDocumentLayout(window.state.pageInfos);
      document.querySelectorAll('.toast').forEach(t => t.remove());
      window.state.isDirty = false;
      return out;
    })()""")
    c = canvas_res
    check("Add Canvas Page appends a dotted canvas page after the document's pages", c["added"] and c["canvasOption"], f"res={c}")
    check("a canvas page asks for no PDF tiles or text", c["noCanvasTiles"] and c["noCanvasText"], f"res={c}")
    check("drawing near a canvas page's edge grows it", c["grew"], f"res={c}")
    check("a PDF page inserted at the end goes before the canvas pages", c["insertBeforeCanvas"], f"res={c}")
    check("adding a canvas page can be undone and redone", c["canvasUndoRedo"], f"res={c}")

    # -------------------------------------------------------------
    # T36: First run, diagnostics, updates (Plan 098)
    # -------------------------------------------------------------
    print("\n=== T36 First Run & Release Plumbing ===", flush=True)
    rel_res = pg.evaluate("""(async () => {
      const out = {};
      const fr = await import('./js/ui/first-run.js');
      const stub = window.__inkwell_stub;
      // a document is open by now, so the getting-started cards are done
      out.doneAfterOpen = fr.isFirstRun() === false;
      try { localStorage.removeItem('beziernotes_first_run_done'); } catch (_) {}
      const cards = document.getElementById('firstRunCards');
      fr.initFirstRun();
      out.shownFirstTime = !cards.classList.contains('hidden') && cards.querySelectorAll('.first-run-card').length === 3;
      out.notModal = !cards.closest('.modal-overlay');
      document.getElementById('btnFirstRunDone').click();
      out.dismissed = cards.classList.contains('hidden') && fr.isFirstRun() === false;
      const btns = Array.from(cards.querySelectorAll('button'));
      out.targets = btns.every(b => { b.style.display = ''; return true; });

      // help commands exist; the update check reports "not configured"
      const ids = window.commands.list ? window.commands.list().map(c => c.id) : [];
      out.helpCommands = ['help.openLogs', 'help.copyDiagnostics', 'help.checkUpdates'].every(id => window.commands.get ? !!window.commands.get(id) : ids.includes(id));
      stub.check_for_update = async () => ({ configured: false, current: '0.3.0', available: null });
      const st = await window.commands.execute('help.checkUpdates');
      out.notConfigured = !!st && st.configured === false
        && Array.from(document.querySelectorAll('.toast')).some(t => /aren't set up/.test(t.textContent));
      // an available update is offered, never forced; installing saves first
      stub.check_for_update = async () => ({ configured: true, current: '0.3.0', available: '0.3.1' });
      const saves = [], installs = [];
      stub.save_pdf = async (a) => { saves.push(a); return a.outPathStr; };
      stub.install_update = async () => { installs.push(1); return null; };
      const upd = await import('./js/app/updates.js');
      await upd.checkForUpdates({ force: true });
      const offer = Array.from(document.querySelectorAll('.toast')).find(t => /0\\.3\\.1 is available/.test(t.textContent));
      out.offered = !!offer && !!offer.querySelector('.toast-action');
      window.state.currentDocPath = '/tmp/x.pdf';
      window.state.isDirty = true;
      await upd.installUpdate();
      out.savedBeforeInstall = saves.length === 1 && installs.length === 1;
      document.querySelectorAll('.toast').forEach(t => t.remove());
      window.state.isDirty = false;
      return out;
    })()""")
    r = rel_res
    check("getting-started cards: three, shown on first run, not a modal, dismissed for good", r["doneAfterOpen"] and r["shownFirstTime"] and r["notModal"] and r["dismissed"], f"res={r}")
    check("Help commands for logs, diagnostics and updates; unconfigured updater says so",
          r["helpCommands"] and r["notConfigured"], f"res={r}")
    check("an update is offered (never forced), and installing saves unsaved work first",
          r["offered"] and r["savedBeforeInstall"], f"res={r}")

    # -------------------------------------------------------------
    # T29: Text-note fonts match the PDF writer (Plan 089)
    # -------------------------------------------------------------
    print("\n=== T29 Text Note Fonts ===", flush=True)
    font_res = pg.evaluate("""(async () => {
      const mod = await import('./js/core/note-font.js');
      await Promise.all(['400 16px "Noto Sans Bengali"', '700 16px "Noto Sans Bengali"', '400 16px Inter']
        .map(f => document.fonts.load(f, 'অa')));
      const c = document.createElement('canvas').getContext('2d');
      c.font = mod.noteFont(18, false, false);
      // Width Chromium gives with the bundled fonts; the Rust writer's
      // text_shape tests pin the same number.
      const w = c.measureText('বাংলা গণিত: ক্ষ ক্ত স্ত্র কি কৌ').width;
      return {
        stack: mod.NOTE_FONT_FAMILY,
        bengali: document.fonts.check('16px "Noto Sans Bengali"', 'অ'),
        bengaliBold: document.fonts.check('bold 16px "Noto Sans Bengali"', 'অ'),
        width: w,
        editorFont: getComputedStyle(document.querySelector('.inline-text-input') || document.body).fontFamily,
      };
    })()""")
    check("note font stack puts Noto Sans Bengali after Inter",
          font_res["stack"].startswith('Inter, "Noto Sans Bengali"'), f"stack={font_res['stack']}")
    check("bundled Noto Sans Bengali regular and bold load in the webview",
          font_res["bengali"] and font_res["bengaliBold"], f"res={font_res}")
    check("canvas Bangla line width matches the PDF writer's shaping (205.17 pt +-0.5%)",
          abs(font_res["width"] - 205.171) / 205.171 < 0.005, f"width={font_res['width']:.3f}")
    check("inline note editor uses the same font stack",
          "Noto Sans Bengali" in font_res["editorFont"], f"editor={font_res['editorFont']}")

    # -------------------------------------------------------------
    # T37: Locked sidecar read-only mode (Plan 099)
    # -------------------------------------------------------------
    print("\n=== T37 Locked Sidecar Read-Only Mode ===", flush=True)
    lock_res = pg.evaluate("""(async () => {
      const loading = await import('./js/app/document-loading.js');
      const autosave = await import('./js/app/autosave.js');
      loading.handlePdfLoadResult('newer.pdf', '/tmp/newer.pdf', {
        page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
        loaded_strokes: [],
        loaded_images: [],
        loaded_texts: [],
        outline: [],
        sidecar_state: 'newer',
        sidecar_detail: 'locked for test',
      });
      await new Promise(r => setTimeout(r, 20));
      const lockedAfterOpen = window.state.inkLocked === true;
      const toolAfterOpen = window.state.activeTool;
      window.toolManager.setTool('pen');
      const toolAfterPenTry = window.state.activeTool;
      window.state.isDirty = true;
      const autosaveAllowed = autosave.canAutosave();

      // Restore clean unlocked state
      loading.handlePdfLoadResult('clean.pdf', '/tmp/clean.pdf', {
        page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
        loaded_strokes: [],
        loaded_images: [],
        loaded_texts: [],
        outline: [],
        sidecar_state: 'absent',
      });
      window.state.isDirty = false;
      window.toolManager.setTool('pen');
      document.querySelectorAll('.toast').forEach(t => t.remove());
      return { lockedAfterOpen, toolAfterOpen, toolAfterPenTry, autosaveAllowed };
    })()""")
    check("newer or unreadable sidecar locks editing tool changes and autosave",
          lock_res["lockedAfterOpen"] and lock_res["toolAfterOpen"] == "pan"
          and lock_res["toolAfterPenTry"] == "pan" and not lock_res["autosaveAllowed"],
          f"res={lock_res}")

    # -------------------------------------------------------------
    # T38: Late save & tile isolation across document switches (Plan 103)
    # -------------------------------------------------------------
    print("\n=== T38 Late Async Result Isolation ===", flush=True)
    late_res = pg.evaluate("""(async () => {
      const stub = window.__inkwell_stub;
      const loading = await import('./js/app/document-loading.js');
      const tiles = await import('./js/render/tiles.js');

      const hadSave = 'save_pdf' in stub;
      const origSave = stub.save_pdf;
      let releaseSave = null;
      stub.save_pdf = (a) => new Promise(res => { releaseSave = () => res(a.outPathStr); });
      window.state.currentDocPath = '/tmp/docA.pdf';
      document.querySelectorAll('.toast').forEach(t => t.remove());
      const saveP = window.commands.execute('file.save');
      await new Promise(r => setTimeout(r, 0));
      loading.handlePdfLoadResult('docB.pdf', '/tmp/docB.pdf', {
        page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
        loaded_strokes: [],
        loaded_images: [],
        loaded_texts: [],
        outline: [],
        sidecar_state: 'absent',
      });
      releaseSave();
      const saveRes = await saveP;
      const saveToastShown = Array.from(document.querySelectorAll('.toast'))
        .some(t => /Document saved successfully/.test(t.textContent || ''));
      const pathAfterLateSave = window.state.currentDocPath;
      if (hadSave) stub.save_pdf = origSave; else delete stub.save_pdf;

      const hadTile = 'render_tile' in stub;
      const origTile = stub.render_tile;
      let releaseTile = null;
      stub.render_tile = () => new Promise(res => { releaseTile = () => res(new Array(256 * 256 * 4).fill(255)); });
      tiles.clearTileCache();
      const tileP = tiles.fetchTile(0, [0, 0, 512, 512], 256);
      tiles.clearTileCache();
      releaseTile();
      const tileRes = await tileP;
      const tileNotCached = tileRes === null && tiles.getTileCacheSize() === 0 && !tiles.findCachedTileFallback(0, [0, 0, 512, 512]);
      if (hadTile) stub.render_tile = origTile; else delete stub.render_tile;

      window.state.isDirty = false;
      document.querySelectorAll('.toast').forEach(t => t.remove());
      return {
        lateSaveIgnored: saveRes === false && pathAfterLateSave === '/tmp/docB.pdf' && !saveToastShown,
        tileNotCached,
      };
    })()""")
    check("late save result is ignored after document switch", late_res["lateSaveIgnored"], f"res={late_res}")
    check("late tile result is discarded after cache clear", late_res["tileNotCached"], f"res={late_res}")

    # -------------------------------------------------------------
    # T39: Wave 1B Security, Reload, Transform WAL, Deleted Images,
    #      3-min Autosave Ceiling & Doc-Switch Cleanups (Plan 107)
    # -------------------------------------------------------------
    print("\n=== T39 Wave 1B Security, Reload & WAL Integrity ===", flush=True)
    w1b_res = pg.evaluate("""(async () => {
      const drawers = await import('./js/ui/drawers.js');
      const sig = await import('./js/ui/signature.js');
      const loading = await import('./js/app/document-loading.js');
      const autosave = await import('./js/app/autosave.js');
      const ipcMod = await import('./js/core/ipc.js');
      const stub = window.__inkwell_stub;
      const out = {};

      // 1. DOM-XSS sanitization in bookmarks and saved signatures
      window.__xss = undefined;
      window.state.bookmarks = [{
        id: 'x" onclick="window.__xss=1',
        page: 0,
        label: '<img src=x onerror="window.__xss=1">',
      }];
      drawers.renderBookmarks();
      const bmList = document.getElementById('bookmarksList');
      const bmImg = bmList ? bmList.querySelector('img') : null;
      const bmDel = bmList ? bmList.querySelector('.bookmark-delete-btn') : null;
      const bmTitle = bmList ? bmList.querySelector('.bookmark-title') : null;
      out.bookmarkXssSafe = !bmImg && window.__xss === undefined
        && bmTitle?.textContent === '<img src=x onerror="window.__xss=1">'
        && bmDel?.dataset.id === 'x" onclick="window.__xss=1';

      out.sigAcceptsPng = sig.isSafeSignatureDataUrl('data:image/png;base64,iVBORw0KGgo=');
      out.sigRejectsSvg = !sig.isSafeSignatureDataUrl('data:image/svg+xml;base64,PHN2Zy8+');
      out.sigRejectsAttrBreakout = !sig.isSafeSignatureDataUrl('data:image/png;base64,AA" onerror="x');

      // 2. Clean-session cloud-sync reload adopts disk annotations cleanly
      const origOpen = stub.open_pdf;
      const hadOpen = 'open_pdf' in stub;
      stub.open_pdf = async () => ({
        page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
        loaded_strokes: [{
          id: 'synced_1', kind: 'pen', rgb: [0, 0, 0], base_width: 2, sheet: 0,
          points: [{ x: 10, y: 10, p: 0.5, w: 2 }, { x: 40, y: 20, p: 0.5, w: 2 }],
        }],
        loaded_images: [], loaded_texts: [], outline: [], bookmarks: [], sidecar_state: 'ok',
      });
      loading.handlePdfLoadResult('sync.pdf', '/tmp/sync.pdf', {
        page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
        loaded_strokes: [{
          id: 'old_local', kind: 'pen', rgb: [0, 0, 0], base_width: 2, sheet: 0,
          points: [{ x: 1, y: 1, p: 0.5, w: 2 }, { x: 5, y: 5, p: 0.5, w: 2 }],
        }],
        loaded_images: [], loaded_texts: [], outline: [], bookmarks: [], sidecar_state: 'ok',
      });
      window.state.isDirty = false;
      await window.reloadExternalPdf();
      const reloadedIds = window.state.strokes.filter(s => !s.deleted).map(s => s.id);
      out.cleanReloadSynced = reloadedIds.includes('synced_1') && !reloadedIds.includes('old_local') && window.state.isDirty === false;
      if (hadOpen) stub.open_pdf = origOpen; else delete stub.open_pdf;

      // 3. Transform undo/redo preserves full dataUrl & text in WAL IPC
      const imgWalCalls = [];
      const txtWalCalls = [];
      const origImgWal = stub.journal_image_mutation;
      const origTxtWal = stub.journal_text_mutation;
      stub.journal_image_mutation = async (a) => { imgWalCalls.push(a); return true; };
      stub.journal_text_mutation = async (a) => { txtWalCalls.push(a); return true; };
      const im = { id: 'tr_img_1', sheet: 0, x: 10, y: 10, width: 50, height: 50, dataUrl: 'data:image/png;base64,AA==' };
      const tx = { id: 'tr_txt_1', sheet: 0, x: 20, y: 20, text: 'Keep me', fontSize: 16, color: '#ff0000', bold: true, italic: false, width: 150, height: 40 };
      window.documentOps.upsertImage(im, { recordHistory: false });
      window.documentOps.upsertTextObject(tx, { recordHistory: false });
      imgWalCalls.length = 0; txtWalCalls.length = 0;
      const initIm = { ...im };
      const initTx = { ...tx };
      im.x = 60; im.y = 70;
      tx.x = 80; tx.y = 90;
      window.state.selectedStrokes = [];
      window.state.selectedImages = [im];
      window.state.selectedTextObjects = [tx];
      window.documentOps.commitTransform({
        initialStrokes: [], initialImages: [initIm], initialTextObjects: [initTx],
        finalStrokes: [], finalImages: [{ ...im }], finalTextObjects: [{ ...tx }],
      });
      window.documentOps.performUndo();
      window.documentOps.performRedo();
      await new Promise(r => setTimeout(r, 20));
      const imgUpserts = imgWalCalls.filter(c => c.op === 'upsert');
      const txtUpserts = txtWalCalls.filter(c => c.op === 'upsert');
      out.transformWalPreserved = imgUpserts.length >= 2 && txtUpserts.length >= 2
        && imgUpserts.every(c => c.image?.data_url === 'data:image/png;base64,AA==')
        && txtUpserts.every(c => c.text?.text === 'Keep me' && c.text?.bold === true && c.text?.color === '#ff0000');
      stub.journal_image_mutation = origImgWal;
      stub.journal_text_mutation = origTxtWal;

      // 4. Deleted images excluded from save/merge payload
      let previewImages = null;
      const hadPreview = 'preview_merge' in stub;
      const origPreview = stub.preview_merge;
      stub.preview_merge = async (a) => { previewImages = a.images; return { same_document: true }; };
      window.state.images = [
        { id: 'live_img', sheet: 0, x: 0, y: 0, width: 20, height: 20, dataUrl: 'data:image/png;base64,AA==', deleted: false },
        { id: 'dead_img', sheet: 0, x: 0, y: 0, width: 20, height: 20, dataUrl: 'data:image/png;base64,AA==', deleted: true },
      ];
      await ipcMod.previewMerge(null);
      out.deletedImageExcluded = Array.isArray(previewImages)
        && previewImages.length === 1 && previewImages[0].id === 'live_img';
      if (hadPreview) stub.preview_merge = origPreview; else delete stub.preview_merge;

      // 5. 3-minute autosave ceiling resets on clean -> dirty transition
      const hadTick = 'autosave_tick' in stub;
      const origTick = stub.autosave_tick;
      stub.autosave_tick = async (a) => {
        if (!a.dirty) return null;
        if (a.focusLost) return 'focus';
        if (a.sinceInputS >= 20) return 'idle';
        if (a.sinceFlushS >= 180) return 'interval';
        return null;
      };
      loading.handlePdfLoadResult('clean2.pdf', '/tmp/clean2.pdf', {
        page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
        loaded_strokes: [], loaded_images: [], loaded_texts: [], outline: [], bookmarks: [], sidecar_state: 'absent',
      });
      window.state.autosaveEnabled = true;
      autosave._ageForTest(200000); // > 3 min idle reading while clean
      window.documentOps.addStroke({
        id: 'first_dirty', kind: 'pen', rgb: [0, 0, 0], base_width: 2, sheet: 0,
        points: [{ x: 10, y: 10, p: 0.5 }, { x: 30, y: 20, p: 0.5 }],
      });
      const immediateInterval = await autosave.autosaveTick(false);
      out.noImmediateIntervalAfterCleanRead = immediateInterval === null;
      if (hadTick) stub.autosave_tick = origTick; else delete stub.autosave_tick;

      // 6. Doc switch clears externalChangePending & banner
      window.state.externalChangePending = true;
      document.getElementById('externalChangeBanner')?.classList.remove('hidden');
      loading.handlePdfLoadResult('next.pdf', '/tmp/next.pdf', {
        page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
        loaded_strokes: [], loaded_images: [], loaded_texts: [], outline: [], bookmarks: [], sidecar_state: 'absent',
      });
      out.switchClearsExternalPending = window.state.externalChangePending === false
        && document.getElementById('externalChangeBanner')?.classList.contains('hidden') === true;

      window.state.isDirty = false;
      window.state.bookmarks = [];
      drawers.renderBookmarks();
      document.querySelectorAll('.toast').forEach(t => t.remove());
      return out;
    })()""")
    check("bookmarks and saved signatures neutralize XSS payloads",
          w1b_res["bookmarkXssSafe"] and w1b_res["sigAcceptsPng"]
          and w1b_res["sigRejectsSvg"] and w1b_res["sigRejectsAttrBreakout"],
          f"res={w1b_res}")
    check("clean-session external reload adopts synced disk annotations",
          w1b_res["cleanReloadSynced"], f"res={w1b_res}")
    check("transform undo/redo preserves dataUrl and full text attributes in WAL IPC",
          w1b_res["transformWalPreserved"], f"res={w1b_res}")
    check("deleted images are excluded from merge/save payload",
          w1b_res["deletedImageExcluded"], f"res={w1b_res}")
    check("3-minute autosave interval resets on first edit after clean reading",
          w1b_res["noImmediateIntervalAfterCleanRead"], f"res={w1b_res}")
    check("opening a new document clears external-change pending flag and banner",
          w1b_res["switchClearsExternalPending"], f"res={w1b_res}")

    # -------------------------------------------------------------
    # T40: Wave 2A Reading, TOC, Wheel/Zoom, Split-View, Search & Selection
    # -------------------------------------------------------------
    print("\n=== T40 Wave 2A Reading, Viewport, Split-View & Search ===", flush=True)
    w2a_res = pg.evaluate("""(async () => {
      const loading = await import('./js/app/document-loading.js');
      const drawers = await import('./js/ui/drawers.js');
      const overlays = await import('./js/render/overlays.js');
      const nav = await import('./js/workspace/navigation.js');
      const { getViewport } = await import('./js/app/viewport-ref.js');
      const { commands } = await import('./js/core/commands.js');
      const vp = getViewport();
      const stub = window.__inkwell_stub;
      const out = {};

      // 1. TOC outline restored on document load
      loading.handlePdfLoadResult('toc.pdf', '/tmp/toc.pdf', {
        page_infos: [
          { page_index: 0, width_pt: 595, height_pt: 842 },
          { page_index: 1, width_pt: 595, height_pt: 842 },
          { page_index: 2, width_pt: 595, height_pt: 842 },
        ],
        loaded_strokes: [], loaded_images: [], loaded_texts: [], bookmarks: [], sidecar_state: 'absent',
        outline: [
          {
            title: 'Chapter 1', page_index: 0,
            children: [{ title: 'Section 1.1', page_index: 1, children: [] }],
          },
        ],
      });
      const rootTitles = Array.from(document.querySelectorAll('#outlineList > .outline-item > .outline-header .outline-title'))
        .map(el => el.textContent.trim());
      out.outlineRestored = window.state.outline.length === 1 && rootTitles.length === 1 && rootTitles[0] === 'Chapter 1';

      // 2. activePagesChanged updates header #pageNumDisplay
      nav.goToPage(1, 'left', vp, true);
      nav.syncActivePagesFromViewport(vp);
      window.state.leftSheet = 0; // force re-sync event on scroll to page 1
      nav.syncActivePagesFromViewport(vp);
      out.pageNumUpdatedOnScroll = document.getElementById('pageNumDisplay')?.textContent?.trim() === '2'
        && document.getElementById('pageTotalDisplay')?.textContent?.trim() === '3';

      // 3. fitPage while scrolled onto page 2 keeps page 2 active (no jump to page 0)
      vp.fitPage(595, 842, 'left');
      out.fitPageKeepsActiveSheet = vp.getActivePageInView('left') === 1;

      // 4. Wheel on modal/textarea does not pan/zoom canvas; passive wheel does not hijack activePane
      const savedPanY = vp.panY;
      const savedZoom = vp.zoom;
      const searchInput = document.getElementById('drawerSearchInput');
      searchInput.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, bubbles: true, cancelable: true }));
      const modalOverlay = document.getElementById('goToPageModal');
      modalOverlay.classList.remove('hidden');
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
      out.wheelBlockedInModalOrInput = (vp.panY === savedPanY && vp.zoom === savedZoom);
      modalOverlay.classList.add('hidden');

      // 5. Cross-page persistent text selection projects per-rect sheets separately
      const drawnRects = [];
      const fakeCtx = {
        save() {}, restore() {}, setTransform() {}, scale() {},
        beginPath() {}, fill() {}, stroke() {},
        rect(x, y, w, h) { drawnRects.push({ x, y, w, h }); },
        roundRect(x, y, w, h) { drawnRects.push({ x, y, w, h }); },
        fillStyle: '', strokeStyle: '', lineWidth: 1,
        fillRect(x, y, w, h) { drawnRects.push({ x, y, w, h }); },
      };
      window.state.textSelection = {
        sheet: 0,
        rects: [
          { sheet: 0, rect: [10, 10, 80, 22] },
          { sheet: 1, rect: [10, 10, 80, 22] },
        ],
      };
      overlays.drawPersistentTextSelectionHighlights(fakeCtx, window.state, vp, 1, ['left']);
      window.state.textSelection = null;
      out.crossPageTextRectsSeparateY = drawnRects.length === 2 && drawnRects[1].y > drawnRects[0].y + 50;

      // 6. Search options, Next/Prev match stepping, sticky note matches, counter
      const hadSearch = 'search_pdf' in stub;
      const origSearch = stub.search_pdf;
      stub.search_pdf = async (a) => {
        if (a && a.caseSensitive && a.query === 'hello') return [];
        return [{ page_index: 0, snippet: 'Hello InkWell', match_count: 1 }];
      };
      window.state.textObjects = [{
        id: 'note_search_1', sheet: 2, x: 50, y: 120, width: 120, height: 24,
        text: 'Hello note keyword', fontSize: 14, color: '#111111', deleted: false,
      }];
      document.getElementById('drawerSearchInput').value = 'Hello';
      await drawers.executeSearch();
      const firstCounter = document.getElementById('searchMatchCounter')?.textContent?.trim();
      drawers.nextSearchMatch();
      const secondCounter = document.getElementById('searchMatchCounter')?.textContent?.trim();
      const jumpedToNoteSheet = window.state.leftSheet === 2;
      document.getElementById('btnSearchCase').click(); // toggle caseSensitive -> 'hello'
      document.getElementById('drawerSearchInput').value = 'hello';
      await drawers.executeSearch();
      const caseSensitiveZero = document.getElementById('searchMatchCounter')?.textContent?.trim() === '0 / 0';
      document.getElementById('btnSearchCase').click();
      drawers.resetSearchUI();
      if (hadSearch) stub.search_pdf = origSearch; else delete stub.search_pdf;
      out.searchUpgradeOk = firstCounter === '1 / 2' && secondCounter === '2 / 2' && jumpedToNoteSheet && caseSensitiveZero;

      // 7. Clicking #btnTextCopy produces at most 1 toast (never duplicate)
      document.querySelectorAll('.toast').forEach(t => t.remove());
      window.state.selectedTextString = 'UniqueCopyCheck';
      document.getElementById('btnTextCopy').click();
      await new Promise(r => setTimeout(r, 40));
      const copyToasts = Array.from(document.querySelectorAll('.toast')).filter(t => t.textContent.includes('Copied'));
      out.singleCopyToast = copyToasts.length === 1;
      window.state.selectedTextString = '';

      // 8. Split view drag locking & passive wheel does not hijack activePane
      await commands.execute('view.toggleSplit');
      window.state.activePane = 'left';
      window.state.drawingPane = 'left';
      vp.activePane = 'left';
      window.dispatchEvent(new WheelEvent('wheel', { clientX: 900, clientY: 300, deltaY: 60, bubbles: true, cancelable: true }));
      const wheelPreservedActivePane = window.state.activePane === 'left';
      const wet = document.getElementById('wet');
      const r = wet.getBoundingClientRect();
      commands.execute('tool.pen');
      wet.dispatchEvent(new PointerEvent('pointerdown', {
        pointerId: 77, pointerType: 'pen', button: 0, buttons: 1,
        clientX: r.left + r.width * 0.2, clientY: r.top + 200, bubbles: true,
      }));
      wet.dispatchEvent(new PointerEvent('pointermove', {
        pointerId: 77, pointerType: 'pen', button: 0, buttons: 1,
        clientX: r.left + r.width * 0.8, clientY: r.top + 220, bubbles: true,
      }));
      const stayedLockedLeft = window.state.activePane === 'left' && window.state.drawingPane === 'left';
      wet.dispatchEvent(new PointerEvent('pointerup', {
        pointerId: 77, pointerType: 'pen', button: 0, buttons: 0,
        clientX: r.left + r.width * 0.8, clientY: r.top + 220, bubbles: true,
      }));
      if (vp.splitMode) {
        await commands.execute('view.toggleSplit');
      }
      out.splitPaneDragLocked = wheelPreservedActivePane && stayedLockedLeft;

      // Clean up
      window.state.isDirty = false;
      window.state.textObjects = [];
      window.state.strokes = [];
      document.querySelectorAll('.toast').forEach(t => t.remove());
      return out;
    })()""")
    check("TOC outline restored on PDF load without root child duplicates",
          w2a_res["outlineRestored"], f"res={w2a_res}")
    check("header page number indicator updates when scrolling pages",
          w2a_res["pageNumUpdatedOnScroll"], f"res={w2a_res}")
    check("fitPage preserves active page instead of jumping to page 1",
          w2a_res["fitPageKeepsActiveSheet"], f"res={w2a_res}")
    check("wheel events over inputs and open modals do not pan/zoom canvas",
          w2a_res["wheelBlockedInModalOrInput"], f"res={w2a_res}")
    check("multi-page text selection highlights use each rect's sheet layout",
          w2a_res["crossPageTextRectsSeparateY"], f"res={w2a_res}")
    check("search supports case/whole-word options, Next/Prev, counter, and notes",
          w2a_res["searchUpgradeOk"], f"res={w2a_res}")
    check("text copy button emits a single clipboard toast",
          w2a_res["singleCopyToast"], f"res={w2a_res}")
    check("split-view stroke drag stays locked to starting pane and wheel preserves activePane",
          w2a_res["splitPaneDragLocked"], f"res={w2a_res}")

