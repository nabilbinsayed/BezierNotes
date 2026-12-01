# Plan 109: Security and data-safety hardening (`qpdf` stdin, `init_pdfium`, `ink_locked`, `xref`, `qa_bridge`, temp cleanup & clipboard)

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03aff68..HEAD -- inkwell-app/src-tauri/src/commands/save.rs inkwell-app/src-tauri/src/commands/ink.rs inkwell-app/src-tauri/src/commands/forms.rs inkwell-app/src-tauri/src/commands/mod.rs inkwell-app/src-tauri/src/commands/open/ inkwell-app/src-tauri/src/commands/window.rs inkwell-app/src-tauri/src/qa_bridge.rs inkwell-app/src-tauri/src/state.rs inkwell-app/src-tauri/src/main.rs inkwell/crates/inkwell-pdf/src/lib.rs inkwell/crates/inkwell-core/src/xref.rs inkwell/crates/inkwell-core/src/pdfobj.rs inkwell/crates/inkwell-core/src/pdf/annots.rs inkwell-app/src/js/core/clipboard.js inkwell-app/src/js/ui/signature.js`
> Note: if Plan 108 ran first, expect its `state.rs` / `commands/open/` changes and verify the excerpts below still match before editing.

## Status

- **Priority**: P0
- **Effort**: M
- **Risk**: LOW
- **Depends on**: `plans/108-multi-tab-split-view-correctness-and-smoke-tests.md` (both touch `state.rs` and `commands/open/`)
- **Category**: security, bug
- **Planned at**: commit `03aff68`, 2026-12-01

## Why this matters

Several security and data-preservation boundaries across the Rust core, Tauri host, and frontend clipboard have concrete bypasses or leak paths:
1. `save_reencrypted_pdf` passes plaintext passwords via `qpdf`'s command-line `argv` (visible via `/proc/<pid>/cmdline`, `ps`, WMI) and writes plaintext decrypted PDFs to shared `/tmp` with default permissions and no crash/panic cleanup.
2. `inkwell-pdf`'s `init_pdfium` probes `cwd`, `cwd/..`, and 6 ancestor directories and walks up to depth 3 recursively before `bind_to_system_library()`, enabling DLL/shared-library hijacking when launched from untrusted directories.
3. The `ink_locked` read-only guard for `TooNew`/`Corrupt` sidecars is omitted on `save_reencrypted_pdf` and 8 ink/form mutation IPCs, allowing silent overwrite or WAL pollution of unreadable ink.
4. Overlapping/non-monotonic `/ObjStm` offsets in `xref.rs` allow multi-gigabyte memory amplification from tiny PDFs; `pdfobj.rs` mis-skips `<...>` hex strings inside `<< ... >>`; `parse_hex_color_rgb` can panic on 6-byte UTF-8.
5. `qa_bridge.rs` creates Unix sockets with a `0600` permission race and permits wildcard/unauthenticated TCP binds on Windows; `open_external_url` passes loosely checked URLs to `rundll32`; blank/byte-opened scratch PDFs leak permanently in `/tmp`; and `clipboard.js` accepts arbitrary `data:image/*` URLs (including `data:image/svg+xml`).

## Current state

- `inkwell-app/src-tauri/src/commands/save.rs:318-323,437-451`:

```rust
    let enc_tmp = final_path.with_extension(format!("{}.enc-tmp.pdf", std::process::id()));
    let output = std::process::Command::new("qpdf")
        .args(["--encrypt", user_password, owner_pw, "256", "--"])
        .arg(plain_pdf)
        .arg(&enc_tmp)
        .output();
...
        let plain_tmp = std::env::temp_dir().join(format!(
            "inkwell-plain-{}-{}.pdf",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::write(&plain_tmp, &plain_bytes)
            .map_err(|e| format!("Failed writing temporary plaintext PDF: {e}"))?;
```

- `inkwell/crates/inkwell-pdf/src/lib.rs:94-145` — adds `cwd`, `cwd.parent()`, up to 6 `exe` ancestors, probes them, then runs `find_pdfium_recursive(&root, 3)` before `Pdfium::bind_to_system_library()`.
- `inkwell-app/src-tauri/src/commands/mod.rs:42-47` — `refuse_if_ink_locked(sess)` returns `Err(reason.clone())` when `sess.ink_locked` is `Some(_)`, regardless of whether the file was locked because of encryption vs `TooNew`/`Corrupt`. `commands/ink.rs` (`commit_stroke`, `delete_stroke`, `journal_shape_mutation`, `journal_image_mutation`, `journal_text_mutation`, `erase_strokes_near`, `erase_strokes_in_rect`), `commands/forms.rs:114` (`set_form_value`), and `commands/save.rs:357` (`save_reencrypted_pdf`) all omit `refuse_if_ink_locked`, and `open/dialog.rs:185` / `open/bytes.rs:228` still open a live WAL when `locked_reason.is_some()`.
- `inkwell/crates/inkwell-core/src/xref.rs:166-186,254,310-314` — `ObjIndex::build` reads `start + k`, `pair[0] + k`, `r * row..(r + 1) * row` with unchecked arithmetic, enforces no cumulative budget on `buf` growth during object-stream materialization, and does not enforce monotonic `pairs` offsets.
- `inkwell/crates/inkwell-core/src/pdfobj.rs:92-104,202-206` — `skip_value` inside `<< ... >>` handles nested `<<...>>` and `(...)` but not `<...>` hex strings or `%` comments; `dict_inner` returns `(i + 2, end - 2)` without confirming `&d[end - 2..end] == b">>"`.
- `inkwell/crates/inkwell-core/src/pdf/annots.rs:570-576` — `parse_hex_color_rgb` slices `&clean[0..2]`, `&clean[2..4]`, `&clean[4..6]` after `if clean.len() == 6` without checking `clean.is_ascii()`.
- `inkwell-app/src-tauri/src/qa_bridge.rs:173-260` — on Unix, binds `UnixListener` before `set_permissions(0o600)`; on Windows, binds any `endpoint` containing `:` with optional `BEZIER_QA_TOKEN`; `serve_stream` calls unbounded `reader.lines()` and spawns an uncapped thread per socket connection.
- `inkwell-app/src-tauri/src/commands/window.rs:41-47,72-84` — `reveal_in_file_manager` passes raw `format!("/select,{}", path.display())` to `explorer`; `open_external_url` checks only `starts_with("https://") || starts_with("http://")` before `rundll32`.
- `inkwell-app/src-tauri/src/commands/open/bytes.rs:88-110` — writes blank/byte PDFs directly in `std::env::temp_dir()`, discards errors via `let _ = std::fs::write(...)`, and never deletes them on close/exit.
- `inkwell-app/src/js/core/clipboard.js:280-358` vs `inkwell-app/src/js/ui/signature.js:54-58` — `signature.js` validates `SAFE_SIGNATURE_DATA_URL_RE` (`^data:image/(png|jpeg|webp);base64,...` <= 1.5 MB), whereas `clipboard.js` accepts any `dataUrl` or `data:image/...` string.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Core tests | `cd inkwell && cargo test --workspace -- --test-threads=1` | exit 0, all pass |
| Core clippy | `cd inkwell && cargo clippy --all-targets -- -D warnings` | exit 0, zero warnings |
| App tests + QA bridge | `cargo test -p inkwell-app && cargo test -p inkwell-app --features qa-bridge` | exit 0, all pass |
| App clippy | `cargo clippy -p inkwell-app --all-targets -- -D warnings && cargo clippy -p inkwell-app --features qa-bridge --all-targets -- -D warnings` | exit 0, zero warnings |
| JS lint + smoke | `cd inkwell-app && npm run lint:ci && python3 test_app_smoke.py` | exit 0 |

## Scope

**In scope**:
- `inkwell-app/src-tauri/src/commands/save.rs`
- `inkwell-app/src-tauri/src/commands/ink.rs`
- `inkwell-app/src-tauri/src/commands/forms.rs`
- `inkwell-app/src-tauri/src/commands/mod.rs`
- `inkwell-app/src-tauri/src/commands/open/mod.rs`
- `inkwell-app/src-tauri/src/commands/open/dialog.rs`
- `inkwell-app/src-tauri/src/commands/open/bytes.rs`
- `inkwell-app/src-tauri/src/commands/open/unlock.rs`
- `inkwell-app/src-tauri/src/commands/window.rs`
- `inkwell-app/src-tauri/src/qa_bridge.rs`
- `inkwell-app/src-tauri/src/state.rs`
- `inkwell-app/src-tauri/src/main.rs` (shutdown temp cleanup hook if needed)
- `inkwell/crates/inkwell-pdf/src/lib.rs`
- `inkwell/crates/inkwell-core/src/xref.rs`
- `inkwell/crates/inkwell-core/src/pdfobj.rs`
- `inkwell/crates/inkwell-core/src/pdf/annots.rs`
- `inkwell-app/src/js/core/clipboard.js`
- `inkwell-app/src/js/ui/signature.js`

**Out of scope**:
- Adding new Cargo dependencies (use `std` + `0600`/`0700` file modes + RAII `Drop` guards instead of modifying `Cargo.toml`/`Cargo.lock`).
- Changing public Tauri command signatures used by JS callers.

## Git workflow

- Branch: `fix/109-security-and-data-safety`
- Commit style: `fix(security,app,core): <summary>`
- Do NOT push.

## Steps

### Step 1: Secure `qpdf` password passing, restricted scratch dirs, and password clearing (`save.rs`, `state.rs`, `open/bytes.rs`)

1. Add a small helper module or functions in `inkwell-app/src-tauri/src/commands/mod.rs`:
   - `ensure_private_scratch_dir() -> Result<PathBuf, String>`: returns `$XDG_RUNTIME_DIR/inkwell-scratch` (or `temp_dir().join(format!("inkwell-scratch-{}", process_uid_or_user()))`), creates it, sets `0o700` on `#[cfg(unix)]`, and verifies ownership/mode on Unix.
   - `struct ScopedTempFile(PathBuf)` implementing `Drop` (`let _ = std::fs::remove_file(&self.0);`) plus `write_private_temp_file(&dir, &name, bytes)` using `OpenOptions::new().create_new(true).write(true)` (with `.mode(0o600)` on `#[cfg(unix)]`).
2. In `inkwell-app/src-tauri/src/commands/save.rs`:
   - Rewrite `encrypt_pdf_with_qpdf` to pass `qpdf` arguments via `--` + `@-` piped over `Stdio::piped()` stdin (one token per line, escaping quotes/newlines or using `qpdf`'s `@-` line syntax, rejecting newlines/NUL inside passwords first) so `user_password` and `owner_pw` never appear in `argv`. Verify existing test `encrypt_pdf_with_qpdf_rejects_empty_password_and_handles_missing_qpdf` still passes, and test `@-` on systems where `qpdf` is installed.
   - Replace `plain_tmp` and `enc_tmp` with `ScopedTempFile` files created via `write_private_temp_file` inside `ensure_private_scratch_dir()` with random/monotonic nonce names so crashes/panics remove them automatically and files are never world-readable.
3. In `inkwell-app/src-tauri/src/state.rs`:
   - Add `pub owned_temp_path: Mutex<Option<PathBuf>>` on `DocSession` (cleaned up on `close_document`, `AppState::close_session`, Save As path change, and `RunEvent::Exit` in `main.rs`).
   - Inside `AppState::close_session`, clear `*lock_or_recover(&sess.pdf_password, "pdf_password") = None;` (overwriting bytes first with zeroes before clearing).
4. In `inkwell-app/src-tauri/src/commands/open/bytes.rs`:
   - Create scratch files inside `ensure_private_scratch_dir()` with `0o600`, propagate `std::fs::write` error instead of `let _ =`, and record `sess.owned_temp_path`.

**Verify**: `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` → exit 0, zero warnings.

### Step 2: Enforce `ink_locked` uniformly and split encrypted vs unreadable locks (`state.rs`, `commands/{mod,ink,forms,save,open}.rs`)

1. In `inkwell-app/src-tauri/src/state.rs`, distinguish lock causes cleanly — e.g.:
   ```rust
   #[derive(Clone, Debug, PartialEq, Eq)]
   pub enum InkLockKind {
       Encrypted,
       NewerFormat,
       CorruptSidecar,
   }
   ```
   stored alongside the message in `DocSession::ink_locked: Mutex<Option<(InkLockKind, String)>>` (or separate flag/field keeping `state.rs` ergonomic for existing tests).
2. In `commands/save.rs` (`save_reencrypted_pdf`), reject `NewerFormat` and `CorruptSidecar` locks (`refuse_if_unreadable_ink_locked(&sess)?`) while still allowing saving a newly password-protected copy of an `Encrypted` or unlocked document.
3. Add `refuse_if_ink_locked(&sess)?` to:
   - `commands/ink.rs`: `commit_stroke`, `delete_stroke`, `journal_shape_mutation`, `journal_image_mutation`, `journal_text_mutation`, `erase_strokes_near`, `erase_strokes_in_rect` (before mutating `sess.doc` or writing to WAL).
   - `commands/forms.rs`: `set_form_value`.
4. In `commands/open/dialog.rs` and `commands/open/bytes.rs`, skip opening a live `Wal` handle (`*lock_or_recover(&sess.wal, "wal") = None;`) whenever `locked_reason.is_some()`.

**Verify**: `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` → exit 0.

### Step 3: Restrict `init_pdfium` search paths and harden `xref.rs`, `pdfobj.rs`, and `annots.rs`

1. In `inkwell/crates/inkwell-pdf/src/lib.rs:81-145`:
   - Restrict `candidate_paths` to `PDFIUM_DLL_DIR` (when set and non-empty), `current_exe().parent()` and its known bundle subdirectories (`bin`, `lib`, `_up_/_up_/bin`, `resources/_up_/_up_/bin`, plus `parent().parent()` up to 2 levels ONLY when inside a Cargo `target/{debug,release}` tree — check `.file_name()` == `"debug"` or `"release"`), and `Pdfium::bind_to_system_library()`.
   - Delete `std::env::current_dir()`, `cwd.parent()`, the 6-level ancestor scan, and `find_pdfium_recursive`.
2. In `inkwell/crates/inkwell-core/src/xref.rs`:
   - Inside `ObjIndex::build` (`lines 150-188`): track total materialized bytes appended to `buf` and fail with `Error::Malformed("object stream materialized size limit exceeded")` if added bytes exceed `MAX_INDEX_STREAM_BYTES` (64 MiB), AND verify member `pairs` offsets are non-decreasing (`rel < prev_rel` returns `Error::Malformed`).
   - Replace `start + k` (line 254), `pair[0] + k` (line 314), and `r * row..(r + 1) * row` (line 310) with `checked_add` / `checked_mul` returning `Error::Malformed(...)`.
3. In `inkwell/crates/inkwell-core/src/pdfobj.rs`:
   - Inside `skip_value`'s `<< ... >>` dict loop (`lines 92-105`), delegate `<` (when not `<<`) to `j = skip_value(d, j)` (so `<...>` hex strings are skipped atomically) and skip `%` comments to `\r`/`\n`.
   - In `dict_inner` (`lines 202-207`), verify `d.get(end - 2..end) == Some(b">>")`, otherwise return `Err(Error::Malformed("unterminated dict"))`.
4. In `inkwell/crates/inkwell-core/src/pdf/annots.rs:570-580`:
   - Guard `if clean.len() == 6 && clean.is_ascii()` before slicing `&clean[0..2]`.

**Verify**: `cd inkwell && cargo test --workspace -- --test-threads=1 && cargo clippy --all-targets -- -D warnings` → exit 0, zero warnings.

### Step 4: Harden `qa_bridge.rs`, `window.rs`, and frontend `clipboard.js`

1. In `inkwell-app/src-tauri/src/qa_bridge.rs`:
   - On Unix, if creating a socket, ensure its parent directory exists with `0o700` (if owned by current user) or set process umask-safe creation / remove stale socket safely and unlink on exit; on non-Unix TCP (`lines 238-262`), parse `SocketAddr`, refuse any non-loopback IP (`!addr.ip().is_loopback()`), and require non-empty `BEZIER_QA_TOKEN` before starting the TCP listener.
   - Bound incoming line reads in `serve_stream` (e.g. `MAX_QA_LINE_BYTES = 2 * 1024 * 1024` via `Read::take`) and limit active concurrent connections (e.g. `AtomicUsize` cap at 16).
2. In `inkwell-app/src-tauri/src/commands/window.rs`:
   - In `open_external_url` (`line 72`): reject whitespace, quotes (`"`/`'`), backticks, backslashes, or ASCII control characters (`ch.is_control()`), and validate `trimmed` has a non-empty host after `http://`/`https://`.
   - In `reveal_in_file_manager` (`line 43`): on Windows, canonicalize/normalize the path and ensure safe argument quoting or pass `/select,"..."` safely / skip raw unquoted commas edge case via canonicalized `dunce`/verbatim-stripped path check.
3. In `inkwell-app/src/js/core/clipboard.js` & `inkwell-app/src/js/ui/signature.js`:
   - Promote/share `isSafeRasterImageDataUrl(url, maxLen = 10 * 1024 * 1024)` (accepting only `^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$`) so `clipboard.js` (`pasteClipboard`, `pasteImageDataUrl`) rejects `data:image/svg+xml`, local/same-origin URLs, or malformed payloads before assigning `imgEl.src` or journalling to WAL.

**Verify**: `cargo test -p inkwell-app && cargo test -p inkwell-app --features qa-bridge && cargo clippy -p inkwell-app --features qa-bridge --all-targets -- -D warnings && cd inkwell-app && npm run lint:ci` → exit 0.

## Test plan

- `inkwell-app/src-tauri/src/commands/save.rs`: test `save_reencrypted_pdf` refuses a `NewerFormat`/`CorruptSidecar`-locked session; test `commit_stroke` & `set_form_value` refuse locked sessions.
- `inkwell-app/src-tauri/src/commands/open/bytes.rs`: test scratch temp file is cleaned up on `close_document` / `close_session`.
- `inkwell/crates/inkwell-core/tests/adversarial_security.rs`: add tests for overlapping `/ObjStm` cumulative size cap, `u64::MAX` xref `/Index` overflow, `<AB>>>` dict hex-string skip in `pdfobj::dict_inner`, and non-ASCII 6-byte `"ééé"` in `parse_hex_color_rgb` (model after existing tests in `adversarial_security.rs`).
- `inkwell-app/tests/core.test.mjs`: add assertions checking `pasteImageDataUrl` rejects `data:image/svg+xml`.
- Full gate: all Cargo tests + Clippy + `npm run lint:ci` + `python3 test_app_smoke.py` + `python3 test_image_copypaste.py`.

## Done criteria

- [ ] `cd inkwell && cargo test --workspace -- --test-threads=1 && cargo clippy --all-targets -- -D warnings` exits 0
- [ ] `cargo test -p inkwell-app --features qa-bridge && cargo clippy -p inkwell-app --features qa-bridge --all-targets -- -D warnings` exits 0
- [ ] `rg -n 'args\(\["--encrypt"' inkwell-app/src-tauri/` returns 0 matches (passwords passed via `@-` stdin)
- [ ] `rg -n "current_dir|find_pdfium_recursive" inkwell/crates/inkwell-pdf/` returns 0 matches
- [ ] `cd inkwell-app && npm run lint:ci && python3 test_app_smoke.py && python3 test_image_copypaste.py` exits 0
- [ ] Only in-scope files modified (`git status --short`)
- [ ] `plans/README.md` status row for Plan 109 updated to `DONE`

## STOP conditions

- If `qpdf --encrypt` on Linux or Windows behaves unexpectedly with `@-` stdin newline encoding, check `qpdf` documentation/version before adding any workaround flag.
- If CI test binaries in `inkwell/` rely on `current_dir()` to locate `bin/` / `lib/` for `init_pdfium`, check whether setting `PDFIUM_DLL_DIR` in test setup or `init_pdfium_from_dir` is used in existing test helpers before dropping `current_dir()`.
- If any verification fails twice.

## Maintenance notes

- New mutation IPC commands taking `&DocSession` must call `refuse_if_ink_locked(&sess)?` before touching `sess.doc` or `sess.wal`.
- `isSafeRasterImageDataUrl` in `clipboard.js` and `isSafeSignatureDataUrl` in `signature.js` share the same raster-only policy; keep both aligned if WebP/AVIF support expands.
