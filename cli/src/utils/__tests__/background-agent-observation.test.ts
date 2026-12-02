import { expect, test } from 'bun:test'

import { reconcileDetachedWorkerMessages } from '../background-agent-observation'
import type { ChatMessage } from '../../types/chat'
import type { DetachedWorkerActivity } from '@openbuff/sdk'

const captured = (id: string, jobId: string): ChatMessage => ({
  id, variant: 'ai', content: '', timestamp: new Date(0).toISOString(),
  blocks: [{ type: 'agent', agentId: 'detached-agent', agentType: 'researcher', agentName: 'Researcher',
    content: '', status: 'running', backgroundJobId: jobId, backgroundJobCapture: { cursor: 12 } }],
})

const finished: DetachedWorkerActivity = { jobId: 'job-a', agentId: 'detached-agent',
  agentType: 'researcher', parentAgentId: 'main-agent', label: 'Researcher', active: false,
  steerable: false, outcome: 'completed' }

test('a late owner settlement updates only the originating turn and exact job', () => {
  const otherTurn = captured('turn-b', 'job-a')
  const correct = captured('turn-a', 'job-a')
  const messages = [correct, otherTurn]
  const next = reconcileDetachedWorkerMessages(messages, 'turn-a', [finished])
  expect(next[0]?.blocks?.[0]).toMatchObject({ status: 'complete', backgroundJobCapture: { cursor: 12 } })
  expect(next[1]).toBe(otherTurn)
  expect(reconcileDetachedWorkerMessages(next, 'turn-a', [finished])).toBe(next)
  expect(reconcileDetachedWorkerMessages(messages, 'other-turn', [finished])).toBe(messages)
  expect(reconcileDetachedWorkerMessages(messages, 'turn-a', [{ ...finished, jobId: 'unknown' }])).toBe(messages)
})

test('an owned worker with unconfirmed cleanup no longer appears active', () => {
  const messages = [captured('turn-a', 'job-a')]
  const next = reconcileDetachedWorkerMessages(messages, 'turn-a', [{ ...finished, outcome: 'cleanup-unconfirmed' }])
  expect(next[0]?.blocks?.[0]).toMatchObject({ status: 'unknown' })
})
