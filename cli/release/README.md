# Openbuff

A local-first coding CLI with configurable models, specialized agents, and an interactive terminal workspace.

[English overview](https://github.com/AnzoBenjamin/openbuff/blob/main/README.md) · [简体中文](https://github.com/AnzoBenjamin/openbuff/blob/main/README.zh-CN.md) · [CLI guide](https://github.com/AnzoBenjamin/openbuff/blob/main/docs/cli-guide.md) · [中文使用指南](https://github.com/AnzoBenjamin/openbuff/blob/main/docs/cli-guide.zh-CN.md)

## Install and connect

```sh
npm install -g @openbuff/cli
cd your-project
openbuff
```

The npm wrapper downloads the platform binary and matching runtime assets. Release targets include Linux/macOS x64 and arm64, and Windows x64. macOS requires version 11 or newer. Windows terminal tools need Bash through Git for Windows, a custom `OPENBUFF_GIT_BASH_PATH`, or running Openbuff inside WSL. Specialized native tools and coordination capabilities have their own platform requirements.

In the TUI, run `/setup` to choose a provider or custom gateway, connect credentials, select a model, and review the save scope. Use **Global** for cross-project configuration. API keys come from the environment variable named by the provider, such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`; export it before launching. ChatGPT/Codex subscription access uses `/provider connect codex`. Local inference requires a running compatible server with the model already installed.

```sh
openbuff provider doctor
```

This checks local readiness without sending an inference request. In chat, `/provider status` shows effective configuration and `/models` opens routing. Openbuff has no hosted inference fallback or credit system; cloud providers still receive the context sent in model requests.

## Work in the CLI

```sh
openbuff --cwd /path/to/project
openbuff "Explain the API and its tests"
openbuff --plan "Plan a migration before changing source"
openbuff --continue
```

`--cwd` selects the interactive project directory; positional text is a prompt. A plain local launch restores a usable conversation without sending work.

| Surface | Use |
| --- | --- |
| F7 / `/workspace` | Current work, recent chats, and session navigation. |
| F8 / Agents | Tasks, captured activity, results, and guidance for live agents. |
| F10 / `/jobs` | Owned background processes, captured logs, and reviewed stops. |
| Ctrl+P | Command palette, files, output, work queue, and attachments. |
| Ctrl+R | Prompt history search. |
| `/extensions` | Skills and MCP tool grants. |
| `/context`, `/index`, `/usage`, `/memory` | Context, retrieval, observed token usage, and durable memory. |

Finished agent cards show multiline results with inline expansion. Each joined child publishes its settled result independently of slower siblings. Context, provider token subtotals, and memory reuse counters are attached to the owning instance when observed; missing counts remain unknown.

Use `/mode:default`, `/mode:plan`, and `/mode:execute_plan` for normal coding, restricted planning, and durable-plan execution. `/plans`, `/resume-plan`, and `/plan-status` connect plan artifacts to work. `/review` requests static advisory review; configured checks and the enforced validation gate are separate.

Esc/Ctrl+C interrupts active work when a local panel does not own the key; Ctrl+C clears a nonempty draft first. Ctrl+T folds/expands agent activity. `/undo` and `/redo` affect conversation messages, not filesystem changes. Consult `/help` for the active command directory.

## Scripts and integration

```sh
openbuff run --timeout 120 -p "Inspect the failing tests without editing files"
printf '%s\n' 'Summarize the repository' | openbuff run --json
openbuff run --continue -p "Now inspect the API tests"
```

Run headless commands from the target directory; `run` has no `--cwd`. `--json` produces NDJSON events, `--output-schema` requires a validated JSON object, and `--require-gate` requires fresh validation and independent Base2 review. `--model` selects a configured primary for this run and descendants.

`serve` and `--attach` support ACP clients. `jobs`, `service`, `ext`, `mcp`, `review-runtime`, `dash`, and `replay` provide additional local integrations. See `openbuff <command> --help`. Linked sessions, managed workers, and worktree integration are explicit workflows; they do not automatically merge changes or inherit approvals.

## Customize

```sh
openbuff init --cwd /path/to/project
```

Creates missing project knowledge and starter agent types without inference. Trusted local agents live in `.agents/`, skills in `.agents/skills/`; user definitions can live in `~/.agents/`. MCP servers need explicit tool grants. See the [agent/tool guide](https://github.com/AnzoBenjamin/openbuff/blob/main/docs/agents-and-tools.md) for Markdown/TypeScript definitions and generator calls using `{ toolName, input }`.

## Updates and troubleshooting

```sh
openbuff --check-update
openbuff --update
```

These are npm-wrapper actions. Keep the binary with matching parser grammars, queries, and manifests when installing manually.

- No model or credential: inspect `/provider status` and run `/setup`.
- Config changes not active: inspect loaded sources, mode/agent overrides, explicit config selection, and project trust.
- Installation permissions: use a user-writable npm prefix or a Node version manager.
- Download/proxy problems: the wrapper supports `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY` (also lowercase forms). These settings describe wrapper downloads; provider connectivity has its own diagnostics.
- Partial or failed work: inspect the individual result and receipts; model completion is not task acceptance.

[Getting started](https://github.com/AnzoBenjamin/openbuff/blob/main/docs/getting-started.md) · [Configuration](https://github.com/AnzoBenjamin/openbuff/blob/main/docs/configuration.md) · [Documentation](https://github.com/AnzoBenjamin/openbuff/blob/main/docs/README.md) · [Report an issue](https://github.com/AnzoBenjamin/openbuff/issues)
