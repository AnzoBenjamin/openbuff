# Openbuff Local/BYOK Provider Mode

English | [简体中文](local-mode.zh-CN.md)

[English CLI guide](./cli-guide.md) · [简体中文使用指南](./cli-guide.zh-CN.md)

Openbuff is local-first software focused entirely on local/BYOK operation with no backend fallback, credits, or Openbuff subscription. You provide your own keys for user-configured providers (such as OpenAI, Anthropic/Claude, OpenRouter, or local models). Openbuff does not require hosted authentication, credits, run tracking, or hosted model inference.

There is absolutely no backend fallback. Every LLM request must resolve to either:

1. an OpenAI-compatible or Anthropic-compatible provider in `openbuff.json`, or
2. a configured ChatGPT/Codex OAuth provider for supported OpenAI models.

Legacy `codebuff.json` / `manicode` config paths and most `CODEBUFF_*` env-var aliases were removed in the BYOK legacy purge; `openbuff.json` and `OPENBUFF_*` are now the primary names. Retained compatibility env names are documented in [Environment Variables](./environment-variables.md), including `CODEBUFF_API_KEY` as a fallback for `OPENBUFF_API_KEY`. See [docs/configuration.md](./configuration.md) for the full config layering and merge semantics.

## Start Openbuff

```bash
openbuff          # primary binary
# codebuff --local  # retained only where the legacy binary alias is installed
```

Openbuff is always local/BYOK — there is no cloud-mode toggle.

Agents have unrestricted filesystem access by default, including config
directories and temporary files. Set `"sandbox": { "mode": "project" }` in
`openbuff.json` to opt into tool-level containment. See
[Filesystem sandbox](./configuration.md#filesystem-sandbox) for additional
allowed paths and policy details.

## Quickstart

1. Install and launch the CLI:

   ```bash
   npm install -g @openbuff/cli
   cd your-project
   openbuff
   ```

2. Configure a provider inside the TUI with `/setup <preset>` (e.g.
   `/setup openai`), or `/provider add` for the interactive wizard.
3. Verify with `/provider status` (loaded config, provider URLs, missing env
   vars) and `/models`.

See [Getting Started](./getting-started.md) for the full walkthrough.

Run `openbuff init` (or `openbuff init --cwd /path/to/project`) to create the
starter `knowledge.md` and `.agents/types/` locally without loading provider
configuration or starting a model run. Existing files are left unchanged;
missing project directories and symlinked agent output directories are refused.

### Load local agents

Top-level declarative Markdown agents still load from trusted `.agents/`
directories. Without a manifest, executable discovery is limited to direct
`.ts`, `.tsx`, `.js`, `.mjs`, and `.cjs` files, excluding declarations, tests,
and artifact filenames. The loader does not scan nested directories for code.

To keep an existing nested definition in place, create `.agents/agent-entrypoints.json`:

```json
["direct-agent.ts", "team/legacy/reader.ts"]
```

List **all** executable entrypoints, including direct files; omit helpers and
Markdown. Use literal `/`-separated paths with letters, digits, `_`, `-`, or
`.` in each segment. Artifact directories (such as `sessions`, `evidence`,
`fixtures`, `scratch`, and `generated`), hidden paths, and symlinks are refused.
Malformed manifests do not fall back to auto-loading direct code. This controls
discovery, not the dependencies a trusted entrypoint can import. Home, parent,
and project roots apply this rule independently; project and parent definitions
still require project trust.

## Operator-approved local playback

On a local interactive Linux terminal, `openbuff --tmux-playback-executable <canonical-absolute-path>` lets the shipped `tmux-cli` agent request playback. Selection is not consent: each run still requires **Allow once** on the exact executable, argv, working directory, actions and timeout. The approval reader (`I`) shows the full request. PLAN, attached, headless and project-sandbox sessions cannot use this lane; there is no shell fallback. Capture or exit alone cannot pass without joined cleanup.

## Coordinate running sessions

Open **Agents (F8)** beside the composer to see the current turn and its agent
tree. Select a child in a spawn receipt to open that agent directly. On narrow
terminals, **Enter** opens activity and **Tab** switches between the roster and
details. Use **←/→** to browse turns, **L** for the current turn, and **H** to
load earlier local turns when available. The activity timeline shows the newest
captured work first. **I** opens the output reader, where **B** browses captured
tool calls and results. **T** shows the full captured task and **S** gives a
steerable agent guidance.

Background workers remain visible in their original turn while a newer turn runs.
Use **C** for **Sessions + inbox**, **U** to filter unread items, and **T** there
to filter items needing attention. Reading an inbox item leaves it available in
the orchestrator’s pending context.

Two Unix CLI sessions under the same Openbuff config profile can link whether
running independently or attached to a local `openbuff serve --socket` host.
Model execution stays in the original process. Openbuff lazily starts a local,
model-free relay. It chooses a private Unix socket in
the config profile when the path fits, or a short owner-private directory
under `XDG_RUNTIME_DIR` or the operating system’s temporary directory. Clients
use the address recorded by the relay, even if their temp directories differ.
Standalone linking is unavailable on Windows.

The served host still owns conversation checkpoints and client admission. Its
mailbox uses the same profile relay as standalone sessions. An upgraded host
migrates its prior mailbox state atomically, preserving explicit grants and
read status. Attach to the host as before:

```text
openbuff --attach --serve-socket /path/to/openbuff.sock --serve-token <token>
```

In **F8 → C → Sessions**, press **G**, select the scopes to share, then confirm.
In the other terminal, press **K** and enter the invite code. Observe shares
presence, Message allows live nudges and durable handoffs or blockers, and Steer
allows operator guidance to a live orchestrator. Assign allows tracked task
requests and the sharing of a bounded terminal result. Each grant is separate;
unlinking revokes future coordination and requests cancellation of running
assignments between the two sessions. No grant shares the other session's
transcript, workspace permissions, provider credentials, or approvals.

**L** on your own session marks it as Lead. Select an Assign-linked worker and
press **A** to offer a task. In **Tasks** (use **Tab** to change views), the
worker's operator can **A**ccept the offer, inspect its full instructions, then
**S**tart the work. **X** requests cancellation without cancelling unrelated
work. **R** acknowledges a terminal result when the Lead has reviewed it;
unacknowledged results aren't evicted to make room for newer tasks. The worker uses its
own workspace, model, budget, and approval settings; the Lead sees the task's
status and receives the terminal receipt without polling. **W** opens a separate
idle worker chat in the same workspace. Link that chat explicitly before
assigning it work. An offer or a regular message never starts a model request.

Activity can show captured task text, thinking when available, and bounded
command arguments and results for the exact worker, including in attached
sessions. **I** inspects output, **B** browses captured commands in the reader,
**P** jumps to the parent, and the left/right and Page Up/Down keys move
between turns and pages. A disconnected session's last snapshot is not shown
as a completed run.

Coordination is local to the config profile. The private mailbox retains completed
worker receipts and durable messages across a restart. Nudges are live-only;
unfinished work with no joined receipt is marked interrupted, not replayed.
Managed assignments are tracked durably; an interrupted execution is never
started automatically after restart. The server does not start a new model
turn just because ordinary mail arrived.

### Workspace navigation

A plain interactive local launch restores the most recent usable conversation
for this worktree and focuses its composer (or opens a blank composer if there
is no saved chat). No prompt is sent and no interrupted turn is replayed. Set
`"landingView": "workspace"` in your profile's `settings.json` to open
Workspace first instead. Explicit prompts, mode/agent selection, `--continue`,
and `--attach` keep their distinct launch behavior.

Use **F7** or `/workspace` for current work, recent sessions, and linked
presence. **Continue** or **Start a task** returns to the composer; **N** opens
a new chat and **H** opens local history where supported. **Enter** acts on the
selected row. **A** opens current-chat Activity, **J** opens worktree Jobs, and
**C** opens Sessions & inbox. Back returns to the originating view. A question
or approval temporarily takes focus; it does not retarget an unsent draft.

For an authenticated attachment with durable session support, Workspace shows
whether the current seat has an active turn or a saved checkpoint. It labels
an uncommitted turn without a live owner as interrupted. If the connection
is lost, the same attachment can show its last observed status. This is
read-only metadata, not a recovered transcript or permission to replay.

Select the current attachment in Workspace and press **R** to reattach to its
saved seat. To reopen that seat from another invocation of the same CLI
profile, use `--attach --continue <client-chat-id>` with the client chat ID
shown in Workspace, the same socket, and the same working directory. The
socket token alone is not sufficient. A missing or refused owner record does
not fall back to local history or start a replacement session. Reattachment
keeps unsent drafts in place and does not send a prompt.

### Local Lead and managed workers

Managed workers are opt-in on Linux with `/usr/bin/flock`. In Workspace,
choose **Set up Lead (L)** to designate this exact conversation, then **M**
for its workers and grants. The same setup action is in the command palette.
You can also reach workers through **F8 → M** or the Lead's Sessions & inbox.
Direct chat remains direct until you explicitly choose a Lead. Browsing does
not start a model turn or take over a mailbox or worker writer.

In the Managed panel, **G** opens a grant form for a roster agent, access mode,
USD budget, concurrency, and expiry. **Tab** changes fields, arrow keys choose
options, and **Enter** reviews the exact target before **Y** confirms. Strict
provider admission requires a priced, bounded route; the worker fails closed
if the route cannot fit its slice. A grant is separate from linked **Assign**,
which still requires the peer operator's acceptance and start.

Use **D** to choose an active grant and name a task, enter its instructions,
and set a USD budget. **Enter** opens the selected worker; **O** opens its
reported progress and evidence, and **I** shows exact identities in Details.
**S** guides that live run, **X** requests cancellation, and **R** creates a
new attempt only after confirmed settlement or a proven non-launch. **P/U/V**
on the Grants tab review pause, resume, and revoke; admission changes do not
silently cancel admitted work. An authorized Lead can use `agent_inbox`'s
`managed-task` operation. A completed run is not proof that an edit applied or
a task passed validation.

Managed worker runs have no default wall-clock limit. SDK hosts can set
`runTimeoutMs` to impose one.

**W** opens Worktrees for detached, explicitly approved allocations. Review
the exact ref and commit before creating a checkout. Use the allocation's
detail for receipts, manual integration review, or exact clean-only removal.
Openbuff does not merge or force-remove checkouts from this view.

Managed workers currently run only on the owning local host; attached
ACP/stdio clients, older clients, and unsupported platforms do not acquire
this capability. Workers cannot spawn agents, run shell commands, use MCP
or browsers, or inherit parent approvals. Write grants require separate
one-shot approval of each exact structured edit. Borrowing and stopping
dev services remains on the separate, explicitly approved Jobs/Services path.

The private profile records grants and worker receipts under
`state/workspace-workers/`. One owning host may write that ledger at a time.
The observer reports bounded tool names, outcomes, approval and guidance
states, not raw model text or tool payloads. Another instance that can prove
its existing Lead binding can inspect authorized last-seen evidence without
taking control. Without that binding, the view is unavailable rather than a
fallback to another session.
The ledger conservatively retains allocations once a worker is admitted;
normal usage telemetry is not a refund. Its bounded capacity is 64 grants
and 256 reservations; it refuses new entries rather than deleting receipts
or uncertain custody. A restart never replays a worker or frees a write
slot with unconfirmed cleanup. Do not remove or restore the ledger while
workers might still be live. To opt out, do not grant access or revoke active
grants, and cancel exact live workers before downgrading. Older versions
ignore the additive ledger and still use their original linked/Jobs protocols;
no old chat or approval is migrated into a managed grant.

### Workspace Jobs

Press **F10** or enter `/jobs` to see background jobs for this worktree. On
Unix, the shared view includes participating Openbuff processes in the same
private config profile; press **L** to switch explicitly to the current
process's inventory. **Enter** opens the selected job, where logs and the
owning conversation are offered only when available. Logs are retained captures,
not a live stream: local output is a tail, and shared/attached captures can
page **F9** to older output when the owner supports it. **X** reviews a stop
for the exact selected job. Only the original live process owner can perform the stop, and only
verified process-scope cleanup is reported as confirmed. If that owner goes
away, its last observed running jobs are marked lost, not stopped.

Attached Jobs requires explicit host opt-in and an owner-scoped Unix socket
session. Start `openbuff serve --socket <path> --workspace-jobs` from the
project, with the socket in an existing owner-private directory (`0700`).
Only give that socket token to operators allowed to inspect logs and stop
Openbuff-owned processes in their admitted worktree. This doesn't expose
other worktrees, separate config profiles, or unverified recovered process
handles, and it doesn't broaden agent tools. After disconnect the screen
labels its last snapshot and disables remote controls until it receives a
fresh one. Durable stop receipts survive relay restart; an interrupted stop
is unconfirmed, never replayed automatically.

For a read-only machine-readable snapshot from an opted-in host, use
`openbuff jobs --serve-socket <path> --cwd <worktree> --json` with the token
in `OPENBUFF_SERVE_TOKEN` (or `--serve-token`). This command doesn't start
an agent turn or inspect the invoking process's local inventory.

### Approved named services

On Unix, use a named service when two callers in the same worktree and config
profile should share one background process:

```sh
openbuff service approve dev --command 'npm run dev' --ready-line 'Ready on port 5173' --port 5173
openbuff service use dev
```

Use the actual complete readiness line emitted by your service. Openbuff
checks that line in the exact owned job's output; it doesn't treat another
process listening on the port as proof of readiness. `--port` declares a
reservation and can be repeated. Approval stores the reviewed command in a
private file for this worktree and **does not launch it**. Approvals aren't
imported from workspace files. Don't put secret values in command arguments.
The service starts through the existing user terminal policy with a limited
runtime environment, not inherited provider credentials.

`service use` holds a foreground lease. Run it in a second terminal to borrow
the same ready job. Ctrl+C releases only that terminal's lease. If the original
launcher releases first, its process stays in the foreground to retain custody
while other leases are active. The last release stops the owned job and waits
for cleanup. `openbuff service list --json` lists approvals without starting
services. To change a definition, use `openbuff service revoke dev` and approve
it again; revocation prevents new uses without killing existing borrowers.
To interrupt the live service deliberately, use `openbuff service stop dev
--force`, which reports the active lease count and verifies the stop receipt.
Uncertain cleanup is never treated as permission to start a duplicate.

Add `--allow-agent-borrow` to `service approve` if admitted agents should also
be able to borrow this service. Start it with `service use` under that approval
first; an agent can only borrow the matching, verified ready job, not launch it.
Existing approvals are not implicitly upgraded. Reapproving does not grant
agents access to a job started under a different approval.

Agents use `agent_inbox` with `op: "workspace"` to inspect bounded Jobs
metadata, list ready borrowable services, or borrow and release their own
lease. Worktree scope is selected by the host, not by the agent. The tool does
not return shell commands, logs, or other worktree inventories. The host
releases known leases when their owning agent retires; if the relay is
unreachable, they expire. Read-only planning can inspect but cannot borrow.
CLI agents keep their existing exact-run job controls; stopping a shared job
is not implied by seeing it or borrowing it. Shared agent stops require a
separate explicit SDK host grant for the exact job.

## Connect an ACP editor or attach to a served session

In Zed settings, register Openbuff as a custom agent server:

```json
{
  "agent_servers": {
    "Openbuff": {
      "type": "custom",
      "command": "openbuff",
      "args": ["serve", "--stdio"]
    }
  }
}
```

Use the absolute executable path if the editor cannot find `openbuff`, then
select Openbuff in the editor's agent panel. Configure a model for the server
as described below. ACP can pass supported file links, embedded resources and
images; unsupported prompt blocks produce an explicit error. A stdio editor
connection does not inherit the resumable ownership of a separate served
socket.

For `openbuff --attach`, provider configuration belongs to the server. The
client checks the socket and session before submitting the prompt; it does not
need local model credentials. On Linux, socket restart recovery requires
`/usr/bin/flock` and a private socket directory. The `.lock` file is retained
intentionally: its kernel lease ends when the listener exits. Openbuff can
reclaim a socket recorded by a prior cooperating listener; it refuses foreign
sockets, legacy anonymous locks, or incomplete ownership records rather than
unlinking them.

## Configure providers

Openbuff looks for provider config in this order (see
[docs/configuration.md](./configuration.md) for full layering details):

1. `OPENBUFF_PROVIDER_CONFIG` — explicit env var; when set, only this path is
   loaded
2. `~/.config/openbuff/provider-config.json` — user-global config
3. `~/.config/openbuff/openbuff.json` — user-global config (alternate name)
4. `openbuff.json` in the current directory and each ancestor directory up to
   (and including) the user's home directory — project-local config

The quickest setup path is `/setup` or **F9** inside the TUI. Choose the model,
review the exact Global, This project, or pinned config path, then save.
Headless setup uses `openbuff provider add <preset> --scope global` (add
`--set-default` to activate it explicitly). Built-in presets include:

```text
/setup opencode-go    # OpenCode Console key in OPENCODE_API_KEY
/setup opencode-console  # separate, pay-as-you-go endpoint
/setup opencode-go-legacy # older endpoint and OPENCODE_GO_API_KEY
/setup openai
/setup anthropic
/setup codex
/setup openrouter
/setup ollama
/setup glm
/setup bedrock
/setup freemodel
```

Use `/provider status` or `openbuff provider doctor` to inspect local readiness.
Use `/models` to select routes, and [named routes](./configuration.md#failover-routing)
to give a model ordered fallback providers or accounts.

### Plan artifact commands (PlanLink)

Durable plan artifacts live under `.agents/sessions/<plan>/` and are
attached to a TUI session via PlanLink. The available slash commands are:

- `/resume-plan` — re-attach the current session to an existing plan
  artifact and rehydrate its working context. Execute Plan can claim one task
  in the selected session and append status or lesson notes with its current
  STATE revision. Task completion requires a fresh receipt in the same
  run; the host verifies the exact task, plan bytes, Git basis and reviewed
  files. If receipt authority is unavailable, report the evidence without
  marking the task done.
- `/update-plan` — open the plan artifact for an incremental edit pass.
- `/plan-status` — print the current task/milestone status from
  `STATUS.md`.
- `/lessons` — append or review lesson notes captured during the plan.
- `/plans` (alias `/plan-ls`) — list every durable plan session found
  under `.agents/sessions/`, one row per session: active marker,
  `[status]` badge, slug, `N/M done` progress, and the current task.
  Only directories holding at least one known plan artifact (`SPEC.md`,
  `PLAN.md`, `STATUS.md`, `LESSONS.md`) are listed. It takes no
  arguments, runs entirely locally, and never sends a prompt to the
  agent.
- `/plan-use <slug>` (aliases `/plan-active`, `/use-plan`) — point
  `.agents/ACTIVE_SESSION` at a session. Accepts a bare slug or the
  `.agents/sessions/<slug>` path form; with no argument it opens the
  shared plan-session picker like the other plan commands. It fails
  closed without writing the pointer when the target resolves outside
  the project root, resolves outside `.agents/sessions/`, is a nested
  path under a session directory, is not a valid slug, does not exist
  on disk, or holds no known plan artifact. The pointer file stores the
  bare slug.

`/plans` derives the active session from the rows it scanned, so when
`.agents/ACTIVE_SESSION` names a slug that `/plans` does not list (the
directory was deleted, or it has no plan artifacts) it prints a
`Stale active session: <slug> ...` note pointing at `/plan-use <slug>`
instead of silently omitting the `Active session:` line.

The `/help` banner offers both the keyboard reference and **All commands**, a
local directory generated from the same static descriptions and aliases used
by slash completion and the router. `/plans`, `/plan-use`, `/plan-timeline` and
`/compact` are discoverable there. Insertion-only agent/game shortcuts are
labelled as composer insertions rather than executable commands; legacy
publishing stays disabled and is intentionally omitted.

### Plan artifact read boundary

On Linux, plan prefix/paging/resume captures walk `.agents/sessions/<slug>`
through held directory descriptors with no-follow opens. The opened file must
be a regular, single-link artifact; symlinks, hard-linked aliases and special
files are refused before body reads. `STATE.json` is normalized from the same
bounded capture, and the CLI active-session pointer uses this boundary too;
no validation read is followed by an unchecked lexical reopen. Captures check
file identity/size/timestamps after reading, and prefixes remain capped at
64 KiB (pages add only UTF-8 boundary overlap).

Plan catalogs isolate bad rows: safe rows remain selectable, while `/plans`
and the picker disclose skipped unreadable/unsafe sessions as partial results.
These guards apply only to durable plan readers, not intentionally selected
general attachments. The host-selected project root is assumed stable during
a capture; this is not snapshot isolation from concurrent same-inode writers.

The descriptor traversal currently requires Linux `/proc/self/fd`. On other
platforms or when that mechanism is unavailable, these readers fail closed;
a verified native read implementation is still required for cross-platform
plan-artifact parity. Runtime plan writes, timeline-event reads and pointer
writes are separate operations and do not gain new guarantees from this guard.

For agent-driven updates, prefer `update_plan_status` for incremental
`STATUS.md` and lesson-note edits (it preserves user prose), and reserve
`create_plan` for whole-artifact creation or rewrite. See
[Agents and Tools](./agents-and-tools.md) for tool details.

For guided setup/configuration inside the TUI:

```text
/provider
/provider add
/provider status
/provider connect codex
/provider disconnect codex
/models configure
/models set mode plan codex/gpt-5.5
/models set agent code-reviewer openai/gpt-5.5
/provider account set openai work OPENAI_WORK_KEY
/provider route set coding openai/gpt-5.5,responses,work opencode-go/kimi-k3
```

Openbuff supports OpenAI-compatible providers, Anthropic-compatible Claude
Messages API providers, and a first-class `chatgpt-oauth` provider for a
ChatGPT/Codex subscription:

```json
{
  "defaultModel": "openai/gpt-5.5",
  "modes": {
    "default": "openai/gpt-5.5",
    "plan": "openai/gpt-5.5"
  },
  "agents": {
    "base2": "openai/gpt-5.5",
    "thinker": "codex/gpt-5.5"
  },
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "supportsStructuredOutputs": true,
      "compatibility": {
        "stripCacheControl": true,
        "stringifyTextContent": true,
        "supportsTools": true,
        "supportsStopSequences": false,
        "stripProviderMetadata": true
      },
      "models": ["gpt-5.5", "gpt-5.4-mini", "gpt-5.4-nano"]
    },
    "zai": {
      "type": "openai-compatible",
      "baseURL": "https://api.z.ai/api/paas/v4",
      "apiKeyEnv": "ZAI_API_KEY",
      "models": ["glm-4.6"]
    },
    "anthropic": {
      "type": "anthropic-compatible",
      "baseURL": "https://api.anthropic.com",
      "apiKeyEnv": "ANTHROPIC_API_KEY",
      "models": ["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"]
    },
    "codex": {
      "type": "chatgpt-oauth",
      "models": ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.1-codex"]
    },
    "local": {
      "type": "openai-compatible",
      "baseURL": "http://localhost:11434/v1",
      "models": ["qwen-coder"]
    }
  }
}
```

## How model routing works

Model routing is driven entirely by `openbuff.json` / `routes.json`, with an
explicit `model` passed to a run providing a captured primary override for that
run and its descendants. It never rewrites those files or the templates and
is not inherited by a later turn unless supplied again. Configured failover
still applies; an invalid/unconfigured explicit override fails instead of
silently selecting the configured primary. Without that override, each agent
step resolves the model in this priority order:

1. `modes.default`, `modes.plan`, or `modes.executePlan` overrides the built-in
   root agents (`base`/`base2`, `base-plan`/`base2-plan`, and
   `base-execute-plan`/`base2-execute-plan`, respectively).
2. `agents[agentId]` overrides subagents and other non-mode agents when present.
3. `defaultModel` overrides every remaining agent when present.
4. An explicit `model` passed by the caller is a last-resort fallback.
5. The resulting requested model is matched against provider `models`.
6. If nothing is configured, Openbuff fails with a hard error: `No model
configured for agent '<id>'. Run /setup or set defaultModel (or
agents['<id>']) in your openbuff.json.`

Use a `route:<id>` selection for an ordered provider and account chain. The
legacy `failoverModels` list still works for existing configs. See
[Failover routing](./configuration.md#failover-routing) for eligibility and the
no-replay boundary.

Agent keys may use the exact ID (`thinker`), a published ID
(`publisher/agent@1.2.3`), or the unversioned/unpublished short ID.

Model capability metadata may also contain empirical `quality.coding`
measurements keyed by language, task type, and agent role. These measurements
never silently override explicit routing. Use
`/models recommend <language> [task-type] [agent-role]` for an opt-in,
transparent recommendation; unmeasured models are excluded.

Provider `models` can be either a list. For example, the modern Go preset
uses an OpenCode Console key and advertises both OpenAI-shaped APIs:

```json
{
  "providers": {
    "opencode-go": {
      "type": "openai-compatible",
      "baseURL": "https://opencode.ai/inference/go/openai/v1",
      "apiKeyEnv": "OPENCODE_API_KEY",
      "apis": ["chat-completions", "responses"],
      "defaultApi": "chat-completions",
      "models": ["kimi-k3", "glm-5.3", "deepseek-v4-pro"]
    },
    "opencode-go-anthropic": {
      "type": "anthropic-compatible",
      "baseURL": "https://opencode.ai/inference/go/anthropic/v1",
      "apiKeyEnv": "OPENCODE_API_KEY",
      "models": ["minimax-m3", "qwen3.8-flash"]
    }
  },
  "defaultModel": "opencode-go/kimi-k3"
}
```

For `chatgpt-oauth`, run `/provider connect codex` before routing traffic to
the provider. Disconnect or rotate the subscription credentials with
`/provider disconnect codex` and connect again.

or a mapping from Openbuff-requested model to provider model:

```json
{
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "models": {
        "anthropic/claude-opus-4.7": "gpt-5.5",
        "anthropic/claude-sonnet-4.6": "gpt-5.5"
      }
    }
  }
}
```

## Provider compatibility flags

Strict OpenAI-compatible APIs differ on which request fields they accept. Each
provider can declare compatibility behavior:

```json
{
  "compatibility": {
    "stripCacheControl": true,
    "stringifyTextContent": true,
    "supportsTools": true,
    "supportsRequiredToolChoice": true,
    "supportsStopSequences": false,
    "stripProviderMetadata": true,
    "includeUsage": true
  }
}
```

- `stripCacheControl`: removes Anthropic/OpenRouter prompt-cache metadata. Defaults to `true` for OpenAI-compatible providers and `false` for `anthropic-compatible` ones. `anthropic/*` models on `openrouter.ai` always send the markers, because OpenRouter forwards them to Anthropic.
- `stringifyTextContent`: sends text-only user messages as a plain string. The Claude routes on `openrouter.ai` keep text as ordered content blocks regardless of this setting, so moving a cache marker doesn't change the serialized history. Other compatible routes keep their configured shape.
- `supportsTools`: set `false` for chat-only providers that reject tool schemas.
- `supportsRequiredToolChoice`: set `false` for providers that accept tools but reject `tool_choice: "required"`.
- `supportsStopSequences`: set `true` only for OpenAI-compatible providers that accept the `stop` request field; otherwise Openbuff enforces stop sequences locally.
- `stripProviderMetadata`: omits Codebuff/OpenRouter-specific provider metadata.
- `includeUsage`: canonical OpenAI and OpenRouter endpoints default this on so Openbuff requests `stream_options.include_usage` and retains a choices-free usage chunk after a tool-call finish. Set `false` to opt out. Other OpenAI-compatible endpoints omit the field unless explicitly set to `true` because some compatible servers reject it.
- `reasoningReplay`: set to `"required"` for OpenAI-compatible endpoints that require assistant reasoning in conversation history. Openbuff retains the streamed reasoning and sends `reasoning_content` on each assistant message. This is enabled automatically for `api.ifm.ai`; set it to `"none"` to override that default. Reasoning replay increases stored history and input tokens. Earlier sessions whose reasoning was discarded cannot recover the original trace.

## Model output degeneration

Degeneration is garbled or degraded model output in long agentic sessions:
repeated whitespace runs, aborted or mixed tool-call syntax, runaway
repetition. A typical specimen: coherent text, then hundreds of repeated
carriage returns, then aborted tool-call tag fragments (`<to`, `<tool_call`,
`<tool_c`), then a foreign-protocol fragment (`<parameter name="path">...`).
Degeneration is usually stochastic — retrying the turn often clears it. When
it recurs, the triggers below are the usual suspects.

### Known triggers and mitigations

- **Sampling repetition loops.** Greedy (temperature-0) or
  very-high-temperature decoding can lock into self-reinforcing repetition:
  repeated tokens, whitespace runs, tag fragments. Retry the turn and avoid
  temperature 0 for long sessions. On OpenAI-compatible/local endpoints set
  a repetition penalty around 1.1 (never above ~1.3), top-p around 0.9-0.95,
  and consider min-p 0.05-0.1. Route long tool-heavy sessions to a stronger
  model (`/models` or `agents[agentId]` in `openbuff.json`).
- **Context pressure.** Output quality degrades well before the hard context
  window ("context rot"), and providers fail differently at the ceiling:
  Anthropic returns a hard "prompt is too long" 400, Ollama silently truncates
  prompts at its `num_ctx` default, and OpenRouter middle-truncation
  transforms silently drop content. Keep sessions well below the window
  (Openbuff prunes context automatically; `/usage` shows the pressure), set
  `num_ctx` explicitly on Ollama, compact on Anthropic instead of re-sending
  an identical oversized prompt, and prefer models whose context comfortably
  exceeds the session.
- **Self-hosted prefix/KV-cache bugs.** Documented garbled-output cases exist
  for vLLM prefix caching (issues #20261, #5543) and SGLang radix cache
  (#4175, #46259) — repeated, truncated, or garbled tokens that vanish when
  caching is disabled. No public evidence ties corrupted output to OpenAI's
  or Anthropic _managed_ prompt caching (their documented issues are cache
  misses, a cost concern). If a self-hosted OpenAI-compatible endpoint
  garbles output, disable prefix caching (vLLM `--no-enable-prefix-caching`,
  SGLang `--disable-radix-cache`) and upgrade the engine.
- **Quantized or small local models.** They fail non-linearly in long
  tool-use loops even when short demos look fine, and KV-cache quantization
  has broken tool calling on specific architectures (Ollama issues #10945,
  #17347). Prefer Q4_K_M-or-better weight quants for coding agents, leave the
  KV cache at f16 when tool calling stalls, use a larger model or a hosted
  API for long sessions, and restart the local server when degradation
  appears after long uptime.
- **Tool-call protocol confusion.** Models trained on several serialization
  dialects sometimes mix them mid-output (claude-code issue #49747; Qwen
  tool-call XML inside reasoning on some vLLM setups). Use the correct
  tool-call parser/chat template for the model on self-hosted servers, and
  if a model persistently mixes formats, switch models or providers.
- **EOS / stop-sequence mishandling.** Generation runs away when a server
  ignores stop strings (llama.cpp issue #11538: multi-token stops) or when
  `ignore_eos` is enabled. Avoid `ignore_eos`, prefer single-token stop
  sequences, and declare `supportsStopSequences: false` for endpoints that
  ignore stop strings so Openbuff enforces stop sequences locally.
- **max_tokens truncation mid-tool-call.** Some servers mislabel a truncated
  tool call as completed (vLLM issue #58228, since fixed; llama.cpp issue
  #30773); Anthropic's documented guidance is to retry with a higher
  max_tokens and never execute a truncated tool_use. Set a generous
  max_tokens and treat `finish_reason: "length"` or `stop_reason: "max_tokens"`
  plus invalid arguments as truncation — retry the turn, never execute a
  repaired guess.

### What Openbuff already does

The parser stack is fail-closed: degenerated bytes never become a tool call.

- Malformed tool calls never execute: the streaming parser
  (`packages/agent-runtime/src/util/stream-xml-parser.ts`) turns invalid JSON
  or a missing tool name into a structured parse error instead of a call.
- A dropped call is not silent: the parse error — including a bounded
  excerpt of the offending bytes — is persisted into the conversation as a
  `TOOL_CALL_ERROR` message and the turn is retried, so the model can
  correct its own malformed output instead of repeating it.
- Unterminated content past the buffer limit is discarded without leaking
  into the visible text stream (`tool_call_buffer_exceeded`), and a call left
  unterminated at end of stream is reported back
  (`tool_call_unterminated_eof`) so the model learns the call was dropped and
  can retry with a smaller payload — never executed, never leaked into the
  visible text stream.
- Common JSON damage is repaired conservatively (trailing or duplicate
  commas, `common/src/tools/params/utils.ts`), and transport-truncated
  arguments are recovered only when the cut dropped nothing but container
  closers — a half-written value is never guessed into existence.
- Tool-name respellings (`tool_name` / `toolName` / `tool` / `name`) are
  resolved instead of dropping the call.
- Provider-reported max-token cuts are classified as truncation, not schema
  errors.
- Degeneration specimens — aborted tag fragments plus repeated control
  bytes — are pinned by regression tests: they produce plain-text output and
  zero executed tool calls.

### When it happens

- Retry the turn; degeneration is usually stochastic.
- If it recurs: route the agent to a stronger model (`/models`), check
  `/usage` for context pressure, review the provider `compatibility` flags,
  and on local endpoints revisit sampling parameters and quantization. For
  backup providers see `failoverModels` in
  [docs/configuration.md](./configuration.md).

Headless prompt input supports positional text, `-p`/`--prompt`, or a UTF-8
pipe. When no explicit prompt is supplied (or the only positional argument is
`-`), `openbuff run` reads stdin up to 1,000,000 bytes. Empty, malformed UTF-8,
over-limit, and interactive-terminal input are refused before opening the live
journal or SDK client; `--timeout` also bounds a stalled pipe. Explicit prompts
do not consume stdin, and mixing positional text with `-p` is an error.

`openbuff run --model <provider/model>` selects the primary model for this
run and its descendants without changing provider configuration or agent
templates. SDK callers pass `model` to `client.run()`. The choice is captured
per run, including parallel calls; a continued turn without the option returns
to configured routing. Configured failover models still apply, and invalid or
unconfigured IDs fail rather than quietly running the configured primary.
Remote ACP currently refuses this option explicitly because per-run model
negotiation is not implemented; select the model on the server instead.

```sh
printf 'Inspect the local changes\n' | openbuff run --json --timeout 60
openbuff run -p 'Inspect the local changes' --json --model my-provider/my-model
openbuff run --continue -p 'Continue with the next task' --json
openbuff run --continue <session-id> -p 'Return the requested JSON' --output-schema result.schema.json
```

Headless runs save a private, project-scoped conversation snapshot separately
from TUI chats, under `projects/<project-key>/headless-sessions/` in the
Openbuff config directory. The session ID is printed on stderr.
`--continue [id]` restores that snapshot for a **new turn**; supply its prompt
with `-p` or stdin. Omitted model/schema options do not inherit prior overrides.
It does not opt into interrupted-tool replay: a disk continuation disables the
legacy journal replay reader while retaining the new turn's writer. Transaction
recovery and replay assurances belong to the separate journal/recovery
features. Missing, corrupt,
unsafe or busy selected sessions fail before provider dispatch, without a
fresh-session fallback. Cooperative owner locks are never automatically
reclaimed using PID or timestamp guesses.

Snapshots are owner-only and capped at 64 MiB without silent transcript
clipping. A storage outage on a fresh run warns that the result will not be
continuable; a continued turn's save failure is a nonzero result. This store's
verified directory-descriptor boundary currently requires Linux
`/proc/self/fd`; unsupported hosts may still run fresh prompts without durable
headless storage, but continuation fails closed. Existing user-owned config
parents must be stable; the lease does not exclude arbitrary same-user editors.

`--output-schema <file>` captures an explicit regular UTF-8 JSON Schema
(draft-7, `type: "object"`, at most 64 KiB). Unsupported schema references,
malformed input and unsafe file aliases are refused before journal/provider
admission. The root reporting tool validates the result without changing
child schemas or tool permissions. Without `--json`, stdout contains only the
validated final JSON, not intermediate prose; with `--json`, streamed SDK events
are followed by one explicit `result` event. Sparse events flush during a slow
run. Per-request `usage` events retain missing counts as unknown rather than
zero. Per-request streaming `usage` also carries `costStatus` (`observed`,
`estimated`, `unknown`, or `subscription`), optional fractional `costCents`, and
an unknown-cost reason. Configured USD token pricing works even when request
provider metadata is stripped. Missing/malformed counts, positive unpriced
components and missing or non-USD currency do not become zero-cost estimates; explicit
zero-rate/zero-cost observations remain distinct. Totals in legacy finish/session
fields are known subtotals, not proof that unpriced requests were free.
Anthropic-compatible routes normalize cache reads and writes into disjoint
buckets; a positive cache write is priced only when
`cacheWriteInputPerMillionTokens` is available. Exact canonical
OpenAI/Anthropic/OpenRouter models may obtain an offline estimate and context
window from the checked-in models.dev snapshot; custom, unknown, or tiered-price
routes remain unknown. There is no runtime catalog fetch. When top-level
`spending` selects a finite policy, a separate owner-only authority reserves
each root/descendant/retry attempt before provider dispatch and survives
restart; strict, explicitly degraded estimated, and uncapped behavior is
documented in [Configuration](configuration.md#provider-request-spending-admission).
Usage telemetry alone never grants or refunds admission.

Provider readiness uses the same route/credential checker and messages
as the TUI, including explicit model selection.

## Local usage observations

`/usage` reports the current conversation's observed request events from this
CLI process, including descendant run/model attribution,
input/output/cache-read/cache-write token counts, known fractional-cost
subtotals, unknown-cost reasons and the last prompt-build context snapshot. It
runs locally without contacting a provider. Missing counts remain incomplete,
subscription usage is separate, and cache-write counts remain incomplete for
adapters that do not report them. The store retains 100 detail rows and shows
the newest 20; cumulative observed totals and omitted-row counts remain. Only
eight recent process-local conversations are retained. Restored sessions and
provider failures with no usage event are not reconstructed, and this is neither
a provider invoice nor, by itself, a durable spending-limit authority. Finite
`spending` policy state comes from the separate request-admission record; `/usage`
does not reconstruct, modify, or authorize that record.

## Local semantic search

Vector search ranks files by the similarity of their embedding vectors to a
query, then blends that ranking with keyword matches. It can help when a query
describes behavior without using the source's exact identifiers. It remains
optional: keyword search works while vectors are disabled or building.
“Stale · refreshing” means the last successful index is being served while a
new snapshot builds; “ready” means that refresh finished.

For a stronger modern local alternative to Nomic Embed Text v1.5, use
[Qwen3-Embedding 0.6B](https://ollama.com/library/qwen3-embedding:0.6b).
Its [model documentation](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)
includes multilingual and code retrieval. Larger 4B/8B variants trade more
memory and CPU/GPU work for quality. The 0.6B model used about 1.4 GB on the
reference CPU machine; a small warm-query probe took about 168 ms. This is a
latency probe, not a repository-wide quality benchmark.

Run Ollama locally, pull the model, and add these declarations to your provider
config (or its corresponding provider/indexing fragments):

```sh
ollama serve
# In another terminal:
ollama pull qwen3-embedding:0.6b
```

```json
{
  "providers": {
    "local-embeddings": {
      "type": "openai-compatible",
      "baseURL": "http://127.0.0.1:11434/v1",
      "models": ["qwen3-embedding:0.6b"]
    }
  },
  "indexing": {
    "semantic": {
      "enabled": true,
      "model": "local-embeddings/qwen3-embedding:0.6b"
    }
  }
}
```

Restart the CLI after changing indexing configuration. `/index` reports vector
status; `/index explain <query>` shows ranking provenance. Initial CPU indexing
of a large repository can take hours even when individual queries are quick.
Loopback embedding endpoints use small serial batches to avoid HTTP timeouts.
The index saves progress after the first batch and every 64 additional vectors,
so interrupted builds can resume with the same model and source content.

To warm the configured index outside the interactive terminal, run
`bun scripts/warm-index.ts /path/to/project` from an Openbuff checkout. It uses
the target project's provider configuration and preserves keyword fallback
while building. No cloud API key is required for the Ollama setup above.

## Smoke test

After configuring a provider and exporting its API key:

```bash
bun run smoke:openbuff
```
