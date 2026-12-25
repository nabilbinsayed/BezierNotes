/* ============================================================================
 * BezierNotes Interactive Ink Lab
 * - Coupled isotropic 2D One-Euro filter (from inkwell-app/src/js/ink.js)
 * - Damped Taubin fairing + centripetal Catmull-Rom C¹ cubic Bézier ribbons
 * - Optical 64x vector-vs-raster comparison loupe
 * - Self-drawing entrance reveal on scroll
 * - Zero-dependency ISO 32000 PDF 1.7 emitter (Layer 1 filled cubic Bézier
 *   ribbons + Layer 2 standard /Annot /Subtype /Ink with /InkList & /AP)
 * ========================================================================== */

(function () {
  'use strict';

  const stage = document.getElementById('paper-stage');
  const canvas = document.getElementById('ink-canvas');
  const loupeCanvas = document.getElementById('loupe-canvas');
  if (!stage || !canvas || !loupeCanvas) return;

  const ctx = canvas.getContext('2d');
  const lctx = loupeCanvas.getContext('2d');

  const statStrokes = document.getElementById('ink-stat-strokes');
  const statBeziers = document.getElementById('ink-stat-beziers');
  const statInput = document.getElementById('ink-stat-input');
  const hintEl = document.getElementById('ink-hint');
  const loupeToggle = document.getElementById('loupe-toggle');

  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Coupled isotropic 2D One-Euro filter (mirrors inkwell-app/src/js/ink.js)
  class OneEuro2D {
    constructor(minCutoff = 3.2, beta = 0.045, dCutoff = 10.0) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.reset();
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
    filter(vx, vy, tMs) {
      const t = tMs / 1000;
      if (this.x === null) {
        this.x = vx;
        this.y = vy;
        this.tPrev = t;
        return { x: vx, y: vy };
      }
      const dt = Math.max(1e-4, t - this.tPrev);
      this.tPrev = t;
      const rawDx = (vx - this.x) / dt;
      const rawDy = (vy - this.y) / dt;
      if (!this.hasDeriv) {
        this.dx = rawDx;
        this.dy = rawDy;
        this.hasDeriv = true;
      } else {
        const ad = this._alpha(this.dCutoff, dt);
        this.dx += ad * (rawDx - this.dx);
        this.dy += ad * (rawDy - this.dy);
      }
      const speed = Math.hypot(this.dx, this.dy);
      const cutoff = this.minCutoff + this.beta * speed;
      const a = this._alpha(cutoff, dt);
      this.x += a * (vx - this.x);
      this.y += a * (vy - this.y);
      return { x: this.x, y: this.y };
    }
  }

  // Non-shrinking damped Taubin fairing pass (preserves sharp corners & tight loops)
  function fairPoints(points, passes = 2) {
    if (points.length < 5) return points;
    let pts = points.map((p) => ({ x: p.x, y: p.y, p: p.p }));
    const lambda = 0.34;
    const mu = -0.35;

    for (let pass = 0; pass < passes; pass++) {
      for (const weight of [lambda, mu]) {
        const next = pts.map((p) => ({ x: p.x, y: p.y, p: p.p }));
        for (let i = 1; i < pts.length - 1; i++) {
          const prev = pts[i - 1];
          const cur = pts[i];
          const aft = pts[i + 1];
          // Preserve sharp intentional corners via turning angle check
          const v1x = cur.x - prev.x;
          const v1y = cur.y - prev.y;
          const v2x = aft.x - cur.x;
          const v2y = aft.y - cur.y;
          const l1 = Math.hypot(v1x, v1y) || 1;
          const l2 = Math.hypot(v2x, v2y) || 1;
          const cosA = (v1x * v2x + v1y * v2y) / (l1 * l2);
          if (cosA < 0.35) continue;

          const mx = (prev.x + aft.x) * 0.5;
          const my = (prev.y + aft.y) * 0.5;
          next[i].x = cur.x + weight * (mx - cur.x);
          next[i].y = cur.y + weight * (my - cur.y);
        }
        pts = next;
      }
    }
    return pts;
  }

  // Convert polyline points into Catmull-Rom C¹ cubic Bézier segments
  function catmullRomToCubics(pts) {
    const segs = [];
    const n = pts.length;
    if (n < 2) return segs;
    const tension = 1 / 6;
    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(n - 1, i + 2)];
      segs.push({
        p1,
        c1: { x: p1.x + (p2.x - p0.x) * tension, y: p1.y + (p2.y - p0.y) * tension },
        c2: { x: p2.x - (p3.x - p1.x) * tension, y: p2.y - (p3.y - p1.y) * tension },
        p2,
      });
    }
    return segs;
  }

  // Build left/right variable-width ribbon outline vertices + cubic hull
  function buildRibbon(points, baseWidth) {
    if (points.length < 2) return null;

    const thinned = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const prev = thinned[thinned.length - 1];
      const cur = points[i];
      if (Math.hypot(cur.x - prev.x, cur.y - prev.y) >= 3.5 || i === points.length - 1) {
        thinned.push(cur);
      }
    }
    if (thinned.length < 2) return null;

    const pts = fairPoints(thinned, 2);
    const left = [];
    const right = [];
    const n = pts.length;

    for (let i = 0; i < n; i++) {
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(n - 1, i + 1)];
      let tx = next.x - prev.x;
      let ty = next.y - prev.y;
      const len = Math.hypot(tx, ty) || 1;
      tx /= len;
      ty /= len;
      const nx = -ty;
      const ny = tx;

      let taper = 1;
      if (i === 0) taper = 0.28;
      else if (i === n - 1) taper = 0.24;
      else if (i === 1 || i === n - 2) taper = 0.72;

      const p = Math.max(0.15, Math.min(1, pts[i].p ?? 0.55));
      const r = baseWidth * (0.28 + 0.92 * Math.pow(p, 0.85)) * taper;
      left.push({ x: pts[i].x + nx * r, y: pts[i].y + ny * r });
      right.push({ x: pts[i].x - nx * r, y: pts[i].y - ny * r });
    }

    const leftSegs = catmullRomToCubics(left);
    const rightRev = right.slice().reverse();
    const rightSegs = catmullRomToCubics(rightRev);

    return { pts, left, right, leftSegs, rightSegs };
  }

  function traceRibbonPath(targetCtx, ribbon) {
    if (!ribbon || ribbon.leftSegs.length === 0) return;
    const { left, right, leftSegs, rightSegs } = ribbon;
    targetCtx.beginPath();
    targetCtx.moveTo(left[0].x, left[0].y);
    for (const s of leftSegs) {
      targetCtx.bezierCurveTo(s.c1.x, s.c1.y, s.c2.x, s.c2.y, s.p2.x, s.p2.y);
    }
    const endL = left[left.length - 1];
    const endR = right[right.length - 1];
    const endMidX = (endL.x + endR.x) * 0.5;
    const endMidY = (endL.y + endR.y) * 0.5;
    const endRRad = Math.hypot(endL.x - endR.x, endL.y - endR.y) * 0.5;
    if (endRRad > 0.2) {
      const a1 = Math.atan2(endL.y - endMidY, endL.x - endMidX);
      const a2 = Math.atan2(endR.y - endMidY, endR.x - endMidX);
      targetCtx.arc(endMidX, endMidY, endRRad, a1, a2, false);
    } else {
      targetCtx.lineTo(endR.x, endR.y);
    }
    for (const s of rightSegs) {
      targetCtx.bezierCurveTo(s.c1.x, s.c1.y, s.c2.x, s.c2.y, s.p2.x, s.p2.y);
    }
    const startL = left[0];
    const startR = right[0];
    const startMidX = (startL.x + startR.x) * 0.5;
    const startMidY = (startL.y + startR.y) * 0.5;
    const startRRad = Math.hypot(startL.x - startR.x, startL.y - startR.y) * 0.5;
    if (startRRad > 0.2) {
      const a1 = Math.atan2(startR.y - startMidY, startR.x - startMidX);
      const a2 = Math.atan2(startL.y - startMidY, startL.x - startMidX);
      targetCtx.arc(startMidX, startMidY, startRRad, a1, a2, false);
    }
    targetCtx.closePath();
  }

  // ==========================================================================
  // Zero-dependency ISO 32000 PDF 1.7 Emitter
  // Produces a standards-compliant PDF with:
  //   - Ruled archival page underlay
  //   - Layer 1: Filled C¹ cubic Bézier vector ribbon outlines (m/c/h/f) in /AP /N
  //   - Layer 2: Standard /Annot /Subtype /Ink objects carrying /InkList + /AP
  // ==========================================================================
  function hexToPdfRgb(hex) {
    const h = (hex || '#151518').replace('#', '');
    const r = parseInt(h.slice(0, 2), 16) / 255;
    const g = parseInt(h.slice(2, 4), 16) / 255;
    const b = parseInt(h.slice(4, 6), 16) / 255;
    return [r, g, b].map((n) => (Number.isFinite(n) ? n.toFixed(4) : '0.0824')).join(' ');
  }

  function fmt(n) {
    return Number(n).toFixed(2);
  }

  // Approximate a semicircular cap from A to B with two cubic Bézier segments
  function pdfCapCurves(ax, ay, bx, by, dirX, dirY) {
    const mx = (ax + bx) * 0.5;
    const my = (ay + by) * 0.5;
    const rx = ax - mx;
    const ry = ay - my;
    const r = Math.hypot(rx, ry);
    if (r < 0.08) return `${fmt(bx)} ${fmt(by)} l\n`;
    const k = 0.55228475;
    const apexX = mx + dirX * r;
    const apexY = my + dirY * r;
    const c1x = ax + dirX * r * k;
    const c1y = ay + dirY * r * k;
    const c2x = apexX + rx * k;
    const c2y = apexY + ry * k;
    const c3x = apexX - rx * k;
    const c3y = apexY - ry * k;
    const c4x = bx + dirX * r * k;
    const c4y = by + dirY * r * k;
    return (
      `${fmt(c1x)} ${fmt(c1y)} ${fmt(c2x)} ${fmt(c2y)} ${fmt(apexX)} ${fmt(apexY)} c\n` +
      `${fmt(c3x)} ${fmt(c3y)} ${fmt(c4x)} ${fmt(c4y)} ${fmt(bx)} ${fmt(by)} c\n`
    );
  }

  function buildPdfBytes(strokeList, w, h) {
    // Map canvas size cleanly onto an archival landscape PDF page (792 pt wide)
    const pdfW = 792;
    const scale = pdfW / Math.max(1, w);
    const pdfH = Math.max(240, Math.round(h * scale));
    const px = (x) => x * scale;
    const py = (y) => pdfH - y * scale;

    const objects = [];
    const addObj = (body) => {
      objects.push(body);
      return objects.length;
    };

    // Reserve slots 1 (Catalog), 2 (Pages), 3 (Page)
    addObj('');
    addObj('');
    addObj('');

    // Page ruled paper content stream (obj 4)
    const step = 32 * scale;
    let pageStream = 'q\n1 1 1 rg\n0 0 ' + fmt(pdfW) + ' ' + fmt(pdfH) + ' re f\n';
    pageStream += '0.92 0.92 0.91 RG\n0.5 w\n';
    for (let y = step; y < pdfH; y += step) {
      const ly = pdfH - y;
      pageStream += `0 ${fmt(ly)} m ${fmt(pdfW)} ${fmt(ly)} l S\n`;
    }
    const marginX = Math.round(w * 0.085) * scale;
    pageStream += `0.90 0.54 0.45 RG\n0.6 w\n${fmt(marginX)} 0 m ${fmt(marginX)} ${fmt(pdfH)} l S\nQ\n`;

    const contentId = addObj(
      `<< /Length ${pageStream.length} >>\nstream\n${pageStream}endstream`
    );

    // Emit each stroke as Layer 1 filled Bézier Form XObject (/AP /N) + Layer 2 /Annot (/Subtype /Ink)
    const annotIds = [];
    for (let idx = 0; idx < strokeList.length; idx++) {
      const s = strokeList[idx];
      const ribbon = s.ribbon || buildRibbon(s.points, s.width);
      if (!ribbon || ribbon.leftSegs.length === 0) continue;

      const { pts, left, right, leftSegs, rightSegs } = ribbon;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const expand = (x, y) => {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      };
      for (const p of left) expand(px(p.x), py(p.y));
      for (const p of right) expand(px(p.x), py(p.y));
      for (const seg of leftSegs) {
        expand(px(seg.c1.x), py(seg.c1.y));
        expand(px(seg.c2.x), py(seg.c2.y));
      }
      for (const seg of rightSegs) {
        expand(px(seg.c1.x), py(seg.c1.y));
        expand(px(seg.c2.x), py(seg.c2.y));
      }
      const pad = 4;
      minX = Math.max(0, minX - pad);
      minY = Math.max(0, minY - pad);
      maxX = Math.min(pdfW, maxX + pad);
      maxY = Math.min(pdfH, maxY + pad);

      // Compute end-cap outward unit tangents in PDF coordinates
      const nPts = pts.length;
      let endTx = px(pts[nPts - 1].x) - px(pts[nPts - 2].x);
      let endTy = py(pts[nPts - 1].y) - py(pts[nPts - 2].y);
      const endLen = Math.hypot(endTx, endTy) || 1;
      endTx /= endLen;
      endTy /= endLen;

      let startTx = px(pts[0].x) - px(pts[1].x);
      let startTy = py(pts[0].y) - py(pts[1].y);
      const startLen = Math.hypot(startTx, startTy) || 1;
      startTx /= startLen;
      startTy /= startLen;

      const apDictExtras = s.isHighlighter
        ? ' /Resources << /ExtGState << /GS1 << /Type /ExtGState /ca 0.42 /BM /Multiply >> >> >>'
        : '';
      const annotAlpha = s.isHighlighter ? ' /CA 0.42' : '';

      const rgb = hexToPdfRgb(s.color);
      let ap = `q\n${s.isHighlighter ? '/GS1 gs\n' : ''}${rgb} rg\n`;
      ap += `${fmt(px(left[0].x))} ${fmt(py(left[0].y))} m\n`;
      for (const seg of leftSegs) {
        ap += `${fmt(px(seg.c1.x))} ${fmt(py(seg.c1.y))} ${fmt(px(seg.c2.x))} ${fmt(py(seg.c2.y))} ${fmt(px(seg.p2.x))} ${fmt(py(seg.p2.y))} c\n`;
      }
      ap += pdfCapCurves(
        px(left[left.length - 1].x), py(left[left.length - 1].y),
        px(right[right.length - 1].x), py(right[right.length - 1].y),
        endTx, endTy
      );
      for (const seg of rightSegs) {
        ap += `${fmt(px(seg.c1.x))} ${fmt(py(seg.c1.y))} ${fmt(px(seg.c2.x))} ${fmt(py(seg.c2.y))} ${fmt(px(seg.p2.x))} ${fmt(py(seg.p2.y))} c\n`;
      }
      ap += pdfCapCurves(
        px(right[0].x), py(right[0].y),
        px(left[0].x), py(left[0].y),
        startTx, startTy
      );
      ap += 'h f\nQ\n';

      const apId = addObj(
        `<< /Type /XObject /Subtype /Form /FormType 1 /BBox [${fmt(minX)} ${fmt(minY)} ${fmt(maxX)} ${fmt(maxY)}]${apDictExtras} /Length ${ap.length} >>\nstream\n${ap}endstream`
      );

      const inkList = pts.map((p) => `${fmt(px(p.x))} ${fmt(py(p.y))}`).join(' ');
      const annotId = addObj(
        `<< /Type /Annot /Subtype /Ink /F 4 /Rect [${fmt(minX)} ${fmt(minY)} ${fmt(maxX)} ${fmt(maxY)}] /InkList [[${inkList}]] /C [${rgb}]${annotAlpha} /BS << /W ${fmt(s.width * scale * 0.6)} /S /S >> /AP << /N ${apId} 0 R >> /T (BezierNotes Web Ink Lab) /NM (bn-lab-stroke-${idx + 1}) >>`
      );
      annotIds.push(annotId);
    }

    const infoId = addObj(
      '<< /Title (BezierNotes Vector Ink Sample) /Producer (BezierNotes Web Ink Lab) /Creator (BezierNotes ISO 32000 PDF Emitter) >>'
    );

    const annotsEntry = annotIds.length ? ` /Annots [${annotIds.map((id) => `${id} 0 R`).join(' ')}]` : '';
    objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
    objects[1] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
    objects[2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(pdfW)} ${fmt(pdfH)}] /Contents ${contentId} 0 R /Resources << >>${annotsEntry} >>`;

    // Assemble PDF with exact byte offsets
    const enc = new TextEncoder();
    const chunks = [];
    const offsets = [0];
    let pos = 0;

    const pushStr = (str) => {
      const b = enc.encode(str);
      chunks.push(b);
      pos += b.length;
    };

    pushStr('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n');
    for (let i = 0; i < objects.length; i++) {
      offsets.push(pos);
      pushStr(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
    }

    const xrefOffset = pos;
    pushStr(`xref\n0 ${objects.length + 1}\n`);
    pushStr('0000000000 65535 f \n');
    for (let i = 1; i <= objects.length; i++) {
      pushStr(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }
    pushStr(
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
    );

    const out = new Uint8Array(pos);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  // State
  const inkLab = document.getElementById('ink-lab');
  let mode = 'ribbon';
  let tool = 'pen';
  let lastTool = 'highlighter';
  let inkColor = '#12131A';
  const highlighterColor = '#FFD84D';
  let loupeOn = false;
  let strokes = [];
  let activeStroke = null;
  let filter = new OneEuro2D();
  let lastRaw = null;
  let lastTime = 0;
  let lastPointer = { x: 0, y: 0, inside: false };
  let viewW = 960;
  let viewH = 400;
  let introAnimId = null;
  let introProgress = 1;
  let hasPlayedIntro = false;

  function createSampleStrokes(w, h) {
    const sample = [];

    // Warm chisel-tip highlighter sweep behind the key stroke
    const hl = [];
    const steps0 = 20;
    for (let i = 0; i <= steps0; i++) {
      const t = i / steps0;
      const x = w * (0.34 + t * 0.40);
      const y = h * (0.64 - 0.02 * Math.sin(t * Math.PI));
      hl.push({ x, y, p: 0.92 });
    }
    sample.push({
      color: highlighterColor,
      width: 18,
      isHighlighter: true,
      points: hl,
      ribbon: buildRibbon(hl, 18),
    });

    const wave = [];
    const steps1 = 44;
    for (let i = 0; i <= steps1; i++) {
      const t = i / steps1;
      const x = w * (0.11 + t * 0.78);
      const y = h * (0.48 - 0.22 * Math.sin(t * Math.PI * 2.1) * Math.sin(t * Math.PI) + 0.04 * Math.cos(t * Math.PI * 3));
      const p = 0.24 + 0.72 * Math.pow(Math.sin(t * Math.PI), 0.75) * (0.72 + 0.28 * Math.cos(t * Math.PI * 4));
      wave.push({ x, y, p });
    }
    sample.push({ color: '#12131A', width: 5.4, points: wave, ribbon: buildRibbon(wave, 5.4) });

    const integral = [];
    const steps2 = 28;
    for (let i = 0; i <= steps2; i++) {
      const t = i / steps2;
      const x = w * (0.17 + 0.036 * Math.sin(t * Math.PI * 1.45 - 0.55) - 0.015 * Math.cos(t * Math.PI));
      const y = h * (0.76 - t * 0.48);
      const p = 0.25 + 0.65 * Math.sin(t * Math.PI);
      integral.push({ x, y, p });
    }
    sample.push({ color: '#2338D6', width: 4.2, points: integral, ribbon: buildRibbon(integral, 4.2) });

    const underline = [];
    const steps3 = 24;
    for (let i = 0; i <= steps3; i++) {
      const t = i / steps3;
      const x = w * (0.37 + t * 0.34);
      const y = h * (0.69 - 0.03 * Math.sin(t * Math.PI));
      const p = 0.28 + 0.58 * Math.sin(t * Math.PI);
      underline.push({ x, y, p });
    }
    sample.push({ color: '#b8322a', width: 3.8, points: underline, ribbon: buildRibbon(underline, 3.8) });

    return sample;
  }

  function drawPaperGrid(targetCtx, w, h) {
    targetCtx.fillStyle = '#ffffff';
    targetCtx.fillRect(0, 0, w, h);

    targetCtx.strokeStyle = 'rgba(22, 22, 25, 0.048)';
    targetCtx.lineWidth = 1;
    const step = 32;
    targetCtx.beginPath();
    for (let y = step; y < h; y += step) {
      targetCtx.moveTo(0, y + 0.5);
      targetCtx.lineTo(w, y + 0.5);
    }
    targetCtx.stroke();

    targetCtx.strokeStyle = 'rgba(229, 138, 114, 0.28)';
    targetCtx.beginPath();
    targetCtx.moveTo(Math.round(w * 0.085) + 0.5, 0);
    targetCtx.lineTo(Math.round(w * 0.085) + 0.5, h);
    targetCtx.stroke();
  }

  function renderStroke(targetCtx, stroke, renderMode, scaleHint) {
    const pts = stroke.points;
    if (!pts || pts.length < 2) return;

    if (renderMode === 'raw') {
      targetCtx.save();
      targetCtx.strokeStyle = stroke.color;
      targetCtx.lineWidth = Math.max(1.5, stroke.width * 0.72);
      targetCtx.lineCap = 'butt';
      targetCtx.lineJoin = 'miter';
      targetCtx.beginPath();
      targetCtx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i += 2) {
        targetCtx.lineTo(pts[i].x, pts[i].y);
      }
      targetCtx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
      targetCtx.stroke();

      targetCtx.fillStyle = '#b8322a';
      const r = Math.max(1.6, 2.2 / (scaleHint || 1));
      for (let i = 0; i < pts.length; i += 2) {
        targetCtx.fillRect(pts[i].x - r, pts[i].y - r, r * 2, r * 2);
      }
      targetCtx.restore();
      return;
    }

    const ribbon = stroke.ribbon || buildRibbon(pts, stroke.width);
    if (!ribbon) return;

    targetCtx.save();
    traceRibbonPath(targetCtx, ribbon);
    if (renderMode === 'hull') {
      targetCtx.fillStyle = stroke.color;
      targetCtx.globalAlpha = 0.24;
      targetCtx.fill();
      targetCtx.globalAlpha = 1;
      targetCtx.strokeStyle = stroke.color;
      targetCtx.lineWidth = 1.25 / (scaleHint || 1);
      targetCtx.stroke();

      const segs = ribbon.leftSegs;
      const stride = Math.max(1, Math.floor(segs.length / 10));
      targetCtx.strokeStyle = '#a67c21';
      targetCtx.lineWidth = 1.1 / (scaleHint || 1);

      for (let i = 0; i < segs.length; i += stride) {
        const s = segs[i];
        targetCtx.beginPath();
        targetCtx.moveTo(s.p1.x, s.p1.y);
        targetCtx.lineTo(s.c1.x, s.c1.y);
        targetCtx.moveTo(s.p2.x, s.p2.y);
        targetCtx.lineTo(s.c2.x, s.c2.y);
        targetCtx.stroke();

        targetCtx.fillStyle = '#ffffff';
        targetCtx.strokeStyle = '#a67c21';
        const cr = 2.6 / (scaleHint || 1);
        for (const cp of [s.c1, s.c2]) {
          targetCtx.beginPath();
          targetCtx.arc(cp.x, cp.y, cr, 0, Math.PI * 2);
          targetCtx.fill();
          targetCtx.stroke();
        }

        const ar = 3.2 / (scaleHint || 1);
        targetCtx.fillStyle = '#fff7e2';
        targetCtx.strokeStyle = '#151518';
        targetCtx.fillRect(s.p1.x - ar, s.p1.y - ar, ar * 2, ar * 2);
        targetCtx.strokeRect(s.p1.x - ar, s.p1.y - ar, ar * 2, ar * 2);
      }
    } else if (stroke.isHighlighter) {
      targetCtx.globalCompositeOperation = 'multiply';
      targetCtx.globalAlpha = 0.42;
      targetCtx.fillStyle = stroke.color;
      targetCtx.fill();
    } else {
      targetCtx.fillStyle = stroke.color;
      targetCtx.fill();
    }
    targetCtx.restore();
  }

  function updateStats() {
    const all = activeStroke ? strokes.concat([activeStroke]) : strokes;
    let segCount = 0;
    for (const s of all) {
      if (s.ribbon) {
        segCount += s.ribbon.leftSegs.length + s.ribbon.rightSegs.length;
      }
    }
    if (statStrokes) statStrokes.textContent = all.length + (all.length === 1 ? ' stroke' : ' strokes');
    if (statBeziers) statBeziers.textContent = segCount + ' curves';
  }

  function stopIntroAnim() {
    if (introAnimId !== null) {
      cancelAnimationFrame(introAnimId);
      introAnimId = null;
      introProgress = 1;
    }
  }

  function render() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawPaperGrid(ctx, viewW, viewH);

    if (introProgress < 1) {
      // Progressive self-drawing animation across the sample strokes
      const totalPts = strokes.reduce((acc, s) => acc + s.points.length, 0);
      let budget = Math.max(2, Math.floor(totalPts * introProgress));
      for (const s of strokes) {
        if (budget <= 1) break;
        if (budget >= s.points.length) {
          renderStroke(ctx, s, mode, 1);
          budget -= s.points.length;
        } else {
          const partialPts = s.points.slice(0, budget);
          if (partialPts.length >= 2) {
            renderStroke(ctx, { color: s.color, width: s.width, isHighlighter: s.isHighlighter, points: partialPts, ribbon: buildRibbon(partialPts, s.width) }, mode, 1);
          }
          budget = 0;
        }
      }
    } else {
      for (const s of strokes) {
        renderStroke(ctx, s, mode, 1);
      }
    }

    if (activeStroke) {
      renderStroke(ctx, activeStroke, mode, 1);
    }
    updateStats();

    if (loupeOn && lastPointer.inside) {
      renderLoupe(lastPointer.x, lastPointer.y);
    }
  }

  function playSelfDrawingIntro() {
    if (prefersReducedMotion || hasPlayedIntro) return;
    hasPlayedIntro = true;
    const duration = 1150;
    const start = performance.now();
    const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

    function step(now) {
      const elapsed = now - start;
      const t = Math.min(1, elapsed / duration);
      introProgress = easeOutCubic(t);
      render();
      if (t < 1) {
        introAnimId = requestAnimationFrame(step);
      } else {
        introAnimId = null;
        introProgress = 1;
        render();
      }
    }
    introProgress = 0.04;
    introAnimId = requestAnimationFrame(step);
  }

  function renderLoupe(px, py) {
    const size = loupeCanvas.width;
    const half = size / 2;
    const zoom = 8;

    lctx.clearRect(0, 0, size, size);
    lctx.save();
    lctx.beginPath();
    lctx.arc(half, half, half, 0, Math.PI * 2);
    lctx.clip();

    // Right half: rasterized bitmap comparison
    lctx.save();
    lctx.beginPath();
    lctx.rect(half, 0, half, size);
    lctx.clip();
    lctx.fillStyle = '#ffffff';
    lctx.fillRect(half, 0, half, size);
    lctx.imageSmoothingEnabled = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const srcHalf = (half / zoom) * dpr;
    lctx.drawImage(
      canvas,
      px * dpr - srcHalf,
      py * dpr - srcHalf,
      srcHalf * 2,
      srcHalf * 2,
      0,
      0,
      size,
      size
    );
    lctx.restore();

    // Left half: crisp true vector ribbon re-rasterized at zoomed scale
    lctx.save();
    lctx.beginPath();
    lctx.rect(0, 0, half, size);
    lctx.clip();
    lctx.fillStyle = '#ffffff';
    lctx.fillRect(0, 0, half, size);
    lctx.translate(half - px * zoom, half - py * zoom);
    lctx.scale(zoom, zoom);
    drawPaperGrid(lctx, viewW, viewH);
    for (const s of strokes) {
      renderStroke(lctx, s, mode === 'raw' ? 'raw' : 'ribbon', zoom);
    }
    if (activeStroke) {
      renderStroke(lctx, activeStroke, mode === 'raw' ? 'raw' : 'ribbon', zoom);
    }
    lctx.restore();

    lctx.strokeStyle = '#a67c21';
    lctx.lineWidth = 1.5;
    lctx.beginPath();
    lctx.moveTo(half, 0);
    lctx.lineTo(half, size);
    lctx.stroke();

    lctx.font = '600 11px Inter, sans-serif';
    lctx.textAlign = 'center';
    const pillW = 74;
    const pillH = 22;
    const pillY = size - 52;
    lctx.fillStyle = 'rgba(21, 21, 24, 0.88)';
    lctx.fillRect(half - pillW - 6, pillY, pillW, pillH);
    lctx.fillRect(half + 6, pillY, pillW, pillH);
    lctx.fillStyle = '#faf5e8';
    lctx.fillText('Vector 64×', half - pillW * 0.5 - 6, pillY + 15);
    lctx.fillText('Raster', half + pillW * 0.5 + 6, pillY + 15);

    lctx.restore();

    const cssSize = loupeCanvas.offsetWidth || 248;
    const lx = Math.max(-cssSize * 0.25, Math.min(viewW - cssSize * 0.75, px - cssSize / 2));
    const ly = Math.max(-cssSize * 0.25, Math.min(viewH - cssSize * 0.75, py - cssSize / 2));
    loupeCanvas.style.transform = `translate3d(${lx.toFixed(1)}px, ${ly.toFixed(1)}px, 0)`;
    loupeCanvas.classList.add('is-visible');
  }

  function resize(resetSamples) {
    const rect = stage.getBoundingClientRect();
    const w = Math.max(280, Math.round(rect.width));
    const h = Math.max(260, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const prevW = viewW;
    const prevH = viewH;
    viewW = w;
    viewH = h;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);

    if (resetSamples || strokes.length === 0) {
      strokes = createSampleStrokes(w, h);
    } else if (prevW > 0 && prevH > 0 && (prevW !== w || prevH !== h)) {
      const sx = w / prevW;
      const sy = h / prevH;
      for (const s of strokes) {
        for (const pt of s.points) {
          pt.x *= sx;
          pt.y *= sy;
        }
        s.ribbon = buildRibbon(s.points, s.width);
      }
    }
    render();
  }

  function getLocalPoint(e) {
    const rect = stage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function computePressure(e, rawPt, now) {
    if (e.pointerType === 'pen' && e.pressure > 0 && e.pressure !== 0.5) {
      if (statInput) statInput.textContent = 'Stylus pressure';
      return Math.pow(Math.max(0.08, Math.min(1, e.pressure)), 0.9);
    }
    if (statInput) statInput.textContent = 'Speed pressure';
    if (!lastRaw) return 0.55;
    const dt = Math.max(4, now - lastTime);
    const speed = Math.hypot(rawPt.x - lastRaw.x, rawPt.y - lastRaw.y) / dt;
    const target = Math.max(0.24, Math.min(0.95, 0.88 - speed * 0.28));
    const prevP = activeStroke && activeStroke.points.length
      ? activeStroke.points[activeStroke.points.length - 1].p
      : 0.55;
    return prevP * 0.65 + target * 0.35;
  }

  stage.addEventListener('pointerdown', (e) => {
    stopIntroAnim();
    if (loupeOn) {
      const pt = getLocalPoint(e);
      lastPointer = { x: pt.x, y: pt.y, inside: true };
      renderLoupe(pt.x, pt.y);
      return;
    }
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    stage.setPointerCapture(e.pointerId);
    const raw = getLocalPoint(e);
    const now = performance.now();
    filter.reset();
    const sm = filter.filter(raw.x, raw.y, now);
    const p = computePressure(e, raw, now);
    lastRaw = raw;
    lastTime = now;
    const isHl = tool === 'highlighter';
    activeStroke = {
      color: isHl ? highlighterColor : inkColor,
      width: isHl ? 18 : 4.8,
      isHighlighter: isHl,
      points: [{ x: sm.x, y: sm.y, p: isHl ? 0.92 : p }],
      ribbon: null,
    };
    render();
  });

  stage.addEventListener('pointermove', (e) => {
    const raw = getLocalPoint(e);
    lastPointer = { x: raw.x, y: raw.y, inside: true };

    if (loupeOn) {
      renderLoupe(raw.x, raw.y);
      return;
    }
    if (!activeStroke) return;

    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
    const rect = stage.getBoundingClientRect();
    for (const ev of events) {
      const rx = ev.clientX - rect.left;
      const ry = ev.clientY - rect.top;
      const t = ev.timeStamp || performance.now();
      const sm = filter.filter(rx, ry, t);
      const p = computePressure(ev, { x: rx, y: ry }, t);
      const prev = activeStroke.points[activeStroke.points.length - 1];
      if (Math.hypot(sm.x - prev.x, sm.y - prev.y) >= 1.5) {
        activeStroke.points.push({ x: sm.x, y: sm.y, p: activeStroke.isHighlighter ? 0.92 : p });
      }
      lastRaw = { x: rx, y: ry };
      lastTime = t;
    }
    activeStroke.ribbon = buildRibbon(activeStroke.points, activeStroke.width);
    render();
  });

  function finishStroke() {
    if (!activeStroke) return;
    if (activeStroke.points.length >= 2) {
      activeStroke.ribbon = buildRibbon(activeStroke.points, activeStroke.width);
      strokes.push(activeStroke);
    }
    activeStroke = null;
    lastRaw = null;
    render();
  }

  stage.addEventListener('pointerup', finishStroke);
  stage.addEventListener('pointercancel', finishStroke);
  stage.addEventListener('pointerleave', () => {
    lastPointer.inside = false;
    loupeCanvas.classList.remove('is-visible');
  });

  // Tool switcher (Pen / Highlighter) + Space tap swap when focused/hovered
  function setTool(nextTool, viaSpace) {
    if (nextTool !== 'pen' && nextTool !== 'highlighter') return;
    if (nextTool !== tool) {
      lastTool = tool;
      tool = nextTool;
    }
    document.querySelectorAll('[data-ink-tool]').forEach((b) => {
      b.setAttribute('aria-checked', String(b.dataset.inkTool === tool));
    });
    if (viaSpace) {
      document.dispatchEvent(new CustomEvent('bn:seg-update'));
    }
    if (hintEl) {
      if (viaSpace) {
        const label = tool === 'highlighter' ? 'Highlighter' : 'Pen';
        const back = tool === 'highlighter' ? 'Pen' : 'Highlighter';
        hintEl.textContent = `Swapped to ${label} · Tap Space to switch back to ${back}`;
      } else if (tool === 'highlighter') {
        hintEl.textContent = 'Highlighter active · Drag across strokes to blend, or tap Space for Pen';
      } else {
        hintEl.textContent = 'Pen active · Tap Space to swap to Highlighter, or download as a real .pdf';
      }
    }
  }

  document.querySelectorAll('[data-ink-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      stopIntroAnim();
      setTool(btn.dataset.inkTool || 'pen', false);
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target;
    if (target && typeof target.closest === 'function' && target.closest('button, a, input, select, textarea, label, summary')) {
      return;
    }
    const activeInLab = inkLab && inkLab.contains(document.activeElement);
    const pointerInStage = lastPointer.inside;
    if (!activeInLab && !pointerInStage) return;
    e.preventDefault();
    stopIntroAnim();
    setTool(lastTool === tool ? (tool === 'pen' ? 'highlighter' : 'pen') : lastTool, true);
  });

  // Mode segmented control
  document.querySelectorAll('[data-ink-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      stopIntroAnim();
      mode = btn.dataset.inkMode || 'ribbon';
      document.querySelectorAll('[data-ink-mode]').forEach((b) => {
        b.setAttribute('aria-checked', String(b === btn));
      });
      if (hintEl) {
        if (mode === 'hull') {
          hintEl.textContent = 'Showing the smooth vector curves behind your ink';
        } else if (mode === 'raw') {
          hintEl.textContent = 'Comparing against the jagged straight lines saved by basic PDF tools';
        } else {
          hintEl.textContent = 'Draw on the sheet, then download your strokes as a real .pdf';
        }
      }
      render();
    });
  });

  // Ink color buttons
  document.querySelectorAll('[data-ink-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      inkColor = btn.dataset.inkColor || '#151518';
      document.querySelectorAll('[data-ink-color]').forEach((b) => {
        b.setAttribute('aria-checked', String(b === btn));
      });
    });
  });

  // Loupe toggle
  if (loupeToggle) {
    loupeToggle.addEventListener('change', () => {
      stopIntroAnim();
      loupeOn = loupeToggle.checked;
      stage.classList.toggle('loupe-active', loupeOn);
      if (!loupeOn) {
        loupeCanvas.classList.remove('is-visible');
        if (hintEl) hintEl.textContent = 'Draw on the sheet, then download your strokes as a real .pdf';
      } else {
        if (hintEl) hintEl.textContent = 'Hover any stroke to compare 64× vector zoom against pixelated ink';
        lastPointer = { x: viewW * 0.48, y: viewH * 0.44, inside: true };
        renderLoupe(lastPointer.x, lastPointer.y);
      }
    });
  }

  // Undo & Reset buttons
  const undoBtn = document.getElementById('ink-undo');
  if (undoBtn) {
    undoBtn.addEventListener('click', () => {
      stopIntroAnim();
      if (strokes.length > 0) {
        strokes.pop();
        render();
      }
    });
  }

  const resetBtn = document.getElementById('ink-reset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      stopIntroAnim();
      strokes = createSampleStrokes(viewW, viewH);
      hasPlayedIntro = false;
      playSelfDrawingIntro();
    });
  }

  // Export live drawing as a real standard ISO 32000 PDF
  const exportBtn = document.getElementById('ink-export-pdf');
  if (exportBtn) {
    exportBtn.addEventListener('click', () => {
      stopIntroAnim();
      const bytes = buildPdfBytes(strokes, viewW, viewH);
      const blob = new Blob([bytes], { type: 'application/pdf' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = 'beziernotes-ink-sample.pdf';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 4000);

      const kb = (bytes.length / 1024).toFixed(1);
      if (hintEl) {
        hintEl.textContent = `Downloaded beziernotes-ink-sample.pdf (${kb} KB) · Open in any PDF viewer and zoom to 6400%`;
      }
    });
  }

  // Expose pure byte builder for automated qpdf/pdfinfo conformance verification
  window.__bnBuildPdfBytes = () => Array.from(buildPdfBytes(strokes, viewW, viewH));

  // Trigger self-drawing entrance when #ink-lab first scrolls into view
  if ('IntersectionObserver' in window && !prefersReducedMotion) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            playSelfDrawingIntro();
            io.disconnect();
            break;
          }
        }
      },
      { threshold: 0.35 }
    );
    io.observe(stage);
  }

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => resize(false), 90);
  });

  resize(true);
})();
