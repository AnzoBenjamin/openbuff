import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'

import { OpenbuffClient } from '../client'
import { projectAdvisoryReview } from '../services/advisory-review'
import { silentLogger, startFakeLlmServer } from './fixtures/fake-llm-server'

import type { AgentReceipt } from '@codebuff/common/types/agent-handoff'
import type { OrchestrationEventV1 } from '@codebuff/common/types/orchestration-ledger'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { RunState } from '../run-state'

const reviewer: AgentDefinition = {
  id: 'code-reviewer',
  displayName: 'Owned review override',
  toolNames: ['write_file', 'run_terminal_command'],
  instructionsPrompt: 'OWNED_OVERRIDE: use the selected review rubric.',
}

const scope = { kind: 'commits', base: 'release', head: 'HEAD' } as const

for (const scenario of [
  'reviewed', 'explicit-head', 'missing-child', 'executable-override', 'no-verdict', 'failed-child',
  'wrong-kind', 'wrong-baseline', 'wrong-files', 'cancelled', 'missing-base',
  'ambiguous-base', 'sensitive', 'uncommitted', 'conversation', 'bounded-patch',
] as const) {
  test(`explicit advisory review: ${scenario}`, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-advisory-review-')))
    const cwd = join(dir, 'repo')
    mkdirSync(cwd)
    const configPath = join(dir, 'openbuff.json')
    const environment = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, OPENBUFF_PROCESS_SUPERVISION: '0', DO_NOT_TRACK: '1' }
    const git = (...args: string[]) => execFileSync('git', args, { cwd, env: environment, encoding: 'utf8' }).trim()
    const file = join(cwd, 'source.txt')
    const selectedHead = scenario === 'explicit-head' ? 'HEAD~1' : 'HEAD'
    const abort = new AbortController()
    let attempted = false
    let fingerprint: string | undefined
    const server = startFakeLlmServer({ openAiReply: (request) => {
      if (scenario === 'cancelled') abort.abort()
      fingerprint = request.text.match(/advisory-v1:[a-f0-9]{64}/)?.[0]
      if (scenario === 'no-verdict' || scenario === 'cancelled') {
        return { text: JSON.stringify({ kind: 'advisory_review_verdict', schemaVersion: 1,
          snapshotFingerprint: fingerprint, verdict: 'LOOKS_GOOD', reviewedFiles: ['source.txt'], findings: [], evidenceGaps: [],
        }) }
      }
      if (scenario === 'reviewed' && !attempted) {
        attempted = true
        return { tool: 'write_file', input: { file: 'source.txt', content: 'MUTATED\n' } }
      }
      return { tool: 'set_output', input: { data: {
        kind: scenario === 'wrong-kind' ? 'gate_review_verdict' : 'advisory_review_verdict',
        schemaVersion: 1, snapshotFingerprint: scenario === 'wrong-baseline' ? `advisory-v1:${'0'.repeat(64)}` : fingerprint,
        verdict: 'BLOCKING', reviewedFiles: [scenario === 'wrong-files' ? 'unrelated.txt' : 'source.txt'],
        findings: ['source.txt:1: fixture finding'], evidenceGaps: [],
      } } }
    } })
    if (scenario === 'failed-child') server.script.push({ kind: 'status', status: 400 })
    try {
      git('init', '-q'); git('config', 'user.name', 'Review fixture'); git('config', 'user.email', 'owned@example.invalid')
      writeFileSync(file, 'RELEASE_BASELINE\n'); git('add', 'source.txt'); git('commit', '-qm', 'baseline')
      git('tag', 'release')
      const baseline = git('rev-parse', 'release')
      writeFileSync(file, 'INTERMEDIATE_COMMIT\n'); git('commit', '-qam', 'middle')
      writeFileSync(file, scenario === 'bounded-patch' ? 'long text\n'.repeat(6000) : 'COMMITTED_TARGET\n')
      if (scenario === 'sensitive') {
        writeFileSync(join(cwd, '.env'), 'FIXTURE_MUST_NOT_LEAVE_HOST\n')
        git('add', '-f', '.env')
      }
      git('commit', '-qam', 'tip')
      const head = git('rev-parse', selectedHead)
      if (scenario === 'ambiguous-base') {
        git('branch', 'release', 'HEAD~1')
        git('config', 'core.warnAmbiguousRefs', 'false')
      }
      writeFileSync(file, 'UNRELATED_DIRT\n')
      if (scenario === 'reviewed') writeFileSync(join(cwd, '.gitattributes'), '*.txt -diff\n')
      const index = readFileSync(join(cwd, '.git', 'index'))
      writeFileSync(configPath, JSON.stringify({ defaultModel: 'fixture/local', providers: { fixture: {
        type: 'openai-compatible', models: ['local'], baseURL: `${server.baseURL}/v1`,
      } }, indexing: { enabled: false } }))
      const oldState = { sessionState: { mainAgentState: {
        base2ActiveWork: { pending: ['unrelated.txt'], reviewStatus: 'blocked' },
      } }, output: { type: 'lastMessage', value: [] } } as unknown as RunState
      const original = JSON.stringify(oldState)
      const client = new OpenbuffClient({ cwd, logger: silentLogger, hostConfiguration: {
        environment, invocationCwd: cwd, projectRoot: cwd, platform: process.platform,
        home: { kind: 'none' }, globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: configPath, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      }, handleEvent: () => {}, runTimeoutMs: 10_000 })
      const result = await client.run({
        agent: 'base2', prompt: 'Review but do not change the repo.', previousRun: oldState,
        agentDefinitions: scenario === 'missing-child' ? [] : [
          { ...reviewer, displayName: 'Losing same-ID definition', instructionsPrompt: 'LOSING_RUBRIC' },
          scenario === 'executable-override' ? { ...reviewer, handleSteps: function* () {} } : reviewer,
        ],
        advisoryReview: scenario === 'missing-base' ? { ...scope, base: 'not-a-real-ref' }
          : scenario === 'uncommitted' || scenario === 'conversation' ? { kind: scenario } : { ...scope, head: selectedHead },
        signal: abort.signal,
      })
      expect(JSON.stringify(oldState)).toBe(original)
      expect(result.sessionState).toBeUndefined()
      expect(result.taskAcceptance?.status).toBe('unknown')
      expect(readFileSync(file, 'utf8')).toBe('UNRELATED_DIRT\n')
      expect(readFileSync(join(cwd, '.git', 'index'))).toEqual(index)
      if (scenario === 'reviewed' || scenario === 'explicit-head') {
        expect(result.runOutcome?.termination).toBe('completed')
        if (result.output.type !== 'structuredOutput' || !result.advisoryReview) {
          throw new Error(`Expected structured advisory output: ${result.output.type}`)
        }
        expect(result.output.value).toEqual(result.advisoryReview)
        expect(result.advisoryReview).toMatchObject({ status: 'reviewed', verdict: 'BLOCKING',
          reviewer: { id: 'code-reviewer', source: 'custom', displayName: 'Owned review override' },
          comparison: { kind: 'commits', base: 'release', head: selectedHead, baseCommit: baseline, headCommit: head, files: ['source.txt'], fingerprint },
          receipt: { agentId: expect.any(String), receiptId: expect.any(String) },
        })
        expect(attempted).toBe(scenario === 'reviewed')
        expect(server.requests[0]?.text).toContain('OWNED_OVERRIDE')
        expect(server.requests[0]?.text).not.toContain('LOSING_RUBRIC')
        expect(server.requests[0]?.text).toContain('-RELEASE_BASELINE')
        expect(server.requests[0]?.text).toContain(scenario === 'reviewed' ? '+COMMITTED_TARGET' : '+INTERMEDIATE_COMMIT')
        expect(server.requests[0]?.text).not.toContain(scenario === 'reviewed' ? 'INTERMEDIATE_COMMIT' : 'COMMITTED_TARGET')
        expect(server.requests[0]?.text).not.toContain('UNRELATED_DIRT')
        expect(JSON.stringify(server.requests[0]?.body.tools)).not.toContain('write_file')
        expect(JSON.stringify(server.requests[0]?.body.tools)).not.toContain('run_terminal_command')
      } else {
        expect(result.advisoryReview?.status, JSON.stringify(result.advisoryReview)).toBe('evidence_gap')
        if (scenario === 'cancelled') expect(result.runOutcome?.termination, JSON.stringify(result)).toBe('cancelled')
        if (['missing-child', 'executable-override', 'missing-base', 'ambiguous-base', 'sensitive', 'uncommitted', 'conversation', 'bounded-patch'].includes(scenario)) {
          expect(server.requests).toHaveLength(0)
          expect(result.advisoryReview?.comparison).toBeUndefined()
        } else {
          expect(server.requests.length).toBeGreaterThan(0)
          expect(result.advisoryReview?.comparison?.baseCommit).toBe(baseline)
        }
        if (scenario === 'missing-child') expect(result.runOutcome?.termination).toBe('completed')
        if (scenario === 'failed-child') expect(server.requests).toHaveLength(1)
        if (scenario === 'executable-override') expect(result.advisoryReview?.reviewer?.displayName).toBe('Owned review override')
        if (scenario === 'uncommitted') expect(result.advisoryReview).toMatchObject({ scope: { kind: 'uncommitted' }, reason: expect.stringContaining('No commit diff was substituted') })
      }
    } finally {
      server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('projection requires a structured verdict from the actual joined actor on the captured basis', () => {
  const fingerprint = `advisory-v1:${'1'.repeat(64)}`
  const context = {
    scope,
    reviewer: { id: 'code-reviewer', source: 'bundled', displayName: 'Code Reviewer' } as const,
    comparison: { kind: 'commits' as const, base: scope.base, head: scope.head,
      baseCommit: '1'.repeat(40), headCommit: '2'.repeat(40), files: ['source.txt'], fingerprint },
  }
  const verdict = {
    kind: 'advisory_review_verdict', schemaVersion: 1, snapshotFingerprint: fingerprint,
    reviewedFiles: ['source.txt'], verdict: 'LOOKS_GOOD', findings: [], evidenceGaps: [],
  }
  const child: AgentReceipt = {
    schemaVersion: 1, receiptId: 'receipt-one', taskId: 'spawn-child-one', role: 'reviewer', agentId: 'child-one',
    status: 'completed', outcome: 'ok', runOutcome: { termination: 'completed' },
    changedFiles: [], requirementsAddressed: [], acceptanceCriteriaAddressed: [], findingsAddressed: [],
    evidence: [], assumptions: [], unresolved: [], requestedValidation: [], artifacts: [], errors: [],
    output: { type: 'structuredOutput', value: verdict },
  }
  const eventBase = { schemaVersion: 1, timestamp: 0, runId: 'root-one', agentType: 'code-reviewer' } as const
  const events = [
    { ...eventBase, eventId: 'start', sequence: 1, type: 'spawn_started', spawnId: child.agentId, parentRunId: 'root-one' },
    { ...eventBase, eventId: 'reconcile', sequence: 2, type: 'receipt_reconciled', receiptId: child.receiptId, taskId: child.taskId, status: 'completed' },
    { ...eventBase, eventId: 'finish', sequence: 3, type: 'spawn_finished', spawnId: child.agentId, receiptId: child.receiptId, status: 'completed' },
  ] satisfies OrchestrationEventV1[]
  const stateFor = (receipt = child, report = {}, ledger: readonly OrchestrationEventV1[] = events): RunState => ({
    runOutcome: { termination: 'completed' },
    output: { type: 'structuredOutput', value: { joined: {
      agentType: context.reviewer.id, agentName: context.reviewer.displayName, agentId: receipt.agentId, spawnIndex: 0,
      agentReceipt: receipt, ...report,
    } } },
    sessionState: { mainAgentState: { agentId: 'main-agent', runId: 'root-one', agentType: 'scoped-advisory-review',
      orchestrationLedger: { events: ledger } } } as unknown as NonNullable<RunState['sessionState']>,
  })
  expect(projectAdvisoryReview(stateFor(), context)).toMatchObject({ status: 'reviewed', receipt: { agentId: child.agentId, receiptId: child.receiptId } })
  for (const state of [
    stateFor(child, {}, []), // a plausible envelope without the runtime join
    stateFor(child, {}, events.slice(0, 2)), // started but did not join
    stateFor(child, { agentId: 'other-child' }),
    stateFor({ ...child, agentId: 'other-child' }), // even if both envelope IDs match each other
    stateFor({ ...child, receiptId: 'other-receipt' }),
    stateFor({ ...child, taskId: 'other-task' }),
    stateFor(child, { agentName: 'Different selected definition' }),
    stateFor(child, { agentType: 'security-reviewer' }),
    stateFor(child, { spawnIndex: 1 }),
    stateFor({ ...child, role: 'editor' }),
    stateFor({ ...child, status: 'failed' }),
    stateFor({ ...child, output: verdict }), // not set_output
  ]) {
    expect(projectAdvisoryReview(state, context).status).toBe('evidence_gap')
  }
  expect(projectAdvisoryReview(stateFor(), { ...context, scope: { ...scope, base: 'HEAD~1' } }).status).toBe('evidence_gap')
  expect(projectAdvisoryReview(stateFor(), { ...context, scope: { kind: 'uncommitted' } }).status).toBe('evidence_gap')
})
