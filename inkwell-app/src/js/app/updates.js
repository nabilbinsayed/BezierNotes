/**
 * Auto-update checks & UI state (Plan 098):
 * - Checks on every launch (short delay) and periodically for long-running sessions.
 * - Keeps a persistent update badge/pill in the header, Settings rail icon, and About tab.
 * - Shows a sticky notification with "Restart to install" and "Later" so users never miss
 *   an update behind a 20-second auto-dismiss timer.
 * - Never restarts on its own, and never installs over unsaved work.
 */

import { state, $ } from '../core/state.js';
import * as ipc from '../core/ipc.js';
import * as toast from '../ui/toast.js';
import * as commandsModule from '../core/commands.js';

const LAUNCH_CHECK_DELAY_MS = 5000;
const RECHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

/** @type {{
 *   checking: boolean,
 *   configured: boolean | null,
 *   current: string,
 *   available: string | null,
 *   notes: string | null,
 *   unsupportedReason: string | null,
 *   error: string | null,
 *   checkedAt: number,
 *   snoozedVersion: string | null,
 * }} */
const updateState = {
  checking: false,
  configured: null,
  current: '',
  available: null,
  notes: null,
  unsupportedReason: null,
  error: null,
  checkedAt: 0,
  snoozedVersion: null,
};

let _versionPromise = null;
let _checkPromise = null;

/** Current snapshot of updater state for UI/tests. */
export function getUpdateState() {
  return { ...updateState };
}

function setHidden(el, hidden) {
  if (el) el.classList.toggle('hidden', !!hidden);
}

function formatShortNotes(raw) {
  if (!raw) return '';
  const lines = String(raw)
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^#{1,6}\s/.test(l))
    .slice(0, 6);
  return lines.join('\n');
}

/** Reflect the current version and update availability across header, rail, and About tab. */
export function syncUpdateUI() {
  if (typeof document === 'undefined') return;
  const hasUpdate = !!updateState.available;

  // Top header pill button
  const headerBtn = $('btnHeaderUpdate');
  const headerLabel = $('headerUpdateLabel');
  if (headerBtn) {
    setHidden(headerBtn, !hasUpdate);
    if (hasUpdate) {
      headerBtn.title = `BezierNotes ${updateState.available} is available — click to review & install`;
      headerBtn.setAttribute('aria-label', `Update available: BezierNotes ${updateState.available}`);
    }
  }
  if (headerLabel && hasUpdate) {
    headerLabel.textContent = `Update ${updateState.available}`;
  }

  // Settings rail & nav item indicator dots
  setHidden($('badgeSettingsUpdate'), !hasUpdate);
  setHidden($('settingsNavUpdateDot'), !hasUpdate);

  // About tab: live version badge
  const versionBadge = $('aboutVersionBadge');
  if (versionBadge) {
    versionBadge.textContent = updateState.current ? `v${updateState.current}` : 'Desktop build';
  }

  // About tab: update banner card
  const banner = $('aboutUpdateBanner');
  setHidden(banner, !hasUpdate);
  const bannerTitle = $('aboutUpdateBannerTitle');
  if (bannerTitle && hasUpdate) {
    bannerTitle.textContent = `BezierNotes ${updateState.available} is ready to install`;
  }
  const notesEl = $('aboutUpdateNotes');
  if (notesEl) {
    const short = formatShortNotes(updateState.notes);
    notesEl.textContent = short;
    setHidden(notesEl, !short);
  }

  // About tab: check button state
  const checkBtn = /** @type {HTMLButtonElement | null} */ ($('btnAboutCheckUpdates'));
  if (checkBtn) {
    checkBtn.disabled = !!updateState.checking;
    checkBtn.textContent = updateState.checking ? 'Checking…' : 'Check for Updates';
  }

  // About tab: status text line
  const statusEl = $('aboutUpdateStatus');
  if (statusEl) {
    if (updateState.checking) {
      statusEl.textContent = 'Checking GitHub Releases for updates…';
    } else if (updateState.error) {
      statusEl.textContent = `Could not check for updates: ${updateState.error}`;
    } else if (updateState.unsupportedReason) {
      statusEl.textContent = updateState.unsupportedReason;
    } else if (updateState.configured === false) {
      statusEl.textContent = 'Automatic updates are not configured in this build.';
    } else if (hasUpdate) {
      statusEl.textContent = `New version ${updateState.available} available (installed: ${updateState.current || 'unknown'}).`;
    } else if (updateState.checkedAt > 0 && updateState.current) {
      statusEl.textContent = `You're up to date (v${updateState.current}).`;
    } else if (updateState.current) {
      statusEl.textContent = `Installed version: v${updateState.current}.`;
    } else {
      statusEl.textContent = '';
    }
  }
}

/**
 * Populate the running binary's compiled version (never hardcoded in HTML).
 * Falls back gracefully when running outside the Tauri host (e.g., browser smoke tests).
 */
export async function loadAppVersion() {
  if (updateState.current) {
    syncUpdateUI();
    return updateState.current;
  }
  if (!ipc.getInvoke()) {
    syncUpdateUI();
    return '';
  }
  if (_versionPromise) return _versionPromise;
  _versionPromise = (async () => {
    try {
      const diag = await ipc.diagnosticInfo();
      const match = String(diag || '').match(/^BezierNotes\s+([^\s\r\n]+)/m);
      if (match && match[1]) {
        updateState.current = match[1];
        syncUpdateUI();
        return updateState.current;
      }
    } catch (_) {
      // Fall through to checkForUpdate below if diagnostic_info is unavailable.
    }
    try {
      const st = await ipc.checkForUpdate();
      if (st && st.current) {
        updateState.current = st.current;
        syncUpdateUI();
        return updateState.current;
      }
    } catch (_) {
      // Offline or unconfigured host.
    }
    syncUpdateUI();
    return '';
  })().finally(() => {
    _versionPromise = null;
  });
  return _versionPromise;
}

/** Check for updates now. Resolves to the backend's status (or null on failure). */
export async function checkForUpdates({ force = false } = {}) {
  if (!ipc.getInvoke()) return null;
  if (_checkPromise) return _checkPromise;

  updateState.checking = true;
  if (force) updateState.error = null;
  syncUpdateUI();

  _checkPromise = (async () => {
    let status;
    try {
      status = await ipc.checkForUpdate();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      updateState.error = msg;
      console.info('[inkwell/updates] update check failed:', err);
      if (force) {
        toast.showToast(`Could not check for updates: ${msg}`, 'error');
      }
      return null;
    }

    updateState.error = null;
    updateState.checkedAt = Date.now();
    if (status && status.current) updateState.current = status.current;
    updateState.configured = !!(status && status.configured);
    updateState.unsupportedReason = (status && status.unsupportedReason) || null;
    updateState.available = (status && status.available) || null;
    updateState.notes = (status && status.notes) || null;

    if (!status || !status.configured) {
      if (force && status && status.unsupportedReason) {
        toast.showToast(status.unsupportedReason, 'info');
      }
      return status;
    }

    if (status.available) {
      const shouldToast = force || updateState.snoozedVersion !== status.available;
      if (shouldToast) {
        const ver = status.available;
        toast.showToast(`BezierNotes ${ver} is available.`, 'info', {
          persistent: true,
          actions: [
            { label: 'Restart to install', onClick: () => installUpdate() },
            { label: 'Later', onClick: () => { updateState.snoozedVersion = ver; } },
          ],
        });
      }
    } else if (force) {
      updateState.snoozedVersion = null;
      toast.showToast(`You have the latest version (${status.current}).`, 'success');
    }
    return status;
  })().finally(() => {
    updateState.checking = false;
    _checkPromise = null;
    syncUpdateUI();
  });

  return _checkPromise;
}

export async function installUpdate() {
  if (state.isDirty) {
    const saved = await commandsModule.commands.execute('file.save');
    if (!saved) {
      toast.showToast('Save your changes first: installing the update restarts the app.', 'info');
      return false;
    }
  }
  let unlisten = null;
  try {
    const listen = window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen;
    if (typeof listen === 'function') {
      unlisten = await listen('update-download-progress', (ev) => {
        const p = ev && ev.payload;
        if (!p) return;
        if (p.finished) {
          toast.showToast('Installing update and restarting…', 'info');
        } else if (p.total && p.total > 0) {
          const pct = Math.min(100, Math.round((p.downloaded / p.total) * 100));
          toast.showToast(`Downloading update… ${pct}%`, 'info');
        }
      });
    }
    toast.showToast('Downloading the update…', 'info');
    await ipc.installUpdate();
    return true;
  } catch (err) {
    toast.showToast('Update failed: ' + err, 'error');
    return false;
  } finally {
    if (typeof unlisten === 'function') {
      try { unlisten(); } catch (_) {}
    }
  }
}

export function initUpdates() {
  loadAppVersion();
  setTimeout(() => { checkForUpdates(); }, LAUNCH_CHECK_DELAY_MS);
  setInterval(() => { checkForUpdates(); }, RECHECK_INTERVAL_MS);
}
