// Inkwell production Tauri host.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod device;
mod diagnostics;
mod theme;
mod updates;
mod state;
mod stylus_linux;
mod pinch_linux;
#[cfg(feature = "qa-bridge")]
mod qa_bridge;

use state::AppState;

/// Tune glibc's `ptmalloc2` allocator for the Rust host process on Linux:
/// - Caps host arenas to 2 (prevents Tokio `spawn_blocking` threads from
///   accumulating dozens of 64 MiB anonymous arenas).
/// - Fixes host `M_MMAP_THRESHOLD` at 1 MiB so multi-megabyte PDF buffers and
///   rendered page bitmaps (6–38 MiB) are `munmap`ped back to the OS immediately
///   on `drop()`, while <1 MiB working buffers stay hot in heap.
/// - Intentionally does NOT export `MALLOC_MMAP_THRESHOLD_` / `MALLOC_ARENA_MAX`
///   to child `WebKitWebProcess` processes, where 128 KiB mmap/trim churn and
///   2-arena contention cause frame-time stutter across Cairo/Mesa/WebKit threads.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn configure_linux_allocator() {
    extern "C" {
        fn mallopt(param: std::os::raw::c_int, value: std::os::raw::c_int) -> std::os::raw::c_int;
    }
    const M_TRIM_THRESHOLD: std::os::raw::c_int = -1;
    const M_MMAP_THRESHOLD: std::os::raw::c_int = -3;
    const M_ARENA_MAX: std::os::raw::c_int = -8;
    unsafe {
        let _ = mallopt(M_ARENA_MAX, 2);
        let _ = mallopt(M_MMAP_THRESHOLD, 1024 * 1024);
        let _ = mallopt(M_TRIM_THRESHOLD, 1024 * 1024);
    }
}

/// Ask the platform allocator to return freed heap pages to the OS after heavy
/// operations (document close, save, cache eviction).
pub(crate) fn trim_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        extern "C" {
            fn malloc_trim(pad: usize) -> std::os::raw::c_int;
        }
        unsafe {
            let _ = malloc_trim(0);
        }
    }
}

macro_rules! app_invoke_handler {
    ($($extra:path),* $(,)?) => {
        tauri::generate_handler![
            commands::open::open_pdf,
            commands::open::open_pdf_dialog,
            commands::open::open_pdf_bytes,
            commands::open::create_blank_document,
            commands::open::close_document,
            commands::open::unlock_encrypted_document,
            commands::render::render_tile,
            commands::render::prefetch_page,
            commands::ink::commit_stroke,
            commands::ink::set_sheet_layers,
            commands::ink::delete_stroke,
            commands::session::check_external_file_change,
            commands::session::set_active_session,
            commands::session::close_session,
            commands::recovery::get_crash_recovery_sessions,
            commands::save::save_pdf,
            commands::save::save_reencrypted_pdf,
            commands::merge::find_conflict_siblings,
            commands::ink::journal_shape_mutation,
            commands::forms::get_form_fields,
            diagnostics::log_frontend_error,
            diagnostics::open_logs_folder,
            diagnostics::diagnostic_info,
            theme::get_system_theme,
            updates::check_for_update,
            updates::install_update,
            commands::pages::add_canvas_page,
            commands::forms::set_form_value,
            commands::merge::preview_merge,
            commands::merge::apply_merge,
            commands::merge::trash_conflict_copy,
            commands::save::save_pdf_dialog,
            commands::export::export_pdf_custom_dialog,
            commands::export::export_original_pdf_dialog,
            commands::export::compact_pdf_dialog,
            commands::export::print_pdf_system,
            commands::pdf_tools::merge_pdfs_dialog,
            commands::pdf_tools::merge_ordered_pdfs_dialog,
            commands::pdf_tools::pick_pdf_files_with_previews,
            commands::pdf_tools::inspect_pdf_paths_with_previews,
            commands::pdf_tools::get_recent_pdf_thumbnails,
            commands::pdf_tools::inspect_current_pdf_preview,
            commands::pdf_tools::images_to_pdf_dialog,
            commands::pdf_tools::images_to_pdf_ordered_dialog,
            commands::pdf_tools::pick_image_files_with_previews,
            commands::pdf_tools::inspect_image_paths_with_previews,
            commands::pdf_tools::images_to_pdf_from_paths_dialog,
            commands::pdf_tools::read_dropped_image_data_url,
            commands::pdf_tools::export_pages_png_dialog,
            commands::pdf_tools::split_pdf_into_files_dialog,
            commands::library::pick_library_folder_dialog,
            commands::library::scan_library_folder,
            commands::library::search_library_folder,
            commands::library::create_notebook_in_folder,
            commands::ink::get_document_info,
            commands::pages::insert_blank_page,
            commands::text::search_pdf,
            commands::text::get_page_text_data,
            commands::text::get_page_links,
            commands::pages::delete_page,
            commands::pages::duplicate_page,
            commands::pages::rotate_page,
            commands::pages::expand_page_margin,
            commands::pages::reorder_page,
            commands::ink::journal_image_mutation,
            commands::ink::journal_text_mutation,
            commands::window::start_stylus_stream,
            commands::window::force_close_window,
            commands::window::set_document_dirty,
            commands::window::log_frontend,
            commands::window::get_initial_file,
            commands::window::minimize_window,
            commands::window::toggle_maximize_window,
            commands::window::close_window,
            commands::window::set_window_title,
            commands::window::reveal_in_file_manager,
            commands::window::open_external_url,
            commands::window::autosave_tick,
            commands::window::load_keymap,
            commands::window::save_keymap,
            commands::window::write_clipboard_text,
            commands::window::read_clipboard_content,
            commands::window::write_clipboard_image,
            $($extra),*
        ]
    };
}

fn main() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    configure_linux_allocator();

    // WebView2 tuning, Windows only. Must be set before the webview starts.
    #[cfg(target_os = "windows")]
    std::env::set_var(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "--disable-features=CalculateNativeWinOcclusion,TouchpadOverscrollHistoryNavigation,OverscrollHistoryNavigation \
         --enable-features=CanvasOopRasterization \
         --enable-gpu-rasterization \
         --enable-zero-copy \
         --disable-renderer-backgrounding \
         --disable-backgrounding-occluded-windows \
         --disable-background-timer-throttling",
    );

    // Linux Wayland & GTK tuning for Hyprland and modern compositors
    #[cfg(target_os = "linux")]
    {
        if std::env::var("GDK_BACKEND").is_err() {
            std::env::set_var("GDK_BACKEND", "wayland,x11");
        }
        // Route GtkFileChooserNative (rfd / tauri-plugin-dialog and WebKitGTK
        // <input type="file">) through the desktop's XDG FileChooser portal
        // (Strata, Dolphin, Nautilus, COSMIC Files, etc.) when available.
        // GTK3 automatically falls back to its built-in dialog if no portal is
        // running, and users can still opt out with GTK_USE_PORTAL=0.
        if std::env::var_os("GTK_USE_PORTAL").is_none() {
            std::env::set_var("GTK_USE_PORTAL", "1");
        }
    }

    // Initialize PDFium once at startup and store in AppState.
    // All commands that need PDFium will borrow this cached instance.
    let app_state = AppState::default();
    match inkwell_pdf::init_pdfium() {
        Ok(pdfium) => {
            eprintln!("[inkwell] PDFium initialized successfully at startup.");
            *commands::lock_or_recover(&app_state.pdfium, "pdfium") = Some(pdfium);
        }
        Err(e) => {
            eprintln!(
                "[inkwell] WARNING: PDFium failed to initialize at startup: {e:?}\n\
                 PDF rendering will not work. Ensure pdfium.dll is next to the executable."
            );
        }
    }

    // Panics go to the local crash log (Plan 098) before the default report.
    diagnostics::install_panic_hook();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(app_state);
    #[cfg(feature = "qa-bridge")]
    let builder = builder.manage(qa_bridge::QaBridgeState::default());

    let builder = builder
        .setup(|app| {
            use tauri::Manager;
            updates::init(app.handle());
            theme::start_theme_watcher(app.handle().clone());
            #[cfg(feature = "qa-bridge")]
            qa_bridge::start(app.handle().clone());
            let state = app.state::<AppState>();
            if let Some(window) = app.get_webview_window("main") {
                pinch_linux::attach(&window);
                stylus_linux::attach_gdk_stylus(&window, state.stylus_hub.clone());
                if let Some(path) = commands::window_state_path(app.handle()) {
                    if let Ok(bytes) = std::fs::read(&path) {
                        if let Ok(geom) = serde_json::from_slice::<state::WindowGeometry>(&bytes) {
                            if geom.width >= 480 && geom.height >= 360 {
                                let _ = window.set_size(tauri::PhysicalSize::new(geom.width, geom.height));
                                if let (Some(x), Some(y)) = (geom.x, geom.y) {
                                    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
                                }
                                if geom.maximized {
                                    let _ = window.maximize();
                                }
                            }
                        }
                    }
                }
            }
            state.journal_alarm.attach(app.handle().clone());
            match app.path().app_config_dir().map_err(|e| e.to_string()).and_then(|dir| device::load_or_create(&dir)) {
                Ok(me) => *commands::lock_or_recover(&state.device, "device") = me,
                // Keeps the per-launch identity from AppState::default: files
                // still save, they just look like they came from a new device.
                Err(e) => eprintln!("[inkwell] WARNING: could not load or store this device's identity: {e}"),
            }
            let mut pdfium_guard = commands::lock_or_recover(&state.pdfium, "pdfium");
            if pdfium_guard.is_none() {
                if let Ok(res_dir) = app.path().resource_dir() {
                    match inkwell_pdf::init_pdfium_from_dir(&res_dir) {
                        Ok(pdfium) => {
                            eprintln!("[inkwell] PDFium initialized successfully from resource dir: {res_dir:?}");
                            *pdfium_guard = Some(pdfium);
                        }
                        Err(e) => {
                            eprintln!("[inkwell] Could not initialize PDFium from resource dir {res_dir:?}: {e:?}");
                        }
                    }
                }
            }
            if pdfium_guard.is_none() {
                if let Ok(app_dir) = app.path().app_local_data_dir() {
                    if let Ok(pdfium) = inkwell_pdf::init_pdfium_from_dir(&app_dir) {
                        eprintln!("[inkwell] PDFium initialized successfully from app local data dir: {app_dir:?}");
                        *pdfium_guard = Some(pdfium);
                    }
                }
            }
            if pdfium_guard.is_none() {
                eprintln!("[inkwell] WARNING: PDFium shared library could not be located in any standard paths. PDF rendering will be unavailable until PDFium binary is supplied.");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            use tauri::{Emitter, Manager};
            match event {
                tauri::WindowEvent::ThemeChanged(native_theme) => {
                    let mode = match native_theme {
                        tauri::Theme::Light => "light",
                        _ => "dark",
                    };
                    let mut info = theme::detect_system_theme();
                    if !matches!(info.source.as_str(), "omarchy" | "kde" | "pywal") {
                        info.mode = mode.to_string();
                        if info.source == "none" {
                            info.source = "os".to_string();
                        }
                    }
                    let _ = window.emit("system-theme-changed", info);
                }
                tauri::WindowEvent::Resized(size) => {
                    let app_state = window.state::<AppState>();
                    let maximized = window.is_maximized().unwrap_or(false);
                    if let Ok(mut guard) = app_state.window_geometry.lock() {
                        let prev = guard.unwrap_or(state::WindowGeometry {
                            width: size.width,
                            height: size.height,
                            x: None,
                            y: None,
                            maximized,
                        });
                        if !maximized && size.width >= 480 && size.height >= 360 {
                            *guard = Some(state::WindowGeometry {
                                width: size.width,
                                height: size.height,
                                x: prev.x,
                                y: prev.y,
                                maximized: false,
                            });
                        } else {
                            *guard = Some(state::WindowGeometry { maximized, ..prev });
                        }
                    };
                }
                tauri::WindowEvent::Moved(pos) => {
                    let maximized = window.is_maximized().unwrap_or(false);
                    if !maximized {
                        let app_state = window.state::<AppState>();
                        if let Ok(mut guard) = app_state.window_geometry.lock() {
                            if let Some(prev) = *guard {
                                *guard = Some(state::WindowGeometry {
                                    x: Some(pos.x),
                                    y: Some(pos.y),
                                    ..prev
                                });
                            }
                        };
                    }
                }
                tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                    let pdf_paths: Vec<String> = paths
                        .iter()
                        .filter(|p| {
                            p.extension()
                                .and_then(|e| e.to_str())
                                .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
                        })
                        .map(|p| p.to_string_lossy().to_string())
                        .collect();
                    if !pdf_paths.is_empty() {
                        let _ = window.emit("inkwell://file-drop", pdf_paths);
                    }
                    let img_paths: Vec<String> = paths
                        .iter()
                        .filter(|p| {
                            p.extension().and_then(|e| e.to_str()).is_some_and(|e| {
                                e.eq_ignore_ascii_case("png")
                                    || e.eq_ignore_ascii_case("jpg")
                                    || e.eq_ignore_ascii_case("jpeg")
                                    || e.eq_ignore_ascii_case("webp")
                                    || e.eq_ignore_ascii_case("gif")
                            })
                        })
                        .map(|p| p.to_string_lossy().to_string())
                        .collect();
                    if !img_paths.is_empty() {
                        let _ = window.emit("inkwell://image-drop", img_paths);
                    }
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    use std::sync::atomic::Ordering;
                    let app_state = window.state::<AppState>();
                    let is_dirty = app_state.any_session_dirty();
                    if is_dirty {
                        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};
                        api.prevent_close();
                        if app_state.close_prompt_open.swap(true, Ordering::AcqRel) {
                            return;
                        }
                        let window_clone = window.clone();
                        // Native, so quitting still works if the page's JS is broken.
                        // Cancel / Esc / closing the dialog = keep working (Plan 090).
                        window.app_handle().dialog()
                            .message("Save your changes before quitting?\n\nIf you don't save, your changes are set aside and offered back the next time you open this file.")
                            .title("Save Changes?")
                            .kind(tauri_plugin_dialog::MessageDialogKind::Warning)
                            .buttons(MessageDialogButtons::YesNoCancelCustom(
                                "Save".into(),
                                "Don't Save".into(),
                                "Cancel".into(),
                            ))
                            .show_with_result(move |choice| match choice {
                                MessageDialogResult::Yes => {
                                    window_clone.state::<AppState>().close_prompt_open.store(false, Ordering::Release);
                                    let _ = window_clone.emit("app-save-and-close", ());
                                }
                                MessageDialogResult::Custom(label) if label == "Save" => {
                                    window_clone.state::<AppState>().close_prompt_open.store(false, Ordering::Release);
                                    let _ = window_clone.emit("app-save-and-close", ());
                                }
                                MessageDialogResult::No => quit_without_saving(&window_clone),
                                MessageDialogResult::Custom(label) if label == "Don't Save" => {
                                    quit_without_saving(&window_clone)
                                }
                                _ => {
                                    window_clone.state::<AppState>().close_prompt_open.store(false, Ordering::Release);
                                }
                            });
                    } else {
                        commands::persist_window_geometry(window.app_handle(), app_state.inner());
                        app_state.stop_stylus_stream();
                        app_state.close_wal_and_wait(std::time::Duration::from_millis(500));
                        app_state.cleanup_all_owned_temps();
                        commands::mark_clean_exit();
                        window.app_handle().exit(0);
                    }
                }
                _ => {}
            }
        });

    #[cfg(feature = "qa-bridge")]
    let builder = builder.invoke_handler(app_invoke_handler![qa_bridge::qa_bridge_reply]);
    #[cfg(not(feature = "qa-bridge"))]
    let builder = builder.invoke_handler(app_invoke_handler![]);

    builder
        .build(tauri::generate_context!())
        .expect("failed to start Inkwell")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                use std::io::Write;
                use tauri::Manager;
                let state = app_handle.state::<AppState>();
                state.stop_stylus_stream();
                state.close_wal_and_wait(std::time::Duration::from_millis(500));
                state.cleanup_all_owned_temps();
                commands::mark_clean_exit();
                let _ = std::io::stdout().flush();
                let _ = std::io::stderr().flush();
                // Prebuilt Linux `libpdfium.so` (bundled libc++) registers
                // `std::__Cr::DoIOSInit::~DoIOSInit()` via `__cxa_atexit`,
                // which dereferences a NULL vtable pointer during glibc
                // `exit()` teardown (SIGSEGV on every clean close). All app
                // state (geometry, WAL, temp files, stdio) is already flushed
                // above, so terminate cleanly via POSIX `_exit(0)`.
                #[cfg(target_os = "linux")]
                {
                    extern "C" {
                        fn _exit(status: std::os::raw::c_int) -> !;
                    }
                    unsafe { _exit(0) }
                }
            }
        });
}


/// "Don't Save": keep the unsaved work recoverable instead of deleting it.
/// The journal is set aside (closed and renamed) and the next open of the
/// file offers to restore it.
fn quit_without_saving(window: &tauri::Window) {
    use tauri::Manager;
    let state = window.state::<AppState>();
    commands::persist_window_geometry(window.app_handle(), state.inner());
    state.stop_stylus_stream();
    state.shelve_all_wals_and_wait(std::time::Duration::from_secs(2));
    state.cleanup_all_owned_temps();
    commands::mark_clean_exit();
    window.app_handle().exit(0);
}
