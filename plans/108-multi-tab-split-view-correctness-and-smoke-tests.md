# Plan 108: Fix multi-tab & split-view state isolation, session lifecycle races, and add E2E smoke tests

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03aff68..HEAD -- inkwell-app/src/js/app/document-loading.js inkwell-app/src/js/core/sessions.js inkwell-app/src/js/core/document/pages.js inkwell-app/src/js/input/pointer-router.js inkwell-app/src/js/app/autosave.js inkwell-app/src/js/render/compositor.js inkwell-app/src/js/workspace/forms.js inkwell-app/src/js/ui/merge.js inkwell-app/src/js/ui/external-change.js inkwell-app/src-tauri/src/state.rs inkwell-app/src-tauri/src/commands/open/ inkwell-app/src-tauri/src/commands/render.rs inkwell-app/src-tauri/src/commands/text.rs inkwell-app/src-tauri/src/commands/forms.rs inkwell-app/src-tauri/src/commands/window.rs inkwell-app/src-tauri/src/commands/session.rs inkwell-app/tests/sessions.test.mjs inkwell-app/smoke_tests/`
> If any in-scope file changed since commit `03aff68`, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P0
- **Effort**: M
- **Risk**: MED
- **Depends on**: none
- **Category**: bug, tests
- **Planned at**: commit `03aff68`, 2026-12-01

## Why this matters

Multi-PDF tabs and two-PDF split view (landed in `d88767f`) currently suffer from four correctness bugs across frontend and backend:
1. Opening a second PDF or whiteboard mutates global `state` and clears undo history *before* calling `sessions.registerAndActivateTab`, so `syncActiveTabFromState` snapshots the new document onto the **previous** tab and destroys Tab A's edits and path.
2. Moving the pointer across the split-view divider on hover switches the active tab on every `pointerrawupdate`/`pointermove`, wiping `#dry` bitmaps and firing unawaited `ipc.setActiveSession` calls that can race with stroke WAL writes.
3. Switching tabs leaks cached `pageTextData`, active selections, document banners (`#encryptedPdfBanner`, `#externalChangeBanner`, `#conflictCopyBanner`), post-open timers (`forms`, `merge`, `external-change`, `autosave`), and overlays across panes/tabs.
4. On the Rust side, `AppState::session(Some(doc_id))` silently resurrects closed sessions on late async IPCs, `close_session` races with in-flight saves, and `journal_seq_hi` is not reset when reopening into a session. Finally, `smoke_tests/` has zero E2E checks for tabs, separate-PDF split view, or `unlock_encrypted_pdf`.

## Current state

- `inkwell-app/src/js/app/document-loading.js:580-644` — `handlePdfLoadResult` writes `state.outline`, `state.bookmarks`, `state.currentDocPath`, `state.currentDocTitle`, `state.inkLocked`, and calls `documentOps.setDocument(...)` (`pages.js:17-80`, which calls `history.clearHistory()`) **before** calling `sessions.registerAndActivateTab(...)`:

```js
  state.outline = outline;
  state.bookmarks = bookmarks;
  state.currentDocPath = pathStr;
  state.currentDocTitle = title;
  state.isWelcomeMode = false;
  ...
  documentOps.setDocument({ pageInfos, ... });
  ...
  const vp = getViewport();
  sessions.registerAndActivateTab({
    id: res.session_id || state.activeSessionId || 'primary',
    title, path: pathStr, ...
  }, vp);
```

- `inkwell-app/src/js/core/sessions.js:214-225` — `registerAndActivateTab` immediately snapshots `state` onto `_activeTabId`:

```js
export function registerAndActivateTab(init = {}, viewport = null) {
  if (_activeTabId) {
    syncActiveTabFromState(viewport);
  }
  const tab = createTab(init);
  _activeTabId = tab.id;
```

- `inkwell-app/src/js/core/sessions.js:155-186` — `applyTabToState` restores tab fields without clearing `state.pageTextData`, `state.pageTextSpans`, `state.pageTextLoading`, `state.textSelection`, `state.selectedTextSpans`, `state.selectedTextString`, `state.activeTextEditorObj`, `state.searchQuery`, `state.searchResults`, `state.activeSearchMatch`, `state.isSearching`, `state.navHistory`, `state.navIndex`, or `state.mergeHighlight` (compare `core/document/pages.js:62-75`).
- `inkwell-app/src/js/app/document-loading.js:290-310` — `refreshUiAfterTabActivation(tab)` does not toggle `#encryptedPdfBanner`, `#externalChangeBanner`, `#conflictCopyBanner`, enforce `toolManager.setTool('pan')` when `state.inkLocked`, or refresh open `thumbnails`/`layers` drawers (`drawers.renderThumbnails()`, `drawers.renderLayers()`).
- `inkwell-app/src/js/input/pointer-router.js:88-106,408-424` — `localXY(subEvt, _activeGesturePane)` is called on every `pointerrawupdate`/`pointermove` hover (`_activeGesturePane === null`) and invokes `ensureTabFocusedForPane(pane)`:

```js
  function ensureTabFocusedForPane(pane) {
    const vp = getViewport();
    if (!vp || !vp.splitMode) return;
    const paneTab = sessions.getTabForPane(pane);
    if (paneTab && paneTab.id !== sessions.getActiveTabId()) {
      sessions.activateTab(paneTab.id, vp);
      ipc.setActiveSession(paneTab.id);
      toolbar.syncDocumentChrome();
      toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
    }
  }
```

- `inkwell-app/src/js/render/compositor.js:711-721` & `inkwell-app/src/js/workspace/forms.js:351-363` — text selection, search highlights, merge highlights, selection/hover-link overlays, and AcroForm overlays draw onto every visible pane even when left and right split panes show different PDFs.
- `inkwell-app/src/js/workspace/forms.js:71-101`, `inkwell-app/src/js/ui/merge.js:47-60`, `inkwell-app/src/js/ui/external-change.js:83-96`, `inkwell-app/src/js/app/autosave.js:88-122` — async IPCs and timers omit `state.docGeneration` / `state.activeSessionId` checks after `await`, and `autosave.js` never resets module-level timers on `tabsChanged`.
- `inkwell-app/src-tauri/src/state.rs:308-383` — `AppState::session(doc_id)` unconditionally inserts missing `doc_id` keys via `map.entry(target_id).or_insert_with(...)`, and `close_session` drops/closes the WAL without taking `sess.save_lock` or bumping `sess.save_generation`. `commands/open/dialog.rs:152-215` and `bytes.rs:192-258` reuse sessions without resetting `sess.journal_seq_hi`, and `commands/open/mod.rs:157-181` omits resetting `journal_seq_hi` in `close_document`.
- `inkwell-app/smoke_tests/suite_06_waves_hygiene.py:380-470` still stubs `locked_encrypted` read-only mode instead of testing editable unlock + multi-tab/split-view flows.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Drift check | `git diff --stat 03aff68..HEAD -- ...` (see top) | empty output |
| JS typecheck + lint | `cd inkwell-app && npm run lint:ci` | exit 0, zero errors |
| Module boundaries | `node tools/lint_boundaries.js` | zero violations |
| JS unit tests | `node --test inkwell-app/tests/*.test.mjs` | exit 0, all pass |
| Rust tests & clippy | `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` | exit 0, zero warnings |
| Smoke suite | `cd inkwell-app && python3 test_app_smoke.py` | exit 0, all checks pass |

## Scope

**In scope**:
- `inkwell-app/src/js/app/document-loading.js`
- `inkwell-app/src/js/core/sessions.js`
- `inkwell-app/src/js/core/document/pages.js`
- `inkwell-app/src/js/input/pointer-router.js`
- `inkwell-app/src/js/app/autosave.js`
- `inkwell-app/src/js/render/compositor.js`
- `inkwell-app/src/js/workspace/forms.js`
- `inkwell-app/src/js/ui/merge.js`
- `inkwell-app/src/js/ui/external-change.js`
- `inkwell-app/src-tauri/src/state.rs`
- `inkwell-app/src-tauri/src/commands/open/mod.rs`
- `inkwell-app/src-tauri/src/commands/open/dialog.rs`
- `inkwell-app/src-tauri/src/commands/open/bytes.rs`
- `inkwell-app/src-tauri/src/commands/open/unlock.rs`
- `inkwell-app/src-tauri/src/commands/session.rs`
- `inkwell-app/src-tauri/src/commands/render.rs`
- `inkwell-app/src-tauri/src/commands/text.rs`
- `inkwell-app/src-tauri/src/commands/forms.rs`
- `inkwell-app/src-tauri/src/commands/window.rs`
- `inkwell-app/tests/sessions.test.mjs`
- `inkwell-app/smoke_tests/suite_07_tabs_interop_stylus.py` (create)
- `inkwell-app/smoke_tests/__init__.py`
- `inkwell-app/smoke_tests/suite_06_waves_hygiene.py`

**Out of scope**:
- `inkwell-app/src-tauri/src/commands/save.rs`, `commands/ink.rs`, `stylus_linux.rs` (covered by Plans 107 and 109).
- Persisting tabs/split layout across restarts (`DIRECTION-01`, deferred).

## Git workflow

- Branch: `fix/108-multi-tab-split-isolation`
- Commit style: `fix(tabs,sessions): <summary>`
- Do NOT push.

## Steps

### Step 1: Preserve outgoing tab state before loading a new PDF/whiteboard

1. Update `sessions.registerAndActivateTab(init = {}, viewport = null, { syncPrevious = true } = {})` in `inkwell-app/src/js/core/sessions.js`:
   - Guard `if (syncPrevious && _activeTabId) { syncActiveTabFromState(viewport); }`.
2. Update `handlePdfLoadResult` in `inkwell-app/src/js/app/document-loading.js` (right at entry when `!preserveAnnotations`, before mutating `state.*` or calling `documentOps.setDocument`):
   - Call `saveCurrentDocViewState()` and `if (sessions.getActiveTabId()) sessions.syncActiveTabFromState(getViewport());`.
   - When calling `sessions.registerAndActivateTab({ ... }, vp, { syncPrevious: false })`, pass `{ syncPrevious: false }` so the already-snapshotted outgoing tab is not overwritten by the new `state.*`.

**Verify**: `node --test inkwell-app/tests/*.test.mjs && cd inkwell-app && npm run lint:ci` → exit 0.

### Step 2: Isolate transient state, banners, drawers, split-pane overlays, and async guards across tabs

1. In `inkwell-app/src/js/core/document/pages.js`, extract and export `resetTransientDocumentState()`:
   - Clears `pageTextData`, `pageTextSpans`, `pageTextLoading`, `selectedTextSpans`, `selectedTextString`, `textSelection`, `textSelectAnchor`, `textSelectPending`, `isSelectingText`, `activeTextEditorObj`, `searchQuery`, `searchResults`, `activeSearchMatch`, `isSearching`, `mergeHighlight`.
   - Call `resetTransientDocumentState()` from both `setDocument` (`pages.js`) and `applyTabToState` (`core/sessions.js`), plus `navigation.resetNavHistory()` inside `applyTabToState` (or per-tab snapshot `navHistory`/`navIndex` if stored on the tab object). Also snapshot `externalChangePending` cleanly per tab without keeping stale banner DOM.
2. In `inkwell-app/src/js/app/document-loading.js` (`refreshUiAfterTabActivation(tab)`):
   - Toggle `#encryptedPdfBanner` based on `tab.sidecarState === 'locked_encrypted'`, hide `#externalChangeBanner` / `#conflictCopyBanner` unless active for `tab`, enforce `toolManager.setTool('pan', { isUserSwitch: false })` if `state.inkLocked`, and re-render open `thumbnails`/`layers` drawers (`drawers.renderThumbnails()`, `drawers.renderLayers()` if active).
3. Gate async post-`await` UI/IPC effects in `forms.js:71-101` (`loadForm`), `merge.js:47-60` (`checkForConflictCopies`), `external-change.js:83-96` (`checkForExternalChanges`), and `autosave.js:88-122` (`autosaveTick` + reset `lastInputAt`/`lastFlushAt`/`backoffUntil` on `tabsChanged`) on `const gen = state.docGeneration; const sid = state.activeSessionId;` before applying results or triggering `file.save`.
4. In `compositor.js:711-721` and `forms.js:351-363`, only draw `drawPersistentTextSelectionHighlights`, `drawSearchHighlights`, `drawMergeHighlights`, `drawSelectionOverlay`, `drawHoveredLinkOverlay`, and populate right-pane AcroForm controls for panes whose `sessions.getTabForPane(pane)?.id === sessions.getActiveTabId()`.

**Verify**: `cd inkwell-app && npm run lint:ci && node tools/lint_boundaries.js` → exit 0, zero violations.

### Step 3: Stop split-view hover moves from switching active tabs

1. Edit `inkwell-app/src/js/input/pointer-router.js`:
   - In `localXY(e, lockedPane = null)` (line 100–112), add a `focusPane = false` option (`localXY(e, lockedPane = null, { focusPane = false } = {})`), defaulting to `false` so hover `pointerrawupdate`/`pointermove` events do **not** call `ensureTabFocusedForPane(pane)` or mutate `state.activePane` / `vp.activePane` while `_activeGesturePane === null`.
   - Pass `{ focusPane: true }` on explicit user-activation entry points: `pointerdown` and `wheel` (and ensure any `text-selection` hover cursor hit-test uses hover pane locally without switching the active tab).
   - Inside `ensureTabFocusedForPane(pane)`, refresh document banners/drawers via the same shared activation callback (or `emit`) and await/pass `paneTab.id` consistently so the active session on disk/IPC stays synchronized.

**Verify**: `cd inkwell-app && npm run lint:ci && cd inkwell-app && python3 test_app_smoke.py --only wal_split_features` → exit 0.

### Step 4: Fix backend `AppState` session resurrection, `close_session` save race, and `journal_seq_hi` reset

1. Edit `inkwell-app/src-tauri/src/state.rs`:
   - Add `pub fn existing_session(&self, doc_id: Option<&str>) -> Result<Arc<DocSession>, String>`: when `doc_id` is `Some(id)` (non-empty), return `map.get(id).cloned().ok_or_else(|| format!("Unknown session: {id}"))`; only when `doc_id` is `None`/empty return/create the active foreground session (or `"primary"` fallback). Keep `session()` only for explicit open/test paths or replace internal callers cleanly.
   - Add a `pub fn close_and_begin_switch(&self, id: &str, timeout: std::time::Duration) -> bool` (or perform `sess.save_generation.fetch_add(1, Release)` + acquire `sess.save_lock.lock()` inside `AppState::close_session` *before* clearing WAL/state) so an in-flight background save on a closed tab aborts before touching disk or WAL.
2. Switch async read/status/close callers in `commands/render.rs`, `commands/text.rs`, `commands/forms.rs`, `commands/window.rs` (`set_document_dirty`), `commands/open/mod.rs` (`close_document`), `commands/open/unlock.rs`, and `commands/session.rs` to `state.existing_session(doc_id.as_deref())?` (so late async IPCs on closed tabs fail cleanly instead of inserting zombie sessions). Keep `resolve_target_session` creating `"primary"` / `doc-N` when opening a document.
3. Reset `sess.journal_seq_hi.store(0, std::sync::atomic::Ordering::Release)` inside `commands/open/mod.rs:close_document`, `commands/open/dialog.rs`, and `commands/open/bytes.rs` right before recording `journal_seq_base`.

**Verify**: `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` → exit 0, zero warnings.

### Step 5: Add JS unit tests and `suite_07_tabs_interop_stylus.py` E2E checks

1. Add a unit test in `inkwell-app/tests/sessions.test.mjs` simulating `handlePdfLoadResult` sequence (`syncActiveTabFromState` → `setDocument` → `registerAndActivateTab(..., { syncPrevious: false })`) and confirming Tab A keeps its original `path`, `strokes`, `isDirty`, and undo stack, plus testing that `resetTransientDocumentState` clears stale `pageTextData`.
2. Create `inkwell-app/smoke_tests/suite_07_tabs_interop_stylus.py` (`NAME = "tabs_interop_stylus"`) and register it in `inkwell-app/smoke_tests/__init__.py` (`ALL_SUITES`):
   - Open 2 tabs via `handlePdfLoadResult` / `createNewWhiteboard`, draw/undo on Tab A, switch to Tab B and back, assert Tab A retains its own strokes, path, and undo stack without clobbering.
   - Test two-PDF split view (`setSplitPaneTab('left', ...)` + `setSplitPaneTab('right', ...)`): move mouse on hover across the split divider (`pg.mouse.move(...)`) and assert the active tab does NOT flip and `docGeneration` does NOT increment; click right pane and assert it DOES activate right tab.
   - Update stale encrypted-PDF assertion in `suite_06_waves_hygiene.py:380-470` (or test editable `unlock_encrypted_pdf` round-trip in `suite_07` alongside stylus barrel-button/tilt settings).

**Verify**: `node --test inkwell-app/tests/*.test.mjs && cd inkwell-app && python3 test_app_smoke.py` → exit 0, all tests and smoke checks pass.

## Test plan

- `inkwell-app/tests/sessions.test.mjs`: add multi-tab open non-clobber & transient state reset unit tests (following existing `describe('core/sessions ...')` pattern).
- `inkwell-app/src-tauri/src/state.rs`: add unit tests `existing_session_rejects_unknown_closed_id` and `close_session_aborts_stale_save_generation`.
- `inkwell-app/smoke_tests/suite_07_tabs_interop_stylus.py`: E2E Playwright checks for tabs, separate-PDF split-pane hover vs click activation, `unlock_encrypted_pdf`, and stylus tilt/remapping.
- Full gate: `cd inkwell-app && npm run lint:ci && python3 test_app_smoke.py` and `cargo test -p inkwell-app`.

## Done criteria

- [ ] `cd inkwell-app && npm run lint:ci` exits 0
- [ ] `node tools/lint_boundaries.js` exits 0
- [ ] `node --test inkwell-app/tests/*.test.mjs` exits 0 (including new multi-tab test)
- [ ] `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` exits 0
- [ ] `cd inkwell-app && python3 test_app_smoke.py` exits 0 with `suite_07_tabs_interop_stylus` included
- [ ] Only in-scope files modified (`git status --short`)
- [ ] `plans/README.md` status row for Plan 108 updated to `DONE`

## STOP conditions

- If any test in `smoke_tests/` relies on hover-over-pane implicitly switching `activePane` or `activeTabId`, stop and check whether split-view tests expect pointerdown vs hover behavior before forcing click-only pane focus.
- If `state.rs` `save_lock` lock acquisition inside `close_session` risks deadlocking with a Tauri window lock, stop and inspect lock ordering.
- If any verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Whenever a new transient per-document field is added to `state.js`, add it to `resetTransientDocumentState()` in `core/document/pages.js` (and snapshot/restore it in `core/sessions.js` if per-tab).
- Any new async Tauri read/check command taking `doc_id: Option<String>` must call `state.existing_session(doc_id.as_deref())?`, never lazy-creating `AppState::session()`.
