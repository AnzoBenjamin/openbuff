# Getting started with Openbuff

English | [简体中文](getting-started.zh-CN.md)

[English CLI guide](./cli-guide.md) · [简体中文使用指南](./cli-guide.zh-CN.md)

Openbuff runs coding agents and tools locally, with model inference routed to providers you configure. No Openbuff account or credits are required. You still need access to your chosen API provider, a supported ChatGPT/Codex OAuth connection, or a running local model server.

## 1. Install and launch

```sh
npm install -g @openbuff/cli
cd your-project
openbuff
```

The npm wrapper installs the platform executable and runtime assets. Release targets cover Linux/macOS x64 and arm64, and Windows x64; specialized native features can have narrower requirements. Source development uses the pinned Bun runtime rather than the npm installation path.

macOS requires version 11 or newer. On Windows, terminal tools need Bash: install Git for Windows, run Openbuff inside WSL, or set `OPENBUFF_GIT_BASH_PATH` for a custom location.

To select another interactive directory, use `openbuff --cwd /path/to/project`. Positional text is an initial prompt. A plain launch opens a usable local conversation without sending work.

## 2. Connect a provider

### Guided setup

In the TUI:

```text
/setup
```

Choose a provider or custom gateway, provide a credential connection, select a model, then review the exact change. **Global** makes it available across projects. **This project** saves a repository override. If `OPENBUFF_PROVIDER_CONFIG` pins a file, setup can target that explicit scope instead.

Common paths:

```text
/setup openai
/setup anthropic
/setup ollama
/provider connect codex
/models
```

For an API-key provider, export its named variable before launching Openbuff:

```sh
export OPENAI_API_KEY="your-key"
openbuff
```

Use your shell's equivalent on Windows. Do not paste key values into prompts or commit them in a repository. `apiKeyEnv` is a variable name, not the key itself.

ChatGPT/Codex subscription access uses its separate OAuth connection. An OpenAI Platform key does not connect a subscription. Current OpenCode Go setup uses an eligible OpenCode Console key named `OPENCODE_API_KEY`; `opencode-go-legacy` uses the old endpoint and `OPENCODE_GO_API_KEY`. For Ollama, start the server and install the selected model before using it.

### Shell setup

Provider configuration can also be reviewed from a shell:

```sh
openbuff provider add openai --scope global --set-default --dry-run
openbuff provider add openai --scope global --set-default
openbuff provider doctor --json
```

Mutations require a scope; bare `openbuff provider` only shows status. Existing definitions are not silently replaced—review the reported conflict before choosing `--replace`.

Named accounts must be selected through a route. Adding an account alone does not change the default credential:

```sh
openbuff provider account openai work --scope global --key-env OPENAI_WORK_KEY
openbuff provider route work --scope global --candidate '{"provider":"openai","model":"gpt-5.5","account":"work"}' --set-default
```

Export `OPENAI_WORK_KEY` first, and substitute a model your account can use. Existing mode/agent overrides may still outrank the new default; inspect status after editing.

### Manual configuration

A complete user-global `openbuff.json` can look like this:

```json
{
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "models": ["gpt-5.5"]
    }
  },
  "defaultModel": "openai/gpt-5.5"
}
```

Use strict JSON, without comments or trailing commas. The model ID must be available on your provider account. Supported provider protocol types are `openai-compatible`, `anthropic-compatible`, and `chatgpt-oauth`.

The default profile directory is platform-dependent; `OPENBUFF_CONFIG_DIR` can relocate it. `OPENBUFF_PROVIDER_CONFIG` selects one configuration root and its includes, replacing normal global/ancestor discovery. Otherwise later-loaded eligible files override earlier declarations, including the upward ancestor search. Use the [configuration reference](./configuration.md#config-file-locations) instead of assuming the closest file always wins.

## 3. Select models and verify readiness

```text
/provider status
/models
```

`/models` selects configured models or named routes. For built-in roots, mode routes are `modes.default`, `modes.plan`, and `modes.executePlan`; `agents[agentId]` supplies agent routes, and `defaultModel` covers otherwise-unconfigured work. All agents can use one model or different configured models. Only configured provider routes are used.

```sh
openbuff provider doctor
```

This checks local readiness without inference. For an explicit network check:

```sh
openbuff provider doctor --catalog openai
openbuff provider doctor --inference
```

Catalog mode fetches discovery; inference sends a short fixed test prompt and may use quota. It does not verify tool support. TUI `/provider models <id> --refresh` previews discovery; add `--confirm` to permit the request. Discovered models remain a cache until you review configuration/route changes.

## 4. Try a task and follow its work

Start with an explanation:

```text
Explain this project's entry points, test commands, and package boundaries. Read the relevant files and identify anything you could not verify.
```

Then ask for a scoped change and validation. Use **F8** to inspect each agent, **F7** for Workspace, and **F10** for background Jobs. Finished child results appear inline independently of their siblings, with multiline expansion and observed usage when available.

For planning, switch with `/mode:plan`; use `/plans` and `/resume-plan` to connect a durable plan to execution. Modes, approvals, and project trust are separate choices. A project trust prompt lists the local agents, skills, MCP configuration, and other settings it would enable.

## 5. Automate when ready

From the project directory:

```sh
openbuff run --timeout 120 -p "Inspect this repository without editing source"
printf '%s\n' 'Summarize the API package' | openbuff run --json
```

`run` is the headless command and has no `--cwd`. See [headless use](./cli-guide.md#headless-use) for structured output, continuation, explicit model selection, and the fresh validation/review requirement of `--require-gate`.

## Troubleshooting

| Problem | Check |
| --- | --- |
| `No model configured for agent ...` | `/setup`, `defaultModel`, and the active mode/agent route. |
| Missing key variable | The exact `apiKeyEnv` name and whether it was exported before launch. |
| OAuth unavailable | Connect with `/provider connect codex`; inspect provider readiness. |
| Wrong configuration is active | `/provider status`; explicit-file selection, loaded ancestors, trust, and existing route overrides. |
| Local model unavailable | Server address, installed model ID, and compatible protocol. |
| Plan terminal refuses execution | The host's reported native enforcement requirements; file/search analysis may remain available. |
| Manual binary install loses parser features | Install matching sibling assets or use the npm wrapper; see [development assets](./development.md#tree-sitter-release-assets). |

## Next steps

- [CLI guide](./cli-guide.md) · [简体中文](./cli-guide.zh-CN.md) — full workflows and command directory.
- [Configuration](./configuration.md) — scopes, merging, accounts, routes, hooks, approvals, and sandbox settings.
- [Local mode](./local-mode.md) — session linking, Lead/managed workers, Jobs, services, and attachment.
- [SDK](../sdk/README.md) — embedded use with explicit host-owned agent definitions.
- [Documentation index](./README.md) — technical and development references.
