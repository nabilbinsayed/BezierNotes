"""Extended Playwright UI smoothness benchmark for BezierNotes.

Measures real frame times across the highest-impact user scenarios:
  1. pan_inbounds_2k:    panning a page with 2,000 in-bounds strokes (dry cache hits)
  2. pan_margin_2k:      panning a page with 2,000 strokes where 3 spill past the margin
  3. zoom_2k:            continuous pinch/wheel zooming on a 2,000-stroke page
  4. commit_then_pan_2k: committing 10 strokes on a 2,000-stroke page interleaved with pan frames
  5. lasso_drag_2k:      drawing a freeform lasso loop over a 2,000-stroke page

Run: python3 inkwell-app/bench_smoothness.py
"""
import json, pathlib, shutil, sys
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent
URL = (ROOT / "src" / "index.html").as_uri()

STUB = """
window.__inkwell_stub = {
  render_tile: async (args) => {
    const rect = (args && args.rect) || [0, 0, 256, 256];
    const px = (args && args.px) || 256;
    const rw = Math.max(1, rect[2] - rect[0]), rh = Math.max(1, rect[3] - rect[1]);
    const span = (rw <= 512 && rh <= 512) ? 512 : Math.max(rw, rh);
    const w = Math.round(rw * px / span) || 1, h = Math.round(rh * px / span) || 1;
    return new Array(w * h * 4).fill(255);
  },
  get_page_text_data: async () => ({ page_index: 0, text: '', lines: [], chars: [], spans: [] }),
  commit_stroke: async (args) => (args && args.clientId) ? String(args.clientId) : 's',
  create_blank_document: async () => ({ page_infos: [
    { page_index: 0, width_pt: 595.0, height_pt: 842.0 },
    { page_index: 1, width_pt: 595.0, height_pt: 842.0 }], outline: [] }),
  open_pdf: async () => ({ page_infos: [{ page_index: 0, width_pt: 595.0, height_pt: 842.0 }], outline: [] }),
  get_document_outline: async () => [],
  autosave_tick: async () => null,
  find_conflict_siblings: async () => [],
};
window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
  const f = window.__inkwell_stub[cmd];
  return typeof f === 'function' ? await f(args) : null;
} };
window.__TAURI__ = { core: { invoke: window.__TAURI_INTERNALS__.invoke } };
"""

SCRIPT = """async () => {
  const vp = (await import('./js/app/viewport-ref.js')).getViewport();

  function makeStrokes(count, spillCount = 0) {
    const strokes = [];
    for (let i = 0; i < count; i++) {
      const pts = [];
      const spill = i < spillCount ? -45 : 0;
      for (let k = 0; k < 24; k++) {
        pts.push({
          x: 40 + spill + (i % 50) * 9 + k * 2,
          y: 40 + Math.floor(i / 50) * 18 + Math.sin(k / 3) * 4,
          p: 0.5,
          w: 1.6,
          t: k * 4,
        });
      }
      const s = { id: 'seed_' + i, kind: 'pen', rgb: [0.1, 0.1, 0.2], base_width: 1.6, sheet: 0, points: pts };
      s.bbox = window.Ink.computeStrokeBbox(s.points, s.base_width);
      strokes.push(s);
    }
    return strokes;
  }

  function stats(arr) {
    const s = arr.slice().sort((a, b) => a - b);
    const pct = (q) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
    const avg = s.reduce((a, b) => a + b, 0) / s.length;
    return {
      n: s.length,
      avg_ms: +avg.toFixed(2),
      p50_ms: +pct(0.5).toFixed(2),
      p95_ms: +pct(0.95).toFixed(2),
      p99_ms: +pct(0.99).toFixed(2),
      max_ms: +s[s.length - 1].toFixed(2),
    };
  }

  async function settle() {
    for (let i = 0; i < 4; i++) await new Promise(r => requestAnimationFrame(r));
  }

  const out = {};

  // 1. Pan 2,000 in-bounds strokes (30 frames)
  window.documentOps.setDocument({ pageInfos: window.state.pageInfos, strokes: makeStrokes(2000, 0), images: [], textObjects: [], bookmarks: [] });
  vp.setZoom(1.0);
  await settle();
  {
    const times = [];
    for (let f = 0; f < 30; f++) {
      const t0 = performance.now();
      vp.setPan(vp.panX + (f % 2 === 0 ? 3 : -3), vp.panY, 'left');
      window.compositor.redrawAll();
      times.push(performance.now() - t0);
    }
    out.pan_inbounds_2k = stats(times);
  }

  // 2. Pan 2,000 strokes with 3 spilling past margin (30 frames)
  window.documentOps.setDocument({ pageInfos: window.state.pageInfos, strokes: makeStrokes(2000, 3), images: [], textObjects: [], bookmarks: [] });
  vp.setZoom(1.0);
  await settle();
  {
    const times = [];
    for (let f = 0; f < 30; f++) {
      const t0 = performance.now();
      vp.setPan(vp.panX + (f % 2 === 0 ? 3 : -3), vp.panY, 'left');
      window.compositor.redrawAll();
      times.push(performance.now() - t0);
    }
    out.pan_margin_2k = stats(times);
  }

  // 3. Continuous zoom on 2,000 strokes (25 zoom steps)
  window.documentOps.setDocument({ pageInfos: window.state.pageInfos, strokes: makeStrokes(2000, 0), images: [], textObjects: [], bookmarks: [] });
  vp.setZoom(1.0);
  await settle();
  {
    const times = [];
    for (let f = 0; f < 25; f++) {
      const t0 = performance.now();
      vp.setZoom(1.0 + (f + 1) * 0.03, [680, 430], 'left');
      window.compositor.redrawAll();
      times.push(performance.now() - t0);
    }
    out.zoom_2k = stats(times);
  }

  // 4. Commit a stroke then pan on 2,000-stroke page (10 cycles)
  window.documentOps.setDocument({ pageInfos: window.state.pageInfos, strokes: makeStrokes(2000, 0), images: [], textObjects: [], bookmarks: [] });
  vp.setZoom(1.0);
  await settle();
  {
    const times = [];
    for (let c = 0; c < 10; c++) {
      const pts = Array.from({ length: 30 }, (_, k) => ({ x: 100 + c * 20 + k * 2, y: 100 + k * 2, p: 0.5, w: 2.0, t: k * 4 }));
      const s = { id: 'new_' + c, kind: 'pen', rgb: [0.1, 0.2, 0.6], base_width: 2.0, sheet: 0, points: pts, bbox: window.Ink.computeStrokeBbox(pts, 2.0) };
      const t0 = performance.now();
      window.documentOps.addStroke(s, { recordHistory: true });
      window.compositor.drawCommittedStroke(s);
      vp.setPan(vp.panX + 2, vp.panY, 'left');
      window.compositor.redrawAll();
      times.push(performance.now() - t0);
    }
    out.commit_then_pan_2k = stats(times);
  }

  // 5. Freeform lasso drag over 2,000-stroke page (40 pointer moves)
  window.documentOps.setDocument({ pageInfos: window.state.pageInfos, strokes: makeStrokes(2000, 0), images: [], textObjects: [], bookmarks: [] });
  vp.setZoom(1.0);
  window.toolManager.setTool('lasso');
  await settle();
  {
    const times = [];
    window.state.lassoPath = [[100, 100]];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      window.lassoTool.onLassoMove({ clientX: 200 + i * 3, clientY: 200 + i * 2 }, [100 + i * 3, 100 + i * 2], [200 + i * 3, 200 + i * 2], 'left', vp);
      times.push(performance.now() - t0);
    }
    window.state.lassoPath = null;
    out.lasso_drag_2k = stats(times);
  }

  // 6. Continuous multi-page scroll (20 pages, 25ms simulated PDFium render latency)
  {
    const tilesMod = await import('./js/render/tiles.js');
    const loading = await import('./js/app/document-loading.js');
    const origRenderTile = window.__inkwell_stub.render_tile;
    let totalTileCalls = 0;
    let visibleMissCalls = 0;
    window.__inkwell_stub.render_tile = async (args) => {
      totalTileCalls += 1;
      if (!args || args.priority !== 'low') visibleMissCalls += 1;
      await new Promise(r => setTimeout(r, 25));
      return await origRenderTile(args);
    };
    const pages20 = Array.from({ length: 20 }, (_, i) => ({ page_index: i, width_pt: 595.0, height_pt: 842.0 }));
    loading.handlePdfLoadResult('scroll20.pdf', '/tmp/scroll20.pdf', {
      page_infos: pages20, loaded_strokes: [], loaded_images: [], loaded_texts: [], outline: [], bookmarks: [], sidecar_state: 'absent',
    });
    vp.setZoom(1.0);
    await new Promise(r => setTimeout(r, 180)); // initial load + lookahead warm
    const initialCalls = totalTileCalls;
    const initialVisibleMisses = visibleMissCalls;

    // Scroll continuously down through pages 1..10 (~1 page every 160ms across 16ms frames)
    const frameTimes = [];
    for (let step = 0; step < 80; step++) {
      const t0 = performance.now();
      vp.setPan(vp.panX, vp.panY - 108, 'left');
      window.compositor.redrawTiles();
      frameTimes.push(performance.now() - t0);
      await new Promise(r => setTimeout(r, 16));
    }
    const scrollTileCalls = totalTileCalls - initialCalls;
    const scrollVisibleMisses = visibleMissCalls - initialVisibleMisses;
    window.__inkwell_stub.render_tile = origRenderTile;
    out.scroll_multipage_20p = {
      ...stats(frameTimes),
      cached_pages: tilesMod.getTileCacheSize(),
      scroll_total_ipc_calls: scrollTileCalls,
      scroll_visible_misses: scrollVisibleMisses,
    };
  }

  return out;
}"""

def main():
    exe = shutil.which("chromium") or shutil.which("google-chrome-stable") or shutil.which("chrome")
    with sync_playwright() as pw:
        opts = {"headless": True, "args": ["--allow-file-access-from-files", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"]}
        if exe:
            opts["executable_path"] = exe
        b = pw.chromium.launch(**opts)
        pg = b.new_context(viewport={"width": 1360, "height": 860}).new_page()
        pg.add_init_script(STUB)
        pg.goto(URL)
        pg.wait_for_timeout(500)
        btn = pg.locator("#btnWelcomeNewNote")
        if btn.count() > 0 and btn.is_visible():
            btn.click()
            pg.wait_for_timeout(400)
        res = pg.evaluate(SCRIPT)
        print(json.dumps(res, indent=2))
        b.close()

if __name__ == "__main__":
    main()
