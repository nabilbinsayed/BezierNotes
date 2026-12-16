/* ============================================================================
 * ui/drawers.js — Navigation Slide-Out Panels & Rail Buttons (Barrel Facade)
 * Renders Thumbnails, Table of Contents, Bookmarks, Layers, and Search Panels.
 * ========================================================================== */

export { setGoToPageCallback } from './drawers/shared.js';

export {
  initDrawers,
  openDrawer,
  closeDrawer,
  toggleDrawer,
  openSearchWithQuery,
} from './drawers/shell.js';

export {
  updateHardwareDiagnosticsUI,
  renderDocInfo,
} from './drawers/doc-info.js';

export { renderBookmarks } from './drawers/bookmarks.js';

export {
  confirmDeletePageDialog,
  drawThumbnailCanvas,
  refreshThumbnailBadges,
  updateThumbnailActiveCards,
  renderThumbnails,
} from './drawers/thumbnails.js';

export { renderOutline } from './drawers/outline.js';

export {
  focusSearchMatch,
  nextSearchMatch,
  prevSearchMatch,
  resetSearchUI,
  executeSearch,
  buildSearchRects,
  renderSearchResults,
} from './drawers/search.js';

export { renderLayers } from './drawers/layers.js';
export { renderPdfToolsDrawer } from './drawers/pdf-tools.js';
