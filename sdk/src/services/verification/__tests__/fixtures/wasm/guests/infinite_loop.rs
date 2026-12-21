#![no_main]

#[unsafe(no_mangle)]
pub extern "C" fn run() -> i64 {
    loop {
        core::hint::spin_loop();
    }
}
