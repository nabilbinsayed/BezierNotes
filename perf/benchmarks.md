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
