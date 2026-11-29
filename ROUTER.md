# Openbuff ROUTER (P0.11, mex-borrowing)

Task-routed knowledge loader. For Base2, this table selects advisory references
for the current turn. The runtime supplies paths and bounded excerpts after the
retained transcript; active root/ancestor policy, its imports, and user policy
stay in the system prompt independently of this table. Nested instruction files
still load when a relevant path is touched.

Routes may target an agent identity (`agentTemplate.id`) or a task-specific
identity in the form `agent:task`, where task is one of `audit`, `planning`,
`implementation`, `debugging`, `validation`, or `general`. Task-specific rows
take precedence. When this file is absent, Base2 has no routed references but
still loads the applicable instruction files. Custom templates explicitly using
`{CODEBUFF_ROUTED_KNOWLEDGE_FILES}` retain the older system-prompt rendering.

This file is consumed by `common/src/util/router.ts` and wired into the
Base2 turn context in `packages/agent-runtime/src/util/base2-turn-prompt.ts`.
The P0.12 drift suite
(`scripts/memory-drift-guard.ts`) lints this file for entries that point
at files which no longer exist on disk.

| agent                    | knowledge_files                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| base2                    | AGENTS.md, docs/architecture.md, docs/agents-and-tools.md, docs/deterministic-edit-system.md |
| base2:audit              | AGENTS.md, docs/architecture.md, docs/request-flow.md, docs/testing.md                       |
| base2:debugging          | AGENTS.md, docs/architecture.md, docs/request-flow.md, docs/development.md                   |
| base2:implementation     | AGENTS.md, docs/architecture.md, docs/agents-and-tools.md                                    |
| base2:planning           | AGENTS.md, docs/architecture.md, docs/request-flow.md                                        |
| base2:validation         | AGENTS.md, docs/testing.md, docs/development.md                                              |
| base2-evals              | AGENTS.md, docs/testing.md                                                                   |
| base2-execute-plan       | AGENTS.md, docs/architecture.md, docs/development.md                                         |
| base2-fast               | AGENTS.md                                                                                    |
| base2-fast-no-validation | AGENTS.md                                                                                    |
| base2-plan               | AGENTS.md, docs/architecture.md, docs/development.md                                         |

## Editing this file

- Add one row per shipped agent identity. Keep the table alphabetically
  sorted by agent so drift tools can diff against the registry.
- Files are listed comma-separated. Paths are repo-root-relative. Use the
  basename (`AGENTS.md`) for files at the project root; use the full path
  (`docs/architecture.md`) for subdirectory docs.
- Agents not listed here still get their applicable root and user policy; add a
  route when specific reference docs would help.
- The P0.12 `tool-config-sync` checker will warn when a row points at a
  file that no longer exists, so this file should not be a free-form
  scratchpad — keep it in sync with the repo.
