# Changelog

All notable changes, generated from commit messages by `scripts/changelog.py`.

## 0.9.0

### Features

- **lasso:** recolor selected strokes, shapes, and text with undo/WAL + fix layer select double border (6e3c3e1)
- **ui:** Page Color popover with Original (WYSIWYG), Neutral Dark, and live System palette recolor (WebKitGTK-compatible CSS invert + multiply/screen blend) (fe1c975, 2340c6f)
- **student:** STEM shape presets, lasso-to-stamp, incremental left/right page margin expansion, UI-only active-recall Study Tape, pinned OS folders Library with cross-PDF search, and offline vector LaTeX math equations (19337c8)
- **theme:** automatic system theme sync with live Omarchy, KDE Plasma, pywal, GNOME, Windows, and macOS support while keeping BezierNotes Gold as the default accent (d19cd0c, 416e6a6)
- **dock:** snapping free-drag annotation toolbar with true right-middle centering (e31e3f0)
- **app:** reliable in-app updater, About tab, and removed distracting yellow annotation badge (e31e3f0, 17ce1a2)

### Fixes

- **ink & render:** prevent double-inverting native dark pages and pre-invert strokes/shapes on dark pages during mixed CSS-invert frames; harmonize dark paper shades with active system theme (dc9a748, b2c3a9c)
- **theme:** auto-clear stale manual theme locks, watch inode/`theme.name`, refresh on focus, and theme dark shelf cards (5e9803b, 6f2d60f)
- **ui:** fix pinned folder shelf grid layout and decouple App Theme popover from Page Color (dd29d7a)
- **app,core:** audit fixes and temporary rail theme toggle (e31e3f0, 5e9803b)

### Maintenance

- ignore local `promo/` assets (b858070)
- **release:** bundle `qpdf`, add AUR `.SRCINFO`, Microsoft Store MSIX packaging, and privacy policy page (8867635)

## 0.8.0

### Features

- **split-view:** save both visible PDFs on Ctrl+S in separate-PDF split view (6ba2354)
- **recovery:** add atomic crash-recovery manifest and instant post-crash note restoration (9d7ef99)
- **stylus:** add zero-configuration GTK3/GDK3 Linux stylus pressure bridge (5897e1c)
- **website:** Plan 114 Ink & Cardstock visual reinvention and pinned study story (6d9bfc2)
- **website:** add self-hosted Bricolage Grotesque display font and palette ink tokens (364df65)
- **website:** student-first show-don't-tell redesign (aadd941)

### Fixes

- **clippy:** replace unnecessary unwrap_or_else in render.rs for Rust 1.101 (2b9eec5)
- **split-view:** fix page insert layout, anchoring, flicker, and dark-PDF highlighting (6ec4b22)
- **stylus:** eliminate GTK3/Wayland GdkDeviceTool use-after-free crash (3f9366b)
- **ui:** upscale custom tool cursors to 24x24 with scale-invariant 0 0 hotspot (91142f7)
- **perf:** prevent deep-zoom & dry-cache eviction thrash and decouple page caches (91a244d)

### Performance

- **scroll:** eliminate scroll/pinch stutter, DOM reflows, and allocator churn while cutting peak RAM to 315 MiB (f6a2d74)
- cut peak RAM by 59% across Rust backend, allocator, WebKitGTK, and canvases (8eabeef)

### Refactoring

- **website:** streamline to 6 crisp sections and replace wireframe ergonomics (f52c8da)

### Tests

- **smoke:** wait for stage/lookahead settle before T41 thumbnail cache check (112479e)

### Documentation

- add agent install prompt to README and website (2da0c37)
- add Linux installation guide to README and website (4fd1adf)

### Maintenance

- **release:** update Cargo.lock for v0.8.0 (7983c09)
- **release:** prepare v0.8.0 (e963413)

### Other

- website: update Open Graph preview image (5026288)
- website: allow Cloudflare Web Analytics in CSP (1474011)
- website: add robots.txt, sitemap.xml, and branded 404 page (93bd1a5)
- website: point canonical, OG, and Twitter URLs to beziernotes.site (358d604)
- website: add feedback email link to footer (8275a08)
- website: publish Why BezierNotes essay on dedicated /why/ page (d1f9712)
- website: align hero and meta subheader with OG image copy (4f56e2a)
- website: add Why BezierNotes section and linked footer attribution (fc513ac)
- website: add custom 1200x630 obsidian & gold Open Graph image (1d099db)
- website: allow inline hero theme-swap script in CSP header (dca5aa5)
- website: shift hero to 'built for students' and warm up personal first-person voice (4adb8ad)
- website: tighten copy across every section and open up negative space (226a726)
- website: overhaul narrative with open visual showcases, visible sync pillar, and first-person student copy (0985380)
- website: eliminate arbitrary multi-color accents; unify around Royal Obsidian & Brushed Gold (a948054)
- website: open up mobile negative space, centered CTA poise, and softer section dividers (961a733)
- website: remove decorative header underlines and frame third-party apps as examples (982de91)
- website: royal obsidian & brushed gold palette, hero copy update, and mobile layout optimization (7443dcc)
- website: replace muddy dark-mode color-mix tints with crisp obsidian surfaces and cardstock top accents (aa94655)
- website: fix responsive layout, touch targets, semantics, and dark-mode polish (fb92128)

## 0.7.0

### Features

- **website:** highlight two-way PDF editing and prepare v0.7.0 downloads (5532a6c)
- **pdf,app,ui:** strict native ISO 32000 PDFs, embedded templates, Smart Hand & split doc switcher (de22ce6)

### Maintenance

- **release:** prepare v0.7.0 (fcba86f)

## 0.6.0

### Features

- **website:** update landing page, CSP headers, and ink pad styles (c260e9b)
- **core,app,ui:** Plan 113 compaction, system print, native clipboard, WAL migration, CSP & safety hardening (9c7a0a1)
- **website:** refresh workspace screenshots, add handwritten notes tab & bust asset cache (1de90e6)
- **brand,ui:** Unbounded infinity logo, matted Paper Shelf cards & polished README hero (f8d1e17)
- **ui,shapes,cursors:** elevate light mode, rail theme toggle, custom selects, 15 shapes & 16px tip-anchored cursors (e3a82e6)
- **input,ui,perf:** native pinch-to-zoom, Ctrl+A select switch, design modifiers & Pass 2 perf optimizations (3d19725)
- **ink,ui:** C2 B-spline smoothness, partial eraser, multiply highlighter & Paper Shelf home (8c6449d)
- **pdf-tools,layers,pdf:** add visual PDF studios, sidecar-preserving merge, unified z-order & portal dialogs (4169be0)
- **website:** add BezierNotes product page for Cloudflare Pages (d0743fb)

### Fixes

- **release:** extract PDFium licenses/ directory for portable archives (07de245)
- **ci:** enable UTF-8 stdio for Python smoke tests on Windows (1d5ddd6)
- **windows:** resolve clippy -D warnings dead-code, needless_return & collapsible_if lints (e81b6fd)
- **ci,sec:** patch Cargo.lock CVEs, fix Windows qa_bridge/shapes & relative test URI (bb6cb9e)
- **polish,a11y,release:** GPLv3 archive compliance, 44px studio touch targets, studio drag-drop & clock guard (9bd0341)
- **website:** universal hero download CTA and accurate mobile OS detection (e780052)
- **ci:** extract only PDFium runtime library so VERSION/LICENSE are never overwritten (1a9d55c)

### Refactoring

- **website:** tighten copy and remove cross-section redundancies (82b6286)

### Documentation

- sync JS unit test (33) and smoke check (251) counts (b291561)
- **readme:** refresh all workspace screenshots and feature handwritten calculus notes (341b5ef)

### Maintenance

- **release:** prepare v0.6.0 (1bd4715)
- **license:** switch BezierNotes to GNU GPLv3 across codebase, packaging, and website (9e152a6)

### CI

- **release:** add release verify gate, SHA-pin actions, fix Cargo 1.100 build.rs & test suites (3af9897)

## 0.5.0

### Features

- **ui:** welcome home startup, black+white quick swatches, landscape page default & Plan 113 (83ac33f)
- **pdf:** universal Google Drive compatible saves, true vector flattening & author metadata (34a2c49)
- **ink,ui:** upgrade pen smoothness pipeline, round ribbon joins, docs & branding polish (710a01f)
- **ui:** neutral chrome, cardstock as document identity, decluttered header (2a44699)
- **ui:** Course Pack design system — tokens, light/dark themes, per-document cardstock (d8f0703)
- bidirectional PDF interop, multi-PDF tabs/split view, stylus tilt/remapping, and encrypted PDF editing (d88767f)
- **ink:** tune pen smoothness, ribbon geometry, and Huion H640P evdev pipeline (93d8b25)
- **qa:** add feature-gated live qa-bridge and stdio MCP adapter (258330e)

### Fixes

- **ui,pdf:** polish settings author input styling, 44px touch targets & preserved-author NM guard (f1242cb)
- **split-view:** clip page backgrounds, re-center panes, and fix slider drag on WebKitGTK (2bd282e)
- **core,pdf,app:** interop, forms, rotation, clipboard, CRDT & shortcut fixes (Plan 110) (4d84373)
- **security,app,core:** harden qpdf stdin, init_pdfium, ink_locked, xref, qa_bridge, and clipboard (d456a75)
- **tabs,sessions:** isolate multi-tab/split-view state and fix session lifecycle races (027b7d1)
- **app:** fix non-Linux compile errors and POLLHUP busy-spin in stylus_linux (57cb96d)

### Performance

- optimize rendering, scrolling, ink engine, PDF writer, and block WebKitGTK canvas drag (113d6ab)

### Refactoring

- decompose monoliths and enable JS static typechecking (03aff68)

### Documentation

- **plans:** add implementation plans 107-112 (28507de)

### Maintenance

- **release:** prepare v0.5.0 and fix CI/release PDFium pipeline (456c29d)
- **repo,rust,assets,css,js:** prune dead code, bloated assets, M0 & duplicate workspace (Plan 111) (03c103c)

### Other

- perf,ci,docs: offload blocking IPCs, optimize hot paths, enforce strict core typecheck & sync docs (Plan 112) (70a1f81)

## 0.4.0

### Features

- **wave-c:** add native incremental page edits (F2) and user-visible layers (F5) (3675bdf)
- **wave-b:** add export-original (F10), headless CLI subcommands (F4), and file-backed keymap (F6) (c09f04f)
- **wave4b:** add PDF links, text markup annotations, page layouts, print view, F1/F8, and OS packaging (bba2871)
- **wave4a:** daily-driver chrome, recents, password PDFs, F3 drop paths, F7 gamma, and lasso Shift (241b5c8)
- **wave2b:** virtualize thumbnails, fix annotation filter+search, drag region, popovers, radial menu, and responsive CSS (e26c5d4)
- **wave2a:** fix outline tree, wheel/zoom viewport, split-view locking, high-zoom tiles, and search (0df4546)

### Fixes

- harden Wave 1B security, reload, WAL, autosave and export isolation (b549827)
- **core,app:** fix two-dot filenames, compact trailer /ID, shape ghosts, and atomic_write (Plan 104) (54b6fc3)
- **app:** isolate saves, tiles, and text loads across document switches and surface open errors (Plan 103) (6cf8c07)
- **core,app:** harden PDF parser and IPC sheet bounds against hostile inputs (Plan 102) (c54f178)
- **core,app:** repair torn WAL tails on open and surface journal failures visibly (Plan 101) (457df74)
- **core,app:** make page operations crash-consistent in WAL replay and PDFium rotation (Plan 100) (b42a150)
- **core,app:** lock unreadable or newer sidecars read-only to prevent silent ink loss (Plan 099) (ebc5eed)
- **app:** triage Plan 093 tests, add canvas export & shape tools, fix split forms and canvas undo (2d156da)

### Performance

- **wave-e:** fix stylus thread lifecycle, O(1) commitStroke lookup, and tombstone commutativity (ebd1282)

### Refactoring

- **wave-a:** harden locks/CSP/devtools, clean dead tabs, unify journal sync, and add JS unit tests (72dab8b)

### Documentation

- **plans:** import Plans 099-106 from Fable's audit worktree (04ae65a)

### Maintenance

- **release:** update CHANGELOG.md for v0.4.0 (f3ca465)
- **release:** sync docs and bump version to 0.4.0 (d327a24)

### CI

- track Cargo.lock, pin PDFium with SHA-256, run app crate & boundary gates (Plan 105) (f7fa667)

### Other

- Wave 3: Fix inking caps/highlighter WAL/z-order, CropBox+Rotate transforms, evdev poll, tools, Dark Mode & Presentation (8b65c84)

## 0.3.0

### Features

- **release:** v0.3.0 release engineering: versioning, updater, signing, crash log, first run (Plan 098) (8383665)
- infinite canvas pages materialised as ordinary PDF pages (Plan 097) (b2a581e)
- fill PDF form fields (text, checkbox, radio, choice) (Plan 096) (0a25c2c)
- parametric vector shapes as native PDF annotations (Plan 095) (35b6c7e)
- **perf:** measured ink latency harness, HUD and CI regression gate (Plan 094) (6769304)
- cloud conflict-copy detection and CRDT union merge (Plan 092) (c841761)
- **core:** sidecar schema 2 with Lamport clocks, device ids, tombstones and page identity (Plan 091) (dea7d03)
- **app:** policy autosave, safe close, Keep mine / Save a copy, non-blocking save (Plan 090) (5f45d21)
- **pdf:** Unicode text notes as shaped vector glyph outlines (Plan 089) (f902f82)
- **pdf:** native xref-stream incremental save and bounded file growth (Plan 088) (eef445c)
- **brand:** adopt official Luxury CAD Technical logo, update app icons and assets (d0fba4c)
- **brand:** rebrand to BezierNotes, relicense under MIT, per-pane split zoom (88600be)
- **perf:** extreme rendering smoothness, O(1) inking, zero-copy tile pipeline & workflows (Plans 078-086) (3a1a92e)
- **app:** implement deep system polish, tool suite, review drawer & signatures (Plans 067-077) (d157929)
- **clipboard:** export lasso selections as lossless SVG vector curves & PNGs (Plan 065) (38da808)
- **ui:** implement visual page thumbnails, actions, reordering & bookmarks (Plan 064) (ca88776)
- **perf:** complete Plan 063 backend tile cache concurrency and memory budget (2f03fd8)
- **pdf:** complete Plan 062 PDF standards and incremental save durability (efd7bf8)
- **state:** complete Plan 061 state and transaction integrity (cc7e581)
- **inking:** complete Plan 060 inking performance and hardware stylus ergonomics (f3ee526)
- **media:** implement Plan 059 lossless media sidecar serialization and annotation isolation (3bf08b7)

### Fixes

- **release:** the built binary is beziernotes, not inkwell-app (0a8d6d0)
- **release:** drop the Linux-only tauri CLI package from devDependencies (7ba7564)
- **release:** build outputs live in the root workspace target; pass tauri overrides as a file (327292c)
- **build_omarchy:** install full icon set (512x512, scalable SVG) and update icon cache (e5fcb71)
- **pdf:** enforce back-to-front annotation layering order so template backgrounds do not occlude ink (c036ee8)
- **launcher:** resolve release and debug binaries across workspace targets (e602c28)

### Refactoring

- split commands.rs and main.js into focused modules (Plan 093) (e5d8b2b)

### Tests

- **pdf:** add Plan 087 conformance harness, property, golden, render-diff and torture tests (6b23687)

### Documentation

- **plans:** add wave 087-098 (format integrity, multi-device merge & v1.0) (35bc1ba)
- reframe project as PDF-first digital notebook & align with file-over-app philosophy (bc4a4b8)

### Maintenance

- **workspace:** unify root cargo workspace, enforce CSP & add Linux CI test suite (Plan 066) (e1348e4)

## 0.2.0

### Features

- release v0.2.0 — image copy-paste, static CRT packaging, and recursive PDFium discovery (12bb51f)
- **inking:** optimize smoothness and responsiveness with live smoothing, prediction, and adaptive stabilization (51381f6)

## 0.1.1

### Features

- **tools:** synchronize tool colors, add R/O/L shortcuts, and fix multi-object copy-paste (d023196)
- CLI file argument opening, frontend error bridge, and tight PDF annotation bboxes (a3f3e8d)

### Fixes

- **packaging:** use valid NSIS language identifier English instead of en-US (cdd1ec9)
- **ci:** use wildcard resource glob and cross-platform pdfium dummies in release workflow (549646e)
- **inking:** overhaul stroke rendering fidelity, fix hollow dots and normal twisting, and bump to v0.1.1 (74c3efd)
- **inking:** restore 1:1 stylus tracking and continuous cubic Bezier curve smoothness (fffb924)
- **text-select:** overhaul text selection dismissal and popover placement, mark touchpad pinch-zoom unsolved (fcc07c1)
- **packaging:** bundle PDFium runtime binaries and configure NSIS installer without .NET dependency (a793b57)
- **viewport:** enforce horizontal pan clamping in zoom and pinch handlers (bfc2181)
- **document:** isolate text layer, selection, and search state on document load (3210afc)
- **backend:** invalidate page dimensions cache on page lifecycle mutations (029225a)
- **wal:** synchronize WAL IPC mutations for image, text, and batch undo/redo events (442eb3c)
- call drawers.renderThumbnails on page insertion to restore thumbnail sync and canvas redraw (fc856d7)
- **pen:** eliminate beaded highlighter in real time and ensure stroke terminates on button release (4a7df6f)
- **render:** fix tile scale for PDF rendering, eliminate ribbon cap bites, standardize highlighter, and update dynamic shapes icon (6f2268b)
- **inking:** restore traceRibbonContour, direct pen point tracking, and lasso deselect on click/Escape (d4eb11a)
- **core:** PDF annotation integrity, undo/redo IPC sync, and durability hardening (Plan 051) (a5b3823)
- **ui:** wire modal actions, focus trapping, and accessibility polish (d57d97b)
- **viewport/render:** clamp viewport pan and tile rasterization scale, add draw epoch validation (Plan 048) (9f130de)

### Performance

- **inking:** streamline inking pipeline, spatial eraser, lasso matrix transforms, and scrollbar reflows (Plan 050) (a0778b5)

### Tests

- **fixtures:** track inkwell/fixtures/lecture.pdf for CI integration tests (bd18cc4)

### Documentation

- **plans:** add plans 052-056 and update implementation plans index (984fa24)
- **plans:** document Wave 1 audit plans 048-051 (0c4fb0b)

### Other

- Fix smoothening: revert over-correction, restore responsive Streamline (0.55→0.92 lerp) (6178dab)

## 0.1.0

### Features

- setup automated cross-platform release pipeline and documentation (a3ef42e)
- complete modular frontend migration, interactive performance wave, and test baseline (cdebad6)
- **stylus:** implement native Linux evdev pressure sensitivity & fix PDF export alignment (a558142)
- **ux:** optimize scrolling, touchpad pinch-zoom, and header controls, deflate PDF file size (2bc7f71)
- centered preferences modal, stroke width fixes, autosave stability and split view optimizations (b1291dc)
- page management suite, note templates, navigation, and audit plans 032-036 (0f034f5)
- complete performance optimization, security hardening, multi-tab sync, and UX ergonomics (Plans 020-026) (8337e2c)
- multi-page continuous scrolling, outline navigation, unified lasso/move tool & image PDF embedding (13fadb9)
- complete UI/UX overhaul, radial menu, chisel highlighter, blank whiteboard notes, and save durability (4ad1c82)
- overhaul UI/UX, page navigation suite, drawers, and export dialog (4cdb538)
- **ui:** Spacebar spring panning, Fit Page, Fullscreen toggle, auto-recenter on sidebar collapse, and adjacent page pre-fetching (2967f7d)
- **ui:** compact icon-only toolbar, floating zoom control, and sidebar collapse fix (38bd780)
- tile grid rendering, split view polish, and codex handoff plan (5af0855)
- add professional README, Lasso Select tool, modern UI controls, PDFium multi-page extraction, and improve skill (bde838f)
- complete T1 (PDFium integration), T2 (Tauri shell wiring), and T3 (vector tools & erasing) (d444f9c)

### Fixes

- **ci:** use pdfium-win-x64.tgz and node 22 for windows runner (df5dab5)
- **pdf/viewport:** fix color channel fidelity and multi-touch pinch zoom (bac2a5b)
- **viewport:** preserve continuous scroll position during drawer transitions and chapter jumps (1154947)
- **ui:** initialize canvas contexts before createTab; stop switchTab clobbering loaded PDF (2efb201)
- **ui:** repair fatal app.js syntax error; restore buttons, PDF load and stability (268bb12)
- **build:** add frontend asset paths to cargo:rerun-if-changed in build.rs to enforce binary re-embedding (9e93aba)
- **ui:** implement centered book-spread layout for dual-pane view and eliminate canvas tile seam artifacts (+0.6px overlap) (be3d397)
- **ui:** re-fit and center pages on sidebar collapse animation frame; replace harsh red border line with dark subtle border (03774ce)
- **js:** resolve syntax error in app.js updateStats closure (8130077)

### Performance

- optimize inking pipeline, tile caching, IPC parameters, and viewport pacing (111e333)

### Documentation

- update banner image in README (e640c9f)
- add Plan 012 for Cline execution (6897684)
- add Work In Progress caution banner to README (02adaa1)

### Maintenance

- ignore test PDF files (db1c3a4)
- save progress, audit plans, and application updates (366b074)

### Other

- Decouple highlighter text snap, track text selection overhaul in Plan 037 (UNFIXED) (aef1b6a)
- linux compatibility added (2ab9852)
- Optimize viewport responsiveness, add clampPanX, and streamline gesture handling (40e9cb4)
- Fix color rendering, page duplication, background PDF export, hand pan, and multi-touch pinch zoom (0db4df8)
- docs & feat: update modern 3-column UI, open PDF header action, welcome dropzone, and plans 018-019 tracking (8fb5c07)
- perf & ui: PDFium tile bitmap caching, zero-copy RGBA, stroke Path2D caching, non-blocking WAL, WCAG 44px touch target polish (96d1ded)
- Fix tile delivery, split view, and ink redraw cost (80d21c6)
- Improve PDF tile handling and ink smoothing (fe56191)
- Initial commit: InkWell architecture, core crate, PDFium crate, and Tauri app (1ab64e0)
