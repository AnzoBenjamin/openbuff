#![no_main]

#[link(wasm_import_module = "wasi_snapshot_preview1")]
unsafe extern "C" {
    fn fd_write(fd: i32, iovs: i32, iovs_len: i32, written: i32) -> i32;
}

#[unsafe(no_mangle)]
pub extern "C" fn run() -> i64 {
    // Validation must reject this before a host implementation is searched for.
    i64::from(unsafe { fd_write(1, 0, 0, 0) })
}
