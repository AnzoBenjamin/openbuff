# TV-02 qualified execution

## Model-free target discovery

`openbuff verify discover <relative-path> --operation <operation> [--cwd <root>] [--json]`
reports the registered owner, observed lockfiles and selected operation without
running a model, project tool or manifest command. On Linux, the host opens the
target and a bounded ancestor metadata inventory through the guarded project
reader. It refuses traversal, protected paths, symlinks and uncertain reads.
Other hosts report discovery unavailable. Discovery never establishes execution
coverage, gate credit, apply permission or publication approval.

JSON results set `executed` to `false` and coverage to `discovery-only`. Exit
codes are 0 for a selected owner, 2 for unavailable or unsupported discovery, 3
for ambiguous ownership, and 4 for invalid input or a guarded-path refusal.

Qualified execution is a host capability, not a profile name in a plan. The
caller constructs `createVerifiedNativeExecutionHost` (or
`createVerifiedWasmExecutionHost`) from an existing verified native installation,
clock calibration, and finite host action context. The SDK retains the registry
binding privately; a copied object, JSON descriptor, or adapter boolean cannot
replace it.

## Qualified paths

- **Linux x64 native:** the registered native monitor, `execve` target entry,
  private-user/PID/network namespaces, read-only input image, one private
  writable scratch, and the bounded native stdout/stderr sink. Required
  capabilities must be observed before target entry. A selected Landlock
  requirement fails closed; the exercised profile uses optional Landlock
  hardening, not a claim that it is available on this host.
- **Wasm:** the separately pinned `wasmtime =40.0.0` CLI
  (`crates/openbuff-verification-wasm`), `openbuff.wasm.core.v1`, a host-selected
  executable hash, exact source-relative module/input files and hashes, finite
  fuel/memory/output limits, and the two optional scalar input imports. It runs
  as the native target, so filesystem, network, environment, cancellation,
  deadline, output, and cleanup admission still apply. Ordinary
  `WebAssembly` instantiation is not this qualification profile.
- **macOS/Windows:** no qualified backend is advertised by the current Linux
  validation. The Seatbelt builder is a candidate only; Windows command
  construction explicitly refuses rather than substituting PowerShell. Native
  host registration refuses non-Linux hosts. They require a separately
  implemented and executed native backend acceptance run on those OSes.
- **External-preview/attach:** an approved target is required before the
  current explicit unregistered-profile refusal. Neither state is promoted to
  an execution receipt without a separately admitted target.

`createCompositeToolRunner` preserves its portable default. Calls requesting
`native-sandbox` or `wasm-sandbox` require the host-composed qualified runner
and declared inputs. The ordinary `runToolchainNode`/`runToolchainSync` paths
refuse a requested `native-exec` policy rather than dispatching it with Node.
A successful nonzero tool/guest outcome is not an engine failure; an incomplete,
truncated, cancelled, or unavailable execution cannot produce a property pass.

## Inputs, environment, cache, and observations

- Preparation hashes selected regular files into a private read-only snapshot.
  Aliases, traversal, symlinked sources, mutable file generations, known
  credential paths, and overlapping input/cache/scratch roots are refused.
  Setup reads do not execute a project command. Per-attempt writes go to a
  sibling private scratch and are removed before confirmed cleanup.
- Environments use host-excluded ambient variables, explicit benign overrides,
  canonical PATH entries, and private HOME/TMP/cache locations. Provider keys,
  arbitrary inherited variables, runtime loader overrides, and automatic `.env`
  loading are not admitted.
- A shared cache is optional, read-only, content-hashed, owner-bounded, and
  reverified before and after execution. A cache path, size limit, or arbitrary
  identity label is not an integrity proof. Cache or input drift makes the
  result ineligible. Scratch/cache artifacts are not automatically published.
- `QualifiedExecutionIdentity` records executable/argument/environment/input
  digests, optional cache and Wasm identity, and post-run source/tool checks.
  The native monitor supplies separately bounded byte outputs, truncation and
  completeness, target wait status, genuine process-namespace cleanup, and
  per-process CPU/RSS observations. Exit, property, and claim decisions remain
  distinct; TV-21's reducer—not an adapter or execution label—decides claims.
- Guest `memory-limit` applies to Wasm linear memory, not aggregate native
  process-memory containment, which remains unavailable and unadvertised.
  Determining startup duration or peak RSS observes a run, but is not a timing
  or resource-limit guarantee for arbitrary child trees.

`includeFiles` identities remain relative to the selected input root. The native
and Wasmtime test binaries are resolved from the checkout root, independently
of the test runner's working directory. TV-02's opt-in fixtures do not package
Wasmtime or add another native sidecar to the default SDK budget.

The repository `.node-version` remains the clean-install packaging gate. Local
SDK discovery additionally needs a Node exposing `registerHooks`. Selecting an
already-installed compatible runtime for that discovery does not establish
exact-pin packaging acceptance.

Measured in one actual Bun 1.4.4/Linux x64 cache-consumer fixture: cold
wall-clock **741.584445 ms**, warm **759.005157 ms**, with target peak RSS
**22,308 KiB** cold and **22,076 KiB** warm and equal output SHA-256. These are bounded example observations,
not CI timings, speedup claims, or cross-machine performance guarantees.

## Restricted Cargo compiler preparation

The internal host-only `prepareQualifiedCargoRecipe` increment admits one standalone,
dependency-free root library with a protected existing lockfile and conventional test
targets. It runs fixed offline/locked metadata and `cargo check --lib --tests` commands
through the registered executor. Selected Cargo/rustc hashes, host-target sysroot and
explicit runtime files are observed before and after execution. Only explicitly reviewed
`src/*.rs` paths are editable; the rest of the captured package is protected.

This is a conservative supported-source subset, not a general Rust parser or read tracer.
Compile-time include/env/path/assembly/visualizer and experimental-feature selector
tokens are refused even in strings/comments, including in fully materialized candidates.
The locally exercised compiler identity does not qualify other releases automatically.
Pure compiler-output decoding is nonauthoritative. Actual eligible execution and the
canonical reducer are required for a compiler claim. Test compilation is **not test
execution**. This increment grants no publication, live-write, full repair-workflow or
release acceptance authority; it does not seal compiler-child executables or certify
continuous runtime immutability.

The deny-network seccomp v2 filter adds anonymous Unix sequenced-packet pairs needed by
Rust's fork/exec error channel, not ordinary Unix sockets or datagram pairs. Deny-filter
hash mismatch refuses before prepare/entry; old deny artifacts must be rebuilt/reselected.
The inherit-filter bytes are unchanged. Compiler resource executions additionally select
ABI2 Landlock `REFER` for their **single private writable scratch directory**, allowing
intra-tree atomic rename/link. `/tmp`, `/dev`, inputs, runtimes and caches do not acquire
REFER. Both monitor and SDK require the exact fully enforced report before entry;
ABI1-only/unsupported/partial enforcement refuses this operation without a fallback.

Startup failure observations remain separate from target execution. The trusted waiter
can send a bounded, tuple-authenticated failure diagnostic; it cannot establish prepare,
commit or target entry. When no more specific cause survives, missing-target-wait notices
retain wrapper exit/signal and startup-phase observations. A wrapper's successful exit
is never a genuine target wait. Diagnostic delivery is best-effort within the existing
bounded control flush and cleanup window; missing reports stay unavailable/ineligible,
without automatic retries. The native integration lane changes only a fixture-owned
executable to check real checksum refusal, no target entry and confirmed cleanup.

The explicit compiler lane includes both native resource controls and the Cargo
compiler-positive/adversarial cases. Missing opt-in/tools or skipped cases make the
selected lane incomplete, never a successful release receipt:

```sh
cargo build --offline --locked --manifest-path rust/Cargo.toml -p openbuff-native
OPENBUFF_TEST_QUALIFIED_NATIVE=1 \
  bun --no-env-file --no-install scripts/verify-integration.ts \
  --profile qualified-cargo-compiler --json
```

## Validation commands

Build the pinned native engine and opt into its host-local Linux fixtures. No
command below auto-installs a toolchain; Wasmtime dependency preparation was
separately approved and its builds/tests thereafter use the reviewed cache
offline. `OPENBUFF_TEST_QUALIFIED_NATIVE=1` authorizes only repository fixture
child processes, never a remote provider, production installation, or real
credential.

```sh
cargo test --offline --locked --manifest-path rust/Cargo.toml \
  -p openbuff-verification-wasm
cargo test --offline --locked --manifest-path rust/Cargo.toml \
  -p openbuff-native exec::output::tests

OPENBUFF_TEST_QUALIFIED_NATIVE=1 \
  bun --no-env-file --no-install test --isolate \
  sdk/src/services/verification/__tests__/qualified-native.integration.test.ts \
  sdk/src/services/verification/__tests__/qualified-wasm.integration.test.ts \
  sdk/src/services/verification/__tests__/qualified-composite.test.ts \
  sdk/src/services/verification/__tests__/verification-service.test.ts

bun --no-env-file --no-install test --isolate \
  sdk/src/services/verification/__tests__/qualified-inputs.test.ts \
  sdk/src/services/verification/__tests__/qualified-executor.test.ts
```

The real Rust guest source, `.wasm` artifacts, selected input, and `SHA256SUMS`
live in `sdk/src/services/verification/__tests__/fixtures/wasm/`. Verification
uses no Python interpreter. Repeat runs cover byte-identical guest result JSON,
fuel/trap/memory/interface outcomes, forged host rejection, wrong hashes, and
complete process-scope cleanup. Full plan acceptance still requires qualified
macOS/Windows backends and their own on-platform canaries.
