# Request Flow: CLI → Local SDK → User-Configured Provider

English | [简体中文](request-flow.zh-CN.md)

This document traces the path a user prompt takes through Openbuff. Openbuff
is local-first and BYOK: there is no hosted backend, credit ledger, or
server-side proxy in the primary flow. The CLI/TUI talks to the SDK, the SDK
drives the agent runtime, and the agent runtime calls a user-configured
provider directly. Tool execution happens locally on the user's machine.

See [Local Mode](./local-mode.md) for provider configuration and
[Architecture](./architecture.md) for the package layout.

## Overview

```
┌─────────┐    ┌─────────┐    ┌────────────────┐    ┌──────────────────────────┐
│ CLI/TUI │───▶│   SDK   │───▶│ Agent Runtime  │───▶│ User-Configured Provider │
│         │◀───│ run.ts  │◀───│ loopAgentSteps │◀───│ (OpenAI / Anthropic /    │
│         │    │         │    │                │    │  OpenRouter / Ollama …)  │
└────┬────┘    └─────────┘    └────────────────┘    └──────────────────────────┘
     │                                  ▲
     │                                  │
     └── local tool execution ──────────┘
         (read_files, edit_transaction, run_terminal_command, …)
```

Everything in the diagram runs on the user's machine. Provider HTTP calls go
from the local process directly to the provider URL configured in
`openbuff.json` (no `codebuff.json` fallback is read). No request is proxied
through a hosted Openbuff/Codebuff service in this primary flow.

## Step-by-Step Flow

### 1. CLI/TUI: User Input

**Files:** `cli/src/hooks/use-send-message.ts`,
`cli/src/hooks/helpers/send-message.ts`

1. User types a prompt and hits Enter.
2. `prepareUserMessage()` collects pending bash context, attachments, and
   creates the user message in the chat UI.
3. `setupStreamingContext()` wires up an `AbortController` (Escape cancels),
   an elapsed-time timer, and a batched UI updater.
4. The CLI calls `client.run()` from the SDK.

### 2. SDK: Local Orchestration

**File:** `sdk/src/run.ts`

The CLI requests `projectContextMode: 'paths'`: startup and continued turns
refresh the project paths and knowledge files without parsing every source
file for symbol scores before contacting the model. `query_index` and
`read_subtree` still retrieve symbols on demand. The SDK now also defaults to
path-only startup for a supplied Base2 root definition (inline or in
`agentDefinitions`, with `base2TurnContext` enabled). Other SDK agents retain
symbol startup; explicit `projectContextMode: 'symbols'` opts back into eager
parsing.

Run `bun scripts/benchmark-turn-startup.ts` from the repository root to
compare both modes for initial and continued sessions without model requests.
Recorded local preparation timings are in
[`scripts/benchmark-turn-startup-results.json`](../scripts/benchmark-turn-startup-results.json).

1. `run()` → `runOnce()` is called with the prompt, agent ID, cost mode, and
   session state.
2. When `cwd` is present and the host uses the default filesystem, the SDK
   reads the repository's selected authority. The cooperative mutation broker
   serializes participating Openbuff processes, checks exact-byte hashes under
   the lock, and writes durable receipts. In a daemon-bound repository, SDK
   runs and their detached work hold a TS enrollment through cleanup while
   the TS backend is active. In the native epoch, SDK file operations use
   action tickets and daemon leases, and multi-file transactions recover from
   the exact bytes and physical identities recorded for each path. The daemon
   publishes normalized indexes, workspace checkpoints, run events and private
   turn snapshots. The Worktrees panel requires the same configured validation
   contract to pass on every selected checkout before publication. Guarded
   writes fail closed when their authority is unavailable. Arbitrary external
   editors can still write and cause basis conflicts.
3. **Session state** is initialized fresh or restored from `previousRun`.
4. **Provider routing** is resolved from `openbuff.json` (`defaultModel`,
   `modes`, `agents`, and provider entries). No `codebuff.json` fallback is
   read. Openbuff does not consult a hosted model registry.
5. **Local tool handlers** are registered. These execute on the user's
   machine, never on a server:
   - `edit_transaction` → canonical root/editor file mutation surface;
     standalone `write_file`, `str_replace`, `replace_range`, and
     `rewrite_symbol` handlers remain registered for persisted/external
     compatibility
   - `write_audit_findings` → exclusively creates one derived
     `.agents/sessions/<session>/findings/<shard>.md` artifact and returns a
     compact receipt
   - `run_terminal_command` → shell commands
   - `code_search`, `find_files_matching_content`, `glob`, `list_directory`
     → file search
   - `read_files`, `read_outline`, `read_subtree` → active file reading
   - `create_plan`, `update_plan_status` → plan artifact authoring
   - `inspect_workspace`, `get_task`, `get_change_review_bundle` → snapshot-bound workspace/task/review evidence
   - `inspect_environment`, `get_affected_tests`, `get_build_targets` → read-only toolchain and validation-target intelligence
   - `inspect_codebase_structure`, `inspect_feature_completeness`, `evaluate_audit_coverage` → snapshot-bound broad-audit inventory and completeness gating
   - `run_targeted_validation` → snapshot-checked scoped validation (scoped evidence only; not the full hooks+reviewer gate)
   - Custom tool definitions and MCP tools

   Removed tools (`apply_patch`, `apply_smart_patch`, `read_slices`) are no
   longer registered and cannot be called. Two compatibility guarantees remain:
   - **Persisted histories stay interpretable.** CLI chat blocks and tool-call
     histories store `toolName` verbatim, so restored sessions can still
     contain a removed name. `getToolMetadata` in
     `common/src/tools/metadata.ts` is a total lookup: removed names resolve to
     a `reachability: 'removed'`, `deprecated: true` record (mutation-kind for
     the removed edit tools) instead of `undefined`, so renderers,
     mutation summaries, and the gate-file walkers keep working on old blocks.
   - **Internal callers were migrated.** `apply_patch`'s `delete_file`
     operation is now `edit_transaction` with `{ type: 'delete' }`. That
     surface enforces strict read-before-edit, so a caller deleting a file it
     has not read must read it first — see the lockfile rollback in
     `agents/dependency-manager/dependency-manager.ts`, which reads the
     created lockfiles before deleting them.

6. **Action handlers** stream provider output back to the CLI:
   - `response-chunk` → streams text to the CLI
   - `subagent-response-chunk` → streams subagent output
   - `prompt-response` → final result (resolves the promise)
   - `prompt-error` → error result
7. `callMainPrompt()` is invoked (fire-and-forget, with a `.catch()`
   handler).

### 3. Agent Runtime: Main Prompt

**File:** `packages/agent-runtime/src/main-prompt.ts`

1. Assembles local agent templates from the project's `.agents/` directory
   and the shipped `agents/` package.
2. Sends a `response-chunk` `start` event to the CLI.
3. `mainPrompt()` selects the agent based on cost mode (`lite` → `base-free`,
   `normal` → `base`, `ask` → `ask`, `max` → `base2`, `experimental` →
   `base2`, default → `base2`) or an explicit custom agent ID.
4. Calls `loopAgentSteps()` with the agent template, prompt, and session
   state.

### Prompt cache reuse and diagnostics

Anthropic-compatible and OpenRouter Claude requests place the moving cache
breakpoint before step/turn-only context, not at the end of that context. If a
successful request left a matching checkpoint on the same conversation, model,
route and credential, the SDK can re-mark it when the newer breakpoint is
outside Claude's lookback. That window counts the leading breakpoint as one
of its 20 positions; consecutive native tool uses/results are grouped. The
local checkpoints are expiring, bounded digests, not saved prompt copies or
proof that a provider cache is warm.

Set `OPENBUFF_CACHE_DIAGNOSTICS=1` when starting a local session, then use
`/usage` to compare requests. Diagnostics compare bounded request structure in
memory and report the first changed section (route, system, tools, or history)
and explicit request-time trimming where observed. They do not emit prompt
text or hashes, and are not a provider cache-hit prediction. `/usage` reports
provider-observed counts separately for the latest request, main agent, and
subagents; missing counts are not treated as zero.

### 4. Agent Runtime: Agent Loop

**File:** `packages/agent-runtime/src/run-agent-step.ts`

1. `loopAgentSteps()` builds the system prompt, tool definitions, and
   initial messages.
2. Enters the main loop:
   ```
   while (true) {
     // 1. Run programmatic step (if agent has handleSteps)
     // 2. Check if turn should end
     // 3. Call runAgentStep() for LLM inference
     // 4. Process tool calls and responses
   }
   ```
3. Each `runAgentStep()` call:
   - Counts context tokens locally.
   - Calls `getAgentStreamFromTemplate()` → `promptAiSdkStream()`.
   - `processStream()` iterates over the AI SDK stream, handling text chunks
     and tool calls.
   - Tool calls are dispatched back to the SDK via `requestToolCall`,
     executed locally, and their results fed into the next step.
4. The loop continues until the agent stops emitting tool calls or calls
   `end_turn` / `task_completed`.
5. Sends a `response-chunk` `finish` event, then a `prompt-response` action
   with the final session state and output.

### 5. Provider Call: BYOK Routing

**Files:** `sdk/src/impl/llm.ts`, `sdk/src/impl/model-provider.ts`,
`sdk/src/provider-config.ts`

`promptAiSdkStream()` routes each request to a user-configured provider
based on `openbuff.json`:

- **OpenAI-compatible** (`openai-compatible`) — OpenAI, OpenRouter, GLM,
  Ollama, vLLM, llama.cpp, and similar endpoints reached using the user's
  API key. Per-provider `compatibility` flags strip cache-control, downgrade
  unsupported `tool_choice`, or enforce stop sequences locally as needed.
- **Anthropic-compatible** (`anthropic-compatible`) — Direct calls to the
  Claude Messages API with the user's Anthropic key.
- **ChatGPT/Codex OAuth** (`chatgpt-oauth`) — Direct calls to the ChatGPT
  backend using a connected ChatGPT/Codex subscription (`/provider connect
codex`). Used only for OpenAI models the subscription supports.

If routing fails to match a provider entry, Openbuff fails closed with a
clear config error. There is no hosted-backend fallback and no credit
deduction.

When a top-level or per-run `spending` policy is capped, the SDK binds one
host-owned authority to the root and all descendants. Every retry/failover
attempt reserves fixed-point USD capacity after route resolution and before the
provider call. Strict mode needs known USD prices plus context/output bounds;
estimated mode uses its explicit degraded fixed reservation; uncapped mode adds
no admission gate. Missing/failed usage remains held, complete known usage can
reconcile, and interrupted active attempts become held on resume. The durable
record is separate from `AgentState.creditsUsed` telemetry and from the prunable
run-event journal. A settled attempt that exceeds its own reservation blocks
new capped requests even if the total is still below the cap; already admitted
requests can still settle or overshoot remotely. This is not a billing guarantee.

The host-selected `migrateRepositoryAuthority` operation drains enrolled
writers, captures legacy transaction receipts and any supplied run-journal
inventory, and activates against the daemon's staged manifest. It preserves
the original transaction log and keeps unresolved imported paths fenced until
recovery. Live or unconfirmed children block cutover. A restart keeps the
selected epoch and rechecks pending recovery records.

A host that supplies a run journal can opt into bounded generator observations
with `createRunJournal({ path, captureProgrammaticReplay: true })`. The journal
retains the exact serialized `handleSteps` digest (a live callable is opaque),
identified runtime component, configuration and input digests where those values
are plain data, and the ordered yields and explicit inputs offered to `next()`. Candidate
model generation also records a bounded runtime request and response pair
when these observations are available. The producer observes a generator
return separately from a completed run. The
capture is opt-in because reply values can include private tool results; it
contains no duplicate copy of generator source. Unrecordable inputs and limits
stop the tape rather than inventing a completion. A tape does not capture the
JS heap, arbitrary host I/O, or the full dependency closure. These rows are
observations, not permission for exact replay; unverified re-entry still fails
closed before new effects.

The SDK's separate Linux/Bun `runReplayableReads` entry point can resume an
explicit built-in plan of project-relative `read_files` batches, without model
or effectful tool calls. The host opens the journal with
`openReplayableReadJournal` using an absolute file path in a private directory
it controls (mode `0700`). The SQLite journal can contain original file text;
keep it private and use the same SDK artifact and workspace on restart. A
fresh process must verify the retained prefix and its original durable tail
seal before it can claim the run once. It feeds each confirmed reply back into
the built-in iterator in order, retaining repeated requests as distinct
occurrences. Only the unrecorded suffix reaches dispatch. Unsealed older
journals cannot resume; this is not a backup or protection against whole-store
rollback. Generic agent, terminal, and MCP re-entry are not enabled by this API.

The built Linux/Bun SDK also exposes `runReplayableProgram` for a small,
versioned data-only recipe. A recipe can compose text-only model requests,
clock and random observations, and SHA-256 over captured input or earlier
results. The host selects one explicit OpenAI-compatible `/chat/completions`
route. Before each attempt the host writes its exact request to the private
SQLite journal; resume reconstructs the iterator with confirmed replies before
one dead-owner claim can dispatch the unrecorded suffix. Missing or unmatched
requests, changed build/input/model, and unknown recipes refuse. Unbuilt source
cannot attest its loaded artifact. This is a separate SDK API, not a replay mode
for `client.run()`: it does not run arbitrary JavaScript, model tool calls,
shell/MCP work, retries, or fallback, and does not inherit `client.run()`'s
spending configuration. Keep the journal in an owner-only directory; it can
contain prompts and replies. No provider-side exactly-once or backup rollback
protection is implied.

### 6. Response Flow Back to CLI

1. The provider streams tokens back to the local AI SDK client.
2. `promptAiSdkStream()` yields chunks (`text-delta`, `tool-call`, `error`).
3. `processStream()` in agent-runtime handles each chunk:
   - Text → `sendAction({ type: 'response-chunk', chunk })` → SDK → CLI UI.
   - Tool calls → `requestToolCall()` → SDK executes locally → result is
     fed back into the stream.
4. When the agent loop finishes, `callMainPrompt` emits a `response-chunk`
   `finish` event and a `prompt-response` action with the final session
   state and output.
5. The SDK validates the output against `AgentOutputSchema` and resolves
   the promise.
6. The CLI marks the message complete and renders elapsed time. No credit
   balance is consulted or displayed.

## Tool Call Lifecycle

Tool calls always execute on the user's machine:

```
LLM Response (tool_call)          Agent Runtime processes stream
        │                                    │
        ▼                                    ▼
  processStream()  ─── requestToolCall ──▶  SDK run.ts
        │                                    │
        │                              handleToolCall()
        │                                    │
        │                              Executes locally
        │                              (file edit, terminal, search)
        │                                    │
        ◀─────── tool result ───────────────┘
        │
  Feeds result back into next provider call
```

Control-plane reads and validation use the same local dispatch path. A targeted validation call must include the snapshot ID observed before execution; the SDK rejects the call if the workspace is already stale and rejects its result if files mutate while the command is running. This prevents an old compiler/test result or reviewer verdict from clearing a newer change.

Configured file-change hooks can declare a repository-relative `root` for their working directory and a `contractGroup` shared by producer and consumer checks. Any matching member selects the group. A hook without a file pattern selects on changes within its root. Grouped validation reports the participating roots and requires successful results on the same attested snapshot.

Before each new tool attempt, the runtime synchronizes its workspace view with
the host, including for subagents. The attempt retains its original snapshot
and input identity; synchronization never renews an already registered action.
The host advances the workspace for commands with unknown effects only after
observing target entry, including commands that later fail or are cancelled.
Refusals before target entry do not create workspace revisions. A
`stale-authority` refusal permits one workspace refresh per agent run; a second
refusal stops the run. Other execution refusals stop immediately. This recovery
budget is separate from the malformed-tool-call loop guard.

### Staged read-before-edit enforcement

Edit-oriented transaction variants and compatibility handlers participate in a
staged read-before-edit policy. Under
strict-mode edit flows, the runtime requires a recent `read_files`
authorization for each path before an edit is accepted:

- A successful whole-file `read_files.paths` call mints a per-path
  authorization only from authenticated complete lossless bytes and a whole
  raw basis. It remains usable while the exact raw hash matches. Range
  and symbol reads do not grant whole-file authorization; follow-up edits must
  carry their scoped `readCapability`.
- Every complete read result groups its canonical content hash, exact bounds,
  and copy-ready capability under `editAnchor`. SDK v1 results retain legacy
  duplicate fields for compatibility; the runtime strips them from the
  model-visible result. Edit callers copy only `editAnchor.readCapability`;
  truncated results expose no anchor.
- `basedOnRead` (the read capability returned from a fresh `read_files`
  range) is an authenticated opaque `cap.v4` token bound to the canonical
  project identity, normalized target path, issuing run, line range, and
  observation hash and original raw basis. Cross-path and cross-run replay is
  rejected before matching. Historical v3 parsing supplies no fresh raw edit
  authority; obtain a v4 read before editing. Scoped reads remain scoped even
  when their slice covers the visible file.
- A confirmed edit can refresh whole-file authorization from exact after-content
  covered by a committed receipt. The runtime drops previous prepared queues and
  verifies exact bytes again for subsequent mutations. An unchanged path in a
  mixed transaction receives no new authority without its own confirmation.
- Stale-anchor or anchor-not-found failures should be recovered by
  re-reading the exact target range and retrying with the new
  `basedOnRead`, not by guessing from memory. Failure responses never mint a
  replacement capability; only a successful fresh read can issue authority.
- Recovery results use exact `read_files.ranges` selectors whenever the failed
  edit already identifies its line bounds, avoiding wasteful whole-file reads
  and truncation loops on large files.

This policy keeps deterministic edits aligned with the on-disk content the
agent actually inspected, even when multiple agents or generator-driven
steps interleave reads and writes.

### Reviewer / validation gate semantics

When a turn opts into the reviewer/validation gate, the runtime tracks a set
of **pending gate files** plus validation hooks and a reviewer gate, and
exposes a stable structured contract to the user:

- Pending gate files are recorded with a working-tree content marker of the
  form `sha256:<hash>:<byteLength>` so the gate can detect drift between the
  reviewed snapshot and the live file.
- Durable pass freshness is keyed on that same marker: a previously
  recorded pass is only honored if the current file's marker still matches.
  If a credited file drifts, or a change of HEAD invalidates credit for paths
  that are still dirty, the gate reopens instead of finalizing on stale credit.
  A commit-only request can reuse a completed pass on the same checkout, HEAD,
  validation policy, and approved file contents.
- A file **deleted in the changeset** is recorded with the stable marker
  `missing`, which is creditable: the reviewer attests-by-absence, and a
  stable `missing` marker stays credited instead of re-arming the gate on
  every loop. The deletion is still evicted and re-reviewed if the file
  reappears on disk (the marker becomes a present `sha256:...` hash that no
  longer matches).
- Genuinely **unreadable** files (`unreadable:<code>`, missing crypto, etc.)
  still **fail closed**: the gate refuses to mark the turn green rather than
  silently treating an absent or unreadable file as passing, and never
  grants durable credit for a non-creditable marker.
- The user-visible contract is a structured `<gate-state>` block. Tooling
  and downstream agents should parse that block rather than scraping
  surrounding prose.
- Gate state retains file markers, executable modes, and verdicts. Review
  handoffs include a scoped patch against the exact comparison HEAD. When the
  initial patch is clipped, the reviewer uses `get_change_review_bundle` with
  exact `review_paths`, `expected_head`, and successive `patch_offset` values.
  The gate checks those reads before accepting a verdict. A linked worktree
  resolves its local HEAD and the repository's shared refs.
- Versioned reviewer results must attest to every pending file and echo the
  exact fingerprint supplied for that review's file scope. Missing files,
  unsupported schemas, and missing or mismatched fingerprints block credit.
  Specialist reviews also recheck the scoped bytes after the reviewer returns.
  A protocol failure gets one reviewer-only retry, then remains blocked;
  neither `LOOKS_GOOD`, parent-owned requirements, nor a spent retry budget
  grants credit without attestation. Ordinary reviews require all five review
  dimensions and nonempty requirement evidence. Explicit source criteria carry
  IDs into each review, including after `Continue`. A `LOOKS_GOOD` receipt
  with an actionable finding triggers a protocol retry.
- Triage can use bounded text from task-owned untracked files. Specialists
  review at most 200 assigned paths per dispatch, each with its own snapshot
  fingerprint. Explicit runtime criteria remain open until their assigned
  specialist assesses the measured evidence.
- Missing hooks or hooks that match no changed files are surfaced as
  `REDUCED_ASSURANCE`. The progress message reports validation as skipped,
  not passed, even if source review can proceed. A confirmed hook skip or
  exact receipt reuse needs no extra status scan while HEAD is unchanged;
  the gate still compares the approved bytes and rechecks the dirty scope
  before granting credit. View the diff on demand with `/diff`.
- Mixed source and test-coverage findings run through separate repair handoffs.
  The source repair lands first. The test writer gets exact test targets and
  identifies the new cases for the host to run. The coverage findings stay open
  for the matching reviewer, and a resumed gate checks retained case selections
  before granting credit.
- Base2 reuses recognized validation commands within the same run when the
  command, checkout, HEAD, execution profile, and captured inputs match a
  successful receipt. `reuse_validation: false` requests a fresh execution.
- Explicit reviewer bypasses retain the reason, authorization timestamp,
  pending files, fingerprint, and completed validation summary.

For concurrent-instance isolation of mid-turn dirt (`selfMutatedPaths` /
terminal `touchedPaths`), see
[Concurrent gate isolation](./agents-and-tools.md#concurrent-gate-isolation-selfmutatedpaths).

### Git-committer commit guard and COMMIT ANYWAY bypass

Git-committer inspects the owned worktree changes and supplies the commit
message. The SDK prepares a private index from the approved HEAD, verifies
the file bytes and modes, runs commit checks, and publishes the exact Git tree
against the expected branch tip. Unrelated staged changes remain in the
caller's index. Existing partial staging in an owned file blocks delivery.
An authorized push uses the published commit ID and its feature branch.

When the gate system is active (`canSuggestFollowups !== undefined`), the
tool executor (`packages/agent-runtime/src/tools/tool-executor.ts`) runs two
independent `git-committer` spawn guards:

- **Gate-not-green guard:** while the validation/reviewer gate has not
  passed (`canSuggestFollowups === false`), `git-committer` spawns are
  blocked outright. This guard has no bypass.
- **Uncommitted-unvalidated-files guard:** a `git-committer` spawn is
  blocked when one of its `owned_path`s covers a dirty working-tree file
  that has not passed the gate. Path matching is canonicalized on both
  sides and fails closed: an uncertain dirty set or an `owned_path` that
  cannot be canonicalized blocks the commit.
- The published dirty set is scoped to agent-touched files. base2
  (`agents/base2/base2.ts`) publishes `uncommittedUnvalidatedFiles`
  filtered to files the agent actually touched (`touchedFiles`/
  `changedFiles`/`pendingGateFiles`/`gatePassedFiles`), so unrelated files
  left dirty by other agents or processes sharing the repo do not block
  commits.
- When blocked, the error names the specific unvalidated file(s) and
  points at the bypass phrase.

Replying with the exact standalone user message `COMMIT ANYWAY` (trimmed,
case-insensitive exact match only — substring prose and assistant/tool-role
messages do not authorize) durably publishes `commitScopeBypassAuthorized`
plus a `commitScopeBypassRecord` capturing the `unvalidatedFiles` at
authorization time. The bypass:

- skips **only** the uncommitted-unvalidated-files guard, never the
  gate-not-green guard — a commit can never land while validation/review
  is pending or failing;
- is scoped to the recorded file set — a commit claiming a file dirtied
  after authorization is still blocked;
- is durable for the session.

## Consumer-visible change: dependency-manager output `schemaVersion` 2

`dependency-manager` (`agents/dependency-manager/dependency-manager.ts`) is a
publishable bundled agent, so its `set_output` payload is a consumer-visible
contract for external spawners. The payload envelope and the nested
`rollbackReceipt` both carry `schemaVersion`, and both moved from `1` to `2`.

Breaking change in v2:

- `rollbackReceipt.deletedCreatedFiles` now lists **only** the lockfile deletes
  whose `edit_transaction` delete actually applied. In v1 the same field listed
  every delete the rollback _attempted_, including refused or unauthorized
  ones, so a v1 consumer treating it as "files that no longer exist" could be
  wrong.
- The new `rollbackReceipt.undeletedCreatedFiles` carries the remainder: deletes
  that were refused, unauthorized (no complete whole-file read authorization),
  or otherwise unconfirmed.
- A non-empty `undeletedCreatedFiles` forces `rollbackReceipt.status`
  `incomplete` and `rollbackRequired: true`.

Migration for consumers reading v1 semantics:

- Branch on `schemaVersion` (envelope or receipt — they are emitted in lockstep)
  before interpreting `deletedCreatedFiles`.
- To recover the v1 "attempted deletes" set, use
  `[...deletedCreatedFiles, ...undeletedCreatedFiles]`; a full per-attempt audit
  trail remains in `rollbackReceipt.results`.
- Treat a missing `undeletedCreatedFiles` as a v1 payload, not as "nothing left
  behind".

## Session State

Session state persists across prompts within a conversation:

- `sessionState.mainAgentState.messageHistory` — full conversation history.
- `sessionState.fileContext` — project files, knowledge files, custom tools.
- The CLI stores the `RunState` from each run and passes it as `previousRun`
  to the next `client.run()` call.

## Cancellation

When the user presses Escape:

1. CLI aborts the `AbortController`.
2. The `abort` signal propagates through the SDK → agent runtime → AI SDK.
3. `loopAgentSteps` catches the `AbortError` and finalizes the run as
   cancelled.
4. CLI's abort handler shows an interruption notice and marks the message
   complete.

---

## Removed Upstream Hosted Server Path

The upstream Codebuff project routed inference and authentication through a hosted server with product billing, run records, and provider proxying. That path is not part of Openbuff and the hosted web, billing, BigQuery, and free-mode product surfaces have been removed from the active workspace.

Openbuff replaces that entire hop with direct, BYOK provider calls from the local process. No Openbuff credits are deducted, no run records are written to a hosted database, and no telemetry is uploaded.

## Repository context and validation evidence

After the host registers an actor's actual run, template and task input identity, the runtime requests a repository context packet. The host queries reusable source generations and projected knowledge, attests relevant source dependencies, resolves applicable complete procedures, and includes current validation receipts. This occurs before the actor's first model/programmatic execution and also applies to transcript-isolated children through the supervision bridge.

The host reuses the admitted source controller for discovery, `query_index` and confirmed edits. For memory stores with visibility revisions, each provider dispatch checks the revision, including retries. A change refreshes the original actor's query. A failed check withholds recalled records. When detached work finishes, the SDK closes the controller it created. The host owns the lifetime of an injected controller.

Native compiler/test execution captures its dependency baseline before launch. Only successful trusted results with matching post-run dependencies issue validation receipts. The acting child requests current evidence from the host registry at the gate; source/configuration/tool/install changes invalidate it. Terminal procedure facts reuse the execution scanner, including routine Git staging, without introducing staging or supervisor approval requirements.

A deadline, uncertain source coverage, failed lookup, or unavailable optional index produces explicit degraded context. Discovery hints and retrieved memories cannot authorize source edits or execution. The existing workspace/action authority checks remain responsible for mutations. See [repository-intelligence.md](repository-intelligence.md).
