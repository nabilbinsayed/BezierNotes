//! System theme detection & live Omarchy palette syncing.
//!
//! - On Omarchy Linux, reads `$XDG_STATE_HOME/omarchy/current/theme/colors.toml`
//!   (falling back to `~/.local/state/omarchy/current/theme/colors.toml` and
//!   `~/.config/omarchy/current/theme/colors.toml`) for both light/dark mode and
//!   the active color palette, and emits `system-theme-changed` when Omarchy
//!   switches themes so BezierNotes updates live without restarting.
//! - On other Linux desktops, falls back to `gsettings org.gnome.desktop.interface color-scheme`.
//! - On Windows/macOS, returns `source: "none"` so the frontend follows native
//!   `prefers-color-scheme` and Tauri window theme events.

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmarchyPalette {
    pub background: String,
    pub dark_background: Option<String>,
    pub darker_background: Option<String>,
    pub lighter_background: Option<String>,
    pub foreground: String,
    pub dark_foreground: Option<String>,
    pub muted: Option<String>,
    pub accent: String,
    pub selection: Option<String>,
    pub red: Option<String>,
    pub green: Option<String>,
    pub yellow: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemThemeInfo {
    /// `"omarchy"` | `"gsettings"` | `"none"`
    pub source: String,
    /// `"light"` | `"dark"`
    pub mode: String,
    pub name: Option<String>,
    pub palette: Option<OmarchyPalette>,
}

fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn relative_luminance(hex: &str) -> Option<f64> {
    if !is_hex_color(hex) {
        return None;
    }
    let parse_ch = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    let (r, g, b) = (parse_ch(1)?, parse_ch(3)?, parse_ch(5)?);
    let lin = |v: u8| {
        let s = f64::from(v) / 255.0;
        if s <= 0.03928 { s / 12.92 } else { ((s + 0.055) / 1.055).powf(2.4) }
    };
    Some(0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b))
}

/// Minimal strict parser for Omarchy's flat `key = "value"` `colors.toml`.
pub fn parse_omarchy_colors_toml(content: &str, name: Option<String>) -> Option<SystemThemeInfo> {
    let mut map: HashMap<&str, &str> = HashMap::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with('[') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        let unquoted = if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            &val[1..val.len() - 1]
        } else {
            val
        };
        map.insert(key, unquoted.trim());
    }

    let get_hex = |k: &str| -> Option<String> {
        let v = map.get(k)?;
        is_hex_color(v).then(|| (*v).to_ascii_lowercase())
    };

    let background = get_hex("background")?;
    let foreground = get_hex("foreground")?;
    let accent = get_hex("accent").unwrap_or_else(|| foreground.clone());

    let mode = match map.get("mode").map(|m| m.to_ascii_lowercase()).as_deref() {
        Some("light") => "light".to_string(),
        Some("dark") => "dark".to_string(),
        _ => {
            if relative_luminance(&background).unwrap_or(0.0) > 0.45 {
                "light".to_string()
            } else {
                "dark".to_string()
            }
        }
    };

    Some(SystemThemeInfo {
        source: "omarchy".to_string(),
        mode,
        name,
        palette: Some(OmarchyPalette {
            background,
            dark_background: get_hex("dark_background"),
            darker_background: get_hex("darker_background"),
            lighter_background: get_hex("lighter_background"),
            foreground,
            dark_foreground: get_hex("dark_foreground"),
            muted: get_hex("muted"),
            accent,
            selection: get_hex("selection"),
            red: get_hex("red"),
            green: get_hex("green"),
            yellow: get_hex("yellow"),
        }),
    })
}

#[cfg(target_os = "linux")]
fn omarchy_current_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(state) = std::env::var_os("XDG_STATE_HOME").filter(|v| !v.is_empty()) {
        dirs.push(PathBuf::from(state).join("omarchy").join("current"));
    }
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        let h = PathBuf::from(home);
        let fallback_state = h.join(".local").join("state").join("omarchy").join("current");
        if !dirs.contains(&fallback_state) {
            dirs.push(fallback_state);
        }
        dirs.push(h.join(".config").join("omarchy").join("current"));
    }
    dirs
}

#[cfg(target_os = "linux")]
fn read_omarchy_theme() -> Option<SystemThemeInfo> {
    for base in omarchy_current_dirs() {
        let colors_path = base.join("theme").join("colors.toml");
        if let Ok(content) = std::fs::read_to_string(&colors_path) {
            let name = std::fs::read_to_string(base.join("theme.name"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            if let Some(info) = parse_omarchy_colors_toml(&content, name) {
                return Some(info);
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn read_gsettings_color_scheme() -> Option<SystemThemeInfo> {
    let output = std::process::Command::new("gsettings")
        .args(["get", "org.gnome.desktop.interface", "color-scheme"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let val = String::from_utf8_lossy(&output.stdout).trim().to_ascii_lowercase();
    let mode = if val.contains("prefer-dark") {
        "dark"
    } else if val.contains("prefer-light") || val.contains("default") {
        "light"
    } else {
        return None;
    };
    Some(SystemThemeInfo {
        source: "gsettings".to_string(),
        mode: mode.to_string(),
        name: None,
        palette: None,
    })
}

pub fn detect_system_theme() -> SystemThemeInfo {
    #[cfg(target_os = "linux")]
    {
        if let Some(info) = read_omarchy_theme() {
            return info;
        }
        if let Some(info) = read_gsettings_color_scheme() {
            return info;
        }
    }
    SystemThemeInfo {
        source: "none".to_string(),
        mode: "dark".to_string(),
        name: None,
        palette: None,
    }
}

#[tauri::command]
pub fn get_system_theme() -> SystemThemeInfo {
    detect_system_theme()
}

#[cfg(target_os = "linux")]
fn file_stamp(path: &Path) -> Option<(std::time::SystemTime, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// Start a low-overhead watcher for live Omarchy theme changes (2 `stat()` calls / 1.5 s).
#[cfg(target_os = "linux")]
pub fn start_theme_watcher(app: tauri::AppHandle) {
    use tauri::Emitter;
    let dirs = omarchy_current_dirs();
    if dirs.is_empty() {
        return;
    }
    std::thread::Builder::new()
        .name("omarchy-theme-watcher".into())
        .spawn(move || {
            let snapshot = || -> Vec<Option<(std::time::SystemTime, u64)>> {
                dirs.iter()
                    .flat_map(|d| [file_stamp(&d.join("theme.generation")), file_stamp(&d.join("theme").join("colors.toml"))])
                    .collect()
            };
            let mut last_stamp = snapshot();
            let mut last_info = detect_system_theme();
            loop {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                let cur_stamp = snapshot();
                if cur_stamp == last_stamp {
                    continue;
                }
                last_stamp = cur_stamp;
                let info = detect_system_theme();
                if info != last_info {
                    last_info = info.clone();
                    let _ = app.emit("system-theme-changed", info);
                }
            }
        })
        .ok();
}

#[cfg(not(target_os = "linux"))]
pub fn start_theme_watcher(_app: tauri::AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_omarchy_dark_colors_toml() {
        let toml = r##"
# comment
mode = "dark"
accent = "#e6dac2"
background = "#14120f"
dark_background = "#0e0c0a"
darker_background = "#090807"
lighter_background = "#26231e"
foreground = "#e6dac2"
dark_foreground = "#a89f8c"
muted = "#7f7767"
selection = "#46302a"
red = "#ff5a42"
green = "#9fc0a6"
yellow = "#e3cb97"
"##;
        let info = parse_omarchy_colors_toml(toml, Some("old-bone".into())).unwrap();
        assert_eq!(info.source, "omarchy");
        assert_eq!(info.mode, "dark");
        assert_eq!(info.name.as_deref(), Some("old-bone"));
        let p = info.palette.unwrap();
        assert_eq!(p.background, "#14120f");
        assert_eq!(p.accent, "#e6dac2");
        assert_eq!(p.red.as_deref(), Some("#ff5a42"));
    }

    #[test]
    fn infers_light_mode_from_bright_background() {
        let toml = r##"
background = "#f8f6f1"
foreground = "#17171b"
accent = "#2338d6"
"##;
        let info = parse_omarchy_colors_toml(toml, Some("paper".into())).unwrap();
        assert_eq!(info.mode, "light");
        assert_eq!(info.palette.unwrap().accent, "#2338d6");
    }

    #[test]
    fn rejects_missing_or_invalid_required_colors() {
        assert!(parse_omarchy_colors_toml("background = \"not-a-color\"\nforeground = \"#ffffff\"", None).is_none());
        assert!(parse_omarchy_colors_toml("background = \"#000000\"", None).is_none());
    }
}
