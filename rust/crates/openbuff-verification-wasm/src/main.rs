//! Native `openbuff.wasm.core.v1` one-shot CLI. stdout is one JSON record.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use openbuff_verification_wasm::{
    ErrorCode, ExecutionConfig, ExecutionError, MAX_INPUT_BYTES, MAX_MODULE_BYTES, execute_verified,
};

#[derive(Default, Debug)]
struct Arguments {
    module: Option<PathBuf>,
    module_hash: Option<String>,
    fuel: Option<u64>,
    max_memory: Option<usize>,
    input: Option<PathBuf>,
    input_hash: Option<String>,
    interface: Option<String>,
}

fn main() -> ExitCode {
    match run_host() {
        Ok(value) => {
            let json = format!(
                "{{\"interfaceVersion\":\"openbuff.wasm.core.v1\",\"status\":\"success\",\"returnValue\":{value}}}"
            );
            emit_result(&json, ExitCode::SUCCESS)
        }
        Err(error) => {
            let code = error.code;
            let json = format!(
                "{{\"interfaceVersion\":\"openbuff.wasm.core.v1\",\"status\":\"error\",\"error\":{{\"code\":\"{:?}\",\"message\":\"{}\"}}}}",
                code,
                error.message(),
            );
            emit_result(&json, ExitCode::from(code.exit_code()))
        }
    }
}

fn emit_result(json: &str, result: ExitCode) -> ExitCode {
    // All messages are fixed; unlike a raw error/backtrace this is bounded.
    debug_assert!(json.len() <= 256);
    let _ = std::io::stdout()
        .lock()
        .write_all(format!("{json}\n").as_bytes());
    result
}

fn run_host() -> Result<i64, ExecutionError> {
    let args = parse_arguments(std::env::args_os().skip(1))?;
    if args.interface.as_deref() != Some("openbuff.wasm.core.v1") {
        return Err(ExecutionError::new(ErrorCode::UnsupportedInterface));
    }
    if args.input.is_some() != args.input_hash.is_some() {
        return Err(ExecutionError::new(ErrorCode::InvalidConfig));
    }
    let module_bytes = read_bounded(
        args.module.expect("required arguments checked by parser"),
        MAX_MODULE_BYTES,
    )?;
    let input = args
        .input
        .map(|path| read_bounded(path, MAX_INPUT_BYTES))
        .transpose()?;
    let config = ExecutionConfig {
        expected_module_sha256: args
            .module_hash
            .expect("required arguments checked by parser"),
        fuel: args.fuel.expect("required arguments checked by parser"),
        max_memory_bytes: args
            .max_memory
            .expect("required arguments checked by parser"),
        expected_input_sha256: args.input_hash,
    };
    execute_verified(&config, &module_bytes, input.as_deref())
}

/// Open only each host-selected path once; hash the same bytes that Wasmtime
/// later compiles. No path is passed to the guest or to Module::from_file.
fn read_bounded(path: PathBuf, limit: usize) -> Result<Vec<u8>, ExecutionError> {
    let file =
        std::fs::File::open(path).map_err(|_| ExecutionError::new(ErrorCode::ModuleReadError))?;
    let mut bytes = Vec::new();
    let extra = u64::try_from(limit).unwrap_or(u64::MAX).saturating_add(1);
    file.take(extra)
        .read_to_end(&mut bytes)
        .map_err(|_| ExecutionError::new(ErrorCode::ModuleReadError))?;
    if bytes.len() > limit {
        return Err(ExecutionError::new(ErrorCode::InputBounds));
    }
    Ok(bytes)
}

fn parse_arguments(
    arguments: impl IntoIterator<Item = OsString>,
) -> Result<Arguments, ExecutionError> {
    let mut parsed = Arguments::default();
    let mut arguments = arguments.into_iter();
    while let Some(flag) = arguments.next() {
        let flag = flag.into_string().map_err(|_| invalid())?;
        if flag.len() > 64 || !flag.starts_with("--") {
            return Err(invalid());
        }
        let value = arguments.next().ok_or_else(invalid)?;
        if value.len() > 4096 {
            return Err(invalid());
        }
        match flag.as_str() {
            "--module-file" => set_once(&mut parsed.module, PathBuf::from(value))?,
            "--module-sha256" => {
                let value = value.into_string().map_err(|_| invalid())?;
                set_once(&mut parsed.module_hash, digest(value)?)?;
            }
            "--fuel" => {
                let value = value.into_string().map_err(|_| invalid())?;
                set_once(&mut parsed.fuel, number(&value)?)?;
            }
            "--max-memory-bytes" => {
                let value = value.into_string().map_err(|_| invalid())?;
                set_once(&mut parsed.max_memory, number(&value)?)?;
            }
            "--input-file" => set_once(&mut parsed.input, PathBuf::from(value))?,
            "--input-sha256" => {
                let value = value.into_string().map_err(|_| invalid())?;
                set_once(&mut parsed.input_hash, digest(value)?)?;
            }
            "--interface-version" => {
                let value = value.into_string().map_err(|_| invalid())?;
                set_once(&mut parsed.interface, value)?;
            }
            _ => return Err(invalid()),
        }
    }
    if parsed.module.is_none()
        || parsed.module_hash.is_none()
        || parsed.fuel.is_none()
        || parsed.max_memory.is_none()
        || parsed.interface.is_none()
    {
        return Err(invalid());
    }
    Ok(parsed)
}

fn set_once<T>(slot: &mut Option<T>, value: T) -> Result<(), ExecutionError> {
    if slot.is_some() {
        return Err(invalid());
    }
    *slot = Some(value);
    Ok(())
}

fn number<T: std::str::FromStr>(value: &str) -> Result<T, ExecutionError> {
    if value.is_empty() || value.len() > 20 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid());
    }
    value.parse().map_err(|_| invalid())
}

fn digest(mut value: String) -> Result<String, ExecutionError> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    value.make_ascii_lowercase();
    Ok(value)
}

fn invalid() -> ExecutionError {
    ExecutionError::new(ErrorCode::InvalidConfig)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arguments(args: &[&str]) -> Result<Arguments, ExecutionError> {
        parse_arguments(args.iter().map(OsString::from))
    }

    #[test]
    fn unknown_duplicate_positional_and_partial_input_arguments_fail_closed() {
        for args in [
            vec!["--unknown", "value"],
            vec!["--fuel", "1", "--fuel", "1"],
            vec!["positional"],
            vec!["--input-file", "selected.bin"],
            vec!["--input-sha256", &"0".repeat(64)],
        ] {
            assert_eq!(arguments(&args).unwrap_err().code, ErrorCode::InvalidConfig);
        }
    }
}
