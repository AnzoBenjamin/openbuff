import { expect, test } from 'bun:test'

import { INDEX_MAINTENANCE_INTERVAL_MS, startIndexMaintenance } from '../index-maintenance'

test('maintenance uses a bounded interval and ignores queued ticks after project cleanup', () => {
  let tick!: () => void
  let refreshes = 0
  let stops = 0
  const stop = startIndexMaintenance({ refreshIfNeeded: () => { refreshes++ } }, (callback, intervalMs) => {
    tick = callback
    expect(intervalMs).toBe(INDEX_MAINTENANCE_INTERVAL_MS)
    expect(intervalMs).toBe(30_000)
    return () => { stops++ }
  })
  expect(refreshes).toBe(0)
  tick()
  tick()
  expect(refreshes).toBe(2)
  stop()
  tick()
  stop()
  expect(refreshes).toBe(2)
  expect(stops).toBe(1)
})
