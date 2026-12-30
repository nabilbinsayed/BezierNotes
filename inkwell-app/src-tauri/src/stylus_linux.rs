#![cfg_attr(not(target_os = "linux"), allow(dead_code))]
// inkwell-app/src-tauri/src/stylus_linux.rs
// Native Linux evdev hardware stylus stream for Inkwell.
// Reads raw absolute pressure, contact, and tool state directly from kernel evdev device nodes.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;

#[cfg(target_os = "linux")]
use std::fs::{self, OpenOptions};
#[cfg(target_os = "linux")]
use std::io::Read;
#[cfg(target_os = "linux")]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(target_os = "linux")]
use std::os::unix::io::AsRawFd;

#[cfg(target_os = "linux")]
mod posix {
    #[repr(C)]
    pub struct PollFd {
        pub fd: i32,
        pub events: i16,
        pub revents: i16,
    }
    pub const POLLIN: i16 = 0x0001;
    pub const POLLERR: i16 = 0x0008;
    pub const POLLHUP: i16 = 0x0010;
    pub const POLLNVAL: i16 = 0x0020;
    pub const O_NONBLOCK: i32 = 0o4000;

    extern "C" {
        pub fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;
    }
}
#[cfg(target_os = "linux")]
use std::thread;
#[cfg(target_os = "linux")]
use std::time::Duration;

#[cfg(target_os = "linux")]
#[repr(C)]
#[derive(Copy, Clone, Default, Debug)]
struct InputEvent {
    tv_sec: u64,
    tv_usec: u64,
    type_: u16,
    code: u16,
    value: i32,
}

#[cfg(target_os = "linux")]
#[repr(C)]
#[derive(Copy, Clone, Default, Debug)]
struct InputAbsInfo {
    value: i32,
    minimum: i32,
    maximum: i32,
    fuzz: i32,
    flat: i32,
    resolution: i32,
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct KernelTimespec {
    tv_sec: i64,
    tv_nsec: i64,
}

#[cfg(target_os = "linux")]
extern "C" {
    fn clock_gettime(clk_id: i32, tp: *mut KernelTimespec) -> i32;
    fn ioctl(fd: std::os::raw::c_int, request: std::os::raw::c_ulong, ...) -> std::os::raw::c_int;
}

// IOCTL command definitions
#[cfg(target_os = "linux")]
const EVIOCGNAME_256: std::os::raw::c_ulong = 0x80ff4506;
#[cfg(target_os = "linux")]
const EVIOCGBIT_EV_ABS: std::os::raw::c_ulong = 0x80084523; // EV_ABS = 3
#[cfg(target_os = "linux")]
const EVIOCGBIT_EV_KEY: std::os::raw::c_ulong = 0x80404521; // EV_KEY = 1, 64-byte bitmap
#[cfg(target_os = "linux")]
const EVIOCGABS_PRESSURE: std::os::raw::c_ulong = 0x80184558; // 0x40 + ABS_PRESSURE (0x18) = 0x58
#[cfg(target_os = "linux")]
const EVIOCSCLOCKID: std::os::raw::c_ulong = 0x400445a0; // Set evdev clock domain

#[cfg(target_os = "linux")]
const EVIOCGABS_X: std::os::raw::c_ulong = 0x80184540;
#[cfg(target_os = "linux")]
const EVIOCGABS_Y: std::os::raw::c_ulong = 0x80184541;
#[cfg(target_os = "linux")]
const EVIOCGABS_TILT_X: std::os::raw::c_ulong = 0x8018455a; // 0x40 + ABS_TILT_X (0x1a)
#[cfg(target_os = "linux")]
const EVIOCGABS_TILT_Y: std::os::raw::c_ulong = 0x8018455b; // 0x40 + ABS_TILT_Y (0x1b)

#[cfg(target_os = "linux")]
const CLOCK_MONOTONIC: i32 = 1;

// Event constants
/// Combine independent rubber & barrel button flags into active stylus tool (`1 = pen, 2 = eraser`).
pub(crate) fn resolve_stylus_tool(rubber_active: bool, stylus1_active: bool, stylus2_active: bool) -> u8 {
    if rubber_active || stylus1_active || stylus2_active { 2 } else { 1 }
}

pub(crate) fn poll_revents_disconnected(revents: i16) -> bool {
    #[cfg(target_os = "linux")]
    let mask = posix::POLLERR | posix::POLLHUP | posix::POLLNVAL;
    #[cfg(not(target_os = "linux"))]
    let mask = 0x0008 | 0x0010 | 0x0020;
    (revents & mask) != 0
}

#[cfg(target_os = "linux")]
fn sleep_interruptible(is_running: &AtomicBool, dur: Duration) {
    let deadline = std::time::Instant::now() + dur;
    while is_running.load(Ordering::Relaxed) {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        thread::sleep((deadline - now).min(Duration::from_millis(200)));
    }
}

#[cfg(target_os = "linux")]
const EV_SYN: u16 = 0x00;
#[cfg(target_os = "linux")]
const SYN_DROPPED: u16 = 3;
#[cfg(target_os = "linux")]
const EV_KEY: u16 = 0x01;
#[cfg(target_os = "linux")]
const EV_ABS: u16 = 0x03;

#[cfg(target_os = "linux")]
const SYN_REPORT: u16 = 0x00;
#[cfg(target_os = "linux")]
const ABS_X: u16 = 0x00;
#[cfg(target_os = "linux")]
const ABS_Y: u16 = 0x01;
#[cfg(target_os = "linux")]
const ABS_PRESSURE: u16 = 0x18;
#[cfg(target_os = "linux")]
const ABS_TILT_X: u16 = 0x1a;
#[cfg(target_os = "linux")]
const ABS_TILT_Y: u16 = 0x1b;

#[cfg(target_os = "linux")]
const BTN_TOOL_PEN: u16 = 0x140;
#[cfg(target_os = "linux")]
const BTN_TOOL_RUBBER: u16 = 0x141;
#[cfg(target_os = "linux")]
const BTN_TOUCH: u16 = 0x14a;
#[cfg(target_os = "linux")]
const BTN_STYLUS: u16 = 0x14b;
#[cfg(target_os = "linux")]
const BTN_STYLUS2: u16 = 0x14c;

/// Encode pressed barrel buttons into a compact bitmask (bit 0 = BTN_STYLUS, bit 1 = BTN_STYLUS2).
pub(crate) fn barrel_button_mask(stylus1_active: bool, stylus2_active: bool) -> u8 {
    (if stylus1_active { 1 } else { 0 }) | (if stylus2_active { 2 } else { 0 })
}

#[derive(Debug, Clone, Serialize)]
pub struct NativeStylusSample {
    pub timestamp_us: u64,
    /// The evdev SYN_REPORT's own timestamp (CLOCK_MONOTONIC, set with
    /// EVIOCSCLOCKID), so the latency HUD can split kernel → app from
    /// app → screen (Plan 094).
    pub event_us: u64,
    /// `timestamp_us - event_us`: evdev event to IPC emit. 0 when the device
    /// clock isn't monotonic (the ioctl failed) and the two can't be compared.
    pub kernel_to_emit_us: u64,
    pub pressure: f32,
    pub x: i32,
    pub y: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x_norm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y_norm: Option<f64>,
    /// Direct webview-local CSS pixel coordinates when delivered by GTK3/GDK3
    /// (Wayland `zwp_tablet_v2` or X11 `XInput2`). Eliminates coordinate-scale
    /// calibration warmup and honors compositor screen mapping/rotation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_y: Option<f64>,
    /// Explicit stylus proximity flag (`false` on GDK proximity-out or switch
    /// back to mouse, so the frontend drops pen state immediately).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_proximity: Option<bool>,
    /// Backend identifier (`"gtk"` for zero-config Wayland/X11 GDK3, `"evdev"`
    /// for direct `/dev/input` fallback).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub tilt_x: f32,
    pub tilt_y: f32,
    pub barrel_buttons: u8,
    pub down: bool,
    pub tool: u8, // 1 = pen, 2 = eraser
    pub device_name: String,
    pub device_path: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", content = "payload")]
pub enum StylusMessage {
    #[serde(rename = "handshake")]
    Handshake {
        kernel_timestamp_us: u64,
        device_name: String,
        device_path: String,
        pressure_min: i32,
        pressure_max: i32,
        x_min: i32,
        x_max: i32,
        y_min: i32,
        y_max: i32,
        #[serde(skip_serializing_if = "Option::is_none")]
        source: Option<String>,
    },
    #[serde(rename = "sample")]
    Sample(NativeStylusSample),
    #[serde(rename = "permission_denied")]
    PermissionDenied {
        hint: String,
    },
}

/// Shared delivery hub coordinating the zero-config GTK3/GDK3 compositor stylus
/// bridge (Wayland `zwp_tablet_v2` / X11 `XInput2`) with the optional direct
/// `/dev/input` evdev worker so both never duplicate or fight over one channel.
#[derive(Default)]
pub struct StylusHub {
    channel: Mutex<Option<Channel<StylusMessage>>>,
    channel_gen: AtomicU64,
    gdk_attached: AtomicBool,
    last_gdk_stylus_us: AtomicU64,
    last_gdk_handshake: Mutex<Option<StylusMessage>>,
}

impl StylusHub {
    /// Window during which active GTK3/GDK3 stylus events suppress raw evdev
    /// duplicates (1.5 seconds).
    pub(crate) const GDK_PRIORITY_WINDOW_US: u64 = 1_500_000;

    pub fn set_channel(&self, channel: Channel<StylusMessage>) {
        self.channel_gen.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut g) = self.channel.lock() {
            *g = Some(channel.clone());
        }
        // Replay cached GTK3 stylus handshake so a frontend reload or late
        // `start_stylus_stream` immediately knows the active compositor tablet.
        let cached = self.last_gdk_handshake.lock().ok().and_then(|g| g.clone());
        if let Some(hs) = cached {
            let _ = channel.send(hs);
        }
    }

    pub fn clear_channel(&self) {
        if let Ok(mut g) = self.channel.lock() {
            *g = None;
        }
    }

    pub fn channel_generation(&self) -> u64 {
        self.channel_gen.load(Ordering::Acquire)
    }

    pub fn send(&self, msg: StylusMessage) -> bool {
        let ch = self.channel.lock().ok().and_then(|g| g.clone());
        match ch {
            Some(c) => c.send(msg).is_ok(),
            None => false,
        }
    }

    pub fn mark_gdk_attached(&self) {
        self.gdk_attached.store(true, Ordering::Release);
    }

    pub fn is_gdk_attached(&self) -> bool {
        self.gdk_attached.load(Ordering::Acquire)
    }

    pub fn record_gdk_stylus_activity(&self, ts_us: u64) {
        self.last_gdk_stylus_us.store(ts_us, Ordering::Release);
    }

    pub fn is_gdk_stylus_recent(&self, now_us: u64) -> bool {
        let last = self.last_gdk_stylus_us.load(Ordering::Acquire);
        last > 0 && now_us.saturating_sub(last) < Self::GDK_PRIORITY_WINDOW_US
    }

    pub fn set_last_gdk_handshake(&self, msg: StylusMessage) {
        if let Ok(mut g) = self.last_gdk_handshake.lock() {
            *g = Some(msg);
        }
    }
}

/// Platform-agnostic mirror of GDK3 `GdkInputSource` for unit-testable device classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GdkDeviceSourceKind {
    Mouse,
    Pen,
    Eraser,
    Cursor,
    Keyboard,
    Touchscreen,
    Touchpad,
    Trackpoint,
    TabletPad,
    Other,
}

/// Platform-agnostic mirror of GDK3 `GdkDeviceToolType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GdkToolKind {
    Unknown,
    Pen,
    Eraser,
    Brush,
    Pencil,
    Airbrush,
    Mouse,
    Lens,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GdkStylusKind {
    Pen,
    Eraser,
}

/// Decide whether a GDK input event came from a real hardware stylus (pen or
/// eraser) vs a mouse, touchpad, trackpoint, or finger touchscreen.
pub(crate) fn classify_gdk_device(
    source: GdkDeviceSourceKind,
    tool: Option<GdkToolKind>,
    device_name: &str,
    has_pressure_axis: bool,
) -> Option<GdkStylusKind> {
    if let Some(t) = tool {
        match t {
            GdkToolKind::Eraser => return Some(GdkStylusKind::Eraser),
            GdkToolKind::Pen
            | GdkToolKind::Brush
            | GdkToolKind::Pencil
            | GdkToolKind::Airbrush => return Some(GdkStylusKind::Pen),
            GdkToolKind::Mouse | GdkToolKind::Lens | GdkToolKind::Unknown => {}
        }
    }
    match source {
        GdkDeviceSourceKind::Eraser => Some(GdkStylusKind::Eraser),
        GdkDeviceSourceKind::Pen => Some(GdkStylusKind::Pen),
        GdkDeviceSourceKind::Touchpad
        | GdkDeviceSourceKind::Trackpoint
        | GdkDeviceSourceKind::Touchscreen
        | GdkDeviceSourceKind::Keyboard
        | GdkDeviceSourceKind::TabletPad => None,
        GdkDeviceSourceKind::Mouse | GdkDeviceSourceKind::Cursor | GdkDeviceSourceKind::Other => {
            if has_pressure_axis
                && !is_non_stylus_device_name(device_name)
                && score_device_name(device_name) >= 60
            {
                Some(GdkStylusKind::Pen)
            } else {
                None
            }
        }
    }
}

/// Normalize a GDK `GDK_AXIS_PRESSURE` value (already `[0.0..1.0]` from Wayland
/// `zwp_tablet_v2` or XInput2), applying a soft floor on initial tip-down when
/// the compositor sends `GDK_BUTTON_PRESS` before the first non-zero pressure frame.
pub(crate) fn normalize_gdk_pressure(
    raw: Option<f64>,
    tip_down: bool,
    fallback_pressure: f32,
) -> f32 {
    if !tip_down {
        return match raw {
            Some(v) if v.is_finite() && v > 0.001 => (v as f32).clamp(0.0, 1.0),
            _ => 0.0,
        };
    }
    match raw {
        Some(v) if v.is_finite() && v > 0.001 => (v as f32).clamp(0.0, 1.0),
        Some(_) => 0.06,
        None => fallback_pressure.clamp(0.06, 1.0),
    }
}

/// Convert GDK `GDK_AXIS_XTILT` / `GDK_AXIS_YTILT` to degrees in `[-90, 90]`.
/// GTK3 reports normalized `[-1.0, 1.0]` on XInput2 and Wayland `zwp_tablet_v2`
/// (mapped symmetrically to `[-60, 60]` deg); pass through raw degree values if
/// a driver reports `|v| > 1.01`.
pub(crate) fn normalize_gdk_tilt_deg(raw: f64) -> f32 {
    if !raw.is_finite() {
        return 0.0;
    }
    let deg = if raw.abs() <= 1.01 {
        (raw as f32) * 60.0
    } else {
        raw as f32
    };
    deg.clamp(-90.0, 90.0)
}

#[cfg(target_os = "linux")]
#[derive(Debug, Clone)]
struct TargetDevice {
    path: String,
    name: String,
    is_huion_or_otd: bool,
    score: i32,
    min_pressure: i32,
    max_pressure: i32,
    min_x: i32,
    max_x: i32,
    min_y: i32,
    max_y: i32,
    min_tilt_x: i32,
    max_tilt_x: i32,
    res_tilt_x: i32,
    min_tilt_y: i32,
    max_tilt_y: i32,
    res_tilt_y: i32,
}

pub(crate) fn normalize_abs_coord(val: i32, min: i32, max: i32) -> Option<f64> {
    if max <= min {
        return None;
    }
    let span = (max as i64 - min as i64) as f64;
    let rel = (val as i64 - min as i64) as f64;
    Some((rel / span).clamp(0.0, 1.0))
}

/// Normalize raw `ABS_TILT_X` / `ABS_TILT_Y` to tilt degrees in `[-90, 90]`.
/// Uses kernel `resolution` (units per radian) when provided, otherwise maps
/// `[min, max]` symmetrically onto `[-60, 60]` degrees (matching Huion H640P).
pub(crate) fn normalize_tilt_deg(raw: i32, min: i32, max: i32, resolution: i32) -> f32 {
    if max <= min {
        return 0.0;
    }
    let deg = if resolution > 0 {
        (raw as f32) / (resolution as f32) * (180.0 / std::f32::consts::PI)
    } else {
        let mid = (min as f32 + max as f32) * 0.5;
        let half_span = ((max as f32 - min as f32) * 0.5).max(1.0);
        ((raw as f32 - mid) / half_span) * 60.0
    };
    deg.clamp(-90.0, 90.0)
}

/// Normalize and apply hardware-specific pressure calibration.
/// Huion H640P (and its OpenTabletDriver Virtual Artist Tablet bridge) has a
/// light spring activation curve where normal handwriting sits at 15-35% raw
/// force; applying a 0.8% deadzone, 88% full-press ceiling, and soft-lift
/// exponent makes light strokes legible while retaining full dynamic range.
#[inline]
fn is_huion_or_otd_name(device_name: &str) -> bool {
    let name_lower = device_name.to_lowercase();
    name_lower.contains("huion")
        || name_lower.contains("256c:006d")
        || name_lower.contains("opentabletdriver")
        || name_lower.contains("virtual artist")
}

#[inline]
pub(crate) fn calibrate_tablet_pressure_fast(
    raw: i32,
    min_p: i32,
    max_p: i32,
    is_touch_down: bool,
    is_huion_or_otd: bool,
) -> f32 {
    if raw <= min_p {
        return if is_touch_down { 0.08 } else { 0.0 };
    }
    let raw_clamped = raw.clamp(min_p, max_p);
    let range = (max_p - min_p).max(1) as f32;
    let u = (raw_clamped - min_p) as f32 / range;
    if is_huion_or_otd {
        let adj = ((u - 0.008) / (0.88 - 0.008)).clamp(0.0, 1.0);
        let lifted = adj.powf(0.72);
        if is_touch_down {
            lifted.max(0.06)
        } else {
            lifted
        }
    } else {
        u
    }
}

#[cfg(test)]
pub(crate) fn calibrate_tablet_pressure(
    raw: i32,
    min_p: i32,
    max_p: i32,
    is_touch_down: bool,
    device_name: &str,
) -> f32 {
    calibrate_tablet_pressure_fast(raw, min_p, max_p, is_touch_down, is_huion_or_otd_name(device_name))
}

/// Device names that are never a pressure-sensitive pen tablet, even though
/// several of them (Synaptics/Elan touchpads especially) do expose an
/// ABS_PRESSURE axis for finger force. Streaming those as a "stylus" replaces
/// real pen input with ~0.1 pressure finger samples at 120 Hz.
fn is_non_stylus_device_name(name: &str) -> bool {
    let name_lower = name.to_lowercase();
    const REJECT: [&str; 9] = [
        "touchpad",
        "trackpad",
        "clickpad",
        "synaptics",
        "trackpoint",
        "pointing stick",
        "glidepoint",
        "touch bar",
        "mouse",
    ];
    REJECT.iter().any(|needle| name_lower.contains(needle))
}

/// Brand-aware confidence score for a candidate device name.
fn score_device_name(name: &str) -> i32 {
    let name_lower = name.to_lowercase();
    if name_lower.contains("opentabletdriver") || name_lower.contains("virtual artist") {
        100
    } else if name_lower.contains("huion") || name_lower.contains("256c:006d") {
        90
    } else if name_lower.contains("wacom")
        || name_lower.contains("xp-pen")
        || name_lower.contains("xencelabs")
        || name_lower.contains("gaomon")
        || name_lower.contains("ugtablet")
        || name_lower.contains("ugee")
        || name_lower.contains("stylus")
        || name_lower.contains("pentablet")
    {
        80
    } else if name_lower.contains("pen") {
        65
    } else {
        50
    }
}

#[cfg(target_os = "linux")]
fn get_kernel_monotonic_us() -> u64 {
    let mut ts = KernelTimespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    unsafe {
        clock_gettime(CLOCK_MONOTONIC, &mut ts);
    }
    (ts.tv_sec as u64) * 1_000_000 + (ts.tv_nsec as u64 / 1_000)
}

#[cfg(target_os = "linux")]
fn discover_best_tablet(has_permission_denied: &mut bool) -> Option<TargetDevice> {
    let mut candidates: Vec<TargetDevice> = Vec::new();

    let paths = match fs::read_dir("/dev/input") {
        Ok(p) => p,
        Err(_) => return None,
    };

    for entry in paths.flatten() {
        let path = entry.path();
        let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if !file_name.starts_with("event") {
            continue;
        }

        let path_str = path.to_string_lossy().to_string();
        let file = match OpenOptions::new().read(true).custom_flags(posix::O_NONBLOCK).open(&path) {
            Ok(f) => f,
            Err(err) => {
                if err.kind() == std::io::ErrorKind::PermissionDenied {
                    *has_permission_denied = true;
                }
                continue;
            }
        };
        let fd = file.as_raw_fd();

        // 1. Check if EV_ABS is supported and ABS_PRESSURE is available
        let mut abs_bits = [0u8; 8];
        let ret = unsafe { ioctl(fd, EVIOCGBIT_EV_ABS, abs_bits.as_mut_ptr()) };
        if ret < 0 {
            continue;
        }

        // ABS_PRESSURE is bit 24 -> byte index 3, bit 0
        let has_pressure = (abs_bits[3] & 0x01) != 0;
        if !has_pressure {
            continue;
        }

        // 2. Query device name
        let mut name_buf = [0u8; 256];
        let _ = unsafe { ioctl(fd, EVIOCGNAME_256, name_buf.as_mut_ptr()) };
        let name_end = name_buf.iter().position(|&b| b == 0).unwrap_or(name_buf.len());
        let name = String::from_utf8_lossy(&name_buf[..name_end]).trim().to_string();

        // 3. Query pressure and X/Y digitizer bounds
        let mut abs_info = InputAbsInfo::default();
        let _ = unsafe { ioctl(fd, EVIOCGABS_PRESSURE, &mut abs_info) };
        let min_p = abs_info.minimum;
        let mut max_p = abs_info.maximum;
        if max_p <= min_p {
            max_p = 65535;
        }
        let mut abs_x = InputAbsInfo::default();
        let _ = unsafe { ioctl(fd, EVIOCGABS_X, &mut abs_x) };
        let mut abs_y = InputAbsInfo::default();
        let _ = unsafe { ioctl(fd, EVIOCGABS_Y, &mut abs_y) };
        let mut abs_tilt_x = InputAbsInfo::default();
        let _ = unsafe { ioctl(fd, EVIOCGABS_TILT_X, &mut abs_tilt_x) };
        let mut abs_tilt_y = InputAbsInfo::default();
        let _ = unsafe { ioctl(fd, EVIOCGABS_TILT_Y, &mut abs_tilt_y) };

        // 4. Reject non-stylus hardware outright and score the rest
        let name_lower = name.to_lowercase();
        if is_non_stylus_device_name(&name_lower) {
            continue;
        }
        let score = score_device_name(&name_lower);

        // 5. Require a real pen tool unless the name is a known tablet brand.
        //    Generic touchscreens expose ABS_PRESSURE for fingers but no
        //    BTN_TOOL_PEN, and must never be mistaken for a pressure stylus.
        let mut key_bits = [0u8; 64];
        let key_ret = unsafe { ioctl(fd, EVIOCGBIT_EV_KEY, key_bits.as_mut_ptr()) };
        // BTN_TOOL_PEN (0x140 = 320) -> byte 40, bit 0
        let has_pen_key = key_ret >= 0 && (key_bits[40] & 0x01) != 0;
        if !has_pen_key && score < 60 {
            continue;
        }

        candidates.push(TargetDevice {
            path: path_str,
            is_huion_or_otd: is_huion_or_otd_name(&name),
            name,
            score,
            min_pressure: min_p,
            max_pressure: max_p,
            min_x: abs_x.minimum,
            max_x: abs_x.maximum,
            min_y: abs_y.minimum,
            max_y: abs_y.maximum,
            min_tilt_x: abs_tilt_x.minimum,
            max_tilt_x: abs_tilt_x.maximum,
            res_tilt_x: abs_tilt_x.resolution,
            min_tilt_y: abs_tilt_y.minimum,
            max_tilt_y: abs_tilt_y.maximum,
            res_tilt_y: abs_tilt_y.resolution,
        });
    }

    candidates.sort_by_key(|a| std::cmp::Reverse(a.score));
    candidates.into_iter().next()
}

/// Attach the zero-config Linux GTK3/GDK3 stylus bridge to `window`'s
/// `WebKitWebView` (and toplevel `GtkWindow` for Wayland `proximity_out`).
///
/// Why this exists:
/// On Linux (Fedora KDE/KWin, GNOME/Mutter, Hyprland, Sway, X11, Flatpak,
/// AppImage), WebKitGTK does NOT read `gdk_event_get_axis(GDK_AXIS_PRESSURE)`
/// or `gdk_event_get_device_tool()`, so DOM `PointerEvent`s arrive as flat
/// `pointerType: "mouse", pressure: 0.5`. Meanwhile `/dev/input/event*` is
/// `root:input` (`0660`), which normal desktop users cannot read without
/// manual system configuration.
///
/// GTK3 itself natively receives full hardware stylus pressure, tilt, tool
/// type (pen vs eraser), barrel buttons, and compositor-mapped sub-pixel
/// coordinates via Wayland `zwp_tablet_v2` and X11 `XInput2` with ZERO
/// permissions or user setup. Hooking `WebKitWebView::connect_event` (always
/// returning `glib::Propagation::Proceed`) captures full-rate stylus input
/// without disturbing WebKitGTK's normal DOM dispatch.
#[cfg(target_os = "linux")]
pub fn attach_gdk_stylus(window: &tauri::WebviewWindow, hub: Arc<StylusHub>) {
    use gtk::gdk;
    use gtk::glib;
    use gtk::prelude::{DeviceExt, ObjectExt, WidgetExt, WidgetExtManual};
    use std::cell::RefCell;
    use std::rc::Rc;

    struct GdkStylusState {
        in_proximity: bool,
        tip_down: bool,
        rubber_active: bool,
        stylus1_active: bool,
        stylus2_active: bool,
        last_pressure: f32,
        last_tilt_x: f32,
        last_tilt_y: f32,
        last_device_name: String,
        handshake_gen: u64,
        last_sent_pressure: f32,
        last_sent_down: bool,
        last_sent_tool: u8,
        last_sent_barrel: u8,
        last_sent_in_proximity: bool,
        last_sent_x: f64,
        last_sent_y: f64,
        last_sent_time: std::time::Instant,
        compression_disabled: bool,
    }

    impl Default for GdkStylusState {
        fn default() -> Self {
            Self {
                in_proximity: false,
                tip_down: false,
                rubber_active: false,
                stylus1_active: false,
                stylus2_active: false,
                last_pressure: 0.0,
                last_tilt_x: 0.0,
                last_tilt_y: 0.0,
                last_device_name: String::new(),
                handshake_gen: 0,
                last_sent_pressure: -1.0,
                last_sent_down: false,
                last_sent_tool: 1,
                last_sent_barrel: 0,
                last_sent_in_proximity: false,
                last_sent_x: f64::NAN,
                last_sent_y: f64::NAN,
                last_sent_time: std::time::Instant::now(),
                compression_disabled: false,
            }
        }
    }

    fn map_input_source(src: gdk::InputSource) -> GdkDeviceSourceKind {
        match src {
            gdk::InputSource::Mouse => GdkDeviceSourceKind::Mouse,
            gdk::InputSource::Pen => GdkDeviceSourceKind::Pen,
            gdk::InputSource::Eraser => GdkDeviceSourceKind::Eraser,
            gdk::InputSource::Cursor => GdkDeviceSourceKind::Cursor,
            gdk::InputSource::Keyboard => GdkDeviceSourceKind::Keyboard,
            gdk::InputSource::Touchscreen => GdkDeviceSourceKind::Touchscreen,
            gdk::InputSource::Touchpad => GdkDeviceSourceKind::Touchpad,
            gdk::InputSource::Trackpoint => GdkDeviceSourceKind::Trackpoint,
            gdk::InputSource::TabletPad => GdkDeviceSourceKind::TabletPad,
            _ => GdkDeviceSourceKind::Other,
        }
    }

    fn map_tool_type(tool: gdk::DeviceToolType) -> GdkToolKind {
        match tool {
            gdk::DeviceToolType::Pen => GdkToolKind::Pen,
            gdk::DeviceToolType::Eraser => GdkToolKind::Eraser,
            gdk::DeviceToolType::Brush => GdkToolKind::Brush,
            gdk::DeviceToolType::Pencil => GdkToolKind::Pencil,
            gdk::DeviceToolType::Airbrush => GdkToolKind::Airbrush,
            gdk::DeviceToolType::Mouse => GdkToolKind::Mouse,
            gdk::DeviceToolType::Lens => GdkToolKind::Lens,
            _ => GdkToolKind::Unknown,
        }
    }

    fn detect_backend_label(widget: &impl WidgetExt) -> &'static str {
        let disp = widget.display();
        let ty = disp.type_().name();
        if ty.contains("Wayland") {
            "Wayland / GTK3"
        } else if ty.contains("X11") {
            "X11 / GTK3"
        } else if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            "Wayland / GTK3"
        } else {
            "GTK3"
        }
    }

    fn set_event_compression_for_stylus(
        widget: &impl WidgetExt,
        st: &mut GdkStylusState,
        disable_compression: bool,
    ) {
        if st.compression_disabled == disable_compression {
            return;
        }
        if let Some(gdk_win) = widget.window() {
            gdk_win.set_event_compression(!disable_compression);
        }
        if let Some(toplevel) = widget.toplevel() {
            if let Some(top_win) = toplevel.window() {
                top_win.set_event_compression(!disable_compression);
            }
        }
        st.compression_disabled = disable_compression;
    }

    fn emit_proximity_leave(
        st: &mut GdkStylusState,
        hub: &StylusHub,
        backend_label: &str,
    ) {
        if !st.in_proximity && !st.tip_down && !st.last_sent_in_proximity {
            return;
        }
        st.in_proximity = false;
        st.tip_down = false;
        st.rubber_active = false;
        st.stylus1_active = false;
        st.stylus2_active = false;
        st.last_pressure = 0.0;
        st.last_sent_down = false;
        st.last_sent_pressure = 0.0;
        st.last_sent_tool = 1;
        st.last_sent_barrel = 0;
        st.last_sent_in_proximity = false;
        let ts_us = get_kernel_monotonic_us();
        let dev_name = if st.last_device_name.is_empty() {
            "Stylus".to_string()
        } else {
            st.last_device_name.clone()
        };
        let _ = hub.send(StylusMessage::Sample(NativeStylusSample {
            timestamp_us: ts_us,
            event_us: ts_us,
            kernel_to_emit_us: 0,
            pressure: 0.0,
            x: 0,
            y: 0,
            x_norm: None,
            y_norm: None,
            client_x: None,
            client_y: None,
            in_proximity: Some(false),
            source: Some("gtk".to_string()),
            tilt_x: 0.0,
            tilt_y: 0.0,
            barrel_buttons: 0,
            down: false,
            tool: 1,
            device_name: dev_name,
            device_path: backend_label.to_string(),
        }));
    }

    let hub_for_wv = hub.clone();
    if let Err(e) = window.with_webview(move |platform_webview| {
        let wv = platform_webview.inner();
        wv.add_events(
            gdk::EventMask::POINTER_MOTION_MASK
                | gdk::EventMask::BUTTON_PRESS_MASK
                | gdk::EventMask::BUTTON_RELEASE_MASK
                | gdk::EventMask::PROXIMITY_IN_MASK
                | gdk::EventMask::PROXIMITY_OUT_MASK,
        );

        let shared_state = Rc::new(RefCell::new(GdkStylusState::default()));
        let state_for_wv = shared_state.clone();
        let hub_wv = hub_for_wv.clone();

        // Wayland `zwp_tablet_tool_v2::proximity_out` carries no (x, y) coords,
        // so GTK3 routes it to the toplevel `GtkWindow` rather than the child
        // `WebKitWebView`. Listening for `ProximityOut` on the toplevel guarantees
        // clean lift-off and event-compression restoration.
        if let Some(top_win) = wv.toplevel() {
            top_win.add_events(gdk::EventMask::PROXIMITY_IN_MASK | gdk::EventMask::PROXIMITY_OUT_MASK);
            let state_top = shared_state.clone();
            let hub_top = hub_for_wv.clone();
            let wv_weak = wv.downgrade();
            top_win.connect_event(move |widget, event| {
                if event.event_type() == gdk::EventType::ProximityOut {
                    let mut st = state_top.borrow_mut();
                    if let Some(wv_ref) = wv_weak.upgrade() {
                        set_event_compression_for_stylus(&wv_ref, &mut st, false);
                    } else {
                        set_event_compression_for_stylus(widget, &mut st, false);
                    }
                    let backend_label = detect_backend_label(widget);
                    emit_proximity_leave(&mut st, &hub_top, backend_label);
                }
                glib::Propagation::Proceed
            });
        }

        wv.connect_event(move |widget, event| {
            let ev_type = event.event_type();
            if !matches!(
                ev_type,
                gdk::EventType::MotionNotify
                    | gdk::EventType::ButtonPress
                    | gdk::EventType::ButtonRelease
                    | gdk::EventType::ProximityIn
                    | gdk::EventType::ProximityOut
            ) {
                return glib::Propagation::Proceed;
            }

            let src_dev = event.source_device().or_else(|| event.device());
            let src_kind = src_dev
                .as_ref()
                .map(|d| map_input_source(d.source()))
                .unwrap_or(GdkDeviceSourceKind::Other);
            let dev_name = src_dev
                .as_ref()
                .and_then(|d| d.name())
                .map(|s| s.to_string())
                .unwrap_or_default();
            let tool_kind = event.device_tool().map(|t| map_tool_type(t.tool_type()));
            let raw_pressure = event.axis(gdk::AxisUse::Pressure);

            let Some(stylus_kind) =
                classify_gdk_device(src_kind, tool_kind, &dev_name, raw_pressure.is_some())
            else {
                // Explicit mouse / touchpad / trackpoint pointer: restore GTK
                // motion compression and immediately clear pen proximity so
                // mouse right-click and velocity pressure work cleanly.
                // Never let palm/finger touchscreen events clear pen proximity.
                if matches!(ev_type, gdk::EventType::MotionNotify | gdk::EventType::ButtonPress)
                    && matches!(
                        src_kind,
                        GdkDeviceSourceKind::Mouse
                            | GdkDeviceSourceKind::Touchpad
                            | GdkDeviceSourceKind::Trackpoint
                    )
                {
                    let mut st = state_for_wv.borrow_mut();
                    set_event_compression_for_stylus(widget, &mut st, false);
                    let backend_label = detect_backend_label(widget);
                    emit_proximity_leave(&mut st, &hub_wv, backend_label);
                }
                return glib::Propagation::Proceed;
            };

            let backend_label = detect_backend_label(widget);
            let mut st = state_for_wv.borrow_mut();

            if ev_type == gdk::EventType::ProximityOut {
                set_event_compression_for_stylus(widget, &mut st, false);
                emit_proximity_leave(&mut st, &hub_wv, backend_label);
                return glib::Propagation::Proceed;
            }

            // Active stylus event: disable GDK motion compression so 200-300 Hz
            // Wayland `zwp_tablet_v2` / XInput2 frames arrive uncompressed.
            set_event_compression_for_stylus(widget, &mut st, true);

            let ts_us = get_kernel_monotonic_us();
            hub_wv.record_gdk_stylus_activity(ts_us);

            let clean_name = if dev_name.trim().is_empty() {
                "Hardware Stylus".to_string()
            } else {
                dev_name.trim().to_string()
            };
            let cur_gen = hub_wv.channel_generation();
            if st.last_device_name != clean_name || st.handshake_gen != cur_gen {
                st.last_device_name = clean_name.clone();
                st.handshake_gen = cur_gen;
                let alloc = widget.allocation();
                let hs = StylusMessage::Handshake {
                    kernel_timestamp_us: ts_us,
                    device_name: clean_name.clone(),
                    device_path: backend_label.to_string(),
                    pressure_min: 0,
                    pressure_max: 65535,
                    x_min: 0,
                    x_max: alloc.width().max(1),
                    y_min: 0,
                    y_max: alloc.height().max(1),
                    source: Some("gtk".to_string()),
                };
                hub_wv.set_last_gdk_handshake(hs.clone());
                let _ = hub_wv.send(hs);
                eprintln!(
                    "[inkwell/stylus] Connected to compositor stylus: '{}' via {}",
                    clean_name, backend_label
                );
            }

            st.in_proximity = true;
            st.rubber_active = matches!(stylus_kind, GdkStylusKind::Eraser);

            match ev_type {
                gdk::EventType::ProximityIn => {}
                gdk::EventType::ButtonPress => {
                    // GDK button state reflects BEFORE the press; update explicitly.
                    match event.button().unwrap_or(1) {
                        1 => st.tip_down = true,
                        2 => st.stylus1_active = true,
                        3 => st.stylus2_active = true,
                        _ => {}
                    }
                }
                gdk::EventType::ButtonRelease => {
                    match event.button().unwrap_or(1) {
                        1 => {
                            st.tip_down = false;
                            st.last_pressure = 0.0;
                        }
                        2 => st.stylus1_active = false,
                        3 => st.stylus2_active = false,
                        _ => {}
                    }
                }
                gdk::EventType::MotionNotify => {
                    if let Some(mask) = event.state() {
                        let raw_p = raw_pressure.unwrap_or(0.0);
                        st.tip_down = mask.contains(gdk::ModifierType::BUTTON1_MASK)
                            || (raw_p.is_finite() && raw_p > 0.005);
                        st.stylus1_active = mask.contains(gdk::ModifierType::BUTTON2_MASK);
                        st.stylus2_active = mask.contains(gdk::ModifierType::BUTTON3_MASK);
                    } else if let Some(raw_p) = raw_pressure {
                        st.tip_down = raw_p.is_finite() && raw_p > 0.005;
                    }
                }
                _ => {}
            }

            let norm_p = if ev_type == gdk::EventType::ButtonRelease && event.button() == Some(1) {
                0.0
            } else {
                normalize_gdk_pressure(raw_pressure, st.tip_down, st.last_pressure)
            };
            st.last_pressure = norm_p;

            let mut tilt_changed = false;
            if let Some(tx_raw) = event.axis(gdk::AxisUse::Xtilt) {
                let tx = normalize_gdk_tilt_deg(tx_raw);
                if (tx - st.last_tilt_x).abs() >= 0.5 {
                    st.last_tilt_x = tx;
                    tilt_changed = true;
                }
            }
            if let Some(ty_raw) = event.axis(gdk::AxisUse::Ytilt) {
                let ty = normalize_gdk_tilt_deg(ty_raw);
                if (ty - st.last_tilt_y).abs() >= 0.5 {
                    st.last_tilt_y = ty;
                    tilt_changed = true;
                }
            }

            let coords = event.coords().filter(|(x, y)| x.is_finite() && y.is_finite());
            let alloc = widget.allocation();
            let (client_x, client_y, x_norm, y_norm, moved_px) = if let Some((cx, cy)) = coords {
                let xn = if alloc.width() > 0 {
                    Some((cx / alloc.width() as f64).clamp(0.0, 1.0))
                } else {
                    None
                };
                let yn = if alloc.height() > 0 {
                    Some((cy / alloc.height() as f64).clamp(0.0, 1.0))
                } else {
                    None
                };
                let d = if st.last_sent_x.is_finite() && st.last_sent_y.is_finite() {
                    (cx - st.last_sent_x).hypot(cy - st.last_sent_y)
                } else {
                    f64::INFINITY
                };
                (Some(cx), Some(cy), xn, yn, d)
            } else {
                (None, None, None, None, 0.0)
            };

            let cur_tool = resolve_stylus_tool(st.rubber_active, st.stylus1_active, st.stylus2_active);
            let cur_barrel = barrel_button_mask(st.stylus1_active, st.stylus2_active);
            let now_inst = std::time::Instant::now();
            let elapsed = now_inst.saturating_duration_since(st.last_sent_time);

            let down_changed = st.tip_down != st.last_sent_down;
            let tool_changed = cur_tool != st.last_sent_tool;
            let barrel_changed = cur_barrel != st.last_sent_barrel;
            let prox_changed = st.in_proximity != st.last_sent_in_proximity;
            let pressure_changed = (norm_p - st.last_sent_pressure).abs() >= 0.003;
            let motion_due = st.tip_down && moved_px >= 0.35 && elapsed >= Duration::from_micros(2000);
            let hover_due = !st.tip_down && elapsed >= Duration::from_millis(16);
            let tilt_due = tilt_changed && elapsed >= Duration::from_millis(16);
            let heartbeat_needed = st.tip_down && elapsed >= Duration::from_millis(16);

            if down_changed
                || tool_changed
                || barrel_changed
                || prox_changed
                || pressure_changed
                || motion_due
                || hover_due
                || tilt_due
                || heartbeat_needed
            {
                let sample = NativeStylusSample {
                    timestamp_us: ts_us,
                    event_us: ts_us,
                    kernel_to_emit_us: 0,
                    pressure: norm_p,
                    x: client_x.map(|v| v.round() as i32).unwrap_or(0),
                    y: client_y.map(|v| v.round() as i32).unwrap_or(0),
                    x_norm,
                    y_norm,
                    client_x,
                    client_y,
                    in_proximity: Some(true),
                    source: Some("gtk".to_string()),
                    tilt_x: st.last_tilt_x,
                    tilt_y: st.last_tilt_y,
                    barrel_buttons: cur_barrel,
                    down: st.tip_down,
                    tool: cur_tool,
                    device_name: clean_name,
                    device_path: backend_label.to_string(),
                };
                let _ = hub_wv.send(StylusMessage::Sample(sample));
                st.last_sent_pressure = norm_p;
                st.last_sent_down = st.tip_down;
                st.last_sent_tool = cur_tool;
                st.last_sent_barrel = cur_barrel;
                st.last_sent_in_proximity = true;
                if let (Some(cx), Some(cy)) = (client_x, client_y) {
                    st.last_sent_x = cx;
                    st.last_sent_y = cy;
                }
                st.last_sent_time = now_inst;
            }

            glib::Propagation::Proceed
        });

        hub_for_wv.mark_gdk_attached();
    }) {
        eprintln!("[inkwell/stylus] WARNING: could not attach GTK3 compositor stylus bridge: {e}");
    }
}

#[cfg(not(target_os = "linux"))]
pub fn attach_gdk_stylus(_window: &tauri::WebviewWindow, _hub: Arc<StylusHub>) {}

#[cfg(target_os = "linux")]
pub fn spawn_stylus_worker(hub: Arc<StylusHub>, is_running: Arc<AtomicBool>) {
    thread::Builder::new()
        .name("inkwell-evdev-stylus".into())
        .spawn(move || {
            let mut active_device: Option<TargetDevice> = None;
            let mut permission_warned = false;

            while is_running.load(Ordering::Relaxed) {
                if active_device.is_none() {
                    let mut had_perm_denied = false;
                    active_device = discover_best_tablet(&mut had_perm_denied);
                    if let Some(ref dev) = active_device {
                        let ts_us = get_kernel_monotonic_us();
                        if !hub.is_gdk_stylus_recent(ts_us) {
                            eprintln!(
                                "[inkwell/stylus] Connected to native evdev tablet: '{}' at '{}' (pressure: {}..{})",
                                dev.name, dev.path, dev.min_pressure, dev.max_pressure
                            );
                            let handshake = StylusMessage::Handshake {
                                kernel_timestamp_us: ts_us,
                                device_name: dev.name.clone(),
                                device_path: dev.path.clone(),
                                pressure_min: dev.min_pressure,
                                pressure_max: dev.max_pressure,
                                x_min: dev.min_x,
                                x_max: dev.max_x,
                                y_min: dev.min_y,
                                y_max: dev.max_y,
                                source: Some("evdev".to_string()),
                            };
                            let _ = hub.send(handshake);
                        }
                    } else {
                        if had_perm_denied {
                            if hub.is_gdk_attached() {
                                // Normal desktop session (e.g. Fedora KDE, Ubuntu, Flatpak):
                                // zero-config GTK3 Wayland/X11 stylus bridge handles pressure
                                // and tilt natively with no `/dev/input` permissions needed.
                                eprintln!(
                                    "[inkwell/stylus] /dev/input/event* not directly readable; \
                                    using zero-config GTK3 compositor stylus bridge (Wayland/X11)."
                                );
                                return;
                            }
                            if !permission_warned {
                                eprintln!(
                                    "[inkwell/stylus] Notice: Permission denied accessing /dev/input/event*. \
                                    Direct evdev stylus streaming is inactive (falling back to browser PointerEvents). \
                                    To enable native evdev streaming, add your user to the input group: 'sudo usermod -aG input $USER' and log back in."
                                );
                                let _ = hub.send(StylusMessage::PermissionDenied {
                                    hint: "sudo usermod -aG input $USER".to_string(),
                                });
                                permission_warned = true;
                            }
                        }
                        let sleep_duration = if permission_warned {
                            Duration::from_secs(10)
                        } else {
                            Duration::from_millis(500)
                        };
                        sleep_interruptible(&is_running, sleep_duration);
                        continue;
                    }
                }

                let dev = active_device.as_ref().unwrap().clone();
                let file = match OpenOptions::new()
                    .read(true)
                    .custom_flags(posix::O_NONBLOCK)
                    .open(&dev.path)
                {
                    Ok(f) => f,
                    Err(err) => {
                        if err.kind() == std::io::ErrorKind::PermissionDenied {
                            if hub.is_gdk_attached() {
                                return;
                            }
                            if !permission_warned {
                                eprintln!(
                                    "[inkwell/stylus] Permission denied accessing device {}. \
                                    Run 'sudo usermod -aG input $USER' to grant access. Retrying in 10s...",
                                    dev.path
                                );
                                let _ = hub.send(StylusMessage::PermissionDenied {
                                    hint: "sudo usermod -aG input $USER".to_string(),
                                });
                                permission_warned = true;
                            }
                            active_device = None;
                            sleep_interruptible(&is_running, Duration::from_secs(10));
                        } else {
                            eprintln!("[inkwell/stylus] Failed to open device {}: {err}. Retrying in 1s...", dev.path);
                            active_device = None;
                            sleep_interruptible(&is_running, Duration::from_secs(1));
                        }
                        continue;
                    }
                };

                let fd = file.as_raw_fd();
                let clock_id: i32 = CLOCK_MONOTONIC;
                let _ = unsafe { ioctl(fd, EVIOCSCLOCKID, &clock_id) };

                let mut reader = file;
                let event_size = std::mem::size_of::<InputEvent>();
                let mut raw_buf = [0u8; 64 * std::mem::size_of::<InputEvent>()];

                let mut cur_raw_pressure = 0i32;
                let mut cur_x = 0i32;
                let mut cur_y = 0i32;
                let mut cur_tilt_x = 0i32;
                let mut cur_tilt_y = 0i32;
                let mut is_touch_down = false;
                let mut rubber_active = false;
                let mut stylus1_active = false;
                let mut stylus2_active = false;
                let mut cur_tool = 1u8; // 1 = pen, 2 = eraser
                let mut state_changed = false;
                let mut pos_changed = false;
                let mut tilt_changed = false;

                let mut last_sent_pressure = -1.0f32;
                let mut last_sent_down = false;
                let mut last_sent_tool = 1u8;
                let mut last_sent_barrel = 0u8;
                let mut last_sent_time = std::time::Instant::now();

                while is_running.load(Ordering::Relaxed) {
                    let mut pfd = posix::PollFd { fd, events: posix::POLLIN, revents: 0 };
                    let rc = unsafe { posix::poll(&mut pfd, 1, 250) };
                    if rc == 0 {
                        continue;
                    }
                    if rc < 0 {
                        let err = std::io::Error::last_os_error();
                        if err.kind() == std::io::ErrorKind::Interrupted {
                            continue;
                        }
                        eprintln!("[inkwell/stylus] Poll error on {}: {err}. Rescanning devices...", dev.path);
                        active_device = None;
                        break;
                    }
                    if poll_revents_disconnected(pfd.revents) && (pfd.revents & posix::POLLIN) == 0 {
                        eprintln!(
                            "[inkwell/stylus] Device {} disconnected (revents={:#x}). Rescanning devices...",
                            dev.path, pfd.revents
                        );
                        active_device = None;
                        break;
                    }

                    let mut read_error = false;
                    loop {
                        match reader.read(&mut raw_buf) {
                            Ok(0) => {
                                eprintln!(
                                    "[inkwell/stylus] EOF on {}. Rescanning devices...",
                                    dev.path
                                );
                                active_device = None;
                                read_error = true;
                                break;
                            }
                            Ok(n) => {
                                let count = n / event_size;
                                for idx in 0..count {
                                    let offset = idx * event_size;
                                    let ev: InputEvent = unsafe {
                                        std::ptr::read_unaligned(raw_buf.as_ptr().add(offset) as *const InputEvent)
                                    };

                                    match ev.type_ {
                                        EV_ABS => match ev.code {
                                            ABS_PRESSURE => {
                                                cur_raw_pressure = ev.value.max(0);
                                                state_changed = true;
                                            }
                                            ABS_X if ev.value != cur_x => {
                                                cur_x = ev.value;
                                                pos_changed = true;
                                                if is_touch_down || cur_raw_pressure > dev.min_pressure {
                                                    state_changed = true;
                                                }
                                            }
                                            ABS_Y if ev.value != cur_y => {
                                                cur_y = ev.value;
                                                pos_changed = true;
                                                if is_touch_down || cur_raw_pressure > dev.min_pressure {
                                                    state_changed = true;
                                                }
                                            }
                                            ABS_TILT_X if ev.value != cur_tilt_x => {
                                                cur_tilt_x = ev.value;
                                                tilt_changed = true;
                                                state_changed = true;
                                            }
                                            ABS_TILT_Y if ev.value != cur_tilt_y => {
                                                cur_tilt_y = ev.value;
                                                tilt_changed = true;
                                                state_changed = true;
                                            }
                                            _ => {}
                                        },
                                        EV_KEY => match ev.code {
                                            BTN_TOUCH => {
                                                is_touch_down = ev.value != 0;
                                                state_changed = true;
                                            }
                                            BTN_TOOL_RUBBER => {
                                                rubber_active = ev.value != 0;
                                                cur_tool = resolve_stylus_tool(rubber_active, stylus1_active, stylus2_active);
                                                state_changed = true;
                                            }
                                            BTN_STYLUS => {
                                                stylus1_active = ev.value != 0;
                                                cur_tool = resolve_stylus_tool(rubber_active, stylus1_active, stylus2_active);
                                                state_changed = true;
                                            }
                                            BTN_STYLUS2 => {
                                                stylus2_active = ev.value != 0;
                                                cur_tool = resolve_stylus_tool(rubber_active, stylus1_active, stylus2_active);
                                                state_changed = true;
                                            }
                                            BTN_TOOL_PEN => {
                                                if ev.value != 0 {
                                                    rubber_active = false;
                                                    cur_tool = resolve_stylus_tool(false, stylus1_active, stylus2_active);
                                                }
                                                state_changed = true;
                                            }
                                            _ => {}
                                        },
                                        EV_SYN if ev.code == SYN_DROPPED => {
                                            // Evdev queue overflowed: clear latched contact, tilt & button flags cleanly.
                                            is_touch_down = false;
                                            rubber_active = false;
                                            stylus1_active = false;
                                            stylus2_active = false;
                                            cur_raw_pressure = 0;
                                            cur_tilt_x = 0;
                                            cur_tilt_y = 0;
                                            cur_tool = 1;
                                            state_changed = true;
                                            pos_changed = false;
                                            tilt_changed = false;
                                        }
                                        EV_SYN if ev.code == SYN_REPORT && state_changed => {
                                            let is_now_down = is_touch_down || (cur_raw_pressure > dev.min_pressure);
                                            let cur_barrel = barrel_button_mask(stylus1_active, stylus2_active);
                                            let norm_p = calibrate_tablet_pressure_fast(
                                                cur_raw_pressure,
                                                dev.min_pressure,
                                                dev.max_pressure,
                                                is_touch_down,
                                                dev.is_huion_or_otd,
                                            );

                                            let now_inst = std::time::Instant::now();
                                            let elapsed = now_inst.saturating_duration_since(last_sent_time);
                                            let down_changed = is_now_down != last_sent_down;
                                            let tool_changed = cur_tool != last_sent_tool;
                                            let barrel_changed = cur_barrel != last_sent_barrel;
                                            let pressure_changed = (norm_p - last_sent_pressure).abs() >= 0.003;
                                            let motion_due = is_now_down
                                                && pos_changed
                                                && elapsed >= Duration::from_micros(2000);
                                            let tilt_due = tilt_changed && elapsed >= Duration::from_millis(16);
                                            let heartbeat_needed = is_now_down && elapsed >= Duration::from_millis(16);

                                            if down_changed || tool_changed || barrel_changed || pressure_changed || motion_due || tilt_due || heartbeat_needed {
                                                let ts_us = get_kernel_monotonic_us();
                                                // If the zero-config GTK3 Wayland/X11 stylus bridge is
                                                // actively delivering compositor events for this stylus,
                                                // suppress duplicate raw evdev samples.
                                                if hub.is_gdk_stylus_recent(ts_us) {
                                                    state_changed = false;
                                                    pos_changed = false;
                                                    continue;
                                                }
                                                let event_us = ev.tv_sec.saturating_mul(1_000_000).saturating_add(ev.tv_usec);
                                                let kernel_to_emit_us = ts_us
                                                    .checked_sub(event_us)
                                                    .filter(|d| *d < 10_000_000)
                                                    .unwrap_or(0);

                                                let sample = NativeStylusSample {
                                                    timestamp_us: ts_us,
                                                    event_us,
                                                    kernel_to_emit_us,
                                                    pressure: norm_p,
                                                    x: cur_x,
                                                    y: cur_y,
                                                    x_norm: normalize_abs_coord(cur_x, dev.min_x, dev.max_x),
                                                    y_norm: normalize_abs_coord(cur_y, dev.min_y, dev.max_y),
                                                    client_x: None,
                                                    client_y: None,
                                                    in_proximity: None,
                                                    source: Some("evdev".to_string()),
                                                    tilt_x: normalize_tilt_deg(cur_tilt_x, dev.min_tilt_x, dev.max_tilt_x, dev.res_tilt_x),
                                                    tilt_y: normalize_tilt_deg(cur_tilt_y, dev.min_tilt_y, dev.max_tilt_y, dev.res_tilt_y),
                                                    barrel_buttons: cur_barrel,
                                                    down: is_now_down,
                                                    tool: cur_tool,
                                                    device_name: dev.name.clone(),
                                                    device_path: dev.path.clone(),
                                                };

                                                if !hub.send(StylusMessage::Sample(sample)) {
                                                    eprintln!("[inkwell/stylus] Channel closed by frontend. Exiting stream thread.");
                                                    return;
                                                }

                                                last_sent_pressure = norm_p;
                                                last_sent_down = is_now_down;
                                                last_sent_tool = cur_tool;
                                                last_sent_barrel = cur_barrel;
                                                last_sent_time = now_inst;
                                                tilt_changed = false;
                                            }

                                            state_changed = false;
                                            pos_changed = false;
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                                if poll_revents_disconnected(pfd.revents) {
                                    eprintln!(
                                        "[inkwell/stylus] Device {} disconnected after drain (revents={:#x}). Rescanning devices...",
                                        dev.path, pfd.revents
                                    );
                                    active_device = None;
                                    read_error = true;
                                }
                                break;
                            }
                            Err(e) => {
                                eprintln!("[inkwell/stylus] Read error on {}: {e}. Rescanning devices...", dev.path);
                                active_device = None;
                                read_error = true;
                                break;
                            }
                        }
                    }
                    if read_error {
                        break;
                    }
                }
            }
        })
        .expect("failed to spawn evdev stylus worker thread");
}

#[cfg(not(target_os = "linux"))]
pub fn spawn_stylus_worker(_hub: Arc<StylusHub>, _is_running: Arc<AtomicBool>) {
    // No-op on Windows/macOS where PointerEvent pressure is natively supported.
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn touchpad_and_synaptics_names_are_rejected() {
        for name in [
            "synps/2 synaptics touchpad",
            "elan touchpad",
            "apple internal trackpad",
            "alps touchpad",
            "clickpad",
            "tpPS/2 IBM TrackPoint",
            "logitech usb mouse",
            "generic pointing stick",
        ] {
            assert!(
                is_non_stylus_device_name(name),
                "expected {name:?} to be rejected as a non-stylus device"
            );
        }
    }

    #[test]
    fn pen_tablet_names_are_accepted() {
        for name in [
            "wacom intuos pro m pen",
            "huion kamvas 13 pen",
            "xp-pen artist 12",
            "ugee m708",
            "gaomon pd1161",
            "opentabletdriver virtual artist",
            "xencelabs pen tablet",
        ] {
            assert!(
                !is_non_stylus_device_name(name),
                "expected {name:?} to be accepted as a pen tablet"
            );
        }
    }

    #[test]
    fn brand_scoring_outranks_generic_devices() {
        assert_eq!(score_device_name("opentabletdriver virtual artist"), 100);
        assert_eq!(score_device_name("huion kamvas 13 pen"), 90);
        assert!(score_device_name("wacom cintiq 16") >= 80);
        assert!(score_device_name("xp-pen deco mini7") >= 80);
        // Unrecognised chipsets must score below the pen-key threshold (60).
        assert!(score_device_name("hid 256c:006e") < 60);
    }

    #[test]
    fn stylus_tool_keeps_eraser_when_barrel_releases_while_rubber_active() {
        assert_eq!(resolve_stylus_tool(true, false, false), 2);
        assert_eq!(resolve_stylus_tool(true, true, false), 2);
        assert_eq!(resolve_stylus_tool(true, false, true), 2);
        assert_eq!(resolve_stylus_tool(false, true, false), 2);
        assert_eq!(resolve_stylus_tool(false, false, true), 2);
        assert_eq!(resolve_stylus_tool(false, false, false), 1);
    }

    #[test]
    fn normalize_abs_coord_maps_and_clamps_device_extents() {
        assert_eq!(normalize_abs_coord(500, 0, 1000), Some(0.5));
        assert_eq!(normalize_abs_coord(0, -100, 100), Some(0.5));
        assert_eq!(normalize_abs_coord(-50, 0, 100), Some(0.0));
        assert_eq!(normalize_abs_coord(200, 0, 100), Some(1.0));
        assert_eq!(normalize_abs_coord(10, 10, 10), None);
    }

    #[test]
    fn huion_and_otd_pressure_calibration_lifts_light_strokes_monotonically() {
        let dev = "OpenTabletDriver Virtual Artist Tablet";
        assert_eq!(calibrate_tablet_pressure(0, 0, 65535, false, dev), 0.0);
        assert!((calibrate_tablet_pressure(0, 0, 65535, true, dev) - 0.08).abs() < 1e-6);

        let light = calibrate_tablet_pressure((65535.0 * 0.20) as i32, 0, 65535, true, dev);
        let mid = calibrate_tablet_pressure((65535.0 * 0.50) as i32, 0, 65535, true, dev);
        let ceiling = calibrate_tablet_pressure((65535.0 * 0.88) as i32, 0, 65535, true, dev);
        assert!(light > 0.30 && light < mid, "expected light pressure lift > 0.30, got {light}");
        assert!(mid < ceiling, "expected monotonic curve, mid={mid} ceiling={ceiling}");
        assert!((ceiling - 1.0).abs() < 1e-3, "expected 0.88 raw ceiling -> 1.0, got {ceiling}");

        // Non-Huion/OTD tablets keep linear mapping.
        let wacom = calibrate_tablet_pressure(16384, 0, 65535, true, "Wacom Intuos Pro M Pen");
        assert!((wacom - (16384.0 / 65535.0)).abs() < 1e-5);
    }

    #[test]
    fn tilt_deg_and_barrel_mask_normalize_cleanly() {
        assert_eq!(normalize_tilt_deg(0, -60, 60, 0), 0.0);
        assert_eq!(normalize_tilt_deg(-60, -60, 60, 0), -60.0);
        assert_eq!(normalize_tilt_deg(60, -60, 60, 0), 60.0);
        assert_eq!(normalize_tilt_deg(10, 0, 0, 0), 0.0);

        let wacom_tilt = normalize_tilt_deg(28, -60, 60, 57);
        assert!((wacom_tilt - 28.1458).abs() < 0.05);

        assert_eq!(barrel_button_mask(false, false), 0);
        assert_eq!(barrel_button_mask(true, false), 1);
        assert_eq!(barrel_button_mask(false, true), 2);
        assert_eq!(barrel_button_mask(true, true), 3);
    }

    #[test]
    fn poll_disconnect_helper_detects_hup_err_nval() {
        assert!(poll_revents_disconnected(0x0008));
        assert!(poll_revents_disconnected(0x0010));
        assert!(poll_revents_disconnected(0x0020));
        assert!(poll_revents_disconnected(0x0001 | 0x0010));
        assert!(!poll_revents_disconnected(0));
        assert!(!poll_revents_disconnected(0x0001));
    }

    #[test]
    fn gdk_device_classification_accepts_styluses_and_rejects_mice_and_touchpads() {
        // Wayland zwp_tablet_v2 / XInput2 pen & eraser tools
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Pen, Some(GdkToolKind::Pen), "Wacom Intuos S Pen", true),
            Some(GdkStylusKind::Pen)
        );
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Pen, Some(GdkToolKind::Eraser), "Wacom Intuos S Pen", true),
            Some(GdkStylusKind::Eraser)
        );
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Eraser, None, "Huion Tablet Eraser", true),
            Some(GdkStylusKind::Eraser)
        );
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Pen, Some(GdkToolKind::Brush), "Generic Pen", false),
            Some(GdkStylusKind::Pen)
        );
        // Built-in touchscreen with active AES/MPP pen reports DeviceToolType::Pen
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Touchscreen, Some(GdkToolKind::Pen), "ELAN Stylus", true),
            Some(GdkStylusKind::Pen)
        );

        // Plain mice, touchpads, trackpoints, and finger touchscreens MUST be rejected
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Mouse, None, "Logitech G502 Mouse", false),
            None
        );
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Touchpad, None, "SynPS/2 Synaptics TouchPad", true),
            None
        );
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Trackpoint, None, "TPPS/2 Elan TrackPoint", true),
            None
        );
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Touchscreen, None, "ELAN Touchscreen", true),
            None
        );
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::TabletPad, None, "Wacom Intuos Pad", false),
            None
        );

        // Quirky XWayland/driver reporting Mouse source with real pressure axis & known tablet brand
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Mouse, None, "Wacom Cintiq 16 Pen", true),
            Some(GdkStylusKind::Pen)
        );
        // Unknown mouse name with spurious pressure axis must still be rejected
        assert_eq!(
            classify_gdk_device(GdkDeviceSourceKind::Mouse, None, "Virtual core pointer", true),
            None
        );
    }

    #[test]
    fn gdk_pressure_and_tilt_normalization_handles_touchdown_and_units() {
        // Hover with zero pressure stays 0
        assert_eq!(normalize_gdk_pressure(Some(0.0), false, 0.5), 0.0);
        assert_eq!(normalize_gdk_pressure(None, false, 0.5), 0.0);
        // Initial tip-down with zero pressure gets gentle floor (0.06), never 0 or 0.5
        assert!((normalize_gdk_pressure(Some(0.0), true, 0.0) - 0.06).abs() < 1e-6);
        // Real pressure passes through linearly clamped to [0, 1]
        assert!((normalize_gdk_pressure(Some(0.42), true, 0.1) - 0.42).abs() < 1e-6);
        assert_eq!(normalize_gdk_pressure(Some(1.4), true, 0.1), 1.0);
        // Missing axis mid-stroke keeps last pressure with 0.06 floor
        assert!((normalize_gdk_pressure(None, true, 0.35) - 0.35).abs() < 1e-6);
        assert!((normalize_gdk_pressure(None, true, 0.0) - 0.06).abs() < 1e-6);

        // Tilt: normalized [-1, 1] scales to [-60, 60] deg; raw degrees pass through clamped to [-90, 90]
        assert!((normalize_gdk_tilt_deg(0.5) - 30.0).abs() < 1e-5);
        assert!((normalize_gdk_tilt_deg(-1.0) + 60.0).abs() < 1e-5);
        assert!((normalize_gdk_tilt_deg(45.0) - 45.0).abs() < 1e-5);
        assert_eq!(normalize_gdk_tilt_deg(120.0), 90.0);
        assert_eq!(normalize_gdk_tilt_deg(f64::NAN), 0.0);
    }

    #[test]
    fn stylus_hub_tracks_gdk_priority_window_and_attachment() {
        let hub = StylusHub::default();
        assert!(!hub.is_gdk_attached());
        assert!(!hub.is_gdk_stylus_recent(1_000_000));

        hub.mark_gdk_attached();
        assert!(hub.is_gdk_attached());

        hub.record_gdk_stylus_activity(10_000_000);
        assert!(hub.is_gdk_stylus_recent(10_500_000));
        assert!(hub.is_gdk_stylus_recent(11_499_999));
        assert!(!hub.is_gdk_stylus_recent(11_500_000));
    }
}
