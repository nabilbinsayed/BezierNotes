#![cfg_attr(not(target_os = "linux"), allow(dead_code))]
// Native Linux GTK3 touchpad pinch-to-zoom bridge for BezierNotes.
//
// Why this exists:
// On Linux/Wayland (Hyprland, GNOME, KDE), libinput delivers 2-finger touchpad
// pinch gestures via Wayland `zwp_pointer_gesture_pinch_v1`, which GDK3 turns
// into `GdkEventTouchpadPinch` (`GDK_TOUCHPAD_PINCH`) on the WebKitWebView widget.
//
// WebKitGTK does NOT synthesize DOM `WheelEvent(ctrlKey: true)` or Safari
// `gesture*` events from `GDK_TOUCHPAD_PINCH`. Instead, its internal
// `GtkGestureZoom` (`wk-view-zoom-gesture`, attached in the BUBBLE phase) either
// drops the gesture on `touch-action: none` canvases or magnifies the entire
// HTML chrome without notifying JavaScript.
//
// By hooking `WidgetExt::connect_event` (which runs in GTK3's TARGET phase,
// strictly before `GTK_PHASE_BUBBLE` controllers), we intercept 2-finger
// `GDK_TOUCHPAD_PINCH` events cleanly with safe public GTK3 APIs, emit them to
// the frontend as `inkwell://pinch`, and return `glib::Propagation::Stop` so
// WebKitGTK never distorts the application UI.

use serde::Serialize;

#[cfg(target_os = "linux")]
use tauri::Emitter;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct PinchPayload {
    pub phase: &'static str,
    pub scale: f64,
    pub x: f64,
    pub y: f64,
    pub dx: f64,
    pub dy: f64,
    pub fingers: i8,
}

// GdkTouchpadGesturePhase enum values from <gdk/gdkevents.h>.
// Note: gdk-rs 0.18's `EventTouchpadPinch::is_phase()` mistakenly maps the
// enum to `bool`, so we read the raw `i8` phase field directly.
const GDK_PHASE_BEGIN: i8 = 0;
const GDK_PHASE_UPDATE: i8 = 1;
const GDK_PHASE_END: i8 = 2;
const GDK_PHASE_CANCEL: i8 = 3;

/// Convert raw GDK touchpad pinch fields into a validated frontend payload.
/// Returns `None` for non-two-finger pinches (e.g. 3/4-finger desktop gestures)
/// or malformed/non-finite payloads.
pub(crate) fn build_pinch_payload(
    raw_phase: i8,
    fingers: i8,
    scale: f64,
    x: f64,
    y: f64,
    dx: f64,
    dy: f64,
) -> Option<PinchPayload> {
    // Only capture 2-finger pinch gestures (allow 0 if a driver omits finger count).
    if fingers != 2 && fingers != 0 {
        return None;
    }

    let phase = match raw_phase {
        GDK_PHASE_BEGIN => "begin",
        GDK_PHASE_UPDATE => "update",
        GDK_PHASE_END => "end",
        GDK_PHASE_CANCEL => "cancel",
        _ => return None,
    };

    if !x.is_finite() || !y.is_finite() {
        return None;
    }

    let safe_dx = if dx.is_finite() { dx } else { 0.0 };
    let safe_dy = if dy.is_finite() { dy } else { 0.0 };

    let safe_scale = match raw_phase {
        GDK_PHASE_BEGIN | GDK_PHASE_END | GDK_PHASE_CANCEL => {
            if scale.is_finite() && scale > 0.0 {
                scale
            } else {
                1.0
            }
        }
        GDK_PHASE_UPDATE => {
            if !scale.is_finite() || scale <= 0.0 {
                return None;
            }
            scale
        }
        _ => return None,
    };

    Some(PinchPayload {
        phase,
        scale: safe_scale,
        x,
        y,
        dx: safe_dx,
        dy: safe_dy,
        fingers,
    })
}

/// Attach the native GTK3 `GDK_TOUCHPAD_PINCH` listener to `window`'s WebKitWebView.
#[cfg(target_os = "linux")]
pub fn attach(window: &tauri::WebviewWindow) {
    use gtk::gdk;
    use gtk::glib;
    use gtk::prelude::{WidgetExt, WidgetExtManual};

    let win = window.clone();
    if let Err(e) = window.with_webview(move |platform_webview| {
        use gtk::glib::object::ObjectType;
        let wv = platform_webview.inner();
        // Configure WebKitGTK for low-memory desktop document viewing:
        // 1. DOCUMENT_VIEWER cache model disables multi-tab browser MemoryCache/PageCache.
        // 2. Non-killing MemoryPressureSettings (kill_threshold=0.0) triggers WebKit's
        //    own JSC GC, bmalloc scavenger, and dead ImageBuffer purge promptly.
        unsafe {
            extern "C" {
                fn webkit_web_view_get_context(web_view: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
                fn webkit_web_context_set_cache_model(context: *mut std::ffi::c_void, cache_model: std::os::raw::c_int);
                fn webkit_memory_pressure_settings_new() -> *mut std::ffi::c_void;
                fn webkit_memory_pressure_settings_set_memory_limit(settings: *mut std::ffi::c_void, memory_limit: std::os::raw::c_uint);
                fn webkit_memory_pressure_settings_set_conservative_threshold(settings: *mut std::ffi::c_void, value: f64);
                fn webkit_memory_pressure_settings_set_strict_threshold(settings: *mut std::ffi::c_void, value: f64);
                fn webkit_memory_pressure_settings_set_kill_threshold(settings: *mut std::ffi::c_void, value: f64);
                fn webkit_memory_pressure_settings_set_poll_interval(settings: *mut std::ffi::c_void, value: f64);
                fn webkit_website_data_manager_set_memory_pressure_settings(settings: *mut std::ffi::c_void);
                fn webkit_memory_pressure_settings_free(settings: *mut std::ffi::c_void);
            }
            let wv_ptr: *mut std::ffi::c_void = wv.as_ptr() as *mut std::ffi::c_void;
            if !wv_ptr.is_null() {
                let ctx = webkit_web_view_get_context(wv_ptr);
                if !ctx.is_null() {
                    const WEBKIT_CACHE_MODEL_DOCUMENT_VIEWER: std::os::raw::c_int = 0;
                    webkit_web_context_set_cache_model(ctx, WEBKIT_CACHE_MODEL_DOCUMENT_VIEWER);
                }
            }
            let mp = webkit_memory_pressure_settings_new();
            if !mp.is_null() {
                // High safety-net thresholds (~576 MiB conservative / ~691 MiB strict)
                // so WebKitGTK's MemoryPressureMonitor never triggers 200ms+ GC/Skia
                // sweeps during normal active PDF scrolling/zooming, while still
                // bounding multi-hour marathon sessions.
                webkit_memory_pressure_settings_set_memory_limit(mp, 768);
                webkit_memory_pressure_settings_set_conservative_threshold(mp, 0.75);
                webkit_memory_pressure_settings_set_strict_threshold(mp, 0.90);
                webkit_memory_pressure_settings_set_kill_threshold(mp, 0.0);
                webkit_memory_pressure_settings_set_poll_interval(mp, 30.0);
                webkit_website_data_manager_set_memory_pressure_settings(mp);
                webkit_memory_pressure_settings_free(mp);
            }
        }
        wv.add_events(gdk::EventMask::TOUCHPAD_GESTURE_MASK);
        wv.connect_event(move |_widget, event| {
            if event.event_type() != gdk::EventType::TouchpadPinch {
                return glib::Propagation::Proceed;
            }
            let Some(pinch) = event.downcast_ref::<gdk::EventTouchpadPinch>() else {
                return glib::Propagation::Proceed;
            };

            let raw_phase = pinch.as_ref().phase;
            let fingers = pinch.n_fingers();
            // Do not hijack 3+ finger pinch gestures meant for the desktop/compositor.
            if fingers != 2 && fingers != 0 {
                return glib::Propagation::Proceed;
            }

            let (x, y) = pinch.position();
            let (dx, dy) = pinch.delta();
            let scale = pinch.scale();

            if let Some(payload) = build_pinch_payload(raw_phase, fingers, scale, x, y, dx, dy) {
                let _ = win.emit("inkwell://pinch", payload);
            }

            // Stop propagation so WebKitGTK's BUBBLE-phase `GtkGestureZoom`
            // never magnifies the HTML chrome.
            glib::Propagation::Stop
        });
    }) {
        eprintln!("[inkwell] WARNING: could not attach Linux touchpad pinch bridge: {e}");
    }
}

#[cfg(target_os = "windows")]
pub fn attach(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings5;
    use windows_core::Interface;

    // Tauri/wry defaults `zoom_hotkeys_enabled` to `false`, which sets both
    // `IsZoomControlEnabled(false)` and `IsPinchZoomEnabled(false)` on WebView2.
    // Leaving `IsPinchZoomEnabled(false)` suppresses Precision Touchpad pinch
    // `WheelEvent(ctrlKey: true)` delivery in WebView2. Re-enable the pinch
    // gesture pipeline while keeping `IsZoomControlEnabled(false)`; the
    // frontend calls `preventDefault()` on all Ctrl/Meta wheel events and sets
    // `touch-action` so WebView2 never scales the HTML chrome.
    if let Err(e) = window.with_webview(|platform_webview| unsafe {
        if let Ok(webview) = platform_webview.controller().CoreWebView2() {
            if let Ok(settings) = webview.Settings() {
                if let Ok(settings5) = settings.cast::<ICoreWebView2Settings5>() {
                    let _ = settings5.SetIsPinchZoomEnabled(true);
                }
            }
        }
    }) {
        eprintln!("[inkwell] WARNING: could not enable Windows WebView2 pinch gesture bridge: {e}");
    }
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
pub fn attach(_window: &tauri::WebviewWindow) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_all_four_gdk_phases_for_two_finger_pinch() {
        let b = build_pinch_payload(GDK_PHASE_BEGIN, 2, 1.0, 420.5, 310.0, 0.0, 0.0).unwrap();
        assert_eq!(b.phase, "begin");
        assert_eq!(b.scale, 1.0);
        assert_eq!(b.x, 420.5);
        assert_eq!(b.y, 310.0);

        let u = build_pinch_payload(GDK_PHASE_UPDATE, 2, 1.35, 420.5, 310.0, 1.5, -0.5).unwrap();
        assert_eq!(u.phase, "update");
        assert_eq!(u.scale, 1.35);
        assert_eq!(u.dx, 1.5);
        assert_eq!(u.dy, -0.5);

        let e = build_pinch_payload(GDK_PHASE_END, 2, 1.35, 420.5, 310.0, 0.0, 0.0).unwrap();
        assert_eq!(e.phase, "end");

        let c = build_pinch_payload(GDK_PHASE_CANCEL, 2, 0.0, 420.5, 310.0, 0.0, 0.0).unwrap();
        assert_eq!(c.phase, "cancel");
        assert_eq!(c.scale, 1.0);
    }

    #[test]
    fn ignores_three_and_four_finger_gestures() {
        assert!(build_pinch_payload(GDK_PHASE_BEGIN, 3, 1.0, 100.0, 100.0, 0.0, 0.0).is_none());
        assert!(build_pinch_payload(GDK_PHASE_UPDATE, 4, 0.8, 100.0, 100.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn rejects_invalid_scale_on_update_and_non_finite_coords() {
        assert!(build_pinch_payload(GDK_PHASE_UPDATE, 2, 0.0, 100.0, 100.0, 0.0, 0.0).is_none());
        assert!(build_pinch_payload(GDK_PHASE_UPDATE, 2, -1.2, 100.0, 100.0, 0.0, 0.0).is_none());
        assert!(build_pinch_payload(GDK_PHASE_UPDATE, 2, f64::NAN, 100.0, 100.0, 0.0, 0.0).is_none());
        assert!(build_pinch_payload(GDK_PHASE_BEGIN, 2, 1.0, f64::INFINITY, 100.0, 0.0, 0.0).is_none());
        assert!(build_pinch_payload(99, 2, 1.0, 100.0, 100.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn sanitizes_non_finite_deltas_and_zero_begin_scale() {
        let b = build_pinch_payload(GDK_PHASE_BEGIN, 0, 0.0, 50.0, 60.0, f64::NAN, f64::INFINITY).unwrap();
        assert_eq!(b.phase, "begin");
        assert_eq!(b.scale, 1.0);
        assert_eq!(b.dx, 0.0);
        assert_eq!(b.dy, 0.0);
    }
}
