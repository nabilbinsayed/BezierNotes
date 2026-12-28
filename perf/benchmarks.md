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
| Live Desktop RAM Benchmark | `python3 tools/bench_memory.py` | End-to-end live `inkwell-app` + `WebKitWebProcess` + `WebKitNetworkProcess` RSS / PSS / Swap across Welcome, blank note, 9.2 MB PDF open, 15-page scroll, zoom+ink+save, multi-PDF, and close |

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

---

## Pass 3 — End-to-End RAM & Allocator Optimization

Same-machine, idle before/after comparison on the real compiled release binary (`target/release/inkwell-app --features qa-bridge`) via `python3 tools/bench_memory.py`.

### Key Memory & Efficiency Optimizations

**Rust Backend, PDF Core & Linux Allocator**
- **Eliminated 4–5× PDF byte duplication (`state.rs`, `commands/open/`, `save.rs`, `pages.rs`, `render.rs`, `xref.rs`, `pdf/mod.rs`)**:
  - Replaced duplicate `original_pdf_bytes` copies with zero-copy `SharedPdfSlice` + `original_base_len` sharing a single `Arc<Vec<u8>>` across open/save/page-ops.
  - Replaced `RenderWorker`'s full-PDF clone (`load_pdf_from_byte_vec`) with zero-copy `SharedArcReader` (`load_pdf_from_reader`) and added `evict_cached_doc` on every `pdf_bytes` replacement (open, save, page edit, unlock, close).
  - Replaced `PdfFile::open(bytes.to_vec())` encryption probe in `extract_pdf_meta_checked` with zero-copy `ObjIndex::is_encrypted(bytes)`, and fused `drop_canvas_tiles` + `load_session_document` into one `PdfFile` parse.
  - Replaced `Vec::reserve` geometric doubling in `PdfFile::finish()` and `ObjIndex::build()` with `reserve_exact` + `shrink_to_fit()` (eliminating 2× PDF-size virtual/swap spikes on large PDFs).
  - Streamed Welcome/Studio PDF cover thumbnails directly from disk via `pdfium.load_pdf_from_file` instead of `std::fs::read` (eliminating up to 12 × 128 MiB file reads on startup).
- **Compact PNG-only full-page backend cache (`state.rs`, `commands/render.rs`)**:
  - Atomic full-page renders now encode fast lossless PNG, store only the compact PNG (~150–450 KiB) in `page_bitmap_cache`, and immediately drop the 6–38 MiB raw RGBA buffer.
  - Tightened per-session budgets: `PageBitmapLruCache` from 256 MiB / 64 entries → **32 MiB / 24 entries** (max 3 raw RGBA pages for sub-tile cropping; background tabs drop raw RGBA on tab switch), and `PageTextLruCache` from 32 MiB / 512 pages → **8 MiB / 128 pages**.
- **Linux glibc allocator & WebKitGTK tuning (`main.rs`, `pinch_linux.rs`)**:
  - Configured `mallopt(M_ARENA_MAX, 2)`, `M_MMAP_THRESHOLD = 128 KiB`, `M_TRIM_THRESHOLD = 128 KiB` (and exported `MALLOC_ARENA_MAX=2` / `MALLOC_MMAP_THRESHOLD_=131072` to WebKit child processes) plus `malloc_trim(0)` after cache clears/saves/closes — eliminating 64 MiB glibc thread-arena hoarding across Tokio worker threads.
  - Configured WebKitGTK `WEBKIT_CACHE_MODEL_DOCUMENT_VIEWER` and non-killing `WebKitMemoryPressureSettings` (`kill_threshold = 0.0`, `memory_limit = 220 MiB`) so WebKit promptly runs GC and `bmalloc` scavenging instead of hoarding dead decoded image blobs.

**Frontend Canvases, Tile Caches & Blank Pages**
- **Lazy canvas backing stores & WebKit compositing surface release (`compositor.js`, `pen.js`, `thumbnails.js`, `document-loading.js`)**:
  - Kept `#highlights` at `0×0` + `display: none` whenever no multiply highlighters are visible (eliminating its 15–30 MiB backing store and isolated `mix-blend-mode` compositing surface).
  - Released all 4 stage canvases (`0×0` + `display: none`) on the Welcome screen and on document close; capped canvas DPR at `2.0`.
  - Added 3s idle disposal for `_wetLayer` (the 5th full-viewport wet-chunk canvas in `pen.js`) with immediate disposal on document close.
  - Made sidebar thumbnail canvases lazy-allocated (`0×0` until scrolled into view, zeroed on prune, released on drawer close) and capped rendered thumbnails at 24.
- **Right-sized frontend caches & blank-page vector fast path (`tiles.js`, `compositor.js`, `open/bytes.rs`, `pages.rs`)**:
  - Lowered `TILE_CACHE_MAX_BYTES` from 192 MiB → **28 MiB** (`TILE_CACHE_MAX` 240 → 36, `THUMB_CACHE_MAX` 80 → 20), added `evictTilesForDoc(docId)` on tab close, and tightened directional lookahead (`+1..+2` full-res, `+3..+5/-1` 512px preview).
  - Engaged offscreen `#dry` page caching (`DRY_CACHE_MAX_PAGES` 12 → 4, `DRY_CACHE_MAX_BYTES` 96 → 32 MiB) only on pages with >= 32 strokes, >= 1 image, or >= 8 text notes (empty/lightweight ruled notes draw directly in <0.15 ms with 0 MiB offscreen canvas RAM).
  - Marked fresh blank/whiteboard pages with `PageInfo.blank = true` so the frontend skips redundant PDFium rasterization of empty white pages.

### Pass 3 Before vs. After Results

#### 1. Live App Memory (`python3 tools/bench_memory.py`, `Higher_Math_Bangla_chapter_3.pdf` 9.2 MB)

| Stage | Before PSS+Swap | After PSS+Swap | Savings | Host Before → After | WebProcess Before → After | Total RSS Before → After |
|---|---:|---:|---:|---:|---:|---:|
| `1_startup_welcome` | 292.3 MiB | **262.8 MiB** | **-29.5 MiB (-10.1%)** | 100.5 → **77.0 MiB** | 171.6 → **165.7 MiB** | 438.4 → **406.5 MiB** |
| `2_blank_note_pen_only` | 310.0 MiB | **286.8 MiB** | **-23.2 MiB (-7.5%)** | 100.8 → **77.1 MiB** | 188.8 → **187.4 MiB** | 456.9 → **431.1 MiB** |
| `4_open_pdf_9mb` | 400.6 MiB | **343.5 MiB** | **-57.1 MiB (-14.3%)** | 159.9 → **110.8 MiB** | 219.0 → **208.8 MiB** | 549.5 → **490.0 MiB** |
| `5_after_scroll_15p` | 668.7 MiB | **360.2 MiB** | **-308.5 MiB (-46.1%)** | 331.1 → **121.3 MiB** | 315.9 → **215.0 MiB** | 817.4 → **508.5 MiB** |
| `6_zoom_ink_save` | 939.5 MiB | **388.8 MiB** | **-550.7 MiB (-58.6%)** | 536.1 → **136.0 MiB** | 382.7 → **228.6 MiB** | 1,089.0 → **537.6 MiB** |
| `7_idle_after_save` | 939.5 MiB | **386.4 MiB** | **-553.1 MiB (-58.9%)** | 536.1 → **136.0 MiB** | 382.7 → **226.3 MiB** | 1,089.0 → **537.0 MiB** |
| `8_open_second_pdf` | 955.0 MiB | **389.2 MiB** | **-565.8 MiB (-59.2%)** | 549.5 → **132.4 MiB** | 384.6 → **232.2 MiB** | 1,104.5 → **539.8 MiB** |

*(Working-set RAM growth from Welcome to 15-page scroll + zoom + ink + save + 2nd PDF dropped from **+662.7 MiB → +126.4 MiB**, a **5.2× reduction**.)*

#### 2. Responsiveness & Latency Preserved (Pass 3 After)

| Benchmark | Metric | Pass 3 After |
|---|---|---:|
| `pan_inbounds_2k` (30 frames) | avg / p95 / max | **0.01 / 0.10 / 0.20 ms** |
| `pan_margin_2k` (30 frames) | avg / p95 / max | **0.00 / 0.00 / 0.10 ms** |
| `zoom_2k` (25 zoom steps) | avg / p95 / max | **0.04 / 0.10 / 0.40 ms** |
| `commit_then_pan_2k` (10 cycles) | avg / p50 / max | **0.55 / 0.20 / 3.90 ms** |
| `scroll_multipage_20p` (80 frames) | avg / p50 / max / misses | **0.28 / 0.20 / 0.90 ms / 1 miss** (13 cached pages vs 31) |
| `test_latency.py` `capture` / `scribble` / `heavy` | p50 / p99 input→draw / p99 present | **0.10 / 0.30 ms / 17.4–18.0 ms** (PASS, scale 1.00) |

### Pass 3b — RAM Hardening & Cache-Eviction Thrash Fixes

Follow-up hardening on top of Pass 3 eliminating cache-eviction thrash under deep zoom and multi-page scrolling.

**Fixes Applied**
- **Visible-set pinning (`tiles.js`, `compositor.js`)**: Protected currently visible stage tiles and `_dryPageCache` entries from eviction while in view (preventing thrash when the cache cap is reached), covered by `tests/tiles-eviction.test.mjs` and `tests/dry-cache-eviction.test.mjs`.
- **Decoupled Rust page caches (`state.rs`, `commands/render.rs`)**: Separated compact PNG-only full-page cache from a dedicated 2-slot raw RGBA deep-zoom sub-tile cache so normal scrolling never competes with deep-zoom crops.
- **Deep-zoom prefetch cap (`tiles.js`)**: Capped lookahead prefetch under deep zoom to avoid speculative off-screen raster bursts.
- **WebKitGTK memory pressure tuning (`pinch_linux.rs`)**: Raised/tuned non-killing `WebKitMemoryPressureSettings` thresholds to **384 MiB** so active sessions avoid premature GC/scavenge churn while staying bounded.
- **Welcome-return canvas sizing (`document-loading.js`)**: Ensures stage canvases cleanly resize/reset when returning to Welcome.

#### Post-Hardening Live App Memory (`python3 tools/bench_memory.py`, `Higher_Math_Bangla_chapter_3.pdf` 9.2 MB)

| Stage | Baseline PSS+Swap | Pass 3 PSS+Swap | Hardened PSS+Swap | vs. Baseline | Host | WebProcess | Total RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| `1_startup_welcome` | 292.3 MiB | 262.8 MiB | **263.5 MiB** | **-9.8%** | 75.5 MiB | 168.2 MiB | 405.9 MiB |
| `2_blank_note_pen_only` | 310.0 MiB | 286.8 MiB | **278.8 MiB** | **-10.1%** | 75.5 MiB | 182.2 MiB | 421.7 MiB |
| `4_open_pdf_9mb` | 400.6 MiB | 343.5 MiB | **337.6 MiB** | **-15.7%** | 118.0 MiB | 197.2 MiB | 482.7 MiB |
| `5_after_scroll_15p` | 668.7 MiB | 360.2 MiB | **336.4 MiB** | **-49.7%** | 118.0 MiB | 195.9 MiB | 481.5 MiB |
| `6_zoom_ink_save` | 939.5 MiB | 388.8 MiB | **369.6 MiB** | **-60.7%** | 134.3 MiB | 211.7 MiB | 515.1 MiB |
| `7_idle_after_save` | 939.5 MiB | 386.4 MiB | **368.6 MiB** | **-60.8%** | 134.3 MiB | 210.9 MiB | 514.3 MiB |
| `8_open_second_pdf` | 955.0 MiB | 389.2 MiB | **373.1 MiB** | **-60.9%** | 130.3 MiB | 219.0 MiB | 518.9 MiB |
| `9_closed_to_welcome` | — | — | **323.6 MiB** | — | 78.4 MiB | 221.7 MiB | 466.2 MiB |

*(Peak Total PSS+Swap: **373.1 MiB**, **-60.9%** vs 955.0 MiB baseline; working-set growth from Welcome to peak: **+109.6 MiB**, down from +662.7 MiB baseline and +126.4 MiB Pass 3.)*

---

## Pass 4 — Live WebKitGTK Scroll/Pinch Smoothness & Zero-Stutter Stress Loop

Iterative live profiling against the compiled Linux WebKitGTK 2.54 + PDFium release binary on a 3K HiDPI (`2960px` stage, `dpr = 2.0`) Intel UHD 620 display across 11 stress workloads (`scroll_100/125/150`, notched wheel, fast flick, deep zoom 202%/300%, annotated + alternating-highlighter scroll at `renderScale = 3.0`, native pinch sweep, Facing Pages, Split View 120%+202%, and Welcome-resize-return).

### Key Smoothness & Further RAM Optimizations
- **Zero forced DOM layout reflows on scroll/pan (`compositor.js`, `document-loading.js`)**: Made `ensureStageCanvasesSized()` and `ensureHighlightsCanvasSized()` O(1) boolean fast paths once active (eliminating 4–6× `getBoundingClientRect()` flushes per scroll frame; verified `gbcrCalls === 0` across all scroll workloads).
- **Zero-dirty `#wet` canvas & debounced `#highlights` release (`compositor.js`)**: Tracked `_wetCanvasDirty` via `clearWetIfDirty()` so steady-state scroll frames skip full-viewport `clearRect()` on `#wet`, and deferred `#highlights` GPU surface release by 4s idle so crossing between highlighted and unhighlighted pages never triggers per-page GPU surface alloc/destroy or layer rebuilds.
- **Host-only Linux allocator tuning (`main.rs`)**: Stopped exporting `MALLOC_MMAP_THRESHOLD_=131072` / `MALLOC_TRIM_THRESHOLD_=131072` / `MALLOC_ARENA_MAX=2` to `WebKitWebProcess` (eliminating per-frame 128 KiB `mmap`/`munmap`/TLB-shootdown churn and arena contention across Cairo/Mesa/WebKit threads while also cutting WebKit PSS by ~40–60 MiB), keeping host `mallopt` at 1 MiB / 2 arenas.
- **Zero-overdraw shadows, viewport-cropped blits & 1:1 aligned `#dry` (`templates.js`, `tiles.js`, `compositor.js`)**: Replaced 3× full-page shadow interior fills with outer perimeter strips (~97% fewer shadow pixels), skipped white paper fills underneath cached opaque PDF tiles, source-cropped `drawImage` to visible viewport bounds, device-pixel-aligned settled 1:1 `#dry` blits, and tightened off-screen cull margins (`96px` tiles, `24px` dry/highlights).
- **Right-sized tile cache & motion-aware LOD scheduling (`tiles.js`, `compositor.js`, `state.rs`, `pinch_linux.rs`)**: Raised `TILE_CACHE_MAX_BYTES` from `28 → 64 MiB` (`TILE_CACHE_MAX` `36 → 48`, Rust compact PNG cache `24 → 32`) so lookahead works at 100%–150% HiDPI; added finer `2160px` LOD step; deferred throwaway mid-pinch & fast-flick (`>= 1200 px/s`) heavy `>512px` decodes until motion settles (`110 ms`) while keeping instant `512px` previews flowing; and raised WebKitGTK's non-killing memory pressure safety net to `768 MiB` (`0.75` / `0.90`, `30s` poll).

### Pass 4 Live Stress Telemetry (`Higher_Math_Bangla_chapter_3.pdf`, 2960px HiDPI stage)

| Workload | Round 1 (`dt p99 / max / >33ms`) | Pass 4 Final (`dt p99 / max / >33ms`) | RAM (R1 → Pass 4) |
|---|---:|---:|---:|
| `scroll_100_trackpad` (90 frames) | 40 / 48 ms (`5` >33ms) | **24 / 30 ms (`0` >33ms)** | 317 → **313 MiB** |
| `scroll_125_trackpad` (90 frames) | 49 / 54 ms (`7` >33ms) | **31 / 44 ms (`1` >33ms)** | 334 → **340 MiB** |
| `scroll_150_trackpad` (90 frames) | 74 / 93 ms (`32` >33ms) | **21 / 21 ms (`0` >33ms)** | 425 → **312 MiB (-113 MiB)** |
| `scroll_125_notched` (60 frames) | 66 / 78 ms (`7` >33ms) | **21 / 21 ms (`0` >33ms)** | 363 → **312 MiB (-51 MiB)** |
| `scroll_fast_flick` (90 frames) | 45 / 58 ms (`17` >33ms) | **22 / 25 ms (`0` >33ms)** | 348 → **321 MiB (-27 MiB)** |
| `annotated_scroll_150` (874 strokes + alternating highlighters) | 81 / 84 ms (`16` >33ms) | **38 / 43 ms (`2` >33ms, `0` straddle dry renders)** | 568 → **402 MiB (-166 MiB)** |
| `pinch_sweep` (50 frames, 1.0→2.4→1.0×) | 77 / 92 ms (`13` >33ms) | **21 / 21 ms (`0` >33ms)** | 555 → **398 MiB (-157 MiB)** |
| `facing_120` (60 frames) | — | **24 / 43 ms (`1` >33ms, `gbcr=0`)** | — |
| `deep_zoom_202` / `split_120_202` | `idleEpochDelta=0` | **`p95 = 23–24 ms`, `idleEpochDelta = 0`, `gbcr = 0`** | 399 → **323 MiB (-76 MiB)** |

### Pass 4 Live App Memory (`python3 tools/bench_memory.py`, `Higher_Math_Bangla_chapter_3.pdf` 9.2 MB)

| Stage | Baseline PSS+Swap | Pass 3b PSS+Swap | Pass 4 PSS+Swap | vs. Baseline | Host | WebProcess | Total RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| `1_startup_welcome` | 292.3 MiB | 263.5 MiB | **224.6 MiB** | **-23.2%** | 74.5 MiB | 132.7 MiB | 406.9 MiB |
| `2_blank_note_pen_only` | 310.0 MiB | 278.8 MiB | **257.7 MiB** | **-16.9%** | 74.6 MiB | 163.0 MiB | 440.4 MiB |
| `4_open_pdf_9mb` | 400.6 MiB | 337.6 MiB | **285.9 MiB** | **-28.6%** | 88.1 MiB | 177.2 MiB | 468.8 MiB |
| `5_after_scroll_15p` | 668.7 MiB | 336.4 MiB | **284.1 MiB** | **-57.5%** | 90.1 MiB | 173.4 MiB | 467.3 MiB |
| `6_zoom_ink_save` | 939.5 MiB | 369.6 MiB | **315.2 MiB** | **-66.5%** | 101.6 MiB | 190.9 MiB | 498.7 MiB |
| `7_idle_after_save` | 939.5 MiB | 368.6 MiB | **315.2 MiB** | **-66.5%** | 101.6 MiB | 191.0 MiB | 498.7 MiB |
| `8_open_second_pdf` | 955.0 MiB | 373.1 MiB | **302.0 MiB** | **-68.4%** | 87.9 MiB | 191.4 MiB | 485.5 MiB |
| `9_closed_to_welcome` | — | 323.6 MiB | **298.7 MiB** | — | 85.6 MiB | 190.4 MiB | 482.2 MiB |

*(Peak Total PSS+Swap: **315.2 MiB**, **-67.0%** vs 955.0 MiB baseline; working-set growth from Welcome to peak: **+90.6 MiB**, down **7.3×** from +662.7 MiB baseline.)*
