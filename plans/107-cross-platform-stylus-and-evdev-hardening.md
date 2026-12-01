# Plan 107: Fix non-Linux compile break and Linux `POLLHUP` busy-spin in `stylus_linux.rs`

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03aff68..HEAD -- inkwell-app/src-tauri/src/stylus_linux.rs`
> If `stylus_linux.rs` changed since commit `03aff68`, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P0
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `03aff68`, 2026-12-01

## Why this matters

`inkwell-app/src-tauri/src/stylus_linux.rs` is compiled on every target OS (Linux, Windows, macOS), using `#[cfg(target_os = "linux")]` to gate Linux evdev implementation details and `#[cfg(not(target_os = "linux"))]` for a no-op `spawn_stylus_worker` stub. Right now it fails to compile on Windows and macOS because several Linux/Unix items (`std::os::unix::*`, `mod posix` with `extern "C" fn poll`, `sleep_interruptible` referencing Linux-gated `Duration`/`Ordering`/`thread::sleep`, unguarded `EV_SYN`/`SYN_DROPPED`, and the unit test calling `#[cfg(target_os = "linux")]`-gated `resolve_stylus_tool`) leak outside the `#[cfg(target_os = "linux")]` gate. On Linux, the `poll()` event loop also ignores `POLLERR | POLLHUP | POLLNVAL` and treats `Ok(0)` reads as transient, causing a 100% CPU busy-spin if a tablet disconnects mid-session.

## Current state

- `inkwell-app/src-tauri/src/stylus_linux.rs` — implements the Linux evdev stylus reader thread, device scoring/calibration helpers, and the non-Linux `spawn_stylus_worker` stub.
- Unconditional and mis-gated items (`inkwell-app/src-tauri/src/stylus_linux.rs:5-39`):

```rust
use serde::Serialize;
use tauri::ipc::Channel;

#[cfg(target_os = "linux")]
use std::fs::{self, OpenOptions};
#[cfg(target_os = "linux")]
use std::io::Read;
#[cfg(target_os = "linux")]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(not(target_os = "linux"))]
use std::os::unix::fs::OpenOptionsExt as _;
use std::os::unix::io::AsRawFd;

mod posix {
    #[repr(C)]
    pub struct PollFd {
        pub fd: i32,
        pub events: i16,
        pub revents: i16,
    }
    pub const POLLIN: i16 = 0x0001;
    pub const O_NONBLOCK: i32 = 0o4000;

    extern "C" {
        pub fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;
    }
}
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
#[cfg(target_os = "linux")]
use std::sync::atomic::Ordering;
#[cfg(target_os = "linux")]
use std::thread;
#[cfg(target_os = "linux")]
use std::time::Duration;
```

- `resolve_stylus_tool`, `sleep_interruptible`, `O_NONBLOCK`, and constants (`inkwell-app/src-tauri/src/stylus_linux.rs:100-126`):

```rust
#[cfg(target_os = "linux")]
const O_NONBLOCK: i32 = 0x800; // Linux O_NONBLOCK (octal 04000)

// Event constants
#[cfg(target_os = "linux")]
/// Combine independent rubber & barrel button flags into active stylus tool (`1 = pen, 2 = eraser`).
pub(crate) fn resolve_stylus_tool(rubber_active: bool, stylus1_active: bool, stylus2_active: bool) -> u8 {
    if rubber_active || stylus1_active || stylus2_active { 2 } else { 1 }
}

fn sleep_interruptible(is_running: &AtomicBool, dur: Duration) {
    let deadline = std::time::Instant::now() + dur;
    while is_running.load(Ordering::Relaxed) {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        thread::sleep((deadline - now).min(Duration::from_millis(200)));
    }
}

const EV_SYN: u16 = 0x00;
const SYN_DROPPED: u16 = 3;
```

- Poll loop (`inkwell-app/src-tauri/src/stylus_linux.rs:550-571`):

```rust
                while is_running.load(Ordering::Relaxed) {
                    let mut pfd = posix::PollFd { fd, events: posix::POLLIN, revents: 0 };
                    let rc = unsafe { posix::poll(&mut pfd, 1, 250) };
                    if rc == 0 {
                        continue;
                    }
                    if rc < 0 {
                        let err = std::io::Error::last_os_error();
                        if err.kind() == std::io::ErrorKind::Interrupted {
                            continue;
                        }
                        eprintln!("[inkwell/stylus] Poll error on {}: {err}. Rescanning devices...", dev.path);
                        active_device = None;
                        break;
                    }

                    let mut read_error = false;
                    loop {
                        match reader.read(&mut raw_buf) {
                            Ok(0) => break,
```

- Test calling `resolve_stylus_tool` without `#[cfg(target_os = "linux")]` (`inkwell-app/src-tauri/src/stylus_linux.rs:794-802`):

```rust
    #[test]
    fn stylus_tool_keeps_eraser_when_barrel_releases_while_rubber_active() {
        assert_eq!(resolve_stylus_tool(true, false, false), 2);
```

- Repo convention: pure math/classification helpers and their unit tests (`barrel_button_mask`, `normalize_abs_coord`, `normalize_tilt_deg`, `calibrate_tablet_pressure`) live outside `#[cfg(target_os = "linux")]` so every platform runs those tests, while evdev FFI (`ioctl`, `poll`, `OpenOptionsExt`, `AsRawFd`) stays strictly Linux-only. Clippy runs with `-D warnings` across `--all-targets`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Drift check | `git diff --stat 03aff68..HEAD -- inkwell-app/src-tauri/src/stylus_linux.rs` | empty output |
| App unit tests | `cargo test -p inkwell-app` | exit 0, all tests pass |
| App Clippy | `cargo clippy -p inkwell-app --all-targets -- -D warnings` | exit 0, zero warnings |
| Optional cross-check | `cargo check -p inkwell-app --target x86_64-pc-windows-gnu` (only if target installed) | exit 0 |

## Scope

**In scope** (the only files you should modify):
- `inkwell-app/src-tauri/src/stylus_linux.rs`

**Out of scope** (do NOT touch, even though they look related):
- `inkwell-app/src-tauri/src/main.rs` — public signature of `spawn_stylus_worker(Channel<StylusMessage>, Arc<AtomicBool>)` must remain unchanged.
- `inkwell-app/src/js/input/pointer-router.js` — frontend stylus event consumer; out of scope for this backend fix.

## Git workflow

- Work on a dedicated branch (e.g. `fix/107-stylus-cross-platform`) or follow operator instructions.
- Commit style: conventional commits, e.g. `fix(app): fix non-Linux compile errors and POLLHUP busy-spin in stylus_linux`.
- Do NOT push unless instructed by the operator.

## Steps

### Step 1: Isolate all Linux-only imports, `posix` FFI, and helpers under `#[cfg(target_os = "linux")]`

Edit `inkwell-app/src-tauri/src/stylus_linux.rs`:
1. Remove line 14–15 (`#[cfg(not(target_os = "linux"))] use std::os::unix::fs::OpenOptionsExt as _;`) and gate `use std::os::unix::io::AsRawFd;` with `#[cfg(target_os = "linux")]` (or move all Linux-only `use` items, `mod posix`, `struct InputEvent`, `struct InputAbsInfo`, `struct KernelTimespec`, `extern "C"`, ioctl/event constants, `sleep_interruptible`, `get_kernel_monotonic_us`, `discover_best_tablet`, and Linux `spawn_stylus_worker` into a cohesive `#[cfg(target_os = "linux")]` block or `mod linux_impl`).
2. Keep `NativeStylusSample`, `StylusMessage`, `resolve_stylus_tool`, `barrel_button_mask`, `normalize_abs_coord`, `normalize_tilt_deg`, `calibrate_tablet_pressure`, `is_non_stylus_device_name`, and `score_device_name` un-gated (cross-platform), removing `#[cfg(target_os = "linux")]` from `resolve_stylus_tool` so `stylus_tool_keeps_eraser_when_barrel_releases_while_rubber_active` compiles on Windows and macOS.
3. Deduplicate `O_NONBLOCK`: keep one `const O_NONBLOCK: i32 = 0o4000;` inside `mod posix` (using `posix::O_NONBLOCK` at the `OpenOptions` `.custom_flags(posix::O_NONBLOCK)` call site) and remove the redundant `const O_NONBLOCK: i32 = 0x800;`.
4. Ensure zero dead-code or unused-import warnings exist on BOTH `#[cfg(target_os = "linux")]` and `#[cfg(not(target_os = "linux"))]` (`crate::stylus_linux::NativeStylusSample` and `StylusMessage` are still exported cleanly).

**Verify**: `cargo clippy -p inkwell-app --all-targets -- -D warnings` → exit 0, zero warnings.

### Step 2: Handle `POLLERR | POLLHUP | POLLNVAL` and EOF (`Ok(0)`) cleanly in the Linux poll loop

1. In `#[cfg(target_os = "linux")] mod posix`, add:
   ```rust
   pub const POLLERR: i16 = 0x0008;
   pub const POLLHUP: i16 = 0x0010;
   pub const POLLNVAL: i16 = 0x0020;
   ```
   and a pure cross-platform helper (outside Linux-only `cfg` so tests run everywhere):
   ```rust
   pub(crate) fn poll_revents_disconnected(revents: i16) -> bool {
       const POLLERR: i16 = 0x0008;
       const POLLHUP: i16 = 0x0010;
       const POLLNVAL: i16 = 0x0020;
       (revents & (POLLERR | POLLHUP | POLLNVAL)) != 0
   }
   ```
   (or reference constants in `posix` cleanly without duplicating magic numbers if both stay clear).
2. In the `poll()` loop right after the `rc < 0` check:
   - If `poll_revents_disconnected(pfd.revents)` is `true` **and** `(pfd.revents & posix::POLLIN) == 0`, log `"[inkwell/stylus] Device {} disconnected (revents={:#x}). Rescanning devices..."`, set `active_device = None`, and `break` the outer polling loop.
   - Inside the inner `match reader.read(&mut raw_buf)` loop, distinguish clean `WouldBlock` (`Ok` loop exit only after reading events) from `Ok(0)` (EOF on evdev fd, meaning device unplugged): on `Ok(0)`, set `read_error = true; break;` (and if `(pfd.revents & (posix::POLLERR | posix::POLLHUP | posix::POLLNVAL)) != 0` after draining remaining data, also set `read_error = true;`), so `if read_error { active_device = None; break; }` clears `active_device` and drops back to device discovery instead of busy-spinning.

**Verify**: `cargo test -p inkwell-app && cargo clippy -p inkwell-app --all-targets -- -D warnings` → exit 0, all tests pass, zero warnings.

## Test plan

Add a unit test in `inkwell-app/src-tauri/src/stylus_linux.rs` inside `mod tests`:
- `poll_disconnect_helper_detects_hup_err_nval`: asserts `poll_revents_disconnected` returns `true` for `0x0008` (`POLLERR`), `0x0010` (`POLLHUP`), `0x0020` (`POLLNVAL`), and combined flags (`POLLIN | POLLHUP`), and `false` for `0` and `0x0001` (`POLLIN`).
- Model after `tilt_deg_and_barrel_mask_normalize_cleanly` at the bottom of `mod tests` in `stylus_linux.rs`.
- Run `cargo test -p inkwell-app` → all tests pass (79+ existing + 1 new).

## Done criteria

Machine-checkable. ALL must hold:

- [ ] `cargo test -p inkwell-app` exits 0 with all tests passing (including `poll_disconnect_helper_detects_hup_err_nval`)
- [ ] `cargo clippy -p inkwell-app --all-targets -- -D warnings` exits 0 with zero warnings
- [ ] `rg -n "std::os::unix" inkwell-app/src-tauri/src/stylus_linux.rs` shows every Unix import gated by `#[cfg(target_os = "linux")]`
- [ ] No `#[cfg(not(target_os = "linux"))]` block imports `std::os::unix::*`
- [ ] `mod posix` and `sleep_interruptible` are gated by `#[cfg(target_os = "linux")]`
- [ ] Only `inkwell-app/src-tauri/src/stylus_linux.rs` (and `plans/README.md`) is modified (`git status --short`)
- [ ] `plans/README.md` status row for Plan 107 updated to `DONE`

## STOP conditions

Stop and report back (do not improvise) if:

- The code at lines 8–39, 100–126, 550–571, or 738–802 of `stylus_linux.rs` does not match the excerpts above.
- Clippy or tests fail twice after a reasonable fix attempt.
- Fixing non-Linux compilation requires modifying `main.rs`, `Cargo.toml`, or any other file outside `stylus_linux.rs`.

## Maintenance notes

- CI `.github/workflows/build.yml` (`verify` and `build-windows` jobs) compiles `inkwell-app` on `windows-latest`, which validates the `#[cfg(not(target_os = "linux"))]` compilation path directly.
- When refactoring evdev code in `stylus_linux.rs`, keep device-agnostic helpers (`resolve_stylus_tool`, `barrel_button_mask`, `normalize_abs_coord`, `normalize_tilt_deg`, `calibrate_tablet_pressure`) outside `#[cfg(target_os = "linux")]` so unit tests continue executing on Windows/macOS runners too.
