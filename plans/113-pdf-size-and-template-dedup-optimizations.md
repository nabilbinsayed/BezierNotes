# Plan 113 — PDF Size & Template Deduplication Optimizations

**Status:** DONE (all 4 items implemented; recorded from real-file profiling of a 6-page, 1,015-stroke math notebook `nice_stuff.pdf` = 1.60 MB)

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

2. **[DONE] Share Document-Level `/ExtGState` Objects (~85 KB saved per 1,000 strokes)**
   - `PdfFile` allocates shared document-level `/ExtGState` objects (`shared_gs_normal`, `shared_gs_multiply`, `shared_gs_highlight`, `shared_gs_opacity`) once per generation and references them by indirect object ID across stroke `/AP`, text-markup highlight, and semi-transparent shape `/Resources`.

3. **[DONE] Tighten Ribbon Path Quantization & Cap Tessellation**
   - `emit_group_ap` now uses adaptive width-proportional round-cap tessellation (`clamp(5, 12)` instead of fixed `16`) and skips sub-`0.015 pt` degenerate duplicate chords while passing all `geometry`, `conformance`, and PDFium/Ghostscript `render_diff` checks.

4. **[DONE] Explicit "Compact / Optimize PDF…" Action & `beziernotes compact` CLI**
   - Added `beziernotes compact <file.pdf> [-o <out.pdf>]` CLI subcommand and `compact_pdf_dialog` Tauri command + More menu item (`Compact PDF…`) & Command Palette entry (`file.compactPdf`) that repacks the base PDF via `qpdf` (when available) or PDFium clean repack fallback and rewrites a single clean BezierNotes generation.
