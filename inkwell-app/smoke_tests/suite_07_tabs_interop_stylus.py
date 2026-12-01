"""Multi-tab isolation, split-pane hover vs click activation, encrypted unlock, and stylus settings (T45)."""

from __future__ import annotations

from .harness import SmokeHarness

NAME = "tabs_interop_stylus"


def run(h: SmokeHarness) -> None:
    """Execute the tabs_interop_stylus smoke suite."""
    pg = h.pg
    check = h.check

    print("\n=== T45 Multi-Tab Isolation, Split-View Hover vs Click, Unlock & Stylus ===", flush=True)

    # 1. Open Tab A, draw a stroke, open Tab B, switch back and verify Tab A is preserved
    tab_res = pg.evaluate("""(async () => {
      const { state } = await import('./js/core/state.js');
      const { commands } = await import('./js/core/commands.js');
      const sessions = await import('./js/core/sessions.js');
      const docLoad = await import('./js/app/document-loading.js');
      const history = await import('./js/core/history.js');

      sessions.resetSessions();
      docLoad.handlePdfLoadResult('TabA.pdf', '/tmp/tabA.pdf', {
        session_id: 'tabA',
        page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
        loaded_strokes: [], loaded_images: [], loaded_texts: [], loaded_shapes: [],
        outline: [], bookmarks: [], sidecar_state: 'absent',
      });
      window.documentOps.addStroke({
        id: 'stroke_tab_a', kind: 'pen', rgb: [0.1, 0.1, 0.1], base_width: 3, sheet: 0,
        points: [{ x: 30, y: 30, p: 0.5 }, { x: 80, y: 60, p: 0.6 }],
      });
      state.pageTextData = { 0: { page_index: 0, text: 'TabA Cached Text', lines: [], chars: [], spans: [] } };
      const tabAUndoBefore = history.canUndo();

      docLoad.handlePdfLoadResult('TabB.pdf', '/tmp/tabB.pdf', {
        session_id: 'tabB',
        page_infos: [{ page_index: 0, width_pt: 842, height_pt: 595 }],
        loaded_strokes: [], loaded_images: [], loaded_texts: [], loaded_shapes: [],
        outline: [], bookmarks: [], sidecar_state: 'absent',
      });
      const tabBActiveId = sessions.getActiveTabId();
      const tabBHasStaleText = Object.keys(state.pageTextData || {}).length > 0;
      const tabASaved = sessions.getTab('tabA');
      const tabAKeptPath = tabASaved ? tabASaved.path : null;
      const tabAKeptStroke = tabASaved && tabASaved.strokes ? tabASaved.strokes.map(s => s.id) : [];

      await docLoad.switchToTab('tabA');
      const restoredPath = state.currentDocPath;
      const restoredIds = (state.strokes || []).filter(s => !s.deleted).map(s => s.id);
      const restoredUndo = history.canUndo();

      // Pin Tab A left and Tab B right in split view
      await docLoad.pinTabToRightPane('tabB');
      const vp = window.getViewport();
      const splitActiveBeforeHover = sessions.getActiveTabId();
      const genBeforeHover = state.docGeneration;
      const stageRect = document.getElementById('stage').getBoundingClientRect();

      return {
        tabAUndoBefore,
        tabBActiveId,
        tabBHasStaleText,
        tabAKeptPath,
        tabAKeptStroke,
        restoredPath,
        restoredIds,
        restoredUndo,
        splitMode: !!vp.splitMode,
        splitActiveBeforeHover,
        genBeforeHover,
        rightX: stageRect.left + stageRect.width * 0.78,
        rightY: stageRect.top + stageRect.height * 0.5,
        leftX: stageRect.left + stageRect.width * 0.22,
        leftY: stageRect.top + stageRect.height * 0.5,
      };
    })()""")

    check("opening Tab B does not clobber Tab A path, strokes, or undo stack",
          tab_res["tabAUndoBefore"]
          and tab_res["tabBActiveId"] == "tabB"
          and not tab_res["tabBHasStaleText"]
          and tab_res["tabAKeptPath"] == "/tmp/tabA.pdf"
          and tab_res["tabAKeptStroke"] == ["stroke_tab_a"]
          and tab_res["restoredPath"] == "/tmp/tabA.pdf"
          and tab_res["restoredIds"] == ["stroke_tab_a"]
          and tab_res["restoredUndo"],
          f"res={tab_res}")

    # 2. Hover mouse across split-pane divider -> activeTabId and docGeneration MUST NOT change
    pg.mouse.move(tab_res["leftX"], tab_res["leftY"])
    pg.mouse.move(tab_res["rightX"], tab_res["rightY"], steps=5)
    hover_res = pg.evaluate("""(async () => {
      const { state } = await import('./js/core/state.js');
      const sessions = await import('./js/core/sessions.js');
      return {
        activeAfterHover: sessions.getActiveTabId(),
        genAfterHover: state.docGeneration,
        activePaneAfterHover: state.activePane,
      };
    })()""")
    check("hovering across split-view divider does not flip active tab or increment docGeneration",
          tab_res["splitMode"]
          and hover_res["activeAfterHover"] == tab_res["splitActiveBeforeHover"]
          and hover_res["genAfterHover"] == tab_res["genBeforeHover"],
          f"before={tab_res} after={hover_res}")

    # 3. Click right pane -> DOES activate right tab (tabB)
    pg.mouse.click(tab_res["rightX"], tab_res["rightY"])
    click_res = pg.evaluate("""(async () => {
      const { state } = await import('./js/core/state.js');
      const sessions = await import('./js/core/sessions.js');
      const { commands } = await import('./js/core/commands.js');
      const activeAfterClick = sessions.getActiveTabId();
      const paneAfterClick = state.activePane;

      // Clean up split view & extra tabs
      const vp = window.getViewport();
      if (vp && vp.splitMode) await commands.execute('view.toggleSplit');
      sessions.resetSessions();
      return { activeAfterClick, paneAfterClick };
    })()""")
    check("clicking right split pane activates right tab",
          click_res["activeAfterClick"] == "tabB" and click_res["paneAfterClick"] == "right",
          f"res={click_res}")

    # 4. Encrypted PDF unlock to editable copy + stylus barrel/tilt controls
    unlock_stylus_res = pg.evaluate("""(async () => {
      const { state } = await import('./js/core/state.js');
      const docLoad = await import('./js/app/document-loading.js');
      const origInvoke = window.__TAURI__.core.invoke;
      let unlockCalled = false;
      try {
        window.__TAURI__.core.invoke = async (cmd, args) => {
          if (cmd === 'unlock_encrypted_document') {
            unlockCalled = true;
            return { unlocked: true, session_id: args.docId || 'enc-tab', suggested_name: 'Locked (Unlocked).pdf' };
          }
          return await origInvoke(cmd, args);
        };
        docLoad.handlePdfLoadResult('Locked.pdf', '/tmp/locked.pdf', {
          session_id: 'enc-tab',
          page_infos: [{ page_index: 0, width_pt: 595, height_pt: 842 }],
          loaded_strokes: [], loaded_images: [], loaded_texts: [], loaded_shapes: [],
          outline: [], bookmarks: [],
          sidecar_state: 'locked_encrypted',
          sidecar_detail: 'Encrypted PDF opened in read-only mode.',
        });
        const bannerVisibleLocked = !document.getElementById('encryptedPdfBanner')?.classList.contains('hidden');
        const lockedBeforeUnlock = state.inkLocked === true;

        await docLoad.unlockActiveEncryptedDocument();
        const bannerHiddenAfterUnlock = !!document.getElementById('encryptedPdfBanner')?.classList.contains('hidden');
        const unlockedEditable = state.inkLocked === false && state.isDirty === true;

        // Stylus barrel button & tilt state round-trip
        const btn1Select = document.getElementById('selectStylusBtn1');
        const btn2Select = document.getElementById('selectStylusBtn2');
        let barrelChanged = false;
        if (btn1Select && btn2Select) {
          btn1Select.value = 'pan';
          btn1Select.dispatchEvent(new Event('change', { bubbles: true }));
          btn2Select.value = 'eraser';
          btn2Select.dispatchEvent(new Event('change', { bubbles: true }));
          barrelChanged = state.stylusButton1Action === 'pan' && state.stylusButton2Action === 'eraser';
          btn1Select.value = 'eraser';
          btn1Select.dispatchEvent(new Event('change', { bubbles: true }));
          btn2Select.value = 'lasso';
          btn2Select.dispatchEvent(new Event('change', { bubbles: true }));
        }

        // Restore clean single whiteboard state
        await docLoad.createNewWhiteboard({ skipDirtyCheck: true });
        state.isDirty = false;
        localStorage.removeItem('inkwell.recentFiles');
        localStorage.removeItem('inkwell.docViewState');
        localStorage.removeItem('inkwell.stylusBtn1');
        localStorage.removeItem('inkwell.stylusBtn2');
        return {
          unlockCalled,
          bannerVisibleLocked,
          lockedBeforeUnlock,
          bannerHiddenAfterUnlock,
          unlockedEditable,
          barrelChanged,
        };
      } finally {
        window.__TAURI__.core.invoke = origInvoke;
      }
    })()""")
    check("unlockActiveEncryptedDocument transitions read-only encrypted PDF to editable and stylus settings update",
          unlock_stylus_res["unlockCalled"]
          and unlock_stylus_res["bannerVisibleLocked"]
          and unlock_stylus_res["lockedBeforeUnlock"]
          and unlock_stylus_res["bannerHiddenAfterUnlock"]
          and unlock_stylus_res["unlockedEditable"]
          and unlock_stylus_res["barrelChanged"],
          f"res={unlock_stylus_res}")

    # 5. #btnRailSettings opens Settings with rendered shortcuts, and closing cancels recorder listener
    rail_settings_res = pg.evaluate("""(async () => {
      const { closeSettingsModal } = await import('./js/ui/toolbar.js');
      const { cancelShortcutRecording } = await import('./js/ui/shortcuts-editor.js');
      const railBtn = document.getElementById('btnRailSettings');
      const tbody = document.getElementById('shortcutsEditorTableBody');
      if (!railBtn || !tbody) return { missing: true };

      railBtn.click();
      const rowCount = tbody.querySelectorAll('.shortcut-recorder-badge').length;
      const firstBadge = tbody.querySelector('.shortcut-recorder-badge');
      const prevText = firstBadge ? firstBadge.textContent.trim() : null;
      if (firstBadge) firstBadge.click();
      const recordingStarted = !!(firstBadge && firstBadge.classList.contains('recording'));

      // Closing Settings must cancel recording and restore badge text + detach keydown capture
      closeSettingsModal();
      const recordingCleared = !!(firstBadge && !firstBadge.classList.contains('recording') && firstBadge.textContent.trim() === prevText);

      // Re-open, record, then escape-check no leaked key capture
      railBtn.click();
      const badge2 = tbody.querySelector('.shortcut-recorder-badge');
      if (badge2) badge2.click();
      cancelShortcutRecording();
      closeSettingsModal();

      return {
        missing: false,
        rowCount,
        recordingStarted,
        recordingCleared,
      };
    })()""")
    check("rail Settings renders shortcuts and close cancels active shortcut recorder",
          not rail_settings_res.get("missing")
          and rail_settings_res["rowCount"] > 5
          and rail_settings_res["recordingStarted"]
          and rail_settings_res["recordingCleared"],
          f"res={rail_settings_res}")
