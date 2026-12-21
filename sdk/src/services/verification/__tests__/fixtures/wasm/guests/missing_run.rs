#![no_main]

#[unsafe(no_mangle)]
pub extern "C" fn not_run() -> i64 {
    0
}
