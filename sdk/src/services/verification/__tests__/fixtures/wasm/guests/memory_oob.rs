#![no_main]

#[unsafe(no_mangle)]
pub extern "C" fn run() -> i64 {
    // This address is beyond the fixture's initial linear-memory allocation.
    i64::from(unsafe { core::ptr::read_volatile(0x4000_0000usize as *const u8) })
}
