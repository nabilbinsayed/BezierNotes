# BezierNotes — PDF-First Digital Notebook & Vector Annotator

<div align="center">

![Inkwell Banner](inkwell-m0/screenshot2.png)

[![Rust](https://img.shields.io/badge/Rust-1.75%2B-orange?style=flat-square&logo=rust)](https://www.rust-lang.org/)
[![Tauri](https://img.shields.io/badge/Tauri-v2.0-24C8D8?style=flat-square&logo=tauri)](https://tauri.app/)
[![PDFium](https://img.shields.io/badge/PDFium-Native_Vector-red?style=flat-square)](https://pdfium.googlesource.com/pdfium/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey?style=flat-square)](#)

<p align="center">
  <strong>A high-performance, ultra-low latency digital handwriting notebook and PDF annotator built on the "File over App" philosophy. Engineered for tablet digitizers and high-refresh touchscreens.</strong>
</p>

</div>

---

## 💡 The Philosophy: "File Over App"

Modern note-taking software suffers from a fundamental flaw: **vendor lock-in and container fragility**. 
- Traditional note apps trap your handwritten notes inside proprietary databases, closed cloud silos, or application-specific sidecar files (`.xopp`, `.rnote`, `.one`) that reference PDFs by local file paths—breaking when files are moved, renamed, or synced.
- Other tools rasterize vector PDFs into lossy, low-resolution bitmaps upon import, destroying text sharpness when you zoom in.
- Mainstream PDF annotators frequently paywall basic pressure sensitivity, stroke smoothing, and tablet ergonomics.

BezierNotes is built on the **"File over App"** philosophy articulated by Steph Ango (*Kepano*, CEO of Obsidian): **your files belong to you, and the format must outlive the software.**

> ### The BezierNotes Contract
> 1. **The single source of truth is always a valid, standard PDF (ISO 32000).** No proprietary formats or binary database silos.
> 2. **Never rasterize at import.** Vector documents remain 100% vector, rendered on demand per zoom level.
> 3. **Universal interoperability.** Ink layers are saved as native vector geometry. Notes created in BezierNotes open crisply in Adobe Acrobat, Apple Books, Google Chrome, Microsoft Edge, and mobile PDF readers.
> 4. **Frictionless local-first sync.** Store your documents directly in Google Drive, OneDrive, Nextcloud, or Syncthing. No forced proprietary cloud accounts, no sync subscriptions.

---

## 🏛️ The Three-Layer PDF Architecture

To achieve universal compatibility without sacrificing lossless digital editing, BezierNotes writes three distinct layers simultaneously into every saved PDF:

```
┌────────────────────────────────────────────────────────────────────────┐
│                        STANDARD ISO 32000 PDF                          │
├────────────────────────────────────────────────────────────────────────┤
│ Layer 1: Visual (Universal)                                            │
│   • Variable-width pressure strokes saved as filled vector ribbon      │
│     outlines (Bézier curves + non-zero winding 'f' operator).          │
│   • Crisp at 6400% zoom; zero pixelation; prints natively everywhere.  │
├────────────────────────────────────────────────────────────────────────┤
│ Layer 2: Semantic (Interoperability)                                   │
│   • Registered as standard PDF /Annot objects (/Subtype /Ink).        │
│   • Carries /AP appearance streams and centreline coordinates.         │
│   • Recognised and deletable in Acrobat, Okular, and Xodo.             │
├────────────────────────────────────────────────────────────────────────┤
│ Layer 3: Private Sidecar (Lossless Re-editing)                         │
│   • Raw high-frequency sample stream (x, y, pressure, timestamps).     │
│   • Varint-delta compressed and embedded inside an /EmbeddedFiles      │
│     stream under private /Inkw_* catalog keys.                         │
│   • Enables lossless stroke re-editing and manipulation in BezierNotes.│
└────────────────────────────────────────────────────────────────────────┘
```

---

## ✨ Core Highlights & Capabilities

### 🖋️ Ultra-Low Latency Inking Engine
- **Measured, Not Claimed:** An in-app latency HUD (`Ctrl+Shift+L`) and a CI gate that replays real pen input and fails on regressions. Device latency numbers are published only after a 240 fps camera measurement: see [docs/latency.md](docs/latency.md).
- **Dual-Canvas Wet/Dry Pipeline:** Instantaneous stylus feedback rendered on an isolated "wet" canvas without triggering DOM reflows or full-scene redraws, baked into the vector "dry" canvas upon pen lift.
- **Sub-Pixel Analogue Pressure:** High-density sampling with exponential moving average (EMA) pressure curves, user-configurable gamma response, and One-Euro temporal filtering to suppress jitter while tracking rapid handwriting.
- **$C^1$ Continuous Bézier Ribbons:** Centripetal Catmull-Rom splines generate smooth cubic Bézier ribbon outlines, eliminating the faceted, polygonal appearance of naive digital pens at high magnifications.
- **Chisel-Tip Highlighter:** Authentic calligraphic chisel marker geometry with flat horizontal bounds, vertical end caps, and true PDF `/Multiply` blend modes.
- **Precision Spatial Eraser:** Continuous AABB coordinate proximity hit-testing across all visible pages with live visual feedback.
- **Laser Pointer:** Ephemeral glowing presentation pointer with live decay for teaching, lecturing, and screen-shares.

### 📄 First-Class PDF & Notebook Workspace
- **Continuous Multi-Page Layout:** Seamless vertical document scrolling with 24pt inter-page spacing and vector paper drop shadows.
- **On-Demand Vector Tile Rasterizer:** Powered by Google's PDFium engine for high-resolution level-of-detail (LOD) tile rendering with LRU cache eviction—text remains razor-sharp at any zoom level.
- **New Digital Notebooks (`Ctrl+N`):** Instant creation of clean, vector-native digital notebooks with paper templates (blank, lined, grid).
- **Dual-Pane Split View (`Ctrl+\`):** Side-by-side study workspace—read a textbook or lecture slides in the left pane while taking handwritten notes on the right, each with independent pan and zoom.
- **Append-Only Incremental Save:** BezierNotes preserves the original PDF bytes, appending updated xref tables and objects so base documents are never corrupted in-place.
- **Local WAL Crash Durability:** A per-user, out-of-sync-folder Write-Ahead Log (`inkwell-core/src/wal.rs`) commits every stroke with immediate `fsync`, effortlessly recovering unsaved work after crashes without thrashing cloud sync folders.
- **Hierarchical Table of Contents & Bookmarks:** Recursive PDF outline extraction with collapsible tree navigation and direct page jumps.
- **Instant Page Loading:** Page boxes are read with PDFium's fast `FPDF_GetPageSizeByIndexF` API (a 33-page textbook dropped from ~765 ms to ~1.6 ms of metadata work), clean PDFs skip sidecar parsing entirely, and the next two page bitmaps are prefetched in the background so scrolling does not wait on rasterization.
- **Annotation Review & Audit (`Ctrl+Shift+A`):** Page-grouped list of every ink stroke, highlight, text note, image, signature and stamp with type filters, full-text search, click-to-jump selection, undoable delete, and one-click Markdown summary export for Obsidian, Notion or email.
- **Signature & Stamp Studio (`I`):** Draw or type a signature in a bundled handwriting face (Caveat, OFL), or drop a professional stamp (Approved, Reviewed, Draft, Confidential, Paid, Void, Received, today's Date). Marks are inserted as native PDF images, saved locally for reuse, and stay fully undoable.
- **Chrome-Free Presentation Mode (`F5`):** Fit-and-centre the active page on a black stage with auto-dimming controls, arrow-key paging, a blank-screen cut (`B`) and the laser pointer, restoring your previous zoom, pan and tool on exit.
- **Lazy Thumbnail Rail:** Thumbnails paint on demand in small frame budgets, show per-page annotation counts, render embedded images and stamps, and keep the active page scrolled into view on 100+ page notebooks.
- **High-Precision PDF Text Selection (`S`):** Character-level bounding box resolution, persistent visual highlights, and instant clipboard copy.

### 🎛️ Unified Selection, Transform & Toolsuite
- **Freeform Lasso & Move Tool (`V`):** Draw a freeform selection loop or click directly on objects, drag with live wet-canvas feedback, and resize using 8-handle bounding boxes.
- **Clipboard & Object History:** Cut (`Ctrl+X`), Copy (`Ctrl+C`), Paste (`Ctrl+V`), Duplicate (`Ctrl+D`), and Select All on active page (`Ctrl+A`) with full multi-level Undo/Redo.
- **Image Pasting & Embedding:** Paste screenshots directly from the clipboard (`Ctrl+V`), resize/reposition interactively, and embed natively as PDF image objects.
- **Interactive Sticky Notes (`T`):** Place editable text notes anywhere on the document canvas, embedded as real PDF text objects on save.
- **Geometric Shapes (`R`, `O`, `L`):** Vector rectangles, ellipses, triangles, arrows, and straight ruler lines with live preview overlays, angle/length HUDs and 15° snapping.
- **Radial Quick Menu (`Right-Click` / Barrel Button):** Stylus-friendly 6-slot floating quick action wheel for distraction-free tool switching.
- **Command Palette (`Ctrl+K` / `Ctrl+Shift+P`):** Global command search and keyboard launcher.

---

## 📥 Downloads & Releases

Pre-compiled standalone packages and installers are available directly on the **[GitHub Releases](https://github.com/nabilbinsayed/BezierNotes/releases)** page.

| Platform | Package / Format | Instructions |
|---|---|---|
| **Windows** | **Installer (`.exe`)** | Run `BezierNotes_<version>_x64-setup.exe` for desktop integration. |
| **Windows** | **Portable (`.zip`)** | Extract `inkwell-windows-x64-portable.zip` and run `Launch BezierNotes.bat`. Zero installation required. |
| **Linux (Universal)** | **AppImage (`.AppImage`)** | Download `BezierNotes_<version>_amd64.AppImage`, run `chmod +x`, and launch. |
| **Linux (Ubuntu / Debian)** | **Debian Package (`.deb`)** | Install via `sudo apt install ./BezierNotes_*.deb`. |
| **Linux (Fedora / RHEL)** | **RPM Package (`.rpm`)** | Install via `sudo dnf install ./inkwell-*.rpm`. |
| **Linux (Portable)** | **Tarball (`.tar.gz`)** | Extract `inkwell-linux-x64-portable.tar.gz` and execute `./Launch BezierNotes.sh`. |

> [!TIP]
> All pre-compiled releases include bundled PDFium dynamic libraries and cryptographic checksums (`SHA256SUMS.txt`).

### Which file do I pick?

- **Windows:** the `-setup.exe` installer. Use the portable `.zip` only if you can't install programs.
- **Linux:** the AppImage works on most distributions with no install. Use the `.deb` on Ubuntu or Debian, the `.rpm` on Fedora, or the Arch package from the AUR.

Nothing else is needed. You don't install .NET or any other runtime, and PDFium is included.

### Updating

- **From 0.3.0 on:** the app checks for updates once a day. When one is ready it shows a "Restart to install" prompt. It never restarts on its own, and it saves your open documents first.
- **From 0.2.0 or earlier:** there is no updater yet, so install the new version once by downloading it from the Releases page and running it over the old one. Your settings, colours, saved signatures and shortcuts are kept.
- **Help → Check for Updates** tells you whether updates are set up for your build.

---

## 🏛️ Architecture & Subsystem Map

```
InkWell/
├── inkwell/                      # Core Rust Workspace
│   ├── crates/inkwell-core/      # Document model, ink geometry, PDF writer & xref/object-stream reader, text shaping, WAL
│   └── crates/inkwell-pdf/       # PDFium: LOD tile rasterizer, text extraction & search, outline, damaged-file repair
├── inkwell-app/                  # Desktop Application Host (Tauri v2)
│   ├── src-tauri/                # IPC commands (commands/ by area), application state, Linux evdev stylus thread
│   └── src/                      # Frontend UI & interaction engine
│       ├── js/main.js            # Startup only
│       ├── js/app/               # Command registration, UI bindings, document loading
│       ├── js/input/             # Pointer/pen/touch and keyboard routing
│       ├── js/core/              # State store, document mutations, history, IPC bindings
│       ├── js/ink.js             # Dual-canvas wet/dry engine, One-Euro filter, Bézier ribbon generator
│       ├── js/viewport.js        # Continuous coordinate layout, split-pane transforms, zoom & pan
│       ├── js/tools/             # Pen, highlighter, eraser, lasso, shapes, sticky text, laser
│       ├── js/render/            # Compositor, PDFium tile blitter, overlays, templates
│       ├── js/workspace/         # Text selection, navigation, search drawer, scrollbar
│       └── js/ui/                # Radial menu, command palette, toast notifications, modals
├── inkwell-m0/                   # Playwright smoke test harness & synthetic CDP pen simulation
├── scripts/                      # Setup and the kill -9 save torture test
└── tools/                        # Fixture and font generators, module-boundary linter
```

---

## ⌨️ Keyboard & Stylus Shortcuts

| Tool / Action | Shortcut | Description |
|---|---|---|
| **Fountain Pen** | `P` | Pressure-sensitive analogue vector pen |
| **Highlighter** | `M` | Chisel-tip translucent rectangular highlighter |
| **Precision Eraser** | `E` | Whole-stroke eraser; click `E` again for partial vector splitting |
| **Lasso / Move Tool** | `V` | Freeform polygon loop, click-to-select, drag-to-move, 8-handle resize |
| **Smart Shapes (Hold-to-Snap)** | hold still ~0.4 s | Snap a freehand stroke into a line, rectangle, ellipse or triangle (`Esc` reverts) |
| **Rectangle Shape** | `R` | Vector rectangle shape |
| **Ellipse Shape** | `O` | Vector ellipse / circle shape |
| **Line / Ruler** | `L` | Straight ruler line segment |
| **Laser Pointer** | `K` | Ephemeral glowing presentation pointer |
| **Sticky Note** | `T` | Interactive floating keyboard text note |
| **Text Selection** | `S` | Character-level PDF text selection and copy |
| **Signature & Stamp Studio** | `I` | Draw, type or stamp a signature into the PDF |
| **Annotations & Review** | `Ctrl` + `Shift` + `A` | Audit, search, jump to and delete annotations |
| **Presentation Mode** | `F5` | Chrome-free fit-page stage; `B` blanks, `Esc` exits |
| **Pan / Hand Tool** | `H` / `Space` | Pan canvas viewport (tap Space to quick-toggle, hold to pan) |
| **Radial Quick Menu** | `Right Click` / Barrel | Stylus 6-slot floating quick action wheel |
| **Select All** | `Ctrl` + `A` | Select all strokes and objects on the active page |
| **Copy / Cut / Paste** | `Ctrl` + `C` / `X` / `V` | Standard object and clipboard screenshot operations |
| **Duplicate Selection** | `Ctrl` + `D` | Duplicate selected objects with offset |
| **Delete Selection** | `Delete` / `Backspace` | Delete currently selected objects |
| **New Notebook** | `Ctrl` + `N` | Create a fresh blank digital notebook PDF |
| **Open PDF Document** | `Ctrl` + `O` | Open an existing PDF via file picker |
| **Save Document** | `Ctrl` + `S` | Incrementally save ink layers, text, and images |
| **Export Copy** | `Ctrl` + `Shift` + `S` | Non-destructive copy with page ranges and optional flattening |
| **Command Palette** | `Ctrl` + `K` / `Ctrl` + `Shift` + `P` | Global quick search and command launcher |
| **Toggle Split View** | `Ctrl` + `\` | Toggle dual-pane side-by-side study mode |
| **Toggle Sidebar** | `Ctrl` + `B` | Open/close navigation drawer |
| **Page Thumbnails** | `Ctrl` + `G` | Open page thumbnail drawer |
| **Document Search** | `Ctrl` + `F` | Search document text with live match highlights |
| **Undo / Redo** | `Ctrl` + `Z` / `Ctrl` + `Y` | Undo or redo committed actions |
| **Fullscreen Mode** | `F11` | Toggle distraction-free full-screen stage |

---

## 🔍 Project Status & Technical Roadmap

BezierNotes is in active development with a verified baseline across all core subsystems. Here is an honest accounting of our current state and upcoming architectural milestones:

### ✅ Production-Ready & Verified
- **Vector Inking Pipeline:** High-speed wet/dry canvas separation, sub-pixel pressure curves, and $C^1$ Bézier polygon generation. Long strokes freeze into incremental `Path2D` chunks with a cached prefix bitmap, so wet-ink cost stays flat regardless of stroke length.
- **PDFium Tile Cache:** Smooth LOD on-demand tile rasterization with zero underlay rasterization on load, plus per-page offscreen `#dry` bitmaps that make panning/zooming independent of annotation count.
- **WAL Durability:** Low-overhead transaction journal in system temp storage; automatic crash recovery for committed strokes.
- **Incremental PDF Writing:** Non-destructive append-only PDF output compliant with standard readers.
- **Split-View Study Mode:** Independent pan and zoom across dual document viewports.
- **Continuous Layout & Text Selection:** Seamless multi-page scrolling, hierarchical TOC outline, and accurate character-range selection.
- **Review, Signing & Presentation:** Annotation audit drawer with Markdown export, native PDF signature/stamp insertion, and a chrome-free presentation stage.
- **Smart Ink & Precision Erasing:** 380 ms hold-to-snap recognition for lines, rectangles, ellipses and triangles, plus a dual-mode eraser that splits strokes into true vector fragments.
- **Smart PDF Export & Cloud-Sync Guard:** Export all/annotated/current/custom page ranges as editable or flattened read-only vector PDFs, and get a non-destructive reload banner when a synced file changes underneath the session.
- **Lossless Media Round-Trip:** Ink strokes, sticky notes and pasted images all round-trip through the embedded Layer 3 sidecar, so re-opening a saved document restores fully editable objects.
- **Conflict-Copy Merge:** When Google Drive, Dropbox, OneDrive, Syncthing or Nextcloud forks a notebook edited on two machines, BezierNotes finds the copy next to it and merges both in one step: ink, notes, images and bookmarks from either side are kept, deletions are honoured, and a note edited on both sides shows both versions to choose from. The merge is one undo step, the copy can then go to the Trash, and `beziernotes merge a.pdf b.pdf -o out.pdf` does the same from the command line. A file that changed on disk under an open session can be merged the same way instead of choosing one version.
- **Sync Metadata (schema 2):** Every saved object carries a Lamport clock and this device's id, deletions leave tombstones, and pages have stable ids and order keys: the groundwork for merging cloud conflict copies. The extra data is added so that older BezierNotes builds still open these files with every stroke intact; they only drop the clocks when they save, and the next save in a newer build stamps the objects again.

### 🚧 In Active Development / Next Up
1. **Parametric Vector Shapes:**
   - Upgrade shape tools from high-density stroke approximations into first-class parametric geometric entities with editable corner radiuses, endpoints, and stroke weights.
2. **AcroForm Field Filling:**
   - Existing form widgets render (and can be flattened) correctly, but BezierNotes does not yet let you type into them as a form-aware editor would.
3. **Future Research (Infinite Canvas):**
   - The primary focus is rock-solid stability for the paginated digital notebook workflow. True unbounded spatial whiteboards with automatic PDF page tiling remain on the long-term exploratory roadmap.

---

## 🚀 Quick Start

### Prerequisites
1. **Rust Toolchain**: `rustc` and `cargo` (1.75+)
2. **Node.js**: `node` (v18+) and `npm`
3. **PDFium**: `pdfium.dll` / `libpdfium.so` / `libpdfium.dylib` (bundled or discoverable on `PATH`)

### Running on Windows
```powershell
# Run using the desktop launcher:
.\Launch BezierNotes.bat

# Or run directly via Cargo:
cd inkwell-app/src-tauri
cargo run
```

### Running on Linux
```bash
# Execute desktop launcher (Wayland / X11):
./Launch\ BezierNotes.sh

# Or run directly via Cargo:
cd inkwell-app/src-tauri
cargo run
```

---

## 🧪 Verification & Test Suite

BezierNotes enforces strict quality assurance across its native systems code:

```bash
# 1. Run all Rust Core, Geometry, WAL, Outline, and PDFium tests
cd inkwell
cargo test --workspace -- --test-threads=1

# 2. Verify clean Clippy analysis across the entire workspace
cd inkwell
cargo clippy --all-targets

# 3. Run production desktop frontend smoke suite
cd inkwell-app
py -3 test_app_smoke.py     # 154 desktop checks
```

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
