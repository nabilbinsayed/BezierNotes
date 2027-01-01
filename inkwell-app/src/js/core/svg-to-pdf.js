/* ============================================================================
 * core/svg-to-pdf.js — Pure SVG (MathJax tex-svg) to PDF Vector Path Converter.
 * Converts <svg> trees containing <g transform>, <use href="#...">, <path d>,
 * and <rect> into normalized PDF Y-up vector path commands (`m`, `l`, `c`, `h`,
 * `f`) so typed LaTeX equations render crisply at 6400% zoom in every PDF viewer.
 * Zero DOM globals required for path/transform math (fully unit-testable in Node).
 * ========================================================================== */

/** @typedef {[number, number, number, number, number, number]} Matrix2D */

/** @type {Matrix2D} */
export const IDENTITY_MATRIX = [1, 0, 0, 1, 0, 0];

/**
 * Multiply two 2D affine matrices [a, b, c, d, e, f] representing:
 *   x' = a*x + c*y + e
 *   y' = b*x + d*y + f
 * @param {Matrix2D} m1
 * @param {Matrix2D} m2
 * @returns {Matrix2D}
 */
export function mulMatrix(m1, m2) {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

/**
 * Transform a 2D point by affine matrix `m`.
 * @param {Matrix2D} m
 * @param {number} x
 * @param {number} y
 * @returns {[number, number]}
 */
export function applyMatrix(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/**
 * Parse an SVG `transform="..."` attribute string into a 2D affine matrix.
 * Supports `translate`, `scale`, `matrix`, `rotate`, `skewX`, `skewY`.
 * @param {string | null | undefined} str
 * @returns {Matrix2D}
 */
export function parseSvgTransform(str) {
  if (!str || typeof str !== 'string') return IDENTITY_MATRIX;
  /** @type {Matrix2D} */
  let acc = IDENTITY_MATRIX;
  const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match;
  while ((match = re.exec(str)) !== null) {
    const fn = match[1].toLowerCase();
    const args = match[2]
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number)
      .filter(Number.isFinite);
    /** @type {Matrix2D | null} */
    let cur = null;
    if (fn === 'translate' && args.length >= 1) {
      cur = [1, 0, 0, 1, args[0], args[1] ?? 0];
    } else if (fn === 'scale' && args.length >= 1) {
      const sx = args[0];
      const sy = args.length >= 2 ? args[1] : sx;
      cur = [sx, 0, 0, sy, 0, 0];
    } else if (fn === 'matrix' && args.length === 6) {
      cur = [args[0], args[1], args[2], args[3], args[4], args[5]];
    } else if (fn === 'rotate' && args.length >= 1) {
      const rad = (args[0] * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      /** @type {Matrix2D} */
      const r = [cos, sin, -sin, cos, 0, 0];
      if (args.length >= 3) {
        const cx = args[1];
        const cy = args[2];
        cur = mulMatrix([1, 0, 0, 1, cx, cy], mulMatrix(r, [1, 0, 0, 1, -cx, -cy]));
      } else {
        cur = r;
      }
    } else if (fn === 'skewx' && args.length >= 1) {
      cur = [1, 0, Math.tan((args[0] * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy' && args.length >= 1) {
      cur = [1, Math.tan((args[0] * Math.PI) / 180), 0, 1, 0, 0];
    }
    if (cur) acc = mulMatrix(acc, cur);
  }
  return acc;
}

function fmt(n) {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-4) return '0';
  const s = n.toFixed(2);
  return s.replace(/\.?0+$/, '') || '0';
}

/**
 * Convert an SVG `<path d="...">` string transformed by `matrix` into PDF
 * path operators (`m`, `l`, `c`, `h`, `f`). Quadratic curves (`Q`/`T`) are
 * elevated exactly to cubic Beziers (`c`).
 * @param {string} d
 * @param {Matrix2D} matrix
 * @returns {string}
 */
export function svgPathToPdfCmds(d, matrix) {
  if (!d || typeof d !== 'string') return '';
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens || !tokens.length) return '';

  /** @type {string[]} */
  const out = [];
  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let prevC2x = 0;
  let prevC2y = 0;
  let prevQ1x = 0;
  let prevQ1y = 0;
  let prevCmd = '';
  let hasSubpath = false;

  const isLetter = (tok) => typeof tok === 'string' && /^[a-zA-Z]$/.test(tok);
  const nextNum = () => {
    const v = Number(tokens[i++]);
    return Number.isFinite(v) ? v : 0;
  };

  const emitM = (x, y) => {
    const [tx, ty] = applyMatrix(matrix, x, y);
    out.push(`${fmt(tx)} ${fmt(ty)} m`);
    hasSubpath = true;
  };
  const emitL = (x, y) => {
    const [tx, ty] = applyMatrix(matrix, x, y);
    out.push(`${fmt(tx)} ${fmt(ty)} l`);
  };
  const emitC = (x1, y1, x2, y2, x, y) => {
    const [t1x, t1y] = applyMatrix(matrix, x1, y1);
    const [t2x, t2y] = applyMatrix(matrix, x2, y2);
    const [tx, ty] = applyMatrix(matrix, x, y);
    out.push(`${fmt(t1x)} ${fmt(t1y)} ${fmt(t2x)} ${fmt(t2y)} ${fmt(tx)} ${fmt(ty)} c`);
  };
  const emitQ = (qx, qy, x, y) => {
    // Exact degree elevation from quadratic (cx,cy)-(qx,qy)-(x,y) to cubic
    const c1x = cx + (2 / 3) * (qx - cx);
    const c1y = cy + (2 / 3) * (qy - cy);
    const c2x = x + (2 / 3) * (qx - x);
    const c2y = y + (2 / 3) * (qy - y);
    emitC(c1x, c1y, c2x, c2y, x, y);
  };

  while (i < tokens.length) {
    if (isLetter(tokens[i])) {
      cmd = tokens[i++];
    } else if (!cmd) {
      i++;
      continue;
    }

    switch (cmd) {
      case 'M':
      case 'm': {
        const rel = cmd === 'm';
        const nx = nextNum() + (rel ? cx : 0);
        const ny = nextNum() + (rel ? cy : 0);
        cx = nx;
        cy = ny;
        sx = nx;
        sy = ny;
        emitM(cx, cy);
        prevCmd = cmd;
        cmd = rel ? 'l' : 'L';
        break;
      }
      case 'L':
      case 'l': {
        const rel = cmd === 'l';
        const nx = nextNum() + (rel ? cx : 0);
        const ny = nextNum() + (rel ? cy : 0);
        cx = nx;
        cy = ny;
        emitL(cx, cy);
        prevCmd = cmd;
        break;
      }
      case 'H':
      case 'h': {
        const rel = cmd === 'h';
        cx = nextNum() + (rel ? cx : 0);
        emitL(cx, cy);
        prevCmd = cmd;
        break;
      }
      case 'V':
      case 'v': {
        const rel = cmd === 'v';
        cy = nextNum() + (rel ? cy : 0);
        emitL(cx, cy);
        prevCmd = cmd;
        break;
      }
      case 'C':
      case 'c': {
        const rel = cmd === 'c';
        const x1 = nextNum() + (rel ? cx : 0);
        const y1 = nextNum() + (rel ? cy : 0);
        const x2 = nextNum() + (rel ? cx : 0);
        const y2 = nextNum() + (rel ? cy : 0);
        const x = nextNum() + (rel ? cx : 0);
        const y = nextNum() + (rel ? cy : 0);
        emitC(x1, y1, x2, y2, x, y);
        prevC2x = x2;
        prevC2y = y2;
        cx = x;
        cy = y;
        prevCmd = cmd;
        break;
      }
      case 'S':
      case 's': {
        const rel = cmd === 's';
        const x1 = /[CcSs]/.test(prevCmd) ? 2 * cx - prevC2x : cx;
        const y1 = /[CcSs]/.test(prevCmd) ? 2 * cy - prevC2y : cy;
        const x2 = nextNum() + (rel ? cx : 0);
        const y2 = nextNum() + (rel ? cy : 0);
        const x = nextNum() + (rel ? cx : 0);
        const y = nextNum() + (rel ? cy : 0);
        emitC(x1, y1, x2, y2, x, y);
        prevC2x = x2;
        prevC2y = y2;
        cx = x;
        cy = y;
        prevCmd = cmd;
        break;
      }
      case 'Q':
      case 'q': {
        const rel = cmd === 'q';
        const qx = nextNum() + (rel ? cx : 0);
        const qy = nextNum() + (rel ? cy : 0);
        const x = nextNum() + (rel ? cx : 0);
        const y = nextNum() + (rel ? cy : 0);
        emitQ(qx, qy, x, y);
        prevQ1x = qx;
        prevQ1y = qy;
        cx = x;
        cy = y;
        prevCmd = cmd;
        break;
      }
      case 'T':
      case 't': {
        const rel = cmd === 't';
        const qx = /[QqTt]/.test(prevCmd) ? 2 * cx - prevQ1x : cx;
        const qy = /[QqTt]/.test(prevCmd) ? 2 * cy - prevQ1y : cy;
        const x = nextNum() + (rel ? cx : 0);
        const y = nextNum() + (rel ? cy : 0);
        emitQ(qx, qy, x, y);
        prevQ1x = qx;
        prevQ1y = qy;
        cx = x;
        cy = y;
        prevCmd = cmd;
        break;
      }
      case 'Z':
      case 'z': {
        out.push('h');
        cx = sx;
        cy = sy;
        prevCmd = cmd;
        cmd = '';
        break;
      }
      default: {
        // Unsupported command (e.g., elliptical arc 'A' — not emitted by MathJax TeX fonts)
        cmd = '';
        break;
      }
    }
  }

  if (!hasSubpath || !out.length) return '';
  out.push('f');
  return out.join(' ');
}

/**
 * Convert an SVG `<rect x y width height>` transformed by `matrix` into PDF fill ops.
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @param {Matrix2D} matrix
 * @returns {string}
 */
export function svgRectToPdfCmds(x, y, w, h, matrix) {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return '';
  const [x0, y0] = applyMatrix(matrix, x, y);
  const [x1, y1] = applyMatrix(matrix, x + w, y);
  const [x2, y2] = applyMatrix(matrix, x + w, y + h);
  const [x3, y3] = applyMatrix(matrix, x, y + h);
  return `${fmt(x0)} ${fmt(y0)} m ${fmt(x1)} ${fmt(y1)} l ${fmt(x2)} ${fmt(y2)} l ${fmt(x3)} ${fmt(y3)} l h f`;
}

/**
 * Parse a CSS `#rrggbb` or `#rgb` hex color into normalized `[r, g, b]` in `0..1`.
 * @param {string} hex
 * @returns {[number, number, number]}
 */
export function hexToRgbUnit(hex) {
  const s = String(hex || '').trim().replace(/^#/, '');
  if (s.length === 3) {
    const r = parseInt(s[0] + s[0], 16) / 255;
    const g = parseInt(s[1] + s[1], 16) / 255;
    const b = parseInt(s[2] + s[2], 16) / 255;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  } else if (s.length === 6) {
    const r = parseInt(s.slice(0, 2), 16) / 255;
    const g = parseInt(s.slice(2, 4), 16) / 255;
    const b = parseInt(s.slice(4, 6), 16) / 255;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  }
  return [0.07, 0.08, 0.12];
}

/**
 * Walk a rendered MathJax `<svg>` DOM element and extract a pure vector PDF
 * appearance (`{ view_w, view_h, rgb, cmds }`) in PDF Y-up space.
 * @param {SVGElement} svgEl
 * @param {string} colorHex
 * @returns {{ view_w: number, view_h: number, rgb: [number, number, number], cmds: string } | null}
 */
export function svgElementToVectorAppearance(svgEl, colorHex = '#111111') {
  if (!svgEl || typeof svgEl.getAttribute !== 'function') return null;
  const vbRaw = (svgEl.getAttribute('viewBox') || '').trim();
  const vb = vbRaw.split(/[\s,]+/).map(Number);
  if (vb.length !== 4 || !vb.every(Number.isFinite) || vb[2] <= 0 || vb[3] <= 0) {
    return null;
  }
  const [vx, vy, vw, vh] = vb;

  // Index <defs> children by id so <use href="#id"> resolves without global lookup
  /** @type {Map<string, Element>} */
  const defsById = new Map();
  const defsEls = svgEl.querySelectorAll('defs [id]');
  for (const el of defsEls) {
    const id = el.getAttribute('id');
    if (id) defsById.set(id, el);
  }

  // Normalize viewBox [vx..vx+vw, vy..vy+vh] (SVG Y-down) into
  // PDF Y-up space [0..1000, 0..1000*(vh/vw)] for clean numeric precision.
  const normW = 1000;
  const normH = (vh / vw) * normW;
  const sx = normW / vw;
  const sy = normH / vh;
  // x_pdf = (x - vx) * sx
  // y_pdf = normH - (y - vy) * sy = -sy * y + (normH + vy * sy)
  /** @type {Matrix2D} */
  const rootMatrix = [sx, 0, 0, -sy, -vx * sx, normH + vy * sy];

  /** @type {string[]} */
  const parts = [];

  /**
   * @param {Element} node
   * @param {Matrix2D} curMatrix
   * @param {number} depth
   */
  const walk = (node, curMatrix, depth) => {
    if (!node || depth > 32) return;
    const tag = (node.tagName || '').toLowerCase();
    if (tag === 'defs' || tag === 'title' || tag === 'desc' || tag === 'metadata') return;
    const fillAttr = (node.getAttribute('fill') || '').trim().toLowerCase();
    if (fillAttr === 'none' && tag !== 'g' && tag !== 'svg') return;

    let mat = curMatrix;
    const tr = node.getAttribute('transform');
    if (tr) mat = mulMatrix(mat, parseSvgTransform(tr));

    if (tag === 'path') {
      const d = node.getAttribute('d');
      if (d) {
        const cmds = svgPathToPdfCmds(d, mat);
        if (cmds) parts.push(cmds);
      }
      return;
    }
    if (tag === 'rect') {
      const x = Number(node.getAttribute('x') || 0);
      const y = Number(node.getAttribute('y') || 0);
      const w = Number(node.getAttribute('width') || 0);
      const h = Number(node.getAttribute('height') || 0);
      const cmds = svgRectToPdfCmds(x, y, w, h, mat);
      if (cmds) parts.push(cmds);
      return;
    }
    if (tag === 'use') {
      const href = node.getAttribute('href') || node.getAttribute('xlink:href') || '';
      const id = href.replace(/^#/, '');
      const target = defsById.get(id);
      if (target) {
        const ux = Number(node.getAttribute('x') || 0);
        const uy = Number(node.getAttribute('y') || 0);
        const useMat = (ux || uy) ? mulMatrix(mat, [1, 0, 0, 1, ux, uy]) : mat;
        walk(target, useMat, depth + 1);
      }
      return;
    }

    for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
      walk(child, mat, depth + 1);
    }
  };

  walk(svgEl, rootMatrix, 0);
  if (!parts.length) return null;

  return {
    view_w: Number(normW.toFixed(3)),
    view_h: Number(normH.toFixed(3)),
    rgb: hexToRgbUnit(colorHex),
    cmds: parts.join(' '),
  };
}
