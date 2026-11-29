import { afterEach, expect, test } from 'bun:test'

import { formatRecentCacheUsage } from '../usage'
import {
  clearUsageObservations,
  recordUsageObservation,
  usageSnapshot,
} from '../../utils/usage-observations'

afterEach(clearUsageObservations)

test('separates the latest request and root/child cache counts and reports the actual API', () => {
  const event = {
    type: 'usage',
    runId: 'fixture',
    model: 'gateway/model',
    providerId: 'gateway',
    complete: true,
  }
  recordUsageObservation('s', 'earlier', {
    ...event,
    scope: 'root',
    inputTokens: 1000,
    cachedInputTokens: 0,
  })
  recordUsageObservation('s', 'current', {
    ...event,
    scope: 'root',
    apiProtocol: 'chat-completions',
    inputTokens: 100,
    cachedInputTokens: 75,
  })
  recordUsageObservation('s', 'current', {
    ...event,
    scope: 'subagent',
    apiProtocol: 'responses',
    inputTokens: 20,
    cachedInputTokens: 5,
    cachePrefix: {
      change: 'changed',
      firstChanged: 'tools',
      sharedHistoryBlocks: 0,
      private: 'not retained',
    },
  })
  const report = formatRecentCacheUsage(usageSnapshot('s').rows, 0).join('\n')
  expect(report).toContain(
    'Latest request (subagent): gateway/model · gateway · responses · 25.0%',
  )
  expect(report).toContain('Main agent: 75.0%')
  expect(report).toContain('Subagents: 25.0%')
  expect(report).toContain('prefix: changed (tools)')
  expect(report).not.toContain('not retained')
})

test('reports a retained subtotal rather than inventing a rate for missing counts', () => {
  recordUsageObservation('s', 'turn', {
    type: 'usage',
    runId: 'legacy',
    complete: false,
    inputTokens: 10,
  })
  const report = formatRecentCacheUsage(usageSnapshot('s').rows, 3).join('\n')
  expect(report).toContain('retained request rows only')
  expect(report).toContain('Scope unavailable: cache rate unavailable')
  expect(report).not.toContain('0.0%')
})
