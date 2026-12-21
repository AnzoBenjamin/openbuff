#![no_main]

#[link(wasm_import_module = "openbuff.wasm.core.v1")]
unsafe extern "C" {
    fn input_len() -> i64;
    fn input_read(index: i64) -> i32;
}

#[unsafe(no_mangle)]
pub extern "C" fn run() -> i64 {
    let mut sum = 0i64;
    let mut index = 0i64;
    while index < unsafe { input_len() } {
        let byte = unsafe { input_read(index) };
        if byte < 0 {
            return -1;
        }
        sum += i64::from(byte);
        index += 1;
    }
    // Exercise an out-of-range read without exposing a pointer or allocation.
    if unsafe { input_read(input_len()) } == -1 {
        sum
    } else {
        -1
    }
}
