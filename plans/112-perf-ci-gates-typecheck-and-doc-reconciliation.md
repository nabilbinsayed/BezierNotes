# Plan 112: Offload blocking I/O, fix perf hot paths, harden CI & `jsconfig`, fix Linux build scripts, and sync documentation

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03aff68..HEAD -- inkwell-app/src-tauri/src/commands/render.rs inkwell-app/src-tauri/src/commands/open/ inkwell-app/src-tauri/src/commands/merge.rs inkwell-app/src-tauri/src/commands/forms.rs inkwell/crates/inkwell-core/src/pdf/pages.rs inkwell/crates/inkwell-core/src/text_shape.rs inkwell-app/src/js/render/compositor.js inkwell-app/src/js/workspace/annotations.js inkwell-app/src/js/types.d.ts inkwell-app/package.json tools/lint_boundaries.js .github/workflows/ dev.inkwell.app.desktop build_omarchy.sh build_fedora.sh AGENTS.md PROJECT.md SPEC.md README.md`
> Note: if Plans 108–111 ran first, expect their edits in `open/`, `forms.js`, `.github/workflows/`, `README.md`, etc. Verify the live code matches the excerpts below before editing.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: LOW
- **Depends on**: `plans/108`–`plans/111` (land doc sync last so paths and test counts stay final)
- **Category**: perf, dx, docs
- **Planned at**: commit `03aff68`, 2026-12-01

## Why this matters

Several async Tauri commands still execute synchronous PDFium rasterization and directory-wide file hashing on Tokio worker threads; three hot loops (`materialise_canvases`, `text_shape` font loading, secondary split-pane stroke filtering) do redundant O(N²) or repeated parsing work; CI does not run the new JS `tsc` typecheck (`npm run lint:ci`), `--features qa-bridge`, or `render/` boundary linting; `types.d.ts` has drifted from runtime shapes; `dev.inkwell.app.desktop` / `build_fedora.sh` have machine-specific or unpinned bugs; and core docs (`AGENTS.md`, `SPEC.md`, `PROJECT.md`, `README.md`) still cite old paths, old test counts, and superseded "single-document window" / "no tilt" rules.

## Current state

- **Async Tokio blocking (`render.rs`, `open/*`, `merge.rs`, `forms.rs`)**:
  - `commands/render.rs:358-381`: `prefetch_page` calls `page_bitmap_for_scale` directly inside `pub async fn` instead of `tauri::async_runtime::spawn_blocking`.
  - `commands/open/dialog.rs:37`, `bytes.rs:8,57`, `unlock.rs:130`, `merge.rs:125,303,322`, and `forms.rs:97` likewise run synchronous file reads, hashing, PDFium loading, or WAL replay directly on async executor threads.
- **Hot paths**:
  - `inkwell/crates/inkwell-core/src/pdf/pages.rs:178-236`: `materialise_canvases` iterates `(r0..=r1) × (c0..=c1)` across the full sheet bounding box and rescans every stroke/image/shape/text per cell, discarding empty tiles.
  - `inkwell/crates/inkwell-core/src/text_shape.rs:57-62,141-148`: `inter_instance` calls `Face::from_slice(...)` on every `note_paths`/`line_width` call, and `num(v)` allocates a new `String` per coordinate.
  - `inkwell-app/src/js/render/compositor.js:205`: `paneModel(pane).strokesForSheet` linearly filters `tab.strokes` for secondary split panes every frame; `inkwell-app/src/js/workspace/annotations.js:54,137` checks `stroke.bbox && Number.isFinite(stroke.bbox.x0)` when `ink.js:185` computes `[minX, minY, maxX, maxY]` 4-element arrays.
- **CI, boundaries, & typecheck**:
  - `.github/workflows/build.yml` never runs `npm run lint:ci`, never builds/tests `--features qa-bridge`, uses `npm install` instead of `npm ci`, pins third-party GitHub Actions by mutable `@v4`/`@v2` tags (same in `release.yml`), and only runs `test_image_copypaste.py` on Windows.
  - `tools/lint_boundaries.js:5,113-121`: comment states rule 2 (`render/` never imports `ui/` or `tools/`), but `scanDir` is only called on `core/`.
  - `inkwell-app/package.json:10`: `"test": "py -3 test_app_smoke.py"` fails on Linux/macOS (`py` is Windows-only).
  - `inkwell-app/src/js/types.d.ts:12-17,40,170`: declares `StrokeBbox` as `{ minX, minY, maxX, maxY }` instead of `[number, number, number, number]`, and `getVisiblePages` as `number[]` instead of `Array<{ sheet: number, ... }>`.
- **Desktop file, Fedora script, & Docs**:
  - `dev.inkwell.app.desktop:5`: hardcodes `Exec="/mnt/Work/Own Programs/InkWell/Launch BezierNotes.sh" %U`, copied verbatim by `build_omarchy.sh:110`.
  - `build_fedora.sh:31,44`: downloads unverified `releases/latest/.../pdfium-linux-x64.tgz` (bypassing `scripts/fetch_pdfium.sh` and `tools/pdfium.lock`) and calls `npx @tauri-apps/cli build` without `--bundles rpm,appimage`.
  - `SPEC.md:521,531,536`, `AGENTS.md`, `PROJECT.md`, and `README.md` still list deleted `styles.css`/`pdf.rs`, "no tilt", "Single-document window model", "zstd-compressed CBOR", unsupported `fetch_pdfium.sh mac-arm64`, and pre-wave test counts.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Core tests & clippy | `cargo test -p inkwell-core -p inkwell-pdf -- --test-threads=1 && cargo clippy -p inkwell-core -p inkwell-pdf --all-targets -- -D warnings` | exit 0 |
| App tests + qa-bridge | `cargo test -p inkwell-app && cargo test -p inkwell-app --features qa-bridge && cargo clippy -p inkwell-app --features qa-bridge --all-targets -- -D warnings` | exit 0 |
| JS lint + strict core check | `cd inkwell-app && npm run lint:ci && npx tsc -p jsconfig.core.json --noEmit` | exit 0 |
| Module boundaries & JS unit | `node tools/lint_boundaries.js && node --test inkwell-app/tests/*.test.mjs` | exit 0 |
| Smoke + latency gates | `cd inkwell-app && python3 test_app_smoke.py && python3 test_latency.py` | exit 0 |

## Scope

**In scope**:
- `inkwell-app/src-tauri/src/commands/{render.rs,open/dialog.rs,open/bytes.rs,open/unlock.rs,merge.rs,forms.rs}`
- `inkwell/crates/inkwell-core/src/pdf/pages.rs`
- `inkwell/crates/inkwell-core/src/text_shape.rs`
- `inkwell-app/src/js/render/compositor.js`
- `inkwell-app/src/js/workspace/annotations.js`
- `inkwell-app/src/js/core/sessions.js` (lazy `_strokesBySheet` map on inactive tab cache)
- `inkwell-app/src/js/types.d.ts`
- `inkwell-app/jsconfig.core.json` (create)
- `inkwell-app/package.json`
- `tools/lint_boundaries.js`
- `.github/workflows/build.yml` & `.github/workflows/release.yml`
- `dev.inkwell.app.desktop` (or `dev.inkwell.app.desktop.in` if templated) & `build_omarchy.sh` & `build_fedora.sh`
- `AGENTS.md`, `PROJECT.md`, `SPEC.md`, `README.md`, `inkwell/tools/make_fixture.py`

**Out of scope**:
- Full `strictNullChecks: true` across `src/js/ui/` or `src/js/tools/` (use `jsconfig.core.json` as the initial `src/js/core/` ratchet).
- Full macOS PDFium/CI or persistent PDFium worker architecture (tracked separately as product Direction items).

## Git workflow

- Branch: `chore/112-perf-ci-types-docs`
- Commit style: `perf(app,core): ...`, `ci: ...`, `docs: ...`
- Do NOT push.

## Steps

### Step 1: Move blocking I/O & PDFium work onto `spawn_blocking` and fix core/JS hot paths

1. Wrap the blocking bodies of `prefetch_page` (`commands/render.rs:358`, using `window.app_handle().clone()` or `Arc` state handle pattern used by `save.rs`/`export.rs`), `open_pdf` (`open/dialog.rs`), `open_pdf_bytes` / `create_blank_document` (`open/bytes.rs`), `unlock_encrypted_document` (`open/unlock.rs`), `find_conflict_siblings` / `preview_merge` / `apply_merge` (`commands/merge.rs`), and `get_form_fields` (`commands/forms.rs`) in `tauri::async_runtime::spawn_blocking`.
2. In `inkwell/crates/inkwell-core/src/pdf/pages.rs:178-236` (`materialise_canvases`), replace the full `(r0..=r1) × (c0..=c1)` grid loop with a `BTreeMap<(i64, i64), TileBucket>` built directly from each object's intersecting tile range (skipping non-finite or absurdly huge spans safely), preserving deterministic row-major page ordering.
3. In `inkwell/crates/inkwell-core/src/text_shape.rs:57-62,141-188`:
   - Cache instanced `Inter` font tables cleanly (or hold parsed font tables in `OnceLock` + small `Mutex<Vec<...>>` / `HashMap<(bool, bool, u32), ...>` cache keyed by `(bold, italic, (opsz * 10.0) as u32)` so variable-axis setup runs once per style+size). Note: check `rustybuzz::Face<'static>` Clone/Send bounds first; if `Face` isn't `Send`, wrap a `thread_local!` cache instead — zero locking overhead and 100% safe!
   - Replace `fn num(v: f64) -> String` with `fn push_num(out: &mut String, v: f64)` formatting directly via `write!` with non-finite guards (`"0"` on `NaN`/`Inf`).
4. In `inkwell-app/src/js/render/compositor.js:199-214` + `core/sessions.js`, lazily build `tab._strokesBySheet` (`Map<number, StrokeRecord[]>`) on inactive tab records (cleared in `syncActiveTabFromState`) for O(1) per-sheet lookup on the non-active split pane.
5. In `inkwell-app/src/js/workspace/annotations.js:54,137`, fix cached bbox checks to accept BOTH 4-element arrays (`Array.isArray(stroke.bbox) && stroke.bbox.length >= 4 && Number.isFinite(stroke.bbox[0])` converted to `{ x0, y0, x1, y1 }`) and object bboxes.

**Verify**: `cargo test --workspace -- --test-threads=1 && cargo clippy --workspace --all-targets -- -D warnings && cd inkwell-app && python3 test_latency.py && cd ..` → exit 0, zero warnings.

### Step 2: Harden `tools/lint_boundaries.js`, `types.d.ts`, `jsconfig.core.json`, and `package.json`

1. In `tools/lint_boundaries.js:121`, add the promised `render/` boundary check:
   ```js
   scanDir(path.join(JS_ROOT, 'render'), ['/ui/', '/tools/', 'main.js', 'app.js']);
   ```
   (Verify exit 0; if any genuine `render/` -> `ui/` import exists, inspect before suppressing).
2. In `inkwell-app/src/js/types.d.ts`:
   - Fix `StrokeBbox` / `StrokeRecord.bbox` (`type StrokeBbox = [number, number, number, number]`) and `ViewportManagerInstance.getVisiblePages(pane?: string): Array<{ sheet: number, x: number, y: number, width: number, height: number, w?: number, h?: number }>`.
3. Create `inkwell-app/jsconfig.core.json` extending `jsconfig.json` with `"strictNullChecks": true` scoped to `"include": ["src/js/core/**/*.js", "src/js/types.d.ts"]`; fix any genuine nullability issues in `src/js/core/` revealed by `npx tsc -p jsconfig.core.json --noEmit`. Add `"typecheck:core": "tsc -p jsconfig.core.json --noEmit"` to `inkwell-app/package.json` and include it in `"lint:ci"`.
4. Fix `inkwell-app/package.json:10` `"test"` script from `"py -3 test_app_smoke.py"` to `"node -e \"const {execSync}=require('child_process');const cmd=process.platform==='win32'?'py -3':'python3';execSync(cmd+' test_app_smoke.py',{stdio:'inherit'})\""` (or a small cross-platform check) so `npm test` works on Linux, macOS, and Windows.

**Verify**: `node tools/lint_boundaries.js && cd inkwell-app && npm run lint:ci` → exit 0, 0 errors.

### Step 3: Wire typecheck, `qa-bridge`, SHA pinning, and Linux desktop/Fedora script fixes into CI

1. In `.github/workflows/build.yml`:
   - Switch `npm install` to `npm ci`.
   - Add `npm ci && npm run lint:ci` (`tsc` checkJs + syntax check + `strictNullChecks` core ratchet) to `verify` and/or `build-linux`.
   - Add `cargo test -p inkwell-app --features qa-bridge --locked` and `cargo clippy -p inkwell-app --features qa-bridge --all-targets -- -D warnings` on Linux CI.
   - Add `python test_image_copypaste.py` to `build-linux` alongside Windows `verify`.
2. In `.github/workflows/build.yml` and `.github/workflows/release.yml`:
   - Pin all third-party `uses:` actions (`actions/checkout`, `dtolnay/rust-toolchain`, `Swatinem/rust-cache`, `actions/setup-python`, `actions/setup-node`, `actions/upload-artifact`, `softprops/action-gh-release`) to full commit SHAs with trailing version comments (`# v4`), and pin `trusted-signing-cli` to a specific `--version`.
3. Fix Linux desktop entry & Fedora build script:
   - Replace hardcoded `Exec="/mnt/Work/Own Programs/InkWell/Launch BezierNotes.sh" %U` in `dev.inkwell.app.desktop` (rename to `dev.inkwell.app.desktop.in` with `@SCRIPT_DIR@`, substituted cleanly in `build_omarchy.sh`, and/or keep `Exec=beziernotes %U` fallback when installed via system packages).
   - Update `build_fedora.sh` to invoke `scripts/fetch_pdfium.sh linux-x64 .` (honoring `tools/pdfium.lock` SHA-256) and pass `npx @tauri-apps/cli build --bundles rpm,appimage`.

**Verify**: Parse `.github/workflows/*.yml` cleanly (e.g. `python3 -c 'import yaml, glob; ...'` if `pyyaml` installed, or syntax validation) and `bash -n build_omarchy.sh build_fedora.sh` → exit 0.

### Step 4: Reconcile `SPEC.md`, `AGENTS.md`, `PROJECT.md`, `README.md`, and `inkwell/tools/make_fixture.py`

Update documentation to match live post-Plan-111 reality (run this step LAST after recording live test counts):
1. Run `cargo test`, `node --test`, and `python3 test_app_smoke.py` to observe exact live test/check counts.
2. Update `SPEC.md:521,531,536`: remove obsolete `tilt` non-goal and "Single-document window model" deviation (documenting multi-PDF tabs + split view and stylus tilt support); replace deleted `pdf.rs` with `pdf/{mod,annots,pages,reconcile}.rs`.
3. Update `AGENTS.md`: replace `styles.css` with `src/css/01..09*.css`, list `commands/open/`, `js/core/document/`, `js/ui/drawers/`, `js/core/sessions.js`, `smoke_tests/`, and `npm run lint:ci`, and update exact test/check counts.
4. Update `PROJECT.md`: sync `styles.css` → `src/css/01..09*.css`, `pdf.rs` → `pdf/`, `viewport.js` path (`js/viewport.js`), remove nonexistent `layout-controls.js`/`welcome.js`, and add post-v0.4.0 capabilities/plans.
5. Update `README.md`: replace "zstd-compressed CBOR" with Flate + JSON + binary `IWSC`, remove unsupported `mac-arm64` claim from `scripts/fetch_pdfium.sh` instructions (until macOS lock is added), update test counts & directory tree.
6. Update stale xref-stream comments in `inkwell/tools/make_fixture.py:5-7`.

**Verify**: `rg -n "styles\.css|src/pdf\.rs|zstd-compressed CBOR" AGENTS.md PROJECT.md README.md SPEC.md` returns only historical prose/notes (not current architecture maps), and all test commands documented in `AGENTS.md` pass cleanly.

## Test plan

- `inkwell-core`: verify `text_shape::tests` and `canvas::tests` (add a sparse-stroke extreme-coordinate test in `tests/canvas.rs` confirming `materialise_canvases` doesn't blow up on two strokes 100,000 pt apart).
- `inkwell-app`: `cd inkwell-app && npm run lint:ci && python3 test_app_smoke.py && python3 test_latency.py` and `cargo test --workspace && cargo clippy --workspace --all-targets -- -D warnings`.

## Done criteria

- [ ] `cargo test --workspace -- --test-threads=1` and `cargo test -p inkwell-app --features qa-bridge` exit 0
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` exits 0
- [ ] `cd inkwell-app && npm run lint:ci && npm test` exit 0 on Linux
- [ ] `node tools/lint_boundaries.js` checks both `core/` and `render/` with 0 violations
- [ ] `bash -n build_omarchy.sh build_fedora.sh` exits 0; `grep -rn "/mnt/Work" dev.inkwell.app* build_omarchy.sh` returns 0 matches
- [ ] `AGENTS.md`, `SPEC.md`, `PROJECT.md`, and `README.md` reflect current file layout, features, and exact observed test counts
- [ ] `plans/README.md` status row for Plan 112 updated to `DONE`

## STOP conditions

- If adding `scanDir` on `render/` in `tools/lint_boundaries.js` uncovers pre-existing dynamic/static `render/` -> `ui/` imports, stop and report those imports instead of mutating `KNOWN_DYNAMIC_IMPORTS` without review.
- If `tsc -p jsconfig.core.json --noEmit` with `strictNullChecks: true` yields >40 errors in `src/js/core/` requiring broad architectural changes, stop and report so nullable signatures can be scoped safely.
- If any verification fails twice.

## Maintenance notes

- Keep `AGENTS.md` verification table counts updated in the same commit whenever test suites change.
- New GitHub Actions steps added to `build.yml` or `release.yml` must use commit-SHA pins and `npm ci` (never `npm install`).
