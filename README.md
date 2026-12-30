<div align="center">

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="inkwell-app/src/assets/logo-dark.svg" />
  <img src="inkwell-app/src/assets/logo-light.svg" width="84" height="84" alt="BezierNotes Logo" />
</picture>

# BezierNotes

<p align="center">
  <strong>A PDF-first digital notebook and vector ink annotator built on <a href="https://stephango.com/file-over-app">File over App</a>.</strong><br />
  Engineered for pen tablets, touchscreens, and local-first study workflows — zero proprietary formats, zero cloud lock-in.
</p>

<p align="center">
  <a href="#downloads--releases"><strong>Download</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#why-beziernotes">Why BezierNotes</a>
  &nbsp;&middot;&nbsp;
  <a href="#how-it-works-the-three-layer-pdf-architecture">Architecture</a>
  &nbsp;&middot;&nbsp;
  <a href="#capabilities">Capabilities</a>
  &nbsp;&middot;&nbsp;
  <a href="#headless-cli-beziernotes">CLI</a>
  &nbsp;&middot;&nbsp;
  <a href="#building-from-source">Build from Source</a>
</p>

<p align="center">
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/release-v0.8.0-C99A32?style=flat&labelColor=18181C" alt="Version 0.8.0" /></a>
  <a href="#downloads--releases"><img src="https://img.shields.io/badge/platforms-Windows%20%7C%20Linux-3A3A42?style=flat&labelColor=18181C" alt="Windows and Linux" /></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-1.75%2B-3A3A42?style=flat&labelColor=18181C&logo=rust&logoColor=D4D4D8" alt="Rust 1.75+" /></a>
  <a href="https://tauri.app/"><img src="https://img.shields.io/badge/Tauri-v2-3A3A42?style=flat&labelColor=18181C&logo=tauri&logoColor=D4D4D8" alt="Tauri v2" /></a>
  <a href="https://pdfium.googlesource.com/pdfium/"><img src="https://img.shields.io/badge/PDFium-vector-3A3A42?style=flat&labelColor=18181C" alt="PDFium Native Vector" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPLv3-3A3A42?style=flat&labelColor=18181C" alt="GPLv3 License" /></a>
</p>

<br />

<img src="docs/assets/workspace.png" alt="BezierNotes Workspace — Light Theme" width="100%" />

</div>

---

## Workspace Gallery

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/handwritten-notes.png" alt="Real handwritten calculus notes on grid paper in dark mode" />
      <br /><sub><strong>Natural Pressure Ink (Dark Theme)</strong> — Real handwritten calculus worked directly on a grid notebook sheet with variable-width Bézier ink, 1-click theme toggle, and zero commit-snap.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/split-view.png" alt="Dual-pane split view in dark mode" />
      <br /><sub><strong>Dual-Pane Split View (Dark Theme)</strong> — Read a paper on one side while taking ruled vector notes on the other, with independent zoom and a draggable divider.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/outline-drawer.png" alt="Document outline navigation drawer" />
      <br /><sub><strong>Document Outline &amp; Multi-Tab Cardstock</strong> — Jump across sections with hierarchical TOC navigation and per-document cardstock tabs.</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/radial-menu.png" width="75%" alt="Stylus radial quick menu in dark theme" />
      <br /><sub><strong>Stylus Radial Quick Menu</strong> — One-click barrel-button tool wheel built for indirect pen tablets and touchscreens.</sub>
    </td>
  </tr>
</table>

---

## Why BezierNotes

Most note-taking and PDF annotation tools force a bad trade-off:

- **Container lock-in and fragile sidecars:** Notes get trapped in proprietary databases, paid cloud silos, or sidecar files (`.xopp`, `.rnote`, `.one`) that break the moment you move, rename, or sync a PDF.
- **Destructive import:** Many apps rasterize vector PDFs into bitmaps on import, ruining text sharpness when zoomed in.
- **Poor pen-tablet ergonomics:** Indirect screenless tablets (Huion, Wacom) and desktop study workflows (reading a textbook while taking handwritten notes, inserting blank pages mid-lecture) are treated as an afterthought.
- **Sync fragility:** Editing a notebook on two devices in Drive, OneDrive, Dropbox, or Syncthing silently overwrites work or leaves unmergeable conflict copies.

BezierNotes is built around three core commitments:

### 1. File Over App — Standard PDFs Only
Inspired by Steph Ango's [*"File over App"*](https://stephango.com/file-over-app) principle, your files belong to you and must outlive the software that created them.
- **Single source of truth:** Every notebook and annotated document is a valid, standard ISO 32000 PDF. No proprietary containers, ever.
- **Never rasterize at import:** Base PDFs stay 100% vector and are rendered on demand per zoom level.
- **Append-only incremental saves:** Original PDF bytes are preserved untouched (even across native page insertions, deletions, rotations, and reorders). You can also recover the clean unannotated source at any time with **Export Original**.
- **Universal interoperability and graceful fallback:** Ink opens crisply in Adobe Acrobat, Chrome, Edge, Preview, Okular, and mobile readers. If another tool strips BezierNotes' private sidecar, BezierNotes reconstructs editable strokes from the standard `/InkList` annotations rather than failing.

### 2. Built for Real Study and Pen-Tablet Workflows
- **Screenless tablet and touchscreen ready:** Built with indirect pen tablets (like the Huion H640P and Wacom tablets) as first-class hardware — including normalized **pane-locked tablet area mapping**, per-user **pressure sensitivity gamma curves**, native Linux `evdev` stylus input (with touchpad rejection), palm rejection, and pinch-to-zoom.
- **Side-by-side study workspace:** Dual-pane split view (`Ctrl+\`) lets you read a textbook or slides in one pane while taking handwritten notes in the other, each with independent pan and zoom.
- **Mid-lecture flexibility:** Insert blank, lined, or grid pages directly into any PDF, rotate or reorder pages incrementally, or drop in an **infinite canvas sheet** that materialises cleanly into standard PDF pages on save.

### 3. Local-First and Conflict-Resilient Sync
- **Use any folder sync you already trust:** Keep your PDFs in Google Drive, OneDrive, Dropbox, Nextcloud, or Syncthing — no accounts, no sync subscriptions.
- **Crash-safe local WAL:** Every stroke, note, image, and page edit is committed to a per-user Write-Ahead Log stored outside your sync folders (`$XDG_STATE_HOME` on Linux, `%LOCALAPPDATA%\BezierNotes\wal` on Windows), preventing cloud sync thrashing while recovering unsaved work after a crash.
- **Automatic CRDT conflict-copy merge:** Every saved object carries a Lamport clock, device ID, and deletion tombstones (Sidecar v2). When cloud sync forks a notebook edited on two machines, BezierNotes detects the conflict copy, merges both sides in one undoable step (keeping ink, notes, images, and bookmarks from both while honouring deletions), and handles on-disk changes under an open session without forcing you to discard work.

---

## How It Works: The Three-Layer PDF Architecture

To deliver universal PDF compatibility without giving up lossless re-editing, every saved file carries three synchronized layers inside a single standard PDF:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                         STANDARD ISO 32000 PDF                          │
├─────────────────────────────────────────────────────────────────────────┤
│ Layer 1: Visual (Universal)                                             │
│   • Variable-width pressure strokes written as filled vector ribbon     │
│     outlines (C¹ cubic Bézier curves + non-zero winding 'f' operator).  │
│   • Sharp at 6400% zoom; zero pixelation; prints natively everywhere.   │
├─────────────────────────────────────────────────────────────────────────┤
│ Layer 2: Semantic (Interoperable)                                       │
│   • Standard PDF /Annot objects (/Subtype /Ink, /Square, /Circle,       │
│     /Line, /Polygon, /PolyLine, /FreeText, /Highlight, etc.).           │
│   • Carries /AP appearance streams and /InkList centrelines so other    │
│     readers can view, search, and delete annotations—and BezierNotes    │
│     can recover editable ink even if Layer 3 is stripped.               │
├─────────────────────────────────────────────────────────────────────────┤
│ Layer 3: Private Sidecar (Lossless Re-editing & Merge)                  │
│   • Raw (x, y, pressure, t) samples, user layers, infinite-canvas       │
│     coordinates, and Sidecar v2 CRDT clocks/tombstones.                 │
│   • Flate-compressed JSON + compact binary IWSC stroke stream stored    │
│     in /EmbeddedFiles with a /Inkw_Doc catalog fast-path pointer.       │
│   • Version-gated: older builds open newer sidecars read-only rather    │
│     than silently overwriting unknown data.                             │
└─────────────────────────────────────────────────────────────────────────┘
```

For the full format specification, degradation contract, and save mechanics, see [SPEC.md](SPEC.md).

---

## Capabilities

### Inking and Vector Tools
- **Dual-canvas wet/dry pipeline:** Live pen strokes render on an isolated wet canvas with $O(1)$ incremental `Path2D` chunking (long strokes stay flat in per-frame cost), then bake into per-page offscreen dry caches so panning and zooming stay smooth regardless of stroke count.
- **Analogue pressure and smoothing:** One-Euro temporal filtering, responsive Streamline smoothing, configurable pressure gamma curves, and centripetal Catmull-Rom $C^1$ Bézier ribbon outlines.
- **Chisel-tip highlighter:** True calligraphic rectangular marker geometry rendered with PDF `/Multiply` blend modes so underlying text stays crisp.
- **Dual-mode vector eraser (`E`):** Switch between whole-stroke erasing and a partial vector eraser that splits strokes into exact vector fragments around the eraser disc in a single undoable transaction.
- **Hold-to-snap smart shapes and native parametric shapes (`R`, `O`, `L`):** Pause briefly (~380 ms) to snap freehand strokes into clean lines, rectangles, ellipses, or triangles (`Esc` reverts), or draw native PDF parametric annotations (`/Square`, `/Circle`, `/Line`, `/Polygon`, `/PolyLine`) with editable handles, fill/stroke colors, and 15° angle snapping.
- **User-visible layers:** Organize ink, highlights, and notes into toggleable, lockable layers persisted in the PDF sidecar.
- **Unified lasso, transform, and Obsidian/LaTeX clipping (`V`):** Freeform polygon selection, Shift-click multi-select, 8-handle resize, cut/copy/paste/duplicate, and lossless SVG/PNG export of selected regions.
- **Laser pointer (`K`):** Ephemeral glowing pointer with smooth decay for teaching and screen-shares.

### PDF, Study, and Document Workspace
- **Instant document open and LOD vector rendering:** Fast page-box metadata loading (`FPDF_GetPageSizeByIndexF`), marker-gated sidecar checks, background adjacent-page prefetch, and an on-demand PDFium tile rasterizer with LRU caching.
- **Dual-pane split view (`Ctrl+\`):** Side-by-side workspace with draggable divider, independent pan/zoom per pane, and pane-locked tablet mapping.
- **Native incremental page management:** Insert blank/lined/grid pages, duplicate, rotate, reorder, or delete pages as native incremental PDF updates without rewriting the original file prefix.
- **Infinite canvas sheets:** Unbounded dotted or ruled sheets with full undo/redo that materialise into ordinary tiled PDF pages when saved or exported.
- **Precision text selection and markup (`S`):** Character-level PDF text selection across pages, clipboard copy, full-text search (`Ctrl+F`), clickable PDF links, and persistent highlight/underline/strikethrough markup annotations.
- **Interactive AcroForm filling:** Fill text fields, checkboxes, radio buttons, and dropdown/choice widgets directly on the page (in single or split view) and persist values to the PDF.
- **Unicode vector text notes (`T`):** Editable floating text notes saved as real PDF text objects with glyph-shaped vector appearance streams supporting Latin, Cyrillic, Bangla, and emoji across external readers.
- **Images, signatures, and stamps (`I`):** Paste clipboard screenshots (`Ctrl+V`) or insert drawn/typed signatures (bundled Caveat font) and reusable stamps (Approved, Reviewed, Draft, Confidential, Paid, Void, Received, Date) as native PDF images.
- **Annotation review and audit (`Ctrl+Shift+A`):** Page-grouped, filterable, searchable list of every annotation with click-to-jump, undoable delete, and one-click Markdown summary export.
- **Reading and presentation modes:** Dark and Sepia PDF reading modes, password-protected PDF support, recent files list, lazy virtualized thumbnail rail, hierarchical TOC outline, print view, and chrome-free **Presentation Mode** (`F5`, blank screen `B`, laser pointer).
- **Smart non-destructive export (`Ctrl+Shift+S`):** Export all, annotated-only, current, or custom page ranges as editable PDFs, flattened read-only vector PDFs, or **Export Original** to extract the unannotated base document.

### Measured Latency and Durability
- **Measured, not claimed:** Press `Ctrl+Shift+L` for the live in-app Latency HUD (tracking input-to-draw, input-to-present, draw cost, frame times, and Linux `evdev` IPC delay), backed by a headless CI latency regression gate. End-to-end device numbers are only published once verified with a 240 fps camera; see [docs/latency.md](docs/latency.md).
- **Hardened against hostile files and crashes:** Bounds-checked PDF parser, torn-WAL tail auto-repair with visible recovery warnings, policy-driven autosave, safe-close prompts, and automatic cross-document isolation so late background tasks never land in the wrong file.

---

## Downloads & Releases

Pre-compiled installers and portable packages for **Linux (x64)** and **Windows (x64)** are shipping now on **[GitHub Releases](https://github.com/nabilbinsayed/BezierNotes/releases)** (signed macOS releases are planned; macOS users can build from source today). All releases bundle PDFium and ship with `SHA256SUMS.txt` checksums — no separate runtime (such as .NET) is required.

| Platform | Package | Notes |
|---|---|---|
| **Windows (x64)** | **Installer (`-setup.exe`)** | Recommended. Desktop integration and `.pdf` file association. |
| **Windows (x64)** | **Portable (`.zip`)** | Extract and run `Launch BezierNotes.bat`. No installation needed. |
| **Linux (x64)** | **AppImage (`.AppImage`)** | Works across distributions; `chmod +x` and run. Supports in-app updates. |
| **Linux (Ubuntu / Debian)** | **Debian Package (`.deb`)** | `sudo apt install ./BezierNotes_*.deb` (includes `qpdf`). |
| **Linux (Fedora / RHEL)** | **RPM Package (`.rpm`)** | `sudo dnf install ./BezierNotes-*.rpm` (includes `qpdf`). |
| **Linux (Arch / Omarchy)** | **`PKGBUILD` / Local Build** | Attached `beziernotes-bin` `PKGBUILD`, `packaging/aur/`, or `./build_omarchy.sh`. |
| **Linux (Portable)** | **Tarball (`.tar.gz`)** | Extract and run `./Launch BezierNotes.sh`. |
| **macOS** | **Planned / Build from source** | Notarized `.dmg` / `.app` releases are planned; build from source today via [Building from Source](#building-from-source). |

### Let your agent install it

Point your coding agent to [GitHub Releases](https://github.com/nabilbinsayed/BezierNotes/releases/latest) and tell it to install the latest version for your operating system, or give it this prompt:

```text
Install the latest release of BezierNotes for my operating system from https://github.com/nabilbinsayed/BezierNotes/releases/latest
```

### Linux Installation

> A formatted, copy-friendly version of this guide is also available on the product page at **[beziernotes.site/install/linux/](https://beziernotes.site/install/linux/)**.

Download the package for your distribution from **[GitHub Releases](https://github.com/nabilbinsayed/BezierNotes/releases/latest)** (all examples below use `0.8.0` — replace with the latest version if newer).

#### 1. AppImage (Recommended — universal x86_64)

Works on Ubuntu, Debian, Fedora, Arch, openSUSE, and most other x86_64 distributions, and is the **only Linux format that supports in-app auto-updates**.

```bash
chmod +x BezierNotes_0.8.0_amd64.AppImage
./BezierNotes_0.8.0_amd64.AppImage
```

If it refuses to start because **FUSE 2** is not installed on a newer distribution:

```bash
# Ubuntu 24.04+
sudo apt install libfuse2t64

# Debian 12 / Ubuntu 22.04
sudo apt install libfuse2

# Arch Linux / Omarchy
sudo pacman -S fuse2

# Fedora / RHEL
sudo dnf install fuse-libs
```

Or run the AppImage without installing FUSE:

```bash
./BezierNotes_0.8.0_amd64.AppImage --appimage-extract-and-run
```

> **Tip:** To launch from your desktop menu with an icon and `.pdf` association, use a tool like [Gear Lever](https://github.com/mijorus/gearlever) or AppImageLauncher, or choose a native package (`.deb`, `.rpm`, or Arch `PKGBUILD`) below.

#### 2. Ubuntu / Debian / Linux Mint / Pop!_OS (`.deb`)

`apt` automatically installs the required runtime dependencies (`libwebkit2gtk-4.1-0`, `libgtk-3-0`, `libayatana-appindicator3-1`, and `qpdf`) and registers the `.pdf` file association:

```bash
sudo apt install ./BezierNotes_0.8.0_amd64.deb
```

#### 3. Fedora / RHEL / CentOS (`.rpm`)

`dnf` automatically installs the required runtime dependencies (`webkit2gtk4.1`, `gtk3`, and `qpdf`) and registers the `.pdf` file association:

```bash
sudo dnf install ./BezierNotes-0.8.0-1.x86_64.rpm
```

To build `.rpm` and `.AppImage` packages locally on Fedora instead, run `./build_fedora.sh` from a clone of this repository.

#### 4. Arch Linux / Omarchy (`PKGBUILD` or local build)

Each GitHub release attaches a `PKGBUILD` for `beziernotes-bin` (generated from [`packaging/aur/PKGBUILD.in`](packaging/aur/PKGBUILD.in)) that installs the AppImage to `/opt/beziernotes/BezierNotes.AppImage`, symlinks `/usr/bin/beziernotes`, and sets up the desktop entry and icon (`depends`: `webkit2gtk-4.1`, `gtk3`, `fuse2`; `optdepends`: `qpdf`):

```bash
# Download PKGBUILD from the latest release into an empty directory, then:
mkdir -p beziernotes-bin && mv PKGBUILD beziernotes-bin/
cd beziernotes-bin
makepkg -si
```

To build and install locally on Arch / Omarchy instead, run `./build_omarchy.sh` from a clone of this repository (installs to `~/.local/lib/beziernotes`, creates `~/.local/bin/beziernotes` and a desktop entry, and optionally adds the Hyprland full-opacity window rule).

#### 5. Portable Tarball (`.tar.gz`)

No package manager installation needed. The archive bundles `beziernotes` and `libpdfium.so`; your system still needs GTK 3 and WebKit2GTK 4.1 (`libwebkit2gtk-4.1-0` on Debian/Ubuntu, `webkit2gtk4.1` on Fedora, `webkit2gtk-4.1` on Arch):

```bash
tar -xzf inkwell-linux-x64-portable.tar.gz
cd inkwell-linux-x64-portable
./Launch\ BezierNotes.sh
```

#### Verify Download Integrity

Download `SHA256SUMS.txt` from the same release page into the folder containing your download, then verify:

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
```

Expected output for the file you downloaded: `<filename>: OK`.

#### Password-Protected PDFs (`qpdf`)

`.deb` and `.rpm` packages install `qpdf` automatically. On **AppImage**, **Portable**, and **Arch / Omarchy**, install `qpdf` if you want to save encrypted / password-protected PDFs or compact repacked documents:

```bash
# Arch Linux / Omarchy
sudo pacman -S qpdf

# Ubuntu / Debian / Mint / Pop!_OS
sudo apt install qpdf

# Fedora / RHEL
sudo dnf install qpdf

# openSUSE
sudo zypper install qpdf
```

#### Graphics Tablet & Stylus Permissions (Optional Low-Latency `evdev`)

BezierNotes works **out of the box** via WebKit PointerEvents with no extra permissions.

For optional direct kernel **`evdev` hardware stylus streaming** (lower latency on Huion, Wacom, XP-Pen, and similar tablets), add a **tablet-specific udev rule** with `TAG+="uaccess"` so only your active desktop session gets access to that tablet — avoid adding your user to the global `input` group, which grants every process running as you read access to all keyboards and input devices.

1. Find your tablet's vendor and product IDs:
   ```bash
   lsusb
   ```
   Look for a line like `ID 256c:006d` (here `VVVV` = `256c`, `PPPP` = `006d`).
2. Create `/etc/udev/rules.d/70-beziernotes-tablet.rules` (replace `VVVV` and `PPPP`):
   ```udev
   SUBSYSTEM=="input", ATTRS{idVendor}=="VVVV", ATTRS{idProduct}=="PPPP", TAG+="uaccess"
   ```
3. Reload rules and replug your tablet:
   ```bash
   sudo udevadm control --reload-rules && sudo udevadm trigger
   ```

When active, the in-app Latency HUD (`Ctrl+Shift+L`) displays an `evdev → IPC` row.

#### Wayland, X11, File Dialogs & Hyprland

- BezierNotes automatically sets `GDK_BACKEND=wayland,x11` (native Wayland with X11 fallback) and `GTK_USE_PORTAL=1` (native XDG Desktop Portal file dialogs, falling back to GTK3 if no portal is running).
- If you hit a compositor or file-dialog quirk, override either variable at launch:
  ```bash
  GDK_BACKEND=x11 beziernotes
  GTK_USE_PORTAL=0 beziernotes
  ```
- **Hyprland / Omarchy opacity rule:** If your compositor applies default transparency to app windows, add a full-opacity rule (for example in `~/.config/hypr/hyprland.lua`):
  ```lua
  -- BezierNotes PDF-Native Ink Annotator
  o.window("^(BezierNotes|beziernotes|Inkwell|inkwell-app|dev\\.inkwell\\.app)$", { tag = "-default-opacity", opacity = "1.0 1.0" })
  ```

#### Linux File Locations & Uninstalling

| Data | Location |
|---|---|
| **WAL crash-recovery journal** | `$XDG_STATE_HOME/inkwell/wal` (default: `~/.local/state/inkwell/wal`) |
| **Rotating diagnostic logs** | `$XDG_STATE_HOME/beziernotes/logs` (default: `~/.local/state/beziernotes/logs`) |
| **App identifier (settings/storage)** | `dev.inkwell.app` (preserved permanently across upgrades) |

- **AppImage:** Delete the `.AppImage` file.
- **Portable tarball:** Delete the extracted `inkwell-linux-x64-portable` directory.
- **Debian / Ubuntu (`.deb`):** Find the exact package name with `dpkg -l | grep -i bezier`, then run `sudo apt remove <package-name>`.
- **Fedora / RHEL (`.rpm`):** Find the exact package name with `rpm -qa | grep -i bezier`, then run `sudo dnf remove <package-name>`.
- **Arch / Omarchy (`PKGBUILD`):** `sudo pacman -R beziernotes-bin`.
- **Arch / Omarchy (`./build_omarchy.sh`):** Remove `~/.local/bin/beziernotes`, `~/.local/lib/beziernotes`, `~/.local/share/applications/dev.inkwell.app.desktop`, and `~/.local/share/icons/hicolor/*/apps/dev.inkwell.app.png`.

### Updating
- **From v0.3.0 onward:** On Windows and Linux AppImage, BezierNotes checks for updates daily and prompts to restart when an update is ready. It never restarts unattended and saves open work first. You can also check manually via **Help → Check for Updates**.
- **Linux `.deb`, `.rpm`, Arch `PKGBUILD`, Portable, and local builds:** In-app self-update is intentionally disabled because package managers own those installs. Update by installing the newer `.deb`/`.rpm`, rebuilding the updated `PKGBUILD`, or downloading the newer tarball.
- **From v0.2.0 or earlier:** Download and install the latest release over your existing copy. Settings, colors, saved signatures, and keymaps are preserved.

---

## Headless CLI (`beziernotes`)

The core Rust crate also builds a standalone CLI for scripting, validation, CI pipelines, and resolving cloud conflict copies from the terminal:

```bash
# Inspect page counts, sidecar schema/generation, object counts, and peer devices
beziernotes info notebook.pdf

# Validate PDF structure and BezierNotes sidecar integrity
beziernotes validate notebook.pdf

# Export a copy (optionally flattened into read-only vector PDF)
beziernotes export notebook.pdf -o handout.pdf --flatten

# CRDT union-merge two conflict copies of the same notebook
beziernotes merge notes.pdf "notes (conflicted copy).pdf" -o notes-merged.pdf
```

When running from source, invoke it via `cargo run -p inkwell-core --bin beziernotes -- <subcommand>`.

---

## Keyboard & Stylus Shortcuts

Every user-facing action is a named command accessible from the **Command Palette** (`Ctrl+K` / `Ctrl+Shift+P`), the stylus-friendly **Radial Quick Menu** (`Right-Click` or barrel button), and a **customizable file-backed JSON keymap** (with Import/Export in Settings).

<details>
<summary><strong>View full default keyboard &amp; stylus shortcuts</strong></summary>

| Action | Default Shortcut | Notes |
|---|---|---|
| **Fountain Pen** | `P` | Pressure-sensitive vector pen |
| **Highlighter** | `M` | Chisel-tip `/Multiply` highlighter |
| **Precision Eraser** | `E` | Whole-stroke; press `E` again for partial vector splitting |
| **Lasso / Move** | `V` | Freeform select, Shift-select, drag, 8-handle resize |
| **Smart Shape Snap** | Hold still ~0.4 s | Snaps freehand stroke to line, rect, ellipse, or triangle (`Esc` reverts) |
| **Rectangle / Ellipse / Line** | `R` / `O` / `L` | Parametric vector shapes (15° snap supported) |
| **Laser Pointer** | `K` | Ephemeral glowing presentation pointer |
| **Sticky Text Note** | `T` | Editable Unicode vector text note |
| **Text Selection** | `S` | Character-level PDF text selection and markup |
| **Signature & Stamp Studio** | `I` | Draw, type, or stamp signatures into the PDF |
| **Pan / Hand Tool** | `H` / `Space` | Tap `Space` to quick-toggle previous tool; hold `Space` to pan |
| **Radial Quick Menu** | `Right-Click` / Barrel | 6-slot floating stylus tool wheel |
| **Annotations & Review** | `Ctrl+Shift+A` | Filter, search, jump, delete, or export Markdown summary |
| **Presentation Mode** | `F5` | Chrome-free stage (`B` blanks screen, `Esc` exits) |
| **Ink Latency HUD** | `Ctrl+Shift+L` | Live frame, draw, and `evdev` latency telemetry |
| **Command Palette** | `Ctrl+K` / `Ctrl+Shift+P` | Search and run any command |
| **Toggle Split View** | `Ctrl+\` | Dual-pane side-by-side workspace |
| **Toggle Sidebar / Thumbnails** | `Ctrl+B` / `Ctrl+G` | Navigation outline / page thumbnail rail |
| **Document Search** | `Ctrl+F` | Full-text search with live highlights |
| **New / Open / Save** | `Ctrl+N` / `Ctrl+O` / `Ctrl+S` | New notebook, open PDF, incremental save |
| **Export Copy** | `Ctrl+Shift+S` | Page ranges, annotated-only, flattened, or original |
| **Select All / Duplicate** | `Ctrl+A` / `Ctrl+D` | Active page selection / offset duplicate |
| **Cut / Copy / Paste** | `Ctrl+X` / `Ctrl+C` / `Ctrl+V` | Objects, PDF text, and clipboard screenshots |
| **Delete Selection** | `Delete` / `Backspace` | Remove selected objects |
| **Undo / Redo** | `Ctrl+Z` / `Ctrl+Y` | Multi-level transactional history |
| **Fullscreen** | `F11` | Toggle fullscreen window |

</details>

---

## Project Status & Roadmap

**Current status: `v0.8.0` — public-ready daily-driver release with 67% lower peak RAM (~315 MiB) and stutter-free scroll/pinch, zero-configuration Linux GTK3/Wayland stylus pressure, atomic crash-recovery auto-restore, split-view dual `Ctrl+S` save & dark-PDF highlighting, and 24×24 HiDPI tool cursors.**

All core subsystems through Milestone M8 (Plans 001–113) are implemented and verified by automated Rust, PDF conformance, crash-torture, latency, and desktop smoke suites:

- **Shipped and verified:** Vector wet/dry inking pipeline, PDFium LOD tile cache, three-layer PDF format with native xref-stream incremental saves and bounded file growth, native incremental page edits, Sidecar v2 CRDT conflict-copy merge, crash-safe per-user WAL with torn-tail repair, `/InkList` fallback recovery, user-visible layers, parametric PDF vector shapes, AcroForm field filling, infinite canvas sheets, Unicode vector text notes, dual-pane split view, tablet area mapping and pressure gamma, annotation review, signature studio, presentation mode, file-backed customizable keymaps, and the `beziernotes` headless CLI.

### What's Next (Toward v1.0 and Beyond)
1. **Real-device 240 fps latency measurements:** Populate the verified hardware table in [docs/latency.md](docs/latency.md) across Huion, Wacom, and active-pen touchscreens on Windows and Linux.
2. **Large-PDF profiling:** Deep memory and pan/zoom profiling on multi-hundred-page textbooks to eliminate remaining edge-case frame spikes.
3. **Signed macOS releases:** First-class notarized `.dmg` / `.app` release builds alongside Windows and Linux.
4. **Long-term — Mobile companion:** Android and iOS view + light annotation companion built on the same `inkwell-core` PDF format.

---

## Architecture & Subsystem Map

The repository keeps the original `inkwell` crate and directory prefix while shipping under the **BezierNotes** product name:

```text
InkWell/
├── Cargo.toml                    # Unified Root Cargo Workspace
├── inkwell/                      # Core Rust Crates
│   ├── crates/inkwell-core/      # Document model, ink geometry (One-Euro, RDP, Bézier ribbons),
│   │                             # byte-level PDF reader & xref-stream incremental writer,
│   │                             # Sidecar v2 codec (Flate JSON + IWSC), CRDT merge, AcroForms, shapes,
│   │                             # Unicode glyph shaping, WAL engine, spatial index, `beziernotes` CLI
│   └── crates/inkwell-pdf/       # PDFium integration: damaged-PDF repair normalisation, outline tree,
│                                 # text/link extraction & search
├── inkwell-app/                  # Desktop Application Host (Tauri v2)
│   ├── src-tauri/                # Modular IPC commands (commands/ by domain, PDFium tile rasterizer),
│   │                             # AppState (multi-tab sessions), Linux evdev stylus thread (`stylus_linux.rs`)
│   └── src/                      # Vanilla ES modular frontend (strict layer boundaries)
│       ├── js/main.js            # Startup coordination only
│       ├── js/app/               # Command registry, UI bindings, document loading, journal sync, updates
│       ├── js/input/             # Pointer/pen/touch routing, tablet pane mapping, keyboard/spring keys
│       ├── js/core/              # Reactive state, sessions, document mutations, history, clipboard, IPC, shape model
│       ├── js/tools/             # Pen, highlighter, eraser, lasso, shapes, text notes, laser
│       ├── js/render/            # Compositor, PDFium tile blitter, wet/dry ink, overlays, templates
│       ├── js/workspace/         # Viewport, text selection, search, outline, thumbnails, bookmarks, forms
│       └── js/ui/                # Toolbar, drawers, radial menu, command palette, modals, merge/export UI
├── scripts/                      # Pinned PDFium fetcher, kill -9 save torture test, release tooling
├── tools/                        # Module-boundary linter, PDFium lockfile, fixture generators
└── docs/                         # Latency methodology & release engineering guides
```

---

## Building from Source

### Prerequisites
- **Rust toolchain:** `rustc` and `cargo` 1.75+ (pinned via `rust-toolchain.toml`)
- **Node.js:** v18+ (for tests, typechecking, and boundary linting; no frontend bundler step is required)
- **Linux system libraries:**

```bash
# Ubuntu / Debian
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libevdev-dev qpdf

# Fedora / RHEL
sudo dnf install webkit2gtk4.1-devel gtk3-devel libayatana-appindicator-gtk3-devel \
  librsvg2-devel openssl-devel libevdev-devel libxdo-devel file-devel \
  rpm-build gcc gcc-c++ make curl wget tar nodejs npm qpdf

# Arch Linux / Omarchy
sudo pacman -S --needed base-devel webkit2gtk-4.1 gtk3 libsoup3 openssl \
  curl cairo pango python qpdf
```

- **PDFium:** Fetch the SHA-256-pinned library for your platform before building:

```bash
# Linux x64 (extracts lib/libpdfium.so; copy to bin/ for Launch BezierNotes.sh)
./scripts/fetch_pdfium.sh linux-x64 .
mkdir -p bin && cp lib/libpdfium.so bin/libpdfium.so

# Windows x64 (use win-x64; mac-arm64 / mac-x64 for macOS)
```

### Run Locally

```bash
# From repository root (Linux / macOS / Windows)
cargo run -p inkwell-app

# Or use the convenience launchers on Linux / Windows:
./Launch\ BezierNotes.sh
# .\Launch BezierNotes.bat
```

---

## Verification & Test Suite

BezierNotes gates changes across core Rust tests, strict PDF conformance, crash torture, latency regression, and desktop smoke checks:

```bash
# Rust workspace tests (320 tests + 1 doc-test: 217 core/pdf + 103 app) & clippy
cargo test --workspace -- --test-threads=1
cargo clippy --workspace --all-targets -- -D warnings

# QA-bridge feature tests (105 app tests) & clippy
cargo test -p inkwell-app --features qa-bridge -- --test-threads=1
cargo clippy -p inkwell-app --features qa-bridge --all-targets -- -D warnings

# Frontend JS lint/typecheck (incl. strict core/), unit tests (39 tests), and boundary linter
cd inkwell-app && npm run lint:ci && cd ..
node --test inkwell-app/tests/*.test.mjs
node tools/lint_boundaries.js

# Desktop smoke suite (251 checks) & ink latency CI gate
cd inkwell-app
npm test
python3 test_latency.py --self-test && python3 test_latency.py

# Strict PDF conformance (requires qpdf, Ghostscript, PDFium) & kill -9 crash torture
cd ..
BEZIER_CONFORMANCE_STRICT=1 cargo test -p inkwell-pdf --test conformance --test render_diff
./scripts/torture_save.sh 200
```

---

## Further Documentation

- [SPEC.md](SPEC.md) — Technical specification, three-layer PDF format, and non-negotiables
- [PROJECT.md](PROJECT.md) — Milestone history, feature inventory, and interface contracts
- [CHANGELOG.md](CHANGELOG.md) — Release history
- [docs/latency.md](docs/latency.md) — Camera latency measurement protocol and CI regression gate
- [docs/release.md](docs/release.md) — Release engineering and version management
- [AGENTS.md](AGENTS.md) — Repository rules and verification commands for contributors and coding agents

---

## License

BezierNotes is free, copyleft open-source software licensed under the [GNU General Public License v3.0 (GPLv3)](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party library and font licenses.
