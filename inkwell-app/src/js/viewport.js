/* ============================================================================
 * viewport.js — Viewport pan/zoom and continuous document layout management
 * ========================================================================== */

const PAGE_GAP = 24.0; // gap in points between consecutive pages in continuous scroll
const SPREAD_GAP = 20.0; // gap in points between facing pages side-by-side

const NON_STAGE_UI_SELECTOR =
  '.drawer-body, .left-drawer, .icon-rail, .settings-modal-body, .cmd-palette-list, .zoom-menu-options, .recent-files-list, ' +
  '#outlineList, #searchResultList, #bookmarksList, #propPopover, #floatingDock, #zoomControl, #zoomMenuPopover, ' +
  '#textSelectionPopover, #lassoSelectionPopover, #lassoColorPopover, #inlineTextEditor, #canvasContextMenu, #docScrollbar, #splitPaneDocMenu, ' +
  '.modal-overlay, .welcome-dropzone, .toast, input, textarea, select, [contenteditable="true"]';

/**
 * Compute multiplicative zoom factor for a Ctrl/Cmd+wheel event.
 *
 * Normalizes discrete notched mouse wheels across engines:
 * - WebKitGTK (Linux) emits DOM_DELTA_PIXEL with |deltaY| = floor(viewH^(2/3))
 *   (~93px on 900px, ~105px on 1080p, ~128px on 1440p).
 * - Chromium / WebView2 emits DOM_DELTA_PIXEL with |deltaY| = 100 or 120.
 * - Firefox / X11 may emit DOM_DELTA_LINE with |deltaY| = 1..3.
 * Each mouse-wheel detent yields a controlled ~10.5% zoom step (exp(0.10)),
 * while continuous small pixel deltas (precision touchpad pinch or smooth
 * Ctrl+scroll) remain smooth and proportional.
 */
function computeWheelZoomFactor(deltaY, deltaMode, deltaX = 0, stageH = 900) {
  if (typeof deltaY !== 'number' || !Number.isFinite(deltaY) || deltaY === 0) {
    return 1.0;
  }
  if (deltaMode === 1) { // DOM_DELTA_LINE
    const clamped = Math.max(-6, Math.min(6, deltaY));
    return Math.exp(-clamped * 0.036);
  }
  if (deltaMode === 2) { // DOM_DELTA_PAGE
    const clamped = Math.max(-2, Math.min(2, deltaY));
    return Math.exp(-clamped * 0.14);
  }
  // DOM_DELTA_PIXEL (deltaMode === 0)
  const absDy = Math.abs(deltaY);
  const dx = (typeof deltaX === 'number' && Number.isFinite(deltaX)) ? deltaX : 0;
  if (dx === 0 && absDy >= 35) {
    let notchPx;
    if (absDy % 120 === 0) {
      notchPx = 120;
    } else if (absDy % 100 === 0) {
      notchPx = 100;
    } else {
      notchPx = Math.max(40, Math.round(Math.pow(Math.max(256, stageH || 900), 2 / 3)));
    }
    const notches = Math.max(1, Math.min(4, Math.round(absDy / notchPx)));
    return Math.exp(-Math.sign(deltaY) * notches * 0.10);
  }
  const clamped = Math.max(-34, Math.min(34, deltaY));
  return Math.exp(-clamped * 0.009);
}

function computePageLayouts(pageInfos, layoutMode) {
  if (!pageInfos || !pageInfos.length) {
    return { layouts: [], maxDocWidth: 595.0, totalDocHeight: 842.0 };
  }
  if (layoutMode === 'facing') {
    const rows = [];
    let maxRowW = 0;
    for (let i = 0; i < pageInfos.length; i += 2) {
      const leftPi = pageInfos[i];
      const rightPi = (i + 1 < pageInfos.length) ? pageInfos[i + 1] : null;
      const lw = leftPi.width_pt || 595.0;
      const lh = leftPi.height_pt || 842.0;
      const rw = rightPi ? (rightPi.width_pt || 595.0) : 0;
      const rh = rightPi ? (rightPi.height_pt || 842.0) : 0;
      const rowW = rightPi ? (lw + SPREAD_GAP + rw) : lw;
      const rowH = Math.max(lh, rh);
      if (rowW > maxRowW) maxRowW = rowW;
      rows.push({ i, leftPi, rightPi, lw, lh, rw, rh, rowW, rowH });
    }
    if (maxRowW <= 0) maxRowW = 595.0;
    let curY = 0;
    const layouts = new Array(pageInfos.length);
    for (const r of rows) {
      const startX = (maxRowW - r.rowW) / 2;
      const leftY = curY + (r.rowH - r.lh) / 2;
      const rowBottom = curY + r.rowH;
      layouts[r.i] = {
        sheet: r.i,
        x: startX,
        y: leftY,
        width: r.lw,
        height: r.lh,
        w: r.lw,
        h: r.lh,
        _rowTop: curY,
        _rowBottom: rowBottom,
      };
      if (r.rightPi) {
        const rightY = curY + (r.rowH - r.rh) / 2;
        layouts[r.i + 1] = {
          sheet: r.i + 1,
          x: startX + r.lw + SPREAD_GAP,
          y: rightY,
          width: r.rw,
          height: r.rh,
          w: r.rw,
          h: r.rh,
          _rowTop: curY,
          _rowBottom: rowBottom,
        };
      }
      curY = rowBottom + PAGE_GAP;
    }
    return { layouts, maxDocWidth: maxRowW, totalDocHeight: Math.max(curY - PAGE_GAP, 100) };
  }

  let maxW = 0;
  for (const pi of pageInfos) {
    if (pi.width_pt > maxW) maxW = pi.width_pt;
  }
  if (maxW <= 0) maxW = 595.0;
  let curY = 0;
  const layouts = [];
  for (let i = 0; i < pageInfos.length; i++) {
    const pi = pageInfos[i];
    const w = pi.width_pt || 595.0;
    const h = pi.height_pt || 842.0;
    const x = (maxW - w) / 2;
    layouts.push({ sheet: i, x, y: curY, width: w, height: h, w, h, _rowTop: curY, _rowBottom: curY + h });
    curY += h + PAGE_GAP;
  }
  return { layouts, maxDocWidth: maxW, totalDocHeight: Math.max(curY - PAGE_GAP, 100) };
}

class ViewportManager {
  constructor(onChange) {
    this.panX = 0;
    this.panY = 0;
    this.zoom = 1.0;
    this.rightPanX = 0;
    this.rightPanY = 0;
    this.rightZoom = 1.0;
    this.splitMode = false;
    this.splitRatio = 0.5;
    this.activePane = 'left';
    this.onChange = onChange;
    this.isPanning = false;
    this.lastPanPt = [0, 0];
    this.stageRect = null;
    this.element = null;
    this.activeTouches = new Map();
    this.isPinching = false;
    this.gestureOccurred = false;
    this.pinchStartDist = null;
    this.pinchStartZoom = null;
    this.pinchStartMid = null;
    this.pinchStartPan = null;
    this.pinchPane = null;
    this.isTouchPanning = false;
    this.touchPanLast = null;
    this._nativePinch = null;
    this._nativePinchIgnored = false;
    this._safariGestureActive = false;

    // Document multi-page continuous / single / facing layout state
    this.pageLayouts = []; // array of { sheet, x, y, width, height }
    this._pageInfos = [];
    this.rightPageLayouts = null;
    this._rightPageInfos = null;
    this.rightMaxDocWidth = null;
    this.rightTotalDocHeight = null;
    this.layoutMode = (typeof window !== 'undefined' && window.state && ['continuous', 'single', 'facing'].includes(window.state.layoutMode))
      ? window.state.layoutMode
      : 'continuous';
    this.maxDocWidth = 595.0;
    this.totalDocHeight = 842.0;

    // Smooth wheel-glide animation state for discrete notched mouse wheels
    // (precision trackpads bypass this and apply 1:1 immediately).
    this._wheelGlideRaf = 0;
    this._wheelGlideLastMs = 0;
    this._wheelGlidePane = 'left';
    this._wheelTargetX = 0;
    this._wheelTargetY = 0;
    this._lastWheelEventMs = 0;
  }

  _cancelWheelGlide() {
    if (this._wheelGlideRaf) {
      cancelAnimationFrame(this._wheelGlideRaf);
      this._wheelGlideRaf = 0;
    }
  }

  _applyPanInternal(x, y, pane = 'left') {
    const clampedY = this.clampPanY(y, pane);
    const clampedX = this.clampPanX(x, pane);
    if (pane === 'right' && this.splitMode) {
      this.rightPanX = clampedX;
      this.rightPanY = clampedY;
    } else {
      this.panX = clampedX;
      this.panY = clampedY;
    }
    if (this.onChange) this.onChange();
  }

  _glideWheelBy(dx, dy, pane = 'left') {
    const isRight = pane === 'right' && this.splitMode;
    const curX = isRight ? this.rightPanX : this.panX;
    const curY = isRight ? this.rightPanY : this.panY;
    if (!this._wheelGlideRaf || this._wheelGlidePane !== pane) {
      this._wheelTargetX = curX;
      this._wheelTargetY = curY;
      this._wheelGlidePane = pane;
      this._wheelGlideLastMs = performance.now();
    }
    this._wheelTargetX = this.clampPanX(this._wheelTargetX - dx, pane);
    this._wheelTargetY = this.clampPanY(this._wheelTargetY - dy, pane);

    if (this._wheelGlideRaf) return;
    const step = (now) => {
      this._wheelGlideRaf = 0;
      const p = this._wheelGlidePane;
      const right = p === 'right' && this.splitMode;
      const cx = right ? this.rightPanX : this.panX;
      const cy = right ? this.rightPanY : this.panY;
      const dt = Math.max(1, Math.min(34, now - (this._wheelGlideLastMs || now)));
      this._wheelGlideLastMs = now;
      // Exponential ease-out (~90ms settle, crisp Chrome-like wheel glide).
      const alpha = 1 - Math.exp(-dt / 30);
      const remX = this._wheelTargetX - cx;
      const remY = this._wheelTargetY - cy;
      if (Math.abs(remX) < 0.35 && Math.abs(remY) < 0.35) {
        this._applyPanInternal(this._wheelTargetX, this._wheelTargetY, p);
        return;
      }
      this._applyPanInternal(cx + remX * alpha, cy + remY * alpha, p);
      this._wheelGlideRaf = requestAnimationFrame(step);
    };
    this._wheelGlideRaf = requestAnimationFrame(step);
  }

  layoutsForPane(pane = 'left') {
    if (pane === 'right' && this.splitMode && Array.isArray(this.rightPageLayouts)) {
      return this.rightPageLayouts;
    }
    return this.pageLayouts || [];
  }

  docDimsForPane(pane = 'left') {
    if (pane === 'right' && this.splitMode && Array.isArray(this.rightPageLayouts)) {
      return {
        maxDocWidth: this.rightMaxDocWidth || 595.0,
        totalDocHeight: this.rightTotalDocHeight || 842.0,
      };
    }
    return {
      maxDocWidth: this.maxDocWidth || 595.0,
      totalDocHeight: this.totalDocHeight || 842.0,
    };
  }

  setRightDocumentLayout(pageInfos) {
    this._rightPageInfos = Array.isArray(pageInfos) ? pageInfos : [];
    const { layouts, maxDocWidth, totalDocHeight } = computePageLayouts(this._rightPageInfos, this.layoutMode);
    this.rightPageLayouts = layouts;
    this.rightMaxDocWidth = maxDocWidth;
    this.rightTotalDocHeight = totalDocHeight;
  }

  clearRightDocumentLayout() {
    this.rightPageLayouts = null;
    this._rightPageInfos = null;
    this.rightMaxDocWidth = null;
    this.rightTotalDocHeight = null;
  }

  /**
   * Ensure `pane`'s cached pageLayouts correspond to `pageInfos` (O(1) ref check).
   * Prevents white page backgrounds and rendered tiles from ever disagreeing after
   * tab switches, split-pane unpinning, or exiting split view.
   */
  syncLayoutForPane(pane, pageInfos) {
    if (!Array.isArray(pageInfos)) return;
    if (pane === 'right' && this.splitMode && Array.isArray(this.rightPageLayouts)) {
      if (this._rightPageInfos !== pageInfos) {
        this.setRightDocumentLayout(pageInfos);
      }
      return;
    }
    if (this._pageInfos !== pageInfos) {
      this.updateDocumentLayout(pageInfos);
    }
  }

  setLayoutMode(mode, pageInfos = null) {
    const normalized = ['continuous', 'single', 'facing'].includes(mode) ? mode : 'continuous';
    const prevPane = this.activePane || 'left';
    const activeIdx = this.pageLayouts && this.pageLayouts.length ? this.getActivePageInView(prevPane) : 0;
    this.layoutMode = normalized;
    if (typeof window !== 'undefined' && window.state) {
      window.state.layoutMode = normalized;
    }
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('inkwell.layoutMode', normalized);
      }
    } catch (_) {}
    if (pageInfos) {
      this._pageInfos = pageInfos;
    }
    if (this._pageInfos && this._pageInfos.length) {
      this.updateDocumentLayout(this._pageInfos);
      if (this._rightPageInfos && this._rightPageInfos.length) {
        this.setRightDocumentLayout(this._rightPageInfos);
      }
      const row = this.getRowBoundsForSheet(activeIdx);
      if (row) {
        this.centerDocument(row.width, row.height, 'left', false);
        this.scrollToPage(activeIdx, 'left');
        if (this.splitMode) {
          this.scrollToPage(this.clampedSheetForPane('right'), 'right');
        }
      }
    }
    if (this.onChange) this.onChange();
    return normalized;
  }

  clampedSheetForPane(pane = 'left') {
    const layouts = this.layoutsForPane(pane);
    const n = layouts ? layouts.length : 0;
    if (!n) return 0;
    const st = (typeof window !== 'undefined' && window.state) ? window.state : null;
    const raw = (pane === 'right' && this.splitMode)
      ? (st ? st.rightSheet : 0)
      : (st ? st.leftSheet : 0);
    return Math.max(0, Math.min(n - 1, Number(raw) || 0));
  }

  getRowBoundsForSheet(sheetIndex, pane = 'left') {
    const pl = this.getPageLayout(sheetIndex, pane);
    const layouts = this.layoutsForPane(pane);
    if (!pl || !layouts || !layouts.length) return pl;
    if (this.layoutMode !== 'facing') return pl;
    const rowItems = layouts.filter(item => Math.abs(item.y - pl.y) < 0.5);
    if (rowItems.length <= 1) return pl;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const item of rowItems) {
      x0 = Math.min(x0, item.x);
      y0 = Math.min(y0, item.y);
      x1 = Math.max(x1, item.x + item.width);
      y1 = Math.max(y1, item.y + item.height);
    }
    return { sheet: pl.sheet, x: x0, y: y0, width: x1 - x0, height: y1 - y0, sheets: rowItems.map(r => r.sheet) };
  }

  updateStageRect() {
    if (this.element) {
      this.stageRect = this.element.getBoundingClientRect();
    }
  }

  /**
   * Preserve the world point at the centre of each pane across a window or
   * sidebar resize. Without this, shrinking the window leaves the current page
   * far off-screen because pan was expressed in the old pixel geometry.
   */
  handleResize() {
    const oldStage = this.stageRect;
    if (!oldStage || !this.element) {
      this.updateStageRect();
      return;
    }
    const panes = this.splitMode ? ['left', 'right'] : ['left'];
    const worlds = [];
    for (const pane of panes) {
      const b = this.getPaneBounds(pane);
      const cx = b.x + b.width / 2;
      const cy = b.y + b.height / 2;
      worlds.push(this.screenToWorld(cx, cy, pane));
    }
    this.updateStageRect();
    panes.forEach((pane, i) => {
      const b = this.getPaneBounds(pane);
      const z = pane === 'right' && this.splitMode ? this.rightZoom : this.zoom;
      const targetX = b.x + b.width / 2 - worlds[i][0] * z;
      const targetY = b.y + b.height / 2 - worlds[i][1] * z;
      this.setPan(targetX, targetY, pane);
    });
  }

  getPaneBounds(pane = 'left') {
    if (!this.stageRect) this.updateStageRect();
    const totalW = this.stageRect ? this.stageRect.width : 800;
    const totalH = this.stageRect ? this.stageRect.height : 600;
    if (!this.splitMode) return { x: 0, y: 0, width: totalW, height: totalH };
    const splitX = Math.round(totalW * this.splitRatio);
    return pane === 'right'
      ? { x: splitX, y: 0, width: Math.max(100, totalW - splitX), height: totalH }
      : { x: 0, y: 0, width: Math.max(100, splitX), height: totalH };
  }

  /** Capture each pane's horizontal world center before resizing the split divider. */
  captureSplitWorldCenters() {
    if (!this.stageRect) this.updateStageRect();
    const centers = { left: 0, right: 0 };
    for (const pane of ['left', 'right']) {
      const b = this.getPaneBounds(pane);
      const cx = b.x + b.width / 2;
      const cy = b.y + b.height / 2;
      centers[pane] = this.screenToWorld(cx, cy, pane)[0];
    }
    return centers;
  }

  /**
   * Update splitRatio (clamped to [0.2, 0.8]) and keep both panes' horizontal
   * world centers anchored inside their resized bounds so dragging the divider
   * never opens dead voids or pushes pages off-center.
   */
  setSplitRatio(ratio, anchors = null) {
    if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return this.splitRatio;
    const clamped = Math.max(0.2, Math.min(0.8, ratio));
    if (!this.stageRect) this.updateStageRect();
    const centers = anchors || (this.splitMode ? this.captureSplitWorldCenters() : null);
    this.splitRatio = clamped;
    if (this.splitMode && centers) {
      this._cancelWheelGlide();
      for (const pane of ['left', 'right']) {
        const anchorWx = centers[pane];
        if (typeof anchorWx !== 'number' || !Number.isFinite(anchorWx)) continue;
        const b = this.getPaneBounds(pane);
        const isRight = pane === 'right';
        const z = isRight ? this.rightZoom : this.zoom;
        const targetPanX = b.x + b.width / 2 - anchorWx * z;
        const clampedX = this.clampPanX(targetPanX, pane);
        if (isRight) this.rightPanX = clampedX;
        else this.panX = clampedX;
      }
    }
    return clamped;
  }

  paneAtScreenX(relX) {
    if (!this.splitMode) return 'left';
    const totalW = this.stageRect ? this.stageRect.width : 800;
    return relX > totalW * this.splitRatio ? 'right' : 'left';
  }

  updateDocumentLayout(pageInfos) {
    this._pageInfos = Array.isArray(pageInfos) ? pageInfos : [];
    const { layouts, maxDocWidth, totalDocHeight } = computePageLayouts(this._pageInfos, this.layoutMode);
    this.pageLayouts = layouts;
    this.maxDocWidth = maxDocWidth;
    this.totalDocHeight = totalDocHeight;
  }

  getPageLayout(sheetIndex, pane = this.activePane || 'left') {
    const layouts = this.layoutsForPane(pane);
    if (layouts && layouts[sheetIndex]) {
      return layouts[sheetIndex];
    }
    return { sheet: sheetIndex, x: 0, y: 0, width: 595.0, height: 842.0 };
  }

  pageToWorld(sheetIndex, px, py, pane = this.activePane || 'left') {
    const layout = this.getPageLayout(sheetIndex, pane);
    return [px + layout.x, py + layout.y];
  }

  /** First index in `layouts` whose `_rowBottom + extra >= targetY` via binary search. */
  _lowerBoundRowBottom(layouts, targetY, extra = 0) {
    let lo = 0;
    let hi = layouts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const pl = layouts[mid];
      const rb = pl._rowBottom !== undefined ? pl._rowBottom : (pl.y + pl.height);
      if (rb + extra < targetY) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  worldToPage(wx, wy, pane = this.activePane || 'left') {
    const layouts = this.layoutsForPane(pane);
    const n = layouts ? layouts.length : 0;
    if (!n) {
      return { sheet: 0, px: wx, py: wy };
    }
    if (wy < layouts[0].y) {
      const pl = layouts[0];
      return { sheet: 0, px: wx - pl.x, py: wy - pl.y };
    }
    const start = this._lowerBoundRowBottom(layouts, wy, PAGE_GAP);
    let chosen = null;
    let bestDist = Infinity;
    for (let i = start; i < n; i++) {
      const pl = layouts[i];
      const rowTop = pl._rowTop !== undefined ? pl._rowTop : pl.y;
      if (rowTop > wy) break;
      if (wy >= pl.y && wy <= pl.y + pl.height + PAGE_GAP) {
        if (wx >= pl.x && wx <= pl.x + pl.width) {
          chosen = pl;
          break;
        }
        const hDist = wx < pl.x ? (pl.x - wx) : (wx - (pl.x + pl.width));
        if (!chosen || hDist < bestDist) {
          bestDist = hDist;
          chosen = pl;
        }
      }
    }
    if (chosen) {
      return {
        sheet: chosen.sheet,
        px: wx - chosen.x,
        py: Math.max(0, Math.min(chosen.height, wy - chosen.y)),
      };
    }
    // If below last page (or in a facing-row margin above a shorter sibling)
    if (start < n) {
      const pl = layouts[start];
      return { sheet: pl.sheet, px: wx - pl.x, py: Math.max(0, Math.min(pl.height, wy - pl.y)) };
    }
    const last = layouts[n - 1];
    return { sheet: last.sheet, px: wx - last.x, py: wy - last.y };
  }

  getVisiblePages(pane = 'left', margin = 300) {
    const layouts = this.layoutsForPane(pane);
    const n = layouts ? layouts.length : 0;
    if (!n) return [];
    if (this.layoutMode === 'single') {
      const idx = this.clampedSheetForPane(pane);
      return layouts[idx] ? [layouts[idx]] : [];
    }
    if (!this.stageRect) this.updateStageRect();
    const bounds = this.getPaneBounds(pane);

    const isRight = pane === 'right' && this.splitMode;
    const z = isRight ? this.rightZoom : this.zoom;
    const py = isRight ? this.rightPanY : this.panY;
    const topWy = (bounds.y - margin - py) / z;
    const bottomWy = (bounds.y + bounds.height + margin - py) / z;
    const minWy = topWy < bottomWy ? topWy : bottomWy;
    const maxWy = topWy < bottomWy ? bottomWy : topWy;

    const start = this._lowerBoundRowBottom(layouts, minWy, 0);
    const visible = [];
    for (let i = start; i < n; i++) {
      const pl = layouts[i];
      const rowTop = pl._rowTop !== undefined ? pl._rowTop : pl.y;
      if (rowTop > maxWy) break;
      if (pl.y + pl.height >= minWy && pl.y <= maxWy) {
        visible.push(pl);
      }
    }
    return visible;
  }

  getActivePageInView(pane = 'left') {
    const layouts = this.layoutsForPane(pane);
    const n = layouts ? layouts.length : 0;
    if (!n) return 0;
    if (this.layoutMode === 'single') {
      return this.clampedSheetForPane(pane);
    }
    if (!this.stageRect) this.updateStageRect();
    const bounds = this.getPaneBounds(pane);
    const isRight = pane === 'right' && this.splitMode;
    const z = isRight ? this.rightZoom : this.zoom;
    const px = isRight ? this.rightPanX : this.panX;
    const py = isRight ? this.rightPanY : this.panY;
    const centerWx = (bounds.x + bounds.width * 0.5 - px) / z;
    const centerWy = (bounds.y + bounds.height * 0.35 - py) / z;

    if (centerWy < layouts[0].y) return 0;
    const start = this._lowerBoundRowBottom(layouts, centerWy, PAGE_GAP);
    let firstMatch = -1;
    for (let i = start; i < n; i++) {
      const pl = layouts[i];
      const rowTop = pl._rowTop !== undefined ? pl._rowTop : pl.y;
      if (rowTop > centerWy) break;
      if (centerWy >= pl.y && centerWy <= pl.y + pl.height + PAGE_GAP) {
        if (firstMatch < 0) firstMatch = pl.sheet;
        if (centerWx >= pl.x && centerWx <= pl.x + pl.width) {
          return pl.sheet;
        }
      }
    }
    if (firstMatch >= 0) return firstMatch;
    if (start < n) return layouts[start].sheet;
    return layouts[n - 1].sheet;
  }

  toggleSplitMode() {
    this.splitMode = !this.splitMode;
    if (this.splitMode) {
      if (!this.stageRect) this.updateStageRect();
      const bounds = this.getPaneBounds('right');
      this.rightZoom = this.zoom;
      this.rightPanX = this.panX + bounds.x;
      this.rightPanY = this.panY;
    }
    if (typeof window !== 'undefined' && window.state) {
      window.state.splitMode = this.splitMode;
    }
    // toggleSplitMode is a discrete UI action — fire onChange immediately (not RAF-coalesced)
    if (this.onChange) this.onChange();
    return this.splitMode;
  }

  clampPanY(y, pane = 'left') {
    const layouts = this.layoutsForPane(pane);
    const { totalDocHeight } = this.docDimsForPane(pane);
    if (!totalDocHeight || !layouts || !layouts.length) return y;
    if (!this.stageRect) this.updateStageRect();
    const bounds = this.getPaneBounds(pane);
    const stageH = bounds.height;
    const isRight = pane === 'right' && this.splitMode;
    const z = isRight ? this.rightZoom : this.zoom;
    const minMargin = Math.min(40, stageH * 0.1);

    if (this.layoutMode === 'single') {
      const pl = this.getPageLayout(this.clampedSheetForPane(pane), pane);
      if (pl) {
        const scaledH = pl.height * z;
        const topOffset = pl.y * z;
        const minPanY = minMargin - (topOffset + scaledH);
        const maxPanY = stageH - minMargin - topOffset;
        return Math.max(minPanY, Math.min(maxPanY, y));
      }
    }

    const totalH = totalDocHeight * z;

    // Allow vertical scrolling/panning smoothly while keeping at least minMargin visible
    const minPanY = minMargin - totalH;
    const maxPanY = stageH - minMargin;

    return Math.max(minPanY, Math.min(maxPanY, y));
  }

  clampPanX(x, pane = 'left') {
    const { maxDocWidth } = this.docDimsForPane(pane);
    if (!maxDocWidth || !this.stageRect) return x;
    const isRight = pane === 'right' && this.splitMode;
    const z = isRight ? this.rightZoom : this.zoom;
    const bounds = this.getPaneBounds(pane);
    const stageW = bounds.width;
    const docW = maxDocWidth * z;
    const offsetLeft = bounds.x;
    const minMargin = Math.min(60, stageW * 0.1);

    // Keep at least minMargin of the document visible on stage,
    // allowing the user full freedom to pan smoothly to the right and left.
    const minPanX = offsetLeft + minMargin - docW;
    const maxPanX = offsetLeft + stageW - minMargin;

    return Math.max(minPanX, Math.min(maxPanX, x));
  }

  setPan(x, y, pane = 'left') {
    this._cancelWheelGlide();
    this._applyPanInternal(x, y, pane);
  }

  setZoom(z, centerPx = null, pane = 'left') {
    this._cancelWheelGlide();
    if (typeof z !== 'number' || !Number.isFinite(z) || z <= 0) return;
    const isRight = pane === 'right' && this.splitMode;
    const curZoom = isRight ? this.rightZoom : this.zoom;
    const curPanX = isRight ? this.rightPanX : this.panX;
    const curPanY = isRight ? this.rightPanY : this.panY;

    const newZoom = Math.max(0.1, Math.min(16.0, z));
    if (centerPx && curZoom !== newZoom) {
      const scale = newZoom / curZoom;
      const newPanX = centerPx[0] - (centerPx[0] - curPanX) * scale;
      const newPanY = centerPx[1] - (centerPx[1] - curPanY) * scale;
      if (isRight) {
        this.rightZoom = newZoom;
        this.rightPanX = this.clampPanX(newPanX, 'right');
        this.rightPanY = this.clampPanY(newPanY, 'right');
      } else {
        this.zoom = newZoom;
        this.panX = this.clampPanX(newPanX, 'left');
        this.panY = this.clampPanY(newPanY, 'left');
      }
    } else {
      if (isRight) {
        this.rightZoom = newZoom;
        this.rightPanX = this.clampPanX(this.rightPanX, 'right');
        this.rightPanY = this.clampPanY(this.rightPanY, 'right');
      } else {
        this.zoom = newZoom;
        this.panX = this.clampPanX(this.panX, 'left');
        this.panY = this.clampPanY(this.panY, 'left');
      }
    }
    if (this.onChange) this.onChange();
    if (typeof window !== 'undefined' && typeof window.emitZoomChanged === 'function') {
      window.emitZoomChanged(this);
    }
  }

  _isStageWheelTarget(tgt) {
    if (!tgt) return true;
    const isStageCanvas = !!(tgt.id === 'wet' || tgt.id === 'dry' || tgt.id === 'tiles' || tgt === this.stageElement);
    if (isStageCanvas) return true;
    if (tgt.closest && tgt.closest(NON_STAGE_UI_SELECTOR)) {
      return false;
    }
    if (
      this.stageElement &&
      tgt !== window &&
      tgt !== document &&
      tgt !== document.documentElement &&
      tgt !== document.body &&
      !this.stageElement.contains(tgt)
    ) {
      return false;
    }
    return true;
  }

  /**
   * Apply a native OS touchpad pinch event emitted from Rust (e.g. Linux GTK3
   * GDK_TOUCHPAD_PINCH bridged over `inkwell://pinch`) or Safari/WKWebView
   * `gesturestart`/`gesturechange`/`gestureend`.
   * @param {{ phase?: string, scale?: number, x?: number, y?: number, dx?: number, dy?: number, fingers?: number, target?: EventTarget | null }} payload
   * @returns {boolean}
   */
  handleNativePinch(payload) {
    if (!payload || typeof payload !== 'object') return false;
    const phase = payload.phase;
    const x = typeof payload.x === 'number' && Number.isFinite(payload.x) ? payload.x : 0;
    const y = typeof payload.y === 'number' && Number.isFinite(payload.y) ? payload.y : 0;
    const scale = typeof payload.scale === 'number' && Number.isFinite(payload.scale) ? payload.scale : 1.0;

    if (phase === 'end') {
      const hadPinch = !!this._nativePinch;
      this._nativePinch = null;
      this._nativePinchIgnored = false;
      return hadPinch;
    }

    if (phase === 'cancel') {
      const np = this._nativePinch;
      this._nativePinch = null;
      this._nativePinchIgnored = false;
      if (np) {
        if (np.pane === 'right' && this.splitMode) {
          this.rightZoom = np.startZoom;
          this.rightPanX = this.clampPanX(np.startPanX, 'right');
          this.rightPanY = this.clampPanY(np.startPanY, 'right');
        } else {
          this.zoom = np.startZoom;
          this.panX = this.clampPanX(np.startPanX, 'left');
          this.panY = this.clampPanY(np.startPanY, 'left');
        }
        if (this.onChange) this.onChange();
        if (typeof window !== 'undefined' && typeof window.emitZoomChanged === 'function') {
          window.emitZoomChanged(this);
        }
        return true;
      }
      return false;
    }

    const beginGesture = (initialScale = 1.0) => {
      if (typeof document !== 'undefined' && document.querySelector('.modal-overlay:not(.hidden)')) {
        this._nativePinch = null;
        this._nativePinchIgnored = true;
        return false;
      }
      if ('target' in payload && payload.target) {
        if (!this._isStageWheelTarget(payload.target)) {
          this._nativePinch = null;
          this._nativePinchIgnored = true;
          return false;
        }
      } else if (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function') {
        const tgt = document.elementFromPoint(x, y);
        if (tgt && !this._isStageWheelTarget(tgt)) {
          this._nativePinch = null;
          this._nativePinchIgnored = true;
          return false;
        }
      }
      this.updateStageRect();
      const stageRect = this.stageRect || {
        left: 0,
        top: 0,
        width: typeof window !== 'undefined' ? window.innerWidth : 800,
        height: typeof window !== 'undefined' ? window.innerHeight : 600,
      };
      const relX = x - stageRect.left;
      const relY = y - stageRect.top;
      const pane = this.paneAtScreenX(relX);
      const isRight = pane === 'right' && this.splitMode;
      const curZoom = isRight ? this.rightZoom : this.zoom;
      const curPanX = isRight ? this.rightPanX : this.panX;
      const curPanY = isRight ? this.rightPanY : this.panY;
      const baseScale = initialScale > 0 ? initialScale : 1.0;
      const startZoom = curZoom / baseScale;

      this._cancelWheelGlide();
      this._nativePinchIgnored = false;
      this._nativePinch = {
        pane,
        startZoom,
        startPanX: curPanX,
        startPanY: curPanY,
        anchorRelX: relX,
        anchorRelY: relY,
        worldX: (relX - curPanX) / (curZoom || 1),
        worldY: (relY - curPanY) / (curZoom || 1),
      };
      return true;
    };

    if (phase === 'begin') {
      return beginGesture(1.0);
    }

    if (phase === 'update') {
      if (scale <= 0) return false;
      if (!this._nativePinch) {
        if (this._nativePinchIgnored) return false;
        if (!beginGesture(scale)) return false;
      }
      const np = this._nativePinch;
      if (!np) return false;
      const newZoom = Math.max(0.15, Math.min(10.0, np.startZoom * scale));
      const targetPanX = np.anchorRelX - np.worldX * newZoom;
      const targetPanY = np.anchorRelY - np.worldY * newZoom;
      if (np.pane === 'right' && this.splitMode) {
        this.rightZoom = newZoom;
        this.rightPanX = this.clampPanX(targetPanX, 'right');
        this.rightPanY = this.clampPanY(targetPanY, 'right');
      } else {
        this.zoom = newZoom;
        this.panX = this.clampPanX(targetPanX, 'left');
        this.panY = this.clampPanY(targetPanY, 'left');
      }
      if (this.onChange) this.onChange();
      if (typeof window !== 'undefined' && typeof window.emitZoomChanged === 'function') {
        window.emitZoomChanged(this);
      }
      return true;
    }

    return false;
  }

  zoomIn(centerPx = null, pane = 'left') {
    const cur = (pane === 'right' && this.splitMode) ? this.rightZoom : this.zoom;
    this.setZoom(Math.min(10.0, cur * 1.25), centerPx, pane);
  }

  zoomOut(centerPx = null, pane = 'left') {
    const cur = (pane === 'right' && this.splitMode) ? this.rightZoom : this.zoom;
    this.setZoom(Math.max(0.15, cur / 1.25), centerPx, pane);
  }

  get stageW() { return this.stageRect ? this.stageRect.width : 800; }
  get stageH() { return this.stageRect ? this.stageRect.height : 600; }

  centerDocument(pageWidthPt, pageHeightPt, pane = 'left', preserveY = false) {
    const layouts = this.layoutsForPane(pane);
    const { maxDocWidth } = this.docDimsForPane(pane);
    const docW = maxDocWidth || pageWidthPt || 595.0;
    if (!this.stageRect) this.updateStageRect();
    const isRight = pane === 'right' && this.splitMode;
    const z = isRight ? this.rightZoom : this.zoom;
    const bounds = this.getPaneBounds(pane);
    const stageW = bounds.width;

    const offsetLeft = bounds.x;
    const targetPanX = Math.round(offsetLeft + (stageW - docW * z) / 2);
    if (preserveY) {
      const curPanY = isRight ? this.rightPanY : this.panY;
      this.setPan(targetPanX, curPanY, pane);
      return;
    }
    const docH = (pageHeightPt || (layouts && layouts[0] ? layouts[0].height : 842.0)) * z;
    const stageH = bounds.height;
    const targetPanY = docH < stageH ? Math.max(30, Math.round((stageH - docH) / 2)) : 30;
    this.setPan(targetPanX, targetPanY, pane);
  }

  fitPage(pageWidthPt, pageHeightPt, pane = 'left') {
    const layouts = this.layoutsForPane(pane);
    const { maxDocWidth } = this.docDimsForPane(pane);
    const activeIdx = layouts && layouts.length ? this.getActivePageInView(pane) : 0;
    const baseLayout = (layouts && layouts[activeIdx]) ? layouts[activeIdx] : null;
    const useSpread = this.layoutMode === 'facing' && !this.splitMode;
    const layout = useSpread ? this.getRowBoundsForSheet(activeIdx, pane) : baseLayout;
    const docW = (useSpread && layout) ? layout.width : (pageWidthPt || (layout ? layout.width : maxDocWidth) || 595.0);
    const docH = (useSpread && layout) ? layout.height : (pageHeightPt || (layout ? layout.height : 842.0));
    if (!this.stageRect) this.updateStageRect();
    const bounds = this.getPaneBounds(pane);
    const stageW = bounds.width;
    const stageH = bounds.height;

    const margin = 48;
    const availW = Math.max(100, stageW - margin);
    const availH = Math.max(100, stageH - margin);

    const fitZoom = Math.max(0.2, Math.min(4.0, Math.min(availW / docW, availH / docH)));
    this.setZoom(fitZoom, null, pane);
    const layoutW = layout ? layout.width : docW;
    const layoutH = layout ? layout.height : docH;
    const layoutX = layout ? layout.x : 0;
    const layoutY = layout ? layout.y : 0;
    const targetPanX = Math.round(bounds.x + stageW / 2 - (layoutX + layoutW / 2) * fitZoom);
    const scaledH = layoutH * fitZoom;
    const padY = scaledH < stageH ? Math.max(24, Math.round((stageH - scaledH) / 2)) : 24;
    const targetPanY = Math.round(padY - layoutY * fitZoom);
    this.setPan(targetPanX, targetPanY, pane);
  }

  fitWidth(pageWidthPt, pane = 'left') {
    const layouts = this.layoutsForPane(pane);
    const { maxDocWidth } = this.docDimsForPane(pane);
    const activeIdx = layouts && layouts.length ? this.getActivePageInView(pane) : 0;
    const baseLayout = (layouts && layouts[activeIdx]) ? layouts[activeIdx] : null;
    const useSpread = this.layoutMode === 'facing' && !this.splitMode;
    const layout = useSpread ? this.getRowBoundsForSheet(activeIdx, pane) : baseLayout;
    const docW = (useSpread && layout) ? layout.width : (pageWidthPt || (layout ? layout.width : maxDocWidth) || 595.0);
    if (!this.stageRect) this.updateStageRect();
    const isRight = pane === 'right' && this.splitMode;
    const bounds = this.getPaneBounds(pane);
    const stageW = bounds.width;
    const margin = 48;
    const availW = Math.max(100, stageW - margin);
    const fitZoom = Math.max(0.2, Math.min(6.0, availW / docW));
    const anchorY = bounds.y + bounds.height / 2;
    const curZoom = isRight ? this.rightZoom : this.zoom;
    const curPanY = isRight ? this.rightPanY : this.panY;
    const worldCenterY = (anchorY - curPanY) / (curZoom || 1);
    this.setZoom(fitZoom, [bounds.x + stageW / 2, anchorY], pane);
    const layoutW = layout ? layout.width : docW;
    const layoutX = layout ? layout.x : 0;
    const targetPanX = Math.round(bounds.x + stageW / 2 - (layoutX + layoutW / 2) * fitZoom);
    const targetPanY = Math.round(anchorY - worldCenterY * fitZoom);
    this.setPan(targetPanX, targetPanY, pane);
  }

  scrollToPage(sheetIndex, pane = 'left') {
    const layout = this.getPageLayout(sheetIndex, pane);
    if (!layout) return;
    const isRight = pane === 'right' && this.splitMode;
    const z = isRight ? this.rightZoom : this.zoom;
    const curPanX = isRight ? this.rightPanX : this.panX;
    let targetPanX = curPanX;
    if (this.layoutMode === 'facing' && !this.splitMode) {
      if (!this.stageRect) this.updateStageRect();
      const bounds = this.getPaneBounds(pane);
      const row = this.getRowBoundsForSheet(sheetIndex, pane);
      if (row && row.width * z <= bounds.width) {
        targetPanX = Math.round(bounds.x + bounds.width / 2 - (row.x + row.width / 2) * z);
      }
    }

    const targetPanY = Math.round(-layout.y * z + 30);
    this.setPan(targetPanX, targetPanY, pane);
  }

  screenToWorld(sx, sy, pane = 'left') {
    const isRight = pane === 'right' && this.splitMode;
    const z = isRight ? this.rightZoom : this.zoom;
    const px = isRight ? this.rightPanX : this.panX;
    const py = isRight ? this.rightPanY : this.panY;
    return [
      (sx - px) / z,
      (sy - py) / z
    ];
  }

  worldToScreen(wx, wy, pane = 'left') {
    const isRight = pane === 'right' && this.splitMode;
    const z = isRight ? this.rightZoom : this.zoom;
    const px = isRight ? this.rightPanX : this.panX;
    const py = isRight ? this.rightPanY : this.panY;
    return [
      wx * z + px,
      wy * z + py
    ];
  }

  attachListeners(element) {
    this.element = element;
    this.stageElement = element;
    this.updateStageRect();
    window.addEventListener('resize', () => this.handleResize());
    window.addEventListener('scroll', () => this.updateStageRect(), { passive: true });
    if (typeof ResizeObserver !== 'undefined' && element) {
      new ResizeObserver(() => {
        if (this.stageRect && (Math.abs(element.getBoundingClientRect().width - this.stageRect.width) > 0.5 ||
            Math.abs(element.getBoundingClientRect().height - this.stageRect.height) > 0.5)) {
          this.handleResize();
        }
      }).observe(element);
    }

    const onWheel = e => {
      const isZoomWheel = !!(e.ctrlKey || e.metaKey);
      if (typeof document !== 'undefined' && document.querySelector('.modal-overlay:not(.hidden)')) {
        if (isZoomWheel) e.preventDefault();
        return;
      }
      if (!this._isStageWheelTarget(e.target)) {
        // Still suppress default browser/WebView2 chrome zoom on Ctrl/Cmd+wheel
        // or touchpad pinch over sidebars/toolbars.
        if (isZoomWheel) e.preventDefault();
        return;
      }

      if (!this.stageRect) this.updateStageRect();
      const stageRect = this.stageRect || { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      const relX = e.clientX - stageRect.left;
      const relY = e.clientY - stageRect.top;
      const pane = this.paneAtScreenX(relX);

      // Ctrl/Cmd+wheel zooms the viewport. Precision touchpad pinch gestures on
      // Windows WebView2/Chromium arrive here as Ctrl+wheel with small deltaY;
      // on Linux WebKitGTK they arrive natively via `inkwell://pinch`; on macOS
      // WKWebView they arrive via Safari `gesture*` events.
      if (isZoomWheel) {
        e.preventDefault();
        // Modern macOS Safari/WKWebView dispatches synthetic wheel(ctrlKey)
        // alongside gesturestart/gesturechange; avoid double-zooming.
        if (this._safariGestureActive) return;
        const zoomFactor = computeWheelZoomFactor(e.deltaY, e.deltaMode, e.deltaX, stageRect.height);
        const curZoom = pane === 'right' ? this.rightZoom : this.zoom;
        const newZoom = Math.max(0.15, Math.min(10.0, curZoom * zoomFactor));
        this.setZoom(newZoom, [relX, relY], pane);
        return;
      } else {
        e.preventDefault();
        const now = performance.now();
        const dt = now - (this._lastWheelEventMs || 0);
        this._lastWheelEventMs = now;

        let dx = e.deltaX;
        let dy = e.deltaY;
        if (e.shiftKey && !dx && dy) {
          dx = dy;
          dy = 0;
        }
        const rawMode = e.deltaMode;
        const absDy = Math.abs(dy);
        const isNotchedMouseWheel = !!(e.isTrusted && (
          rawMode === 1 ||
          rawMode === 2 ||
          (rawMode === 0 && dx === 0 && (absDy === 100 || absDy === 120 || absDy === 240) && (dt > 24 || this._wheelGlideRaf))
        ));
        if (rawMode === 1) { // DOM_DELTA_LINE on standard mouse wheel (e.g. 3 lines -> 120px)
          dx *= 40;
          dy *= 40;
        } else if (rawMode === 2) { // DOM_DELTA_PAGE
          dx *= 600;
          dy *= 600;
        }
        if (isNotchedMouseWheel) {
          this._glideWheelBy(dx, dy, pane);
        } else {
          const curPanX = pane === 'right' ? this.rightPanX : this.panX;
          const curPanY = pane === 'right' ? this.rightPanY : this.panY;
          this.setPan(curPanX - dx, curPanY - dy, pane);
        }
      }
    };

    window.addEventListener('wheel', onWheel, { passive: false });

    // Safari / macOS WKWebView native trackpad pinch-to-zoom support.
    // Routes through the same drift-free handleNativePinch path as Linux GTK3
    // and suppresses duplicate synthetic Ctrl+wheel events during the gesture.
    const onGestureStart = e => {
      e.preventDefault();
      this._safariGestureActive = true;
      this.handleNativePinch({
        phase: 'begin',
        scale: 1.0,
        x: typeof e.clientX === 'number' ? e.clientX : 0,
        y: typeof e.clientY === 'number' ? e.clientY : 0,
        fingers: 2,
        target: e.target || null,
      });
    };
    const onGestureChange = e => {
      e.preventDefault();
      this._safariGestureActive = true;
      this.handleNativePinch({
        phase: 'update',
        scale: typeof e.scale === 'number' && e.scale > 0 ? e.scale : 1.0,
        x: typeof e.clientX === 'number' ? e.clientX : 0,
        y: typeof e.clientY === 'number' ? e.clientY : 0,
        fingers: 2,
        target: e.target || null,
      });
    };
    const onGestureEnd = e => {
      e.preventDefault();
      this._safariGestureActive = false;
      this.handleNativePinch({ phase: 'end', scale: 1.0, x: 0, y: 0, fingers: 2 });
    };

    window.addEventListener('gesturestart', onGestureStart, { passive: false });
    window.addEventListener('gesturechange', onGestureChange, { passive: false });
    window.addEventListener('gestureend', onGestureEnd, { passive: false });

    // VisualViewport precision pinch-to-zoom bridge
    if (typeof window !== 'undefined' && window.visualViewport) {
      let lastVvScale = window.visualViewport.scale || 1.0;
      window.visualViewport.addEventListener('resize', () => {
        const curScale = window.visualViewport.scale || 1.0;
        if (Math.abs(curScale - lastVvScale) > 0.01) {
          const factor = curScale / lastVvScale;
          lastVvScale = curScale;
          const stageRect = this.stageRect || { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
          const relX = (window.visualViewport.offsetLeft || 0) + (window.visualViewport.width || stageRect.width) / 2;
          const relY = (window.visualViewport.offsetTop || 0) + (window.visualViewport.height || stageRect.height) / 2;
          const pane = this.paneAtScreenX(relX);
          const curZoom = pane === 'right' ? this.rightZoom : this.zoom;
          const newZoom = Math.max(0.15, Math.min(10.0, curZoom * factor));
          this.setZoom(newZoom, [relX, relY], pane);
        }
      });
    }

    // ---- Multi-touch gesture handling via Pointer Events ----
    const onPointerDownGlobal = e => {
      if (!this.stageRect) this.updateStageRect();
      const stageRect = this.stageRect || { left: 0, top: 0, width: 1000 };
      const relX = e.clientX - stageRect.left;
      const pane = this.paneAtScreenX(relX);
      const inStage = !element || !e.target || (e.target.nodeType === 1 && element.contains(e.target));
      const onUiOverlay = e.target && e.target.closest && e.target.closest(
        '#propPopover, #floatingDock, #zoomControl, #zoomMenuPopover, #splitPaneDocMenu, #textSelectionPopover, ' +
        '#lassoSelectionPopover, #lassoColorPopover, #inlineTextEditor, #canvasContextMenu, #docScrollbar, ' +
        '.modal-overlay, .welcome-dropzone, .left-drawer, .icon-rail'
      );
      if (inStage && !onUiOverlay) {
        this.activePane = pane;
        if (typeof window !== 'undefined' && window.state) {
          window.state.activePane = pane;
          window.state.drawingPane = pane;
        }
      }

      if (e.pointerType === 'pen') {
        this.isStylusActive = true;
      }
      if (e.pointerType === 'touch') {
        this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.activeTouches.size >= 2) {
          this.isPinching = true;
          this.gestureOccurred = true;
          e.preventDefault();
          e.stopImmediatePropagation();
          if (typeof window !== 'undefined' && typeof window.cancelPendingTouchStroke === 'function') {
            window.cancelPendingTouchStroke();
          }
          const pts = Array.from(this.activeTouches.values());
          const dx = pts[1].x - pts[0].x;
          const dy = pts[1].y - pts[0].y;
          this.pinchStartDist = Math.hypot(dx, dy) || 1;
          this.pinchStartMid = [(pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2];
          const startRelX = this.pinchStartMid[0] - stageRect.left;
          this.pinchPane = this.paneAtScreenX(startRelX);
          const p = this.pinchPane;
          this.pinchStartZoom = p === 'right' ? this.rightZoom : this.zoom;
          this.pinchStartPan = p === 'right' ? [this.rightPanX, this.rightPanY] : [this.panX, this.panY];
        } else if (typeof window !== 'undefined' && window.state && (window.state.touchDrawing === false || window.state.activeTool === 'pan')) {
          this.isTouchPanning = true;
          this.touchPanLast = [e.clientX, e.clientY];
        }
      }
      if (e.button === 1) { // middle button only
        e.preventDefault();
        this.isPanning = true;
        this.lastPanPt = [e.clientX, e.clientY];
        if (element) {
          try { element.setPointerCapture(e.pointerId); } catch (_) {}
        }
      }
    };

    const onPointerMoveGlobal = e => {
      if (e.pointerType === 'touch' && this.activeTouches.has(e.pointerId)) {
        this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.activeTouches.size >= 2 && this.pinchStartDist && this.pinchStartMid && this.pinchStartPan) {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.isPinching = true;
          this.gestureOccurred = true;
          const pts = Array.from(this.activeTouches.values());
          const curDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
          const curMid = [(pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2];
          const scale = curDist / this.pinchStartDist;
          const newZoom = Math.max(0.15, Math.min(10.0, this.pinchStartZoom * scale));
          const stageRect = this.stageRect || { left: 0, top: 0 };

          const pane = this.pinchPane || this.activePane || 'left';
          const startMidX = this.pinchStartMid[0] - stageRect.left;
          const startMidY = this.pinchStartMid[1] - stageRect.top;
          const curMidX = curMid[0] - stageRect.left;
          const curMidY = curMid[1] - stageRect.top;

          // World coordinate of initial touch midpoint
          const worldX = (startMidX - this.pinchStartPan[0]) / this.pinchStartZoom;
          const worldY = (startMidY - this.pinchStartPan[1]) / this.pinchStartZoom;

          // Compute new pan so world point stays locked under curMid
          const targetPanX = curMidX - worldX * newZoom;
          const targetPanY = curMidY - worldY * newZoom;

          if (pane === 'right' && this.splitMode) {
            this.rightZoom = newZoom;
            this.rightPanX = this.clampPanX(targetPanX, 'right');
            this.rightPanY = this.clampPanY(targetPanY, 'right');
          } else {
            this.zoom = newZoom;
            this.panX = this.clampPanX(targetPanX, 'left');
            this.panY = this.clampPanY(targetPanY, 'left');
          }
          if (this.onChange) this.onChange();
          if (typeof window !== 'undefined' && typeof window.emitZoomChanged === 'function') {
            window.emitZoomChanged(this);
          }
          return;
        } else if (this.isTouchPanning && this.touchPanLast && this.activeTouches.size === 1) {
          const dx = e.clientX - this.touchPanLast[0];
          const dy = e.clientY - this.touchPanLast[1];
          this.touchPanLast = [e.clientX, e.clientY];
          const pane = this.activePane;
          const curPanX = pane === 'right' ? this.rightPanX : this.panX;
          const curPanY = pane === 'right' ? this.rightPanY : this.panY;
          this.setPan(curPanX + dx, curPanY + dy, pane);
          return;
        }
      }

      if (this.isPanning) {
        const dx = e.clientX - this.lastPanPt[0];
        const dy = e.clientY - this.lastPanPt[1];
        this.lastPanPt = [e.clientX, e.clientY];
        const pane = this.activePane;
        const curPanX = pane === 'right' ? this.rightPanX : this.panX;
        const curPanY = pane === 'right' ? this.rightPanY : this.panY;
        this.setPan(curPanX + dx, curPanY + dy, pane);
      }
    };

    const onPointerEnd = e => {
      if (e.pointerType === 'pen') {
        this.isStylusActive = false;
      }
      if (e.pointerType === 'touch') {
        this.activeTouches.delete(e.pointerId);
        if (this.activeTouches.size < 2) {
          this.isPinching = false;
          this.pinchStartDist = null;
          this.pinchStartZoom = null;
          this.pinchStartMid = null;
          this.pinchStartPan = null;
          this.pinchPane = null;
        }
        if (this.activeTouches.size === 0) {
          this.gestureOccurred = false;
          this.isTouchPanning = false;
          this.touchPanLast = null;
        }
      }
      if (e.button === 1) {
        this.isPanning = false;
        if (element) {
          try { element.releasePointerCapture(e.pointerId); } catch (_) {}
        }
      }
    };

    window.addEventListener('pointerdown', onPointerDownGlobal, { capture: true, passive: false });
    // Capture the movement before the drawing canvas handles it. This is
    // essential when the first finger began an ink stroke before the second
    // finger turned the interaction into a pinch.
    window.addEventListener('pointermove', onPointerMoveGlobal, { capture: true, passive: false });
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);

  }
}

window.ViewportManager = ViewportManager;
window.computeWheelZoomFactor = computeWheelZoomFactor;

