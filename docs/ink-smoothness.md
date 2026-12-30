# Ink Smoothness Architecture & Invariants

This document records the exact design, parameter choices, and invariants behind BezierNotes's pen feel so future changes to input handling, rendering, or PDF export never silently degrade smoothness.

Every invariant below is guarded by automated tests in `inkwell-app/tests/ink-smoothness.test.mjs`, `inkwell-app/smoke_tests/suite_02_menus_drawers_ink.py`, `inkwell-app/smoke_tests/suite_04_perf_export_sync.py`, and `inkwell/crates/inkwell-core/tests/geometry.rs`.

## 1. Input & 233 Hz Linux Stylus Bridge (Zero-Config GTK3 + Evdev)
- **Files:** `inkwell-app/src/js/input/pointer-router.js`, `inkwell-app/src/js/tools/tool-manager.js`, `inkwell-app/src-tauri/src/stylus_linux.rs`
- **Zero-config GTK3/GDK3 compositor bridge (`attach_gdk_stylus`):** WebKitGTK does not query `gdk_event_get_axis(GDK_AXIS_PRESSURE)` or `gdk_event_get_device_tool()`, so DOM `PointerEvent`s on Linux arrive as `pointerType: "mouse", pressure: 0.5`. `attach_gdk_stylus` hooks `WebKitWebView::connect_event` (always returning `glib::Propagation::Proceed`) to capture hardware stylus pressure, tilt, eraser/pen tool, barrel buttons, and compositor-mapped webview `(client_x, client_y)` directly from Wayland `zwp_tablet_v2` (KWin/KDE, Mutter/GNOME, Hyprland, Sway) and X11 `XInput2` with **zero `/dev/input` permissions or user configuration**. It disables GDK motion event compression only while a stylus is active (restoring compression on `ProximityOut` or mouse events) and suppresses duplicate evdev samples while GTK3 stylus events are active.
- **Anchor hydration:** `pointer-router.js` must pass `null` (not a bare `{ clientX, clientY, tMs }` object lacking `xNorm`/`yNorm`) into `drainNativeSubSamples`, or `updateBridgeScale` aborts on every move and the 233 Hz evdev bridge silently stays at 0 calibration samples (throttling Linux WebKitGTK down to 60 Hz). Direct GTK3 `(clientX, clientY)` ring samples bypass scale-calibration warmup and work from stroke #1.
- **Ring interpolation:** `findNearestRingSample` linearly interpolates `(xNorm, yNorm, pressure)` between bracketing evdev ring samples instead of snapping to the nearest sample.
- **Historical pressure retention:** Bridged sub-samples carry `_nativeBridgedPressure: true`; `resolvePressure(e)` must return `e.pressure` directly for these instead of overwriting every sub-sample with the latest `liveNativePressure`.
- **Clock alignment (`bridgeTimestampMs`) & adaptive compositor phase-lag alignment (`buildNativeBridgeSamples`, `drainNativeSubSamples`):** When DOM `e.timeStamp` is in a different epoch from `performance.now()` (e.g. X11/GTK boot time or deterministic replay), lock a constant offset `_domClockOffsetMs` rather than substituting `performance.now()`, so relative `dt = t_i - t_{i-1}` never collapses to `0` inside `OneEuro2D`. Bridged evdev sub-samples (`_nativeBridgedPressure: true`) already carry `performance.now()` timestamps and must return `e.timeStamp` directly without resetting `_domClockOffsetMs`. On Wayland/WebKitGTK compositors where DOM pointer frames trail kernel evdev timestamps by 8–24 ms, `drainNativeSubSamples` tracks `_bridgeLagMs` adaptively and calibrates `_bridgeScaleX`/`_bridgeScaleY` across a long stroke baseline (`_bridgeStrokeOrigin`, `>= 24 px`), while `buildNativeBridgeSamples` searches candidate phase lags `[0..32 ms]` in 2 ms steps to minimize the endpoint vector residual, enforces a strict residual ceiling `max(3.5 px, 0.25 * segDist)` (never injecting warped sawtooth sub-samples when clocks disagree), and skips stationary pressure-only/heartbeat packets (`movedPx < 0.35`). `stylus_linux.rs` throttles motion packets at `2000 µs` so 233–500 Hz tablets never drop USB jitter packets.

## 2. Isotropic Filtering & Pressure Dynamics
- **Files:** `inkwell-app/src/js/ink.js` (`OneEuro2D`, `smoothingProfile`), `inkwell-app/src/js/tools/pen.js` (`consumeSample`)
- **Isotropic 2D velocity:** Always filter `(x, y)` through coupled `OneEuro2D` (single speed-driven cutoff), never independent 1D X/Y filters which square off loops at cardinal extrema.
- **Warm-start derivative:** On sample #2 (`!this.hasDeriv`), initialize `(dx, dy)` directly to `(rawDx, rawDy)` instead of filtering from `0`, preventing cold-start drag on short strokes (`x`, `=`, `(`, `)`, `0`).
- **Default smoothing profile (`level = 0.55`):**
  - `minCutoff = 14.0 * Math.pow(0.135, s)` (~4.65 Hz at 0.55 — 3× snappier lag vs legacy 2.34 Hz)
  - `beta = (0.22 * Math.pow(0.12, s)) / zoomScale` (~0.069 / z at 0.55 — consumed directly from `prof.beta`, never overridden)
  - `dCutoff = 16.0 - 6.0 * s` (~12.7 Hz at 0.55)
  - `bsplineBlend = Math.min(1.0, 0.45 + 1.1 * s)` (~1.0 at 0.55)
  - `tailStrength = 0.48 + 0.52 * s` (retained for legacy helper compatibility)
- **Sample-rate-invariant pressure smoothing:** `pen.js` uses `dt`-aware exponential smoothing (`tauUp = 26 ms`, `tauDown = 40 ms` via `1 - exp(-dt / tau)`) so 233 Hz stylus spring chatter and 60 Hz frame-`dt` jitter are damped consistently across devices. Non-pressure (velocity/mouse) strokes get a gentle entry ramp (`p <= 0.34` on sample #1).

## 3. Zero Commit-Snap Online $C^2$ Uniform Cubic B-Spline
- **Files:** `inkwell-app/src/js/ink.js` (`appendBSplineRange`, `fairStrokeTail`, `subdivideTailChord`, `computeCornerLocks`, `polishStrokePoints`), `inkwell-app/src/js/tools/pen.js`
- **Zero commit-snap invariant (Plan 070):** All live spline evaluation runs incrementally in `pen.js` strictly within the last 3 raw spans (`maxSafeSettled = _rawPts.length - 4`, always keeping `points - chunkedIndex <= 35 < 40` inside `WET_TAIL_KEEP = 12` / `WET_CHUNK_POINTS = 24`), and `onPenUp` never mutates `stroke.points`. Wet preview and committed dry strokes stay bit-for-bit identical (`maxDiff < 1e-4`).
- **Corner-Aware $C^2$ Uniform Cubic B-Spline (`appendBSplineRange`):** `pen.js` stores filtered raw samples in `_rawPts` and evaluates each span `[i, i+1]` directly as a $C^2$-continuous uniform cubic B-spline (`b0 = (p0 + 4p1 + p2)/6`, `c1 = (4p1 + 2p2)/6`, `c2 = (2p1 + 4p2)/6`, `b3 = (p1 + 4p2 + p3)/6`), smoothly locking only endpoints (`1.0`) and genuine sharp cusps (`cos < -0.38`, > ~112°). Because a uniform cubic B-spline has $C^2$ curvature continuity with zero intermediate array allocations (`~4.8 µs/sample`), it eliminates hand tremor and 1-px staircase quantization without rubber-band filter lag or Taubin/Catmull-Rom chord kinks. Adaptive cubic subdivision triggers only when `chord >= max(2.2, baseWidth * 0.75)` AND cubic control-polygon deviation `dev > 0.14` (`steps = 2..6`), keeping dense 142–233 Hz strokes lean (`steps = 1`, zero bloat) while refining 60 Hz handwriting arcs to silky smoothness (`maxBend <= 10°`).
- **Coalesced evdev bridge continuity:** `pointer-router.js` must drain native 233 Hz sub-samples and advance `_bridgePrevAnchor` on every move event (including `events.length > 1` coalesced batches), never skipping anchor updates on coalesced frames.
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
