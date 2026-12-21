/* ============================================================================
 * workspace/text-selection.js — PDF Text Selection & Search Highlights
 * Manages PDF text layer selection, search matches, and text copy operations.
 * ========================================================================== */

import { state, emit } from '../core/state.js';
import * as clipboard from '../core/clipboard.js';
import * as ipc from '../core/ipc.js';
import * as compositor from '../render/compositor.js';

export async function ensurePageTextData(sheet) {
  if (sheet == null || sheet < 0) return null;
  // canvas pages (Plan 097) have no PDF text
  if (state.pageInfos && state.pageInfos[sheet] && state.pageInfos[sheet].canvas) return null;
  if (state.pageTextData && state.pageTextData[sheet]) return state.pageTextData[sheet];
  if (state.pageTextLoading && state.pageTextLoading[sheet]) {
    return state.pageTextLoading[sheet];
  }

  if (!state.pageTextLoading) state.pageTextLoading = {};

  const generation = state.docGeneration;
  const layoutEpoch = state.pageLayoutEpoch || 0;
  const docId = state.activeSessionId || null;
  const loadPromise = (async () => {
    try {
      const data = await ipc.invokeTauri('get_page_text_data', { pageIndex: sheet, docId });
      if (generation !== state.docGeneration || layoutEpoch !== (state.pageLayoutEpoch || 0)) return null;
      if (data) {
        if (!state.pageTextData) state.pageTextData = {};
        if (!state.pageTextSpans) state.pageTextSpans = {};
        state.pageTextData[sheet] = data;
        state.pageTextSpans[sheet] = data.spans || [];
        return data;
      }
    } catch (err) {
      console.warn('[inkwell/text-selection] get_page_text_data failed for page', sheet, err);
    } finally {
      if (
        generation === state.docGeneration &&
        layoutEpoch === (state.pageLayoutEpoch || 0) &&
        state.pageTextLoading &&
        state.pageTextLoading[sheet] === loadPromise
      ) {
        delete state.pageTextLoading[sheet];
      }
    }
    return null;
  })();

  state.pageTextLoading[sheet] = loadPromise;
  return loadPromise;
}

export function preloadNearbyPageText(centerSheet, viewport = null) {
  if (centerSheet == null || centerSheet < 0) centerSheet = state.leftSheet || 0;
  const numPages = state.pageInfos ? state.pageInfos.length : 1;
  const sheetsToLoad = new Set();

  if (centerSheet >= 0 && centerSheet < numPages) {
    sheetsToLoad.add(centerSheet);
  }

  if (viewport && typeof viewport.getVisiblePages === 'function') {
    const visibleLeft = viewport.getVisiblePages('left', 200) || [];
    for (const pl of visibleLeft) {
      if (pl.sheet >= 0 && pl.sheet < numPages) sheetsToLoad.add(pl.sheet);
    }
    if (viewport.splitMode) {
      const visibleRight = viewport.getVisiblePages('right', 200) || [];
      for (const pl of visibleRight) {
        if (pl.sheet >= 0 && pl.sheet < numPages) sheetsToLoad.add(pl.sheet);
      }
    }
  }

  if (centerSheet > 0) sheetsToLoad.add(centerSheet - 1);
  if (centerSheet + 1 < numPages) sheetsToLoad.add(centerSheet + 1);

  for (const s of sheetsToLoad) {
    if (!state.pageTextData[s] && (!state.pageTextLoading || !state.pageTextLoading[s])) {
      ensurePageTextData(s);
    }
  }
}

export function findCharAndOffsetAtPageCoord(sheet, px, py, { maxDist = 28 } = {}) {
  const pageData = state.pageTextData ? state.pageTextData[sheet] : null;
  if (!pageData || !pageData.lines || !pageData.lines.length || !pageData.chars || !pageData.chars.length) {
    return null;
  }

  let bestLine = null;
  let bestLineDist = Infinity;

  for (const line of pageData.lines) {
    if (!line.chars || !line.chars.length) continue;
    const [lx0, ly0, lx1, ly1] = line.rect;

    let distY = 0;
    if (py < ly0) distY = ly0 - py;
    else if (py > ly1) distY = py - ly1;

    let distX = 0;
    if (px < lx0) distX = lx0 - px;
    else if (px > lx1) distX = px - lx1;

    // Reject if too far in margin or vertically
    if (Number.isFinite(maxDist)) {
      if (distY > maxDist || distX > maxDist * 1.2) continue;
    }

    const totalDist = distY * 2.5 + distX * 0.5;
    if (totalDist < bestLineDist) {
      bestLineDist = totalDist;
      bestLine = line;
    }
  }

  if (!bestLine) {
    return null;
  }

  const chars = bestLine.chars;
  const firstChar = chars[0];
  const lastChar = chars[chars.length - 1];

  if (px <= firstChar.rect[0]) {
    return {
      charIndex: firstChar.char_index,
      lineIndex: bestLine.line_index,
      char: firstChar,
      isBefore: true,
      line: bestLine
    };
  }

  if (px >= lastChar.rect[2]) {
    return {
      charIndex: lastChar.char_index,
      lineIndex: bestLine.line_index,
      char: lastChar,
      isAfter: true,
      line: bestLine
    };
  }

  let closestChar = firstChar;
  let closestDist = Infinity;

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const cx0 = c.rect[0];
    const cx1 = c.rect[2];
    const midX = (cx0 + cx1) / 2;

    if (px >= cx0 && px <= cx1) {
      return {
        charIndex: c.char_index,
        lineIndex: bestLine.line_index,
        char: c,
        isBefore: px < midX,
        line: bestLine
      };
    }

    const d = Math.abs(px - midX);
    if (d < closestDist) {
      closestDist = d;
      closestChar = c;
    }
  }

  return {
    charIndex: closestChar.char_index,
    lineIndex: bestLine.line_index,
    char: closestChar,
    isBefore: px < (closestChar.rect[0] + closestChar.rect[2]) / 2,
    line: bestLine
  };
}

function extractSheetSelection(sheet, charFilter) {
  const pageData = state.pageTextData ? state.pageTextData[sheet] : null;
  if (!pageData || !pageData.chars || !pageData.chars.length) return { text: '', rects: [], chars: [] };
  const selectedChars = pageData.chars.filter(charFilter);
  if (!selectedChars.length) return { text: '', rects: [], chars: [] };

  const lineMap = new Map();
  for (const c of selectedChars) {
    if (!lineMap.has(c.line_index)) {
      lineMap.set(c.line_index, []);
    }
    lineMap.get(c.line_index).push(c);
  }

  const rects = [];
  const lineTexts = [];
  for (const [lineIdx, rawCharsOnLine] of lineMap.entries()) {
    const charsOnLine = rawCharsOnLine.filter(c => c.c !== '\n' && c.c !== '\r');
    if (!charsOnLine.length) continue;
    const parentLine = (pageData.lines || []).find(l => l.line_index === lineIdx);

    // Keep charsOnLine in logical reading (char_index) order so complex-script
    // combining marks (e.g. Bengali vowel signs) are never reordered, while
    // computing visual horizontal bounds across every glyph in the line.
    const lineText = charsOnLine.map(c => c.c).join('');
    lineTexts.push(lineText);

    let x0 = Infinity;
    let x1 = -Infinity;
    let startCharIdx = charsOnLine[0].char_index;
    let endCharIdx = charsOnLine[0].char_index;
    for (const c of charsOnLine) {
      if (c.rect[0] < x0) x0 = c.rect[0];
      if (c.rect[2] > x1) x1 = c.rect[2];
      if (c.char_index < startCharIdx) startCharIdx = c.char_index;
      if (c.char_index > endCharIdx) endCharIdx = c.char_index;
    }
    const y0 = parentLine ? parentLine.rect[1] : charsOnLine[0].rect[1];
    const y1 = parentLine ? parentLine.rect[3] : charsOnLine[0].rect[3];

    rects.push({
      sheet,
      lineIndex: lineIdx,
      rect: [x0, y0, x1, y1],
      text: lineText,
      startCharIdx,
      endCharIdx,
      chars: charsOnLine
    });
  }

  const selectedString = lineTexts.length ? lineTexts.join('\n') : selectedChars.map(c => c.c).join('');
  rects.sort((a, b) => a.rect[1] - b.rect[1]);
  return { text: selectedString, rects, chars: selectedChars };
}

export function computeTextSelectionRanges(startSheet, startCharIdx, endCharIdx, endSheet = startSheet) {
  if (startSheet === endSheet) {
    const minIdx = Math.min(startCharIdx, endCharIdx);
    const maxIdx = Math.max(startCharIdx, endCharIdx);
    const res = extractSheetSelection(startSheet, c => c.char_index >= minIdx && c.char_index <= maxIdx);
    if (!res.chars.length) return null;
    return {
      sheet: startSheet,
      startSheet,
      endSheet,
      startCharIdx: minIdx,
      endCharIdx: maxIdx,
      text: res.text,
      rects: res.rects,
      chars: res.chars
    };
  }

  let s0 = startSheet, c0 = startCharIdx;
  let s1 = endSheet, c1 = endCharIdx;
  if (s0 > s1) {
    s0 = endSheet; c0 = endCharIdx;
    s1 = startSheet; c1 = startCharIdx;
  }

  const allRects = [];
  const textParts = [];
  const allChars = [];

  for (let s = s0; s <= s1; s++) {
    let filter;
    if (s === s0) {
      filter = c => c.char_index >= c0;
    } else if (s === s1) {
      filter = c => c.char_index <= c1;
    } else {
      filter = () => true;
    }
    const res = extractSheetSelection(s, filter);
    if (res.chars.length) {
      allRects.push(...res.rects);
      textParts.push(res.text);
      allChars.push(...res.chars);
    }
  }

  if (!allChars.length) return null;

  return {
    sheet: startSheet,
    startSheet,
    endSheet,
    startCharIdx,
    endCharIdx,
    text: textParts.join('\n\n'),
    rects: allRects,
    chars: allChars
  };
}

export function expandSelectionToWord(sheet, charIndex) {
  const pageData = state.pageTextData ? state.pageTextData[sheet] : null;
  if (!pageData || !pageData.chars || !pageData.chars.length) return null;

  let idx = pageData.chars.findIndex(c => c.char_index === charIndex);
  if (idx < 0) idx = Math.max(0, Math.min(pageData.chars.length - 1, charIndex));

  const initialLine = pageData.chars[idx].line_index;
  const lineChars = pageData.chars.filter(c => c.line_index === initialLine);
  if (!lineChars.length) return null;

  // Use Intl.Segmenter when available for Unicode-aware word segmentation
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const lineText = lineChars.map(c => c.c).join('');
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
    const segments = Array.from(segmenter.segment(lineText));
    const targetCharIdxInLine = lineChars.findIndex(c => c.char_index === pageData.chars[idx].char_index);
    let matchedSeg = null;
    for (const seg of segments) {
      if (seg.isWordLike && targetCharIdxInLine >= seg.index && targetCharIdxInLine < seg.index + seg.segment.length) {
        matchedSeg = seg;
        break;
      }
    }
    if (matchedSeg) {
      const startChar = lineChars[matchedSeg.index];
      const endChar = lineChars[matchedSeg.index + matchedSeg.segment.length - 1];
      if (startChar && endChar) {
        return computeTextSelectionRanges(sheet, startChar.char_index, endChar.char_index);
      }
    }
  }

  // Fallback word boundary search
  let start = idx;
  let end = idx;
  const isWordChar = c => !/[\s\r\n\t.,!?;:()\[\]{}"'—–/\\]/.test(c);

  while (start > 0 && pageData.chars[start - 1].line_index === initialLine && isWordChar(pageData.chars[start - 1].c)) {
    start--;
  }
  while (end < pageData.chars.length - 1 && pageData.chars[end + 1].line_index === initialLine && isWordChar(pageData.chars[end + 1].c)) {
    end++;
  }

  return computeTextSelectionRanges(sheet, pageData.chars[start].char_index, pageData.chars[end].char_index);
}

export function expandSelectionToLine(sheet, charIndex) {
  const pageData = state.pageTextData ? state.pageTextData[sheet] : null;
  if (!pageData || !pageData.chars || !pageData.chars.length) return null;

  let c = pageData.chars.find(ch => ch.char_index === charIndex);
  if (!c) {
    c = pageData.chars[Math.max(0, Math.min(pageData.chars.length - 1, charIndex))];
  }
  if (!c) return null;

  const line = (pageData.lines || []).find(l => l.line_index === c.line_index);
  if (!line || !line.chars || !line.chars.length) return null;

  const start = line.chars[0].char_index;
  const end = line.chars[line.chars.length - 1].char_index;
  return computeTextSelectionRanges(sheet, start, end);
}

export function copySelectedPdfText() {
  const text = state.selectedTextString || (state.textSelection && state.textSelection.text) || '';
  if (!text) return false;
  clipboard.writeTextToClipboard(text)
    .then(ok => {
      if (ok) {
        emit('toast', { message: 'Copied PDF text to clipboard', type: 'info' });
      } else {
        emit('toast', { message: 'Could not copy text to clipboard', type: 'error' });
      }
    })
    .catch(err => {
      console.warn('[inkwell/text-selection] Failed to copy text:', err);
      emit('toast', { message: 'Could not copy text to clipboard', type: 'error' });
    });
  return true;
}

export function clearTextSelection() {
  state.textSelection = null;
  state.textSelectAnchor = null;
  state.textSelectPending = null;
  state.selectedTextSpans = [];
  state.selectedTextString = '';
  state.isSelectingText = false;
  if (typeof document !== 'undefined') {
    const pop = document.getElementById('textSelectionPopover');
    if (pop) pop.classList.add('hidden');
  }
  emit('textSelectionCleared', {});
  compositor.redrawAll();
}
