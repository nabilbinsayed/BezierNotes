# Plan 106: Feature roadmap and engineering backlog (wave 2026-11-16)

> **This is a design brief, not an executor plan.** It records the feature
> directions and the remaining, lower-priority findings from the 2026-11-16
> audit (HEAD `0a8d6d0`) in enough detail to be promoted into individual
> executor plans (`107+`). Nothing here should be implemented straight from
> this file: each item needs its own plan with exact steps, verification gates
> and STOP conditions, written against the code as it is at that time.
>
> Every item says how it was checked: **read** = the advisor opened the cited
> code and confirmed it; **reported** = found by an audit pass and not
> re-verified line by line. Re-verify "reported" items before planning them.

## Status

- **Priority**: P2 (planning input)
- **Category**: direction + backlog
- **Planned at**: commit `0a8d6d0`, 2026-11-16
- **Depends on**: none. Plans 099–105 are the fixes that should land first.

### Execution Status Summary

| Item | Summary | Status |
|---|---|---|
| F1 | Recover editable ink from `/InkList` without sidecar | DONE |
| F2 | Native incremental PDF page insert/delete/rotate/reorder/duplicate | DONE |
| F3 | Open drag-and-dropped / OS files by path via Tauri | DONE |
| F4 | Headless CLI (`info`, `validate`, `export`, `merge`) | DONE |
| F5 | User-visible layers (drawer UI, visibility/lock, PDF sidecar) | DONE |
| F6 | File-backed keymap JSON persistence + Export/Import | DONE |
| F7 | Per-user pressure sensitivity gamma curve | DONE |
| F8 | Normalized tablet area-to-pane mapping (`F8`) | DONE |
| F9 | Multi-document tabs & dual-pane split view | DONE (shipped in v0.5.0 via `core/sessions.js` & `commands/session.rs`) |
| F10 | Export Original unannotated base PDF | DONE |
| F11 | Cover & Type — Whiteout + Opaque Text Box | DEFERRED / LATER |
| B1 | Dead tab UI & session code cleanup | DONE (dead stubs removed; replaced by full isolated multi-tab & dual-pane split view in v0.5.0 via `core/sessions.js` & `commands/session.rs`) |
| B2 | New whiteboard dirty-check modal guard | DONE |
| B3 | Unified `journal-sync.js` + `0` dynamic imports in `core/` | DONE |
| B4 | Poison-safe `lock_or_recover` + `spawn_blocking` PDFium calls | DONE |
| B5 | JS unit tests (`node:test`), cargo-fuzz targets & CI wiring | DONE |
| B6 | Release devtools feature gate, strict CSP (`no unsafe-inline`), updater signing gate | DONE |
| B7 | Documentation sync (`PROJECT.md`, `SPEC.md`, `AGENTS.md`, `Plan 106`) | DONE |
| B8 | Large-PDF profiling & quick wins (`stylus_stop`, O(1) `commitStroke` lookup) | PARTIAL (quick wins landed; deep profiling deferred) |
| B9 | Core CLI device-id fallback & commutative tombstone merge | DONE |

---

## Part A — Features: where the product can go next

Each suggestion is grounded in something the repository itself says or already
half-does. Effort is coarse (S = hours–a day, M = days, L = a week or more).
Strategy is the maintainer's call; these are options with their trade-offs.

### Suggested order

| Order | Item | Why this position |
|---|---|---|
| 1 | F3 Open dropped files by path | Smallest; removes daily friction and a large IPC cost |
| 2 | F1 Recover ink from `/InkList` | Completes the format's stated degradation contract; pairs with plan 099 |
| 3 | B1 / F9 decision on tabs | The UI currently advertises a feature that does not exist |
| 4 | F4 Headless CLI | Cheap leverage: reuses export, merge and validation code that exists |
| 5 | F2 Native incremental page edits | Restores the append-only guarantee for page operations |
| 6 | F5 Layers, F6 Keymap file, F7 Pressure curve | Feature depth; independent of each other |
| 7 | F8 Pane-locked tablet mapping | Highest ceiling for the target hardware, hardest to verify |

### F1. Recover editable ink from `/InkList` when the sidecar is missing or unreadable

- **Evidence (read)**: `SPEC.md` §1.5: "Sidecar lost or hash mismatch → App
  detects it, warns, and falls back to reconstructing strokes from `/InkList`
  + `/AP` at constant width. Lossy but still editable. Never a hard failure."
  The status enum repeats the promise
  (`inkwell/crates/inkwell-core/src/pdf.rs:1238-1242`: "Fall back to `/InkList`
  reconstruction"), but both open paths map `Absent` and `Corrupt` to an empty
  document (`inkwell-app/src-tauri/src/commands/open.rs:286-299`, `:463-475`).
  No `/InkList` reader exists in the repository.
- **Who benefits**: anyone whose file passed through another tool that dropped
  the embedded file ("Save as" in another editor, a print-to-PDF round trip, a
  sync tool that rewrites PDFs), and — a welcome side effect — anyone opening a
  PDF with ink made in *other* annotators, which becomes selectable and
  erasable.
- **Sketch**: in `inkwell-core`, a reader that walks each page's `/Annots`,
  takes `/Subtype /Ink` annotations, and turns each `/InkList` path into a
  `Stroke` with constant pressure, colour from `/C`, width from `/BS /W` (or
  `/Border`), id from `/NM` when it parses as the app's hex id. The app uses
  it when `read_sidecar` returns `Absent` or `Corrupt` and marks the document
  dirty only when the user edits. On the first save the writer already drops
  its own annotations by `/Inkw_Sid` (`pdf.rs:981-987`); imported foreign ink
  needs an explicit rule: either adopt (remove the foreign annotation and
  write ours) or leave foreign ink as read-only background. Decide this first.
- **Effort**: M. **Risk**: MED — double-drawing or duplicating ink if the
  adopt/leave rule is fuzzy; the conformance harness (plan 087) and
  `tools/validate.py` guard the output.
- **Acceptance**: a file saved by the app, with `/Inkw_Doc` stripped by `qpdf`,
  reopens with the same stroke count and positions (within the 1/100 pt
  quantisation), editable; saving it again produces a valid PDF with no
  duplicated annotations.
- **Open questions**: adopt or leave third-party ink? Per-stroke annotations
  only, or the `DEFAULT_GROUP` batches the writer emits (one annotation,
  several paths)? How is the user told that pressure data was lost?

### F2. Page edits as native incremental updates instead of whole-file PDFium rewrites

- **Evidence (read)**: every page command loads the PDF in PDFium, edits it
  and calls `save_to_bytes()`, then replaces both `pdf_bytes` and the save
  base (`inkwell-app/src-tauri/src/commands/pages.rs:60-88` and the four
  sibling commands; comment: "Page edits rewrite the base bytes"). After that
  the saved file no longer starts with the original bytes, which is the
  project's second non-negotiable ("Append-Only Incremental Save") and
  `inkwell/AGENTS.md` rule 2 ("`PdfFile::finish` must always produce a buffer
  whose prefix is byte-identical to its input"). PDFium re-serialisation can
  also drop or alter content it does not model, and invalidates digital
  signatures. The core writer already rewrites the `/Pages` node incrementally
  for infinite-canvas tiles (`inkwell/crates/inkwell-core/src/pdf.rs:~895-960`).
- **Who benefits**: everyone who inserts a blank page into a lecture PDF (the
  SPEC's "90% of the actual study workflow"): smaller sync uploads, original
  bytes preserved, no silent content changes.
- **Sketch**: add page-tree operations to `PdfFile` — insert blank page
  (new `/Page` object + updated `/Kids` and `/Count`), delete, reorder
  (rewrite `/Kids`), rotate (`/Rotate` on the page object), duplicate (a new
  `/Page` object sharing the source's `/Contents` and `/Resources`). Nested
  page trees and inherited attributes (`/MediaBox`, `/Resources`, `/Rotate`
  on ancestors) are the hard part: flatten inheritance into the touched pages.
  The session then keeps a *list of pending page operations* rather than
  rewritten bytes, which also removes the crash-replay problem plan 100
  patches (replay becomes "re-apply the list").
- **Effort**: L. **Risk**: MED–HIGH — page-tree edge cases; needs the
  conformance and render-diff suites and new fixtures with nested trees.
- **Acceptance**: after any sequence of page operations and a save, the output
  starts with the original file's bytes, passes `qpdf --check`, and renders
  identically in PDFium and Ghostscript.
- **Open questions**: how does rendering work between the edit and the save
  (PDFium needs bytes — build a preview by appending the pending generation
  in memory)? Keep PDFium as a fallback for files the native path refuses?

### F3. Open dropped and browsed files by their real path

- **Evidence (read)**: drag-and-drop and the HTML file input read the whole
  file in the webview and send it as a JSON array of numbers:
  `const r2 = await ipc.openPdfBytes(file.name, Array.from(new Uint8Array(buf)));`
  (`inkwell-app/src/js/app/ui-bindings.js:129-133`, `:734-738`). The backend
  writes a copy to the temp directory and opens *that*
  (`inkwell-app/src-tauri/src/commands/open.rs:440-453`), and the frontend
  passes `null` as the path (`handlePdfLoadResult(file.name, null, r2)`), so
  Ctrl+S on a dropped file opens "Save As", autosave is off for it
  (`autosave.js:72` needs `state.currentDocPath`), and its crash journal is
  keyed to a temp file name. A 40 MB PDF becomes ~40 million JSON numbers.
- **Who benefits**: anyone who opens files by dropping them on the window —
  the welcome screen invites exactly that.
- **Sketch**: Tauri v2 delivers native file drops with real paths (the window
  drag-drop event). Handle it in the backend or frontend and call the existing
  `open_pdf(path)`. Keep `open_pdf_bytes` only for the no-Tauri test harness.
  Check the capability file (`src-tauri/capabilities/default.json`) and
  whether the webview's own HTML5 drop handling must be disabled for the
  native event to fire.
- **Effort**: S–M. **Risk**: LOW. Needs a manual check on Windows and Linux.
- **Acceptance**: dropping `notes.pdf` shows its real path in the title, Ctrl+S
  saves in place, and autosave runs; no `open_pdf_bytes` call appears in the
  log for a native drop.

### F4. A headless `beziernotes` CLI: `info`, `validate`, `export`, `merge`

- **Evidence (read + reported)**: the binary
  `inkwell/crates/inkwell-core/src/bin/beziernotes.rs` accepts only `merge`
  (reported; AGENTS.md documents `beziernotes -- merge a.pdf b.pdf -o out.pdf`).
  Everything else exists as library code: `read_sidecar` / `SidecarStatus`,
  `writable_base`, `write_document_flattened`, page-subset export
  (`inkwell-app/src-tauri/src/commands/export.rs`), and
  `inkwell/tools/validate.py` as a validation flow.
- **Who benefits**: Linux/AUR users (`packaging/aur` exists), people who submit
  flattened PDFs in bulk, and this project's own CI and crash-torture scripts,
  which could use `validate` as an oracle.
- **Sketch**: `info <file>` (page count, sidecar state, stroke/shape/note
  counts, generations, device ids), `validate <file>` (sidecar decodes, xref
  chain consistent, base hash matches; exit code 0/1), `export <file> -o out
  [--flatten] [--pages 1-3,7]`. Flattening and page subsets need PDFium, so
  the binary probably moves to a small crate depending on both core and
  `inkwell-pdf`; `info`/`validate`/`merge` should keep working without PDFium.
- **Effort**: M. **Risk**: LOW.
- **Acceptance**: `beziernotes validate` returns 0 for every file in
  `inkwell/fixtures/` that the app can open and 1 for a truncated copy; CI
  runs it over the conformance outputs.

### F5. Layers the user can see

- **Evidence (reported)**: the SPEC's document model has `Layer[]` per sheet
  and lists "Layers, groups, z-order" as sidecar data (§1.4, §3);
  `inkwell/crates/inkwell-core/src/doc.rs` defines `Layer` and every sheet is
  created with exactly one `Layer::new("Ink")`; the frontend's drawer list
  includes a `'layers'` value with no drawer behind it. All ink goes to layer
  0 (`doc.rs:354-358` — read).
- **Who benefits**: students separating a first pass from corrections; anyone
  presenting who wants to hide scratch work (presentation mode exists).
- **Sketch**: a layers drawer (add, rename, hide, lock, reorder), an active
  layer for new ink, per-layer visibility honoured by the compositor and by
  export. The sidecar already stores per-layer stroke counts. Merge semantics
  for layer create/rename/reorder need CRDT rules and `merge_prop` cases.
  Decide whether hidden layers are written to the visual layer of the PDF.
- **Effort**: L. **Risk**: MED (merge semantics; every tool that assumes
  `layers[0]`).

### F6. Keybindings in a file the user can keep, share and sync

- **Evidence (reported)**: SPEC §8 specifies `keymap.toml` with chords, `when`
  clauses, hot reload and entry-by-entry override of a default file. The
  implementation stores overrides in the webview's `localStorage`
  (`inkwell-app/src/js/core/commands.js`, key `inkwell.keymap`) with a
  shortcuts editor (`ui/shortcuts-editor.js`); no file, no `when` contexts.
- **Who benefits**: users with tablet express keys who reinstall, switch
  machines, or lose the webview profile.
- **Sketch**: persist overrides to a file in the app config directory through
  two small commands; add Import/Export buttons in the shortcuts editor.
  `when` contexts and chords only if a concrete conflict needs them. Either
  way, record the decision in SPEC §8 (see B7).
- **Effort**: M. **Risk**: LOW.

### F7. Pressure response curve and pen-button bindings

- **Evidence (reported)**: SPEC §7 calls for a "user-configurable response
  curve (gamma / spline)" and §8 says "Pen barrel button + eraser end are
  bindable like keys". The backend `Brush` has a `gamma` field that the app
  always sets to `1.0` (`inkwell-app/src-tauri/src/commands/ink.rs:35-39`,
  `:78-82` — read); the UI shows pressure only as diagnostics.
- **Who benefits**: every tablet user; pressure feel is the product's reason
  to exist.
- **Sketch**: a curve control in settings (start with a single gamma slider
  and a live preview stroke), applied identically in `js/ink.js` (wet ink) and
  `ink.rs` (saved outline) and stored per device; map the pen's eraser end and
  barrel button (`PointerEvent.buttons` bits 32 and 2) to spring-loaded tools
  through the existing command registry. The latency gate
  (`test_latency.py`) guards against regressions.
- **Effort**: S–M. **Risk**: LOW–MED (wet and dry ink must agree exactly).

### F8. Pane-locked tablet mapping

- **Evidence (read)**: SPEC §4 calls it the "killer feature for an *indirect*
  tablet, and nobody else does it": map the tablet's active area to the
  focused split-view pane. Nothing implements it. The Linux evdev reader
  (`inkwell-app/src-tauri/src/stylus_linux.rs`) already receives raw absolute
  coordinates.
- **Who benefits**: users of screenless tablets (the hardware the SPEC was
  written around) working in split view.
- **Sketch**: Linux first — rescale evdev absolute coordinates into the active
  pane's rectangle and feed them to the pointer router, with a hotkey toggle.
  Windows needs either driver-level mapping or relative remapping of
  `WM_POINTER` coordinates and is a separate investigation.
- **Effort**: L. **Risk**: MED–HIGH (platform input code; cannot be verified
  in CI). Start as a spike: prove the feel on Linux before committing.

### F9. Real multi-document tabs (alternative to B1)

- **Shipped status (v0.5.0)**: **DONE.** Multi-PDF cardstock tabs and dual-pane
  split view shipped in `v0.5.0` with isolated per-document frontend state
  (`inkwell-app/src/js/core/sessions.js`) and per-document backend sessions
  (`inkwell-app/src-tauri/src/commands/session.rs`, `AppState::sessions`).
  The original audit notes below are retained for historical context.
- **Evidence (read)**: see B1 — the tab bar, a "+" button, "Close Tab" and
  "Switch Tabs" shortcuts and a "Restore Previous Tabs" setting are all in the
  UI; a per-document `DocumentSession` map and two session commands exist in
  the backend; none of it is connected.
- **Sketch if built**: make *all* per-document state part of the session
  (document, path, bytes, journal, caches, **and** `is_dirty`,
  `save_generation`, `journal_seq_hi`, `doc_disk_stamp`, the plan-099 lock —
  today these are global), key every in-flight operation by session id, hold
  `save_lock` across switches, and give the close/quit prompts a per-document
  view. On the frontend, `state` needs to become per-tab (undo history,
  selection, text caches, viewport). This is the largest item in this
  document.
- **Effort**: L–XL. **Risk**: HIGH — every race in plan 103 reappears per tab.
  Do it only if tabs are a real priority; otherwise take B1.

### F10. "Revert to original" (small)

- **Evidence (read)**: every save records the length and hash of the bytes it
  was appended to (`/Inkw_Base`, `/Inkw_BaseHash`, `pdf.rs:1066-1075`), and
  `writable_base` can recover those bytes. SPEC §1.6 promises "free version
  history"; the bounded-growth design (plan 088) deliberately keeps only
  *original + current*, so the honest feature is "restore the original PDF".
- **Sketch**: a command that exports `writable_base(bytes)` as a copy (never
  in place). **Effort**: S. **Risk**: LOW. Not available after a page edit
  until F2 lands (page edits replace the base).

### F11. Cover & Type — Whiteout + Opaque Text Box (**DEFERRED / LATER**)

- **Status**: **DEFERRED / LATER** per maintainer decision. Recorded here so
  the design is ready when promoted to an executor plan.
- **Who benefits**: students and researchers correcting typos, replacing labels
  on diagrams/worksheets, or filling non-AcroForm printable forms directly on
  top of an existing PDF page without leaving BezierNotes.
- **Design sketch**:
  1. **Drag box**: user drags a rectangular region over the target area on a
     PDF page.
  2. **Background fill (whiteout)**: automatically sample the surrounding
     rendered page background color (with a 1-click override to pure white or a
     custom color) and emit an opaque filled vector rectangle in the annotation
     appearance stream.
  3. **Opaque text overlay**: let the user type Unicode text (Latin, Cyrillic,
     Bangla, etc.) directly inside the box, rendered and persisted via the
     existing `rustybuzz` glyph-shaping pipeline
     (`inkwell/crates/inkwell-core/src/text_shape.rs`) so external PDF viewers
     render it identically with zero missing-font risk.
  4. **Append-only save preserved**: written strictly as an incremental visual
     annotation + Sidecar v2 object; original PDF content streams and base
     bytes remain untouched (`Non-Negotiable Rule #2`).
- **Critical security / UX disclaimer**: Must be explicitly labeled in the UI,
  tooltips, and documentation as **visual cover-up (whiteout) — NOT security
  redaction**. Because append-only incremental saves preserve original base PDF
  bytes and underlying text streams, sensitive data underneath remains
  extractable in raw PDF bytes and via text search. True destructive redaction
  is out of scope for this tool.
- **Effort**: M. **Risk**: LOW–MED (background color sampling accuracy across
  dark/sepia reading modes vs. true page color; crisp alignment between wet
  canvas preview and `rustybuzz` PDF appearance stream).

---

## Part B — Engineering backlog (vetted, not planned in 099–105)

### B1. The UI advertises multi-document tabs that do not exist — remove or build (see F9)

- **Shipped status (v0.5.0)**: **DONE.** The original dead stubs were cleaned
  up and subsequently superseded by full isolated multi-PDF tab support and
  dual-pane split view in `v0.5.0` (`core/sessions.js`, `commands/session.rs`).
- **Evidence (read)**: `inkwell-app/src/index.html:341-343` has `#tabBar`,
  `#tabList` and a visible `#btnNewTab` ("Open new document / tab (Ctrl+N)");
  no JavaScript references `tabList`, `btnNewTab` or `state.tabs` beyond their
  declaration (`core/state.js:138-140`). The shortcuts help lists "Close Tab
  Ctrl+W" and "Switch Tabs Ctrl+Tab" (`index.html:1358-1359`); neither is
  bound. The settings toggle "Restore Previous Tabs on Startup"
  (`#cRestoreSession`, `index.html:~1586-1595`) has no handler. In the
  backend, `switch_document_session` and `close_document_session`
  (`commands/session.rs:5-68`, registered at `main.rs:174-175`) are never
  invoked by the frontend, and nothing ever inserts into `AppState::sessions`.
- **Why it matters**: dead controls and a no-op setting; ~100 lines of backend
  code that looks like isolation but has several latent races if ever called
  (it swaps state without `save_lock`, and leaves `is_dirty`, the disk stamp
  and the journal sequence global).
- **Recommended**: remove the dead UI, the no-op setting, the two shortcut
  rows and the unused session code now (S, LOW risk; smoke checks that touch
  `tab-add-btn` touch targets need updating), and treat tabs as F9.

### B2. Replacing the open document never asks about unsaved changes

- **Evidence (read)**: `openFileTrigger` and `createNewWhiteboard`
  (`app/document-loading.js:127-194`) replace the document without checking
  `state.isDirty`. For a file with a path this is softened by blur autosave
  and by the journal (the edits come back as "Restored N items from crash
  recovery log" on the next open). An untitled whiteboard has no path, so no
  autosave (`autosave.js:72`), and its journal is keyed to a temp file name
  derived from a hash of the first 8 KiB of its bytes
  (`open.rs:443-452`).
- **To investigate (not verified)**: whether two new whiteboards of the same
  size produce identical leading bytes, in which case a new whiteboard would
  replay the previous one's unsaved journal.
- **Recommended**: a "Save changes to …?" prompt before replacing a dirty
  untitled document (S), after confirming the behaviour above.

### B3. Journalling logic is split across layers and wired through globals

- **Evidence (read)**: the mapping from undo/redo transaction types to journal
  calls is a ~200-line `if/else` chain in `inkwell-app/src/js/main.js:181-399`,
  separate from `core/document.js`, which defines the transactions; every new
  mutation type must be added in both. `core/` reaches into other layers
  through nine dynamic imports with `.catch(() => {})`
  (`core/clipboard.js:337-528`, `core/document.js:182`), which the boundary
  lint did not detect (plan 105 adds a ratchet). Reported: ~118 uses of
  `window.Ink` and other `window.*` bridges.
- **Recommended**: move journalling into one module as a table of
  `transaction type → forward/inverse journal operations`, with a test that
  every transaction type has an entry; replace the dynamic imports with events
  (`emit('selectionChanged')`) subscribed in `main.js`; export `ink.js` as an
  ES module. M, MED risk; do it after plan 101.

### B4. Backend lock hygiene

- **Evidence (read)**: about 130 `.lock().unwrap()` calls in
  `inkwell-app/src-tauri/src/commands/` (pages 37, save 23, ink 19, session
  18, open 13, merge 9, text 6, forms 3, export 3). A panic in any command
  while it holds `state.doc`, `state.wal` or `state.pdf_bytes` poisons that
  mutex, after which every stroke commit and every save panics until restart.
  Export holds the `doc` mutex from snapshot through PDF generation and the
  disk write (`commands/export.rs:97-155`), so inking stalls for the length of
  an export. Page commands, text search and tile rendering run PDFium work
  directly on async runtime workers (`pages.rs`, `text.rs`, `render.rs:62-115`),
  the stall plan 090 removed for saves.
- **Recommended**: a `lock_or_recover` helper (`unwrap_or_else(|e| e.into_inner())`,
  logged to the crash log) on the save and journal paths at minimum; clone the
  document and release the lock before writing in export; wrap page commands
  and search in `spawn_blocking` as `save_pdf` does. M, LOW risk.

### B5. Test infrastructure gaps

- **Reported**: no fuzz targets for the hand-written PDF reader; no JavaScript
  unit tests at all (pure modules such as `core/history.js`,
  `core/document.js`, `core/commands.js` are only reachable through a
  3,661-line Playwright script); about 320 fixed sleeps across the Playwright
  suites; seven standalone scripts with known failing checks that CI does not
  run (`plans/093-…` lists them).
- **Read**: two "oracle" tests in
  `inkwell/crates/inkwell-core/tests/adversarial_security.rs` (`:159`, `:227`)
  test *copies* of app functions (`validate_save_path`, a dimension check)
  rather than the functions themselves, so they cannot catch a regression in
  the real code.
- **Recommended, in order**: `cargo-fuzz` targets for `PdfFile::open`,
  `read_sidecar` and `Wal::replay` seeded from `inkwell/fixtures/`, run
  nightly with a time box; `node --test` for `core/` wired into CI; replace
  the oracle copies with tests of the real functions inside the app crate;
  then triage the seven scripts (salvage real behaviour checks into the smoke
  suite, delete the rest).

### B6. Supply chain and release posture

- **Read**: `tauri = { version = "2", features = ["devtools"] }` and
  `"devtools": true` ship in release builds
  (`inkwell-app/src-tauri/Cargo.toml:12`, `tauri.conf.json`); the CSP allows
  `script-src 'self' 'unsafe-inline'` while `withGlobalTauri` exposes every
  command to page script. Injection sinks checked so far escape their input,
  so this is defence in depth, not a known hole.
- **Reported**: GitHub Actions are pinned by tag, not commit; a release still
  publishes when the updater signing key is absent (warning only), which
  would silently stop auto-updates; `ui/signature.js:338-340` interpolates a
  stored data URL into markup without escaping; the crash log can contain
  full document paths.
- **Recommended**: gate devtools behind a debug-only cargo feature; drop
  `'unsafe-inline'` from `script-src` after moving any inline handlers; pin
  actions by SHA with Dependabot; add a scheduled `cargo audit` (possible once
  plan 105 commits the lockfiles); make a missing updater signature fail tag
  builds. S–M each.

### B7. Documentation that is now wrong

- **Read**: `PROJECT.md` describes files that do not match the tree (it places
  `pdf.rs` and `pdfobj.rs` in `inkwell-pdf` and names a `pdfium.rs`; they live
  in `inkwell-core`, and `inkwell-pdf` has `lib`, `normalise`, `outline`,
  `rasterizer`, `text`), says "72 unit/integration tests" (AGENTS.md: 172) and
  lists milestone M7 as "IN PROGRESS (087–090, 093 done)" while
  `plans/README.md` marks 087–098 done. `SPEC.md` calls itself the source of
  truth ("Do not deviate … without updating this file first") but still
  specifies a zstd-compressed CBOR sidecar (the code uses Flate + JSON +
  a binary stroke codec), `keymap.toml`, an `inkwell-io` crate and veraPDF in
  CI.
- **Reported**: `.agents/` (208 tracked files of past agent-run artefacts,
  six of them containing personal home-directory paths) and
  `marketing_motion/` (14 MB of video and audio) are tracked in the main
  repository.
- **Recommended**: regenerate PROJECT.md's architecture section from the tree;
  add a "Deviations from this spec" section to SPEC.md recording each decision
  and why; untrack `.agents/`; move marketing media out of the code
  repository. S.

### B8. Performance opportunities (measure first)

- **Read**: every save sends the entire document from the webview as JSON,
  including every image's data URL (`inkwell-app/src/js/core/ipc.js:66-125`),
  and autosave does this on every idle/blur; each save copies the base bytes
  (`commands/save.rs:26`, `PdfFile::open(bytes.to_vec())`) and
  `read_sidecar`/`rebase_len` copy and re-index the whole file
  (`pdf.rs:1212-1213`, `:1256-1257`); a page-bitmap cache miss re-parses the
  whole PDF in PDFium (`commands/render.rs:76-79`); `commitStroke` scans every
  stroke to check whether an id is a shape (`core/ipc.js:273-274`);
  `start_stylus_stream` creates a stop flag nobody keeps, so the Linux evdev
  thread can never be stopped (`commands/window.rs:9-12`).
- **Recommended**: measure a 40 MB, 300-page document first (the latency
  harness and `examples/save_loop.rs` exist). Likely wins: send images by id
  once they are journalled; keep one parsed PDFium document per session;
  cache the base hash and object index per open document.

### B9. Minor core items (recorded so they are not re-audited)

- **Reported**: the CLI derives its device id from the `HOSTNAME` environment
  variable, which is usually unset outside a shell prompt, so all Linux/macOS
  CLI merges share one device id; tombstone merge keeps "ours" on equal clocks
  without comparing `unix_s`, so merge order can change a tombstone's
  timestamp (not its visible effect).
- **Read**: the canvas tile loop iterates the whole bounding box of a canvas
  sheet (`pdf.rs:~905-908`); replaced objects are always written as generation
  0 (`pdf.rs:1096`); `recover_truncated` takes the last `%%EOF` anywhere in
  the buffer (`pdf.rs:1345-1351`).

---

## Not recommended

- **Wiring up the existing session backend as-is** (see F9/B1): it would turn
  latent races into live ones.
- **Automatic full-file compaction** (SPEC §1.6 B, "rewrite when
  `file_size / logical_size > 1.6`"): plan 088's base-replacement already
  bounds growth while the app is the last writer; a full rewrite would discard
  other tools' incremental revisions and the original-bytes prefix. Offer an
  explicit "export compacted copy" if growth is ever reported.
- **Anything in SPEC §13 Non-Goals** (handwriting recognition, real-time
  collaboration, cloud accounts, audio, raster brushes, plugins).
