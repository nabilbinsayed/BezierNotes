/* ============================================================================
 * render/templates.js — Page Paper Backgrounds & Vector Stationery Guidelines
 * Supports curated archival & dark paper colors, custom hex paper colors,
 * adjustable ruling spacing, and 9 crisp vector patterns with automatic
 * contrast-aware ruling ink. Matches inkwell-core/src/pdf/templates.rs 1:1.
 * ========================================================================== */

export const PAPER_COLORS = [
  { id: 'white',    label: 'Pure White',       hex: '#ffffff' },
  { id: 'cream',    label: 'Warm Ivory',       hex: '#faf6ed' },
  { id: 'sepia',    label: 'Archival Sepia',   hex: '#f4ead5' },
  { id: 'sage',     label: 'Soft Sage',        hex: '#eef3ec' },
  { id: 'slate',    label: 'Dark Slate',       hex: '#0f172a' },
  { id: 'obsidian', label: 'Obsidian',         hex: '#141418' },
];

export const PATTERN_OPTIONS = [
  { id: 'blank',      label: 'Plain',            defaultSpacing: 24 },
  { id: 'ruled',      label: 'College Ruled',    defaultSpacing: 28 },
  { id: 'wide_ruled', label: 'Wide Ruled',       defaultSpacing: 34 },
  { id: 'grid',       label: 'Square Grid',      defaultSpacing: 20 },
  { id: 'graph',      label: 'Engineering Graph', defaultSpacing: 12 },
  { id: 'dot',        label: 'Dot Grid',         defaultSpacing: 20 },
  { id: 'cornell',    label: 'Cornell Notes',    defaultSpacing: 26 },
  { id: 'isometric',  label: 'Isometric',        defaultSpacing: 24 },
  { id: 'music',      label: 'Music Staff',      defaultSpacing: 7 },
];

const PAPER_HEX_BY_ID = Object.fromEntries(PAPER_COLORS.map(c => [c.id, c.hex]));
const PAPER_ID_BY_HEX = Object.fromEntries(PAPER_COLORS.map(c => [c.hex.toLowerCase(), c.id]));
const DEFAULT_SPACING_BY_PATTERN = Object.fromEntries(PATTERN_OPTIONS.map(p => [p.id, p.defaultSpacing]));

function normalizeHex(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^#?([0-9a-fA-F]{6})$/);
  return m ? `#${m[1].toLowerCase()}` : null;
}

function hexToRgb255(hex) {
  const h = normalizeHex(hex) || '#ffffff';
  return [
    parseInt(h.slice(1, 3), 16),
    parseInt(h.slice(3, 5), 16),
    parseInt(h.slice(5, 7), 16),
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb255(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function parseCssColorRgb255(raw) {
  const s = String(raw || '').trim();
  const hex = normalizeHex(s);
  if (hex) return hexToRgb255(hex);
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  if (m) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(m[1])))),
      Math.max(0, Math.min(255, Math.round(Number(m[2])))),
      Math.max(0, Math.min(255, Math.round(Number(m[3])))),
    ];
  }
  return null;
}

function rgb255ToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function resolvePaperFillHex(parsed, readingMode) {
  if (parsed.isDark && readingMode === 'system' && typeof window !== 'undefined' && document.documentElement) {
    const chromeRaw = window.getComputedStyle(document.documentElement).getPropertyValue('--chrome');
    const sysRgb = parseCssColorRgb255(chromeRaw);
    if (sysRgb) {
      const sysLum = (0.2126 * sysRgb[0] + 0.7152 * sysRgb[1] + 0.0722 * sysRgb[2]) / 255;
      if (sysLum < 0.35) {
        // Harmonize native dark paper subtly with the active dark system palette
        // (e.g. Obsidian #141418 on vantablack #000000 -> sleek #09090b; on navy -> deep navy-slate).
        const paperRgb = hexToRgb255(parsed.paperHex);
        const t = 0.45;
        return rgb255ToHex(
          sysRgb[0] + (paperRgb[0] - sysRgb[0]) * t,
          sysRgb[1] + (paperRgb[1] - sysRgb[1]) * t,
          sysRgb[2] + (paperRgb[2] - sysRgb[2]) * t,
        );
      }
    }
  }
  return parsed.paperHex;
}

function invertHexColor(hex) {
  const [r, g, b] = hexToRgb255(hex);
  return rgb255ToHex(255 - r, 255 - g, 255 - b);
}

const DEFAULT_BLANK_SPEC = Object.freeze({
  pattern: 'blank',
  paperId: 'white',
  paperHex: '#ffffff',
  isDark: false,
  spacing: 24,
  isPlainWhite: true,
});
const _parsedSpecCache = new Map();
const PARSED_SPEC_CACHE_MAX = 128;

/**
 * Parse a template spec string (`"ruled"`, `"dark"`, `"grid@cream:24"`,
 * `"dot@#1e293b"`, etc.) into normalized rendering parameters.
 * Memoized so per-frame compositor checks (`isDarkPaper`, `hasCustomPaperColor`,
 * `drawPageBackground`, `drawPageTemplateGuidelines`) are O(1) Map lookups.
 */
export function parseTemplateSpec(raw) {
  if (!raw || raw === 'blank') return DEFAULT_BLANK_SPEC;
  const key = typeof raw === 'string' ? raw : '';
  if (!key) return DEFAULT_BLANK_SPEC;
  const cached = _parsedSpecCache.get(key);
  if (cached) return cached;

  const trimmed = key.trim();
  if (!trimmed || trimmed === 'blank') {
    if (_parsedSpecCache.size >= PARSED_SPEC_CACHE_MAX) _parsedSpecCache.clear();
    _parsedSpecCache.set(key, DEFAULT_BLANK_SPEC);
    return DEFAULT_BLANK_SPEC;
  }

  let head = trimmed;
  let spacingStr = null;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1) {
    head = trimmed.slice(0, colonIdx);
    spacingStr = trimmed.slice(colonIdx + 1);
  }

  let rawPattern = head.trim();
  let colorToken = null;
  const atIdx = head.indexOf('@');
  if (atIdx !== -1) {
    rawPattern = head.slice(0, atIdx).trim();
    colorToken = head.slice(atIdx + 1).trim();
  }

  const isLegacyDark = rawPattern === 'dark';
  const pattern = isLegacyDark ? 'grid' : (DEFAULT_SPACING_BY_PATTERN[rawPattern] ? rawPattern : 'blank');
  const defaultHex = isLegacyDark ? '#0f172a' : '#ffffff';

  let paperHex = defaultHex;
  if (colorToken) {
    paperHex = PAPER_HEX_BY_ID[colorToken] || normalizeHex(colorToken) || defaultHex;
  }
  const paperId = PAPER_ID_BY_HEX[paperHex.toLowerCase()] || paperHex;
  const parsedSpacing = spacingStr ? parseFloat(spacingStr) : NaN;
  const defaultSpacing = DEFAULT_SPACING_BY_PATTERN[pattern] || 24;
  const spacing = Number.isFinite(parsedSpacing)
    ? Math.max(6, Math.min(72, parsedSpacing))
    : defaultSpacing;

  const isDark = relativeLuminance(paperHex) < 0.35;
  const isPlainWhite = pattern === 'blank' && paperHex.toLowerCase() === '#ffffff';

  const result = Object.freeze({ pattern, paperId, paperHex, isDark, spacing, isPlainWhite });
  if (_parsedSpecCache.size >= PARSED_SPEC_CACHE_MAX) _parsedSpecCache.clear();
  _parsedSpecCache.set(key, result);
  return result;
}

/**
 * Format `{ pattern, paper, spacing }` into a canonical, backward-compatible
 * template spec string.
 */
export function formatTemplateSpec({ pattern = 'blank', paper = 'white', spacing = null } = {}) {
  const pat = pattern === 'dark' ? 'dark' : (DEFAULT_SPACING_BY_PATTERN[pattern] ? pattern : 'blank');
  if (pat === 'dark' && (!paper || paper === 'slate' || paper === '#0f172a') && (!spacing || spacing === 20)) {
    return 'dark';
  }
  const normPat = pat === 'dark' ? 'grid' : pat;
  const resolvedHex = PAPER_HEX_BY_ID[paper] || normalizeHex(paper) || (pat === 'dark' ? '#0f172a' : '#ffffff');
  const paperToken = PAPER_ID_BY_HEX[resolvedHex.toLowerCase()] || resolvedHex.toLowerCase();
  const defSpacing = DEFAULT_SPACING_BY_PATTERN[normPat] || 24;
  const numSpacing = spacing != null ? Math.round(Number(spacing)) : defSpacing;
  const hasCustomSpacing = normPat !== 'blank' && Number.isFinite(numSpacing) && numSpacing !== defSpacing;

  if (normPat === 'grid' && paperToken === 'slate' && !hasCustomSpacing) {
    return 'dark';
  }
  let out = normPat;
  if (paperToken !== 'white') {
    out += `@${paperToken}`;
  }
  if (hasCustomSpacing) {
    out += `:${Math.max(6, Math.min(72, numSpacing))}`;
  }
  return out;
}

export function isDarkPaper(raw) {
  return parseTemplateSpec(raw).isDark;
}

export function hasCustomPaperColor(raw) {
  return parseTemplateSpec(raw).paperHex.toLowerCase() !== '#ffffff';
}

export function describeTemplateSpec(raw) {
  const parsed = parseTemplateSpec(raw);
  const patObj = PATTERN_OPTIONS.find(p => p.id === parsed.pattern);
  const patLabel = patObj ? patObj.label : 'Plain';
  const colorObj = PAPER_COLORS.find(c => c.id === parsed.paperId);
  if (parsed.paperId === 'white') return patLabel;
  const colorLabel = colorObj ? colorObj.label : parsed.paperHex.toUpperCase();
  return `${patLabel} · ${colorLabel}`;
}

export function drawPageBackground(ctx, pl, viewport, pi, dpr, pane = 'left', opts = null) {
  if (!pl || !ctx || !viewport) return;
  const [sx0, sy0] = viewport.worldToScreen(pl.x, pl.y, pane);
  const [sx1, sy1] = viewport.worldToScreen(pl.x + pl.width, pl.y + pl.height, pane);
  const w = sx1 - sx0;
  const h = sy1 - sy0;
  if (!(w > 0) || !(h > 0)) return;

  const parsed = parseTemplateSpec(pi && pi.template);
  const skipOpaquePaperFill = !!(opts && opts.skipOpaquePaperFill && parsed.isPlainWhite && !pi?.blank && !pi?.canvas);
  const readingMode = (opts && opts.readingMode) || 'normal';
  const preInvert = Boolean(opts && opts.preInvertForCssFilter && parsed.isDark);
  const baseFillHex = resolvePaperFillHex(parsed, readingMode);
  const fillHex = preInvert ? invertHexColor(baseFillHex) : baseFillHex;

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);

  // Zero-overdraw layered soft paper elevation shadow: paints ONLY the narrow
  // outer perimeter strips outside [sx0..sx1, sy0..sy1] instead of filling the
  // entire page interior 3x (cuts shadow fill-rate by ~97% on HiDPI GPUs).
  const drawShadowBand = (padX, topOff, bottomOff, fillStyle) => {
    ctx.fillStyle = fillStyle;
    const sideH = h - topOff;
    if (sideH > 0) {
      ctx.fillRect(sx0 - padX, sy0 + topOff, padX, sideH);
      ctx.fillRect(sx1, sy0 + topOff, padX, sideH);
    }
    ctx.fillRect(sx0 - padX, sy1, w + padX * 2, bottomOff);
  };
  drawShadowBand(6, 2, 16, 'rgba(0, 0, 0, 0.06)');
  drawShadowBand(3, 3, 11, 'rgba(0, 0, 0, 0.09)');
  drawShadowBand(1, 2, 6, 'rgba(0, 0, 0, 0.14)');

  // Page paper surface (skipped when an opaque full-page PDF tile is cached
  // and about to paint the exact same rectangle immediately afterward).
  if (!skipOpaquePaperFill) {
    ctx.fillStyle = fillHex;
    ctx.fillRect(sx0, sy0, w, h);
  }

  // Subtle page border
  ctx.strokeStyle = parsed.isDark
    ? (preInvert ? 'rgba(0, 0, 0, 0.14)' : 'rgba(255, 255, 255, 0.12)')
    : 'rgba(15, 23, 42, 0.12)';
  ctx.lineWidth = 1;
  ctx.strokeRect(sx0, sy0, w, h);

  ctx.restore();
}

const _dotPatternCache = new Map();
const _ctxDotPatterns = new WeakMap();
const _guidelinePathCache = new Map();
const GUIDELINE_PATH_CACHE_MAX = 64;

function getDotPattern(ctx, isDark, spacing) {
  const key = `${isDark ? 'd' : 'l'}_${spacing}`;
  let ctxMap = _ctxDotPatterns.get(ctx);
  if (ctxMap) {
    const existing = ctxMap.get(key);
    if (existing) return existing;
  }
  let cell = _dotPatternCache.get(key);
  if (!cell) {
    const s = Math.max(8, Math.min(72, Math.round(spacing)));
    cell = document.createElement('canvas');
    cell.width = s;
    cell.height = s;
    const cctx = cell.getContext('2d');
    if (cctx) {
      cctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(100, 116, 139, 0.52)';
      cctx.beginPath();
      cctx.arc(s * 0.5, s * 0.5, 1.0, 0, Math.PI * 2);
      cctx.fill();
    }
    if (_dotPatternCache.size > 24) _dotPatternCache.clear();
    _dotPatternCache.set(key, cell);
  }
  const pat = ctx.createPattern(cell, 'repeat');
  if (pat) {
    if (!ctxMap) {
      ctxMap = new Map();
      _ctxDotPatterns.set(ctx, ctxMap);
    }
    if (ctxMap.size > 24) ctxMap.clear();
    ctxMap.set(key, pat);
  }
  return pat;
}

function getCachedGuidelinePaths(pattern, gap, width, height) {
  if (typeof Path2D === 'undefined') return null;
  const key = `${pattern}:${gap}:${Math.round(width * 10)}x${Math.round(height * 10)}`;
  const cached = _guidelinePathCache.get(key);
  if (cached) return cached;

  let entry = null;
  if (pattern === 'ruled' || pattern === 'wide_ruled') {
    const lines = new Path2D();
    for (let y = 60; y < height - 20; y += gap) {
      lines.moveTo(20, y);
      lines.lineTo(width - 20, y);
    }
    const marginX = Math.min(72, width * 0.18);
    const margin = new Path2D();
    margin.moveTo(marginX, 20);
    margin.lineTo(marginX, height - 20);
    entry = { lines, margin };
  } else if (pattern === 'grid') {
    const lines = new Path2D();
    for (let x = gap; x < width; x += gap) {
      lines.moveTo(x, 0);
      lines.lineTo(x, height);
    }
    for (let y = gap; y < height; y += gap) {
      lines.moveTo(0, y);
      lines.lineTo(width, y);
    }
    entry = { lines };
  } else if (pattern === 'graph') {
    const minorPath = new Path2D();
    for (let ix = 1; ix * gap < width; ix++) {
      if (ix % 5 === 0) continue;
      minorPath.moveTo(ix * gap, 0);
      minorPath.lineTo(ix * gap, height);
    }
    for (let iy = 1; iy * gap < height; iy++) {
      if (iy % 5 === 0) continue;
      minorPath.moveTo(0, iy * gap);
      minorPath.lineTo(width, iy * gap);
    }
    const major = gap * 5;
    const majorPath = new Path2D();
    for (let x = major; x < width; x += major) {
      majorPath.moveTo(x, 0);
      majorPath.lineTo(x, height);
    }
    for (let y = major; y < height; y += major) {
      majorPath.moveTo(0, y);
      majorPath.lineTo(width, y);
    }
    entry = { minorPath, majorPath };
  } else if (pattern === 'isometric') {
    const dx = gap * 0.8660254;
    const dy = gap * 0.5;
    const slope = dy / dx;
    const spanY = width * slope;
    const lines = new Path2D();
    for (let x = dx; x < width; x += dx) {
      lines.moveTo(x, 0);
      lines.lineTo(x, height);
    }
    for (let y0 = -spanY; y0 < height + spanY; y0 += gap) {
      lines.moveTo(0, y0);
      lines.lineTo(width, y0 + spanY);
      lines.moveTo(0, y0);
      lines.lineTo(width, y0 - spanY);
    }
    entry = { lines };
  } else if (pattern === 'music') {
    const lineGap = Math.max(5, Math.min(12, gap));
    const staffH = lineGap * 4;
    const staffStep = staffH + lineGap * 5;
    const margin = Math.min(40, width * 0.08);
    const lines = new Path2D();
    for (let top = 56; top + staffH < height - 36; top += staffStep) {
      for (let k = 0; k < 5; k++) {
        const y = top + k * lineGap;
        lines.moveTo(margin, y);
        lines.lineTo(width - margin, y);
      }
    }
    entry = { lines };
  }

  if (entry) {
    if (_guidelinePathCache.size >= GUIDELINE_PATH_CACHE_MAX) _guidelinePathCache.clear();
    _guidelinePathCache.set(key, entry);
  }
  return entry;
}

export function drawPageTemplateGuidelines(ctx, template, width, height, opts = null) {
  if (!template || !ctx) return;
  const parsed = parseTemplateSpec(template);
  if (parsed.pattern === 'blank') return;
  const isDark = parsed.isDark && !(opts && opts.preInvertForCssFilter);
  const gap = parsed.spacing;

  const strokeMain = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(100, 116, 139, 0.32)';
  const strokeSoft = isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(100, 116, 139, 0.22)';
  const strokeBold = isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(100, 116, 139, 0.48)';

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();

  const cachedPaths = getCachedGuidelinePaths(parsed.pattern, gap, width, height);

  if (parsed.pattern === 'ruled' || parsed.pattern === 'wide_ruled') {
    ctx.strokeStyle = strokeMain;
    ctx.lineWidth = 0.75;
    if (cachedPaths) {
      ctx.stroke(cachedPaths.lines);
      ctx.strokeStyle = isDark ? 'rgba(244, 63, 94, 0.45)' : 'rgba(230, 88, 88, 0.58)';
      ctx.lineWidth = 0.9;
      ctx.stroke(cachedPaths.margin);
    } else {
      const marginX = Math.min(72, width * 0.18);
      ctx.beginPath();
      for (let y = 60; y < height - 20; y += gap) {
        ctx.moveTo(20, y);
        ctx.lineTo(width - 20, y);
      }
      ctx.stroke();
      ctx.strokeStyle = isDark ? 'rgba(244, 63, 94, 0.45)' : 'rgba(230, 88, 88, 0.58)';
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(marginX, 20);
      ctx.lineTo(marginX, height - 20);
      ctx.stroke();
    }
  } else if (parsed.pattern === 'grid') {
    ctx.strokeStyle = strokeSoft;
    ctx.lineWidth = 0.55;
    if (cachedPaths) {
      ctx.stroke(cachedPaths.lines);
    } else {
      ctx.beginPath();
      for (let x = gap; x < width; x += gap) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
      }
      for (let y = gap; y < height; y += gap) {
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
      }
      ctx.stroke();
    }
  } else if (parsed.pattern === 'graph') {
    if (cachedPaths) {
      ctx.strokeStyle = strokeSoft;
      ctx.lineWidth = 0.45;
      ctx.stroke(cachedPaths.minorPath);
      ctx.strokeStyle = strokeBold;
      ctx.lineWidth = 0.85;
      ctx.stroke(cachedPaths.majorPath);
    } else {
      const minor = gap;
      ctx.strokeStyle = strokeSoft;
      ctx.lineWidth = 0.45;
      ctx.beginPath();
      for (let ix = 1; ix * minor < width; ix++) {
        if (ix % 5 === 0) continue;
        ctx.moveTo(ix * minor, 0);
        ctx.lineTo(ix * minor, height);
      }
      for (let iy = 1; iy * minor < height; iy++) {
        if (iy % 5 === 0) continue;
        ctx.moveTo(0, iy * minor);
        ctx.lineTo(width, iy * minor);
      }
      ctx.stroke();

      const major = minor * 5;
      ctx.strokeStyle = strokeBold;
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      for (let x = major; x < width; x += major) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
      }
      for (let y = major; y < height; y += major) {
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
      }
      ctx.stroke();
    }
  } else if (parsed.pattern === 'dot') {
    const pattern = getDotPattern(ctx, isDark, gap);
    if (pattern) {
      const off = 20 - gap * 0.5;
      ctx.save();
      ctx.translate(off, off);
      ctx.fillStyle = pattern;
      ctx.fillRect(gap * 0.5 - 2, gap * 0.5 - 2, Math.max(0, width - 32), Math.max(0, height - 32));
      ctx.restore();
    }
  } else if (parsed.pattern === 'cornell') {
    const headerH = 72;
    const footerH = 108;
    const cueW = Math.max(120, width * 0.28);

    ctx.strokeStyle = strokeBold;
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    ctx.moveTo(20, headerH); ctx.lineTo(width - 20, headerH);
    ctx.moveTo(20, height - footerH); ctx.lineTo(width - 20, height - footerH);
    ctx.moveTo(cueW, headerH); ctx.lineTo(cueW, height - footerH);
    ctx.stroke();

    ctx.strokeStyle = strokeSoft;
    ctx.lineWidth = 0.65;
    ctx.beginPath();
    for (let y = headerH + gap; y < height - footerH - 10; y += gap) {
      ctx.moveTo(cueW + 10, y);
      ctx.lineTo(width - 20, y);
    }
    ctx.stroke();

    ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.35)' : 'rgba(100, 116, 139, 0.6)';
    ctx.font = '600 9px Inter, system-ui, sans-serif';
    ctx.fillText('Date / Topic', 24, headerH - 12);
    ctx.fillText('Cues', 24, headerH + 18);
    ctx.fillText('Notes', cueW + 14, headerH + 18);
    ctx.fillText('Summary', 24, height - footerH + 18);
  } else if (parsed.pattern === 'isometric') {
    ctx.strokeStyle = strokeSoft;
    ctx.lineWidth = 0.55;
    if (cachedPaths) {
      ctx.stroke(cachedPaths.lines);
    } else {
      const dx = gap * 0.8660254;
      const dy = gap * 0.5;
      const slope = dy / dx;
      const spanY = width * slope;
      ctx.beginPath();
      for (let x = dx; x < width; x += dx) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
      }
      for (let y0 = -spanY; y0 < height + spanY; y0 += gap) {
        ctx.moveTo(0, y0);
        ctx.lineTo(width, y0 + spanY);
        ctx.moveTo(0, y0);
        ctx.lineTo(width, y0 - spanY);
      }
      ctx.stroke();
    }
  } else if (parsed.pattern === 'music') {
    ctx.strokeStyle = strokeBold;
    ctx.lineWidth = 0.65;
    if (cachedPaths) {
      ctx.stroke(cachedPaths.lines);
    } else {
      const lineGap = Math.max(5, Math.min(12, gap));
      const staffH = lineGap * 4;
      const staffStep = staffH + lineGap * 5;
      const margin = Math.min(40, width * 0.08);
      ctx.beginPath();
      for (let top = 56; top + staffH < height - 36; top += staffStep) {
        for (let k = 0; k < 5; k++) {
          const y = top + k * lineGap;
          ctx.moveTo(margin, y);
          ctx.lineTo(width - margin, y);
        }
      }
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * Draw a crisp, live stationery preview into a miniature `<canvas>` for the
 * New Note & Insert Page dialog.
 */
export function drawTemplatePreview(canvas, templateSpec, widthPt = 842, heightPt = 595) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  // Render at 2x backing resolution for crisp miniature rulings
  const cssW = canvas.clientWidth || 208;
  const cssH = canvas.clientHeight || 220;
  const targetW = Math.round(cssW * 2);
  const targetH = Math.round(cssH * 2);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const cw = canvas.width;
  const ch = canvas.height;
  ctx.clearRect(0, 0, cw, ch);

  const parsed = parseTemplateSpec(templateSpec);
  const pad = 20;
  const availW = Math.max(40, cw - pad * 2);
  const availH = Math.max(40, ch - pad * 2);
  const aspect = (widthPt > 0 && heightPt > 0) ? (widthPt / heightPt) : (842 / 595);

  let drawW = availW;
  let drawH = drawW / aspect;
  if (drawH > availH) {
    drawH = availH;
    drawW = drawH * aspect;
  }
  const ox = Math.round((cw - drawW) * 0.5);
  const oy = Math.round((ch - drawH) * 0.5);

  // Crisp subtle elevation shadow
  ctx.fillStyle = 'rgba(15, 23, 42, 0.16)';
  ctx.fillRect(ox - 2, oy + 4, drawW + 4, drawH + 6);

  // Paper surface
  ctx.fillStyle = parsed.paperHex;
  ctx.fillRect(ox, oy, drawW, drawH);

  // Scale full-page guidelines cleanly into preview rect (slightly boosted contrast at miniature scale)
  ctx.save();
  ctx.translate(ox, oy);
  ctx.scale(drawW / widthPt, drawH / heightPt);
  drawPageTemplateGuidelines(ctx, templateSpec, widthPt, heightPt);
  ctx.restore();

  // Paper hairline edge
  ctx.strokeStyle = parsed.isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(15, 23, 42, 0.20)';
  ctx.lineWidth = 2;
  ctx.strokeRect(ox + 1, oy + 1, drawW - 2, drawH - 2);
}

export function renderPageTemplateBackgroundToDataUrl(pi, sheetIdx) {
  const canvas = document.createElement('canvas');
  const dpr = 2;
  const width = (pi && pi.width_pt) || 595.0;
  const height = (pi && pi.height_pt) || 842.0;

  canvas.width = Math.ceil(width * dpr);
  canvas.height = Math.ceil(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  const tmpl = (pi && pi.template) ? pi.template : 'blank';
  const parsed = parseTemplateSpec(tmpl);
  ctx.fillStyle = parsed.paperHex;
  ctx.fillRect(0, 0, width, height);

  drawPageTemplateGuidelines(ctx, tmpl, width, height);

  return {
    id: `template_bg_${sheetIdx}_${tmpl}`,
    sheet: sheetIdx,
    x: 0,
    y: 0,
    width,
    height,
    data_url: canvas.toDataURL('image/png'),
  };
}
