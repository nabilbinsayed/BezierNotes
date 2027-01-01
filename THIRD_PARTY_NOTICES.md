# Third-Party Software Notices

BezierNotes (Copyright (C) 2026 Nabil Bin Sayed) is licensed under the GNU General Public License v3.0 (see [LICENSE](LICENSE)).

This repository includes or bundles the following third-party components under their own compatible licenses:

- **Precompiled PDFium binaries and build scripts** by Benoit Blanchon (MIT License, see `licenses/pdfium-binaries.txt`).
- **Google PDFium and its subcomponents** (Abseil, FreeType, ICU, libjpeg-turbo, libpng, zlib, etc., see `licenses/`).
- **qpdf** by Jay Berkenbilt and contributors (Apache License 2.0; license text bundled under `licenses/` alongside the release binary), used for saving password-protected PDFs and optional stream repacking.
- **Inter, Caveat, and Noto Sans Bengali fonts**, used for UI and text notes (SIL Open Font License 1.1; license texts beside the fonts in `inkwell/crates/inkwell-core/fonts/`, `inkwell-app/src/fonts/`, and `website/fonts/`).
- **MathJax (v3.2.2 `tex-svg.js`)**, used for offline LaTeX math equation vector rendering (Apache License 2.0, `inkwell-app/src/js/vendor/tex-svg.js`).
