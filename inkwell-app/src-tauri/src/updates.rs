//! Auto-update (Plan 098), via `tauri-plugin-updater` and a signed
//! `latest.json` published with each GitHub release.
//!
//! The updater needs a signing public key in `tauri.conf.json`
//! (`plugins.updater.pubkey`), and the release workflow needs the matching
//! private key as a secret (see docs/release.md). Until that is set up the
//! plugin is not registered and the checks report "not configured", so an
//! unconfigured build never fails to start.
//!
//! An update is never installed over unsaved work: `install_update` refuses
//! while the document is dirty (the frontend saves first).

use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_updater::UpdaterExt;

/// Whether this runtime packaging supports self-replacing in-app updates.
/// Store builds (`--features store`, e.g. Microsoft Store MSIX) let the Store
/// manage updates. On Linux, only AppImage bundles can be replaced in-place by
/// `tauri-plugin-updater`; `.deb`, `.rpm`, AUR, and local builds update via the
/// package manager.
fn supports_in_app_update() -> bool {
    if cfg!(feature = "store") {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty())
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

fn unsupported_update_message() -> &'static str {
    if cfg!(feature = "store") {
        "Updates are managed automatically by the Microsoft Store."
    } else {
        "In-app updates apply to AppImage installs. Update via your system package manager or GitHub Releases."
    }
}

/// Whether this build carries an updater public key AND can self-update.
pub fn configured<R: Runtime>(app: &AppHandle<R>) -> bool {
    let has_key = app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .is_some_and(|k| !k.trim().is_empty());
    has_key && supports_in_app_update()
}

/// Register the updater plugin when configured (call from `setup`).
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    if !configured(app) {
        if !supports_in_app_update() {
            if cfg!(feature = "store") {
                eprintln!("[inkwell] Auto-update disabled (Microsoft Store build).");
            } else {
                eprintln!("[inkwell] Auto-update skipped (non-AppImage Linux install); use package manager.");
            }
        } else {
            eprintln!("[inkwell] Auto-update not configured (no updater pubkey); update checks are off.");
        }
        return;
    }
    if let Err(e) = app.plugin(tauri_plugin_updater::Builder::new().build()) {
        crate::diagnostics::append("UPDATER", &format!("could not start the updater: {e}"));
    }
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub configured: bool,
    pub current: String,
    /// The newer version available, if any.
    pub available: Option<String>,
    pub notes: Option<String>,
    /// Human-readable reason when in-app updates are disabled for this install type.
    pub unsupported_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgressPayload {
    downloaded: u64,
    total: Option<u64>,
    finished: bool,
}

#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> Result<UpdateStatus, String> {
    let mut st = UpdateStatus { current: env!("CARGO_PKG_VERSION").into(), ..Default::default() };
    if !supports_in_app_update() {
        st.unsupported_reason = Some(unsupported_update_message().into());
        return Ok(st);
    }
    if !configured(&app) {
        return Ok(st);
    }
    st.configured = true;
    let updater = app.updater().map_err(|e| e.to_string())?;
    if let Some(u) = updater.check().await.map_err(|e| e.to_string())? {
        st.available = Some(u.version.clone());
        st.notes = u.body.clone();
    }
    Ok(st)
}

/// Download, verify (signature) and install the update, then restart.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    if !supports_in_app_update() {
        return Err(unsupported_update_message().into());
    }
    if !configured(&app) {
        return Err("Updates are not configured in this build.".into());
    }
    {
        let state = app.state::<crate::state::AppState>();
        if state.any_session_dirty() {
            return Err("Save your changes before updating: the app restarts to install.".into());
        }
    }
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Err("No update is available any more.".into());
    };
    let downloaded = AtomicU64::new(0);
    let last_pct = AtomicU64::new(u64::MAX);
    let progress_app = app.clone();
    let done_app = app.clone();
    update
        .download_and_install(
            move |chunk_len, content_len| {
                let total_so_far = downloaded.fetch_add(chunk_len as u64, Ordering::Relaxed) + chunk_len as u64;
                let pct = content_len
                    .filter(|&t| t > 0)
                    .map(|t| ((total_so_far.saturating_mul(100)) / t).min(100))
                    .unwrap_or(0);
                // Throttle UI progress events to every 5% (or every ~512 KB when total is unknown).
                let bucket = if content_len.is_some() { pct / 5 } else { total_so_far / (512 * 1024) };
                if last_pct.swap(bucket, Ordering::Relaxed) != bucket {
                    let _ = progress_app.emit(
                        "update-download-progress",
                        UpdateProgressPayload {
                            downloaded: total_so_far,
                            total: content_len,
                            finished: false,
                        },
                    );
                }
            },
            move || {
                let _ = done_app.emit(
                    "update-download-progress",
                    UpdateProgressPayload {
                        downloaded: 0,
                        total: None,
                        finished: true,
                    },
                );
            },
        )
        .await
        .map_err(|e| e.to_string())?;
    {
        let state = app.state::<crate::state::AppState>();
        if state.any_session_dirty() {
            return Err("Update downloaded, but you have unsaved edits made during the download. Save your work and restart to finish updating.".into());
        }
    }
    app.restart();
}
