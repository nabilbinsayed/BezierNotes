# Plan 104: Four small, certain correctness bugs (file names with "..", trailer /ID, shape ghosts, atomic_write)

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 0a8d6d0..HEAD -- inkwell-app/src-tauri/src/commands/open.rs inkwell-app/src-tauri/src/commands/save.rs inkwell-app/src-tauri/src/commands/export.rs inkwell-app/src-tauri/src/commands/render.rs inkwell-app/src-tauri/src/commands/mod.rs inkwell/crates/inkwell-core/src/pdf.rs inkwell/crates/inkwell-core/src/wal.rs`
> Earlier plans in this wave (099–103) touch several of these files; their
> changes are not drift. Anything that contradicts the "Current state"
> excerpts for the four specific locations below is a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `0a8d6d0`, 2026-11-16

## Why this matters

Four independent defects, each small, each confirmed by reading the code, each
with a clean test. They are bundled because none is worth a plan of its own.

1. **Files whose name contains ".." cannot be opened, saved or exported.**
   `Lecture 1..3.pdf` or `notes..final.pdf` is refused with "Path traversal
   components (..) are not permitted". The check is a substring test on the
   whole path; the real traversal check (path *components*) sits right next
   to it and is sufficient.
2. **Saving can write an invalid three-element `/ID` array.** When the source
   PDF's trailer has `/ID[<a><b>]` with no space between the two strings (many
   producers write it that way), the save emits `[ <a><b> <new> ]`. ISO 32000
   requires exactly two strings. Strict validators flag it, and the project's
   first non-negotiable is "all output must be valid, standard PDF".
3. **Saved shapes show twice.** Shapes (rectangle, ellipse, line, arrow…) are
   written as annotations with author `BezierNotes`. The page-background
   renderer removes the app's own annotations before rasterising so that live
   ink is not drawn twice — but only those whose author is exactly `Inkwell`.
   So after a save or reopen, every shape is baked into the background *and*
   drawn live: translucent shapes look darker, and a shape that is moved or
   deleted leaves its old copy visible until the next save.
4. **`atomic_write` changes the file it replaces.** It writes a new temp file
   with default permissions and renames it over the target, so a `0600` PDF
   becomes `0644`, and a target that is a symbolic link is replaced by a
   regular file (the file the link pointed to is left stale). A failed write
   also leaves the partial temp file in the user's (synced) folder.

## Current state

### 1. The ".." substring checks

- `inkwell-app/src-tauri/src/commands/open.rs:258-261`:

  ```rust
  let path = PathBuf::from(&path_str);
  if path_str.contains("..") || path.components().any(|c| c == std::path::Component::ParentDir) {
      return Err("Path traversal components (..) are not permitted in open path".to_string());
  }
  ```

- `inkwell-app/src-tauri/src/commands/save.rs:104-108` (`validate_save_path`):

  ```rust
  let path = PathBuf::from(p);
  if p.contains("..") || path.components().any(|c| c == std::path::Component::ParentDir) {
      return Err("Path traversal components (..) are not permitted in save path".to_string());
  }
  ```

- `inkwell-app/src-tauri/src/commands/export.rs:77-80`: the same, with
  "…in the export path".
- `inkwell/crates/inkwell-core/tests/adversarial_security.rs:159-180` holds a
  **copy** of `validate_save_path` (an "oracle") with the same substring test,
  and `test_path_traversal_fuzzing_matrix` (`:182-218`) runs rejection cases
  against that copy. Every rejection case in that matrix contains a real `..`
  path component or fails for another reason (extension, missing parent), so
  the matrix still passes once the substring test is gone.

### 2. The trailer `/ID`

- `inkwell/crates/inkwell-core/src/pdf.rs:1154-1181` — `update_trailer_id`:

  ```rust
  if let Some(id_bytes) = orig {
      let s = String::from_utf8_lossy(id_bytes);
      let trimmed = s.trim();
      if trimmed.starts_with('[') && trimmed.ends_with(']') {
          let inner = trimmed[1..trimmed.len() - 1].trim();
          if let Some(first_tok) = inner.split_whitespace().next() {
              return format!("[ {} <{}> ]", first_tok, id2).into_bytes();
          }
      }
      id_bytes.to_vec()
  }
  ```

  `split_whitespace().next()` returns `<a><b>` for `[<a><b>]`.
- `orig` is the raw bytes of the trailer's `/ID` value (`pdf.rs:66`, `:97`,
  used at `:1107`).
- Helpers available in `inkwell/crates/inkwell-core/src/pdfobj.rs` (imported
  in `pdf.rs` as `po`): `po::skip_ws(d, i) -> usize` (index of the next
  non-whitespace byte) and `po::skip_value(d, i) -> usize` (index just past
  the PDF value starting at `i`). Both are used that way in `xref.rs:352` and
  `xref.rs:384`.

### 3. The annotation filter

- `inkwell/crates/inkwell-core/src/pdf.rs:866` — shapes are written with
  `/T (BezierNotes)`; strokes, images and text notes with `/T (Inkwell)`
  (`pdf.rs:538`, `:632`, `:724`). Every one of them also carries `/Inkw_Sid`.
- `inkwell-app/src-tauri/src/commands/render.rs:83-99`:

  ```rust
  let annot_count = page_obj.annotations().len();
  for i in (0..annot_count).rev() {
      let is_inkwell = if let Ok(annot) = page_obj.annotations().get(i) {
          annot.creator().as_deref() == Some("Inkwell")
      } else {
          false
      };
      if is_inkwell { /* delete_annotation */ }
  }
  ```

  This lives in
  `fn page_bitmap_for_scale(state: &AppState, page: u32, scale: f64) -> Result<(Arc<Vec<u8>>, u32, u32), String>`
  (`render.rs:35-39`).
- `inkwell/crates/inkwell-core/tests/shapes.rs:51` asserts shapes carry
  `/T (BezierNotes)`. Do not change what is written; fix the reader.

### 4. `atomic_write`

- `inkwell/crates/inkwell-core/src/wal.rs:519-543`:

  ```rust
  pub fn atomic_write(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
      let dir = target.parent().unwrap_or_else(|| Path::new("."));
      let nonce = COUNTER.fetch_add(1, Ordering::Relaxed);
      let pid = std::process::id();
      let tmp = dir.join(format!(".{}.inkwell-tmp-{}-{}", target.file_name().unwrap().to_string_lossy(), pid, nonce));
      {
          let mut f = File::create(&tmp)?;
          f.write_all(bytes)?;
          f.sync_all()?;
      }
      if let Err(e) = std::fs::rename(&tmp, target) {
          let _ = std::fs::remove_file(&tmp);
          return Err(e);
      }
      if let Ok(d) = File::open(dir) { let _ = d.sync_all(); }
      Ok(())
  }
  ```

  `sweep_orphan_temps` (`wal.rs:482-514`) recognises temps by the exact name
  pattern `.<name>.inkwell-tmp-<pid>-<n>` in the target's directory; keep that
  pattern.
- Existing test: `atomic_write_leaves_no_temp_files_and_replaces_content` in
  `inkwell/crates/inkwell-core/tests/integration.rs:589-605`.

Test patterns to copy:

- App tests that need PDFium: `inkwell-app/src-tauri/src/commands/export.rs`
  test module (`pdfium_test_guard()` at `export.rs:223`,
  `inkwell_pdf::init_pdfium()` with an early `return` when unavailable).
- App tests that build a session: `save_pipeline_tests` in
  `inkwell-app/src-tauri/src/commands/save.rs` (`session(dir)`, `fixture()`).

## Commands you will need

Use `python3` instead of `py -3` on Linux.

| Purpose | Command (from repo root unless noted) | Expected on success |
|---|---|---|
| Core + PDF tests | `cd inkwell && cargo test --workspace -- --test-threads=1` | exit 0 |
| Golden snapshots | `cd inkwell && cargo test -p inkwell-core --test golden` | exit 0, no golden changes |
| Conformance (strict) | `cd inkwell && BEZIER_CONFORMANCE_STRICT=1 cargo test -p inkwell-pdf --test conformance --test render_diff` | exit 0 (needs `qpdf`, `gs`, PDFium) |
| Core clippy | `cd inkwell && cargo clippy --all-targets` | zero warnings |
| App crate tests | `cargo test -p inkwell-app` | exit 0 |
| App clippy | `cargo clippy -p inkwell-app --all-targets -- -D warnings` | zero warnings |
| Crash torture | `scripts/torture_save.sh 50` | `0 failures` |

## Scope

**In scope**:

- `inkwell-app/src-tauri/src/commands/mod.rs`
- `inkwell-app/src-tauri/src/commands/open.rs`
- `inkwell-app/src-tauri/src/commands/save.rs`
- `inkwell-app/src-tauri/src/commands/export.rs`
- `inkwell-app/src-tauri/src/commands/render.rs`
- `inkwell/crates/inkwell-core/src/pdf.rs` (`update_trailer_id` only)
- `inkwell/crates/inkwell-core/src/wal.rs` (`atomic_write` only)
- `inkwell/crates/inkwell-core/tests/integration.rs`
- `inkwell/crates/inkwell-core/tests/adversarial_security.rs` (the oracle copy)

**Out of scope**:

- What the writer emits for shapes (`/T (BezierNotes)` stays).
- The `.pdf` extension and parent-directory checks in `validate_save_path`.
- `sweep_orphan_temps` and the temp-file naming pattern.
- Retrying a rename that fails because another program holds the file on
  Windows — plausible improvement, but it needs a Windows machine to verify.

## Git workflow

- Branch: `advisor/104-four-small-file-correctness-bugs`
- One commit per bug, e.g. `fix(app): allow file names that contain ".." (Plan 104)`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 0: Baseline

Run the core and app test commands; record pass counts.

### Step 1: File names containing ".."

1. In `commands/mod.rs` add one shared check:

   ```rust
   /// Refuse a path that climbs out of a directory. Only real `..` path
   /// components count: a file called `Notes v1..2.pdf` is an ordinary name.
   fn refuse_parent_dir(path: &Path, what: &str) -> Result<(), String> {
       if path.components().any(|c| c == std::path::Component::ParentDir) {
           return Err(format!("Path traversal components (..) are not permitted in {what}"));
       }
       Ok(())
   }
   ```

2. Replace the three `if …contains("..") || …ParentDir… { return Err(…) }`
   blocks with `refuse_parent_dir(&path, "open path")?;`,
   `refuse_parent_dir(&path, "save path")?;` and
   `refuse_parent_dir(&path, "the export path")?;` respectively (the resulting
   messages are identical to today's).
3. In `inkwell/crates/inkwell-core/tests/adversarial_security.rs`, remove
   `p.contains("..") || ` from the oracle copy so it keeps mirroring the real
   function. Do not change the test matrix.
4. Tests, in the `save_pipeline_tests` module of `save.rs`:
   - `a_file_name_containing_two_dots_can_be_saved`: in a
     `tempfile::tempdir()`, `validate_save_path(dir.join("Notes v1..2.pdf").to_str().unwrap())`
     is `Ok`.
   - `a_parent_directory_component_is_still_refused`:
     `validate_save_path("subdir/../../secret.pdf")` is `Err`, and
     `refuse_parent_dir(Path::new("a/../b.pdf"), "open path")` is `Err`.

**Verify**: `cargo test -p inkwell-app` → exit 0 (2 new tests);
`cd inkwell && cargo test -p inkwell-core --test adversarial_security` → exit 0;
`grep -rn 'contains("\.\.")' inkwell-app/src-tauri/src` → no matches.

### Step 2: A two-element `/ID`, always

In `update_trailer_id`, replace the whitespace split with a parse of the first
array element on the raw bytes:

```rust
if let Some(id_bytes) = orig {
    // First element of the original array, whatever the spacing: the PDF
    // keeps its permanent id, we replace the changing one.
    let open = po::skip_ws(id_bytes, 0);
    if id_bytes.get(open) == Some(&b'[') {
        let start = po::skip_ws(id_bytes, open + 1);
        let end = po::skip_value(id_bytes, start);
        if end > start && end <= id_bytes.len() && id_bytes[start] != b']' {
            let mut out = b"[ ".to_vec();
            out.extend_from_slice(&id_bytes[start..end]);
            out.extend_from_slice(format!(" <{id2}> ]").as_bytes());
            return out;
        }
    }
    id_bytes.to_vec()
}
```

Before relying on it, read `skip_ws` and `skip_value` in `pdfobj.rs` and
confirm: `skip_value` on `<0102><0304>]` starting at index 0 stops right after
the first `>` (hex strings are one value each), and on a literal string
`(abc)(def)]` stops after the first `)`. If either is not true, STOP.

Test in `inkwell/crates/inkwell-core/tests/integration.rs`:
`an_id_array_without_spaces_stays_a_two_element_array_after_saving`. Build a
minimal classic-xref PDF in the test (header; `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`;
`2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`;
`3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources <<>> >> endobj`;
an `xref` table with correct 10-digit offsets; trailer
`<< /Size 4 /Root 1 0 R /ID[<0102030405060708090a0b0c0d0e0f10><1112131415161718191a1b1c1d1e1f20>] >>`;
`startxref`; `%%EOF`). Open it with `PdfFile::open`, call
`write_document(&Document::for_pdf(1), inkwell_core::pdf::DEFAULT_GROUP)` and
`finish()`. In the output, take the text after the last `/ID ` up to the next
`]` and assert it contains exactly two `<` characters and starts with
`[ <0102030405060708090a0b0c0d0e0f10> <`.

**Verify**: `cd inkwell && cargo test -p inkwell-core --test integration -- --test-threads=1`
→ pass; golden test → exit 0 with no golden changes; conformance suite → exit 0.

### Step 3: Shapes are filtered from the page background

In `commands/render.rs`, change the filter to cover both author strings the
writer uses:

```rust
/// Authors (`/T`) the writer gives its own annotations: ink, images and text
/// notes are "Inkwell", shapes are "BezierNotes" (inkwell-core `pdf.rs`).
/// All of them are drawn live by the frontend, so they must not also be
/// baked into the page background.
const OWN_ANNOTATION_AUTHORS: [&str; 2] = ["Inkwell", "BezierNotes"];
```

and `annot.creator().as_deref().is_some_and(|c| OWN_ANNOTATION_AUTHORS.contains(&c))`.

Test, in the test module of `render.rs` (create `#[cfg(test)] mod tests` if
the file has none; use the PDFium pattern from `export.rs`, making
`pdfium_test_guard` reachable — e.g. move it to `commands/mod.rs` under
`#[cfg(test)]`):
`a_saved_shape_is_not_baked_into_the_page_background`:

1. `fixture()` bytes (`inkwell/fixtures/lecture.pdf`, as `save.rs` tests use).
2. Annotated bytes: `PdfFile::open(fixture)`, a `Document::for_pdf(1)` with
   one shape from `inkwell_core::shape::fixtures()` added via
   `doc.upsert_shape(0, shape)` (set the shape's `sheet` to `0` if it is not),
   `write_document(&doc, inkwell_core::pdf::DEFAULT_GROUP)`, `finish()`.
3. One `AppState::default()` with PDFium in `state.pdfium`. Set
   `pdf_bytes` to the fixture, call `page_bitmap_for_scale(&state, 0, 1.0)`,
   keep the pixel buffer. Then set `pdf_bytes` to the annotated bytes, call
   `state.clear_page_caches()`, render again.
4. Assert the two buffers are equal.

Run the test once **before** applying the filter change and confirm it fails
(the buffers differ because the shape is drawn). If it already passes, STOP.

**Verify**: `cargo test -p inkwell-app` → exit 0, with the new test actually
executed (PDFium present).

### Step 4: `atomic_write` keeps the file it replaces intact

In `wal.rs`, rewrite `atomic_write` so that:

1. A target with no file name is an error, not a panic:
   `let name = target.file_name().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "target has no file name"))?;`
2. A symbolic link is written *through*, not replaced. At the top:

   ```rust
   // Replace the file a link points at, never the link itself.
   let resolved;
   let target = match std::fs::symlink_metadata(target) {
       Ok(m) if m.file_type().is_symlink() => { resolved = std::fs::canonicalize(target)?; resolved.as_path() }
       _ => target,
   };
   ```

   and derive `dir`, `name` and `tmp` from the resolved target.
3. The temp file is removed on **any** failure. Put the create/write/sync in
   a closure or inner function and, if it returns `Err`, call
   `let _ = std::fs::remove_file(&tmp);` before returning the error (the
   original error is the one to report; keep a comment saying so).
4. On Unix, the existing file's permission bits are carried over before the
   rename:

   ```rust
   #[cfg(unix)]
   if let Ok(meta) = std::fs::metadata(target) {
       std::fs::set_permissions(&tmp, meta.permissions())?;
   }
   ```

   (If `set_permissions` fails, remove the temp and return the error, as in 3.)

Tests in `inkwell/crates/inkwell-core/tests/integration.rs`, next to the
existing `atomic_write` test:

- `#[cfg(unix)] atomic_write_keeps_the_permissions_of_the_file_it_replaces`:
  create the target, `set_permissions` to `0o600`
  (`std::os::unix::fs::PermissionsExt`), `atomic_write` new content, assert
  `mode() & 0o777 == 0o600` and the content is new.
- `#[cfg(unix)] atomic_write_through_a_symlink_updates_the_real_file_and_keeps_the_link`:
  real file in `dir/real/notes.pdf`, link `dir/notes.pdf` →
  it (`std::os::unix::fs::symlink`); `atomic_write(&link, b"new")`; assert the
  link is still a symlink (`symlink_metadata`), the real file contains `new`,
  and no `inkwell-tmp` file remains in either directory.
- `atomic_write_to_a_path_without_a_file_name_is_an_error_not_a_panic`:
  `atomic_write(Path::new("/"), b"x")` (or `Path::new("..")`) returns `Err`.

**Verify**: `cd inkwell && cargo test -p inkwell-core --test integration -- --test-threads=1`
→ pass (3 new tests on Unix); `scripts/torture_save.sh 50` → `0 failures`.

### Step 5: Full verification and counts

Run every command in "Commands you will need". Update the test counts in
`AGENTS.md`.

## Test plan

Eight new tests (2 app path tests, 1 core `/ID` test, 1 app render test,
3 core `atomic_write` tests, plus the oracle staying green). For bugs 2 and 3,
confirm the new test fails before the fix and record that in your report.

## Done criteria

- [ ] `cd inkwell && cargo test --workspace -- --test-threads=1` exits 0
- [ ] `cargo test -p inkwell-app` exits 0, render test executed with PDFium
- [ ] Golden test exits 0 with no modified golden files
- [ ] Conformance suite exits 0
- [ ] `grep -rn 'contains("\.\.")' inkwell-app/src-tauri/src inkwell/crates/inkwell-core/tests/adversarial_security.rs` → no matches
- [ ] `grep -n "split_whitespace" inkwell/crates/inkwell-core/src/pdf.rs` → no match inside `update_trailer_id`
- [ ] `grep -n 'Some("Inkwell")' inkwell-app/src-tauri/src/commands/render.rs` → no matches
- [ ] `grep -n "file_name().unwrap()" inkwell/crates/inkwell-core/src/wal.rs` → no matches
- [ ] `scripts/torture_save.sh 50` reports `0 failures`
- [ ] Both clippy commands report zero warnings
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

- `skip_value` does not treat `<…>` and `(…)` strings as single values (Step 2).
- The shape render test passes before the filter is changed (Step 3): the
  ghosting then has a different cause than this plan describes.
- PDFium is unavailable, so the render test only skips.
- A golden snapshot changes in any step.
- The torture script reports failures after Step 4.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- If the writer ever gains another author string or a new annotation family,
  add it to `OWN_ANNOTATION_AUTHORS`. A sturdier marker would be the
  `/Inkw_Sid` key every own annotation carries, but PDFium's annotation API
  does not expose custom keys cheaply; revisit if the author list grows.
- `atomic_write` now resolves symlinks. Conflict-copy detection
  (`commands/merge.rs`) and the disk-stamp check use the path the user opened,
  not the resolved one; that is fine as long as they only `stat` it.
- Windows: the permission carry-over is Unix-only on purpose. A read-only
  target on Windows makes the rename fail with a clear error, which is the
  right outcome.
- Reviewer: in Step 2, check a PDF whose `/ID` is absent still gets a fresh
  two-element array (the `else` branch is untouched).
