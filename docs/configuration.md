# Openbuff Configuration

English | [简体中文](configuration.zh-CN.md)

Openbuff is local-first / BYOK: all model routing, provider credentials, and
file-change hooks are declared in JSON config files. There is no hosted
backend fallback — every request resolves to a provider you configure.

This document covers where config lives, how multiple config files combine,
and how to wire up `fileChangeHooks` (the verification gate that runs after an
agent edits files).

For normal CLI workflows, start with the [English CLI guide](./cli-guide.md)
or [简体中文使用指南](./cli-guide.zh-CN.md). Configuration files are parsed as
strict JSON. Fences labeled `jsonc` below use comments or fragments for
explanation; remove comments and trailing commas and assemble a complete JSON
object before saving. Complete `json` examples can be copied directly after
substituting your own routes and commands.

## Config file locations

Openbuff uses the profile directory selected by `OPENBUFF_CONFIG_DIR`, or the
platform default (`APPDATA/openbuff` on Windows, then
`XDG_CONFIG_HOME/openbuff` when set, otherwise `~/.config/openbuff`). In the
list below, `<configDir>` means that resolved profile directory.

If **`OPENBUFF_PROVIDER_CONFIG`** is set, it selects one root file plus that
file's includes and implicit fragments. Normal global and ancestor discovery
is skipped. Relative selections resolve against the invocation/configuration
working directory.

Otherwise, files load in this order. Later eligible declarations override
earlier ones, subject to the trust/origin checks below:

1. **`<configDir>/provider-config.json`** — user-global config.
2. **`<configDir>/openbuff.json`** — user-global config (alternate name).
3. **`openbuff.json` from the current directory upward through ancestors**.
   The walk visits at most ten directories, stops on reaching the user's home
   directory or filesystem root, and is unbounded by those home/depth limits
   only when `OPENBUFF_TRUST_ANCESTOR_CONFIG=1`. It does not first require the
   starting directory to be below home. Because the walk is upward, a later
   eligible ancestor declaration can override a nearer project's value.

A home-directory `~/openbuff.json` found during that walk has ancestor/project
origin; it is not the same source as a file in the user-global profile.
Inspect `/provider status` for effective values and source paths.

> **Project trust.** Config from the current directory/ancestor walk (and its
> `openbuff.d/` fragments) is project scope. Until you trust the project it can only tighten policy:
> providers with `apiKeyEnv`, ChatGPT OAuth providers and redefinitions of
> your own providers are ignored; `defaultModel`, `visionModel`, mode, agent,
> failover and semantic-indexing routes are kept only when they resolve to a
> provider you configured; `fileChangeHooks` and `autoFileChangeHooks` are
> ignored; `approvalMode` may only get stricter; `sandbox.mode` cannot be
> turned off. Project skills, `.agents/` agents and `.agents/mcp.json` follow
> the same decision. The interactive TUI asks once per project and lists what
> would be enabled; `openbuff run` and `serve` print a notice and stay
> untrusted. `--trust-project-agents` (TUI, `run`, `serve`) records an
> explicit grant. Decisions are stored in
> `~/.config/openbuff/project-trust.json` (owner-only), keyed by the project's
> real path and a hash of its config files plus `.agents/mcp.json`; any change
> to those files asks again. CI can set `OPENBUFF_TRUST_PROJECT_CONFIG=1`, and
> SDK hosts pass `trustProjectConfig: true | false` to `run()` (omitted uses
> the stored decision). Explicit root selection and user-global files have
> their own trusted origins; included routing or credential declarations
> outside authorized origins still face separate checks. Project trust does
> not grant ancestor-config trust.

> **Credentials:** Config can contain env variable names, not key values.
> `openbuff provider account ... --key-stdin` stores a key in the local user
> config directory on owner-permission platforms and saves an opaque
> `secretRef` bound to that provider ID and HTTPS endpoint. It is an owner-only
> file, not a system keychain. Use `--key-env` on Windows or when local storage
> is unavailable. ChatGPT OAuth remains in its separate `credentials.json`.

Use `/setup` to preview an edit in **Global** (recommended), **This project**,
or the **pinned config**. New global edits use `openbuff.json` under the user
config directory; a lone existing `provider-config.json` is edited in place.
The edit updates only the selected document, not an inherited config or an
included fragment. Review shows when another layer or project trust will
prevent the change from becoming effective. Headless writes require `--scope`;
add `--dry-run` to preview without writing or reading key stdin.

### Fragmented configs (`openbuff.d/`)

Any config file may delegate to a directory of fragments via `extends`,
`include`, or `includes` (or an implicit `openbuff.d/` directory sitting
next to the file). A fragment directory is read alphabetically; each `*.json`
file inside is merged in order before the parent file. This repo ships a
copyable example of this pattern (`openbuff.json.example` plus
`openbuff.d.example/`); copy them to `openbuff.json` and `openbuff.d/` to
adopt it:

```
openbuff.json.example      # root (minimal / pointer)
openbuff.d.example/
  providers.json           # provider definitions
  routes.json              # defaultModel, modes, agents overrides
  indexing.json            # local index settings
  hooks.json               # fileChangeHooks (see below)
```

## What goes in a config

```json
{
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "models": ["gpt-5.5", "gpt-5.4-mini"]
    }
  },
  "defaultModel": "openai/gpt-5.5",
  "modes": {
    "default": "openai/gpt-5.5",
    "plan": "openai/gpt-5.5",
    "executePlan": "openai/gpt-5.5"
  },
  "agents": {
    "thinker": "openai/gpt-5.5",
    "code-reviewer": "openai/gpt-5.5"
  },
  "fileChangeHooks": [
    {
      "name": "typecheck-sdk",
      "command": "cd sdk && bun run typecheck",
      "filePattern": "sdk/src/**/*.ts",
      "timeoutSeconds": 240
    }
  ]
}
```

Substitute models available to your account and commands that exist in your
project. Setting `defaultModel` does not remove existing mode/agent overrides.

### Model routing resolution

For each agent step, Openbuff resolves the model in this priority order:

1. `modes[mode]` for the built-in root agents: `default` (`base`, `base2`),
   `plan` (`base-plan`, `base2-plan`), and `executePlan`
   (`base-execute-plan`, `base2-execute-plan`).
2. `agents[agentId]` for subagents and non-mode agents.
3. `defaultModel` for anything not matched above.
4. An explicit `model` passed by the caller (last resort).
5. **Hard error** — if nothing is configured, Openbuff throws:
   `No model configured for agent '<id>'. Run /setup or set defaultModel
(or agents['<id>']) in your openbuff.json.`

For a run-scoped primary override, use `openbuff run --model <provider/model>`
or SDK `client.run({ ..., model })`. It applies to the root and descendants in
that run, preserves configured failover, and does not persist to a subsequent
turn or alter these configuration files. The remote ACP backend currently
refuses explicit overrides until model negotiation is supported.

There is **no hardcoded per-agent fallback**. The `model:` field on agent
templates is documentation of intent only — it is never read at runtime. This
keeps `openbuff.json` / `routes.json` authoritative for BYOK routing.

Fresh presets seed routes for shipped implementation, repair, review, and specialist agents. These route entries reuse the selected preset model; they do not add provider definitions or credentials. Existing installations preserve their provider settings, and a user with one configured model can route every agent to that same model. `providers.json` changes only when a provider itself is added, removed, or edited.

### Selecting a provider API

An `openai-compatible` provider can advertise both `chat-completions` and
`responses` using `apis`. `defaultApi` selects the API for plain model routes;
existing configurations without these fields keep their current behavior. Both
APIs can use the same base URL and credential. For example, inside one provider:

```jsonc
"apis": ["chat-completions", "responses"],
"defaultApi": "chat-completions",
```

`/provider` offers this choice for custom OpenAI-compatible providers. Select
an API-specific route in `/models`, or use a qualified route such as
`gateway/gpt-5.5#responses` (or `#chat-completions`) in the config or `--model`.
The suffix is a local route selector and is not sent as part of the provider's
model ID. Only declare APIs your gateway actually serves; configuring a route
does not probe it or fall back to a different API just because a request fails.

Responses requests use a stable conversation-scoped prompt cache key by
default. Use `compatibility.promptCacheKey: false` on a provider that rejects
that field; set it to `true` to enable it on Chat Completions only when supported.
This requests cache affinity, not extended retention or a guaranteed cache hit.

### Model discovery auth

OpenAI-compatible providers can discover available models from a provider
endpoint. Inferred discovery endpoints use `<baseURL>/models` (or provider-
specific auto-detection such as Ollama `/api/tags`). A `discovery.endpoint`
lets you point model discovery at a custom catalog endpoint without blocking
local/BYOK workflows.

When a provider has `apiKeyEnv`, discovery auth is controlled by
`discovery.auth`:

- `auto` (default): send `Authorization: Bearer <apiKeyEnv>` for inferred
  endpoints and explicit endpoints on the same origin as `baseURL`; omit it for
  explicit cross-origin endpoints.
- `provider`: always send the provider Authorization header, including to a
  cross-origin custom discovery endpoint you explicitly trust.
- `none`: never send the provider Authorization header for discovery.

```jsonc
{
  "providers": {
    "custom": {
      "type": "openai-compatible",
      "baseURL": "https://api.example.com/v1",
      "apiKeyEnv": "EXAMPLE_API_KEY",
      "models": [],
      "discovery": {
        "strategy": "custom",
        "endpoint": "https://catalog.example.com/models",
        "auth": "provider",
        "arrayPath": "results.models",
        "idPath": "slug",
      },
    },
  },
}
```

### Failover routing

Use a **named route** to specify ordered candidates for one selection. Each
candidate specifies an exact configured provider, model, and optionally an
API and account. For example, with your own gateway substituted for the
illustrative endpoint and model ID:

```jsonc
{
  "providers": {
    "direct": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apis": ["responses", "chat-completions"],
      "defaultApi": "responses",
      "models": ["gpt-5.5"],
      "accounts": { "work": { "apiKeyEnv": "OPENAI_WORK_KEY" } }
    },
    "gateway": {
      "type": "openai-compatible",
      "baseURL": "https://gateway.example/v1",
      "models": ["vendor/gpt-5.5"],
      "accounts": { "team": { "apiKeyEnv": "TEAM_GATEWAY_KEY" } }
    }
  },
  "routes": {
    "coding": {
      "candidates": [
        { "provider": "direct", "model": "gpt-5.5", "api": "responses", "account": "work" },
        { "provider": "gateway", "model": "vendor/gpt-5.5", "account": "team" }
      ]
    }
  },
  "defaultModel": "route:coding"
}
```

You can also use `route:coding` in `modes`, `agents`, or `--model`. A named
route does not inherit the global `failoverModels` list or guess equivalence
from a model name. Trusted config must authorize the entire chain. Accounts on
the same service can share quota; use `quotaGroup` to mark shared limits.

Before any output or tool effect, named routes can switch for unavailable
credentials or model, exhausted quota, a rate limit, or transient transport
failure. A hinted wait on that provider is not shortened to retry early; an
explicitly configured independent quota can be tried instead.
Openbuff avoids returning to a quota-cooled account on subsequent requests
until its cooldown ends. The next attempt still has to meet request
capabilities, spending policy, and the remaining attempt and elapsed-time
budget. Cancellation, content-policy refusals, and
generic validation or permission errors do not switch providers. Sensitive
caller headers and provider-specific options are not forwarded to alternatives.
After observable output or any committed tool dispatch, the generation stops
on error rather than replaying.

#### Legacy global list

The `failoverModels` field (top-level in `openbuff.json` / `routes.json`)
lists model IDs to try as backups for legacy model selections:

```jsonc
{
  "defaultModel": "openai/gpt-5.5",
  "failoverModels": [
    "openrouter/anthropic/claude-sonnet-4.5",
    "opencode-go/glm-5.1",
  ],
}
```

Behavior, matched to the implementation in `sdk/src/impl/failover.ts` and
`sdk/src/impl/llm.ts`:

- **Entry list is model IDs, not provider IDs.** Each entry is routed through
  the same provider-resolution step as the primary, so it must resolve to a
  provider in `providers`.
- **Primary is attempted first when eligible.** Configured and implicit
  ChatGPT OAuth routes honor the request's OAuth exclusion and the local
  rate-limit cache. An excluded OAuth route selects an eligible configured
  BYOK backup before reading OAuth credentials, or returns an actionable
  routing error. The failover list is deduped against
  the primary, so a `failoverModels` entry that repeats the primary does not
  cause a redundant same-model attempt (`resolveModelsToTry`).
- **Duplicate backups are collapsed automatically.** `resolveModelsToTry` also
  dedupes _within_ `failoverModels` itself, preserving first-seen order — so a
  misconfigured list like `["backup-a", "backup-a", "backup-b"]` is treated as
  `["backup-a", "backup-b"]` and the loop never wastefully retries the same
  backup model twice.
- **Failover-eligible errors:** `401`, `403` (auth), `500`, `502`, `503`,
  `504` (server) and `529` (Anthropic overloaded, including an SSE
  `overloaded_error` event on a 200 stream). These match
  `FAILOVER_ELIGIBLE_STATUS_CODES`. Auth errors failover immediately (the
  inner retry loop does not retry them); 5xx and 529 are retried first by the
  inner loop, and only failover once retries exhaust.
- **Auth failures demote the route for the session:** after a `401`/`403`
  failover, later requests start on the backup instead of paying another
  round trip to the failed primary. The demoted route stays in the list as a
  last resort. Default route health is scoped to the captured configuration
  and configured credential values, so unrelated SDK hosts sharing model IDs
  do not demote each other. The process retains at most 64 recently used
  scopes. Custom credential ports are separated by host object identity;
  stored OAuth file metadata revisions invalidate health only on OAuth routes,
  without loading dormant token values. Hosts rotating credentials in place
  inside a custom port must clear health or inject their own registry.
  Credential changes or a restart clear the relevant demotion. The CLI keeps
  a warning line identifying which configured route is being tried next.
- **Retry-only carve-out:** `429` (rate limit) and `408` (timeout) are **not**
  failover-eligible — backoff is the proven response and failing over on 429
  risks cascading load across providers.
- **No-content-yielded gate:** failover fires **only when no content has been
  yielded yet**, so partial output is never duplicated across attempts. If the
  stream has already delivered text, reasoning or tool calls, the error
  surfaces instead. Undelivered tool calls are discarded before retry.
- **One retry owner:** Openbuff disables the AI SDK's automatic retries for
  streaming, text and structured requests. Its shared policy defaults to
  three retries after the initial attempt, with jittered exponential waits
  capped at eight seconds. A valid integer or HTTP-date `Retry-After` hint is
  honoured up to 120 seconds, and one request waits at most 180 seconds in
  total; malformed hints fall back to exponential waits. The wait is
  cancelled with the run, so it never outlives the run deadline. Streaming
  retry status includes a live remaining-time countdown; ticks coalesce into
  one muted CLI line, stop on cancellation/settlement, and do not add attempts
  or renew the captured wait. Historical events without a countdown retain
  their original static-delay display. There is also an elapsed deadline
  across the whole generation, not just its backoff waits.
  Content-policy refusals and aborts do not retry or fail over, even when
  wrapped around a retryable HTTP status. Context repair and OAuth recovery
  consume the same finite request attempt ledger. Streaming, text, and
  structured requests share the coordinator; streaming-only OAuth routes
  cannot serve a nonstreaming request.
- **Dormant credentials:** context-window and vision-capability inspection
  use route metadata without validating API keys. Credentials are validated
  only for the selected request route. A missing backup key cannot block a
  healthy primary; selecting that backup returns an actionable configuration
  error retaining the primary failure as its cause.
- **`preferModelParam` bypass:** on each backup attempt the failover loop sets
  `preferModelParam: failoverIndex > 0` when resolving the agent's model. This
  makes the explicit backup model ID win over mode/agent/defaultModel routing
  for that attempt, so each `failoverModels` entry is actually tried instead
  of being silently re-resolved back to the primary via `openbuff.json`
  routing. The primary attempt (index 0) still honors routing normally.

Failover is independent of `fileChangeHooks`: it is a provider-request-level
mechanism, not a post-edit verification gate.

### Model capabilities

Capabilities (context window, image input, reasoning support, pricing, …) are
resolved **only** from explicit metadata in the provider config:

- `provider.defaultCapabilities` — applied to every model under the provider.
- `provider.modelCapabilities[modelId]` — per-model overrides.

Legacy inference from `contextWindowTokens` / `compatibility.*` has been
removed. Declare capabilities explicitly:

```jsonc
{
  "providers": {
    "pioneer": {
      "type": "openai-compatible",
      "baseURL": "https://api.pioneer.ai/v1",
      "apiKeyEnv": "PIONEER_API_KEY",
      "models": ["claude-opus-4-8", "claude-sonnet-4-6"],
      "defaultCapabilities": { "input": { "image": true } },
      "modelCapabilities": {
        "claude-opus-4-8": {
          "context": { "windowTokens": 200000 },
          "quality": { "tier": "frontier" },
        },
      },
    },
  },
}
```

#### Usage negotiation and pricing

Openbuff bundles a bounded, checked-in capability snapshot derived from
[models.dev](https://models.dev). Runtime requests never fetch that service.
The catalog matches only an exact provider model ID on these exact canonical
routes:

- `openai-compatible` at `https://api.openai.com/v1`
- `anthropic-compatible` at `https://api.anthropic.com` (or `/v1`)
- `openai-compatible` at `https://openrouter.ai/api/v1`

A custom gateway, ChatGPT subscription route, unknown ID, punctuation/date
variant, or model on the wrong seller remains unknown. OpenRouter records never
borrow direct OpenAI or Anthropic prices. The catalog is the lowest-precedence
capability layer; explicit `defaultCapabilities` and `modelCapabilities` still
win. An explicit pricing object is atomic: missing rates are not filled from a
different catalog/discovery schedule.

The generated snapshot records the models.dev API payload hash, a separately
observed upstream revision, generated catalog hash, timestamp, and MIT license.
The API does not attest its Git revision, so the manifest says so rather than
claiming a cryptographic link. Upstream conditional/tiered price schedules are
not flattened: those records can still supply context/output limits and
reasoning support, but pricing remains unknown until tier-aware accounting is
implemented. Verify the checked-in artifact offline with:

```sh
bun run check:model-catalog
```

OpenAI-compatible endpoints differ on whether they accept
`stream_options.include_usage`. Canonical OpenAI and OpenRouter routes request
it by default so late usage after `finish_reason: "tool_calls"` is retained.
Set `compatibility.includeUsage: false` to opt out. For another endpoint known
to support it, set the field to `true`; omission keeps it out of unknown/custom
endpoint requests.

Manual pricing remains available under `defaultCapabilities.pricing` or
`modelCapabilities[modelId].pricing`:

```jsonc
{
  "compatibility": { "includeUsage": true },
  "defaultCapabilities": {
    "pricing": {
      "inputPerMillionTokens": 3,
      "outputPerMillionTokens": 15,
      "cachedInputPerMillionTokens": 0.3,
      "cacheWriteInputPerMillionTokens": 3.75,
      "currency": "USD",
    },
  },
}
```

Canonical input is split into uncached, cache-read and cache-write buckets.
Anthropic-compatible usage is normalized from its raw cache fields; a positive
cache-write bucket without `cacheWriteInputPerMillionTokens` stays unknown
instead of being charged at the ordinary input rate. Missing or contradictory
counts, impossible bucket totals, positive unpriced components and missing or
non-USD currency also stay unknown. These values are per-request estimates,
not provider invoices.

#### Provider-request spending admission

Top-level `spending` selects one root-shared policy for the run and every
foreground, background, retried, failed-over, or supervised-child provider
attempt:

```jsonc
{
  "spending": {
    "mode": "strict-capped",
    "capCents": 250,
    "currency": "USD",
  },
}
```

`strict-capped` reserves before dispatch from the model's full context-window
input bound, enforced output-token ceiling, and worst enabled input/cache rate.
Unknown currency/pricing, a missing context/output bound, subscription routes,
or missing cache-write pricing where writes are possible refuse before the HTTP
request. Explicit zero USD prices remain valid.

For a route that cannot supply such a bound, the opt-in degraded alternative is
explicit and fixed before execution:

```jsonc
{
  "spending": {
    "mode": "estimated-capped",
    "capCents": 250,
    "currency": "USD",
    "estimator": {
      "id": "team-conservative-v1",
      "reservationCents": 25,
      "maxConcurrentAttempts": 2,
    },
  },
}
```

Each unknown/incomplete/failed attempt keeps its whole reservation. Complete
validated usage plus configured USD pricing, or provider-reported cost, can
reconcile it; observed overshoot is retained and blocks later admissions.
Active attempts become held uncertainty after restart. The owner-only authority
record is stored under the configured harness state directory and is shared
across processes with atomic locking. A capped policy fails closed if durable
storage is unavailable or corrupt. `{"mode":"uncapped"}` preserves full-access
execution and reports unknown costs without a local cap. A legacy root agent
`maxCostCents` maps to `strict-capped` when no top-level/run policy is selected;
child caps do not create independent balances. This is local admission, not an
exact remote-billing guarantee: already admitted in-flight requests can still
overshoot.

`/provider models <provider> --refresh` retains discovery provenance in the
owner-only local cache. The bounded response and normalized capability payload
have separate hashes; entries are keyed by endpoint/strategy/extraction
identity and atomically replaced under a cross-process lock. Adding exactly one
matching discovered model persists its complete context/reasoning/pricing
capabilities. Existing provider-default or per-model fields remain
authoritative; duplicate, missing, or partial price records do not fabricate a
complete schedule.

#### Output token ceiling

`context.outputTokens` declares the model's per-response output token ceiling.
It is forwarded to the provider as `maxOutputTokens` on agent streaming
requests when the agent template does not declare its own `maxOutputTokens`.
Precedence: agent template `maxOutputTokens` > per-model
`modelCapabilities[modelId].context.outputTokens` >
`defaultCapabilities.context.outputTokens` > provider default behavior.

For example, set `modelCapabilities["your-model"].context.outputTokens` in
your provider's `openbuff.d/providers.json` to a value supported by that model.
This is a requested ceiling, not a way to exceed the provider's actual output
or context limit. The shipped base and editor agents explicitly request 64,000
tokens, so their template value takes precedence over provider configuration.

Tool and child-agent output has separate limits. Child outputs that fit the
256,000-character parent budget retain their complete strings; structural
limits may still apply. When output is compacted, the receipt reports truncation
and, when persistence succeeds, an `artifactPath` containing the full result.
Read that artifact in ranges if it is too large for a single read. The
provider's `maxOutputBytes` setting controls a transport diagnostic, not the
model's token ceiling or the size of these parent receipts.

Without any of these, the provider's own default applies (the
Anthropic-compatible path defaults to a small ~4k cap, which can truncate
large tool-call payloads such as multi-edit transactions mid-JSON). Caveat:
the `chatgpt-oauth` backend does not support `max_output_tokens`/`max_tokens`,
so the ceiling is a no-op there.

The shipped example `openbuff.d.example/providers.json` sets
`defaultCapabilities.context.windowTokens: 500000` on every provider as a
fallback baseline (copy `openbuff.d.example/` into your own `openbuff.d/`
to adopt it). A model that does not declare an explicit
`modelCapabilities[modelId].context.windowTokens` override therefore trims at
~450k tokens (500k − 10% reserve) rather than getting no trimming at all.
Per-model overrides still win over the provider default — declare
`context.windowTokens` on a model when its true context window differs from the
500k baseline. (The 500k value is a repo-local config choice in
`defaultCapabilities`, the field that is read; it does not revive the removed
legacy top-level `contextWindowTokens` field.)

### Indexing and retrieval

The `indexing` config (see the shipped `openbuff.d.example/indexing.json`
example, or an `indexing.json` fragment in your own `openbuff.d/`) controls
the local repository index used by `query_index`. Lexical and graph search run
locally. Semantic indexing is opt-in. It can send queries and eligible source
metadata to the configured embedding model. The embedded backend can include
up to 4,000 characters of implementation text per file. Enable this only when
the provider may receive this data and you accept the associated cost.

`intelligence.backend` defaults to `auto`. Selecting `rust-sqlite` or `embedded`
requires `intelligence.authorizedMigration: true`. An existing repository
authority still determines who can publish. `intelligence.watchBudget.maxWatches`
limits monitored directories independently of the file cap. Inspect `/index status`
for gaps. The weights in the following example apply to embedded ranking.

```jsonc
{
  "indexing": {
    "enabled": true,
    "cacheDir": ".codebuff-index",
    "exclude": [],
    "maxFiles": 20000,
    "weights": {
      "lexical": {
        "fileName": 5,
        "path": 2,
        "symbol": 3,
        "heading": 2.5,
        "concept": 1.5,
        "import": 1,
      },
      "graph": {
        "defines": 1,
        "imports": 0.7,
        "references": 0.9,
        "containsHeading": 0.8,
        "mentions": 0.6,
        "calls": 1.1,
      },
      "semanticBlend": 1,
    },
    "semantic": {
      "enabled": false,
      "model": "openai/text-embedding-3-small",
    },
  },
}
```

- `enabled` (`true`) — disables all index construction and queries when false.
- `cacheDir` (`.codebuff-index`) — must be one hidden directory name and may
  not be `.git`. Openbuff owns this directory and only excludes its owned cache
  output from Git.
- `exclude` (`[]`) — additional directory names or ignore-style paths. The
  walker also enforces mandatory sensitive-path rules, nested `.gitignore` and
  `.openbuffignore` files, and default transient/build exclusions including
  `.agents/sessions`, `.omx`, `node_modules`, build output, caches, and
  generated eval logs. Project-local agent definitions elsewhere under
  `.agents` remain indexable.
- `maxFiles` (`20000`, allowed range `100..100000`) — maximum indexed files.
  Traversal is deterministic. If the cap is reached, status reports partial
  coverage, skipped counts, and uncovered prefixes instead of presenting the
  index as complete.
- `lexical` — term-match weights per match location:
  - `fileName` (5), `path` (2), `symbol` (3), `heading` (2.5),
    `concept` (1.5), `import` (1).
- `graph` — code-graph edge weights:
  - `defines` (1), `imports` (0.7), `references` (0.9),
    `containsHeading` (0.8), `mentions` (0.6), `calls` (1.1).
- `semanticBlend` (1) — how strongly semantic similarity blends into the final
  lexical+graph score. Set it to `0` to disable semantic-only contributions.
- `semantic.enabled` (`false`) and `semantic.model` — opt into embeddings with
  an explicitly configured model. Existing vectors are reused by file content
  hash; only changed files are re-embedded.

All ranking weights must be finite and non-negative. Omitting a weight uses the
default shown above.

#### Index lifecycle, status, and repair

Openbuff loads a compatible cached snapshot immediately, incrementally
reconciles it with filesystem changes, and serves the snapshot as explicitly
`stale` while refresh is running. Cache age alone does not force a full parse or
full re-embedding. A full rebuild is reserved for incompatible configuration or
schema changes, an invalid/unowned cache, or an explicit rebuild request.

Index status distinguishes `disabled`, `building`, `ready`, `stale`,
`degraded`, and `empty`. It also reports semantic state, indexed file count,
age, refresh state, parse diagnostics, and partial-coverage details. In the
CLI, use `/index status` to inspect it, `/index explain <query>` to inspect
ranking evidence, and `/index rebuild` to repair the cache. A degraded index
keeps usable last-known-good metadata where possible; returned paths are still
discovery hints and should be verified with `read_files` or `read_subtree`.

The example at `openbuff.d.example/indexing.json` mirrors these defaults.

## Adaptive reasoning

`adaptiveReasoning` defaults to enabled and never changes the resolved model
or provider. Explicit mode, agent, or default reasoning efforts remain
authoritative. Otherwise, the selected model's declared capabilities choose
high effort for planning/debugging/review, medium for implementation and root
orchestration, and low for retrieval or context compression. Models declaring
reasoning unsupported receive no reasoning parameter. A one-model setup simply
reuses that model for every phase. Set `"adaptiveReasoning": false` to disable
this fallback.

## Context budget and proactive retrieval

Openbuff ships several context-window reductions (context budget ledger,
model-aware semantic compaction, proactive retrieval caching, git_status
gating, and tool-result lifecycle trimming). The Base2 context planner can be
selected in trusted configuration with `"contextPlanner": "shadow" | "active" | "legacy"`
(or SDK `run({ contextPlannerMode: ... })`):

- **`active` (default for eligible Base2 roots):** separates provider-only context from settled history, tracks explicit user requirements with source links and conservative supersession, and reuses scoped verified archive spans across steps while task/workspace observations remain current. Retained transcript batches use the existing archive's redaction and retention limits. An estimated budget mismatch selects the legacy builder before dispatch; it never triggers a second generation.
- **`shadow`:** builds and compares a local alternative at the request boundary. The legacy request still goes out once; shadow does not write transcript batches or change fallback/replay authority.
- **`legacy`:** uses the prior request assembly. Exact matched-span archive recovery still applies. Non-Base2 roots, supervised descendants, strict project-only readers and read-only replay keep their legacy request path.

`context_plan` events carry estimates, stable-prefix agreement, selection and
fallback reason, and omitted-directive count. They expose no prompt text or
hashes and do not predict provider cache hits. Workspace/task changes invalidate
retained recovery; a five-second TTL rechecks external plan/evidence changes.

The other reductions retain their code defaults:

- **`progressivePromptDisclosure`** is an SDK/agent option on `createBase2`,
  not a JSON config key. It defaults to `true` when the option is omitted, and
  an explicit `true`/`false` on the option always wins over that default.
  There is no env var for it — pass `progressivePromptDisclosure: false` to
  restore the pre-disclosure prompt assembly. When enabled, verbose advisory
  prompt sections are replaced by `read_files` pointers to
  `agents/guides/*.md`.
- **`progressiveToolDisclosure`** is an SDK/agent option on `createBase2`, not
  a JSON config key. It defaults to `true`: base2 starts with its core tool
  surface. `tool_search` lists the purpose and aliases of matching tools without
  their schemas. An exact, unique name or alias (such as `run tests`) stages
  the matching tier for the next model step and reports `autoLoaded`, saving a
  separate `tool_load` call. For broad or ambiguous searches, choose a tier with
  `tool_load`; pass `loadIfExact: false` for search-only results. Set
  `progressiveToolDisclosure: false` to expose the full mode-allowed surface up
  front. Search and loading both honor the mode-resolved `fullToolSurface`;
  plan mode cannot unlock code edits or terminal execution. Loading a schema
  does not execute the tool or grant approval. There is no env var.
- **`unlockedTiers`** seeds tiers in the initial static surface for SDK/agent
  embedders; it is not a JSON config key. With progressive disclosure enabled,
  the default is `[]` (core only); with the explicit full-surface opt-out,
  omitted tiers preserve the historical full surface. Mode gates always apply.
- **`maxReviewerRepairRounds`** is an SDK/agent option on `createBase2` (also
  not a JSON config key). Default **unlimited** (progress-gated: no-progress
  fingerprint and incomplete-receipt exits). Optional positive integer cap,
  max `20`. When omitted, it resolves from
  `OPENBUFF_MAX_REVIEWER_REPAIR_ROUNDS` only when that env is a valid positive
  int; unset/invalid → unlimited. Explicit option values win over the env.
  Counters still track rounds for telemetry; NON_BLOCKING findings still burn
  the counter under LOOKS_GOOD-only finalization.
- **`maxRepairRounds`** is an SDK/agent option on `createBase2` (not a JSON
  config key). Default **unlimited** (progress-gated). Optional positive int
  cap, max `20`. When omitted, resolves from `OPENBUFF_MAX_REPAIR_ROUNDS` only
  when set to a valid positive int; unset/invalid → unlimited. Explicit option
  values win over the env. Validation keeps repairing on parseable failures
  until progress guards fail; infrastructure failures still use reduced
  assurance.
- **`maxSpecialistRepairRounds`** is an SDK/agent option on `createBase2` (not
  a JSON config key). Default **unlimited** (progress-gated). Optional
  positive int cap, max `20`. When omitted, resolves from
  `OPENBUFF_MAX_SPECIALIST_REPAIR_ROUNDS` only when set to a valid positive
  int; unset/invalid → unlimited. Explicit option values win over the env.
- **`maxMissingOutputRetries`** is an `openbuff.json` key (and an SDK run
  option). Default **unlimited**: a structured-output agent that ends its
  turn without calling `set_output` is re-prompted on every turn-end until
  a configured `maxAgentSteps` cap or user cancellation ends the run.
  Setting a positive integer caps those retries; after the cap the parent
  receives a null structured value. Configure in `openbuff.json` as
  `"maxMissingOutputRetries": 3`, or set the
  `OPENBUFF_MAX_MISSING_OUTPUT_RETRIES` env var to a positive integer; the
  JSON config wins over the env fallback.
- **`/context`** is a read-only slash command that prints the per-component
  token breakdown recorded for the current turn (advisory telemetry, not a
  hard gate). It also always prints the effective gate repair budgets
  (validation / reviewer / specialist) as `unlimited` by default, or the
  optional positive caps from env (`OPENBUFF_MAX_REPAIR_ROUNDS`,
  `OPENBUFF_MAX_REVIEWER_REPAIR_ROUNDS`, `OPENBUFF_MAX_SPECIALIST_REPAIR_ROUNDS`;
  createBase2 options still win at agent load). Progress guards terminate
  loops when no hard cap is set.
- **Indexing** (`indexing.enabled`, semantic settings) controls the local
  index backing `query_index` and the proactive retrieval cache; see
  [Indexing and retrieval](#indexing-and-retrieval) above.

All reductions and gates are on by default, including progressive prompt
disclosure; opt out of it with an explicit
`progressivePromptDisclosure: false` option, since that flag has no env var.
The full tool surface is not on by default: base2 starts core-first and loads
allowed tiers on demand. Set `progressiveToolDisclosure: false` to restore the
historical full static surface, or use `unlockedTiers` to seed a static tier
subset. Gate repair loops default to unlimited/progress-gated;
optional env or createBase2 caps remain available.

## Merge semantics

Configuration discovery loads user-global files before the current-directory
and upward ancestor walk. Within an include tree, fragments load before the
declaring parent. Later eligible declarations use **override wins** semantics;
this is not a global → ancestor → nearest-project ordering.
Most fields use shallow-record merge (`{ ...base, ...override }`): the
override entry replaces the base entry for the same key. Providers, routes,
modes, agents, and reasoning efforts all follow this rule. A same-ID provider
is replaced as a whole, rather than deep-merging its fields.
The `execution` block replaces the earlier block as a whole; omitting it
inherits the earlier declaration, including its declaring file.

### `fileChangeHooks` — concat-with-dedup

`fileChangeHooks` is the exception: it is **concatenated** rather than
replaced, so a project can extend the global hook set without re-declaring it.

- **Identity key:** `command + filePattern + name`. Two hooks with the same
  command, filePattern, and name are considered the same hook.
- **Override wins on conflict:** if a project hook matches a global hook's
  identity, the project's version replaces the global one (e.g. to raise a
  timeout or tweak a command) but keeps the global hook's position in the
  ordering.
- **Ordering:** base (global) entries that are not overridden come first, in
  their original order, followed by override-only entries in override order.
- **Dedup within base:** duplicate entries inside the same layer are collapsed.

This means a global `~/.config/openbuff/openbuff.json` can define a broad
typecheck hook, and a project `openbuff.json` (or `openbuff.d/hooks.json`)
can add project-specific hooks or tune the global one without losing either.

Example:

```jsonc
// ~/.config/openbuff/openbuff.json (global)
{
  "fileChangeHooks": [
    {
      "name": "prettier",
      "command": "prettier --check",
      "filePattern": "**/*.{ts,tsx}",
    },
  ],
}
```

```jsonc
// openbuff.d/hooks.json (project)
{
  "fileChangeHooks": [
    {
      "name": "typecheck-sdk",
      "command": "cd sdk && bun run typecheck",
      "filePattern": "sdk/src/**/*.ts",
      "timeoutSeconds": 240,
    },
    // Override the global prettier hook to also write fixes.
    {
      "name": "prettier",
      "command": "prettier --write",
      "filePattern": "**/*.{ts,tsx}",
    },
  ],
}
```

Merged result (in order): `[prettier (project version), typecheck-sdk]`.

## Filesystem sandbox

Agent runs have unrestricted filesystem access by default. File tools accept
absolute paths and paths relative to the current project, including `../`.
Agents can read config directories and logs, search other directories, use
external terminal working directories, and edit temporary files.

To opt into containment, add this to `openbuff.json`:

```json
{
  "sandbox": {
    "mode": "project"
  }
}
```

Project mode restricts file tools and terminal path checks to the project and
OS temporary directories. It also restores sensitive-file filtering and
protections for temporary job logs, capture evidence, and executable files.
This is a tool-level policy; the portable terminal backend does not isolate
subprocesses at the OS level or restrict their network access.

For additional writable directories, use absolute `sandbox.allowPaths`:

```json
{
  "sandbox": {
    "mode": "project",
    "allowPaths": ["/opt/my-workspace", "/var/log/my-service"]
  }
}
```

Declare these paths in your user-global config. Project/ancestor fragments
can grant additional paths when `OPENBUFF_TRUST_PROJECT_READABLE_ROOTS=1`;
otherwise their entries are ignored. Existing `readableRoots` remain read-only
exceptions in project mode. An omitted sandbox block inherits any earlier
config block; `"sandbox": { "mode": "unrestricted" }` explicitly disables it.
Each run captures its policy, including its subagents, independently of other
concurrent runs. Changes apply on the next run.

## Terminal timeout policy

Built-in terminal commands capture `terminalTimeoutPolicy` from configuration.
SDK callers can also pass it to the client or a run; an explicit run/client
policy replaces the configuration policy, including an explicit empty object.
Policies are validated and frozen before asynchronous setup. Tool payloads
cannot replace them.

```json
{
  "terminalTimeoutPolicy": {
    "defaultSyncSeconds": 120,
    "maxSeconds": 900,
    "allowUnbounded": false
  }
}
```

- `defaultSyncSeconds` explicitly opts omitted SYNC commands into an execution-time
  bound. Without a selected policy, terminal commands have no automatic local timeout.
  A selected default starts after admission, not while waiting for approval,
  and is shortened by `maxSeconds` when present.
- `maxSeconds` caps explicit finite and `-1` requests for SYNC/BACKGROUND
  commands. It also bounds omitted BACKGROUND requests. These finite limits
  are registered at the original action admission, so deriving a request or
  transferring a job cannot restart or remove the cap.
- `allowUnbounded: false` explicitly selects a bounded SYNC policy. Without a
  selected default or maximum, omitted/`-1` SYNC commands then use a 120-second
  execution-time fallback. BACKGROUND requires `maxSeconds` for a local cap.
  Unconfigured terminal and manual `/bash` commands remain locally unbounded.

Durations must be finite, positive and representable in whole milliseconds.
Large accepted defaults use bounded timer chunks instead of overflowing Node's
one-shot timer range. A finite parent/run deadline and user cancellation still
apply. Partial output and owned-process cleanup observations are retained.
Interactive `/bash` commands also honor the captured policy.

Configuration fragments merge the individual fields. Until the project is
trusted, both declarations and include requester chains can only tighten the
user's policy: a repository cannot raise caps or replay an earlier, looser user
fragment. Project-controlled requester files participate in the trust hash,
including when reached through a user config include.

## Execution backend

The SDK and ordinary local CLI runs can select an execution profile through
an optional `execution` block. Declare it in the user-global configuration
directory or the exact file selected by `OPENBUFF_PROVIDER_CONFIG`. Includes
retain their own origin: an external included file does not inherit its
parent's execution trust. Project and ancestor read-trust flags do not grant
execution trust. An untrusted execution declaration fails startup.

```json
{
  "execution": {
    "profile": {
      "policy": "workspace-write",
      "preferredBackend": "native-exec",
      "required": [
        "exact-env",
        "filesystem-isolation",
        "process-tree-containment"
      ],
      "optional": ["network-isolation"],
      "allowBackendFallback": false
    },
    "native": {
      "artifact": {
        "path": "/absolute/installation/openbuff-native",
        "sha256": "<trusted lowercase SHA-256 of the installed artifact>",
        "platform": "linux-x64-gnu",
        "crateVersion": "0.1.0",
        "workspaceProtocol": "1"
      },
      "bwrap": {
        "path": "/usr/bin/bwrap",
        "sha256": "<trusted lowercase SHA-256 of bubblewrap>"
      },
      "runtimePaths": ["/usr", "/bin", "/lib", "/lib64"],
      "network": "deny",
      "landlock": "optional"
    }
  }
}
```

Replace both checksum placeholders with trusted 64-character lowercase hex
digests. Paths must be absolute. Native setup verifies the artifact and
performs an owned version/clock probe within the original run deadline and
a two-second setup cap. Failed verification or unconfirmed setup cleanup
prevents target dispatch. The version probe alone does not establish OS
enforcement.

The current native adapter supports Linux x64 GNU one-shot shell, background,
diagnostic and native-role processes. Other platforms and process families
remain unavailable for native selection. Required capabilities must all be
available; optional capabilities may remain unenforced. Full-access profiles
inherit networking and do not provide filesystem or process-tree isolation.
`portable-ts` selects the existing portable adapter and omits `native`.
Explicit SDK `executionProfile` or `nativeExecution` options replace the
entire configuration decision; the SDK caller owns injected installations.

### Plan-mode terminal enforcement

Native provisioning remains **opt-in** through the trusted `execution` block
or explicit SDK native installation/calibration injection. Openbuff does not
build, download or install a sandbox just because a plan requests a command.
Without verified native enforcement, plan-lineage terminal commands are
refused with `plan_mode_read_only`; lexical approval and `allow-all` do not
provide an alternative execution path.

The host captures plan ancestry and binds each terminal action to a read-only,
`native-exec` profile requiring exact environment, filesystem isolation,
network isolation and process-tree containment. Required host/parent
capabilities are retained, and portable fallback is disabled even when the
broader execute profile permits it. Copies, derived/rebound requests,
resource reuse and detached jobs cannot widen that registered authority.
Every required mechanism must be observed as enforced before target entry.
Terminal overrides are refused in plan mode because they have no verified
native read-only execution contract.

All mounted host paths, including project and runtime paths, are read-only;
subprocesses inherit the restrictions. The sandbox's private `/tmp` remains
writable and does not expose host temporary files. Host-owned journals, logs
and explicitly permitted plan-artifact tools are separate from this command
sandbox. File/search tools, provider calls and existing execute-mode behavior
remain unchanged. Non-plan agent profile declarations retain their existing
lexical ceilings, not a new OS read-only guarantee.

The current native platform cell is Linux x64 GNU. Other platforms or
unavailable kernel mechanisms refuse plan terminal execution. Unsupported
native infrastructure families may require an explicitly configured host
fallback; that fallback never relaxes the plan terminal requirements.

## Harness approval mode

`approvalMode` controls when terminal effects pause for confirmation:

Use `openbuff --approval-mode balanced` for a session override, or change it
in chat with `/permissions balanced`. Run `/permissions` to see the choices
and current setting. `/permissions reset` returns to your JSON configuration.
Changes apply to the next run; a command already awaiting approval keeps the
policy captured when its run started.

Headless and server invocations accept the same flag:

```bash
openbuff run --approval-mode allow-all "run the tests and fix failures"
openbuff serve --approval-mode balanced
```

For attached sessions, set the policy on `openbuff serve`. The attached
client cannot override the server's command approvals.

```jsonc
{
  "approvalMode": "balanced", // balanced | strict | allow-all
}
```

- `balanced` is the default. Dependency changes, commits, feature-branch
  pushes, pull requests, and ordinary downloads proceed without prompts.
  Destructive operations, default-branch pushes, releases, deployments,
  migrations, uploads/remote shells, and arbitrary code evaluation ask once.
- `strict` asks for every classified package, Git, remote, or destructive
  effect.
- `allow-all` suppresses approval prompts. Filesystem access is controlled
  separately by `sandbox`; it defaults to unrestricted.

Ordinary reads, searches, project scripts, builds, and tests run without
approval prompts in `balanced` and `strict`. Inline interpreter evaluation
(for example `python -c`) and shell syntax the classifier cannot resolve
still ask in these modes. `allow-all` also permits those commands without
prompting; malformed commands remain rejected. Use the JSON setting above
to keep your preference across CLI sessions. SDK runs honor the same loaded
configuration; an explicit SDK `approvalMode` option overrides it.

## File-change hooks (verification gate)

`fileChangeHooks` are the commands Openbuff runs automatically after an agent
edits files. They power the "verification gate" — typechecks, linters, and
tests that block the agent from ending its turn until they pass.

Only when a trusted project explicitly sets `autoFileChangeHooks: true`,
Openbuff infers validation hooks from common project manifests and merges them
with configured `fileChangeHooks` using the concat-with-dedup rules above.
When unset or `false`, only explicitly configured hooks run; inferred commands
are disabled by default because project manifests may describe
repository-controlled code.

Inferred hooks currently include:

| Manifest                               | Inferred hooks                                                                                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `package.json`                         | `bunx eslint .` when `eslint` is listed in `dependencies` or `devDependencies`; `bunx tsc --noEmit` when `typescript` is listed. Openbuff does not infer or execute `package.json` scripts by default. |
| `go.mod`                               | `gofmt -l .` checked through a non-mutating pipeline, `go vet ./...`, `go test ./...`                                                                                                                  |
| `Cargo.toml`                           | `cargo fmt --check`, `cargo clippy --all-targets --all-features -- -D warnings`                                                                                                                        |
| `pyproject.toml` or `requirements.txt` | `ruff check .`                                                                                                                                                                                         |
| `Gemfile`                              | `rubocop`                                                                                                                                                                                              |
| `Package.swift`                        | `swift-format lint --recursive .`                                                                                                                                                                      |
| `*.csproj`                             | `dotnet format --verify-no-changes`                                                                                                                                                                    |

These commands are validation-only by default. For safety, inferred hooks use fixed
commands selected from dependency/manifest presence; they do not run
repo-controlled `package.json` scripts unless you explicitly add those commands
as configured `fileChangeHooks`. If an inferred tool is missing, the hook
reports the shell error for that command; install the tool, add an overriding
hook with a project-specific command, or disable inferred hooks with
`autoFileChangeHooks: false`.

### Hook fields

```jsonc
{
  "name": "typecheck-sdk", // optional, used for display + dedup identity
  "command": "cd sdk && bun run typecheck", // shell command, run from repo root
  "filePattern": "sdk/src/**/*.ts", // optional glob; hook runs only when a changed file matches
  "timeoutSeconds": 240, // optional; omitted/-1: no local cap, maximum finite value 3600
}
```

Omitting `timeoutSeconds` adds no local timeout. Use a positive value for an
explicit local bound, or `-1` for explicitly unbounded work; the host's finite
parent deadline and user cancellation still apply. Positive configured values
are capped at 3,600 seconds.

- A hook **without** `filePattern` runs on every file change.
- A hook **with** `filePattern` runs only when at least one changed file
  matches the glob (matched against the repo-root-relative path).
- Hooks run from the repository root, so use `cd <pkg> && …` to scope a
  command to a package.

### Hook naming convention

The `name` field is a **free-form string** — there is no schema field or
validation enforcing a naming pattern. However, the orchestrator's repair loop
surfaces hook names directly in gate-state boxes and repair guidance (e.g.
`typecheck-sdk failed (exit 1)`), so a consistent prefix convention makes it
immediately clear to the agent _what kind_ of validation failed and how to
react.

**Convention: prefix hook names with their validation category.**

| Prefix       | Purpose                                | Example name         |
| ------------ | -------------------------------------- | -------------------- |
| `typecheck-` | TypeScript / language typechecking     | `typecheck-sdk`      |
| `lint-`      | Linters (eslint, prettier, ruff, etc.) | `lint-cli`           |
| `test-`      | Test suites (unit, integration, e2e)   | `test-agent-runtime` |
| `build-`     | Compilation / bundling                 | `build-sdk`          |

- **Why a convention, not a schema field?** The `FileChangeHook` type has no
  `kind`/`category` field — adding one would require a migration of all
  existing `hooks.json` configs and provider-config merge logic. A naming
  prefix is zero-cost, backward-compatible, and sufficient for the agent to
  infer the failure category from the `hookName` string.
- **Mixed prefixes are fine.** A repo can have both `typecheck-*` and `lint-*`
  hooks; the gate runs all matching hooks and reports each by name.
- **No prefix is also fine** — a hook named `prettier` or `my-custom-check`
  still works; the agent just won't get the category hint in its repair
  guidance.

### Recommended recipe (this repo)

This monorepo has independent `typecheck` scripts per package, so a single
root-level `bun run typecheck` would re-check unrelated packages. The
per-package pattern below scopes each hook to the package whose files changed,
keeping the gate fast and avoiding false blockers from unrelated failures.

```jsonc
// openbuff.d/hooks.json
{
  "fileChangeHooks": [
    {
      "name": "typecheck-common",
      "command": "cd common && bun run typecheck",
      "filePattern": "common/src/**/*.ts",
      "timeoutSeconds": 180,
    },
    {
      "name": "typecheck-sdk",
      "command": "cd sdk && bun run typecheck",
      "filePattern": "sdk/src/**/*.ts",
      "timeoutSeconds": 240,
    },
    {
      "name": "typecheck-cli",
      "command": "cd cli && bun run typecheck",
      "filePattern": "cli/src/**/*.{ts,tsx}",
      "timeoutSeconds": 240,
    },
    {
      "name": "typecheck-agents",
      "command": "cd agents && bun run typecheck",
      "filePattern": "agents/**/*.ts",
      "timeoutSeconds": 180,
    },
    {
      "name": "typecheck-.agents",
      "command": "cd .agents && bun run typecheck",
      "filePattern": ".agents/**/*.ts",
      "timeoutSeconds": 180,
    },
    {
      "name": "typecheck-agent-runtime",
      "command": "cd packages/agent-runtime && bun run typecheck",
      "filePattern": "packages/agent-runtime/src/**/*.ts",
      "timeoutSeconds": 240,
    },
    {
      "name": "typecheck-indexer",
      "command": "cd packages/indexer && bun run typecheck",
      "filePattern": "packages/indexer/src/**/*.ts",
      "timeoutSeconds": 180,
    },
  ],
}
```

### Tips

- **Scope by package** to avoid one package's failing test blocking work in
  another. Each hook's `filePattern` should match only the files that hook
  validates.
- **Use `name`** so the gate output identifies which hook ran, and so a
  project can override a global hook by identity.
- **Set `timeoutSeconds`** generously for typechecks (240s+) — a timed-out
  hook is treated as a failure and blocks the turn.
- **Hooks are additive across layers.** Put universally-useful hooks (e.g.
  prettier) in `~/.config/openbuff/openbuff.json` and project-specific hooks
  in the repo's `openbuff.d/hooks.json`. See
  [Merge semantics](#filechangehooks--concat-with-dedup) for how they combine.

## See also

- [Local / BYOK provider mode](./local-mode.md) — provider setup, presets,
  `/setup`, `/provider`, `/models` commands.
- [Environment variables](./environment-variables.md) — `apiKeyEnv` names,
  `OPENBUFF_PROVIDER_CONFIG`, `OPENBUFF_TRUST_ANCESTOR_CONFIG`.
- [Codebuff → Openbuff migration](./codebuff-to-openbuff-migration.md) —
  notes on the legacy brand rename.
