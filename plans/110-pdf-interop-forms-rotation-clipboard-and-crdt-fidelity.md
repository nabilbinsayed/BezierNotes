# Plan 110: Fix PDF annotation interop, AcroForm button states, rotation/clipboard/CRDT parity, and shortcut recorder leaks

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03aff68..HEAD -- inkwell/crates/inkwell-core/src/pdf/ inkwell/crates/inkwell-core/src/forms.rs inkwell/crates/inkwell-core/src/merge.rs inkwell/crates/inkwell-core/src/doc.rs inkwell/crates/inkwell-core/src/shape.rs inkwell/crates/inkwell-pdf/src/text.rs inkwell-app/src-tauri/src/commands/text.rs inkwell-app/src-tauri/src/commands/pages.rs inkwell-app/src-tauri/src/commands/open/wal_replay.rs inkwell-app/src-tauri/src/commands/export.rs inkwell-app/src/js/core/clipboard.js inkwell-app/src/js/ui/shortcuts-editor.js inkwell-app/src/js/ui/toolbar.js inkwell-app/src/js/ui/drawers/shell.js`
> Note: if Plan 109 touched `pdf/annots.rs` or `clipboard.js`, compare live code against excerpts before editing.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW
- **Depends on**: none (`plans/109` also touches `pdf/annots.rs` and `clipboard.js`; coordinate if running after 109)
- **Category**: bug
- **Planned at**: commit `03aff68`, 2026-12-01

## Why this matters

Several real-world interoperability and data-fidelity bugs affect documents once annotations, forms, page rotations, conflict merges, or copy/paste are used together:
1. `FreeText` notes drift across save/reopen cycles because writer (`emit_text_annot`) and reconciler (`text_bounds`) disagree on text width/height; stripping private `/Inkw_Sid` while leaving `/T`+`/NM` silently deletes user annotations; and `parse_pdf_string` mangles UTF-16BE literal strings while `/Names` drops `/Kids` and applies lossy UTF-8.
2. AcroForm checkbox/radio fields without pre-existing `/AP` emit `/AS /Off` when checked or duplicate `/Off` keys when unchecked, and checkboxes with non-`"Yes"` export values mismatch `/V` vs `/AS`.
3. `extract_page_text_data` ignores `/CropBox` and `/Rotate`, misplacing text selection/highlights/markups on rotated or cropped PDFs (even though `extract_page_links` in the same file handles both).
4. Page rotation/duplication (both live and WAL replay), export, CRDT merge, and clipboard copy/paste drop `ShapeObject`s, `stroke_markups`, `layer.locked` hashes, `layer` indices, or `replace_imported_ink`.
5. Dismissing Settings while recording a shortcut leaks a capture-phase `window` `keydown` listener, and opening Settings from the rail button skips populating shortcuts.

## Current state

- `inkwell/crates/inkwell-core/src/pdf/annots.rs:254-276` vs `pdf/mod.rs:92-96` & `pdf/reconcile.rs:219-225`:
  - `emit_text_annot` computes `approx_w = text_obj.width.max(60.0).max(widest.ceil() + 1.0)` and `approx_h = (lines.len() as f64 * line_height).max(text_obj.height.max(20.0))` before adding `(pad_x, pad_y)` and mapping through `canvas_rect_to_pdf`.
  - `text_bounds(t)` returns `[t.x, t.y, t.x + t.width.max(60.0), t.y + (lines * fs * LINE_HEIGHT).max(t.height)]` (missing `widest` and `.max(20.0)`). `reconcile_with_live_annots` shifts `txt.x`/`txt.y` on `moved_rect_delta(text_bounds(txt), *live_rect)`.
- `inkwell/crates/inkwell-core/src/pdf/reconcile.rs:315-348` — when `is_own_author` is true (`"Inkwell"` / `"BezierNotes"`) and `/Inkw_Sid` was stripped by an external PDF editor, `scan_live_annots` still executes `continue`, neither adding the annotation to `live_own_sids` via `/NM` nor recovering it as foreign ink, so `reconcile_with_live_annots` prunes it.
- `inkwell/crates/inkwell-core/src/pdf/reconcile.rs:766-808` — `parse_pdf_string` runs `String::from_utf8_lossy(&bytes)` without checking UTF-16BE `0xFE 0xFF` BOM or PDFDocEncoding (contrast `forms::decode_string` at `forms.rs:88`). `pdf/mod.rs:675-685,1038-1052` pass `/Names` and `/EmbeddedFiles` slices through `String::from_utf8_lossy` and ignore `/Kids`.
- `inkwell/crates/inkwell-core/src/shape.rs:159` (`self.corner_radius.clamp(0.0, lu.min(lv))` panics if `lu`/`lv` is `NaN`) and `pdf/mod.rs:950-958` (`fmt_coord` formats `"NaN"`/`"inf"` if non-finite).
- `inkwell/crates/inkwell-core/src/forms.rs:519-538` — `this_on = on && w.on_state.as_deref() == Some(v.as_str())`, then `|| (on && f.kind == FieldKind::Checkbox && w.on_state.is_some())`, so when `w.on_state.is_none()`, `this_on` is `false` even when checked; and `encode_name(v)` emits `/Off` alongside `/Off {off_ap}` when unchecked.
- `inkwell/crates/inkwell-pdf/src/text.rs:94-159` — `extract_page_text_data` computes `y0 = page_h - y_top` instead of calling `inkwell_core::pdf::pdf_rect_to_canvas(pdf_rect, fallback_box, rotate)` like `extract_page_links` at `text.rs:323-387`.
- `inkwell-app/src-tauri/src/commands/pages.rs:582-629` (`duplicate_page_blocking`) clones `sheet.shapes` via `doc.duplicate_sheet` but never journals `WalEntry::ShapeUpsert`. `pages.rs:700-758` and `wal_replay.rs:183-235` rotate strokes, images, and texts, omitting `sheet.shapes`. `commands/export.rs:202-212` (`export_blocking`) omits `pdf_file.set_replace_imported_ink(...)`.
- `inkwell/crates/inkwell-core/src/merge.rs:272-281` & `doc.rs:313-317,454-464,586-588` — `merge` never copies or clears `stroke_markups`; `duplicate_sheet` mutates `stroke.id` without remapping `stroke_markups`; `remove_stroke` leaves orphan keys in `stroke_markups`; `page_hash` hashes `l.visible` but omits `l.locked`.
- `inkwell-app/src/js/core/clipboard.js:127-145,254-275` — `serializeStroke` drops `shape`, `layer`, `gamma`, `textMarkup`, and `p.sk`; `pasteClipboard` omits `layer` and `gamma` on `ipc.commitStroke(...)` and never calls `ipc.journalShapeMutation` for shapes.
- `inkwell-app/src/js/ui/shortcuts-editor.js:33-89`, `toolbar.js:774-776`, `drawers/shell.js:30-34` — `keydownHandler` stays local to `renderShortcutsEditor()`, never detached on `closeSettingsModal()`, and `#btnRailSettings` skips `toolbar.openSettingsModal()`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Core tests & clippy | `cd inkwell && cargo test --workspace -- --test-threads=1 && cargo clippy --all-targets -- -D warnings` | exit 0, zero warnings |
| Conformance tests | `cd inkwell && BEZIER_CONFORMANCE_STRICT=1 cargo test -p inkwell-pdf --test conformance --test render_diff` | exit 0 (when `qpdf`/`gs` installed) |
| App tests & clippy | `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` | exit 0, zero warnings |
| JS lint + unit + smoke | `cd inkwell-app && npm run lint:ci && node --test tests/*.test.mjs && python3 test_app_smoke.py` | exit 0 |

## Scope

**In scope**:
- `inkwell/crates/inkwell-core/src/pdf/mod.rs`
- `inkwell/crates/inkwell-core/src/pdf/annots.rs`
- `inkwell/crates/inkwell-core/src/pdf/reconcile.rs`
- `inkwell/crates/inkwell-core/src/forms.rs`
- `inkwell/crates/inkwell-core/src/merge.rs`
- `inkwell/crates/inkwell-core/src/doc.rs`
- `inkwell/crates/inkwell-core/src/shape.rs`
- `inkwell/crates/inkwell-pdf/src/text.rs`
- `inkwell/crates/inkwell-core/tests/forms.rs`, `merge_prop.rs`, `integration.rs`, and `inkwell-pdf/tests/integration.rs`
- `inkwell-app/src-tauri/src/commands/text.rs`
- `inkwell-app/src-tauri/src/commands/pages.rs`
- `inkwell-app/src-tauri/src/commands/open/wal_replay.rs`
- `inkwell-app/src-tauri/src/commands/export.rs`
- `inkwell-app/src/js/core/clipboard.js`
- `inkwell-app/src/js/ui/shortcuts-editor.js`
- `inkwell-app/src/js/ui/toolbar.js`
- `inkwell-app/src/js/ui/drawers/shell.js`

**Out of scope**:
- `inkwell-app/src-tauri/src/commands/save.rs`, `state.rs`, `qa_bridge.rs`, `stylus_linux.rs` (covered by Plans 107–109).
- Deleting dead functions like `reconcile::parse_pdf_string` vs deduplicating (`parse_pdf_string` can wrap `forms::decode_string` cleanly now; full dead-code pruning lives in Plan 111).

## Git workflow

- Branch: `fix/110-interop-forms-crdt-fidelity`
- Commit style: `fix(pdf,forms,sync): <summary>`
- Do NOT push.

## Steps

### Step 1: Fix `FreeText` reconciliation drift, `/NM` fallback, UTF-16BE/raw-byte `/Names`, and float guards (`inkwell-core`)

1. Share a single `text_annot_box(t: &doc::TextObject) -> [f64; 4]` (using `widest.ceil() + 1.0` and `.max(20.0)` cleanly — keep `text_bounds` delegating to or returning exact same dimensions so `emit_text_annot` and `reconcile_with_live_annots` compare identical canvas rects; check existing `text_bounds` callers in `pages.rs:215`). If `emit_text_annot` adds `(pad_x, pad_y)` around the `/Rect`, account consistently or match canvas box without systematic offset across open/save cycles! Verify with a save-reopen-save regression test on a narrow-box (`width: 60`) long-text note.
2. In `pdf/annots.rs`, emit `/NM (<sid>)` on `emit_text_annot` and `emit_image_annot` too so all 5 annotation kinds emit `/NM`. In `pdf/reconcile.rs:315-348`, when `is_own_author` holds and `/Inkw_Sid` is absent, inspect `/NM` (`parse_pdf_string`) and normalize it to the canonical SID (`mk_` prefix mapping if `txtm_<hex>`, or `stk_`/`shp_`/`txt_`/`img_` match) into `live_own_sids`; only skip foreign import if a valid SID was resolved.
3. In `pdf/reconcile.rs:766-815`, reuse `forms::decode_string` (`pub(crate)` at `forms.rs:88`) for literal/hex PDF strings so UTF-16BE (`0xFE 0xFF`) and PDFDocEncoding decode without mojibake.
4. In `pdf/mod.rs:675-690,1038-1052`, assemble `/Names` and `/EmbeddedFiles` in `Vec<u8>` rather than `String::from_utf8_lossy` (so non-UTF-8 bytes in sibling attachments survive verbatim), and recursively collect leaves across `/Kids` in `/EmbeddedFiles` name trees.
5. In `shape.rs:159`, guard `!lu.is_finite() || !lv.is_finite() || !self.corner_radius.is_finite()` before `.clamp`; in `pdf/mod.rs:950-958` (`fmt_coord`), map non-finite values to `"0"`.

**Verify**: `cd inkwell && cargo test -p inkwell-core` → exit 0.

### Step 2: Fix AcroForm checkbox/radio `/V`, `/AS`, and missing `/AP` handling (`forms.rs`)

Edit `inkwell/crates/inkwell-core/src/forms.rs:519-538`:
1. Compute `on = !v.is_empty() && v != "Off";`.
2. For each widget `w`, resolve `on_name = w.on_state.as_deref().filter(|s| !s.is_empty() && *s != "Off").unwrap_or_else(|| if on { v.as_str() } else { "Yes" })`.
3. Evaluate `this_on`:
   - If `on`: true for `FieldKind::Checkbox`, OR for `FieldKind::Radio` when `w.on_state.is_none() || w.on_state.as_deref() == Some(v.as_str())`.
   - Update field `/V` to `encode_name(on_name)` for single-widget checkboxes whose `w.on_state` differs from `"Yes"`, or keep matching widget `on_state` with `/V` cleanly (ISO 32000-1 §12.7.4.2.3).
4. Set `/AS` to `encode_name(on_name)` if `this_on`, else `"/Off"`.
5. When `w.on_state.is_none()`, build `button_appearances(f, w, on_name)` and emit `/AP << /N << {} {on_ap} 0 R /Off {off_ap} 0 R >> >>` using `encode_name(on_name)` (never `encode_name(v)` when `v` is `""` or `"Off"`).

**Verify**: `cd inkwell && cargo test -p inkwell-core --test forms` → exit 0.

### Step 3: Transform `extract_page_text_data` for `/CropBox` and `/Rotate` (`inkwell-pdf/src/text.rs`, `commands/text.rs`)

1. Update `inkwell/crates/inkwell-pdf/src/text.rs:75-160`: add `page_box: Option<[f64; 4]>, rotate: i32` parameters to `extract_page_text_data` (mirroring `extract_page_links` at lines 323–341).
2. Compute `fallback_box` identically to `extract_page_links` and map both segment rects (`word_spans`) and character bounds (`raw_chars`) via `inkwell_core::pdf::pdf_rect_to_canvas(pdf_rect, fallback_box, rotate)`.
3. Update all callers of `extract_page_text_data` in `inkwell-app/src-tauri/src/commands/text.rs` (check page `/CropBox` / `/Rotate` from `PdfFile` or page metadata just as `get_page_links` does) and in `inkwell-pdf/tests/`.

**Verify**: `cd inkwell && cargo test -p inkwell-pdf && cargo test -p inkwell-app` → exit 0.

### Step 4: Fix shape rotation/duplication WAL, `export_blocking`, CRDT `stroke_markups` + `layer.locked`, and `clipboard.js`

1. **`merge.rs` & `doc.rs`**:
   - In `doc.rs:586-588` (`page_hash`), include `.word(l.locked as u64)`.
   - In `doc.rs:313-317` (`duplicate_sheet`), remap matching `cloned.stroke_markups` keys from old `stroke.id_hex()` to new `stroke.id_hex()` instead of leaving orphaned hex IDs.
   - In `doc.rs:454-464,521-566` (`remove_stroke`, `erase_strokes_near`, `erase_strokes_in_rect`), remove erased stroke IDs from `sh.stroke_markups`.
   - In `merge.rs:272-281`, clear `s.stroke_markups.clear()` when cloning destination sheets, then copy `src_sheet.stroke_markups.get(&hex)` onto the merged `sh.stroke_markups` for each surviving stroke.
2. **`pages.rs`, `wal_replay.rs`, `export.rs`**:
   - Extract a shared rotation helper (e.g. `rotate_sheet_contents` in `doc.rs` or `commands/mod.rs`) that transforms strokes, images, texts, **and** `sheet.shapes` (`ShapeObject.points`) consistently; call it from both `commands/pages.rs:700-758` and `commands/open/wal_replay.rs:183-235`.
   - In `commands/pages.rs:582-629` (`duplicate_page_blocking`), clone `sheet.shapes` and journal `WalEntry::ShapeUpsert { sheet: target_idx, shape }` for each cloned shape.
   - In `commands/export.rs:202-212`, call `pdf_file.set_replace_imported_ink(sess.replace_imported_ink.load(std::sync::atomic::Ordering::Acquire));`.
3. **`inkwell-app/src/js/core/clipboard.js`**:
   - Preserve `layer`, `gamma`, `shape`, `textMarkup`, and per-point `p.sk` in `serializeStroke` (`lines 127-145`).
   - In `pasteClipboard` (`lines 254-278`), copy `layer`, `gamma`, and `textMarkup` onto `clone`, and dispatch `ipc.journalShapeMutation('upsert', shapesModel.toBackendShape(clone))` (importing `shapes-model.js` statically — check `lint_boundaries.js` confirms `core/` -> `core/` is allowed) for shapes, or forward `clone.gamma` and `clone.layer` in `ipc.commitStroke(...)`.

**Verify**: `cd inkwell && cargo test --workspace -- --test-threads=1 && cargo test -p inkwell-app && node tools/lint_boundaries.js && cd inkwell-app && npm run lint:ci` → exit 0.

### Step 5: Fix shortcut recorder listener leak & rail Settings modal path (`ui/`)

1. In `inkwell-app/src/js/ui/shortcuts-editor.js`:
   - Hoist `activeRecordingBtn` and `keydownHandler` to module scope; export `cancelShortcutRecording()` that resets button text/class, removes `window.removeEventListener('keydown', keydownHandler, true)`, and clears state.
   - Call `cancelShortcutRecording()` at the start of `renderShortcutsEditor()` and from `toolbar.js:closeSettingsModal()` (and on `Escape`/backdrop close).
2. In `inkwell-app/src/js/ui/drawers/shell.js:30-34`, replace raw `modal.classList.remove('hidden')` on `#btnRailSettings` with a call to `openSettingsModal()` (or emit `'settingsModalOpened'`) so the shortcuts table always populates.

**Verify**: `cd inkwell-app && npm run lint:ci && python3 test_app_smoke.py` → exit 0, 240+ checks pass.

## Test plan

- `inkwell-core`: tests for FreeText narrow-box reopen stability, `/NM` fallback reconciliation when `/Inkw_Sid` stripped, UTF-16BE `/FreeText` parsing, non-`/AP` checkbox check/uncheck `/AS`/`/AP`, `ShapeObject` NaN safety, and CRDT `merge` preserving `stroke_markups` + hashing `layer.locked`.
- `inkwell-pdf`: test `extract_page_text_data` with a rotated/cropped fixture matching canvas coordinates.
- `inkwell-app` Rust: tests for `duplicate_page` + `rotate_page` preserving/rotating `ShapeObject`s through WAL replay.
- `inkwell-app` JS/Smoke: unit/smoke assertions for `clipboard.js` copying a shape/layer stroke preserving `shape`/`layer`/`gamma`, and opening/dismissing `#settingsModal` mid-recording without trapping subsequent keystrokes.

## Done criteria

- [ ] `cd inkwell && cargo test --workspace -- --test-threads=1 && cargo clippy --all-targets -- -D warnings` exits 0
- [ ] `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` exits 0
- [ ] `cd inkwell-app && npm run lint:ci && node --test tests/*.test.mjs && python3 test_app_smoke.py` exits 0
- [ ] `node tools/lint_boundaries.js` exits 0
- [ ] Only in-scope files modified (`git status --short`)
- [ ] `plans/README.md` status row for Plan 110 updated to `DONE`

## STOP conditions

- If aligning `text_bounds` vs `emit_text_annot` padding shifts existing golden snapshots in `inkwell-core/tests/golden.rs`, stop and inspect whether the tolerance or padding offset in `reconcile.rs:moved_rect_delta` should compensate instead of changing `emit_text_annot` geometry.
- If `BEZIER_CONFORMANCE_STRICT=1` fails on `qpdf`/`gs` after form or catalog edits, stop and fix before proceeding.
- If any verification fails twice.

## Maintenance notes

- Keep `core/` import discipline strict (`clipboard.js` may only import modules inside `src/js/core/`).
- If new per-sheet annotation vectors are added to `doc::Sheet` in future plans, update `rotate_sheet_contents` and `duplicate_page_blocking` WAL logging in one place.
