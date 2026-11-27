#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let dir = std::env::temp_dir();
    let path = dir.join("inkwell_fuzz_wal_replay.wal");
    if std::fs::write(&path, data).is_ok() {
        let _ = inkwell_core::wal::Wal::replay(&path);
    }
});
