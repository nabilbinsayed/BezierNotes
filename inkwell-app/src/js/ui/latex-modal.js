/* ============================================================================
 * ui/latex-modal.js — Offline Vector LaTeX / Math Equation Box Modal.
 * Lazily loads bundled offline MathJax (`js/vendor/tex-svg.js`, Apache-2.0)
 * on first open, renders live SVG previews, converts glyphs to crisp PDF
 * vector paths (6400% zoom), and stores raw LaTeX in Sidecar v2 for lossless
 * double-click re-editing.
 * ========================================================================== */

import { state, $, emit } from '../core/state.js';
import * as documentOps from '../core/document.js';
import * as ipc from '../core/ipc.js';
import { svgElementToVectorAppearance } from '../core/svg-to-pdf.js';
import { showToast } from './toast.js';
import { getViewport } from '../app/viewport-ref.js';

const MATHJAX_SRC = 'js/vendor/tex-svg.js';
/** @type {Promise<any> | null} */
let _mathJaxPromise = null;
/** @type {any | null} */
let _editingImageObj = null;
let _selectedColor = '#111111';
let _selectedSizePt = 20;
let _previewTimer = 0;

/**
 * Lazily load bundled offline MathJax SVG engine on first demand.
 * Zero startup cost, zero external network requests.
 */
export function ensureMathJax() {
  const win = /** @type {any} */ (window);
  if (win.MathJax && typeof win.MathJax.tex2svg === 'function') {
    return Promise.resolve(win.MathJax);
  }
  if (_mathJaxPromise) return _mathJaxPromise;

  _mathJaxPromise = new Promise((resolve, reject) => {
    win.MathJax = {
      tex: {
        inlineMath: [['$', '$']],
        displayMath: [['$$', '$$']],
        packages: ['base', 'ams', 'newcommand', 'boldsymbol'],
      },
      svg: {
        fontCache: 'local',
      },
      startup: {
        typeset: false,
        ready: () => {
          if (win.MathJax?.startup?.defaultReady) {
            win.MathJax.startup.defaultReady();
          }
          resolve(win.MathJax);
        },
      },
    };
    const script = document.createElement('script');
    script.src = MATHJAX_SRC;
    script.async = true;
    script.onerror = () => {
      _mathJaxPromise = null;
      reject(new Error('Could not load offline MathJax engine'));
    };
    document.head.appendChild(script);
  });
  return _mathJaxPromise;
}

/**
 * Render an SVG element onto a 4× HiDPI transparent PNG data URL for crisp
 * live canvas display inside BezierNotes.
 * @param {SVGElement} svgEl
 * @param {string} colorHex
 * @param {number} widthPt
 * @param {number} heightPt
 * @returns {Promise<string>}
 */
function renderSvgToHiDpiPng(svgEl, colorHex, widthPt, heightPt) {
  return new Promise((resolve, reject) => {
    const clone = /** @type {SVGElement} */ (svgEl.cloneNode(true));
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
    clone.style.color = colorHex;
    // Replace currentColor explicitly so standalone SVG rasterization inherits exact color
    const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    styleEl.textContent = `svg { color: ${colorHex}; fill: ${colorHex}; }`;
    clone.insertBefore(styleEl, clone.firstChild);

    const scale = 4;
    const pxW = Math.max(16, Math.min(2400, Math.round(widthPt * scale)));
    const pxH = Math.max(16, Math.min(2400, Math.round(heightPt * scale)));
    clone.setAttribute('width', String(pxW));
    clone.setAttribute('height', String(pxH));

    const serialized = new XMLSerializer().serializeToString(clone);
    const svgBlob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
    const blobUrl = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = pxW;
        canvas.height = pxH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(blobUrl);
          reject(new Error('2D canvas unavailable'));
          return;
        }
        ctx.clearRect(0, 0, pxW, pxH);
        ctx.drawImage(img, 0, 0, pxW, pxH);
        const pngUrl = canvas.toDataURL('image/png');
        URL.revokeObjectURL(blobUrl);
        resolve(pngUrl);
      } catch (err) {
        URL.revokeObjectURL(blobUrl);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(blobUrl);
      reject(new Error('Failed to rasterize equation preview'));
    };
    img.src = blobUrl;
  });
}

function measureSvgPt(svgEl, fontSizePt) {
  const vbRaw = (svgEl.getAttribute('viewBox') || '').trim();
  const vb = vbRaw.split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) {
    // MathJax SVG units are ~1000 units per 1em (≈ fontSizePt)
    const wPt = Math.max(18, (vb[2] / 1000) * fontSizePt);
    const hPt = Math.max(14, (vb[3] / 1000) * fontSizePt);
    return { width: wPt, height: hPt };
  }
  return { width: Math.max(40, fontSizePt * 3), height: Math.max(20, fontSizePt * 1.4) };
}

async function renderPreview() {
  const input = /** @type {HTMLTextAreaElement | null} */ ($('inputLatexSource'));
  const preview = $('latexPreviewBox');
  const errEl = $('latexErrorMsg');
  const submitBtn = /** @type {HTMLButtonElement | null} */ ($('btnLatexSubmit'));
  if (!input || !preview) return;

  const tex = input.value.trim();
  if (!tex) {
    preview.textContent = 'Type LaTeX above to preview…';
    preview.classList.add('is-empty');
    if (errEl) errEl.classList.add('hidden');
    if (submitBtn) submitBtn.disabled = true;
    return;
  }

  try {
    const mj = await ensureMathJax();
    const wrapper = mj.tex2svg(tex, { display: true });
    const svg = wrapper ? wrapper.querySelector('svg') : null;
    if (!svg) throw new Error('MathJax did not return an SVG');
    const errNode = svg.querySelector('[data-mjx-error]');
    preview.classList.remove('is-empty');
    preview.textContent = '';
    svg.style.color = _selectedColor;
    svg.style.maxWidth = '100%';
    svg.style.height = 'auto';
    svg.style.fontSize = `${Math.max(14, Math.min(34, _selectedSizePt))}px`;
    preview.appendChild(svg);
    if (errNode && errEl) {
      errEl.textContent = errNode.getAttribute('data-mjx-error') || 'LaTeX syntax warning';
      errEl.classList.remove('hidden');
    } else if (errEl) {
      errEl.classList.add('hidden');
    }
    if (submitBtn) submitBtn.disabled = false;
  } catch (err) {
    if (errEl) {
      errEl.textContent = String(err instanceof Error ? err.message : err);
      errEl.classList.remove('hidden');
    }
    if (submitBtn) submitBtn.disabled = true;
  }
}

function schedulePreview() {
  if (_previewTimer) window.clearTimeout(_previewTimer);
  _previewTimer = window.setTimeout(() => {
    _previewTimer = 0;
    void renderPreview();
  }, 60);
}

function syncColorSwatches() {
  const modal = $('latexModal');
  if (!modal) return;
  for (const btn of modal.querySelectorAll('[data-latex-color]')) {
    const active = btn.getAttribute('data-latex-color') === _selectedColor;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  const preview = $('latexPreviewBox');
  if (preview) {
    // Give chalk-white equations a dark preview backing so they stay legible in light themes
    preview.classList.toggle('dark-preview-bg', _selectedColor.toLowerCase() === '#f5f5f5');
  }
}

export function closeLatexModal() {
  const modal = $('latexModal');
  if (!modal) return;
  modal.classList.add('hidden');
  _editingImageObj = null;
}

/**
 * Open the Offline Vector LaTeX Equation modal.
 * Pass `editImageObj` to losslessly re-edit an existing equation in place.
 * @param {{ editImageObj?: any | null }} [opts]
 */
export function openLatexModal({ editImageObj = null } = {}) {
  if (state.isWelcomeMode || !state.pageInfos || !state.pageInfos.length) {
    showToast('Open a document first to insert an equation', 'info');
    return;
  }
  if (state.inkLocked) {
    showToast(typeof state.inkLocked === 'string' ? state.inkLocked : 'Document is locked for editing.', 'error');
    return;
  }
  const modal = $('latexModal');
  const input = /** @type {HTMLTextAreaElement | null} */ ($('inputLatexSource'));
  const titleEl = $('latexModalTitle');
  const submitBtn = /** @type {HTMLButtonElement | null} */ ($('btnLatexSubmit'));
  const sizeSel = /** @type {HTMLSelectElement | null} */ ($('selectLatexSize'));
  if (!modal || !input) return;

  _editingImageObj = editImageObj || null;
  if (_editingImageObj && typeof _editingImageObj.latex === 'string') {
    input.value = _editingImageObj.latex;
    _selectedColor = _editingImageObj.latexColor || _editingImageObj.latex_color || '#111111';
    if (titleEl) titleEl.textContent = 'Edit LaTeX Equation';
    if (submitBtn) submitBtn.textContent = 'Update Equation';
  } else {
    if (!input.value.trim()) {
      input.value = '\\int_{0}^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}';
    }
    const isDarkPage = document.body.dataset.readingMode === 'night' || document.body.dataset.readingMode === 'theme';
    _selectedColor = isDarkPage ? '#111111' : '#111111';
    if (titleEl) titleEl.textContent = 'Insert LaTeX Equation';
    if (submitBtn) submitBtn.textContent = 'Insert Equation';
  }
  if (sizeSel) sizeSel.value = String(_selectedSizePt);
  syncColorSwatches();

  modal.classList.remove('hidden');
  void renderPreview();
  requestAnimationFrame(() => {
    input.focus();
    if (!_editingImageObj) input.select();
  });
}

async function commitLatexEquation() {
  const input = /** @type {HTMLTextAreaElement | null} */ ($('inputLatexSource'));
  if (!input) return;
  const tex = input.value.trim();
  if (!tex) return;

  try {
    const mj = await ensureMathJax();
    const wrapper = mj.tex2svg(tex, { display: true });
    const svg = wrapper ? wrapper.querySelector('svg') : null;
    if (!svg) throw new Error('Could not render equation SVG');

    const vectorAp = svgElementToVectorAppearance(svg, _selectedColor);
    const { width, height } = measureSvgPt(svg, _selectedSizePt);
    const pngDataUrl = await renderSvgToHiDpiPng(svg, _selectedColor, width, height);

    if (_editingImageObj) {
      const target = _editingImageObj;
      // Preserve existing height/position cleanly while adapting aspect ratio
      const aspect = width / Math.max(1, height);
      const nextH = target.height || height;
      const nextW = Math.max(24, nextH * aspect);
      target.dataUrl = pngDataUrl;
      target.data_url = pngDataUrl;
      target.width = nextW;
      target.height = nextH;
      target.latex = tex;
      target.latexColor = _selectedColor;
      target.latex_color = _selectedColor;
      target.vectorAp = vectorAp;
      target.vector_ap = vectorAp;
      documentOps.upsertImage(target, { recordHistory: false, isNew: false });
      ipc.journalImageMutation('upsert', target);
      emit('requestRedraw', {});
      showToast('Updated vector equation', 'success');
    } else {
      const sheet = state.leftSheet || 0;
      const pi = (state.pageInfos && state.pageInfos[sheet]) || { width_pt: 595, height_pt: 842 };
      const vp = getViewport();
      let cx = (pi.width_pt || 595) * 0.5;
      let cy = (pi.height_pt || 842) * 0.35;
      if (vp && typeof vp.screenToPage === 'function') {
        const rect = document.getElementById('stage')?.getBoundingClientRect();
        if (rect) {
          const hit = vp.screenToPage(rect.width * 0.5, rect.height * 0.45, 'left');
          if (hit && hit.sheet === sheet && Number.isFinite(hit.x) && Number.isFinite(hit.y)) {
            cx = hit.x;
            cy = hit.y;
          }
        }
      }
      const x = Math.max(16, Math.min((pi.width_pt || 595) - width - 16, cx - width * 0.5));
      const y = Math.max(16, Math.min((pi.height_pt || 842) - height - 16, cy - height * 0.5));

      const imgObj = {
        id: 'math_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        sheet,
        x,
        y,
        width,
        height,
        dataUrl: pngDataUrl,
        data_url: pngDataUrl,
        layer: state.activeLayerIndex || 0,
        aboveInk: true,
        above_ink: true,
        latex: tex,
        latexColor: _selectedColor,
        latex_color: _selectedColor,
        vectorAp,
        vector_ap: vectorAp,
      };
      documentOps.upsertImage(imgObj, { recordHistory: true, isNew: true });
      ipc.journalImageMutation('upsert', imgObj);
      emit('requestRedraw', {});
      showToast('Inserted crisp vector equation (double-click to edit)', 'success');
    }

    closeLatexModal();
  } catch (err) {
    showToast(`Equation error: ${err instanceof Error ? err.message : err}`, 'error');
  }
}

export function initLatexModal() {
  const modal = $('latexModal');
  if (!modal) return;
  const input = /** @type {HTMLTextAreaElement | null} */ ($('inputLatexSource'));
  const closeBtn = $('btnLatexClose');
  const cancelBtn = $('btnLatexCancel');
  const submitBtn = $('btnLatexSubmit');
  const sizeSel = /** @type {HTMLSelectElement | null} */ ($('selectLatexSize'));
  const moreBtn = $('btnMoreLatexMath');

  if (moreBtn) {
    moreBtn.addEventListener('click', () => {
      $('morePopover')?.classList.add('hidden');
      openLatexModal();
    });
  }
  if (closeBtn) closeBtn.addEventListener('click', closeLatexModal);
  if (cancelBtn) cancelBtn.addEventListener('click', closeLatexModal);
  if (submitBtn) submitBtn.addEventListener('click', () => void commitLatexEquation());

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeLatexModal();
  });

  if (input) {
    input.addEventListener('input', schedulePreview);
    input.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void commitLatexEquation();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeLatexModal();
      }
    });
  }

  if (sizeSel) {
    sizeSel.addEventListener('change', () => {
      const n = Number(sizeSel.value);
      if (Number.isFinite(n) && n >= 10 && n <= 64) {
        _selectedSizePt = n;
        schedulePreview();
      }
    });
  }

  for (const btn of modal.querySelectorAll('[data-latex-color]')) {
    btn.addEventListener('click', () => {
      _selectedColor = btn.getAttribute('data-latex-color') || '#111111';
      syncColorSwatches();
      schedulePreview();
    });
  }

  for (const chip of modal.querySelectorAll('[data-latex-snippet]')) {
    chip.addEventListener('click', () => {
      if (!input) return;
      const snip = chip.getAttribute('data-latex-snippet') || '';
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      input.value = input.value.slice(0, start) + snip + input.value.slice(end);
      const nextPos = start + snip.length;
      input.selectionStart = nextPos;
      input.selectionEnd = nextPos;
      input.focus();
      schedulePreview();
    });
  }
}
