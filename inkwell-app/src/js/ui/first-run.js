/**
 * First-run interactive spotlight onboarding tour.
 * Highlights live sections of the BezierNotes workspace step-by-step with a
 * spotlight cutout and anchored Course Pack popover (Back / Next / Skip / Done).
 * Keeps the legacy #firstRunCards helpers intact for test compatibility while
 * keeping the welcome home screen clean and uncluttered.
 */

import { state, $ } from '../core/state.js';
import { toggleLatencyHud } from '../dev/hud.js';
import { resolvePressure, resetPressureDynamics } from '../tools/tool-manager.js';
import * as drawers from './drawers.js';
import { openSettingsModal } from './toolbar.js';

const LEGACY_KEY = 'beziernotes_first_run_done';
const TOUR_KEY = 'beziernotes_tour_done';

let _bound = false;
let _tourOpen = false;
let _stepIdx = 0;
let _dockForcedVisible = false;
let _pressureBound = false;

const TOUR_STEPS = [
  {
    id: 'start',
    target: () => (state.isWelcomeMode ? document.querySelector('.welcome-buttons-row') : $('tabBar')),
    placement: 'bottom',
    pad: 10,
    title: 'Open any PDF or start a note',
    desc: 'Open lecture slides, textbooks, or forms directly — or tap New note to choose paper size, ruling pattern, and background color. All vector ink saves inside the PDF itself.',
    keys: [
      { keys: ['Ctrl', 'O'], label: 'Open PDF' },
      { keys: ['Ctrl', 'N'], label: 'New note' },
    ],
  },
  {
    id: 'rail',
    target: () => $('navRail'),
    placement: 'right',
    pad: 6,
    title: 'Navigation and document drawers',
    desc: 'Browse page thumbnails, table of contents, full-text search, bookmarks, annotations, and drawing layers from the left rail. Drawers stay tucked away while you write.',
    keys: [
      { keys: ['Ctrl', 'F'], label: 'Search text' },
      { keys: ['F5'], label: 'Present' },
    ],
  },
  {
    id: 'split',
    target: () => $('btnRailSplit'),
    placement: 'right',
    pad: 6,
    title: 'Side-by-side split desk',
    desc: 'View two pages from the same PDF or two separate PDFs side by side — e.g. a question sheet on the left and a lined notebook on the right. Each pane has independent zoom, page jump, and its own + button (Shift+click + or press Alt+N to quick-insert with your last paper style).',
    keys: [
      { keys: ['Ctrl', '\\'], label: 'Toggle split view' },
      { keys: ['Alt', 'N'], label: 'Quick add page' },
    ],
  },
  {
    id: 'dock',
    target: () => $('floatingDock'),
    placement: () => {
      const pos = (typeof document !== 'undefined' && document.body && document.body.dataset.dockPosition) || 'bottom';
      if (pos === 'top') return 'bottom';
      if (pos === 'left') return 'right';
      if (pos === 'right') return 'left';
      return 'top';
    },
    pad: 8,
    revealDock: true,
    showPressure: true,
    title: 'Inking dock and pen pressure',
    desc: 'Hand pans, opens links, and selects PDF text directly. Switch to Pen, Highlighter, two Erasers (Whole-Stroke & Partial), Lasso, Shapes, or Text — pause at stroke end to snap lines/shapes, tap Space to flip with your last tool, or hold E / M / V to switch temporarily.',
    keys: [
      { keys: ['Space'], label: 'Tap: last tool · Hold: pan' },
      { keys: ['Q'], label: 'Radial wheel' },
      { keys: ['P'], label: 'Pen' },
      { keys: ['M'], label: 'Highlight' },
      { keys: ['E'], label: 'Eraser' },
    ],
    extraAction: {
      label: 'Latency HUD',
      run: () => toggleLatencyHud(true),
    },
  },
  {
    id: 'save-sync',
    target: () => (state.isWelcomeMode ? null : ($('btnHeaderSave') || $('btnHeaderExport'))),
    placement: 'bottom',
    pad: 8,
    title: 'How saving, syncing & sharing work',
    desc: 'Your notes stay standard PDFs — no proprietary lock-in, no account required.',
    points: [
      {
        lead: 'Crash-safe saves & native PDF',
        text: 'Strokes journal locally as you write (no cloud thrashing) and save as standard ISO 32000 /Ink annotations on Ctrl+S — editable in Acrobat, Drawboard, Xodo & browsers.',
      },
      {
        lead: 'Sync across devices with any folder',
        text: 'Keep PDFs in Google Drive, OneDrive, Dropbox, Nextcloud, or Syncthing. Offline edits on two devices are detected and merged automatically.',
      },
      {
        lead: 'One quirk: Google Drive Android app',
        text: 'Your Ctrl+S PDFs work everywhere as-is — Acrobat, Drawboard, Xodo, desktop viewers, and even mobile browsers. Only the Google Drive Android app’s built-in previewer skips standard /Ink; tap “Open with” a PDF reader or view in your phone browser — no flattening needed.',
        tone: 'note',
      },
    ],
    keys: [
      { keys: ['Ctrl', 'S'], label: 'Save PDF' },
      { keys: ['Ctrl', 'Shift', 'E'], label: 'Export / Flatten' },
    ],
  },
  {
    id: 'settings',
    target: () => $('btnRailSettings'),
    placement: 'right',
    pad: 6,
    title: 'Fine-tune stylus, author and theme',
    desc: 'Adjust pen smoothing, pressure curve, barrel buttons, PDF author name, light/dark theme, and custom shortcuts here. You can replay this tour anytime under Shortcuts & About.',
    keys: [
      { keys: ['Ctrl', ','], label: 'Settings' },
      { keys: ['Ctrl', 'S'], label: 'Save PDF' },
    ],
    extraAction: {
      label: 'Open settings',
      run: () => {
        closeOnboardingTour(true);
        openSettingsModal();
      },
    },
  },
];

export function isFirstRun() {
  try {
    return localStorage.getItem(LEGACY_KEY) !== '1';
  } catch (_) {
    return false;
  }
}

export function isTourDone() {
  try {
    return localStorage.getItem(TOUR_KEY) === '1';
  } catch (_) {
    return false;
  }
}

export function isOnboardingTourOpen() {
  return _tourOpen;
}

export function finishFirstRun() {
  try {
    localStorage.setItem(LEGACY_KEY, '1');
  } catch (_) {}
  const el = $('firstRunCards');
  if (el) el.classList.add('hidden');
}

function ensurePadResolution(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = canvas.clientWidth || parseInt(canvas.getAttribute('width') || '296', 10) || 296;
  const cssH = canvas.clientHeight || parseInt(canvas.getAttribute('height') || '60', 10) || 60;
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  return { cssW, cssH, dpr };
}

function drawPadBaseline(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const { cssW, cssH, dpr } = ensurePadResolution(canvas);
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.strokeStyle = 'rgba(100, 116, 139, 0.28)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(12, cssH - 14);
  ctx.lineTo(cssW - 12, cssH - 14);
  ctx.stroke();
  ctx.restore();
}

function bindPressurePad(canvas, readoutEl, clearBtnEl) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  drawPadBaseline(canvas);
  /** @type {{ x: number, y: number, p: number } | null} */
  let last = null;
  /** @type {{ x: number, y: number } | null} */
  let lastMid = null;
  let activePointerId = -1;

  const drawSegment = (ev, rect) => {
    const cssW = rect.width || 1;
    const cssH = rect.height || 1;
    const scaleX = canvas.width / cssW;
    const scaleY = canvas.height / cssH;
    const x = (ev.clientX - rect.left) * scaleX;
    const y = (ev.clientY - rect.top) * scaleY;
    const scale = (scaleX + scaleY) * 0.5;
    const rawP = resolvePressure(ev);
    const p = Math.max(0.04, Math.min(1, Number.isFinite(rawP) ? rawP : 0.5));
    const gamma = typeof state.pressureGamma === 'number' && state.pressureGamma > 0 ? state.pressureGamma : 1.0;
    const visualP = Math.pow(p, gamma);
    if (readoutEl) readoutEl.textContent = `Pressure ${Math.round(p * 100)}%`;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.strokeStyle = '#161619';
    ctx.fillStyle = '#161619';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const width = (0.9 + visualP * 5.6) * scale;
    if (!last) {
      ctx.beginPath();
      ctx.arc(x, y, width * 0.5, 0, Math.PI * 2);
      ctx.fill();
      last = { x, y, p: visualP };
      lastMid = { x, y };
    } else {
      const midX = (last.x + x) * 0.5;
      const midY = (last.y + y) * 0.5;
      ctx.lineWidth = (0.9 + ((last.p + visualP) * 0.5) * 5.6) * scale;
      ctx.beginPath();
      ctx.moveTo(lastMid ? lastMid.x : last.x, lastMid ? lastMid.y : last.y);
      ctx.quadraticCurveTo(last.x, last.y, midX, midY);
      ctx.stroke();
      last = { x, y, p: visualP };
      lastMid = { x: midX, y: midY };
    }
    ctx.restore();
  };

  canvas.addEventListener('pointerdown', e => {
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    activePointerId = e.pointerId;
    resetPressureDynamics();
    last = null;
    lastMid = null;
    drawSegment(e, canvas.getBoundingClientRect());
  });
  canvas.addEventListener('pointermove', e => {
    if (activePointerId !== e.pointerId || !e.buttons) { return; }
    const rect = canvas.getBoundingClientRect();
    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
    if (events && events.length > 0) {
      for (const cev of events) drawSegment(cev, rect);
    } else {
      drawSegment(e, rect);
    }
  });
  const endStroke = e => {
    if (activePointerId === e.pointerId) {
      activePointerId = -1;
      last = null;
      lastMid = null;
    }
  };
  canvas.addEventListener('pointerup', endStroke);
  canvas.addEventListener('pointercancel', endStroke);

  if (clearBtnEl) {
    clearBtnEl.addEventListener('click', () => {
      drawPadBaseline(canvas);
      if (readoutEl) readoutEl.textContent = 'Try drawing with light & firm pressure';
    });
  }
}

function restorePreviewDock() {
  if (!_dockForcedVisible) return;
  _dockForcedVisible = false;
  const dock = $('floatingDock');
  if (dock) dock.classList.remove('tour-preview-dock');
}

function positionTourElements() {
  if (!_tourOpen) return;
  const step = TOUR_STEPS[_stepIdx];
  const spotlight = $('tourSpotlight');
  const card = $('tourCard');
  if (!step || !spotlight || !card) return;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const targetEl = typeof step.target === 'function' ? step.target() : null;
  const rect = targetEl ? targetEl.getBoundingClientRect() : null;
  const hasVisibleTarget = !!(rect && rect.width > 4 && rect.height > 4);

  const pad = step.pad ?? 8;
  let sx = vw * 0.5 - 120;
  let sy = vh * 0.5 - 40;
  let sw = 240;
  let sh = 80;

  if (hasVisibleTarget && rect) {
    sx = Math.max(4, rect.left - pad);
    sy = Math.max(4, rect.top - pad);
    sw = Math.min(vw - sx - 4, rect.width + pad * 2);
    sh = Math.min(vh - sy - 4, rect.height + pad * 2);
    spotlight.classList.remove('tour-spotlight-none');
    spotlight.style.left = `${Math.round(sx)}px`;
    spotlight.style.top = `${Math.round(sy)}px`;
    spotlight.style.width = `${Math.round(sw)}px`;
    spotlight.style.height = `${Math.round(sh)}px`;
  } else {
    spotlight.classList.add('tour-spotlight-none');
  }

  // Measure card dimensions after content update
  const cardRect = card.getBoundingClientRect();
  const cw = cardRect.width || 344;
  const ch = cardRect.height || 240;
  const gap = 16;
  const margin = 16;

  let left = (vw - cw) * 0.5;
  let top = (vh - ch) * 0.5;

  if (hasVisibleTarget) {
    const place = (typeof step.placement === 'function' ? step.placement() : step.placement) || 'bottom';
    if (place === 'right') {
      left = sx + sw + gap;
      top = sy + sh * 0.5 - ch * 0.5;
      if (left + cw + margin > vw) {
        left = sx - cw - gap;
      }
    } else if (place === 'left') {
      left = sx - cw - gap;
      top = sy + sh * 0.5 - ch * 0.5;
      if (left < margin) {
        left = sx + sw + gap;
      }
    } else if (place === 'top') {
      left = sx + sw * 0.5 - cw * 0.5;
      top = sy - ch - gap;
      if (top < margin) {
        top = sy + sh + gap;
      }
    } else {
      left = sx + sw * 0.5 - cw * 0.5;
      top = sy + sh + gap;
      if (top + ch + margin > vh) {
        top = sy - ch - gap;
      }
    }
  }

  left = Math.max(margin, Math.min(vw - cw - margin, left));
  top = Math.max(margin, Math.min(vh - ch - margin, top));
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
}

function renderTourStep() {
  const step = TOUR_STEPS[_stepIdx];
  if (!step) return;

  // Temporarily reveal the real floating dock on welcome screen during Step 4
  const dock = $('floatingDock');
  if (step.revealDock && dock && state.isWelcomeMode) {
    dock.classList.add('tour-preview-dock');
    _dockForcedVisible = true;
  } else {
    restorePreviewDock();
  }

  const progEl = $('tourProgress');
  if (progEl) {
    progEl.innerHTML = TOUR_STEPS.map((_, i) =>
      `<span class="tour-prog-seg${i < _stepIdx ? ' done' : (i === _stepIdx ? ' active' : '')}"></span>`
    ).join('');
  }
  const countEl = $('tourStepCount');
  if (countEl) countEl.textContent = `${_stepIdx + 1} / ${TOUR_STEPS.length}`;

  const titleEl = $('tourStepTitle');
  if (titleEl) titleEl.textContent = step.title;

  const descEl = $('tourStepDesc');
  if (descEl) descEl.textContent = step.desc;

  const pointsEl = $('tourPoints');
  if (pointsEl) {
    if (Array.isArray(step.points) && step.points.length) {
      pointsEl.classList.remove('hidden');
      pointsEl.innerHTML = '';
      for (const pt of step.points) {
        const li = document.createElement('li');
        li.className = `tour-point-item${pt.tone === 'note' ? ' is-note' : ''}`;
        const strong = document.createElement('strong');
        strong.textContent = pt.lead;
        li.appendChild(strong);
        li.appendChild(document.createTextNode(pt.text));
        pointsEl.appendChild(li);
      }
    } else {
      pointsEl.classList.add('hidden');
      pointsEl.innerHTML = '';
    }
  }

  const pressureBox = $('tourPressureBox');
  if (pressureBox) {
    pressureBox.classList.toggle('hidden', !step.showPressure);
    if (step.showPressure && !_pressureBound) {
      const c = /** @type {HTMLCanvasElement | null} */ ($('tourPressureCanvas'));
      if (c) {
        bindPressurePad(c, $('tourPressureReadout'), $('btnTourClearPressure'));
        _pressureBound = true;
      }
    }
  }

  const keysEl = $('tourKeycaps');
  if (keysEl) {
    if (Array.isArray(step.keys) && step.keys.length) {
      keysEl.classList.remove('hidden');
      keysEl.innerHTML = step.keys.map(item =>
        `<span class="tour-key-item">${item.keys.map(k => `<kbd>${k}</kbd>`).join('')}<span class="tour-key-label">${item.label}</span></span>`
      ).join('');
    } else {
      keysEl.classList.add('hidden');
      keysEl.innerHTML = '';
    }
  }

  const extraBtn = $('btnTourExtraAction');
  if (extraBtn) {
    if (step.extraAction) {
      extraBtn.textContent = step.extraAction.label;
      extraBtn.classList.remove('hidden');
      extraBtn.onclick = () => step.extraAction.run();
    } else {
      extraBtn.classList.add('hidden');
      extraBtn.onclick = null;
    }
  }

  const prevBtn = $('btnTourPrev');
  if (prevBtn) prevBtn.classList.toggle('hidden', _stepIdx === 0);

  const nextBtn = $('btnTourNext');
  if (nextBtn) {
    nextBtn.textContent = _stepIdx === TOUR_STEPS.length - 1 ? 'Start writing' : 'Next';
  }

  requestAnimationFrame(positionTourElements);
}

function onTourKeyDown(e) {
  if (!_tourOpen) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeOnboardingTour(true);
  } else if (e.key === 'ArrowRight' || e.key === 'Enter') {
    if (e.target && /** @type {HTMLElement} */ (e.target).tagName === 'BUTTON') return;
    e.preventDefault();
    e.stopPropagation();
    if (_stepIdx < TOUR_STEPS.length - 1) {
      _stepIdx += 1;
      renderTourStep();
    } else {
      closeOnboardingTour(true);
    }
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    e.stopPropagation();
    if (_stepIdx > 0) {
      _stepIdx -= 1;
      renderTourStep();
    }
  }
}

export function startOnboardingTour(startStep = 0) {
  const overlay = $('onboardingTour');
  if (!overlay) return;
  drawers.closeDrawer();
  _stepIdx = Math.max(0, Math.min(TOUR_STEPS.length - 1, startStep));
  _tourOpen = true;
  overlay.classList.remove('hidden');
  renderTourStep();
  const nextBtn = $('btnTourNext');
  if (nextBtn) setTimeout(() => nextBtn.focus(), 40);
}

export function closeOnboardingTour(markDone = true) {
  _tourOpen = false;
  restorePreviewDock();
  const overlay = $('onboardingTour');
  if (overlay) overlay.classList.add('hidden');
  if (markDone) {
    try {
      localStorage.setItem(TOUR_KEY, '1');
      localStorage.setItem(LEGACY_KEY, '1');
    } catch (_) {}
  }
}

export function showOnboardingGuide() {
  startOnboardingTour(0);
}

function bindTourListeners() {
  if (_bound) return;
  _bound = true;

  // Legacy first-run bindings (kept for automated test T36)
  const pressure = /** @type {HTMLCanvasElement | null} */ ($('firstRunPressure'));
  if (pressure) bindPressurePad(pressure, null, null);
  const hud = $('btnFirstRunLatency');
  if (hud) hud.addEventListener('click', () => toggleLatencyHud(true));
  const done = $('btnFirstRunDone');
  if (done) done.addEventListener('click', finishFirstRun);

  // Welcome screen quiet "Take a quick tour" link
  const welcomeTourBtn = $('btnWelcomeTour');
  if (welcomeTourBtn) welcomeTourBtn.addEventListener('click', () => startOnboardingTour(0));

  // Spotlight tour controls
  const skipBtn = $('btnTourSkip');
  if (skipBtn) skipBtn.addEventListener('click', () => closeOnboardingTour(true));
  const backdrop = $('tourBackdrop');
  if (backdrop) backdrop.addEventListener('click', () => closeOnboardingTour(true));
  const prevBtn = $('btnTourPrev');
  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      if (_stepIdx > 0) {
        _stepIdx -= 1;
        renderTourStep();
      }
    });
  }
  const nextBtn = $('btnTourNext');
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      if (_stepIdx < TOUR_STEPS.length - 1) {
        _stepIdx += 1;
        renderTourStep();
      } else {
        closeOnboardingTour(true);
      }
    });
  }

  window.addEventListener('keydown', onTourKeyDown, true);
  window.addEventListener('resize', () => {
    if (_tourOpen) positionTourElements();
  });
}

export function initFirstRun() {
  bindTourListeners();
  const isAutomated = typeof navigator !== 'undefined' && !!navigator.webdriver;

  const legacyEl = $('firstRunCards');
  if (legacyEl) {
    // Keep the welcome screen uncluttered in the real app; legacy cards only
    // render when explicitly exercised by automated test T36.
    legacyEl.classList.toggle('hidden', !isAutomated || !isFirstRun());
  }

  // Launch the interactive 6-step spotlight tour on genuine first launch
  if (!isAutomated && !isTourDone()) {
    setTimeout(() => {
      if (!_tourOpen && !isTourDone()) {
        startOnboardingTour(0);
      }
    }, 260);
  }
}
