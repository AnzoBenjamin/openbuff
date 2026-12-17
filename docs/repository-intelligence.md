# Repository intelligence and durable records

English | [简体中文](repository-intelligence.zh-CN.md)

The host prepares source discovery, remembered knowledge, applicable procedures,
and validation evidence for each registered actor before execution. Prompt agents
receive the packet in their first model request and after request reconstruction;
programmatic agents receive it in `agentState.repositoryContext`. Authenticated
supervised children use the same host compiler, with their own role and task ID.
Transcript inheritance is independent of this delivery. Context preparation has a
three-second deadline; local discovery can use up to 2.5 seconds, reserving the
remaining budget for knowledge and validation evidence.

## Boundaries

- `common/src/types/contracts/repository-intelligence.ts` defines the versioned
  context request and packet. The SDK compiler is
  `sdk/src/services/repository-intelligence.ts`.
- `packages/indexer/src/source-index.ts` selects one source engine for the CLI,
  SDK and MCP. For an unbound native workspace, `openbuff-intelligence` runs
  `openbuff-intelligence-core` over local protocol v2. With a `native-active`
  binding, `openbuff-native` owns publication. A `ts-active` binding retains
  the enrolled TypeScript writer. Quiescing blocks writes. A lost response
  leaves a write uncertain until its operation ID can be checked.
- Rust maintains native watches, SQLite FTS5 postings, the dependency graph,
  vector inventory and ranking. TypeScript controls source access, provider
  calls, prompt assembly and canonical memory. `packages/indexer/src/storage-port.ts`
  retains v1 storage for embedded Bun SQLite and portable Node installations.
- Knowledge, procedures and execution authority retain separate contracts.
  Discovery hints and old facts do not grant permission or satisfy read-before-
  edit capabilities. Current execution and mutation gates still apply.

## Source lifecycle

Repository and worktree identities are persisted independently. Git worktrees
share immutable objects through the common Git directory while mutable
generations and journals are worktree-scoped. Native stores use a stable key
derived from that storage location; upgrading executable bytes preserves store
identity. Non-Git projects use their own durable identity.

Generations reference immutable content-addressed file/parse/graph/posting records
and publish atomically. Updates maintain changed file relationships and lexical
postings instead of rewriting a monolithic parse/index JSON. A durable mutation
journal tracks changed paths and gaps. Retention preserves current heads,
referenced objects and pinned generations under publication/CAS ownership.
Reconciliation stages file contents and parse results in a private disk-backed
store before publication. Bounded persistent parser workers reuse incremental
trees; independent read-only WAL connections serve snapshots through fair owner
queues. The authority rechecks its epoch and writer ticket at the commit fence.

The last valid discovery generation can be queried during reconciliation. It is
marked unverified until offline changes and watcher gaps are reconciled. Known
dirty paths are rehashed even when size and timestamps match. `waitUntilReady`
allows cached discovery; callers requiring reconciled sources use
`waitUntilReconciled` (or the explicit reconciliation option). Linux watches bind
both descriptor/path mappings to directory identity, so renaming a directory and
recreating its old path preserves both subscriptions. Lost coverage records a gap
and triggers reconciliation. Quarantine recovery clears the affected worktree's
query projections until a successful source rebuild; later generation IDs exceed
all retained IDs, including quarantined generations and committed operations.

Native `query_current` combines the policy reconciliation barrier, query and
focused file lookup at one captured snapshot. A request deadline or cancellation
uses its scoped `targetRequestId`; it preserves concurrent callers and shared
connections. A lost mutation response still requires operation-ID resolution.

`/index status` shows the selected backend. `maxFiles` limits eligible files.
A watch gap can leave all files indexed while freshness remains unverified.
The SDK tool and MCP expose counts and withhold excluded prefix and uncovered
root names. Check `/index explain <query>` for match evidence. Use `/index rebuild`
to reconcile. For recovery, review `/index recover` and apply its single-use
receipt in the same chat with `/index recover --apply <receipt>`.

`/index scip` runs supported, trusted compiler tools when available. Native
submissions are bounded and tied to the current source digest and generation.
SDK runs attach their own producer host through `SourceIndex.attachProducerHost`:
installed language servers use the SDK's native LSP execution admission and
contained document reads. Changes invalidate pending work immediately;
`submitPrecise` rejects obsolete generations, and run cleanup detaches only that
run's producers. Missing or refused tools retain explicit structural coverage.
Language-aware import resolution covers all 14 supported languages; unresolved,
ambiguous or external dependencies expose `unknownClosure` in graph queries.
Each accepted producer advances the retrieval generation. Dependency edits
invalidate affected references. Lexical and graph search work offline.
Enabling semantic indexing with an embedder can disclose queries and eligible
source metadata to the chosen provider. Embedded indexing may also send source
samples. Memory embeddings have separate settings and can send eligible text.

## Knowledge and archive lifecycle

Ordinary actors receive active records only. For repositories with visibility
revisions, the host checks the revision again before dispatch, including retries.
A changed revision triggers a refresh. A failed check withholds recall. Forgetting
cannot retract content already sent. Terminal events enqueue extraction in the
same transaction. Reading a file or confirming an edit alone earns no task credit.

Canonical events remain the reconstruction and audit source. Schema 8 extends
schema 7's maintained knowledge projections and immutable original tool-text
references with six canonical memory layers (`working`, `episodic`, `semantic`,
`procedural`, `user`, `metacognitive`), a transactional post-turn extraction
outbox (`memory_extraction_outbox`) with poison-job quarantine, privacy-isolated
project and `user-global` preferences (`memory_preferences`), and Empirical Bayes
`±10%` bounded strategy adaptation (`memory_strategy_outcomes`). Indexed text
candidates and dependency validity remain separate from archive fullness.
Event-tail admission no longer controls whether an old pinned fact is
retrievable. Optional semantic retrieval progresses through the eligible corpus
instead of considering only a recent prefix.

Six-layer lifecycle changes persist canonical events and update active recall
transactionally. Corrections, supersession, expiry, retirement and forgetting
retract the old claim across reopen and projection rebuild. Standalone records
have durable backing independent of generated projections. Partly verified or
changed support retains selector-specific reread obligations. Private user-global
preference revisions invalidate recall across projects and restarts without
copying preference values into project databases; unreadable global state
withholds recall.

Host prompt assembly partitions context into distinct `user`, `working`, `claim`,
and `procedure` bands (`RepositoryContextPacket.bands`) and emits `sourceBriefing`
without duplicating claims already delivered in `MEMORY_V2_CONTEXT`. Exceeding the
bounded briefing cap records `packet:overflow` and `overflowCount`.

The current producer is `current-knowledge-2`, with a checked sequence cursor and
cursor event identity. Backfill uses pages of 250 events. Recognized producer-1
projections rebuild derived knowledge to repair old selector-occurrence
collisions; unknown producers fail closed.

The context compiler attests bounded source selectors and distinguishes changed,
missing and unavailable evidence. Unrelated workspace revision changes do not
invalidate a source fact whose dependencies still match. Current worktree-state
assertions and broad validation receipts retain stricter validity requirements.

Exact consolidation merges compatible discoveries across tasks while preserving
source evidence, verification, use counters, pins and conflicting dependencies.
Semantic consolidation produces source-linked unverified candidate observations,
keeps source observations active, and does not activate executable policy.
Disagreement cannot silently replace a claim. Staged failures remain inspectable
and retryable.

Explicit successful native `record_decision` results are captured at the actual
local-handler completion boundary, before UI delivery, using registered
actor/action/task identity. Supervised children report through the authenticated
host bridge. Recorded facts, decisions and constraints remain **unverified**
until their supporting evidence is checked; they can be retrieved as applicable
unverified context without promoting a handler timestamp or model assertion.
A failed or unacknowledged primary capture cannot retract another claim or
publish dependent citations. Host-selected memory authority is captured per run
and resolved independently for each actor before execution, so missing or failed
V2 retrieval does not silently inject a V1 shadow. Mutable programmatic state
cannot override that captured source selection.

Terminal memory metadata has an independent bounded cleanup wait: cancellation
selects the cancelled status but does not abandon persisting it. Unconfirmed
terminal batches retain a replayable `finishing` decision; fresh-process
reconciliation preserves its event identities and idempotency. Optional
consolidation follows the committed terminal-state assignment. These are
metadata/recovery guarantees, not a new productive-work timeout or automatic
re-execution of uncertain effects. Prompt packing keeps complete ranked claims
and rationale ahead of bulky supporting excerpts within the bounded memory
band. See [read-only knowledge and memory agents](agents-and-tools.md#read-only-knowledge-and-memory-agents)
for operator-approved maintenance proposals; agent reviews are not authenticated
verification receipts.

Transcript snapshots contain immutable ordered references to shared message
identities and bodies. FTS uses external content. Appending a snapshot stores new
bodies and references rather than copying the whole transcript into multiple
tables. Snapshot identity includes the checked manifest; timestamps alone are
insufficient. Search preserves source ownership and occurrence identity. Failed
or partial archive loads return degradation instead of a successful empty result.

## Procedures and validation

Prompt rendering and deterministic gates share applicability filtering for
repository, acting role, known paths, status and expiry. Terminal triggers
use the existing execution-effect classifier. A rule targeting a committer spawn
belongs to the spawning actor; a commit rule is checked on the commit action.
Successful verification does not disable an otherwise active rule. Selected
instructions retain their prerequisites and conditions together; a small budget
may include a complete reference instead of an incomplete imperative. Scope
paths support bounded segment wildcards, recursive `**`, character classes and
comma braces (for example `src/**/*.{ts,tsx}`). Unsupported scope syntax is
excluded with a degraded `procedure-scope-unsupported` host-context reason,
not silently treated as a global procedure. Unknown task focus remains explicit;
this does not infer arbitrary shell-command paths or prove action-specific focus.

Memory feedback is source-specific efficiency telemetry, not a factual-quality
judgment. Only complete observation records actually packed into a model request
are eligible. A completed authenticated native read records its exact source,
digest/range and whether it was unchanged, a necessary refresh, or unknown.
Reading another file, encountering changed bytes, satisfying a reread requirement,
or clipping a record cannot penalize unrelated memories. Legacy aggregate
`full` counts alone carry no ignored credit. Inject-only procedure rendering
never invents gate firing counters.

The two built-in warn-mode rules require validation before spawning
`git-committer` and before a direct `git push`. They accept `ci-local` or
`package-checks` receipts within 30 minutes. The spawn prerequisite belongs to
the caller; there is no additional built-in direct-commit trigger. The host's
captured gate mode follows supervised children through the runtime contract.

`sdk/src/services/validation-receipts.ts` issues receipts around trusted native
terminal/hook executions. Recipes must resolve to recognized checks; echo/no-op
scripts, suppressed failures and opaque wrappers do not attest success. Receipts
bind the producing actor/root task, commands, source/configuration roster,
lockfiles, captured environment and used executable/package dependency closure.
Consumers re-attest that closure before reuse. Tool-package files are fully hashed
with a high-resolution digest cache, without recursively watching unrelated
installations. Preparation has an abortable three-second maximum and file/byte/
work bounds; uncertainty yields no usable receipt.

Both captured native PATH and package-runner `.bin` resolution are bound for
the tool names actually used. Receipts remain in the host registry for the run
and are cleared during cleanup.

Separate required checks combine only at matching dependencies and keep the
oldest completion timestamp. Successful native hook outcomes can supply these
checks to a child gate. Custom/MCP/override output cannot impersonate a native
validation receipt. Receipt reuse does not grant execution approval.

The current recipe resolver covers recognized JavaScript package/compiler/test
commands. Unsupported or opaque recipes require their ordinary validation path;
they do not silently produce broad CI evidence. Conservative dependency scans
exclude normal `.openbuff` state and generated output, but may include custom
runtime output placed among source inputs.

## Configuration and packaging

CLI candidate builds package the Rust v2 sidecar for Linux and macOS on x64
and arm64, plus Windows x64 with native named-pipe transport. The CLI also builds
both legacy macOS variants. Linux arm64 candidate smoke uses QEMU; qualification
requires a separate native arm64 run. Each `repository-intelligence-manifest.json`
records target, backend, protocol, executable and SHA-256. A trusted host can set
`OPENBUFF_INTELLIGENCE_BINARY` to an absolute executable path. A failed request
keeps the selected publisher. Reopening a workspace rechecks authority.

Production SDK builds require `OPENBUFF_SDK_NATIVE_MODE=production` and an absolute
`OPENBUFF_SDK_NATIVE_ASSETS_DIR` containing exactly `linux-x64`, `linux-arm64`,
`darwin-x64`, `darwin-arm64` and `win32-x64` directories, each with its manifest
and target executable. These ship under `dist/native/<target>/`. ESM and CommonJS
resolve from the installed bundle location and verify the selected manifest,
checksum and executable header. Source/host builds retain a sibling sidecar;
`OPENBUFF_SDK_INTELLIGENCE_BINARY` can select its build input in host mode.

Production promotion consumes an already-versioned committed candidate without
rebuilding it. Dispatch `cli-release-build.yml` with `binary-name=openbuff`,
`new-version`, `checkout-ref` and `qualification-mode=candidate`, or
`sdk-release.yml` with `mode=candidate`, `release_commit` and `release_version`.
Then dispatch `repository-intelligence-qualification.yml` on that exact commit
with `product`, `release_commit`, `release_version`, `candidate_run_id`,
`signed_evidence_run_id` and `signed_evidence_artifact` (default
`repository-intelligence-signed-evidence`). It runs extracted candidate contracts
on each native platform, including the CLI's legacy variants, and consumes the
original independently signed `bench.json`, `train.json` and `paired.json`.

The protected `repository-intelligence-qualification` environment supplies
`INTELLIGENCE_BROKER_PUBLIC_KEY` and `INTELLIGENCE_BROKER_PRIVATE_KEY`. The signed
release manifest binds repository, candidate/qualification runs, product/version,
commit, source tree, dirty-tree digest, evidence/artifact hashes and packaged
binary identity. Promotion through `cli-release-prod.yml`, or `sdk-release.yml`
with `mode=promote`, takes `release_commit`, `release_version` and
`qualification_run_id`. Its production environment supplies the independent
`INTELLIGENCE_BROKER_PUBLIC_KEY`; promotion replays the full gate and artifact
bindings before publishing. Qualification itself makes no provider calls; live
paired evidence must already exist.

SDK users can pass `repositoryIntelligence: false` to disable automatic packets,
a source adapter with `query` for their local/virtual source, or supplied
`projectFiles` for immutable virtual discovery. `indexing.enabled: false` disables
the default local source index. Memory injection continues to respect the
existing Memory V2 authority configuration; enabling source context does not
enable canonical knowledge injection by itself.

## Migration and recovery

Legacy source JSON is a migration input and is preserved. New generations use
the normalized store. Knowledge producer upgrades rebuild derived projections
from canonical events with resumable checkpoints. Archive v4/v5 upgrades verify
normalized manifests, message membership and body references before removing
legacy duplicates; a corrupt staged migration stays degraded and retains its
recoverable data.

Archive retention defaults to rolling 30-day, 500-snapshot and 32 MiB aggregate
logical archive/original payload limits; a host can select another policy at store
open or explicit unbounded `keep-until-delete`. The roadmap's 4 MiB envelope is a
fixture input, not the product default. Explicit pins protect their complete body
closure; protected overflow refuses atomically. Source-run/call cutoffs prevent old
envelopes from resurrecting expired or evicted originals, and current-run records
are not exempt. Required cutoff metadata is charged too; exhausted metadata capacity
can require operator resolution rather than silently discarding those cutoffs.

`recall_context` accepts an exact `toolCallId`, or a typed `message: { role,
messageId }` with its `sourceRunId`, plus an optional `expectedSha256` and
UTF-8 `offsetBytes`/`maxBytes` pages (16 KiB default, 64 KiB maximum). User and
assistant bodies contain visible text only, not reasoning, tool arguments or
attachments. Returned offsets never split a code point. A body hash covers complete
recalled UTF-8 text, not serialized message JSON. New references distinguish
original, excerpt and pointer; legacy fullness stays unknown. Ambiguous, expired,
missing and corrupt results are explicit. Host lookup is actor/task-bound and
withheld from strict project-only readers until a guarded archive contract exists.
Sanitized originals are committed before reference-only chat publication, with
bounded inline fallback for unconfirmed storage and explicit cutoff disclosure.
The CLI keeps canonical transcript messages while rendering pageable/virtualized
windows; missing/corrupt selected sessions block sending and expose Retry/Cancel.
In active Base2 planner mode, settled visible transcript batches append to the
same normalized archive; they are not compaction inputs or provider-only
scratch bands. Hot transcript batches have a separate cap and do not displace
compaction/eviction slots. Scoped automatic recovery uses matched UTF-8 offsets
from verified originals; a clipped excerpt never certifies a byte position.
Archive entries and recovered spans do not authorize replay or tool effects.

SQLite allocated pages, WAL/FTS overhead and logical payload are reported
separately. Migration frees reusable SQLite pages without automatically running
`VACUUM` or immediately shrinking allocated file size.

For canonical memory rollback, stop writers and retain a consistent SQLite
backup, including WAL state, before using an older binary. Derived source caches
can be rebuilt; canonical events, transcripts and operator policy cannot be
treated as disposable caches. Migration and recovery tests use disposable stores
and never run against the operator's live memory database.

Older binaries reject newer SQLite schemas. Use a pre-upgrade backup (`/memory backup --apply`)
or `/memory restore <project-relative-backup-path> --apply` (which verifies `PRAGMA quick_check`,
schema compatibility, and sequence continuity before atomic replacement), or a
compatible newer binary's canonical export for rollback; never decrement
`user_version` to bypass compatibility checks. Logical forgetting (`/memory forget`)
hides records from active actor recall immediately while canonical audit history
(`/memory history`), archives, and backups follow separate retention policies.
Additional operator subcommands include `/memory verify`, `/memory preferences`,
`/memory strategies`, and `/index recover`.

Shared settings in `sdk/src/provider-config.ts` (`intelligence` block) configure
backend selection (`auto` by default, `embedded` and `rust-sqlite` both require
`authorizedMigration: true`), `watchBudget`, `reranker`, memory `retention`
(`archiveDays: 30`, `maxSnapshots: 500`, `maxLogicalBytes: 33554432`),
`strategyAdaptation` (`enabled: false`, `maxRankDelta: 0.1`), and local-only
`diagnostics` (`telemetryOptIn: false`).

## Validation and measurements

Focused regression anchors for the current repairs:

- Watch identity and quarantine: `rust/crates/openbuff-intelligence-core/tests/watch_recovery.rs` and `rust/crates/openbuff-intelligence-core/src/publication.rs`.
- Policy/worktree snapshots and cancellation: `packages/indexer/src/source-index-concurrency.test.ts`, `packages/indexer/src/repository-service-deadline.test.ts` and `sdk/src/__tests__/query-index-worktree.test.ts`.
- Staging, readers and authority fencing: `rust/crates/openbuff-intelligence-core/src/runtime/tests.rs` and `rust/crates/openbuff-native/tests/intelligence-runtime.rs`.
- Language graphs and producers: `rust/crates/openbuff-intelligence-core/tests/language_graph.rs`, `packages/indexer/src/__tests__/live-producers.test.ts` and `sdk/src/__tests__/live-producer-host.test.ts` (includes installed clangd when available).
- Memory lifecycle and packaging: `cli/src/services/memory-v2/__tests__/memory-lifecycle-regressions.test.ts`, `sdk/src/__tests__/native-packaging.test.ts` and `evals/repository-intelligence/__tests__/release-qualification.test.ts`.

These describe implemented behavior and focused regression coverage. Final builds
and qualification are still in progress; external platform runs and live provider
calls are not established by this documentation update.

Run from the repository root with explicit `./` paths so Bun does not also select
historical source copies in evidence directories:

```sh
cargo test --manifest-path rust/Cargo.toml --workspace --locked
bun --no-env-file test --isolate ./packages/indexer/src/durable-index-store.test.ts ./packages/indexer/src/repository-service-client.test.ts
bun --no-env-file test --isolate ./sdk/src/__tests__/repository-intelligence-knowledge.test.ts ./sdk/src/__tests__/validation-receipts.test.ts
(cd cli && bun test --preload ./scripts/preload-opentui.ts --isolate ./src/services/memory-v2/__tests__ ./src/commands/__tests__/memory-command.test.ts)
cargo build --manifest-path rust/Cargo.toml --release --locked -p openbuff-intelligence -p openbuff-native
(cd sdk && bun run build)
export CODEBUFF_WASM_DIR="$PWD/sdk/dist/wasm"
export OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE=1
out=$(mktemp -d)
(cd evals && bun run intelligence:train --dir "$out")
bun --cwd=evals run intelligence:contracts --dir "$out"
bun --cwd=evals run intelligence:bench --profile dev --dir "$out"
bun --cwd=evals run intelligence:gate --dir "$out" --commit "$(git rev-parse HEAD)" --kinds contracts,bench,train
```

`intelligence:contracts` runs the disposable reproductions in `reproductions.test.ts`.
The receipt records the digest of `manifest.json` and the assertion count for each
listed incident. The gate checks this inventory even with `--contracts-only`.
Regenerate the receipt after changing the manifest. Skipped reproductions or a
run with `--skip-subprocess-suite` cannot satisfy this check.

Use a supported native host and keep sources and parser assets unchanged during
measurement. This subset checks development evidence only. Release qualification
remains open. It requires `--profile qualification`, independent measurements,
graded holdouts, installed platform checks and signed live coding results.
Run `intelligence:paired` only with an approved budget, `--opt-in`, `--corpus-dir`
and `--broker-config`. The full gate requires `--broker-public-key` from an
independent source. Offline fixtures and imported attempts cannot certify a release.

For a measured run, keep the private inputs and output directory outside the
checkout. Use an independently supplied Ed25519 public key in SPKI PEM format
outside the result directories. Pin the revision, dirty-tree digest and native
binary before collecting evidence. From `evals/`, run the following commands
with the approved file paths and a fresh output directory.

```sh
bun --cwd=evals run intelligence:train --dir "$out" --development-data "$development" --broker-public-key "$key"
bun --cwd=evals run intelligence:bench --dir "$out" --profile qualification --training-bundle "$out/train.json" --broker-public-key "$key" --holdout "$holdout"
```

Repository structural maps can also query the native engine directly via `scripts/structural-map-native.ts` (invoked by `scripts/build-structural-map.ts`) without publishing an embedded graph.

The development file holds the signed `measured-development-v1` observations
specified in `train-development.ts`. Measured training disallows `--export-weights`.
The broker configuration needs the absolute `trainingBundle` path to the resulting
`train.json` and matching `policies`. The gate replays the training calculations
and checks the native binary, worker, ranker and policy against the signed trial.
The timed SDK baseline uses fixed ranking. The separate reranking comparison and
native trial arms use the trained weights.

The private `--holdout` JSON contains `corpora` and the base64 signature over
`JSON.stringify(holdoutReview(revision, corpora))` from `bench-holdout.ts`.
Supply at least 100 distinct questions per full corpus in benchmark order, with
source digests, graded relative paths and one-based inclusive line ranges. Both
Openbuff sets share a source digest and require distinct questions. The capped
run reuses the full polyglot judgments. Reports retain the signed hashes, grades
and ranges. Ranking scores measure file relevance. Each worker checks the ranges
against the indexed source. For hybrid measurements, set
`OPENBUFF_BENCH_QWEN3_EMBEDDING_SHA256` to the digest of the installed local
`qwen3-embedding:0.6b` model. Supply all platform contract bundles as explicit
file arguments alongside the training, benchmark and paired bundles to the full gate.

The installed CLI supports `--smoke-intelligence`, which creates a
disposable project, exercises packaged parsing/query/publication and checks that
the declared native backend is actually adopted. Run `--help` first.

`OPENBUFF_KNOWLEDGE_EVIDENCE_PATH=/absolute/report.json` captures the real reopened
SQLite/fresh SDK actor fixture: useful knowledge before first execution, actor
isolation, source attestation reads, elapsed time, network attempts and terminal
tool launches. Index work-count measurements live alongside the implementation
status in `.agents/sessions/index-records-architecture-20261114/`.

These fixtures establish delivery and reuse contracts. They do not establish a
Rust speedup, reduced architectural reasoning by a live model, or latency across
every project size. Keep those claims separate from deterministic work counts and
report paired model evaluations with fixed provider/task settings.
