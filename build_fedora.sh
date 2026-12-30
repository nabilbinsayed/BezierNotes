#!/usr/bin/env bash
# ==============================================================================
# build_fedora.sh — Automated Build Script for Fedora KDE Plasma (Linux)
# ==============================================================================
set -euo pipefail

echo "==> [1/4] Installing Fedora Development Dependencies..."
sudo dnf install -y \
  webkit2gtk4.1-devel \
  gtk3-devel \
  libayatana-appindicator-gtk3-devel \
  librsvg2-devel \
  openssl-devel \
  libevdev-devel \
  libxdo-devel \
  file-devel \
  gcc gcc-c++ make curl wget tar

# Zero-config stylus pressure note:
# BezierNotes reads stylus pressure, tilt, eraser, and barrel buttons directly
# from GTK3 (Wayland zwp_tablet_v2 on KDE Plasma / KWin, and X11 XInput2),
# requiring zero 'input' group membership or custom udev rules.
echo "==> Hardware Stylus: zero-config Wayland/X11 GTK3 pressure & tilt enabled out of the box."

echo "==> [2/4] Fetching pinned Linux PDFium shared library..."
PDFIUM_DIR="target/release"
mkdir -p "$PDFIUM_DIR"
if [ ! -f "bin/libpdfium.so" ]; then
  ./scripts/fetch_pdfium.sh linux-x64 .
fi
cp -u "bin/libpdfium.so" "$PDFIUM_DIR/libpdfium.so" 2>/dev/null || cp "bin/libpdfium.so" "$PDFIUM_DIR/libpdfium.so"
sudo cp "bin/libpdfium.so" /usr/lib64/libpdfium.so || true

echo "==> [3/4] Building BezierNotes Core Engine..."
cargo test --workspace -- --test-threads=1

echo "==> [4/4] Bundling Fedora Native Packages (.rpm & .AppImage)..."
cd inkwell-app
npm ci
npx @tauri-apps/cli build --bundles rpm,appimage

echo "=============================================================================="
echo "Build Complete! Built Linux packages are located in:"
echo "  - RPM Package:      target/release/bundle/rpm/"
echo "  - AppImage Bundle:  target/release/bundle/appimage/"
echo "  - Direct Binary:    target/release/beziernotes"
echo "=============================================================================="
