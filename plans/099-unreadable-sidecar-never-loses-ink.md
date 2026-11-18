# Plan 099: An unreadable or newer sidecar never causes silent ink loss

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 0a8d6d0..HEAD -- inkwell/crates/inkwell-core/src/pdf.rs inkwell/crates/inkwell-core/src/doc.rs inkwell-app/src-tauri/src/commands inkwell-app/src-tauri/src/state.rs inkwell-app/src/js/app inkwell-app/src/js/core/state.js inkwell-app/src/js/tools/tool-manager.js`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P0
- **Effort**: M
- **Risk**: MED
- **Depends on**: none
- **Category**: bug (data loss)
- **Planned at**: commit `0a8d6d0`, 2026-11-16

## Why this matters

BezierNotes stores the editable ink in a private "sidecar" stream inside the
PDF. When that sidecar cannot be decoded (written by a newer app version,
truncated by a sync client, damaged), the app today opens the file as if it had
**no ink at all** and shows no warning. The first save then *replaces* the
previous BezierNotes generation with the empty document, so every stroke the
user ever made in that file is deleted, silently, by autosave. The product is
built for multi-device use through Drive/OneDrive/Syncthing and ships an
auto-updater, so "device A is one version ahead of device B" is a normal state,
not an edge case. SPEC §1.5 already promises the opposite behaviour ("refuse to
save if `Inkw_Ver` > known, offer read-only"); this plan delivers it.

After this plan: a file whose sidecar is unreadable or newer opens **locked**:
the ink stays visible, every write path refuses with a clear message, and the
user is told why.

## Current state

How the loss happens, step by step (all confirmed by reading the code):

1. `inkwell-app/src-tauri/src/commands/open.rs:286-299` (and the identical
   block at `:463-475` in `open_pdf_bytes`) folds every failure into an empty
   document:

   ```rust
   let mut doc = match inkwell_core::pdf::read_sidecar(&arc_bytes) {
       Ok(SidecarStatus::Ok(d)) | Ok(SidecarStatus::Stale(d)) => { /* … */ d }
       _ => Document::for_pdf(n_pages),
   };
   ```

   `_` covers `SidecarStatus::Absent` (correct: a plain PDF), but also
   `SidecarStatus::Corrupt(String)` and `Err(_)` (wrong: ink exists and could
   not be read).

2. `open.rs:349` then sets the save base with
   `*state.original_pdf_bytes.lock().unwrap() = Some(rebased_original(arc_bytes));`
   `rebased_original` (`commands/save.rs:8-15`) calls
   `inkwell_core::pdf::writable_base`, which strips the previous BezierNotes
   generation whenever the file is "base + exactly one BezierNotes generation"
   (`inkwell/crates/inkwell-core/src/pdf.rs:1199-1232`). That check uses
   `/Inkw_Base` and `/Inkw_BaseHash` only; it does not care whether the sidecar
   decoded.

3. The next save appends a generation built from the (empty) session document
   onto that stripped base. The old ink is gone from the file.

Other facts you need:

- `inkwell/crates/inkwell-core/src/pdf.rs:1235-1246` — the status enum:

  ```rust
  pub enum SidecarStatus {
      Ok(Document),
      Absent,
      /// Present but unusable. Never a hard failure: warn and fall back.
      Corrupt(String),
      Stale(Document),
  }
  ```

- `pdf.rs:1276-1285` — `read_sidecar` maps any `doc::decode_sidecar` error to
  `Corrupt(e.to_string())`.
- `inkwell/crates/inkwell-core/src/doc.rs:946-948` — the container version gate:

  ```rust
  if buf[4] != SIDECAR_VERSION {
      return Err(SidecarError::UnsupportedVersion(buf[4]));
  }
  ```

  Its message already says "sidecar version {v} is newer than this build; open
  read-only" (`doc.rs:809`), but nothing implements read-only.
- `inkwell/crates/inkwell-core/src/lib.rs:67-68` —
  `pub const FORMAT_VERSION: u32 = 1;` ("Format version written into
  `/Inkw_Ver`"). It is written as a literal at `pdf.rs:1070` (`/Inkw_Ver 1\n\`)
  and **never read back** anywhere.
- `inkwell-app/src-tauri/src/commands/render.rs:83-99` — when rendering a page
  background the app deletes annotations whose creator is `"Inkwell"` so the
  live ink is not drawn twice. In the locked state there is no live ink, so
  these must be left in so the user still sees their notes.
- `inkwell-app/src-tauri/src/commands/mod.rs:302-320` — `OpenPdfResult`, the
  struct returned to the frontend by both open commands.
- `inkwell-app/src/js/app/document-loading.js:21-123` —
  `handlePdfLoadResult(title, pathStr, res, …)` consumes that result and shows
  toasts, e.g. at `:88-95`:

  ```js
  toast.showToast(
    `You chose not to save ${shelved} change${shelved === 1 ? '' : 's'} when you last closed this file.`,
    'info',
    { actions: [{ label: 'Restore them', onClick: () => restoreShelvedChanges(title, pathStr) }] },
  );
  ```

- `inkwell-app/src/js/app/autosave.js:69-82` — `canAutosave()` is the single
  gate for automatic saves.
- `inkwell-app/src/js/tools/tool-manager.js:168` —
  `export function setTool(toolName, { isUserSwitch = true } = {})`.

Conventions to match:

- Rust errors returned to the frontend are plain `String`s written as full
  sentences for the user (see `save.rs:28-32`, the encrypted-PDF message).
- Project rule (AGENTS.md #5): "No Synthetic Delay or Swallowed Errors … Do not
  … return silent dummy fallbacks." The `_ => Document::for_pdf(n_pages)` arm
  is exactly such a fallback.
- Core-crate rule (`inkwell/AGENTS.md`): "Every bug fix gets a regression test
  named after the bug, not after the function."
- Commit style: conventional commits with the plan number, e.g.
  `feat: fill PDF form fields (text, checkbox, radio, choice) (Plan 096)`.

## Commands you will need

Use `python3` instead of `py -3` on Linux.

| Purpose | Command (from repo root unless noted) | Expected on success |
|---|---|---|
| Core + PDF tests | `cd inkwell && cargo test --workspace -- --test-threads=1` | exit 0 (172 tests before this plan) |
| Core clippy | `cd inkwell && cargo clippy --all-targets` | zero warnings |
| App crate tests | `cargo test -p inkwell-app` | exit 0 (28 tests before this plan) |
| App clippy | `cargo clippy -p inkwell-app --all-targets -- -D warnings` | zero warnings |
| Golden snapshots | `cd inkwell && cargo test -p inkwell-core --test golden` | exit 0, no golden file changes |
| Desktop smoke | `cd inkwell-app && python3 test_app_smoke.py` | exit 0, all checks pass (196 before this plan) |
| Module boundaries | `node tools/lint_boundaries.js` | zero violations |

These commands come from the repository's `AGENTS.md`; they were not re-run
while writing this plan. **Step 0 below records your own baseline.** Some app
tests need the PDFium shared library in `bin/` at the repo root
(`bin/libpdfium.so` on Linux, `bin/pdfium.dll` on Windows).

## Scope

**In scope** (the only files you should modify):

- `inkwell/crates/inkwell-core/src/pdf.rs`
- `inkwell/crates/inkwell-core/tests/integration.rs` (add tests)
- `inkwell-app/src-tauri/src/state.rs`
- `inkwell-app/src-tauri/src/commands/mod.rs`
- `inkwell-app/src-tauri/src/commands/open.rs`
- `inkwell-app/src-tauri/src/commands/save.rs`
- `inkwell-app/src-tauri/src/commands/export.rs`
- `inkwell-app/src-tauri/src/commands/pages.rs`
- `inkwell-app/src-tauri/src/commands/merge.rs`
- `inkwell-app/src-tauri/src/commands/render.rs`
- `inkwell-app/src/js/core/state.js`
- `inkwell-app/src/js/app/document-loading.js`
- `inkwell-app/src/js/app/autosave.js`
- `inkwell-app/src/js/tools/tool-manager.js`
- Any other Rust file that fails to compile only because of the new enum
  variant (examples and tests under `inkwell/crates/*/examples`,
  `inkwell/crates/*/tests`): add the missing match arm, nothing else.

**Out of scope** (do NOT touch):

- `inkwell/crates/inkwell-core/src/doc.rs` sidecar encoding/decoding — the
  format itself does not change in this plan. No schema or version bump.
- Reconstructing strokes from `/InkList` when the sidecar is missing (SPEC
  §1.5). That is a separate feature (see plan 106, item F1).
- `writable_base` / `rebase_len` logic.

## Git workflow

- Branch: `advisor/099-unreadable-sidecar-never-loses-ink`
- One commit per step or logical unit, conventional-commit style, e.g.
  `fix(core): report a newer sidecar as TooNew instead of Corrupt (Plan 099)`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 0: Record the baseline

Run the "Core + PDF tests", "App crate tests" and "Desktop smoke" commands and
note the pass counts. If any fail before you change anything, write the
failures down and continue only if they are unrelated to sidecars, open or
save; otherwise STOP.

### Step 1: Core — read `/Inkw_Ver` and report a newer format distinctly

In `inkwell/crates/inkwell-core/src/pdf.rs`:

1. Add a variant to `SidecarStatus`:

   ```rust
   /// Written by a newer BezierNotes than this build understands (the
   /// catalog's `/Inkw_Ver`, or the sidecar container version). The ink is
   /// intact; this build must not write to the file.
   TooNew(u32),
   ```

2. In `read_sidecar`, right after `cat` is obtained and before the
   `/Inkw_Doc` lookup result is used to read the stream, read the version:

   ```rust
   if let Some(v) = po::dict_get(d, cat, "/Inkw_Ver").and_then(|r| po::as_int(d, r)) {
       if v > crate::FORMAT_VERSION as i64 {
           return Ok(SidecarStatus::TooNew(v.min(u32::MAX as i64) as u32));
       }
   }
   ```

3. In the final `match doc::decode_sidecar(&raw)`, add an arm **before** the
   generic `Err(e)` arm:

   ```rust
   Err(doc::SidecarError::UnsupportedVersion(v)) => Ok(SidecarStatus::TooNew(v as u32)),
   ```

4. Replace the literal at `pdf.rs:1070` so the constant is the single source:
   change `/Inkw_Ver 1\n\` to `/Inkw_Ver {}\n\` and pass
   `crate::FORMAT_VERSION` as the corresponding `format!` argument (it must be
   the argument immediately after `ef`; keep the other arguments in order).
   The written bytes must be identical (`/Inkw_Ver 1`).

5. Compile the workspace and add a `SidecarStatus::TooNew(_)` arm wherever the
   compiler reports a non-exhaustive match. In `merge.rs` treat it like
   `Corrupt` (refuse to merge that copy, with a message naming the newer
   version). In tests and examples, treat it like `Corrupt`.

**Verify**: `cd inkwell && cargo test --workspace -- --test-threads=1` → exit 0,
same pass count as Step 0. `cd inkwell && cargo test -p inkwell-core --test golden`
→ exit 0 with no golden diffs (`git status` shows no changes under
`inkwell/crates/inkwell-core/tests/golden/`).

### Step 2: Core — regression tests

In `inkwell/crates/inkwell-core/tests/integration.rs`, add two tests. Model
them on the existing tests in that file that call `PdfFile::open(…)`,
`write_document(…)`, `finish()` and then `read_sidecar(…)` (search the file for
`read_sidecar`).

- `a_file_from_a_newer_format_version_is_reported_too_new_not_empty`: build an
  annotated PDF from the fixture the neighbouring tests use, then replace the
  byte string `/Inkw_Ver 1\n` with `/Inkw_Ver 9\n` (same length, so no offsets
  move; assert the pattern occurs exactly once before replacing). Assert
  `read_sidecar(&patched)` is `Ok(SidecarStatus::TooNew(9))`.
- `the_previous_generation_is_still_rebased_away_when_the_sidecar_is_too_new`:
  with the same patched bytes, assert
  `inkwell_core::pdf::writable_base(&patched).len() < patched.len()`. This test
  documents *why* the app-side lock in Step 3 is required: the core will
  happily strip a generation it could not read.

**Verify**: `cd inkwell && cargo test -p inkwell-core --test integration -- --test-threads=1`
→ all pass including the 2 new tests.

### Step 3: App — a session-level lock that every write path honours

1. `inkwell-app/src-tauri/src/state.rs`: add to `AppState`

   ```rust
   /// Set when the open file carries BezierNotes ink this build could not
   /// read (newer format, or a damaged sidecar). While set, nothing may be
   /// written to the document: a save would replace ink we never loaded.
   /// The string is the user-facing reason.
   pub ink_locked: Mutex<Option<String>>,
   ```

   and initialise it to `Mutex::new(None)` in `Default`.

2. `inkwell-app/src-tauri/src/commands/mod.rs`: add

   ```rust
   /// Refuse a write while the session is locked (see `AppState::ink_locked`).
   fn refuse_if_ink_locked(state: &AppState) -> Result<(), String> {
       match state.ink_locked.lock().map_err(|e| format!("Lock error: {e}"))?.as_ref() {
           Some(reason) => Err(reason.clone()),
           None => Ok(()),
       }
   }
   ```

   Also add two fields to `OpenPdfResult`:

   ```rust
   /// "ok" | "absent" | "stale" | "unreadable" | "newer" (Plan 099).
   #[serde(default)]
   pub sidecar_state: String,
   /// The user-facing reason when the session is locked.
   #[serde(default)]
   pub sidecar_detail: Option<String>,
   ```

3. `inkwell-app/src-tauri/src/commands/open.rs`: replace the two duplicated
   `match inkwell_core::pdf::read_sidecar(&arc_bytes) { … }` blocks with one
   private function used by both `open_pdf` and `open_pdf_bytes`:

   ```rust
   /// The session document for freshly read bytes, plus how the sidecar read
   /// went. `locked` carries the user-facing reason when the ink could not be
   /// loaded and the file must therefore not be written.
   pub(super) struct LoadedDoc {
       pub doc: Document,
       pub sidecar_state: &'static str,
       pub locked: Option<String>,
   }

   pub(super) fn load_session_document(bytes: &[u8], n_pages: usize) -> LoadedDoc { … }
   ```

   Behaviour per status:

   | `read_sidecar` result | `doc` | `sidecar_state` | `locked` |
   |---|---|---|---|
   | `Ok(Ok(d))` | `d`, padded exactly as today | `"ok"` | `None` |
   | `Ok(Stale(d))` | `d`, padded exactly as today | `"stale"` | `None` |
   | `Ok(Absent)` | `Document::for_pdf(n_pages)` | `"absent"` | `None` |
   | `Ok(TooNew(v))` | `Document::for_pdf(n_pages)` | `"newer"` | `Some("This file was saved by a newer BezierNotes (format {v}). It is open read-only so that none of its ink is lost. Update BezierNotes to edit it.")` |
   | `Ok(Corrupt(e))` or `Err(e)` | `Document::for_pdf(n_pages)` | `"unreadable"` | `Some("The BezierNotes ink data in this file could not be read ({e}). It is open read-only so that nothing is overwritten. Your ink is still in the file.")` |

   Keep the existing sheet-padding loop (the `while pdf_sheets < n_pages`
   block) inside the function for the `Ok`/`Stale` rows, unchanged.

   In both open commands, after computing the result:
   - `*state.ink_locked.lock().unwrap() = loaded.locked.clone();`
   - when `loaded.locked.is_some()`: **skip** the `replay_wal_journal` call
     (use zero recovered counts and empty lists) and store the **whole file**
     as the save base: `Some(arc_bytes.clone())` instead of
     `Some(rebased_original(arc_bytes))`.
   - fill `sidecar_state` / `sidecar_detail` in the returned `OpenPdfResult`.
   - `create_blank_document` goes through `open_pdf_bytes`; a blank document
     has no sidecar, so it yields `"absent"` with no lock. No extra code.

4. Call `refuse_if_ink_locked(state)?` as the first statement after the lock
   acquisition (or first statement, where there is no lock) in:
   - `save.rs` `save_blocking` — immediately after `let _save_guard = …;`
   - `export.rs` `export_pdf_custom` — before `apply_frontend_payload`
   - `pages.rs` — `add_canvas_page`, `insert_blank_page`, `delete_page`,
     `duplicate_page`, `rotate_page`, `reorder_page` (after their
     `let _save_guard = …;` line)
   - `merge.rs` `apply_merge` — after `let _guard = …;`

5. `inkwell-app/src-tauri/src/commands/render.rs:83-99`: wrap the loop that
   deletes `"Inkwell"`-authored annotations so it only runs when the session is
   **not** locked. Read the flag once before taking the PDFium lock:

   ```rust
   let ink_locked = state.ink_locked.lock().map_err(|e| format!("Lock error: {e}"))?.is_some();
   ```

   and guard the loop with `if !ink_locked { … }`.

**Verify**: `cargo test -p inkwell-app` → exit 0;
`cargo clippy -p inkwell-app --all-targets -- -D warnings` → zero warnings.

### Step 4: App — regression tests

In the `save_pipeline_tests` module at the bottom of
`inkwell-app/src-tauri/src/commands/save.rs` (it already has the `session(dir)`
and `fixture()` helpers), add:

- `a_locked_session_refuses_to_save_and_leaves_the_file_untouched`: build a
  session, set `*state.ink_locked.lock().unwrap() = Some("locked".into())`,
  call `save_blocking` exactly as `save_trims_only_the_journal_its_snapshot_covers`
  does, assert it returns `Err` and that `std::fs::read(&target)` equals the
  bytes from before the call.

In a new `#[cfg(test)] mod sidecar_gate_tests` at the bottom of
`inkwell-app/src-tauri/src/commands/open.rs`:

- `a_newer_format_file_opens_locked_with_an_empty_document`: produce annotated
  bytes the same way `save.rs`'s tests do (`PdfFile::open(fixture)`,
  `write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP)`, `finish()` with one
  stroke in `doc`), patch `/Inkw_Ver 1\n` → `/Inkw_Ver 9\n`, call
  `load_session_document(&patched, 1)` and assert `sidecar_state == "newer"`,
  `locked.is_some()`, and `doc.stroke_count() == 0`.
- `a_plain_pdf_opens_unlocked`: `load_session_document(&fixture(), 1)` →
  `sidecar_state == "absent"`, `locked.is_none()`.
- `a_normal_annotated_file_opens_unlocked_with_its_ink`: unpatched annotated
  bytes → `sidecar_state == "ok"`, `locked.is_none()`, `doc.stroke_count() == 1`.

**Verify**: `cargo test -p inkwell-app` → exit 0 with 4 more tests than Step 0.

### Step 5: Frontend — tell the user and stop offering edits

1. `inkwell-app/src/js/core/state.js`: add `inkLocked: false,` and
   `inkLockedReason: '',` to the `state` object (next to `isDirty`).

2. `inkwell-app/src/js/app/document-loading.js`, in `handlePdfLoadResult`,
   after `documentOps.setDocument({ … })`:

   ```js
   const sidecarState = res.sidecar_state || 'ok';
   state.inkLocked = sidecarState === 'newer' || sidecarState === 'unreadable';
   state.inkLockedReason = state.inkLocked ? (res.sidecar_detail || 'This file is open read-only.') : '';
   if (state.inkLocked) {
     toolManager.setTool('pan', { isUserSwitch: false });
     toast.showToast(state.inkLockedReason, 'error', { duration: 0 });
   } else if (sidecarState === 'stale') {
     toast.showToast('This PDF was changed by another app since BezierNotes last saved it. Your ink was restored from BezierNotes data.', 'info');
   }
   ```

   Import the tool manager the way `commands-registry.js` does
   (`import * as toolManager from '../tools/tool-manager.js';`). Before using
   `{ duration: 0 }`, read `inkwell-app/src/js/ui/toast.js` and use whatever
   value it treats as "do not auto-dismiss"; if it has none, omit `duration`.

3. `inkwell-app/src/js/app/autosave.js`, in `canAutosave`: add
   `!state.inkLocked &&` to the condition list.

4. `inkwell-app/src/js/tools/tool-manager.js`, at the top of `setTool` after
   the `if (!toolName) return;` line and after `tool` is computed: while
   `state.inkLocked`, allow only `pan`, `textSelect` and `laser`; for any other
   tool show `state.inkLockedReason` through the same toast mechanism the file
   already uses (if it has none, `emit('toast', { message, type: 'error' })`
   from `core/state.js`) and `return` without switching.

**Verify**: `node tools/lint_boundaries.js` → zero violations;
`cd inkwell-app && python3 test_app_smoke.py` → exit 0, same count as Step 0.

### Step 6: Smoke check for the locked state

Add one check to `inkwell-app/test_app_smoke.py`, following the structure of
the nearest existing check that calls `handlePdfLoadResult` or mocks an open
result (search the file for `loaded_strokes`). The check feeds an open result
with `sidecar_state: 'newer'` and `sidecar_detail: 'locked for test'` and
asserts: `state.inkLocked === true`, `state.activeTool === 'pan'`, calling
`setTool('pen')` leaves `state.activeTool === 'pan'`, and the autosave gate
(`canAutosave`) returns false.

**Verify**: `cd inkwell-app && python3 test_app_smoke.py` → exit 0, one more
check than Step 0. Update the count in `AGENTS.md` ("all 196 checks pass") and
the Rust test counts ("172", "28") to the new totals.

## Test plan

- Core: 2 new tests in `inkwell/crates/inkwell-core/tests/integration.rs`
  (Step 2).
- App: 1 new test in `save.rs`, 3 in `open.rs` (Step 4).
- Frontend: 1 new smoke check (Step 6).
- Structural patterns: `save_trims_only_the_journal_its_snapshot_covers` in
  `inkwell-app/src-tauri/src/commands/save.rs` for app tests; the
  `read_sidecar` tests in `integration.rs` for core tests.

## Done criteria

ALL must hold:

- [ ] `cd inkwell && cargo test --workspace -- --test-threads=1` exits 0
- [ ] `cargo test -p inkwell-app` exits 0, including the 4 new tests
- [ ] `cd inkwell && cargo clippy --all-targets` and
      `cargo clippy -p inkwell-app --all-targets -- -D warnings` report zero warnings
- [ ] `cd inkwell && cargo test -p inkwell-core --test golden` exits 0 with no
      modified golden files
- [ ] `grep -n "_ => Document::for_pdf" inkwell-app/src-tauri/src/commands/open.rs`
      returns no matches
- [ ] `grep -c "refuse_if_ink_locked(" inkwell-app/src-tauri/src/commands/*.rs`
      shows 1 definition in `mod.rs` and at least 9 call sites
- [ ] `cd inkwell-app && python3 test_app_smoke.py` exits 0
- [ ] `node tools/lint_boundaries.js` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The code at the locations in "Current state" doesn't match the excerpts.
- The golden snapshot test reports a diff after Step 1 (the written bytes must
  not change).
- `/Inkw_Ver 1\n` does not occur exactly once in the annotated test bytes
  (the catalog would then be stored compressed or written differently than
  this plan assumes — the patching approach needs rethinking).
- Making the new variant compile requires changing behaviour (not just adding
  a match arm) in any file outside the in-scope list.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Any future change to the sidecar container (`SIDECAR_VERSION`) or to
  `FORMAT_VERSION` now has a working gate. Bump `FORMAT_VERSION` whenever an
  older build re-saving the file would lose data the newer build wrote.
- Schema 2 (Plan 091) was designed so older readers can ignore the new fields;
  it deliberately does not bump `FORMAT_VERSION`. Do not "fix" that here.
- Reviewer: check that **every** command that writes the document or its base
  bytes calls `refuse_if_ink_locked`. New write commands added later must too.
- Deferred: reconstructing editable strokes from `/InkList` + `/AP` for the
  `"unreadable"` and `"absent"` cases (SPEC §1.5) — plan 106, item F1. Until
  then, locked files are view-only.
