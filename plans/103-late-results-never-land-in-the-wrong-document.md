# Plan 103: A save, tile or text result that arrives late never lands in a different document

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 0a8d6d0..HEAD -- inkwell-app/src-tauri/src/commands/open.rs inkwell-app/src-tauri/src/commands/save.rs inkwell-app/src-tauri/src/commands/mod.rs inkwell-app/src/js/app/commands-registry.js inkwell-app/src/js/app/document-loading.js inkwell-app/src/js/render/tiles.js inkwell-app/src/js/workspace/text-selection.js inkwell-app/src/js/core/document.js inkwell-app/src/js/core/state.js`
> Plans 099–101 edit `open.rs`, `mod.rs`, `state.js` and `document-loading.js`
> and may have landed; their changes are not drift. Anything that contradicts
> the "Current state" excerpts is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: LOW
- **Depends on**: none (schedule after 099–101 to avoid merge conflicts in `open.rs`)
- **Category**: bug (race conditions)
- **Planned at**: commit `0a8d6d0`, 2026-11-16

## Why this matters

The app holds one open document at a time, in global state on both sides of
the IPC boundary. Several asynchronous operations capture nothing about
*which* document they were started for, so when the user opens another file
while they are in flight, their results are applied to the new document:

- **Save.** A save runs on a background thread. Opening another file does not
  wait for it. The save then publishes its path and bytes into the session
  that now belongs to the new file, and the frontend copies the saved path
  into `state.currentDocPath`. The next save writes document B's ink into
  document A's file. Autosave fires on window blur — which is exactly what the
  native Open dialog causes — so the trigger is ordinary use on a slow disk or
  a large file.
- **Tiles and text.** A page image or text layer fetched for the old document
  is stored in the cache under a page-index key and shown for the new one.
- **Open errors.** A failed open (corrupt, encrypted, permission denied) is
  only logged; the code then opens a second, different file picker. Cancelling
  the native dialog also falls through to that second picker.

## Current state

### Backend (`inkwell-app/src-tauri/src/`)

- `commands/save.rs:124-142` — `save_blocking` takes `state.save_lock`, reads
  the target path, and skips its write when a newer save generation exists:

  ```rust
  let _save_guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
  let target_path = match target_override { Some(p) => p, None => /* state.pdf_path */ };
  if state.save_generation.load(Ordering::Acquire) != generation {
      return Ok(SaveOutcome { path: target_path, repair_backup: None });
  }
  ```

  and later publishes unconditionally (`save.rs:199-206`):

  ```rust
  *state.pdf_bytes.lock().unwrap() = Some(Arc::new(final_bytes));
  // …
  *state.pdf_path.lock().unwrap() = Some(target_path.clone());
  state.clear_page_caches();
  ```

- `commands/open.rs:346-371` (`open_pdf`) and `:521-545` (`open_pdf_bytes`)
  replace `state.doc`, `pdf_path`, `pdf_bytes`, `original_pdf_bytes` and the
  journal **without taking `save_lock`**. `create_blank_document`
  (`open.rs:389-436`) ends by calling `open_pdf_bytes`.
- `commands/pages.rs` — page commands already take the lock, with the comment
  "Page edits rewrite the base bytes; never interleave with a save's snapshot
  -> write -> publish (Plan 090)". Opening a document needs the same
  protection.
- `state.rs:120-126` — `save_generation: AtomicU64` ("A save whose number is no
  longer the latest skips its disk write") and `save_lock: Mutex<()>`.

### Frontend (`inkwell-app/src/js/`)

- `app/commands-registry.js:64-104` — the `file.save` command. After the await
  it writes into whatever document is current:

  ```js
  const savedPath = await ipc.savePdf(target, state.strokes, imagesToSave, state.textObjects, { defaultName: saveAsCopyName });
  if (savedPath) {
    state.currentDocPath = savedPath;
    state.currentDocTitle = savedPath.split(/[\\/]/).pop();
    state.isDirty = state.editSeq !== editSeqAtSnapshot;
  ```

- `core/document.js:~400-450` — `setDocument({ pageInfos, strokes, images, textObjects, bookmarks })`
  is the single place a new document replaces the old one; it resets
  `state.isDirty = false`, `state.pageTextData = {}` and the selection state.
- `render/tiles.js:37-46` — `clearTileCache()` empties `tileCache` and
  `tilesPending`. `render/tiles.js:87-159` — `fetchTile(page, rect, px)`:

  ```js
  const key = `${page}:${rect.join(',')}:${px}`;
  // …
  const task = (async () => {
    try {
      const raw = await ipc.fetchTile(page, rect, px);
      // … build bitmap (a second await: createImageBitmap) …
      tileCache.set(key, bitmap);
      return { key, data: bitmap };
    } catch (err) { /* … */ return null; }
    finally { tilesPending.delete(key); }
  })();
  tilesPending.set(key, task);
  ```

  Nothing ties the task to the cache generation it started in, and the
  `finally` can delete a *newer* pending entry for the same key.
- `workspace/text-selection.js:21-36` — after
  `await ipc.invokeTauri('get_page_text_data', { pageIndex: sheet })` it writes
  `state.pageTextData[sheet] = data` unconditionally.
- `app/document-loading.js:127-150` — `openFileTrigger`:

  ```js
  try {
    const res = await ipc.openPdfDialog();
    if (res && res[0]) { /* … */ handlePdfLoadResult(title, pathStr, r); return; }
  } catch (e) {
    if (e !== 'CANCELLED' && e !== 'No file selected') {
      console.warn('[inkwell] openPdfDialog failed, falling back to input:', e);
    }
  } finally { hideOpenProgress(); }
  // …
  $('pdfFileInput') && $('pdfFileInput').click();
  ```

  `friendlyError(e)` in the same file returns `null` for a cancel and a
  readable sentence otherwise.

Conventions: `core/` imports nothing from other layers; user messages go
through `toast.showToast(message, type)`; Rust errors are user-facing strings.

## Commands you will need

Use `python3` instead of `py -3` on Linux.

| Purpose | Command (from repo root unless noted) | Expected on success |
|---|---|---|
| App crate tests | `cargo test -p inkwell-app` | exit 0 |
| App clippy | `cargo clippy -p inkwell-app --all-targets -- -D warnings` | zero warnings |
| Desktop smoke | `cd inkwell-app && python3 test_app_smoke.py` | exit 0 |
| Focused suites | `cd inkwell-app && for t in test_lasso_selection test_insert_page_dialog test_palette_dismissal test_resize_no_black_hole test_viewport_and_pressure; do python3 $t.py; done` | each exits 0 |
| Module boundaries | `node tools/lint_boundaries.js` | zero violations |
| JS syntax | `for f in render/tiles.js workspace/text-selection.js app/commands-registry.js app/document-loading.js core/document.js; do node --check "inkwell-app/src/js/$f"; done` | exit 0 |

## Scope

**In scope**:

- `inkwell-app/src-tauri/src/commands/mod.rs`
- `inkwell-app/src-tauri/src/commands/open.rs`
- `inkwell-app/src-tauri/src/commands/save.rs` (tests only)
- `inkwell-app/src/js/core/state.js`
- `inkwell-app/src/js/core/document.js`
- `inkwell-app/src/js/app/commands-registry.js`
- `inkwell-app/src/js/app/document-loading.js`
- `inkwell-app/src/js/render/tiles.js`
- `inkwell-app/src/js/workspace/text-selection.js`
- `inkwell-app/test_app_smoke.py` (new checks)

**Out of scope**:

- `commands/session.rs` and the `sessions` map in `state.rs`. They are an
  unused, half-built multi-document backend (the frontend never calls
  `switch_document_session`). Do not wire them up and do not fix them here;
  see plan 106, item B1.
- Asking "Save changes?" before opening another file. Unsaved edits of the
  previous document remain in its crash journal and are restored the next
  time it is opened; changing that is a product decision (plan 106, item B2).
- The backend page-bitmap cache key in `render.rs`.

## Git workflow

- Branch: `advisor/103-late-results-never-land-in-the-wrong-document`
- Commit per step, e.g. `fix(app): opening a document waits for and supersedes saves of the previous one (Plan 103)`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 0: Baseline

Run the app tests and the smoke suite; record pass counts.

### Step 1: Backend — opening a document is ordered against saves

In `commands/mod.rs` add:

```rust
/// Entered before the open document is replaced. Waits for a save that is
/// already writing, and makes every save requested for the previous document
/// that has not started yet skip its write (their payload belongs to a
/// document that is about to be gone).
fn begin_document_switch(state: &AppState) -> Result<std::sync::MutexGuard<'_, ()>, String> {
    let guard = state.save_lock.lock().map_err(|e| format!("Lock error: {e}"))?;
    state.save_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    Ok(guard)
}
```

In `open_pdf` and `open_pdf_bytes`, call
`let _switch_guard = begin_document_switch(state.inner())?;` immediately
before the first write to session state (the line
`*state.doc.lock().unwrap() = Some(doc);`) and keep the guard alive until the
function returns. Everything before that line (reading the file, PDFium
metadata, sidecar decoding, journal replay into a local `doc`) stays outside
the lock. There must be no `.await` between acquiring the guard and the end
of the function (there is none today).

**Verify**: `cargo test -p inkwell-app` → exit 0; clippy clean.

### Step 2: Backend — regression test

In the `save_pipeline_tests` module of `commands/save.rs`:

- `a_save_queued_for_the_previous_document_writes_nothing_after_a_switch`:
  build `session(dir)`; take a generation as `save_pdf` does
  (`state.save_generation.fetch_add(1, AcqRel) + 1`); call
  `drop(begin_document_switch(&state).unwrap())`; point the session at a
  second temp file (`*state.pdf_path.lock().unwrap() = Some(other.clone())`
  with different bytes on disk); call
  `save_blocking(&state, generation, None, (None, None, None, None, None), None)`;
  assert it returns `Ok` and that **both** files are byte-identical to what
  they were before the call.

**Verify**: `cargo test -p inkwell-app` → exit 0, 1 more test than Step 0.

### Step 3: Frontend — a document generation counter

1. `core/state.js`: add `docGeneration: 0,` to `state`.
2. `core/document.js`, first statement of `setDocument`:
   `state.docGeneration += 1;`

**Verify**: JS syntax command exits 0; `node tools/lint_boundaries.js` exits 0.

### Step 4: Frontend — a finished save checks it still belongs to the open document

In `app/commands-registry.js`, in the `file.save` command: capture
`const docGenerationAtSnapshot = state.docGeneration;` next to
`editSeqAtSnapshot`. After the `await ipc.savePdf(...)`, before touching any
state:

```js
if (state.docGeneration !== docGenerationAtSnapshot) {
  // Another document was opened while this save ran: its result (path,
  // dirty flag, toasts) says nothing about the document now on screen.
  return false;
}
```

Apply the same early return in the `catch` block before the error toast. Keep
the `finally` block as it is.

**Verify**: JS syntax command exits 0.

### Step 5: Frontend — tiles and text ignore results from a cleared generation

1. `render/tiles.js`:
   - add a module-level `let _cacheGeneration = 0;` and increment it at the
     start of `clearTileCache()`;
   - in `fetchTile`, capture `const generation = _cacheGeneration;` before
     creating `task`. Inside the task, after the bitmap has been built and
     immediately before `tileCache.set(key, bitmap)`:

     ```js
     if (generation !== _cacheGeneration) {
       if (bitmap && typeof bitmap.close === 'function') bitmap.close();
       return null;
     }
     ```

   - change the `finally` to
     `if (tilesPending.get(key) === task) tilesPending.delete(key);`
   - confirm that opening a document reaches `clearTileCache()` (search for
     its callers; the audit behind this plan found calls in
     `render/compositor.js`). If `setDocument` → redraw does **not** clear the
     tile cache, add a `clearTileCache()` call where the compositor reacts to
     a new document, not in `core/`.

2. `workspace/text-selection.js`, in the loader shown in "Current state":
   capture `const generation = state.docGeneration;` before the `await`, and
   after it return `null` without writing when
   `generation !== state.docGeneration`. In the `finally`, only delete
   `state.pageTextLoading[sheet]` when the generation is unchanged.

**Verify**: JS syntax command exits 0; smoke suite exits 0.

### Step 6: Frontend — an open that fails says so

In `app/document-loading.js`, `openFileTrigger`: when `invoke` exists, never
fall through to the HTML file input.

```js
} catch (e) {
  const msg = friendlyError(e);
  if (msg && e !== 'No file selected') {
    toast.showToast('Could not open the PDF: ' + msg, 'error');
  }
} finally {
  hideOpenProgress();
}
return;
```

Keep `$('pdfFileInput') && $('pdfFileInput').click();` only for the
`!invoke` case (the browser/test harness path).

**Verify**: smoke suite and focused suites exit 0 (they run without Tauri and
must still reach the file-input path).

### Step 7: Smoke checks

Add to `inkwell-app/test_app_smoke.py`, following the nearest existing checks
that drive `window.state` and the command registry (search the file for
`file.save` and for `currentDocPath`):

- **late save result is ignored**: stub the save IPC so it resolves on demand
  (the existing checks that exercise `file.save` show how the IPC is stubbed);
  start `file.save`, call the document-open path with a different title/path
  (`handlePdfLoadResult` or the helper the suite already uses), then resolve
  the stubbed save with the old path. Assert `state.currentDocPath` is the new
  document's path and no "saved" toast for the old one appeared.
- **late tile is not cached**: only if the suite already has a way to stub
  `render_tile`; otherwise skip and say so in the report.

**Verify**: `cd inkwell-app && python3 test_app_smoke.py` → exit 0 with at
least 1 more check than Step 0. Update the smoke count in `AGENTS.md`.

## Test plan

- Backend: 1 test (Step 2), modelled on `a_superseded_save_writes_nothing` in
  `inkwell-app/src-tauri/src/commands/save.rs`.
- Frontend: 1–2 smoke checks (Step 7).

## Done criteria

- [ ] `cargo test -p inkwell-app` exits 0 including the new test
- [ ] `cargo clippy -p inkwell-app --all-targets -- -D warnings` reports zero warnings
- [ ] `grep -c "begin_document_switch(" inkwell-app/src-tauri/src/commands/open.rs` prints `2`
- [ ] `grep -n "docGeneration" inkwell-app/src/js/app/commands-registry.js inkwell-app/src/js/workspace/text-selection.js inkwell-app/src/js/core/document.js` shows matches in all three files
- [ ] `grep -n "falling back to input" inkwell-app/src/js/app/document-loading.js` → no matches
- [ ] Smoke suite and the five focused suites exit 0
- [ ] `node tools/lint_boundaries.js` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

- `open_pdf` or `open_pdf_bytes` contains an `.await` after the point where
  the guard must be taken (a `std::sync::MutexGuard` must not be held across
  an await).
- A smoke check relies on the old fall-through from a failed `openPdfDialog`
  to the file input **with** a Tauri `invoke` present.
- The latency gate (`cd inkwell-app && python3 test_latency.py`) regresses
  after Step 5.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- A save that was queued for the previous document and superseded by an open
  returns success without writing. That is safe because the previous
  document's unsaved edits are still in its crash journal and are replayed
  when it is next opened; anyone changing journal lifetime on open
  (`WalOp::Close` in `open_pdf`) must keep that true.
- Any new asynchronous frontend operation that writes into `state` after an
  `await` should capture `state.docGeneration` first. Reviewers: look for
  `await ipc.` followed by `state.… =`.
- If real multi-document tabs are built (plan 106, item B1), per-document
  state replaces this counter; do not layer tabs on top of it.
