"""Waves 2B-4B and final console/warning hygiene checks (T41-T44, T14)."""

from __future__ import annotations

from .harness import SmokeHarness

NAME = 'waves_hygiene'


def run(h: SmokeHarness) -> None:
    """Execute the waves_hygiene smoke suite."""
    pg = h.pg
    check = h.check
    errors = h.errors
    warnings = h.warnings

    # -------------------------------------------------------------
    # T41: Wave 2B UI Polish, Thumbnails Cache, Filter+Search & Overlays
    # -------------------------------------------------------------
    print("\n=== T41 Wave 2B Thumbnails, Filter+Search, Popover & CSS Polish ===", flush=True)
    w2b_res = pg.evaluate("""(async () => {
      const loading = await import('./js/app/document-loading.js');
      const drawers = await import('./js/ui/drawers.js');
      const tiles = await import('./js/render/tiles.js');
      const anno = await import('./js/workspace/annotations.js');
      const toast = await import('./js/ui/toast.js');
      const rm = await import('./js/ui/radial-menu.js');
      const { commands } = await import('./js/core/commands.js');
      const out = {};

      // 1. Large-doc thumbnails use separate thumbCache & do not pollute stage tileCache or queue all 80 pages
      // Wait for initial stage/lookahead tile fetches (including the post-scroll
      // quiet timer in tiles.js) to settle before snapshotting stageCacheBeforeThumbs.
      const pages80 = Array.from({ length: 80 }, (_, i) => ({ page_index: i, width_pt: 595, height_pt: 842 }));
      const stub = window.__inkwell_stub;
      const origRenderTile = stub.render_tile;
      let inflightTiles = 0;
      let lastTileActivityAt = performance.now();
      stub.render_tile = async (args) => {
        inflightTiles += 1;
        lastTileActivityAt = performance.now();
        try {
          return await origRenderTile(args);
        } finally {
          inflightTiles -= 1;
          lastTileActivityAt = performance.now();
        }
      };
      try {
        loading.handlePdfLoadResult('big80.pdf', '/tmp/big80.pdf', {
          page_infos: pages80,
          loaded_strokes: [], loaded_images: [], outline: [], bookmarks: [], sidecar_state: 'absent',
          loaded_texts: [
            { id: 'n1', sheet: 0, x: 20, y: 20, text: 'Alpha Note Target', color: '#111', deleted: false },
            { id: 'n2', sheet: 1, x: 20, y: 60, text: 'Beta Other Note', color: '#111', deleted: false },
          ],
        });
        const settleDeadline = performance.now() + 2500;
        let lastCacheSize = tiles.getTileCacheSize();
        while (performance.now() < settleDeadline) {
          await new Promise(r => setTimeout(r, 40));
          const curCacheSize = tiles.getTileCacheSize();
          if (curCacheSize !== lastCacheSize) {
            lastCacheSize = curCacheSize;
            lastTileActivityAt = performance.now();
          }
          if (
            inflightTiles === 0 &&
            !tiles.isScrollActive() &&
            !tiles.isZoomActive() &&
            (performance.now() - lastTileActivityAt) >= 200
          ) {
            break;
          }
        }
        const stageCacheBeforeThumbs = tiles.getTileCacheSize();
        drawers.openDrawer('thumbnails');
        await new Promise(r => setTimeout(r, 350));
        const stageCacheAfterThumbs = tiles.getTileCacheSize();
        const renderedCount80 = document.querySelectorAll('#thumbnailGrid .thumb-card.thumb-rendered').length;
        out.stageCacheBeforeThumbs = stageCacheBeforeThumbs;
        out.stageCacheAfterThumbs = stageCacheAfterThumbs;
        out.renderedCount80 = renderedCount80;
        out.thumbsDoNotPolluteStageCache = stageCacheAfterThumbs === stageCacheBeforeThumbs && renderedCount80 >= 1 && renderedCount80 < 30;
        drawers.closeDrawer();
      } finally {
        stub.render_tile = origRenderTile;
      }

      // 2. Annotation review category filter + search combine cleanly
      drawers.openDrawer('annotations');
      window.documentOps.addStroke({
        id: 's_alpha', kind: 'pen', rgb: [0, 0, 0], base_width: 2, sheet: 0, label: 'Alpha',
        points: [{ x: 10, y: 10, p: 0.5 }, { x: 20, y: 20, p: 0.5 }],
      });
      const noteChip = document.querySelector('#annotationFilterChips .annotation-filter-chip[data-filter="note"]');
      const searchIn = document.getElementById('annotationSearchInput');
      if (noteChip) noteChip.click();
      if (searchIn) {
        searchIn.value = 'Alpha';
        searchIn.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await new Promise(r => setTimeout(r, 150));
      const combined = anno.collectAnnotations();
      out.annotationFilterPlusSearch = combined.length === 1 && combined[0].id === 'n1';
      anno.resetAnnotationsView();
      drawers.closeDrawer();

      // 3. Modals use .modal-overlay, .btn-primary has styled fill, toast life-bar matches custom/action duration
      const delModal = document.getElementById('confirmDeletePageModal');
      const closeModal = document.getElementById('confirmCloseModal');
      const btnMerge = document.getElementById('btnMergeExternal');
      const modalZ = parseInt(getComputedStyle(delModal).zIndex || '0', 10);
      const selPopZ = parseInt(getComputedStyle(document.getElementById('textSelectionPopover')).zIndex || '0', 10);
      const toastEl = toast.showToast('Action duration check', 'info', { actions: [{ label: 'Ok', onClick: () => {} }] });
      const lifeEl = toastEl ? toastEl.querySelector('.toast-life') : null;
      const lifeDur = lifeEl ? lifeEl.style.animationDuration : '';
      const toastZ = parseInt(getComputedStyle(document.getElementById('toastContainer')).zIndex || '0', 10);
      if (toastEl) toastEl.remove();
      out.cssTokensAndZOrder = !!delModal?.classList.contains('modal-overlay')
        && !!closeModal?.classList.contains('modal-overlay')
        && getComputedStyle(btnMerge).backgroundColor !== 'rgba(0, 0, 0, 0)'
        && modalZ > selPopZ && toastZ > modalZ
        && lifeDur === '20000ms';

      // 4. #propPopover toggle race: clicking active pen button closes open popover cleanly (no close+reopen bounce)
      commands.execute('tool.pen');
      document.getElementById('btnDockAddPreset').click();
      const popOpenBefore = !document.getElementById('propPopover').classList.contains('hidden');
      const penBtn = document.getElementById('btnDockPen');
      penBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      penBtn.click();
      const popClosedAfter = document.getElementById('propPopover').classList.contains('hidden');
      out.propPopoverNoToggleRace = popOpenBefore && popClosedAfter;

      // 5. Radial menu centers without negative double-offset margin
      rm.showRadialMenu(500, 400);
      const rMenu = document.getElementById('radialMenu');
      const rStyle = getComputedStyle(rMenu);
      out.radialCenteredNoDoubleOffset = rStyle.marginLeft === '0px' && rStyle.marginTop === '0px'
        && parseFloat(rMenu.style.left) === 380 && parseFloat(rMenu.style.top) === 280;
      rm.hideRadialMenu();

      window.state.isDirty = false;
      window.state.strokes = [];
      window.state.textObjects = [];
      document.querySelectorAll('.toast').forEach(t => t.remove());
      return out;
    })()""")
    check("large-doc thumbnails use separate cache and defer offscreen rendering",
          w2b_res["thumbsDoNotPolluteStageCache"], f"res={w2b_res}")
    check("annotation review combines category filter and search query",
          w2b_res["annotationFilterPlusSearch"], f"res={w2b_res}")
    check("confirm modals share .modal-overlay, .btn-primary is styled, z-index scale and toast life duration match",
          w2b_res["cssTokensAndZOrder"], f"res={w2b_res}")
    check("#propPopover toggles closed cleanly when clicking active tool dock button",
          w2b_res["propPopoverNoToggleRace"], f"res={w2b_res}")
    check("radial menu positions without double margin offset",
          w2b_res["radialCenteredNoDoubleOffset"], f"res={w2b_res}")

    # -------------------------------------------------------------
    # T42: Wave 3 Inking, Eraser, Text Editor, Dark Mode, Presentation & Shapes
    # -------------------------------------------------------------
    print("\n=== T42 Wave 3 Inking, Tools & Reading/Presentation Polish ===", flush=True)
    w3_res = pg.evaluate("""(async () => {
      const { commands } = await import('./js/core/commands.js');
      const { setReadingMode } = await import('./js/ui/reading-mode.js');
      const { getViewport } = await import('./js/app/viewport-ref.js');
      const pres = await import('./js/ui/presentation.js');
      const compositor = await import('./js/render/compositor.js');
      const docOps = await import('./js/core/document.js');
      const shapesModel = await import('./js/core/shapes-model.js');
      const lasso = await import('./js/tools/lasso.js');
      const vp = getViewport();
      const wet = document.getElementById('wet');
      const stage = document.getElementById('stage');
      const rect = wet.getBoundingClientRect();
      const out = {};

      // 1. Stylus barrel button (button === 2, buttons === 2) starts & releases eraser cleanly
      commands.execute('tool.pen');
      wet.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, pointerId: 42, pointerType: 'pen', button: 2, buttons: 2,
        clientX: rect.left + 120, clientY: rect.top + 120
      }));
      const erasingDown = !!window.state.isErasing;
      wet.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, pointerId: 42, pointerType: 'pen', button: 2, buttons: 0,
        clientX: rect.left + 120, clientY: rect.top + 120
      }));
      out.barrelEraserReleases = erasingDown && !window.state.isErasing;

      // 2. Text editor clamps inside stage near bottom-right corner and auto-commits on tool change
      commands.execute('tool.text');
      const prevCount = (window.state.textObjects || []).filter(t => !t.deleted).length;
      wet.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, pointerId: 43, pointerType: 'mouse', button: 0, buttons: 1,
        clientX: rect.right - 6, clientY: rect.bottom - 6
      }));
      const ed = document.getElementById('inlineTextEditor');
      const ta = document.getElementById('inlineTextarea');
      const clampedX = parseFloat(ed.style.left);
      const clampedY = parseFloat(ed.style.top);
      ta.value = 'Wave3 auto-commit note';
      commands.execute('tool.pen');
      const afterCount = (window.state.textObjects || []).filter(t => !t.deleted).length;
      out.textClampedAndAutoCommitted = ed.classList.contains('hidden')
        && clampedX <= stage.clientWidth - 200
        && clampedY <= stage.clientHeight - 100
        && afterCount === prevCount + 1;

      // 3. Dark reading mode filters #tiles + #dry + #wet, and suppresses inversion on native dark templates
      const savedPageInfos = (window.state.pageInfos || []).slice();
      setReadingMode('dark');
      const tilesDark = document.getElementById('tiles').classList.contains('reading-mode-dark');
      const dryDark = document.getElementById('dry').classList.contains('reading-mode-dark');
      const wetDark = document.getElementById('wet').classList.contains('reading-mode-dark');
      window.state.pageInfos = [{ page_index: 0, width_pt: 595, height_pt: 842, template: 'dark', canvas: true }];
      vp.updateDocumentLayout(window.state.pageInfos);
      compositor.redrawTiles();
      const darkSuppressed = document.getElementById('tiles').dataset.nativeDark === 'true'
        && document.getElementById('dry').dataset.nativeDark === 'true';
      window.state.pageInfos = savedPageInfos;
      vp.updateDocumentLayout(savedPageInfos);
      compositor.redrawTiles();
      setReadingMode('normal');
      out.darkReadingModeConsistent = tilesDark && dryDark && wetDark && darkSuppressed
        && !document.getElementById('tiles').dataset.nativeDark;

      // 4. Presentation mode restores split view & zoom, stays on advanced slide on exit, wakes HUD on blank overlay
      window.state.pageInfos = [
        { page_index: 0, width_pt: 595, height_pt: 842, template: null, canvas: false },
        { page_index: 1, width_pt: 595, height_pt: 842, template: null, canvas: false },
      ];
      vp.updateDocumentLayout(window.state.pageInfos);
      if (!vp.splitMode) commands.execute('view.toggleSplit');
      vp.zoom = 1.45; vp.panX = 22; vp.panY = -120;
      pres.enterPresentation();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const inPresNotSplit = !vp.splitMode;
      pres.presentationNext();
      const blankOv = document.getElementById('presentationBlank');
      const hudEl = document.getElementById('presentationHud');
      pres.togglePresentationBlank();
      hudEl.classList.add('present-hud-dim');
      blankOv.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 50, clientY: 50 }));
      const hudWokenOnBlank = !hudEl.classList.contains('present-hud-dim');
      pres.exitPresentation();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const splitRestored = !!vp.splitMode;
      const zoomRestored = Math.abs(vp.zoom - 1.45) < 0.02;
      const stayedOnPage2 = vp.getActivePageInView('left') === 1;
      if (vp.splitMode) commands.execute('view.toggleSplit');
      window.state.pageInfos = savedPageInfos;
      vp.updateDocumentLayout(savedPageInfos);
      out.presentationRoundtrip = inPresNotSplit && hudWokenOnBlank && splitRestored && zoomRestored && stayedOnPage2;
      out.presDetail = { inPresNotSplit, hudWokenOnBlank, splitRestored, zoomRestored, stayedOnPage2, zoom: vp.zoom, page: vp.getActivePageInView('left') };

      // 5. Lasso transform preserves shape descriptor and updates tight shape bbox across undo/redo
      const shp = shapesModel.makeShapeStroke({
        kind: 'line', sheet: 0, points: [[100, 100], [200, 100]], width: 2.0, arrowEnd: false,
      });
      docOps.addStroke(shp, { recordHistory: true });
      window.state.selectedStrokes = [shp];
      window.state.transformMode = 'move';
      window.state.transformStartPt = [100, 100];
      window.state.transformInitialBounds = { x0: 99, y0: 99, x1: 201, y1: 101, width: 102, height: 2 };
      window.state.transformLastDx = 40;
      window.state.transformLastDy = 25;
      window.state.transformInitialStrokes = [{
        id: shp.id, stroke: shp, sheet: 0, kind: shp.kind, rgb: shp.rgb, base_width: shp.base_width,
        points: shp.points.map(p => ({ ...p })), bbox: [...shp.bbox], shape: JSON.parse(JSON.stringify(shp.shape))
      }];
      lasso.onLassoUp(null, vp);
      const movedShapeKept = shp.shape && shp.shape.kind === 'line' && shp.bbox[0] > 130;
      commands.execute('edit.undo');
      const undoRestoredShape = shp.shape && shp.shape.kind === 'line' && shp.points[0].x === 100;
      commands.execute('edit.redo');
      const redoKeptShape = shp.shape && shp.shape.kind === 'line' && shp.points[0].x === 140;
      out.lassoPreservesShape = movedShapeKept && undoRestoredShape && redoKeptShape;

      window.state.selectedStrokes = [];
      window.state.strokes = [];
      window.state.textObjects = [];
      window.state.isDirty = false;
      document.querySelectorAll('.toast').forEach(t => t.remove());
      return out;
    })()""")
    check("barrel-button eraser pointerup releases state.isErasing cleanly",
          w3_res["barrelEraserReleases"], f"res={w3_res}")
    check("inline text editor clamps inside stage bounds and auto-commits on tool change",
          w3_res["textClampedAndAutoCommitted"], f"res={w3_res}")
    check("dark reading mode filters tiles/dry/wet together and skips native dark templates",
          w3_res["darkReadingModeConsistent"], f"res={w3_res}")
    check("presentation mode restores split/zoom, preserves current slide, and wakes HUD over blackout",
          w3_res["presentationRoundtrip"], f"res={w3_res}")
    check("lasso transform preserves shape metadata and updates bbox across undo/redo",
          w3_res["lassoPreservesShape"], f"res={w3_res}")

    # -------------------------------------------------------------
    # T43: Wave 4A Daily-Driver Chrome, Recents, Gamma, Password & Lasso Shift
    # -------------------------------------------------------------
    print("\n=== T43 Wave 4A UX, Title/Recents/Close, Gamma, Password & Lasso Shift ===", flush=True)
    w4a_res = pg.evaluate("""(async () => {
      const { state } = await import('./js/core/state.js');
      const { commands } = await import('./js/core/commands.js');
      const docOps = await import('./js/core/document.js');
      const docLoad = await import('./js/app/document-loading.js');
      const toolbar = await import('./js/ui/toolbar.js');
      const toolManager = await import('./js/tools/tool-manager.js');
      const penTool = await import('./js/tools/pen.js');
      const lassoTool = await import('./js/tools/lasso.js');
      const { getViewport } = await import('./js/app/viewport-ref.js');
      const vp = getViewport();

      // 1. Header Undo / Redo + Quick Color Presets
      const btnHeaderUndo = document.getElementById('btnHeaderUndo');
      const btnHeaderRedo = document.getElementById('btnHeaderRedo');
      toolManager.setTool('pen');
      toolbar.updateToolbarUI();
      const sPre = {
        id: 'w4a_undo_1', sheet: 0, kind: 'pen', rgb: [0.08, 0.09, 0.14], base_width: 2.0,
        points: [{ x: 30, y: 30, p: 0.5, w: 2.0 }, { x: 80, y: 30, p: 0.5, w: 2.0 }], deleted: false,
      };
      docOps.addStroke(sPre, { recordHistory: true });
      toolbar.updateSaveStatusUI('dirty');
      const dirtyTitle = document.title;
      const pillTitleDirty = document.querySelector('#tabList .active-doc-pill-title')?.textContent || '';
      const headerUndoEnabled = !!(btnHeaderUndo && !btnHeaderUndo.disabled);
      btnHeaderUndo && btnHeaderUndo.click();
      const afterHeaderUndoDeleted = !!sPre.deleted;
      const headerRedoEnabled = !!(btnHeaderRedo && !btnHeaderRedo.disabled);
      btnHeaderRedo && btnHeaderRedo.click();
      const afterHeaderRedoRestored = !sPre.deleted;

      const chip1 = document.querySelector('#quickColorPresets .quick-color-chip[data-slot="1"]');
      const chipHex = chip1?.getAttribute('data-color');
      chip1 && chip1.click();
      const quickColorApplied = !!(chipHex && toolbar.rgbToHex(state.color).toLowerCase() === chipHex.toLowerCase());

      // Clean up test stroke without polluting undo
      btnHeaderUndo && btnHeaderUndo.click();
      state.isDirty = false;
      toolbar.updateSaveStatusUI('saved');

      // 2. Pressure Gamma Curve (Plan 106 F7)
      const gammaSlider = document.getElementById('pressureGammaSlider');
      const btnResetGamma = document.getElementById('btnResetPressureGamma');
      const drawSampleWithGamma = (gVal) => {
        if (!gammaSlider) return 0;
        gammaSlider.value = String(gVal);
        gammaSlider.dispatchEvent(new Event('input', { bubbles: true }));
        const pl = vp.getPageLayout(0);
        const w1 = [pl.x + 120, pl.y + 120];
        const w2 = [pl.x + 180, pl.y + 120];
        toolManager.setTool('pen');
        penTool.onPenDown({ pressure: 0.3, pointerType: 'pen', button: 0, buttons: 1 }, w1, 'left', vp);
        penTool.onPenMove({ pressure: 0.3, pointerType: 'pen', button: 0, buttons: 1 }, w2, 'left', vp);
        const wSample = state.cur && state.cur.points.length ? state.cur.points[state.cur.points.length - 1].w : 0;
        penTool.onPenUp({ pressure: 0.3, pointerType: 'pen', button: 0, buttons: 0 }, vp);
        return wSample;
      };
      const wSoft = drawSampleWithGamma(0.50);
      const wFirm = drawSampleWithGamma(2.00);
      btnResetGamma && btnResetGamma.click();
      const gammaResetOk = Math.abs(state.pressureGamma - 1.0) < 0.01;

      // 3. Lasso Shift Modifiers: axis-locked move & proportional corner scaling
      const overlays = await import('./js/render/overlays.js');
      const lassoSample = {
        id: 'w4a_lasso_1', sheet: 0, kind: 'pen', rgb: [0.1, 0.1, 0.1], base_width: 2.0,
        points: [{ x: 100, y: 200, p: 0.6, w: 2.0 }, { x: 200, y: 260, p: 0.6, w: 2.0 }],
        bbox: [98, 198, 202, 262], deleted: false,
      };
      docOps.addStroke(lassoSample, { recordHistory: true });
      toolManager.setTool('lasso');
      state.selectedStrokes = [lassoSample];
      state.selectedImages = [];
      state.selectedTextObjects = [];
      const b0 = overlays.getSelectionBounds(state, vp);
      const wCenter = [(b0.x0 + b0.x1) / 2, (b0.y0 + b0.y1) / 2];
      const sCenter = vp.worldToScreen(wCenter[0], wCenter[1], 'left');
      const wCenterEnd = [wCenter[0] + 60, wCenter[1] + 20];
      const sCenterEnd = vp.worldToScreen(wCenterEnd[0], wCenterEnd[1], 'left');
      lassoTool.onLassoDown({ button: 0, buttons: 1 }, wCenter, sCenter, 'left', vp);
      lassoTool.onLassoMove({ shiftKey: true, button: 0, buttons: 1 }, wCenterEnd, sCenterEnd, 'left', vp);
      const shiftMoveAxisLocked = Math.abs(state.transformLastDx - 60) < 1e-3 && state.transformLastDy === 0;
      lassoTool.onLassoUp({ button: 0, buttons: 0 }, vp);

      const b1 = overlays.getSelectionBounds(state, vp);
      const wSe = [b1.x1, b1.y1];
      const sSe = vp.worldToScreen(wSe[0], wSe[1], 'left');
      const wSeEnd = [wSe[0] + 50, wSe[1] + 10];
      const sSeEnd = vp.worldToScreen(wSeEnd[0], wSeEnd[1], 'left');
      lassoTool.onLassoDown({ button: 0, buttons: 1 }, wSe, sSe, 'left', vp);
      lassoTool.onLassoMove({ shiftKey: true, button: 0, buttons: 1 }, wSeEnd, sSeEnd, 'left', vp);
      const shiftScaleProportional = Math.abs(state.transformLastScaleX - state.transformLastScaleY) < 1e-6 && state.transformLastScaleX > 1.05;
      lassoTool.onLassoUp({ button: 0, buttons: 0 }, vp);
      state.selectedStrokes = [];

      // 4. Recent Files, #cRestoreSession persistence, Password Prompt & Focus Trap, Unsaved Close Guard
      const cRestore = document.getElementById('cRestoreSession');
      if (cRestore) {
        cRestore.checked = true;
        cRestore.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const restorePrefSaved = localStorage.getItem('inkwell.reopenLast') === '1';
      if (cRestore) {
        cRestore.checked = false;
        cRestore.dispatchEvent(new Event('change', { bubbles: true }));
      }

      const origInvoke = window.__TAURI__.core.invoke;
      let passwordPromptFocused = false;
      let unlockedOk = false;
      try {
        window.__TAURI__.core.invoke = async (cmd, args) => {
          if (cmd === 'open_pdf') {
            if (!args.password) throw 'PASSWORD_REQUIRED';
            if (args.password !== 'open-sesame') throw 'WRONG_PASSWORD';
            return {
              page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
              loaded_strokes: [], loaded_images: [], loaded_texts: [], loaded_shapes: [], outline: [],
              sidecar_state: 'locked_encrypted', sidecar_detail: 'Encrypted PDF (read-only)',
            };
          }
          return await origInvoke(cmd, args);
        };
        const pFlow = docLoad.openPdfWithPasswordFlow('/tmp/secret_deck.pdf', 'secret_deck.pdf', { skipDirtyCheck: true });
        await new Promise(r => setTimeout(r, 40));
        const pwModal = document.getElementById('passwordModal');
        const pwInput = document.getElementById('passwordInput');
        passwordPromptFocused = !!(pwModal && !pwModal.classList.contains('hidden') && document.activeElement === pwInput);
        if (pwInput) {
          pwInput.value = 'open-sesame';
          document.getElementById('passwordForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }
        unlockedOk = await pFlow;
      } finally {
        window.__TAURI__.core.invoke = origInvoke;
      }

      const lockedEncryptedFlag = state.inkLocked === true;
      docLoad.renderRecentFiles();
      const recentPaths = Array.from(document.querySelectorAll('#recentFilesList .recent-file-item')).map(el => el.getAttribute('data-path'));
      document.getElementById('btnClearRecents')?.click();
      const recentCountAfterClear = document.querySelectorAll('#recentFilesList .recent-file-item').length;

      // Confirm Close unsaved guard check (B2)
      state.isDirty = true;
      const closeCancelP = commands.execute('file.close');
      await new Promise(r => setTimeout(r, 20));
      const confirmModalOpen = !document.getElementById('confirmCloseModal')?.classList.contains('hidden');
      document.getElementById('btnConfirmCloseCancel')?.click();
      const closeCancelled = (await closeCancelP) === false && !state.isWelcomeMode;

      const closeDiscardP = commands.execute('file.close');
      await new Promise(r => setTimeout(r, 20));
      document.getElementById('btnConfirmCloseDiscard')?.click();
      const closeDiscardedToWelcome = (await closeDiscardP) === true && state.isWelcomeMode && !document.getElementById('welcomeDropzone')?.classList.contains('hidden');

      // Leave clean open session for T14
      await docLoad.createNewWhiteboard();
      state.inkLocked = false;
      state.inkLockedReason = '';
      state.isDirty = false;
      toolbar.updateSaveStatusUI('saved');
      localStorage.removeItem('inkwell.recentFiles');
      localStorage.removeItem('inkwell.docViewState');
      localStorage.removeItem('inkwell.pressureGamma');
      localStorage.removeItem('inkwell.reopenLast');

      return {
        dirtyTitle,
        pillTitleDirty,
        headerUndoEnabled,
        afterHeaderUndoDeleted,
        headerRedoEnabled,
        afterHeaderRedoRestored,
        quickColorApplied,
        gammaDiff: wSoft > wFirm,
        wSoft,
        wFirm,
        gammaResetOk,
        shiftMoveAxisLocked,
        shiftScaleProportional,
        restorePrefSaved,
        passwordPromptFocused,
        unlockedOk,
        lockedEncryptedFlag,
        recentFirstPath: recentPaths[0] || null,
        recentCountAfterOpen: recentPaths.length,
        recentCountAfterClear,
        confirmModalOpen,
        closeCancelled,
        closeDiscardedToWelcome,
      };
    })()""")
    check("header undo/redo buttons track history and toggle strokes",
          w4a_res["headerUndoEnabled"] and w4a_res["afterHeaderUndoDeleted"] and w4a_res["headerRedoEnabled"] and w4a_res["afterHeaderRedoRestored"],
          f"res={w4a_res}")
    check("window title and active-doc pill reflect dirty state and quick color presets work",
          w4a_res["dirtyTitle"].startswith("* ") and w4a_res["pillTitleDirty"].startswith("* ") and w4a_res["quickColorApplied"],
          f"res={w4a_res}")
    check("pressure gamma curve alters stroke width and resets cleanly (Plan 106 F7)",
          w4a_res["gammaDiff"] and w4a_res["gammaResetOk"], f"res={w4a_res}")
    check("lasso Shift+drag locks move axis and scales corner handle proportionally",
          w4a_res["shiftMoveAxisLocked"] and w4a_res["shiftScaleProportional"], f"res={w4a_res}")
    check("password modal focuses input, unlocks encrypted PDF read-only, and records/clears recents",
          w4a_res["passwordPromptFocused"] and w4a_res["unlockedOk"] and w4a_res["lockedEncryptedFlag"]
          and w4a_res["recentFirstPath"] == "/tmp/secret_deck.pdf"
          and 1 <= w4a_res["recentCountAfterOpen"] <= 10
          and w4a_res["recentCountAfterClear"] == 0 and w4a_res["restorePrefSaved"],
          f"res={w4a_res}")
    check("unsaved close guard cancels or discards to welcome dropzone safely",
          w4a_res["confirmModalOpen"] and w4a_res["closeCancelled"] and w4a_res["closeDiscardedToWelcome"],
          f"res={w4a_res}")

    # -------------------------------------------------------------
    # T44: Wave 4B Text Markup, PDF Links, Layout Modes, F8, F1, Print
    # -------------------------------------------------------------
    print("\n=== T44 Wave 4B Markup, PDF Links, Layouts, F8/F1 & Print ===", flush=True)
    w4b_res = pg.evaluate("""(async () => {
      const { state } = await import('./js/core/state.js');
      const { commands } = await import('./js/core/commands.js');
      const ipc = await import('./js/core/ipc.js');
      const docLoad = await import('./js/app/document-loading.js');
      const links = await import('./js/workspace/links.js');
      const navigation = await import('./js/workspace/navigation.js');
      const toolManager = await import('./js/tools/tool-manager.js');
      const printMod = await import('./js/ui/print.js');
      const { getViewport } = await import('./js/app/viewport-ref.js');
      const vp = getViewport();

      // 1. Load 3-page document with recovered_inklist status (F1 toast check)
      docLoad.handlePdfLoadResult('wave4b.pdf', '/tmp/wave4b.pdf', {
        page_infos: [
          { page_index: 0, width_pt: 595, height_pt: 842 },
          { page_index: 1, width_pt: 595, height_pt: 842 },
          { page_index: 2, width_pt: 595, height_pt: 842 },
        ],
        loaded_strokes: [
          { id: 'rec_1', sheet: 0, kind: 'pen', rgb: [0, 0, 0], base_width: 2, points: [{ x: 20, y: 20, p: 0.5, w: 2 }], deleted: false }
        ],
        loaded_images: [],
        loaded_texts: [],
        loaded_shapes: [],
        outline: [],
        sidecar_state: 'recovered_inklist',
      }, { restoreSavedView: false });
      const f1ToastSeen = Array.from(document.querySelectorAll('#toastContainer .toast')).some(el => el.textContent.includes('Recovered ink'));

      // 2. Real PDF Text Markup metadata + buildSavePayload serialization
      state.textSelection = {
        sheet: 0,
        text: 'Sample marked text',
        rects: [{ sheet: 0, rect: [50, 120, 220, 136] }],
      };
      document.getElementById('btnTextHighlight')?.click();
      state.textSelection = {
        sheet: 0,
        text: 'Sample underline',
        rects: [{ sheet: 0, rect: [50, 150, 220, 166] }],
      };
      document.getElementById('btnTextUnderline')?.click();
      state.textSelection = {
        sheet: 0,
        text: 'Sample strikeout',
        rects: [{ sheet: 0, rect: [50, 180, 220, 196] }],
      };
      document.getElementById('btnTextStrikethrough')?.click();

      const markupKinds = (state.strokes || [])
        .filter(s => !s.deleted && s.textMarkup)
        .map(s => s.textMarkup.kind);
      const savePayload = ipc.buildSavePayload(state.strokes, state.images, state.textObjects);
      const serializedMarkupKinds = savePayload.strokes
        .filter(s => !s.deleted && s.text_markup)
        .map(s => s.text_markup.kind);

      // 3. PDF Hyperlinks: hit test + internal GoTo jump & Back + external URI IPC
      state.pageLinks = {
        0: [
          { page_index: 0, rect: [40, 40, 180, 65], target_page: 2, uri: null },
          { page_index: 0, rect: [40, 80, 200, 105], target_page: null, uri: 'https://beziernotes.dev' },
        ],
        1: [],
        2: [],
      };
      const internalHit = links.findLinkAtPageCoord(0, 100, 50);
      const externalHit = links.findLinkAtPageCoord(0, 100, 90);
      const jumped = links.activateLink(internalHit, 'left', vp);
      const pageAfterLinkJump = state.leftSheet;
      navigation.navBack(vp);
      const pageAfterBack = state.leftSheet;

      const origInvoke = window.__TAURI__.core.invoke;
      let openedExternalUrl = null;
      try {
        window.__TAURI__.core.invoke = async (cmd, args) => {
          if (cmd === 'open_external_url') {
            openedExternalUrl = args.url;
            return null;
          }
          return await origInvoke(cmd, args);
        };
        links.activateLink(externalHit, 'left', vp);
        await new Promise(r => setTimeout(r, 20));
      } finally {
        window.__TAURI__.core.invoke = origInvoke;
      }

      // 4. Layout modes: Facing spread -> worldToPage on right spread page, Single -> 1 visible page, Cycle -> continuous
      commands.execute('view.layoutFacing');
      const facingState = state.layoutMode;
      const pl0 = vp.getPageLayout(0);
      const pl1 = vp.getPageLayout(1);
      const facingSideBySide = Math.abs(pl0.y - pl1.y) < 0.5 && pl1.x > pl0.x + pl0.width;
      const hitSpreadRight = vp.worldToPage(pl1.x + 25, pl1.y + 25).sheet === 1;

      commands.execute('view.layoutSingle');
      const singleState = state.layoutMode;
      const singleVisibleCount = vp.getVisiblePages('left').length;
      const headerActiveSingle = document.getElementById('btnHeaderLayout')?.classList.contains('active') || false;

      commands.execute('view.cycleLayout'); // single -> continuous
      const cycledToContinuous = state.layoutMode === 'continuous' && vp.layoutMode === 'continuous';
      const selectSynced = document.getElementById('selectLayoutMode')?.value === 'continuous';

      // 5. F8 tablet split-pane mapping + toggle persistence
      const mappedPt = toolManager.mapNormalizedTabletToPane(
        0.5,
        0.25,
        { x: 600, y: 0, width: 600, height: 800 },
        { left: 48, top: 44 },
      );
      const lockCb = document.getElementById('cTabletPaneLock');
      let lockPersisted = false;
      if (lockCb) {
        lockCb.checked = true;
        lockCb.dispatchEvent(new Event('change', { bubbles: true }));
        lockPersisted = state.tabletPaneLock === true && localStorage.getItem('inkwell.tabletPaneLock') === '1';
        lockCb.checked = false;
        lockCb.dispatchEvent(new Event('change', { bubbles: true }));
      }

      // 6. Clean print orchestration (#printSheetContainer + @media print + Ctrl+P command)
      const origPrint = window.print;
      let nativePrintCalled = 0;
      let printPageCount = 0;
      try {
        window.print = () => { nativePrintCalled++; };
        await commands.execute('doc.print');
        printPageCount = document.querySelectorAll('#printSheetContainer .print-page-wrapper canvas.print-page-canvas').length;
      } finally {
        printMod.clearPrintContainer();
        window.print = origPrint;
      }
      const printBtnExists = !!document.getElementById('btnDocInfoPrint');
      const clearedPrintContainer = document.querySelectorAll('#printSheetContainer .print-page-wrapper').length === 0;

      // 7. Wave B (F10 Export Original + F6 Keymap Import/Export)
      const origBtn = document.getElementById('btnExportOriginalPdf');
      const expKeymapBtn = document.getElementById('btnExportKeymap');
      const impKeymapBtn = document.getElementById('btnImportKeymap');
      let origDialogCalled = 0;
      const origStub = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (cmd, args) => {
        if (cmd === 'export_original_pdf_dialog') {
          origDialogCalled++;
          return '/tmp/original.pdf';
        }
        return origStub(cmd, args);
      };
      try {
        await commands.execute('file.exportOriginal');
      } finally {
        window.__TAURI__.core.invoke = origStub;
      }
      const { importKeymapFromText } = await import('./js/ui/shortcuts-editor.js');
      const keymapImported = importKeymapFromText(JSON.stringify({ 'file.save': 'Ctrl+Alt+S' }));
      const reboundSave = commands.get('file.save')?.shortcut;
      commands.resetKeybindings();

      // Wave C (F5 Layers UI & Save Payload)
      const layersRailBtn = document.getElementById('btnRailLayers');
      if (layersRailBtn) layersRailBtn.click();
      const addLayerBtn = document.getElementById('btnAddLayer');
      if (addLayerBtn) addLayerBtn.click();
      const layerRowsAfterAdd = document.querySelectorAll('#layersList .layer-row').length;
      const lockBtn1 = document.querySelector('#layersList .layer-lock-btn[data-layer-idx="1"]');
      if (lockBtn1) lockBtn1.click();
      const layer1Locked = documentOps.isLayerLocked(0, 1);
      const visBtn1 = document.querySelector('#layersList .layer-vis-btn[data-layer-idx="1"]');
      if (visBtn1) visBtn1.click();
      const layer1Visible = documentOps.isLayerVisible(0, 1);
      documentOps.addStroke({
        id: 'layer_smoke_stk',
        sheet: 0,
        layer: 1,
        kind: 'pen',
        rgb: [0, 0, 0],
        base_width: 2,
        points: [{ x: 10, y: 10, p: 0.5, w: 2 }, { x: 30, y: 20, p: 0.5, w: 2 }],
      }, { recordHistory: false });
      const layerPayload = ipc.buildSavePayload(state.strokes, state.images, state.textObjects);
      const payloadStrokeLayer = layerPayload.strokes.find(s => s.id === 'layer_smoke_stk')?.layer;
      const payloadLayersCount = (layerPayload.layers && layerPayload.layers[0] ? layerPayload.layers[0].length : 0);

      // Reset clean single-page whiteboard state for T14
      document.getElementById('btnCloseDrawer')?.click();
      localStorage.removeItem('inkwell.layoutMode');
      localStorage.removeItem('inkwell.tabletPaneLock');
      localStorage.removeItem('inkwell.recentFiles');
      state.isDirty = false;
      await docLoad.createNewWhiteboard();
      state.isDirty = false;
      return {
        f1ToastSeen,
        markupKinds,
        serializedMarkupKinds,
        jumped,
        pageAfterLinkJump,
        pageAfterBack,
        openedExternalUrl,
        facingState,
        facingSideBySide,
        hitSpreadRight,
        singleState,
        singleVisibleCount,
        headerActiveSingle,
        cycledToContinuous,
        selectSynced,
        mappedPt,
        lockPersisted,
        nativePrintCalled,
        printPageCount,
        printBtnExists,
        clearedPrintContainer,
        origBtnExists: !!origBtn,
        origDialogCalled,
        expKeymapExists: !!expKeymapBtn,
        impKeymapExists: !!impKeymapBtn,
        keymapImported,
        reboundSave,
        layersRailExists: !!layersRailBtn,
        layerRowsAfterAdd,
        layer1Locked,
        layer1Visible,
        payloadStrokeLayer,
        payloadLayersCount,
      };
    })()""")
    check("F1 toast appears when ink strokes are recovered from /InkList without sidecar",
          w4b_res["f1ToastSeen"], f"res={w4b_res}")
    check("text selection Highlight / Underline / Strikeout attach textMarkup metadata to stroke and save payload",
          w4b_res["markupKinds"] == ["highlight", "underline", "strikeout"]
          and w4b_res["serializedMarkupKinds"] == ["highlight", "underline", "strikeout"],
          f"res={w4b_res}")
    check("PDF hyperlinks support GoTo jump with Back history and safe external URI dispatch",
          w4b_res["jumped"] and w4b_res["pageAfterLinkJump"] == 2 and w4b_res["pageAfterBack"] == 0
          and w4b_res["openedExternalUrl"] == "https://beziernotes.dev",
          f"res={w4b_res}")
    check("viewport layout modes support Facing spread hit-testing, Single-page isolation, and Continuous cycling",
          w4b_res["facingState"] == "facing" and w4b_res["facingSideBySide"] and w4b_res["hitSpreadRight"]
          and w4b_res["singleState"] == "single" and w4b_res["singleVisibleCount"] == 1
          and w4b_res["headerActiveSingle"] and w4b_res["cycledToContinuous"] and w4b_res["selectSynced"],
          f"res={w4b_res}")
    check("F8 normalized tablet mapping targets active split pane accurately and persists toggle",
          w4b_res["mappedPt"] == {"relX": 900, "relY": 200, "clientX": 948, "clientY": 244}
          and w4b_res["lockPersisted"],
          f"res={w4b_res}")
    check("doc.print populates #printSheetContainer with rendered page canvases and invokes window.print",
          w4b_res["nativePrintCalled"] == 1 and w4b_res["printPageCount"] == 3
          and w4b_res["printBtnExists"] and w4b_res["clearedPrintContainer"],
          f"res={w4b_res}")
    check("Wave B: F10 Export Original PDF and F6 Import/Export Keymap work cleanly",
          w4b_res["origBtnExists"] and w4b_res["origDialogCalled"] == 1
          and w4b_res["expKeymapExists"] and w4b_res["impKeymapExists"]
          and w4b_res["keymapImported"] and w4b_res["reboundSave"] == "Ctrl+Alt+S",
          f"res={w4b_res}")
    check("Wave C: F5 Layers drawer adds/toggles lock+visibility and serializes layer/layers payload",
          w4b_res["layersRailExists"] and w4b_res["layerRowsAfterAdd"] == 2
          and w4b_res["layer1Locked"] is True and w4b_res["layer1Visible"] is False
          and w4b_res["payloadStrokeLayer"] == 1 and w4b_res["payloadLayersCount"] == 2,
          f"res={w4b_res}")

    # -------------------------------------------------------------
    # T14: Console Hygiene
    # -------------------------------------------------------------
    print("\n=== T14 Console Hygiene ===", flush=True)
    check("zero console errors throughout session", not errors, str(errors[:3]))
    inkwell_warnings = [w for w in warnings if "[inkwell/" in w]
    check("zero internal inkwell warnings", not inkwell_warnings, str(inkwell_warnings[:3]))

