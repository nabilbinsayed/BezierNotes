# Plan 101: The crash journal stays replayable, and the user is told when it is not working

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 0a8d6d0..HEAD -- inkwell/crates/inkwell-core/src/wal.rs inkwell-app/src-tauri/src inkwell-app/src/js/main.js inkwell-app/src/js/core/ipc.js inkwell-app/src/js/app/document-loading.js`
> Plans 099 and 100 edit some of these files and are expected to have landed
> first; their changes are not drift. Anything else that contradicts the
> "Current state" excerpts is a STOP condition.

## Status

- **Priority**: P0
- **Effort**: M
- **Risk**: LOW–MED
- **Depends on**: `plans/100-crash-consistent-page-operations.md` (it adds the `recovery_warning` field and the replay error handling this plan surfaces)
- **Category**: bug (durability)
- **Planned at**: commit `0a8d6d0`, 2026-11-16

## Why this matters

The write-ahead log (WAL, "journal") is the product's promise that a crash
loses nothing. Two defects break that promise without any sign to the user:

1. **A torn record poisons everything after it.** A crash in the middle of an
   append leaves a half-written record at the end of the journal. On the next
   launch the journal is opened for appending *after* those garbage bytes.
   Replay stops at the first bad record, so every stroke journalled in the new
   session is unreachable. A second crash before a successful save loses that
   whole session, even though each of its strokes was fsynced.
2. **Journal failures are logged to stderr and nowhere else.** If the journal
   cannot be opened or written (disk full, read-only state directory, a
   sharing violation on Windows), the app keeps accepting ink with no crash
   protection. The frontend also drops several journalling errors on the
   floor. The project's own rule (AGENTS.md #5) is "No … Swallowed Errors".

After this plan the journal repairs its own tail on open, a failed append
cannot strand later records, and any journal problem raises one visible
warning and triggers an immediate save.

## Current state

### Core: `inkwell/crates/inkwell-core/src/wal.rs`

- Record layout (`wal.rs:10-17`): `u8 kind`, `u32 LE payload length`, payload,
  `u32 LE FNV-1a checksum of payload`.
- `record_spans(buf) -> Vec<(usize, usize)>` (`wal.rs:130-149`) returns the
  byte spans of the intact records and stops at the first torn/corrupt one.
- `Wal::open` (`wal.rs:166-175`) counts intact records and opens for append,
  **without removing a torn tail**:

  ```rust
  pub fn open(path: impl AsRef<Path>) -> std::io::Result<Self> {
      let path = path.as_ref().to_path_buf();
      let existing = match std::fs::read(&path) {
          Ok(buf) => record_spans(&buf).len(),
          Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
          Err(e) => return Err(e),
      };
      let file = OpenOptions::new().create(true).read(true).append(true).open(&path)?;
      Ok(Self { path, file, records: existing as u64, seqs: vec![0; existing] })
  }
  ```

- `Wal::replay` (`wal.rs:266-353`) stops at the first record that is torn or
  fails its checksum (`break; // torn tail`).
- `append_seq` (`wal.rs:192-262`) ends with
  `self.file.write_all(&rec)?; self.file.sync_data()?;`. If `write_all` fails
  part-way (disk full), the partial record stays in the file and later appends
  land after it. JSON-encoded entries use
  `serde_json::to_vec(entry).unwrap_or_default()` (`wal.rs:246`): a
  serialisation failure silently writes an empty record.
- `truncate_through` (`wal.rs:376-406`) refuses to trim when the number of
  intact records on disk differs from what this handle wrote
  (`if spans.len() != self.seqs.len() { return Ok(spans.len()); }`), which is
  permanently true once a torn record is in the middle of the file.
- Existing WAL tests live in `inkwell/crates/inkwell-core/tests/integration.rs`
  (search for `fn wal_`), built on `tempfile::tempdir()` and a `synth(id, …)`
  stroke helper.

### App backend: `inkwell-app/src-tauri/src/`

- `commands/mod.rs:65-123` — `init_wal_worker(wal: Wal) -> Sender<WalOp>`
  spawns the thread that owns the journal. Failures only reach stderr:

  ```rust
  WalOp::Append(entry, seq) => {
      if let Err(e) = wal.append_seq(&entry, seq) {
          eprintln!("[inkwell] Background WAL append error: {e}");
      }
  }
  ```

- Opening the journal can fail and the session continues without one
  (`commands/open.rs:365-371`, the same at `:539-545`, and
  `commands/save.rs:215-223` for Save As):

  ```rust
  match Wal::open(&wp) {
      Ok(wal) => { let tx = init_wal_worker(wal); *state.wal.lock().unwrap() = Some(tx); }
      Err(e) => { eprintln!("[inkwell] WAL init failed ({wp:?}): {e}"); }
  }
  ```

- Every mutation command journals with this pattern, ignoring both "no
  journal" and "worker gone" (example `commands/ink.rs:64-66`):

  ```rust
  if let Some(tx) = state.wal.lock().unwrap().as_ref() {
      let _ = tx.send(WalOp::Append(WalEntry::Added { sheet, stroke }, seq));
  }
  ```

  The same pattern is in `ink.rs`, `pages.rs` and `forms.rs`
  (`grep -rn "WalOp::Append" inkwell-app/src-tauri/src` lists every site).
- "Don't Save" on quit renames the live journal to
  `<name>.shelved.bin` (`commands/mod.rs:109-120`, `shelved_wal_path` at
  `:141-143`). `std::fs::rename` replaces an existing shelved file, so
  declining the restore once and choosing "Don't Save" again destroys the
  first set of set-aside changes.
- `state.rs:127-129` — `journal_seq_hi: AtomicU64`, raised with `fetch_max`
  (`commands/mod.rs:128-137`) and never reset. The frontend's counter
  (`inkwell-app/src/js/core/ipc.js:48`, `let journalSeq = 0;`) restarts at 0
  when the webview reloads, after which the backend considers the document
  dirty forever (`save.rs:228-229`).
- `main.rs:53` installs the panic hook; the `setup` closure (`main.rs:~58-95`)
  has `app.handle()` available.

### Frontend: `inkwell-app/src/js/`

- `core/state.js:49-55` — the existing, rate-limited durability warning:

  ```js
  export function warnDurability(message) {
    const now = Date.now();
    if (now - _lastToastAt < 4000) return; // dedupe storms
    _lastToastAt = now;
    emit('toast', { message, type: 'error' });
  }
  ```

- `core/ipc.js:305-338` — `journalImageMutation` returns its promise and calls
  `warnDurability` on failure. `core/ipc.js:342+` — `journalTextMutation`
  calls `invokeTauri(...)` **without returning it** on the upsert branch, so
  callers cannot observe a failure.
- `main.js:181-399` — the `documentChanged` listener journals undo/redo and
  lasso operations. Many calls have no rejection handler at all
  (`main.js:281, 291, 301, 316`), two swallow it (`main.js:346, 369`:
  `.catch(e => {})`), and the rest only `console.warn` (`main.js:209-268`).
- `main.js:402-422` — where Tauri events are subscribed
  (`window.__TAURI__.event.listen('pdf-repaired', …)`); use the same pattern.
- `app/document-loading.js:80-95` — where open-time toasts are shown.

Conventions: user-facing messages are full sentences; toasts go through
`toast.showToast(message, type, { actions, duration })` or
`emit('toast', …)`; `core/` must not import from other layers
(`node tools/lint_boundaries.js`).

## Commands you will need

Use `python3` instead of `py -3` on Linux.

| Purpose | Command (from repo root unless noted) | Expected on success |
|---|---|---|
| Core + PDF tests | `cd inkwell && cargo test --workspace -- --test-threads=1` | exit 0 |
| App crate tests | `cargo test -p inkwell-app` | exit 0 |
| App clippy | `cargo clippy -p inkwell-app --all-targets -- -D warnings` | zero warnings |
| Core clippy | `cd inkwell && cargo clippy --all-targets` | zero warnings |
| Crash torture | `scripts/torture_save.sh 50` | `0 failures` |
| Desktop smoke | `cd inkwell-app && python3 test_app_smoke.py` | exit 0 |
| Module boundaries | `node tools/lint_boundaries.js` | zero violations |
| JS syntax | `node --check inkwell-app/src/js/main.js && node --check inkwell-app/src/js/core/ipc.js` | exit 0 |

## Scope

**In scope**:

- `inkwell/crates/inkwell-core/src/wal.rs`
- `inkwell/crates/inkwell-core/tests/integration.rs` (new tests)
- `inkwell-app/src-tauri/src/state.rs`
- `inkwell-app/src-tauri/src/main.rs` (attach the app handle to the alarm)
- `inkwell-app/src-tauri/src/commands/mod.rs`
- `inkwell-app/src-tauri/src/commands/open.rs`
- `inkwell-app/src-tauri/src/commands/save.rs`
- `inkwell-app/src-tauri/src/commands/ink.rs`
- `inkwell-app/src-tauri/src/commands/pages.rs`
- `inkwell-app/src-tauri/src/commands/forms.rs`
- `inkwell-app/src/js/core/ipc.js`
- `inkwell-app/src/js/main.js`
- `inkwell-app/src/js/app/document-loading.js`

**Out of scope**:

- The `sync_data()` call in `append_seq`. `inkwell/AGENTS.md` rule 7: it is
  load-bearing; do not remove, batch or defer it.
- Making stroke commits wait for the fsync. Journalling stays asynchronous
  (a deliberate latency decision, Plan 016); this plan only makes failures
  visible.
- The structure of the `documentChanged` listener in `main.js` (a 200-line
  if-chain). Do not reorganise it; only fix the rejection handling.
- The journal's location (`wal_path_for`).

## Git workflow

- Branch: `advisor/101-journal-integrity-and-visible-failures`
- Commit per step, e.g. `fix(core): drop a torn journal tail on open so later records replay (Plan 101)`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 0: Baseline

Run the core and app test commands and record pass counts.

### Step 1: Core — remove a torn tail when the journal is opened

In `Wal::open`, when the file exists:

1. compute `let good_end = record_spans(&buf).last().map_or(0, |s| s.1);`
2. if `good_end < buf.len()`, shorten the file to `good_end` **using a
   separate, non-append handle** and sync it before opening the append handle:

   ```rust
   let f = OpenOptions::new().write(true).open(&path)?;
   f.set_len(good_end as u64)?;
   f.sync_all()?;
   ```

   (An append-only handle cannot be truncated on Windows; a plain write handle
   can on every platform.)

Add a field `good_len: u64` to `Wal`, set to `good_end` on open, to `0` in
`truncate`, to the rewritten length in `truncate_through`, and advanced by
`rec.len()` after each successful append.

**Verify**: `cd inkwell && cargo test -p inkwell-core --test integration wal_ -- --test-threads=1`
→ all existing `wal_` tests pass.

### Step 2: Core — a failed append must not strand later records

In `append_seq`:

1. Replace `serde_json::to_vec(entry).unwrap_or_default()` with

   ```rust
   serde_json::to_vec(entry)
       .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?
   ```

2. Wrap the write + sync so that on any error the file is cut back to
   `self.good_len` before the error is returned:

   ```rust
   if let Err(e) = self.file.write_all(&rec).and_then(|_| self.file.sync_data()) {
       // Best effort: never leave half a record in front of later appends.
       if let Ok(f) = OpenOptions::new().write(true).open(&self.path) {
           let _ = f.set_len(self.good_len);
           let _ = f.sync_all();
       }
       return Err(e);
   }
   self.good_len += rec.len() as u64;
   ```

   Keep `self.records += 1; self.seqs.push(seq);` after it, unchanged. The two
   `let _ =` here are deliberate (the original error is the one to report) —
   keep the comment.

**Verify**: `cd inkwell && cargo clippy --all-targets` → zero warnings;
`cd inkwell && cargo test --workspace -- --test-threads=1` → exit 0.

### Step 3: Core — regression tests

Add to `inkwell/crates/inkwell-core/tests/integration.rs`, next to the other
`wal_` tests and using the same helpers:

- `a_torn_journal_tail_does_not_hide_records_appended_after_a_restart`:
  write 3 records; chop 7 bytes off the file; `Wal::open` it again; append 2
  more; `Wal::replay` must return 4 records (2 intact old + 2 new) and the
  last two must be the new strokes.
- `opening_a_journal_with_a_torn_tail_shortens_the_file_to_the_last_good_record`:
  after the same chop and a `Wal::open` (dropped immediately), the file length
  equals the length of the first two records.
- `trimming_still_works_after_a_torn_tail_was_repaired`: after the chop and
  reopen, `append_seq` two records with seqs 5 and 6, call
  `truncate_through(5)`; replay returns exactly 1 record. (Records present at
  open have seq 0 and are covered by any save.)
- `an_intact_journal_is_not_modified_by_open`: file bytes before and after
  `Wal::open` + drop are identical.

**Verify**: `cd inkwell && cargo test -p inkwell-core --test integration -- --test-threads=1`
→ all pass, 4 new tests.

### Step 4: Backend — one alarm for every journal problem

1. `state.rs`: add

   ```rust
   /// Raised when the crash journal cannot be opened or written. The first
   /// raise after a `clear` is sent to the frontend as a `journal-problem`
   /// event; every raise is logged.
   #[derive(Default)]
   pub struct JournalAlarm {
       raised: std::sync::atomic::AtomicBool,
       app: Mutex<Option<tauri::AppHandle>>,
   }

   impl JournalAlarm {
       pub fn attach(&self, app: tauri::AppHandle) { /* store it */ }
       pub fn raise(&self, why: &str) { /* eprintln; if it was not raised, emit "journal-problem" with `why` */ }
       pub fn clear(&self) { /* raised = false */ }
       pub fn is_raised(&self) -> bool { /* … */ }
   }
   ```

   Use `tauri::Emitter` (`app.emit("journal-problem", why.to_string())`), as
   `save.rs:85-86` does for `pdf-repaired`. Add
   `pub journal_alarm: Arc<JournalAlarm>` to `AppState` and initialise it in
   `Default`.

2. `main.rs`, inside `setup`, next to `updates::init(app.handle());`:
   `app.state::<AppState>().journal_alarm.attach(app.handle().clone());`

3. `commands/mod.rs`:
   - change the worker to `fn init_wal_worker(wal: Wal, alarm: Arc<crate::state::JournalAlarm>)`
     and replace each `eprintln!` for an append, truncate, trim or shelve
     failure with `alarm.raise(&format!("…: {e}"))` (keep the wording).
   - add the single journalling helper every command will use:

     ```rust
     /// Queue one journal record. Raises the journal alarm when there is no
     /// journal or its worker has gone away, instead of dropping the record
     /// silently.
     fn journal(state: &AppState, entry: WalEntry, seq: u64) {
         let guard = match state.wal.lock() {
             Ok(g) => g,
             Err(e) => { state.journal_alarm.raise(&format!("journal lock poisoned: {e}")); return; }
         };
         match guard.as_ref() {
             Some(tx) => {
                 if tx.send(WalOp::Append(entry, seq)).is_err() {
                     state.journal_alarm.raise("the journal writer has stopped");
                 }
             }
             None => state.journal_alarm.raise("no crash journal is open for this document"),
         }
     }
     ```

4. Replace **every** `if let Some(tx) = state.wal.lock()…{ let _ = tx.send(WalOp::Append(…)); }`
   in `ink.rs`, `pages.rs` and `forms.rs` with calls to `journal(state.inner(), entry, seq)`
   (or `journal(state, …)` where `state` is already `&AppState`). Where one
   `if let Some(tx)` block sends several records (`duplicate_page`,
   `journal_image_mutation`, `journal_text_mutation`), call `journal` once per
   record. Do not change what is journalled or in which order.

5. The three `Wal::open` sites (`open.rs` ×2, `save.rs` Save As): on `Ok`,
   pass `state.journal_alarm.clone()` to `init_wal_worker` and call
   `state.journal_alarm.clear()`; on `Err(e)`, call
   `state.journal_alarm.raise(&format!("The crash journal could not be opened ({wp:?}): {e}"))`
   instead of `eprintln!`. Update the test call site at `save.rs:306` to pass
   `state.journal_alarm.clone()`.

**Verify**: `cargo test -p inkwell-app` → exit 0;
`grep -rn "let _ = tx.send(WalOp::Append" inkwell-app/src-tauri/src` → no
matches; `grep -rn "WAL init failed" inkwell-app/src-tauri/src` → no matches.

### Step 5: Backend — keep earlier set-aside changes, and seed the sequence counter

1. Shelving (`commands/mod.rs`, the `if let Some(ack) = shelve_ack` block): if
   the shelved file already exists, do not rename over it. Instead open it
   with `Wal::open(&shelved)`, append every entry from `Wal::replay(&path)`
   (the live journal) with `append`, then remove the live journal file. Report
   failures through `alarm.raise`. If the shelved file does not exist, keep
   the rename.

2. Sequence counter: add `#[serde(default)] pub journal_seq_base: u64` to
   `OpenPdfResult` and set it in both open commands to
   `state.journal_seq_hi.load(std::sync::atomic::Ordering::Acquire)`.

**Verify**: `cargo test -p inkwell-app` → exit 0.

### Step 6: Backend — tests

Add to the test module at the bottom of `commands/save.rs` (it already builds
an `AppState` with a temp journal):

- `journalling_with_no_journal_open_raises_the_alarm`: `AppState::default()`
  with `state.wal` left `None`; call `journal(&state, WalEntry::Removed(1), 1)`;
  assert `state.journal_alarm.is_raised()`.
- `journalling_after_the_writer_stopped_raises_the_alarm`: put the sender of a
  fresh `std::sync::mpsc::channel::<WalOp>()` in `state.wal` and drop the
  receiver; call `journal`; assert raised.
- `a_healthy_journal_does_not_raise_the_alarm`: use `session(dir)`; call
  `journal`; assert not raised.
- `declining_a_restore_does_not_destroy_earlier_set_aside_changes`: create a
  shelved journal with 1 record at `shelved_wal_path(&journal)`; start a
  worker on a live journal with 1 record; send `WalOp::Shelve(Some(ack))` and
  wait for the ack; `Wal::replay(&shelved)` returns 2 records and the live
  journal file no longer exists.

**Verify**: `cargo test -p inkwell-app` → exit 0 with 4 more tests than Step 0.

### Step 7: Frontend — surface problems and stop swallowing rejections

1. `core/ipc.js`:
   - make `journalTextMutation` **return** the `invokeTauri(...)` promise on
     every branch, each with the same `.catch` that `journalImageMutation`
     uses (console.warn + `warnDurability('Change journal unavailable — unsaved work at risk')`
     + `return false`); return `Promise.resolve(false)` when there is nothing
     to journal.
   - export `export function seedJournalSeq(base) { if (Number.isFinite(base) && base > journalSeq) journalSeq = base; }`.

2. `main.js`:
   - add near the top of the module:

     ```js
     // Journalling is fire-and-forget for latency, never fire-and-ignore.
     function journaled(promise, what) {
       if (promise && typeof promise.catch === 'function') {
         promise.catch(err => {
           console.warn(`[inkwell/main] ${what} journal error:`, err);
           warnDurability('Change journal unavailable — unsaved work at risk');
         });
       }
     }
     ```

     (import `warnDurability` from `./core/state.js` alongside the existing
     imports from that module).
   - inside the `documentChanged` listener (`main.js:181-399`), wrap every
     `ipc.commitStroke(…)`, `ipc.deleteStroke(…)`, `ipc.journalImageMutation(…)`
     and `ipc.journalTextMutation(…)` call in `journaled(…, '<transaction type>')`
     and delete the per-call `.catch(...)` handlers on those calls, including
     the two `.catch(e => {})`. Leave the page-structure calls
     (`ipc.deletePage`, `ipc.insertBlankPage`, `ipc.reorderPages`,
     `ipc.rotatePage`) and their existing `.catch` handlers as they are.
   - next to the `pdf-repaired` listener, add:

     ```js
     window.__TAURI__.event.listen('journal-problem', (event) => {
       console.warn('[inkwell/main] journal problem:', event?.payload);
       toast.showToast('Crash protection is not working right now. Saving your document…', 'error');
       // The PDF itself is the only durable copy left: write it now.
       if (state.currentDocPath) commandsModule.commands.execute('file.save', { silent: true, reason: 'journal-problem' });
     });
     ```

3. `app/document-loading.js`, in `handlePdfLoadResult`:
   - call `ipc.seedJournalSeq(res.journal_seq_base || 0);` near the top (after
     the `if (!res)` guard);
   - after the "Restored N items from crash recovery log" toast, add:

     ```js
     if (res.recovery_warning) {
       toast.showToast('Crash recovery was incomplete: ' + res.recovery_warning, 'error');
     }
     ```

**Verify**: the "JS syntax" and "Module boundaries" commands exit 0;
`grep -n "catch(e => {})" inkwell-app/src/js/main.js` → no matches;
`cd inkwell-app && python3 test_app_smoke.py` → exit 0.

### Step 8: Full verification and counts

Run every command in "Commands you will need", including
`scripts/torture_save.sh 50`. Update the test counts in `AGENTS.md`.

## Test plan

- Core: 4 tests (Step 3) modelled on the existing `wal_` tests in
  `inkwell/crates/inkwell-core/tests/integration.rs`.
- App: 4 tests (Step 6) modelled on `save_pipeline_tests` in
  `inkwell-app/src-tauri/src/commands/save.rs`.
- Frontend: no new automated check is required; the smoke suite must stay
  green. If the smoke suite has a helper for dispatching mocked Tauri events,
  add one check that a `journal-problem` event produces an error toast;
  otherwise skip it and say so in your report.

## Done criteria

- [ ] `cd inkwell && cargo test --workspace -- --test-threads=1` exits 0 (4 new tests)
- [ ] `cargo test -p inkwell-app` exits 0 (4 new tests)
- [ ] Both clippy commands report zero warnings
- [ ] `grep -n "unwrap_or_default()" inkwell/crates/inkwell-core/src/wal.rs` → no matches
- [ ] `grep -rn "let _ = tx.send(WalOp::Append" inkwell-app/src-tauri/src` → no matches
- [ ] `grep -n "catch(e => {})" inkwell-app/src/js/main.js` → no matches
- [ ] `grep -n "sync_data" inkwell/crates/inkwell-core/src/wal.rs` still shows the call in `append_seq`
- [ ] `scripts/torture_save.sh 50` reports `0 failures`
- [ ] `cd inkwell-app && python3 test_app_smoke.py` exits 0
- [ ] `node tools/lint_boundaries.js` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

- `OpenPdfResult` has no `recovery_warning` field (plan 100 has not landed).
- `set_len` on the separate write handle fails on your platform for a file
  that is also open for append in the same process (report the OS and error).
- Replacing the `tx.send` sites would change the order or content of journal
  records in any command.
- The latency gate (`cd inkwell-app && python3 test_latency.py`) regresses
  after Step 7 — the wrapper must add no awaited work to the ink path.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- A journal append failure is reported by the *next* visible event, not by the
  command that queued the record: the worker is asynchronous by design. If a
  future change needs "this stroke is durable" as a hard guarantee before
  returning, that is a design change (and a latency cost), not a tweak.
- `JournalAlarm` is cleared only when a journal opens successfully. If a
  future feature lets the user keep working after a warning (for example
  "retry journal"), clear it there too.
- New mutation commands must journal through `journal(…)`; reviewers should
  reject a new `tx.send(WalOp::Append(…))`.
- Deferred, on purpose: reorganising the `documentChanged` → journal mapping
  in `main.js` into a table (it is the root cause of the inconsistent error
  handling fixed here). See plan 106, item B3.
