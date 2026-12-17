//! Ink maths: filtering, variable-width ribbon geometry, simplification.
//!
//! This is a direct port of `src/ink.js` from the M0 spike, and that is
//! intentional: the geometry that draws on screen and the geometry that lands
//! in the PDF are produced by the same algorithm, so they can never diverge.

use serde::{Deserialize, Serialize};

pub const NOMINAL_HZ: f64 = 233.0; // Huion H640P report rate

// ---------------------------------------------------------------------------
// One-Euro filter
// ---------------------------------------------------------------------------

/// Adaptive low-pass filter. Heavy smoothing when the pen is slow (kills
/// tremor), light smoothing when it is fast (kills lag). Strictly better than
/// a fixed EMA for ink. Casiez, Roussel & Vogel, CHI 2012.
#[derive(Debug, Clone)]
pub struct OneEuro {
    min_cutoff: f64,
    beta: f64,
    d_cutoff: f64,
    x_prev: Option<f64>,
    dx_prev: Option<f64>,
    t_prev: Option<f64>,
}

impl Default for OneEuro {
    fn default() -> Self {
        Self::new(1.1, 0.006, 1.0)
    }
}

impl OneEuro {
    pub fn new(min_cutoff: f64, beta: f64, d_cutoff: f64) -> Self {
        Self { min_cutoff, beta, d_cutoff, x_prev: None, dx_prev: None, t_prev: None }
    }

    fn alpha(cutoff: f64, dt: f64) -> f64 {
        let tau = 1.0 / (2.0 * std::f64::consts::PI * cutoff);
        1.0 / (1.0 + tau / dt)
    }

    pub fn reset(&mut self) {
        self.x_prev = None;
        self.dx_prev = None;
        self.t_prev = None;
    }

    /// `t_ms` is a monotonic timestamp in milliseconds.
    pub fn filter(&mut self, v: f64, t_ms: f64) -> f64 {
        let t = t_ms / 1000.0;
        let dt = match self.t_prev {
            Some(p) => (t - p).max(1e-4),
            None => 1.0 / NOMINAL_HZ,
        };
        self.t_prev = Some(t);

        let dv = match self.x_prev {
            Some(x) => (v - x) / dt,
            None => 0.0,
        };
        let a_d = Self::alpha(self.d_cutoff, dt);
        let edv = match self.dx_prev {
            Some(d) => a_d * dv + (1.0 - a_d) * d,
            None => dv,
        };
        self.dx_prev = Some(edv);

        let cutoff = self.min_cutoff + self.beta * edv.abs();
        let a = Self::alpha(cutoff, dt);
        let out = match self.x_prev {
            Some(x) => a * v + (1.0 - a) * x,
            None => v,
        };
        self.x_prev = Some(out);
        out
    }
}

// ---------------------------------------------------------------------------
// Brush
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Brush {
    pub base_width: f64,
    /// Pressure response exponent. <1 softer, >1 sharper.
    pub gamma: f64,
    /// Fraction of `base_width` retained at zero pressure.
    pub min_ratio: f64,
}

impl Default for Brush {
    fn default() -> Self {
        Self { base_width: 3.2, gamma: 1.0, min_ratio: 0.22 }
    }
}

impl Brush {
    #[inline]
    pub fn width_for(&self, pressure: f64) -> f64 {
        let clamped = pressure.clamp(0.0, 1.0);
        let p = if (self.gamma - 1.0).abs() < 1e-12 {
            clamped
        } else {
            clamped.powf(self.gamma)
        };
        self.base_width * (self.min_ratio + (1.0 - self.min_ratio) * p)
    }
}

// ---------------------------------------------------------------------------
// Samples and strokes
// ---------------------------------------------------------------------------

/// One device sample. Layout matches the M0 capture JSON: `[x, y, pressure, t_ms]`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Sample {
    pub x: f64,
    pub y: f64,
    pub p: f64,
    pub t: f64,
}

impl Sample {
    pub fn new(x: f64, y: f64, p: f64, t: f64) -> Self {
        Self { x, y, p, t }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ToolKind {
    Pen,
    Highlighter,
}

impl ToolKind {
    pub fn as_u8(self) -> u8 {
        match self {
            ToolKind::Pen => 0,
            ToolKind::Highlighter => 1,
        }
    }
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => ToolKind::Highlighter,
            _ => ToolKind::Pen,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Stroke {
    /// Stable identity. Survives round-trips through third-party PDF editors
    /// via the annotation's `/NM` key, and is the basis for future CRDT merge.
    pub id: u128,
    pub kind: ToolKind,
    pub rgb: [f64; 3],
    pub brush: Brush,
    pub samples: Vec<Sample>,
}

impl Stroke {
    pub fn new(id: u128, kind: ToolKind, rgb: [f64; 3], brush: Brush) -> Self {
        Self { id, kind, rgb, brush, samples: Vec::new() }
    }

    pub fn id_hex(&self) -> String {
        format!("{:032x}", self.id)
    }

    /// Axis-aligned bounds of the *rendered* ribbon, i.e. including half-width.
    pub fn bbox(&self) -> Option<[f64; 4]> {
        let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        for s in &self.samples {
            let h = self.brush.width_for(s.p) / 2.0;
            b[0] = b[0].min(s.x - h);
            b[1] = b[1].min(s.y - h);
            b[2] = b[2].max(s.x + h);
            b[3] = b[3].max(s.y + h);
        }
        if self.samples.is_empty() { None } else { Some(b) }
    }
}

// ---------------------------------------------------------------------------
// Live stroke builder (the pen-down..pen-up path)
// ---------------------------------------------------------------------------

pub struct StrokeBuilder {
    stroke: Stroke,
    fx: OneEuro,
    fy: OneEuro,
    p_ema: Option<f64>,
    warmup: u32,
    smoothing: bool,
}

impl StrokeBuilder {
    pub fn new(id: u128, kind: ToolKind, rgb: [f64; 3], brush: Brush, smoothing: bool) -> Self {
        Self {
            stroke: Stroke::new(id, kind, rgb, brush),
            fx: OneEuro::default(),
            fy: OneEuro::default(),
            p_ema: None,
            warmup: 0,
            smoothing,
        }
    }

    /// Push one raw device sample. Returns `None` if the sample was rejected as
    /// a duplicate.
    pub fn push(&mut self, x: f64, y: f64, pressure: f64, t_ms: f64) -> Option<Sample> {
        self.warmup += 1;
        // EMR tablets emit 1-2 junk pressure values on pen-down. Clamp them
        // instead of drawing a blob at the start of every stroke.
        let p_in = if self.warmup <= 2 { pressure.min(0.35) } else { pressure };

        let (fx, fy) = if self.smoothing {
            (self.fx.filter(x, t_ms), self.fy.filter(y, t_ms))
        } else {
            (x, y)
        };
        let p = match self.p_ema {
            Some(prev) => prev + 0.35 * (p_in - prev),
            None => p_in,
        };
        self.p_ema = Some(p);

        if let Some(last) = self.stroke.samples.last() {
            if (fx - last.x).hypot(fy - last.y) < 0.05 {
                return None;
            }
        }
        let s = Sample::new(fx, fy, p.clamp(0.0, 1.0), t_ms);
        self.stroke.samples.push(s);
        Some(s)
    }

    pub fn finish(mut self, simplify_tol: f64) -> Stroke {
        if simplify_tol > 0.0 {
            self.stroke.samples = simplify(&self.stroke.samples, simplify_tol);
        }
        self.stroke
    }

    pub fn peek(&self) -> &Stroke {
        &self.stroke
    }
}

// ---------------------------------------------------------------------------
// Simplification
// ---------------------------------------------------------------------------

/// Pressure-aware Ramer-Douglas-Peucker. A point is also kept when pressure
/// changes sharply, so taper survives decimation.
pub fn simplify(pts: &[Sample], tol: f64) -> Vec<Sample> {
    if pts.len() < 3 {
        return pts.to_vec();
    }
    let mut keep = vec![false; pts.len()];
    keep[0] = true;
    *keep.last_mut().unwrap() = true;
    rdp(pts, 0, pts.len() - 1, tol, &mut keep);

    // preserve pressure inflections
    for i in 1..pts.len() - 1 {
        let dp = (pts[i].p - pts[i - 1].p).abs();
        if dp > 0.08 {
            keep[i] = true;
        }
    }
    pts.iter().zip(&keep).filter(|(_, k)| **k).map(|(s, _)| *s).collect()
}

fn rdp(pts: &[Sample], first: usize, last: usize, tol: f64, keep: &mut [bool]) {
    if last <= first + 1 {
        return;
    }
    let (a, b) = (pts[first], pts[last]);
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    let len_sq = dx * dx + dy * dy;
    let mut worst = 0.0;
    let mut idx = first;
    if len_sq < 1e-18 {
        let tol_sq = tol * tol;
        #[allow(clippy::needless_range_loop)]
        for i in first + 1..last {
            let ex = pts[i].x - a.x;
            let ey = pts[i].y - a.y;
            let d_sq = ex * ex + ey * ey;
            if d_sq > worst {
                worst = d_sq;
                idx = i;
            }
        }
        if worst > tol_sq {
            keep[idx] = true;
            rdp(pts, first, idx, tol, keep);
            rdp(pts, idx, last, tol, keep);
        }
    } else {
        let tol_len = tol * len_sq.sqrt();
        #[allow(clippy::needless_range_loop)]
        for i in first + 1..last {
            let cross = ((pts[i].x - a.x) * dy - (pts[i].y - a.y) * dx).abs();
            if cross > worst {
                worst = cross;
                idx = i;
            }
        }
        if worst > tol_len {
            keep[idx] = true;
            rdp(pts, first, idx, tol, keep);
            rdp(pts, idx, last, tol, keep);
        }
    }
}

// ---------------------------------------------------------------------------
// Variable-width ribbon outline  -- THE key geometry
// ---------------------------------------------------------------------------

/// Check whether a stroke's sample points represent an axis-aligned rectangle.
pub fn is_axis_aligned_rect(pts: &[Sample]) -> Option<([f64; 4], f64)> {
    if pts.len() < 4 {
        return None;
    }
    let n = pts.len();
    let cdx = pts[0].x - pts[n - 1].x;
    let cdy = pts[0].y - pts[n - 1].y;
    if cdx * cdx + cdy * cdy >= 4.0 {
        return None;
    }
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for p in pts {
        min_x = min_x.min(p.x);
        max_x = max_x.max(p.x);
        min_y = min_y.min(p.y);
        max_y = max_y.max(p.y);
    }
    let bw = max_x - min_x;
    let bh = max_y - min_y;
    if bw < 4.0 || bh < 4.0 {
        return None;
    }
    // Scale tolerances to bbox size AND require all 4 bbox corners to be visited
    // so small handwritten '0'/'o' loops are never misclassified as rectangles.
    let eps = (bw.min(bh) * 0.06).min(1.0);
    let corner_eps = (bw.min(bh) * 0.14).min(2.0);
    let mut has_tl = false;
    let mut has_tr = false;
    let mut has_br = false;
    let mut has_bl = false;
    for p in pts {
        let dl = (p.x - min_x).abs();
        let dr = (p.x - max_x).abs();
        let dt = (p.y - min_y).abs();
        let db = (p.y - max_y).abs();
        if dl >= eps && dr >= eps && dt >= eps && db >= eps {
            return None;
        }
        if dl < corner_eps && dt < corner_eps { has_tl = true; }
        if dr < corner_eps && dt < corner_eps { has_tr = true; }
        if dr < corner_eps && db < corner_eps { has_br = true; }
        if dl < corner_eps && db < corner_eps { has_bl = true; }
    }
    if has_tl && has_tr && has_br && has_bl {
        Some(([min_x, min_y, max_x, max_y], pts[0].p))
    } else {
        None
    }
}

/// Check whether a stroke forms a genuine hollow closed loop (e.g. geometric ellipse or ring).
/// Small dots, markers, tight loops, and handwriting strokes that touch back are NOT hollow cutouts.
pub fn is_closed_loop(pts: &[Sample], brush_width: f64) -> bool {
    let n = pts.len();
    if n < 8 {
        return false;
    }
    let cdx = pts[0].x - pts[n - 1].x;
    let cdy = pts[0].y - pts[n - 1].y;
    if cdx * cdx + cdy * cdy >= 6.25 {
        return false;
    }
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut path_len = 0.0;
    let mut area2 = 0.0;
    for i in 0..n {
        min_x = min_x.min(pts[i].x);
        max_x = max_x.max(pts[i].x);
        min_y = min_y.min(pts[i].y);
        max_y = max_y.max(pts[i].y);
        if i > 0 {
            let dx = pts[i].x - pts[i - 1].x;
            let dy = pts[i].y - pts[i - 1].y;
            path_len += (dx * dx + dy * dy).sqrt();
        }
        let j = if i + 1 < n { i + 1 } else { 0 };
        area2 += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
    }
    // Perimeter must exceed a circle of radius 1.5 * width
    if path_len < 2.0 * std::f64::consts::PI * (1.5 * brush_width).max(2.0) {
        return false;
    }
    // Bbox dimensions must both exceed 2.5 * width so an inner hole can physically exist
    if (max_x - min_x) < 2.5 * brush_width || (max_y - min_y) < 2.5 * brush_width {
        return false;
    }
    // Enclosed area must exceed disk of radius 0.5 * width
    let area = area2.abs() * 0.5;
    area >= std::f64::consts::PI * (brush_width * 0.5).powi(2)
}

/// Build the closed outline polygon of a variable-width stroke.
///
/// PDF's stroke operator (`S`) has exactly one line width, so pressure cannot
/// be expressed with it. Instead we offset the centreline by half the
/// pressure-derived width on both sides, join the two sides with round caps,
/// and emit the result as a **fill** (`f`). That is what makes pressure
/// survive into a completely standard PDF.
pub fn ribbon_outline(stroke: &Stroke, cap_steps: usize) -> Vec<(f64, f64)> {
    let pts = &stroke.samples;
    if pts.is_empty() {
        return Vec::new();
    }
    if pts.len() == 1 {
        return circle(pts[0].x, pts[0].y, stroke.brush.width_for(pts[0].p) / 2.0, cap_steps * 4);
    }
    if pts.len() == 2 && stroke.kind == ToolKind::Highlighter {
        let (left, right) = ribbon_edges(stroke);
        return vec![left[0], left[1], right[1], right[0]];
    }
    if let Some(([x0, y0, x1, y1], p)) = is_axis_aligned_rect(pts) {
        let hw = stroke.brush.width_for(p) / 2.0;
        return vec![
            (x0 - hw, y0 - hw),
            (x1 + hw, y0 - hw),
            (x1 + hw, y1 + hw),
            (x0 - hw, y1 + hw),
            (x0 - hw, y0 - hw),
            (x0 + hw, y0 + hw),
            (x0 + hw, y1 - hw),
            (x1 - hw, y1 - hw),
            (x1 - hw, y0 + hw),
            (x0 + hw, y0 + hw),
        ];
    }

    let n = pts.len();
    let is_closed = is_closed_loop(pts, stroke.brush.base_width);
    let (left, right) = ribbon_edges_inner(stroke, is_closed, true);

    if is_closed {
        let mut poly = left;
        poly.extend(right.iter().rev().copied());
        return poly;
    }

    let mut poly = left.clone();
    poly.extend(arc(
        (pts[n - 1].x, pts[n - 1].y),
        *left.last().unwrap(),
        *right.last().unwrap(),
        cap_steps,
    ));
    poly.extend(right.iter().rev().copied());
    poly.extend(arc(
        (pts[0].x, pts[0].y),
        right[0],
        left[0],
        cap_steps,
    ));
    poly
}

fn circle(cx: f64, cy: f64, r: f64, steps: usize) -> Vec<(f64, f64)> {
    (0..steps)
        .map(|i| {
            let a = i as f64 / steps as f64 * std::f64::consts::TAU;
            (cx + r * a.cos(), cy + r * a.sin())
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Smoothing the outline into cubic Beziers
// ---------------------------------------------------------------------------

/// One cubic segment: two control points and an end point. Start point is the
/// previous segment's end (or the path's `move-to` for the first).
pub type Cubic = [(f64, f64); 3];

/// Convert a closed polygon into interpolating cubic Beziers (uniform
/// Catmull-Rom, converted to Bezier control points).
///
/// WHY THIS IS NOT OPTIONAL. Emitting the ribbon outline as a dense polyline is
/// mathematically fine and still "vector", but the straight segments become
/// visible as faceting once you zoom past roughly 400%, which is exactly the
/// polygonal look this project exists to avoid. Simplification makes it worse:
/// the fewer points you keep, the longer each flat segment is.
///
/// Catmull-Rom is used rather than a least-squares Schneider fit because it
/// *interpolates* -- the curve passes exactly through every outline point, so
/// the rendered shape cannot drift away from the pressure geometry. A Schneider
/// fit would produce fewer segments but would need error bounds to stay honest.
pub fn polygon_to_cubics(p: &[(f64, f64)]) -> Vec<Cubic> {
    let n = p.len();
    if n < 3 {
        return Vec::new();
    }
    let at = |i: isize| -> (f64, f64) { p[i.rem_euclid(n as isize) as usize] };
    let mut out = Vec::with_capacity(n);
    for i in 0..n as isize {
        let p0 = at(i - 1);
        let p1 = at(i);
        let p2 = at(i + 1);
        let p3 = at(i + 2);
        let c1 = (p1.0 + (p2.0 - p0.0) / 6.0, p1.1 + (p2.1 - p0.1) / 6.0);
        let c2 = (p2.0 - (p3.0 - p1.0) / 6.0, p2.1 - (p3.1 - p1.1) / 6.0);
        out.push([c1, c2, p2]);
    }
    out
}

/// Evaluate a cubic Bezier. Used by tests and by any future flattener.
pub fn cubic_at(p0: (f64, f64), c: &Cubic, t: f64) -> (f64, f64) {
    let u = 1.0 - t;
    let (a, b, cc, d) = (u * u * u, 3.0 * u * u * t, 3.0 * u * t * t, t * t * t);
    (
        a * p0.0 + b * c[0].0 + cc * c[1].0 + d * c[2].0,
        a * p0.1 + b * c[0].1 + cc * c[1].1 + d * c[2].1,
    )
}

/// Smooth an **open** polyline into interpolating cubics.
///
/// Uses **centripetal** knot spacing (`t_{i+1} = t_i + |Δp|^0.5`) rather than
/// uniform. This matters a lot: RDP simplification deliberately produces
/// unevenly spaced points, and uniform Catmull-Rom overshoots on uneven data.
/// End tangents come from a three-point one-sided derivative, which is
/// second-order accurate; the naive `2*p0 - p1` reflection is not, and it showed
/// up as measurable error on the first and last segment of every stroke.
///
/// Do NOT use this across the whole closed outline. The outline contains
/// *intentional* sharp corners where a long edge meets a round cap, and smoothing
/// through a sharp corner overshoots hard: measured error on a test circle went
/// from 0.046 pt (plain polyline) to 2.37 pt -- fifty times worse, and visible as
/// a bulge at every stroke end.
pub fn open_polyline_to_cubics(p: &[(f64, f64)]) -> Vec<Cubic> {
    let n = p.len();
    if n < 2 {
        return Vec::new();
    }
    if n == 2 {
        // exact straight line expressed as a cubic
        let (a, b) = (p[0], p[1]);
        let d = (b.0 - a.0, b.1 - a.1);
        return vec![[
            (a.0 + d.0 / 3.0, a.1 + d.1 / 3.0),
            (a.0 + 2.0 * d.0 / 3.0, a.1 + 2.0 * d.1 / 3.0),
            b,
        ]];
    }

    // Single-pass streaming centripetal Catmull-Rom (Bessel) with zero
    // intermediate knot/tangent heap allocations and lazy handle-clamp sqrt.
    let mut out = Vec::with_capacity(n - 1);
    const INV3: f64 = 1.0 / 3.0;

    #[inline(always)]
    fn push_cubic(
        out: &mut Vec<Cubic>,
        p1: (f64, f64),
        p2: (f64, f64),
        dt: f64,
        l2: f64,
        m1: (f64, f64),
        m2: (f64, f64),
    ) {
        let dt3 = dt * INV3;
        let max_handle_sq = l2 * 0.2025;
        let mut h1x = m1.0 * dt3;
        let mut h1y = m1.1 * dt3;
        let h1_sq = h1x * h1x + h1y * h1y;
        if h1_sq > max_handle_sq && h1_sq > 1e-18 {
            let scale = (max_handle_sq / h1_sq).sqrt();
            h1x *= scale;
            h1y *= scale;
        }
        let mut h2x = m2.0 * dt3;
        let mut h2y = m2.1 * dt3;
        let h2_sq = h2x * h2x + h2y * h2y;
        if h2_sq > max_handle_sq && h2_sq > 1e-18 {
            let scale = (max_handle_sq / h2_sq).sqrt();
            h2x *= scale;
            h2y *= scale;
        }
        out.push([(p1.0 + h1x, p1.1 + h1y), (p2.0 - h2x, p2.1 - h2y), p2]);
    }

    let p0 = p[0];
    let p1 = p[1];
    let p2 = p[2];
    let dx0 = p1.0 - p0.0;
    let dy0 = p1.1 - p0.1;
    let l2_0 = dx0 * dx0 + dy0 * dy0;
    let mut dt_prev = l2_0.sqrt().sqrt().max(1e-6);

    let mut dx_cur = p2.0 - p1.0;
    let mut dy_cur = p2.1 - p1.1;
    let mut l2_cur = dx_cur * dx_cur + dy_cur * dy_cur;
    let mut dt_cur = l2_cur.sqrt().sqrt().max(1e-6);

    // Three-point one-sided derivative at start (t0=0, t1=dt_prev, t2=dt_prev+dt_cur)
    let m0 = one_sided(p0, p1, p2, 0.0, dt_prev, dt_prev + dt_cur);

    // Interior tangent m[1]
    let dt_sum0 = dt_prev + dt_cur;
    let wp0 = dt_cur / (dt_prev * dt_sum0);
    let wn0 = dt_prev / (dt_cur * dt_sum0);
    let mut m_cur = (dx0 * wp0 + dx_cur * wn0, dy0 * wp0 + dy_cur * wn0);

    push_cubic(&mut out, p0, p1, dt_prev, l2_0, m0, m_cur);

    let mut a = p1;
    let mut b = p2;
    let mut prev_pt = p0;
    for &next_pt in &p[3..] {
        let dx_next = next_pt.0 - b.0;
        let dy_next = next_pt.1 - b.1;
        let l2_next = dx_next * dx_next + dy_next * dy_next;
        let dt_next = l2_next.sqrt().sqrt().max(1e-6);

        let dt_sum = dt_cur + dt_next;
        let w_prev = dt_next / (dt_cur * dt_sum);
        let w_next = dt_cur / (dt_next * dt_sum);
        let m_next = (dx_cur * w_prev + dx_next * w_next, dy_cur * w_prev + dy_next * w_next);

        push_cubic(&mut out, a, b, dt_cur, l2_cur, m_cur, m_next);

        prev_pt = a;
        a = b;
        b = next_pt;
        dt_prev = dt_cur;
        dx_cur = dx_next;
        dy_cur = dy_next;
        l2_cur = l2_next;
        dt_cur = dt_next;
        m_cur = m_next;
    }

    // Three-point one-sided derivative at end (ta=dt_prev+dt_cur, tb=dt_prev, tc=0)
    let m_end = one_sided(b, a, prev_pt, dt_prev + dt_cur, dt_prev, 0.0);
    push_cubic(&mut out, a, b, dt_cur, l2_cur, m_cur, m_end);
    out
}

/// Derivative at `p0` of the parabola through `(t0,p0) (t1,p1) (t2,p2)`.
fn one_sided(
    p0: (f64, f64),
    p1: (f64, f64),
    p2: (f64, f64),
    t0: f64,
    t1: f64,
    t2: f64,
) -> (f64, f64) {
    let (h1, h2) = (t1 - t0, t2 - t0);
    let den = h1 * h2 * (h2 - h1);
    if den.abs() < 1e-12 {
        let d = if (t1 - t0).abs() < 1e-9 { 1e-9 } else { t1 - t0 };
        return ((p1.0 - p0.0) / d, (p1.1 - p0.1) / d);
    }
    let f = |a: f64, b: f64, c: f64| {
        ((b - a) * h2 * h2 - (c - a) * h1 * h1) / den
    };
    (f(p0.0, p1.0, p2.0), f(p0.1, p1.1, p2.1))
}


// ---------------------------------------------------------------------------
// The path actually written to the PDF
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PathCmd {
    MoveTo((f64, f64)),
    LineTo((f64, f64)),
    CurveTo(Cubic),
    CloseSubpath,
    Close,
}

/// The ribbon as a fillable path: smooth cubics along the two long edges, plain
/// chords around the round caps, sharp corners preserved where they belong.
pub fn ribbon_path(s: &Stroke, cap_steps: usize) -> Vec<PathCmd> {
    let pts = &s.samples;
    if pts.is_empty() {
        return Vec::new();
    }
    if pts.len() == 1 {
        // a tap: a plain disc, which is genuinely closed and smooth
        let poly = circle(pts[0].x, pts[0].y, s.brush.width_for(pts[0].p) / 2.0, cap_steps * 4);
        let mut out = vec![PathCmd::MoveTo(poly[0])];
        out.extend(polygon_to_cubics(&poly).into_iter().map(PathCmd::CurveTo));
        out.push(PathCmd::Close);
        return out;
    }

    if pts.len() == 2 && s.kind == ToolKind::Highlighter {
        let (left, right) = ribbon_edges(s);
        return vec![
            PathCmd::MoveTo(left[0]),
            PathCmd::LineTo(left[1]),
            PathCmd::LineTo(right[1]),
            PathCmd::LineTo(right[0]),
            PathCmd::Close,
        ];
    }

    if let Some(([x0, y0, x1, y1], p)) = is_axis_aligned_rect(pts) {
        let hw = s.brush.width_for(p) / 2.0;
        return vec![
            // Outer rectangle (clockwise)
            PathCmd::MoveTo((x0 - hw, y0 - hw)),
            PathCmd::LineTo((x1 + hw, y0 - hw)),
            PathCmd::LineTo((x1 + hw, y1 + hw)),
            PathCmd::LineTo((x0 - hw, y1 + hw)),
            PathCmd::CloseSubpath,
            // Inner rectangle (counter-clockwise cutout hole)
            PathCmd::MoveTo((x0 + hw, y0 + hw)),
            PathCmd::LineTo((x0 + hw, y1 - hw)),
            PathCmd::LineTo((x1 - hw, y1 - hw)),
            PathCmd::LineTo((x1 - hw, y0 + hw)),
            PathCmd::Close,
        ];
    }

    let n = pts.len();
    let is_closed = is_closed_loop(pts, s.brush.base_width);
    let (left, mut right) = ribbon_edges_inner(s, is_closed, true);

    if is_closed {
        let mut out = Vec::with_capacity(2 * n + 4);
        out.push(PathCmd::MoveTo(left[0]));
        out.extend(open_polyline_to_cubics(&left).into_iter().map(PathCmd::CurveTo));
        out.push(PathCmd::CloseSubpath);

        right.reverse();
        out.push(PathCmd::MoveTo(right[0]));
        out.extend(open_polyline_to_cubics(&right).into_iter().map(PathCmd::CurveTo));
        out.push(PathCmd::Close);
        return out;
    }

    let end_cap = arc(
        (pts[n - 1].x, pts[n - 1].y),
        *left.last().unwrap(),
        *right.last().unwrap(),
        cap_steps,
    );
    let start_cap = arc((pts[0].x, pts[0].y), right[0], left[0], cap_steps);
    right.reverse();

    let mut out = Vec::with_capacity(left.len() + right.len() + 2 * cap_steps + 4);
    out.push(PathCmd::MoveTo(left[0]));
    out.extend(open_polyline_to_cubics(&left).into_iter().map(PathCmd::CurveTo));
    for p in end_cap {
        out.push(PathCmd::LineTo(p));
    }
    out.push(PathCmd::LineTo(right[0]));
    out.extend(open_polyline_to_cubics(&right).into_iter().map(PathCmd::CurveTo));
    for p in start_cap {
        out.push(PathCmd::LineTo(p));
    }
    out.push(PathCmd::Close);
    out
}

/// The two offset curves (1-to-1 per sample), before caps are attached.
#[allow(clippy::type_complexity)]
pub fn ribbon_edges(s: &Stroke) -> (Vec<(f64, f64)>, Vec<(f64, f64)>) {
    let is_closed = is_closed_loop(&s.samples, s.brush.base_width);
    ribbon_edges_inner(s, is_closed, false)
}

#[allow(clippy::type_complexity)]
fn ribbon_edges_inner(
    s: &Stroke,
    is_closed: bool,
    round_sharp_joins: bool,
) -> (Vec<(f64, f64)>, Vec<(f64, f64)>) {
    let pts = &s.samples;
    let n = pts.len();
    if n == 0 {
        return (Vec::new(), Vec::new());
    }
    if n == 1 {
        let h = s.brush.width_for(pts[0].p) / 2.0;
        return (vec![(pts[0].x, pts[0].y + h)], vec![(pts[0].x, pts[0].y - h)]);
    }

    // Segment unit normals (only materialized for closed loops; open strokes
    // stream prev/cur normals in registers with zero heap allocation).
    let mut seg_normals = if is_closed { Vec::with_capacity(n) } else { Vec::new() };
    let mut prev_norm = (0.0, 1.0);
    if is_closed {
        for i in 0..n - 1 {
            let dx = pts[i + 1].x - pts[i].x;
            let dy = pts[i + 1].y - pts[i].y;
            let l_sq = dx * dx + dy * dy;
            if l_sq < 1e-12 {
                seg_normals.push(prev_norm);
            } else {
                let inv_l = 1.0 / l_sq.sqrt();
                prev_norm = (-dy * inv_l, dx * inv_l);
                seg_normals.push(prev_norm);
            }
        }
        let dx = pts[0].x - pts[n - 1].x;
        let dy = pts[0].y - pts[n - 1].y;
        let l_sq = dx * dx + dy * dy;
        if l_sq < 1e-12 {
            seg_normals.push(prev_norm);
        } else {
            let inv_l = 1.0 / l_sq.sqrt();
            seg_normals.push((-dy * inv_l, dx * inv_l));
        }
    }

    let mut left = Vec::with_capacity(n + 8);
    let mut right = Vec::with_capacity(n + 8);

    for i in 0..n {
        let h = (s.brush.width_for(pts[i].p) * 0.5).max(0.05);

        let (n0, n1) = if !is_closed {
            if i == 0 {
                let dx = pts[1].x - pts[0].x;
                let dy = pts[1].y - pts[0].y;
                let l_sq = dx * dx + dy * dy;
                if l_sq >= 1e-12 {
                    let inv_l = 1.0 / l_sq.sqrt();
                    prev_norm = (-dy * inv_l, dx * inv_l);
                }
                let ox = prev_norm.0 * h;
                let oy = prev_norm.1 * h;
                left.push((pts[0].x + ox, pts[0].y + oy));
                right.push((pts[0].x - ox, pts[0].y - oy));
                continue;
            }
            if i == n - 1 {
                let ox = prev_norm.0 * h;
                let oy = prev_norm.1 * h;
                left.push((pts[i].x + ox, pts[i].y + oy));
                right.push((pts[i].x - ox, pts[i].y - oy));
                continue;
            }
            let prev = prev_norm;
            let dx = pts[i + 1].x - pts[i].x;
            let dy = pts[i + 1].y - pts[i].y;
            let l_sq = dx * dx + dy * dy;
            if l_sq >= 1e-12 {
                let inv_l = 1.0 / l_sq.sqrt();
                prev_norm = (-dy * inv_l, dx * inv_l);
            }
            (prev, prev_norm)
        } else {
            let i0 = if i == 0 { n - 1 } else { i - 1 };
            (seg_normals[i0], seg_normals[i])
        };

        let dot = n0.0 * n1.0 + n0.1 * n1.1;
        let sx = n0.0 + n1.0;
        let sy = n0.1 + n1.1;

        // Smooth turns (<= ~64 deg): exact bisector miter without sqrt
        // since |n0| = |n1| = 1 => |n0 + n1|^2 = 2*(1 + dot).
        if dot >= 0.43637 {
            let scale = h / (1.0 + dot);
            let ox = sx * scale;
            let oy = sy * scale;
            left.push((pts[i].x + ox, pts[i].y + oy));
            right.push((pts[i].x - ox, pts[i].y - oy));
            continue;
        }
        let l = (sx * sx + sy * sy).sqrt();

        // Smooth turns (~64..70 deg): fast exact bisector miter
        if dot >= 0.35 && l >= 1e-4 {
            let miter = (1.0 / (l * 0.5).max(0.65)).min(1.18);
            let inv_l = miter / l;
            let ox = sx * inv_l * h;
            let oy = sy * inv_l * h;
            left.push((pts[i].x + ox, pts[i].y + oy));
            right.push((pts[i].x - ox, pts[i].y - oy));
            continue;
        }

        if !round_sharp_joins {
            let norm = if l < 1e-4 || dot < -0.55 {
                n0
            } else {
                let miter = (1.0 / (l * 0.5).max(0.65)).min(1.18);
                let inv_l = miter / l;
                let bx = sx * inv_l;
                let by = sy * inv_l;
                if dot < -0.25 {
                    let blend = ((-0.25 - dot) / 0.30).min(1.0);
                    (bx * (1.0 - blend) + n0.0 * blend, by * (1.0 - blend) + n0.1 * blend)
                } else {
                    (bx, by)
                }
            };
            let ox = norm.0 * h;
            let oy = norm.1 * h;
            left.push((pts[i].x + ox, pts[i].y + oy));
            right.push((pts[i].x - ox, pts[i].y - oy));
            continue;
        }

        // Sharp turns & hairpins (> ~70 deg): round pen-nib arc on the outer edge
        // and non-folding clamped join on the inner edge (matches ink.js).
        let cross = n0.0 * n1.1 - n0.1 * n1.0;
        let right_is_outer = cross >= 0.0;
        let inner_scale = if dot <= -0.55 {
            0.0
        } else {
            ((dot + 0.55) / 0.90).min(1.0)
        };
        let (in_x, in_y) = if inner_scale > 1e-4 && l >= 1e-4 {
            ((sx / l) * inner_scale * h, (sy / l) * inner_scale * h)
        } else {
            (0.0, 0.0)
        };

        if right_is_outer {
            left.push((pts[i].x + in_x, pts[i].y + in_y));
            let a0 = (-n0.1).atan2(-n0.0);
            let a1 = (-n1.1).atan2(-n1.0);
            let mut da = a1 - a0;
            while da <= 0.0 {
                da += std::f64::consts::TAU;
            }
            if da > std::f64::consts::PI * 1.5 {
                da = std::f64::consts::PI;
            }
            let steps = ((da / 0.65).ceil() as usize).clamp(2, 5);
            for st in 0..=steps {
                let a = a0 + da * (st as f64 / steps as f64);
                right.push((pts[i].x + a.cos() * h, pts[i].y + a.sin() * h));
            }
        } else {
            right.push((pts[i].x - in_x, pts[i].y - in_y));
            let a0 = n0.1.atan2(n0.0);
            let a1 = n1.1.atan2(n1.0);
            let mut da = a1 - a0;
            while da >= 0.0 {
                da -= std::f64::consts::TAU;
            }
            if da < -std::f64::consts::PI * 1.5 {
                da = -std::f64::consts::PI;
            }
            let steps = ((-da / 0.65).ceil() as usize).clamp(2, 5);
            for st in 0..=steps {
                let a = a0 + da * (st as f64 / steps as f64);
                left.push((pts[i].x + a.cos() * h, pts[i].y + a.sin() * h));
            }
        }
    }

    (left, right)
}


fn arc(c: (f64, f64), from: (f64, f64), to: (f64, f64), steps: usize) -> Vec<(f64, f64)> {
    let a0 = (from.1 - c.1).atan2(from.0 - c.0);
    let mut a1 = (to.1 - c.1).atan2(to.0 - c.0);
    let r = (from.0 - c.0).hypot(from.1 - c.1);
    // Both caps sweep clockwise in math coords (-PI, i.e., anticlockwise in y-down
    // canvas space) from `from` around the outward stroke tip to `to`. Keeping
    // the angular delta in (-TAU, 0] prevents `±PI` rounding or antipodal signs
    // from flipping a start/end semicircle inward into a bowtie.
    while a1 > a0 {
        a1 -= std::f64::consts::TAU;
    }
    while a1 <= a0 - std::f64::consts::TAU {
        a1 += std::f64::consts::TAU;
    }
    (1..steps)
        .map(|i| {
            let a = a0 + (a1 - a0) * i as f64 / steps as f64;
            (c.0 + r * a.cos(), c.1 + r * a.sin())
        })
        .collect()
}

// ---------------------------------------------------------------------------
// id generation (no external rand dependency)
// ---------------------------------------------------------------------------

/// Deterministic-per-process 128-bit id source. Good enough for object identity
/// within a document; swap for a real UUID crate if you ever need cross-machine
/// uniqueness guarantees stronger than 2^-64.
pub struct IdGen {
    state: u128,
}

impl IdGen {
    pub fn from_entropy() -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0x9E3779B97F4A7C15);
        Self { state: nanos | 1 }
    }
    pub fn seeded(seed: u128) -> Self {
        Self { state: seed | 1 }
    }
    pub fn next_id(&mut self) -> u128 {
        // splitmix-style mixing, widened to 128 bits
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15_F39C_C060_5CED_C835);
        let mut z = self.state;
        z = (z ^ (z >> 62)).wrapping_mul(0xBF58_476D_1CE4_E5B9_9E37_79B9_7F4A_7C15);
        z = (z ^ (z >> 59)).wrapping_mul(0x94D0_49BB_1331_11EB_C2B2_AE3D_27D4_EB4F);
        z ^ (z >> 63)
    }
}
