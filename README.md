# Openbuff

English | [简体中文](./README.zh-CN.md)

**Openbuff is a local-first coding CLI and SDK with configurable models, specialized agents, and an interactive terminal workspace.** Use it to explore a repository, plan a change, edit code, run checks, review a diff, and follow the work of individual agents.

The agent runtime and tools run on your machine. Model requests go directly to the providers you configure, using your API keys or a supported OAuth connection. Openbuff has no hosted inference fallback or credit system. Cloud models still receive the context needed for your requests; use a local provider when you want local model inference.

[CLI guide](./docs/cli-guide.md) · [Getting started](./docs/getting-started.md) · [Configuration](./docs/configuration.md) · [SDK](./sdk/README.md) · [All documentation](./docs/README.md)

<a id="installation"></a>

## Install and connect a model

```sh
npm install -g @openbuff/cli
cd your-project
openbuff
```

The npm wrapper installs the platform binary and its runtime assets. Use a current supported Node.js release for npm installation; developing from source requires the pinned Bun version. Release targets include Linux and macOS on x64/arm64 and Windows x64. Some native audit, process-enforcement, and coordination features have narrower platform requirements; see the [CLI guide](./docs/cli-guide.md).

macOS requires version 11 or newer. Windows terminal tools need Bash: install Git for Windows, run Openbuff inside WSL, or set `OPENBUFF_GIT_BASH_PATH` for a custom Bash installation.

In the TUI:

```text
/setup
```

Choose a provider or custom gateway, connect credentials, choose a model, then review the exact file and save scope. **Global** makes the setup available across projects; **This project** creates a repository override. An explicitly selected configuration file has its own scope.

- API providers use the environment variable named by `apiKeyEnv`, such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. Export it before launching the CLI.
- ChatGPT/Codex subscription access uses `/provider connect codex` and its own OAuth credentials. An OpenAI Platform key and a ChatGPT subscription are different connections.
- Ollama and other compatible local servers need to be running with the selected model installed.

Check local readiness without sending an inference request:

```sh
openbuff provider doctor
```

Inside chat, `/provider status` shows the loaded configuration and missing credentials; `/models` opens model routing. Models and failover candidates come from your configuration—Openbuff does not silently switch to an unconfigured hosted service.

For the npm wrapper, `openbuff --check-update` checks for updates and `openbuff --update` installs a verified update. See [setup and troubleshooting](./docs/getting-started.md).

## Work in the terminal

A plain local launch restores a usable conversation for the worktree and focuses the composer, without sending a prompt. You can also select a directory or start with a request:

```sh
openbuff --cwd /path/to/project
openbuff "Explain how authentication works in this repository"
openbuff --plan "Plan a migration and identify the tests it needs"
openbuff --continue
```

The directory belongs in `--cwd`; positional text is a prompt.

| Surface | What you use it for |
| --- | --- |
| Chat | Give instructions, attach files/images, read Markdown responses, inspect tool results, and queue follow-up work. |
| Workspace — **F7**, `/workspace` | Current work, recent conversations, linked sessions, and navigation to Jobs and managed workers. |
| Agents — **F8** | The current turn's agent tree, individual task briefs, activity, retained results, and guidance for steerable agents. |
| Jobs — **F10**, `/jobs` | Owned background processes, captured logs, and reviewed stop requests. |
| Command palette — **Ctrl+P** | Commands, files, captured output, work queue, and session details. |
| Prompt history — **Ctrl+R** | Find and reuse earlier prompts. |
| Extensions — `/extensions` | Manage skills and MCP servers and their tool grants. |
| Models — `/models` | Choose configured providers/models and routes. |
| Permissions — `/permissions` | Inspect and change command approval settings. |

**Enter** submits a message. **Ctrl+J**, **Shift+Enter**, or **Option+Enter** inserts a newline where supported by the terminal. **Esc** or **Ctrl+C** stops an active response when a local panel or editor does not own the key. **Ctrl+T** folds or expands agent activity. Use `/help` for the command directory and the [CLI guide](./docs/cli-guide.md) for context-specific controls.

### Follow each agent's result

Openbuff can delegate discovery, reasoning, editing, testing, and review to specialized agents. Each joined child publishes its settled result independently; a slow sibling does not hold back a finished child's report.

Folded agent cards show a multiline **Result** with **Show more result** for longer reports. The Agents screen keeps task and tool details available. When reported, cards and details show the exact agent instance's context usage, observed input/output/cache tokens, and memory reuse counters. Missing provider counts remain unknown. A completed agent run, a partial task report, and a passing validation gate are different outcomes.

## Choose how work proceeds

| Mode | Intended workflow |
| --- | --- |
| **Default** | Explore, implement, validate, and review a coding task using the configured agents and approvals. |
| **Plan** | Investigate and develop a plan with restricted tool access. Source-changing tools are refused; designated plan artifacts remain available. Descendant terminal execution needs supported native enforcement. |
| **Execute Plan** | Work from a selected durable plan and maintain its progress through the implementation workflow. |

Switch with `/mode:default`, `/mode:plan`, or `/mode:execute_plan`. The selected mode preference is retained across New Chat and restart. `--plan` explicitly requests compatible Plan admission for that launch.

Durable plans live under `.agents/sessions/<slug>/`. `/plans` browses them; `/plan-use`, `/resume-plan`, `/update-plan`, `/plan-status`, `/lessons`, and `/plan-timeline` connect planning and execution. Commands without a required plan target can open the plan picker. See [planning workflows](./docs/cli-guide.md#planning-and-execution).

## Code understanding, validation, and memory

- **Repository discovery:** a local index provides paths, symbols, import relationships, related files, and command discovery. Agent tools can retrieve exact files, outlines, and subtrees. Index results guide inspection; they do not prove that a file was read or a change was validated.
- **Editing:** structured file operations use read-before-edit evidence and report confirmed, failed, and unconfirmed changes. Current checks still apply when several agents or CLI processes share a worktree.
- **Validation and review:** configure `fileChangeHooks` for project checks. `/review` requests static advisory review; it is separate from running tests and the enforced post-edit gate. Headless `--require-gate` requires fresh validation and independent Base2 review.
- **Context and memory:** `/context`, `/compact`, `/index`, `/usage`, and `/memory` expose different parts of the context/retrieval system. `knowledge.md` holds project guidance; durable memory tracks source-linked knowledge and decisions. Memory reuse counters measure observed reuse activity, not model memory tokens or a guarantee of correctness.
- **Other tools:** web research, local image reads, browser workflows, MCP tools, and language/toolchain intelligence depend on model support, declared agent tools, host capabilities, and configuration.

See the [CLI guide](./docs/cli-guide.md), [agent/tool reference](./docs/agents-and-tools.md), and [repository intelligence](./docs/repository-intelligence.md).

## Run from scripts or CI

`openbuff run` is the headless entry point. It uses configured providers and can use the shipped CLI agents:

```sh
openbuff run --timeout 120 -p "Explain the failing tests without editing files"
printf '%s\n' 'Summarize this repository' | openbuff run --json
openbuff run --continue -p "Now inspect the API package"
openbuff run --require-gate --timeout 600 -p "Fix the regression and validate the change"
```

`--json` emits newline-delimited events. `--model` selects a configured primary for the run and its descendants. `--output-schema <file>` requires a validated JSON object result; without `--json`, the validated object is the output. Project extensions/configuration stay subject to trust; review a repository before using `--trust-project-agents`.

Additional shell commands include `provider`, `init`, `serve`, `jobs`, `service`, `mcp`, `ext`, `review-runtime`, `dash`, and `replay`. Shell commands and slash commands are distinct interfaces. Use `openbuff <command> --help` and the [command reference](./docs/cli-guide.md#shell-commands).

## Coordinate sessions and background work

Ordinary subagent spawns run within a task. Linked sessions, managed workers, and background process jobs have separate controls:

- **Sessions & inbox** links local sessions through explicit Observe, Message, Steer, or Assign grants. A task offer does not automatically start another operator's model turn.
- **Lead and managed workers** provide explicitly granted local assignments, budgets, and receipts on supported Linux hosts. Their tool set is restricted; they do not inherit the parent's approvals or become unrestricted shell agents.
- **Worktrees** provide reviewed checkout allocations and manual integration workflows. Creating a worker or checkout does not imply an automatic merge.
- **Named services** let approved callers share an owned development process in the same worktree/profile.
- **`serve` / `--attach`** supports a local hosted session over ACP. The serving host retains execution, trust, and approval authority; optional Jobs access requires host opt-in.

See [workspace and coordination](./docs/cli-guide.md#workspace-sessions-and-jobs) for supported platforms and setup.

## Customize agents, skills, and tools

Initialize starter project context and agent types without opening the TUI:

```sh
openbuff init --cwd /path/to/project
```

Project agents live in `.agents/`; user agents can live in `~/.agents/`. A prompt-only agent can be a Markdown file, for example `.agents/source-reader.md`:

```markdown
---
name: source-reader
description: Explain a focused set of source files.
tools: [read_files, read_outline, code_search]
---
Read the relevant source before answering. Report file paths, findings,
and anything you could not verify. Do not modify source files.
```

TypeScript agents can declare prompts, tools, spawnable agents, structured outputs, and `handleSteps` generators. Generator tool calls use `{ toolName, input }`; see the [working example](./docs/cli-guide.md#custom-agents-skills-and-mcp). The CLI loads trusted project definitions; a normal chat can address an available agent using `@agent-id`.

Skills live in `.agents/skills/` or `~/.agents/skills/`. MCP server configuration alone does not grant callable tools: review grants in `/extensions`. [Configuration](./docs/configuration.md) explains trust and scope.

## Embed the SDK

```sh
npm install @openbuff/sdk
```

The SDK host supplies agent definitions; it does not automatically load the CLI's full coding-agent registry. This complete example uses a minimal prompt-only agent and your configured default model:

```ts
import { OpenbuffClient, type AgentDefinition } from '@openbuff/sdk'

const greeter: AgentDefinition = {
  id: 'greeter',
  displayName: 'Greeter',
  toolNames: [],
  instructionsPrompt: 'Answer the user directly.',
}
const client = new OpenbuffClient({ cwd: process.cwd() })
const result = await client.run({
  agent: greeter,
  prompt: 'Say hello in English and Chinese.',
})
if (result.output.type === 'error') throw new Error(result.output.message)
console.log(result.output)
```

See the [SDK README](./sdk/README.md) for explicit host configuration, reviewed agent definitions, event streaming, model overrides, JSON Schema output, continuation, and cancellation. `OpenbuffClient` is the primary export; `CodebuffClient` remains a compatibility alias.

## Develop and contribute

Use **Bun 1.4.4** from `.bun-version`; CI's Node version is recorded in `.node-version`.

```sh
git clone https://github.com/AnzoBenjamin/openbuff.git
cd openbuff
```

From the cloned repository root:

```sh
bun install
bun run start-cli
```

For CLI tests and typechecking, use the package scripts:

```sh
cd cli
bun run test
bun run typecheck
```

The test script applies the required isolation, native asset preload, and unit-test discovery. Run `(cd cli && bun run test:integration)` from the repository root for the tmux integration schedule after installing tmux. Build from the repository root with:

```sh
bun --no-env-file --no-install cli/scripts/build-binary.ts openbuff 1.0.0 --smoke-built-binary
```

Keep the binary with its generated sibling assets when installing a development build. See [development](./docs/development.md), [testing](./docs/testing.md), [CLI package](./cli/README.md), and [contributing](./CONTRIBUTING.md).

## Documentation and support

| Topic | Guide |
| --- | --- |
| Everyday CLI use | [English](./docs/cli-guide.md) · [简体中文](./docs/cli-guide.zh-CN.md) |
| First connection | [Getting started](./docs/getting-started.md) |
| Providers, routing, hooks, trust | [Configuration](./docs/configuration.md) · [Local mode](./docs/local-mode.md) |
| Agent/tool contracts | [Agents and tools](./docs/agents-and-tools.md) |
| Memory and repository discovery | [Repository intelligence](./docs/repository-intelligence.md) |
| SDK | [SDK README](./sdk/README.md) |
| Development and architecture | [Documentation index](./docs/README.md) |

Report bugs or request features in [GitHub Issues](https://github.com/AnzoBenjamin/openbuff/issues). Use `openbuff`, `OPENBUFF_*`, and `openbuff.json` in new configuration. The selected compatibility key `CODEBUFF_API_KEY` remains a fallback for `OPENBUFF_API_KEY`; do not assume other historical configuration names are supported.
