# Plan 100: Page operations survive a crash with ink on the right pages

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 0a8d6d0..HEAD -- inkwell-app/src-tauri/src/commands/pages.rs inkwell-app/src-tauri/src/commands/open.rs inkwell/crates/inkwell-core/src/wal.rs`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. Plan 099 also edits `open.rs`; if it
> has landed, the sidecar `match` block will have become a call to
> `load_session_document` — that is expected, not drift.

## Status

- **Priority**: P0
- **Effort**: M
- **Risk**: MED
- **Depends on**: none (land after `plans/099-unreadable-sidecar-never-loses-ink.md` if both are scheduled; they touch `open.rs`)
- **Category**: bug (crash consistency)
- **Planned at**: commit `0a8d6d0`, 2026-11-16

## Why this matters

Inserting, deleting, duplicating, rotating or reordering a page changes two
things in the running app: the session document (which sheet each stroke lives
on) and the PDF bytes held in memory (PDFium rewrites them). Only the first is
recorded in the crash journal in a way that replay can use. If the app is
killed after a page operation and before the next save, reopening the file
replays the page operation onto the document and the page list but leaves the
PDF exactly as it was on disk. From then on sheet *n* no longer sits on PDF
page *n*: backgrounds are shifted under the ink, the last page has no PDF page
behind it, and the next save writes the ink onto the wrong pages permanently.
Autosave (20 s idle / on blur) narrows the window but does not close it, and
autosave can be turned off.

After this plan, replay applies each journalled page operation to the PDF bytes
with the same code the live command uses, so document, page list and PDF stay
in step after a crash.

## Current state

- `inkwell-app/src-tauri/src/commands/pages.rs` — the five page commands. Each
  one inlines its own PDFium byte transformation, then mutates the document,
  then journals. Example, `insert_blank_page` (`pages.rs:59-102`):

  ```rust
  let orig_bytes_opt = state.pdf_bytes.lock().unwrap().clone();
  let maybe_new_bytes = if let Some(bytes) = orig_bytes_opt {
      let pdfium_guard = state.pdfium.lock().unwrap();
      let pdfium = pdfium_guard.as_ref().ok_or("PDFium not available for page insertion")?;
      let mut pdf_doc = pdfium.load_pdf_from_byte_slice(&bytes, None) /* … */;
      /* create_page_at_index … */
      let new_bytes = pdf_doc.save_to_bytes() /* … */;
      Some(new_bytes)
  } else { None };
  // …
  doc.insert_sheet(index);
  if let Some(new_bytes) = maybe_new_bytes {
      *state.pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes.clone()));
      *state.original_pdf_bytes.lock().unwrap() = Some(Arc::new(new_bytes));
  }
  // …
  let _ = tx.send(WalOp::Append(WalEntry::PageInserted { index, width_pt, height_pt }, seq));
  ```

  `delete_page` (`pages.rs:115-196`), `duplicate_page` (`:198-316`),
  `rotate_page` (`:319-439`) and `reorder_page` (`:441-520`) follow the same
  shape. Note three inconsistencies you will fix:
  - `insert_blank_page` fails when PDFium is missing; `delete_page`,
    `duplicate_page` and `reorder_page` silently skip the byte change
    (`else { None }`) and still mutate the document.
  - `rotate_page` ignores a failed page lookup and a failed rotation
    (`pages.rs:340-347`):

    ```rust
    if let Ok(mut page) = pdf_doc.pages_mut().get(index as i32) {
        orig_w = page.width().value as f64;
        orig_h = page.height().value as f64;
        if clockwise {
            let _ = page.rotate_clockwise_degrees(90.0);
        } else {
            let _ = page.rotate_counter_clockwise_degrees(90.0);
        }
    }
    ```

  - `duplicate_page` journals a plain `WalEntry::PageInserted` for the copy
    (`pages.rs:274-279`), so replay cannot know the new page is a *copy* of
    page `index` rather than a blank page.

- `inkwell-app/src-tauri/src/commands/open.rs:26-249` —
  `fn replay_wal_journal(path: &Path, doc: &mut Document, page_infos: &mut Vec<PageInfo>) -> (usize, usize, usize, Vec<FrontendImage>, Vec<FrontendText>)`.
  For `PageInserted`, `PageDeleted`, `PageReordered` and `PageRotated` it
  updates `doc` and `page_infos` only. It never sees the PDF bytes. It is
  called from `open_pdf` (`open.rs:321-322`) and `open_pdf_bytes`
  (`open.rs:497-498`). After it returns, both commands store the **unmodified**
  file bytes: `*state.pdf_bytes.lock().unwrap() = Some(arc_bytes.clone());`
  (`open.rs:348`, `:523`).

- `inkwell-app/src-tauri/src/commands/render.rs:39-45` — page backgrounds are
  rendered from `state.pdf_bytes` by page index, which is why a document/bytes
  mismatch shows the wrong page under the ink.

- `inkwell/crates/inkwell-core/src/wal.rs` — journal entries. Kinds 1–7 use
  fixed binary payloads; kinds 8–16 (`ImageAdded` … `CanvasRemoved`) are
  encoded as JSON of the `WalEntry` enum (`wal.rs:225-248`) and decoded with
  `serde_json::from_slice::<WalEntry>(payload)` (`wal.rs:339-347`). The highest
  kind constant today is `KIND_CANVAS_REMOVED: u8 = 16` (`wal.rs:44`).

- `inkwell-app/src-tauri/src/state.rs:120-126` — `save_generation` and
  `save_lock`. A save takes a generation number when it is *requested*
  (`save.rs:69`) and skips its write when a newer number exists by the time it
  holds `save_lock` (`save.rs:140-142`). Page commands hold `save_lock` but do
  not take a generation, so a save that was requested just before a page
  command can still run *after* it with a payload built for the old page
  layout.

- `inkwell_pdf::Pdfium` is `pdfium_render::prelude::Pdfium`
  (`inkwell/crates/inkwell-pdf/src/lib.rs:12`).

- Test pattern for code that needs a real PDFium:
  `inkwell-app/src-tauri/src/commands/export.rs` tests, e.g.

  ```rust
  let _guard = pdfium_test_guard();
  let pdfium = match inkwell_pdf::init_pdfium() {
      Ok(p) => p,
      Err(_) => return, // PDFium unavailable: graceful skip
  };
  ```

  with the multi-page fixture `inkwell/fixtures/corpus/sample_multi_page.pdf`.

Conventions: errors are user-facing `String`s; project rule AGENTS.md #5
forbids silent fallbacks; commit messages are conventional commits ending in
`(Plan NNN)`.

## Commands you will need

Use `python3` instead of `py -3` on Linux.

| Purpose | Command (from repo root unless noted) | Expected on success |
|---|---|---|
| Core + PDF tests | `cd inkwell && cargo test --workspace -- --test-threads=1` | exit 0 |
| App crate tests | `cargo test -p inkwell-app` | exit 0 |
| App clippy | `cargo clippy -p inkwell-app --all-targets -- -D warnings` | zero warnings |
| Core clippy | `cd inkwell && cargo clippy --all-targets` | zero warnings |
| Desktop smoke | `cd inkwell-app && python3 test_app_smoke.py` | exit 0 |

The new app tests need PDFium (`bin/libpdfium.so` or `bin/pdfium.dll` at the
repo root, or a system install that `inkwell_pdf::init_pdfium()` finds). If
PDFium is unavailable the tests skip, which proves nothing — see STOP
conditions.

## Scope

**In scope**:

- `inkwell-app/src-tauri/src/commands/pages.rs`
- `inkwell-app/src-tauri/src/commands/open.rs`
- `inkwell/crates/inkwell-core/src/wal.rs` (one new entry variant)
- `inkwell/crates/inkwell-core/tests/integration.rs` (extend the "all mutation
  types" WAL test)
- Any other Rust file that fails to compile only because `WalEntry` gained a
  variant: add the match arm.

**Out of scope**:

- Replacing PDFium re-serialisation with native incremental page-tree edits.
  That is a larger design (plan 106, item F2). Page commands keep rewriting
  the base bytes through PDFium in this plan.
- The frontend. Page commands keep their names, arguments and return types.
- `save.rs` beyond what is listed (none).

## Git workflow

- Branch: `advisor/100-crash-consistent-page-operations`
- Commit per step, e.g. `fix(app): replay page operations onto the PDF bytes (Plan 100)`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 0: Baseline

Run "App crate tests" and "Core + PDF tests". Record pass counts. Confirm
PDFium is found: `cargo test -p inkwell-app subset -- --nocapture` must run the
export subset tests rather than return early (add a temporary `eprintln!` if
you cannot tell; remove it afterwards).

### Step 1: Extract the byte transformations into pure helpers

In `pages.rs`, add five private functions that take a PDFium handle and bytes
and return new bytes. Move the existing PDFium code into them without changing
what it does:

```rust
use inkwell_pdf::Pdfium;

/// The PDF with a blank page of `w` x `h` points inserted at `index`.
pub(super) fn pdf_insert_blank_page(pdfium: &Pdfium, bytes: &[u8], index: usize, w: f64, h: f64) -> Result<Vec<u8>, String>;
/// The PDF without page `index`.
pub(super) fn pdf_delete_page(pdfium: &Pdfium, bytes: &[u8], index: usize) -> Result<Vec<u8>, String>;
/// The PDF with a copy of page `index` inserted right after it, and that page's size.
pub(super) fn pdf_duplicate_page(pdfium: &Pdfium, bytes: &[u8], index: usize) -> Result<(Vec<u8>, f64, f64), String>;
/// The PDF with page `index` turned 90 degrees, and the page's size BEFORE turning.
pub(super) fn pdf_rotate_page(pdfium: &Pdfium, bytes: &[u8], index: usize, clockwise: bool) -> Result<(Vec<u8>, f64, f64), String>;
/// The PDF with page `from` moved to position `to`.
pub(super) fn pdf_reorder_page(pdfium: &Pdfium, bytes: &[u8], from: usize, to: usize) -> Result<Vec<u8>, String>;
```

Rules for the helpers:

- Every PDFium failure is an `Err` with the same message text the command uses
  today.
- `pdf_rotate_page`: a failed `pages_mut().get(index)` and a failed
  `rotate_*_degrees` are errors (today they are ignored).
- `pdf_delete_page`, `pdf_duplicate_page`, `pdf_reorder_page`: an out-of-range
  index is an `Err`.

Then change each command to:

1. take the bytes and the PDFium handle; if there is a document open but
   PDFium is `None`, return
   `Err("PDFium is unavailable, so pages can't be changed.".to_string())`
   **before** touching the document (this replaces the three silent
   `else { None }` branches);
2. call the helper;
3. only then mutate the document, publish the bytes, journal — in the existing
   order.

Keep the `if let Some(bytes) = orig_bytes_opt` shape: when there are no PDF
bytes at all (`None`), the command still only mutates the document, as today.

**Verify**: `cargo test -p inkwell-app` → exit 0;
`cargo clippy -p inkwell-app --all-targets -- -D warnings` → zero warnings.

### Step 2: Journal a duplicate as a duplicate

1. `inkwell/crates/inkwell-core/src/wal.rs`:
   - add `const KIND_PAGE_DUPLICATE: u8 = 17;`
   - add the variant

     ```rust
     /// The page at `index` copied to `index + 1` (its ink follows as
     /// ordinary `Added` / `ImageAdded` / `TextUpsert` records).
     PageDuplicated {
         index: usize,
     },
     ```

   - encode and decode it exactly like `CanvasRemoved` (the JSON group): add it
     to the `|` list at `wal.rs:225-233`, to the inner `match` that picks the
     kind byte, and to the decode `|` list at `wal.rs:339-343`.
2. `pages.rs` `duplicate_page`: replace the
   `WalEntry::PageInserted { index: target_idx, width_pt: out_w, height_pt: out_h }`
   record with `WalEntry::PageDuplicated { index }`. Leave the cloned
   stroke/image/text records that follow it unchanged.
3. `inkwell/crates/inkwell-core/tests/integration.rs`: in
   `wal_replays_all_mutation_types_including_images_text_and_pages`, append a
   `WalEntry::PageDuplicated { index: 2 }` and assert it round-trips (follow
   how the test checks `PageInserted`).

**Verify**: `cd inkwell && cargo test -p inkwell-core --test integration -- --test-threads=1`
→ all pass.

### Step 3: Make replay apply page operations to the bytes

In `open.rs`, change `replay_wal_journal` to:

```rust
pub(super) struct Replayed {
    pub strokes: usize,
    pub images: usize,
    pub texts: usize,
    pub wal_images: Vec<FrontendImage>,
    pub wal_texts: Vec<FrontendText>,
    /// The PDF after the journalled page operations, when there were any.
    pub bytes: Option<Vec<u8>>,
    /// Set when replay had to stop early; everything before it was applied.
    pub stopped: Option<String>,
}

fn replay_wal_journal(
    state: &AppState,
    path: &Path,
    file_bytes: &[u8],
    doc: &mut Document,
    page_infos: &mut Vec<PageInfo>,
) -> Replayed
```

Behaviour:

- Keep a local `current: Option<Vec<u8>>` (starts `None`; the working bytes are
  `current.as_deref().unwrap_or(file_bytes)`).
- For each structural entry (`PageInserted`, `PageDeleted`, `PageReordered`,
  `PageRotated`, `PageDuplicated`): lock `state.pdfium`, call the matching
  helper from Step 1 on the working bytes **first**. On `Ok`, store the new
  bytes in `current`, then apply the existing document / `page_infos` update
  for that entry. On `Err` (or PDFium `None`): set `stopped` to a sentence
  naming the entry and the error, and **stop replaying** (break out of the
  loop) — every later record's sheet indices assume this operation happened.
- `PageRotated`: use the `(orig_w, orig_h)` returned by `pdf_rotate_page` for
  the coordinate transform instead of reading them from `page_infos`; keep the
  `page_infos` width/height swap.
- `PageDuplicated { index }`: after the bytes helper succeeds, insert an empty
  sheet at `index + 1` (`doc.insert_sheet(index + 1)`) and a `PageInfo` copy of
  `page_infos[index]` at `index + 1` (re-number `page_index` as the
  `PageInserted` arm does). Do **not** call `doc.duplicate_sheet`: the cloned
  ink arrives as the following journal records.
- Do not hold the `state.pdfium` lock across the whole loop; take it per
  structural entry. `extract_pdf_meta` (which also locks it) has already
  returned before replay is called, so there is no re-entrancy.
- Replace `if let Ok(entries) = Wal::replay(&wp)` with a `match`; on `Err(e)`
  set `stopped = Some(format!("The crash-recovery journal could not be read: {e}"))`
  and replay nothing.

In both `open_pdf` and `open_pdf_bytes`:

- call the new function with `&state` and `&arc_bytes`;
- if `replayed.bytes` is `Some(new)`: `let arc_bytes = Arc::new(new);` and
  store it as **both** `pdf_bytes` and `original_pdf_bytes` (this mirrors what
  the live page commands do; do not call `rebased_original` on rewritten
  bytes). Otherwise keep today's two assignments unchanged.
- fill the `page_dimensions` cache from the final `page_infos`, as today.
- when `replayed.stopped` is `Some(msg)`: `eprintln!` it and return it to the
  frontend in a new `OpenPdfResult` field
  `#[serde(default)] pub recovery_warning: Option<String>`. (Add the field in
  `commands/mod.rs`; set it to `None` elsewhere.) The frontend half of showing
  it belongs to plan 101; adding the field here is enough.

**Verify**: `cargo test -p inkwell-app` → exit 0; clippy clean.

### Step 4: A queued save must not run after a page edit it does not know about

In each of the six page commands (`add_canvas_page`, `insert_blank_page`,
`delete_page`, `duplicate_page`, `rotate_page`, `reorder_page`), immediately
after the `let _save_guard = …;` line, add:

```rust
// A save requested before this edit carries a payload for the old page
// layout. Bump the generation so it skips its write (Plan 100).
state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
```

`save_blocking` already treats an out-of-date generation as "superseded" and
writes nothing (`save.rs:138-142`).

**Verify**: `cargo test -p inkwell-app a_superseded_save_writes_nothing` → pass.

### Step 5: Regression tests

Add a `#[cfg(test)] mod page_replay_tests` at the bottom of `open.rs`. Use the
PDFium pattern from `export.rs` (including `pdfium_test_guard()`; make that
helper `pub(crate)` if it is private) and the fixture
`inkwell/fixtures/corpus/sample_multi_page.pdf`. Each test:

1. builds an `AppState::default()`, puts the PDFium instance in
   `state.pdfium`, and writes a journal file in a `tempfile::tempdir()`;
2. calls a small test-only wrapper that runs the replay loop against an
   explicit journal path (factor the body of `replay_wal_journal` into
   `replay_entries(state, entries, file_bytes, doc, page_infos) -> Replayed`
   so tests can pass a `Vec<WalEntry>` directly without the per-user journal
   directory);
3. asserts on the returned bytes by loading them with PDFium.

Tests to write (names are the bug, per the repo's testing rule):

- `a_journalled_page_insert_is_applied_to_the_pdf_on_replay`: entries
  `[PageInserted { index: 1, width_pt: 300.0, height_pt: 400.0 }]` → replayed
  bytes have `n + 1` pages, page 1 is 300 × 400, `doc.sheets.len() == n + 1`,
  `page_infos.len() == n + 1`.
- `a_journalled_page_delete_is_applied_to_the_pdf_on_replay`: `[PageDeleted { index: 0 }]`
  → `n - 1` pages; the new page 0 has the size the old page 1 had.
- `a_journalled_reorder_is_applied_to_the_pdf_on_replay`: use
  `pdf_insert_blank_page` first to make page 0 a distinctive 300 × 400, then
  replay `[PageReordered { from_index: 0, to_index: 2 }]` → page 2 is 300 × 400.
- `a_journalled_duplicate_copies_the_page_not_a_blank`: replay
  `[PageDuplicated { index: 0 }, Added { sheet: 1, stroke }]` → `n + 1` pages,
  page 1 has page 0's size, and the stroke is on sheet 1.
- `a_journalled_rotation_swaps_the_page_size_in_the_pdf`: on a non-square page,
  replay `[PageRotated { index: 0, clockwise: true }]` → the rendered page
  size (width/height from PDFium) is swapped.
- `replay_stops_at_a_page_operation_it_cannot_apply`: with `state.pdfium` left
  `None`, replay `[Added { sheet: 0, .. }, PageInserted { .. }, Added { sheet: 1, .. }]`
  → `stopped.is_some()`, exactly one stroke recovered, `bytes.is_none()`,
  `doc.sheets.len()` unchanged.

Also add to the existing test module in `pages.rs` (create one if absent):

- `rotating_a_missing_page_is_an_error_not_a_silent_no_op`:
  `pdf_rotate_page(&pdfium, &bytes, 9999, true)` is `Err`.

**Verify**: `cargo test -p inkwell-app` → exit 0 with 7 more tests than Step 0,
and the tests actually ran (not early-returned for missing PDFium).

### Step 6: Full verification and counts

Run every command in "Commands you will need". Update the test counts in
`AGENTS.md` ("172", "28") to the new totals.

## Test plan

Covered in Step 2 (core WAL round-trip) and Step 5 (seven app tests with real
PDFium). Pattern files: `inkwell-app/src-tauri/src/commands/export.rs` tests
for PDFium usage; `save.rs` `save_pipeline_tests` for building an `AppState`
in a temp dir.

## Done criteria

- [ ] `cargo test -p inkwell-app` exits 0, including the 7 new tests, with
      PDFium present
- [ ] `cd inkwell && cargo test --workspace -- --test-threads=1` exits 0
- [ ] Both clippy commands report zero warnings
- [ ] `grep -n "let _ = page.rotate" inkwell-app/src-tauri/src/commands/pages.rs`
      returns no matches
- [ ] `grep -c "save_generation.fetch_add" inkwell-app/src-tauri/src/commands/pages.rs`
      prints `6`
- [ ] `grep -n "PageDuplicated" inkwell-app/src-tauri/src/commands/pages.rs inkwell-app/src-tauri/src/commands/open.rs inkwell/crates/inkwell-core/src/wal.rs`
      shows matches in all three files
- [ ] `cd inkwell-app && python3 test_app_smoke.py` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

- PDFium cannot be initialised in your environment, so the new tests would
  only skip. Do not mark the plan done on skipped tests; report it.
- The page commands in `pages.rs` no longer match the excerpts (for example
  they no longer go through PDFium).
- A helper extracted in Step 1 changes the output bytes of an existing test or
  the smoke suite's behaviour.
- `doc.insert_sheet` or `doc.sheets` handling for canvas sheets (sheets with
  `kind == SheetKind::FreeCanvas`, always last) turns out to interact with
  replayed page indices in a way this plan does not describe.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- A journal written by this build contains kind `17`. An **older** build
  replaying it stops at that record (unknown kinds end replay, `wal.rs:348`).
  That only matters when downgrading with an unsaved crash journal; acceptable,
  but mention it in the changelog entry.
- Page operations are still not idempotent on replay. They are safe because a
  page command and a save never interleave (`save_lock`) and Step 4 stops a
  stale save from running after a page edit. Anyone changing how saves are
  ordered or how the journal is trimmed (`Wal::truncate_through`) must re-check
  that a page record can never stay in the journal once its effect is on disk.
- Shapes live in `sheet.shapes`; neither `rotate_page` nor replay transforms
  them (strokes, images and text notes are transformed). The frontend re-sends
  shapes on save, which hides this in normal use. If shape rotation after a
  crash is reported, that is where to look.
- Reviewer: check that every helper error path leaves the document untouched
  (bytes first, document second).
- Deferred: doing page edits as native incremental page-tree updates instead
  of whole-file PDFium rewrites, which would also keep the original bytes as a
  prefix (plan 106, item F2).
