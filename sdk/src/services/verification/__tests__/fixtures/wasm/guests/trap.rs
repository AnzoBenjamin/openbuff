#![no_main]

#[unsafe(no_mangle)]
pub extern "C" fn run() -> i64 {
    core::arch::wasm32::unreachable()
}
