# Plan 113 — PDF Size & Template Deduplication Optimizations (Backlog)

**Status:** BACKLOG (recorded from real-file profiling of a 6-page, 1,015-stroke math notebook `nice_stuff.pdf` = 1.60 MB)

## Baseline Measurements (6 pages, 1,015 strokes, 5 paper templates)

| Component | Count | Measured Size | Avg |
|---|---:|---:|---:|
| Vector ribbon `/AP` Form XObjects | 1,036 | 986 KB (61.6%) | ~975 B / stroke (735 B zlib + 198 B dict) |
| Annotation dicts (`/Stamp`, `/Highlight`, etc.) | 1,041 | 287 KB (17.9%) | ~282 B / stroke |
| Lossless `inkwell.doc` sidecar (compressed) | 1 | 136 KB (8.5%) | ~65 B / stroke + 104 KB uncompressed base64 template PNGs |
| Paper template Image XObjects | 10 | 122 KB (7.6%) | ~24 KB / template page |
| Base PDF + pages + xref | 8 | 12 KB (0.8%) | — |

## High-Impact, Low-Risk Optimizations

1. **[DONE] Deduplicate & Vectorize Paper Templates (50 pages: ~2.2 MB → < 5 KB)**
   - Emits plain/tinted, ruled, wide-ruled, grid, graph, dot, dark, Cornell, isometric, and music templates as shared vector Form XObjects (`inkwell-core/src/pdf/templates.rs`, one shared XObject per `(template, page_size, rotate)` across the document) instead of raster RGB + SMask PNGs per page.
   - `prepareAllImagesForSave()` no longer rasterizes 2× PNGs or embeds `img_template_bg_*` base64 PNGs into Layer 3 `inkwell.doc`, while keeping full backward compatibility for legacy files that carry `img_template_bg_*`.

2. **Share Document-Level `/ExtGState` Objects (~85 KB saved per 1,000 strokes)**
   - Allocate one shared `/GSn` (`Normal, ca=1`) and one shared `/GSm` (`Multiply, ca=0.42`) indirect object per `PdfFile` generation and reference them from every stroke `/AP` `/Resources` instead of inlining full `/ExtGState << /GSn << /Type /ExtGState /BM /Normal /ca 1 >> >>` dictionaries on every single stroke.

3. **Tighten Ribbon Path Quantization & Curve Fitting (~35–45% smaller `/AP` streams)**
   - Real handwriting strokes currently average ~40.3 cubic segments + 30.3 line segments (~1,747 B inflated / 735 B compressed per stroke).
   - Reduce redundant sub-pixel ribbon collinear segments and round cap tessellation while preserving `docs/ink-smoothness.md` invariants and `render_diff` IoU >= 0.99.

4. **Optional "Compact / Repack PDF" Action (Reclaim Dead Generations After 3rd-Party Ping-Pong)**
   - Pure BezierNotes saves already rebase cleanly to `0..Inkw_Base` (zero growth over 500+ saves).
   - When a user ping-pongs repeatedly with Acrobat/Drawboard, previous generations remain frozen for append-only safety. Offer an explicit user-triggered **File → Compact PDF…** (or `beziernotes compact`) that re-packs via `qpdf` / clean base rebuild to drop unreachable old objects.
