import { state, emit } from '../core/state.js';
import { SHAPE_LABELS } from '../core/shapes-model.js';
import { latency, recordNative } from '../dev/latency.js';
import * as ipc from '../core/ipc.js';
import { commitEditing as commitActiveTextEditor } from './text.js';

export const TOOL_NAMES = [
  'pen', 'highlighter', 'eraser', 'lasso', 'ruler', 'line', 'rect', 'ellipse', 'laser', 'text', 'textSelect', 'pan'
];

// ---- Native Linux Evdev Hardware Stylus State ----
const NATIVE_RING_MAX = 96;
const _nativeRing = [];

let liveNativePressure = 0.0;
let liveNativeDown = false;
let liveNativeInProximity = false;
let liveNativeSource = 'evdev';
let liveNativeTool = 'pen';
let liveNativeBarrelButtons = 0;
let liveNativeTiltX = 0;
let liveNativeTiltY = 0;
let lastNativeSampleTime = 0;
let lastActiveNativePressure = 0.0;
let lastActiveNativeTime = 0;
let lastNativeCoord = null; // { xNorm, yNorm, t }
let _clockOffsetMs = null;
let _domClockOffsetMs = null;
let _lastDomTs = null;
let _lastDomNow = null;

// Self-calibrating browser <-> native evdev bridge state (WebKitGTK 60Hz -> 233Hz recovery)
let _bridgePrevAnchor = null;
let _bridgeStrokeOrigin = null;
let _bridgeScaleX = null;
let _bridgeScaleY = null;
let _bridgeScaleSamples = 0;
let _bridgeLagMs = 0;

let lastPointerTime = 0;
let lastPointerX = 0;
let lastPointerY = 0;
let smoothedPointerSpeed = 0;
let smoothedVelocityPressure = 0.5;
let browserHasVariedPressure = false;

const activeStylusDevice = {
  name: 'Scanning...',
  path: '',
  minPressure: 0,
  maxPressure: 65535,
  xMin: null,
  xMax: null,
  yMin: null,
  yMax: null,
};

/**
 * Map normalized hardware tablet coordinates [0..1] x [0..1] linearly into a
 * specific pane rectangle in stage/client coordinates (Plan 106 F8).
 */
export function mapNormalizedTabletToPane(xNorm, yNorm, paneBounds, stageRect = null) {
  const cx = Math.max(0, Math.min(1, Number(xNorm) || 0));
  const cy = Math.max(0, Math.min(1, Number(yNorm) || 0));
  const bounds = paneBounds || { x: 0, y: 0, width: 800, height: 600 };
  const offX = stageRect ? (stageRect.left || 0) : 0;
  const offY = stageRect ? (stageRect.top || 0) : 0;
  const relX = bounds.x + cx * bounds.width;
  const relY = bounds.y + cy * bounds.height;
  return {
    relX,
    relY,
    clientX: offX + relX,
    clientY: offY + relY,
  };
}

export function resolveLockedStylusPoint(e, targetPane, viewport, stageRect = null) {
  const isPen = !!(e && (e.pointerType === 'pen' || isNativeStylusActive()));
  if (!state.tabletPaneLock || !viewport || !viewport.splitMode || !isPen) {
    return null;
  }
  if (!lastNativeCoord || (performance.now() - lastNativeCoord.t) > 120) {
    return null;
  }
  const pane = targetPane === 'right' ? 'right' : 'left';
  const bounds = viewport.getPaneBounds(pane);
  return mapNormalizedTabletToPane(lastNativeCoord.xNorm, lastNativeCoord.yNorm, bounds, stageRect);
}

export function setTabletPaneLock(enabled) {
  const next = !!enabled;
  state.tabletPaneLock = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('inkwell.tabletPaneLock', next ? '1' : '0');
    }
  } catch (_) {}
  emit('tabletPaneLockChanged', { enabled: next });
  return next;
}

const VALID_BARREL_ACTIONS = new Set(['eraser', 'lasso', 'pan', 'none']);

export function setStylusButtonAction(buttonIndex, action) {
  const normalized = VALID_BARREL_ACTIONS.has(action) ? action : (buttonIndex === 2 ? 'lasso' : 'eraser');
  const key = buttonIndex === 2 ? 'stylusButton2Action' : 'stylusButton1Action';
  const storageKey = buttonIndex === 2 ? 'inkwell.stylusBtn2' : 'inkwell.stylusBtn1';
  state[key] = normalized;
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(storageKey, normalized);
    }
  } catch (_) {}
  emit('stylusButtonMappingChanged', { buttonIndex, action: normalized });
  return normalized;
}

export function getLiveNativeAction() {
  const now = performance.now();
  if ((now - lastNativeSampleTime) >= 350) {
    return null;
  }
  if ((liveNativeBarrelButtons & 2) !== 0) {
    return state.stylusButton2Action || 'lasso';
  }
  if ((liveNativeBarrelButtons & 1) !== 0) {
    return state.stylusButton1Action || 'eraser';
  }
  if (liveNativeTool === 'eraser') {
    return 'eraser';
  }
  return null;
}

export function getLiveNativeTool() {
  const now = performance.now();
  if ((now - lastNativeSampleTime) < 350) {
    const action = getLiveNativeAction();
    return action && action !== 'none' ? action : liveNativeTool;
  }
  return null;
}

export function isNativeStylusDown() {
  return liveNativeDown && (performance.now() - lastNativeSampleTime) < 120;
}

export function isNativeStylusActive() {
  return (liveNativeDown || liveNativeInProximity) && (performance.now() - lastNativeSampleTime) < 350;
}

function findNearestRingSample(tMs, maxDeltaMs = 35) {
  let before = null;
  let after = null;
  let best = null;
  let bestDt = maxDeltaMs;
  for (let i = _nativeRing.length - 1; i >= 0; i--) {
    const s = _nativeRing[i];
    if (typeof s.xNorm !== 'number' || typeof s.yNorm !== 'number') continue;
    const dt = Math.abs(s.tMs - tMs);
    if (dt <= bestDt) {
      bestDt = dt;
      best = s;
    }
    if (s.tMs >= tMs) {
      if (!after || s.tMs < after.tMs) after = s;
    } else {
      before = s;
      break;
    }
  }
  if (before && after && (after.tMs - before.tMs) > 0.05 && (after.tMs - before.tMs) <= maxDeltaMs) {
    const u = Math.max(0, Math.min(1, (tMs - before.tMs) / (after.tMs - before.tMs)));
    return {
      tMs,
      xNorm: before.xNorm + (after.xNorm - before.xNorm) * u,
      yNorm: before.yNorm + (after.yNorm - before.yNorm) * u,
      pressure: (typeof before.pressure === 'number' && typeof after.pressure === 'number')
        ? (before.pressure + (after.pressure - before.pressure) * u)
        : (before.pressure ?? after.pressure ?? 0.5),
      down: before.down || after.down,
    };
  }
  return best;
}

export function resetNativeBridge() {
  _bridgePrevAnchor = null;
  _bridgeStrokeOrigin = null;
}

/**
 * Align a DOM PointerEvent timestamp with the `performance.now()` clock used by
 * the native Linux evdev ring buffer (WebKitGTK can report GTK event timestamps
 * in a different epoch or offset) while ALWAYS preserving exact relative `dt`
 * between consecutive events (crucial for OneEuro2D, coalesced batches, and
 * deterministic replay tests).
 */
export function bridgeTimestampMs(e) {
  const now = performance.now();
  const ts = e && typeof e.timeStamp === 'number' && Number.isFinite(e.timeStamp) && e.timeStamp > 0
    ? e.timeStamp
    : null;
  if (ts === null) return now;
  // Bridged native evdev sub-samples already carry performance.now()-aligned
  // timestamps; never let them clobber _domClockOffsetMs for foreign DOM epochs.
  if (e && e._nativeBridgedPressure) {
    return ts;
  }
  if (Math.abs(now - ts) <= 150) {
    _domClockOffsetMs = 0;
    return ts;
  }
  // Event timestamps are in a different monotonic epoch (or deterministic replay clock):
  // lock a constant epoch offset so `dt = t_i - t_{i-1}` stays exact instead of collapsing to 0.
  const rawOffset = now - ts;
  if (_domClockOffsetMs === null || Math.abs((ts + _domClockOffsetMs) - now) > 2000) {
    _domClockOffsetMs = rawOffset;
  } else if (
    !state.cur &&
    _lastDomTs !== null &&
    _lastDomNow !== null &&
    (ts - _lastDomTs) >= 50 &&
    Math.abs((now - _lastDomNow) - (ts - _lastDomTs)) < 25 &&
    rawOffset < _domClockOffsetMs
  ) {
    // Between real-time strokes, tighten toward minimum delivery latency so
    // DOM anchors stay phase-aligned with _nativeRing's _clockOffsetMs.
    _domClockOffsetMs = rawOffset;
  }
  _lastDomTs = ts;
  _lastDomNow = now;
  return ts + _domClockOffsetMs;
}

function updateBridgeScale(prev, cur, longBaseline = false) {
  if (!prev || !cur || prev.xNorm == null || cur.xNorm == null || prev.yNorm == null || cur.yNorm == null) {
    return;
  }
  const dxN = cur.xNorm - prev.xNorm;
  const dyN = cur.yNorm - prev.yNorm;
  const dxC = cur.clientX - prev.clientX;
  const dyC = cur.clientY - prev.clientY;
  const minNorm = longBaseline ? 0.008 : 0.002;
  const minPx = longBaseline ? 24 : 2;
  const alpha = longBaseline ? 0.35 : 0.25;
  let updated = false;
  if (Math.abs(dxN) > minNorm && Math.abs(dxC) >= minPx) {
    const sx = dxC / dxN;
    if (Number.isFinite(sx) && sx >= 200 && sx <= 10000) {
      _bridgeScaleX = _bridgeScaleX == null ? sx : (_bridgeScaleX * (1 - alpha) + sx * alpha);
      updated = true;
    }
  }
  if (Math.abs(dyN) > minNorm && Math.abs(dyC) >= minPx) {
    const sy = dyC / dyN;
    if (Number.isFinite(sy) && sy >= 200 && sy <= 10000) {
      _bridgeScaleY = _bridgeScaleY == null ? sy : (_bridgeScaleY * (1 - alpha) + sy * alpha);
      updated = true;
    }
  }
  if (updated && _bridgeScaleX != null && _bridgeScaleY != null) {
    _bridgeScaleSamples++;
  }
}

export function recordBridgeAnchor(clientX, clientY, tMs) {
  const nearest = findNearestRingSample(tMs - _bridgeLagMs);
  const anchor = {
    clientX,
    clientY,
    tMs,
    xNorm: nearest ? nearest.xNorm : null,
    yNorm: nearest ? nearest.yNorm : null,
  };
  if (!_bridgeStrokeOrigin && anchor.xNorm != null && anchor.yNorm != null) {
    _bridgeStrokeOrigin = anchor;
  }
  if (_bridgePrevAnchor) {
    updateBridgeScale(_bridgePrevAnchor, anchor, false);
  }
  if (_bridgeStrokeOrigin && _bridgeStrokeOrigin !== anchor) {
    updateBridgeScale(_bridgeStrokeOrigin, anchor, true);
  }
  _bridgePrevAnchor = anchor;
  return anchor;
}

/**
 * Project native stylus ring samples falling strictly between `prev` and `cur`
 * into browser client coordinates with endpoint-anchored residual correction.
 * Supports both direct webview-local `(clientX, clientY)` samples (zero-config
 * Linux GTK3 Wayland/X11 bridge, active from stroke #1 with no calibration)
 * and normalized `(xNorm, yNorm)` hardware coordinates (raw evdev bridge).
 */
export function buildNativeBridgeSamples(ring, prev, cur, scale, outMeta = null) {
  if (!Array.isArray(ring) || !ring.length || !prev || !cur) return [];

  const dt = cur.tMs - prev.tMs;
  if (!Number.isFinite(dt) || dt < 6 || dt > 65) return [];

  const actDx = cur.clientX - prev.clientX;
  const actDy = cur.clientY - prev.clientY;
  const segDist = Math.hypot(actDx, actDy);
  // Strict geometric residual gate: if the native displacement disagrees with
  // the DOM displacement by more than 25% of the step (or 3.5 px), refuse to
  // inject warped sawtooth sub-samples and let spline subdividers refine cleanly.
  const maxRes = Math.max(3.5, segDist * 0.25);
  const initialLag = (scale && typeof scale.lagMs === 'number' && Number.isFinite(scale.lagMs))
    ? Math.max(0, Math.min(32, scale.lagMs))
    : 0;

  let hasDirectClient = false;
  for (let i = ring.length - 1; i >= 0; i--) {
    const s = ring[i];
    if (s && typeof s.clientX === 'number' && typeof s.clientY === 'number') {
      hasDirectClient = true;
      break;
    }
  }

  if (hasDirectClient) {
    const sampleClientAt = (t) => {
      let before = null;
      let after = null;
      let best = null;
      let bestDt = 25;
      for (let i = ring.length - 1; i >= 0; i--) {
        const s = ring[i];
        if (!s || typeof s.clientX !== 'number' || typeof s.clientY !== 'number') continue;
        const d = Math.abs(s.tMs - t);
        if (d <= bestDt) {
          bestDt = d;
          best = s;
        }
        if (s.tMs >= t) {
          if (!after || s.tMs < after.tMs) after = s;
        } else {
          before = s;
          break;
        }
      }
      if (before && after && (after.tMs - before.tMs) > 0.05 && (after.tMs - before.tMs) <= 25) {
        const u = Math.max(0, Math.min(1, (t - before.tMs) / (after.tMs - before.tMs)));
        return {
          x: before.clientX + (after.clientX - before.clientX) * u,
          y: before.clientY + (after.clientY - before.clientY) * u,
        };
      }
      return best ? { x: best.clientX, y: best.clientY } : null;
    };

    let bestLag = initialLag;
    let bestPC = sampleClientAt(prev.tMs - initialLag);
    let bestCC = sampleClientAt(cur.tMs - initialLag);
    let bestResX = 0;
    let bestResY = 0;
    let bestRes = Infinity;

    if (bestPC && bestCC) {
      bestResX = actDx - (bestCC.x - bestPC.x);
      bestResY = actDy - (bestCC.y - bestPC.y);
      bestRes = Math.hypot(bestResX, bestResY);
    }

    if (bestRes > 1.0) {
      for (let lag = 0; lag <= 32; lag += 2) {
        const pC = sampleClientAt(prev.tMs - lag);
        const cC = sampleClientAt(cur.tMs - lag);
        if (!pC || !cC) continue;
        const rx = actDx - (cC.x - pC.x);
        const ry = actDy - (cC.y - pC.y);
        const rl = Math.hypot(rx, ry);
        if (rl + 0.03 < bestRes) {
          bestRes = rl;
          bestLag = lag;
          bestPC = pC;
          bestCC = cC;
          bestResX = rx;
          bestResY = ry;
        }
      }
    }

    if (!bestPC || !bestCC || bestRes > maxRes) return [];
    if (outMeta && typeof outMeta === 'object') {
      outMeta.matched = true;
      outMeta.lagMs = bestLag;
      outMeta.residual = bestRes;
      outMeta.segDist = segDist;
    }

    const maxDev = Math.max(16, 1.25 * segDist);
    const segLen2 = actDx * actDx + actDy * actDy;
    const t0 = prev.tMs - bestLag;
    const t1 = cur.tMs - bestLag;

    const out = [];
    let lastX = bestPC.x;
    let lastY = bestPC.y;
    for (let i = 0; i < ring.length; i++) {
      const s = ring[i];
      if (!s || !s.down || typeof s.clientX !== 'number' || typeof s.clientY !== 'number') continue;
      if (s.tMs <= t0 + 1.5 || s.tMs >= t1 - 1.5) continue;

      const movedPx = Math.hypot(s.clientX - lastX, s.clientY - lastY);
      if (movedPx < 0.35) continue;
      lastX = s.clientX;
      lastY = s.clientY;

      const u = (s.tMs - t0) / dt;
      const x = prev.clientX + (s.clientX - bestPC.x) + u * bestResX;
      const y = prev.clientY + (s.clientY - bestPC.y) + u * bestResY;

      let distToSeg;
      if (segLen2 < 1e-6) {
        distToSeg = Math.hypot(x - prev.clientX, y - prev.clientY);
      } else {
        const proj = Math.max(0, Math.min(1, ((x - prev.clientX) * actDx + (y - prev.clientY) * actDy) / segLen2));
        distToSeg = Math.hypot(x - (prev.clientX + proj * actDx), y - (prev.clientY + proj * actDy));
      }
      if (distToSeg > maxDev) return [];

      const p = typeof s.pressure === 'number' ? Math.max(0.04, Math.min(1.0, s.pressure)) : 0.5;
      out.push({
        clientX: x,
        clientY: y,
        pressure: p,
        _nativeBridgedPressure: true,
        timeStamp: prev.tMs + (s.tMs - t0),
        pointerType: 'pen',
        buttons: 1,
      });
    }
    return out;
  }

  if (!scale || !(scale.count >= 3) || !(scale.scaleX > 0) || !(scale.scaleY > 0)) return [];

  const sampleRingAt = (t) => {
    let before = null;
    let after = null;
    let best = null;
    let bestDt = 25;
    for (let i = ring.length - 1; i >= 0; i--) {
      const s = ring[i];
      if (!s || typeof s.xNorm !== 'number' || typeof s.yNorm !== 'number') continue;
      const d = Math.abs(s.tMs - t);
      if (d <= bestDt) {
        bestDt = d;
        best = s;
      }
      if (s.tMs >= t) {
        if (!after || s.tMs < after.tMs) after = s;
      } else {
        before = s;
        break;
      }
    }
    if (before && after && (after.tMs - before.tMs) > 0.05 && (after.tMs - before.tMs) <= 25) {
      const u = Math.max(0, Math.min(1, (t - before.tMs) / (after.tMs - before.tMs)));
      return {
        xNorm: before.xNorm + (after.xNorm - before.xNorm) * u,
        yNorm: before.yNorm + (after.yNorm - before.yNorm) * u,
      };
    }
    return best ? { xNorm: best.xNorm, yNorm: best.yNorm } : null;
  };

  // Start with the caller's tracked compositor lag (default 0) using explicit hydrated anchors when present.
  let bestLag = initialLag;
  let bestPN = (typeof prev.xNorm === 'number' && typeof prev.yNorm === 'number')
    ? { xNorm: prev.xNorm, yNorm: prev.yNorm }
    : sampleRingAt(prev.tMs - initialLag);
  let bestCN = (typeof cur.xNorm === 'number' && typeof cur.yNorm === 'number')
    ? { xNorm: cur.xNorm, yNorm: cur.yNorm }
    : sampleRingAt(cur.tMs - initialLag);
  let bestResX = 0;
  let bestResY = 0;
  let bestRes = Infinity;

  if (bestPN && bestCN) {
    bestResX = actDx - (bestCN.xNorm - bestPN.xNorm) * scale.scaleX;
    bestResY = actDy - (bestCN.yNorm - bestPN.yNorm) * scale.scaleY;
    bestRes = Math.hypot(bestResX, bestResY);
  }

  // On Wayland/WebKitGTK compositors, DOM pointer events can trail evdev kernel
  // timestamps by 8–24 ms. Search candidate phase lags to align the evdev arc
  // with the actual DOM vector before computing sub-samples.
  if (bestRes > 1.0) {
    for (let lag = 0; lag <= 32; lag += 2) {
      const pN = sampleRingAt(prev.tMs - lag);
      const cN = sampleRingAt(cur.tMs - lag);
      if (!pN || !cN) continue;
      const rx = actDx - (cN.xNorm - pN.xNorm) * scale.scaleX;
      const ry = actDy - (cN.yNorm - pN.yNorm) * scale.scaleY;
      const rl = Math.hypot(rx, ry);
      if (rl + 0.03 < bestRes) {
        bestRes = rl;
        bestLag = lag;
        bestPN = pN;
        bestCN = cN;
        bestResX = rx;
        bestResY = ry;
      }
    }
  }

  if (!bestPN || !bestCN || bestRes > maxRes) return [];
  if (outMeta && typeof outMeta === 'object') {
    outMeta.matched = true;
    outMeta.lagMs = bestLag;
    outMeta.residual = bestRes;
    outMeta.segDist = segDist;
  }

  const maxDev = Math.max(16, 1.25 * segDist);
  const segLen2 = actDx * actDx + actDy * actDy;
  const t0 = prev.tMs - bestLag;
  const t1 = cur.tMs - bestLag;

  const out = [];
  let lastXN = bestPN.xNorm;
  let lastYN = bestPN.yNorm;
  for (let i = 0; i < ring.length; i++) {
    const s = ring[i];
    if (!s || !s.down || typeof s.xNorm !== 'number' || typeof s.yNorm !== 'number') continue;
    if (s.tMs <= t0 + 1.5 || s.tMs >= t1 - 1.5) continue;

    // Skip stationary pressure-only / heartbeat packets so u * resX never
    // injects collinear straight-line vertices between 60 Hz DOM anchors.
    const movedPx = Math.hypot((s.xNorm - lastXN) * scale.scaleX, (s.yNorm - lastYN) * scale.scaleY);
    if (movedPx < 0.35) continue;
    lastXN = s.xNorm;
    lastYN = s.yNorm;

    const u = (s.tMs - t0) / dt;
    const x = prev.clientX + (s.xNorm - bestPN.xNorm) * scale.scaleX + u * bestResX;
    const y = prev.clientY + (s.yNorm - bestPN.yNorm) * scale.scaleY + u * bestResY;

    let distToSeg;
    if (segLen2 < 1e-6) {
      distToSeg = Math.hypot(x - prev.clientX, y - prev.clientY);
    } else {
      const proj = Math.max(0, Math.min(1, ((x - prev.clientX) * actDx + (y - prev.clientY) * actDy) / segLen2));
      distToSeg = Math.hypot(x - (prev.clientX + proj * actDx), y - (prev.clientY + proj * actDy));
    }
    if (distToSeg > maxDev) return [];

    const p = typeof s.pressure === 'number' ? Math.max(0.04, Math.min(1.0, s.pressure)) : 0.5;
    out.push({
      clientX: x,
      clientY: y,
      pressure: p,
      _nativeBridgedPressure: true,
      timeStamp: prev.tMs + (s.tMs - t0),
      pointerType: 'pen',
      buttons: 1,
    });
  }
  return out;
}

export function drainNativeSubSamples(prevAnchor, curClientX, curClientY, curTMs) {
  let prev = _bridgePrevAnchor || prevAnchor;
  if (prevAnchor && _bridgePrevAnchor && Math.abs(prevAnchor.tMs - _bridgePrevAnchor.tMs) > 2) {
    // Caller supplied a newer explicit anchor; hydrate its normalized tablet coords if absent.
    if (prevAnchor.xNorm == null || prevAnchor.yNorm == null) {
      const pNear = findNearestRingSample(prevAnchor.tMs - _bridgeLagMs);
      prev = {
        clientX: prevAnchor.clientX,
        clientY: prevAnchor.clientY,
        tMs: prevAnchor.tMs,
        xNorm: pNear ? pNear.xNorm : null,
        yNorm: pNear ? pNear.yNorm : null,
      };
    } else {
      prev = prevAnchor;
    }
  } else if (prev && (prev.xNorm == null || prev.yNorm == null)) {
    const pNear = findNearestRingSample(prev.tMs - _bridgeLagMs);
    if (pNear) {
      prev = { ...prev, xNorm: pNear.xNorm, yNorm: pNear.yNorm };
    }
  }
  const nearest = findNearestRingSample(curTMs - _bridgeLagMs);
  const cur = {
    clientX: curClientX,
    clientY: curClientY,
    tMs: curTMs,
    xNorm: nearest ? nearest.xNorm : null,
    yNorm: nearest ? nearest.yNorm : null,
  };
  if (!_bridgeStrokeOrigin && prev && prev.xNorm != null && prev.yNorm != null) {
    _bridgeStrokeOrigin = prev;
  } else if (!_bridgeStrokeOrigin && cur.xNorm != null && cur.yNorm != null) {
    _bridgeStrokeOrigin = cur;
  }
  if (prev) {
    updateBridgeScale(prev, cur, false);
  }
  if (_bridgeStrokeOrigin && _bridgeStrokeOrigin !== cur) {
    updateBridgeScale(_bridgeStrokeOrigin, cur, true);
  }
  const bridgeMeta = {};
  const subSamples = prev
    ? buildNativeBridgeSamples(_nativeRing, prev, cur, {
      scaleX: _bridgeScaleX,
      scaleY: _bridgeScaleY,
      count: _bridgeScaleSamples,
      lagMs: _bridgeLagMs,
    }, bridgeMeta)
    : [];
  if (bridgeMeta.matched && bridgeMeta.segDist >= 4 && typeof bridgeMeta.lagMs === 'number') {
    _bridgeLagMs = Math.max(0, Math.min(32, _bridgeLagMs * 0.7 + bridgeMeta.lagMs * 0.3));
  }
  _bridgePrevAnchor = cur;
  return subSamples;
}

export function resetPressureDynamics() {
  lastPointerTime = 0;
  smoothedPointerSpeed = 0;
  smoothedVelocityPressure = 0.5;
}

let _stylusPermToastShown = false;

export function initStylusIntegration() {
  ipc.initNativeStylusStream((msg) => {
    if (!msg) return;
    const type = msg.type || (msg.sample ? 'sample' : (msg.handshake ? 'handshake' : null));
    const payload = msg.payload || msg.sample || msg.handshake || msg;

    if (type === 'permission_denied') {
      const cmd = (payload && payload.hint) || 'sudo usermod -aG input $USER';
      state.stylusPermissionHint = cmd;
      state.nativeDeviceInfo = `Permission denied (/dev/input) — run: ${cmd}`;
      emit('hardwareDiagnostics', {
        device: { name: `Permission denied — run: ${cmd}`, path: '/dev/input' },
        pointerType: state.lastPointerType || 'pen',
        pressureSource: 'permission_denied',
        pressure: 0,
        tiltX: 0,
        tiltY: 0,
      });
      return;
    }

    if (type === 'handshake') {
      state.stylusPermissionHint = null;
      if (payload) {
        const src = payload.source || 'evdev';
        if (src !== liveNativeSource) {
          _nativeRing.length = 0;
          resetNativeBridge();
          liveNativeSource = src;
        }
        state.nativeStylusBackend = src;
        activeStylusDevice.name = payload.device_name || 'Native Tablet';
        activeStylusDevice.path = payload.device_path || '';
        state.nativeStylusPath = activeStylusDevice.path;
        activeStylusDevice.minPressure = payload.pressure_min || 0;
        activeStylusDevice.maxPressure = payload.pressure_max || 65535;
        if (typeof payload.x_min === 'number') activeStylusDevice.xMin = payload.x_min;
        if (typeof payload.x_max === 'number') activeStylusDevice.xMax = payload.x_max;
        if (typeof payload.y_min === 'number') activeStylusDevice.yMin = payload.y_min;
        if (typeof payload.y_max === 'number') activeStylusDevice.yMax = payload.y_max;
        state.nativeDeviceInfo = `${activeStylusDevice.name} (${activeStylusDevice.path})`;
        emit('hardwareDiagnostics', {
          device: activeStylusDevice,
          pointerType: state.lastPointerType || 'pen',
          pressureSource: state.pressureSource || 'native',
          pressure: liveNativePressure,
          tiltX: liveNativeTiltX,
          tiltY: liveNativeTiltY,
        });
      }
    } else if (type === 'sample') {
      const s = payload;
      if (!s) return;
      const src = s.source || liveNativeSource || 'evdev';
      if (src !== liveNativeSource) {
        _nativeRing.length = 0;
        resetNativeBridge();
        liveNativeSource = src;
        state.nativeStylusBackend = src;
      }
      if (s.device_path) {
        activeStylusDevice.path = s.device_path;
        state.nativeStylusPath = s.device_path;
      }
      if (s.device_name) {
        activeStylusDevice.name = s.device_name;
      }
      if (s.in_proximity === false) {
        liveNativeInProximity = false;
        liveNativeDown = false;
        liveNativePressure = 0.0;
        liveNativeBarrelButtons = 0;
        liveNativeTool = 'pen';
        lastNativeSampleTime = 0;
        return;
      }
      const nowMs = performance.now();
      let tMs = nowMs;
      if (typeof s.event_us === 'number' && s.event_us > 0) {
        const rawOffset = nowMs - s.event_us / 1000;
        if (_clockOffsetMs === null || rawOffset < _clockOffsetMs) {
          _clockOffsetMs = rawOffset;
        } else {
          _clockOffsetMs = _clockOffsetMs * 0.995 + rawOffset * 0.005;
        }
        tMs = s.event_us / 1000 + _clockOffsetMs;
      }
      liveNativeInProximity = s.in_proximity !== false;
      liveNativePressure = typeof s.pressure === 'number' ? s.pressure : 0.0;
      liveNativeDown = !!s.down;
      liveNativeTool = s.tool === 2 ? 'eraser' : 'pen';
      liveNativeBarrelButtons = Number(s.barrel_buttons) || 0;
      const tiltX = Number.isFinite(Number(s.tilt_x)) ? Number(s.tilt_x) : 0;
      const tiltY = Number.isFinite(Number(s.tilt_y)) ? Number(s.tilt_y) : 0;
      const tiltMoved = Math.abs(tiltX - liveNativeTiltX) >= 1 || Math.abs(tiltY - liveNativeTiltY) >= 1;
      liveNativeTiltX = tiltX;
      liveNativeTiltY = tiltY;
      state.stylusTiltX = tiltX;
      state.stylusTiltY = tiltY;
      lastNativeSampleTime = nowMs;
      if (liveNativeDown && liveNativePressure > 0.001) {
        lastActiveNativePressure = liveNativePressure;
        lastActiveNativeTime = nowMs;
      }
      if (typeof s.x_norm === 'number' && typeof s.y_norm === 'number') {
        lastNativeCoord = { xNorm: s.x_norm, yNorm: s.y_norm, t: nowMs };
      }
      if (tiltMoved && !liveNativeDown) {
        scheduleDiagnostics(liveNativeTool, 'native', liveNativePressure);
      }
      _nativeRing.push({
        tMs,
        eventUs: typeof s.event_us === 'number' ? s.event_us : 0,
        xNorm: typeof s.x_norm === 'number' ? s.x_norm : null,
        yNorm: typeof s.y_norm === 'number' ? s.y_norm : null,
        clientX: typeof s.client_x === 'number' ? s.client_x : null,
        clientY: typeof s.client_y === 'number' ? s.client_y : null,
        pressure: liveNativePressure,
        down: liveNativeDown,
        tool: liveNativeTool,
      });
      if (_nativeRing.length > NATIVE_RING_MAX) {
        _nativeRing.shift();
      }
      if (latency.enabled) recordNative(s.kernel_to_emit_us);
    }
  });
}

let _diagPending = false;
function scheduleDiagnostics(pointerType, source, pressure) {
  if (_diagPending) return;
  _diagPending = true;
  requestAnimationFrame(() => {
    _diagPending = false;
    emit('hardwareDiagnostics', {
      device: activeStylusDevice,
      pointerType,
      pressureSource: source,
      pressure,
      tiltX: liveNativeTiltX,
      tiltY: liveNativeTiltY,
    });
  });
}

export function resolvePressure(e) {
  // 0. Bridged native evdev sub-samples already carry their exact historical pressure
  if (e && e._nativeBridgedPressure && typeof e.pressure === 'number' && Number.isFinite(e.pressure)) {
    state.pressureSource = 'native';
    state.lastPointerType = liveNativeTool || 'pen';
    const p = Math.max(0.04, Math.min(1.0, e.pressure));
    scheduleDiagnostics(state.lastPointerType, 'native', p);
    return p;
  }

  const now = performance.now();
  const isNativeRecent = (now - lastNativeSampleTime) < 350;

  // 1. Native Linux stylus stream (zero-config GTK3 Wayland/X11 or raw evdev).
  // Only trust it for pen-like pointers, genuine tip-down contact, or explicit
  // GDK stylus proximity (which is cleared immediately on mouse motion/press).
  const pointerType = e && e.pointerType;
  const nativeApplies = !pointerType
    || pointerType === 'pen'
    || liveNativeDown
    || (liveNativeSource === 'gtk' && liveNativeInProximity);
  if (isNativeRecent && nativeApplies) {
    if (liveNativeDown || liveNativePressure > 0.001) {
      state.pressureSource = 'native';
      state.lastPointerType = liveNativeTool;
      const p = Math.max(0.04, Math.min(1.0, liveNativePressure));
      scheduleDiagnostics(liveNativeTool, 'native', p);
      return p;
    }
    if (state.cur && (now - lastActiveNativeTime) < 90) {
      state.pressureSource = 'native';
      state.lastPointerType = liveNativeTool;
      const p = Math.max(0.04, Math.min(1.0, lastActiveNativePressure * 0.85));
      scheduleDiagnostics(liveNativeTool, 'native', p);
      return p;
    }
    if (liveNativeSource === 'gtk' && liveNativeInProximity) {
      state.pressureSource = 'native';
      state.lastPointerType = liveNativeTool;
      scheduleDiagnostics(liveNativeTool, 'native', 0.08);
      return 0.08;
    }
  }

  // 2. Browser hardware stylus PointerEvent
  if (e && e.pointerType === 'pen' && state.stylusPermissionHint && !_stylusPermToastShown) {
    _stylusPermToastShown = true;
    const hintCmd = state.stylusPermissionHint;
    emit('toast', {
      message: `Linux stylus pressure needs 'input' group access. Run "${hintCmd}" and log back in.`,
      type: 'info',
    });
  }
  if (e && typeof e.pressure === 'number' && e.pressure > 0) {
    if (Math.abs(e.pressure - 0.5) > 0.005) {
      browserHasVariedPressure = true;
    }
    if (browserHasVariedPressure && (e.pointerType === 'pen' || e.pointerType === 'touch')) {
      const pType = e.pointerType || 'pen';
      state.pressureSource = 'browser';
      state.lastPointerType = pType;
      const p = Math.max(0.04, Math.min(1.0, e.pressure));
      scheduleDiagnostics(pType, 'browser', p);
      return p;
    }
  }

  // 3. Dynamic velocity-based pressure calculation
  const clientX = (e && typeof e.clientX === 'number') ? e.clientX : null;
  const clientY = (e && typeof e.clientY === 'number') ? e.clientY : null;
  const evtTime = (e && typeof e.timeStamp === 'number' && e.timeStamp > 0) ? e.timeStamp : now;

  if (clientX !== null && clientY !== null) {
    const dt = Math.max(4, evtTime - lastPointerTime);
    if (dt > 300 || lastPointerTime === 0) {
      smoothedPointerSpeed = 0;
      smoothedVelocityPressure = 0.5;
    } else {
      const dx = clientX - lastPointerX;
      const dy = clientY - lastPointerY;
      const dist = Math.hypot(dx, dy);
      const rawSpeed = dist / dt; // pixels per millisecond
      // Low-pass filter speed before mapping to pressure to suppress 60 Hz frame-dt jitter
      smoothedPointerSpeed = smoothedPointerSpeed === 0
        ? rawSpeed
        : (0.82 * smoothedPointerSpeed + 0.18 * rawSpeed);
      // Fast flick movements taper (~0.30), slow deliberate curves press thicker (~0.84)
      const speedFactor = Math.exp(-smoothedPointerSpeed / 0.92);
      const targetPressure = 0.30 + 0.54 * speedFactor;
      smoothedVelocityPressure = 0.82 * smoothedVelocityPressure + 0.18 * targetPressure;
    }
    lastPointerTime = evtTime;
    lastPointerX = clientX;
    lastPointerY = clientY;

    const pType = (e && e.pointerType) ? e.pointerType : 'mouse';
    state.pressureSource = 'velocity';
    state.lastPointerType = pType;
    const p = Math.max(0.04, Math.min(1.0, smoothedVelocityPressure));
    scheduleDiagnostics(pType, 'velocity', p);
    return p;
  }

  // 4. Default fallback
  state.pressureSource = 'fallback';
  state.lastPointerType = (e && e.pointerType) ? e.pointerType : 'mouse';
  scheduleDiagnostics(state.lastPointerType, 'fallback', 0.5);
  return 0.5;
}

if (typeof window !== 'undefined') {
  window.resolvePressure = resolvePressure;
  window.resetPressureDynamics = resetPressureDynamics;
  window.getLiveNativeTool = getLiveNativeTool;
  window.isNativeStylusDown = isNativeStylusDown;
  window.isNativeStylusActive = isNativeStylusActive;
}

export function getActiveTool() {
  return state.activeTool || 'pan';
}

export function setTool(toolName, { isUserSwitch = true } = {}) {
  if (!toolName) return;
  const canonical = TOOL_NAMES.find(t => t.toLowerCase() === String(toolName).toLowerCase()) || String(toolName).toLowerCase();
  const tool = canonical;

  if (state.inkLocked && tool !== 'pan' && tool !== 'textSelect' && tool !== 'laser') {
    emit('toast', { message: state.inkLockedReason || 'This file is open read-only.', type: 'error' });
    return;
  }
  
  if (isUserSwitch && tool !== 'pan' && state.activeTool && state.activeTool !== 'pan' && state.activeTool !== tool) {
    state.lastActiveTool = state.activeTool;
  }

  if (state.activeTool === 'text' && tool !== 'text') {
    commitActiveTextEditor();
  }

  if (state.activeTool === 'lasso' && tool !== 'lasso') {
    state.selectedStrokes = [];
    state.selectedImages = [];
    state.selectedTextObjects = [];
    state.transformMode = null;
    state.lassoPath = null;
    emit('selectionCleared', {});
  }

  const wasTextCapable = state.activeTool === 'pan' || state.activeTool === 'textSelect' || state.activeTool === 'textselect';
  const isTextCapable = tool === 'pan' || tool === 'textSelect' || tool === 'textselect';
  if (wasTextCapable && !isTextCapable) {
    state.textSelection = null;
    state.textSelectAnchor = null;
    state.textSelectPending = null;
    state.selectedTextSpans = [];
    state.selectedTextString = '';
    state.isSelectingText = false;
    const pop = typeof document !== 'undefined' ? document.getElementById('textSelectionPopover') : null;
    if (pop) pop.classList.add('hidden');
    emit('textSelectionCleared', {});
  }

  if (tool === 'ruler' || tool === 'line') {
    state.activeTool = tool;
    state.shapeKind = 'line';
  } else if (tool === 'rect' || tool === 'ellipse') {
    state.activeTool = tool;
    state.shapeKind = tool;
  } else {
    state.activeTool = tool;
  }

  // Synchronise color and width properties according to tool
  if (state.activeTool === 'highlighter') {
    state.color = state.highlighterColor || [0.99, 0.93, 0.28];
    state.baseWidth = state.highlighterWidth || 16.0;
  } else if (['pen', 'rect', 'ellipse', 'line', 'ruler'].includes(state.activeTool)) {
    const activeColor = state.penColor || state.shapesColor || state.color || [0.08, 0.09, 0.14];
    state.color = activeColor;
    state.penColor = activeColor;
    state.shapesColor = activeColor;
    state.baseWidth = state.penWidth || state.baseWidth || 3.0;
  }

  const wet = typeof document !== 'undefined' ? document.getElementById('wet') : null;
  if (wet) {
    wet.className = '';
    wet.classList.add('tool-' + state.activeTool);
  }

  emit('toolChanged', { tool: state.activeTool, color: state.color, width: state.baseWidth });
}

export function setColor(rgbArray) {
  if (!Array.isArray(rgbArray) || rgbArray.length !== 3) return;
  state.color = rgbArray;
  if (state.activeTool === 'highlighter') {
    state.highlighterColor = rgbArray;
  } else {
    state.penColor = rgbArray;
    state.shapesColor = rgbArray;
    const hex = '#' + rgbArray.map(v => Math.round(Math.max(0, Math.min(255, v * 255))).toString(16).padStart(2, '0')).join('');
    state.textColor = hex;
  }

  emit('toolPropertyChanged', { property: 'color', value: rgbArray });
}

export function setWidth(widthPt) {
  const w = Math.max(0.2, Math.min(64, parseFloat(widthPt) || 3.0));
  state.baseWidth = w;
  if (state.activeTool === 'highlighter') {
    state.highlighterWidth = w;
  } else {
    state.penWidth = w;
  }

  emit('toolPropertyChanged', { property: 'width', value: w });
}

export function setSmoothing(level) {
  const s = Math.max(0.0, Math.min(1.0, Number.isFinite(Number(level)) ? Number(level) : 0.55));
  state.inkSmoothing = s;
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem('inkwell.inkSmoothing', s.toFixed(2));
    }
  } catch (_) {}
  emit('toolPropertyChanged', { property: 'smoothing', value: s });
  return s;
}

export function setShapeKind(kind) {
  if (Object.prototype.hasOwnProperty.call(SHAPE_LABELS, kind)) {
    state.shapeKind = kind;
    emit('toolPropertyChanged', { property: 'shapeKind', value: kind });
  }
}

export function handleSpaceKeyDown(e) {
  const activeEl = typeof document !== 'undefined' ? /** @type {HTMLElement | null} */ (document.activeElement) : null;
  const isTyping = activeEl && (
    activeEl.tagName === 'INPUT' ||
    activeEl.tagName === 'TEXTAREA' ||
    activeEl.isContentEditable
  );
  if (isTyping) return;
  if (state.isSpacePressed) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    return;
  }
  if (e && typeof e.preventDefault === 'function') e.preventDefault();

  state.isSpacePressed = true;
  state.spaceDownTime = performance.now();
  state.spaceToolBefore = state.activeTool || 'pen';
  state.spaceDidPan = false;

  setTool('pan', { isUserSwitch: false });
}

export function handleSpaceKeyUp(e) {
  if (!state.isSpacePressed) return;
  if (e && typeof e.preventDefault === 'function') e.preventDefault();

  const now = performance.now();
  const duration = state.spaceDownTime ? (now - state.spaceDownTime) : 0;
  const didPan = state.spaceDidPan;
  const toolBefore = state.spaceToolBefore || 'pen';

  if (duration < 350 && !didPan) {
    const target = (state.lastActiveTool && state.lastActiveTool !== toolBefore)
      ? state.lastActiveTool
      : (toolBefore === 'pen' ? 'eraser' : 'pen');
    state.lastActiveTool = toolBefore;
    setTool(target, { isUserSwitch: false });
  } else {
    setTool(toolBefore, { isUserSwitch: false });
  }

  state.isSpacePressed = false;
  state.spaceDownTime = null;
  state.spaceToolBefore = null;
  state.spaceDidPan = false;
}

const SPRING_TOOL_MAP = {
  'e': 'eraser',
  'm': 'highlighter',
  'v': 'lasso',
  'h': 'pan',
};

let springKeyDownTime = 0;

export function handleSpringKeyDown(key) {
  if (state.springKey) return;
  const lower = (key || '').toLowerCase();
  const targetTool = SPRING_TOOL_MAP[lower];
  if (!targetTool) return;

  const baseTool = (state.isSpacePressed && state.spaceToolBefore)
    ? state.spaceToolBefore
    : state.activeTool;
  state.springKey = lower;
  springKeyDownTime = performance.now();
  state.springToolBefore = baseTool;
  state.prevTool = baseTool;
  setTool(targetTool, { isUserSwitch: true });
}

export function handleSpringKeyUp(key) {
  if (!state.springKey) return;
  const lower = (key || '').toLowerCase();
  if (lower === state.springKey) {
    state.springKey = null;
    const duration = performance.now() - springKeyDownTime;
    // Only revert if held for >= 220ms (momentary hold)
    if (duration >= 220) {
      setTool(state.springToolBefore || state.prevTool || 'pen', { isUserSwitch: false });
    }
  }
}

export function cancelSpringKeys() {
  if (state.springKey) {
    state.springKey = null;
    springKeyDownTime = 0;
    setTool(state.springToolBefore || state.prevTool || 'pen', { isUserSwitch: false });
  }
  if (state.isSpacePressed) {
    const toolBefore = state.spaceToolBefore || 'pen';
    state.isSpacePressed = false;
    state.spaceDownTime = null;
    state.spaceToolBefore = null;
    state.spaceDidPan = false;
    setTool(toolBefore, { isUserSwitch: false });
  }
}
