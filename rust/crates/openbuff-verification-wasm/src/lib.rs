//! Bounded, hash-gated execution of the `openbuff.wasm.core.v1` interface.
//!
//! This crate deliberately has no WASI, network, environment, clock, or
//! randomness integration. Its host input is a verified byte slice, not a name
//! a guest can resolve or open. Host-native limits and compilation time remain
//! the responsibility of the native parent process.

use std::sync::Arc;

use sha2::{Digest, Sha256};
use wasmtime::{
    Config, Engine, ExternType, FuncType, Linker, Module, ResourceLimiter, Store, StoreLimits,
    StoreLimitsBuilder, Trap, ValType,
};

pub const INTERFACE_VERSION: &str = "openbuff.wasm.core.v1";
pub const MAX_MODULE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_INPUT_BYTES: usize = 64 * 1024;
pub const MAX_MEMORY_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_FUEL: u64 = 1_000_000_000;

/// All budgets and digest expectations for one verifier-owned execution.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecutionConfig {
    pub expected_module_sha256: String,
    /// Must be positive. A zero-fuel run is not an execution proof.
    pub fuel: u64,
    /// Maximum guest linear-memory bytes, excluding host/Wasmtime overhead.
    pub max_memory_bytes: usize,
    /// Expected digest of `selected_input`; both must be present or absent.
    pub expected_input_sha256: Option<String>,
}

/// Stable semantic classifications. No guest-controlled diagnostics are exposed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    InvalidConfig,
    HashMismatch,
    InputBounds,
    UnsupportedInterface,
    OutOfFuel,
    GuestTrap,
    ResourceLimit,
    ModuleReadError,
}

impl ErrorCode {
    fn message(self) -> &'static str {
        match self {
            Self::InvalidConfig => "the execution arguments are missing, duplicated, or invalid.",
            Self::HashMismatch => "a selected file does not match its expected SHA-256.",
            Self::InputBounds => "a selected module, input, or budget exceeds its bound.",
            Self::UnsupportedInterface => "the module does not satisfy openbuff.wasm.core.v1.",
            Self::OutOfFuel => "execution exhausted the configured fuel budget.",
            Self::GuestTrap => "the guest trapped during execution.",
            Self::ResourceLimit => "the guest exceeded a configured resource limit.",
            Self::ModuleReadError => "a host-selected file could not be read.",
        }
    }

    /// CLI error exit codes; success always exits 0, including return value 7.
    pub fn exit_code(self) -> u8 {
        match self {
            Self::InvalidConfig
            | Self::HashMismatch
            | Self::InputBounds
            | Self::ModuleReadError => 2,
            Self::GuestTrap => 3,
            Self::OutOfFuel => 4,
            Self::ResourceLimit => 5,
            Self::UnsupportedInterface => 6,
        }
    }
}

/// A structured failure suitable for the native host sink. It never contains
/// paths, OS error text, Wasmtime backtraces, or guest-provided strings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecutionError {
    pub code: ErrorCode,
}

impl ExecutionError {
    pub const fn new(code: ErrorCode) -> Self {
        Self { code }
    }

    pub fn message(&self) -> &'static str {
        self.code.message()
    }
}

/// The only guest ABI. Imports other than these two optional functions are
/// rejected after verification and compilation but before instantiation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CoreImport {
    InputLength,
    InputByte,
}

impl CoreImport {
    pub const fn name(&self) -> &'static str {
        match self {
            Self::InputLength => "input_len",
            Self::InputByte => "input_read",
        }
    }

    fn matches_type(&self, ty: &FuncType) -> bool {
        match self {
            Self::InputLength => signature(ty, &[], &[ValType::I64]),
            Self::InputByte => signature(ty, &[ValType::I64], &[ValType::I32]),
        }
    }
}

pub const CORE_IMPORTS: &[CoreImport] = &[CoreImport::InputLength, CoreImport::InputByte];

/// Compute the lowercase digest for a module or selected input configuration.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut output = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(output, "{byte:02x}");
    }
    output
}

/// Verify the exact selected bytes first, then synchronously compile and run.
///
/// There is no timeout, cache, retry, async host, or alternate execution path.
/// `memory.grow` returns the standard deterministic `-1` when the memory limit
/// denies it. Zero fuel is always rejected before an `Engine` is constructed.
pub fn execute_verified(
    config: &ExecutionConfig,
    module_bytes: &[u8],
    selected_input: Option<&[u8]>,
) -> Result<i64, ExecutionError> {
    if config.expected_input_sha256.is_some() != selected_input.is_some() {
        return Err(ExecutionError::new(ErrorCode::InvalidConfig));
    }
    if config.fuel == 0
        || config.fuel > MAX_FUEL
        || config.max_memory_bytes == 0
        || config.max_memory_bytes > MAX_MEMORY_BYTES
    {
        return Err(ExecutionError::new(ErrorCode::InputBounds));
    }
    if module_bytes.len() > MAX_MODULE_BYTES
        || selected_input.is_some_and(|bytes| bytes.len() > MAX_INPUT_BYTES)
    {
        return Err(ExecutionError::new(ErrorCode::InputBounds));
    }
    verify_digest(&config.expected_module_sha256, module_bytes)?;
    if let Some(expected) = &config.expected_input_sha256 {
        verify_digest(expected, selected_input.unwrap_or_default())?;
    }

    let engine = configured_engine()?;
    let module = Module::new(&engine, module_bytes)
        .map_err(|_| ExecutionError::new(ErrorCode::UnsupportedInterface))?;
    validate_interface(&module)?;

    let module_memory_bytes = initial_memory_bytes(&module).try_fold(0usize, |total, pages| {
        let bytes = pages.checked_mul(65_536)?;
        total.checked_add(bytes)
    });
    if module_memory_bytes.is_none_or(|bytes| bytes > config.max_memory_bytes) {
        return Err(ExecutionError::new(ErrorCode::ResourceLimit));
    }

    let input: Arc<[u8]> = Arc::from(selected_input.unwrap_or_default());
    let limits = StoreLimitsBuilder::new()
        .memory_size(config.max_memory_bytes)
        .memories(1)
        .tables(1)
        // rustc's minimal core guest reserves a one-entry call_indirect table.
        .table_elements(16)
        .instances(1)
        .trap_on_grow_failure(false)
        .build();
    let mut store = Store::new(&engine, HostState { limits });
    store.limiter(|state| state);
    store
        .set_fuel(config.fuel)
        .map_err(|_| ExecutionError::new(ErrorCode::UnsupportedInterface))?;

    let mut linker = Linker::new(&engine);
    linker
        .func_wrap(INTERFACE_VERSION, "input_len", {
            let input = Arc::clone(&input);
            move || -> i64 { input.len() as i64 }
        })
        .map_err(|_| ExecutionError::new(ErrorCode::UnsupportedInterface))?;
    linker
        .func_wrap(INTERFACE_VERSION, "input_read", {
            move |index: i64| -> i32 {
                usize::try_from(index)
                    .ok()
                    .and_then(|index| input.get(index))
                    .map_or(-1, |byte| i32::from(*byte))
            }
        })
        .map_err(|_| ExecutionError::new(ErrorCode::UnsupportedInterface))?;

    let instance = linker
        .instantiate(&mut store, &module)
        .map_err(classify_runtime_error)?;
    let run = instance
        .get_typed_func::<(), i64>(&mut store, "run")
        .map_err(|_| ExecutionError::new(ErrorCode::UnsupportedInterface))?;
    run.call(&mut store, ()).map_err(classify_runtime_error)
}

fn verify_digest(expected: &str, bytes: &[u8]) -> Result<(), ExecutionError> {
    if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ExecutionError::new(ErrorCode::InvalidConfig));
    }
    let mut expected_bytes = [0u8; 32];
    for (index, byte) in expected_bytes.iter_mut().enumerate() {
        let pair = expected
            .get(index * 2..index * 2 + 2)
            .ok_or_else(|| ExecutionError::new(ErrorCode::InvalidConfig))?;
        *byte = u8::from_str_radix(pair, 16)
            .map_err(|_| ExecutionError::new(ErrorCode::InvalidConfig))?;
    }
    if Sha256::digest(bytes).as_slice() != expected_bytes {
        return Err(ExecutionError::new(ErrorCode::HashMismatch));
    }
    Ok(())
}

fn configured_engine() -> Result<Engine, ExecutionError> {
    let mut config = Config::new();
    config
        .consume_fuel(true)
        .debug_info(false)
        .wasm_backtrace(false)
        .wasm_backtrace_details(wasmtime::WasmBacktraceDetails::Disable)
        // Keep the initial profile to scalar, 32-bit, single-memory core Wasm.
        .wasm_simd(false)
        .wasm_relaxed_simd(false)
        // GC/ref types with storage are compiled out by disabling Cargo `gc`.
        .wasm_custom_page_sizes(false)
        .wasm_bulk_memory(false)
        .wasm_extended_const(false)
        .wasm_tail_call(false)
        .wasm_memory64(false)
        .wasm_multi_memory(false);
    Engine::new(&config).map_err(|_| ExecutionError::new(ErrorCode::UnsupportedInterface))
}

fn validate_interface(module: &Module) -> Result<(), ExecutionError> {
    for import in module.imports() {
        let ExternType::Func(ty) = import.ty() else {
            return Err(ExecutionError::new(ErrorCode::UnsupportedInterface));
        };
        let supported = import.module() == INTERFACE_VERSION
            && CORE_IMPORTS
                .iter()
                .any(|candidate| candidate.name() == import.name() && candidate.matches_type(&ty));
        if !supported {
            return Err(ExecutionError::new(ErrorCode::UnsupportedInterface));
        }
    }
    match module.get_export("run") {
        Some(ExternType::Func(ty)) if signature(&ty, &[], &[ValType::I64]) => Ok(()),
        _ => Err(ExecutionError::new(ErrorCode::UnsupportedInterface)),
    }
}

fn signature(ty: &FuncType, parameters: &[ValType], results: &[ValType]) -> bool {
    ty.params().len() == parameters.len()
        && ty
            .params()
            .zip(parameters)
            .all(|(found, expected)| same_scalar_type(&found, expected))
        && ty.results().len() == results.len()
        && ty
            .results()
            .zip(results)
            .all(|(found, expected)| same_scalar_type(&found, expected))
}

fn same_scalar_type(found: &ValType, expected: &ValType) -> bool {
    matches!(
        (found, expected),
        (ValType::I64, ValType::I64) | (ValType::I32, ValType::I32)
    )
}

/// One 32-bit memory is permitted. Limit its initial allocation synchronously;
fn initial_memory_bytes(module: &Module) -> impl Iterator<Item = usize> {
    module.exports().filter_map(|export| match export.ty() {
        ExternType::Memory(ty) => usize::try_from(ty.minimum()).ok(),
        _ => None,
    })
}

struct HostState {
    limits: StoreLimits,
}

// StoreLimits supplies the actual quota. Runtime denial intentionally
// retains the standard memory.grow = -1 ABI.
impl ResourceLimiter for HostState {
    fn memory_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        self.limits.memory_growing(current, desired, maximum)
    }

    fn table_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        self.limits.table_growing(current, desired, maximum)
    }

    fn instances(&self) -> usize {
        self.limits.instances()
    }

    fn tables(&self) -> usize {
        self.limits.tables()
    }

    fn memories(&self) -> usize {
        self.limits.memories()
    }
}

fn classify_runtime_error(error: wasmtime::Error) -> ExecutionError {
    // Signal-based memory faults wrap the typed Trap in context. Pinned
    // Wasmtime 40.0.0 documents root_cause() for the actual Wasm trap; never
    // parse its display string or expose its backtrace/address details.
    let code = match error.root_cause().downcast_ref::<Trap>() {
        Some(Trap::OutOfFuel) => ErrorCode::OutOfFuel,
        Some(Trap::MemoryOutOfBounds) => ErrorCode::ResourceLimit,
        Some(_) => ErrorCode::GuestTrap,
        // Do not guess that a native resource or security failure was a trap
        // or spent the complete fuel budget. Fail closed and retry-free.
        None => ErrorCode::ResourceLimit,
    };
    ExecutionError::new(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_test_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn zero_fuel_is_rejected_before_hashing_or_engine_creation() {
        let config = ExecutionConfig {
            expected_module_sha256: "not a digest".to_owned(),
            fuel: 0,
            max_memory_bytes: 65_536,
            expected_input_sha256: None,
        };
        assert_eq!(
            execute_verified(&config, b"not Wasm", None),
            Err(ExecutionError::new(ErrorCode::InputBounds))
        );
    }
}
