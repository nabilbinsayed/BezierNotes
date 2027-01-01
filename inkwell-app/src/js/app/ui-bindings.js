/**
 * Wiring of chrome, panels, modals and buttons to their handlers.
 * (Split out of main.js by Plan 093; behaviour unchanged.)
 */

import { stockForTab } from '../ui/cardstock.js';
import * as theme from '../ui/theme.js';
import { state, $, $input, $select, $canvas, on, emit, emitZoomChanged, warnDurability } from '../core/state.js';
import * as commandsModule from '../core/commands.js';
import * as documentOps from '../core/document.js';
import * as sessions from '../core/sessions.js';
import * as clipboard from '../core/clipboard.js';
import * as ipc from '../core/ipc.js';
import * as compositor from '../render/compositor.js';
import * as toolManager from '../tools/tool-manager.js';
import * as textTool from '../tools/text.js';
import * as navigation from '../workspace/navigation.js';
import * as forms from '../workspace/forms.js';
import * as textSelection from '../workspace/text-selection.js';
import * as toast from '../ui/toast.js';
import * as toolbar from '../ui/toolbar.js';
import * as drawers from '../ui/drawers.js';
import * as commandPalette from '../ui/command-palette.js';
import * as presentation from '../ui/presentation.js';
import {
  clearRecentFiles,
  createNewWhiteboard,
  friendlyError,
  handlePdfLoadResult,
  hideHomeView,
  hideOpenProgress,
  openFileTrigger,
  openPdfBytesWithFlow,
  openPdfWithPasswordFlow,
  renderNewDocMenuRecents,
  renderRecentFiles,
  saveCurrentDocViewState,
  saveActiveProtectedCopy,
  showOpenProgress,
  unlockActiveEncryptedDocument,
} from '../app/document-loading.js';
import { getViewport } from '../app/viewport-ref.js';
import {
  exportOriginalPdfWithDialog,
  exportPngWithSelectedOptions,
  exportWithSelectedOptions,
  refreshExportModal,
  splitPdfWithSelectedOptions,
  syncExportCustomInputVisibility,
} from '../ui/export-modal.js';
import {
  openImagesToPdfStudio,
  openMergePdfStudio,
  pickPdfAndOpenPageStudio,
} from '../ui/pdf-tools-studio.js';
import { checkForExternalChanges, keepMineExternal, mergeExternal, reloadExternalPdf, saveCopyExternal } from '../ui/external-change.js';
import { bindMergeUi } from '../ui/merge.js';
import { initModalFocusTrap } from '../ui/focus-trap.js';
import { showOnboardingGuide } from '../ui/first-run.js';
import {
  closeInsertPageModal,
  getModalMode,
  getModalTargetPane,
  getSavedPageSetupPrefs,
  openInsertPageModal,
  openNewNoteModal,
  readCurrentPageSetup,
  resolvePageDimensions,
  resolveSpacingPt,
  savePageSetupPrefs,
} from '../ui/insert-page-modal.js';
import * as templates from '../render/templates.js';
import { initLassoSelectionPopover } from '../ui/popovers.js';
import { cycleReadingMode, setReadingMode } from '../ui/reading-mode.js';
import { exportKeymapJson, importKeymapFromText, renderShortcutsEditor } from '../ui/shortcuts-editor.js';
import { setAutosaveEnabled } from './autosave.js';

/** Label each split pane's floating bar with its document, page and zoom. */
function syncPaneBars(vp, ratio) {
  const pct = (ratio * 100).toFixed(2);
  const remPct = ((1 - ratio) * 100).toFixed(2);
  const stage = $('stage');
  if (stage) stage.style.setProperty('--split-x', `${pct}%`);
  const tabs = sessions.listTabs();
  for (const pane of /** @type {const} */ (['left', 'right'])) {
    const bar = /** @type {HTMLElement | null} */ (document.querySelector(`.pane-nav-subcluster[data-pane="${pane}"]`));
    const hl = $(pane === 'left' ? 'paneHighlightLeft' : 'paneHighlightRight');
    const tab = sessions.getTabForPane(pane);
    const stock = tab ? stockForTab(tab, tabs) : null;
    const title = tab ? (tab.title || (tab.path ? tab.path.split(/[\\/]/).pop() : '')) : '';
    if (bar) {
      // Set left/max-width directly on the bar in addition to --split-x:
      // WebKitGTK can defer invalidating descendant `calc(var(--split-x) ...)`
      // during fast pointer drags, leaving the right bar visually stranded.
      if (pane === 'left') {
        bar.style.left = '12px';
        bar.style.maxWidth = `calc(${pct}% - 24px)`;
      } else {
        bar.style.left = `calc(${pct}% + 12px)`;
        bar.style.maxWidth = `calc(${remPct}% - 24px)`;
      }
    }
    for (const el of [bar, hl]) {
      if (!el) continue;
      if (stock) el.setAttribute('data-stock', stock);
      else el.removeAttribute('data-stock');
    }
    const titleEl = $(`${pane}PaneDocTitle`);
    if (titleEl) {
      titleEl.textContent = title || (pane === 'left' ? 'Left' : 'Right');
      titleEl.title = (tab && tab.path) || title;
    }
    const zoomEl = $(`${pane}PaneZoom`);
    const z = pane === 'right' ? vp.rightZoom : vp.zoom;
    if (zoomEl && typeof z === 'number' && isFinite(z)) zoomEl.textContent = `${Math.round(z * 100)}%`;
  }
}

export function updatePaneHighlights() {
  const hlLeft = $('paneHighlightLeft');
  const hlRight = $('paneHighlightRight');
  if (!hlLeft || !hlRight) return;
  document.body.classList.toggle('split-mode', !!(getViewport() && getViewport().splitMode));
  if (!getViewport() || !getViewport().splitMode) {
    hlLeft.classList.add('hidden');
    hlRight.classList.add('hidden');
    hlLeft.classList.remove('pane-active');
    hlRight.classList.remove('pane-active');
    return;
  }
  hlLeft.classList.remove('hidden');
  hlRight.classList.remove('hidden');
  const ratio = getViewport().splitRatio || 0.5;
  const pct = (ratio * 100).toFixed(2);
  const divider = $('splitDivider');
  if (divider) {
    divider.style.left = `${pct}%`;
    divider.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  }
  hlLeft.style.left = '0%';
  hlLeft.style.width = `${pct}%`;
  hlRight.style.left = `${pct}%`;
  hlRight.style.width = `${((1 - ratio) * 100).toFixed(2)}%`;
  syncPaneBars(getViewport(), ratio);

  const active = state.drawingPane || 'left';
  hlLeft.classList.toggle('pane-active', active === 'left');
  hlRight.classList.toggle('pane-active', active === 'right');

  const cluster = $('splitPageNavCluster');
  if (cluster) {
    const subclusters = cluster.querySelectorAll('.pane-nav-subcluster');
    if (subclusters.length >= 2) {
      subclusters[0].classList.toggle('active', active === 'left');
      subclusters[1].classList.toggle('active', active === 'right');
    }
  }
}

let _paneFocusSeq = 0;

async function focusPaneAndSyncTab(pane) {
  const vp = getViewport();
  const targetPane = pane === 'right' ? 'right' : 'left';
  if (vp && vp.splitMode) {
    const paneTab = sessions.getTabForPane(targetPane);
    if (paneTab && paneTab.id !== sessions.getActiveTabId()) {
      const token = ++_paneFocusSeq;
      sessions.activateTab(paneTab.id, vp);
      ipc.seedJournalSeq(paneTab.journalSeqBase || 0);
      toolbar.syncDocumentChrome();
      toolbar.updateSaveStatusUI(state.isDirty ? 'dirty' : 'saved');
      try {
        await ipc.setActiveSession(paneTab.id);
      } catch (err) {
        console.warn('[inkwell/ui] setActiveSession failed:', err);
      }
      if (token !== _paneFocusSeq) {
        const latestId = sessions.getActiveTabId();
        if (latestId && latestId !== paneTab.id) {
          ipc.setActiveSession(latestId).catch(() => {});
        }
        return;
      }
      emit('tabFocusedFromPane', { tab: paneTab });
    }
  }
  state.activePane = targetPane;
  state.drawingPane = targetPane;
  if (vp) vp.activePane = targetPane;
  emit('activePaneChanged', { pane: targetPane });
}

async function executeInsertPageWithSetup(setup, explicitPane = null) {
  try {
    const vp = getViewport();
    const targetPane = explicitPane || (vp && vp.splitMode ? (state.drawingPane || state.activePane || 'left') : 'left');
    if (vp && vp.splitMode) {
      await focusPaneAndSyncTab(targetPane);
    }
    if (setup.size === 'canvas') {
      await addCanvasPage();
      return;
    }

    const totalPages = state.pageInfos ? state.pageInfos.filter(p => !p.canvas).length : 0;
    let curSheet = vp ? vp.getActivePageInView(targetPane) : 0;
    // If the user recently drew on or navigated to a page that is still visible
    // in this pane (e.g. the last landscape page sitting below the 35% probe
    // line because clampPanY stopped at the document bottom), anchor insertion
    // to that page instead of the page above it so Alt+N never inserts *before*
    // the page the user was just writing on.
    const lastInteracted = state.lastInteractedSheetByPane && state.lastInteractedSheetByPane[targetPane];
    if (vp && Number.isInteger(lastInteracted) && lastInteracted >= 0 && lastInteracted < totalPages) {
      const visible = typeof vp.getVisiblePages === 'function' ? vp.getVisiblePages(targetPane) : null;
      if (Array.isArray(visible) && visible.some(pl => pl.sheet === lastInteracted)) {
        curSheet = lastInteracted;
      }
    }
    const curPageInfo = (state.pageInfos && state.pageInfos[curSheet]) || { width_pt: 842.0, height_pt: 595.0 };
    const { width, height } = resolvePageDimensions(setup, curPageInfo);
    const templateSpec = setup.templateSpec || 'blank';

    let targetIndex = curSheet + 1;
    if (setup.position === 'before_current') {
      targetIndex = curSheet;
    } else if (setup.position === 'document_start') {
      targetIndex = 0;
    } else if (setup.position === 'document_end') {
      targetIndex = totalPages;
    }
    targetIndex = Math.min(targetIndex, totalPages);

    await ipc.insertBlankPage(targetIndex, width, height, templateSpec !== 'blank' ? templateSpec : null);
    const newPageInfo = {
      page_index: targetIndex,
      width_pt: width,
      height_pt: height,
      template: templateSpec,
      blank: true,
    };
    documentOps.insertPageAtIndex(targetIndex, newPageInfo);
    if (vp) sessions.updateActiveDocumentLayout(vp, state.pageInfos);
    sessions.syncActiveTabFromState(vp);
    navigation.goToPage(targetIndex, vp && vp.splitMode ? targetPane : navigation.getTargetPane(vp), vp);
    drawers.renderThumbnails();

    const styleDesc = templates.describeTemplateSpec(templateSpec);
    toast.showToast(`Inserted page ${targetIndex + 1} (${styleDesc})`, 'success');
  } catch (err) {
    const msg = friendlyError(err);
    if (msg) toast.showToast('Failed to insert page: ' + msg, 'error');
  }
}

export async function quickInsertPageWithPrefs(pane = null) {
  if (state.isWelcomeMode || !state.pageInfos || !state.pageInfos.length) {
    openNewNoteModal();
    return;
  }
  const prefs = getSavedPageSetupPrefs();
  const spacingPt = resolveSpacingPt(prefs.pattern, prefs.spacingMode);
  const templateSpec = templates.formatTemplateSpec({
    pattern: prefs.pattern,
    paper: prefs.paper,
    spacing: prefs.spacingMode === 'standard' ? null : spacingPt,
  });
  await executeInsertPageWithSetup({ ...prefs, templateSpec }, pane);
}

export function bindAllUIEvents() {
  // Reading mode triggers
  $('btnMorePresentation') && $('btnMorePresentation').addEventListener('click', () => {
    const menu = $('moreOptionsMenu');
    if (menu) menu.classList.add('hidden');
    presentation.enterPresentation();
  });
  $('btnMoreReadingMode') && $('btnMoreReadingMode').addEventListener('click', () => {
    $('moreOptionsMenu') && $('moreOptionsMenu').classList.add('hidden');
    cycleReadingMode();
  });
  $('selectReadingMode') && $('selectReadingMode').addEventListener('change', e => {
    setReadingMode(/** @type {HTMLSelectElement} */ (e.target).value);
  });
  const selectLayoutMode = $select('selectLayoutMode');
  if (selectLayoutMode) {
    selectLayoutMode.value = state.layoutMode || 'continuous';
    selectLayoutMode.addEventListener('change', e => {
      const val = /** @type {HTMLSelectElement} */ (e.target).value;
      const cmdMap = {
        continuous: 'view.layoutContinuous',
        single: 'view.layoutSingle',
        facing: 'view.layoutFacing',
      };
      commandsModule.commands.execute(cmdMap[val] || 'view.layoutContinuous');
    });
  }
  const tabletPaneLockToggle = $input('cTabletPaneLock');
  if (tabletPaneLockToggle) {
    tabletPaneLockToggle.checked = !!state.tabletPaneLock;
    tabletPaneLockToggle.addEventListener('change', () => {
      toolManager.setTabletPaneLock(tabletPaneLockToggle.checked);
    });
  }
  const selectStylusBtn1 = $select('selectStylusBtn1');
  if (selectStylusBtn1) {
    selectStylusBtn1.value = state.stylusButton1Action || 'eraser';
    selectStylusBtn1.addEventListener('change', () => {
      toolManager.setStylusButtonAction(1, selectStylusBtn1.value);
    });
  }
  const selectStylusBtn2 = $select('selectStylusBtn2');
  if (selectStylusBtn2) {
    selectStylusBtn2.value = state.stylusButton2Action || 'lasso';
    selectStylusBtn2.addEventListener('change', () => {
      toolManager.setStylusButtonAction(2, selectStylusBtn2.value);
    });
  }
  $('btnSettingsShowOnboarding') && $('btnSettingsShowOnboarding').addEventListener('click', () => {
    showOnboardingGuide();
  });

  // Header update pill & Settings -> About controls
  $('btnHeaderUpdate') && $('btnHeaderUpdate').addEventListener('click', () => {
    toolbar.openSettingsModal('tabAbout');
  });
  $('btnAboutCheckUpdates') && $('btnAboutCheckUpdates').addEventListener('click', async () => {
    const updates = await import('./updates.js');
    await updates.checkForUpdates({ force: true });
  });
  $('btnAboutInstallUpdate') && $('btnAboutInstallUpdate').addEventListener('click', async () => {
    const updates = await import('./updates.js');
    await updates.installUpdate();
  });
  $('btnAboutWebsite') && $('btnAboutWebsite').addEventListener('click', () => {
    ipc.openExternalUrl('https://beziernotes.site').catch(err => {
      toast.showToast('Could not open website: ' + err, 'error');
    });
  });
  $('btnAboutRepo') && $('btnAboutRepo').addEventListener('click', () => {
    ipc.openExternalUrl('https://github.com/nabilbinsayed/BezierNotes').catch(err => {
      toast.showToast('Could not open repository: ' + err, 'error');
    });
  });
  $('btnAboutOpenLogs') && $('btnAboutOpenLogs').addEventListener('click', async () => {
    try {
      const dir = await ipc.openLogsFolder();
      if (dir) toast.showToast(`Logs are in ${dir}`, 'info');
    } catch (err) {
      toast.showToast('Could not open the logs folder: ' + err, 'error');
    }
  });
  $('btnAboutCopyDiag') && $('btnAboutCopyDiag').addEventListener('click', async () => {
    try {
      const info = await ipc.diagnosticInfo();
      if (info && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(info);
        toast.showToast('Diagnostics copied to clipboard', 'success');
      } else if (info) {
        toast.showToast(info.trim(), 'info');
      }
    } catch (err) {
      toast.showToast('Could not copy diagnostics: ' + err, 'error');
    }
  });
  on('settingsModalOpened', async () => {
    const updates = await import('./updates.js');
    updates.syncUpdateUI();
    updates.loadAppVersion();
  });

  $('btnResetShortcuts') && $('btnResetShortcuts').addEventListener('click', () => {
    commandsModule.commands.resetKeybindings();
    renderShortcutsEditor();
    toast.showToast('Shortcuts reset to defaults', 'info');
  });
  $('btnExportKeymap') && $('btnExportKeymap').addEventListener('click', () => {
    exportKeymapJson();
  });
  const keymapInput = $input('keymapFileInput');
  $('btnImportKeymap') && $('btnImportKeymap').addEventListener('click', () => {
    if (keymapInput) {
      keymapInput.value = '';
      keymapInput.click();
    }
  });
  if (keymapInput) {
    keymapInput.addEventListener('change', async e => {
      const file = /** @type {HTMLInputElement} */ (e.target).files?.[0];
      if (!file) return;
      try {
        importKeymapFromText(await file.text());
      } catch (err) {
        toast.showToast('Failed to read keymap file', 'error');
      }
    });
  }

  // New-document menu (the + beside the tabs)
  const newDocBtn = $('btnNewDocMenu');
  const newDocMenu = $('newDocMenu');
  if (newDocBtn && newDocMenu) {
    const setOpen = (open) => {
      if (open) {
        renderNewDocMenuRecents();
        // The tab strip scrolls horizontally, so anchor the menu to the
        // viewport rather than letting the strip clip it.
        const r = newDocBtn.getBoundingClientRect();
        const menuW = 276;
        const clampedLeft = Math.max(12, Math.min(r.left, window.innerWidth - menuW - 12));
        newDocMenu.style.left = `${Math.round(clampedLeft)}px`;
        newDocMenu.style.top = `${Math.round(r.bottom + 6)}px`;
      }
      newDocMenu.classList.toggle('hidden', !open);
      newDocBtn.setAttribute('aria-expanded', String(open));
      if (open) /** @type {HTMLElement | null} */ (newDocMenu.querySelector('button'))?.focus();
    };
    newDocBtn.addEventListener('click', e => {
      e.stopPropagation();
      setOpen(newDocMenu.classList.contains('hidden'));
    });
    newDocMenu.addEventListener('click', () => setOpen(false));
    document.addEventListener('pointerdown', e => {
      const target = /** @type {HTMLElement | null} */ (e.target);
      if (!newDocMenu.classList.contains('hidden') && !target?.closest('.new-doc-wrap')) setOpen(false);
    });
  }

  $('btnHeaderHome') && $('btnHeaderHome').addEventListener('click', () => {
    commandsModule.commands.execute('view.home');
  });
  $('btnWelcomeBackToDoc') && $('btnWelcomeBackToDoc').addEventListener('click', () => {
    hideHomeView();
  });

  // Theme (Settings card: mode + optional desktop palette + optional system accent)
  const selectTheme = $select('selectTheme');
  const btnRailTheme = $('btnRailTheme');
  const systemPaletteRow = $('systemPaletteRow');
  const cSyncSystemPalette = /** @type {HTMLInputElement | null} */ ($('cSyncSystemPalette'));
  const systemPaletteStatus = $('systemPaletteStatus');
  const accentColorRow = $('accentColorRow');
  const selectAccentColor = $select('selectAccentColor');
  const SOURCE_LABELS = {
    omarchy: 'Omarchy',
    kde: 'KDE Plasma',
    pywal: 'pywal',
    gsettings: 'GNOME',
    windows: 'Windows',
    macos: 'macOS',
  };
  const syncThemeControls = () => {
    const isDark = theme.resolvedTheme() === 'dark';
    const pref = theme.getThemePreference();
    const sysInfo = theme.getSystemThemeInfo();
    if (selectTheme) selectTheme.value = pref;
    const srcLabel = sysInfo ? (SOURCE_LABELS[sysInfo.source] || sysInfo.source) : '';
    const themeName = sysInfo?.name ? ` · ${sysInfo.name}` : '';
    if (btnRailTheme) {
      const prefLabel = pref === 'system'
        ? `Match System (${isDark ? 'Dark' : 'Light'}${themeName})`
        : (pref === 'dark' ? 'Dark' : 'Light');
      btnRailTheme.title = `App Theme: ${prefLabel}`;
      btnRailTheme.setAttribute('aria-label', `App theme: ${prefLabel}`);
    }
    const themePop = $('themePopover');
    if (themePop) {
      themePop.querySelectorAll('[data-theme-pref]').forEach(card => {
        const isSelected = card.getAttribute('data-theme-pref') === pref;
        card.setAttribute('aria-checked', isSelected ? 'true' : 'false');
      });
      const badge = $('themePopoverLiveBadge');
      if (badge) {
        badge.textContent = pref === 'system'
          ? (sysInfo?.name || srcLabel || 'Auto')
          : (pref === 'dark' ? 'Dark' : 'Light');
      }
      const sub = $('themePopoverSystemSub');
      if (sub) {
        sub.textContent = sysInfo?.name ? sysInfo.name : (srcLabel || 'Live sync');
      }
    }
    if (systemPaletteRow) {
      const hasPalette = Boolean(sysInfo?.palette && ['omarchy', 'kde', 'pywal'].includes(sysInfo.source));
      systemPaletteRow.classList.toggle('hidden', !hasPalette);
      if (hasPalette && systemPaletteStatus && sysInfo) {
        systemPaletteStatus.textContent = pref === 'system'
          ? `Following ${srcLabel}${themeName} live`
          : `Set Theme to "Match system" to follow ${srcLabel}${themeName}`;
      }
    }
    if (cSyncSystemPalette) {
      cSyncSystemPalette.checked = theme.getSyncSystemPalette();
    }
    if (accentColorRow && selectAccentColor) {
      const hasAccent = Boolean(sysInfo?.accent || sysInfo?.palette?.accent);
      accentColorRow.classList.toggle('hidden', !hasAccent);
      selectAccentColor.value = theme.getAccentPreference();
    }
  };
  if (selectTheme) {
    selectTheme.addEventListener('change', () => {
      theme.setThemePreference(/** @type {'system' | 'light' | 'dark'} */ (selectTheme.value));
    });
  }
  if (cSyncSystemPalette) {
    cSyncSystemPalette.addEventListener('change', () => {
      theme.setSyncSystemPalette(cSyncSystemPalette.checked);
    });
  }
  if (selectAccentColor) {
    selectAccentColor.addEventListener('change', () => {
      theme.setAccentPreference(/** @type {'gold' | 'system'} */ (selectAccentColor.value));
    });
  }
  const themePop = $('themePopover');
  const hideThemePopover = () => {
    if (themePop) themePop.classList.add('hidden');
    if (btnRailTheme) btnRailTheme.setAttribute('aria-expanded', 'false');
  };
  if (btnRailTheme && themePop) {
    btnRailTheme.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = themePop.classList.contains('hidden');
      if (!opening) {
        hideThemePopover();
        return;
      }
      const rmPop = $('readingModePopover');
      if (rmPop) rmPop.classList.add('hidden');
      const rmBtn = $('btnRailReadingMode');
      if (rmBtn) rmBtn.setAttribute('aria-expanded', 'false');

      const rect = btnRailTheme.getBoundingClientRect();
      themePop.classList.remove('hidden');
      btnRailTheme.setAttribute('aria-expanded', 'true');
      const popH = themePop.offsetHeight || 175;
      const maxBottom = Math.max(12, window.innerHeight - popH - 12);
      const top = Math.max(12, Math.min(maxBottom, rect.bottom - popH));
      themePop.style.top = `${Math.round(top)}px`;
      themePop.style.bottom = 'auto';
      themePop.style.left = `${Math.round(rect.right + 10)}px`;
    });
    themePop.querySelectorAll('[data-theme-pref]').forEach(card => {
      card.addEventListener('click', () => {
        const nextPref = /** @type {'system' | 'light' | 'dark'} */ (card.getAttribute('data-theme-pref') || 'system');
        theme.setThemePreference(nextPref);
        const label = nextPref === 'system' ? 'Match System' : (nextPref === 'dark' ? 'Dark' : 'Light');
        toast.showToast(`App Theme: ${label}`, 'info');
        hideThemePopover();
      });
    });
    document.addEventListener('click', (e) => {
      if (themePop.classList.contains('hidden')) return;
      const target = /** @type {Node | null} */ (e.target);
      if (target && (themePop.contains(target) || btnRailTheme.contains(target))) return;
      hideThemePopover();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !themePop.classList.contains('hidden')) {
        hideThemePopover();
      }
    });
  } else if (btnRailTheme) {
    btnRailTheme.addEventListener('click', () => {
      const next = theme.toggleTheme();
      const label = next === 'dark' ? 'Dark' : 'Light';
      toast.showToast(`App Theme: ${label}`, 'info');
    });
  }
  window.addEventListener('bezier:themechange', syncThemeControls);
  syncThemeControls();

  // Annotation Toolbar Position (Settings dropdown synced with drag-to-snap & Command Palette)
  const selectDockPosition = $select('selectDockPosition');
  const syncDockPositionControl = () => {
    if (selectDockPosition) {
      selectDockPosition.value = toolbar.getDockPosition();
      selectDockPosition.dispatchEvent(new Event('input'));
    }
  };
  if (selectDockPosition) {
    selectDockPosition.addEventListener('change', () => {
      toolbar.setDockPosition(selectDockPosition.value, { persist: true, announce: true });
    });
  }
  on('dockPositionChanged', syncDockPositionControl);
  syncDockPositionControl();

  // File Open triggers
  $('btnHeaderOpen') && $('btnHeaderOpen').addEventListener('click', openFileTrigger);
  $('btnWelcomeOpen') && $('btnWelcomeOpen').addEventListener('click', openFileTrigger);
  $('btnWelcomeDropCard') && $('btnWelcomeDropCard').addEventListener('click', openFileTrigger);

  // File New triggers
  $('btnHeaderNewNote') && $('btnHeaderNewNote').addEventListener('click', () => {
    $('newDocMenu') && $('newDocMenu').classList.add('hidden');
    openNewNoteModal();
  });
  $('btnWelcomeNewNote') && $('btnWelcomeNewNote').addEventListener('click', () => openNewNoteModal());
  $('btnWelcomeNewCard') && $('btnWelcomeNewCard').addEventListener('click', () => openNewNoteModal());
  const welcomeFilter = $input('inputWelcomeFilter');
  if (welcomeFilter) {
    welcomeFilter.addEventListener('input', () => renderRecentFiles());
  }
  $('btnMoreNewNote') && $('btnMoreNewNote').addEventListener('click', () => {
    $('moreOptionsMenu') && $('moreOptionsMenu').classList.add('hidden');
    openNewNoteModal();
  });
  $('btnMoreInsertImage') && $('btnMoreInsertImage').addEventListener('click', () => {
    $('moreOptionsMenu') && $('moreOptionsMenu').classList.add('hidden');
    const input = $input('imageFileInput');
    if (input) {
      input.value = '';
      input.click();
    }
  });

  const imageFileInput = $input('imageFileInput');
  if (imageFileInput) {
    imageFileInput.addEventListener('change', async e => {
      const file = /** @type {HTMLInputElement} */ (e.target).files?.[0];
      if (!file) return;
      try {
        const activeSheet = getViewport() ? getViewport().getActivePageInView(state.drawingPane || 'left') : 0;
        const dataUrl = await clipboard.blobToDataUrl(file);
        if (dataUrl) {
          const pastedImg = await clipboard.pasteImageDataUrl(dataUrl, activeSheet, null);
          if (pastedImg) {
            compositor.redrawAll();
            toast.showToast('Inserted image', 'info');
          }
        }
      } catch (err) {
        console.warn('[inkwell/main] Failed to insert image:', err);
        toast.showToast('Failed to insert image', 'error');
      }
    });
  }

  // Save triggers
  $('btnHeaderSave') && $('btnHeaderSave').addEventListener('click', () => commandsModule.commands.execute('file.save'));

  // Window Controls (minimize, maximize, close)
  $('btnWinMin') && $('btnWinMin').addEventListener('click', () => ipc.minimizeWindow().catch(() => {}));
  $('btnWinMax') && $('btnWinMax').addEventListener('click', () => ipc.toggleMaximizeWindow().catch(() => {}));
  $('btnWinClose') && $('btnWinClose').addEventListener('click', () => ipc.closeWindow().catch(() => {}));

  async function openPickedOrDroppedPdf(file, failLabel) {
    try {
      const filePath = file.path || file.webkitRelativePath;
      if (filePath) {
        await openPdfWithPasswordFlow(filePath, file.name);
        return;
      }
      const buf = await file.arrayBuffer();
      await openPdfBytesWithFlow(file.name, Array.from(new Uint8Array(buf)));
    } catch (err) {
      hideOpenProgress();
      const msg = friendlyError(err);
      if (msg) toast.showToast(`${failLabel}: ${msg}`, 'error');
    }
  }

  // File Input handler
  const fileInput = $input('pdfFileInput');
  if (fileInput) {
    fileInput.addEventListener('change', async e => {
      const file = /** @type {HTMLInputElement} */ (e.target).files?.[0];
      if (!file) return;
      try {
        await openPickedOrDroppedPdf(file, 'Failed to open PDF');
      } finally {
        fileInput.value = '';
      }
    });
  }

  // Split View triggers
  const onSplitToggle = () => commandsModule.commands.execute('view.toggleSplit');
  $('btnRailSplit') && $('btnRailSplit').addEventListener('click', onSplitToggle);
  $('btnSplit') && $('btnSplit').addEventListener('click', onSplitToggle);
  $('btnZoomSplit') && $('btnZoomSplit').addEventListener('click', onSplitToggle);

  window.updatePaneHighlights = updatePaneHighlights;

  // Split Divider Dragging, Keyboard Resize, and Double-Click Reset
  const splitDivider = $('splitDivider');
  if (splitDivider) {
    let isDraggingDivider = false;
    /** @type {number | null} */
    let activePointerId = null;
    /** @type {{ left: number, right: number } | null} */
    let dragAnchors = null;
    /** @type {{ left: number, width: number } | null} */
    let dragStageRect = null;

    const applySplitRatio = (rawRatio, anchors = null) => {
      const vp = getViewport();
      if (!vp) return;
      const ratio = typeof vp.setSplitRatio === 'function'
        ? vp.setSplitRatio(rawRatio, anchors)
        : (vp.splitRatio = Math.max(0.2, Math.min(0.8, rawRatio)));
      splitDivider.style.left = `${(ratio * 100).toFixed(2)}%`;
      splitDivider.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      updatePaneHighlights();
      forms.positionFormOverlays();
      compositor.scheduleFrame({ tiles: true, dry: true });
    };

    const onDividerMove = e => {
      if (!isDraggingDivider || !getViewport()) return;
      if (activePointerId !== null && typeof e.pointerId === 'number' && e.pointerId !== activePointerId) return;
      e.preventDefault();
      const stageRect = dragStageRect || compositor.getStageRect() || { left: 0, width: window.innerWidth };
      const relX = e.clientX - stageRect.left;
      const totalW = stageRect.width || 800;
      applySplitRatio(relX / totalW, dragAnchors);
    };

    const stopDividerDrag = e => {
      if (!isDraggingDivider) return;
      if (e && activePointerId !== null && typeof e.pointerId === 'number' && e.pointerId !== activePointerId) return;
      isDraggingDivider = false;
      const pid = activePointerId;
      activePointerId = null;
      dragAnchors = null;
      dragStageRect = null;
      splitDivider.classList.remove('dragging');
      document.body.classList.remove('split-resizing');
      window.removeEventListener('pointermove', onDividerMove, true);
      window.removeEventListener('pointerup', stopDividerDrag, true);
      window.removeEventListener('pointercancel', stopDividerDrag, true);
      window.removeEventListener('blur', stopDividerDrag);
      if (pid !== null) {
        try { splitDivider.releasePointerCapture(pid); } catch (_) {}
      }
    };

    splitDivider.addEventListener('dragstart', e => e.preventDefault());
    splitDivider.addEventListener('selectstart', e => e.preventDefault());
    splitDivider.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
    });
    splitDivider.addEventListener('pointerdown', e => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const vp = getViewport();
      if (!vp || !vp.splitMode) return;
      compositor.updateStageRect();
      vp.updateStageRect();
      dragStageRect = compositor.getStageRect() || vp.stageRect || { left: 0, width: window.innerWidth };
      dragAnchors = typeof vp.captureSplitWorldCenters === 'function' ? vp.captureSplitWorldCenters() : null;
      isDraggingDivider = true;
      activePointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
      splitDivider.classList.add('dragging');
      document.body.classList.add('split-resizing');
      window.addEventListener('pointermove', onDividerMove, true);
      window.addEventListener('pointerup', stopDividerDrag, true);
      window.addEventListener('pointercancel', stopDividerDrag, true);
      window.addEventListener('blur', stopDividerDrag);
      if (activePointerId !== null) {
        try { splitDivider.setPointerCapture(activePointerId); } catch (_) {}
      }
    });
    splitDivider.addEventListener('dblclick', e => {
      e.preventDefault();
      e.stopPropagation();
      const vp = getViewport();
      if (!vp) return;
      compositor.updateStageRect();
      vp.updateStageRect();
      applySplitRatio(0.5);
    });
    splitDivider.addEventListener('keydown', e => {
      const vp = getViewport();
      if (!vp || !vp.splitMode) return;
      const step = e.shiftKey ? 0.1 : 0.05;
      let next = null;
      if (e.key === 'ArrowLeft') next = (vp.splitRatio || 0.5) - step;
      else if (e.key === 'ArrowRight') next = (vp.splitRatio || 0.5) + step;
      else if (e.key === 'Home') next = 0.2;
      else if (e.key === 'End') next = 0.8;
      else if (e.key === 'Enter' || e.key === ' ') next = 0.5;
      if (next === null) return;
      e.preventDefault();
      e.stopPropagation();
      compositor.updateStageRect();
      vp.updateStageRect();
      applySplitRatio(next);
    });
  }

  // Navigation buttons
  $('btnNavBack') && $('btnNavBack').addEventListener('click', () => navigation.navBack(getViewport()));
  $('btnNavForward') && $('btnNavForward').addEventListener('click', () => navigation.navForward(getViewport()));
  $('btnHeaderPrevPage') && $('btnHeaderPrevPage').addEventListener('click', () => commandsModule.commands.execute('nav.prevPage'));
  $('btnHeaderNextPage') && $('btnHeaderNextPage').addEventListener('click', () => commandsModule.commands.execute('nav.nextPage'));
  $('btnPrev') && $('btnPrev').addEventListener('click', () => commandsModule.commands.execute('nav.prevPage'));
  $('btnNext') && $('btnNext').addEventListener('click', () => commandsModule.commands.execute('nav.nextPage'));
  $('btnCanvasPrevPage') && $('btnCanvasPrevPage').addEventListener('click', () => commandsModule.commands.execute('nav.prevPage'));
  $('btnCanvasNextPage') && $('btnCanvasNextPage').addEventListener('click', () => commandsModule.commands.execute('nav.nextPage'));
  $('btnLeftPanePrev') && $('btnLeftPanePrev').addEventListener('click', () => {
    const cur = getViewport() ? getViewport().getActivePageInView('left') : 0;
    navigation.goToPage(cur - 1, 'left', getViewport());
  });
  $('btnLeftPaneNext') && $('btnLeftPaneNext').addEventListener('click', () => {
    const cur = getViewport() ? getViewport().getActivePageInView('left') : 0;
    navigation.goToPage(cur + 1, 'left', getViewport());
  });
  $('btnRightPanePrev') && $('btnRightPanePrev').addEventListener('click', () => {
    const cur = getViewport() ? getViewport().getActivePageInView('right') : 0;
    navigation.goToPage(cur - 1, 'right', getViewport());
  });
  $('btnRightPaneNext') && $('btnRightPaneNext').addEventListener('click', () => {
    const cur = getViewport() ? getViewport().getActivePageInView('right') : 0;
    navigation.goToPage(cur + 1, 'right', getViewport());
  });
  $('btnLeftPanePageJump') && $('btnLeftPanePageJump').addEventListener('click', async () => {
    await focusPaneAndSyncTab('left');
    toolbar.openGoToPageModal();
  });
  $('btnRightPanePageJump') && $('btnRightPanePageJump').addEventListener('click', async () => {
    await focusPaneAndSyncTab('right');
    toolbar.openGoToPageModal();
  });
  $('btnLeftPaneAddPage') && $('btnLeftPaneAddPage').addEventListener('click', async e => {
    await focusPaneAndSyncTab('left');
    if (e.shiftKey) await quickInsertPageWithPrefs('left');
    else openInsertPageModal({ pane: 'left' });
  });
  $('btnRightPaneAddPage') && $('btnRightPaneAddPage').addEventListener('click', async e => {
    await focusPaneAndSyncTab('right');
    if (e.shiftKey) await quickInsertPageWithPrefs('right');
    else openInsertPageModal({ pane: 'right' });
  });
  $('btnRightPaneSwapSplit') && $('btnRightPaneSwapSplit').addEventListener('click', () => {
    commandsModule.commands.execute('view.swapSplitPanes');
  });
  $('btnRightPaneCloseSplit') && $('btnRightPaneCloseSplit').addEventListener('click', () => {
    commandsModule.commands.execute('view.toggleSplit');
  });

  // Split-pane document switcher dropdown (#btnLeftPaneDocPicker / #btnRightPaneDocPicker)
  const splitDocMenu = $('splitPaneDocMenu');
  let _splitDocMenuPane = null;
  const closeSplitDocMenu = () => {
    if (splitDocMenu) splitDocMenu.classList.add('hidden');
    const lb = $('btnLeftPaneDocPicker');
    const rb = $('btnRightPaneDocPicker');
    if (lb) lb.setAttribute('aria-expanded', 'false');
    if (rb) rb.setAttribute('aria-expanded', 'false');
    _splitDocMenuPane = null;
  };
  const openSplitDocMenu = (pane, anchorBtn) => {
    if (!splitDocMenu || !anchorBtn) return;
    if (_splitDocMenuPane === pane && !splitDocMenu.classList.contains('hidden')) {
      closeSplitDocMenu();
      return;
    }
    const tabs = sessions.listTabs();
    const curPaneTab = sessions.getTabForPane(pane);
    const otherPane = pane === 'right' ? 'left' : 'right';
    const otherPaneTab = sessions.getTabForPane(otherPane);

    splitDocMenu.innerHTML = '';
    for (const tab of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isCurrent = !!(curPaneTab && curPaneTab.id === tab.id);
      const isOther = !!(otherPaneTab && otherPaneTab.id === tab.id);
      btn.className = `split-pane-doc-item${isCurrent ? ' is-current' : ''}`;
      btn.setAttribute('role', 'menuitemradio');
      btn.setAttribute('aria-checked', isCurrent ? 'true' : 'false');

      const check = document.createElement('span');
      check.className = 'split-pane-doc-check';
      check.textContent = isCurrent ? '✓' : '';
      btn.appendChild(check);

      const name = document.createElement('span');
      name.className = 'split-pane-doc-name';
      name.textContent = tab.title || 'Untitled';
      name.title = tab.path || tab.title || 'Untitled';
      btn.appendChild(name);

      if (isOther && !isCurrent) {
        const badge = document.createElement('span');
        badge.className = 'split-pane-doc-badge';
        badge.textContent = otherPane === 'left' ? 'Left' : 'Right';
        btn.appendChild(badge);
      } else if (tab.pageInfos && tab.pageInfos.length) {
        const badge = document.createElement('span');
        badge.className = 'split-pane-doc-badge';
        badge.textContent = `${tab.pageInfos.length}p`;
        btn.appendChild(badge);
      }

      btn.addEventListener('click', async () => {
        closeSplitDocMenu();
        const vp = getViewport();
        if (!vp) return;
        sessions.syncActiveTabFromState(vp);
        // Preserve the opposite pane's current tab explicitly so assigning this
        // pane never unintentionally flips the other pane.
        if (otherPaneTab) {
          sessions.setSplitPaneTab(otherPane, otherPaneTab.id, vp);
        }
        sessions.setSplitPaneTab(pane, tab.id, vp);
        await focusPaneAndSyncTab(pane);
        const leftTabNow = sessions.getTabForPane('left');
        const rightTabNow = sessions.getTabForPane('right');
        const ltEl = $('leftPanePageTotal');
        const rtEl = $('rightPanePageTotal');
        if (ltEl) ltEl.textContent = `${(leftTabNow && leftTabNow.pageInfos ? leftTabNow.pageInfos.length : 1) || 1}`;
        if (rtEl) rtEl.textContent = `${(rightTabNow && rightTabNow.pageInfos ? rightTabNow.pageInfos.length : 1) || 1}`;
        if (typeof window.updatePaneHighlights === 'function') {
          window.updatePaneHighlights();
        }
        compositor.invalidateDryPageCache();
        compositor.scheduleFrame({ tiles: true, dry: true });
      });
      splitDocMenu.appendChild(btn);
    }

    const sep = document.createElement('div');
    sep.className = 'split-pane-doc-sep';
    splitDocMenu.appendChild(sep);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'split-pane-doc-item split-pane-doc-action';
    openBtn.setAttribute('role', 'menuitem');
    openBtn.innerHTML = '<span class="split-pane-doc-check">+</span><span class="split-pane-doc-name">Open another PDF…</span>';
    openBtn.addEventListener('click', () => {
      closeSplitDocMenu();
      commandsModule.commands.execute('file.open');
    });
    splitDocMenu.appendChild(openBtn);

    const rect = anchorBtn.getBoundingClientRect();
    splitDocMenu.classList.remove('hidden');
    const menuW = splitDocMenu.offsetWidth || 240;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.left));
    const top = Math.min(window.innerHeight - 80, rect.bottom + 6);
    splitDocMenu.style.left = `${Math.round(left)}px`;
    splitDocMenu.style.top = `${Math.round(top)}px`;
    _splitDocMenuPane = pane;
    const lb = $('btnLeftPaneDocPicker');
    const rb = $('btnRightPaneDocPicker');
    if (lb) lb.setAttribute('aria-expanded', pane === 'left' ? 'true' : 'false');
    if (rb) rb.setAttribute('aria-expanded', pane === 'right' ? 'true' : 'false');
  };
  $('btnLeftPaneDocPicker') && $('btnLeftPaneDocPicker').addEventListener('click', e => {
    e.stopPropagation();
    openSplitDocMenu('left', $('btnLeftPaneDocPicker'));
  });
  $('btnRightPaneDocPicker') && $('btnRightPaneDocPicker').addEventListener('click', e => {
    e.stopPropagation();
    openSplitDocMenu('right', $('btnRightPaneDocPicker'));
  });
  document.addEventListener('pointerdown', e => {
    if (!splitDocMenu || splitDocMenu.classList.contains('hidden')) return;
    const t = /** @type {HTMLElement | null} */ (e.target);
    if (t && (splitDocMenu.contains(t) || t.closest('#btnLeftPaneDocPicker, #btnRightPaneDocPicker'))) return;
    closeSplitDocMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && splitDocMenu && !splitDocMenu.classList.contains('hidden')) {
      e.stopPropagation();
      closeSplitDocMenu();
    }
  });

  // Dual-Pane Cluster Per-Pane Zoom Controls
  $('btnLeftZoomOut') && $('btnLeftZoomOut').addEventListener('click', () => {
    if (getViewport()) {
      const bounds = compositor.paneBounds('left');
      getViewport().zoomOut([bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], 'left');
      emit('zoomChanged', { zoom: getViewport().zoom, pane: 'left' });
    }
  });
  $('btnLeftZoomIn') && $('btnLeftZoomIn').addEventListener('click', () => {
    if (getViewport()) {
      const bounds = compositor.paneBounds('left');
      getViewport().zoomIn([bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], 'left');
      emit('zoomChanged', { zoom: getViewport().zoom, pane: 'left' });
    }
  });
  $('btnLeftZoomFit') && $('btnLeftZoomFit').addEventListener('click', () => {
    if (getViewport()) {
      compositor.updateStageRect();
      navigation.fitPageInPanes(
        getViewport(),
        compositor.getStageRect(),
        state.pageInfos ? state.pageInfos[state.leftSheet || 0] : null,
        getViewport().splitMode && state.pageInfos ? state.pageInfos[state.rightSheet || 0] : null,
        'left'
      );
      emit('zoomChanged', { zoom: getViewport().zoom, pane: 'left' });
    }
  });

  $('btnRightZoomOut') && $('btnRightZoomOut').addEventListener('click', () => {
    if (getViewport()) {
      const bounds = compositor.paneBounds('right');
      getViewport().zoomOut([bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], 'right');
      emit('zoomChanged', { zoom: getViewport().rightZoom, pane: 'right' });
    }
  });

  $('btnRightZoomIn') && $('btnRightZoomIn').addEventListener('click', () => {
    if (getViewport()) {
      const bounds = compositor.paneBounds('right');
      getViewport().zoomIn([bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], 'right');
      emit('zoomChanged', { zoom: getViewport().rightZoom, pane: 'right' });
    }
  });

  $('btnRightZoomFit') && $('btnRightZoomFit').addEventListener('click', () => {
    if (getViewport()) {
      compositor.updateStageRect();
      navigation.fitPageInPanes(
        getViewport(),
        compositor.getStageRect(),
        state.pageInfos ? state.pageInfos[state.leftSheet || 0] : null,
        state.pageInfos ? state.pageInfos[state.rightSheet || 0] : null,
        'right'
      );
      emit('zoomChanged', { zoom: getViewport().rightZoom, pane: 'right' });
    }
  });

  const splitClusterEl = $('splitPageNavCluster');
  if (splitClusterEl) {
    const subclusters = splitClusterEl.querySelectorAll('.pane-nav-subcluster');
    if (subclusters[0]) {
      subclusters[0].addEventListener('click', e => {
        if (/** @type {HTMLElement | null} */ (e.target)?.closest('button')) return;
        state.activePane = 'left';
        state.drawingPane = 'left';
        if (getViewport()) getViewport().activePane = 'left';
        emit('activePaneChanged', { pane: 'left' });
      });
    }
    if (subclusters[1]) {
      subclusters[1].addEventListener('click', e => {
        if (/** @type {HTMLElement | null} */ (e.target)?.closest('button')) return;
        state.activePane = 'right';
        state.drawingPane = 'right';
        if (getViewport()) getViewport().activePane = 'right';
        emit('activePaneChanged', { pane: 'right' });
      });
    }
  }

  $('btnScrollTop') && $('btnScrollTop').addEventListener('click', () => navigation.goToPage(0, navigation.getTargetPane(getViewport()), getViewport()));

  // Custom Zoom
  const applyCustomZoom = () => {
    const input = $input('inputCustomZoom');
    if (!input || !getViewport()) return;
    const val = parseFloat(input.value);
    if (!isNaN(val) && val > 0) {
      const targetZoom = Math.max(0.15, Math.min(10.0, val / 100));
      const pane = (getViewport().splitMode && getViewport().activePane) ? getViewport().activePane : 'left';
      const bounds = compositor.paneBounds(pane);
      getViewport().setZoom(targetZoom, [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2], pane);
      emitZoomChanged(getViewport());
      toolbar.closeZoomMenu();
    }
  };
  $('btnApplyCustomZoom') && $('btnApplyCustomZoom').addEventListener('click', applyCustomZoom);
  $('inputCustomZoom') && $('inputCustomZoom').addEventListener('keydown', e => {
    if (e.key === 'Enter') applyCustomZoom();
  });

  // Smart Ink: hold-to-snap shape recognition
  const smartShapeToggle = $input('cSmartShapeHold');
  if (smartShapeToggle) {
    smartShapeToggle.checked = state.smartShapeHoldEnabled !== false;
    smartShapeToggle.addEventListener('change', () => {
      state.smartShapeHoldEnabled = smartShapeToggle.checked;
      try {
        localStorage.setItem('inkwell.smartShapeHold', smartShapeToggle.checked ? '1' : '0');
      } catch (_) {}
    });
  }

  // Pressure Response Curve (Plan 106 F7)
  const gammaSlider = $input('pressureGammaSlider');
  const gammaValLabel = $('pressureGammaVal');
  const gammaCanvas = $canvas('pressureCurvePreview');
  const renderGammaUI = (gamma) => {
    const g = Math.max(0.4, Math.min(2.4, Number(gamma) || 1.0));
    if (gammaSlider) gammaSlider.value = g.toFixed(2);
    if (gammaValLabel) {
      const tag = Math.abs(g - 1.0) < 0.03 ? 'Linear' : (g < 1.0 ? 'Soft Lift' : 'Firm Control');
      gammaValLabel.textContent = `${g.toFixed(2)}× (${tag})`;
    }
    if (gammaCanvas && typeof gammaCanvas.getContext === 'function') {
      const ctx = gammaCanvas.getContext('2d');
      if (ctx) {
        const w = gammaCanvas.width;
        const h = gammaCanvas.height;
        ctx.clearRect(0, 0, w, h);
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(4, h - 4);
        ctx.lineTo(w - 4, 4);
        ctx.stroke();

        ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--text-main').trim() || '#1b1c1f';
        ctx.lineWidth = 2;
        ctx.beginPath();
        const steps = 24;
        for (let i = 0; i <= steps; i++) {
          const t = i / steps;
          const out = Math.pow(t, g);
          const x = 4 + t * (w - 8);
          const y = (h - 4) - out * (h - 8);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
  };
  if (gammaSlider) {
    renderGammaUI(state.pressureGamma);
    gammaSlider.addEventListener('input', () => {
      const g = Math.max(0.4, Math.min(2.4, parseFloat(gammaSlider.value) || 1.0));
      state.pressureGamma = g;
      renderGammaUI(g);
      try { localStorage.setItem('inkwell.pressureGamma', String(g)); } catch (_) {}
    });
  }
  const btnResetGamma = $('btnResetPressureGamma');
  if (btnResetGamma) {
    btnResetGamma.addEventListener('click', () => {
      state.pressureGamma = 1.0;
      renderGammaUI(1.0);
      try { localStorage.setItem('inkwell.pressureGamma', '1.0'); } catch (_) {}
    });
  }

  // Reopen last document at startup (#cRestoreSession) & Recent files clear
  const restoreToggle = $input('cRestoreSession');
  if (restoreToggle) {
    try { restoreToggle.checked = localStorage.getItem('inkwell.reopenLast') === '1'; } catch (_) {}
    restoreToggle.addEventListener('change', () => {
      try { localStorage.setItem('inkwell.reopenLast', restoreToggle.checked ? '1' : '0'); } catch (_) {}
    });
  }
  const btnClearRecents = $('btnClearRecents');
  if (btnClearRecents) {
    btnClearRecents.addEventListener('click', () => {
      clearRecentFiles();
      toast.showToast('Cleared recent documents list', 'info');
    });
  }

  // Annotation Author Name (#inputAnnotAuthor)
  const annotAuthorInput = $input('inputAnnotAuthor');
  if (annotAuthorInput) {
    annotAuthorInput.value = state.annotAuthor || '';
    const commitAuthor = () => {
      const cleaned = annotAuthorInput.value.trim();
      state.annotAuthor = cleaned;
      try { localStorage.setItem('inkwell.annotAuthor', cleaned); } catch (_) {}
    };
    annotAuthorInput.addEventListener('input', commitAuthor);
    annotAuthorInput.addEventListener('change', commitAuthor);
  }

  // Smart PDF export controls (range filter + flatten)
  const exportRangeMode = $select('exportRangeMode');
  if (exportRangeMode) {
    exportRangeMode.addEventListener('change', () => {
      syncExportCustomInputVisibility();
      const input = $input('exportCustomRangeInput');
      if (input && exportRangeMode.value === 'custom') input.focus();
    });
  }
  const exportConfirmBtn = $('exportConfirmBtn');
  if (exportConfirmBtn) {
    exportConfirmBtn.addEventListener('click', () => { exportWithSelectedOptions(); });
  }
  const exportOrigBtn = $('btnExportOriginalPdf');
  if (exportOrigBtn) {
    exportOrigBtn.addEventListener('click', () => { exportOriginalPdfWithDialog(); });
  }
  const exportPngBtn = $('btnExportPagesPng');
  if (exportPngBtn) {
    exportPngBtn.addEventListener('click', () => { exportPngWithSelectedOptions(); });
  }
  const splitFilesBtn = $('btnSplitPdfFiles');
  if (splitFilesBtn) {
    splitFilesBtn.addEventListener('click', () => { splitPdfWithSelectedOptions(); });
  }
  $('btnWelcomeToolMerge') && $('btnWelcomeToolMerge').addEventListener('click', () => {
    openMergePdfStudio({ includeCurrent: false });
  });
  $('btnWelcomeToolImages') && $('btnWelcomeToolImages').addEventListener('click', () => {
    openImagesToPdfStudio();
  });
  $('btnWelcomeToolSplit') && $('btnWelcomeToolSplit').addEventListener('click', () => {
    pickPdfAndOpenPageStudio('extract');
  });
  $('btnWelcomeToolPng') && $('btnWelcomeToolPng').addEventListener('click', () => {
    pickPdfAndOpenPageStudio('png');
  });
  $('btnHeaderExport') && $('btnHeaderExport').addEventListener('click', refreshExportModal);
  const exportRangeInput = $('exportCustomRangeInput');
  if (exportRangeInput) {
    exportRangeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        exportWithSelectedOptions();
      }
    });
  }

  // External file change guard (cloud sync / other editors)
  const reloadExternalBtn = $('btnReloadExternalPdf');
  if (reloadExternalBtn) {
    reloadExternalBtn.addEventListener('click', () => { reloadExternalPdf(); });
  }
  // No plain dismiss: autosave stays paused until one of the three choices.
  const mergeExternalBtn = $('btnMergeExternal');
  if (mergeExternalBtn) {
    mergeExternalBtn.addEventListener('click', () => { mergeExternal(); });
  }
  bindMergeUi();

  const keepMineBtn = $('btnKeepMineExternal');
  if (keepMineBtn) {
    keepMineBtn.addEventListener('click', () => { keepMineExternal(); });
  }
  const saveCopyBtn = $('btnSaveCopyExternal');
  if (saveCopyBtn) {
    saveCopyBtn.addEventListener('click', () => { saveCopyExternal(); });
  }
  const btnUnlockEncryptedPdf = $('btnUnlockEncryptedPdf');
  if (btnUnlockEncryptedPdf) {
    btnUnlockEncryptedPdf.addEventListener('click', () => { unlockActiveEncryptedDocument(); });
  }
  const btnSaveProtectedPdf = $('btnSaveProtectedPdf');
  if (btnSaveProtectedPdf) {
    btnSaveProtectedPdf.addEventListener('click', () => { saveActiveProtectedCopy(); });
  }
  const btnDismissEncryptedBanner = $('btnDismissEncryptedBanner');
  if (btnDismissEncryptedBanner) {
    btnDismissEncryptedBanner.addEventListener('click', () => {
      const b = $('encryptedPdfBanner');
      if (b) b.classList.add('hidden');
    });
  }
  on('tabsChanged', () => {
    const tab = sessions.getActiveTab();
    const b = $('encryptedPdfBanner');
    if (b) b.classList.toggle('hidden', !(tab && tab.sidecarState === 'locked_encrypted' && state.inkLocked));
  });
  window.addEventListener('focus', () => { checkForExternalChanges(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkForExternalChanges();
  });
  // Cloud clients can rewrite the file while the window stays focused, so poll
  // a cheap metadata stamp every 30 s (skipped while hidden or saving).
  if (typeof setInterval === 'function') {
    setInterval(() => { checkForExternalChanges(); }, 30000);
  }

  // Autosave on/off (Plan 090: timing comes from the backend FlushPolicy)
  const selAutosave = $select('selectAutosaveDelay');
  if (selAutosave) {
    selAutosave.value = state.autosaveEnabled ? 'on' : 'off';
    selAutosave.addEventListener('change', () => {
      setAutosaveEnabled(selAutosave.value !== 'off');
      toolbar.updateSaveStatusUI(state.isSaving ? 'saving' : (state.isDirty ? 'dirty' : 'saved'));
    });
  }

  // Modals & Popovers
  $('btnCmdPalette') && $('btnCmdPalette').addEventListener('click', () => commandPalette.openCommandPalette());
  $('btnMorePalette') && $('btnMorePalette').addEventListener('click', () => {
    $('moreOptionsMenu') && $('moreOptionsMenu').classList.add('hidden');
    commandPalette.openCommandPalette();
  });
  $('btnMoreFullscreen') && $('btnMoreFullscreen').addEventListener('click', () => {
    $('moreOptionsMenu') && $('moreOptionsMenu').classList.add('hidden');
    toolbar.toggleFullscreen();
  });

  $('btnMoreAddPage') && $('btnMoreAddPage').addEventListener('click', () => {
    $('moreOptionsMenu') && $('moreOptionsMenu').classList.add('hidden');
    openInsertPageModal();
  });
  $('btnHeaderAddPage') && $('btnHeaderAddPage').addEventListener('click', e => {
    if (e.shiftKey) quickInsertPageWithPrefs();
    else openInsertPageModal();
  });
  $('btnAddPage') && $('btnAddPage').addEventListener('click', () => openInsertPageModal());
  $('btnCloseInsertPageModal') && $('btnCloseInsertPageModal').addEventListener('click', closeInsertPageModal);
  $('btnCancelInsertPage') && $('btnCancelInsertPage').addEventListener('click', closeInsertPageModal);
  $('insertPageModal') && $('insertPageModal').addEventListener('click', e => {
    if (e.target === $('insertPageModal')) closeInsertPageModal();
  });

  $('insertPageForm') && $('insertPageForm').addEventListener('submit', async e => {
    e.preventDefault();
    const mode = getModalMode();
    const targetPane = getModalTargetPane();
    const setup = readCurrentPageSetup();
    closeInsertPageModal();

    if (mode === 'new-note') {
      savePageSetupPrefs({
        newNoteSize: setup.size,
        customW: setup.customW,
        customH: setup.customH,
        orientation: setup.orientation,
        pattern: setup.pattern,
        paper: setup.paper,
        customHex: setup.customHex,
        spacingMode: setup.spacingMode,
      });
      const { width, height } = resolvePageDimensions(setup, null);
      await createNewWhiteboard({
        widthPt: width,
        heightPt: height,
        template: setup.templateSpec,
      });
      return;
    }

    savePageSetupPrefs({
      position: setup.position,
      size: setup.size,
      customW: setup.customW,
      customH: setup.customH,
      orientation: setup.orientation,
      pattern: setup.pattern,
      paper: setup.paper,
      customHex: setup.customHex,
      spacingMode: setup.spacingMode,
    });
    await executeInsertPageWithSetup(setup, targetPane);
  });

  // Go To Page form
  $('goToPageForm') && $('goToPageForm').addEventListener('submit', e => {
    e.preventDefault();
    toolbar.closeGoToPageModal();
    const input = $input('goToPageInput');
    const val = input ? parseInt(input.value, 10) : 1;
    if (!isNaN(val) && val >= 1) {
      navigation.goToPage(val - 1, navigation.getTargetPane(getViewport()), getViewport());
    }
  });
  $('btnJumpFirstPage') && $('btnJumpFirstPage').addEventListener('click', () => {
    toolbar.closeGoToPageModal();
    navigation.goToPage(0, navigation.getTargetPane(getViewport()), getViewport());
  });
  $('btnJumpLastPage') && $('btnJumpLastPage').addEventListener('click', () => {
    toolbar.closeGoToPageModal();
    if (state.pageInfos && state.pageInfos.length) {
      navigation.goToPage(state.pageInfos.length - 1, navigation.getTargetPane(getViewport()), getViewport());
    }
  });

  // Clear current page ink
  const clearInk = () => {
    const activeSheet = getViewport() ? getViewport().getActivePageInView(state.drawingPane || 'left') : 0;
    const removed = documentOps.clearPageInk(activeSheet);
    if (!removed || removed.length === 0) {
      toast.showToast(`Page ${activeSheet + 1} has no ink to clear`, 'info');
      return;
    }
    for (const s of removed) {
      if (s && s.id) {
        ipc.deleteStroke(s.id).catch(err => {
          console.warn('[inkwell/ui] clearPageInk deleteStroke failed:', err);
          warnDurability('Change journal unavailable — cleared ink may return after a crash');
        });
      }
    }
    compositor.redrawAll();
    toast.showToast(`Cleared ink on page ${activeSheet + 1}`, 'info', {
      actions: [
        {
          label: 'Undo',
          onClick: () => commandsModule.commands.execute('edit.undo'),
        },
      ],
    });
  };
  $('btnMoreClearInk') && $('btnMoreClearInk').addEventListener('click', () => {
    $('moreOptionsMenu') && $('moreOptionsMenu').classList.add('hidden');
    clearInk();
  });
  $('btnMoreCompactPdf') && $('btnMoreCompactPdf').addEventListener('click', () => {
    $('moreOptionsMenu') && $('moreOptionsMenu').classList.add('hidden');
    commandsModule.commands.execute('file.compactPdf');
  });

  // Wire Pointer Coalescing preference (#cCoalesced)
  const coalescedToggle = $input('cCoalesced');
  if (coalescedToggle) {
    try {
      const saved = localStorage.getItem('inkwell.useCoalescedEvents');
      state.useCoalescedEvents = saved === null ? true : saved !== 'false';
    } catch (_) {
      state.useCoalescedEvents = true;
    }
    coalescedToggle.checked = state.useCoalescedEvents !== false;
    coalescedToggle.addEventListener('change', () => {
      state.useCoalescedEvents = !!coalescedToggle.checked;
      try { localStorage.setItem('inkwell.useCoalescedEvents', String(state.useCoalescedEvents)); } catch (_) {}
    });
  }

  // Wire Default Template for New Pages preference (#selectDefaultTemplate)
  const defaultTplSel = $select('selectDefaultTemplate');
  if (defaultTplSel) {
    const savedPrefs = getSavedPageSetupPrefs();
    if (savedPrefs && savedPrefs.pattern) {
      defaultTplSel.value = savedPrefs.pattern;
    }
    defaultTplSel.addEventListener('change', () => {
      savePageSetupPrefs({ pattern: defaultTplSel.value || 'blank' });
    });
  }
  $('btnDocInfoClearInk') && $('btnDocInfoClearInk').addEventListener('click', clearInk);
  $('btnDocInfoExport') && $('btnDocInfoExport').addEventListener('click', () => commandsModule.commands.execute('file.save'));
  $('btnDocInfoSaveAs') && $('btnDocInfoSaveAs').addEventListener('click', () => commandsModule.commands.execute('file.saveAs'));
  $('btnDocInfoPrint') && $('btnDocInfoPrint').addEventListener('click', () => commandsModule.commands.execute('doc.print'));
  $('btnDocInfoClose') && $('btnDocInfoClose').addEventListener('click', () => commandsModule.commands.execute('file.close'));
  $('btnDocInfoReveal') && $('btnDocInfoReveal').addEventListener('click', () => commandsModule.commands.execute('file.reveal'));
  $('btnDocInfoInsertPage') && $('btnDocInfoInsertPage').addEventListener('click', () => openInsertPageModal());
  $('btnDocInfoNewWhiteboard') && $('btnDocInfoNewWhiteboard').addEventListener('click', () => openNewNoteModal());

  // Text selection popover actions
  $('btnTextCopy') && $('btnTextCopy').addEventListener('click', () => {
    textSelection.copySelectedPdfText();
    const pop = $('textSelectionPopover');
    if (pop) pop.classList.add('hidden');
  });

  function applyTextSelectionMarkup(mode) {
    if (!state.textSelection || !state.textSelection.rects || !state.textSelection.rects.length) return;
    const createdStrokes = [];
    const timestamp = Date.now();

    for (let i = 0; i < state.textSelection.rects.length; i++) {
      const r = state.textSelection.rects[i];
      if (!r || !r.rect) continue;
      const [x0, y0, x1, y1] = r.rect;
      const lineH = Math.max(8, y1 - y0);
      const sheet = r.sheet !== undefined ? r.sheet : (state.textSelection.sheet || 0);

      let kind = 'pen';
      let rgb = [0.94, 0.27, 0.27];
      let base_width = 2.0;
      let y = (y0 + y1) / 2;

      let points = [];
      if (mode === 'highlight') {
        kind = 'highlighter';
        rgb = state.highlighterColor || [0.98, 0.88, 0.15];
        base_width = lineH;
        y = (y0 + y1) / 2;
        points = [
          { x: x0, y, p: 0.8, w: base_width },
          { x: x1, y, p: 0.8, w: base_width }
        ];
      } else if (mode === 'underline') {
        kind = 'pen';
        rgb = state.penColor || [0.94, 0.27, 0.27];
        base_width = Math.max(1.5, lineH * 0.08);
        y = y1 - 1;
        points = [
          { x: x0, y, p: 0.8, w: base_width },
          { x: x1, y, p: 0.8, w: base_width }
        ];
      } else if (mode === 'strikethrough') {
        kind = 'pen';
        rgb = state.penColor || [0.94, 0.27, 0.27];
        base_width = Math.max(1.5, lineH * 0.08);
        y = (y0 + y1) / 2;
        points = [
          { x: x0, y, p: 0.8, w: base_width },
          { x: x1, y, p: 0.8, w: base_width }
        ];
      }

      const stroke = {
        id: `markup_${mode}_${timestamp}_${i}_${Math.random().toString(36).substring(2, 7)}`,
        sheet,
        kind,
        rgb,
        base_width,
        points,
        textMarkup: {
          kind: mode === 'strikethrough' ? 'strikeout' : mode,
          rect: [x0, y0, x1, y1],
        },
        deleted: false
      };
      if (window.Ink && typeof window.Ink.computeStrokeBbox === 'function') {
        stroke.bbox = window.Ink.computeStrokeBbox(stroke.points, stroke.base_width);
      }
      createdStrokes.push(stroke);
    }

    if (createdStrokes.length) {
      documentOps.addObjectsBatch({ strokes: createdStrokes });
      textSelection.clearTextSelection();
      const pop = $('textSelectionPopover');
      if (pop) pop.classList.add('hidden');
      compositor.redrawAll();
    }
  }
  window.applyTextSelectionMarkup = applyTextSelectionMarkup;

  $('btnTextHighlight') && $('btnTextHighlight').addEventListener('click', () => applyTextSelectionMarkup('highlight'));
  $('btnTextUnderline') && $('btnTextUnderline').addEventListener('click', () => applyTextSelectionMarkup('underline'));
  $('btnTextStrikethrough') && $('btnTextStrikethrough').addEventListener('click', () => applyTextSelectionMarkup('strikethrough'));

  $('btnTextSearch') && $('btnTextSearch').addEventListener('click', () => {
    const text = state.selectedTextString || (state.textSelection && state.textSelection.text);
    // Clear the selection (search hits take over the highlighting): opening
    // the drawer resizes the stage, and the viewport callback would otherwise
    // re-show the popover this click dismissed.
    textSelection.clearTextSelection();
    compositor.redrawAll();
    if (text) {
      drawers.openSearchWithQuery(text.trim());
    }
  });

  $('btnHeaderFind') && $('btnHeaderFind').addEventListener('click', () => {
    drawers.openDrawer('search');
    const input = $('drawerSearchInput');
    if (input) input.focus();
  });

  // Sticky note inline text editor
  const textarea = $('inlineTextarea');
  if (textarea) {
    textarea.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        textTool.cancelEditing();
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        textTool.commitEditing();
      }
    });
    textarea.addEventListener('blur', () => {
      textTool.commitEditing();
    });
  }

  const tb = $('inlineTextToolbar');
  if (tb) {
    tb.addEventListener('mousedown', (e) => e.preventDefault());
    tb.addEventListener('pointerdown', (e) => e.preventDefault());
  }

  // Drag and Drop PDF
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', async e => {
    e.preventDefault();
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;

    if (file.name.toLowerCase().endsWith('.pdf')) {
      await openPickedOrDroppedPdf(file, 'Failed to open dropped PDF');
      return;
    }

    if (file.type && file.type.startsWith('image/')) {
      try {
        const activeSheet = getViewport() ? getViewport().getActivePageInView(state.drawingPane || 'left') : 0;
        let targetPagePt = null;
        if (getViewport()) {
          const pl = getViewport().getPageLayout(activeSheet);
          if (pl) {
            const [wx, wy] = getViewport().screenToWorld(e.clientX, e.clientY, state.drawingPane || 'left');
            targetPagePt = { px: wx - pl.x, py: wy - pl.y };
          }
        }
        const dataUrl = await clipboard.blobToDataUrl(file);
        if (dataUrl) {
          const pastedImg = await clipboard.pasteImageDataUrl(dataUrl, activeSheet, targetPagePt);
          if (pastedImg) {
            compositor.redrawAll();
            toast.showToast('Pasted dropped image', 'info');
          }
        }
      } catch (err) {
        console.warn('[inkwell/main] Failed to paste dropped image:', err);
      }
    }
  });

  // Per-document view state persistence (debounced)
  let _viewSaveTimer = null;
  const scheduleViewStateSave = () => {
    if (_viewSaveTimer) clearTimeout(_viewSaveTimer);
    _viewSaveTimer = setTimeout(() => {
      _viewSaveTimer = null;
      saveCurrentDocViewState();
    }, 250);
  };
  on('pageChanged', scheduleViewStateSave);
  on('zoomChanged', scheduleViewStateSave);
  window.addEventListener('beforeunload', () => saveCurrentDocViewState());

  // Modal focus trapping and backdrop dismissal
  initModalFocusTrap();
  initLassoSelectionPopover();
}

/** Append an infinite canvas page (Plan 097) and go to it. */
export async function addCanvasPage() {
  try {
    const info = await ipc.addCanvasPage();
    if (!info) return null;
    const index = (state.pageInfos || []).length;
    const pageInfo = { ...info, page_index: index };
    documentOps.insertPageAtIndex(index, pageInfo, { recordHistory: true });
    if (getViewport()) sessions.updateActiveDocumentLayout(getViewport(), state.pageInfos);
    sessions.syncActiveTabFromState(getViewport());
    navigation.goToPage(index, navigation.getTargetPane(getViewport()), getViewport());
    drawers.renderThumbnails();
    compositor.scheduleRedrawTiles();
    compositor.redrawAll();
    toast.showToast('Added a canvas page: it grows as you draw near its edges, and saves as ordinary pages any PDF reader shows.', 'success');
    return info;
  } catch (err) {
    const msg = friendlyError(err);
    if (msg) toast.showToast('Failed to add a canvas page: ' + msg, 'error');
    return null;
  }
}

/**
 * Grow a canvas page by a tile when ink comes within a margin of its right or
 * bottom edge, so there is always room to keep drawing.
 */
export function growCanvasForBounds(sheet, bbox) {
  const pi = state.pageInfos && state.pageInfos[sheet];
  if (!pi || !pi.canvas || !bbox) return false;
  const margin = 200;
  let grew = false;
  while (bbox[2] > pi.width_pt - margin) { pi.width_pt += 595; grew = true; }
  while (bbox[3] > pi.height_pt - margin) { pi.height_pt += 842; grew = true; }
  if (grew && getViewport()) {
    sessions.updateActiveDocumentLayout(getViewport(), state.pageInfos);
    compositor.scheduleRedrawTiles();
    compositor.scheduleRedrawAll();
  }
  return grew;
}
