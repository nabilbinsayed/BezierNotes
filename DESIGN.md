---
name: BezierNotes
description: Course Pack — a PDF-native ink notebook whose chrome recedes behind the page, tinted by each document's cardstock colour.
colors:
  desk-light: "#c6c9ce"
  chrome-light: "#f7f7f5"
  raised-light: "#ffffff"
  sunken-light: "#ecece8"
  hover-light: "#e7e7e2"
  line-light: "#dadad4"
  line-strong-light: "#c2c2bb"
  text-light: "#1b1c1f"
  text-secondary-light: "#4f5158"
  text-dim-light: "#5d5f66"
  desk-dark: "#141518"
  chrome-dark: "#1e1f22"
  raised-dark: "#28292d"
  sunken-dark: "#17181b"
  hover-dark: "#2f3035"
  line-dark: "#323338"
  line-strong-dark: "#45464c"
  text-dark: "#ececea"
  text-secondary-dark: "#b3b5bb"
  text-dim-dark: "#9a9ca3"
  paper: "#ffffff"
  selected-light: "#e2e2dc"
  selected-dark: "#36373c"
  selection: "#2b5fc9"
  stock-goldenrod: "#e0ae3c"
  stock-goldenrod-soft-light: "#f3e6c2"
  stock-goldenrod-soft-dark: "#3b321f"
  stock-goldenrod-ink-light: "#5a4208"
  stock-goldenrod-ink-dark: "#f0cf7e"
  stock-sky: "#6fa4d6"
  stock-salmon: "#e58a72"
  stock-mint: "#6dbb8f"
  stock-lilac: "#a893d6"
  danger-light: "#b8322a"
  danger-dark: "#e5574b"
  success-light: "#2c8455"
  success-dark: "#4fb57d"
  warning-light: "#b7791f"
  warning-dark: "#d9a23a"
typography:
  title:
    fontFamily: "Inter, -apple-system, 'Segoe UI', Roboto, 'Adwaita Sans', sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.015em"
  heading:
    fontFamily: "Inter, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.35
  body:
    fontFamily: "Inter, sans-serif"
    fontSize: "13px"
    fontWeight: 500
    lineHeight: 1.4
  meta:
    fontFamily: "Inter, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.4
  caption:
    fontFamily: "Inter, sans-serif"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.3
rounded:
  sm: "4px"
  md: "6px"
  lg: "10px"
  xl: "12px"
spacing:
  hairline: "1px"
  xs: "2px"
  sm: "6px"
  md: "10px"
  lg: "16px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.text-light}"
    textColor: "{colors.chrome-light}"
    rounded: "{rounded.md}"
    padding: "0 14px"
    height: "36px"
  button-secondary:
    backgroundColor: "{colors.raised-light}"
    textColor: "{colors.text-light}"
    rounded: "{rounded.md}"
    padding: "0 14px"
    height: "36px"
  tool-button:
    backgroundColor: "transparent"
    textColor: "{colors.text-secondary-light}"
    rounded: "{rounded.md}"
    size: "44px"
  tool-button-active:
    backgroundColor: "{colors.selected-light}"
    textColor: "{colors.text-light}"
    rounded: "{rounded.md}"
    size: "44px"
  doc-tab-active:
    backgroundColor: "{colors.raised-light}"
    textColor: "{colors.text-light}"
    rounded: "{rounded.md}"
    height: "32px"
  menu-item:
    backgroundColor: "transparent"
    textColor: "{colors.text-light}"
    rounded: "{rounded.md}"
    height: "34px"
---

# Design System: BezierNotes — Course Pack

Figma reference: https://www.figma.com/design/yRrRtQEe75IqM7rWBGyZCc
Source of truth: `inkwell-app/src/css/01-tokens-base.css` (CSS custom properties; light on `:root`, dark on `:root[data-theme="dark"]`, cardstock on `[data-stock]`).

## Overview

Course Pack takes its look from the photocopied, spiral-bound lecture packs students carry: plain pages inside matte coloured cardstock covers. The page and the ink are the hero. The application chrome is flat and neutral, separated by 1px hairline seams. Only the PDF page casts a real shadow. Floating controls (dock, popovers, menus, dialogs) get one soft, offset shadow and nothing more.

The signature move is the **cardstock**. Every open document gets a cover colour (goldenrod, sky, salmon, mint, lilac), derived from its file path so a file keeps its colour across sessions. When open tabs would collide, the next free colour is used. Cardstock does exactly one job: it **identifies a document**, wherever a document is named. It appears on the tab swatch, the recent-files swatch, each split pane's floating bar, and the 2px line over the active split pane. It never marks UI state, so with two documents on screen the chrome can't disagree with itself. All interaction states (active tool, selected row, toggles) are neutral ink.

The app ships light and dark themes. The default follows the OS; users can force either in Preferences → Engine & View → Theme. `js/theme-boot.js` resolves the theme before first paint.

## Colors

### Primary
Ink. `--fill`/`--on-fill` for primary buttons and "on" toggles; `--selected` (#e2e2dc light / #36373c dark) for the active tool, selected rows and the current item. The legacy `--accent*` names alias these neutral values.

### Identity
Cardstock (`--stock`, set by `[data-stock]`): five swatch colours that name documents and nothing else.

### Selection
`--selection-ink` #2b5fc9 is one fixed colour for on-page selection, text selection and link hover. It always sits on white paper.

### Neutral
Desk (stage behind the page), chrome (header, drawers), raised (dock, popovers, dialogs), sunken (inputs, page navigator), hover/pressed, two hairline weights and three text steps. Paper is always white.

### State
Danger, success and warning carry meaning only: save state, destructive actions, alerts. They are never used for decoration.

### Named Rules
- **The Cardstock Rule.** Cardstock names a document and never marks state. If a colour isn't a document swatch, an ink colour, a state (danger, success, warning) or the on-page selection, it doesn't belong in the UI.
- **The Ink Rule.** Primary buttons are solid ink (near-black in light, near-white in dark), never the cardstock colour.
- **The Paper Rule.** Anything the user writes on (page, signature pad, stamp previews, text-note editors) stays white in both themes.

## Typography

Inter only, one family. Scale: 11 / 12 / 13 / 15 / 18 / 24px; workhorse weights 500 and 600. Page numbers, zoom levels and counts use tabular figures.

### Hierarchy
Title 24/600 for empty states and dialogs; heading 15/600 for drawer and modal titles; body 13/500 for controls, tabs and rows; meta 12/400 for paths, timestamps and hints; caption 11/500 for counts.

### Named Rules
- **No eyebrows.** Labels are sentence case. No all-caps tracked kickers.

## Layout

The 56px rail on the left is neutral chrome. The 48px header gives most of its width to the tabs, which are followed by a "+" new-document menu. Next come the page navigator (hidden in split view), undo/redo, search/export, a combined save button that shows "Saved"/"Unsaved", and the window controls. View controls (zoom, fit, page layout, split, fullscreen) live in the zoom cluster. Ink controls (tools, quick colours, palette) live in the dock. In split view, each pane gets a floating bar at its top-left (document swatch and name, page ‹ n ›, zoom − % + and Fit) that follows the divider through `--split-x`. The stage fills the rest. The tool dock floats bottom-centre and the zoom cluster bottom-right. When a drawer narrows the stage below 1120px, the zoom cluster and the scroll-to-top button lift above the dock (container query on `.stage`). Lower-priority header controls fold away at 1180px and 1000px so the window controls never clip.

## Elevation & Depth

### Shadow Vocabulary
- `--shadow-page`: the document page only.
- `--shadow-float`: dock, zoom cluster, popovers, menus, toasts, dialogs.
- Hairline insets for swatches. No glows, no zero-offset coloured halos, no backdrop blur.

## Shapes

Radii are 4 (swatches, chips), 6 (buttons, tabs, inputs, tool buttons), 10 (dock, popovers, dialogs) and 12 (rare large surfaces). Circles are reserved for colour dots and status dots.

## Components

### Buttons
Primary is ink-filled; secondary is raised with a strong hairline. Destructive actions use `.btn-danger` (filled) or `.btn-danger-quiet` (outlined), set apart from their neighbours. Hover changes colour only, never position.

### Tool buttons (rail, dock, header)
These are 44px hit targets (header icons are 32px visual with a 44px hit area), transparent at rest, with hover and pressed fills. In the dock the active state is the neutral `--selected` fill. In the rail it is a raised chip. Quick ink colours sit in the dock just before the palette button.

### Tabs
Each tab has a cardstock swatch (9×12px) before its title. The active tab is raised with a hairline. The close and split controls stay quiet until hover.

### Menus, palette, toasts
These sit on a raised surface with a hairline and float shadow. Items are 34–36px high, shortcuts sit right-aligned in dim tabular text, and the selection is the stock soft colour. Toasts use a state dot, not a coloured left border.

### Navigation
The page navigator is a sunken segment showing "12 / 48". The flippers at the stage edges stay hidden until the stage is hovered.

## Do's and Don'ts

### Do:
- Use the token variables (`var(--raised)`, `var(--accent-ink)`, …); never hardcode hex in component CSS.
- Write focus rings as longhands (`outline-style/width/color`) with `var(--text-main)`, so tests and CSSOM can read them.
- Keep tool and status icons in the shared Lucide-style SVG set (`js/ui/icons.js`, inline SVG in `index.html`).

### Don't:
- Don't use emoji or Unicode glyphs as icons.
- Don't add glassmorphism, gradients, hover lifts or glows.
- Don't colour tool icons by tool, and don't tint chrome with a document's colour; cardstock only names documents.
- Don't put view or ink controls in the header; the header is for documents and file actions.
- Don't let a theme surface replace paper where the user writes.
