/* ============================================================================
 * ui/drawers/shell.js — Navigation Drawer Shell, Rail & Open/Close Lifecycle
 * ========================================================================== */

import { state, $, $input, emit, on } from '../../core/state.js';
import * as annotations from '../../workspace/annotations.js';
import { openSettingsModal } from '../toolbar.js';
import { updateHardwareDiagnosticsUI, renderDocInfo } from './doc-info.js';
import { bindBookmarkEvents, renderBookmarks } from './bookmarks.js';
import { renderThumbnails, releaseThumbnailBuffers } from './thumbnails.js';
import { renderOutline } from './outline.js';
import { bindSearchEvents, executeSearch } from './search.js';
import { bindLayerEvents, renderLayers } from './layers.js';
import { bindPdfToolsDrawerEvents, renderPdfToolsDrawer } from './pdf-tools.js';

export function initDrawers() {
  bindRailButtons();
  bindMoreMenu();
  bindSearchEvents();
  bindBookmarkEvents();
  bindLayerEvents();
  bindPdfToolsDrawerEvents();
  on('documentChanged', () => {
    if (state.activeDrawer === 'pdftools') renderPdfToolsDrawer();
  });
  on('pageChanged', () => {
    if (state.activeDrawer === 'pdftools') renderPdfToolsDrawer();
  });
  on('activePaneChanged', () => {
    if (state.activeDrawer === 'pdftools') renderPdfToolsDrawer();
  });
  on('activePagesChanged', () => {
    if (state.activeDrawer === 'pdftools') renderPdfToolsDrawer();
  });
}

function bindRailButtons() {
  $('btnRailThumbnails') && $('btnRailThumbnails').addEventListener('click', () => toggleDrawer('thumbnails'));
  $('btnRailOutline') && $('btnRailOutline').addEventListener('click', () => toggleDrawer('outline'));
  $('btnRailSearch') && $('btnRailSearch').addEventListener('click', () => toggleDrawer('search'));
  $('btnRailBookmarks') && $('btnRailBookmarks').addEventListener('click', () => toggleDrawer('bookmarks'));
  $('btnRailAnnotations') && $('btnRailAnnotations').addEventListener('click', () => toggleDrawer('annotations'));
  $('btnRailLayers') && $('btnRailLayers').addEventListener('click', () => toggleDrawer('layers'));
  $('btnRailPdfTools') && $('btnRailPdfTools').addEventListener('click', () => toggleDrawer('pdftools'));
  $('btnRailDocInfo') && $('btnRailDocInfo').addEventListener('click', () => toggleDrawer('docinfo'));
  $('btnRailSettings') && $('btnRailSettings').addEventListener('click', () => {
    if ($('settingsModal')) openSettingsModal();
    else toggleDrawer('settings');
  });
  $('btnCloseDrawer') && $('btnCloseDrawer').addEventListener('click', () => closeDrawer());

  $('btnToggleSidebar') && $('btnToggleSidebar').addEventListener('click', () => toggleDrawer('thumbnails'));

  // Listen for hardware diagnostics events
  on('hardwareDiagnostics', payload => updateHardwareDiagnosticsUI(payload));
}

function bindMoreMenu() {
  const btnMore = $('btnRailMore');
  const menu = $('moreOptionsMenu');
  if (btnMore && menu) {
    // Portal #moreOptionsMenu to document.body so it escapes #navRail's
    // z-index: 30 stacking context and never paints behind #welcomeDropzone
    // or a left-docked floating toolbar.
    if (menu.parentElement !== document.body) {
      document.body.appendChild(menu);
    }
    const positionMenu = () => {
      const r = btnMore.getBoundingClientRect();
      const left = Math.round(r.right + 6);
      menu.style.left = `${left}px`;
      menu.style.top = '0px';
      const menuH = menu.offsetHeight || 320;
      const maxTop = Math.max(8, window.innerHeight - menuH - 12);
      const top = Math.max(8, Math.min(maxTop, Math.round(r.top)));
      menu.style.top = `${top}px`;
    };
    const closeMenu = () => {
      menu.classList.add('hidden');
      btnMore.setAttribute('aria-expanded', 'false');
    };
    btnMore.addEventListener('click', e => {
      e.stopPropagation();
      const opening = menu.classList.contains('hidden');
      menu.classList.toggle('hidden');
      btnMore.setAttribute('aria-expanded', opening ? 'true' : 'false');
      if (opening) positionMenu();
    });

    document.addEventListener('click', e => {
      const target = /** @type {HTMLElement | null} */ (e.target);
      if (!target?.closest('#moreOptionsMenu') && !target?.closest('#btnRailMore')) {
        closeMenu();
      }
    });
    window.addEventListener('resize', () => {
      if (!menu.classList.contains('hidden')) positionMenu();
    });
  }
}

export function openDrawer(drawerName) {
  const drawer = $('navDrawer');
  if (!drawer) return;

  state.activeDrawer = drawerName;
  drawer.classList.remove('hidden');

  // Highlight active rail button (preserving split button state)
  document.querySelectorAll('.rail-btn').forEach(btn => {
    if (btn.id !== 'btnRailSplit') btn.classList.remove('active');
  });

  const btnMap = {
    thumbnails: $('btnRailThumbnails'),
    outline: $('btnRailOutline'),
    search: $('btnRailSearch'),
    bookmarks: $('btnRailBookmarks'),
    annotations: $('btnRailAnnotations'),
    layers: $('btnRailLayers'),
    pdftools: $('btnRailPdfTools'),
    docinfo: $('btnRailDocInfo'),
  };

  const activeBtn = btnMap[drawerName] || $(`btnRail${drawerName.charAt(0).toUpperCase() + drawerName.slice(1)}`);
  if (activeBtn) activeBtn.classList.add('active');

  // Show corresponding drawer pane
  document.querySelectorAll('.drawer-content').forEach(view => view.classList.add('hidden'));
  const targetId = drawerName === 'docinfo'
    ? 'drawerDocInfo'
    : (drawerName === 'pdftools' ? 'drawerPdfTools' : `drawer${drawerName.charAt(0).toUpperCase() + drawerName.slice(1)}`);
  const targetView = $(`drawerView_${drawerName}`) || $(targetId);
  if (targetView) targetView.classList.remove('hidden');

  const titleEl = $('drawerTitle');
  if (titleEl) {
    const titles = {
      thumbnails: 'Thumbnails',
      outline: 'Document Outline',
      search: 'Search in Document',
      bookmarks: 'Bookmarks',
      docinfo: 'Document Details',
      annotations: 'Annotations & Review',
      layers: 'Layers',
      pdftools: 'PDF Tools',
      settings: 'Preferences',
    };
    titleEl.textContent = titles[drawerName] || drawerName;
  }

  if (drawerName === 'thumbnails') renderThumbnails();
  else if (drawerName === 'outline') renderOutline();
  else if (drawerName === 'bookmarks') renderBookmarks();
  else if (drawerName === 'docinfo') renderDocInfo();
  else if (drawerName === 'annotations') annotations.renderAnnotations();
  else if (drawerName === 'layers') renderLayers();
  else if (drawerName === 'pdftools') renderPdfToolsDrawer();

  emit('drawerOpened', { drawer: drawerName });
}

export function closeDrawer() {
  const wasThumbs = state.activeDrawer === 'thumbnails';
  const drawer = $('navDrawer');
  if (drawer) drawer.classList.add('hidden');
  state.activeDrawer = null;
  document.querySelectorAll('.rail-btn').forEach(btn => {
    if (btn.id !== 'btnRailSplit') btn.classList.remove('active');
  });
  if (wasThumbs) releaseThumbnailBuffers();
  emit('drawerClosed', {});
}

export function toggleDrawer(drawerName) {
  if (state.activeDrawer === drawerName) {
    closeDrawer();
  } else {
    openDrawer(drawerName);
  }
}

export function openSearchWithQuery(query) {
  openDrawer('search');
  const input = $input('drawerSearchInput');
  if (input) {
    input.value = query;
    executeSearch();
  }
}
