#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _ = inkwell_core::PdfFile::open(data.to_vec());
});
