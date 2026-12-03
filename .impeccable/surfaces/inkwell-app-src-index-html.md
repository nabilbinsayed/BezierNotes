---
version: 1
slug: "inkwell-app-src-index-html"
primary_target: "inkwell-app/src/index.html"
related_targets: []
---

# Surface brief — Desktop editor shell (Operate)

Scope: the whole BezierNotes desktop app chrome (rail, header/tabs, stage, dock, drawers, popovers, modals, welcome). Visitor mode: Operate. Students annotating lecture PDFs with a stylus for long sessions.

## Direction contract

THESIS: The page and the ink are the hero; chrome recedes. Refuses the category default of a grey shell with one generic blue accent and coloured tool icons.

OWN-WORLD: "Course Pack" — photocopied, spiral-bound course packs with matte cardstock covers. Five cardstock colours (goldenrod, sky, salmon, mint, lilac), each with base/soft/ink steps. Neutral cool-grey "copier-room desk" stage in light, graphite in dark. Flat chrome, 1px hairline seams, radii 4/6/10. Inter only; tabular page numbers. Only the page casts a real shadow; floating dock/popovers get a soft offset shadow. Primary buttons are solid ink (near-black in light, near-white in dark).

STORY: Open a lecture, write on it, flip pages, switch between two packs; always know which document is active and that the ink is saved.

FIRST VIEWPORT: 56px rail tinted with the active document's cardstock soft colour (left); 48px header with doc tabs (cardstock swatch + title), centred page navigator "12 / 48", undo/redo/search/export, save state, window controls; desk-coloured stage with a centred white page; floating monochrome tool dock bottom-centre, zoom cluster bottom-right.

FORM: Signature move — per-document cardstock colour tints rail, active tab, active tool, selection, focus-adjacent accents. Candidate 7 of grounded list. seed:150bd457c61d8410

RAISES: From the declined developer-console challenger — destructive actions are isolated from neighbours and stay quiet until focused.

Figma reference: https://www.figma.com/design/yRrRtQEe75IqM7rWBGyZCc
