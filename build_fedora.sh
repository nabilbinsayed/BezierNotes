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

# Optional: direct evdev stylus streaming permissions (never silently elevate)
if ! groups "$USER" | grep -qw "input"; then
  echo ""
  echo "==> Hardware Stylus Note (evdev direct streaming):"
  echo "    BezierNotes works out of the box via WebKit PointerEvents without extra"
  echo "    permissions. For optional 233 Hz direct evdev stylus streaming:"
  echo ""
  echo "    RECOMMENDED (least privilege): add a tablet-specific udev rule using"
  echo "    TAG+=\"uaccess\" instead of joining the 'input' group (joining 'input'"
  echo "    grants every process running as '$USER' read access to ALL keyboards"
  echo "    and input devices — a system-wide keylogging risk)."
  echo ""
  echo "    Example /etc/udev/rules.d/70-beziernotes-tablet.rules (use IDs from lsusb):"
  echo "      SUBSYSTEM==\"input\", ATTRS{idVendor}==\"VVVV\", ATTRS{idProduct}==\"PPPP\", TAG+=\"uaccess\""
  echo "    Then reload with: sudo udevadm control --reload-rules && sudo udevadm trigger"
  echo ""
  if [ -t 0 ]; then
    read -r -p "    Add '$USER' to the 'input' group anyway? (NOT recommended) [y/N]: " REPLY
    if [[ "$REPLY" =~ ^[Yy]$ ]]; then
      echo "==> Adding $USER to 'input' group (explicitly requested)..."
      sudo usermod -aG input "$USER"
      echo "    (Note: Log out and log back in to activate group membership.)"
    else
      echo "    Skipped 'input' group modification."
    fi
  else
    echo "    Non-interactive session detected; skipping 'input' group prompt."
  fi
fi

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
