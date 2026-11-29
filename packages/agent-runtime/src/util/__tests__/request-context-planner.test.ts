import { expect, test } from 'bun:test'
import { assistantMessage, userMessage } from '@codebuff/common/util/messages'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'
import { planAgentRequestContext } from '../request-context-planner'

const settled: Message[] = [
  userMessage('Settled request'),
  assistantMessage('Settled response'),
]
const legacyBands = [
  userMessage({ content: 'live status', timeToLive: 'agentStep' }),
]
const proposedBands = [
  ...legacyBands,
  userMessage({ content: 'source backed duty', timeToLive: 'agentStep' }),
]
const reminder = userMessage({
  content: 'step prompt',
  tags: ['STEP_PROMPT'],
  timeToLive: 'agentStep',
})
const inputs = {
  settled,
  legacyBands,
  proposedBands,
  reminder,
  system: 'stable policy',
  toolTokens: 32,
}

test('shadow compares the preview, but sends exactly the legacy ordering and does not change settled state', () => {
  const shadow = planAgentRequestContext({ ...inputs, mode: 'shadow' })
  const legacy = planAgentRequestContext({ ...inputs, mode: 'legacy' })
  expect(shadow.messages).toEqual(legacy.messages)
  expect(shadow.receipt).toMatchObject({
    selected: 'legacy',
    stablePrefixMessages: 2,
    sharedHistoryMessages: 3,
    sameRequestProjection: false,
  })
  expect(JSON.stringify(shadow.receipt)).not.toContain('source backed duty')
  expect(settled).toHaveLength(2)
})

test('active retains the prefix and uses a single legacy fallback on pre-dispatch budget pressure', () => {
  const active = planAgentRequestContext({
    ...inputs,
    mode: 'active',
    maxInputTokens: 1000,
  })
  expect(active.messages).toEqual([...settled, ...proposedBands, reminder])
  expect(active.selected).toBe('active')
  const fallback = planAgentRequestContext({
    ...inputs,
    mode: 'active',
    maxInputTokens: 12,
  })
  expect(fallback.messages).toEqual([...settled, ...legacyBands, reminder])
  expect(fallback.receipt).toMatchObject({
    selected: 'legacy',
    fallbackReason: 'estimated-budget',
  })
})
