import { describe, expect, test } from 'bun:test'

import gitCommitter from '../git-committer/git-committer'

describe('git-committer (M5.2 resurrected)', () => {
  // Shared schema conformance checks (mirrors new-bundled-agents.test.ts)
  test('has correct id', () => {
    expect(gitCommitter.id).toBe('git-committer')
  })

  test('has a display name', () => {
    expect(typeof gitCommitter.displayName).toBe('string')
    expect(gitCommitter.displayName.length).toBeGreaterThan(0)
  })

  test('has a non-empty spawner prompt', () => {
    expect(typeof gitCommitter.spawnerPrompt).toBe('string')
    expect(gitCommitter.spawnerPrompt!.length).toBeGreaterThan(20)
  })

  test('does not include message history', () => {
    expect(gitCommitter.includeMessageHistory).toBe(false)
  })

  test('has last_message output mode', () => {
    expect(gitCommitter.outputMode).toBe('last_message')
  })

  test('has a string prompt input schema', () => {
    expect(gitCommitter.inputSchema?.prompt?.type).toBe('string')
  })

  test('exposes at least one tool', () => {
    expect((gitCommitter.toolNames ?? []).length).toBeGreaterThan(0)
  })

  test('has no spawnable agents (leaf agent)', () => {
    expect(gitCommitter.spawnableAgents ?? []).toEqual([])
  })

  test('has a non-empty system prompt', () => {
    expect(typeof gitCommitter.systemPrompt).toBe('string')
    expect(gitCommitter.systemPrompt!.length).toBeGreaterThan(20)
  })

  test('has a non-empty instructions prompt', () => {
    expect(typeof gitCommitter.instructionsPrompt).toBe('string')
    expect(gitCommitter.instructionsPrompt!.length).toBeGreaterThan(20)
  })

  test('handleSteps is serializable (function* form)', () => {
    if (!gitCommitter.handleSteps) return
    const src = gitCommitter.handleSteps.toString()
    expect(src).toMatch(/^function\*\s*\(/)
    // Must not close over top-level lexical bindings (sandbox-safe).
    expect(() => new Function(`return (${src})`)()).not.toThrow()
  })

  // git-committer specifics
  test('does not specify a model (vestigial for bundled agents)', () => {
    expect(gitCommitter.model).toBeUndefined()
  })

  test('exposes read + terminal + git tools', () => {
    const tools = gitCommitter.toolNames ?? []
    expect(tools).toContain('read_files')
    expect(tools).toContain('run_terminal_command')
    expect(tools).toContain('git_status')
    expect(tools).toContain('git_branch')
  })

  test('does not expose write/edit tools (commit only, no code changes)', () => {
    const tools = gitCommitter.toolNames ?? []
    expect(tools).not.toContain('write_file')
    expect(tools).not.toContain('str_replace')
  })

  test('instructions prompt mentions commit message', () => {
    expect(gitCommitter.instructionsPrompt!.toLowerCase()).toContain(
      'commit message',
    )
  })

  test('instructions prompt restricts pushing to explicit authorization', () => {
    expect(gitCommitter.instructionsPrompt).toMatch(
      /push only when params\.push is true/i,
    )
    expect(gitCommitter.instructionsPrompt).toMatch(/never force-push/i)
  })

  test('instructions prompt does not include an AI-attribution footer', () => {
    expect(gitCommitter.instructionsPrompt).not.toMatch(
      /Generated with Openbuff/i,
    )
    expect(gitCommitter.instructionsPrompt).not.toMatch(/Co-Authored-By/i)
    expect(gitCommitter.instructionsPrompt).not.toMatch(/🤖/u)
  })

  test('instructions prompt warns about secrets', () => {
    expect(gitCommitter.instructionsPrompt).toMatch(
      /secrets|\.env|credentials/i,
    )
  })

  // M2 (R3) — git-committer branch capability. `inputSchema.params` is a JSON Schema whose
  // `properties` value can be a boolean-schema (`true`/`false`) per the JSON-Schema spec, so
  // narrow with a type guard before indexing field metadata.
  const branchParams = gitCommitter.inputSchema?.params
  const branchProps =
    branchParams &&
    typeof branchParams === 'object' &&
    'properties' in branchParams
      ? (
          branchParams as {
            properties?: Record<string, { type?: string; default?: unknown }>
          }
        ).properties
      : undefined

  test('accepts branch_name in inputSchema.params', () => {
    expect(branchProps?.branch_name).toBeDefined()
    expect(branchProps?.branch_name?.type).toBe('string')
  })

  test('accepts branch_switch in inputSchema.params', () => {
    expect(branchProps?.branch_switch).toBeDefined()
    expect(branchProps?.branch_switch?.type).toBe('boolean')
    expect(branchProps?.branch_switch?.default).toBe(true)
  })

  test('instructions prompt mentions branch creation when branch_name is provided', () => {
    expect(gitCommitter.instructionsPrompt).toMatch(/branch_name/i)
    expect(gitCommitter.instructionsPrompt).toMatch(/git_branch/i)
  })

  test('spawnerPrompt mentions branch capability', () => {
    expect(gitCommitter.spawnerPrompt).toMatch(/branch/i)
  })

  test('spawnerPrompt names required params.owned_paths', () => {
    expect(gitCommitter.spawnerPrompt).toMatch(/params\.owned_paths/)
  })

  test('handleSteps checks status before git_branch when branch_name is provided', () => {
    if (!gitCommitter.handleSteps) return
    const gen = gitCommitter.handleSteps({
      params: { branch_name: 'feat/test-branch' },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    expect(gen.next().value).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git status --short --branch' },
    })
    const branchStep = gen.next({
      toolResult: [{ type: 'json', value: { stdout: '', exitCode: 0 } }],
    } as any).value
    expect(branchStep).toMatchObject({
      toolName: 'git_branch',
      input: {
        branch_name: 'feat/test-branch',
        switch: true,
        allow_dirty: false,
      },
    })
  })

  test('handleSteps omits git_branch step when branch_name is not provided', () => {
    if (!gitCommitter.handleSteps) return
    const gen = gitCommitter.handleSteps({
      params: { stage_all: true },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    const firstStep = gen.next().value
    expect(firstStep).not.toMatchObject({ toolName: 'git_branch' })
    expect(firstStep).toMatchObject({ toolName: 'run_terminal_command' })
  })

  // Incident hardening: placeholder commit messages, policy-denial
  // reporting, and the staged-set-is-a-subset-of-owned_paths verification.
  test('instructions prompt forbids placeholder commit messages', () => {
    expect(gitCommitter.instructionsPrompt).toMatch(
      /placeholder messages? \(probe\/test\/wip/i,
    )
    expect(gitCommitter.instructionsPrompt).toMatch(/policy-rejected/i)
    expect(gitCommitter.instructionsPrompt).toMatch(
      /real imperative message derived from the actual change/i,
    )
  })

  test('instructions prompt requires verbatim reporting of policy denials and forbids workarounds', () => {
    expect(gitCommitter.instructionsPrompt).toMatch(
      /report the exact denial reason verbatim/i,
    )
    expect(gitCommitter.instructionsPrompt).toMatch(
      /never work around a denial/i,
    )
    expect(gitCommitter.instructionsPrompt).toMatch(
      /never substitute a path-scoped git commit/i,
    )
    expect(gitCommitter.instructionsPrompt).toMatch(
      /never invent a placeholder message/i,
    )
  })

  test('system prompt reinforces stop-and-report on policy denial or uncertainty', () => {
    expect(gitCommitter.systemPrompt).toMatch(/policy denial|uncertainty/i)
    expect(gitCommitter.systemPrompt).toMatch(/stop and report/i)
  })

  type CommitterSteps = ReturnType<NonNullable<typeof gitCommitter.handleSteps>>

  const feedJson = (value: Record<string, unknown>) =>
    ({ toolResult: [{ type: 'json', value }] }) as any

  // POSIX single-quote escaping, mirroring the in-generator shellQuote
  // helper in handleSteps (' -> '\'').
  const shellQuotePosix = (value: string) =>
    `'${value.replace(/'/g, "'\\''")}'`

  // Drive the deterministic handleSteps prelude (status, branch/diff
  // inspection, git add of owned paths, whitespace check) through the staged
  // listing, feeding `stagedStdout` as the `git diff --cached --name-only`
  // output, and return the next yielded step.
  const advancePastStagedListing = (
    gen: CommitterSteps,
    ownedPaths: string[],
    stagedStdout: string,
    whitespaceExitCode = 0,
  ): unknown => {
    expect(gen.next().value).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git status --short --branch' },
    })
    let step = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    const expectedCommands = [
      'git rev-parse --show-toplevel',
      'git rev-parse --git-common-dir',
      'git branch --show-current',
      'git rev-parse --abbrev-ref --symbolic-full-name @{upstream}',
      'git log --oneline -10',
      `git add -- ${ownedPaths.map((path) => shellQuotePosix(path)).join(' ')}`,
      'git diff --cached --check',
      ...(whitespaceExitCode === 0 ? ['git diff --cached --name-only'] : []),
    ]
    for (const command of expectedCommands) {
      expect(step).toMatchObject({
        toolName: 'run_terminal_command',
        input: { command },
      })
      step = gen.next(
        feedJson({
          stdout:
            command === 'git diff --cached --name-only' ? stagedStdout : '',
          exitCode: command === 'git diff --cached --check' ? whitespaceExitCode : 0,
        }),
      ).value
    }
    return step
  }

  test('whitespace rejection emits a blocked delivery result before inference', () => {
    const gen = gitCommitter.handleSteps!({ params: { owned_paths: ['src/a.ts'] } } as any)
    expect(advancePastStagedListing(gen, ['src/a.ts'], '', 2)).toMatchObject({
      type: 'STEP_TEXT', blocked: { code: 'commit_whitespace_check_failed' },
    })
    expect(gen.next().done).toBe(true)
  })

  test('handleSteps unstages offending staged paths and stops instead of committing', () => {
    if (!gitCommitter.handleSteps) return
    const gen = gitCommitter.handleSteps({
      params: { owned_paths: ['src/a.ts'] },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    // src/a.ts is owned; src/a.ts.bak is a sibling prefix collision (not
    // under an owned directory) and src/evil.ts is unrelated.
    let step = advancePastStagedListing(
      gen,
      ['src/a.ts'],
      'src/a.ts\nsrc/a.ts.bak\nsrc/evil.ts\n',
    )
    expect(step).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git restore --staged src/a.ts.bak src/evil.ts' },
    })
    step = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    expect(step).toMatchObject({ type: 'STEP_TEXT' })
    const report = JSON.stringify(step)
    expect(report).toContain('src/a.ts.bak')
    expect(report).toContain('src/evil.ts')
    expect(report).toContain('src/a.ts')
    expect(gen.next().done).toBe(true)
  })

  test('handleSteps proceeds when every staged path is owned (directory prefix match)', () => {
    if (!gitCommitter.handleSteps) return
    const gen = gitCommitter.handleSteps({
      params: { owned_paths: ['src/'] },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    let step = advancePastStagedListing(
      gen,
      ['src/'],
      'src/a.ts\nsrc/nested/b.ts\n',
    )
    expect(step).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git diff --cached -U0' },
    })
    step = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    expect(step).toBe('STEP_ALL')
    expect(gen.next().done).toBe(true)
  })

  // Dirty-worktree branch-switch guard: `git status --short --branch` lines
  // other than the `##` header indicate uncommitted work. Switching branches
  // with a dirty worktree must be refused unless allow_dirty_branch is true.
  const dirtyStatusStdout = '## main\n M src/a.ts\n?? src/b.ts\n'

  test('handleSteps refuses a branch switch on a dirty worktree without allow_dirty_branch', () => {
    if (!gitCommitter.handleSteps) return
    const gen = gitCommitter.handleSteps({
      params: { branch_name: 'feat/test-branch', owned_paths: [] },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    expect(gen.next().value).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git status --short --branch' },
    })
    const refusal = gen.next(feedJson({ stdout: dirtyStatusStdout, exitCode: 0 }))
      .value
    expect(refusal).toMatchObject({ type: 'STEP_TEXT' })
    const report = JSON.stringify(refusal)
    expect(report).toContain('dirty worktree')
    expect(report).toContain('allow_dirty_branch')
    // Refusal is final: no git_branch step, generator terminates.
    expect(gen.next().done).toBe(true)
  })

  test('handleSteps honors allow_dirty_branch: true on a dirty worktree (git_branch allow_dirty)', () => {
    if (!gitCommitter.handleSteps) return
    const gen = gitCommitter.handleSteps({
      params: {
        branch_name: 'feat/test-branch',
        owned_paths: [],
        allow_dirty_branch: true,
      },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    expect(gen.next().value).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git status --short --branch' },
    })
    const branchStep = gen.next(
      feedJson({ stdout: dirtyStatusStdout, exitCode: 0 }),
    ).value
    expect(branchStep).toMatchObject({
      toolName: 'git_branch',
      input: {
        branch_name: 'feat/test-branch',
        switch: true,
        allow_dirty: true,
      },
    })
    // The override must not abort the run: the next step is the inspection
    // prelude, not a STEP_TEXT refusal.
    const nextStep = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    expect(nextStep).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git rev-parse --show-toplevel' },
    })
  })

  test('handleSteps does not trigger the dirty-worktree refusal without branch_name', () => {
    if (!gitCommitter.handleSteps) return
    const gen = gitCommitter.handleSteps({
      params: { owned_paths: [] },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    expect(gen.next().value).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git status --short --branch' },
    })
    const nextStep = gen.next(
      feedJson({ stdout: dirtyStatusStdout, exitCode: 0 }),
    ).value
    expect(nextStep).not.toMatchObject({ type: 'STEP_TEXT' })
    expect(nextStep).not.toMatchObject({ toolName: 'git_branch' })
    expect(nextStep).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git rev-parse --show-toplevel' },
    })
  })

  const firstStagingCommand = (ownedPaths: string[]): string => {
    if (!gitCommitter.handleSteps) throw new Error('handleSteps missing')
    const gen = gitCommitter.handleSteps({
      params: { owned_paths: ownedPaths },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    expect(gen.next().value).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git status --short --branch' },
    })
    let step: unknown = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    for (const command of [
      'git rev-parse --show-toplevel',
      'git rev-parse --git-common-dir',
      'git branch --show-current',
      'git rev-parse --abbrev-ref --symbolic-full-name @{upstream}',
      'git log --oneline -10',
    ]) {
      expect(step).toMatchObject({
        toolName: 'run_terminal_command',
        input: { command },
      })
      step = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    }
    expect(step).toMatchObject({ toolName: 'run_terminal_command' })
    return (step as { input: { command: string } }).input.command
  }

  const hostileStagingPaths = [
    'path with spaces.ts',
    "o'neill-single-quote.ts",
    'double"quote.ts',
    'path/$(echo pwned).ts',
    'path/`backtick`.ts',
    '-leading-dash.ts',
    'unicode/路径-🦄.ts',
  ]

  test('staging commands use POSIX single-quote escaping, not JSON wrapping', () => {
    const command = firstStagingCommand(['src/a.ts'])
    expect(command).toBe(`git add -- ${shellQuotePosix('src/a.ts')}`)
  })

  test('multiple owned paths are each individually single-quoted', () => {
    const command = firstStagingCommand(['src/a.ts', 'my dir/b.ts'])
    expect(command).toBe(
      `git add -- ${shellQuotePosix('src/a.ts')} ${shellQuotePosix('my dir/b.ts')}`,
    )
  })

  for (const hostile of hostileStagingPaths) {
    test(`hostile owned path is inert under sh -c: ${hostile}`, () => {
      const command = firstStagingCommand([hostile])
      expect(command.startsWith('git add -- ')).toBe(true)
      const segment = command.slice('git add -- '.length)
      // Fully wrapped in a single-quoted POSIX token (with the canonical
      // '\'' escape for embedded quotes), so $(), backticks and $VAR are inert.
      expect(segment).toBe(shellQuotePosix(hostile))
      expect(segment.startsWith("'")).toBe(true)
      expect(segment.endsWith("'")).toBe(true)
      // The vulnerable old form embedded the raw JSON.stringify-shaped path.
      expect(command).not.toContain(JSON.stringify(hostile))
      if (hostile.includes("'")) {
        expect(segment).toContain("'\\''")
      }
    })
  }

  // Push-branch validation: the branch reported by `git branch
  // --show-current` is interpolated into rev-list/push commands and must be
  // a git-ref-safe token.
  const driveToBranchCheck = (
    branchStdout: string,
  ): {
    gen: CommitterSteps
    step: unknown
  } => {
    if (!gitCommitter.handleSteps) throw new Error('handleSteps missing')
    const gen = gitCommitter.handleSteps({
      params: { owned_paths: [], push: true },
    } as unknown as Parameters<NonNullable<typeof gitCommitter.handleSteps>>[0])
    expect(gen.next().value).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git status --short --branch' },
    })
    let step: unknown = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    for (const command of [
      'git rev-parse --show-toplevel',
      'git rev-parse --git-common-dir',
      'git branch --show-current',
      'git rev-parse --abbrev-ref --symbolic-full-name @{upstream}',
      'git diff HEAD',
      'git log --oneline -10',
    ]) {
      expect(step).toMatchObject({
        toolName: 'run_terminal_command',
        input: { command },
      })
      step = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    }
    expect(step).toBe('STEP_ALL')
    step = gen.next().value
    expect(step).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git branch --show-current' },
    })
    const stepAfterBranch = gen.next(
      feedJson({ stdout: branchStdout, exitCode: 0 }),
    ).value
    return { gen, step: stepAfterBranch }
  }

  test('push proceeds when the checked-out branch is git-ref-safe', () => {
    const { step } = driveToBranchCheck('feat/feature-1')
    expect(step).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git fetch --prune origin' },
    })
  })

  test('push refuses a hostile branch name with metacharacters', () => {
    const { step } = driveToBranchCheck('feat/$(rm -rf ~)')
    expect(step).toMatchObject({ type: 'STEP_TEXT' })
    const report = JSON.stringify(step)
    expect(report).toContain('Push refused')
    expect(report).toContain('git-ref-safe')
  })

  test('push refuses a branch name with a leading dash', () => {
    const { step } = driveToBranchCheck('-dashy')
    expect(step).toMatchObject({ type: 'STEP_TEXT' })
    expect(JSON.stringify(step)).toContain('Push refused')
  })

  test('push refuses an empty/whitespace current branch (detached HEAD)', () => {
    const { step } = driveToBranchCheck('   ')
    expect(step).toMatchObject({ type: 'STEP_TEXT' })
    expect(JSON.stringify(step)).toContain('detached')
  })

  // M1-T6 (fail closed): when `${remote}/HEAD` cannot be resolved, the
  // default-branch comparison is meaningless — an empty defaultBranch used to
  // silently satisfy the guard for every branch, disabling the default-branch
  // push protection exactly when remote state is unknown.
  test('push refuses when the remote default branch cannot be resolved', () => {
    const { gen, step: fetchStep } = driveToBranchCheck('feat/feature-1')
    expect(fetchStep).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git fetch --prune origin' },
    })
    const revParseStep = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    expect(revParseStep).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git rev-parse --abbrev-ref origin/HEAD' },
    })
    const refusal = gen.next(feedJson({ stdout: '', exitCode: 1 })).value
    expect(refusal).toMatchObject({ type: 'STEP_TEXT' })
    const report = JSON.stringify(refusal)
    expect(report).toContain('Push refused')
    expect(report).toContain('set-head')
  })

  test('push proceeds when the remote default branch resolves to a different branch', () => {
    const { gen, step: fetchStep } = driveToBranchCheck('feat/feature-1')
    expect(fetchStep).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git fetch --prune origin' },
    })
    const revParseStep = gen.next(feedJson({ stdout: '', exitCode: 0 })).value
    expect(revParseStep).toMatchObject({
      toolName: 'run_terminal_command',
      input: { command: 'git rev-parse --abbrev-ref origin/HEAD' },
    })
    const countsStep = gen.next(
      feedJson({ stdout: 'origin/main', exitCode: 0 }),
    ).value
    expect(countsStep).toMatchObject({
      toolName: 'run_terminal_command',
      input: {
        command:
          'git rev-list --left-right --count origin/feat/feature-1...HEAD',
      },
    })
  })
})
