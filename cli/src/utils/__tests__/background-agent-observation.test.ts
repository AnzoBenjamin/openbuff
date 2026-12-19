import { expect, test } from 'bun:test'

import {
  applyBackgroundAgentObservation,
  backgroundAgentPoll,
  reconcileDetachedWorkerMessages,
} from '../background-agent-observation'
import type { AgentContentBlock, ChatMessage } from '../../types/chat'
import type { DetachedWorkerActivity } from '@openbuff/sdk'

const captured = (id: string, jobId: string): ChatMessage => ({
  id, variant: 'ai', content: '', timestamp: new Date(0).toISOString(),
  blocks: [{ type: 'agent', agentId: 'detached-agent', agentType: 'researcher', agentName: 'Researcher',
    content: '', status: 'running', backgroundJobId: jobId, backgroundJobCapture: { cursor: 12 } }],
})

const finished: DetachedWorkerActivity = { jobId: 'job-a', agentId: 'detached-agent',
  agentType: 'researcher', parentAgentId: 'main-agent', label: 'Researcher', active: false,
  steerable: false, outcome: 'completed' }

test('legacy background poll pages retain output, deduplicate repeats, and cannot reopen terminal cards', () => {
  const original: AgentContentBlock = {
    type: 'agent', agentId: 'legacy-agent', agentType: 'researcher', agentName: 'Researcher',
    content: '', status: 'running', backgroundJobId: 'legacy-job',
  }
  const readReceipt = () => ({})
  const running = backgroundAgentPoll({
    jobId: 'legacy-job', status: 'running', nextCursor: 4,
    newChunks: [{ payload: 'captured legacy output' }],
  }, readReceipt)!
  const observed = applyBackgroundAgentObservation(original, running, 'turn-a')
  expect(observed.blocks).toContainEqual(expect.objectContaining({
    type: 'text', agentEvidence: 'legacy-job-events', content: 'captured legacy output',
  }))

  const duplicate = backgroundAgentPoll({
    jobId: 'legacy-job', status: 'running', nextCursor: 4,
    newChunks: [{ payload: 'captured legacy output' }],
  }, readReceipt)!
  expect(applyBackgroundAgentObservation(observed, duplicate, 'turn-a')).toBe(observed)

  const completed = backgroundAgentPoll({
    jobId: 'legacy-job', status: 'completed', nextCursor: 5, newChunks: [],
  }, readReceipt)!
  const settled = applyBackgroundAgentObservation(observed, completed, 'turn-a')
  const stale = backgroundAgentPoll({
    jobId: 'legacy-job', status: 'running', nextCursor: 3, newChunks: [],
  }, readReceipt)!
  expect(applyBackgroundAgentObservation(settled, stale, 'turn-a')).toBe(settled)
  expect(settled.status).toBe('complete')
})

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

test('a detached worker settlement updates its original card after a later chat turn', () => {
  const original = captured('turn-a', 'job-a')
  const later = { id: 'turn-b', variant: 'ai' as const, content: 'Newer conversation', timestamp: new Date(1).toISOString() }
  const messages = [original, later]
  const next = reconcileDetachedWorkerMessages(messages, 'turn-a', [finished])
  expect(next[0]?.blocks?.[0]).toMatchObject({ status: 'complete', backgroundJobId: 'job-a' })
  expect(next[1]).toBe(later)
})

test('an owned worker with unconfirmed cleanup no longer appears active', () => {
  const messages = [captured('turn-a', 'job-a')]
  const next = reconcileDetachedWorkerMessages(messages, 'turn-a', [{ ...finished, outcome: 'cleanup-unconfirmed' }])
  expect(next[0]?.blocks?.[0]).toMatchObject({ status: 'unknown' })
})
