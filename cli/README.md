# Openbuff CLI package

English | [简体中文](README.zh-CN.md)

This workspace contains Openbuff's OpenTUI/React terminal client. Its private workspace name is `@codebuff/cli`; the published package is [`@openbuff/cli`](https://www.npmjs.com/package/@openbuff/cli).

For product usage, read the **[English CLI guide](../docs/cli-guide.md)** or **[简体中文 CLI 使用指南](../docs/cli-guide.zh-CN.md)**. The root [English](../README.md) and [Chinese](../README.zh-CN.md) READMEs cover installation, providers, modes, agents, automation, and the SDK.

## Install the published CLI

```sh
npm install -g @openbuff/cli
cd your-project
openbuff
```

Run `/setup` in the TUI to review a provider/model configuration, then use `/provider status` and `/models`. Shell `openbuff provider doctor` checks local readiness without a model request. [Getting started](../docs/getting-started.md) explains credentials and scopes.

The terminal client includes chat, Workspace, Agents, Jobs, output inspection, planning, provider routing, extensions, context and memory views. Joined agents publish multiline final results independently, with observed per-instance telemetry when available. Advanced coordination and native execution features depend on the host/platform; the user guide lists those boundaries.

## Develop from source

Use **Bun 1.4.4** from the repository's `.bun-version`. Install dependencies from the monorepo root:

```sh
bun install
bun run start-cli
```

Or run the package task from this directory:

```sh
bun run dev
```

The development task regenerates bundled agents and starts the CLI against the repository root. Provider credentials and a configured route are still required for inference; no additional Openbuff service is needed.

## Validate

From `cli/`:

```sh
bun run test
bun run typecheck
```

Use the package test runner: it applies isolated workers, OpenTUI asset preparation, and the same unit discovery as CI. A bare `bun test` does not reproduce this schedule.

With tmux available:

```sh
bun run test:integration
```

For a focused renderer test, retain the asset preload:

```sh
bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate src/components/__tests__/subagent-card-layout.test.tsx
```

See [testing](../docs/testing.md) and [CLI test infrastructure](./src/__tests__/README.md). When driving input through tmux, use bracketed paste for literal text rather than relying on ordinary `send-keys` typing.

## Build and run

From the monorepo root:

```sh
bun --no-env-file --no-install cli/scripts/build-binary.ts openbuff 1.0.0 --smoke-built-binary
cli/bin/openbuff --help
```

`bun run build:binary` is also available from `cli/`. Build output includes the executable plus parser grammars, queries, manifests, ripgrep, and the repository-intelligence backend selected for the target. Keep matching sibling assets with a manually installed binary; copying the executable alone is insufficient. See [release assets](../docs/development.md#tree-sitter-release-assets).

## Find implementation and reference material

| Area | Location |
| --- | --- |
| Entry and shell arguments | `cli/src/index.tsx`, `cli/src/cli-args.ts` |
| Chat/composer and run lifecycle | `cli/src/chat.tsx`, `cli/src/hooks/use-send-message.ts`, `cli/src/utils/sdk-event-handlers.ts` |
| Slash command directory and handlers | `cli/src/data/slash-commands.ts`, `cli/src/commands/command-registry.ts` |
| Agent cards and result rendering | `cli/src/components/blocks/` |
| Workspace, Agents, Jobs, output reader | `cli/src/components/` |
| Provider and model configuration UI | `cli/src/utils/openbuff-provider.ts`, `cli/src/components/` |
| Persisted UI preferences and chat state | `cli/src/state/`, `cli/src/utils/settings.ts` |

Read [architecture](../docs/architecture.md), [request flow](../docs/request-flow.md), [configuration](../docs/configuration.md), and [agents/tools](../docs/agents-and-tools.md) before changing a cross-package contract. The [development guide](../docs/development.md) describes the repository's pre-push checks.
