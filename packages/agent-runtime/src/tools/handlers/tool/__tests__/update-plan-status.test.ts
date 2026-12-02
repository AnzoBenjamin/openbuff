import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { captureGateWorkspace } from '@codebuff/common/util/gate-workspace'
import { getInitialAgentState } from '@codebuff/common/types/session-state'

import {
  applyTaskUpdate,
  handleUpdatePlanStatus as handleRuntimeUpdatePlanStatus,
  validatePlanStatusPath,
} from '../update-plan-status'

import type { CodebuffToolCall } from '@codebuff/common/tools/list'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { AgentState } from '@codebuff/common/types/session-state'

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

function makeCall(
  input: CodebuffToolCall<'update_plan_status'>['input'],
): CodebuffToolCall<'update_plan_status'> {
  return {
    toolName: 'update_plan_status',
    toolCallId: 'test-call',
    input,
  } as unknown as CodebuffToolCall<'update_plan_status'>
}

test('Execute Plan checkpoints only the current locked claim and unchanged reviewed bytes', async () => {
  if (process.platform !== 'linux') return
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-plan-proof-')))
  try {
    const slug = 'bound-plan'
    const relative = `.agents/sessions/${slug}/PLAN.md`
    const plan = path.join(root, relative)
    fs.mkdirSync(path.dirname(plan), { recursive: true })
    fs.mkdirSync(path.join(root, '.git'))
    const head = 'a'.repeat(40)
    fs.writeFileSync(path.join(root, '.git/HEAD'), `${head}\n`)
    fs.writeFileSync(plan, '# Plan\n\n- [ ] P1.1 Implement the feature\n  - Acceptance: File is reviewed\n  - Validate: Run test suite\n')
    const file = path.join(root, 'source.ts')
    fs.writeFileSync(file, 'export const enabled = 1\n')
    const workspace = captureGateWorkspace(root)!
    expect(workspace.observeComparisonBasis?.()).toBe(head)
    const state = getInitialAgentState()
    state.runId = 'current-run'
    const invoke = async (input: Omit<CodebuffToolCall<'update_plan_status'>['input'], 'path'>) => (
      await handleRuntimeUpdatePlanStatus({
        previousToolCallFinished: Promise.resolve(), toolCall: makeCall({ ...input, path: relative }),
        fileContext: { projectRoot: root, fileTreeSource: 'live' },
        fileSystem: { hostProcessView: true },
        agentTemplate: { programmaticConfig: { executePlan: true } },
        agentState: state, ancestorRunIds: [], runId: state.runId, userInputId: 'turn-1',
        getCompactionRecoveryPlan: () => ({ session: slug }), resolveGateWorkspace: () => workspace,
        logger: silentLogger,
      })
    ).output[0]!.value
    expect(await invoke({ expectedRevision: 0, updates: [{ taskId: 'P1.1', status: 'in_progress' }] })).toMatchObject({ revision: 1 })
    const claimed = fs.readFileSync(plan, 'utf8')
    expect(claimed).toContain('- [~] P1.1')
    const receiptId = 'plan-gate:P1.1:current-run'
    const completion = {
      expectedRevision: 1, updates: [{ taskId: 'P1.1', status: 'done' as const }],
      checkpoint: { taskId: 'P1.1', phase: 'validation' as const, passed: true, receiptIds: [receiptId] },
    }
    expect(await invoke(completion)).toMatchObject({ errorCode: 'plan_checkpoint_unverified' })
    const observed = workspace.observe('source.ts')
    if (observed.kind !== 'file') throw new Error('Fixture source unavailable')
    const fingerprint = `v3:${'b'.repeat(64)}`
    state.base2GateVerification = { version: 1, runId: state.runId, validation: 'passed', review: 'passed', workRemaining: false, snapshotFingerprint: fingerprint }
    state.planExecutionProof = {
      version: 1, receiptId, claim: state.planExecutionClaim!,
      workspaceIdentity: workspace.identity, comparisonBasis: head, fingerprint,
      files: [{ path: 'source.ts', marker: `sha256:${observed.digest}:${observed.byteLength}` }],
    }
    fs.writeFileSync(file, 'export const enabled = 2\n')
    expect(await invoke(completion)).toMatchObject({ errorCode: 'plan_checkpoint_unverified' })
    expect(fs.readFileSync(plan, 'utf8')).toBe(claimed)
    fs.writeFileSync(file, 'export const enabled = 1\n')
    fs.writeFileSync(path.join(root, '.git/HEAD'), `${'c'.repeat(40)}\n`)
    expect(await invoke(completion)).toMatchObject({ errorCode: 'plan_checkpoint_unverified' })
    expect(fs.readFileSync(plan, 'utf8')).toBe(claimed)
    fs.writeFileSync(path.join(root, '.git/HEAD'), `${head}\n`)
    expect(await invoke(completion)).toMatchObject({ revision: 2 })
    expect(fs.readFileSync(plan, 'utf8')).toContain('- [x] P1.1')
    expect(state.planExecutionClaim).toBeUndefined()
    expect(state.planExecutionProof).toBeUndefined()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('validatePlanStatusPath', () => {
  test('accepts STATUS.md and LESSONS.md under .agents/sessions/<slug>/', () => {
    expect(validatePlanStatusPath('.agents/sessions/foo/STATUS.md')).toBeNull()
    expect(validatePlanStatusPath('.agents/sessions/foo/LESSONS.md')).toBeNull()
    expect(
      validatePlanStatusPath('./.agents/sessions/foo-bar/STATUS.md'),
    ).toBeNull()
  })

  test('rejects absolute paths', () => {
    expect(validatePlanStatusPath('/tmp/STATUS.md')).toMatch(/absolute/)
  })

  test('rejects path traversal', () => {
    expect(validatePlanStatusPath('.agents/sessions/../STATUS.md')).toMatch(
      /traversal/,
    )
  })

  test('rejects SPEC.md and other non-updatable names', () => {
    // SPEC.md is create-only — not allowed by update_plan_status.
    expect(validatePlanStatusPath('.agents/sessions/foo/SPEC.md')).toMatch(
      /only \.agents/,
    )
    expect(validatePlanStatusPath('.agents/sessions/foo/NOTES.md')).toMatch(
      /only \.agents/,
    )
  })

  test('rejects empty string', () => {
    expect(validatePlanStatusPath('')).toMatch(/non-empty/)
  })
})

describe('applyTaskUpdate', () => {
  test('prefers an exact stable task ID over ambiguous title text', () => {
    const result = applyTaskUpdate(
      ['- [ ] P1-T1 Add executor', '- [ ] P1-T10 Add executor recovery'],
      { taskId: 'P1-T10', status: 'in_progress' },
    )
    expect(result.lines).toEqual([
      '- [ ] P1-T1 Add executor',
      '- [~] P1-T10 Add executor recovery',
    ])
  })

  test('toggles checkbox and preserves indentation/prose', () => {
    const lines = [
      'Intro paragraph the user wrote.',
      '',
      '  - [ ] P0-11 update_plan_status tool — pending review',
      '  - [ ] P0-12 follow-up',
    ]
    const result = applyTaskUpdate(lines, {
      task: 'P0-11 update_plan_status',
      completed: true,
    })
    expect(result.matched).toBe(true)
    expect(result.lines[2]).toBe(
      '  - [x] P0-11 update_plan_status tool — pending review',
    )
    expect(result.lines[0]).toBe('Intro paragraph the user wrote.')
    expect(result.lines[3]).toBe('  - [ ] P0-12 follow-up')
  })

  test('appends a note in parentheses without duplicating a tail note', () => {
    const lines = ['- [ ] Task A']
    const first = applyTaskUpdate(lines, {
      task: 'Task A',
      note: 'shipped',
    })
    expect(first.lines[0]).toBe('- [ ] Task A (shipped)')
    const second = applyTaskUpdate(first.lines, {
      task: 'Task A',
      note: 'shipped',
    })
    // Idempotent — does not append the same tail note twice.
    expect(second.lines[0]).toBe('- [ ] Task A (shipped)')
  })

  test('appends a note when similar text appears only inside existing prose', () => {
    const result = applyTaskUpdate(['- [ ] Task A (shipped to staging)'], {
      task: 'Task A',
      note: 'shipped',
    })
    expect(result.lines[0]).toBe('- [ ] Task A (shipped to staging) (shipped)')
  })

  test('returns matched=false when nothing matches', () => {
    const lines = ['- [ ] Task A']
    const result = applyTaskUpdate(lines, { task: 'unknown' })
    expect(result.matched).toBe(false)
    expect(result.lines).toEqual(lines)
  })

  test('applies tri-state status: in_progress', () => {
    const lines = ['- [ ] Task A']
    const result = applyTaskUpdate(lines, {
      task: 'Task A',
      status: 'in_progress',
    })
    expect(result.matched).toBe(true)
    expect(result.lines[0]).toBe('- [~] Task A')
  })

  test('applies tri-state status: blocked and cancelled', () => {
    const blocked = applyTaskUpdate(['- [ ] Task A'], {
      task: 'Task A',
      status: 'blocked',
    })
    expect(blocked.lines[0]).toBe('- [!] Task A')
    const cancelled = applyTaskUpdate(['- [ ] Task A'], {
      task: 'Task A',
      status: 'cancelled',
    })
    expect(cancelled.lines[0]).toBe('- [/] Task A')
  })

  test('status overrides completed when both are provided', () => {
    const lines = ['- [x] Task A']
    const result = applyTaskUpdate(lines, {
      task: 'Task A',
      status: 'in_progress',
      completed: true,
    })
    expect(result.lines[0]).toBe('- [~] Task A')
  })

  test('reverts a completed task back to pending via tri-state', () => {
    const lines = ['- [x] Task A']
    const result = applyTaskUpdate(lines, {
      task: 'Task A',
      status: 'pending',
    })
    expect(result.lines[0]).toBe('- [ ] Task A')
  })
})

describe('handleUpdatePlanStatus', () => {
  let tempDir: string

  const handleUpdatePlanStatus = (
    params: Omit<
      Parameters<typeof handleRuntimeUpdatePlanStatus>[0],
      'fileContext' | 'agentTemplate'
    >,
  ) =>
    handleRuntimeUpdatePlanStatus({
      ...params,
      fileContext: { projectRoot: tempDir },
      agentTemplate: { programmaticConfig: { planOnly: true } },
    })

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-plan-status-'))
    fs.mkdirSync(path.join(tempDir, '.agents', 'sessions', 'demo'), {
      recursive: true,
    })
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const planArtifact = '.agents/sessions/demo/PLAN.md'
  const statusArtifact = '.agents/sessions/demo/STATUS.md'
  const stateArtifact = '.agents/sessions/demo/STATE.json'
  const eventsArtifact = '.agents/sessions/demo/EVENTS.jsonl'
  const pendingPlan = '# Plan\n- [ ] P1-T1 First\n- [ ] P1-T2 Second\n'

  function executePlan(
    root: string,
    input: CodebuffToolCall<'update_plan_status'>['input'],
    opts: Partial<Parameters<typeof handleRuntimeUpdatePlanStatus>[0]> = {},
  ) {
    return handleRuntimeUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall(input),
      logger: silentLogger,
      fileContext: { projectRoot: root },
      agentTemplate: { programmaticConfig: { planOnly: false } },
      ancestorRunIds: [],
      agentState: { agentId: 'root-agent' } as AgentState,
      runId: 'root-run',
      userInputId: 'accepted-input',
      getCompactionRecoveryPlan: ({ actor, userInputId }) => {
        expect(actor).toEqual({
          runId: 'root-run',
          rootRunId: 'root-run',
          agentId: 'root-agent',
        })
        expect(userInputId).toBe('accepted-input')
        return { session: 'demo' }
      },
      ...opts,
    })
  }

  test('binds independent Execute Plan writes to the two captured roots', async () => {
    const other = fs.mkdtempSync(
      path.join(os.tmpdir(), 'update-plan-status-second-'),
    )
    try {
      fs.mkdirSync(path.join(other, path.dirname(planArtifact)), {
        recursive: true,
      })
      for (const root of [tempDir, other]) {
        expect(root).not.toBe(process.cwd())
        fs.writeFileSync(path.join(root, planArtifact), pendingPlan)
      }
      const [a, b] = await Promise.all(
        [tempDir, other].map((root, i) =>
          executePlan(root, {
            path: planArtifact,
            expectedRevision: 0,
            sessionStatus: 'executing',
            updates: [{ taskId: `P1-T${i + 1}`, status: 'in_progress' }],
          }),
        ),
      )
      expect(a.output[0].value).toMatchObject({
        revision: 1,
        message: expect.stringContaining('P1-T1'),
      })
      expect(b.output[0].value).toMatchObject({
        revision: 1,
        message: expect.stringContaining('P1-T2'),
      })
      for (const [i, root] of [tempDir, other].entries()) {
        const claimed = `P1-T${i + 1}`
        expect(
          fs.readFileSync(path.join(root, planArtifact), 'utf8'),
        ).toContain(`- [~] ${claimed}`)
        expect(
          JSON.parse(fs.readFileSync(path.join(root, stateArtifact), 'utf8')),
        ).toMatchObject({
          slug: 'demo',
          currentTask: claimed,
          status: 'executing',
          revision: 1,
          checkpoint: null,
        })
        expect(
          fs.readFileSync(path.join(root, eventsArtifact), 'utf8'),
        ).toContain(claimed)
      }
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
  })

  test('requires the exact host-named session and an explicit revision in Execute Plan', async () => {
    fs.writeFileSync(path.join(tempDir, planArtifact), pendingPlan)
    const input = {
      path: planArtifact,
      updates: [{ taskId: 'P1-T1', status: 'in_progress' as const }],
    }
    for (const [call, opts, errorCode] of [
      [
        { ...input, expectedRevision: 0 },
        { getCompactionRecoveryPlan: undefined },
        'plan_session_scope_required',
      ],
      [
        { ...input, expectedRevision: 0 },
        { getCompactionRecoveryPlan: () => ({ session: 'other' }) },
        'plan_session_scope_mismatch',
      ],
      [
        { ...input, expectedRevision: 0 },
        { ancestorRunIds: ['parent'] },
        'plan_session_scope_required',
      ],
      [input, {}, 'plan_revision_required'],
    ] as const) {
      const result = await executePlan(tempDir, call, opts)
      expect(result.output[0].value).toMatchObject({ errorCode })
    }
    expect(fs.readFileSync(path.join(tempDir, planArtifact), 'utf8')).toBe(
      pendingPlan,
    )
    expect(fs.existsSync(path.join(tempDir, stateArtifact))).toBe(false)
  })

  test('a companion append consumes the revision so competing writers cannot replay it', async () => {
    fs.writeFileSync(path.join(tempDir, statusArtifact), '# Status\n')
    const updates = await Promise.all(
      ['First writer', 'Second writer'].map((body) =>
        executePlan(tempDir, {
          path: statusArtifact,
          expectedRevision: 0,
          append: { heading: 'Progress', body },
        }),
      ),
    )
    const results = updates.map((it) => it.output[0].value)
    expect(
      results.filter((value) => value && 'revision' in value),
    ).toHaveLength(1)
    expect(results.filter((value) => value && 'errorCode' in value)).toEqual([
      expect.objectContaining({
        errorCode: expect.stringMatching(
          /^plan_(revision_conflict|session_busy)$/,
        ),
      }),
    ])
    const post = fs.readFileSync(path.join(tempDir, statusArtifact), 'utf8')
    expect(post.match(/writer/g)).toHaveLength(1)
    expect(
      JSON.parse(fs.readFileSync(path.join(tempDir, stateArtifact), 'utf8'))
        .revision,
    ).toBe(1)
    const stale = await executePlan(tempDir, {
      path: statusArtifact,
      expectedRevision: 0,
      append: { heading: 'Stale', body: 'Do not apply' },
    })
    expect(stale.output[0].value).toMatchObject({
      errorCode: 'plan_revision_conflict',
    })
    expect(fs.readFileSync(path.join(tempDir, statusArtifact), 'utf8')).toBe(
      post,
    )
  })

  test('refuses a root replaced while the mutation is queued', async () => {
    const oldRoot = `${tempDir}-original`
    const call = {
      path: planArtifact,
      expectedRevision: 0,
      updates: [{ taskId: 'P1-T1', status: 'in_progress' as const }],
    }
    fs.writeFileSync(path.join(tempDir, planArtifact), pendingPlan)
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const pending = executePlan(tempDir, call, {
      previousToolCallFinished: wait,
    })
    fs.renameSync(tempDir, oldRoot)
    try {
      fs.mkdirSync(path.join(tempDir, path.dirname(planArtifact)), {
        recursive: true,
      })
      fs.writeFileSync(path.join(tempDir, planArtifact), pendingPlan)
      release()
      expect((await pending).output[0].value).toMatchObject({
        errorCode: 'plan_unsafe_path',
      })
      for (const root of [tempDir, oldRoot]) {
        expect(fs.readFileSync(path.join(root, planArtifact), 'utf8')).toBe(
          pendingPlan,
        )
        expect(fs.existsSync(path.join(root, stateArtifact))).toBe(false)
      }
    } finally {
      release()
      await pending
      fs.rmSync(oldRoot, { recursive: true, force: true })
    }
  })

  test('does not treat a corrupt STATE or an interrupted lock as revision zero', async () => {
    fs.writeFileSync(path.join(tempDir, statusArtifact), '# Status\n')
    const call = {
      path: statusArtifact,
      expectedRevision: 0,
      append: { heading: 'Progress', body: 'Not yet' },
    }
    fs.writeFileSync(path.join(tempDir, stateArtifact), '{')
    expect((await executePlan(tempDir, call)).output[0].value).toMatchObject({
      errorCode: 'plan_state_invalid',
    })
    fs.unlinkSync(path.join(tempDir, stateArtifact))
    const lock = path.join(
      tempDir,
      path.dirname(statusArtifact),
      '.plan-mutation.lock',
    )
    fs.writeFileSync(lock, '')
    expect((await executePlan(tempDir, call)).output[0].value).toMatchObject({
      errorCode: 'plan_session_busy',
    })
    expect(fs.readFileSync(path.join(tempDir, statusArtifact), 'utf8')).toBe(
      '# Status\n',
    )
    expect(fs.existsSync(lock)).toBe(true)
    expect(fs.existsSync(path.join(tempDir, eventsArtifact))).toBe(false)
  })

  test('refuses Execute Plan completion and checkpoint inputs even with gate-looking evidence', async () => {
    const target = path.join(tempDir, planArtifact)
    fs.writeFileSync(target, PLAN_WITH_CLAIMED_TASK)
    const checkpoint = {
      taskId: 'P1-T1',
      phase: 'validation' as const,
      passed: true,
      receiptIds: [GATE_RECEIPT_ID],
    }
    for (const input of [
      { updates: [{ taskId: 'P1-T1', status: 'done' as const }], checkpoint },
      { updates: [{ taskId: 'P1-T1', completed: true }] },
      { checkpoint },
      { sessionStatus: 'completed' as const },
      { requestCommittedSurfaceReview: true },
      { append: { heading: 'Fake completion', body: '- [x] P1-T2 Bypass' } },
    ]) {
      const result = await executePlan(
        tempDir,
        { path: planArtifact, expectedRevision: 0, ...input },
        {
          agentState: {
            agentId: 'root-agent',
            base2ActiveWork: {
              planTaskGateReceipts: [
                { receiptId: GATE_RECEIPT_ID, taskId: 'P1-T1' },
              ],
            },
          } as unknown as AgentState,
        },
      )
      expect(result.output[0].value).toMatchObject({
        errorCode: expect.stringMatching(
          /^plan_(completion_disabled|bookkeeping_only)$/,
        ),
      })
      expect(fs.readFileSync(target, 'utf8')).toBe(PLAN_WITH_CLAIMED_TASK)
      expect(fs.existsSync(path.join(tempDir, stateArtifact))).toBe(false)
      expect(fs.existsSync(path.join(tempDir, eventsArtifact))).toBe(false)
    }
  })

  test.each(['STATE.json', 'EVENTS.jsonl'])(
    'rejects a sibling-session alias via %s before editing Markdown',
    async (basename) => {
      const other = path.join(tempDir, '.agents/sessions/other')
      fs.mkdirSync(other)
      const otherFile = path.join(other, basename)
      fs.writeFileSync(otherFile, '{}\n')
      fs.symlinkSync(
        otherFile,
        path.join(tempDir, '.agents/sessions/demo', basename),
      )
      fs.writeFileSync(path.join(tempDir, planArtifact), pendingPlan)
      const result = await executePlan(tempDir, {
        path: planArtifact,
        expectedRevision: 0,
        updates: [{ taskId: 'P1-T1', status: 'in_progress' }],
      })
      expect(result.output[0].value).toMatchObject({
        errorCode: 'plan_unsafe_path',
      })
      expect(fs.readFileSync(otherFile, 'utf8')).toBe('{}\n')
      expect(fs.readFileSync(path.join(tempDir, planArtifact), 'utf8')).toBe(
        pendingPlan,
      )
    },
  )

  test('rejects disallowed paths without touching disk', async () => {
    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '/etc/passwd',
        append: { heading: 'oops', body: 'oops' },
      }),
      logger: silentLogger,
    })
    const value = result.output[0].value as { errorMessage?: string }
    expect(value.errorMessage).toMatch(/absolute paths/)
  })

  test('rejects when artifact does not yet exist', async () => {
    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/STATUS.md',
        append: { heading: 'h', body: 'b' },
      }),
      logger: silentLogger,
    })
    const value = result.output[0].value as { errorMessage?: string }
    expect(value.errorMessage).toMatch(/does not exist/)
  })

  test('rejects symlinked artifacts that resolve outside the project root', async () => {
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'update-plan-status-outside-'),
    )
    try {
      const outsideFile = path.join(outsideDir, 'STATUS.md')
      fs.writeFileSync(outsideFile, '- [ ] Task A\n')
      fs.symlinkSync(
        outsideFile,
        path.join(tempDir, '.agents/sessions/demo/STATUS.md'),
      )

      const result = await handleUpdatePlanStatus({
        previousToolCallFinished: Promise.resolve(),
        toolCall: makeCall({
          path: '.agents/sessions/demo/STATUS.md',
          updates: [{ task: 'Task A', completed: true }],
        }),
        logger: silentLogger,
      })

      expect(result.output[0].value).toMatchObject({
        errorCode: 'plan_unsafe_path',
      })
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('- [ ] Task A\n')
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  test('rejects artifacts aliased outside the exact session even inside the project', async () => {
    const target = path.join(tempDir, 'linked-STATUS.md')
    const symlinkPath = path.join(tempDir, '.agents/sessions/demo/STATUS.md')
    fs.writeFileSync(target, '- [ ] Task A\n')
    fs.symlinkSync(target, symlinkPath)

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/STATUS.md',
        updates: [{ task: 'Task A', completed: true }],
      }),
      logger: silentLogger,
    })

    expect(result.output[0].value).toMatchObject({
      errorCode: 'plan_unsafe_path',
    })
    expect(fs.lstatSync(symlinkPath).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(target, 'utf8')).toBe('- [ ] Task A\n')
  })

  test('updates a matching checklist line in place', async () => {
    const target = path.join(tempDir, '.agents/sessions/demo/STATUS.md')
    fs.writeFileSync(
      target,
      [
        '# Status',
        '',
        '_Author prose that must be preserved._',
        '',
        '- [ ] P0-11 update_plan_status tool',
        '- [ ] P0-12 follow-up work',
        '',
      ].join('\n'),
    )

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/STATUS.md',
        updates: [
          {
            task: 'P0-11 update_plan_status',
            completed: true,
            note: 'shipped',
          },
        ],
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Updated 1 task line/)

    const next = fs.readFileSync(target, 'utf8')
    expect(next).toContain('_Author prose that must be preserved._')
    expect(next).toContain('- [x] P0-11 update_plan_status tool (shipped)')
    expect(next).toContain('- [ ] P0-12 follow-up work')
  })

  test('appends a delimited entry when requested', async () => {
    const target = path.join(tempDir, '.agents/sessions/demo/LESSONS.md')
    fs.writeFileSync(target, '# Lessons\n\nExisting note.\n')

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/LESSONS.md',
        append: { heading: 'Resume notes', body: 'Next: CLI block.' },
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Appended entry "Resume notes"/)

    const next = fs.readFileSync(target, 'utf8')
    expect(next).toContain('Existing note.')
    expect(next).toContain('<!-- update_plan_status:appended -->')
    expect(next).toMatch(/## Resume notes — \d{4}-\d{2}-\d{2}T/)
    expect(next).toContain('Next: CLI block.')
  })

  test('reports no changes when nothing matches and no append given', async () => {
    const target = path.join(tempDir, '.agents/sessions/demo/STATUS.md')
    fs.writeFileSync(target, '- [ ] Task A\n')

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/STATUS.md',
        updates: [{ task: 'nonexistent', completed: true }],
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/No changes applied/)
    expect(fs.readFileSync(target, 'utf8')).toBe('- [ ] Task A\n')
  })

  test('sessionStatus creates STATE.json with the new status', async () => {
    const target = path.join(tempDir, '.agents/sessions/demo/STATUS.md')
    fs.writeFileSync(target, '# Status\n\n- [ ] Task A\n')

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/STATUS.md',
        sessionStatus: 'paused',
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Session status -> paused/)

    const statePath = path.join(
      tempDir,
      '.agents',
      'sessions',
      'demo',
      'STATE.json',
    )
    expect(fs.existsSync(statePath)).toBe(true)
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    expect(state.slug).toBe('demo')
    expect(state.status).toBe('paused')
    expect(state.schemaVersion).toBe(2)
    expect(state.revision).toBe(1)
  })

  test('currentTask updates the PLAN.md annotation', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(planPath, '# Plan\n\n- [ ] P0-7 work\n- [ ] P0-8 other\n')

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        currentTask: 'P0-8 other',
        updates: [{ taskId: 'P0-8', status: 'in_progress' }],
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Current task -> "P0-8 other"/)

    const next = fs.readFileSync(planPath, 'utf8')
    expect(next).toContain('<!-- current-task: P0-8 other -->')
    // P0-7 must be preserved.
    expect(next).toContain('- [ ] P0-7 work')
  })

  test('currentTask with empty string clears the pointer', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(
      planPath,
      '# Plan\n<!-- current-task: P0-7 -->\n- [ ] P0-7 work\n',
    )

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        currentTask: '',
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Current task pointer cleared/)

    const next = fs.readFileSync(planPath, 'utf8')
    expect(next).toContain('<!-- current-task: none -->')
    expect(next).not.toContain('<!-- current-task: P0-7 -->')
  })

  test('tri-state in_progress status auto-sets currentTask in PLAN.md', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(planPath, '# Plan\n- [ ] P0-7 work\n- [ ] P0-8 other\n')

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        updates: [{ task: 'P0-7 work', status: 'in_progress' }],
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Current task -> "P0-7 work"/)

    const next = fs.readFileSync(planPath, 'utf8')
    expect(next).toContain('- [~] P0-7 work')
    expect(next).toContain('<!-- current-task: P0-7 work -->')
  })

  test('sessionStatus and currentTask together write both to STATE.json', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(planPath, '# Plan\n- [ ] P0-7 work\n')

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        sessionStatus: 'active',
        currentTask: 'P0-7 work',
        updates: [{ taskId: 'P0-7', status: 'in_progress' }],
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Session status -> active/)
    expect(value.message).toMatch(/Current task -> "P0-7 work"/)

    const statePath = path.join(
      tempDir,
      '.agents',
      'sessions',
      'demo',
      'STATE.json',
    )
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    expect(state.status).toBe('active')
    expect(state.currentTask).toBe('P0-7 work')
  })

  test('rejects unknown sessionStatus values', async () => {
    const target = path.join(tempDir, '.agents/sessions/demo/STATUS.md')
    fs.writeFileSync(target, '# Status\n')

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/STATUS.md',
        // Bypass the zod schema by casting — the handler must still defend.
        sessionStatus: 'bogus' as 'active',
      }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { errorMessage?: string }
    expect(value.errorMessage).toMatch(/unknown sessionStatus/)
  })

  // The gate-issued receipts are read out of agentState.base2ActiveWork, which
  // base2 publishes only while its validation/reviewer gate is active. Same PLAN
  // content and same checkpoint shape in both cases: only the cited receipt ID
  // differs, so these pin that the handler forwards the real evidence rather
  // than trusting the model-supplied ID.
  const PLAN_WITH_CLAIMED_TASK = [
    '# Plan',
    '',
    '- [~] P1-T1 Implement the thing',
    '  - Acceptance: observable result',
    '  - Validate: bun test',
    '',
  ].join('\n')
  const GATE_RECEIPT_ID = `plan-gate:P1-T1:v3:${'a'.repeat(13)}`

  function agentStateWithGateReceipts(
    planTaskGateReceipts: unknown,
  ): AgentState {
    // Only the fields this handler reads; the runtime supplies the full state.
    return {
      base2ActiveWork: { planTaskGateReceipts },
    } as unknown as AgentState
  }

  test('completes a plan task when the checkpoint cites a gate-issued receipt', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(planPath, PLAN_WITH_CLAIMED_TASK)

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        updates: [{ taskId: 'P1-T1', status: 'done' }],
        checkpoint: {
          taskId: 'P1-T1',
          phase: 'validation',
          passed: true,
          receiptIds: [GATE_RECEIPT_ID],
        },
      }),
      agentState: agentStateWithGateReceipts([
        {
          receiptId: GATE_RECEIPT_ID,
          taskId: 'P1-T1',
          snapshotFingerprint: `v3:${'a'.repeat(64)}`,
          files: ['src/a.ts'],
          validationSummary: 'validation hooks ran',
          reviewerVerdict: 'LOOKS_GOOD',
          recordedAt: '2025-01-01T00:00:00.000Z',
        },
      ]),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Updated 1 task line/)
    expect(fs.readFileSync(planPath, 'utf8')).toContain(
      '- [x] P1-T1 Implement the thing',
    )
  })

  test('rejects an invented receipt ID against the published gate-issued receipts', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(planPath, PLAN_WITH_CLAIMED_TASK)

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        updates: [{ taskId: 'P1-T1', status: 'done' }],
        checkpoint: {
          taskId: 'P1-T1',
          phase: 'validation',
          passed: true,
          receiptIds: ['validation-1'],
        },
      }),
      agentState: agentStateWithGateReceipts([
        {
          receiptId: GATE_RECEIPT_ID,
          taskId: 'P1-T1',
          snapshotFingerprint: `v3:${'a'.repeat(64)}`,
          files: ['src/a.ts'],
          validationSummary: 'validation hooks ran',
          reviewerVerdict: 'LOOKS_GOOD',
          recordedAt: '2025-01-01T00:00:00.000Z',
        },
      ]),
      logger: silentLogger,
    })

    const value = result.output[0].value as { errorMessage?: string }
    expect(value.errorMessage).toMatch(/must cite a gate-issued receipt ID/)
    // Atomic: the artifact is untouched when the transition is refused.
    expect(fs.readFileSync(planPath, 'utf8')).toBe(PLAN_WITH_CLAIMED_TASK)
  })

  test('keeps the legacy receipt rule when no gate-issued receipts are published', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(planPath, PLAN_WITH_CLAIMED_TASK)

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        updates: [{ taskId: 'P1-T1', status: 'done' }],
        checkpoint: {
          taskId: 'P1-T1',
          phase: 'validation',
          passed: true,
          receiptIds: ['validation-1'],
        },
      }),
      // planTaskGateReceipts absent (gate disabled / non-base2 caller).
      agentState: agentStateWithGateReceipts(undefined),
      logger: silentLogger,
    })

    const value = result.output[0].value as { message?: string }
    expect(value.message).toMatch(/Updated 1 task line/)
    expect(fs.readFileSync(planPath, 'utf8')).toContain(
      '- [x] P1-T1 Implement the thing',
    )
  })

  // A PRESENT ledger means verification is ACTIVE, so a malformed one must fail
  // closed instead of silently reopening the legacy "any non-empty receiptIds"
  // rule. Only a genuinely absent key may fall back.
  test('a present-but-non-array planTaskGateReceipts fails closed', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(planPath, PLAN_WITH_CLAIMED_TASK)

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        updates: [{ taskId: 'P1-T1', status: 'done' }],
        checkpoint: {
          taskId: 'P1-T1',
          phase: 'validation',
          passed: true,
          receiptIds: [GATE_RECEIPT_ID],
        },
      }),
      agentState: agentStateWithGateReceipts({ corrupted: true }),
      logger: silentLogger,
    })

    const value = result.output[0].value as { errorMessage?: string }
    expect(value.errorMessage).toMatch(/must cite a gate-issued receipt ID/)
    expect(value.errorMessage).toMatch(/No gate-issued receipt is live for/)
    // Atomic: the artifact is untouched when the transition is refused.
    expect(fs.readFileSync(planPath, 'utf8')).toBe(PLAN_WITH_CLAIMED_TASK)
  })

  test('entries with non-string receiptId/taskId are dropped and therefore reject', async () => {
    const planPath = path.join(tempDir, '.agents/sessions/demo/PLAN.md')
    fs.writeFileSync(planPath, PLAN_WITH_CLAIMED_TASK)

    const result = await handleUpdatePlanStatus({
      previousToolCallFinished: Promise.resolve(),
      toolCall: makeCall({
        path: '.agents/sessions/demo/PLAN.md',
        updates: [{ taskId: 'P1-T1', status: 'done' }],
        checkpoint: {
          taskId: 'P1-T1',
          phase: 'validation',
          passed: true,
          receiptIds: [GATE_RECEIPT_ID],
        },
      }),
      agentState: agentStateWithGateReceipts([
        { receiptId: 42, taskId: 'P1-T1' },
        { receiptId: GATE_RECEIPT_ID, taskId: null },
        { receiptId: '  ', taskId: 'P1-T1' },
        'not-a-receipt',
      ]),
      logger: silentLogger,
    })

    const value = result.output[0].value as { errorMessage?: string }
    expect(value.errorMessage).toMatch(/must cite a gate-issued receipt ID/)
    expect(fs.readFileSync(planPath, 'utf8')).toBe(PLAN_WITH_CLAIMED_TASK)
  })
})
