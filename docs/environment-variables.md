# Environment Variables

English | [简体中文](environment-variables.zh-CN.md)

## Quick Rules

- Public client env: `NEXT_PUBLIC_*` only, validated in `common/src/env-schema.ts` (used via `@codebuff/common/env`).
- LLM provider keys: validated in `packages/internal/src/env-schema.ts` (used via `@codebuff/internal/env`). The hosted-backend DB/auth/email server secrets have been removed from this repo.
- Runtime/OS env: pass typed snapshots instead of reading `process.env` throughout the codebase.
- `OPENBUFF_ASCII=1` or `TERM=dumb` selects ASCII separators and truncation markers for the workspace header and ASCII truncation in the workspace extensions view. File content and other views may still use Unicode.
- `OPENBUFF_WORKSPACE_HOST` is an internal identity marker set only for the initial persistent workspace pane. Openbuff consumes it at startup.
- `OPENBUFF_WORKSPACE_BENCHMARKS=1` enables opt-in workspace latency, inventory and disk fixture tests.
- `OPENBUFF_REDUCED_MOTION=true` (or `1`) keeps the CLI cursor and activity labels static. Run status and Stop remain available.
- `IPINFO_TOKEN` is only relevant to legacy/upstream hosted flows. Openbuff local/BYOK CLI usage does not require it.
- `CODEBUFF_FULL_TELEMETRY=true` or `CODEBUFF_FULL_TELEMETRY_IDS=user-id,email@example.com`
  disables client analytics sampling for targeted debugging. Use sparingly because it can send full CLI log payloads.

## Env DI Helpers

- Base contracts: `common/src/types/contracts/env.ts` (`BaseEnv`, `BaseCiEnv`, `ClientEnv`, `CiEnv`)
- Helpers: `common/src/env-process.ts`, `common/src/env-ci.ts`
- Test helpers: `common/src/testing-env-process.ts`, `common/src/testing-env-ci.ts`
- CLI: `cli/src/utils/env.ts` (`getCliEnv`)
- CLI test helpers: `cli/src/testing/env.ts` (`createTestCliEnv`)
- SDK: `sdk/src/env.ts` (`getSdkEnv`)
- SDK test helpers: `sdk/src/testing/env.ts` (`createTestSdkEnv`)

## Loading Order

Bun loads (highest precedence last):

- `.env.local` (Infisical-synced secrets, gitignored)
- `.env.development.local` (worktree overrides like ports, gitignored)

## Openbuff and Codebuff Environment Variables

Document only environment variables that are implemented in code. During the fork transition, several `CODEBUFF_*` names remain supported only as legacy compatibility aliases or existing internal names:

- `OPENBUFF_LOCAL_MODE` controls local/BYOK mode. `CODEBUFF_LOCAL_MODE` is NOT supported (removed in the BYOK purge).
- `OPENBUFF_PROVIDER_CONFIG` points to provider configuration JSON. `CODEBUFF_PROVIDER_CONFIG` is NOT supported (removed in the BYOK purge).
- `OPENBUFF_INTELLIGENCE_BINARY` selects an absolute path to a trusted local index executable on supported hosts. `OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE=1` requires native availability during automatic selection.
- `OPENBUFF_SDK_NATIVE_MODE` selects SDK build packaging: `host` (default without an assets directory) keeps a sibling sidecar; `production` requires all five targets under `dist/native/<target>/`.
- `OPENBUFF_SDK_NATIVE_ASSETS_DIR` is an absolute SDK build input directory containing exactly `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64` and `win32-x64`, each with its native executable and `repository-intelligence-manifest.json`. Setting it defaults the mode to `production`; manifests, hashes and executable target headers are checked before staging. Production release candidates require this full roster.
- `OPENBUFF_SDK_INTELLIGENCE_BINARY` optionally selects the sidecar build input in SDK `host` mode. Production mode rejects this single-binary override. These SDK build variables are not consumer runtime lookup paths.
- `OPENBUFF_BENCH_QWEN3_EMBEDDING_SHA256` opts the repository benchmark into local hybrid measurements. Set the lowercase digest of the installed `qwen3-embedding:0.6b` model on the local Ollama service. The benchmark checks model identity and records missing or degraded measurements.
- `OPENBUFF_REPOSITORY_AUTHORITY_SOCKET` selects an absolute Unix socket or a local Windows named pipe (`\\.\pipe\openbuff-authority-<name>`) for a worktree with a native daemon store binding. The SDK reads it from the captured host environment. Before cutover, SDK runs and their detached work hold a daemon enrollment through cleanup, and the TS mutation broker enrolls individual writes. After cutover, SDK file changes, normalized index publication, and private turn snapshots use the daemon. The managed worktree panel uses the same socket for worker custody, validation receipts, and publication to a dedicated local Git ref.
- `OPENBUFF_WORKTREE_VALIDATION_COMMAND` is a host-supplied JSON argv array for the managed Worktrees panel. The first element is an absolute executable path. On confirming publication, Openbuff runs the command in each selected checkout with the same captured contract and requires matching successful receipts.
- `OPENBUFF_TELEMETRY=0` (also `false` or `off`) disables runtime analytics. `DO_NOT_TRACK=1` is honored as a standard compatibility opt-out. The interactive local CLI currently emits no analytics, but these controls also cover shared runtime code used by integrations.
- `CODEBUFF_API_KEY` is a legacy upstream compatibility name for Codebuff API authentication and any live tests that still exercise that compatibility path. Openbuff local/BYOK provider mode does not require a Codebuff API key.
- `OPENBUFF_GIT_BASH_PATH` is the primary Windows bash path override used by the SDK terminal command helper. `CODEBUFF_GIT_BASH_PATH` remains a compatibility fallback.
- `OPENBUFF_EDIT_BLOCKS` controls whether `edit_transaction` accepts plain-text SEARCH/REPLACE edit blocks for its `edits` payload. It is **on by default** (since 2026-10-18): when the variable is unset, block payloads are accepted alongside the JSON array form. Set it to `0`, `false`, or `off` (case-insensitive, or empty) to disable the block format; set it to `1`, `true`, `yes`, or `on` to keep it enabled. Unknown non-falsy values are also treated as enabled — only an explicitly falsy value disables. When enabled, the provider schema gains an additional string arm for the block payload; when disabled, the tool surface stays exactly the pre-feature JSON-array surface.
- `OPENBUFF_PROCESS_SUPERVISION` controls whether subagents run in separate supervised child processes. It is **on by default** wherever the supervised child can be launched: running under Bun from source (the child entry file on disk) on Linux or macOS. Under Node, inside the compiled CLI binary, and on Windows the child cannot be launched, so subagents run in-process; explicitly setting the variable to `1`, `true`, `yes`, or `on` there logs a warning and still runs in-process. Set it to `0`, `false`, `no`, or `off` (case-insensitive) to always run subagents in-process; any other value keeps the default. Previously this flag was opt-in (off unless set). When supervision is on, the default seam starts a parent→child RPC bridge on a Unix socket inside the spawn sandbox and the supervised child runs the REAL agent loop with its parent-callback deps (LLM prompts, client callbacks, database/billing calls) supplied over that bridge; transport-level child crashes are retried up to 3 times. Only spawns without a bridge socket — e.g. a custom seam that supplies no parent handler table — return the structured unsupported-deps receipt instead of running.
- `OPENBUFF_AGENT_BROWSER_PATH` selects the host's native `agent-browser` executable for rendered `researcher-web` reads. Use an absolute path to the verified Linux x64 GNU binary from `agent-browser` **0.41.2**, not the Node launcher. If unset, Openbuff checks the host's absolute `PATH` entries for the same pinned bytes. `CHROME_PATH` or `CHROMIUM_PATH` can select the Chrome/Chromium executable. Openbuff does not install a browser or `agent-browser` during a run.
- `CONTEXT7_API_KEY` is optional and used only by the `read_docs` tool (Context7). When it is unset or blank, requests go out with no `Authorization` header. If Context7 then answers 401/403, `read_docs` returns `status: 'auth_required'` naming this variable; a 429 returns `rate_limited` with `retryAfterSeconds`. Get a key at https://context7.com/dashboard.
- `CODEBUFF_CHATGPT_OAUTH_TOKEN` is the legacy ChatGPT OAuth token name. `OPENBUFF_CHATGPT_OAUTH_TOKEN` is implemented as an alias; the SDK resolves `CODEBUFF_CHATGPT_OAUTH_TOKEN ?? OPENBUFF_CHATGPT_OAUTH_TOKEN` (`sdk/src/env.ts`), so the legacy name takes precedence over the alias (reversed from the API-key ordering).
- `NEXT_PUBLIC_CODEBUFF_APP_URL` remains the required public app URL field. `NEXT_PUBLIC_OPENBUFF_APP_URL` is implemented as an optional public client env field in `common/src/env-schema.ts`, but current accessors still require and read the Codebuff-named URL for the primary app URL.

`CODEBUFF_API_KEY` functions as a runtime fallback (`OPENBUFF_API_KEY ?? CODEBUFF_API_KEY` in `sdk/src/env.ts`, Openbuff primary). `CODEBUFF_CHATGPT_OAUTH_TOKEN` also has an `OPENBUFF_*` alias but with reversed precedence (legacy name primary). `OPENBUFF_GIT_BASH_PATH` takes precedence over the legacy `CODEBUFF_GIT_BASH_PATH` fallback.

Context-budget and proactive-retrieval behaviors remain code-default (no new
env vars). Progressive prompt disclosure has no env var at all:
`progressivePromptDisclosure` and `progressiveToolDisclosure` are `createBase2`
options (not JSON config keys); both default to `true` and have no env vars.
`progressiveToolDisclosure: false` restores the full static tool surface.
`unlockedTiers` seeds a static tier subset, while progressive mode starts at
CORE and exposes further mode-allowed tiers through `tool_search`/`tool_load`.
Only the gate repair budgets have optional env canaries:

- `OPENBUFF_MAX_REVIEWER_REPAIR_ROUNDS` — optional positive integer string that
  caps the reviewer→repair→re-review loop (max `20`). Unset or invalid →
  **unlimited** (progress-gated). Explicit
  `createBase2({ maxReviewerRepairRounds })` always wins over the env.
  NON_BLOCKING findings still burn the round counter under LOOKS_GOOD-only
  finalization.
- `OPENBUFF_MAX_REPAIR_ROUNDS` — optional positive integer string that caps
  validation-hook repair-editor rounds (max `20`). Unset or invalid →
  **unlimited** (progress-gated). Explicit `createBase2({ maxRepairRounds })`
  always wins over the env.
- `OPENBUFF_MAX_SPECIALIST_REPAIR_ROUNDS` — optional positive integer string that
  caps the specialist→repair→re-review loop (max `20`). Unset or invalid →
  **unlimited** (progress-gated). Explicit
  `createBase2({ maxSpecialistRepairRounds })` always wins over the env.
- `OPENBUFF_MAX_MISSING_OUTPUT_RETRIES` — optional positive integer string that
  caps how many times a structured-output agent is re-prompted after ending
  its turn without calling `set_output`. Unset or invalid → **unlimited**
  (bounded only by the configured step cap). A valid `maxMissingOutputRetries`
  in `openbuff.json` wins over the env.
- `OPENBUFF_MAX_REVIEWER_NO_VERDICT_RETRIES` — optional positive integer string
  that caps how many times the reviewer is retried after returning no
  schema-valid verdict before the user-authorized BYPASS REVIEWER escape is
  offered (max `10`). Unset or invalid → **unlimited** by count; an identical
  rejection for an unchanged snapshot can still stop as non-convergent. Explicit
  `createBase2({ maxReviewerNoVerdictRetries })` always wins over the env. Not
  shown in the `/context` gate-repair-budgets display.
- `OPENBUFF_MAX_SPECIALIST_NO_VERDICT_RETRIES` — optional positive integer
  string that caps how many times the specialist is retried after returning no
  schema-valid verdict before the user-authorized BYPASS REVIEWER escape is
  offered (max `10`). Unset or invalid → **unlimited** by count; repeated
  equivalent failures remain subject to the gate's convergence checks. Explicit
  `createBase2({ maxSpecialistNoVerdictRetries })` always wins over the env. Not
  shown in the `/context` gate-repair-budgets display.

Do not document an `OPENBUFF_*` alias unless the code implements it.

## Releases

Release scripts read `OPENBUFF_GITHUB_TOKEN` (primary) or `CODEBUFF_GITHUB_TOKEN` (compatibility fallback).
