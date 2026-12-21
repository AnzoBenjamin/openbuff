#![no_main]

#[unsafe(no_mangle)]
pub extern "C" fn run() -> i64 {
    let mut sum = 0i64;
    for value in 1..=16 {
        sum += value;
    }
    sum
}
