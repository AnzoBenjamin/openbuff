# Shipped agent tool matrix

Snapshot: 6d5364de3. Extracted from 49 TypeScript definitions and cross-checked against the local generated CLI bundle. Lists effective initial built-ins (including derived structured output/progressive disclosure), declared programmatic tools, mode ceiling, and child allowlists; not a live permissions or provider test. Tools may appear in both the model and programmatic columns. Synthetic direct spawn tools, optional custom/MCP and mailbox substitutions, path/scope/plan restrictions, provider routes, and host/OS/tool dependencies are applied later.

## Default root: `base2`

- Initial model tools (23): `ask_user`, `check_background_agent`, `check_job`, `code_search`, `find_references`, `glob`, `go_to_definition`, `hover_type`, `list_directory`, `list_jobs`, `query_index`, `read_files`, `read_logs`, `read_outline`, `read_subtree`, `recall_context`, `skill`, `spawn_agents`, `suggest_followups`, `tool_load`, `tool_search`, `workspace_symbol`, `write_todos`
- Additional loadable tools (19): `code_action`, `edit_3d_asset`, `edit_transaction`, `evaluate_audit_coverage`, `extract_symbol`, `get_affected_tests`, `get_build_targets`, `get_change_review_bundle`, `get_task`, `inspect_3d_asset`, `inspect_codebase_structure`, `inspect_environment`, `inspect_feature_completeness`, `inspect_workspace`, `kill_job`, `read_image`, `rename_symbol`, `render_3d_preview`, `run_targeted_validation`
- Generator tools (8): `get_affected_tests`, `get_build_targets`, `get_change_review_bundle`, `git_status`, `inspect_codebase_structure`, `inspect_environment`, `run_file_change_hooks`, `spawn_agent_inline`
- Spawn allowlist (38): `accessibility-reviewer`, `architect`, `basher`, `browser-use`, `code-reviewer`, `compatibility-reviewer`, `context-pruner`, `debugger`, `dependency-manager`, `dependency-reviewer`, `doc-writer`, `docs-architect`, `editor`, `evaluator`, `file-picker`, `general-agent`, `git-committer`, `incident-coordinator`, `integration-agent`, `knowledge-retriever`, `knowledge-reviewer`, `librarian`, `memory-manager`, `migration-reviewer`, `performance-specialist`, `product-reviewer`, `release-manager`, `reliability-reviewer`, `repair-editor`, `researcher-docs`, `researcher-web`, `review-triage`, `security-reviewer`, `synthesizer`, `test-writer`, `thinker`, `tmux-cli`, `ux-visual-reviewer`

## Other roots (differences from `base2`)

| Agent | Initial model tools | Additional loadable tools | Generator tools | Spawn allowlist |
|---|---|---|---|---|
| `base-deep` | Same | Same | Same | Same |
| `base-deep-evals` | − `ask_user` | Same | Same | Same |
| `base2-evals` | − `ask_user` | Same | Same | Same |
| `base2-execute-plan` | Same | + `run_terminal_command` | Same | Same |
| `base2-fast` | − `write_todos` | Same | Same | − `editor`, `repair-editor`, `thinker` |
| `base2-fast-no-validation` | − `write_todos` | Same | Same | − `editor`, `repair-editor`, `thinker` |
| `base2-plan` | + `create_plan`, `update_plan_status`; − `write_todos` | − `code_action`, `edit_3d_asset`, `edit_transaction`, `extract_symbol`, `kill_job`, `rename_symbol`, `run_targeted_validation` | Same | − `dependency-manager`, `doc-writer`, `editor`, `git-committer`, `repair-editor`, `synthesizer`, `test-writer`, `tmux-cli` |

Every root emits the generic `spawn_agents` surface; identical tool permissions do not imply identical prompts or validation policies.

## Other shipped definitions

| Agent | Model tools | Generator tools | Child allowlist | Definition |
|---|---|---|---|---|
| `accessibility-reviewer` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/accessibility-reviewer.ts` |
| `architect` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/architect.ts` |
| `basher` | `run_terminal_command` | `set_output` | — | `agents/basher.ts` |
| `browser-use` | `add_message`, `browser_logs`, `read_image`, `set_output` | — | — | `agents/browser-use/browser-use.ts` |
| `code-reviewer` | `code_search`, `read_files`, `set_output` | — | — | `agents/reviewer/code-reviewer.ts` |
| `compatibility-reviewer` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/compatibility-reviewer.ts` |
| `context-pruner` | `set_output` | — | — | `agents/context-pruner.ts` |
| `debugger` | `code_search`, `git_status`, `read_files`, `read_outline`, `run_terminal_command` | — | — | `agents/debugger/debugger.ts` |
| `dependency-manager` | `read_files`, `run_terminal_command`, `write_file` | `edit_transaction`, `inspect_environment`, `read_files`, `set_output`, `write_file` | — | `agents/dependency-manager/dependency-manager.ts` |
| `dependency-reviewer` | `code_search`, `get_build_targets`, `get_change_review_bundle`, `get_task`, `inspect_environment`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/dependency-reviewer.ts` |
| `directory-lister` | `list_directory` | `set_output` | — | `agents/file-explorer/directory-lister.ts` |
| `doc-writer` | `edit_transaction`, `read_files`, `read_outline`, `read_subtree`, `set_output` | — | — | `agents/doc-writer/doc-writer.ts` |
| `docs-architect` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/docs-architect.ts` |
| `editor` | `edit_transaction`, `read_files`, `read_outline` | `set_output` | — | `agents/editor/editor.ts` |
| `evaluator` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_codebase_structure`, `inspect_feature_completeness`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/evaluator.ts` |
| `file-lister` | `query_index`, `read_subtree` | — | — | `agents/file-explorer/file-lister.ts` |
| `file-picker` | `set_output`, `spawn_agents` | — | `file-lister` | `agents/file-explorer/file-picker.ts` |
| `general-agent` | `code_search`, `glob`, `list_directory`, `query_index`, `read_files`, `read_outline`, `read_subtree`, `set_output`, `spawn_agents`, `task_completed`, `write_audit_findings` | `spawn_agent_inline` | `context-pruner`, `file-picker`, `researcher-docs`, `researcher-web` | `agents/general-agent/general-agent.ts` |
| `git-committer` | `code_search`, `git_branch`, `git_status`, `read_files`, `read_outline`, `run_terminal_command` | — | — | `agents/git-committer/git-committer.ts` |
| `glob-matcher` | `glob` | `set_output` | — | `agents/file-explorer/glob-matcher.ts` |
| `incident-coordinator` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_workspace`, `read_files`, `read_outline`, `run_terminal_command`, `set_output` | — | — | `agents/specialists/incident-coordinator.ts` |
| `integration-agent` | `code_search`, `get_affected_tests`, `get_build_targets`, `get_change_review_bundle`, `get_task`, `inspect_environment`, `inspect_workspace`, `read_files`, `read_outline`, `run_terminal_command`, `set_output` | — | — | `agents/specialists/integration-agent.ts` |
| `knowledge-retriever` | `glob`, `list_directory`, `read_files`, `read_outline`, `set_output` | — | — | `agents/memory/knowledge-retriever.ts` |
| `knowledge-reviewer` | `glob`, `list_directory`, `read_files`, `read_outline`, `set_output` | — | — | `agents/memory/knowledge-reviewer.ts` |
| `librarian` | `run_terminal_command`, `set_output` | — | — | `agents/librarian/librarian.ts` |
| `memory-manager` | `set_output`, `spawn_agents` | — | `knowledge-retriever`, `knowledge-reviewer` | `agents/memory/memory-manager.ts` |
| `migration-reviewer` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/migration-reviewer.ts` |
| `performance-specialist` | `code_search`, `get_build_targets`, `get_change_review_bundle`, `get_task`, `inspect_environment`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/performance-specialist.ts` |
| `product-reviewer` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_codebase_structure`, `inspect_feature_completeness`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/product-reviewer.ts` |
| `release-manager` | `code_search`, `get_affected_tests`, `get_build_targets`, `get_change_review_bundle`, `get_task`, `inspect_environment`, `inspect_workspace`, `read_files`, `read_outline`, `run_terminal_command`, `set_output` | — | — | `agents/specialists/release-manager.ts` |
| `reliability-reviewer` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/reliability-reviewer.ts` |
| `repair-editor` | `edit_transaction`, `read_files`, `read_outline`, `read_subtree` | `set_output` | — | `agents/editor/repair-editor.ts` |
| `researcher-docs` | `read_docs`, `set_output` | — | — | `agents/researcher/researcher-docs.ts` |
| `researcher-web` | `set_output`, `web_search` | — | — | `agents/researcher/researcher-web.ts` |
| `review-triage` | `set_output` | — | — | `agents/reviewer/review-triage.ts` |
| `security-reviewer` | `code_search`, `git_status`, `read_files`, `read_outline`, `set_output` | — | — | `agents/security-reviewer/security-reviewer.ts` |
| `synthesizer` | `glob`, `list_directory`, `read_files`, `set_output`, `write_file` | — | — | `agents/synthesizer/synthesizer.ts` |
| `test-writer` | `edit_transaction`, `read_files`, `read_outline`, `set_output` | — | — | `agents/test-writer/test-writer.ts` |
| `thinker` | `read_files` | `set_output` | — | `agents/thinker/thinker.ts` |
| `tmux-cli` | `add_message`, `read_files`, `run_terminal_command`, `set_output` | — | — | `agents/tmux-cli.ts` |
| `ux-visual-reviewer` | `code_search`, `get_change_review_bundle`, `get_task`, `inspect_workspace`, `read_files`, `read_outline`, `set_output` | — | — | `agents/specialists/ux-visual-reviewer.ts` |

Notes: `file-lister` is reached via `file-picker`; `context-pruner` is internal/inline. `directory-lister` and `glob-matcher` are intentionally not in the root catalog (their native tools are). A read-only plan remains read-only even if terminal-capable children are declared.
