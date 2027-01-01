//! System theme & accent detection with live Linux palette watching.
//!
//! Sources (checked in priority order):
//! - **Omarchy Linux**: `$XDG_STATE_HOME/omarchy/current/theme/colors.toml`
//!   (falls back to `~/.local/state/omarchy/...` and `~/.config/omarchy/...`).
//! - **KDE Plasma**: `~/.config/kdeglobals` (`[Colors:Window]`, `[Colors:View]`,
//!   `[Colors:Selection]`, `[General] ColorScheme`).
//! - **pywal (Linux)**: `$XDG_CACHE_HOME/wal/colors.json` (or `~/.cache/wal/colors.json`).
//! - **GNOME / GTK Linux**: `gsettings org.gnome.desktop.interface color-scheme`
//!   and GNOME 47+ `accent-color`.
//! - **Windows 10/11**: `AppsUseLightTheme` and `DWM\AccentColor` registry values.
//! - **macOS**: `AppleInterfaceStyle` and `AppleAccentColor` defaults.
//!
//! On Linux, a lightweight background thread polls `stat()` timestamps every
//! 1.5 s for Omarchy, KDE, and pywal theme files and emits `system-theme-changed`.
//! Native window `ThemeChanged` events also trigger immediate updates on every OS.

use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemPalette {
    pub background: String,
    pub dark_background: Option<String>,
    pub darker_background: Option<String>,
    pub lighter_background: Option<String>,
    pub foreground: String,
    pub dark_foreground: Option<String>,
    pub muted: Option<String>,
    pub accent: Option<String>,
    pub selection: Option<String>,
    pub red: Option<String>,
    pub green: Option<String>,
    pub yellow: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemThemeInfo {
    /// `"omarchy"` | `"kde"` | `"pywal"` | `"gsettings"` | `"windows"` | `"macos"` | `"none"`
    pub source: String,
    /// `"light"` | `"dark"`
    pub mode: String,
    pub name: Option<String>,
    /// Optional OS/desktop accent hex (`#rrggbb`), independent of full surface palette.
    pub accent: Option<String>,
    /// Full surface palette (Omarchy, KDE Plasma, pywal).
    pub palette: Option<SystemPalette>,
}

fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn rgb_to_hex(r: u8, g: u8, b: u8) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

fn parse_rgb_triplet(s: &str) -> Option<String> {
    let mut parts = s.split(',').map(|p| p.trim().parse::<u8>().ok());
    let r = parts.next()??;
    let g = parts.next()??;
    let b = parts.next()??;
    if parts.next().is_some() {
        return None;
    }
    Some(rgb_to_hex(r, g, b))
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

fn mode_from_bg(bg: &str) -> String {
    if relative_luminance(bg).unwrap_or(0.0) > 0.45 {
        "light".to_string()
    } else {
        "dark".to_string()
    }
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
    let accent = get_hex("accent");

    let mode = match map.get("mode").map(|m| m.to_ascii_lowercase()).as_deref() {
        Some("light") => "light".to_string(),
        Some("dark") => "dark".to_string(),
        _ => mode_from_bg(&background),
    };

    Some(SystemThemeInfo {
        source: "omarchy".to_string(),
        mode,
        name,
        accent: accent.clone(),
        palette: Some(SystemPalette {
            background,
            dark_background: get_hex("dark_background"),
            darker_background: get_hex("darker_background"),
            lighter_background: get_hex("lighter_background"),
            foreground,
            dark_foreground: get_hex("dark_foreground"),
            muted: get_hex("muted"),
            accent,
            selection: get_hex("selection").or_else(|| get_hex("selection_background")),
            red: get_hex("red"),
            green: get_hex("green"),
            yellow: get_hex("yellow"),
        }),
    })
}

/// Parse KDE Plasma's `~/.config/kdeglobals` color sections.
pub fn parse_kdeglobals(content: &str) -> Option<SystemThemeInfo> {
    let mut section = String::new();
    let mut map: HashMap<(String, String), String> = HashMap::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].to_string();
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            map.insert((section.clone(), k.trim().to_string()), v.trim().to_string());
        }
    }

    let color = |sec: &str, key: &str| -> Option<String> {
        let raw = map.get(&(sec.to_string(), key.to_string()))?;
        if is_hex_color(raw) {
            Some(raw.to_ascii_lowercase())
        } else {
            parse_rgb_triplet(raw)
        }
    };

    let background = color("Colors:Window", "BackgroundNormal")?;
    let foreground = color("Colors:Window", "ForegroundNormal")?;
    let mode = mode_from_bg(&background);
    let view_bg = color("Colors:View", "BackgroundNormal");
    let hover = color("Colors:View", "DecorationHover").or_else(|| color("Colors:Button", "BackgroundAlternate"));
    let selection = color("Colors:Selection", "BackgroundNormal");
    let accent = color("General", "AccentColor")
        .or_else(|| selection.clone());
    let name = map
        .get(&("General".to_string(), "ColorScheme".to_string()))
        .cloned()
        .filter(|s| !s.is_empty());

    Some(SystemThemeInfo {
        source: "kde".to_string(),
        mode,
        name,
        accent: accent.clone(),
        palette: Some(SystemPalette {
            background,
            dark_background: view_bg.clone(),
            darker_background: view_bg,
            lighter_background: hover,
            foreground,
            dark_foreground: color("Colors:Window", "ForegroundInactive"),
            muted: color("Colors:Window", "ForegroundInactive"),
            accent,
            selection,
            red: color("Colors:View", "ForegroundNegative"),
            green: color("Colors:View", "ForegroundPositive"),
            yellow: color("Colors:View", "ForegroundNeutral"),
        }),
    })
}

/// Parse pywal's `colors.json` palette.
pub fn parse_pywal_json(content: &str) -> Option<SystemThemeInfo> {
    let val: serde_json::Value = serde_json::from_str(content).ok()?;
    let special = val.get("special")?;
    let colors = val.get("colors")?;
    let get = |obj: &serde_json::Value, key: &str| -> Option<String> {
        let s = obj.get(key)?.as_str()?.trim();
        is_hex_color(s).then(|| s.to_ascii_lowercase())
    };
    let background = get(special, "background")?;
    let foreground = get(special, "foreground")?;
    let accent = get(colors, "color4").or_else(|| get(colors, "color2")).or_else(|| get(colors, "color6"));
    let mode = mode_from_bg(&background);
    Some(SystemThemeInfo {
        source: "pywal".to_string(),
        mode,
        name: Some("pywal".to_string()),
        accent: accent.clone(),
        palette: Some(SystemPalette {
            background,
            dark_background: None,
            darker_background: None,
            lighter_background: get(colors, "color0"),
            foreground,
            dark_foreground: get(colors, "color7"),
            muted: get(colors, "color8"),
            accent,
            selection: get(colors, "color8"),
            red: get(colors, "color1"),
            green: get(colors, "color2"),
            yellow: get(colors, "color3"),
        }),
    })
}

/// Map GNOME 47+ `accent-color` enum names to their official Libadwaita hex values.
pub fn map_gnome_accent(raw: &str) -> Option<String> {
    let clean = raw.trim().trim_matches('\'').trim_matches('"').to_ascii_lowercase();
    let hex = match clean.as_str() {
        "blue" => "#3584e4",
        "teal" => "#2190a4",
        "green" => "#3a944a",
        "yellow" => "#c88800",
        "orange" => "#ed5b00",
        "red" => "#e62d42",
        "pink" => "#d56199",
        "purple" => "#9141ac",
        "slate" => "#6f8396",
        _ => return None,
    };
    Some(hex.to_string())
}

/// Map macOS `AppleAccentColor` integer defaults to Apple's system accent hex values.
#[cfg(any(target_os = "macos", test))]
pub fn map_macos_accent(raw: &str) -> Option<String> {
    let hex = match raw.trim() {
        "-1" => "#8e8e93", // Graphite
        "0" => "#ff3b30",  // Red
        "1" => "#ff9500",  // Orange
        "2" => "#ffcc00",  // Yellow
        "3" => "#34c759",  // Green
        "4" => "#007aff",  // Blue
        "5" => "#af52de",  // Purple
        "6" => "#ff2d55",  // Pink
        _ => return None,
    };
    Some(hex.to_string())
}

/// Parse Windows `DWM\AccentColor` (`0xAABBGGRR` little-endian DWORD) to `#rrggbb`.
#[cfg(any(target_os = "windows", test))]
pub fn parse_windows_dwm_accent(dword_hex: &str) -> Option<String> {
    let clean = dword_hex.trim().strip_prefix("0x").or_else(|| dword_hex.trim().strip_prefix("0X"))?;
    let val = u32::from_str_radix(clean, 16).ok()?;
    let r = (val & 0xff) as u8;
    let g = ((val >> 8) & 0xff) as u8;
    let b = ((val >> 16) & 0xff) as u8;
    Some(rgb_to_hex(r, g, b))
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
fn kdeglobals_path() -> Option<PathBuf> {
    if let Some(cfg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(cfg).join("kdeglobals"));
    }
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|h| PathBuf::from(h).join(".config").join("kdeglobals"))
}

#[cfg(target_os = "linux")]
fn read_kde_theme() -> Option<SystemThemeInfo> {
    let path = kdeglobals_path()?;
    let content = std::fs::read_to_string(path).ok()?;
    parse_kdeglobals(&content)
}

#[cfg(target_os = "linux")]
fn pywal_colors_path() -> Option<PathBuf> {
    if let Some(cache) = std::env::var_os("XDG_CACHE_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(cache).join("wal").join("colors.json"));
    }
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|h| PathBuf::from(h).join(".cache").join("wal").join("colors.json"))
}

#[cfg(target_os = "linux")]
fn read_pywal_theme() -> Option<SystemThemeInfo> {
    let path = pywal_colors_path()?;
    let content = std::fs::read_to_string(path).ok()?;
    parse_pywal_json(&content)
}

#[cfg(target_os = "linux")]
fn gsettings_get(key: &str) -> Option<String> {
    let output = std::process::Command::new("gsettings")
        .args(["get", "org.gnome.desktop.interface", key])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let val = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!val.is_empty()).then_some(val)
}

#[cfg(target_os = "linux")]
fn read_gsettings_theme() -> Option<SystemThemeInfo> {
    let scheme = gsettings_get("color-scheme")?.to_ascii_lowercase();
    let mode = if scheme.contains("prefer-dark") {
        "dark"
    } else if scheme.contains("prefer-light") || scheme.contains("default") {
        "light"
    } else {
        return None;
    };
    let accent = gsettings_get("accent-color").and_then(|s| map_gnome_accent(&s));
    Some(SystemThemeInfo {
        source: "gsettings".to_string(),
        mode: mode.to_string(),
        name: None,
        accent,
        palette: None,
    })
}

#[cfg(target_os = "windows")]
fn read_reg_dword(key: &str, value_name: &str) -> Option<String> {
    let output = crate::commands::silent_command("reg")
        .args(["query", key, "/v", value_name])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 3 && cols[0].eq_ignore_ascii_case(value_name) && cols[1].eq_ignore_ascii_case("REG_DWORD") {
            return Some(cols[2].to_string());
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn read_windows_theme() -> Option<SystemThemeInfo> {
    let light_val = read_reg_dword(
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        "AppsUseLightTheme",
    );
    let mode = match light_val.as_deref() {
        Some("0x1") | Some("0x00000001") => "light",
        Some("0x0") | Some("0x00000000") => "dark",
        _ => "dark",
    };
    let accent = read_reg_dword(r"HKCU\Software\Microsoft\Windows\DWM", "AccentColor")
        .and_then(|v| parse_windows_dwm_accent(&v));
    Some(SystemThemeInfo {
        source: "windows".to_string(),
        mode: mode.to_string(),
        name: None,
        accent,
        palette: None,
    })
}

#[cfg(target_os = "macos")]
fn read_macos_theme() -> Option<SystemThemeInfo> {
    let style = std::process::Command::new("defaults")
        .args(["read", "-g", "AppleInterfaceStyle"])
        .output()
        .ok();
    let mode = match style {
        Some(out) if out.status.success() && String::from_utf8_lossy(&out.stdout).trim().eq_ignore_ascii_case("dark") => "dark",
        _ => "light",
    };
    let accent = std::process::Command::new("defaults")
        .args(["read", "-g", "AppleAccentColor"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| map_macos_accent(&String::from_utf8_lossy(&out.stdout)));
    Some(SystemThemeInfo {
        source: "macos".to_string(),
        mode: mode.to_string(),
        name: None,
        accent,
        palette: None,
    })
}

pub fn detect_system_theme() -> SystemThemeInfo {
    #[cfg(target_os = "linux")]
    {
        if let Some(info) = read_omarchy_theme() {
            return info;
        }
        if let Some(info) = read_kde_theme() {
            return info;
        }
        if let Some(info) = read_pywal_theme() {
            return info;
        }
        if let Some(info) = read_gsettings_theme() {
            return info;
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(info) = read_windows_theme() {
            return info;
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(info) = read_macos_theme() {
            return info;
        }
    }
    SystemThemeInfo {
        source: "none".to_string(),
        mode: "dark".to_string(),
        name: None,
        accent: None,
        palette: None,
    }
}

#[tauri::command]
pub fn get_system_theme() -> SystemThemeInfo {
    detect_system_theme()
}

#[cfg(target_os = "linux")]
fn file_stamp(path: &std::path::Path) -> Option<(std::time::SystemTime, u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len(), meta.ino()))
}

/// Start a low-overhead watcher for live Linux theme file changes (stat() every 250 ms).
#[cfg(target_os = "linux")]
pub fn start_theme_watcher(app: tauri::AppHandle) {
    use tauri::Emitter;
    let mut watched: Vec<PathBuf> = omarchy_current_dirs()
        .into_iter()
        .flat_map(|d| [
            d.join("theme.generation"),
            d.join("theme.name"),
            d.join("theme").join("colors.toml"),
        ])
        .collect();
    if let Some(kde) = kdeglobals_path() {
        watched.push(kde);
    }
    if let Some(pywal) = pywal_colors_path() {
        watched.push(pywal);
    }
    if watched.is_empty() {
        return;
    }
    std::thread::Builder::new()
        .name("system-theme-watcher".into())
        .spawn(move || {
            let snapshot = || -> Vec<Option<(std::time::SystemTime, u64, u64)>> {
                watched.iter().map(|p| file_stamp(p)).collect()
            };
            let mut last_stamp = snapshot();
            let mut last_info = detect_system_theme();
            eprintln!(
                "[inkwell/theme] watcher started: source={} mode={} name={:?}",
                last_info.source, last_info.mode, last_info.name
            );
            loop {
                std::thread::sleep(std::time::Duration::from_millis(250));
                let cur_stamp = snapshot();
                if cur_stamp == last_stamp {
                    continue;
                }
                last_stamp = cur_stamp;
                let info = detect_system_theme();
                if info != last_info {
                    eprintln!(
                        "[inkwell/theme] live change: source={} mode={} name={:?}",
                        info.source, info.mode, info.name
                    );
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
        assert_eq!(info.accent.as_deref(), Some("#e6dac2"));
        let p = info.palette.unwrap();
        assert_eq!(p.background, "#14120f");
        assert_eq!(p.accent.as_deref(), Some("#e6dac2"));
        assert_eq!(p.red.as_deref(), Some("#ff5a42"));
    }

    #[test]
    fn infers_light_mode_from_bright_background() {
        let toml = r##"
background = "#F5E6D3"
foreground = "#35302a"
accent = "#76634c"
selection_background = "#c68d95"
"##;
        let info = parse_omarchy_colors_toml(toml, Some("roseofdune".into())).unwrap();
        assert_eq!(info.mode, "light");
        assert_eq!(info.accent.as_deref(), Some("#76634c"));
        assert_eq!(info.palette.unwrap().selection.as_deref(), Some("#c68d95"));
    }

    #[test]
    fn parses_kdeglobals_palette() {
        let kde = r##"
[General]
ColorScheme=BreezeDark
AccentColor=61,174,233

[Colors:Window]
BackgroundNormal=32,35,38
ForegroundNormal=252,252,252
ForegroundInactive=161,169,177

[Colors:View]
BackgroundNormal=20,22,24
ForegroundNegative=218,68,83
ForegroundPositive=39,174,96
ForegroundNeutral=246,116,0

[Colors:Selection]
BackgroundNormal=61,174,233
"##;
        let info = parse_kdeglobals(kde).unwrap();
        assert_eq!(info.source, "kde");
        assert_eq!(info.mode, "dark");
        assert_eq!(info.name.as_deref(), Some("BreezeDark"));
        assert_eq!(info.accent.as_deref(), Some("#3daee9"));
        let p = info.palette.unwrap();
        assert_eq!(p.background, "#202326");
        assert_eq!(p.foreground, "#fcfcfc");
        assert_eq!(p.red.as_deref(), Some("#da4453"));
    }

    #[test]
    fn parses_pywal_json_palette() {
        let json = r##"{
            "special": { "background": "#101218", "foreground": "#d8dee9" },
            "colors": {
                "color0": "#1b2029",
                "color1": "#bf616a",
                "color2": "#a3be8c",
                "color3": "#ebcb8b",
                "color4": "#81a1c1",
                "color7": "#b5bdc9",
                "color8": "#4c566a"
            }
        }"##;
        let info = parse_pywal_json(json).unwrap();
        assert_eq!(info.source, "pywal");
        assert_eq!(info.mode, "dark");
        assert_eq!(info.accent.as_deref(), Some("#81a1c1"));
        assert_eq!(info.palette.unwrap().red.as_deref(), Some("#bf616a"));
    }

    #[test]
    fn maps_gnome_macos_and_windows_accents() {
        assert_eq!(map_gnome_accent("'teal'").as_deref(), Some("#2190a4"));
        assert_eq!(map_gnome_accent("unknown"), None);
        assert_eq!(map_macos_accent("4\n").as_deref(), Some("#007aff"));
        assert_eq!(map_macos_accent("-1").as_deref(), Some("#8e8e93"));
        // Windows DWM stores 0xAABBGGRR (0xff_d4_78_00 => R=0x00, G=0x78, B=0xd4)
        assert_eq!(parse_windows_dwm_accent("0xffd47800").as_deref(), Some("#0078d4"));
    }

    #[test]
    fn rejects_missing_or_invalid_required_colors() {
        assert!(parse_omarchy_colors_toml("background = \"not-a-color\"\nforeground = \"#ffffff\"", None).is_none());
        assert!(parse_omarchy_colors_toml("background = \"#000000\"", None).is_none());
        assert!(parse_kdeglobals("[Colors:Window]\nBackgroundNormal=bad").is_none());
    }
}
