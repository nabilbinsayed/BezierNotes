//! Window chrome, stylus streaming, dirty flag, logging and PDFium status.

use super::*;

#[tauri::command]
pub async fn start_stylus_stream(
    channel: tauri::ipc::Channel<crate::stylus_linux::StylusMessage>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.stop_stylus_stream();
    let is_running = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    if let Ok(mut g) = state.stylus_stop.lock() {
        *g = Some(is_running.clone());
    }
    crate::stylus_linux::spawn_stylus_worker(channel, is_running);
    Ok(())
}

#[tauri::command]
pub async fn force_close_window(app_handle: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    persist_window_geometry(&app_handle, state.inner());
    state.stop_stylus_stream();
    state.close_wal_and_wait(std::time::Duration::from_millis(500));
    state.cleanup_all_owned_temps();
    app_handle.exit(0);
    Ok(())
}

#[tauri::command]
pub fn set_window_title(title: String, window: tauri::Window) -> Result<(), String> {
    window.set_title(&title).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn reveal_in_file_manager(path_str: String) -> Result<(), String> {
    let path = PathBuf::from(&path_str);
    refuse_parent_dir(&path, "reveal path")?;
    let canonical = std::fs::canonicalize(&path)
        .map_err(|e| format!("File does not exist or cannot be resolved ({path:?}): {e}"))?;

    #[cfg(target_os = "windows")]
    {
        let display = canonical.to_string_lossy();
        let clean = display.strip_prefix(r"\\?\").unwrap_or(&display);
        std::process::Command::new("explorer")
            .arg(format!("/select,\"{clean}\""))
            .spawn()
            .map_err(|e| format!("Failed to open Explorer: {e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&canonical)
            .spawn()
            .map_err(|e| format!("Failed to open Finder: {e}"))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = if canonical.is_dir() {
            canonical.as_path()
        } else {
            canonical.parent().unwrap_or(canonical.as_path())
        };
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("Failed to open file manager: {e}"))?;
        Ok(())
    }
}

pub(crate) fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "Only http:// and https:// links can be opened externally".to_string())?;
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control() || matches!(ch, '"' | '\'' | '`' | '\\'))
    {
        return Err("External URL contains disallowed characters".to_string());
    }
    let host_port = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host_port.rsplit('@').next().unwrap_or("");
    if host.is_empty() || host.starts_with(':') {
        return Err("External URL must include a valid host".to_string());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = validate_external_url(&url)?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &trimmed])
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
    }
}

#[tauri::command]
pub async fn set_document_dirty(
    dirty: bool,
    doc_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let sess = state.existing_session(doc_id.as_deref())?;
    sess.is_dirty.store(dirty, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub fn log_frontend(msg: String) {
    eprintln!("[frontend] {msg}");
}

#[tauri::command]
pub fn get_initial_file() -> Option<String> {
    std::env::args().nth(1).filter(|p| !p.starts_with('-'))
}

#[tauri::command]
pub async fn minimize_window(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn toggle_maximize_window(window: tauri::Window) -> Result<(), String> {
    let is_max = window.is_maximized().map_err(|e| e.to_string())?;
    if is_max {
        window.unmaximize().map_err(|e| e.to_string())
    } else {
        window.maximize().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn close_window(window: tauri::Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

fn keymap_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|d| d.join("keymap.json"))
}

pub(crate) fn load_keymap_from_path(path: &Path) -> Result<Option<String>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("Failed to read keymap ({path:?}): {e}"))?;
    let val: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid keymap JSON ({path:?}): {e}"))?;
    if !val.is_object() {
        return Err("Keymap JSON must be an object".to_string());
    }
    Ok(Some(raw))
}

pub(crate) fn save_keymap_to_path(path: &Path, keymap_json: &str) -> Result<bool, String> {
    let val: serde_json::Value = serde_json::from_str(keymap_json)
        .map_err(|e| format!("Invalid keymap JSON: {e}"))?;
    if !val.is_object() {
        return Err("Keymap JSON must be an object".to_string());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create config directory ({parent:?}): {e}"))?;
    }
    let pretty = serde_json::to_string_pretty(&val)
        .map_err(|e| format!("Failed to serialize keymap JSON: {e}"))?;
    atomic_write(path, pretty.as_bytes())
        .map_err(|e| format!("Failed to write keymap ({path:?}): {e}"))?;
    Ok(true)
}

#[tauri::command]
pub async fn load_keymap(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(path) = keymap_path(&app) else {
        return Ok(None);
    };
    load_keymap_from_path(&path)
}

#[tauri::command]
pub async fn save_keymap(keymap_json: String, app: tauri::AppHandle) -> Result<bool, String> {
    let Some(path) = keymap_path(&app) else {
        return Ok(false);
    };
    save_keymap_to_path(&path, &keymap_json)
}

fn pipe_to_clipboard_cmd(program: &str, args: &[&str], bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{program}: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(bytes)
            .map_err(|e| format!("{program} write: {e}"))?;
    }
    let status = child
        .wait()
        .map_err(|e| format!("{program} wait: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{program} exited with {status}"))
    }
}

fn write_clipboard_text_blocking(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let bytes = text.as_bytes();

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if std::env::var_os("WAYLAND_DISPLAY").is_some()
            && pipe_to_clipboard_cmd("wl-copy", &["--type", "text/plain;charset=utf-8"], bytes).is_ok()
        {
            return true;
        }
        if pipe_to_clipboard_cmd("xclip", &["-selection", "clipboard"], bytes).is_ok() {
            return true;
        }
        if pipe_to_clipboard_cmd("xsel", &["--clipboard", "--input"], bytes).is_ok() {
            return true;
        }
        false
    }

    #[cfg(target_os = "macos")]
    {
        pipe_to_clipboard_cmd("pbcopy", &[], bytes).is_ok()
    }

    #[cfg(target_os = "windows")]
    {
        pipe_to_clipboard_cmd(
            "powershell",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
            ],
            bytes,
        )
        .is_ok()
    }
}

/// Write plain UTF-8 text to the OS clipboard natively so WebKitGTK / Wayland
/// clipboard permission quirks on `tauri://localhost` cannot block text copy.
/// Returns `true` if a native clipboard backend succeeded, or `false` to let
/// the frontend fall back to Web Clipboard APIs.
#[tauri::command]
pub async fn write_clipboard_text(text: String) -> Result<bool, String> {
    if text.is_empty() {
        return Ok(false);
    }
    tauri::async_runtime::spawn_blocking(move || write_clipboard_text_blocking(&text))
        .await
        .map_err(|e| format!("Clipboard task failed: {e}"))
}

/// One tick of the autosave scheduler (Plan 090). The frontend reports what
/// it knows; `FlushPolicy` (SPEC §5: 20 s pen idle, focus loss, 3 min
/// ceiling) decides. Returns the reason to save now, or None.
#[tauri::command]
pub fn autosave_tick(dirty: bool, since_input_s: f64, since_flush_s: f64, focus_lost: bool) -> Option<String> {
    use inkwell_core::wal::{FlushPolicy, FlushReason, FlushSignals};
    let signals = FlushSignals { dirty, focus_lost, explicit: false, closing: false };
    FlushPolicy::default().decide(signals, since_input_s, since_flush_s).map(|r| {
        match r {
            FlushReason::Idle => "idle",
            FlushReason::MaxInterval => "interval",
            FlushReason::FocusLost => "focus",
            FlushReason::Explicit => "explicit",
            FlushReason::Closing => "closing",
        }
        .to_string()
    })
}

#[cfg(test)]
mod autosave_tick_tests {
    use super::autosave_tick;

    #[test]
    fn follows_the_spec_flush_policy() {
        assert_eq!(autosave_tick(false, 999.0, 999.0, true), None, "clean documents never save");
        assert_eq!(autosave_tick(true, 5.0, 5.0, false), None, "still drawing");
        assert_eq!(autosave_tick(true, 20.0, 30.0, false).as_deref(), Some("idle"));
        assert_eq!(autosave_tick(true, 1.0, 180.0, false).as_deref(), Some("interval"));
        assert_eq!(autosave_tick(true, 1.0, 1.0, true).as_deref(), Some("focus"));
    }

    #[test]
    fn keymap_persists_and_validates_object_json() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/keymap.json");
        assert_eq!(super::load_keymap_from_path(&path).unwrap(), None);
        assert!(super::save_keymap_to_path(&path, "[]").is_err());

        super::save_keymap_to_path(&path, r#"{"file.save":"Ctrl+Shift+S"}"#).unwrap();
        let loaded = super::load_keymap_from_path(&path).unwrap().expect("keymap present");
        let parsed: serde_json::Value = serde_json::from_str(&loaded).unwrap();
        assert_eq!(parsed["file.save"], "Ctrl+Shift+S");
    }

    #[test]
    fn clipboard_helper_rejects_empty_and_missing_program() {
        assert!(!super::write_clipboard_text_blocking(""));
        assert!(super::pipe_to_clipboard_cmd("__nonexistent_clipboard_bin__", &[], b"hi").is_err());
    }
}
