#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <linux-x64|win-x64> <dest-dir>" >&2
  exit 2
fi

PLATFORM="$1"
DEST_DIR="$2"

case "$PLATFORM" in
  linux-x64) LOCK_KEY="SHA256_linux_x64"; EXTRACT_PATH="lib/libpdfium.so" ;;
  win-x64)   LOCK_KEY="SHA256_win_x64";   EXTRACT_PATH="bin/pdfium.dll" ;;
  *)
    echo "Unsupported platform: $PLATFORM (expected linux-x64 or win-x64)" >&2
    exit 2
    ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOCK_FILE="${REPO_ROOT}/tools/pdfium.lock"

if [[ ! -f "$LOCK_FILE" ]]; then
  echo "Missing PDFium lockfile: $LOCK_FILE" >&2
  exit 1
fi

TAG=""
EXPECTED_SHA=""
while IFS='=' read -r key val || [[ -n "$key" ]]; do
  key="${key%%$'\r'}"
  val="${val%%$'\r'}"
  case "$key" in
    TAG) TAG="$val" ;;
    "$LOCK_KEY") EXPECTED_SHA="$val" ;;
  esac
done < "$LOCK_FILE"

if [[ -z "$TAG" || -z "$EXPECTED_SHA" ]]; then
  echo "Missing TAG or $LOCK_KEY in $LOCK_FILE" >&2
  exit 1
fi

TAG_ENC="${TAG//\//%2F}"
URL="https://github.com/bblanchon/pdfium-binaries/releases/download/${TAG_ENC}/pdfium-${PLATFORM}.tgz"

TMP_ARCHIVE="$(mktemp -t pdfium-XXXXXX.tgz)"
cleanup() {
  rm -f "$TMP_ARCHIVE"
}
trap cleanup EXIT

echo "Fetching PDFium ${TAG} (${PLATFORM})..."
curl -fsSL -o "$TMP_ARCHIVE" "$URL"

echo "Verifying SHA-256 checksum..."
ACTUAL_SHA="$(sha256sum -b "$TMP_ARCHIVE" | awk '{print $1}')"
ACTUAL_SHA="${ACTUAL_SHA#\\}"
ACTUAL_SHA="${ACTUAL_SHA%%$'\r'}"
if [[ "${ACTUAL_SHA,,}" != "${EXPECTED_SHA,,}" ]]; then
  echo "ERROR: PDFium checksum mismatch for ${PLATFORM} (${TAG})" >&2
  echo "  expected: ${EXPECTED_SHA}" >&2
  echo "  actual:   ${ACTUAL_SHA}" >&2
  echo "  size:     $(wc -c < "$TMP_ARCHIVE") bytes" >&2
  exit 1
fi
echo "SHA-256 verified (${ACTUAL_SHA})."

mkdir -p "$DEST_DIR"
# Extract the runtime library and third-party license texts, never PDFium's
# root VERSION/LICENSE files (which would overwrite the repository's own).
tar -xzf "$TMP_ARCHIVE" -C "$DEST_DIR" "$EXTRACT_PATH" licenses
