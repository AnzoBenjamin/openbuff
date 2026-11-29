# Getting Started

Openbuff is a local-first, bring-your-own-key (BYOK) agentic coding CLI. There
are no accounts, no credits, and no hosted inference: you supply API keys for
your own providers (OpenAI, Anthropic/Claude, OpenRouter, local Ollama, or any
OpenAI-compatible endpoint), and every model request resolves locally against
your configuration. This guide takes you from install to a working CLI session
in one path.

## 1. Install

```bash
npm install -g @openbuff/cli
```

Run it from your project directory:

```bash
cd your-project
openbuff
```

## 2. Configure a provider

Openbuff runs no hosted inference. Start with `/setup`: choose a service, connect
it or reference a key, choose a model, and review the change before saving.
Select **Global** to use it across projects, **This project** for a repository
override, or the pinned file if `OPENBUFF_PROVIDER_CONFIG` is set. The review
shows the exact path and which settings will actually be active.

### Inside the TUI (recommended)

```text
/setup                # guided setup and custom gateways
/setup openai         # go straight to the OpenAI preset review
/provider connect codex  # connect a ChatGPT subscription, then offer activation
/models               # select a model or named route
```

**OpenCode Go** uses an eligible OpenCode Console key (`OPENCODE_API_KEY`),
not an OpenAI key, even when you select Responses or Chat Completions. Use
`/setup opencode-go`; `opencode-go-legacy` is for existing legacy endpoints
and `OPENCODE_GO_API_KEY`. Direct OpenAI Platform uses `OPENAI_API_KEY`;
ChatGPT/Codex uses its own OAuth connection.

### From a shell or CI

```sh
openbuff provider add openai --scope global --set-default
openbuff provider account openai work --scope global --key-env OPENAI_WORK_KEY
openbuff provider doctor --json
```

`openbuff provider` by itself shows status without writing anything.
Mutations require `--scope`; `--dry-run` previews without writing or consuming
key stdin. `--key-env` takes the name of a variable, not its value.

### Manual (`openbuff.json`)

Create a project-local or [user-global](./configuration.md#config-file-locations)
`openbuff.json` with one provider and a default route:

```jsonc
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
  "modes": { "default": "openai/gpt-5.5" }
}
```

`apiKeyEnv` names the environment variable that holds your key — export it
before starting Openbuff:

```bash
export OPENAI_API_KEY="..."
```

## 3. Route your models

Openbuff routes each agent step from `openbuff.json`:

- `modes.default` and `modes.plan` override the built-in root agents.
- `agents[agentId]` overrides subagents and other non-mode agents.
- `defaultModel` is the fallback for everything not matched above.

There is **no hardcoded fallback**. If an agent has no configured model,
Openbuff fails with:

```text
No model configured for agent '<id>'. Run /setup or set defaultModel ...
```

Use `/models` to select or configure a route. To give one route ordered backup
providers or accounts without changing other agents, use
[named routes](./configuration.md#failover-routing).

## 4. Verify

Inside the TUI:

```text
/provider status   # loaded config, provider URLs, missing env vars
/models            # model routing picker
```

`openbuff provider doctor` checks local readiness without sending a request.
Use `--catalog <provider-id>` to check model discovery, or `--inference` to send
one short fixed prompt without project content. Inference verification may
consume quota or incur a charge and does not test tool support.

## 5. Troubleshooting

- **`No model configured for agent '<id>'`** — no model is routed for that
  agent. Run `/setup <preset>`, or set `defaultModel` (or `agents['<id>']`) in
  your `openbuff.json`.
- **Missing API key env var** — the provider's `apiKeyEnv` variable is not
  exported. Export it (e.g. `export OPENAI_API_KEY="..."`) and restart.
  `/provider status` lists the missing env vars for each provider.
- **`chatgpt-oauth` provider fails** — the ChatGPT/Codex OAuth provider needs
  `/provider connect codex` before it can serve traffic.
- **Config not picked up** — `/provider status` shows which file loaded.
  [config layering](./configuration.md#config-file-locations); when multiple
  files match, the review shows which source supplies the effective value.

## Where to go next

- [Configuration](./configuration.md) — config locations, merge semantics,
  failover routing, file-change hooks.
- [Local / BYOK provider mode](./local-mode.md) — provider setup details and
  TUI commands.
- [Environment variables](./environment-variables.md) — `OPENBUFF_*`
  variables and `apiKeyEnv` names.
- [Architecture](./architecture.md) — how the CLI fits together.
- Repo [README](../README.md) — custom agents and the SDK.
