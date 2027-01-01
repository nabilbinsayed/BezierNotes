#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <linux-x64|win-x64> <dest-dir>" >&2
  exit 2
fi

PLATFORM="$1"
DEST_DIR="$2"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOCK_FILE="${REPO_ROOT}/tools/qpdf.lock"

if [[ ! -f "$LOCK_FILE" ]]; then
  echo "Missing qpdf lockfile: $LOCK_FILE" >&2
  exit 1
fi

TAG=""
VERSION=""
EXPECTED_SHA=""
case "$PLATFORM" in
  linux-x64) LOCK_KEY="SHA256_linux_x64" ;;
  win-x64)   LOCK_KEY="SHA256_win_x64" ;;
  *)
    echo "Unsupported platform: $PLATFORM (expected linux-x64 or win-x64)" >&2
    exit 2
    ;;
esac

while IFS='=' read -r key val || [[ -n "$key" ]]; do
  key="${key%%$'\r'}"
  val="${val%%$'\r'}"
  case "$key" in
    TAG) TAG="$val" ;;
    VERSION) VERSION="$val" ;;
    "$LOCK_KEY") EXPECTED_SHA="$val" ;;
  esac
done < "$LOCK_FILE"

if [[ -z "$TAG" || -z "$VERSION" || -z "$EXPECTED_SHA" ]]; then
  echo "Missing TAG, VERSION, or $LOCK_KEY in $LOCK_FILE" >&2
  exit 1
fi

case "$PLATFORM" in
  linux-x64) ARCHIVE_NAME="qpdf-${VERSION}-bin-linux-x86_64.zip" ;;
  win-x64)   ARCHIVE_NAME="qpdf-${VERSION}-mingw64.zip" ;;
esac

URL="https://github.com/qpdf/qpdf/releases/download/${TAG}/${ARCHIVE_NAME}"
TMP_DIR="$(mktemp -d -t qpdf-XXXXXX)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

TMP_ARCHIVE="${TMP_DIR}/${ARCHIVE_NAME}"
echo "Fetching qpdf ${TAG} (${PLATFORM})..."
curl -fsSL -o "$TMP_ARCHIVE" "$URL"

echo "Verifying SHA-256 checksum..."
ACTUAL_SHA="$(sha256sum -b "$TMP_ARCHIVE" | awk '{print $1}')"
ACTUAL_SHA="${ACTUAL_SHA#\\}"
ACTUAL_SHA="${ACTUAL_SHA%%$'\r'}"
if [[ "${ACTUAL_SHA,,}" != "${EXPECTED_SHA,,}" ]]; then
  echo "ERROR: qpdf checksum mismatch for ${PLATFORM} (${TAG})" >&2
  echo "  expected: ${EXPECTED_SHA}" >&2
  echo "  actual:   ${ACTUAL_SHA}" >&2
  exit 1
fi
echo "SHA-256 verified (${ACTUAL_SHA})."

mkdir -p "$DEST_DIR/bin" "$DEST_DIR/licenses"
python3 - "$TMP_ARCHIVE" "$TMP_DIR/extract" <<'PY'
import os, stat, sys, zipfile
dest = os.path.abspath(sys.argv[2])
with zipfile.ZipFile(sys.argv[1]) as zf:
    for info in zf.infolist():
        target = os.path.abspath(os.path.join(dest, info.filename))
        if not (target == dest or target.startswith(dest + os.sep)):
            raise SystemExit(f"Unsafe zip path: {info.filename}")
        mode = info.external_attr >> 16
        if stat.S_ISLNK(mode):
            os.makedirs(os.path.dirname(target), exist_ok=True)
            link_target = zf.read(info).decode("utf-8")
            if os.path.lexists(target):
                os.unlink(target)
            os.symlink(link_target, target)
        elif info.is_dir():
            os.makedirs(target, exist_ok=True)
        else:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with zf.open(info) as src, open(target, "wb") as out:
                out.write(src.read())
            if mode:
                os.chmod(target, mode & 0o777)
PY

if [[ "$PLATFORM" == "linux-x64" ]]; then
  mkdir -p "$DEST_DIR/lib"
  cp -a "$TMP_DIR/extract/bin/qpdf" "$DEST_DIR/bin/qpdf"
  chmod +x "$DEST_DIR/bin/qpdf"
  cp -a "$TMP_DIR/extract/lib/." "$DEST_DIR/lib/"
  echo "Extracted qpdf runtime into ${DEST_DIR}/bin/qpdf and ${DEST_DIR}/lib/"
else
  SRC_BIN="$TMP_DIR/extract/qpdf-${VERSION}-mingw64/bin"
  for f in qpdf.exe qpdf30.dll libstdc++-6.dll libgcc_s_seh-1.dll libwinpthread-1.dll; do
    cp -f "$SRC_BIN/$f" "$DEST_DIR/bin/$f"
  done
  echo "Extracted qpdf runtime into ${DEST_DIR}/bin/"
fi

# Fetch matching Apache-2.0 license notice for bundled redistribution.
if curl -fsSL -o "$DEST_DIR/licenses/qpdf-LICENSE.txt" "https://raw.githubusercontent.com/qpdf/qpdf/${TAG}/LICENSE.txt"; then
  echo "Saved qpdf Apache-2.0 license to ${DEST_DIR}/licenses/qpdf-LICENSE.txt"
else
  echo "WARNING: could not fetch qpdf LICENSE.txt for ${TAG}" >&2
fi
