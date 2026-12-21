# openbuff-verification-wasm (TV-02)

A one-shot native host for **deterministically executing a verified core Wasm
artifact**. This crate does not interpret Wasm through a custom JavaScript
engine, does not install an engine globally, and does not provide WASI or an
arbitrary host-import namespace.

- `rust/crates/openbuff-verification-wasm/src/lib.rs`: bounded hash verification and the testable Rust execution API.
- `rust/crates/openbuff-verification-wasm/src/main.rs`: strict host CLI and one bounded JSON result on its own stdout.
- `tests/engine.rs`: real engine and CLI tests, including `env_clear` children.
- `../../../sdk/src/services/verification/__tests__/fixtures/wasm/`:
  actual rustc-generated Wasm guests, binary input, and SHA-256 manifest.

## Pinned dependencies

```toml
wasmtime = { version = "=40.0.0", default-features = false,
             features = ["runtime", "cranelift", "std"] }
sha2 = { version = "=0.10.9", default-features = false }
```

The Wasmtime 40.0.0 source declares Rust 1.89; this workspace's Rust 1.100.0
toolchain built it successfully. Only synchronous Cranelift runtime support is
selected. Default features, WASI, async execution, caching, components,
parallel compilation, and threads are not enabled. Runtime GC, SIMD, relaxed
SIMD, bulk memory, extended constants, tail calls, memory64, multi-memory, and
custom page sizes are explicitly disabled. SIMD and relaxed-SIMD are excluded
to keep the initial scalar execution profile small.

The downloaded Wasmtime 40.0.0 `.crate` SHA-256 (also retained in
`rust/Cargo.lock`) is
`0d8038fc29ab714a96f20ed900295981aeffb9ccd2438a0fe82a751e51c3f282`.
The lockfile resolves 60 newly locked packages (including transitive,
target-specific packages); there is no Tokio or WASI runtime. Dependency
preparation and subsequent testing use a cleared environment. After the
reviewed cache is populated, all commands below can use `--offline`.

Workspace membership is already provided by `members = ["crates/*"]` in
`rust/Cargo.toml`; no additional registration line was needed.

## Interface `openbuff.wasm.core.v1`

The selected module must export exactly the entry signature below. Other exports
are allowed but are not invoked or treated as authority.

```wasm
(func (export "run") (result i64))
```

No WASI `_start`, arbitrary command, guest-selected output, or guest exit code is
supported. The returned i64 is a **value**, not a process status: returning 7 is
successful and the CLI exits 0. stdout contains only the host's JSON result.

A module may import these two optional functions only:

```wasm
(import "openbuff.wasm.core.v1" "input_len" (func (result i64)))
(import "openbuff.wasm.core.v1" "input_read" (func (param i64) (result i32)))
```

`input_len()` returns the length of the single host-selected, hash-verified byte
slice, or zero if absent. `input_read(index)` returns byte values 0–255, or -1
when negative/out-of-bounds. These imports do not accept a pointer, filename,
allocation, file descriptor, or other host capability. Every other import is
rejected after verified-byte compilation but **before instantiation**, including
raw filesystem, environment, network, clock, and randomness imports. An import
with a correct name but an incorrect signature is also rejected.

The normal compiled fixtures have a one-entry `funcref` table and 16 initial
64-KiB memory pages. The host permits one table, at most 16 entries, one
instance, and one 32-bit linear memory. Initial memory above the chosen budget
fails before instantiation. During execution `StoreLimits` rejects growth above
the budget; by the Wasm specification `memory.grow` then returns -1. No silent
increase, quota reset, or alternative execution path exists.

## Strict CLI and parent invocation

Every flag has a separate value and is permitted once. No positional arguments,
`--flag=value`, combined options, missing values, duplicates, or unknown options
are accepted. Flags and values are length-bounded. The digest options accept 64
hex characters and normalize ASCII case; the hash is always calculated by this
host from the original bytes. The module handle is opened and read once, then
the same bytes are hashed and compiled. Oversized and digest-mismatched files
are not executed. `fuel=0` is rejected as `InputBounds`, never counted as
verified execution.

The native parent must run **the actual binary as the executable**, not supply
it as `node`/`bun`/an interpreter's script argument. Invoke an absolute packaged
binary through the existing native `exec` sink using exactly these arguments
(order is not semantically significant, but fixed order is recommended):

```text
--module-file /absolute/verifier-selected/artifact.wasm
--module-sha256 <64 hex characters calculated from that artifact>
--fuel 100000
--max-memory-bytes 1048576
--interface-version openbuff.wasm.core.v1
```

For the supported input ABI, append both options together:

```text
--input-file /absolute/verifier-selected/input.bin
--input-sha256 <64 hex characters calculated from that input>
```

Bounds:

| Input                | Upper bound / requirement     |
| -------------------- | ----------------------------- |
| Module bytes         | 16 MiB                        |
| Selected input bytes | 64 KiB                        |
| Fuel                 | 1..=1,000,000,000             |
| Guest linear memory  | 1..=64 MiB                    |
| JSON stdout          | One line, less than 256 bytes |

The parent supplies the externally enforced native profile, timeout, bounded
output sink, module/input selection, and environment clearing (`env_clear` /
zero additional inherited credentials). No target or provider environment
variables are needed. The engine itself does not start children, background
threads, servers, or timing tasks. It has no retry/fallback; the parent must not
treat a refusal as a successful check. Compilation is not fuel-metered, so the
parent's overall native deadline is required as well as guest fuel.

Successful execution:

```json
{
  "interfaceVersion": "openbuff.wasm.core.v1",
  "status": "success",
  "returnValue": 136
}
```

Refusal/trap (example):

```json
{
  "interfaceVersion": "openbuff.wasm.core.v1",
  "status": "error",
  "error": {
    "code": "OutOfFuel",
    "message": "execution exhausted the configured fuel budget."
  }
}
```

The JSON `error.code` enum and process exit codes are the stable semantic
contract; fixed messages are diagnostic, not values for the parent to match on.
Successful and unsuccessful classifications do not depend on an ordinary guest
exit 7/nonzero convention, because no guest process is launched.

| JSON `error.code`      | CLI exit | Meaning                                                                      |
| ---------------------- | -------: | ---------------------------------------------------------------------------- |
| `InvalidConfig`        |        2 | Missing, duplicate, unknown, or malformed arguments/input pair.              |
| `HashMismatch`         |        2 | Original module or input bytes differ from the selected digest.              |
| `InputBounds`          |        2 | Oversized bytes, zero fuel, or a budget outside documented bounds.           |
| `ModuleReadError`      |        2 | A host-selected path cannot be opened/read; path details are redacted.       |
| `GuestTrap`            |        3 | A Wasm trap such as explicit `unreachable`.                                  |
| `OutOfFuel`            |        4 | The explicit fuel supply was exhausted, including before/during entry.       |
| `ResourceLimit`        |        5 | Guest memory allocation/access exceeded a configured resource bound.         |
| `UnsupportedInterface` |        6 | Wrong interface, signature, malformed/unsupported Wasm, or forbidden import. |

There are no guest strings, paths, provider diagnostics, raw Wasmtime
backtraces, elapsed-time fields, or target-generated outputs in JSON. Repetition
of exact module/input/fuel/memory configuration must produce byte-equal JSON
for successful results and stable classifications for failures. Tests cover
both identical artifacts and semantic-equivalent artifacts with a different
custom section and appropriate separately verified hash.

### Library API

`execute_verified(&ExecutionConfig, module_bytes, selected_input)` returns
`Result<i64, ExecutionError>`. `ExecutionConfig` carries the module SHA-256,
positive fuel, memory bytes, and optional input SHA-256. `input` and its expected
hash must both be present or absent. `ExecutionError.code` uses the same enum as
the CLI; `ExecutionError::message()` is bounded and fixed. Constants declare
all per-run limits, `INTERFACE_VERSION`, and `CORE_IMPORTS`. `sha256_hex`
calculates the host digest format. There are no wall-clock or asynchronous APIs.

## Fixtures and commands

The `.wasm` files are real outputs of the installed Rust 1.100.0 compiler, not
placeholder or JavaScript-generated substitutes. Their source and byte hashes
are pinned under the dedicated fixture directory. `input_sum.wasm` uses the two
safe imports and `forbidden_wasi.wasm` demonstrates pre-instantiation refusal.
Pure fixtures only perform the operation documented in their names. The binary
input is `openbuff`, NUL, `0x01`, `0xff`; the fixture sums its bytes to 1109.

From the Rust workspace root, with pre-populated reviewed caches:

```sh
cargo test -p openbuff-verification-wasm --locked --offline
cargo check --workspace --all-targets --locked --offline
cargo fmt --package openbuff-verification-wasm -- --check
```

Verify the committed real guests and input:

```sh
cd sdk/src/services/verification/__tests__/fixtures/wasm
sha256sum -c SHA256SUMS
```

To rebuild offline with the already installed Rust cross target (no engine or
Cargo installation required):

```sh
sdk/src/services/verification/__tests__/fixtures/wasm/build-guests.sh \
  /path/to/selected/rustc
```

The script has one positional compiler path, invokes compilation synchronously,
and rebuilds `SHA256SUMS`; checked-in bytes, not compiler source text, are the
execution fixtures. Inspect/verify any regenerated bytes before use. It makes no
network access and does not use a WASI sysroot.

## Scope and limitations

This is a bounded execution engine, not a privilege boundary. The initial
profile does not support arbitrary WASI Rust `main` programs, components,
sockets, stdin, files discovered by the guest, clocks, guest output streams,
exceptions, SIMD, or asynchronous host functions. The host's memory cap applies
to guest linear memory; compilation and Wasmtime native bookkeeping remain
under the parent's native process resource limits. Determinism is specified for
an identical selected environment and pinned engine, not as a semantic verifier
for arbitrary guest logic. The host has no authority to turn a nonzero i64 into
a failure or claim that successful execution proves unrelated target/toolchain
behavior. Parent packaging/integration remains outside this crate. This crate
does not modify the existing openbuff-native 32 MiB admission constraint.
