# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

(Tauri v2 desktop app with a vanilla HTML/CSS/JS frontend; Linux-first, also Windows. Frameless window — the app draws its own title bar and window controls.)

## Users

University students annotating lecture PDFs and slides with a stylus (or mouse/trackpad), often for long sessions: in libraries, lecture halls, and late at night. They switch between reading, handwriting notes over slides, highlighting, and flipping pages fast.

## Product Purpose

BezierNotes is a PDF-native digital notebook: pressure-sensitive vector ink written directly into the real PDF as standard filled ribbon outlines, saved incrementally (append-only) so the original document is never damaged. Success: a student can open a lecture PDF, write on it as naturally as on paper, and the result is an ordinary PDF that opens anywhere.

## Positioning

The ink lives inside the PDF — not in a proprietary sidecar or a rasterised copy. The page and the pen stroke are the hero; the application chrome should recede around them.

## Operating Context

- Long annotation sessions with a stylus; tablet-pen input via evdev on Linux.
- Whiteboard notes (blank/ruled/grid pages) as well as imported PDFs.
- Multi-tab and split view (two pages or two PDFs side by side), drawers for thumbnails, outline, search, bookmarks, annotations review, layers.
- Command palette, keyboard shortcuts, presentation mode with laser pointer, signature/stamp studio, export and print.

## Capabilities and Constraints

- All output is standard PDF; ink as vector filled outlines; append-only incremental save; WAL journal durability.
- PDFs are vector-rendered on demand per tile; never rasterised at import.
- Touch targets ≥ 44×44 px with clear focus indicators; toast notifications for feedback.
- Bundled fonts: Inter (UI), Caveat, Noto Sans Bengali (text notes). Bangla text notes supported.
- Free and open source (GPLv3).

## Brand Commitments

- Product name: BezierNotes (crate/folder names keep the `inkwell` prefix).
- Logo: `inkwell-app/src/assets/logo.png`.
- Ships both a dark and a light theme, following the OS by default and switchable in Preferences.

## Evidence on Hand

- Fixture PDFs under `inkwell/fixtures/` (e.g. `lecture.pdf`).
- No testimonials, user counts, or benchmarks exist; do not fabricate any.

## Product Principles

1. The page is the hero: chrome recedes, ink and paper carry the attention.
2. Never lose a stroke: durability and honest save state are visible, never hidden.
3. Fast hands: every frequent action is one tap, one key, or one gesture away.
4. Standard output: what you see is an ordinary PDF anyone can open.

## Accessibility & Inclusion

- 44×44 px minimum touch targets, visible focus rings, full keyboard operation (covered by `test_m2_touch_a11y.py`).
- Long night sessions: both themes must be low-glare and readable.
