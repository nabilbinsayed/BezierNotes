/* ============================================================================
 * ui/drawers/doc-info.js — Document Info & Hardware Diagnostics Drawer
 * ========================================================================== */

import { state, $ } from '../../core/state.js';
import * as ipc from '../../core/ipc.js';

let _diagElements = null;

export function updateHardwareDiagnosticsUI(diag) {
  if (!diag) return;

  const modal = $('settingsModal');
  const isSettingsVisible = (modal && !modal.classList.contains('hidden')) || state.activeDrawer === 'settings' || state.activeDrawer === 'docinfo';
  if (!isSettingsVisible) return;

  if (!_diagElements) {
    _diagElements = {
      pointerType: $('diagPointerType'),
      pressureSource: $('diagPressureSource'),
      activeDevice: $('diagActiveDevice'),
      livePressure: $('diagLivePressure'),
      tilt: $('stylusTiltReadout'),
    };
  }

  if (_diagElements.pointerType) {
    _diagElements.pointerType.textContent = diag.pointerType === 'pen'
      ? 'Stylus Pen'
      : (diag.pointerType === 'eraser' ? 'Stylus Eraser' : 'Mouse / Trackpad');
  }
  if (_diagElements.pressureSource) {
    if (diag.pressureSource === 'native') {
      if (state.nativeStylusBackend === 'gtk') {
        const backendPath = (diag.device && diag.device.path) || state.nativeStylusPath || 'GTK3';
        _diagElements.pressureSource.textContent = `Native Linux (${backendPath})`;
      } else {
        _diagElements.pressureSource.textContent = 'Native Linux (evdev)';
      }
      _diagElements.pressureSource.className = 'diag-badge green';
    } else if (diag.pressureSource === 'browser') {
      _diagElements.pressureSource.textContent = 'Browser (PointerEvent)';
      _diagElements.pressureSource.className = 'diag-badge';
    } else if (diag.pressureSource === 'permission_denied') {
      _diagElements.pressureSource.textContent = 'Needs input group';
      _diagElements.pressureSource.className = 'diag-badge';
    } else {
      _diagElements.pressureSource.textContent = 'Fallback (0.5)';
      _diagElements.pressureSource.className = 'diag-badge';
    }
  }
  if (_diagElements.activeDevice && diag.device) {
    _diagElements.activeDevice.textContent = `${diag.device.name || 'Device'} (${diag.device.path || ''})`;
    _diagElements.activeDevice.title = `${diag.device.name || ''} at ${diag.device.path || ''}`;
  }
  if (_diagElements.livePressure && diag.pressure != null) {
    _diagElements.livePressure.textContent = Number(diag.pressure).toFixed(2);
  }
  if (_diagElements.tilt) {
    const tx = Math.round(Number(diag.tiltX ?? state.stylusTiltX ?? 0) || 0);
    const ty = Math.round(Number(diag.tiltY ?? state.stylusTiltY ?? 0) || 0);
    _diagElements.tilt.textContent = `${tx}°, ${ty}°`;
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function renderDocInfo() {
  const titleEl = $('docInfoTitle');
  if (titleEl) {
    titleEl.textContent = state.currentDocTitle || (state.currentDocPath ? state.currentDocPath.split(/[\\/]/).pop() : 'Untitled.pdf');
  }

  const statPages = $('docStatPages');
  if (statPages) {
    statPages.textContent = String((state.pageInfos && state.pageInfos.length) || 1);
  }

  const statStrokes = $('docStatStrokes');
  if (statStrokes) {
    const activeStrokes = (state.strokes || []).filter(s => !s.deleted).length;
    statStrokes.textContent = String(activeStrokes);
  }

  const curPage = state.leftSheet != null ? state.leftSheet : 0;
  const statCurPage = $('docStatCurrentPage');
  if (statCurPage) {
    statCurPage.textContent = `Page ${curPage + 1}`;
  }

  const statDims = $('docStatDimensions');
  if (statDims) {
    const pi = state.pageInfos && state.pageInfos[curPage];
    if (pi && pi.width_pt && pi.height_pt) {
      statDims.textContent = `${Math.round(pi.width_pt)} × ${Math.round(pi.height_pt)} pt`;
    } else {
      statDims.textContent = 'A4 Portrait';
    }
  }

  const statNotesShapes = $('docStatNotesShapes');
  if (statNotesShapes) {
    const shapeCount = (state.strokes || []).filter(s => !s.deleted && s.shape).length;
    const textCount = (state.textObjects || []).filter(t => !t.deleted && (t.text || '').trim().length > 0).length;
    const imgCount = (state.images || []).filter(im => !im.deleted && !String(im.id || '').startsWith('template_bg_') && !String(im.id || '').startsWith('img_template_bg_')).length;
    statNotesShapes.textContent = `${shapeCount} / ${textCount}` + (imgCount > 0 ? ` (+${imgCount} img)` : '');
  }

  const pathRow = $('docInfoPathRow');
  const pathText = $('docInfoPathText');
  if (pathRow && pathText) {
    if (state.currentDocPath) {
      pathText.textContent = state.currentDocPath;
      pathText.title = state.currentDocPath;
      pathRow.classList.remove('hidden');
    } else {
      pathRow.classList.add('hidden');
    }
  }

  const statSize = $('docStatFileSize');
  if (ipc.getInvoke()) {
    const gen = state.docGeneration;
    ipc.getDocumentInfo().then(info => {
      if (!info || state.docGeneration !== gen) return;
      if (statSize) {
        const ver = info.pdf_version ? ` (PDF ${info.pdf_version})` : '';
        statSize.textContent = formatBytes(info.file_size_bytes) + ver;
      }
      if (statPages && typeof info.pages === 'number') {
        statPages.textContent = String(info.pages);
      }
      if (pathRow && pathText && info.file_path && !state.currentDocPath) {
        pathText.textContent = info.file_path;
        pathText.title = info.file_path;
        pathRow.classList.remove('hidden');
      }
    }).catch(() => {});
  } else if (statSize) {
    statSize.textContent = 'Browser Session';
  }

  // Update hardware telemetry badge defaults if not yet emitted
  const diagPointer = $('diagPointerType');
  if (diagPointer && (!diagPointer.textContent || diagPointer.textContent === 'Scanning...')) {
    diagPointer.textContent = state.lastPointerType ? (state.lastPointerType.charAt(0).toUpperCase() + state.lastPointerType.slice(1)) : 'Mouse / Trackpad';
  }

  const diagDevice = $('diagActiveDevice');
  if (diagDevice && (!diagDevice.textContent || diagDevice.textContent === 'Scanning...')) {
    diagDevice.textContent = navigator.userAgentData?.platform || navigator.platform || 'Desktop Host';
  }
}
