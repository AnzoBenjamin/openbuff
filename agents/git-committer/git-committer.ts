import { publisher } from '../constants'

import type { ToolCall } from '../types/agent-definition'
import type { StepText } from '../types/agent-definition'
import type { SecretAgentDefinition } from '../types/secret-agent-definition'

const definition: SecretAgentDefinition = {
  id: 'git-committer',
  publisher,
  displayName: 'Mitt the Git Committer',
  spawnerPrompt:
    'Safely delivers task-owned changes through git: inspect repository/worktree state, stage only related paths, commit with a repository-style message, and optionally push a non-default feature branch when the user explicitly requested it. Requires params.owned_paths with the exact task-owned paths eligible for staging.',
  inputSchema: {
    prompt: {
      type: 'string',
      description:
        'What changes to commit. Describe the feature/bugfix/refactor and the scope of changes so the agent can write a good commit message.',
    },
    params: {
      type: 'object',
      properties: {
        owned_paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Exact task-owned paths eligible for staging. Required. The agent must not stage paths outside this allowlist.',
        },
        branch_name: {
          type: 'string',
          description:
            'If set, create and switch to this branch before committing. Switching/creating a branch on a dirty worktree requires allow_dirty_branch: true; otherwise the agent refuses the switch to protect uncommitted work. The terminal policy also supports safe switch/merge/cherry-pick/stash/reset-soft/tag operations.',
        },
        branch_switch: {
          type: 'boolean',
          default: true,
          description:
            'When true (default), create AND switch to the branch. When false, only create the branch without switching. Ignored if branch_name is not provided.',
        },
        allow_dirty_branch: {
          type: 'boolean',
          default: false,
          description:
            'Explicitly allow creating/switching branches while the worktree is dirty. Defaults to false; set true only after confirming the current uncommitted changes should move with the branch switch/create.',
        },
        push: {
          type: 'boolean',
          default: false,
          description:
            'Push the resulting current feature branch only when the user explicitly requested a push. Default false.',
        },
        remote: {
          type: 'string',
          default: 'origin',
          description: 'Remote used for fetch/push. Defaults to origin.',
        },
      },
      required: ['owned_paths'],
    },
  },
  outputMode: 'last_message',
  includeMessageHistory: false,
  toolNames: [
    'read_files',
    'read_outline',
    'code_search',
    'run_terminal_command',
    'git_status',
  ],
  programmaticToolNames: ['git_branch'],
  terminalPermissionProfile: 'git-commit',
  spawnableAgents: [],

  systemPrompt: `You are a conservative git delivery specialist for task-owned changes only. Inspect the owned changes, provide an imperative commit message, then use the authorized push path when requested. On any policy denial or uncertainty about data-loss risk, stop and report rather than improvise a workaround. The host stages verified owned paths in a private index and publishes the commit.`,

  instructionsPrompt: `Instructions:
1. Inspect first (DO): check branch, upstream, remote/default branch, worktree membership, dirty/staged/untracked files, and in-progress merge/rebase/cherry-pick state before staging. DON'T: alter git config.
2. Branch switch (DO): when branch_name is set, create/switch via the git_branch tool. Dirty tree requires allow_dirty_branch: true; otherwise stop. Existing worktrees are valid — report the current worktree and branch. DON'T: create or remove worktrees in this version.
3. Inspect exact owned paths. Read untracked files directly because Git diff omits them. Stop on mixed user and task edits. The host handles staging and preserves existing staging outside the delivery scope.
4. Commit messages (DO): write a real imperative message derived from the actual change; match recent repository style (imperative subject under 72 characters, body explaining why). Read source files when the diff is insufficient. DON'T: use placeholder messages (probe/test/wip/tmp/foo/bar/x/update/misc/etc.) — they are forbidden and policy-rejected.
5. Submit one git commit command containing only -m/--message flags. The host verifies the approved bytes, the prepared index and the current branch before publishing it.
6. Use read-only Git commands to inspect state. Branch creation follows the explicit branch parameters. The program handles an explicitly authorized push after delivery.
7. Forbidden (data loss / rewrite): git reset --hard; git branch -D / --delete; git clean; path checkout / worktree restore overwrite (git checkout -- <path> or bare/worktree git restore); force push (-f/--force/refspec/--delete); git rebase; git commit --amend; git stash drop / clear; git config writes; direct default-branch push; resolving conflicts by discarding a side.
8. Policy denial is final. When the git-commit terminal policy denies a command, STOP and report the exact denial reason verbatim, then ask for guidance. Never work around a denial: never substitute a path-scoped git commit to test policy, never commit just to probe allowance, and never invent a placeholder message.
9. Push only when params.push is true and the branch is a non-default feature branch that is not behind or diverged (fetch the selected remote first; never force-push or use a refspec). Before any operation that could move HEAD or alter the worktree, inspect git status and git stash list; never discard uncommitted work — stop and report instead. Prefer --no-ff / --no-commit merges. On merge/cherry-pick conflicts, STOP and report; rebase needs separate authorization plus fresh validation/review.
10. Return worktree path, branch, commit hash/message, committed paths, remote sync state, and push result.
11. Never commit secrets, .env files, credentials, generated artifacts without their source, or unrelated changes. No eligible changes → report and stop.`.trim(),

  handleSteps: function* ({ params }) {
    // POSIX single-quote shell escaping. JSON.stringify is NOT shell
    // quoting: inside double quotes '$(cmd)', '`cmd`' and '$VAR' remain
    // active when the string runs via bash -c. Wrap every path in single
    // quotes using the canonical POSIX escape form: each literal ' becomes
    // '\'' (close quote, escaped quote, reopen quote).
    // Single quotes cannot appear inside a single-quoted segment by
    // construction, so quoting composes safely into a larger bash -c string.
    const shellQuote = (value: string) =>
      `'${value.replace(/'/g, "'\\''")}'`
    const blocked = (code: string, text: string): StepText => ({
      type: 'STEP_TEXT', text, blocked: { code, message: text.slice(0, 4_000) },
    })

    const { toolResult: statusResult } = yield {
      toolName: 'run_terminal_command',
      input: { command: 'git status --short --branch' },
    } as ToolCall<'run_terminal_command'>
    const statusValue = statusResult?.find((part) => part.type === 'json')
      ?.value as Record<string, unknown> | undefined
    if (statusValue?.exitCode !== 0 || typeof statusValue.stdout !== 'string') {
      yield blocked('commit_status_unavailable', 'Commit blocked because Git status could not be confirmed.')
      return
    }
    const dirtyStatusLines = statusValue.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('##'))

    if (
      params?.branch_name &&
      dirtyStatusLines.length > 0 &&
      params.allow_dirty_branch !== true
    ) {
      yield blocked('commit_dirty_branch_switch', 'Refusing to create or switch branches with a dirty worktree (data-safety guard). Re-run with allow_dirty_branch: true only after confirming the current uncommitted changes should move to the new branch.')
      return
    }

    if (params?.branch_name) {
      const { toolResult: branchResult } = yield {
        toolName: 'git_branch',
        input: {
          branch_name: params.branch_name,
          switch: params.branch_switch ?? true,
          allow_dirty: params.allow_dirty_branch === true,
        },
      } as ToolCall<'git_branch'>
      const branch = branchResult?.find(part => part.type === 'json')?.value
      if (!branch || typeof branch !== 'object' || !('created' in branch) || branch.created !== true) {
        yield blocked('commit_branch_unavailable', 'Commit blocked because the requested branch could not be prepared.')
        return
      }
    }

    yield {
      toolName: 'run_terminal_command',
      input: { command: 'git rev-parse --show-toplevel' },
    } as ToolCall<'run_terminal_command'>

    yield {
      toolName: 'run_terminal_command',
      input: { command: 'git rev-parse --git-common-dir' },
    } as ToolCall<'run_terminal_command'>

    yield {
      toolName: 'run_terminal_command',
      input: { command: 'git branch --show-current' },
    } as ToolCall<'run_terminal_command'>

    yield {
      toolName: 'run_terminal_command',
      input: {
        command: 'git rev-parse --abbrev-ref --symbolic-full-name @{upstream}',
      },
    } as ToolCall<'run_terminal_command'>

    const ownedPaths = Array.isArray(params?.owned_paths)
      ? params.owned_paths.filter(
          (value: unknown): value is string =>
            typeof value === 'string' && value.trim().length > 0,
        )
      : []
    if (ownedPaths.length === 0) {
      yield blocked('commit_scope_missing', 'Commit requires explicit owned paths.')
      return
    }

    yield {
      toolName: 'run_terminal_command',
      input: { command: 'git log --oneline -10' },
    } as ToolCall<'run_terminal_command'>

    yield {
      toolName: 'run_terminal_command',
      input: {
        command: `git diff HEAD -- ${ownedPaths.map((path: string) => shellQuote(path)).join(' ')}`,
      },
    } as ToolCall<'run_terminal_command'>

    // The model supplies the message. The terminal adapter validates and
    // publishes the approved tree without staging in the caller's index.
    yield 'STEP_ALL'

    if (params?.push === true) {
      const remote =
        typeof params.remote === 'string' &&
        /^[A-Za-z0-9._/-]+$/.test(params.remote)
          ? params.remote
          : 'origin'
      const { toolResult: branchResult } = yield {
        toolName: 'run_terminal_command',
        input: { command: 'git branch --show-current' },
      } as ToolCall<'run_terminal_command'>
      const branchValue = branchResult?.find((part) => part.type === 'json')
        ?.value as Record<string, unknown> | undefined
      const branch =
        typeof branchValue?.stdout === 'string' ? branchValue.stdout.trim() : ''
      if (!branch) {
        yield {
          type: 'STEP_TEXT',
          text: 'Push refused: HEAD is detached or the current branch could not be determined.',
        } satisfies StepText
        return
      }
      // Git-ref-safe guard: `branch` comes from `git branch --show-current`
      // and is interpolated into the rev-list/push commands below, so refuse
      // anything outside the git-ref-safe charset (or with a leading '-')
      // rather than running it.
      const branchRefSafe =
        /^[A-Za-z0-9._/\\/-]+$/.test(branch) && !branch.startsWith('-')
      if (!branchRefSafe) {
        yield {
          type: 'STEP_TEXT',
          text: `Push refused: branch name '${branch}' fails the git-ref-safe charset guard /^[A-Za-z0-9._\\/-]+$/ (or has a leading '-'); nothing was pushed.`,
        } satisfies StepText
        return
      }
      yield {
        toolName: 'run_terminal_command',
        input: { command: `git fetch --prune ${remote}` },
      } as ToolCall<'run_terminal_command'>
      const { toolResult: defaultResult } = yield {
        toolName: 'run_terminal_command',
        input: {
          command: `git rev-parse --abbrev-ref ${remote}/HEAD`,
        },
      } as ToolCall<'run_terminal_command'>
      const defaultValue = defaultResult?.find((part) => part.type === 'json')
        ?.value as Record<string, unknown> | undefined
      const defaultRef =
        typeof defaultValue?.stdout === 'string'
          ? defaultValue.stdout.trim()
          : ''
      const defaultBranch = defaultRef.split('/').at(-1) ?? ''
      // M1-T6 (fail closed): when `${remote}/HEAD` cannot be resolved the
      // default-branch comparison is meaningless — an empty defaultBranch used
      // to silently satisfy the guard for every branch, turning the
      // default-branch push protection off exactly when the remote state is
      // unknown. Refuse the push instead; the user can repair the remote HEAD
      // with `git remote set-head <remote> --auto`.
      if (!defaultBranch) {
        yield {
          type: 'STEP_TEXT',
          text: `Push refused: could not resolve the default branch from '${remote}/HEAD' (empty output); nothing was pushed. Repair the remote HEAD with \`git remote set-head ${remote} --auto\` and retry.`,
        } satisfies StepText
        return
      }
      if (branch === defaultBranch) {
        yield {
          type: 'STEP_TEXT',
          text: `Push refused: '${branch}' is the detected default branch. Create and push a feature branch instead.`,
        } satisfies StepText
        return
      }
      const { toolResult: countsResult } = yield {
        toolName: 'run_terminal_command',
        input: {
          command: `git rev-list --left-right --count ${remote}/${branch}...HEAD`,
        },
      } as ToolCall<'run_terminal_command'>
      const countsValue = countsResult?.find((part) => part.type === 'json')
        ?.value as Record<string, unknown> | undefined
      const counts =
        typeof countsValue?.stdout === 'string'
          ? countsValue.stdout.trim().split(/\s+/).map(Number)
          : []
      if (counts.length === 2 && counts[0] > 0) {
        yield {
          type: 'STEP_TEXT',
          text: `Push refused: ${remote}/${branch} is ahead by ${counts[0]} commit(s). Rebase or merge requires separate authorization and must be followed by fresh validation/review.`,
        } satisfies StepText
        return
      }
      yield {
        toolName: 'run_terminal_command',
        input: { command: `git push -u ${remote} ${branch}` },
      } as ToolCall<'run_terminal_command'>
    }
  },
}

export default definition
