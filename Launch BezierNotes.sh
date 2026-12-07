#!/usr/bin/env bash
# Launch BezierNotes on Linux
set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export GDK_BACKEND="${GDK_BACKEND:-wayland,x11}"
export WEBKIT_DISABLE_COMPOSITING_MODE="${WEBKIT_DISABLE_COMPOSITING_MODE:-0}"

if [ -f "$DIR/libpdfium.so" ]; then
    export PDFIUM_DLL_DIR="$DIR"
elif [ -f "$DIR/bin/libpdfium.so" ]; then
    export PDFIUM_DLL_DIR="$DIR/bin"
fi

export LD_LIBRARY_PATH="$DIR:$DIR/bin:$DIR/target/release:$DIR/target/debug:$DIR/inkwell-app/src-tauri/target/release:$DIR/inkwell-app/src-tauri/target/debug:${LD_LIBRARY_PATH:-}"

is_gui_bin() {
    local bin="$1"
    [ -f "$bin" ] || return 1
    # inkwell-core builds a CLI merge binary also named `beziernotes` into target/{debug,release}/.
    if command -v ldd >/dev/null 2>&1; then
        ldd "$bin" 2>/dev/null | grep -qE 'libwebkit2gtk|libgtk-3'
        return $?
    fi
    return 0
}

RELEASE_BIN=""
DEBUG_BIN=""

if is_gui_bin "$DIR/target/release/beziernotes"; then
    RELEASE_BIN="$DIR/target/release/beziernotes"
elif [ -f "$DIR/target/release/inkwell-app" ]; then
    RELEASE_BIN="$DIR/target/release/inkwell-app"
elif is_gui_bin "$DIR/inkwell-app/src-tauri/target/release/beziernotes"; then
    RELEASE_BIN="$DIR/inkwell-app/src-tauri/target/release/beziernotes"
elif [ -f "$DIR/inkwell-app/src-tauri/target/release/inkwell-app" ]; then
    RELEASE_BIN="$DIR/inkwell-app/src-tauri/target/release/inkwell-app"
fi

if is_gui_bin "$DIR/target/debug/beziernotes"; then
    DEBUG_BIN="$DIR/target/debug/beziernotes"
elif [ -f "$DIR/target/debug/inkwell-app" ]; then
    DEBUG_BIN="$DIR/target/debug/inkwell-app"
elif is_gui_bin "$DIR/inkwell-app/src-tauri/target/debug/beziernotes"; then
    DEBUG_BIN="$DIR/inkwell-app/src-tauri/target/debug/beziernotes"
elif [ -f "$DIR/inkwell-app/src-tauri/target/debug/inkwell-app" ]; then
    DEBUG_BIN="$DIR/inkwell-app/src-tauri/target/debug/inkwell-app"
fi

if is_gui_bin "$DIR/beziernotes"; then
    exec "$DIR/beziernotes" "$@"
elif [ -f "$DIR/inkwell-app" ]; then
    exec "$DIR/inkwell-app" "$@"
elif [ -f "$DIR/Inkwell" ]; then
    exec "$DIR/Inkwell" "$@"
elif [ -n "$RELEASE_BIN" ] && [ -n "$DEBUG_BIN" ]; then
    if [ "$RELEASE_BIN" -nt "$DEBUG_BIN" ]; then
        exec "$RELEASE_BIN" "$@"
    else
        exec "$DEBUG_BIN" "$@"
    fi
elif [ -n "$RELEASE_BIN" ]; then
    exec "$RELEASE_BIN" "$@"
elif [ -n "$DEBUG_BIN" ]; then
    exec "$DEBUG_BIN" "$@"
else
    echo "BezierNotes binary not found. Build it with: cargo build --release -p inkwell-app"
    exit 1
fi
