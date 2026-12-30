//! Window chrome, stylus streaming, dirty flag, logging and PDFium status.

use super::*;

#[tauri::command]
pub async fn start_stylus_stream(
    channel: tauri::ipc::Channel<crate::stylus_linux::StylusMessage>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.stop_stylus_stream();
    state.stylus_hub.set_channel(channel);
    let is_running = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    if let Ok(mut g) = state.stylus_stop.lock() {
        *g = Some(is_running.clone());
    }
    crate::stylus_linux::spawn_stylus_worker(state.stylus_hub.clone(), is_running);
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
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&canonical)
            .spawn()
            .map_err(|e| format!("Failed to open Finder: {e}"))?;
        Ok(())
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
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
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

const MAX_CLIPBOARD_IMAGE_BYTES: usize = 25 * 1024 * 1024;
const MAX_CLIPBOARD_TEXT_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ClipboardPayload {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

fn parse_raster_data_url(data_url: &str) -> Option<(&'static str, Vec<u8>)> {
    let (header, b64) = data_url.split_once(',')?;
    let lower = header.to_ascii_lowercase();
    if !lower.ends_with(";base64") {
        return None;
    }
    let mime = match lower.strip_prefix("data:")?.strip_suffix(";base64")? {
        "image/png" => "image/png",
        "image/jpeg" | "image/jpg" => "image/jpeg",
        "image/webp" => "image/webp",
        "image/gif" => "image/gif",
        _ => return None,
    };
    let bytes = decode_base64(b64)?;
    if bytes.is_empty() || bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return None;
    }
    Some((mime, bytes))
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn raster_mime_for_extension(path: &std::path::Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn percent_decode_path(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn image_payload_from_uri_list(uri_list: &str) -> Option<ClipboardPayload> {
    for raw_line in uri_list.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let path_part = line
            .strip_prefix("file://localhost")
            .or_else(|| line.strip_prefix("file://"))?;
        let decoded = percent_decode_path(path_part);
        let path = std::path::PathBuf::from(&decoded);
        let mime = raster_mime_for_extension(&path)?;
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() || meta.len() == 0 || meta.len() as usize > MAX_CLIPBOARD_IMAGE_BYTES {
            continue;
        }
        let bytes = std::fs::read(&path).ok()?;
        if bytes.is_empty() || bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
            continue;
        }
        return Some(ClipboardPayload {
            kind: "image".to_string(),
            data_url: Some(format!("data:{mime};base64,{}", encode_base64(&bytes))),
            text: None,
        });
    }
    None
}

fn read_cmd_stdout_capped(program: &str, args: &[&str], max_bytes: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| format!("{program}: {e}"))?;
    let mut buf = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        stdout
            .take((max_bytes as u64).saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|e| format!("{program} read: {e}"))?;
    }
    let status = child.wait().map_err(|e| format!("{program} wait: {e}"))?;
    if !status.success() {
        return Err(format!("{program} exited with {status}"));
    }
    if buf.len() > max_bytes {
        return Err(format!("{program} output exceeded {max_bytes} bytes"));
    }
    Ok(buf)
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn select_preferred_image_mime(types: &[String]) -> Option<(&'static str, String)> {
    const PREFS: &[(&str, &str)] = &[
        ("image/png", "image/png"),
        ("image/jpeg", "image/jpeg"),
        ("image/jpg", "image/jpeg"),
        ("image/webp", "image/webp"),
        ("image/gif", "image/gif"),
    ];
    for (needle, canonical) in PREFS {
        if let Some(found) = types.iter().find(|t| t.eq_ignore_ascii_case(needle)) {
            return Some((*canonical, found.clone()));
        }
    }
    None
}

fn read_clipboard_content_blocking() -> Option<ClipboardPayload> {
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            if let Ok(raw_types) = read_cmd_stdout_capped("wl-paste", &["--list-types"], 64 * 1024) {
                let types: Vec<String> = String::from_utf8_lossy(&raw_types)
                    .lines()
                    .map(|l| l.trim().to_string())
                    .filter(|l| !l.is_empty())
                    .collect();
                if let Some((canonical, offered)) = select_preferred_image_mime(&types) {
                    if let Ok(bytes) = read_cmd_stdout_capped(
                        "wl-paste",
                        &["--no-newline", "--type", &offered],
                        MAX_CLIPBOARD_IMAGE_BYTES,
                    ) {
                        if !bytes.is_empty() {
                            return Some(ClipboardPayload {
                                kind: "image".to_string(),
                                data_url: Some(format!(
                                    "data:{canonical};base64,{}",
                                    encode_base64(&bytes)
                                )),
                                text: None,
                            });
                        }
                    }
                }
                if types.iter().any(|t| t.eq_ignore_ascii_case("text/uri-list")) {
                    if let Ok(bytes) = read_cmd_stdout_capped(
                        "wl-paste",
                        &["--no-newline", "--type", "text/uri-list"],
                        256 * 1024,
                    ) {
                        if let Some(payload) =
                            image_payload_from_uri_list(&String::from_utf8_lossy(&bytes))
                        {
                            return Some(payload);
                        }
                    }
                }
                if let Some(text_mime) = types
                    .iter()
                    .find(|t| t.eq_ignore_ascii_case("text/plain;charset=utf-8"))
                    .or_else(|| types.iter().find(|t| t.eq_ignore_ascii_case("text/plain")))
                {
                    if let Ok(bytes) = read_cmd_stdout_capped(
                        "wl-paste",
                        &["--no-newline", "--type", text_mime],
                        MAX_CLIPBOARD_TEXT_BYTES,
                    ) {
                        let text = String::from_utf8_lossy(&bytes).into_owned();
                        if !text.trim().is_empty() {
                            return Some(ClipboardPayload {
                                kind: "text".to_string(),
                                data_url: None,
                                text: Some(text),
                            });
                        }
                    }
                }
            }
        }

        // X11 fallback via xclip
        if let Ok(raw_targets) = read_cmd_stdout_capped(
            "xclip",
            &["-selection", "clipboard", "-t", "TARGETS", "-o"],
            64 * 1024,
        ) {
            let types: Vec<String> = String::from_utf8_lossy(&raw_targets)
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect();
            if let Some((canonical, offered)) = select_preferred_image_mime(&types) {
                if let Ok(bytes) = read_cmd_stdout_capped(
                    "xclip",
                    &["-selection", "clipboard", "-t", &offered, "-o"],
                    MAX_CLIPBOARD_IMAGE_BYTES,
                ) {
                    if !bytes.is_empty() {
                        return Some(ClipboardPayload {
                            kind: "image".to_string(),
                            data_url: Some(format!(
                                "data:{canonical};base64,{}",
                                encode_base64(&bytes)
                            )),
                            text: None,
                        });
                    }
                }
            }
            if types.iter().any(|t| t.eq_ignore_ascii_case("text/uri-list")) {
                if let Ok(bytes) = read_cmd_stdout_capped(
                    "xclip",
                    &["-selection", "clipboard", "-t", "text/uri-list", "-o"],
                    256 * 1024,
                ) {
                    if let Some(payload) =
                        image_payload_from_uri_list(&String::from_utf8_lossy(&bytes))
                    {
                        return Some(payload);
                    }
                }
            }
            if let Ok(bytes) =
                read_cmd_stdout_capped("xclip", &["-selection", "clipboard", "-o"], MAX_CLIPBOARD_TEXT_BYTES)
            {
                let text = String::from_utf8_lossy(&bytes).into_owned();
                if !text.trim().is_empty() {
                    return Some(ClipboardPayload {
                        kind: "text".to_string(),
                        data_url: None,
                        text: Some(text),
                    });
                }
            }
        }
        None
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(bytes) = read_cmd_stdout_capped("pngpaste", &["-"], MAX_CLIPBOARD_IMAGE_BYTES) {
            if !bytes.is_empty() {
                return Some(ClipboardPayload {
                    kind: "image".to_string(),
                    data_url: Some(format!("data:image/png;base64,{}", encode_base64(&bytes))),
                    text: None,
                });
            }
        }
        let tmp = std::env::temp_dir().join(format!(
            "beziernotes-clip-{}.png",
            std::process::id()
        ));
        let script = format!(
            "try\nset d to the clipboard as «class PNGf»\nset f to open for access POSIX file \"{}\" with write permission\nset eof f to 0\nwrite d to f\nclose access f\nreturn \"ok\"\nend try",
            tmp.to_string_lossy().replace('"', "\\\"")
        );
        if let Ok(out) = read_cmd_stdout_capped("osascript", &["-e", &script], 1024) {
            if String::from_utf8_lossy(&out).trim() == "ok" {
                let bytes = std::fs::read(&tmp).ok();
                let _ = std::fs::remove_file(&tmp);
                if let Some(bytes) = bytes {
                    if !bytes.is_empty() && bytes.len() <= MAX_CLIPBOARD_IMAGE_BYTES {
                        return Some(ClipboardPayload {
                            kind: "image".to_string(),
                            data_url: Some(format!("data:image/png;base64,{}", encode_base64(&bytes))),
                            text: None,
                        });
                    }
                }
            } else {
                let _ = std::fs::remove_file(&tmp);
            }
        }
        if let Ok(bytes) = read_cmd_stdout_capped("pbpaste", &[], MAX_CLIPBOARD_TEXT_BYTES) {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            if !text.trim().is_empty() {
                return Some(ClipboardPayload {
                    kind: "text".to_string(),
                    data_url: None,
                    text: Some(text),
                });
            }
        }
        None
    }

    #[cfg(target_os = "windows")]
    {
        let ps_img = "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($null -ne $img) { $ms = New-Object System.IO.MemoryStream; $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); [Convert]::ToBase64String($ms.ToArray()) }";
        if let Ok(bytes) = read_cmd_stdout_capped(
            "powershell",
            &["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-STA", "-Command", ps_img],
            MAX_CLIPBOARD_IMAGE_BYTES * 4 / 3 + 1024,
        ) {
            let b64 = String::from_utf8_lossy(&bytes).trim().to_string();
            if !b64.is_empty() {
                return Some(ClipboardPayload {
                    kind: "image".to_string(),
                    data_url: Some(format!("data:image/png;base64,{b64}")),
                    text: None,
                });
            }
        }
        if let Ok(bytes) = read_cmd_stdout_capped(
            "powershell",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
            ],
            MAX_CLIPBOARD_TEXT_BYTES,
        ) {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            if !text.trim().is_empty() {
                return Some(ClipboardPayload {
                    kind: "text".to_string(),
                    data_url: None,
                    text: Some(text),
                });
            }
        }
        None
    }
}

fn write_clipboard_image_blocking(data_url: &str) -> bool {
    let Some((mime, bytes)) = parse_raster_data_url(data_url) else {
        return false;
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if std::env::var_os("WAYLAND_DISPLAY").is_some()
            && pipe_to_clipboard_cmd("wl-copy", &["--type", mime], &bytes).is_ok()
        {
            return true;
        }
        if pipe_to_clipboard_cmd("xclip", &["-selection", "clipboard", "-t", mime], &bytes).is_ok() {
            return true;
        }
        false
    }

    #[cfg(target_os = "macos")]
    {
        let _ = mime;
        let tmp = std::env::temp_dir().join(format!("beziernotes-copy-{}.png", std::process::id()));
        if std::fs::write(&tmp, &bytes).is_err() {
            return false;
        }
        let script = format!(
            "set the clipboard to (read (POSIX file \"{}\") as «class PNGf»)",
            tmp.to_string_lossy().replace('"', "\\\"")
        );
        let ok = read_cmd_stdout_capped("osascript", &["-e", &script], 1024).is_ok();
        let _ = std::fs::remove_file(&tmp);
        ok
    }

    #[cfg(target_os = "windows")]
    {
        let _ = mime;
        let tmp = std::env::temp_dir().join(format!("beziernotes-copy-{}.png", std::process::id()));
        if std::fs::write(&tmp, &bytes).is_err() {
            return false;
        }
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img = [System.Drawing.Image]::FromFile('{}'); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose()",
            tmp.to_string_lossy().replace('\'', "''")
        );
        let ok = read_cmd_stdout_capped(
            "powershell",
            &["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-STA", "-Command", &script],
            1024,
        )
        .is_ok();
        let _ = std::fs::remove_file(&tmp);
        ok
    }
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

/// Read an image (PNG/JPEG/WebP/GIF or copied local image file URI) or plain
/// UTF-8 text from the OS clipboard natively, bypassing WebKitGTK/Wayland
/// `navigator.clipboard.read()` permission denials on `tauri://localhost`.
#[tauri::command]
pub async fn read_clipboard_content() -> Result<Option<ClipboardPayload>, String> {
    tauri::async_runtime::spawn_blocking(read_clipboard_content_blocking)
        .await
        .map_err(|e| format!("Clipboard read task failed: {e}"))
}

/// Write a raster image data URL to the OS clipboard natively so copying an
/// image from BezierNotes works across external apps on Wayland/X11/macOS/Windows.
#[tauri::command]
pub async fn write_clipboard_image(data_url: String) -> Result<bool, String> {
    if data_url.is_empty() {
        return Ok(false);
    }
    tauri::async_runtime::spawn_blocking(move || write_clipboard_image_blocking(&data_url))
        .await
        .map_err(|e| format!("Clipboard image write task failed: {e}"))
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

    #[test]
    fn clipboard_base64_data_url_and_uri_list_round_trip() {
        let sample = b"\x89PNG\r\n\x1a\nhello";
        let b64 = super::encode_base64(sample);
        assert_eq!(super::decode_base64(&b64).as_deref(), Some(sample.as_slice()));

        let url = format!("data:image/png;base64,{b64}");
        let (mime, bytes) = super::parse_raster_data_url(&url).expect("valid png data url");
        assert_eq!(mime, "image/png");
        assert_eq!(bytes, sample);
        assert!(super::parse_raster_data_url("data:image/svg+xml;base64,PHN2Zz4=").is_none());

        let mimes = vec!["text/plain".to_string(), "image/jpeg".to_string(), "image/png".to_string()];
        assert_eq!(
            super::select_preferred_image_mime(&mimes),
            Some(("image/png", "image/png".to_string()))
        );

        let dir = tempfile::tempdir().unwrap();
        let img_path = dir.path().join("my shot.png");
        std::fs::write(&img_path, sample).unwrap();
        let encoded_uri = format!(
            "file://{}",
            img_path.to_string_lossy().replace(' ', "%20")
        );
        let payload = super::image_payload_from_uri_list(&encoded_uri).expect("uri image payload");
        assert_eq!(payload.kind, "image");
        assert_eq!(payload.data_url.as_deref(), Some(url.as_str()));
    }
}
