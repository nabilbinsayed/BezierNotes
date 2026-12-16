#!/usr/bin/env python3
"""Write latest.json for tauri-plugin-updater from a release's signed bundles
(Plan 098). Each updater bundle has a `.sig` next to it (built with
TAURI_SIGNING_PRIVATE_KEY and createUpdaterArtifacts).

  make_latest_json.py <assets dir> <version> <download base URL>
"""
import datetime, json, pathlib, re, sys

def extract_changelog_notes(version: str) -> str:
    repo_root = pathlib.Path(__file__).resolve().parent.parent
    changelog = repo_root / "CHANGELOG.md"
    if not changelog.is_file():
        return f"BezierNotes {version}: see CHANGELOG.md"
    text = changelog.read_text(encoding="utf-8", errors="replace")
    pattern = re.compile(
        rf"^##\s+\[?v?{re.escape(version)}\]?[^\n]*\n(.*?)(?=^##\s|\Z)",
        re.MULTILINE | re.DOTALL,
    )
    m = pattern.search(text)
    if m:
        body = m.group(1).strip()
        if body:
            return body[:4000]
    return f"BezierNotes {version}: see CHANGELOG.md"

assets, version, base = pathlib.Path(sys.argv[1]), sys.argv[2].lstrip("v"), sys.argv[3].rstrip("/")
PLATFORMS = {".exe": "windows-x86_64", ".AppImage": "linux-x86_64"}
platforms = {}
for sig in sorted(assets.glob("*.sig")):
    bundle = sig.with_suffix("")
    plat = next((p for ext, p in PLATFORMS.items() if bundle.name.endswith(ext)), None)
    if plat and bundle.exists():
        platforms[plat] = {"signature": sig.read_text().strip(), "url": f"{base}/{bundle.name}"}
if not platforms:
    sys.exit("no signed updater bundles (*.sig) found")
manifest = {
    "version": version,
    "notes": extract_changelog_notes(version),
    "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "platforms": platforms,
}
(assets / "latest.json").write_text(json.dumps(manifest, indent=2) + "\n")
print("latest.json for", ", ".join(platforms))
