"""Lazy thumbnails, colors, settings, dry/wet cache, lasso, hold-to-snap, eraser, export, and sync/merge (T20-T31)."""

from __future__ import annotations

from .harness import SmokeHarness

NAME = 'perf_export_sync'


def run(h: SmokeHarness) -> None:
    """Execute the perf_export_sync smoke suite."""
    pg = h.pg
    check = h.check

    # -------------------------------------------------------------
    # T20: Lazy Thumbnails & Annotation Badges
    # -------------------------------------------------------------
    print("\n=== T20 Lazy Thumbnails & Annotation Badges ===", flush=True)
    pg.evaluate("window.drawers.openDrawer('thumbnails')")
    pg.wait_for_timeout(700)
    thumb_res = pg.evaluate("""(() => {
        const pages = (window.state.pageInfos || []).length;
        const cards = document.querySelectorAll('#thumbnailGrid .thumb-card').length;
        const canvases = document.querySelectorAll('#thumbnailGrid .thumb-card canvas.thumb-canvas').length;
        const rendered = document.querySelectorAll('#thumbnailGrid .thumb-card.thumb-rendered').length;
        const railBadge = document.getElementById('badgeThumbnails').textContent;
        const annoBadges = document.querySelectorAll('#thumbnailGrid .thumb-anno-count').length;
        return { pages, cards, canvases, rendered, railBadge, annoBadges };
    })()""")
    check("thumbnail rail renders all cards with deferred canvas painting",
          thumb_res["cards"] == thumb_res["pages"] and thumb_res["canvases"] == thumb_res["pages"] and
          thumb_res["rendered"] >= 1 and thumb_res["annoBadges"] == thumb_res["pages"],
          f"res={thumb_res}")
    check("thumbnail rail badge reports the true page count", thumb_res["railBadge"] == str(thumb_res["pages"]), f"res={thumb_res}")
    thumb_pixel_res = pg.evaluate("""(() => {
        const canvas = document.querySelector('#thumbnailGrid .thumb-card.thumb-rendered canvas.thumb-canvas');
        if (!canvas) return { ok: false, reason: 'no rendered canvas' };
        const ctx = canvas.getContext('2d');
        if (!ctx) return { ok: false, reason: 'no 2d context' };
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let firstR = data[0], firstG = data[1], firstB = data[2];
        let nonUniform = false;
        for (let i = 4; i < data.length; i += 4) {
            if (data[i] !== firstR || data[i+1] !== firstG || data[i+2] !== firstB) {
                nonUniform = true;
                break;
            }
        }
        return { ok: nonUniform, width: canvas.width, height: canvas.height };
    })()""")
    check("thumbnail canvas has non-uniform pixels after render",
          thumb_pixel_res["ok"] and thumb_pixel_res["width"] == 240,
          f"res={thumb_pixel_res}")
    thumb_template_res = pg.evaluate("""(async () => {
        const offCanvas = document.createElement('canvas');
        offCanvas.width = 240;
        offCanvas.height = 340;
        // Verify true offscreen canvas renders without needing document.body.appendChild
        await window.drawers.drawThumbnailCanvas(offCanvas, 999, { width_pt: 595, height_pt: 842, template: 'dark' });
        const ctx = offCanvas.getContext('2d');
        const data = ctx.getImageData(0, 0, offCanvas.width, offCanvas.height).data;
        const isDarkSlate = data[0] === 15 && data[1] === 23 && data[2] === 42;
        return { ok: isDarkSlate, r: data[0], g: data[1], b: data[2], isConnected: offCanvas.isConnected };
    })()""")
    check("thumbnail canvas renders dark stationery template on standalone offscreen canvas",
          thumb_template_res["ok"] and not thumb_template_res["isConnected"],
          f"res={thumb_template_res}")
    pg.evaluate("window.drawers.closeDrawer()")
    pg.wait_for_timeout(150)

    # -------------------------------------------------------------
    # T21: Custom Color Slots & Property Popover Gating
    # -------------------------------------------------------------
    print("\n=== T21 Custom Colors & Property Popover ===", flush=True)
    pg.evaluate("localStorage.removeItem('inkwell.customColors.v1')")
    pg.locator("#btnDockAddPreset").click()
    pg.wait_for_timeout(200)
    pg.locator('.swatch[data-color="#dc2626"]').click()
    pg.locator('.swatch-custom[data-slot="0"]').click()
    pg.wait_for_timeout(150)
    saved_slots = pg.evaluate("JSON.parse(localStorage.getItem('inkwell.customColors.v1') || '[]')")
    pg.locator('.swatch[data-color="#16a34a"]').click()
    pg.locator('.swatch-custom.filled[data-slot="0"]').click()
    pg.wait_for_timeout(150)
    applied = pg.evaluate("window.state.color")
    pg.locator('.swatch-custom[data-slot="0"]').click(button="right")
    pg.wait_for_timeout(150)
    cleared_slots = pg.evaluate("JSON.parse(localStorage.getItem('inkwell.customColors.v1') || '[]')")
    check("custom colour slots save, re-apply and clear duplicate colours",
          saved_slots[0] == "#dc2626" and abs(applied[0] - 0.8627) < 0.01 and cleared_slots[0] is None,
          f"saved={saved_slots} applied={applied} cleared={cleared_slots}")
    pg.locator("#btnClosePropPopover").click()
    pg.wait_for_timeout(100)

    # Shape-kind selector must route triangle/arrow through a live canvas tool.
    pg.locator("#btnDockShapes").click()
    pg.locator("#btnDockAddPreset").click()
    pg.wait_for_timeout(200)
    shape_section_visible = pg.evaluate("getComputedStyle(document.getElementById('popoverShapeSection')).display !== 'none'")
    pg.locator('.btn-shape-select[data-shape="arrow"]').click()
    pg.wait_for_timeout(200)
    arrow_state = pg.evaluate("({ tool: window.state.activeTool, kind: window.state.shapeKind, title: document.getElementById('popoverToolTitle').textContent })")
    pg.locator("#btnClosePropPopover").click()
    before_arrow_strokes = pg.evaluate("(window.state.strokes || []).filter(s => !s.deleted).length")
    wet = pg.locator("#wet").bounding_box()
    pg.mouse.move(wet["x"] + 250, wet["y"] + 250)
    pg.mouse.down()
    pg.mouse.move(wet["x"] + 380, wet["y"] + 315, steps=6)
    pg.mouse.up()
    pg.wait_for_timeout(350)
    after_arrow_strokes = pg.evaluate("(window.state.strokes || []).filter(s => !s.deleted).length")
    check("arrow/triangle shape selector routes to the canvas pipeline and draws",
          shape_section_visible and arrow_state["tool"] == "rect" and arrow_state["kind"] == "arrow" and
          "Arrow" in arrow_state["title"] and after_arrow_strokes == before_arrow_strokes + 1,
          f"state={arrow_state} before={before_arrow_strokes} after={after_arrow_strokes}")

    pg.locator("#btnDockPen").click()
    pg.locator("#btnDockAddPreset").click()
    pg.wait_for_timeout(150)
    pen_section_hidden = pg.evaluate("getComputedStyle(document.getElementById('popoverShapeSection')).display === 'none'")
    pg.locator("#btnClosePropPopover").click()
    check("shape-kind selector is hidden for non-shape tools", pen_section_hidden)

    # -------------------------------------------------------------
    # T22: Settings Engine Panel Nesting
    # -------------------------------------------------------------
    print("\n=== T22 Settings Engine Panel ===", flush=True)
    pg.evaluate("window.toolbar.openSettingsModal(); window.toolbar.switchSettingsTab('tabPerformance')")
    pg.wait_for_timeout(250)
    settings_res = pg.evaluate("""(() => ({
        selectVisible: !!document.getElementById('selectReadingMode').offsetParent,
        cards: document.querySelectorAll('#tabPerformance .settings-card').length,
        panelVisible: !document.getElementById('tabPerformance').classList.contains('hidden')
    }))()""")
    check("engine settings panel keeps valid card nesting and a visible reading-mode selector",
          settings_res["selectVisible"] and settings_res["cards"] >= 4 and settings_res["panelVisible"],
          f"res={settings_res}")
    pg.evaluate("window.toolbar.closeSettingsModal()")
    pg.wait_for_timeout(100)

    # -------------------------------------------------------------
    # T23: Rendering Smoothness (Plan 079 dry page cache, Plan 080 wet chunking)
    # -------------------------------------------------------------
    print("\n=== T23 Offscreen Dry Cache & Incremental Wet Stroke ===", flush=True)
    dry_cache_res = pg.evaluate("""() => {
      const vp = window.getViewport();
      vp.zoom = 1.0;
      window.navigation.goToPage(0, 'left', vp, false);
      // Isolate the cache test from annotations left by earlier sections.
      window.state.images = [];
      window.state.textObjects = [];
      window.state.strokes = [];
      window.state._strokesBySheet = null;
      for (let k = 0; k < 300; k++) {
        const pts = [];
        for (let i = 0; i < 12; i++) pts.push({ x: 40 + i * 4, y: 60 + k * 2, p: 0.7, w: 1.6 });
        window.state.strokes.push({
          id: 'perf_' + k, kind: 'pen', rgb: [0.05, 0.05, 0.1], cssColor: '#111',
          base_width: 1.6, sheet: 0, deleted: false, points: pts,
          bbox: window.Ink.computeStrokeBbox(pts, 1.6),
        });
      }
      window.state._strokesBySheet = null;
      window.compositor.invalidateDryPageCache();
      // Warm-up frame establishes the settled scale; the next one caches.
      window.compositor.redrawAll();
      window.compositor.redrawAll();
      const rendersSettled = window.compositor.getDryPageRenderCount();
      const cacheSize = window.compositor.getDryPageCacheSize();
      vp.panX -= 30; vp.panY -= 20;
      const t0 = performance.now();
      for (let i = 0; i < 5; i++) { window.compositor.redrawAll(); vp.panX -= 2; }
      const panCost = (performance.now() - t0) / 5;
      const rendersAfterPan = window.compositor.getDryPageRenderCount();
      const dryLen = document.getElementById('dry').toDataURL().length;

      // A stroke that spills into the page margin must fall back to the exact
      // vector path (the cached bitmap is page-sized), and still paint.
      const marginPts = [
        { x: 40, y: 800, p: 0.7, w: 1.6 },
        { x: 40, y: 860, p: 0.7, w: 1.6 },
      ];
      window.state.strokes.push({
        id: 'perf_margin', kind: 'pen', rgb: [0.5, 0.05, 0.05], cssColor: '#8a0d0d',
        base_width: 1.6, sheet: 0, deleted: false, points: marginPts,
        bbox: window.Ink.computeStrokeBbox(marginPts, 1.6),
      });
      window.state._strokesBySheet = null;
      window.compositor.redrawAll();
      const rendersAfterMargin = window.compositor.getDryPageRenderCount();
      const dryLenAfterMargin = document.getElementById('dry').toDataURL().length;
      const marginCacheable = window.compositor.isPageCacheable(0);
      return {
        rendersSettled, rendersAfterPan, cacheSize, panCost, dryLen,
        rendersAfterMargin, dryLenAfterMargin, marginCacheable,
        strokes: window.state.strokes.length,
      };
    }""")
    check("pan frames blit the cached #dry page bitmap instead of re-rasterizing ink",
          dry_cache_res["cacheSize"] >= 1 and
          dry_cache_res["rendersAfterPan"] == dry_cache_res["rendersSettled"] and
          dry_cache_res["rendersAfterMargin"] == dry_cache_res["rendersAfterPan"] and
          dry_cache_res["marginCacheable"] is False and
          dry_cache_res["dryLen"] > 5000 and
          dry_cache_res["dryLenAfterMargin"] > 5000,
          f"res={dry_cache_res}")

    wet_chunk_res = pg.evaluate("""() => {
      const vp = window.getViewport();
      window.state.strokes = [];
      window.state._strokesBySheet = null;
      window.compositor.invalidateDryPageCache();
      window.compositor.redrawAll();
      const pl = vp.getPageLayout(0);
      const t0 = performance.now();
      window.penTool.onPenDown({ pressure: 0.6, timeStamp: t0 }, [pl.x + 60, pl.y + 300], 'left', vp);
      const N = 700;
      for (let i = 1; i < N; i++) {
        const wx = pl.x + 60 + i * 0.45;
        const wy = pl.y + 300 + Math.sin(i * 0.05) * 12;
        window.penTool.onPenMove(
          { pressure: 0.6, buttons: 1, timeStamp: t0 + i * 3 }, [wx, wy], 'left', vp, { render: false }
        );
      }
      window.penTool.renderActiveWetStroke('left', vp);
      const chunks = window.state.cur ? window.state.cur._wetChunks.length : -1;
      const chunkedIndex = window.state.cur ? window.state.cur._wetChunkedIndex : -1;
      // Contiguity: every sampled stroke point must be painted on the wet layer.
      const wctx = window.compositor.getContexts().wctx;
      const img = wctx.getImageData(0, 0, wctx.canvas.width, wctx.canvas.height).data;
      const W = wctx.canvas.width, H = wctx.canvas.height;
      let misses = 0, sampled = 0;
      const allPts = window.state.cur.points;
      for (let i = 0; i < allPts.length; i += 17) {
        const [px, py] = vp.worldToScreen(pl.x + allPts[i].x, pl.y + allPts[i].y, 'left');
        sampled++;
        let hit = false;
        for (let dy = -5; dy <= 5 && !hit; dy++) {
          for (let dx = -5; dx <= 5 && !hit; dx++) {
            const xx = Math.round(px + dx), yy = Math.round(py + dy);
            if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
            if (img[(yy * W + xx) * 4 + 3] > 8) hit = true;
          }
        }
        if (!hit) misses++;
      }
      const live = window.state.cur.points.map(p => ({ x: p.x, y: p.y }));
      window.penTool.onPenUp({}, vp);
      const committed = window.state.strokes[window.state.strokes.length - 1];
      const cpts = committed ? committed.points.map(p => ({ x: p.x, y: p.y })) : [];
      let maxDiff = 0;
      if (cpts.length === live.length) {
        for (let i = 0; i < live.length; i++) {
          maxDiff = Math.max(maxDiff, Math.hypot(live[i].x - cpts[i].x, live[i].y - cpts[i].y));
        }
      } else maxDiff = 999;
      return { chunks, chunkedIndex, misses, sampled, maxDiff, points: cpts.length };
    }""")
    check("long wet stroke freezes into Path2D chunks that stay gap-free and commit-exact",
          wet_chunk_res["chunks"] >= 20 and
          wet_chunk_res["chunkedIndex"] >= wet_chunk_res["points"] - 40 and
          wet_chunk_res["misses"] == 0 and
          wet_chunk_res["maxDiff"] < 1e-4,
          f"res={wet_chunk_res}")

    dry_invalidate_res = pg.evaluate("""import('./js/core/document.js').then((docOps) => {
      // Seed enough strokes to engage the offscreen #dry page cache, then
      // delete one stroke and verify cache invalidation + re-rasterisation.
      for (let k = 0; k < 40; k++) {
        const pts = [{ x: 40, y: 60 + k * 4, p: 0.7, w: 1.6 }, { x: 100, y: 60 + k * 4, p: 0.7, w: 1.6 }];
        window.state.strokes.push({
          id: 'inv_' + k, kind: 'pen', rgb: [0.05, 0.05, 0.1], cssColor: '#111',
          base_width: 1.6, sheet: 0, deleted: false, points: pts,
          bbox: window.Ink.computeStrokeBbox(pts, 1.6),
        });
      }
      window.state._strokesBySheet = null;
      window.compositor.redrawAll();
      window.compositor.redrawAll();
      const stroke = window.state.strokes.find(s => !s.deleted);
      const rendersBefore = window.compositor.getDryPageRenderCount();
      docOps.deleteStrokes([stroke.id], { recordHistory: false });
      const sizeAfterMutation = window.compositor.getDryPageCacheSize();
      window.compositor.redrawAll();
      return {
        sizeAfterMutation,
        sizeAfterRedraw: window.compositor.getDryPageCacheSize(),
        rerendered: window.compositor.getDryPageRenderCount() > rendersBefore,
      };
    })""")
    check("document mutations invalidate the cached #dry page bitmaps",
          dry_invalidate_res["sizeAfterMutation"] == 0 and
          dry_invalidate_res["rerendered"] and
          dry_invalidate_res["sizeAfterRedraw"] >= 1,
          f"res={dry_invalidate_res}")

    # -------------------------------------------------------------
    # T24: Spatial AABB Acceleration (Plan 082)
    # -------------------------------------------------------------
    print("\n=== T24 Lasso AABB Pre-Filtering ===", flush=True)
    lasso_aabb_res = pg.evaluate("""import('./js/tools/lasso.js').then((lassoTool) => {
      const vp = window.getViewport();
      vp.zoom = 1.0;
      const pl = vp.getPageLayout(0);
      const pl1 = vp.getPageLayout(1);
      window.state.strokes = [];
      window.state.images = (window.state.images || []).filter(i => i.deleted);
      window.state.textObjects = (window.state.textObjects || []).filter(t => t.deleted);
      window.state.selectedStrokes = [];
      window.state.selectedImages = [];
      window.state.selectedTextObjects = [];
      const makeStroke = (id, sheet, x, y, lx, ly) => {
        const pts = [
          { x: x, y: y, p: 0.7, w: 1.6 },
          { x: x + lx, y: y + ly, p: 0.7, w: 1.6 },
        ];
        return {
          id, kind: 'pen', rgb: [0.05, 0.05, 0.1], cssColor: '#111', base_width: 1.6,
          sheet, deleted: false, points: pts, bbox: window.Ink.computeStrokeBbox(pts, 1.6),
        };
      };
      // 300 strokes scattered across page 0, 60 on page 1
      for (let k = 0; k < 300; k++) {
        const col = k % 20, row = Math.floor(k / 20);
        window.state.strokes.push(makeStroke('aabb0_' + k, 0, 40 + col * 25, 40 + row * 26, 14, 6));
      }
      for (let k = 0; k < 60; k++) {
        window.state.strokes.push(makeStroke('aabb1_' + k, 1, 40 + (k % 10) * 30, 40 + Math.floor(k / 10) * 30, 14, 6));
      }
      window.state._strokesBySheet = null;

      // Lasso a box around the first two rows of page 0 only.
      const box = [pl.x + 20, pl.y + 20, pl.x + 550, pl.y + 90];
      const down = [box[0], box[1]];
      lassoTool.onLassoDown({}, down, vp.worldToScreen(down[0], down[1], 'left'), 'left', vp);
      const ring = [
        [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]],
      ];
      const t0 = performance.now();
      for (const p of ring) {
        lassoTool.onLassoMove({}, p, vp.worldToScreen(p[0], p[1], 'left'), 'left', vp);
      }
      lassoTool.onLassoUp({}, vp);
      const elapsed = performance.now() - t0;

      const sel = window.state.selectedStrokes;
      const wrongSheet = sel.filter(s => s.sheet !== 0).length;
      const outside = sel.filter(s => {
        const b = s.bbox;
        return pl.x + b[2] < box[0] || pl.x + b[0] > box[2] ||
               pl.y + b[3] < box[1] || pl.y + b[1] > box[3];
      }).length;
      const expectedMin = 20 * 2; // two full rows of 20 strokes
      return { selected: sel.length, wrongSheet, outside, elapsed, expectedMin, total: window.state.strokes.length };
    })""")
    check("lasso selects only strokes whose AABB intersects the polygon (no cross-page leakage)",
          lasso_aabb_res["selected"] >= lasso_aabb_res["expectedMin"] and
          lasso_aabb_res["selected"] < lasso_aabb_res["total"] and
          lasso_aabb_res["wrongSheet"] == 0 and
          lasso_aabb_res["outside"] == 0,
          f"res={lasso_aabb_res}")

    selection_bounds_res = pg.evaluate("""() => {
      const vp = window.getViewport();
      const pl = vp.getPageLayout(0);
      const t0 = performance.now();
      let b = null;
      for (let i = 0; i < 50; i++) b = window.overlays.getSelectionBounds(window.state, vp);
      const elapsed = (performance.now() - t0) / 50;
      let expectedX0 = Infinity;
      let expectedY0 = Infinity;
      for (const s of window.state.selectedStrokes) {
        expectedX0 = Math.min(expectedX0, pl.x + s.bbox[0]);
        expectedY0 = Math.min(expectedY0, pl.y + s.bbox[1]);
      }
      return { hasBounds: !!b, x0: b ? b.x0 : null, y0: b ? b.y0 : null, expectedX0, expectedY0, elapsed };
    }""")
    check("selection bounds come from cached stroke bboxes without per-point scans",
          selection_bounds_res["hasBounds"] and
          abs(selection_bounds_res["x0"] - selection_bounds_res["expectedX0"]) < 0.01 and
          abs(selection_bounds_res["y0"] - selection_bounds_res["expectedY0"]) < 0.01,
          f"res={selection_bounds_res}")

    # -------------------------------------------------------------
    # T25: Hold-to-Snap Smart Shape Recognition (Plan 083)
    # -------------------------------------------------------------
    print("\n=== T25 Hold-to-Snap Shape Recognition ===", flush=True)
    shape_recog_res = pg.evaluate("""() => {
      const jitter = (i) => Math.sin(i * 2.7) * 1.1;
      const line = [];
      for (let i = 0; i < 40; i++) line.push({ x: 40 + i * 6, y: 200 + jitter(i) });
      const rect = [];
      const addEdge = (x0, y0, x1, y1, steps) => {
        for (let i = 0; i <= steps; i++) {
          const t = i / steps;
          if (rect.length && i === 0) continue;
          rect.push({ x: x0 + t * (x1 - x0) + jitter(i) * 0.6, y: y0 + t * (y1 - y0) + jitter(i + 3) * 0.6 });
        }
      };
      addEdge(100, 100, 260, 100, 12);
      addEdge(260, 100, 260, 220, 12);
      addEdge(260, 220, 100, 220, 12);
      addEdge(100, 220, 100, 100, 12);
      const circle = [];
      for (let i = 0; i <= 64; i++) {
        const th = (i / 64) * Math.PI * 2;
        circle.push({ x: 300 + Math.cos(th) * 70 + jitter(i) * 1.4, y: 300 + Math.sin(th) * 70 + jitter(i + 2) * 1.4 });
      }
      const tri = [];
      const verts = [[100, 500], [200, 500], [150, 400], [100, 500]];
      for (let e = 0; e < 3; e++) {
        for (let i = e === 0 ? 0 : 1; i <= 14; i++) {
          const t = i / 14;
          tri.push({
            x: verts[e][0] + t * (verts[e + 1][0] - verts[e][0]) + jitter(i) * 0.8,
            y: verts[e][1] + t * (verts[e + 1][1] - verts[e][1]) + jitter(i + 5) * 0.8,
          });
        }
      }
      const scribble = [];
      for (let i = 0; i < 60; i++) scribble.push({ x: 60 + i * 3, y: 380 + Math.sin(i * 0.55) * 40 });

      const recognize = window.Ink.recognizeFreehandShape;
      const rLine = recognize(line, 2);
      const rRect = recognize(rect, 2);
      const rCircle = recognize(circle, 2);
      const rTri = recognize(tri, 2);
      const rScribble = recognize(scribble, 2);
      const allFinite = (r) => r && r.points && r.points.length >= 2 && r.points.every(p => Number.isFinite(p.x) && Number.isFinite(p.y));
      return {
        line: rLine && rLine.kind, lineOk: allFinite(rLine),
        rect: rRect && rRect.kind, rectOk: allFinite(rRect),
        circle: rCircle && rCircle.kind, circleOk: allFinite(rCircle),
        triangle: rTri && rTri.kind, triangleOk: allFinite(rTri),
        scribble: rScribble ? rScribble.kind : null,
      };
    }""")
    check("recognizeFreehandShape classifies line, rectangle, circle and triangle with valid point arrays",
          shape_recog_res["line"] == "line" and shape_recog_res["lineOk"] and
          shape_recog_res["rect"] == "rect" and shape_recog_res["rectOk"] and
          shape_recog_res["circle"] == "ellipse" and shape_recog_res["circleOk"] and
          shape_recog_res["triangle"] == "triangle" and shape_recog_res["triangleOk"] and
          shape_recog_res["scribble"] is None,
          f"res={shape_recog_res}")

    pg.evaluate("""() => {
      window.state.activeTool = 'pen';
      window.state.smartShapeHoldEnabled = true;
      window.state.strokes = [];
      window.state._strokesBySheet = null;
      const vp = window.getViewport();
      const pl = vp.getPageLayout(0);
      window.__snapT0 = performance.now();
      window.penTool.onPenDown(
        { pressure: 0.6, timeStamp: window.__snapT0 }, [pl.x + 80, pl.y + 400], 'left', vp
      );
      for (let i = 1; i < 30; i++) {
        window.penTool.onPenMove(
          { pressure: 0.6, buttons: 1, timeStamp: window.__snapT0 + i * 8 },
          [pl.x + 80 + i * 6, pl.y + 400 + Math.sin(i * 1.7) * 1.2],
          'left', vp, { render: true }
        );
      }
      window.__snapRawCount = window.state.cur.points.length;
      window.__snapRawPts = window.state.cur.points.map(p => ({ x: p.x, y: p.y }));
    }""")
    pg.wait_for_timeout(650)
    snap_res = pg.evaluate("""() => {
      const snapped = window.state.holdSnappedShape;
      const cur = window.state.cur;
      const pts = cur ? cur.points : [];
      const p0 = pts[0] || null;
      const pN = pts[pts.length - 1] || null;
      let maxDev = 0;
      if (p0 && pN) {
        const dx = pN.x - p0.x, dy = pN.y - p0.y;
        const len = Math.hypot(dx, dy) || 1;
        for (const p of pts) {
          const d = Math.abs((p.x - p0.x) * dy - (p.y - p0.y) * dx) / len;
          maxDev = Math.max(maxDev, d);
        }
      }
      const reverted = window.penTool.revertHoldSnap(window.getViewport());
      const afterRevert = window.penTool && window.state.cur ? window.state.cur.points.length : 0;
      const rawRestored = !!window.state.cur &&
        window.state.cur.points.length === window.__snapRawCount;
      // Re-snap: rebuild the dwell and let the timer fire again.
      return {
        kind: snapped ? snapped.kind : null,
        pointCount: pts.length,
        maxDev,
        reverted,
        afterRevert,
        rawRestored,
        rawCount: window.__snapRawCount,
        holdActive: !!snapped,
      };
    }""")
    check("380 ms stationary hold snaps the live freehand stroke to a straight line",
          snap_res["holdActive"] and snap_res["kind"] == "line" and
          snap_res["maxDev"] < 0.01 and snap_res["pointCount"] <= 24 and
          snap_res["rawCount"] > 20,
          f"res={snap_res}")
    check("reverting a snap restores the exact raw freehand samples",
          snap_res["reverted"] and snap_res["rawRestored"] and
          snap_res["afterRevert"] == snap_res["rawCount"],
          f"res={snap_res}")
    pg.evaluate("""() => {
      if (window.state.cur) {
        window.penTool.onPenUp({}, window.getViewport());
      }
    }""")

    # -------------------------------------------------------------
    # T26: Dual-Mode Eraser — partial vector splitting (Plan 084)
    # -------------------------------------------------------------
    print("\n=== T26 Whole-Stroke vs Partial Split Eraser ===", flush=True)
    split_unit_res = pg.evaluate("""import('./js/tools/eraser.js').then((eraserTool) => {
      const mk = (pts) => ({
        id: 'split_probe', kind: 'pen', rgb: [0.1, 0.1, 0.1], base_width: 2,
        sheet: 0, deleted: false, points: pts,
        bbox: window.Ink.computeStrokeBbox(pts, 2),
      });
      const linePts = [];
      for (let i = 0; i <= 40; i++) linePts.push({ x: 100 + i * 5, y: 200, p: 0.8, w: 2 });
      const two = eraserTool.splitStrokeByCircle(mk(linePts), 200, 200, 12);
      const none = eraserTool.splitStrokeByCircle(mk(linePts), 200, 200, 500);
      const whole = eraserTool.splitStrokeByCircle(mk([{ x: 0, y: 0 }, { x: 1, y: 1 }]), 0.5, 0.5, 3);
      return {
        twoCount: two ? two.length : -1,
        twoKinds: two ? two.map(f => f.kind) : [],
        twoVec: two ? two.every(f => Array.isArray(f.points) && f.points.length >= 2 && !!(f._cachedPath2D || typeof Path2D === 'undefined')) : false,
        gapOk: two && two.length === 2
          ? (Math.hypot(two[0].points[two[0].points.length - 1].x - 188, 0) < 2.5 &&
             Math.hypot(two[1].points[0].x - 212, 0) < 2.5)
          : false,
        noneCount: none ? none.length : -1,
        wholeCount: whole ? whole.length : -1,
      };
    })""")
    check("splitStrokeByCircle yields exact-boundary vector fragments and full coverage erases everything",
          split_unit_res["twoCount"] == 2 and split_unit_res["twoVec"] and
          split_unit_res["gapOk"] and split_unit_res["noneCount"] == 0 and
          split_unit_res["wholeCount"] == 0,
          f"res={split_unit_res}")

    pg.locator("#btnDockEraser").click()
    pg.wait_for_timeout(60)
    first_mode = pg.evaluate("window.state.eraserMode")
    pg.locator("#btnDockEraser").click()
    pg.wait_for_timeout(60)
    second_mode = pg.evaluate("window.state.eraserMode")
    pg.locator("#btnDockEraser").click()
    pg.wait_for_timeout(60)
    third_mode = pg.evaluate("window.state.eraserMode")
    eraser_btn_state = pg.evaluate("""(() => {
      const b = document.getElementById('btnDockEraser');
      return { title: b.title, partialClass: b.classList.contains('eraser-partial'), mode: b.dataset.eraserMode };
    })()""")
    check("clicking the active eraser toggles partial split ↔ whole-stroke with a clear indicator",
          first_mode == "partial" and second_mode == "stroke" and third_mode == "partial" and
          eraser_btn_state["partialClass"] and eraser_btn_state["mode"] == "partial" and
          "Partial" in eraser_btn_state["title"],
          f"first={first_mode} second={second_mode} third={third_mode} btn={eraser_btn_state}")

    partial_erase_res = pg.evaluate("""import('./js/tools/eraser.js').then((eraserTool) => {
      const vp = window.getViewport();
      const pl = vp.getPageLayout(0);
      window.state.eraserMode = 'partial';
      window.state.eraserRadius = 14;
      window.state.strokes = [];
      window.state._strokesBySheet = null;
      const pts = [];
      for (let i = 0; i <= 60; i++) pts.push({ x: 60 + i * 5, y: 300, p: 0.8, w: 2.4 });
      const original = {
        id: 'partial_probe', kind: 'pen', rgb: [0.1, 0.1, 0.1], base_width: 2.4,
        sheet: 0, deleted: false, points: pts, bbox: window.Ink.computeStrokeBbox(pts, 2.4),
      };
      window.state.strokes.push(original);
      window.state._strokesBySheet = null;

      const wx = pl.x + 210;
      const wy = pl.y + 300;
      eraserTool.onEraserDown({}, [wx, wy], 'left', vp);
      eraserTool.onEraserUp();

      const live = window.state.strokes.filter(s => !s.deleted);
      return {
        liveCount: live.length,
        allVector: live.every(s => Array.isArray(s.points) && s.points.length >= 2),
        originalDeleted: original.deleted,
      };
    })""")
    undo_res = pg.evaluate("""import('./js/core/document.js').then((docOps) => {
      const before = window.state.strokes.filter(s => !s.deleted).length;
      docOps.performUndo();
      const afterUndo = window.state.strokes.filter(s => !s.deleted);
      docOps.performRedo();
      const afterRedo = window.state.strokes.filter(s => !s.deleted).length;
      return {
        before,
        afterUndo: afterUndo.length,
        restoredPoints: afterUndo.length === 1 ? afterUndo[0].points.length : -1,
        afterRedo,
      };
    })""")
    check("partial erase splits one stroke into two vector fragments with atomic undo/redo",
          partial_erase_res["liveCount"] == 2 and partial_erase_res["allVector"] and
          undo_res["before"] == 2 and undo_res["afterUndo"] == 1 and
          undo_res["restoredPoints"] >= 60 and undo_res["afterRedo"] == 2,
          f"erase={partial_erase_res} undo={undo_res}")
    pg.evaluate("window.state.eraserMode = 'stroke'")

    # -------------------------------------------------------------
    # T27: Smart PDF Export — page ranges & flatten (Plan 085)
    # -------------------------------------------------------------
    print("\n=== T27 Smart PDF Export (Ranges & Flatten) ===", flush=True)
    range_parse_res = pg.evaluate("""(() => {
      const p = window.parsePageRangeSpec;
      return {
        basic: p('1-3, 5, 8-10', 12),
        reversed: p('5-3', 10),
        clamped: p('0, 9-40', 10),
        dedup: p('2,2,2-3', 5),
        junk: p('abc, 4x, ,', 10),
        empty: p('', 10),
        oneBased: p('1', 3),
      };
    })()""")
    check("parsePageRangeSpec handles ranges, reversals, clamping, dedupe and junk input",
          range_parse_res["basic"] == [0, 1, 2, 4, 7, 8, 9] and
          range_parse_res["reversed"] == [2, 3, 4] and
          range_parse_res["clamped"] == [8, 9] and
          range_parse_res["dedup"] == [1, 2] and
          range_parse_res["junk"] == [] and
          range_parse_res["empty"] == [] and
          range_parse_res["oneBased"] == [0],
          f"res={range_parse_res}")

    export_ui_res = pg.evaluate("""(() => {
      window.toolbar.openSettingsModal && window.toolbar.closeSettingsModal();
      document.getElementById('exportModal').classList.remove('hidden');
      document.getElementById('btnHeaderExport').click();
      const sel = document.getElementById('exportRangeMode');
      const input = document.getElementById('exportCustomRangeInput');
      sel.value = 'custom';
      sel.dispatchEvent(new Event('change'));
      const customVisible = !input.classList.contains('hidden');
      const annotatedLabel = sel.querySelector('option[value="annotated"]').textContent;
      const hint = document.getElementById('exportRangeHint').textContent;
      const btn = document.getElementById('exportConfirmBtn');
      const btnBox = btn.getBoundingClientRect();
      const flatten = document.getElementById('exportFlattenCheckbox');
      sel.value = 'all';
      sel.dispatchEvent(new Event('change'));
      const customHidden = input.classList.contains('hidden');
      return {
        customVisible, customHidden, annotatedLabel, hint,
        btnHeight: btnBox.height, hasFlatten: !!flatten,
        options: [...sel.options].map(o => o.value),
      };
    })()""")
    check("export modal exposes range modes, custom input, flatten toggle and a 44px export button",
          export_ui_res["customVisible"] and export_ui_res["customHidden"] and
          export_ui_res["hasFlatten"] and export_ui_res["btnHeight"] >= 44 and
          export_ui_res["options"] == ["all", "annotated", "current", "custom"] and
          "Annotated Pages Only" in export_ui_res["annotatedLabel"] and
          "page" in export_ui_res["hint"],
          f"res={export_ui_res}")

    export_call_res = pg.evaluate("""(async () => {
      const originalInvoke = window.__TAURI__.core.invoke;
      let captured = null;
      window.__TAURI__.core.invoke = async (cmd, args) => {
        if (cmd === 'export_pdf_custom_dialog') {
          captured = { cmd, args };
          return '/tmp/exported.pdf';
        }
        return originalInvoke(cmd, args);
      };
      const pathBefore = window.state.currentDocPath;
      const payloadBefore = window.state.pdfBytes;
      let ok = false;
      try {
        ok = await window.exportPdfWithDialog({ selectedPages: [0, 2], flatten: true });
      } finally {
        window.__TAURI__.core.invoke = originalInvoke;
      }
      const pathAfter = window.state.currentDocPath;
      const payloadAfter = window.state.pdfBytes;
      return {
        ok,
        cmd: captured ? captured.cmd : null,
        selectedPages: captured ? captured.args.selectedPages : null,
        flatten: captured ? captured.args.flatten : null,
        hasStrokes: !!(captured && Array.isArray(captured.args.strokes)),
        pathUnchanged: pathBefore === pathAfter,
        payloadUnchanged: payloadBefore === payloadAfter,
      };
    })()""")
    check("export dispatches selectedPages/flatten without mutating the live session",
          export_call_res["ok"] and export_call_res["cmd"] == "export_pdf_custom_dialog" and
          export_call_res["selectedPages"] == [0, 2] and export_call_res["flatten"] is True and
          export_call_res["hasStrokes"] and export_call_res["pathUnchanged"] and
          export_call_res["payloadUnchanged"],
          f"res={export_call_res}")
    pg.evaluate("document.getElementById('exportModal').classList.add('hidden')")

    # -------------------------------------------------------------
    # T28: External file watcher & non-destructive reload (Plan 086)
    # -------------------------------------------------------------
    print("\n=== T28 External File Change Guard ===", flush=True)
    external_res = pg.evaluate("""(async () => {
      const originalInvoke = window.__TAURI__.core.invoke;
      let openCalled = false;
      window.__TAURI__.core.invoke = async (cmd, args) => {
        if (cmd === 'check_external_file_change') return true;
        if (cmd === 'open_pdf') {
          openCalled = true;
          return {
            page_infos: [
              { page_index: 0, width_pt: 612.0, height_pt: 792.0, template: 'blank' },
              { page_index: 1, width_pt: 612.0, height_pt: 792.0, template: 'blank' },
            ],
            loaded_strokes: [],
            loaded_images: [],
            loaded_texts: [],
            outline: [],
            bookmarks: [],
          };
        }
        return originalInvoke(cmd, args);
      };

      window.state.currentDocPath = '/tmp/inkwell-reload-test.pdf';
      window.state.isDirty = true;
      window.state.strokes = [{
        id: 'reload_keep_me', kind: 'pen', rgb: [0.2, 0.1, 0.4], cssColor: '#332f66',
        base_width: 2, sheet: 0, deleted: false,
        points: [{ x: 30, y: 40, p: 0.7, w: 2 }, { x: 90, y: 60, p: 0.7, w: 2 }],
        bbox: window.Ink.computeStrokeBbox([{ x: 30, y: 40, p: 0.7, w: 2 }, { x: 90, y: 60, p: 0.7, w: 2 }], 2),
      }];

      const detected = await window.checkForExternalChanges();
      const banner = document.getElementById('externalChangeBanner');
      const bannerVisible = !banner.classList.contains('hidden');
      const btn = document.getElementById('btnReloadExternalPdf');
      const btnHeight = btn ? btn.getBoundingClientRect().height : 0;

      const reloaded = await window.reloadExternalPdf();
      const strokesAfter = window.state.strokes.filter(s => !s.deleted).map(s => s.id);
      const pagesAfter = (window.state.pageInfos || []).length;
      const pageWidth = (window.state.pageInfos || [{}])[0].width_pt;
      const bannerHiddenAfter = banner.classList.contains('hidden');
      const dirty = window.state.isDirty;

      window.__TAURI__.core.invoke = originalInvoke;
      window.state.currentDocPath = null;
      return {
        detected, bannerVisible, btnHeight, openCalled, reloaded,
        strokesAfter, pagesAfter, pageWidth, bannerHiddenAfter, dirty,
      };
    })()""")
    check("external change detection shows a 44px non-destructive reload banner",
          external_res["detected"] and external_res["bannerVisible"] and
          external_res["btnHeight"] >= 44,
          f"res={external_res}")
    check("reload adopts the new base PDF while preserving unsaved annotations",
          external_res["openCalled"] and external_res["reloaded"] and
          external_res["strokesAfter"] == ["reload_keep_me"] and
          external_res["pagesAfter"] == 2 and abs(external_res["pageWidth"] - 612.0) < 0.01 and
          external_res["bannerHiddenAfter"] and external_res["dirty"],
          f"res={external_res}")

    # -------------------------------------------------------------
    # T30: Policy autosave, edits during a save, change-on-disk choices,
    #      set-aside changes (Plan 090)
    # -------------------------------------------------------------
    print("\n=== T30 Autosave & Safe Save ===", flush=True)
    autosave_res = pg.evaluate("""(async () => {
      const autosave = await import('./js/app/autosave.js');
      const ext = await import('./js/ui/external-change.js');
      const stub = window.__inkwell_stub;
      const saved = [];   // [{cmd, args}]
      const ticks = [];
      stub.autosave_tick = async (a) => {
        ticks.push(a);
        // Mirror FlushPolicy (unit-tested in Rust): idle 20 s, focus, 180 s.
        if (!a.dirty) return null;
        if (a.focusLost) return 'focus';
        if (a.sinceInputS >= 20) return 'idle';
        if (a.sinceFlushS >= 180) return 'interval';
        return null;
      };
      stub.save_pdf = async (a) => { saved.push({ cmd: 'save_pdf', args: a }); return a.outPathStr; };
      stub.save_pdf_dialog = async (a) => { saved.push({ cmd: 'save_pdf_dialog', args: a }); return '/tmp/notes (BezierNotes copy).pdf'; };

      window.state.currentDocPath = '/tmp/notes.pdf';
      window.state.autosaveEnabled = true;
      window.state.externalChangePending = false;
      document.querySelectorAll('.modal-overlay').forEach(m => m.classList.add('hidden'));
      const dirty = () => { window.state.isDirty = true; };
      const out = {};

      // 1. Recent edit: the policy says wait.
      dirty(); autosave._ageForTest(2000);
      out.recentNoSave = (await autosave.autosaveTick(false)) === null && saved.length === 0;

      // 2. 20 s idle: one silent save, no success toast.
      const toastsBefore = document.querySelectorAll('.toast').length;
      dirty(); autosave._ageForTest(21000);
      out.idleReason = await autosave.autosaveTick(false);
      out.idleSaved = saved.length === 1 && saved[0].cmd === 'save_pdf';
      out.idleSilent = !Array.from(document.querySelectorAll('.toast')).slice(toastsBefore)
        .some(t => /saved successfully/i.test(t.textContent));
      out.cleanAfter = window.state.isDirty === false;

      // 3. Focus loss saves even right after an edit.
      dirty(); autosave._ageForTest(1000);
      out.focusReason = await autosave.autosaveTick(true);

      // 4. Never mid-stroke, never with a modal open, never while the file
      //    changed on disk is unresolved.
      const n = saved.length;
      dirty(); autosave._ageForTest(60000);
      window.state.cur = { points: [] };
      out.noSaveMidStroke = (await autosave.autosaveTick(true)) === null;
      window.state.cur = null;
      const modal = document.getElementById('insertPageModal');
      modal.classList.remove('hidden');
      out.noSaveWithModal = (await autosave.autosaveTick(true)) === null;
      modal.classList.add('hidden');
      window.state.externalChangePending = true;
      out.noSaveWhilePending = (await autosave.autosaveTick(true)) === null;
      out.blockedNoWrites = saved.length === n;

      // 5. Banner: three 44 px choices; Keep mine resolves and autosave resumes.
      ext.showExternalChangeBanner();
      const ids = ['btnReloadExternalPdf', 'btnKeepMineExternal', 'btnSaveCopyExternal'];
      out.bannerButtons = ids.map(id => {
        const b = document.getElementById(id);
        return !!b && b.getBoundingClientRect().height >= 44;
      });
      out.noDismissX = !document.getElementById('btnDismissExternalChange');
      document.getElementById('btnKeepMineExternal').click();
      out.keepMineResolved = window.state.externalChangePending === false
        && document.getElementById('externalChangeBanner').classList.contains('hidden');
      out.resumed = (await autosave.autosaveTick(true)) === 'focus';

      // 6. Save a copy: Save As prefilled with "(BezierNotes copy)", then resolved.
      window.state.currentDocPath = '/tmp/notes.pdf';
      window.state.externalChangePending = true;
      ext.showExternalChangeBanner();
      out.copyOk = await ext.saveCopyExternal();
      const last = saved[saved.length - 1];
      out.copyDialog = last.cmd === 'save_pdf_dialog' && last.args.defaultName === 'notes (BezierNotes copy).pdf';
      out.copyResolved = window.state.externalChangePending === false;
      window.state.currentDocPath = '/tmp/notes.pdf';

      // 7. An edit made while a save is running keeps the document dirty, and
      //    the save carries the journal number its snapshot reflects.
      const ipc = await import('./js/core/ipc.js');
      let release;
      stub.save_pdf = (a) => new Promise(res => { saved.push({ cmd: 'save_pdf', args: a }); release = () => res(a.outPathStr); });
      dirty();
      const seqAtStart = ipc.currentJournalSeq();
      const p = window.commands.execute('file.save');
      await new Promise(r => setTimeout(r, 0));
      window.documentOps.addStroke({ id: 'during_save', kind: 'pen', rgb: [0, 0, 0], base_width: 2, sheet: 0,
        points: [{ x: 10, y: 10, p: 0.5 }, { x: 40, y: 20, p: 0.5 }] }, { recordHistory: false });
      release();
      out.manualOk = await p;
      out.dirtyAfterConcurrentEdit = window.state.isDirty === true;
      out.snapshotSeq = saved[saved.length - 1].args.journalSeq === seqAtStart;

      // 8. Journal calls carry increasing sequence numbers.
      const seqs = [];
      const realCommit = stub.commit_stroke;
      stub.commit_stroke = async (a) => { seqs.push(a.seq); return realCommit(a); };
      await ipc.commitStroke(0, 'pen', [0, 0, 0], 2, [{ x: 1, y: 1, p: 0.5 }], 'j1');
      await ipc.commitStroke(0, 'pen', [0, 0, 0], 2, [{ x: 2, y: 2, p: 0.5 }], 'j2');
      stub.commit_stroke = realCommit;
      out.seqsIncrease = seqs.length === 2 && seqs[1] === seqs[0] + 1;

      // 9. Changes set aside by "Don't Save" are offered, and Restore reopens
      //    with restoreShelved.
      const opened = [];
      const realOpen = stub.open_pdf;
      stub.open_pdf = async (a) => { opened.push(a); return Object.assign(await realOpen(a), { shelved_journal_entries: a.restoreShelved ? 0 : 3 }); };
      const loading = await import('./js/app/document-loading.js');
      const res = await ipc.openPdf('/tmp/notes.pdf');
      loading.handlePdfLoadResult('notes.pdf', '/tmp/notes.pdf', res);
      const offer = Array.from(document.querySelectorAll('.toast')).find(t => /chose not to save 3 changes/.test(t.textContent));
      const restoreBtn = offer && offer.querySelector('.toast-action');
      out.offerShown = !!restoreBtn && restoreBtn.getBoundingClientRect().height >= 44;
      if (restoreBtn) restoreBtn.click();
      await new Promise(r => setTimeout(r, 50));
      out.restoreReopened = opened.length === 2 && opened[1].restoreShelved === true;
      stub.open_pdf = realOpen;
      window.state.isDirty = false;
      return out;
    })()""")
    a = autosave_res
    check("autosave waits while you are still editing", a["recentNoSave"], f"res={a}")
    check("autosave saves silently after 20 s idle and marks the document clean",
          a["idleReason"] == "idle" and a["idleSaved"] and a["idleSilent"] and a["cleanAfter"], f"res={a}")
    check("switching away saves at once", a["focusReason"] == "focus", f"res={a}")
    check("no autosave mid-stroke, with a modal open, or while a changed file is unresolved",
          a["noSaveMidStroke"] and a["noSaveWithModal"] and a["noSaveWhilePending"] and a["blockedNoWrites"], f"res={a}")
    check("change-on-disk banner offers Reload / Keep mine / Save a copy at 44 px, no bare dismiss",
          all(a["bannerButtons"]) and a["noDismissX"], f"res={a}")
    check("Keep mine resolves the banner and autosave resumes", a["keepMineResolved"] and a["resumed"], f"res={a}")
    check("Save a copy opens Save As prefilled with '(BezierNotes copy)' and resolves",
          a["copyOk"] and a["copyDialog"] and a["copyResolved"], f"res={a}")
    check("an edit made during a save keeps the document dirty; the save carries its snapshot journal seq",
          a["manualOk"] and a["dirtyAfterConcurrentEdit"] and a["snapshotSeq"], f"res={a}")
    check("journalled calls carry increasing sequence numbers", a["seqsIncrease"], f"res={a}")
    check("set-aside changes are offered with a 44 px Restore that reopens with restoreShelved",
          a["offerShown"] and a["restoreReopened"], f"res={a}")

    # -------------------------------------------------------------
    # T31: Conflict copies and merge (Plan 092)
    # -------------------------------------------------------------
    print("\n=== T31 Conflict Copies & Merge ===", flush=True)
    merge_res = pg.evaluate("""(async () => {
      const merge = await import('./js/ui/merge.js');
      const ext = await import('./js/ui/external-change.js');
      const stub = window.__inkwell_stub;
      const calls = { preview: [], apply: [], trash: [], save: [] };
      const out = {};
      const stroke = (id, x) => ({ id, kind: 'pen', rgb: [0, 0, 0], base_width: 2, sheet: 0, deleted: false,
        points: [{ x, y: 100, p: 0.5, t: 0 }, { x: x + 40, y: 120, p: 0.5, t: 8 }] });
      const note = (id, text) => ({ id, sheet: 0, x: 50, y: 300, text, font_size: 14, color: '#000000',
        bold: false, italic: false, width: 120, height: 24 });
      const preview = {
        other_name: 'notes (1).pdf', added_strokes: 1, added_other: 0, removed: 1, changed: 0,
        conflicts: [{ id: 'n1', kind: 'note', ours: 'my wording', theirs: 'their wording', winner: 'theirs' }],
        pages_kept_by_ink: 0, pages_affected: [0],
      };
      stub.find_conflict_siblings = async () => [{ path: '/tmp/notes (1).pdf', name: 'notes (1).pdf',
        source: 'Google Drive or Dropbox copy', modified_ms: Date.now() - 2 * 3600 * 1000 }];
      stub.preview_merge = async (a) => { calls.preview.push(a); return preview; };
      stub.apply_merge = async (a) => { calls.apply.push(a); return {
        preview, strokes: [stroke('theirs1', 200)], images: [], texts: [note('n1', 'my wording')],
        bookmarks: [{ id: 'bm1', page: 0, label: 'From tablet', created_at: 5 }], incoming_stroke_ids: ['theirs1'] }; };
      stub.trash_conflict_copy = async (a) => { calls.trash.push(a); return null; };
      stub.save_pdf = async (a) => { calls.save.push(a); return a.outPathStr; };

      window.state.currentDocPath = '/tmp/notes.pdf';
      window.state.externalChangePending = false;
      document.querySelectorAll('.modal-overlay').forEach(m => m.classList.add('hidden'));
      window.documentOps.setDocument({ pageInfos: window.state.pageInfos, strokes: [stroke('mine1', 80)],
        images: [], textObjects: [note('n1', 'my wording')], bookmarks: [] });

      // 1. A conflict copy is found and offered, with two 44 px choices.
      const found = await merge.checkForConflictCopies();
      const banner = document.getElementById('conflictCopyBanner');
      out.bannerShown = !!found && !banner.classList.contains('hidden');
      out.bannerText = document.getElementById('conflictCopyDetail').textContent;
      out.bannerButtons = ['btnMergeConflictCopy', 'btnDismissConflictCopy']
        .map(id => document.getElementById(id).getBoundingClientRect().height >= 44);

      // 2. Merge opens the preview: counts, and the note edited on both sides
      //    with the newer version preselected.
      document.getElementById('btnMergeConflictCopy').click();
      await new Promise(r => setTimeout(r, 30));
      const modal = document.getElementById('mergeModal');
      out.modalOpen = !modal.classList.contains('hidden');
      out.previewFor = calls.preview.length === 1 && calls.preview[0].otherPath === '/tmp/notes (1).pdf'
        && Array.isArray(calls.preview[0].strokes) && calls.preview[0].strokes.length === 1;
      out.summary = Array.from(document.querySelectorAll('#mergeSummary li')).map(li => li.textContent);
      const radios = Array.from(document.querySelectorAll('input[name="merge-n1"]'));
      out.preselected = radios.find(r => r.checked)?.value;
      out.bothTexts = /my wording/.test(modal.textContent) && /their wording/.test(modal.textContent);
      out.choiceTarget = radios.every(r => r.closest('label').getBoundingClientRect().height >= 44);

      // 3. The user keeps their own wording; apply, save, highlight, offer Trash.
      radios.find(r => r.value === 'ours').click();
      document.getElementById('btnApplyMerge').click();
      await new Promise(r => setTimeout(r, 60));
      const a0 = calls.apply[0] || {};
      out.choicesSent = JSON.stringify(a0.takeOurs) === '["n1"]' && (a0.takeTheirs || []).length === 0;
      out.applied = window.state.strokes.map(s => s.id).join(',') === 'theirs1'
        && window.state.bookmarks.length === 1 && window.state.bookmarks[0].createdAt === 5;
      out.highlighted = !!window.state.mergeHighlight && window.state.mergeHighlight.ids.has('theirs1');
      out.savedAfter = calls.save.length === 1;
      out.modalClosed = modal.classList.contains('hidden');
      const offer = Array.from(document.querySelectorAll('.toast')).find(t => /Move copy to Trash/.test(t.textContent));
      const trashBtn = offer && offer.querySelector('.toast-action');
      out.trashOffered = !!trashBtn && trashBtn.getBoundingClientRect().height >= 44;
      if (trashBtn) trashBtn.click();
      await new Promise(r => setTimeout(r, 30));
      out.trashed = calls.trash.length === 1 && calls.trash[0].path === '/tmp/notes (1).pdf';

      // 4. The whole merge is one undo step, and redo puts it back.
      window.documentOps.performUndo();
      out.undone = window.state.strokes.map(s => s.id).join(',') === 'mine1' && window.state.bookmarks.length === 0;
      window.documentOps.performRedo();
      out.redone = window.state.strokes.map(s => s.id).join(',') === 'theirs1';

      // 5. The change-on-disk banner leads with Merge, and merging resolves it.
      window.state.externalChangePending = true;
      ext.showExternalChangeBanner();
      const first = document.querySelector('#externalChangeBanner .external-change-actions button');
      out.mergeFirst = first && first.id === 'btnMergeExternal' && first.getBoundingClientRect().height >= 44;
      first.click();
      await new Promise(r => setTimeout(r, 30));
      out.externalPreviewOfDisk = calls.preview.length === 2 && calls.preview[1].otherPath === null;
      document.getElementById('btnApplyMerge').click();
      await new Promise(r => setTimeout(r, 60));
      out.externalResolved = window.state.externalChangePending === false
        && document.getElementById('externalChangeBanner').classList.contains('hidden');

      // 6. A different document is refused with a message, and nothing opens.
      stub.preview_merge = async () => { throw 'notes (2).pdf is a different document'; };
      const toastsBefore = document.querySelectorAll('.toast-error').length;
      out.refused = (await merge.openMergePreview('/tmp/notes (2).pdf')) === false
        && modal.classList.contains('hidden')
        && document.querySelectorAll('.toast-error').length > toastsBefore;

      document.querySelectorAll('.toast').forEach(t => t.remove());
      window.state.isDirty = false;
      return out;
    })()""")
    m = merge_res
    check("a sync-client conflict copy is offered with its source and age, two 44 px choices",
          m["bannerShown"] and "Google Drive" in m["bannerText"] and "2 hours ago" in m["bannerText"]
          and all(m["bannerButtons"]), f"res={m}")
    check("Merge previews the other copy with the session's current annotations",
          m["modalOpen"] and m["previewFor"], f"res={m}")
    check("preview counts incoming and deleted items",
          any(s.startswith("+1 stroke") for s in m["summary"]) and any(s.startswith("\u22121 item") for s in m["summary"]),
          f"summary={m['summary']}")
    check("a note edited on both sides shows both texts, newer preselected, 44 px choices",
          m["preselected"] == "theirs" and m["bothTexts"] and m["choiceTarget"], f"res={m}")
    check("switching a conflict is sent with the merge, which lands, highlights and saves",
          m["choicesSent"] and m["applied"] and m["highlighted"] and m["savedAfter"] and m["modalClosed"], f"res={m}")
    check("after the merge the copy can be moved to the Trash (44 px action)",
          m["trashOffered"] and m["trashed"], f"res={m}")
    check("the merge is one undo step and redo restores it", m["undone"] and m["redone"], f"res={m}")
    check("change-on-disk banner leads with Merge, which merges the disk version and resolves",
          m["mergeFirst"] and m["externalPreviewOfDisk"] and m["externalResolved"], f"res={m}")
    check("merging a different document is refused with a message", m["refused"], f"res={m}")

