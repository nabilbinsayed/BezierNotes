/* ============================================================================
 * ink.js — the ink engine.
 * Deliberately dependency-free and framework-free.
 * Ported verbatim from inkwell-m0 for complete latency & maths preservation.
 * ========================================================================== */

class LowPass {
  constructor() { this.y = null; this.s = null; }
  filter(x, a) {
    this.s = this.s === null ? x : a * x + (1 - a) * this.s;
    this.y = x;
    return this.s;
  }
  get hasLast() { return this.s !== null; }
}

class OneEuro {
  constructor(minCutoff = 4.5, beta = 0.08, dCutoff = 10.0) {
    this.minCutoff = minCutoff; this.beta = beta; this.dCutoff = dCutoff;
    this.x = new LowPass(); this.dx = new LowPass(); this.tPrev = null;
  }
  _alpha(cutoff, dt) { const te = 1 / (2 * Math.PI * cutoff); return 1 / (1 + te / dt); }
  reset() { this.x = new LowPass(); this.dx = new LowPass(); this.tPrev = null; }
  filter(v, tMs) {
    const t = tMs / 1000;
    const dt = this.tPrev === null ? 1 / 233 : Math.max(1e-4, t - this.tPrev);
    this.tPrev = t;
    const dv = this.x.hasLast ? (v - this.x.s) / dt : 0;
    const edv = this.dx.filter(dv, this._alpha(this.dCutoff, dt));
    const cutoff = this.minCutoff + this.beta * Math.abs(edv);
    return this.x.filter(v, this._alpha(cutoff, dt));
  }
}

/**
 * Coupled isotropic 2D One-Euro filter.
 * Independent 1D X/Y One-Euro filters drop cutoff separately whenever vx or vy
 * crosses zero (the four cardinal extrema of every loop), squaring off cursive
 * letters like 'o', 'e', 's', and 'B'. Driving a single shared cutoff from the
 * 2D Euclidean velocity magnitude preserves rotationally invariant phase and
 * keeps tight cursive loops genuinely round while damping hand & digitizer tremor.
 */
class OneEuro2D {
  constructor(minCutoff = 3.9, beta = 0.04, dCutoff = 10.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = null;
    this.y = null;
    this.dx = 0;
    this.dy = 0;
    this.hasDeriv = false;
    this.tPrev = null;
  }
  _alpha(cutoff, dt) {
    const te = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + te / dt);
  }
  reset() {
    this.x = null;
    this.y = null;
    this.dx = 0;
    this.dy = 0;
    this.hasDeriv = false;
    this.tPrev = null;
  }
  filterXY(vx, vy, tMs) {
    const t = tMs / 1000;
    if (this.x === null || this.y === null) {
      this.x = vx;
      this.y = vy;
      this.dx = 0;
      this.dy = 0;
      this.hasDeriv = false;
      this.tPrev = t;
      return;
    }
    const rawDt = t - this.tPrev;
    const dt = rawDt > 1e-4 ? rawDt : (1 / 233);
    this.tPrev = rawDt > 0 ? t : this.tPrev;
    const rawDx = (vx - this.x) / dt;
    const rawDy = (vy - this.y) / dt;
    if (!this.hasDeriv) {
      // Warm-start velocity on sample #2 to eliminate cold-start drag on short strokes.
      this.dx = rawDx;
      this.dy = rawDy;
      this.hasDeriv = true;
    } else {
      const ad = this._alpha(this.dCutoff, dt);
      this.dx += ad * (rawDx - this.dx);
      this.dy += ad * (rawDy - this.dy);
    }
    const speed = Math.sqrt(this.dx * this.dx + this.dy * this.dy);
    const cutoff = this.minCutoff + this.beta * speed;
    const a = this._alpha(cutoff, dt);
    this.x += a * (vx - this.x);
    this.y += a * (vy - this.y);
  }
  filter(vx, vy, tMs) {
    this.filterXY(vx, vy, tMs);
    return { x: this.x, y: this.y };
  }
}

/**
 * Map a normalized user smoothing level (0 = raw, 0.55 = default silky notes,
 * 1.0 = calligraphic stabilization) and viewport zoom scale to coupled 2D
 * One-Euro, online tail fairing, and post-stroke polish parameters.
 */
function smoothingProfile(level = 0.55, zoomScale = 1.0) {
  const s = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0.55;
  const z = Math.max(0.5, Math.min(3.0, zoomScale || 1.0));
  if (s <= 0.01) {
    return {
      level: 0,
      enabled: false,
      minCutoff: 60.0,
      beta: 0.5 / z,
      dCutoff: 30.0,
      tailStrength: 0,
      bsplineBlend: 0,
      polishPasses: 0,
      subdivideCurves: false,
    };
  }
  return {
    level: s,
    enabled: true,
    // Snappy responsiveness: 0 -> ~14 Hz, 0.55 -> ~5.6 Hz, 1.0 -> ~1.9 Hz.
    // Smoothness comes from the C2 Uniform Cubic B-Spline (variation-diminishing,
    // zero lag), so OneEuro2D stays light and responsive with ~3x less rubber-band lag.
    minCutoff: 14.0 * Math.pow(0.135, s),
    beta: (0.22 * Math.pow(0.12, s)) / z,
    dCutoff: 16.0 - 6.0 * s,
    tailStrength: 0.48 + 0.52 * s,
    // C2 B-spline blend ramps smoothly to full C2 at s >= 0.35
    bsplineBlend: Math.min(1.0, 0.45 + 1.1 * s),
    polishPasses: Math.max(2, Math.round(2 + s * 8)),
    subdivideCurves: true,
  };
}

// Dynamic velocity-responsive streamline stabilizer:
// Damps low-speed digitizer tremor and staircase quantization while dynamically
// opening up for fast cursive handwriting and quick flicks with zero lag.
class Streamline {
  constructor(positionLerp = 0.72, pressureLerp = 0.35) {
    this.positionLerp = positionLerp;
    this.pressureLerp = pressureLerp;
    this.curX = null;
    this.curY = null;
    this.curP = null;
    this.lastVx = 0;
    this.lastVy = 0;
  }

  reset() {
    this.curX = null;
    this.curY = null;
    this.curP = null;
    this.lastVx = 0;
    this.lastVy = 0;
  }

  filter(x, y, p, zoom = 1.0) {
    if (this.curX === null) {
      this.curX = x;
      this.curY = y;
      this.curP = p;
      this.lastVx = 0;
      this.lastVy = 0;
      return { x: this.curX, y: this.curY, p: this.curP };
    }

    const dx = x - this.curX;
    const dy = y - this.curY;
    const dist = Math.hypot(dx, dy);
    const screenDist = dist * Math.max(0.25, zoom);

    const lastDist = Math.hypot(this.lastVx, this.lastVy);
    const turnBoost = (dist > 0.3 && lastDist > 0.3)
      ? Math.max(0, (0.5 - ((dx * this.lastVx + dy * this.lastVy) / (dist * lastDist))) * 0.35)
      : 0;
    const dynamicLerp = Math.min(1.0, Math.max(this.positionLerp, this.positionLerp + screenDist * 0.08 + turnBoost));
    this.curX += dx * dynamicLerp;
    this.curY += dy * dynamicLerp;
    this.curP += (p - this.curP) * this.pressureLerp;
    this.lastVx = dx;
    this.lastVy = dy;
    return { x: this.curX, y: this.curY, p: this.curP };
  }
}

function isClosedLoop(pts, baseWidth = 2.0) {
  if (!pts || pts.length < 8) return false;
  const n = pts.length;
  const cdx = pts[0].x - pts[n - 1].x;
  const cdy = pts[0].y - pts[n - 1].y;
  if (cdx * cdx + cdy * cdy >= 6.25) return false;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let pathLen = 0, area2 = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (i > 0) {
      const dx = p.x - pts[i - 1].x;
      const dy = p.y - pts[i - 1].y;
      pathLen += Math.sqrt(dx * dx + dy * dy);
    }
    const nextP = pts[(i + 1) % n];
    area2 += p.x * nextP.y - nextP.x * p.y;
  }
  if (pathLen < 2 * Math.PI * Math.max(2.0, 1.5 * baseWidth)) return false;
  if ((maxX - minX) < 2.5 * baseWidth || (maxY - minY) < 2.5 * baseWidth) return false;
  const area = Math.abs(area2) * 0.5;
  if (area < Math.PI * Math.pow(baseWidth * 0.5, 2)) return false;
  return true;
}

// Reusable scratch buffers for zero-allocation online tail fairing at 240+ Hz.
let _tailCap = 16;
let _tailOrigX = new Float64Array(_tailCap);
let _tailOrigY = new Float64Array(_tailCap);
let _tailCurX = new Float64Array(_tailCap);
let _tailCurY = new Float64Array(_tailCap);
let _tailNextX = new Float64Array(_tailCap);
let _tailNextY = new Float64Array(_tailCap);
let _tailW = new Float64Array(_tailCap);

function ensureTailBuf(n) {
  if (n <= _tailCap) return;
  let cap = _tailCap;
  while (cap < n) cap *= 2;
  _tailCap = cap;
  _tailOrigX = new Float64Array(cap);
  _tailOrigY = new Float64Array(cap);
  _tailCurX = new Float64Array(cap);
  _tailCurY = new Float64Array(cap);
  _tailNextX = new Float64Array(cap);
  _tailNextY = new Float64Array(cap);
  _tailW = new Float64Array(cap);
}

/**
 * Measure the signed turn angle (in radians, [-pi, pi]) at `pts[idx]` using
 * chords at arc-length distance `span` backward and forward.
 */
function measureArcTurn(pts, idx, span, isClosed, nOverride = -1) {
  const n = nOverride > 0 ? nOverride : pts.length;
  if (n < 3) return 0;
  if (!isClosed && (idx <= 0 || idx >= n - 1)) return 0;
  const cur = pts[idx];
  const pBack = walkArcSpan(pts, idx, -1, span, isClosed, n);
  const pFwd = walkArcSpan(pts, idx, 1, span, isClosed, n);
  const bdx = cur.x - pBack.x, bdy = cur.y - pBack.y;
  const fdx = pFwd.x - cur.x, fdy = pFwd.y - cur.y;
  const lb = Math.hypot(bdx, bdy);
  const lf = Math.hypot(fdx, fdy);
  if (lb <= 0.30 || lf <= 0.30) return 0;
  const dot = bdx * fdx + bdy * fdy;
  const cross = bdx * fdy - bdy * fdx;
  return Math.atan2(cross, dot);
}

/**
 * Find the neighbor index at least 1 step and at least `span` arc-length away
 * from `idx` in direction `dir` (-1 or +1).
 */
function stepArcIndex(pts, idx, dir, span, isClosed, n) {
  let cur = idx;
  let acc = 0;
  let steps = 0;
  while (steps < n - 1) {
    const next = isClosed ? (cur + dir + n) % n : cur + dir;
    if (!isClosed && (next < 0 || next >= n)) return cur;
    acc += Math.hypot(pts[next].x - pts[cur].x, pts[next].y - pts[cur].y);
    cur = next;
    steps++;
    if (acc >= span) break;
  }
  return cur;
}

/**
 * Online sliding-window chord-length-weighted damped Taubin fairing on the
 * live trailing tail of a stroke. Only mutates interior points in
 * `[max(1, len - windowCount) .. len - 2]`, never touching endpoints or already
 * frozen wet chunks, so live wet ink stays silky and non-shrinking with O(1) cost.
 */
function fairStrokeTail(pts, windowCount = 6, strength = 0.72, baseWidth = 3.0) {
  const len = pts ? pts.length : 0;
  if (len < 3 || strength <= 0.01) return;
  const start = Math.max(1, len - windowCount);
  const end = len - 2;
  if (end < start) return;

  const count = end - start + 1;
  ensureTailBuf(count);
  const origX = _tailOrigX;
  const origY = _tailOrigY;
  const curX = _tailCurX;
  const curY = _tailCurY;
  const nextX = _tailNextX;
  const nextY = _tailNextY;
  const weights = _tailW;

  const getX = (idx) => (idx >= start && idx <= end) ? curX[idx - start] : pts[idx].x;
  const getY = (idx) => (idx >= start && idx <= end) ? curY[idx - start] : pts[idx].y;

  // Two-scale curvature-contrast corner weights (Curvature Scale Space):
  // genuine sharp corners persist at both local and macro scales while straight
  // arms stay flat; alternating hand tremor & tight smooth cursive loops ('0',
  // 'd', 'f', integral hooks) stay free to fair smoothly.
  const spanLocal = Math.max(3.6, Math.min(6.4, baseWidth * 1.45));
  const spanMacro = spanLocal * 1.85;
  for (let i = start; i <= end; i++) {
    const k = i - start;
    const p1 = pts[i];
    origX[k] = curX[k] = p1.x;
    origY[k] = curY[k] = p1.y;
    const tLocal = measureArcTurn(pts, i, spanLocal, false);
    const tMacro = measureArcTurn(pts, i, spanMacro, false);
    const sameScaleSign = (tLocal * tMacro) > 0;
    const mag = sameScaleSign ? Math.min(Math.abs(tLocal), Math.abs(tMacro)) : 0;
    let lock = 0;
    if (sameScaleSign && Math.abs(tLocal) >= 2.05 && Math.abs(tMacro) >= 1.45) {
      lock = 1.0;
    } else if (mag >= 0.85) {
      const iBack = stepArcIndex(pts, i, -1, spanMacro, false, len);
      const iFwd = stepArcIndex(pts, i, 1, spanMacro, false, len);
      const tBack = measureArcTurn(pts, iBack, spanMacro, false);
      const tFwd = measureArcTurn(pts, iFwd, spanMacro, false);
      const sameBack = (tBack * tMacro) > 0;
      const sameFwd = (tFwd * tMacro) > 0;
      const mBack = sameBack ? Math.abs(tBack) : 0;
      const mFwd = sameFwd ? Math.abs(tFwd) : 0;
      const avgN = 0.5 * (mBack + mFwd);
      const scale = (sameBack && sameFwd && mBack > 0.20 && mFwd > 0.20) ? 1.15 : 0.85;
      const excess = Math.abs(tMacro) - scale * avgN;
      if (excess >= 1.00) lock = 1.0;
      else if (excess > 0.58) {
        const u = (excess - 0.58) / (1.00 - 0.58);
        lock = u * u * (3 - 2 * u);
      }
    }
    weights[k] = 1.0 - lock;
  }

  // Damped Jacobi Taubin step (lambda=0.45, mu=-0.465): kills tremor and staircase
  // quantization with zero loop shrinkage and zero boundary ringing.
  const jacobiStep = (factor) => {
    for (let i = start; i <= end; i++) {
      const k = i - start;
      const w = weights[k];
      if (w <= 0.01) {
        nextX[k] = curX[k];
        nextY[k] = curY[k];
        continue;
      }
      const x0 = getX(i - 1), y0 = getY(i - 1);
      const x1 = curX[k], y1 = curY[k];
      const x2 = getX(i + 1), y2 = getY(i + 1);
      const l0 = Math.hypot(x1 - x0, y1 - y0);
      const l1 = Math.hypot(x2 - x1, y2 - y1);
      const sumL = l0 + l1;
      if (sumL < 1e-6) {
        nextX[k] = x1;
        nextY[k] = y1;
        continue;
      }
      const qx = (l1 * x0 + l0 * x2) / sumL;
      const qy = (l1 * y0 + l0 * y2) / sumL;
      const f = factor * w;
      nextX[k] = x1 + (qx - x1) * f;
      nextY[k] = y1 + (qy - y1) * f;
    }
    for (let k = 0; k < count; k++) {
      curX[k] = nextX[k];
      curY[k] = nextY[k];
    }
  };

  const passes = strength >= 0.78 ? 3 : (strength >= 0.42 ? 2 : 1);
  for (let pass = 0; pass < passes; pass++) {
    jacobiStep(0.45);
    if (count > 1) {
      jacobiStep(-0.465);
    }
  }

  const blend = Math.max(0, Math.min(1, strength));
  for (let i = start; i <= end; i++) {
    const k = i - start;
    pts[i].x = origX[k] + (curX[k] - origX[k]) * blend;
    pts[i].y = origY[k] + (curY[k] - origY[k]) * blend;
  }

  // Zero-phase width & pressure smoothing across the active interior tail window
  if (count >= 1) {
    for (let i = start; i <= end; i++) {
      const k = i - start;
      if (weights[k] <= 0.01) continue;
      const p0 = pts[i - 1], p1 = pts[i], p2 = pts[i + 1];
      const w0 = p0.w !== undefined ? p0.w : baseWidth;
      const w1 = p1.w !== undefined ? p1.w : baseWidth;
      const w2 = p2.w !== undefined ? p2.w : baseWidth;
      nextX[k] = 0.25 * w0 + 0.50 * w1 + 0.25 * w2;
      nextY[k] = (p0.p !== undefined && p1.p !== undefined && p2.p !== undefined)
        ? (0.25 * p0.p + 0.50 * p1.p + 0.25 * p2.p)
        : NaN;
    }
    for (let i = start; i <= end; i++) {
      const k = i - start;
      if (weights[k] <= 0.01) continue;
      pts[i].w = nextX[k];
      if (nextY[k] === nextY[k]) pts[i].p = nextY[k];
    }
  }
}

/**
 * Online curvature-adaptive centripetal Catmull-Rom chord subdivision on the
 * newly-settled trailing chord `pts[len - 3] -> pts[len - 2]` using its four
 * neighbors `[len - 4 .. len - 1]`. Eliminates 60 Hz polygonal faceting on fast
 * cursive loops ('o', 'e', 's', 'B') live during drawing.
 * Returns the number of inserted points (0 for dense 233 Hz or straight chords).
 */
function subdivideTailChord(pts, baseWidth = 3.0) {
  const len = pts ? pts.length : 0;
  if (len < 4) return 0;
  const p1 = pts[len - 3];
  const p2 = pts[len - 2];
  const p3 = pts[len - 1];

  const d1x = p2.x - p1.x, d1y = p2.y - p1.y;
  const chordLen = Math.sqrt(d1x * d1x + d1y * d1y);
  // Only subdivide sparse chords (e.g. 60 Hz curves); dense 233 Hz strokes stay untouched.
  const minChord = Math.max(1.8, baseWidth * 0.58);
  if (chordLen < minChord) return 0;

  // Use an arc-length-balanced backward anchor for p0 so previously-subdivided
  // micro-segments right behind p1 don't skew the incoming tangent and create
  // chamfered-polygon corners.
  const backSpan = Math.min(chordLen, Math.max(4.0, baseWidth * 2.0));
  const rawP0 = pts[len - 4];
  const rawL0 = Math.hypot(p1.x - rawP0.x, p1.y - rawP0.y);
  const p0 = (len > 4 && rawL0 < backSpan * 0.75)
    ? walkArcSpan(pts, len - 3, -1, backSpan, false, len)
    : rawP0;

  const d0x = p1.x - p0.x, d0y = p1.y - p0.y;
  const d2x = p3.x - p2.x, d2y = p3.y - p2.y;
  const l0 = Math.sqrt(d0x * d0x + d0y * d0y);
  const l2 = Math.sqrt(d2x * d2x + d2y * d2y);
  if (l0 < 0.2 || l2 < 0.2) return 0;

  const cos1 = Math.max(-1, Math.min(1, (d0x * d1x + d0y * d1y) / (l0 * chordLen)));
  const cos2 = Math.max(-1, Math.min(1, (d1x * d2x + d1y * d2y) / (chordLen * l2)));
  const cross1 = d0x * d1y - d0y * d1x;
  const cross2 = d1x * d2y - d1y * d2x;
  const sameArc = (cross1 * cross2) > 0;
  // Preserve sharp intentional corners while allowing smooth tight 60 Hz arcs to refine
  const minCos = sameArc ? 0.12 : 0.30;
  if (cos1 < minCos || cos2 < minCos) return 0;

  const bend = Math.acos(cos1) + Math.acos(cos2);
  if (bend < 0.15) return 0;

  const cubics = openPolylineToCubics([p0, p1, p2, p3]);
  const c1 = cubics[1];
  if (!c1) return 0;

  const sampleSpan = (a, cubic, b, subdivs) => {
    const ap = a.p !== undefined ? a.p : 0.5;
    const bp = b.p !== undefined ? b.p : ap;
    const aw = a.w !== undefined ? a.w : baseWidth;
    const bw = b.w !== undefined ? b.w : aw;
    const at = a.t !== undefined ? a.t : 0;
    const bt = b.t !== undefined ? b.t : at;
    const arr = [];
    for (let k = 1; k < subdivs; k++) {
      const u = k / subdivs;
      const uw = u * u * (3 - 2 * u);
      const ep = cubicAt(a, cubic, u);
      arr.push({
        x: ep.x,
        y: ep.y,
        p: ap + (bp - ap) * uw,
        w: aw + (bw - aw) * uw,
        t: at + (bt - at) * u,
      });
    }
    return arr;
  };

  let totalAdded = 0;
  // Keep subdivided sub-steps fine enough (~0.55 pt or 0.18*w) so tight 60 Hz
  // wave crests and cursive loops never get clamped down to a single faceted midpoint.
  const minSubStep = Math.max(0.55, baseWidth * 0.18);
  const maxSubByLen = Math.max(2, Math.floor(chordLen / minSubStep));
  const subdivs1 = Math.min(6, maxSubByLen, Math.max(2, Math.ceil(bend / 0.14)));
  const ins1 = sampleSpan(p1, c1, p2, subdivs1);
  if (ins1.length) {
    pts.splice(len - 2, 0, ...ins1);
    totalAdded += ins1.length;
  }

  // On the very first 4-point arc of a sparse 60 Hz stroke, also refine the opening chord p0 -> p1
  if (len === 4 && l0 >= minChord && Math.acos(cos1) > 0.16 && cubics[0]) {
    const maxSub0 = Math.max(2, Math.floor(l0 / minSubStep));
    const subdivs0 = Math.min(5, maxSub0, Math.max(2, Math.ceil(Math.acos(cos1) / 0.14)));
    const ins0 = sampleSpan(p0, cubics[0], p1, subdivs0);
    if (ins0.length) {
      pts.splice(1, 0, ...ins0);
      totalAdded += ins0.length;
    }
  }
  return totalAdded;
}

/**
 * Compute corner lock weight in `[0, 1]` for a single raw vertex `pts[i]`:
 * locks endpoints (`1.0`) and genuine sharp cusps (`cos < -0.38`, > ~112 deg)
 * while leaving all smooth arcs and tight handwriting loops free (`0.0`) so
 * the C2 Uniform Cubic B-Spline renders them glass-smooth.
 */
function bsplineCornerLockAt(pts, i) {
  const n = pts.length;
  if (i <= 0 || i >= n - 1) return 1.0;
  const p0 = pts[i - 1], p1 = pts[i], p2 = pts[i + 1];
  const ax = p1.x - p0.x, ay = p1.y - p0.y;
  const bx = p2.x - p1.x, by = p2.y - p1.y;
  const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
  if (la < 0.3 || lb < 0.3) return 0;
  const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
  if (cos >= -0.38) return 0;
  const u = Math.min(1, (-0.38 - cos) / 0.37);
  return u * u * (3 - 2 * u);
}

/**
 * Online Corner-Aware C2 Uniform Cubic B-Spline evaluator for raw span range
 * `[startIdx .. endIdx]`. Zero intermediate array allocations (~4 us/sample),
 * variation-diminishing (mathematically impossible to overshoot, ring, or facet),
 * preserves sharp cusps, and adaptively subdivides only curved sparse chords so
 * 60 Hz handwriting stays silky smooth and 142-233 Hz strokes stay lean & fast.
 */
function appendBSplineRange(rawPts, startIdx, endIdx, dest, baseWidth = 2.0, smoothBlend = 1.0, includeStart = false) {
  const n = rawPts ? rawPts.length : 0;
  if (n === 0 || endIdx < startIdx) return;
  const sIdx = Math.max(0, startIdx);
  const eIdx = Math.min(n - 1, endIdx);
  if (includeStart) {
    dest.push(rawPts[sIdx]);
  }
  if (eIdx <= sIdx) return;
  if (smoothBlend <= 0.01 || n < 3) {
    for (let i = sIdx + 1; i <= eIdx; i++) dest.push(rawPts[i]);
    return;
  }

  const blend = Math.max(0, Math.min(1, smoothBlend));
  const minSubChord = Math.max(2.2, baseWidth * 0.75);

  for (let i = sIdx; i < eIdx; i++) {
    const p0 = rawPts[i > 0 ? i - 1 : 0];
    const p1 = rawPts[i];
    const p2 = rawPts[i + 1];
    const p3 = rawPts[i + 2 < n ? i + 2 : n - 1];

    const lock1 = 1 - (1 - bsplineCornerLockAt(rawPts, i)) * blend;
    const lock2 = 1 - (1 - bsplineCornerLockAt(rawPts, i + 1)) * blend;

    const b0x_s = (p0.x + 4 * p1.x + p2.x) / 6;
    const b0y_s = (p0.y + 4 * p1.y + p2.y) / 6;
    const b3x_s = (p1.x + 4 * p2.x + p3.x) / 6;
    const b3y_s = (p1.y + 4 * p2.y + p3.y) / 6;

    const b0x = b0x_s + (p1.x - b0x_s) * lock1;
    const b0y = b0y_s + (p1.y - b0y_s) * lock1;
    const b3x = b3x_s + (p2.x - b3x_s) * lock2;
    const b3y = b3y_s + (p2.y - b3y_s) * lock2;

    const c1x_s = (4 * p1.x + 2 * p2.x) / 6;
    const c1y_s = (4 * p1.y + 2 * p2.y) / 6;
    const c2x_s = (2 * p1.x + 4 * p2.x) / 6;
    const c2y_s = (2 * p1.y + 4 * p2.y) / 6;
    const c1x = c1x_s + ((2 * p1.x + p2.x) / 3 - c1x_s) * lock1;
    const c1y = c1y_s + ((2 * p1.y + p2.y) / 3 - c1y_s) * lock1;
    const c2x = c2x_s + ((p1.x + 2 * p2.x) / 3 - c2x_s) * lock2;
    const c2y = c2y_s + ((p1.y + 2 * p2.y) / 3 - c2y_s) * lock2;

    const dx = b3x - b0x;
    const dy = b3y - b0y;
    const chord = Math.hypot(dx, dy);
    let steps = 1;
    if (chord >= minSubChord) {
      const inv = 1 / chord;
      const d1 = Math.abs((c1x - b0x) * dy - (c1y - b0y) * dx) * inv;
      const d2 = Math.abs((c2x - b0x) * dy - (c2y - b0y) * dx) * inv;
      const dev = d1 > d2 ? d1 : d2;
      if (dev > 0.14) {
        steps = Math.min(6, Math.max(2, Math.ceil(Math.sqrt(dev / 0.08)) + 1));
      }
    }

    const w0 = p0.w !== undefined ? p0.w : baseWidth;
    const w1 = p1.w !== undefined ? p1.w : baseWidth;
    const w2 = p2.w !== undefined ? p2.w : w1;
    const w3 = p3.w !== undefined ? p3.w : w2;
    const bw1 = (w0 + 4 * w1 + w2) / 6;
    const bw2 = (w1 + 4 * w2 + w3) / 6;

    const pr0 = p0.p !== undefined ? p0.p : 0.5;
    const pr1 = p1.p !== undefined ? p1.p : 0.5;
    const pr2 = p2.p !== undefined ? p2.p : pr1;
    const pr3 = p3.p !== undefined ? p3.p : pr2;
    const bp1 = (pr0 + 4 * pr1 + pr2) / 6;
    const bp2 = (pr1 + 4 * pr2 + pr3) / 6;

    const t1 = p1.t !== undefined ? p1.t : 0;
    const t2 = p2.t !== undefined ? p2.t : t1;

    if (steps === 1) {
      dest.push({ x: b3x, y: b3y, p: bp2, w: bw2, t: t2 });
    } else {
      for (let k = 1; k <= steps; k++) {
        const u = k / steps;
        const om = 1 - u;
        const om2 = om * om;
        const u2 = u * u;
        const x = om2 * om * b0x + 3 * om2 * u * c1x + 3 * om * u2 * c2x + u2 * u * b3x;
        const y = om2 * om * b0y + 3 * om2 * u * c1y + 3 * om * u2 * c2y + u2 * u * b3y;
        const uw = u2 * (3 - 2 * u);
        dest.push({
          x,
          y,
          p: bp1 + (bp2 - bp1) * uw,
          w: bw1 + (bw2 - bw1) * uw,
          t: t1 + (t2 - t1) * u,
        });
      }
    }
  }
}

/**
 * Emit sagitta-adaptive centripetal Catmull-Rom points for raw chord range
 * `[startIdx .. endIdx]` (inclusive of `rawPts[endIdx]`, excluding `rawPts[startIdx]`
 * when `includeStart` is false) into `dest`. Because `rawPts` stays strictly
 * evenly-spaced at true input cadence (unpolluted by subdivided micro-points),
 * both Taubin tail fairing and cubic tangents stay completely kink-free on
 * tight cursive loops, S-inflections, opening chords, and final chords.
 */
function appendSubdividedRange(rawPts, startIdx, endIdx, dest, baseWidth = 3.0, subdivideCurves = true, includeStart = false) {
  const n = rawPts ? rawPts.length : 0;
  if (n === 0 || endIdx < startIdx) return;
  const sIdx = Math.max(0, startIdx);
  const eIdx = Math.min(n - 1, endIdx);
  if (includeStart) {
    dest.push(rawPts[sIdx]);
  }
  if (eIdx <= sIdx) return;

  const minChord = Math.max(3.0, baseWidth * 0.90);
  let hasSparseChord = false;
  if (subdivideCurves && n >= 3) {
    const minChord2 = minChord * minChord;
    for (let i = sIdx; i < eIdx; i++) {
      const a = rawPts[i];
      const b = rawPts[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      if (dx * dx + dy * dy >= minChord2) {
        hasSparseChord = true;
        break;
      }
    }
  }

  // Fast zero-allocation path for dense 233 Hz input or raw mode: copy references directly.
  if (!hasSparseChord) {
    for (let i = sIdx + 1; i <= eIdx; i++) {
      dest.push(rawPts[i]);
    }
    return;
  }

  // Extract only the local neighborhood `[winStart .. winEnd]` (O(1) per sample)
  const winStart = Math.max(0, sIdx - 2);
  const winEnd = Math.min(n - 1, eIdx + 2);
  const slice = rawPts.slice(winStart, winEnd + 1);
  const cubics = openPolylineToCubics(slice);
  const minSubStep = Math.max(0.85, baseWidth * 0.30);

  for (let i = sIdx; i < eIdx; i++) {
    const a = rawPts[i];
    const b = rawPts[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const chordLen = Math.hypot(dx, dy);
    const cubic = cubics[i - winStart];
    let subdivs = 1;

    if (cubic && chordLen >= minChord) {
      const mid = cubicAt(a, cubic, 0.5);
      const q1 = cubicAt(a, cubic, 0.25);
      const q3 = cubicAt(a, cubic, 0.75);
      const invL = 1 / chordLen;
      const distLine = (pt) => Math.abs((pt.x - a.x) * dy - (pt.y - a.y) * dx) * invL;
      const sag = Math.max(distLine(mid), distLine(q1), distLine(q3));

      let sharpCorner = false;
      if (i > 0) {
        const p0 = rawPts[i - 1];
        const l0 = Math.hypot(a.x - p0.x, a.y - p0.y);
        if (l0 > 0.2) {
          const cos1 = ((a.x - p0.x) * dx + (a.y - p0.y) * dy) / (l0 * chordLen);
          if (cos1 < -0.35) sharpCorner = true;
        }
      }
      if (!sharpCorner && i + 2 < n) {
        const p3 = rawPts[i + 2];
        const l2 = Math.hypot(p3.x - b.x, p3.y - b.y);
        if (l2 > 0.2) {
          const cos2 = (dx * (p3.x - b.x) + dy * (p3.y - b.y)) / (chordLen * l2);
          if (cos2 < -0.35) sharpCorner = true;
        }
      }

      if (!sharpCorner && sag > 0.32) {
        const maxSubByLen = Math.max(2, Math.floor(chordLen / minSubStep));
        const bySag = Math.ceil(Math.sqrt(sag / 0.16)) + 1;
        subdivs = Math.min(6, maxSubByLen, Math.max(2, bySag));
      }
    }

    if (subdivs > 1 && cubic) {
      const ap = a.p !== undefined ? a.p : 0.5;
      const bp = b.p !== undefined ? b.p : ap;
      const aw = a.w !== undefined ? a.w : baseWidth;
      const bw = b.w !== undefined ? b.w : aw;
      const at = a.t !== undefined ? a.t : 0;
      const bt = b.t !== undefined ? b.t : at;
      for (let k = 1; k < subdivs; k++) {
        const u = k / subdivs;
        const uw = u * u * (3 - 2 * u);
        const ep = cubicAt(a, cubic, u);
        dest.push({
          x: ep.x,
          y: ep.y,
          p: ap + (bp - ap) * uw,
          w: aw + (bw - aw) * uw,
          t: at + (bt - at) * u,
        });
      }
    }
    dest.push(b);
  }
}

/**
 * Sample a point at arc-length distance `span` backward (`dir = -1`) or forward
 * (`dir = +1`) from `pts[idx]`, interpolating linearly along the crossing segment.
 */
function walkArcSpan(pts, idx, dir, span, isClosed, nOverride = -1) {
  const n = nOverride > 0 ? nOverride : pts.length;
  let curIdx = idx;
  let acc = 0;
  let steps = 0;
  while (steps < n - 1) {
    const nextIdx = isClosed
      ? (curIdx + dir + n) % n
      : curIdx + dir;
    if (!isClosed && (nextIdx < 0 || nextIdx >= n)) {
      return pts[curIdx];
    }
    const a = pts[curIdx];
    const b = pts[nextIdx];
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (acc + seg >= span && seg > 1e-6) {
      const u = (span - acc) / seg;
      return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
    }
    acc += seg;
    curIdx = nextIdx;
    steps++;
  }
  return pts[curIdx];
}

/**
 * Compute per-vertex corner lock weights in `[0, 1]` using curvature-contrast
 * arc-length chords. Intentional sharp vertices (cusps of 'N', 'z', 'r', 'V',
 * box corners) lock to 1.0 because curvature spikes relative to straighter arms,
 * while tight smooth cursive loops ('0', 'd', 'f', integral hooks) have uniform
 * curvature across neighbors and stay at 0.0 so fairing turns them silky smooth.
 */
function computeCornerLocks(pts, baseWidth = 3.0, isClosed = false) {
  const n = pts.length;
  const locks = new Float64Array(n);
  if (n < 3) return locks;

  // For closed loops, treat the closing vertex as sharing index 0 when within the loop-closure radius
  const dupEnd = isClosed && n >= 4 && Math.hypot(pts[0].x - pts[n - 1].x, pts[0].y - pts[n - 1].y) < 2.5;
  const m = dupEnd ? n - 1 : n;

  if (!isClosed) {
    locks[0] = 1.0;
    locks[n - 1] = 1.0;
  }

  const spanLocal = Math.max(3.6, Math.min(6.4, baseWidth * 1.45));
  const spanMacro = spanLocal * 1.85;
  const turnsLocal = new Float64Array(m);
  const turnsMacro = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    turnsLocal[i] = measureArcTurn(pts, i, spanLocal, isClosed, m);
    turnsMacro[i] = measureArcTurn(pts, i, spanMacro, isClosed, m);
  }

  for (let i = 0; i < m; i++) {
    if (!isClosed && (i === 0 || i === m - 1)) continue;
    const tLocal = turnsLocal[i];
    const tMacro = turnsMacro[i];
    if ((tLocal * tMacro) <= 0) continue;

    const absLocal = Math.abs(tLocal);
    const absMacro = Math.abs(tMacro);
    if (absLocal >= 2.05 && absMacro >= 1.45) {
      // Hairpin or acute cusp persisting across both scales
      locks[i] = 1.0;
      continue;
    }
    if (Math.min(absLocal, absMacro) < 0.85) continue;

    const iBack = stepArcIndex(pts, i, -1, spanMacro, isClosed, m);
    const iFwd = stepArcIndex(pts, i, 1, spanMacro, isClosed, m);
    const tBack = turnsMacro[iBack];
    const tFwd = turnsMacro[iFwd];
    const sameBack = (tBack * tMacro) > 0;
    const sameFwd = (tFwd * tMacro) > 0;
    const mBack = sameBack ? Math.abs(tBack) : 0;
    const mFwd = sameFwd ? Math.abs(tFwd) : 0;
    const avgN = 0.5 * (mBack + mFwd);
    // Inside a continuous curved arc (both neighbors bending the same way at macro scale),
    // demand an even stronger spike before locking so jittered small loops never lock.
    const scale = (sameBack && sameFwd && mBack > 0.20 && mFwd > 0.20) ? 1.15 : 0.85;
    const excess = absMacro - scale * avgN;

    if (excess >= 1.00) {
      locks[i] = 1.0;
    } else if (excess > 0.58) {
      const u = (excess - 0.58) / (1.00 - 0.58);
      locks[i] = u * u * (3 - 2 * u);
    }
  }

  if (dupEnd) {
    locks[n - 1] = locks[0];
  }
  return locks;
}

/**
 * Evaluate a uniform C2 cubic B-spline span defined by four control points
 * `(a, b, c, d)` at parameter `u in [0, 1]`. Both position and pressure/width
 * stay C2-continuous (continuous curvature, zero kinks).
 */
function evalBSplineSpan(a, b, c, d, u, baseWidth) {
  const u2 = u * u;
  const u3 = u2 * u;
  const mu = 1 - u;
  const b0 = (mu * mu * mu) / 6;
  const b1 = (3 * u3 - 6 * u2 + 4) / 6;
  const b2 = (-3 * u3 + 3 * u2 + 3 * u + 1) / 6;
  const b3 = u3 / 6;
  const ap = a.p !== undefined ? a.p : 0.5;
  const bp = b.p !== undefined ? b.p : ap;
  const cp = c.p !== undefined ? c.p : bp;
  const dp = d.p !== undefined ? d.p : cp;
  const aw = a.w !== undefined ? a.w : baseWidth;
  const bw = b.w !== undefined ? b.w : aw;
  const cw = c.w !== undefined ? c.w : bw;
  const dw = d.w !== undefined ? d.w : cw;
  const p = Math.max(0, Math.min(1, b0 * ap + b1 * bp + b2 * cp + b3 * dp));
  const w = Math.max(0.1, b0 * aw + b1 * bw + b2 * cw + b3 * dw);
  const bt = b.t !== undefined ? b.t : 0;
  const ct = c.t !== undefined ? c.t : bt;
  return {
    x: b0 * a.x + b1 * b.x + b2 * c.x + b3 * d.x,
    y: b0 * a.y + b1 * b.y + b2 * c.y + b3 * d.y,
    p,
    w,
    t: bt + (ct - bt) * u,
  };
}

/**
 * Curvature-adaptive C2 uniform cubic B-spline refinement with zero-shrinkage
 * pre-compensation. Upgrades smooth stroke runs between hard corners from C1
 * interpolating chords to Class-A C2 continuous curves (eliminating curvature
 * kinks and 60 Hz polygonal facets) while keeping hard corners and endpoints
 * exact and loop radii non-shrinking.
 */
function refineCurvedSegments(pts, locks, baseWidth = 3.0, isClosed = false) {
  const n = pts.length;
  if (n < 3) return pts;

  const out = [];
  const pushPt = (pt) => {
    const prev = out[out.length - 1];
    if (prev) {
      const dx = pt.x - prev.x, dy = pt.y - prev.y;
      if (dx * dx + dy * dy < 1e-6) return;
    }
    out.push(pt);
  };

  const emitBSplineSegment = (a, b, c, d, includeStart) => {
    const cdx = c.x - b.x, cdy = c.y - b.y;
    const chordLen = Math.hypot(cdx, cdy);

    let subdivs = 1;
    if (chordLen > Math.max(0.8, baseWidth * 0.28)) {
      const v0x = b.x - a.x, v0y = b.y - a.y;
      const v2x = d.x - c.x, v2y = d.y - c.y;
      const l0 = Math.hypot(v0x, v0y);
      const l2 = Math.hypot(v2x, v2y);
      let bend = 0;
      if (l0 > 1e-4) {
        const cos1 = Math.max(-1, Math.min(1, (v0x * cdx + v0y * cdy) / (l0 * chordLen)));
        bend += Math.acos(cos1);
      }
      if (l2 > 1e-4) {
        const cos2 = Math.max(-1, Math.min(1, (cdx * v2x + cdy * v2y) / (chordLen * l2)));
        bend += Math.acos(cos2);
      }
      if (bend > 0.08) {
        subdivs = Math.min(6, Math.max(2, Math.ceil(bend / 0.14)));
      } else if (bend > 0.04 && chordLen > 3.5) {
        subdivs = Math.min(3, Math.ceil(chordLen / 3.2));
      }
    }

    const startK = includeStart ? 0 : 1;
    for (let k = startK; k <= subdivs; k++) {
      pushPt(evalBSplineSpan(a, b, c, d, k / subdivs, baseWidth));
    }
  };

  // Gentle inverse-B-spline pre-compensation keeps loop radii exact (< 1% drift)
  const precompensate = (arr, closed) => {
    const m = arr.length;
    const res = new Array(m);
    for (let i = 0; i < m; i++) {
      if (!closed && (i === 0 || i === m - 1)) {
        res[i] = arr[i];
        continue;
      }
      const p0 = arr[(i - 1 + m) % m];
      const p1 = arr[i];
      const p2 = arr[(i + 1) % m];
      const l0 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const l1 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const midX = 0.5 * (p0.x + p2.x);
      const midY = 0.5 * (p0.y + p2.y);
      let bx = (p1.x - midX) * 0.28;
      let by = (p1.y - midY) * 0.28;
      const bLen = Math.hypot(bx, by);
      const maxB = 0.25 * Math.min(l0, l1);
      if (bLen > maxB && bLen > 1e-6) {
        const s = maxB / bLen;
        bx *= s;
        by *= s;
      }
      res[i] = { ...p1, x: p1.x + bx, y: p1.y + by };
    }
    return res;
  };

  // Seamless periodic C2 cubic B-spline for smooth closed loops without hard corners
  if (isClosed) {
    let anyHardCorner = false;
    for (let i = 0; i < n; i++) {
      if (locks[i] >= 0.85) { anyHardCorner = true; break; }
    }
    if (!anyHardCorner) {
      const dupEnd = Math.hypot(pts[0].x - pts[n - 1].x, pts[0].y - pts[n - 1].y) < 2.5;
      const m = dupEnd ? n - 1 : n;
      if (m >= 3) {
        const ctrl = precompensate(pts.slice(0, m), true);
        for (let s = 0; s < m; s++) {
          emitBSplineSegment(
            ctrl[(s - 1 + m) % m],
            ctrl[s],
            ctrl[(s + 1) % m],
            ctrl[(s + 2) % m],
            s === 0,
          );
        }
        if (out.length >= 4) {
          out[out.length - 1] = { ...out[out.length - 1], x: out[0].x, y: out[0].y };
        }
        return out;
      }
    }
  }

  let runStart = 0;
  for (let i = 1; i < n; i++) {
    const isHardCorner = i < n - 1 && locks[i] >= 0.85;
    const isEnd = i === n - 1;
    if (!isHardCorner && !isEnd) continue;

    const run = pts.slice(runStart, i + 1);
    if (run.length <= 2) {
      for (let j = 0; j < run.length; j++) pushPt(run[j]);
    } else {
      const ctrl = precompensate(run, false);
      const m = ctrl.length;
      // Phantom endpoints yield exact endpoint interpolation B(0) = ctrl[0], B(1) = ctrl[m-1]
      const pFirst = {
        x: 2 * ctrl[0].x - ctrl[1].x,
        y: 2 * ctrl[0].y - ctrl[1].y,
        p: ctrl[0].p,
        w: ctrl[0].w,
        t: ctrl[0].t,
      };
      const pLast = {
        x: 2 * ctrl[m - 1].x - ctrl[m - 2].x,
        y: 2 * ctrl[m - 1].y - ctrl[m - 2].y,
        p: ctrl[m - 1].p,
        w: ctrl[m - 1].w,
        t: ctrl[m - 1].t,
      };
      for (let s = 0; s < m - 1; s++) {
        const a = s === 0 ? pFirst : ctrl[s - 1];
        const b = ctrl[s];
        const c = ctrl[s + 1];
        const d = s + 2 >= m ? pLast : ctrl[s + 2];
        emitBSplineSegment(a, b, c, d, s === 0);
      }
    }
    runStart = i;
  }

  if (isClosed && out.length >= 4) {
    out[out.length - 1] = {
      ...out[out.length - 1],
      x: out[0].x,
      y: out[0].y,
    };
  }
  return out;
}

/**
 * Zero-phase post-stroke vector fairing & curvature-adaptive refinement run once
 * on pen-up. Eliminates hand tremor, lift-off micro-hooks, width wobble, and
 * 60 Hz polygonal faceting on tight cursive loops while preserving sharp corners
 * and loop dimensions with zero shrinkage.
 */
function polishStrokePoints(pts, opts = {}) {
  if (!pts || pts.length < 3) return pts ? pts.map(p => ({ ...p })) : [];
  if (typeof isAxisAlignedRect === 'function' && isAxisAlignedRect(pts)) {
    return pts.map(p => ({ ...p }));
  }

  const smoothing = opts.smoothing !== undefined ? Math.max(0, Math.min(1, Number(opts.smoothing))) : 0.55;
  const baseWidth = opts.baseWidth || (pts[0].w || 3.0);
  const gamma = opts.gamma || 1.0;
  const isHighlighter = !!opts.isHighlighter;
  const simulateTaper = !!opts.simulateTaper;
  if (smoothing <= 0.01) return pts.map(p => ({ ...p }));

  let cur = pts.map(p => ({
    x: p.x,
    y: p.y,
    p: p.p !== undefined ? p.p : 0.5,
    w: p.w !== undefined ? p.w : baseWidth,
    t: p.t !== undefined ? p.t : 0,
  }));

  // 1. Suppress tiny directional-reversal lift-off hooks at stroke end
  if (!isHighlighter && smoothing >= 0.15) {
    const hookMaxLen = Math.max(2.2, baseWidth * 0.90);
    for (let trim = 0; trim < 2 && cur.length >= 5; trim++) {
      const n = cur.length;
      const a = cur[n - 3], b = cur[n - 2], c = cur[n - 1];
      const v0x = b.x - a.x, v0y = b.y - a.y;
      const v1x = c.x - b.x, v1y = c.y - b.y;
      const l0 = Math.hypot(v0x, v0y);
      const l1 = Math.hypot(v1x, v1y);
      if (l1 < hookMaxLen && l0 > 0.3 && l1 > 1e-4) {
        const cos = (v0x * v1x + v0y * v1y) / (l0 * l1);
        if (cos < -0.10 && c.p <= b.p + 0.06) {
          cur.pop();
          continue;
        }
      }
      break;
    }
    // Also trim tiny touch-down nib-bounce reversal at stroke start
    if (cur.length >= 6) {
      const a = cur[0], b = cur[1], c = cur[2];
      const v0x = b.x - a.x, v0y = b.y - a.y;
      const v1x = c.x - b.x, v1y = c.y - b.y;
      const l0 = Math.hypot(v0x, v0y);
      const l1 = Math.hypot(v1x, v1y);
      if (l0 < Math.max(1.8, baseWidth * 0.65) && l1 > 0.4 && l0 > 1e-4) {
        const cos = (v0x * v1x + v0y * v1y) / (l0 * l1);
        if (cos < -0.25) cur.shift();
      }
    }
  }

  const isClosed = isClosedLoop(cur, baseWidth);

  // 2. Prune micro-bunched nearly collinear clutter before fairing so tiny
  //    sub-pixel clusters can't introduce noisy normal flips.
  const minPruneDist = Math.max(0.45, Math.min(0.95, baseWidth * 0.22));
  if (cur.length >= 6) {
    const pruned = [cur[0]];
    for (let i = 1; i < cur.length - 1; i++) {
      const prev = pruned[pruned.length - 1];
      const p = cur[i];
      const next = cur[i + 1];
      const dPrev = Math.hypot(p.x - prev.x, p.y - prev.y);
      if (dPrev < minPruneDist) {
        const dNext = Math.hypot(next.x - p.x, next.y - p.y);
        const dp = Math.abs(p.p - prev.p);
        if (dNext > 1e-4 && dp < 0.05) {
          const cos = ((p.x - prev.x) * (next.x - p.x) + (p.y - prev.y) * (next.y - p.y)) / (Math.max(1e-6, dPrev) * dNext);
          if (cos > 0.90) continue;
        }
      }
      pruned.push(p);
    }
    pruned.push(cur[cur.length - 1]);
    if (pruned.length >= 4) cur = pruned;
  }

  // 3. Curvature-contrast corner detection + chord-length-weighted damped Taubin fairing
  const n = cur.length;
  const locks = computeCornerLocks(cur, baseWidth, isClosed);
  const dupEnd = isClosed && n >= 4 && Math.hypot(cur[0].x - cur[n - 1].x, cur[0].y - cur[n - 1].y) < 2.5;
  const m = dupEnd ? n - 1 : n;
  if (dupEnd) {
    cur[0].x = 0.5 * (cur[0].x + cur[n - 1].x);
    cur[0].y = 0.5 * (cur[0].y + cur[n - 1].y);
    cur[0].p = 0.5 * (cur[0].p + cur[n - 1].p);
  }

  const passes = isHighlighter
    ? Math.max(1, Math.round(1 + smoothing * 3))
    : Math.max(2, Math.round(2 + smoothing * 8));
  const lambda = 0.45;
  const mu = -0.465;

  const tmpX = new Float64Array(m);
  const tmpY = new Float64Array(m);
  const taubinStep = (factor) => {
    for (let i = 0; i < m; i++) {
      const free = 1.0 - locks[i];
      if (free <= 1e-4 || (!isClosed && (i === 0 || i === m - 1))) {
        tmpX[i] = cur[i].x;
        tmpY[i] = cur[i].y;
        continue;
      }
      const p0 = isClosed ? cur[(i - 1 + m) % m] : cur[i - 1];
      const p1 = cur[i];
      const p2 = isClosed ? cur[(i + 1) % m] : cur[i + 1];
      const l0 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const l1 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const sumL = l0 + l1;
      if (sumL < 1e-6) {
        tmpX[i] = p1.x;
        tmpY[i] = p1.y;
        continue;
      }
      const qx = (l1 * p0.x + l0 * p2.x) / sumL;
      const qy = (l1 * p0.y + l0 * p2.y) / sumL;
      const k = factor * free;
      tmpX[i] = p1.x + (qx - p1.x) * k;
      tmpY[i] = p1.y + (qy - p1.y) * k;
    }
    for (let i = 0; i < m; i++) {
      cur[i].x = tmpX[i];
      cur[i].y = tmpY[i];
    }
  };

  for (let pass = 0; pass < passes; pass++) {
    taubinStep(lambda);
    taubinStep(mu);
  }
  if (dupEnd) {
    cur[n - 1].x = cur[0].x;
    cur[n - 1].y = cur[0].y;
  }

  // 4. Zero-phase pressure & width fairing (keeps canvas w and PDF p in exact sync)
  if (!isHighlighter && n >= 3) {
    const pPasses = smoothing >= 0.4 ? 4 : 2;
    const tmpP = new Float64Array(m);
    for (let pass = 0; pass < pPasses; pass++) {
      for (let i = 0; i < m; i++) {
        if (!isClosed && (i === 0 || i === m - 1)) {
          tmpP[i] = cur[i].p;
          continue;
        }
        const p0 = isClosed ? cur[(i - 1 + m) % m].p : cur[i - 1].p;
        const p1 = cur[i].p;
        const p2 = isClosed ? cur[(i + 1) % m].p : cur[i + 1].p;
        tmpP[i] = 0.25 * p0 + 0.5 * p1 + 0.25 * p2;
      }
      for (let i = 0; i < m; i++) cur[i].p = tmpP[i];
    }
    if (dupEnd) cur[n - 1].p = cur[0].p;

    // Gentle organic start/end taper for non-pressure (mouse/trackpad) strokes
    if (simulateTaper && !isClosed && n >= 4) {
      const cumLen = new Float64Array(n);
      for (let i = 1; i < n; i++) {
        cumLen[i] = cumLen[i - 1] + Math.hypot(cur[i].x - cur[i - 1].x, cur[i].y - cur[i - 1].y);
      }
      const totalLen = cumLen[n - 1];
      if (totalLen > baseWidth * 3.0) {
        const taperStart = Math.min(totalLen * 0.22, Math.max(6.0, baseWidth * 3.2));
        const taperEnd = Math.min(totalLen * 0.28, Math.max(8.0, baseWidth * 4.2));
        for (let i = 0; i < n; i++) {
          let tf = 1.0;
          if (cumLen[i] < taperStart) {
            const u = cumLen[i] / taperStart;
            tf = Math.min(tf, 0.45 + 0.55 * (u * (2 - u)));
          }
          const rem = totalLen - cumLen[i];
          if (rem < taperEnd) {
            const u = rem / taperEnd;
            tf = Math.min(tf, 0.30 + 0.70 * (u * (2 - u)));
          }
          cur[i].p *= tf;
        }
      }
    }

    for (let i = 0; i < n; i++) {
      const clampedP = cur[i].p < 0 ? 0 : (cur[i].p > 1 ? 1 : cur[i].p);
      cur[i].p = clampedP;
      const c = gamma === 1.0 ? clampedP : Math.pow(clampedP, gamma);
      cur[i].w = baseWidth * (0.30 + 0.70 * c);
    }
  }

  // 5. Curvature-adaptive Catmull-Rom subdivision for sparse curved segments
  cur = refineCurvedSegments(cur, locks, baseWidth, isClosed);
  return cur;
}

function smoothStrokePoints(pts, passes = 1) {
  if (!pts || pts.length < 3) return pts ? pts.slice() : [];
  if (typeof isAxisAlignedRect === 'function' && isAxisAlignedRect(pts)) return pts.slice();
  const baseW = (pts[0] && pts[0].w) || 2.0;
  const isClosed = isClosedLoop(pts, baseW);
  const cur = pts.map(p => ({ ...p }));
  const n = cur.length;
  const locks = computeCornerLocks(cur, baseW, isClosed);
  const tmpX = new Float64Array(n);
  const tmpY = new Float64Array(n);
  const tmpW = new Float64Array(n);
  const step = (factor, doW) => {
    for (let i = 0; i < n; i++) {
      const free = 1.0 - locks[i];
      const w1 = cur[i].w !== undefined ? cur[i].w : (cur[i].p !== undefined ? cur[i].p * 2.0 : 2.0);
      if (free <= 1e-4 || (!isClosed && (i === 0 || i === n - 1))) {
        tmpX[i] = cur[i].x;
        tmpY[i] = cur[i].y;
        tmpW[i] = w1;
        continue;
      }
      const p0 = isClosed ? cur[(i - 1 + n) % n] : cur[i - 1];
      const p1 = cur[i];
      const p2 = isClosed ? cur[(i + 1) % n] : cur[i + 1];
      const l0 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const l1 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const sumL = l0 + l1;
      if (sumL < 1e-6) {
        tmpX[i] = p1.x;
        tmpY[i] = p1.y;
        tmpW[i] = w1;
        continue;
      }
      const qx = (l1 * p0.x + l0 * p2.x) / sumL;
      const qy = (l1 * p0.y + l0 * p2.y) / sumL;
      const k = factor * free;
      tmpX[i] = p1.x + (qx - p1.x) * k;
      tmpY[i] = p1.y + (qy - p1.y) * k;
      if (doW) {
        const w0 = p0.w !== undefined ? p0.w : (p0.p !== undefined ? p0.p * 2.0 : 2.0);
        const w2 = p2.w !== undefined ? p2.w : (p2.p !== undefined ? p2.p * 2.0 : 2.0);
        tmpW[i] = 0.25 * w0 + 0.5 * w1 + 0.25 * w2;
      } else {
        tmpW[i] = w1;
      }
    }
    for (let i = 0; i < n; i++) {
      cur[i].x = tmpX[i];
      cur[i].y = tmpY[i];
      if (doW) cur[i].w = tmpW[i];
    }
  };
  for (let pass = 0; pass < passes; pass++) {
    step(0.50, true);
    step(-0.525, false);
  }
  return cur;
}


function computeStrokeBbox(pts, baseWidth = 2.0) {
  const len = pts ? pts.length : 0;
  if (!len) return [0, 0, 0, 0];
  // Shape control points (tagged `sk`, Plan 095): bound the drawn shape. The
  // arrowhead flags aren't on the points, so lines are bounded as if both
  // ends had heads (a slightly generous box is fine for culling and hits).
  const p0 = pts[0];
  if (p0 && p0.sk) {
    const k = p0.sk;
    return shapeBbox({ kind: k, points: pts.map(p => [p.x, p.y]), stroke_width: baseWidth || 2.0,
      arrow_start: k === 'line' || k === 'arrow', arrow_end: k === 'line' || k === 'arrow' });
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const halfW = (baseWidth || 2.0) * 0.5;
  if (p0 && p0.x !== undefined) {
    for (let i = 0; i < len; i++) {
      const p = pts[i];
      const x = p.x;
      const y = p.y;
      const pw = p.w;
      const w = (pw !== undefined && pw !== 0) ? pw * 0.5 : halfW;
      const x0 = x - w, x1 = x + w;
      const y0 = y - w, y1 = y + w;
      if (x0 < minX) minX = x0;
      if (y0 < minY) minY = y0;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
    }
  } else {
    for (let i = 0; i < len; i++) {
      const p = pts[i];
      const x = p[0];
      const y = p[1];
      const x0 = x - halfW, x1 = x + halfW;
      const y0 = y - halfW, y1 = y + halfW;
      if (x0 < minX) minX = x0;
      if (y0 < minY) minY = y0;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
    }
  }
  return [minX, minY, maxX, maxY];
}

/* ============================================================================
 * Freehand Ink-to-Shape recognition (Hold-to-Snap)
 * Detects a deliberately-held freehand pen/highlighter stroke as a straight
 * line, rectangle, ellipse/circle or triangle, returning a clean vector point
 * list that can replace the raw samples before commit.
 * ========================================================================== */

function distToSegment(px, py, x1, y1, x2, y2) {
  const l2 = (x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1);
  if (l2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * (x2 - x1)), py - (y1 + t * (y2 - y1)));
}

/** Iterative Ramer–Douglas–Peucker polyline simplification. */
function rdpSimplify(pts, eps) {
  if (!pts || pts.length <= 2) return pts ? pts.slice() : [];
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    if (last <= first + 1) continue;
    const a = pts[first];
    const b = pts[last];
    let maxD = -1;
    let maxIdx = -1;
    for (let i = first + 1; i < last; i++) {
      const d = distToSegment(pts[i].x, pts[i].y, a.x, a.y, b.x, b.y);
      if (d > maxD) { maxD = d; maxIdx = i; }
    }
    if (maxD > eps && maxIdx > 0) {
      keep[maxIdx] = 1;
      stack.push([first, maxIdx], [maxIdx, last]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

function shapeLinePoints(a, b, baseW) {
  const points = [];
  const steps = 20;
  const w = baseW;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    points.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y), p: 0.8, w });
  }
  return points;
}

/** Dense closed polygon; `verts` must repeat the first vertex at the end. */
function shapePolygonPoints(verts, baseW, samplesPerEdge = 16) {
  const points = [];
  const w = baseW * 0.68;
  for (let e = 0; e < verts.length - 1; e++) {
    const pA = verts[e];
    const pB = verts[e + 1];
    for (let i = (e === 0 ? 0 : 1); i <= samplesPerEdge; i++) {
      const t = i / samplesPerEdge;
      points.push({ x: pA[0] + t * (pB[0] - pA[0]), y: pA[1] + t * (pB[1] - pA[1]), p: 0.5, w });
    }
  }
  return points;
}

function shapeEllipsePoints(cx, cy, rx, ry, baseW, steps = 64) {
  const points = [];
  const w = baseW * 0.68;
  for (let i = 0; i <= steps; i++) {
    const theta = (i / steps) * Math.PI * 2;
    points.push({ x: cx + rx * Math.cos(theta), y: cy + ry * Math.sin(theta), p: 0.5, w });
  }
  return points;
}

function dedupeConsecutive(corners, tol) {
  const out = [];
  for (const p of corners) {
    const prev = out[out.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) <= tol) continue;
    out.push(p);
  }
  return out;
}

function interiorAngles(corners) {
  const n = corners.length;
  const angles = [];
  for (let i = 0; i < n; i++) {
    const prev = corners[(i - 1 + n) % n];
    const cur = corners[i];
    const next = corners[(i + 1) % n];
    const v1x = prev.x - cur.x, v1y = prev.y - cur.y;
    const v2x = next.x - cur.x, v2y = next.y - cur.y;
    const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-6 || l2 < 1e-6) { angles.push(0); continue; }
    let cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
    cos = Math.max(-1, Math.min(1, cos));
    angles.push((Math.acos(cos) * 180) / Math.PI);
  }
  return angles;
}

/**
 * Classify a freehand stroke as a geometric primitive.
 * @param {Array<{x:number,y:number}>} pts page-local stroke points
 * @param {number} baseW stroke base width
 * @returns {{kind:string, points:Array, corners?:Array}|null} null when the
 *          stroke is not confidently one of line/rect/ellipse/triangle
 */
function recognizeFreehandShape(pts, baseW = 2.5) {
  if (!Array.isArray(pts) || pts.length < 6) return null;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let arcLen = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (i > 0) arcLen += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
  }
  if (arcLen < 28) return null;

  const width = maxX - minX;
  const height = maxY - minY;
  const first = pts[0];
  const last = pts[pts.length - 1];
  const endDist = Math.hypot(last.x - first.x, last.y - first.y);

  // ---- 1. Straight line -------------------------------------------------
  const lineTol = Math.max(8, 0.055 * arcLen);
  let maxDev = 0;
  for (let i = 0; i < pts.length; i++) {
    const d = distToSegment(pts[i].x, pts[i].y, first.x, first.y, last.x, last.y);
    if (d > maxDev) maxDev = d;
  }
  if (endDist > 0 && endDist / arcLen >= 0.90 && maxDev <= lineTol) {
    let angle = Math.atan2(last.y - first.y, last.x - first.x);
    const step = Math.PI / 4;
    const snapped = Math.round(angle / step) * step;
    let diff = Math.abs(angle - snapped);
    if (diff > Math.PI) diff = Math.PI * 2 - diff;
    if (diff <= (4 * Math.PI) / 180) angle = snapped;
    const end = { x: first.x + endDist * Math.cos(angle), y: first.y + endDist * Math.sin(angle) };
    return { kind: 'line', points: shapeLinePoints(first, end, baseW), corners: [{ x: first.x, y: first.y }, end] };
  }

  // ---- 2. Closed loop: triangle / rectangle / ellipse -------------------
  const closed = endDist <= Math.max(32, 0.24 * arcLen) && width >= 16 && height >= 16;
  if (closed) {
    const diag = Math.hypot(width, height);
    const tol = Math.max(4, 0.045 * diag);
    let corners = dedupeConsecutive(rdpSimplify(pts, tol), tol);
    if (corners.length > 1) {
      const tip = corners[corners.length - 1];
      if (Math.hypot(tip.x - corners[0].x, tip.y - corners[0].y) < 0.20 * diag) {
        corners = corners.slice(0, -1);
      }
    }

    if (corners.length === 3) {
      const verts = [
        [corners[0].x, corners[0].y],
        [corners[1].x, corners[1].y],
        [corners[2].x, corners[2].y],
        [corners[0].x, corners[0].y],
      ];
      return { kind: 'triangle', points: shapePolygonPoints(verts, baseW), corners };
    }

    if (corners.length === 4) {
      const angles = interiorAngles(corners);
      const rectLike = angles.every((a) => a >= 62 && a <= 118);
      if (rectLike) {
        const verts = [
          [minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY],
        ];
        return { kind: 'rect', points: shapePolygonPoints(verts, baseW, 10), corners };
      }
    }

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    let rx = width / 2;
    let ry = height / 2;
    if (rx < 1e-6 || ry < 1e-6) return null;
    let deviation = 0;
    for (let i = 0; i < pts.length; i++) {
      const nx = (pts[i].x - cx) / rx;
      const ny = (pts[i].y - cy) / ry;
      deviation += Math.abs(Math.hypot(nx, ny) - 1);
    }
    const eps = deviation / pts.length;
    if (eps <= 0.17) {
      // Snap near-circular loops to a true circle.
      if (Math.abs(width - height) / Math.max(width, height) <= 0.14) {
        const r = (width + height) / 4;
        rx = r;
        ry = r;
      }
      return { kind: 'ellipse', points: shapeEllipsePoints(cx, cy, rx, ry, baseW) };
    }
  }

  return null;
}


class Stroke {
  constructor(opts = {}) {
    this.id = crypto.randomUUID ? crypto.randomUUID()
                                : String(Math.random()).slice(2);
    this.kind = opts.kind || 'pen';
    this.rgb = opts.rgb || [0.08, 0.09, 0.14];
    this.base_width = opts.baseWidth || 3.0;
    this.cssColor = `rgb(${this.rgb.map(v => Math.round(v * 255)).join(',')})`;
    this.samples = [];
    this._pts = [];            // {x, y, w} in CSS px, post-filter
    const minCut = opts.minCutoff !== undefined ? opts.minCutoff : 3.9;
    const bCut = opts.beta !== undefined ? opts.beta : 0.04;
    const dCut = opts.dCutoff !== undefined ? opts.dCutoff : 10.0;
    this._fx = new OneEuro(minCut, bCut, dCut);
    this._fy = new OneEuro(minCut, bCut, dCut);
    this._f2d = new OneEuro2D(minCut, bCut, dCut);
    this._p = null;
    this._gamma = opts.gamma || 1.0;
    this._smoothing = opts.smoothing !== false;
    this._warmup = 0;          // Huion reports garbage pressure on entry
    this._cachedPath2D = null;
    this.bbox = [Infinity, Infinity, -Infinity, -Infinity];
  }

  widthFor(p) {
    const c = Math.pow(Math.max(0, Math.min(1, p)), this._gamma);
    return this.base_width * (0.30 + 0.70 * c);
  }

  push(x, y, pressure, tMs) {
    this._warmup++;
    let p = pressure;
    if (this._warmup === 1 && p > 0.85) p = 0.55;

    let fx = x;
    let fy = y;
    if (this._smoothing) {
      if (this._f2d) {
        const out = this._f2d.filter(x, y, tMs);
        fx = out.x;
        fy = out.y;
      } else {
        fx = this._fx.filter(x, tMs);
        fy = this._fy.filter(y, tMs);
      }
    }
    this._p = this._p === null ? p : this._p + 0.35 * (p - this._p);   // EMA on pressure

    const last = this._pts[this._pts.length - 1];
    if (last && Math.hypot(fx - last.x, fy - last.y) < 0.05) return null; // dedup

    const w = this.widthFor(this._p);
    const pt = { x: fx, y: fy, w, p: this._p, t: tMs };
    this._pts.push(pt);
    this.samples.push([fx, fy, this._p, tMs]);

    const r = w / 2;
    if (fx - r < this.bbox[0]) this.bbox[0] = fx - r;
    if (fy - r < this.bbox[1]) this.bbox[1] = fy - r;
    if (fx + r > this.bbox[2]) this.bbox[2] = fx + r;
    if (fy + r > this.bbox[3]) this.bbox[3] = fy + r;

    return pt;
  }

  getPath2D() {
    if (!this._cachedPath2D) {
      this._cachedPath2D = getPath2D(this);
    }
    return this._cachedPath2D;
  }

  get points() { return this._pts; }
  set points(val) { this._pts = val; }
  get last() { return this._pts[this._pts.length - 1]; }
}

function addDotToPath(path, p) {
  const w = (p && p.w !== undefined && !isNaN(p.w)) ? p.w : ((p && p.p !== undefined) ? p.p * 2.0 : 2.0);
  const r = Math.max(0.1, w / 2);
  path.moveTo(p.x + r, p.y);
  path.arc(p.x, p.y, r, 0, Math.PI * 2);
}

function addSegmentToPath(path, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const L = Math.hypot(dx, dy) || 1e-6;
  const nx = -dy / L, ny = dx / L;
  const wa = (a && a.w !== undefined && !isNaN(a.w)) ? a.w : ((a && a.p !== undefined) ? a.p * 2.0 : 2.0);
  const wb = (b && b.w !== undefined && !isNaN(b.w)) ? b.w : ((b && b.p !== undefined) ? b.p * 2.0 : 2.0);
  const ha = Math.max(0.05, wa / 2), hb = Math.max(0.05, wb / 2);
  path.moveTo(a.x + nx * ha, a.y + ny * ha);
  path.lineTo(b.x + nx * hb, b.y + ny * hb);
  path.lineTo(b.x - nx * hb, b.y - ny * hb);
  path.lineTo(a.x - nx * ha, a.y - ny * ha);
  path.closePath();
  path.moveTo(b.x + hb, b.y);
  path.arc(b.x, b.y, hb, 0, Math.PI * 2);
}

function getChiselPath2D(rawPts, baseH = 16.0) {
  if (typeof Path2D === 'undefined' || !rawPts || !rawPts.length) return null;
  const path = new Path2D();
  const halfH = (baseH || 16.0) / 2;
  // 45-degree chisel normal vector
  const nx = 0.70710678 * halfH;
  const ny = 0.70710678 * halfH;

  if (rawPts.length === 1) {
    const p = rawPts[0];
    path.moveTo(p.x - nx, p.y - ny);
    path.lineTo(p.x + nx, p.y + ny);
    path.lineTo(p.x + nx + 2, p.y + ny);
    path.lineTo(p.x - nx + 2, p.y - ny);
    path.closePath();
    return path;
  }

  const pts = chaikinSubdivide(rawPts, 1);
  if (pts.length < 2) return null;

  // Upper chisel contour
  path.moveTo(pts[0].x - nx, pts[0].y - ny);
  for (let i = 1; i < pts.length; i++) {
    const mx = (pts[i - 1].x + pts[i].x) / 2 - nx;
    const my = (pts[i - 1].y + pts[i].y) / 2 - ny;
    path.quadraticCurveTo(pts[i - 1].x - nx, pts[i - 1].y - ny, mx, my);
  }
  const last = pts[pts.length - 1];
  path.lineTo(last.x - nx, last.y - ny);

  // Chisel end cap
  path.lineTo(last.x + nx, last.y + ny);

  // Lower chisel contour
  for (let i = pts.length - 1; i > 0; i--) {
    const mx = (pts[i].x + pts[i - 1].x) / 2 + nx;
    const my = (pts[i].y + pts[i - 1].y) / 2 + ny;
    path.quadraticCurveTo(pts[i].x + nx, pts[i].y + ny, mx, my);
  }
  path.lineTo(pts[0].x + nx, pts[0].y + ny);

  // Chisel start cap
  path.closePath();
  return path;
}

function isAxisAlignedRect(pts) {
  if (!pts || pts.length < 4) return null;
  const n = pts.length;
  const cdx = pts[0].x - pts[n - 1].x;
  const cdy = pts[0].y - pts[n - 1].y;
  if (cdx * cdx + cdy * cdy >= 4.0) return null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const bw = maxX - minX;
  const bh = maxY - minY;
  if (bw < 4 || bh < 4) return null;
  // Scale tolerances to bbox size AND require all 4 bbox corners to be visited
  // so small handwritten '0'/'o' loops are never misclassified as rectangles.
  const eps = Math.min(1.0, Math.min(bw, bh) * 0.06);
  const cornerEps = Math.min(2.0, Math.min(bw, bh) * 0.14);
  let hasTL = false, hasTR = false, hasBR = false, hasBL = false;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const dL = Math.abs(p.x - minX);
    const dR = Math.abs(p.x - maxX);
    const dT = Math.abs(p.y - minY);
    const dB = Math.abs(p.y - maxY);
    if (dL >= eps && dR >= eps && dT >= eps && dB >= eps) return null;
    if (dL < cornerEps && dT < cornerEps) hasTL = true;
    if (dR < cornerEps && dT < cornerEps) hasTR = true;
    if (dR < cornerEps && dB < cornerEps) hasBR = true;
    if (dL < cornerEps && dB < cornerEps) hasBL = true;
  }
  if (hasTL && hasTR && hasBR && hasBL) {
    return [minX, minY, maxX, maxY];
  }
  return null;
}

// Reusable typed-array scratch buffers for zero-allocation ribbon tessellation.
let _snCap = 0;
let _snx = new Float64Array(0);
let _sny = new Float64Array(0);
let _edgeCap = 0;
let _lx = new Float64Array(0);
let _ly = new Float64Array(0);
let _rx = new Float64Array(0);
let _ry = new Float64Array(0);
let _kt = new Float64Array(0);
let _mx = new Float64Array(0);
let _my = new Float64Array(0);
let _mw = new Float64Array(0);

function ensureRibbonBuf(n) {
  if (n > _snCap) {
    let cap = _snCap || 128;
    while (cap < n) cap *= 2;
    _snCap = cap;
    _snx = new Float64Array(cap);
    _sny = new Float64Array(cap);
  }
  ensureEdgeBuf(n);
}

function ensureEdgeBuf(n) {
  if (n <= _edgeCap) return;
  let cap = _edgeCap || 128;
  while (cap < n) cap *= 2;
  const oldLx = _lx, oldLy = _ly, oldRx = _rx, oldRy = _ry;
  _edgeCap = cap;
  _lx = new Float64Array(cap);
  _ly = new Float64Array(cap);
  _rx = new Float64Array(cap);
  _ry = new Float64Array(cap);
  if (oldLx.length) {
    _lx.set(oldLx);
    _ly.set(oldLy);
    _rx.set(oldRx);
    _ry.set(oldRy);
  }
  _kt = new Float64Array(cap);
  _mx = new Float64Array(cap);
  _my = new Float64Array(cap);
  _mw = new Float64Array(cap);
}

/**
 * Emit centripetal Catmull-Rom cubics for (xs[0..n], ys[0..n]) directly onto
 * `target` (CanvasRenderingContext2D or Path2D) in a single streaming pass
 * using scalar registers (zero intermediate array writes and zero per-segment
 * clamp sqrt except on rare overshoot segments).
 */
function traceOpenCubicEdge(target, xs, ys, n) {
  if (n < 2) return;
  if (n === 2) {
    const ax = xs[0], ay = ys[0], bx = xs[1], by = ys[1];
    const dx = bx - ax, dy = by - ay;
    target.bezierCurveTo(ax + dx / 3, ay + dy / 3, ax + (2 * dx) / 3, ay + (2 * dy) / 3, bx, by);
    return;
  }

  const inv3 = 1 / 3;
  let p1x = xs[0], p1y = ys[0];
  let p2x = xs[1], p2y = ys[1];
  let dxPrev = p2x - p1x, dyPrev = p2y - p1y;
  const l2_0 = dxPrev * dxPrev + dyPrev * dyPrev;
  const s0 = Math.sqrt(Math.sqrt(l2_0));
  let dtPrev = s0 > 1e-4 ? s0 : 1e-4;

  let p3x = xs[2], p3y = ys[2];
  let dxCur = p3x - p2x, dyCur = p3y - p2y;
  let l2Cur = dxCur * dxCur + dyCur * dyCur;
  const s1 = Math.sqrt(Math.sqrt(l2Cur));
  let dtCur = s1 > 1e-4 ? s1 : 1e-4;

  // Start tangent m[0] (three-point one-sided derivative)
  const d01 = (dtPrev + dtCur) > 1e-4 ? (dtPrev + dtCur) : 1e-4;
  const d1s = dtCur > 1e-4 ? dtCur : 1e-4;
  const w0a = (2 * dtPrev + dtCur) / dtPrev;
  const w0b = dtPrev / d1s;
  const m0x = (w0a * dxPrev - w0b * dxCur) / d01;
  const m0y = (w0a * dyPrev - w0b * dyCur) / d01;

  // Interior tangent m[1] (second-order non-uniform Bessel)
  const dtSum0 = dtPrev + dtCur;
  const wp0 = dtCur / (dtPrev * dtSum0);
  const wn0 = dtPrev / (dtCur * dtSum0);
  let mCurX = dxPrev * wp0 + dxCur * wn0;
  let mCurY = dyPrev * wp0 + dyCur * wn0;

  // Emit segment 0: p0 -> p1
  {
    const dt3 = dtPrev * inv3;
    const maxHandle2 = l2_0 * 0.2025;
    let h1x = m0x * dt3, h1y = m0y * dt3;
    const h1Len2 = h1x * h1x + h1y * h1y;
    if (h1Len2 > maxHandle2 && h1Len2 > 1e-18) {
      const s = Math.sqrt(maxHandle2 / h1Len2);
      h1x *= s; h1y *= s;
    }
    let h2x = mCurX * dt3, h2y = mCurY * dt3;
    const h2Len2 = h2x * h2x + h2y * h2y;
    if (h2Len2 > maxHandle2 && h2Len2 > 1e-18) {
      const s = Math.sqrt(maxHandle2 / h2Len2);
      h2x *= s; h2y *= s;
    }
    target.bezierCurveTo(p1x + h1x, p1y + h1y, p2x - h2x, p2y - h2y, p2x, p2y);
  }

  p1x = p2x; p1y = p2y;
  p2x = p3x; p2y = p3y;

  // Stream interior segments i = 1 .. n - 3
  for (let i = 1; i < n - 2; i++) {
    const nx = xs[i + 2], ny = ys[i + 2];
    const dxNext = nx - p2x, dyNext = ny - p2y;
    const l2Next = dxNext * dxNext + dyNext * dyNext;
    const sn = Math.sqrt(Math.sqrt(l2Next));
    const dtNext = sn > 1e-4 ? sn : 1e-4;

    const dtSum = dtCur + dtNext;
    const wPrev = dtNext / (dtCur * dtSum);
    const wNext = dtCur / (dtNext * dtSum);
    const mNextX = dxCur * wPrev + dxNext * wNext;
    const mNextY = dyCur * wPrev + dyNext * wNext;

    const dt3 = dtCur * inv3;
    const maxHandle2 = l2Cur * 0.2025;
    let h1x = mCurX * dt3, h1y = mCurY * dt3;
    const h1Len2 = h1x * h1x + h1y * h1y;
    if (h1Len2 > maxHandle2 && h1Len2 > 1e-18) {
      const s = Math.sqrt(maxHandle2 / h1Len2);
      h1x *= s; h1y *= s;
    }
    let h2x = mNextX * dt3, h2y = mNextY * dt3;
    const h2Len2 = h2x * h2x + h2y * h2y;
    if (h2Len2 > maxHandle2 && h2Len2 > 1e-18) {
      const s = Math.sqrt(maxHandle2 / h2Len2);
      h2x *= s; h2y *= s;
    }
    target.bezierCurveTo(p1x + h1x, p1y + h1y, p2x - h2x, p2y - h2y, p2x, p2y);

    p1x = p2x; p1y = p2y;
    p2x = nx; p2y = ny;
    dxPrev = dxCur; dyPrev = dyCur;
    dtPrev = dtCur;
    dxCur = dxNext; dyCur = dyNext;
    l2Cur = l2Next;
    dtCur = dtNext;
    mCurX = mNextX; mCurY = mNextY;
  }

  // Final segment n - 2: p[n-2] -> p[n-1] with one-sided end tangent m[n-1]
  const dn23 = (dtCur + dtPrev) > 1e-4 ? (dtCur + dtPrev) : 1e-4;
  const dn3s = dtPrev > 1e-4 ? dtPrev : 1e-4;
  const wna = (2 * dtCur + dtPrev) / dtCur;
  const wnb = dtCur / dn3s;
  const mEndX = (wna * dxCur - wnb * dxPrev) / dn23;
  const mEndY = (wna * dyCur - wnb * dyPrev) / dn23;

  const dt3 = dtCur * inv3;
  const maxHandle2 = l2Cur * 0.2025;
  let h1x = mCurX * dt3, h1y = mCurY * dt3;
  const h1Len2 = h1x * h1x + h1y * h1y;
  if (h1Len2 > maxHandle2 && h1Len2 > 1e-18) {
    const s = Math.sqrt(maxHandle2 / h1Len2);
    h1x *= s; h1y *= s;
  }
  let h2x = mEndX * dt3, h2y = mEndY * dt3;
  const h2Len2 = h2x * h2x + h2y * h2y;
  if (h2Len2 > maxHandle2 && h2Len2 > 1e-18) {
    const s = Math.sqrt(maxHandle2 / h2Len2);
    h2x *= s; h2y *= s;
  }
  target.bezierCurveTo(p1x + h1x, p1y + h1y, p2x - h2x, p2y - h2y, p2x, p2y);
}

function traceRibbonContour(target, rawPts, baseWidth = 2.0, isHighlighter = false) {
  if (!rawPts || !rawPts.length) return;
  const n = rawPts.length;

  if (n === 1) {
    const p = rawPts[0];
    const w = (p && p.w !== undefined && !isNaN(p.w)) ? p.w : ((p && p.p !== undefined) ? (isHighlighter ? baseWidth : p.p * 2.0) : baseWidth);
    const r = Math.max(0.1, w / 2);
    target.moveTo(p.x + r, p.y);
    target.arc(p.x, p.y, r, 0, Math.PI * 2);
    return;
  }

  if (n === 2) {
    const a = rawPts[0], b = rawPts[1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const l = Math.sqrt(dx * dx + dy * dy) || 1e-6;
    const nx = -dy / l, ny = dx / l;
    const wa = (a && a.w !== undefined && !isNaN(a.w)) ? a.w : ((a && a.p !== undefined) ? (isHighlighter ? baseWidth : a.p * 2.0) : baseWidth);
    const wb = (b && b.w !== undefined && !isNaN(b.w)) ? b.w : ((b && b.p !== undefined) ? (isHighlighter ? baseWidth : b.p * 2.0) : baseWidth);
    const ha = Math.max(0.05, wa / 2), hb = Math.max(0.05, wb / 2);
    target.moveTo(a.x + nx * ha, a.y + ny * ha);
    target.lineTo(b.x + nx * hb, b.y + ny * hb);
    if (isHighlighter) {
      target.lineTo(b.x - nx * hb, b.y - ny * hb);
      target.lineTo(a.x - nx * ha, a.y - ny * ha);
    } else {
      target.arc(b.x, b.y, hb, Math.atan2(ny, nx), Math.atan2(-ny, -nx), true);
      target.lineTo(a.x - nx * ha, a.y - ny * ha);
      target.arc(a.x, a.y, ha, Math.atan2(-ny, -nx), Math.atan2(ny, nx), true);
    }
    target.closePath();
    return;
  }

  const rect = isAxisAlignedRect(rawPts);
  if (rect) {
    const [x0, y0, x1, y1] = rect;
    const w = (rawPts[0] && rawPts[0].w !== undefined && !isNaN(rawPts[0].w))
      ? rawPts[0].w
      : ((rawPts[0] && rawPts[0].p !== undefined) ? rawPts[0].p * 2.0 : baseWidth);
    const hw = Math.max(0.05, w / 2);
    // Outer rect (clockwise)
    target.moveTo(x0 - hw, y0 - hw);
    target.lineTo(x1 + hw, y0 - hw);
    target.lineTo(x1 + hw, y1 + hw);
    target.lineTo(x0 - hw, y1 + hw);
    target.closePath();
    // Inner rect (counter-clockwise)
    target.moveTo(x0 + hw, y0 + hw);
    target.lineTo(x0 + hw, y1 - hw);
    target.lineTo(x1 - hw, y1 - hw);
    target.lineTo(x1 - hw, y0 + hw);
    target.closePath();
    return;
  }

  const isClosed = isClosedLoop(rawPts, baseWidth);
  if (_edgeCap < n + 32) ensureEdgeBuf(n + 32);

  let lx = _lx, ly = _ly, rx = _rx, ry = _ry;
  let edgeCap = _edgeCap;
  let lCount = 0;
  let rCount = 0;

  let prevNx = 0, prevNy = 1;
  let n0x = 0, n0y = 1, n1x = 0, n1y = 1;
  let snx = _snx, sny = _sny;

  if (isClosed) {
    ensureRibbonBuf(n);
    snx = _snx;
    sny = _sny;
    let curP = rawPts[0];
    for (let i = 0; i < n - 1; i++) {
      const nextP = rawPts[i + 1];
      const dx = nextP.x - curP.x;
      const dy = nextP.y - curP.y;
      curP = nextP;
      const l2 = dx * dx + dy * dy;
      if (l2 < 1e-12) {
        snx[i] = prevNx;
        sny[i] = prevNy;
      } else {
        const invL = 1 / Math.sqrt(l2);
        prevNx = -dy * invL;
        prevNy = dx * invL;
        snx[i] = prevNx;
        sny[i] = prevNy;
      }
    }
    const dx = rawPts[0].x - rawPts[n - 1].x;
    const dy = rawPts[0].y - rawPts[n - 1].y;
    const l2 = dx * dx + dy * dy;
    if (l2 < 1e-12) {
      snx[n - 1] = prevNx;
      sny[n - 1] = prevNy;
    } else {
      const invL = 1 / Math.sqrt(l2);
      snx[n - 1] = -dy * invL;
      sny[n - 1] = dx * invL;
    }
  }

  for (let i = 0; i < n; i++) {
    const pt = rawPts[i];
    const px = pt.x, py = pt.y;
    const pw = pt.w;
    const w = (pw !== undefined && pw === pw)
      ? pw
      : (isHighlighter ? baseWidth : (pt.p !== undefined ? pt.p * 2.0 : baseWidth));
    const h = w * 0.5 > 0.05 ? w * 0.5 : 0.05;

    if (lCount + 8 >= edgeCap || rCount + 8 >= edgeCap) {
      ensureEdgeBuf(edgeCap + 32);
      lx = _lx; ly = _ly; rx = _rx; ry = _ry;
      edgeCap = _edgeCap;
    }

    if (!isClosed) {
      if (i === 0) {
        const nextP = rawPts[1];
        const dx = nextP.x - px, dy = nextP.y - py;
        const l2 = dx * dx + dy * dy;
        if (l2 >= 1e-12) {
          const invL = 1 / Math.sqrt(l2);
          prevNx = -dy * invL;
          prevNy = dx * invL;
        }
        const ox = prevNx * h, oy = prevNy * h;
        lx[lCount] = px + ox; ly[lCount++] = py + oy;
        rx[rCount] = px - ox; ry[rCount++] = py - oy;
        continue;
      }
      if (i === n - 1) {
        const ox = prevNx * h, oy = prevNy * h;
        lx[lCount] = px + ox; ly[lCount++] = py + oy;
        rx[rCount] = px - ox; ry[rCount++] = py - oy;
        continue;
      }
      n0x = prevNx; n0y = prevNy;
      const nextP = rawPts[i + 1];
      const dx = nextP.x - px, dy = nextP.y - py;
      const l2 = dx * dx + dy * dy;
      if (l2 >= 1e-12) {
        const invL = 1 / Math.sqrt(l2);
        prevNx = -dy * invL;
        prevNy = dx * invL;
      }
      n1x = prevNx; n1y = prevNy;
    } else {
      const i0 = i === 0 ? n - 1 : i - 1;
      n0x = snx[i0]; n0y = sny[i0];
      n1x = snx[i]; n1y = sny[i];
    }

    const dot = n0x * n1x + n0y * n1y;
    const sx = n0x + n1x;
    const sy = n0y + n1y;

    // Smooth turns (<= ~70 deg): exact bisector miter.
    // Since |n0| = |n1| = 1, |n0 + n1|^2 = 2*(1 + dot). For dot >= 0.43637
    // (turn <= ~64 deg), 1/(|n0+n1|/2) <= 1.18 so miter/|n0+n1| = 1/(1+dot)
    // with zero sqrt!
    if (dot >= 0.43637) {
      const scale = h / (1.0 + dot);
      const ox = sx * scale;
      const oy = sy * scale;
      lx[lCount] = px + ox; ly[lCount++] = py + oy;
      rx[rCount] = px - ox; ry[rCount++] = py - oy;
      continue;
    }
    const l2s = sx * sx + sy * sy;
    const l = l2s > 1e-8 ? Math.sqrt(l2s) : 0;
    if (dot >= 0.35 && l >= 1e-4) {
      const halfL = l * 0.5;
      let miter = 1.0 / (halfL > 0.65 ? halfL : 0.65);
      if (miter > 1.18) miter = 1.18;
      const scale = (miter / l) * h;
      const ox = sx * scale;
      const oy = sy * scale;
      lx[lCount] = px + ox; ly[lCount++] = py + oy;
      rx[rCount] = px - ox; ry[rCount++] = py - oy;
      continue;
    }

    // Sharp turns & hairpins (> ~70 deg): round pen-nib arc on the outer edge
    // and non-folding clamped join on the inner edge (eliminates bowtie pinches).
    const cross = n0x * n1y - n0y * n1x;
    const rightIsOuter = cross >= 0;
    const innerScale = dot <= -0.55 ? 0 : Math.min(1, (dot + 0.55) / 0.90);
    let inX = 0, inY = 0;
    if (innerScale > 1e-4 && l >= 1e-4) {
      const isc = (innerScale / l) * h;
      inX = sx * isc;
      inY = sy * isc;
    }

    if (rightIsOuter) {
      lx[lCount] = px + inX; ly[lCount++] = py + inY;
      const a0 = Math.atan2(-n0y, -n0x);
      const a1 = Math.atan2(-n1y, -n1x);
      let dA = a1 - a0;
      while (dA <= 0) dA += Math.PI * 2;
      if (dA > Math.PI * 1.5) dA = Math.PI;
      const steps = Math.max(2, Math.min(5, Math.ceil(dA / 0.65)));
      for (let s = 0; s <= steps; s++) {
        const a = a0 + (dA * s) / steps;
        rx[rCount] = px + Math.cos(a) * h;
        ry[rCount++] = py + Math.sin(a) * h;
      }
    } else {
      rx[rCount] = px - inX; ry[rCount++] = py - inY;
      const a0 = Math.atan2(n0y, n0x);
      const a1 = Math.atan2(n1y, n1x);
      let dA = a1 - a0;
      while (dA >= 0) dA -= Math.PI * 2;
      if (dA < -Math.PI * 1.5) dA = -Math.PI;
      const steps = Math.max(2, Math.min(5, Math.ceil(-dA / 0.65)));
      for (let s = 0; s <= steps; s++) {
        const a = a0 + (dA * s) / steps;
        lx[lCount] = px + Math.cos(a) * h;
        ly[lCount++] = py + Math.sin(a) * h;
      }
    }
  }

  // Reverse right edge in-place for tracing back from end cap to start cap
  for (let i = 0, j = rCount - 1; i < j; i++, j--) {
    const tx = rx[i], ty = ry[i];
    rx[i] = rx[j]; ry[i] = ry[j];
    rx[j] = tx; ry[j] = ty;
  }

  if (isClosed) {
    target.moveTo(lx[0], ly[0]);
    traceOpenCubicEdge(target, lx, ly, lCount);
    target.closePath();

    target.moveTo(rx[0], ry[0]);
    traceOpenCubicEdge(target, rx, ry, rCount);
    target.closePath();
    return;
  }

  target.moveTo(lx[0], ly[0]);
  traceOpenCubicEdge(target, lx, ly, lCount);

  // End cap: round cap bulging OUTWARDS from left[lCount-1] to right[end] (= rx[0], ry[0])
  const lastPt = rawPts[n - 1];
  const lastW = (lastPt.w !== undefined && lastPt.w === lastPt.w) ? lastPt.w : baseWidth;
  const endR = lastW * 0.5 > 0.05 ? lastW * 0.5 : 0.05;
  const aLeftEnd = Math.atan2(ly[lCount - 1] - lastPt.y, lx[lCount - 1] - lastPt.x);
  const aRightEnd = Math.atan2(ry[0] - lastPt.y, rx[0] - lastPt.x);
  target.arc(lastPt.x, lastPt.y, endR, aLeftEnd, aRightEnd, true);

  // Right edge in reverse (rx, ry are already reversed)
  traceOpenCubicEdge(target, rx, ry, rCount);

  // Start cap: round cap bulging OUTWARDS from right[0] (= rx[rCount-1], ry[rCount-1]) to left[0]
  const firstPt = rawPts[0];
  const firstW = (firstPt.w !== undefined && firstPt.w === firstPt.w) ? firstPt.w : baseWidth;
  const startR = firstW * 0.5 > 0.05 ? firstW * 0.5 : 0.05;
  const aRightStart = Math.atan2(ry[rCount - 1] - firstPt.y, rx[rCount - 1] - firstPt.x);
  const aLeftStart = Math.atan2(ly[0] - firstPt.y, lx[0] - firstPt.x);
  target.arc(firstPt.x, firstPt.y, startR, aRightStart, aLeftStart, true);

  target.closePath();
}

function traceTextHighlightCapsule(target, rect) {
  const x0 = Math.min(rect[0], rect[2]);
  const y0 = Math.min(rect[1], rect[3]);
  const x1 = Math.max(rect[0], rect[2]);
  const y1 = Math.max(rect[1], rect[3]);
  const h = Math.max(1, y1 - y0);
  const bow = Math.min(h * 0.24, Math.max(2.0, (x1 - x0) * 0.12));
  target.moveTo(x0, y0);
  target.lineTo(x1, y0);
  target.bezierCurveTo(x1 + bow, y0 + h * 0.25, x1 + bow, y1 - h * 0.25, x1, y1);
  target.lineTo(x0, y1);
  target.bezierCurveTo(x0 - bow, y1 - h * 0.25, x0 - bow, y0 + h * 0.25, x0, y0);
  target.closePath();
}

function getPath2D(stroke) {
  if (typeof Path2D === 'undefined') return null;
  if (stroke.textMarkup && stroke.textMarkup.kind === 'highlight' && Array.isArray(stroke.textMarkup.rect) && stroke.textMarkup.rect.length === 4) {
    const path = new Path2D();
    traceTextHighlightCapsule(path, stroke.textMarkup.rect);
    return path;
  }
  const rawPts = stroke.points || stroke._pts;
  if (!rawPts || !rawPts.length) return null;

  if (stroke.kind === 'chisel' || stroke.tool === 'chisel') {
    return getChiselPath2D(rawPts, stroke.base_width || stroke.baseWidth || 16.0);
  }

  const path = new Path2D();
  const isHighlighter = stroke.kind === 'highlighter';
  const baseW = stroke.base_width || stroke.baseWidth || (isHighlighter ? 16.0 : 2.0);
  traceRibbonContour(path, rawPts, baseW, isHighlighter);
  return path;
}

function drawSegment(ctx, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const L = Math.hypot(dx, dy) || 1e-6;
  const nx = -dy / L, ny = dx / L;
  const wa = (a && a.w !== undefined && !isNaN(a.w)) ? a.w : ((a && a.p !== undefined) ? a.p * 2.0 : 2.0);
  const wb = (b && b.w !== undefined && !isNaN(b.w)) ? b.w : ((b && b.p !== undefined) ? b.p * 2.0 : 2.0);
  const ha = Math.max(0.05, wa / 2), hb = Math.max(0.05, wb / 2);
  ctx.beginPath();
  ctx.moveTo(a.x + nx * ha, a.y + ny * ha);
  ctx.lineTo(b.x + nx * hb, b.y + ny * hb);
  ctx.lineTo(b.x - nx * hb, b.y - ny * hb);
  ctx.lineTo(a.x - nx * ha, a.y - ny * ha);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();                      // round join / cap
  ctx.arc(b.x, b.y, hb, 0, Math.PI * 2);
  ctx.fill();
}

function drawDot(ctx, p) {
  const w = (p && p.w !== undefined && !isNaN(p.w)) ? p.w : ((p && p.p !== undefined) ? p.p * 2.0 : 2.0);
  const r = Math.max(0.1, w / 2);
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
  ctx.fill();
}

function openPolylineToCubics(p) {
  const n = p.length;
  if (n < 2) return [];
  if (n === 2) {
    const a = p[0], b = p[1];
    const wa = (a && a.w !== undefined) ? a.w : 2.0;
    const wb = (b && b.w !== undefined) ? b.w : 2.0;
    const dx = b.x - a.x, dy = b.y - a.y, dw = wb - wa;
    return [[
      { x: a.x + dx / 3, y: a.y + dy / 3, w: wa + dw / 3 },
      { x: a.x + 2 * dx / 3, y: a.y + 2 * dy / 3, w: wa + 2 * dw / 3 },
      b
    ]];
  }

  ensureRibbonBuf(n);
  const kt = _kt, mx = _mx, my = _my, mw = _mw;
  kt[0] = 0;
  let prevP = p[0];
  for (let i = 1; i < n; i++) {
    const curP = p[i];
    const dx = curP.x - prevP.x;
    const dy = curP.y - prevP.y;
    prevP = curP;
    const step = Math.sqrt(Math.sqrt(dx * dx + dy * dy));
    kt[i] = kt[i - 1] + (step > 1e-4 ? step : 1e-4);
  }

  for (let i = 1; i < n - 1; i++) {
    const dtPrev = kt[i] - kt[i - 1];
    const dtNext = kt[i + 1] - kt[i];
    const dtSum = dtPrev + dtNext;
    const wPrev = dtNext / (dtPrev * dtSum);
    const wNext = dtPrev / (dtNext * dtSum);
    const pm = p[i - 1], pc = p[i], pn = p[i + 1];
    const prevW = pm.w !== undefined ? pm.w : 2.0;
    const curW = pc.w !== undefined ? pc.w : 2.0;
    const nextW = pn.w !== undefined ? pn.w : 2.0;
    mx[i] = (pc.x - pm.x) * wPrev + (pn.x - pc.x) * wNext;
    my[i] = (pc.y - pm.y) * wPrev + (pn.y - pc.y) * wNext;
    mw[i] = (curW - prevW) * wPrev + (nextW - curW) * wNext;
  }

  const dt0 = kt[1] - kt[0], dt1 = kt[2] - kt[1];
  const d01 = (dt0 + dt1) > 1e-4 ? (dt0 + dt1) : 1e-4;
  const d1s = dt1 > 1e-4 ? dt1 : 1e-4;
  const w0a = (2 * dt0 + dt1) / dt0;
  const w0b = dt0 / d1s;
  const p0 = p[0], p1 = p[1], p2 = p[2];
  const p0w = p0.w !== undefined ? p0.w : 2.0;
  const p1w = p1.w !== undefined ? p1.w : 2.0;
  const p2w = p2.w !== undefined ? p2.w : p1w;
  mx[0] = (w0a * (p1.x - p0.x) - w0b * (p2.x - p1.x)) / d01;
  my[0] = (w0a * (p1.y - p0.y) - w0b * (p2.y - p1.y)) / d01;
  mw[0] = (w0a * (p1w - p0w) - w0b * (p2w - p1w)) / d01;

  const dtn2 = kt[n - 1] - kt[n - 2], dtn3 = kt[n - 2] - kt[n - 3];
  const dn23 = (dtn2 + dtn3) > 1e-4 ? (dtn2 + dtn3) : 1e-4;
  const dn3s = dtn3 > 1e-4 ? dtn3 : 1e-4;
  const wna = (2 * dtn2 + dtn3) / dtn2;
  const wnb = dtn2 / dn3s;
  const pn1 = p[n - 1], pn2 = p[n - 2], pn3 = p[n - 3];
  const pn1w = pn1.w !== undefined ? pn1.w : 2.0;
  const pn2w = pn2.w !== undefined ? pn2.w : 2.0;
  const prev2w = pn3.w !== undefined ? pn3.w : pn2w;
  mx[n - 1] = (wna * (pn1.x - pn2.x) - wnb * (pn2.x - pn3.x)) / dn23;
  my[n - 1] = (wna * (pn1.y - pn2.y) - wnb * (pn2.y - pn3.y)) / dn23;
  mw[n - 1] = (wna * (pn1w - pn2w) - wnb * (pn2w - prev2w)) / dn23;

  const cubics = new Array(n - 1);
  const inv3 = 1 / 3;
  for (let i = 0; i < n - 1; i++) {
    const dt3 = (kt[i + 1] - kt[i]) * inv3;
    const pi = p[i], pn = p[i + 1];
    const sdx = pn.x - pi.x, sdy = pn.y - pi.y;
    const maxHandle2 = (sdx * sdx + sdy * sdy) * 0.2025;
    let h1x = mx[i] * dt3;
    let h1y = my[i] * dt3;
    const h1Len2 = h1x * h1x + h1y * h1y;
    if (h1Len2 > maxHandle2 && h1Len2 > 1e-18) {
      const s = Math.sqrt(maxHandle2 / h1Len2);
      h1x *= s;
      h1y *= s;
    }
    let h2x = mx[i + 1] * dt3;
    let h2y = my[i + 1] * dt3;
    const h2Len2 = h2x * h2x + h2y * h2y;
    if (h2Len2 > maxHandle2 && h2Len2 > 1e-18) {
      const s = Math.sqrt(maxHandle2 / h2Len2);
      h2x *= s;
      h2y *= s;
    }
    const pw = pi.w !== undefined ? pi.w : 2.0;
    const pnw = pn.w !== undefined ? pn.w : 2.0;
    cubics[i] = [
      { x: pi.x + h1x, y: pi.y + h1y, w: pw + mw[i] * dt3 },
      { x: pn.x - h2x, y: pn.y - h2y, w: pnw - mw[i + 1] * dt3 },
      pn,
    ];
  }
  return cubics;
}



function cubicAt(p0, cubic, t) {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  const w0 = p0.w !== undefined ? p0.w : 2.0;
  const w1 = (cubic[0] && cubic[0].w !== undefined) ? cubic[0].w : 2.0;
  const w2 = (cubic[1] && cubic[1].w !== undefined) ? cubic[1].w : 2.0;
  const w3 = (cubic[2] && cubic[2].w !== undefined) ? cubic[2].w : 2.0;
  return {
    x: a * p0.x + b * cubic[0].x + c * cubic[1].x + d * cubic[2].x,
    y: a * p0.y + b * cubic[0].y + c * cubic[1].y + d * cubic[2].y,
    w: a * w0 + b * w1 + c * w2 + d * w3,
  };
}

function chaikinSubdivide(points, iterations = 2) {
  let out = points.slice();
  for (let pass = 0; pass < iterations && out.length > 2; pass++) {
    const next = [out[0]];
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i], b = out[i + 1];
      const wa = (a && a.w !== undefined && !isNaN(a.w)) ? a.w : ((a && a.p !== undefined) ? a.p * 2.0 : 2.0);
      const wb = (b && b.w !== undefined && !isNaN(b.w)) ? b.w : ((b && b.p !== undefined) ? b.p * 2.0 : 2.0);
      next.push({
        x: 0.75 * a.x + 0.25 * b.x,
        y: 0.75 * a.y + 0.25 * b.y,
        w: 0.75 * wa + 0.25 * wb,
      });
      next.push({
        x: 0.25 * a.x + 0.75 * b.x,
        y: 0.25 * a.y + 0.75 * b.y,
        w: 0.25 * wa + 0.75 * wb,
      });
    }
    next.push(out[out.length - 1]);
    out = next;
  }
  return out;
}

function quadraticAt(p0, control, p1, t) {
  const u = 1 - t;
  const w0 = (p0 && p0.w !== undefined && !isNaN(p0.w)) ? p0.w : 2.0;
  const wc = (control && control.w !== undefined && !isNaN(control.w)) ? control.w : 2.0;
  const w1 = (p1 && p1.w !== undefined && !isNaN(p1.w)) ? p1.w : 2.0;
  return {
    x: u * u * p0.x + 2 * u * t * control.x + t * t * p1.x,
    y: u * u * p0.y + 2 * u * t * control.y + t * t * p1.y,
    w: u * u * w0 + 2 * u * t * wc + t * t * w1,
  };
}

/**
 * Build a plain, renderable stroke record from raw points (used by the partial
 * eraser when splitting one stroke into surviving fragments).
 * @param {Array<InkPoint>} points page-local points
 * @param {number[]} rgb 0..1 colour triple
 * @param {number} baseWidth stroke base width in points
 * @param {number} sheet page index
 * @param {string} kind 'pen' | 'highlighter'
 */
function buildStrokeRecord(points, rgb, baseWidth, sheet = 0, kind = 'pen') {
  const safePoints = (points || []).map(p => ({
    x: p.x,
    y: p.y,
    w: p.w !== undefined ? p.w : baseWidth,
    p: p.p,
  }));
  const color = Array.isArray(rgb) && rgb.length >= 3 ? rgb.slice(0, 3) : [0.08, 0.09, 0.14];
  const stroke = {
    id: 's_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9),
    kind: kind || 'pen',
    rgb: color,
    base_width: baseWidth || 1.6,
    sheet: sheet || 0,
    points: safePoints,
    deleted: false,
    _cachedPath2D: null,
  };
  stroke.cssColor = `rgb(${color.map(v => Math.round(v * 255)).join(',')})`;
  stroke.bbox = computeStrokeBbox(safePoints, stroke.base_width);
  if (typeof Path2D !== 'undefined') {
    try { stroke._cachedPath2D = getPath2D(stroke); } catch (_) { stroke._cachedPath2D = null; }
  }
  return stroke;
}

/**
 * Luminance-preserving invert + 180° hue-rotate matching W3C CSS
 * `invert(1) hue-rotate(180deg)`. Used when a native dark page is drawn onto
 * a canvas whose CSS invert filter is active (mixed white + dark pages on
 * screen) so the CSS filter restores the stroke's exact original color.
 */
function invertRgbForCssFilter(rgb) {
  const r1 = 1 - Math.max(0, Math.min(1, rgb[0]));
  const g1 = 1 - Math.max(0, Math.min(1, rgb[1]));
  const b1 = 1 - Math.max(0, Math.min(1, rgb[2]));
  const r = Math.max(0, Math.min(1, -0.574 * r1 + 1.430 * g1 + 0.144 * b1));
  const g = Math.max(0, Math.min(1,  0.426 * r1 + 0.430 * g1 + 0.144 * b1));
  const b = Math.max(0, Math.min(1,  0.426 * r1 + 1.430 * g1 - 0.856 * b1));
  return [r, g, b];
}

function parseColorToUnitRgb(color) {
  if (typeof color !== 'string') return [0.08, 0.09, 0.14];
  const s = color.trim();
  const hex = s.match(/^#([0-9a-fA-F]{6})$/);
  if (hex) {
    const h = hex[1];
    return [
      parseInt(h.slice(0, 2), 16) / 255,
      parseInt(h.slice(2, 4), 16) / 255,
      parseInt(h.slice(4, 6), 16) / 255,
    ];
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  if (m) {
    return [
      Math.max(0, Math.min(255, Number(m[1]))) / 255,
      Math.max(0, Math.min(255, Number(m[2]))) / 255,
      Math.max(0, Math.min(255, Number(m[3]))) / 255,
    ];
  }
  return [0.08, 0.09, 0.14];
}

function drawStroke(ctx, stroke, opts = null) {
  if (stroke.shape) {
    drawShape(ctx, stroke, opts);
    return;
  }
  const rawPts = stroke.points || stroke._pts;
  const hasTextHighlightRect = !!(stroke.textMarkup && stroke.textMarkup.kind === 'highlight' && Array.isArray(stroke.textMarkup.rect) && stroke.textMarkup.rect.length === 4);
  if ((!rawPts || !rawPts.length) && !hasTextHighlightRect) return;

  const isHighlighter = stroke.kind === 'highlighter';
  const darkPaper = !!(opts && opts.darkPaper);
  const preInvert = !!(opts && opts.preInvertForCssFilter);
  if (isHighlighter) {
    ctx.save();
    if (darkPaper) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 0.36;
    } else {
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.80;
    }
  }

  if (!stroke.cssColor) {
    stroke.cssColor = Array.isArray(stroke.rgb)
      ? `rgb(${Math.round(stroke.rgb[0] * 255)},${Math.round(stroke.rgb[1] * 255)},${Math.round(stroke.rgb[2] * 255)})`
      : (stroke.color || '#141724');
  }
  if (preInvert && !isHighlighter) {
    const srcRgb = Array.isArray(stroke.rgb) ? stroke.rgb : parseColorToUnitRgb(stroke.cssColor);
    ctx.fillStyle = rgbCss(invertRgbForCssFilter(srcRgb));
  } else {
    ctx.fillStyle = stroke.cssColor;
  }

  if ((!stroke._cachedPath2D || !(stroke._cachedPath2D instanceof Path2D)) && typeof Path2D !== 'undefined') {
    stroke._cachedPath2D = getPath2D(stroke);
  }

  if (stroke._cachedPath2D instanceof Path2D) {
    ctx.fill(stroke._cachedPath2D);
    if (isHighlighter) ctx.restore();
    return;
  }

  ctx.beginPath();
  if (hasTextHighlightRect) {
    traceTextHighlightCapsule(ctx, stroke.textMarkup.rect);
  } else {
    const baseW = stroke.base_width || stroke.baseWidth || (isHighlighter ? 16.0 : 2.0);
    traceRibbonContour(ctx, rawPts, baseW, isHighlighter);
  }
  ctx.fill();

  if (isHighlighter) ctx.restore();
}

// ---------------------------------------------------------------------------
// Parametric shapes (Plan 095). A port of inkwell-core `shape.rs` (`outline`,
// `arrow_heads`, `bbox`); `tests/golden/shape_paths.json` pins both, and the
// smoke suite (T33) checks this side against it.
//
// In the frontend a shape is a stroke-like object with a `shape` descriptor:
// `points` are its control points (line/arrow: [start, end]; rect/ellipse:
// [centre, centre+u, centre+v]; polygon/polyline: vertices), each tagged
// `sk: kind`, `rgb`/`base_width` are its stroke colour and width. Every
// affine edit (move, scale, rotate) maps the points and stays exact.
// ---------------------------------------------------------------------------

const SHAPE_KAPPA = 0.5522847498307934;
const SHAPE_ARROW_WING = 28 * Math.PI / 180;

/** The `ShapeObject` view of a shape stroke (what the backend stores). */
function shapeOf(stroke) {
  const d = stroke.shape || {};
  return {
    kind: d.kind,
    points: (stroke.points || []).map(p => [p.x, p.y]),
    stroke_width: stroke.base_width || 1.6,
    corner_radius: d.cornerRadius || 0,
    arrow_start: !!d.arrowStart,
    arrow_end: !!d.arrowEnd,
  };
}

function shapeArrowLen(s) {
  return Math.max(10, (s.stroke_width || 0) * 4.5);
}

function shapeAxes(s) {
  if ((s.kind !== 'rect' && s.kind !== 'ellipse') || s.points.length < 3) return null;
  const [c, a, b] = s.points;
  return { c, u: [a[0] - c[0], a[1] - c[1]], v: [b[0] - c[0], b[1] - c[1]] };
}

/** Path commands, exactly as `ShapeObject::outline`: ['M',x,y] ['L',x,y] ['C',x1,y1,x2,y2,x,y] ['Z']. */
function shapeOutline(s) {
  const out = [];
  const p = s.points;
  if (s.kind === 'line' || s.kind === 'arrow') {
    if (p.length < 2) return out;
    let a = p[0], b = p[1];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.hypot(dx, dy);
    const back = shapeArrowLen(s) * Math.cos(SHAPE_ARROW_WING);
    if (l > 1e-9) {
      const ex = dx / l, ey = dy / l;
      if (s.arrow_start && l > back) a = [a[0] + ex * back, a[1] + ey * back];
      if (s.arrow_end && l > back) b = [b[0] - ex * back, b[1] - ey * back];
    }
    out.push(['M', a[0], a[1]], ['L', b[0], b[1]]);
  } else if (s.kind === 'rect') {
    const ax = shapeAxes(s);
    if (!ax) return out;
    const { c, u, v } = ax;
    const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
    const perpendicular = lu > 0 && lv > 0 && Math.abs((u[0] * v[0] + u[1] * v[1]) / (lu * lv)) < 1e-6;
    const r = Math.max(0, Math.min(s.corner_radius || 0, Math.min(lu, lv)));
    const at = (su, sv) => [c[0] + u[0] * su + v[0] * sv, c[1] + u[1] * su + v[1] * sv];
    if (r > 1e-9 && perpendicular) {
      const eu = [u[0] / lu, u[1] / lu], ev = [v[0] / lv, v[1] / lv];
      const neg = q => [-q[0], -q[1]];
      const k = SHAPE_KAPPA * r;
      const signs = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
      const dirs = [[neg(ev), eu], [eu, ev], [ev, neg(eu)], [neg(eu), neg(ev)]];
      for (let i = 0; i < 4; i++) {
        const q = at(signs[i][0], signs[i][1]);
        const [inn, outd] = dirs[i];
        const start = [q[0] - inn[0] * r, q[1] - inn[1] * r];
        const end = [q[0] + outd[0] * r, q[1] + outd[1] * r];
        out.push([i === 0 ? 'M' : 'L', start[0], start[1]]);
        out.push(['C', start[0] + inn[0] * k, start[1] + inn[1] * k, end[0] - outd[0] * k, end[1] - outd[1] * k, end[0], end[1]]);
      }
      out.push(['Z']);
    } else {
      const cs = [at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)];
      out.push(['M', cs[0][0], cs[0][1]]);
      for (let i = 1; i < 4; i++) out.push(['L', cs[i][0], cs[i][1]]);
      out.push(['Z']);
    }
  } else if (s.kind === 'ellipse') {
    const ax = shapeAxes(s);
    if (!ax) return out;
    const { c, u, v } = ax;
    const at = (cu, sv) => [c[0] + u[0] * cu + v[0] * sv, c[1] + u[1] * cu + v[1] * sv];
    const q = [at(1, 0), at(0, 1), at(-1, 0), at(0, -1)];
    const tan = [v, [-u[0], -u[1]], [-v[0], -v[1]], u];
    out.push(['M', q[0][0], q[0][1]]);
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], ta = tan[i], tb = tan[(i + 1) % 4];
      out.push(['C', a[0] + ta[0] * SHAPE_KAPPA, a[1] + ta[1] * SHAPE_KAPPA,
        b[0] - tb[0] * SHAPE_KAPPA, b[1] - tb[1] * SHAPE_KAPPA, b[0], b[1]]);
    }
    out.push(['Z']);
  } else if (s.kind === 'polygon' || s.kind === 'polyline') {
    if (!p.length) return out;
    out.push(['M', p[0][0], p[0][1]]);
    for (let i = 1; i < p.length; i++) out.push(['L', p[i][0], p[i][1]]);
    if (s.kind === 'polygon') out.push(['Z']);
  }
  return out;
}

/** Filled arrowhead triangles, tip first, as `ShapeObject::arrow_heads`. */
function shapeArrowHeads(s) {
  const out = [];
  if ((s.kind !== 'line' && s.kind !== 'arrow') || s.points.length < 2) return out;
  const [a, b] = s.points;
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-9) return out;
  const len = shapeArrowLen(s);
  const head = (tip, from) => {
    const ang = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
    return [tip,
      [tip[0] - len * Math.cos(ang - SHAPE_ARROW_WING), tip[1] - len * Math.sin(ang - SHAPE_ARROW_WING)],
      [tip[0] - len * Math.cos(ang + SHAPE_ARROW_WING), tip[1] - len * Math.sin(ang + SHAPE_ARROW_WING)]];
  };
  if (s.arrow_start) out.push(head(a, b));
  if (s.arrow_end) out.push(head(b, a));
  return out;
}

/** [x0, y0, x1, y1] including half the stroke width, as `ShapeObject::bbox`. */
function shapeBbox(s) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const grow = q => { b[0] = Math.min(b[0], q[0]); b[1] = Math.min(b[1], q[1]); b[2] = Math.max(b[2], q[0]); b[3] = Math.max(b[3], q[1]); };
  const ax = shapeAxes(s);
  if (s.kind === 'ellipse' && ax) {
    const hx = Math.hypot(ax.u[0], ax.v[0]), hy = Math.hypot(ax.u[1], ax.v[1]);
    grow([ax.c[0] - hx, ax.c[1] - hy]);
    grow([ax.c[0] + hx, ax.c[1] + hy]);
  } else if (s.kind === 'rect' && ax) {
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      grow([ax.c[0] + ax.u[0] * su + ax.v[0] * sv, ax.c[1] + ax.u[1] * su + ax.v[1] * sv]);
    }
  } else {
    s.points.forEach(grow);
  }
  for (const h of shapeArrowHeads(s)) h.forEach(grow);
  if (b[0] > b[2]) return [0, 0, 0, 0];
  const hw = Math.max(0, s.stroke_width || 0) / 2;
  return [b[0] - hw, b[1] - hw, b[2] + hw, b[3] + hw];
}

function shapePath2D(s) {
  const path = new Path2D();
  for (const c of shapeOutline(s)) {
    if (c[0] === 'M') path.moveTo(c[1], c[2]);
    else if (c[0] === 'L') path.lineTo(c[1], c[2]);
    else if (c[0] === 'C') path.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]);
    else path.closePath();
  }
  return path;
}

const rgbCss = rgb => `rgb(${rgb.map(v => Math.round(Math.max(0, Math.min(1, v)) * 255)).join(',')})`;

/** Draw a shape stroke as the PDF `/AP` does (pdf.rs `emit_shape_annot`). */
function drawShape(ctx, stroke, opts = null) {
  const s = shapeOf(stroke);
  const d = stroke.shape || {};
  const preInvert = !!(opts && opts.preInvertForCssFilter);
  const rawRgb = Array.isArray(stroke.rgb) ? stroke.rgb : [0.08, 0.09, 0.14];
  const rgb = preInvert ? invertRgbForCssFilter(rawRgb) : rawRgb;
  const closed = s.kind === 'rect' || s.kind === 'ellipse' || s.kind === 'polygon';
  const dash = Array.isArray(d.dash) && d.dash.length ? d.dash : null;
  ctx.save();
  ctx.globalAlpha *= Math.max(0, Math.min(1, d.opacity === undefined ? 1 : d.opacity));
  ctx.lineWidth = s.stroke_width;
  ctx.lineJoin = 'round';
  // butt caps when dashed, or the round caps would close the gaps
  ctx.lineCap = dash ? 'butt' : 'round';
  ctx.setLineDash(dash || []);
  ctx.strokeStyle = rgbCss(rgb);
  const path = shapePath2D(s);
  if (closed && Array.isArray(d.fill)) {
    const fillRgb = preInvert ? invertRgbForCssFilter(d.fill) : d.fill;
    ctx.fillStyle = rgbCss(fillRgb);
    ctx.fill(path);
  }
  ctx.stroke(path);
  const heads = shapeArrowHeads(s);
  if (heads.length) {
    ctx.setLineDash([]);
    ctx.fillStyle = rgbCss(rgb);
    for (const h of heads) {
      ctx.beginPath();
      ctx.moveTo(h[0][0], h[0][1]);
      ctx.lineTo(h[1][0], h[1][1]);
      ctx.lineTo(h[2][0], h[2][1]);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.restore();
}

/**
 * Points to hit-test against: a stroke's samples, or a shape's outline
 * sampled densely (its control points alone don't lie on what is drawn).
 */
function hitPoints(stroke) {
  if (!stroke || !stroke.shape) return stroke ? (stroke.points || stroke._pts || []) : [];
  const s = shapeOf(stroke);
  const w = s.stroke_width;
  const out = [];
  let cur = null, first = null;
  const push = q => out.push({ x: q[0], y: q[1], w });
  for (const c of shapeOutline(s)) {
    if (c[0] === 'M') { cur = [c[1], c[2]]; first = cur; push(cur); }
    else if (c[0] === 'L' || c[0] === 'Z') {
      const to = c[0] === 'L' ? [c[1], c[2]] : first;
      if (!cur || !to) continue;
      const n = Math.max(1, Math.ceil(Math.hypot(to[0] - cur[0], to[1] - cur[1]) / 4));
      for (let i = 1; i <= n; i++) push([cur[0] + (to[0] - cur[0]) * i / n, cur[1] + (to[1] - cur[1]) * i / n]);
      cur = to;
    } else if (c[0] === 'C' && cur) {
      for (let i = 1; i <= 12; i++) {
        const t = i / 12, mt = 1 - t;
        push([
          mt * mt * mt * cur[0] + 3 * mt * mt * t * c[1] + 3 * mt * t * t * c[3] + t * t * t * c[5],
          mt * mt * mt * cur[1] + 3 * mt * mt * t * c[2] + 3 * mt * t * t * c[4] + t * t * t * c[6],
        ]);
      }
      cur = [c[5], c[6]];
    }
  }
  for (const h of shapeArrowHeads(s)) h.forEach(push);
  return out;
}

let _shapeContainsCtx = null;

/** Whether (x, y) (page space) is inside a filled shape's area. */
function shapeContains(stroke, x, y) {
  if (!stroke || !stroke.shape || !Array.isArray(stroke.shape.fill)) return false;
  const s = shapeOf(stroke);
  if (s.kind !== 'rect' && s.kind !== 'ellipse' && s.kind !== 'polygon') return false;
  if (typeof document === 'undefined') return false;
  const ctx = _shapeContainsCtx || (_shapeContainsCtx = document.createElement('canvas').getContext('2d'));
  return ctx.isPointInPath(shapePath2D(s), x, y);
}

window.Ink = { OneEuro, OneEuro2D, Streamline, Stroke, smoothingProfile, fairStrokeTail, subdivideTailChord, appendSubdividedRange, appendBSplineRange, polishStrokePoints, drawSegment, drawDot, drawStroke, openPolylineToCubics, cubicAt, chaikinSubdivide, quadraticAt, getPath2D, getChiselPath2D, computeStrokeBbox, traceRibbonContour, isAxisAlignedRect, smoothStrokePoints, recognizeFreehandShape, shapeLinePoints, buildStrokeRecord, shapeOf, shapeOutline, shapeArrowHeads, shapeBbox, drawShape, hitPoints, shapeContains };

