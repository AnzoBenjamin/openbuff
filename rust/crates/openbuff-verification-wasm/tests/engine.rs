use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use openbuff_verification_wasm::{
    ErrorCode, ExecutionConfig, ExecutionError, MAX_INPUT_BYTES, MAX_MODULE_BYTES,
    execute_verified, sha256_hex,
};

const FIXTURES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../sdk/src/services/verification/__tests__/fixtures/wasm"
);

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(Path::new(FIXTURES).join("modules").join(name))
        .expect("checked-in Rust Wasm fixture")
}

fn config(module: &[u8]) -> ExecutionConfig {
    ExecutionConfig {
        expected_module_sha256: sha256_hex(module),
        fuel: 100_000,
        max_memory_bytes: 16 * 65_536,
        expected_input_sha256: None,
    }
}

fn execute(name: &str) -> Result<i64, ExecutionError> {
    let module = fixture(name);
    execute_verified(&config(&module), &module, None)
}

#[test]
fn arithmetic_and_seven_are_successful_values_not_process_exit_codes() {
    assert_eq!(execute("arithmetic.wasm"), Ok(136));
    assert_eq!(execute("return_seven.wasm"), Ok(7));
}

#[test]
fn traps_loops_and_out_of_bounds_memory_have_distinct_bounded_failures() {
    assert_eq!(
        execute("trap.wasm"),
        Err(ExecutionError::new(ErrorCode::GuestTrap))
    );
    assert_eq!(
        execute("infinite_loop.wasm"),
        Err(ExecutionError::new(ErrorCode::OutOfFuel))
    );
    assert_eq!(
        execute("memory_oob.wasm"),
        Err(ExecutionError::new(ErrorCode::ResourceLimit))
    );
}

#[test]
fn memory_growth_is_bounded_and_spec_compliant() {
    // The actual rustc fixture declares one 64KiB stack page and attempts
    assert_eq!(execute("memory_growth.wasm"), Ok(-1));
    let module = fixture("memory_growth.wasm");
    let mut request = config(&module);
    request.max_memory_bytes = 65_535;
    assert_eq!(
        execute_verified(&request, &module, None),
        Err(ExecutionError::new(ErrorCode::ResourceLimit))
    );
}

#[test]
fn wasi_and_missing_run_are_refused_without_calling_guest_code() {
    assert_eq!(
        execute("forbidden_wasi.wasm"),
        Err(ExecutionError::new(ErrorCode::UnsupportedInterface))
    );
    assert_eq!(
        execute("missing_run.wasm"),
        Err(ExecutionError::new(ErrorCode::UnsupportedInterface))
    );
}

#[test]
fn mistyped_input_import_is_refused_before_instantiation() {
    let mut module = fixture("input_sum.wasm");
    // Verified against build-guests.sh: second type changes (i64)->i32 into i64.
    assert_eq!(module[19], 0x7f);
    module[19] = 0x7e;
    let mut request = config(&module);
    request.expected_input_sha256 = Some(sha256_hex(&[]));
    assert_eq!(
        execute_verified(&request, &module, Some(&[])),
        Err(ExecutionError::new(ErrorCode::UnsupportedInterface))
    );
}

#[test]
fn wrong_module_or_input_hash_never_reaches_execution() {
    let module = fixture("arithmetic.wasm");
    let mut request = config(&module);
    request.expected_module_sha256 = sha256_hex(b"different");
    assert_eq!(
        execute_verified(&request, &module, None),
        Err(ExecutionError::new(ErrorCode::HashMismatch))
    );

    let input_module = fixture("input_sum.wasm");
    let mut input_request = config(&input_module);
    input_request.expected_input_sha256 = Some(sha256_hex(b"different"));
    assert_eq!(
        execute_verified(&input_request, &input_module, Some(b"actual")),
        Err(ExecutionError::new(ErrorCode::HashMismatch))
    );
}

#[test]
fn host_selected_input_is_deterministic_and_does_not_copy_guest_memory() {
    let module = fixture("input_sum.wasm");
    let input = std::fs::read(Path::new(FIXTURES).join("input.bin")).unwrap();
    assert_eq!(input, b"openbuff\0\x01\xff");
    let mut request = config(&module);
    request.expected_input_sha256 = Some(sha256_hex(&input));
    for _ in 0..3 {
        assert_eq!(execute_verified(&request, &module, Some(&input)), Ok(1109));
    }
}

#[test]
fn empty_verified_input_is_supported() {
    let module = fixture("input_sum.wasm");
    let mut request = config(&module);
    request.expected_input_sha256 = Some(sha256_hex(&[]));
    assert_eq!(execute_verified(&request, &module, Some(&[])), Ok(0));
}

#[test]
fn equivalent_module_bytes_and_repeated_execution_are_identical() {
    let original = fixture("arithmetic.wasm");
    let mut equivalent = original.clone();
    // A custom section is semantically inert: name "fixture", one zero data byte.
    equivalent.extend_from_slice(b"\0\x09\x07fixture\0");
    for _ in 0..3 {
        assert_eq!(
            execute_verified(&config(&original), &original, None),
            Ok(136)
        );
        assert_eq!(
            execute_verified(&config(&equivalent), &equivalent, None),
            Ok(136)
        );
    }
}

#[test]
fn module_input_and_budget_boundaries_fail_closed() {
    let module = fixture("arithmetic.wasm");
    let oversized = vec![0u8; MAX_MODULE_BYTES + 1];
    assert_eq!(
        execute_verified(&config(&oversized), &oversized, None),
        Err(ExecutionError::new(ErrorCode::InputBounds))
    );
    let mut request = config(&module);
    request.expected_input_sha256 = Some(sha256_hex(&[]));
    assert_eq!(
        execute_verified(&request, &module, Some(&vec![0; MAX_INPUT_BYTES + 1])),
        Err(ExecutionError::new(ErrorCode::InputBounds))
    );
    request.expected_input_sha256 = None;
    for fuel in [0, 1_000_000_001, u64::MAX] {
        request.fuel = fuel;
        assert_eq!(
            execute_verified(&request, &module, None),
            Err(ExecutionError::new(ErrorCode::InputBounds))
        );
    }
    request.fuel = 100_000;
    for memory in [0, 64 * 1024 * 1024 + 1, usize::MAX] {
        request.max_memory_bytes = memory;
        assert_eq!(
            execute_verified(&request, &module, None),
            Err(ExecutionError::new(ErrorCode::InputBounds))
        );
    }
}

#[test]
fn invalid_verified_wasm_is_an_interface_refusal_not_success() {
    assert_eq!(
        execute_verified(&config(b"not Wasm"), b"not Wasm", None),
        Err(ExecutionError::new(ErrorCode::UnsupportedInterface))
    );
}

#[derive(Default)]
struct CommandArguments {
    module: PathBuf,
    module_hash: String,
    fuel: u64,
    memory: usize,
    input: Option<(PathBuf, String)>,
    interface: String,
    extra: Vec<String>,
}

fn command_arguments(module: PathBuf, module_hash: String) -> CommandArguments {
    CommandArguments {
        module,
        module_hash,
        fuel: 100_000,
        memory: 16 * 65_536,
        interface: "openbuff.wasm.core.v1".to_owned(),
        ..CommandArguments::default()
    }
}

#[derive(Debug, PartialEq, Eq)]
struct CliResult {
    code: i32,
    stdout: String,
}

fn cli(arguments: &CommandArguments) -> CliResult {
    let mut command = Command::new(env!("CARGO_BIN_EXE_openbuff-verification-wasm"));
    command.env_clear().args([
        std::ffi::OsStr::new("--module-file"),
        arguments.module.as_os_str(),
        std::ffi::OsStr::new("--module-sha256"),
        std::ffi::OsStr::new(&arguments.module_hash),
        std::ffi::OsStr::new("--fuel"),
        std::ffi::OsStr::new(&arguments.fuel.to_string()),
        std::ffi::OsStr::new("--max-memory-bytes"),
        std::ffi::OsStr::new(&arguments.memory.to_string()),
        std::ffi::OsStr::new("--interface-version"),
        std::ffi::OsStr::new(&arguments.interface),
    ]);
    if let Some((path, digest)) = &arguments.input {
        command.args([
            std::ffi::OsStr::new("--input-file"),
            path.as_os_str(),
            std::ffi::OsStr::new("--input-sha256"),
            std::ffi::OsStr::new(digest),
        ]);
    }
    command.args(&arguments.extra);
    let output = command
        .output()
        .expect("native engine process must wait for completion");
    assert!(output.stderr.len() <= 4096);
    assert!(output.stdout.len() <= 256, "one fixed bounded JSON result");
    assert!(output.stderr.is_empty(), "unexpected raw engine diagnostic");
    CliResult {
        code: output
            .status
            .code()
            .expect("native process completed or trapped normally"),
        stdout: String::from_utf8(output.stdout).expect("host-owned JSON is ASCII"),
    }
}

fn fixture_arguments(name: &str) -> CommandArguments {
    let path = Path::new(FIXTURES).join("modules").join(name);
    let module = std::fs::read(&path).unwrap();
    command_arguments(path, sha256_hex(&module))
}

fn error(code: ErrorCode) -> CliResult {
    CliResult {
        code: i32::from(code.exit_code()),
        stdout: format!(
            "{{\"interfaceVersion\":\"openbuff.wasm.core.v1\",\"status\":\"error\",\"error\":{{\"code\":\"{code:?}\",\"message\":\"{}\"}}}}\n",
            ExecutionError::new(code).message(),
        ),
    }
}

#[test]
fn real_cli_replays_byte_equal_json_and_preserves_seven_as_a_value() {
    let args = fixture_arguments("arithmetic.wasm");
    let expected = CliResult {
        code: 0,
        stdout: "{\"interfaceVersion\":\"openbuff.wasm.core.v1\",\"status\":\"success\",\"returnValue\":136}\n".to_owned(),
    };
    assert_eq!(cli(&args), expected);
    assert_eq!(cli(&args), expected);

    let directory = TestDirectory::new();
    let equivalent_path = directory.join("equivalent.wasm");
    let mut equivalent = fixture("arithmetic.wasm");
    equivalent.extend_from_slice(b"\0\x09\x07fixture\0");
    std::fs::write(&equivalent_path, &equivalent).unwrap();
    let equivalent_args = command_arguments(equivalent_path, sha256_hex(&equivalent));
    assert_eq!(cli(&equivalent_args), expected);
    assert_eq!(cli(&equivalent_args), expected);

    let seven = cli(&fixture_arguments("return_seven.wasm"));
    assert_eq!(seven.code, 0);
    assert!(seven.stdout.contains("\"returnValue\":7"));
}

#[test]
fn real_cli_emits_distinct_nonpassing_results() {
    for (name, code) in [
        ("trap.wasm", ErrorCode::GuestTrap),
        ("infinite_loop.wasm", ErrorCode::OutOfFuel),
        ("memory_oob.wasm", ErrorCode::ResourceLimit),
        ("forbidden_wasi.wasm", ErrorCode::UnsupportedInterface),
        ("missing_run.wasm", ErrorCode::UnsupportedInterface),
    ] {
        assert_eq!(cli(&fixture_arguments(name)), error(code), "fixture {name}");
        assert_eq!(
            cli(&fixture_arguments(name)),
            error(code),
            "stable fixture {name}"
        );
    }
}

#[test]
fn real_cli_verifies_input_bytes_before_execution() {
    let mut args = fixture_arguments("input_sum.wasm");
    let path = Path::new(FIXTURES).join("input.bin");
    let input = std::fs::read(&path).unwrap();
    args.input = Some((path, sha256_hex(&input)));
    let expected = CliResult {
        code: 0,
        stdout: "{\"interfaceVersion\":\"openbuff.wasm.core.v1\",\"status\":\"success\",\"returnValue\":1109}\n".to_owned(),
    };
    assert_eq!(cli(&args), expected);
    assert_eq!(cli(&args), expected);
    args.input.as_mut().unwrap().1 = sha256_hex(b"drifted");
    assert_eq!(cli(&args), error(ErrorCode::HashMismatch));
}

#[test]
fn real_cli_wrong_hash_and_zero_fuel_are_refusals() {
    let mut args = fixture_arguments("arithmetic.wasm");
    args.module_hash = sha256_hex(b"different");
    assert_eq!(cli(&args), error(ErrorCode::HashMismatch));
    let mut args = fixture_arguments("arithmetic.wasm");
    args.fuel = 0;
    assert_eq!(cli(&args), error(ErrorCode::InputBounds));
}

#[test]
fn real_cli_size_and_argument_refusals_do_not_emit_passing_json() {
    let directory = TestDirectory::new();
    let large = directory.join("oversized.wasm");
    let bytes = vec![0u8; MAX_MODULE_BYTES + 1];
    std::fs::write(&large, &bytes).unwrap();
    let args = command_arguments(large, sha256_hex(&bytes));
    assert_eq!(cli(&args), error(ErrorCode::InputBounds));

    for extra in [
        vec!["--unknown".to_owned(), "value".to_owned()],
        vec!["--fuel".to_owned(), "100000".to_owned()],
        vec!["--input-file".to_owned(), "selected.bin".to_owned()],
    ] {
        let mut args = fixture_arguments("arithmetic.wasm");
        args.extra = extra;
        assert_eq!(cli(&args), error(ErrorCode::InvalidConfig));
    }
    let mut args = fixture_arguments("arithmetic.wasm");
    args.interface = "openbuff.wasm.core.v0".to_owned();
    assert_eq!(cli(&args), error(ErrorCode::UnsupportedInterface));
}

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "openbuff-tv02-wasm-test-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed),
        ));
        std::fs::create_dir(&path).expect("isolated CLI test directory");
        Self(path)
    }

    fn join(&self, file: &str) -> PathBuf {
        self.0.join(file)
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).expect("completed CLI test leaves no children or files");
    }
}
