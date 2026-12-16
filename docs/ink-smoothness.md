# Ink Smoothness Architecture & Invariants

This document records the exact design, parameter choices, and invariants behind BezierNotes's pen feel so future changes to input handling, rendering, or PDF export never silently degrade smoothness.

Every invariant below is guarded by automated tests in `inkwell-app/tests/ink-smoothness.test.mjs`, `inkwell-app/smoke_tests/suite_02_menus_drawers_ink.py`, `inkwell-app/smoke_tests/suite_04_perf_export_sync.py`, and `inkwell/crates/inkwell-core/tests/geometry.rs`.

## 1. Input & 233 Hz Linux Evdev Sub-Sample Bridge
- **Files:** `inkwell-app/src/js/input/pointer-router.js`, `inkwell-app/src/js/tools/tool-manager.js`, `inkwell-app/src-tauri/src/stylus_linux.rs`
- **Anchor hydration:** `pointer-router.js` must pass `null` (not a bare `{ clientX, clientY, tMs }` object lacking `xNorm`/`yNorm`) into `drainNativeSubSamples`, or `updateBridgeScale` aborts on every move and the 233 Hz evdev bridge silently stays at 0 calibration samples (throttling Linux WebKitGTK down to 60 Hz).
- **Ring interpolation:** `findNearestRingSample` linearly interpolates `(xNorm, yNorm, pressure)` between bracketing evdev ring samples instead of snapping to the nearest sample.
- **Historical pressure retention:** Bridged sub-samples carry `_nativeBridgedPressure: true`; `resolvePressure(e)` must return `e.pressure` directly for these instead of overwriting every sub-sample with the latest `liveNativePressure`.
- **Clock alignment (`bridgeTimestampMs`):** When DOM `e.timeStamp` is in a different epoch from `performance.now()` (e.g. X11/GTK boot time or deterministic replay), lock a constant offset `_domClockOffsetMs` rather than substituting `performance.now()`, so relative `dt = t_i - t_{i-1}` never collapses to `0` inside `OneEuro2D`. Bridged evdev sub-samples (`_nativeBridgedPressure: true`) already carry `performance.now()` timestamps and must return `e.timeStamp` directly without resetting `_domClockOffsetMs`.

## 2. Isotropic Filtering & Pressure Dynamics
- **Files:** `inkwell-app/src/js/ink.js` (`OneEuro2D`, `smoothingProfile`), `inkwell-app/src/js/tools/pen.js` (`consumeSample`)
- **Isotropic 2D velocity:** Always filter `(x, y)` through coupled `OneEuro2D` (single speed-driven cutoff), never independent 1D X/Y filters which square off loops at cardinal extrema.
- **Warm-start derivative:** On sample #2 (`!this.hasDeriv`), initialize `(dx, dy)` directly to `(rawDx, rawDy)` instead of filtering from `0`, preventing cold-start drag on short strokes (`x`, `=`, `(`, `)`, `0`).
- **Default smoothing profile (`level = 0.55`):**
  - `minCutoff = 11.0 * Math.pow(0.06, s)` (~2.34 Hz at 0.55)
  - `beta = (0.11 * Math.pow(0.055, s)) / zoomScale` (~0.022 / z at 0.55)
  - `dCutoff = 14.0 - 8.5 * s` (~9.3 Hz at 0.55)
  - `tailStrength = 0.48 + 0.52 * s`
- **Sample-rate-invariant pressure smoothing:** `pen.js` uses `dt`-aware exponential smoothing (`tauUp = 26 ms`, `tauDown = 40 ms` via `1 - exp(-dt / tau)`) so 233 Hz stylus spring chatter and 60 Hz frame-`dt` jitter are damped consistently across devices. Non-pressure (velocity/mouse) strokes get a gentle entry ramp (`p <= 0.34` on sample #1).

## 3. Zero Commit-Snap Online Fairing & Subdivision
- **Files:** `inkwell-app/src/js/ink.js` (`fairStrokeTail`, `subdivideTailChord`, `computeCornerLocks`, `polishStrokePoints`), `inkwell-app/src/js/tools/pen.js`
- **Zero commit-snap invariant (Plan 070):** All live smoothing (`fairStrokeTail` + `subdivideTailChord`) runs strictly inside `WET_TAIL_KEEP = 12` (`WET_CHUNK_POINTS = 24`, keeping `points - chunkedIndex <= 35 < 40`), and `onPenUp` never mutates `stroke.points`. Wet preview and committed dry strokes stay bit-for-bit identical (`maxDiff < 1e-4`).
- **Two-scale Curvature Scale Space (CSS) corner detection:** Never lock corners with a single large arc span (`>= 7 pt`), because small handwritten loops (`0`, `o`, `d`, `f`, integral hooks of radius 5–8 pt) have ~70° chord angles at that span and get corner-locked (disabling smoothing). Corner locking requires **both** `spanLocal` (~3.6–6.4 pt) and `spanMacro = 1.85 * spanLocal` to agree in sign AND show a concentrated curvature spike relative to neighbors along the stroke.
- **Damped Taubin fairing:** Use `lambda = 0.45`, `mu = -0.465` (chord-length-weighted Jacobi passes) plus window-wide `[0.25, 0.5, 0.25]` width/pressure fairing. This eliminates 1-px staircase quantization and hand tremor with zero loop shrinkage and zero boundary ringing.
- **Online 60 Hz curve subdivision (`subdivideTailChord`):** Triggers on sparse curved chords (`chordLen >= max(1.8, baseWidth * 0.58)`, `bend >= 0.15`) including the opening chord `p0 -> p1` at `len === 4`, while leaving dense 233 Hz strokes and sharp corners untouched.
- **Offline polish helper (`polishStrokePoints`):** Uses zero-shrinkage $C^2$ uniform cubic B-spline refinement (`evalBSplineSpan`) with seamless closed-loop seam merging (`dist < 2.5 pt`).

## 4. Ribbon Geometry Parity (Canvas & PDF)
- **Files:** `inkwell-app/src/js/ink.js` (`traceRibbonContour`, `isAxisAlignedRect`), `inkwell/crates/inkwell-core/src/ink.rs` (`ribbon_path`, `ribbon_outline`, `ribbon_edges`, `is_axis_aligned_rect`)
- **Canvas/PDF parity:** `traceRibbonContour` (JS) and `ribbon_path` (Rust) must remain mathematically identical.
- **Round outer joins on sharp turns (`dot < 0.35`, > ~70°):** Never snap sharp-turn normals abruptly to `n0` (which creates hourglass/bowtie pinches on `d`, `3`, `V`, `k`, `x`). Emit a 2–5 step circular outer join arc of radius `h` and clamp the inner join scale smoothly to `0` by `dot <= -0.55`. Keep `ribbon_edges` (Rust public helper) 1-to-1 per sample for `geometry.rs` invariants.
- **No false rectangle classification on small loops:** `isAxisAlignedRect` / `is_axis_aligned_rect` must scale `eps` to bbox dimensions (`min(1.0, min(bw, bh) * 0.06)`) **and** require all 4 bbox corners to be visited (`cornerEps = min(2.0, min(bw, bh) * 0.14)`). A fixed `eps = 2.0` turns every handwritten `0`/`o` of radius `<= 6.8 pt` into a 90° square box.
- **Round caps on 2-point pens:** Only highlighters get flat caps on 2-point strokes; thick pen strokes (`wa >= 6`) still get semicircular round caps.

## 5. Verification Checklist After Any Ink/Input/Render Change
1. `node --test inkwell-app/tests/ink-smoothness.test.mjs`
2. `cd inkwell-app && npm run lint:ci && python3 test_app_smoke.py` (verifies zero commit-snap & chunked wet strokes)
3. `cd inkwell-app && python3 test_latency.py && python3 test_viewport_and_pressure.py`
4. `cargo test -p inkwell-core --test geometry --test golden`
