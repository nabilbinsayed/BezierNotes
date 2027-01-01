#!/usr/bin/env python3
"""Print a tauri.conf.json override (JSON) for a release build (Plan 098),
switching on only what this build has secrets for:

  * updater: TAURI_UPDATER_PUBKEY (+ TAURI_SIGNING_PRIVATE_KEY for the build)
    -> createUpdaterArtifacts and plugins.updater {pubkey, endpoint}
  * Windows signing: AZURE_CLIENT_ID etc. -> bundle.windows.signCommand
    (Azure Trusted Signing via trusted-signing-cli)

Usage: release_overrides.py windows|linux
"""
import json, os, sys
from pathlib import Path

def _quote_win_arg(value: str) -> str:
    """Wrap an argument in double quotes for Windows signCommand parsing."""
    return '"' + value.replace('"', '\\"') + '"'


target = sys.argv[1] if len(sys.argv) > 1 else "linux"
repo_root = Path(__file__).resolve().parent.parent
cfg = {}
pubkey = os.environ.get("TAURI_UPDATER_PUBKEY", "").strip()
if pubkey and os.environ.get("TAURI_SIGNING_PRIVATE_KEY", "").strip():
    repo = os.environ.get("GITHUB_REPOSITORY", "nabilbinsayed/BezierNotes")
    cfg["bundle"] = {"createUpdaterArtifacts": True}
    cfg["plugins"] = {"updater": {
        "pubkey": pubkey,
        "endpoints": [f"https://github.com/{repo}/releases/latest/download/latest.json"],
        "windows": {"installMode": "passive"},
    }}

# Bundle qpdf sidecar runtime into release installers when pre-fetched by scripts/fetch_qpdf.sh
if target == "windows":
    win_qpdf_files = (
        "qpdf.exe",
        "qpdf30.dll",
        "libstdc++-6.dll",
        "libgcc_s_seh-1.dll",
        "libwinpthread-1.dll",
    )
    if all((repo_root / "bin" / f).is_file() for f in win_qpdf_files):
        resources = {f"../../bin/{f}": f"bin/{f}" for f in win_qpdf_files}
        if (repo_root / "licenses" / "qpdf-LICENSE.txt").is_file():
            resources["../../licenses/qpdf-LICENSE.txt"] = "licenses/qpdf-LICENSE.txt"
        cfg.setdefault("bundle", {})["resources"] = resources
elif target == "linux":
    qpdf_bundle = repo_root / "qpdf-bundle"
    if (qpdf_bundle / "bin" / "qpdf").is_file() and (qpdf_bundle / "lib").is_dir():
        resources = {
            "../../qpdf-bundle/bin/qpdf": "bin/qpdf",
            "../../qpdf-bundle/lib/": "lib/",
        }
        if (qpdf_bundle / "licenses" / "qpdf-LICENSE.txt").is_file():
            resources["../../qpdf-bundle/licenses/qpdf-LICENSE.txt"] = "licenses/qpdf-LICENSE.txt"
        cfg.setdefault("bundle", {})["resources"] = resources

if target == "windows" and os.environ.get("AZURE_CLIENT_ID", "").strip():
    required = (
        "TRUSTED_SIGNING_ENDPOINT",
        "TRUSTED_SIGNING_ACCOUNT",
        "TRUSTED_SIGNING_PROFILE",
    )
    missing = [name for name in required if not os.environ.get(name, "").strip()]
    if missing:
        raise SystemExit(
            "AZURE_CLIENT_ID is set, but required Azure Trusted Signing "
            f"environment variable(s) are missing or empty: {', '.join(missing)}"
        )
    endpoint = _quote_win_arg(os.environ["TRUSTED_SIGNING_ENDPOINT"].strip())
    account = _quote_win_arg(os.environ["TRUSTED_SIGNING_ACCOUNT"].strip())
    profile = _quote_win_arg(os.environ["TRUSTED_SIGNING_PROFILE"].strip())
    cmd = f'trusted-signing-cli -e {endpoint} -a {account} -c {profile} -d "BezierNotes" "%1"'
    cfg.setdefault("bundle", {})["windows"] = {"signCommand": cmd}
print(json.dumps(cfg))
