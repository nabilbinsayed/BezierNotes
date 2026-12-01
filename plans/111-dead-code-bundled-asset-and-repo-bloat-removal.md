# Plan 111: Remove dead code, redundant bundled assets, duplicate workspace/scripts, and repo bloat

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03aff68..HEAD -- inkwell-app/src/ inkwell-app/src-tauri/ inkwell/ .github/workflows/ build_omarchy.sh scripts/ Cargo.toml dev.inkwell.app.desktop`
> Expect Plans 109–110 edits if run after them; check removed symbol lists before deleting.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW
- **Depends on**: `plans/109-security-and-data-safety-hardening.md`, `plans/110-pdf-interop-forms-rotation-clipboard-and-crdt-fidelity.md`
- **Category**: tech-debt
- **Planned at**: commit `03aff68`, 2026-12-01

## Why this matters

Accumulated prototypes, duplicate manifests, dead commands/CSS rules, and oversized base64/demo assets bloat shipped installers (~4.2 MB of dead/duplicated raster logos inside `frontendDist` + ~7–8 MB of cross-OS PDFium binaries), slow CI (duplicate nested Cargo workspace recompiling `inkwell-core` and `inkwell-pdf` twice on Windows + 5 redundant M1/M3 Chromium runs), and mislead contributors/agents with ~500+ lines of uncalled Rust, 6 dead Tauri commands, 8 dead JS exports, 37 dead CSS classes, and 204 historical agent-run files in `.agents/`.

## Current state

- **Bundled asset bloat (`R1`)**:
  - `inkwell-app/src-tauri/tauri.conf.json:8` embeds `../src` (`frontendDist`).
  - `inkwell-app/src/assets/demos/` (~3.2 MB, 16 logo drafts) & `inkwell-app/src/assets/wordmark.svg` (476 KB): zero code references.
  - `inkwell-app/src/assets/logo.svg:1-3` (476 KB): wraps `<image href="data:image/png;base64,...">`, duplicating `inkwell-app/src/assets/logo.png` (356 KB). Referenced in `inkwell-app/src/index.html:9,29,482` and `build_omarchy.sh:88,107`.
- **Non-code tracked bloat (`R2`)**:
  - `marketing_motion/` (~14 MB incl. `.mp4`/`.wav`), 47 historical `.agents/*` run-log folders (204 files outside `.agents/skills/`), `e2e-tests/README.md` (retirement tombstone), and `inkwell-m0/` (early August prototype; referenced only by `README.md:5`, `inkwell/tools/compare_geometry.js:11`, and `.github/workflows/build.yml:74-76`).
  - **Keep `inkwell-capture.json`** (actively used by `inkwell-app/test_latency.py:46`).
- **Dead Rust & dependencies (`R3`)**:
  - `inkwell/crates/inkwell-core/src/tiles.rs` (278 L) + `tests/tiles.rs` & `inkwell/crates/inkwell-pdf/src/rasterizer.rs` (101 L, rotted BGRA channel bug) + `inkwell-pdf/src/lib.rs:3,8` (`PdfiumRasterizer`): zero production callers anywhere (`inkwell-app` uses `commands/render.rs` + `state.rs`).
  - `inkwell/crates/inkwell-pdf/Cargo.toml:12-13`: `base64 = "0.22"` is unused anywhere in `inkwell-pdf`; `image = "0.25"` is only used in `inkwell-pdf/tests/integration.rs:247`.
  - Dead public APIs: `inkwell-pdf/src/text.rs:39-69` (`extract_text_spans`, `extract_text`), `normalise.rs:8` (`NormaliseError::PdfiumInit`), `inkwell-core/src/pdf/mod.rs:433-453` (`PdfFile::page_height`, `PdfFile::write_document_with_boxes`), `doc.rs:147-159` (`Sheet::blank`), `ink.rs` (`Stroke::centreline`).
- **Dead Tauri commands, JS exports, no-op `log` crate, & installer bloat (`R4`)**:
  - 6 dead `#[tauri::command]`s in `inkwell-app/src-tauri/src/main.rs:30-31,35,59,62,80`: `erase_strokes_near`, `erase_strokes_in_rect` (`commands/ink.rs:584,609`), `list_sessions` (`commands/session.rs:52`), `get_page_text_spans` (`commands/text.rs:200`), `get_pdf_outline` (`commands/text.rs:272`), `check_pdfium_status` (`commands/window.rs:145`).
  - 2 arbitrary-path commands in `commands/export.rs:232,329` (`export_pdf_custom`, `export_original_pdf`): never called via IPC (UI only calls `*_dialog`), yet registered in `main.rs:52,54`.
  - 8 dead JS exports: `core/ipc.js:90,356,609` (`listSessions`, `extractOutline`, `checkPdfiumStatus`), `core/shapes-model.js:92` (`cloneShape`), `ui/presentation.js:288` (`presentationPageChanged`), `workspace/text-selection.js:47,83,100` (`loadPageTextData`, `sortTextSpans`, `mergeTextSpansIntoLines`).
  - `inkwell-app/src-tauri/Cargo.toml:20`: `log = "0.4"` used once (`commands/mod.rs:36`) with no logger initialized.
  - `inkwell-app/src-tauri/tauri.conf.json:42-44`: `"resources": ["../../bin/*"]` ships both Linux `.so` and Windows `.dll` into installers when present in `bin/`. `inkwell-app/src-tauri/capabilities/default.json:8-9` duplicates `toggle_maximize_window` and `set_window_title`.
- **Dead CSS & orphaned DOM (`R5`)**:
  - Duplicate `<select>` `!important` styling in `inkwell-app/src/css/07-extended-modals-settings.css:58-107` and `893-927`; dead `body.welcome-active` rules in `06-welcome-menus-panels.css:4-27`, removed `.floating-text-*` (`06:504-578`), removed `.layer-control-row`/`.settings-panel` (`02:564-810`), duplicate `.thumb-card`/`.toast`/`.color-swatches-grid` rules across `02`/`05`/`07`/`08`; 8 orphaned `$()` lookups (`#btnCollapseSidebar`, `#btnDockStylusOptions`, `#propWidthSlider`, `#btnOpen`, `#btnExportShare`, `#btnInsertBlank`, `#cmdPaletteBackdrop`, `#cmdPaletteList`).
- **Duplicate Cargo workspace, overdue shims, & overlapping M1/M3 scripts (`R6`)**:
  - Nested `inkwell/Cargo.toml` + `inkwell/Cargo.lock` vs root `Cargo.toml` (duplicates compilation on Windows CI).
  - `Launch Inkwell.sh` / `Launch Inkwell.bat` (marked `# this wrapper goes in 0.4.0`), `release.yml` redundant `inkwell-app.exe` copy, duplicate `scripts/setup-fedora.sh`.
  - 5 overlapping M1/M3 adversarial `.py` scripts (`test_adversarial_m3.py`, `test_app_adversarial_stress.py`, `test_m1_adversarial.py`, `test_m1_challenger_stress.py`, `test_m1_iter2_challenger_deep.py`).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Core tests & clippy | `cargo test -p inkwell-core -p inkwell-pdf -- --test-threads=1 && cargo clippy -p inkwell-core -p inkwell-pdf --all-targets -- -D warnings` | exit 0 |
| App tests & clippy | `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` | exit 0 |
| JS lint + unit + boundaries | `cd inkwell-app && npm run lint:ci && cd .. && node tools/lint_boundaries.js && node --test inkwell-app/tests/*.test.mjs` | exit 0 |
| Smoke suite | `cd inkwell-app && python3 test_app_smoke.py` | exit 0 |

## Scope

**In scope** (removals & cleanup across the repo — execute step by step, verifying after each group):
- Assets & desktop/repo bloat: `inkwell-app/src/assets/`, `inkwell-app/src/index.html`, `build_omarchy.sh`, `marketing_motion/`, `.agents/*` (EXCEPT `.agents/skills/` — DO NOT TOUCH `.agents/skills/`!), `e2e-tests/`, `inkwell-m0/`, `README.md`, `inkwell/tools/compare_geometry.js`, `docs/assets/` (create for moved screenshot).
- Rust & Cargo: `Cargo.toml`, `inkwell/Cargo.toml`, `inkwell/Cargo.lock`, `inkwell/crates/inkwell-core/`, `inkwell/crates/inkwell-pdf/`, `inkwell-app/src-tauri/` (`Cargo.toml`, `tauri.conf.json`, `capabilities/default.json`, `src/main.rs`, `src/commands/`), `scripts/bump_version.sh`, `scripts/torture_save.sh`, `.github/workflows/{build,release}.yml`.
- Frontend & CSS: `inkwell-app/src/js/`, `inkwell-app/src/css/`.
- Launchers/Scripts/Legacy `.py`: `Launch Inkwell.{sh,bat}`, `scripts/setup-fedora.sh`, `inkwell-app/test_*.py`, `inkwell-app/smoke_tests/`.

**Out of scope (DO NOT DELETE OR MODIFY)**:
- `.agents/skills/` — active agent skill definitions (CRITICAL: never delete `.agents/skills/`!).
- `inkwell-capture.json` — required by `inkwell-app/test_latency.py:46`.
- `plans/` archive (`001`–`112`).

## Git workflow

- Branch: `chore/111-prune-dead-code-and-bloat`
- Commit per logical step (`chore(assets): ...`, `chore(rust): ...`, `chore(css,js): ...`, `chore(repo): ...`) so any step is trivially revertible.
- Do NOT push.

## Steps

### Step 1: Prune dead/duplicate raster assets inside `inkwell-app/src/assets/` (`R1`)

1. Delete `inkwell-app/src/assets/demos/` and `inkwell-app/src/assets/wordmark.svg`.
2. Delete `inkwell-app/src/assets/logo.svg` (or replace it with a compact true-vector SVG under 10 KB without embedded base64 PNG); if deleted, point `inkwell-app/src/index.html:9,29,482` and `build_omarchy.sh:88,107` to `assets/logo.png` (removing the duplicate SVG `<link rel="icon">` / `logo.svg` copy).

**Verify**: `cd inkwell-app && python3 test_app_smoke.py` → exit 0, 0 console errors.

### Step 2: Remove dead Rust modules, dependencies, Tauri IPC commands, and cross-OS PDFium resource bloat (`R3`, `R4` Rust)

1. In `inkwell-core`:
   - Remove `src/tiles.rs` and `tests/tiles.rs` (and `pub mod tiles;` in `src/lib.rs`).
   - Check callers of `Sheet::blank`, `Stroke::centreline`, `PdfFile::page_height`, `PdfFile::write_document_with_boxes`; remove unused ones (leave `ribbon_outline` only if tests need it, or migrate the 2 tests in `tests/geometry.rs`/`tests/integration.rs` to `ribbon_path`).
2. In `inkwell-pdf`:
   - Remove `src/rasterizer.rs` (`pub mod rasterizer; pub use rasterizer::PdfiumRasterizer;` in `src/lib.rs`) and update `inkwell-pdf/tests/integration.rs` to drop the `PdfiumRasterizer` test block (keep the `init_pdfium`, `normalise`, and text tests).
   - Remove unused `NormaliseError::PdfiumInit`, `extract_text_spans`, and check whether `extract_text` is only called in tests (delete if unused in production, migrating tests to `extract_page_text_data`).
   - In `inkwell-pdf/Cargo.toml`, remove `base64 = "0.22"` and move `image` to `[dev-dependencies]` (if only used in `tests/integration.rs`). Also check if `log` in `inkwell-pdf/Cargo.toml` has any uses before keeping/removing.
3. In `inkwell-app/src-tauri`:
   - Remove the 6 dead `#[tauri::command]` functions + unregister them from `src/main.rs`: `erase_strokes_near`, `erase_strokes_in_rect` (`commands/ink.rs`), `list_sessions` (`commands/session.rs`), `get_page_text_spans`, `get_pdf_outline` (`commands/text.rs`), `check_pdfium_status` (`commands/window.rs`), and remove the stale `get_page_text_spans` mock in `inkwell-app/test_image_copypaste.py:63`.
   - Demote `export_pdf_custom` and `export_original_pdf` in `commands/export.rs` from `#[tauri::command]` to `pub(crate) async fn` helper functions (and remove them from `main.rs`'s `generate_handler![]`), since only `*_dialog` commands are called by JS.
   - Replace `log::error!("Recovered poisoned mutex: {name}");` in `commands/mod.rs:36` with `eprintln!("[inkwell] Recovered poisoned mutex: {name}");` and remove `log = "0.4"` from `inkwell-app/src-tauri/Cargo.toml`.
   - Update `inkwell-app/src-tauri/tauri.conf.json:42-44` or `build.yml`/`release.yml` so `bundle.resources` does not bundle wrong-OS binaries (e.g., use platform overrides or keep only the target OS PDFium binary in `bin/`), and remove redundant `core:window:allow-toggle-maximize` + `core:window:allow-set-title` from `capabilities/default.json:8-9`.

**Verify**: `cargo test --workspace -- --test-threads=1 && cargo clippy --workspace --all-targets -- -D warnings` → exit 0, zero warnings.

### Step 3: Remove dead JS exports, orphaned DOM lookups, and dead/duplicate CSS (`R4` JS, `R5`)

1. Remove the 8 verified-dead JS exports (double-check each name with `rg` first):
   - `ipc.js`: `listSessions`, `extractOutline`, `checkPdfiumStatus`
   - `shapes-model.js`: `cloneShape`
   - `presentation.js`: `presentationPageChanged`
   - `text-selection.js`: `loadPageTextData`, `sortTextSpans`, `mergeTextSpansIntoLines`
2. Remove the 8 orphaned DOM lookups after verifying `rg` finds zero matching IDs in `index.html` or dynamic JS: `#btnCollapseSidebar`, `#btnDockStylusOptions`, `#propWidthSlider`, `#btnOpen`, `#btnExportShare`, `#btnInsertBlank`, `#cmdPaletteBackdrop`, `#cmdPaletteList`.
3. Clean up `inkwell-app/src/css/`:
   - Remove the verified-dead CSS rules (`body.welcome-active ...` in `06-welcome-menus-panels.css:4-27`, `.floating-text-*` in `06:504-578`, legacy `.layer-control-row`/`.settings-panel` in `02:564-810`, `.btn-share-pill`/`.is-saving`/`.export-icon`/`.btn-spinner`/`.thumb-placeholder` etc.) after confirming zero matches via `rg` across `src/` and `test_*.py`.
   - Deduplicate repeated `.settings-select`/`.form-select` `!important` blocks in `07-extended-modals-settings.css` and merge duplicate `.thumb-card`, `.toast`, `#wet.tool-highlighter`, and `.color-swatches-grid` blocks into their canonical `02`–`05` files keeping the final cascade winners.

**Verify**: `cd inkwell-app && npm run lint:ci && node --test tests/*.test.mjs && python3 test_app_smoke.py && python3 test_m2_touch_a11y.py` → exit 0, all checks pass.

### Step 4: Remove non-code bloat, duplicate Cargo workspace, overdue v0.3 shims, and redundant M1/M3 scripts (`R2`, `R6`)

1. **Migrate `inkwell-m0/` dependents then delete dead repo folders**:
   - Copy `inkwell-m0/screenshot2.png` to `docs/assets/workspace.png` and update `README.md:5`.
   - Update `inkwell/tools/compare_geometry.js:11` to load `inkwell-app/src/js/ink.js` (keeping `node inkwell/tools/compare_geometry.js` working).
   - Remove `M0 Prototype Smoke Suite` from `.github/workflows/build.yml:74-76`.
   - `git rm -r` `inkwell-m0/`, `e2e-tests/`, `marketing_motion/`, and every folder in `.agents/` **except** `.agents/skills/`.
2. **Consolidate duplicate Cargo workspace**:
   - Copy `[profile.release]` `lto = true` (if desired) or document single release profile in root `Cargo.toml`, delete `inkwell/Cargo.toml` and `inkwell/Cargo.lock`, and update `scripts/bump_version.sh`, `scripts/torture_save.sh`, and `.github/workflows/build.yml` (`verify` job) to run `cargo test` / `cargo clippy` from the repo root (`-p inkwell-core -p inkwell-pdf`).
3. **Retire overdue shims & duplicate script**:
   - `git rm` `Launch Inkwell.sh`, `Launch Inkwell.bat`, `scripts/setup-fedora.sh`, and remove the v0.3.x `inkwell-app` compatibility copy steps from `.github/workflows/release.yml:82-87,164-168`.
4. **Consolidate the 5 overlapping M1/M3 `.py` scripts**:
   - Audit every unique assertion in `test_adversarial_m3.py`, `test_app_adversarial_stress.py`, `test_m1_adversarial.py`, `test_m1_challenger_stress.py`, and `test_m1_iter2_challenger_deep.py` not already covered by `smoke_tests/suite_01..06*.py`, move any unique checks into `inkwell-app/smoke_tests/suite_08_adversarial.py` (using `SmokeHarness`), register it in `smoke_tests/__init__.py`, remove the 5 legacy `.py` files, and update `.github/workflows/build.yml:217-228` accordingly.

**Verify**: `cargo test --workspace -- --test-threads=1 && cargo clippy --workspace --all-targets -- -D warnings && cd inkwell-app && npm run lint:ci && python3 test_app_smoke.py && python3 test_m2_touch_a11y.py` → exit 0.

## Test plan

- Every removal step ends with its full Rust, Node, and Playwright test gate.
- Verify `test -d ".agents/skills"` and `test -f "inkwell-capture.json"` still hold.
- Verify `test_app_smoke.py --list` includes `adversarial` (if Step 4 consolidated the 5 scripts) and `python3 test_latency.py` still passes.

## Done criteria

- [ ] `test -d .agents/skills && test -f inkwell-capture.json` (kept intact)
- [ ] `test ! -e inkwell-app/src/assets/demos && test ! -e inkwell-m0 && test ! -e marketing_motion && test ! -e inkwell/Cargo.toml`
- [ ] `cargo test --workspace -- --test-threads=1 && cargo clippy --workspace --all-targets -- -D warnings` exits 0
- [ ] `cd inkwell-app && npm run lint:ci && node --test tests/*.test.mjs && python3 test_app_smoke.py && python3 test_m2_touch_a11y.py && python3 test_latency.py` exits 0
- [ ] `plans/README.md` status row for Plan 111 updated to `DONE`

## STOP conditions

- If any removed CSS class or JS export is dynamically constructed at runtime (e.g. `` `layer-${x}` ``) and breaks `test_app_smoke.py` or `test_m2_touch_a11y.py`, stop and restore that specific selector/export before proceeding.
- If removing `inkwell/Cargo.toml` breaks a feature flag or workspace dependency resolution, stop and report.
- Never touch `.agents/skills/` or `inkwell-capture.json`.

## Maintenance notes

- New prototype scripts or design explorations belong outside `inkwell-app/src/` (since `frontendDist` embeds every file inside `inkwell-app/src/`).
- Keep all Rust crates in the single root `Cargo.toml` workspace so CI never compiles `inkwell-core`/`inkwell-pdf` twice.
