/* ============================================================================
 * ui/drawers/shared.js — Shared Drawer Navigation Callback & Pane Helpers
 * ========================================================================== */

import { state } from '../../core/state.js';

let _goToPageCallback = null;

export function getTargetNavPane() {
  return (state.splitMode && (state.activePane === 'right' || state.drawingPane === 'right')) ? 'right' : 'left';
}

export function setGoToPageCallback(cb) {
  _goToPageCallback = cb;
}

export function getGoToPageCallback() {
  return _goToPageCallback;
}
