# Testing

English | [简体中文](testing.zh-CN.md)

- Prefer dependency injection over module mocking; define contracts in `common/src/types/contracts/`.
- Use `spyOn()` only for globals / legacy seams.
- Avoid `mock.module()` for functions; use `@codebuff/common/testing/mock-modules.ts` helpers for constants only.

SDK terminal branch-control tests read their input tables from `sdk/src/__tests__/fixtures/`. Execution branch fixtures keep captures in memory during normal tests. Set `B19_TOOLCHAIN_BRANCH_EVIDENCE_DIR`, `B19_SDK_SUPERVISION_EVIDENCE_DIR`, or `B19_TERMINAL_BRANCH_R3_EVIDENCE_DIR` to an owned roadmap capture directory to retain receipts.

## Running per-package scripts with bun

`bun --cwd <pkg> run <script>` does NOT execute the script — it silently prints
the script list of the root package and exits 0, which makes it dangerously
easy to think typecheck/test passed when nothing ran. Use one of these instead:

- `cd <pkg> && bun run <script>` (recommended for ad-hoc / scripted basher use)
- `bun --filter=@codebuff/<pkg> run <script>` (workspace-aware)
- `bun --filter='*' run <script>` (every workspace)

This applies to `typecheck`, `test`, `build`, etc.

CLI hook testing note: React 19 + Bun + RTL `renderHook()` is unreliable; prefer integration tests via components for hook behavior.

## Test-infra notes (bun)

- **Render-path cost checks use paired samples.** The layout benchmark warms all
  implementations, calibrates batches to at least 5 ms, and rotates measurement
  order. It reports median ratios but gates the conservative lower bound from
  nine paired samples against the existing 2x/4x limits. Noisy comparisons are
  remeasured together; the bounded benchmark cases have a 20-second budget for
  loaded runners. Wrap-pass and allocation invariants remain deterministic.

- **Code-map packaging tests need built grammars.** CI builds the SDK before
  the code-map suite and sets `CODEBUFF_WASM_DIR` to the generated grammar
  directory so each isolated test worker can load every advertised language.
  GDScript comes from the checksum-pinned repair source rather than an installed
  dependency.
  From the repository root, reproduce that prerequisite and suite with:

  ```bash
  (cd sdk && bun run build)
  CODEBUFF_WASM_DIR="$PWD/sdk/dist/wasm" bun test --isolate packages/code-map
  ```

- **Qualified verification fixtures.** See [toolchain-qualified-execution](toolchain-qualified-execution.md)
  for the explicit native/Wasmtime host fixtures, input/cache constraints,
  required trusted artifacts, and platform-specific support boundaries.
  These tests are opt-in because they launch real isolated child processes;
  they do not install toolchains, contact providers, or read ambient credentials.

- **Pinned Bun and OpenTUI runtime.** Development and CI use Bun 1.4.4
  with OpenTUI 0.9.9. The runtime pin lives in `.bun-version`, workspace
  manifests and CI setup steps. OpenTUI 0.9.9 requires Bun >= 1.3.14;
  the old Bun 1.3.5 renderer-test workaround is no longer compatible.
  Keep the native asset preload and test isolation when running individual
  renderer suites:

  ```bash
  cd cli && bun test --preload ./scripts/preload-opentui.ts --isolate <test-files>
  ```

  Check `bun --version` before reproducing CI failures. Older Bun 1.3.x
  releases had FFI/TDZ initialization failures (oven-sh/bun#30651 and
  oven-sh/bun#30717); use the current pin rather than downgrading OpenTUI tests.

- **Run the exact CI discovery+invocation before pushing.** `bun test --isolate`
  does NOT give each file its own process — files share a pool of worker processes,
  so which files cohabit a module registry depends on the machine's core count and
  cross-file mock-leak scheduling differs between machines. Local isolated-file or
  small-pair runs cannot prove CI-schedule correctness, so run CI's own discovery
  and invocation locally first:

  ```bash
  cd cli && bun run test
  ```

  The runner applies the empty-list guard and binds the installed OpenTUI
  native asset before module mocks load. It also seeds `OTUI_ASSET_ROOT` in the
  parent environment so Bun's reused isolated workers avoid the asynchronous
  native-package default-export initialization race. No dependency files are patched.

  This matches the test discovery command in `.github/workflows/ci.yml` exactly
  (it collects both `*.test.ts` and `*.test.tsx`, excluding
  `*.integration.test.ts`).

  Keep per-package `test` scripts on documented `bun test` options only:
  `cli`'s script is `bun run scripts/run-cli-tests.ts`, which reproduces this CI
  discovery exactly (`--isolate` over the same `*.test.ts`/`*.test.tsx` set,
  excluding `*.integration.test.ts`) and then runs `bun test` over that list, so
  `bun run test` at the repo root cannot diverge from the schedule documented
  here. `packages/indexer` adds just `--isolate`.

  Discovery lives in that bun-run TypeScript script rather than a
  `find | sort | tr` pipeline because `engines` declares bun only: the package
  test entry point must not require an undeclared POSIX userland that nothing
  pins or locks. It walks the tree with `node:fs` and fails loudly instead of
  silently degrading:
  - an empty discovery throws `No test files found in cli ...` and exits 1,
    matching CI's empty-glob policy, instead of expanding to nothing and
    degenerating into bare `bun test` (the stalled invocation described below);
  - an unreadable directory throws naming the path, so a partial list can never
    report a vacuous green;
  - the sorted file list and the `--isolate` invocation are pinned by
    `cli/src/__tests__/run-cli-tests.test.ts`.

  The `*.integration.test.ts` exclusion is load-bearing, not cosmetic, but it is
  **not** the cause of the stall described below: those suites drive a real tmux
  server, so with one installed but no server running they fail rather than
  skip (measured: 18 failures when they are included). Any other package adding
  a custom `test` script owes the same empty-list guard and fail-loud discovery.

  A bare `cd cli && bun test` is **not** equivalent and reliably stalls. The
  cause is cross-file cohabitation in bun's default (non-isolated) mode, not the
  integration suites — `--isolate` is what fixes it, and the integration
  exclusion is independent of the stall. Measured on a 12-core box, stopping at
  a hard kill and recording where each run died:

  | invocation                                       | result                                    |
  | ------------------------------------------------ | ----------------------------------------- |
  | bare `bun test`                                  | stalled, killed at 300s (no summary)      |
  | all suites, integration excluded, no `--isolate` | stalled, killed at 200s                   |
  | all 39 `*.test.tsx` suites alone, no `--isolate` | **pass**, 477 tests, 2.8s                 |
  | one `.tsx` suite alone (`single-block-markdown`) | **pass**, 3 tests, 1.3s                   |
  | all suites + integration, `--isolate`            | completes, 100s (18 integration failures) |

  Each stalled run died inside the same `src/components/__tests__/*.test.tsx`
  section, and every `.tsx` file passes alone and as a group. So the deadlock
  needs the tsx render suites to be loaded into a registry that non-tsx suites
  have already populated with module mocks — the OpenTUI FFI renderer cannot
  then initialise and its progress bar keeps the process alive forever without
  ever printing a summary. Consequences worth keeping in mind:
  - Do not "fix" a stall by deleting or excluding tsx suites: they are all
    green in isolation. Add `--isolate` instead.
  - A stall is an **absence** of output, not a failure message, so it is easy
    to mistake for a slow suite. Run suspicious invocations under a hard
    `timeout` and treat a missing `Ran N tests` line as a stall.
  - Wrapping a stalled run in `timeout` does not kill the `bun` child by itself;
    kill the process group (`setsid`, or `pkill -f 'bun test'`) or an orphaned
    runner will keep burning a core and make every later measurement look worse.

  `--parallel=<n>` does exist (`bun test --help`, bun >= 1.3.14) and implies
  `--isolate`, but do not adopt it for a package script: it pins the worker
  count to the local core count, which is precisely what decides cross-file
  `mock.module` leakage (see below), so a local green would stop being
  readable against CI's schedule.

- **`mock.module` hygiene.** Prefer `spyOn(ns, 'fn')` + `mock.restore()` over
  `mock.module`. If `mock.module` is required:
  - Capture the real module BEFORE registering, as a plain-object snapshot:
    `const real = { ...(await import('spec')) }` — the module namespace is a live
    binding that `mock.module` patches in place, so a static namespace import is
    not a safe capture.
  - Spread the captured exports in the factory, and make every override
    delegate-unless-armed (armed flag set in `beforeEach`, cleared in `afterAll`).
    A registry-wide override that replaces exports unconditionally leaks into
    sibling suites.
  - Never capture the real module via `createRequire` — it bridges the CJS/ESM
    registries and can busy-spin sibling suites.

  The shared helpers `mockModule()` / `clearMockedModules()` from
  `@codebuff/common/testing/mock-modules` have a sharp resolution contract:
  `modulePath` is resolved relative to `common/src/testing/mock-modules.ts`
  ITSELF, not the calling test file, so caller-relative paths throw 'Cannot
  find module'. Only use them for specifiers resolvable from common/src/testing
  (existing consumers use bare package names).

  `createRequire` captures have one sanctioned exception: when a workspace
  package's ESM `import` condition resolves to a build artifact that may be
  stale or broken under `bun test` (e.g. `@openbuff/sdk` resolves to the sdk
  package's dist bundle output, not its source),
  capture the real exports via `createRequire` (the `require` condition),
  spread them EAGERLY into the factory, and never read the capture lazily —
  lazy delegation through a require-captured binding is the CJS/ESM bridge
  trap itself (the guard's first check).

  Restore factories must also spread:
  `mock.module(spec, () => ({ ...realSnapshot }))` — a factory returning the
  snapshot directly contains no spread and is flagged as a full replacement.
  Before pushing, run `bun --cwd=scripts run guard:mock-module` (wired into
  check:ci-local Step F); it flags lazy live-binding delegation and first-party
  full-replacement factories (exempt with a `mock-module-guard: intentional
full replacement` comment).

- **OAuth callback tests use per-test ports.** `setChatGptOAuthRedirectUriForTests()`
  (`cli/src/utils/chatgpt-oauth.ts`) redirects the callback server to a unique
  per-test port; production keeps the provider-registered fixed port (1455). Do
  not re-add fixed-port bind assumptions in new OAuth tests.

## Opt-in Linux plan terminal enforcement

The ordinary SDK schedule excludes integration files and never provisions a
native sandbox. A local Linux x64 GNU control can explicitly select an existing
trusted native ELF and installed bubblewrap:

```sh
OPENBUFF_TEST_PLAN_NATIVE=1 \
OPENBUFF_TEST_NATIVE_ARTIFACT="$PWD/rust/target/release/openbuff-native" \
bun --no-env-file --no-install test --isolate \
  ./sdk/src/__tests__/plan-terminal-native.integration.test.ts
```

The fixture refuses a missing artifact selection. It uses owned temporary
project/config directories, verifies the selected executable identities,
exercises direct and child-agent plan commands plus a detached background job,
and checks actual host-write and TCP/Unix-socket denials. Private sandbox
scratch writes remain allowed. A paired execute command proves host writes and
its inherited loopback networking still work. Provider fetches are forbidden,
and `HOME` is not reassigned. The fixture does not install or download tools.

Optionally set `OPENBUFF_TEST_PLAN_NATIVE_EVIDENCE_DIR` to a new absolute owned
directory to retain its JSON result, native entry facts and cleanup observations.
Without the explicit opt-in/platform cell, the test is skipped; that is not OS
execution credit. This fixture proves selected local behavior, not release
provenance, cross-platform support or formal roadmap acceptance.

## Offline shipped lifecycle

On Linux with Bun, `ip` and working Bubblewrap namespaces, regenerate the
bundled agents and run the scripted Base2 chain with no non-loopback egress:

```sh
bun --no-env-file --no-install run ./cli/scripts/prebuild-agents.ts
bash scripts/run-offline-base2.sh
```

The fixture checks scoped edits and named Bun cases, independent review of
exact file bytes, and an approved Execute Plan checkpoint on the same run.
The Execute Plan control crosses a real semantic-compaction boundary and
recalls the exact archived result after restart. The concurrent control holds
two editor replies, cancels one owner, and proves the other still validates
and finishes without carrying the cancelled run's effects.
The SDK verifier adds the extracted ESM lane with `--require-packed-lifecycle`.
An additional installed-Cargo control is explicit, not a universal compiler
prerequisite for the existing lifecycle lane:

```sh
bash scripts/run-offline-base2.sh --cargo
# Build/pack/extract locally and exercise the same 24 cases:
bun --no-env-file --no-install sdk/scripts/verify.ts --require-packed-cargo-lifecycle
```

The Cargo option requires `cargo` and `cargo-clippy` in the sandbox's system
PATH and refuses missing tools. It exercises a nested crate's clipped clippy
failure, exact diagnostic write scope, correlated repair and fresh hooks/review,
a source-cited no-op with no rerun, and an actual denied root-source write.
The protected Cargo test executes only after the repair. These are ordinary live
hooks, not qualified candidate/runtime-test evidence. The extracted lane uses
existing workspace dependency links and remains separate from clean installed
consumer and release acceptance. Every selected case must run without skips.

The CLI release lane instead accepts an exact built Linux x64 tarball:

```sh
bun --no-env-file --no-install test/fixtures/body/cli-release-candidate.ts \
  /path/to/openbuff-linux-x64.tar.gz <built-version>
```

The CLI fixture requires matching help/version/code-map assets, a validated
scoped edit, and failures for missing hooks or an unroutable editor. It uses
no workspace profile or installed CLI and does not publish. The SDK release
also checks a clean, newly installed consumer on pinned Node. To verify a
retained candidate from a prepared cache (read-only):

```sh
bun --no-env-file --no-install sdk/scripts/verify-installed.ts \
  --candidate-dir <absolute-owned-candidate-dir> --sha256 <verified-sha256> \
  --require-pinned-node --npm-cache <absolute-cache-dir>
```

Use `--fetch-locked-cache` instead of `--npm-cache` for explicit setup from
the official registry's integrity-pinned tarballs. Both lanes run
`npm ci --offline --ignore-scripts` in a private consumer with workspace links
and ancestor search paths excluded. A build-only or workspace-linked pass
cannot substitute for the installed receipt. The verifiers refuse if a
required artifact, lock, runtime or sandbox is unavailable.

## Workspace orchestration acceptance

Run the owned Linux tmux/Unix socket fixtures after building the SDK. The
fixtures use private temporary profiles and loopback-only providers. Exercise
chat-first startup, draft-preserving session navigation, linked read-only
recovery, two named workers and live tool progress, exact approval return,
and separate Worktree and process cleanup. Navigation must not send a prompt:

```bash
(cd sdk && bun run build)
cd cli
bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate \
  ./src/__tests__/managed-workers.integration.test.ts \
  ./src/__tests__/workspace-navigation.integration.test.ts \
  ./src/__tests__/workspace-service.integration.test.ts
```

Set `OPENBUFF_MANAGED_TERMINAL_EVIDENCE` to a new file in an owned directory
when retaining structured receipts and narrow/wide terminal captures. The
fixture refuses to overwrite it. These checks do not validate supported
platforms other than the Linux test host and do not replay managed work.

For the Workspace **Needs attention** section, run the native renderer and
projection regressions directly:

```bash
cd cli
bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate \
  ./src/components/__tests__/workspace-screen.test.tsx \
  ./src/utils/__tests__/workspace-navigation.test.ts
```

At 60×18, check that waiting, blocked and interrupted current sessions and
failed or cleanup-unconfirmed managed runs use their existing row identities.
The fixture checks that movement only selects, last-seen sources are labeled,
and Enter opens the exact session or inspects the exact available worker
capture. A vanished selection never opens a neighboring row.

### Guarded Git actions in Changes

On supported local Linux, macOS, and Windows checkouts, run the real temporary repository tests plus the mounted confirmation panels:

```bash
cd cli
bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate \
  ./src/workspace/__tests__/workspace-git-index.test.ts \
  ./src/workspace/__tests__/workspace-git-discard.test.ts \
  ./src/workspace/__tests__/workspace-git-commit.test.ts \
  ./src/components/workspace/__tests__/workspace-git-action-panel.test.tsx \
  ./src/components/workspace/__tests__/repository-browser-screen.test.tsx
```

The mutation fixtures use owned disposable checkouts. They inspect the actual index, branch and worktree, not just displayed status. Discard needs private preimage storage and the selected mutation authority's pre-publication checks. Staged commit needs the admitted local execution path and refuses unsupported hook/signing policies. Neither operation is implied by opening a preview or restarting the CLI.

The native matrix additionally runs `cli/scripts/verify-git-platform.ts` and uploads **`git-platform-<os>`** separately from the editor receipt. The verifier fails on the wrong OS or any refused/missing success case. It checks whole-file, hunk and line stage/unstage, stale and locked-index refusal, exact staged commit, discard and private recovery, and stale-postimage refusal. To run it from the repository root, pass a new evidence file on the current host:

```bash
bun --no-env-file --no-install cli/scripts/verify-git-platform.ts <new-receipt.json>
```

The CI matrix sets `OPENBUFF_GIT_EXPECT_PLATFORM` explicitly; only receipts from the corresponding host and submitted source count toward platform acceptance.

## Editor workspace acceptance

The Files editor has a separate bounded text engine, ranged read-only documents,
versioned language adapter, multi-file buffer proposals, and private recovery.
Run focused checks with the native preload:

```bash
cd cli
bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate \
  src/editor src/workspace src/components/workspace src/__tests__/workspace-shell-chat.test.tsx
```

The ordinary schedule skips the real native-daemon integration unless its
binary is explicitly selected. Build the current service before selecting it:

```bash
(cd rust && cargo build --release -p openbuff-native)
OPENBUFF_TEST_AUTHORITY_BINARY="$PWD/rust/target/release/openbuff-native" \
bun --no-env-file --no-install test --isolate \
  cli/src/editor/__tests__/editor-native-authority.integration.test.ts
```

This uses owned temporary files and checks actual source bytes/mode, stale-save
refusal and separate create/move/delete operations. A protocol fixture alone is
not real-daemon credit. Recovery crash tests kill an owned child after its
synchronous acknowledgement and enumerate the retained draft after restart.
The platform CI matrix runs these focused boundaries and the actual-host receipt
on Linux, macOS and Windows. The verifier checks its expected host identity and
fails on platform mismatch; a receipt from Linux cannot stand in for a different
runner. Current implementation uses descriptor-backed Linux recovery, verified
POSIX permissions/no-follow paths on macOS, owner-private Windows DACLs and
local NTFS/ReFS handle-based workspace reads. Windows UNC/network reads are
refused. The Rust repository daemon supports local Windows named pipes under
`\\.\pipe\openbuff-authority-<name>` with a protected current-user DACL and
client-SID checks. It uses Windows file IDs, retained parent handles, exact
content bases and journaled create/replace/delete sequences. Mutating file
snapshots include the full owner/group/DACL/SACL descriptor and integrity/audit
metadata; moves copy that metadata from the exact leased source deletion in the
same group. The current native mutation capability requires `SeSecurityPrivilege`
already assigned to the process token. It enables that existing privilege without
elevation and refuses before publication when complete security cannot be read
or preserved. Windows mutation tests require this capability and fail if absent,
rather than returning early and claiming execution credit. Restart rollback
only touches owned postimages; foreign replacements remain unresolved. These
are recoverable groups, with no atomic multi-file or power-loss namespace
claim. Windows Git landing/snapshot publication and nonempty POSIX transaction
imports remain explicitly unavailable. macOS native grouped file transactions
use held directory descriptors, exclusive renames and metadata-preserving
replacements (including ACLs and bounded extended attributes/resource forks);
selecting an unsupported authority operation on any platform still never falls
back to a different writer. Check
CI's per-platform evidence artifacts before claiming platform parity. Local
Linux evidence does not certify hosted macOS/Windows execution.

P1–P3 completion is recorded in
[the native acceptance evidence](../.agents/sessions/fresh-workspaces/evidence/native-platform-acceptance.json).
It maps the original observation, navigation, editing/recovery and language gates
to their suites and successful native runner receipts. The initial P1–P3
macOS receipt used cooperative CAS before native macOS file transactions landed;
subsequent `editor-platform` runs build and execute `openbuff-native` on Linux,
macOS, and Windows.
These package gates permit negotiated TS/native authority and explicit refusal
of unsupported selected operations. They do not require Windows Git publication
or populated POSIX migration imports;
those remain separate backend compatibility work.

To reproduce the Linux platform receipt locally, use a new evidence path:

```bash
bun --no-env-file --no-install cli/scripts/verify-editor-platform.ts \
  /tmp/editor-platform-linux.json
```

The hosted job also runs the selected editor/workspace/native fake-server test
list on each OS after installing pinned Bun/Node and building the SDK. The
actual macOS and Windows outcomes are only established by those runner receipts;
configuration of a CI matrix alone is not acceptance evidence.

The Linux, macOS, and Windows `editor-platform` jobs also build `openbuff-native`,
run its OS-specific Rust library tests, and execute the real daemon through the
SDK and editor. To reproduce against a current Linux or macOS binary:

```bash
OPENBUFF_TEST_AUTHORITY_BINARY="$PWD/rust/target/release/openbuff-native" \
bun --no-env-file --no-install test --isolate \
  common/src/util/__tests__/repository-authority-endpoint.test.ts \
  sdk/src/__tests__/native-authority-platform.integration.test.ts \
  cli/src/editor/__tests__/editor-native-authority.integration.test.ts
```

Use the native `.exe` on Windows. The fixture selects a fresh local named pipe
there, and verifies protocol refusal, duplicate owner refusal, grouped bytes,
stale-basis rejection, daemon loss and restart. A Windows target compile check
on Linux establishes compilation only; the Windows job must execute these cases.

Reproduce independent real-file memory/latency measurements with
`bun cli/scripts/benchmark-workspace-documents.ts`; inspect its flags before
selecting fixture cells. Checked-in receipts under
`.agents/sessions/fresh-workspaces/evidence/` describe fixture allocation,
cache budgets, timings and measurement limitations.

## Fresh Workspaces acceptance

The [Linux working-tree receipt](./design/cli-overhaul/FRESH-WORKSPACES-LINUX.json) identifies the source digests and artifacts for its recorded snapshot. It is historical evidence and does not certify later working-tree changes or hosted cross-platform runs.

The saved-view process restart fixture verifies that private checkpoints restore the composer draft, attachments, editor tabs, split, cursor and disk-conflict state without submitting a request:

```sh
cd cli
bun --no-env-file --no-install test --timeout 30000 \
  --preload ./scripts/preload-opentui.ts --isolate \
  ./src/__tests__/workspace-views.integration.test.ts
```

From the repository root, run `bash cli/scripts/test-workspace-ssh.sh` for source or pass an absolute compiled CLI path as the first argument. It requires Linux with OpenSSH client and server, permission to bind loopback, a local account eligible for public-key login, Python 3, Git, tmux and Bun. The fixture uses disposable host/client keys, a private profile and its own tmux servers. It checks pin and grant refusal, actual Files, Changes, Agents, Jobs and terminal control frames, a blocked rival, explicit detach, abrupt client loss, recovery, root substitution refusal and normal host exit. It requires no external provider.

Run the performance checks separately on an idle machine with at least 2 GiB of temporary space and 101,000 available inodes.

```sh
cd cli
NODE_ENV=development OPENBUFF_WORKSPACE_BENCHMARKS=1 bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate -t 'workspace mounted input|long-line viewport editing|workspace document and inventory budget' ./src/__tests__/workspace-shell-chat.test.tsx ./src/components/workspace/__tests__/editor-pane.test.tsx ./src/workspace/__tests__/workspace-benchmarks.test.ts
```

The OpenTUI test checks each selected row after keyboard input with and without incoming agent and log updates. Report p95 over 40 frames per condition. The document tests use separate processes and physically written files. Report first window, cold seek, indexed seek, full search and sampled RSS independently. Single file runs cannot establish a latency distribution.

### Five-developer trial

Use the same terminal, theme, dimensions and short orientation for both builds. Record exact build IDs separately. From the repository root, create a private score sheet once and a new fixture for each participant and version.

```sh
bun cli/scripts/workspace-study.ts template /tmp/workspace-study.json
bun cli/scripts/workspace-study.ts fixture
OPENBUFF_CONFIG_DIR="<profile>" OPENBUFF_PROVIDER_CONFIG="<profile>/openbuff.json" <binary> --cwd "<root>" --continue study
bun cli/scripts/workspace-study.ts score /tmp/workspace-study.json
```

Use the printed profile and root for that run. The sheet alternates baseline and candidate order for P1–P5. Before timing, the facilitator should attach a harmless selection, enter an unsent draft and move its cursor to the middle. Show both builds the same orientation covering navigation, Back and how to identify current source. Never send a prompt. Reset the draft and attachment before each task as needed.

1. Open the cited line in `queue.ts`, report the current delay and return. The saved answer is stale.
2. Attach only the delay line to the existing draft.
3. Inspect the changed files and prepare a change request for the worker count without sending it.
4. Stage only the retry edit. Verify `git diff --cached` excludes the neighboring delay change.
5. Return to the draft and insert a character at the original cursor. Verify existing text and attachment survive.
6. Find the next of two unresolved review notes without resolving it or starting work.

For all 60 rows record positive elapsed seconds, correctness, help, wrong-target action, draft loss and attachment loss. Include failed attempts. Store no participant names, project content or prompts. The scorer rejects missing, duplicate and out-of-order assignments. Each candidate task needs four of five correct unaided completions within 30 seconds and zero wrong-target actions or losses across the candidate. Compare the two reports separately before making any speed claim. Remove each disposable fixture after checking it.

## Coding harness experiments

- `bun run --cwd scripts harness:lsp -- <diagnostic-command> <file...>` runs an
  explicitly selected repository-local language-server/diagnostic adapter.
- `bun run --cwd scripts harness:repro -- <name> <command> [file...]` creates a
  reproduction manifest under `.agents/repros/<name>/`.
- `bun run --cwd scripts harness:mutation -- <mutation-command> [arg...]` runs
  an opt-in mutation framework with `OPENBUFF_MUTATION_GATE=1`.
- `bun run --cwd evals harness:ablation -- <runs.json>` aggregates controlled
  harness variants.
- `bun run --cwd evals harness:cross-model -- <experiment.json>` expands a
  configured model/phase matrix without inventing providers.

Retrieval runs can append local-only JSONL metrics under
`.agents/analytics/retrieval.jsonl`.

## CLI tmux Testing

The P7 conflict journey runs only with explicit opt-in and uses disposable repositories, private profiles and a refusal-only loopback provider. It checks two independent merge choices, exact saved bytes, unchanged index stages, retained draft/attachment and dark/light wide/narrow terminal layouts:

```sh
OPENBUFF_TEST_WORKSPACE_P7=1 bun --no-env-file --no-install test ./cli/src/__tests__/workspace-p7.integration.test.ts
```

For testing CLI behavior via tmux, use the helper scripts in `scripts/tmux/`. These handle bracketed paste mode and session logging automatically. Session data is saved to `debug/tmux-sessions/` in YAML format and can be viewed with `bun scripts/tmux/tmux-viewer/index.tsx` (the @cli-tester capture harness — not the user-facing run viewer). To inspect an agent RUN's journaled steps, use `openbuff dash` (`cli/src/commands/dash-command.ts`), which reads the live P2-T2 run journal; tmux-viewer remains the capture-tooling viewer only. See `scripts/tmux/README.md` for details.

Useful workflow for agents:

```bash
# Start the dev CLI in a detached tmux session.
SESSION=$(./scripts/tmux/tmux-cli.sh start --name cli-check -w 160 -h 40 --wait 6)

# Capture the initial screen. Captures are written to debug/tmux-sessions/$SESSION/.
./scripts/tmux/tmux-cli.sh capture "$SESSION" --label initial

# Send a prompt. The helper uses bracketed paste so text is not dropped.
./scripts/tmux/tmux-cli.sh send "$SESSION" "Search for getAgentBaseName and report what you find" --wait-idle 4

# Capture after the run, then inspect the saved capture text.
./scripts/tmux/tmux-cli.sh capture "$SESSION" --label after-search --wait 2

# Clean up when finished.
./scripts/tmux/tmux-cli.sh stop "$SESSION"
```

If a change can be verified with a small local harness instead of a live model-backed CLI run, run that harness inside tmux too. This still checks terminal rendering and produces a capture:

```bash
SESSION=$(./scripts/tmux/tmux-cli.sh start \
  --name render-check \
  -w 160 -h 20 \
  --wait 1 \
  --command "bun .context/my-render-check.tsx")

./scripts/tmux/tmux-cli.sh capture "$SESSION" --label rendered
./scripts/tmux/tmux-cli.sh stop "$SESSION"
```

When verifying UI output, prefer checking the saved capture file for concrete strings that should and should not appear. For example, after expanding a file-picker agent, check that the capture shows the search summary but not raw structured payload keys like `results:` or `stdout:`.

## Deterministic lifecycle E2E coverage

Gate and reviewer-spawn lifecycle behavior is covered by generator-boundary
E2E tests in the agents package:

- `agents/e2e/gate-lifecycle.e2e.test.ts` — exercises the pending gate
  files set, validation hooks, durable pass freshness against
  `sha256:<hash>:<byteLength>` markers, and the structured `<gate-state>`
  user-visible contract.
- `agents/e2e/reviewer-spawn-conditions.e2e.test.ts` — exercises the
  conditions under which the reviewer gate spawns or is skipped.

Both tests drive the agent generator with synthetic tool results rather
than live providers, so they run deterministically without API keys or
network access.

## Diagnosing long test output

For broad test suites or failures with long output, preserve the complete log first and extract a focused failure view second. Do not rely only on the terminal tool's truncated summary or on `tail`, which can hide the first failing assertion.

```bash
cd packages/agent-runtime
set -o pipefail
bun test 2>&1 | tee /tmp/openbuff-agent-runtime-test.log >/dev/null
status=${PIPESTATUS[0]}
grep -n -E "\\(fail\\)|error:|Expected|Received|panic|Unhandled" /tmp/openbuff-agent-runtime-test.log | head -120
exit "$status"
```

Then inspect the saved log around the reported line numbers with `sed -n '<start>,<end>p' /tmp/openbuff-agent-runtime-test.log`. This keeps the real exit status while making failures diagnosable even when command output is truncated.

## Rebuilt CLI and context telemetry smoke tests

After rebuilding the packaged CLI with `cd cli && bun run build:binary`, run a direct binary smoke test before assuming the new bundle is active:

```bash
cd cli
./bin/openbuff --version
./bin/openbuff --help | sed -n '1,40p'
```

For a live model-backed smoke test from the repository root, use a short non-mutating prompt and capture the terminal output:

```bash
cli/bin/openbuff --agent base2 "Say READY and stop."
```

Expected output includes the Openbuff banner, the prompt text, and `READY`. The CLI may still run read-only checks such as `git_status` before answering.

To exercise message-trimming context telemetry without a live model, run a small Bun harness that imports `trimMessagesToFitTokenLimit`, creates an over-limit synthetic history with user/assistant messages, todos, file reads, subagent output, and terminal output, and passes a logger that records `debug()` calls. The debug payload should include `contextCategoryTelemetry.before` and `.after` with category token/message counts.

## Verification plan (TV-01) conformance

Validation contracts and the V1-compatible target registry live in `common/`.
`docs/verification-target-support.md` is generated by
`bun scripts/generate-verification-support.ts --write` and checked by the same
script with `--check`; do not maintain a parallel language list manually. Agent
guidance reads `agents/guides/verification-targets.md` before selecting a target,
runtime, or operation. Legacy V1 language readers remain unchanged.

Run the metadata and contract controls from the repository root:

```sh
(cd common && bun --no-env-file --no-install test --isolate \
  src/types/__tests__/toolchain-verification.test.ts \
  src/util/__tests__/verification-targets.test.ts)
(cd sdk && bun --no-env-file --no-install test --isolate \
  src/services/verification/__tests__/adapter-registry.test.ts \
  src/services/verification/__tests__/target-discovery.test.ts \
  src/services/verification/__tests__/composite-plans.test.ts \
  src/services/verification/__tests__/composite-runtime.test.ts \
  src/services/verification/__tests__/service-composite.test.ts \
  src/services/verification/pilots/__tests__/native-composite.test.ts)
```

The native composite fixture validates C ABI linking, Rust/WASM import,
actual consumer reads, and generated client behavior, not just a name or
declared edge. It uses explicitly selected local toolchains; no downloads or
dependency installation is performed. Omitting tool configuration returns
**unavailable**, not a pass. `OPENBUFF_VERIFICATION_RUSTC` to the direct compiler binary returned by
`rustup which rustc` (not the `~/.cargo/bin/rustc` shim), and
`OPENBUFF_VERIFICATION_CC` to the selected host C compiler. The native test does
not search `PATH`; without both explicit paths it is skipped. CI provisions the
pinned Rust toolchain and resolves the direct compiler path before running SDK
tests. The composite runner canonicalizes executable paths, so passing a rustup
shim would turn a `rustc` invocation into a `rustup` invocation with compiler
flags. Omitting tools from ordinary service calls returns **unavailable**, not a
pass. When available, no downloads or dependency installation are performed by
the fixture.

For the optional engine matrix, set `OPENBUFF_VERIFICATION_WASM_SYSROOT` to a
compiler-compatible Rust sysroot, `OPENBUFF_VERIFICATION_PYO3_ROOT` to a reviewed
PyO3 crate directory, and `OPENBUFF_VERIFICATION_PYO3_SOURCE_DIR` to a reviewed
Cargo vendor directory. The adapter's exported `PYO3_FIXTURE_RECIPE` supplies the
same manifest and module source to preparation and verification, avoiding
separate demo implementations.

An explicitly approved setup fetched only the declared PyO3 dependencies into a
private Cargo home and generated a locked vendor tree. The direct PyO3 0.30.1
source was copied into a private cache rather than modifying its original
registry. With those explicit inputs, the native producer compiled a real Python
extension with PyO3 0.30.1, and the consumer imported it and evaluated
`openbuff_add(2, 3) == 5`. The locked build and consumer check ran offline;
network access was confined to that approved preparation. Omitting this setup
still returns **unavailable** and does not trigger an automatic download.

See the support matrix and `agents/guides/verification-targets.md` for discovery,
trust, and privacy boundaries. Local engine checks do not certify other platforms
or automatic tool availability.
