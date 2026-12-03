import { expect, test } from 'bun:test'

import { activityComposerSummary, activityTargetKey, captureActivityOutput, findServedActivityTarget, projectAgentActivity, projectLocalActivity, recentAgentText } from '../agent-activity'

import type {
  AgentContentBlock,
  ChatMessage,
  ContentBlock,
} from '../../types/chat'

const child = (
  id: string,
  overrides?: Partial<AgentContentBlock>,
): AgentContentBlock => ({
  type: 'agent',
  agentId: id,
  agentName: 'Researcher',
  agentType: 'researcher',
  content: '',
  status: 'running',
  ...overrides,
})

const turn = (...blocks: ContentBlock[]): ChatMessage => ({
  id: 'turn-1',
  variant: 'ai',
  content: '',
  timestamp: '',
  blocks,
})

test('keeps concurrent same-type agents and nested outputs separately addressable', () => {
  const rows = projectAgentActivity(
    turn(
      child('a', {
        blocks: [child('a-nested'), { type: 'text', content: 'first output' }],
      }),
      child('b', {
        status: 'failed',
        blocks: [{ type: 'text', content: 'second output' }],
      }),
    ),
    true,
  )
  expect(
    rows.map(({ agentId, status, parent }) => [agentId, status, parent]),
  ).toEqual([
    [undefined, 'Running', undefined],
    ['a', 'Running', 'Orchestrator'],
    ['a-nested', 'Running', 'Researcher #a'],
    ['b', 'Failed', 'Orchestrator'],
  ])
  expect(rows[1]?.label).not.toBe(rows[3]?.label)
  expect(recentAgentText(rows[3]!)).toBe('second output')
  expect(recentAgentText(rows[1]!)).toBe('first output')
})

test('does not treat optimistic IDs or stale running rows as active recipients', () => {
  const pending = child('spawn-0', { spawnToolCallId: 'spawn', spawnIndex: 0 })
  expect(projectAgentActivity(turn(pending), true)[1]).toMatchObject({
    status: 'Starting',
    steerable: false,
  })
  expect(projectAgentActivity(turn(child('real')), false)[1]).toMatchObject({
    status: 'Last seen running',
    steerable: false,
  })
})

test('projects exact detached worker state after the root settles, including workers without blocks', () => {
  const rows = projectAgentActivity(
    turn(child('real', { status: 'complete', content: 'captured text' }), child('stale')),
    false,
    [
      { agentId: 'real', agentType: 'researcher', parentAgentId: 'root', jobId: 'job-a', label: 'Researcher', active: true, steerable: true },
      { agentId: 'pending', agentType: 'researcher', parentAgentId: 'real', jobId: 'job-b', label: 'Nested worker', active: true, steerable: false },
    ],
  )
  expect(rows[0]).toMatchObject({ turnId: 'turn-1', steerable: false })
  expect(rows.find((row) => row.agentId === 'real')).toMatchObject({
    turnId: 'turn-1', status: 'Running', steerable: true, text: 'captured text',
  })
  expect(rows.find((row) => row.agentId === 'pending')).toMatchObject({
    turnId: 'turn-1', status: 'Starting', steerable: false, parent: 'Researcher #real',
  })
  expect(rows.find((row) => row.agentId === 'stale')).toMatchObject({
    status: 'Last seen running', steerable: false,
  })
})

test('preview strips controls and reasoning, does not expose sibling output, and bounds retained text', () => {
  const rows = projectAgentActivity(
    turn(
      child('a', {
        blocks: [
          { type: 'text', content: 'private thought', textType: 'reasoning' },
          {
            type: 'text',
            content: `${'x'.repeat(9000)}\n\u001b[31mrecent\u001b[0m\u0000`,
          },
          child('nested', { content: 'Nested text' }),
        ],
      }),
    ),
    true,
  )
  const preview = recentAgentText(rows[1]!)
  expect(preview.length).toBeLessThan(4200)
  expect(preview).toEndWith('recent')
  expect(preview).not.toContain('private thought')
  expect(preview).not.toContain('Nested text')
})

test('keeps ordinary hierarchy and matched prompts for a retained older turn, with native thinking opt-in', () => {
  const older = { ...turn(child('parent', { status: 'complete', blocks: [
    child('final', { blocks: [
      { type: 'text', content: 'Mislabelled hint', textType: 'reasoning' },
      { type: 'text', content: 'Original output' },
    ], initialPrompt: 'Nested task', status: 'complete' }),
  ] })), id: 'ai-older' }
  const rows = projectLocalActivity([
    { ...turn(), id: 'user-older', variant: 'user', content: 'Original root task' }, older,
    ...Array.from({ length: 12 }, (_, index) => ({ ...turn(), id: `ai-new-${index}` })),
  ], 'ai-new-11', [{
    turnId: older.id,
    workers: [{ agentId: 'final', parentAgentId: 'parent', agentType: 'a', jobId: 'job', label: 'Worker',
      active: false, steerable: false, outcome: 'failed', text: 'Final detached evidence' }],
    thinking: new Map([['final', { depth: 2, text: 'Native thought', truncated: false }]]),
  }], true)
  expect(new Set(rows.map(({ turnId }) => turnId)).size).toBe(6)
  expect(rows.filter(({ turnId }) => turnId === older.id).map(({ agentId }) => agentId)).toEqual([undefined, 'parent', 'final'])
  const root = rows.find(({ turnId, agentId }) => turnId === older.id && agentId === undefined)!
  expect(root.task).toBe('Original root task')
  const row = rows.find(({ agentId }) => agentId === 'final')!
  expect(row).toMatchObject({ parentKey: activityTargetKey(older.id, 'parent'), status: 'Failed', steerable: false })
  expect(recentAgentText(row)).toBe('Final detached evidence')
  const body = captureActivityOutput(older.id, row).initialDocument
  expect(body.line(0)).toBe('Original output')
  expect(body.line(2)).toBe('Final detached evidence')
  expect(captureActivityOutput(older.id, row, 'task').initialDocument.line(0)).toBe('Nested task')
  expect(captureActivityOutput(older.id, row, 'thinking').initialDocument.line(0)).toBe('Native thought')
})

test('direct links reveal earlier turns without dropping the active roster or confusing repeated actors', () => {
  const prompts = Array.from({ length: 9 }, (_, index) => ({
    ...turn(child('reused', { status: index === 0 ? 'failed' : 'complete' })),
    id: `ai-${index}`,
  }))
  const rows = projectLocalActivity(prompts, 'ai-8', [], true, { turnLimit: 2, revealTurnId: 'ai-0' })
  expect(rows.filter(({ agentId }) => agentId === undefined).map(({ turnId }) => turnId))
    .toEqual(['ai-8', 'ai-7', 'ai-0'])
  const selected = rows.find(({ turnId, agentId }) => turnId === 'ai-0' && agentId === 'reused')!
  expect(activityComposerSummary(rows).full).toContain('1 needs attention')
  const captured = { ...selected, blocks: [{ type: 'tool' as const, toolName: 'read_files' as const, toolCallId: 'exact-call', input: {} }] }
  const old = { ...selected, turnId: 'remote-old', tools: [{ id: 'exact-call', name: 'read_files', state: 'completed' as const }] }
  const recent = { ...selected, turnId: 'remote-recent', tools: [{ id: 'other-call', name: 'read_files', state: 'completed' as const }] }
  expect(findServedActivityTarget([recent], captured)).toBeUndefined()
  expect(findServedActivityTarget([recent, old], captured)).toBe(old)
})
