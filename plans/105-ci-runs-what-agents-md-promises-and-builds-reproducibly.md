# Plan 105: CI runs every gate AGENTS.md lists, and builds are reproducible

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 0a8d6d0..HEAD -- .github/workflows .gitignore tools/lint_boundaries.js scripts inkwell-app/src-tauri/Cargo.toml inkwell-app/package.json`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: LOW (CI/config only; no product code)
- **Depends on**: none. Best landed **before** plans 099–104 so their new
  app-crate tests are actually run by CI.
- **Category**: tests / dx / dependencies
- **Planned at**: commit `0a8d6d0`, 2026-11-16

## Why this matters

The repository's `AGENTS.md` lists verification gates that CI does not run,
so they can rot without anyone noticing:

- The **app crate's 28 Rust tests and its clippy gate never run in CI.** The
  Windows job runs `cargo test --workspace` from `inkwell/`, which is a
  separate two-crate workspace that does not contain the app; the Linux job
  names only `-p inkwell-core -p inkwell-pdf`. Those 28 tests cover saving,
  journal trimming, merging and export — the code that holds users' notes.
- **`node tools/lint_boundaries.js` is not in CI**, and it cannot see dynamic
  `import()`: it reports "zero violations" while `core/` contains nine dynamic
  imports of `tools/`, `ui/` and `render/`.
- **`Cargo.lock` is gitignored** for a shipped, signed desktop application.
  Every CI and release build resolves dependencies afresh, so a tag does not
  identify a build, and `cargo audit` has nothing to audit.
- **PDFium is downloaded from `releases/latest`** six times across two
  workflows, with no version pin and no checksum, and goes into the signed
  installer. An upstream release can change rendering between two builds of
  the same commit (and silently invalidate the render-diff baselines).

None of this changes product behaviour; it makes the existing safety net real.

## Current state

- **Two cargo workspaces.**
  - Root `Cargo.toml` — members `inkwell/crates/inkwell-core`,
    `inkwell/crates/inkwell-pdf`, `inkwell-app/src-tauri`. Release builds and
    `cargo test -p inkwell-app` run here.
  - `inkwell/Cargo.toml` — members `crates/inkwell-core`, `crates/inkwell-pdf`
    only, with its own `[profile.release]` (`lto = true`). `cd inkwell && cargo …`
    uses this one.
  Both resolve their own lockfile (`Cargo.lock` at the root and
  `inkwell/Cargo.lock`). `.gitignore:5` is the single line `Cargo.lock`, which
  ignores both. `inkwell-app/package-lock.json` **is** committed.
- Running cargo at the root prints, on every invocation:
  `warning: profiles for the non root package will be ignored, specify profiles at the workspace root: package: …/inkwell-app/src-tauri/Cargo.toml`.
  The cause is the `[profile.dev]` block in
  `inkwell-app/src-tauri/Cargo.toml` (`opt-level = 1`, `debug = 0`,
  `strip = true`); it has no effect. The root `Cargo.toml` already has
  `[profile.dev.package."*"] opt-level = 1, debug = 0`.
- `.github/workflows/build.yml`:
  - job `verify` (windows-latest): steps "Cargo Tests" and "Cargo Clippy" both
    have `working-directory: inkwell`
    (`cargo test --workspace -- --test-threads=1`,
    `cargo clippy --all-targets -- -D warnings`). It also runs
    `inkwell-app/test_app_smoke.py`, `test_image_copypaste.py` and
    `inkwell-m0/test_smoke.py`.
  - job `build-linux` (ubuntu-22.04): step "Linux Cargo Tests & Clippy" runs
    `cargo test -p inkwell-core -p inkwell-pdf -- --test-threads=1` and
    `cargo clippy -p inkwell-core -p inkwell-pdf --all-targets -- -D warnings`
    from the repo root. The job installs the WebKitGTK build dependencies in
    its first step, so the app crate can be compiled there.
  - Neither job runs `node tools/lint_boundaries.js`.
  - PDFium is fetched in three steps from
    `https://github.com/bblanchon/pdfium-binaries/releases/latest/download/pdfium-win-x64.tgz`
    / `pdfium-linux-x64.tgz`. The Windows steps use PowerShell (`curl.exe`,
    `tar.exe`), the Linux step uses `wget` and copies `lib/libpdfium.so` to
    `bin/`, `inkwell-app/src-tauri/target/release/` and `/usr/local/lib/`.
  - Frontend dependencies are installed with `npm install`.
- `.github/workflows/release.yml` fetches PDFium the same way at lines 46, 139
  and 208, and runs `npm install` at lines 68, 155 and 219.
- `tools/lint_boundaries.js` (71 lines) only inspects lines that start with
  `import ` or `export … from`:

  ```js
  if (trimmed.startsWith('import ') || trimmed.startsWith('export ') && trimmed.includes('from ')) {
    for (const pat of prohibitedPatterns) { if (trimmed.includes(pat)) { violations.push({ … }); } }
  }
  ```

  and scans `inkwell-app/src/js/core` for the patterns `/ui/`, `/tools/`,
  `/render/`, `/workspace/`, `main.js`, `app.js`.
- The dynamic imports it misses
  (`grep -n "import(" inkwell-app/src/js/core/*.js`):
  - `core/clipboard.js:337, 339, 428, 430, 434, 522, 524, 528`
  - `core/document.js:182`
  e.g. `import('../render/compositor.js').then(c => c.scheduleRedrawAll()).catch(() => {});`
- The repo already uses a **ratchet** for known defects: `KNOWN_FAILURES` in
  the PDF conformance tests ("delete an entry when its fix lands"). Use the
  same idea for the nine imports.
- `AGENTS.md` "Verification Commands" table is the list CI must match.

## Commands you will need

| Purpose | Command (from repo root unless noted) | Expected on success |
|---|---|---|
| Root workspace check | `cargo metadata --no-deps --format-version 1 --locked > /dev/null` | exit 0 once the lockfile is committed |
| Core tests (locked) | `cd inkwell && cargo test --workspace --locked -- --test-threads=1` | exit 0 |
| App tests (locked) | `cargo test -p inkwell-app --locked` | exit 0 |
| App clippy | `cargo clippy -p inkwell-app --all-targets --locked -- -D warnings` | zero warnings |
| Boundary lint | `node tools/lint_boundaries.js` | exit 0 |
| Workflow syntax | `python3 -c "import yaml,sys; [yaml.safe_load(open(f)) for f in sys.argv[1:]]" .github/workflows/build.yml .github/workflows/release.yml` | exit 0 (needs PyYAML; if missing, use any YAML linter available and say which) |
| Shell syntax | `bash -n scripts/fetch_pdfium.sh` | exit 0 |

Network access is required for Steps 1 and 3 (crates.io, github.com).

## Scope

**In scope**:

- `.gitignore`
- `Cargo.lock`, `inkwell/Cargo.lock` (new, committed)
- `.github/workflows/build.yml`
- `.github/workflows/release.yml`
- `scripts/fetch_pdfium.sh` (new)
- `tools/pdfium.lock` (new)
- `tools/lint_boundaries.js`
- `inkwell-app/src-tauri/Cargo.toml` (delete the ignored `[profile.dev]` block only)
- `AGENTS.md`, `docs/release.md` (document the new files and commands)

**Out of scope**:

- Removing the nine dynamic imports from `core/`. They are allow-listed here
  so the gate can be switched on today; removing them is a small refactor of
  its own (plan 106, item B3).
- Merging the two cargo workspaces into one. It would change what
  `cd inkwell && cargo test --workspace` means in `AGENTS.md` and every plan.
- Pinning GitHub Actions by commit SHA, signing configuration, and the updater
  manifest. Recorded in plan 106, item B6.
- Any Rust or JavaScript product code.

## Git workflow

- Branch: `advisor/105-ci-truthing`
- Commit per step, e.g. `ci: run the app crate's tests and clippy on both platforms (Plan 105)`.
- Do NOT push or open a PR unless the operator instructed it. CI itself can
  only be observed after a push; say in your report that the workflow changes
  are verified locally only.

## Steps

### Step 1: Commit the lockfiles

1. Delete the line `Cargo.lock` from `.gitignore` (leave the surrounding
   lines).
2. Generate both lockfiles if they do not exist:
   `cargo generate-lockfile` at the repo root, then
   `cd inkwell && cargo generate-lockfile`.
3. `git add Cargo.lock inkwell/Cargo.lock`.

**Verify**: `git ls-files | grep -c 'Cargo.lock$'` prints `2`;
`cargo test -p inkwell-app --locked` and
`cd inkwell && cargo test --workspace --locked -- --test-threads=1` both exit 0.

### Step 2: Remove the ignored profile block

In `inkwell-app/src-tauri/Cargo.toml` delete the `[profile.dev]` section
(three settings) **and** the comment paragraph below `[dev-dependencies]` that
explains it ("Keep dependency codegen cheap: …"), moving that comment to the
root `Cargo.toml` directly above `[profile.dev.package."*"]`, where the
setting it describes actually lives.

**Verify**: `cargo metadata --no-deps --format-version 1 --locked 2>&1 >/dev/null | grep -c "profiles for the non root package"`
prints `0`.

### Step 3: One pinned, checksummed way to fetch PDFium

1. Choose the PDFium release to pin: the current latest tag of
   `bblanchon/pdfium-binaries` (for example with
   `gh release view --repo bblanchon/pdfium-binaries --json tagName -q .tagName`,
   or from the releases page). Download `pdfium-linux-x64.tgz` and
   `pdfium-win-x64.tgz` for that tag and compute their SHA-256.
2. Create `tools/pdfium.lock`:

   ```
   # PDFium build bundled into BezierNotes. Update tag and hashes together.
   # Source: https://github.com/bblanchon/pdfium-binaries/releases
   TAG=chromium/NNNN
   SHA256_linux_x64=<64 hex chars>
   SHA256_win_x64=<64 hex chars>
   ```

3. Create `scripts/fetch_pdfium.sh` (bash, `set -euo pipefail`), usage
   `scripts/fetch_pdfium.sh linux-x64|win-x64 <dest-dir>`. It must: read
   `tools/pdfium.lock`; download
   `https://github.com/bblanchon/pdfium-binaries/releases/download/<TAG with '/' URL-encoded as %2F>/pdfium-<platform>.tgz`
   with `curl -fsSL`; verify the SHA-256 with `sha256sum -c` (fail loudly on
   mismatch); extract into `<dest-dir>`; delete the archive. It does nothing
   else — the copy steps stay in the workflows.
4. In both workflows, replace each download + extract pair with
   `scripts/fetch_pdfium.sh <platform> .` under `shell: bash` (Git Bash on the
   Windows runners provides `curl`, `tar` and `sha256sum`). Keep every
   following line of those steps (the `New-Item`, `Copy-Item`, `cp`,
   `sudo cp … /usr/local/lib`, `touch`, cleanup) — split a step in two where
   the remaining lines are PowerShell.

**Verify**: `bash -n scripts/fetch_pdfium.sh` exits 0; running
`scripts/fetch_pdfium.sh linux-x64 "$(mktemp -d)"` on Linux leaves
`lib/libpdfium.so` in the temp dir; editing one hex digit of the hash makes
the script exit non-zero (restore it afterwards);
`grep -rn "releases/latest" .github/workflows` → no matches.

### Step 4: Teach the boundary lint about dynamic imports, with a ratchet

In `tools/lint_boundaries.js`:

1. Treat a line as an import when it starts with `import `, is an
   `export … from` line, **or contains `import(` or `require(`** anywhere.
2. Add an explicit allow-list of today's known violations, keyed by file and
   imported module, with the expected count:

   ```js
   // Known violations (a ratchet, like KNOWN_FAILURES in the PDF conformance
   // tests): delete an entry when its import is removed. Adding to this list
   // needs a reviewer's sign-off. See plans/106, item B3.
   const KNOWN_DYNAMIC_IMPORTS = {
     'core/clipboard.js': { '../tools/tool-manager.js': 3, '../ui/toolbar.js': 3, '../render/compositor.js': 2 },
     'core/document.js': { '../render/compositor.js': 1 },
   };
   ```

   A dynamic import in `core/` is a violation unless its file/module pair is
   listed **and** the number found does not exceed the listed count. If fewer
   are found than listed, print a note asking for the entry to be lowered
   (do not fail).
3. Print the count of allow-listed imports in the success message, so the
   debt stays visible: e.g. `✅ … 9 known dynamic imports remain (see KNOWN_DYNAMIC_IMPORTS).`

Check the counts against
`grep -n "import(" inkwell-app/src/js/core/*.js` before committing them.

**Verify**: `node tools/lint_boundaries.js` exits 0. Then temporarily add
`import('../ui/toast.js');` to `inkwell-app/src/js/core/state.js`, confirm the
lint exits 1 naming that line, and remove it again (`git diff --stat` shows no
change to `state.js`).

### Step 5: Make CI run the gates

In `.github/workflows/build.yml`:

1. Job `verify` (Windows): keep the existing two cargo steps and add `--locked`
   to both commands. After them add, with no `working-directory` (repo root):

   ```yaml
   - name: App Crate Tests & Clippy
     run: |
       cargo test -p inkwell-app --locked
       cargo clippy -p inkwell-app --all-targets --locked -- -D warnings

   - name: Module Boundaries
     run: node tools/lint_boundaries.js
   ```

2. Job `build-linux`: add `--locked` to the existing cargo commands, and append
   to the same step (after the core/pdf lines):

   ```
   cargo test -p inkwell-app --locked
   cargo clippy -p inkwell-app --all-targets --locked -- -D warnings
   ```

   and add a `Module Boundaries` step as above.
3. Add `--locked` to the cargo invocations in `release.yml` that build or test
   (not to `cargo install trusted-signing-cli --locked`, which already has it).
   The Tauri CLI runs cargo itself; pass the flag through it as
   `npx @tauri-apps/cli build … -- --locked` only if a local
   `npx @tauri-apps/cli build --help` confirms arguments after `--` are
   forwarded to cargo; otherwise leave the Tauri build commands unchanged and
   say so in your report.

Do **not** change `npm install` to `npm ci` in this plan unless
`cd inkwell-app && npm ci` succeeds locally from a clean `node_modules`
(the lockfile was recently edited by hand for a platform-specific package; a
failing `npm ci` would break every build). If it succeeds, make the change in
both workflows; if not, leave `npm install` and report the error text.

**Verify**: the "Workflow syntax" command exits 0; locally run exactly the
commands added in 1 and 2 and confirm they exit 0.

### Step 6: Documentation

- `AGENTS.md`: in the "Verification Commands" table, change the Module
  Boundaries row's expected outcome to mention the known-imports ratchet, and
  add a row for `scripts/fetch_pdfium.sh linux-x64 .` ("fetches the pinned
  PDFium build; fails on checksum mismatch").
- `docs/release.md`: add a short "Updating PDFium" section: change `TAG` and
  both hashes in `tools/pdfium.lock` together, run the conformance and
  render-diff suites, and review any rendering baseline changes.

**Verify**: `git status` shows only in-scope files changed.

## Test plan

No product tests are added. Verification is: the lockfiles make `--locked`
builds pass; the fetch script fails on a wrong hash; the boundary lint fails
on a new dynamic import; the workflow files parse; and the exact commands
added to CI pass locally. The first CI run after a push is the final check
and must be observed by the operator.

## Done criteria

- [ ] `git ls-files | grep -c 'Cargo.lock$'` prints `2`
- [ ] `grep -c '^Cargo.lock$' .gitignore` prints `0`
- [ ] `cargo test -p inkwell-app --locked` exits 0
- [ ] `cd inkwell && cargo test --workspace --locked -- --test-threads=1` exits 0
- [ ] `grep -rn "releases/latest" .github/workflows` → no matches
- [ ] `grep -c "inkwell-app" .github/workflows/build.yml` shows the app crate
      is tested in both the `verify` and `build-linux` jobs
- [ ] `grep -c "lint_boundaries" .github/workflows/build.yml` prints at least `2`
- [ ] `node tools/lint_boundaries.js` exits 0 and exits 1 for a newly added
      dynamic import in `core/`
- [ ] Root cargo commands no longer print the "profiles for the non root
      package will be ignored" warning
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

- `cargo clippy -p inkwell-app --all-targets -- -D warnings` or
  `cargo test -p inkwell-app` fails on the unmodified code. That is a
  pre-existing regression the missing CI gate hid: report the output; do not
  fix product code under this plan.
- The generated root lockfile cannot build the app with `--locked` on your
  platform.
- The PDFium release you would pin does not provide both `pdfium-linux-x64.tgz`
  and `pdfium-win-x64.tgz`.
- With the pinned PDFium, the render-diff or conformance suite fails where it
  passed with whatever PDFium was installed before (report both versions).
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Dependency updates are now explicit: `cargo update` (in both workspaces) and
  a reviewed lockfile diff. A scheduled `cargo audit` job becomes possible;
  see plan 106, item B6.
- PDFium updates are a deliberate act (`tools/pdfium.lock`), which is what the
  render-diff baselines need.
- The `KNOWN_DYNAMIC_IMPORTS` list must only shrink. Its removal is tracked
  in plan 106, item B3.
- The two-workspace layout stays. If it is ever unified, `AGENTS.md`, this
  workflow and every plan's command table need updating in the same change.
