# Plan 102: A hostile or corrupt PDF is rejected with an error, never a crash, hang or memory blow-up

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 0a8d6d0..HEAD -- inkwell/crates/inkwell-core/src/pdf.rs inkwell/crates/inkwell-core/src/xref.rs inkwell/crates/inkwell-core/src/doc.rs inkwell-app/src-tauri/src/commands/ink.rs`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. (Plan 099 adds a `TooNew` arm to
> `read_sidecar` in `pdf.rs`; that is expected.)

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW
- **Depends on**: none
- **Category**: security (robustness against untrusted input)
- **Planned at**: commit `0a8d6d0`, 2026-11-16

## Why this matters

`inkwell-core` contains a hand-written PDF reader (`pdfobj.rs`, `xref.rs`,
parts of `pdf.rs`). It runs on every file the user opens, merges or saves
into, including files downloaded from anywhere and files a sync client
truncated. Several places trust numbers taken from the file: a negative
`/Length` becomes a huge `usize` and panics on slice indexing; `/Columns`
from the file is used as an allocation size; compressed streams are inflated
with no output limit; the page tree is walked with a depth limit but no
"already visited" check, so a `/Kids` array that names the same node twice
causes about 2^33 recursive calls. A panic in a Tauri command also poisons
the mutexes the save path depends on. The fix in every case is small: check
the number, cap the work, return `Error::Malformed`.

## Current state

All paths are under `inkwell/crates/inkwell-core/src/` unless stated.

1. **Page tree walk has no visited set** — `pdf.rs:127-144`:

   ```rust
   fn walk_pages(&self, node: u32, out: &mut Vec<u32>, depth: u32) -> Result<()> {
       if depth > 32 {
           return Err(Error::Malformed("page tree too deep / cyclic"));
       }
       let dict = self.obj_dict(node)?;
       // … if /Type is /Page: out.push(node); return Ok(()) …
       if let Some(kids) = po::dict_get(&self.view, dict, "/Kids") {
           for k in refs_in_array(&self.view, kids) {
               self.walk_pages(k, out, depth + 1)?;
           }
       }
       Ok(())
   }
   ```

   A `/Pages` node whose `/Kids` is `[2 0 R 2 0 R]` and which is itself object
   2 doubles the work at each of 32 levels.

2. **`/Length` is cast, not checked** — `xref.rs:349-361`:

   ```rust
   let len = po::dict_get(d, dict, "/Length").and_then(|r| {
       po::as_int(d, r).map(|v| v as usize).or_else(|| { /* indirect length */ })
   });
   let de = match len {
       Some(l) if ds + l <= d.len() => ds + l,
       _ => po::find(d, b"endstream", ds).ok_or(Error::Malformed("unterminated stream"))?,
   };
   let raw = &d[ds..de];
   ```

   `po::as_int` returns `i64`. `-1 as usize` is `usize::MAX`; `ds + l`
   overflows (panic in debug builds; wraps to `ds - 1` in release, passes the
   `<=` test, and `&d[ds..de]` panics with start > end).
   The same in `pdf.rs:1308-1321` (`read_stream_in`):

   ```rust
   .ok_or(Error::Malformed("stream has no /Length"))? as usize;
   let de = (ds + len).min(d.len());
   let raw = &d[ds..de];
   ```

3. **`/Columns` is an allocation size** — `xref.rs:381-389` reads
   `po::dict_get(d, pd, "/Columns").and_then(|x| po::as_int(d, x)).unwrap_or(1) as usize`
   and `unpredict_png` (`xref.rs:402-406`) does:

   ```rust
   let stride = columns + 1;
   let mut out = Vec::with_capacity(data.len() / stride * columns);
   let mut prev = vec![0u8; columns];
   ```

4. **Inflate has no output limit** — `xref.rs:370-375` and `pdf.rs:1329-1333`
   both do:

   ```rust
   let mut out = Vec::new();
   let mut dec = flate2::write::ZlibDecoder::new(&mut out);
   dec.write_all(raw).map_err(Error::Io)?;
   dec.finish().map_err(Error::Io)?;
   ```

   The first decodes xref streams and object streams while the object index is
   built (`ObjIndex::build`, `xref.rs:123-157`), i.e. on every open. The second
   decodes the sidecar.

5. **Object-stream header numbers are cast, not checked** — `xref.rs:132-136`:
   `/N … .unwrap_or(0) as usize` and `/First … as usize`; later
   `let start = first_off + rel;` (`xref.rs:144`) can overflow.

6. **Xref-stream offsets are truncated to 32 bits when writing** —
   `pdf.rs:1121`: `rows.extend_from_slice(&(*off as u32).to_be_bytes());`
   (with `/W [1 4 2]`). A file of 4 GiB or more would be written with wrong
   offsets. Refuse instead of corrupting.

7. **The Lamport clock can overflow** — `doc.rs:614-616`
   (`self.clock += 1;`) after `observe_all` (`doc.rs:621-632`) raised
   `self.clock` to the largest value found in the sidecar, which comes from the
   file.

8. **Sidecar stroke counts are only checked in total** — `doc.rs:979-993`:
   `layer_stroke_counts` must sum to the number of decoded strokes, but its
   shape (one entry per sheet, one count per layer) is not compared with the
   sheets actually present, so a mismatched skeleton silently puts strokes on
   the wrong sheets.

9. **App: sheet index from the webview is unbounded** —
   `inkwell-app/src-tauri/src/commands/ink.rs:8,61`: `commit_stroke(sheet: usize, …)`
   calls `doc.push_stroke(sheet, …)`, and `doc.rs:350-353` grows the document
   to fit:

   ```rust
   while self.sheets.len() <= sheet {
       self.sheets.push(Sheet::bounded(self.sheets.len()));
   }
   ```

   The same for `journal_image_mutation` / `journal_text_mutation`
   (`ink.rs:202`, `:259`) and for images and texts in `apply_frontend_payload`
   (`ink.rs:~330-365`). Strokes in `apply_frontend_payload` are already checked
   (`if fs.sheet > 10_000 { return Err("stroke sheet index out of bounds".to_string()); }`,
   `ink.rs:298-300`), and shapes in `journal_shape_mutation` (`ink.rs:150`).

The error type is `pdfobj::Error` (`pdfobj.rs:12-23`), with
`Malformed(&'static str)` for exactly this kind of rejection. `pdf.rs` and
`xref.rs` have no `#[cfg(test)]` unit-test modules today; integration tests
live in `inkwell/crates/inkwell-core/tests/`, with hostile-input tests in
`tests/adversarial_security.rs`.

Rules from `inkwell/AGENTS.md` that apply: "Every bug fix gets a regression
test named after the bug"; "Never widen `pdfobj` silently" (this plan only
*narrows* what is accepted); "Writes are append-only".

## Commands you will need

| Purpose | Command (from repo root unless noted) | Expected on success |
|---|---|---|
| Core + PDF tests | `cd inkwell && cargo test --workspace -- --test-threads=1` | exit 0 |
| Conformance (strict) | `cd inkwell && BEZIER_CONFORMANCE_STRICT=1 cargo test -p inkwell-pdf --test conformance --test render_diff` | exit 0 (needs `qpdf`, `gs`, PDFium) |
| Golden snapshots | `cd inkwell && cargo test -p inkwell-core --test golden` | exit 0, no golden changes |
| Core clippy | `cd inkwell && cargo clippy --all-targets` | zero warnings |
| App crate tests | `cargo test -p inkwell-app` | exit 0 |
| App clippy | `cargo clippy -p inkwell-app --all-targets -- -D warnings` | zero warnings |

If `qpdf` is not installed, run the conformance command without
`BEZIER_CONFORMANCE_STRICT=1` and say so in your report.

## Scope

**In scope**:

- `inkwell/crates/inkwell-core/src/pdf.rs`
- `inkwell/crates/inkwell-core/src/xref.rs`
- `inkwell/crates/inkwell-core/src/doc.rs` (items 7 and 8 only)
- `inkwell/crates/inkwell-core/tests/adversarial_security.rs` (new tests)
- `inkwell-app/src-tauri/src/commands/ink.rs` (item 9)
- `inkwell-app/src-tauri/src/commands/mod.rs` (one helper for item 9)

**Out of scope**:

- `pdfobj.rs` tokeniser behaviour. Do not change what `as_int`, `skip_value`
  or `dict_get` accept.
- Supporting more stream filters, encrypted files or new xref forms.
- Fuzzing infrastructure (`cargo-fuzz`). Worth doing, but separate: plan 106,
  item B5.
- `inkwell-pdf` (PDFium does its own parsing).

## Git workflow

- Branch: `advisor/102-harden-pdf-parsing`
- Commit per numbered item, e.g.
  `fix(core): reject a negative stream /Length instead of panicking (Plan 102)`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 0: Baseline and a test helper

Run the core tests and record the pass count.

In `tests/adversarial_security.rs` add a helper that builds a minimal
classic-xref PDF from object bodies, computing offsets, so each test only
supplies the objects:

```rust
/// A classic-xref PDF whose objects are `1 0 obj … endobj`, `2 0 obj …`, in
/// order, with `/Root 1 0 R`.
fn tiny_pdf(objects: &[&str]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", i + 1, body).as_bytes());
    }
    let xref = out.len();
    out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
    for off in &offsets {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).as_bytes(),
    );
    out
}
```

Add one sanity test, `tiny_pdf_helper_builds_a_readable_file`: a catalog, a
`/Pages` node with one `/Page` kid and the page →
`inkwell_core::PdfFile::open(bytes).unwrap().page_count() == 1`.

**Verify**: `cd inkwell && cargo test -p inkwell-core --test adversarial_security`
→ all pass including the sanity test. If the sanity test fails, fix the helper
before going on (see STOP conditions).

### Step 1: Page tree — visited set and page cap (item 1)

Change `walk_pages` to take a `visited: &mut std::collections::HashSet<u32>`.
At the top, after the depth check:
`if !visited.insert(node) { return Err(Error::Malformed("page tree visits a node twice")); }`
and after `out.push(node)`:
`if out.len() > 1_000_000 { return Err(Error::Malformed("too many pages")); }`.
Update the caller at `pdf.rs:122-123` to create the set.

Test: `a_page_tree_that_lists_a_node_twice_is_rejected_quickly` —
`tiny_pdf(&["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [2 0 R 2 0 R] /Count 2 >>"])`
→ `PdfFile::open(bytes)` is `Err` and the call returns in under 2 seconds
(measure with `std::time::Instant`).

**Verify**: the adversarial test file passes; the full core suite passes.

### Step 2: Checked stream lengths (item 2)

Add to `xref.rs`:

```rust
/// A file-declared length or offset as `usize`; `None` when negative or too
/// large to be meaningful for a buffer of `limit` bytes.
pub(crate) fn file_usize(v: i64, limit: usize) -> Option<usize> {
    usize::try_from(v).ok().filter(|n| *n <= limit)
}
```

Use it for every `/Length` read:

- `xref.rs:349-361`: replace both `.map(|v| v as usize)` with
  `.and_then(|v| file_usize(v, d.len()))`, and change the match arm to
  `Some(l) if ds.checked_add(l).is_some_and(|e| e <= d.len()) => ds + l,`.
  A length that fails the check falls through to the existing `endstream`
  scan (that is today's behaviour for a too-large length).
- `pdf.rs:1308-1321`: replace `… ? as usize; let de = (ds + len).min(d.len());`
  with a `file_usize(n, d.len())` conversion that returns
  `Err(Error::Malformed("stream /Length is negative or larger than the file"))`
  on `None`, then `let de = ds.checked_add(len).map_or(d.len(), |e| e.min(d.len()));`
  and, before slicing, `if ds > de { return Err(Error::Malformed("stream data starts past the end of the file")); }`.

Tests (both must return `Err` or `Ok`, never panic):

- `a_negative_xref_stream_length_is_an_error_not_a_panic`: a PDF whose
  `startxref` points at an object
  `<< /Type /XRef /Size 2 /W [1 2 1] /Root 1 0 R /Length -1 >>\nstream\nxx\nendstream`.
  Build it by hand (header, object 1 = catalog, object 2 = that stream,
  `startxref <offset of object 2>`, `%%EOF`; no `xref` table). Assert
  `PdfFile::open(bytes).is_err()`.
- `a_negative_sidecar_stream_length_is_reported_as_corrupt`: use `tiny_pdf`
  with a catalog `<< /Type /Catalog /Pages 2 0 R /Inkw_Doc 4 0 R >>`, a pages
  node, a page, and object 4 = `<< /Length -1 >>\nstream\nxx\nendstream`.
  Assert `inkwell_core::pdf::read_sidecar(&bytes)` returns
  `Ok(SidecarStatus::Corrupt(_))` (not a panic).

**Verify**: adversarial tests pass; full core suite passes.

### Step 3: Bounded predictor columns and object-stream header (items 3, 5)

- `xref.rs:381-389`: read `/Columns` through `file_usize(v, 4096)`; when it is
  `None` or `0`, return `Err(Error::Malformed("unsupported /Columns in stream predictor"))`.
- `unpredict_png`: no further change needed once `columns` is in `1..=4096`.
- `xref.rs:132-136`: read `/N` through `file_usize(v, data.len())`
  (default `0` when absent) and `/First` through `file_usize(v, data.len())`,
  returning `Err(Error::Malformed("object stream header is out of range"))`
  on `None`. Replace `first_off + rel` and `first_off + r` with
  `first_off.saturating_add(rel)` / `first_off.saturating_add(*r)` (the
  following `.min(data.len())` and `if start >= end { continue; }` then handle
  the rest).

Test: `a_huge_predictor_columns_value_is_an_error_not_an_allocation` — like
the xref-stream test in Step 2 but with a valid small `/Length 2`, no
`/Filter`, and `/DecodeParms << /Predictor 12 /Columns 4000000000 >>`; assert
`PdfFile::open(bytes).is_err()`. Add a second case with `/Columns -1`.

**Verify**: adversarial tests pass; full core suite passes.

### Step 4: Capped inflate (item 4)

Add to `xref.rs`:

```rust
/// Largest decoded xref or object stream accepted (real ones are far smaller).
pub const MAX_INDEX_STREAM_BYTES: usize = 64 << 20;
/// Largest decoded sidecar accepted (it carries embedded images).
pub const MAX_SIDECAR_BYTES: usize = 1 << 30;

/// Inflate `raw`, refusing to produce more than `limit` bytes.
pub(crate) fn inflate_capped(raw: &[u8], limit: usize) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::new();
    flate2::read::ZlibDecoder::new(raw)
        .take(limit as u64 + 1)
        .read_to_end(&mut out)
        .map_err(Error::Io)?;
    if out.len() > limit {
        return Err(Error::Malformed("compressed stream expands beyond the size limit"));
    }
    Ok(out)
}
```

Replace the two inflate blocks: `xref.rs:370-375` with
`inflate_capped(raw, MAX_INDEX_STREAM_BYTES)?` and `pdf.rs:1329-1333` with
`crate::xref::inflate_capped(raw, crate::xref::MAX_SIDECAR_BYTES)`.

Note the behaviour difference to check: the old code used
`flate2::write::ZlibDecoder` + `finish()`, which errors on a truncated zlib
stream. `read_to_end` on the read-side decoder also returns an error for a
truncated stream ("unexpected EOF" / corrupt deflate stream). The existing
suite must still pass; if a test that feeds a truncated stream now passes
where it used to fail (or the reverse), STOP.

Add a unit-test module at the bottom of `xref.rs`:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn deflate(data: &[u8]) -> Vec<u8> {
        let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        z.write_all(data).unwrap();
        z.finish().unwrap()
    }

    #[test]
    fn a_stream_that_inflates_past_the_limit_is_rejected() {
        let bomb = deflate(&vec![0u8; 100_000]);
        assert!(matches!(inflate_capped(&bomb, 99_999), Err(Error::Malformed(_))));
        assert_eq!(inflate_capped(&bomb, 100_000).unwrap().len(), 100_000);
    }

    #[test]
    fn file_declared_sizes_are_checked_not_cast() {
        assert_eq!(file_usize(-1, 10), None);
        assert_eq!(file_usize(11, 10), None);
        assert_eq!(file_usize(10, 10), Some(10));
    }
}
```

**Verify**: `cd inkwell && cargo test -p inkwell-core` → exit 0 including the
2 unit tests; xref-stream tests (`--test xref_streams`) still pass.

### Step 5: Refuse to write offsets that do not fit (item 6)

In `PdfFile::finish`'s xref-stream branch (`pdf.rs:~1110-1123`) the row
encoder truncates. `finish` returns `Vec<u8>`, not `Result`, and changing its
signature is out of proportion here. Instead widen the field when needed:
compute `let wide = offsets.values().any(|o| *o > u32::MAX as usize);` before
the loop; write each offset as 4 big-endian bytes when `!wide` and as 8
big-endian bytes (`(*off as u64).to_be_bytes()`) when `wide`; and emit
`/W [1 4 2]` or `/W [1 8 2]` to match. Find where `/W [1 4 2]` is written
(a few lines below the loop) and make it depend on `wide`.

No test is added for the wide case (it needs a 4 GiB buffer). The existing
golden and conformance suites cover the unchanged narrow case.

**Verify**: `cd inkwell && cargo test -p inkwell-core --test golden` → exit 0,
no golden changes; `--test xref_streams` passes.

### Step 6: Clock overflow and sidecar shape (items 7, 8)

- `doc.rs` `tick`: `self.clock = self.clock.saturating_add(1);`
- `doc.rs` `decode_stroke_clocks` (`doc.rs:874`): replace
  `cl as i64 + …` with `(cl as i64).saturating_add(…)`.
- `doc.rs` `decode_sidecar`, before the redistribution loop
  (`doc.rs:979-993`): when `counts` is non-empty, require
  `counts.len() == doc.sheets.len()` and, for each sheet `i`,
  `counts[i].len() == doc.sheets[i].layers.len()`; otherwise return
  `Err(SidecarError::StrokeCountMismatch { expected: total, found: strokes.len() })`.
  Compute `total` with `checked_add` (fold with `try_fold`), returning the
  same error on overflow. Keep accepting an empty `counts` when there are no
  strokes (old files).

Test in `tests/sync_meta.rs` or `tests/integration.rs` (wherever
`decode_sidecar` is already exercised): 
`a_sidecar_whose_stroke_counts_do_not_match_its_layers_is_corrupt_not_misfiled`
— encode a two-sheet document with one stroke on each sheet using
`inkwell_core::doc::encode_sidecar`, then edit the JSON skeleton inside the
buffer so `layer_stroke_counts` is `[[2]]` instead of `[[1],[1]]` (re-write
the 4-byte little-endian JSON length at offset 5 if the JSON length changes),
and assert `decode_sidecar` returns `Err`.

**Verify**: full core suite passes, including `--test roundtrip_prop` and
`--test sync_meta` (these prove normal documents still decode).

### Step 7: App — bounded sheet indexes (item 9)

In `inkwell-app/src-tauri/src/commands/mod.rs` add:

```rust
/// Sheet indexes arrive from the webview; the document grows to fit them, so
/// refuse absurd ones before touching it.
pub(super) const MAX_SHEET_INDEX: usize = 10_000;

fn check_sheet(sheet: usize) -> Result<(), String> {
    if sheet > MAX_SHEET_INDEX {
        return Err(format!("Sheet index {sheet} is out of range"));
    }
    Ok(())
}
```

Call `check_sheet(...)?` **before taking the `doc` lock** in `commit_stroke`,
and before any journalling in `journal_image_mutation` and
`journal_text_mutation` (for the upsert branches, on `img.sheet` / `t.sheet`).
In `apply_frontend_payload`, add the same pre-check loops for `images` and
`texts` that already exist for `strokes` (return `Err` before any list is
cleared), and switch the existing literal `10_000` checks in `ink.rs` to
`MAX_SHEET_INDEX`.

Test (in the `save_pipeline_tests` module in `save.rs`, which already builds an
`AppState`): `a_payload_with_an_absurd_sheet_index_is_refused_before_anything_is_cleared`
— put one stroke in the session document, call `apply_frontend_payload` with
one image whose `sheet` is `usize::MAX`, assert `Err` and that the document
still has its stroke.

**Verify**: `cargo test -p inkwell-app` → exit 0;
`cargo clippy -p inkwell-app --all-targets -- -D warnings` → zero warnings.

### Step 8: Full verification

Run every command in "Commands you will need". Update the test counts in
`AGENTS.md`.

## Test plan

New tests, all named after the defect:

- `tests/adversarial_security.rs`: helper sanity test + 5 hostile-file tests
  (Steps 1–3).
- `xref.rs` unit tests: 2 (Step 4).
- Sidecar shape test: 1 (Step 6).
- App: 1 (Step 7).

Before each fix, run its new test once and confirm it **fails or panics**
against the unfixed code (a test that passes before the fix proves nothing).
Record that in your report.

## Done criteria

- [ ] `cd inkwell && cargo test --workspace -- --test-threads=1` exits 0 with at least 9 new tests
- [ ] `cargo test -p inkwell-app` exits 0 with 1 new test
- [ ] Golden test exits 0 with no modified golden files
- [ ] Conformance suite exits 0 (strict if `qpdf` is available)
- [ ] `grep -n "as usize" inkwell/crates/inkwell-core/src/xref.rs | grep -c "as_int"` prints `0`
- [ ] `grep -n "flate2::write::ZlibDecoder" inkwell/crates/inkwell-core/src/xref.rs inkwell/crates/inkwell-core/src/pdf.rs` → no matches
- [ ] Both clippy commands report zero warnings
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

- The `tiny_pdf` sanity test cannot be made to pass (the reader needs
  something the helper does not produce) — report what `PdfFile::open` returns.
- A new hostile-file test passes **before** its fix is applied (the path this
  plan describes is not the one the bytes take).
- Any fixture in `inkwell/fixtures/` stops opening after a step: a limit is
  too tight for a real file. Report which fixture and which limit.
- The capped inflate changes the outcome of an existing test about truncated
  or corrupt streams.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Every new place that turns a number from the file into a length, offset or
  count must go through `file_usize` (or an equivalent checked conversion).
  Reviewers: search new parser code for `as usize`.
- The limits (`MAX_INDEX_STREAM_BYTES`, `MAX_SIDECAR_BYTES`, the 4096 column
  cap, the one-million page cap) are deliberately generous. If a real document
  hits one, raise the constant; do not remove the check.
- Not fixed here, recorded so nobody re-audits them:
  - The canvas tile loop in `pdf.rs:~905-908` iterates every tile in the
    bounding box of a canvas sheet's content; one object very far from the
    rest makes saves slow. Low likelihood today; revisit with the infinite
    canvas work.
  - Replaced objects are always written as generation 0 (`pdf.rs:1096`). Files
    whose catalog or page objects have a non-zero generation are rare; needs a
    real sample before changing the writer.
  - `recover_truncated` (`pdf.rs:1345-1351`) takes the last `%%EOF` bytes
    anywhere in the file, including inside binary stream data.
- Follow-up worth doing: `cargo-fuzz` targets for `PdfFile::open`,
  `read_sidecar` and `Wal::replay`, seeded from `inkwell/fixtures/`
  (plan 106, item B5).
