#![no_main]

#[unsafe(no_mangle)]
pub extern "C" fn run() -> i64 {
    // The engine runs this fixture with a budget of sixteen initial pages.
    // A denied grow is the standard deterministic WebAssembly -1 result.
    if core::arch::wasm32::memory_grow::<0>(1) == usize::MAX {
        -1
    } else {
        17
    }
}
