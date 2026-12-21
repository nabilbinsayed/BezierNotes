# AGENTS.md — AI Agent Guidance for InkWell Repository

Product name: BezierNotes (crate/folder names keep the `inkwell` prefix)

Read this before making changes to the InkWell codebase.

## Subsystem Directory Map

- Unified Root Cargo Workspace (`Cargo.toml`):
  - `inkwell/crates/inkwell-core/`: Document model (`doc.rs`), ink mathematics (One-Euro filter, RDP, ribbon outline generation, `ink.rs`), sidecar codec (`codec.rs`), the PDF writer (`pdf.rs`) with its byte-level reader (`pdfobj.rs`) and xref/object-stream index (`xref.rs`), text-note glyph shaping (`text_shape.rs`, fonts in `fonts/`), Write-Ahead Log engine (`wal.rs`), CRDT merge (`merge.rs`), AcroForm parser/writer (`forms.rs`), parametric shapes (`shape.rs`), and CLI binary (`beziernotes`).
  - `inkwell/crates/inkwell-pdf/`: PDFium integration: text extraction and search (`text.rs`), outline (`outline.rs`), repair of damaged files (`normalise.rs`).
- `inkwell-app/`: Desktop application host (Tauri v2 + frontend UI)
  - `src-tauri/`: Tauri IPC commands in `commands/` (one module per area: `open`, `render`, `ink`, `save`, `export`, `pages`, `text`, `session`, `window`; shared DTOs and helpers in `mod.rs`), application state (`state.rs`), Linux stylus thread (`stylus_linux.rs`), and entry point (`main.rs`, the single command registration list).
  - `src/`: Web frontend UI (`index.html`, `styles.css`). `js/main.js` is startup only; `js/app/` holds command registration, UI bindings, document loading and the viewport reference; `js/input/` holds pointer and keyboard routing; plus `js/core/`, `js/tools/`, `js/render/`, `js/ui/`, `js/workspace/`. `tools/lint_boundaries.js` enforces that `core/` and `render/` respect layer boundaries; `npm run lint:ci` checks syntax, full `jsconfig.json` typecheck, and `strictNullChecks` `core/` typecheck (`jsconfig.core.json`).
- `plans/`: Implementation plans and execution tracking (`README.md`).

## Non-Negotiable Rules

1. **Strict PDF Standards Compliance**: All output must be valid, standard PDF files. Ink layers are appended as vector filled ribbon outlines (`ribbon_outline`), never simple stroked lines or binary sidecar files.
2. **Append-Only Incremental Save**: Original PDF bytes must never be corrupted or overwritten in-place. `atomic_write` and append-only incremental PDF structures preserve base document integrity.
3. **No Underlay Rasterisation at Import**: PDFs are vector-rendered on demand per LOD tile. Never rasterise the base PDF into bitmaps on document load.
4. **WAL Journal Durability**: Write-Ahead Log (`inkwell-core/src/wal.rs`) entries are fsynced immediately upon stroke commit. WAL journals reside in local per-user directories (`$XDG_STATE_HOME` on Linux, `%LOCALAPPDATA%\BezierNotes\wal` on Windows), staying out of cloud sync folders to prevent sync thrashing. A save trims only the journal records its snapshot covers (frontend sequence numbers, Plan 090); never truncate the whole journal after a save.
5. **No Synthetic Delay or Swallowed Errors**: Always trace error root causes. Do not wrap critical failures in empty try/catch blocks or return silent dummy fallbacks.
6. **Maintain Touch Target & Accessibility Guidelines**: Minimum interactive target dimensions must satisfy touch guidelines (44x44px), with clear focus indicators and glassmorphic toast notifications for user feedback.
7. **Preserve Ink Smoothness & Zero Commit-Snap Invariants**: Never weaken or bypass the ink pipeline invariants documented in `docs/ink-smoothness.md` (hydrated 233 Hz evdev bridge, epoch-preserving `bridgeTimestampMs`, isotropic `OneEuro2D`, two-scale CSS corner detection, damped Taubin online fairing + 60 Hz chord subdivision inside `WET_TAIL_KEEP`, zero pen-up commit-snap, round outer joins in both `ink.js` and `ink.rs`, and 4-corner-verified `isAxisAlignedRect`). Always re-run `ink-smoothness.test.mjs`, `test_app_smoke.py`, `test_latency.py`, and `geometry` tests after touching input, pen, or ribbon code.

## Verification Commands

| Scope / Target | Command | Expected Outcome |
|---|---|---|
| Desktop App Smoke Test | `cd inkwell-app; npm test` (or `python3 test_app_smoke.py` / `py -3 test_app_smoke.py`) | exit 0, all 251 checks pass |
| Frontend JS Unit Tests | `node --test inkwell-app/tests/*.test.mjs` | exit 0, all 39 tests pass |
| Frontend Lint & Strict Typecheck | `cd inkwell-app; npm run lint:ci` | exit 0 (syntax, `jsconfig.json`, `jsconfig.core.json` `strictNullChecks`) |
| Rust Workspace Tests | `cargo test --workspace -- --test-threads=1` | exit 0, all 320 tests (+ 1 doc-test: 217 core/pdf + 103 app) pass |
| Rust Clippy | `cargo clippy --workspace --all-targets -- -D warnings` | zero warnings |
| App QA Bridge Tests & Clippy | `cargo test -p inkwell-app --features qa-bridge -- --test-threads=1; cargo clippy -p inkwell-app --features qa-bridge --all-targets -- -D warnings` | 105 tests pass; zero warnings |
| Live App QA Bridge (opt-in) | `cargo build -p inkwell-app --features qa-bridge && python3 tools/test_qa_bridge.py` | drives live Tauri binary + PDFium via `BEZIER_QA_SOCKET` & `tools/qa_mcp.py` |
| PDF Conformance (strict) | `BEZIER_CONFORMANCE_STRICT=1 cargo test -p inkwell-pdf --test conformance --test render_diff` | exit 0; needs `qpdf`, `gs`, PDFium. Known defects live in `KNOWN_FAILURES` (empty since Plan 088) |
| Golden Snapshots | `cargo test -p inkwell-core --test golden` | exit 0; after an intentional format change run with `UPDATE_GOLDEN=1` and review the diff |
| Crash Torture | `scripts/torture_save.sh 200` | `0 failures` (no unopenable file, and no orphaned save temp survives the sweep) |
| Focused Regression Suites | `cd inkwell-app; for t in test_lasso_selection test_insert_page_dialog test_palette_dismissal test_resize_no_black_hole test_viewport_and_pressure test_m2_touch_a11y test_image_copypaste; do python3 $t.py; done` | each exits 0 (run them one at a time: some timing checks flake under parallel load). Triage decisions per script are in `plans/093-…` |
| Ink Latency Gate | `cd inkwell-app; python3 test_latency.py --self-test; python3 test_latency.py` | self-test catches an injected 10 ms stall; gate passes against `perf/baseline.json` (re-record with `--update-baseline` only deliberately). See `docs/latency.md` |
| Version Consistency | `scripts/bump_version.sh --check` | all manifests match `VERSION` (release steps: `docs/release.md`) |
| Merge CLI | `cargo run -p inkwell-core --bin beziernotes -- merge a.pdf b.pdf -o out.pdf` | merges two copies of one notebook; refuses copies of different PDFs (exit 1) |
| Module Boundaries | `node tools/lint_boundaries.js` | zero violations (`core/` and `render/`; 0 known dynamic imports remain in `KNOWN_DYNAMIC_IMPORTS`) |
| Fetch Pinned PDFium | `scripts/fetch_pdfium.sh linux-x64 .` | fetches the pinned PDFium build from `tools/pdfium.lock`; fails on SHA-256 mismatch |
