# BezierNotes Performance & Smoothness Benchmarks

Recorded before and after the frontend Canvas2D/UI and Rust core/backend performance optimizations.

## Reproducible Benchmark Commands

| Benchmark | Command | What it Measures |
|---|---|---|
| Ink Latency Regression Gate | `cd inkwell-app && python3 test_latency.py` | 11,901-sample real stylus capture, scribble, and heavy-page (2k strokes) input→draw, present, and long-task stalls |
| Live UI Smoothness | `python3 inkwell-app/bench_smoothness.py` | 2,000-stroke page panning (in-bounds & margin-overflow), continuous zoom, pen-up commit+pan, lasso drag, and 20-page continuous scroll |
| JS Engine Microbenchmarks | `node inkwell-app/bench_engine.mjs` | `traceRibbonContour`, `openPolylineToCubics`, `computeStrokeBbox`, 1,000-page `Viewport` lookups, and 10,000-stroke linear vs 2D spatial-grid eraser queries |
| Rust Core Engine | `cargo run --release -q -p inkwell-core --example bench_core` | 1,000-stroke RDP simplification, ribbon outline generation, sidecar encode/read, incremental PDF save, and annotation reconciliation |
| Rust PDFium Scroll Render | `cargo run --release -q -p inkwell-pdf --example bench_scroll_render -- Higher_Math_Bangla_chapter_3.pdf` | 15-page HiDPI (2×) per-page reload + 4-tile crop vs. persistent `PdfDocument` + zero-copy full-page render |

---

## Before vs. After Results

### 1. Live UI Smoothness (`inkwell-app/bench_smoothness.py`, 2,000 strokes/page & 20-page scroll)

| Scenario | Metric | Before | After | Speedup |
|---|---|---:|---:|---:|
| `pan_inbounds_2k` (30 pan frames) | avg / p50 / p95 / max | 3.00 / 0.20 / 1.00 / 82.60 ms | **1.09 / 0.00 / 0.10 / 31.80 ms** | **2.8× avg / 10× p95** |
| `pan_margin_2k` (2k strokes + 3 margin strokes) | avg / p50 / p95 / max | 4.09 / 3.70 / 6.40 / 7.90 ms | **0.22 / 0.20 / 0.50 / 0.60 ms** | **18.6× avg / 18.5× p50** |
| `zoom_2k` (25 continuous zoom steps) | avg / p50 / p95 / max | 3.97 / 3.80 / 5.50 / 5.80 ms | **0.07 / 0.10 / 0.20 / 0.30 ms** | **56.7× avg / 38.0× p50** |
| `commit_then_pan_2k` (10 pen-up + pan cycles) | avg / p50 / max | 51.48 / 50.40 / 61.20 ms | **5.18 / 0.50 / 38.70 ms** | **9.9× avg / 100.8× p50** |
| `lasso_drag_2k` (40 lasso move events) | avg / p50 / p95 / max | 0.94 / 0.40 / 3.00 / 10.90 ms | **0.03 / 0.00 / 0.10 / 0.30 ms** | **31.3× avg / 36.3× max** |
| `scroll_multipage_20p` (80 scroll frames, 25ms PDFium) | avg / p50 / max / visible misses | 4 tiles/page + debounced prefetch | **0.31 / 0.30 / 0.90 ms / 0 visible misses** | **1.0 atomic IPC/page, 0% blank pop-in** |

### 2. Ink Latency Gate (`inkwell-app/test_latency.py`)

| Workload | Metric | Before | After | Change |
|---|---|---|---|---|
| Gate result | Pass / Fail | **FAIL** (capture max 215.8 ms; confirm 104 ms > 50 ms) | **PASS** (first pass, speed scale 1.00) | Fixed stall regression |
| `capture` (11,901 samples) | p50 / p99 / max / long tasks | 0.20 / 1.00 / 215.8 ms / 5 | **0.10 / 0.70 / 4.9 ms / 1** | **44× lower max stall, -80% long tasks** |
| `scribble` (700 samples) | p50 / p99 / p99 draw / max | 0.20 / 0.70 / 0.60 / 2.5 ms | **0.00 / 0.40 / 0.30 / 2.1 ms** | **2× faster draw** |
| `heavy` (700 samples, 2k strokes) | p50 / p99 / max / long tasks | 0.10 / 0.50 / 1.0 ms / 2 | **0.10 / 0.40 / 0.8 ms / 1** | **-50% long tasks** |

### 3. JS Engine Microbenchmarks (`inkwell-app/bench_engine.mjs`)

| Benchmark | Before | After | Speedup |
|---|---:|---:|---:|
| `traceRibbonContour` (32 pts × 5,000) | 520.76 ms | **198.83 ms** | **2.6×** |
| `traceRibbonContour` (200 pts × 1,000) | 831.38 ms | **245.02 ms** | **3.4×** |
| `openPolylineToCubics` (64 pts × 5,000) | 810.14 ms | **157.28 ms** | **5.2×** |
| `computeStrokeBbox` (200 pts × 5,000) | 14.44 ms | **11.26 ms** | **1.3×** |
| `viewport.getVisiblePages` (1,000 pages × 10k) | 119.48 ms | **0.77 ms** | **154×** |
| `viewport.getActivePageInView` (1,000 pages × 10k) | 64.85 ms | **0.59 ms** | **110×** |
| `viewport.worldToPage` (1,000 pages × 10k) | 57.92 ms | **6.01 ms** | **9.6×** |
| Eraser hit-test (10k strokes × 2k moves, same-run) | 512.24 ms (linear AABB) | **95.47 ms** (2D spatial hash grid) | **5.4×** |

### 4. Rust Core Engine (`inkwell/crates/inkwell-core/examples/bench_core.rs`, `--release`)

| Benchmark (1,000 strokes) | Before | After | Speedup | Notes |
|---|---:|---:|---:|---|
| `simplify_1k` (33,000 pts) | 1.869 ms | **0.938 ms** | **2.0×** | Squared-distance RDP + precomputed tolerance |
| `ribbon_path_1k` (127,000 cmds) | 9.922 ms | **4.699 ms** | **2.1×** | Eliminated `f64::hypot`, duplicate loop check, reversed in-place |
| `sidecar_encode_1k` (260,214 bytes) | 2.406 ms | **2.131 ms** | **1.13×** | Byte-identical output |
| `pdf_save_1k` (incremental PDF save) | 400.475 ms (2,311,627 B) | **199.501 ms** (2,320,655 B) | **2.01×** | Reusable zlib `Compress` (level 4) + zero-alloc `write_coord`, +0.39% file size |
| `read_sidecar_1k` | 5.247 ms | **4.754 ms** | **1.10×** | Plus single-parse `PdfFile::read_sidecar_status` on open |
| `reconcile_1k` | 14.757 ms | **13.658 ms** | **1.08×** | Shares already-parsed xref index on session open |

### 5. Rust PDFium Multi-Page Scroll Rasterization (`bench_scroll_render.rs`, 15 pages @ 2× HiDPI)

| Path (15 consecutive pages, 85.7 MB RGBA total) | Total | Per-Page | Speedup |
|---|---:|---:|---:|
| Per-page `PdfDocument` reload + `as_raw_bytes()` + 4-tile crop | 575.67 ms | 38.38 ms | 1.00× |
| Persistent `PdfDocument` worker + zero-copy `PdfBitmap::from_bytes` + atomic page | **359.18 ms** | **23.95 ms** | **1.60×** (-14.4 ms/page) |
| IPC wire transfer per 2× page (`render_tile`: raw RGBA vs. fast lossless RGB PNG) | 5,712,768 B | **518,665 B** (4.09 ms off-lock) | **11.0× smaller** (up to 40–60× smaller on clean vector slides) |

---

## Pass 2 — Full-Stack Engine, Rendering, PDF Core & Stability Optimization

Same-machine, idle before/after comparison on top of the Pass 1 baseline above.

### Key Architectural Optimizations

**Frontend Engine & Frame Pipeline**
- **Single-pass streaming ribbon cubics (`inkwell-app/src/js/ink.js`)**: Fused `traceOpenCubicEdge` from 3 array passes (`_kt` + `_mx/_my` + emit) into 1 scalar-register streaming pass with lazy handle-clamp `Math.sqrt` (`segLen2 * 0.2025`), eliminated `pushL`/`pushR` closures and intermediate `_snx`/`_sny` passes on open strokes, applied the exact algebraic bisector miter identity (`h / (1 + dot)` for `dot >= 0.43637`, zero `sqrt`), and pooled `_mw` inside `ensureRibbonBuf` for `openPolylineToCubics`. Preserves all `docs/ink-smoothness.md` invariants and passes all 17/17 smoothness tests.
- **Memoized stationery templates & `Path2D` caching (`inkwell-app/src/js/render/templates.js`)**: Bounded memoization of `parseTemplateSpec` (eliminates 4× per-page regex/luminance recomputation per frame), `WeakMap`-cached `CanvasPattern` for dot grids, and bounded `Path2D` caching for `ruled`, `wide_ruled`, `grid`, `graph`, `isometric`, and `music` templates.
- **Zero-allocation compositor fast paths & bounded caches (`inkwell-app/src/js/render/compositor.js`, `tiles.js`)**:
  - Single-layer pen-up O(1) dry-cache update (skips O(N) stroke scans when a sheet has one layer).
  - Zero-allocation natural-tier render path in `drawPageContent` when no item has explicit `zOrder`/`z_order` (eliminates per-stroke wrapper object allocations and `Array.prototype.sort` on 2,000-stroke pages).
  - Reuses `paneModel`/`getVisiblePages` within `redrawAll`, coalesces unchanged `scheduleLookaheadPrefetch` signatures, and bounds `_boundsMemo` and `_backendPrefetchedAt` against unbounded growth in marathon sessions.
- **Zero-DOM-thrash zoom/pinch/scroll chrome (`toolbar.js`, `main.js`, `scrollbar.js`)**: Skips `querySelectorAll('.zoom-menu-item')` when `#zoomMenuPopover` is hidden, dedupes `#zoomLevelDisplay.textContent` writes, and avoids layout-triggering thumb `height`/`top` writes with GPU-composited `translate3d` in `scrollbar.js`.

**Rust Core, Tile Pipeline & Stability**
- **SIMD pure-Rust zlib (`inkwell/crates/inkwell-core/Cargo.toml`)**: Switched `flate2` from `rust_backend` (`miniz_oxide`) to `zlib-rs` (already in `Cargo.lock`, zero C deps), combined with reusable `compress_buf`/`content_buf` scratch buffers and `Compression::new(2)` in `PdfFile`.
- **Zero-allocation streaming PDF dictionary & array parsers (`pdfobj.rs`, `pdf/mod.rs`, `pdf/reconcile.rs`)**: Replaced allocating `dict_get` (`dict_entries()` Vec per lookup) with early-exit streaming `dict_visit` / `dict_visit_at` (eliminating 6× full `/InkList` scans per annotation during reconcile and save), zero-alloc `refs_in_array`, zero-alloc stack `[f64; 4]` `resolve_rectangle_in`, and single-map stack-formatted `u128` hex lookup in `reconcile_with_live_annots`.
- **Fast-path `Brush::width_for` & streaming Rust cubics (`inkwell/crates/inkwell-core/src/ink.rs`)**: Skips libm `f64::powf` when `gamma == 1.0`, streams `open_polyline_to_cubics` without intermediate `t`/`m` `Vec`s, and applies the zero-sqrt miter identity + streaming normals on open strokes.
- **Cached full-page PNG tiles & SIMD-friendly RGBA→RGB (`state.rs`, `commands/render.rs`)**: Added lazy `OnceLock<Arc<Vec<u8>>>` `encoded_png` on `CachedPageBitmap` so repeated full-page tile hits (split view, tab switches, re-zoom) bypass RGBA→RGB and PNG encoding entirely, and switched RGBA→RGB stripping to bounds-check-free `as_chunks::<4>` / `as_chunks_mut::<3>`.
- **Mutex stability (`main.rs`)**: Replaced startup `.lock().unwrap()` calls with `commands::lock_or_recover`.

### Pass 2 Before vs. After Results

#### JS Engine Microbenchmarks (`node inkwell-app/bench_engine.mjs`)

| Benchmark | Pass 2 Before | Pass 2 After | Improvement |
|---|---:|---:|---:|
| `traceRibbonContour` (32 pts × 5,000) | 130.23 ms | **80.02 ms** | **1.63× faster (-38.6%)** |
| `traceRibbonContour` (200 pts × 1,000) | 150.78 ms | **98.68 ms** | **1.53× faster (-34.6%)** |
| `openPolylineToCubics` (64 pts × 5,000) | 97.76 ms | **69.26 ms** | **1.41× faster (-29.2%)** |

#### Rust Core Engine (`cargo run --release -q -p inkwell-core --example bench_core`)

| Benchmark (1,000 strokes) | Pass 2 Before | Pass 2 After | Improvement |
|---|---:|---:|---:|
| `simplify_1k` (33,000 pts) | 0.727 ms | **0.661 ms** | **1.10× faster (-9.1%)** |
| `ribbon_path_1k` (127,000 cmds) | 3.923 ms | **2.822 ms** | **1.39× faster (-28.1%)** |
| `pdf_save_1k` (incremental PDF save) | 118.807 ms (2,246,904 B) | **63.304 ms** (2,276,983 B) | **1.88× faster (-46.7%, +1.3% bytes)** |
| `reconcile_1k` (live Layer 2 ↔ Layer 3) | 9.836 ms | **5.299 ms** | **1.86× faster (-46.1%)** |

#### Live UI Smoothness & Ink Latency Gate (`bench_smoothness.py` & `test_latency.py`)

| Benchmark | Metric | Pass 2 Before | Pass 2 After | Improvement |
|---|---|---:|---:|---:|
| `zoom_2k` (25 continuous zoom steps) | avg frame | 0.06 ms | **0.04 ms** | **1.50× faster (-33%)** |
| `commit_then_pan_2k` (10 pen-up + pan cycles) | avg / p95 / max | 0.49 / 3.0 / 3.0 ms | **0.43 / 2.7 / 2.7 ms** | **-12% avg / -10% max** |
| `test_latency.py` `heavy` (2k strokes) | p99 input→draw / p99 draw / max | 0.50 / 0.40 / 1.0 ms | **0.40 / 0.30 / 0.6 ms** | **-20% input→draw / -40% max** |
| `test_latency.py` `heavy` (2k strokes) | p99 present | 72.6 ms | **18.8 ms** | **3.86× faster (-74%)** |
| `test_latency.py` `scribble` | p99 present | 35.6 ms | **27.9 ms** | **-22%** |
| `test_latency.py` `capture` (11,901 samples) | p99 present | 30.1 ms | **27.9 ms** | **-7%** |
