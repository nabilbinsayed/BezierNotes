# Releasing BezierNotes

How a version gets from `main` to users (Plan 098).

## Version

One version for everything, in `VERSION` (SemVer). Never edit a manifest by hand:

```bash
scripts/bump_version.sh 0.4.0
```

That rewrites the workspace `Cargo.toml`s, `inkwell-app/src-tauri/Cargo.toml`, `tauri.conf.json` and `package.json`. CI runs `scripts/bump_version.sh --check`.

- `0.3.0` is the first release with sidecar schema 2 (Plan 091).
- `1.0.0` is this plan wave (087–098) complete and released.

Then regenerate the changelog from the conventional commits since the last `v*` tag, and review it:

```bash
python3 scripts/changelog.py
```

## App identifier: kept as `dev.inkwell.app` (decided)

The identifier names the config and WebView storage directory: settings, custom colours, saved signatures and shortcuts. Changing it would silently reset all of them for every user. It stays `dev.inkwell.app` permanently, as a legacy internal ID that users never see. Everything user-facing is BezierNotes:
- the product name and the `beziernotes` binary (`mainBinaryName`);
- the `Launch BezierNotes` launchers. The old `Launch Inkwell` names are kept as wrappers for 0.3.x and removed in 0.4.0.

If this is ever revisited, the change must ship with a first-launch copy of the old directory. Without it the change is refused (the Plan 098 STOP condition).

## One-time setup (needs the maintainer's accounts)

The release workflow switches each of these on as soon as its secrets exist. Until then it builds anyway and warns.

### Auto-update signing key

```bash
cd inkwell-app && npx @tauri-apps/cli signer generate -w ~/.tauri/beziernotes.key
```

Add repository secrets:
- `TAURI_SIGNING_PRIVATE_KEY`: the private key file's contents;
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: its password;
- `TAURI_UPDATER_PUBKEY`: the `.pub` file's contents.

Keep the private key out of the repository and back it up. Losing it means no installed copy can ever be updated again.

With those set, `scripts/release_overrides.py` turns on `createUpdaterArtifacts` and configures the updater (public key, plus `releases/latest/download/latest.json` as the endpoint). `scripts/make_latest_json.py` then writes `latest.json` from the signed bundles.

The app checks once a day and offers "Restart to install" in a toast. It never restarts by itself, and saves unsaved work first. Without a public key the updater isn't started at all, and Help → Check for Updates says so.

### Windows code signing (direct `.exe`)

Unsigned installers trigger SmartScreen's "unrecognized app" warning. The workflow signs with **Azure Trusted Signing** through `trusted-signing-cli` (`bundle.windows.signCommand`). Add these secrets:
- `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID`;
- `TRUSTED_SIGNING_ACCOUNT`, `TRUSTED_SIGNING_PROFILE`, `TRUSTED_SIGNING_ENDPOINT`.

If the cost is a blocker, **Microsoft Store MSIX** (below) signs the package for free, or SignPath's free programme for open-source projects can replace the sign command.

### Microsoft Store (MSIX)

MSIX builds use `--features store` so the in-app updater stays off (the Microsoft Store handles updates and signs the package for free). The privacy policy lives at `https://beziernotes.site/privacy/` (`website/privacy/index.html`).

One-time setup:
1. Create a free developer account at the Microsoft Store Developer Portal and reserve the name **BezierNotes**.
2. Copy the assigned **Package/Identity/Name**, **Package/Identity/Publisher**, and **Package/Properties/PublisherDisplayName** from Partner Center into GitHub repository variables:
   - `MS_STORE_IDENTITY_NAME`
   - `MS_STORE_PUBLISHER`
   - `MS_STORE_PUBLISHER_DISPLAY_NAME`
3. Once `MS_STORE_PUBLISHER` is set, every release tag automatically runs the `build-windows-msix` job (`packaging/msix/AppxManifest.xml.in` + `scripts/build_msix.ps1`) and uploads `BezierNotes_<version>_x64.msix` as a workflow artifact ready for Partner Center upload.

### AUR (`beziernotes-bin`)

Each release attaches both `PKGBUILD` and `.SRCINFO` for `beziernotes-bin`, generated from `packaging/aur/PKGBUILD.in` and `scripts/make_aur_srcinfo.py` with the AppImage's SHA-256 checksum.

One-time setup (Arch User Repository):
1. Create an account on [aur.archlinux.org](https://aur.archlinux.org) and upload your SSH public key.
2. Clone the empty AUR package repo once:
   ```bash
   git clone ssh://aur@aur.archlinux.org/beziernotes-bin.git
   ```
3. For each release, download `PKGBUILD` and `.SRCINFO` from the GitHub Release into that clone, review them, and push:
   ```bash
   git add PKGBUILD .SRCINFO
   git commit -m "beziernotes-bin X.Y.Z-1"
   git push
   ```
   *(Later, you can automate this push in `release.yml` by adding an AUR deploy SSH key as a repository secret.)*

## Updating PDFium & qpdf

The bundled PDFium and qpdf builds are pinned by release tag and SHA-256 checksums in `tools/pdfium.lock` (`scripts/fetch_pdfium.sh`) and `tools/qpdf.lock` (`scripts/fetch_qpdf.sh`).

When bumping PDFium:

1. Update `TAG`, `SHA256_linux_x64`, and `SHA256_win_x64` in `tools/pdfium.lock` together.
2. Fetch the updated binary and run `cd inkwell && BEZIER_CONFORMANCE_STRICT=1 cargo test -p inkwell-pdf --test conformance --test render_diff --locked -- --test-threads=1`.
3. Inspect any changes in rendered output against existing baselines before committing.

When bumping qpdf:

1. Update `TAG`, `VERSION`, `SHA256_linux_x64`, and `SHA256_win_x64` in `tools/qpdf.lock` from `https://github.com/qpdf/qpdf/releases`.
2. Smoke-test `scripts/fetch_qpdf.sh linux-x64 /tmp/qpdf-test && /tmp/qpdf-test/bin/qpdf --version`.

## Release checklist

1. Every row of `AGENTS.md` → Verification Commands passes, including:
   - strict PDF conformance;
   - `scripts/torture_save.sh 200` → 0 failures;
   - `inkwell-app/test_latency.py`.
2. `qpdf --check` passes on every file in `inkwell/fixtures/` after a save.
3. Manual pass on Windows with a Huion tablet (pressure, latency HUD, save, reopen).
4. Open a saved file in Acrobat Reader and in Chrome's viewer: ink, notes, shapes and filled forms all visible.
5. Run `scripts/bump_version.sh X.Y.Z` and `python3 scripts/changelog.py`, then commit.
6. Tag `vX.Y.Z` and push the tag. `release.yml` builds and publishes:
   - the installers and portable archives;
   - `PKGBUILD`;
   - `latest.json`, if the updater is set up.
7. Update the README download table if the file names changed.

## Logs and bug reports

Panics and uncaught frontend errors go to a local, rotating log (5 × 1 MB). Nothing is sent anywhere. The log lives in:
- `$XDG_STATE_HOME/beziernotes/logs` on Linux;
- `%LOCALAPPDATA%\BezierNotes\logs` on Windows;
- `~/Library/Logs/BezierNotes` on macOS.

Help → Open Logs Folder opens it. Help → Copy Diagnostic Info copies the version, OS, PDFium status and log location for pasting into an issue.
