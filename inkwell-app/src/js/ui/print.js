/* ============================================================================
 * ui/print.js — High-DPI Printable Sheet Rendering & @media print Orchestration
 * Renders all pages (base PDF + templates + images + text + vector ink) into
 * #printSheetContainer and triggers window.print().
 * ========================================================================== */

import { state, $ } from '../core/state.js';
import * as compositor from '../render/compositor.js';
import * as toast from './toast.js';

let _printInProgress = false;

const DIRECT_PRINT_MAX_PAGES = 40;

export function clearPrintContainer() {
  const container = $('printSheetContainer');
  if (!container) return;
  container.querySelectorAll('canvas').forEach(c => {
    try { c.width = 0; c.height = 0; } catch (_) {}
  });
  container.innerHTML = '';
}

export async function preparePrintSheets({ maxDim = 1600, pageIndices = null } = {}) {
  const container = $('printSheetContainer');
  if (!container) return [];
  const total = state.pageInfos ? state.pageInfos.length : 0;
  if (!total) return [];

  const indices = Array.isArray(pageIndices) && pageIndices.length
    ? pageIndices.filter(i => Number.isInteger(i) && i >= 0 && i < total)
    : Array.from({ length: total }, (_, i) => i);

  // Moderate resolution on medium documents so WebView RAM stays comfortable.
  const effectiveMaxDim = indices.length > 20 ? Math.min(maxDim, 1200) : maxDim;

  clearPrintContainer();
  const created = [];
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    const wrapper = document.createElement('div');
    wrapper.className = 'print-page-wrapper';
    wrapper.setAttribute('data-page-index', String(i));
    const canvas = await compositor.renderPageForPrint(i, effectiveMaxDim);
    if (canvas) {
      wrapper.appendChild(canvas);
    }
    container.appendChild(wrapper);
    created.push(wrapper);
    if (k > 0 && k % 4 === 0) {
      await new Promise(r => setTimeout(r, 0));
    }
  }
  return created;
}

export async function printDocument({ invokeNativePrint = true, forceAll = false } = {}) {
  if (!state.pageInfos || !state.pageInfos.length) {
    toast.showToast('Open a document first before printing.', 'info');
    return false;
  }
  const total = state.pageInfos.length;
  if (invokeNativePrint && !forceAll && total > DIRECT_PRINT_MAX_PAGES) {
    toast.showToast(
      `This document has ${total} pages. Export a flattened PDF (or a custom page range) to print cleanly without exhausting memory.`,
      'info',
      {
        actions: [
          {
            label: 'Open Export…',
            onClick: () => {
              const btn = $('btnHeaderExport');
              if (btn) btn.click();
            },
          },
        ],
      },
    );
    return false;
  }
  if (_printInProgress) return false;
  _printInProgress = true;
  try {
    const sheets = await preparePrintSheets();
    if (!sheets.length) return false;
    if (invokeNativePrint && typeof window !== 'undefined' && typeof window.print === 'function') {
      const cleanup = () => {
        clearPrintContainer();
        window.removeEventListener('afterprint', cleanup);
      };
      window.addEventListener('afterprint', cleanup);
      window.print();
      // Fallback cleanup in webviews where afterprint does not fire after dialog closes.
      setTimeout(cleanup, 120000);
    }
    return true;
  } catch (err) {
    toast.showToast('Print preparation failed: ' + (err && err.message ? err.message : String(err)), 'error');
    clearPrintContainer();
    return false;
  } finally {
    _printInProgress = false;
  }
}
