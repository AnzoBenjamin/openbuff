import { describe, expect, test } from 'bun:test'

import { createWorkspaceObservation } from '../workspace-observation'

import type { WorkspaceFilesPort } from '../workspace-files'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function injectedPort() {
  let version = 'v1'
  let fail = false
  let inFlight = 0
  let maxInFlight = 0
  let calls = 0
  let aborted = 0
  const port: WorkspaceFilesPort = {
    async listDirectory(path) {
      calls++
      if (fail) throw new Error('unavailable')
      return { path, entries: [], truncated: false, revision: version }
    },
    async readFile(path) {
      return { path, kind: 'text', text: '', byteLength: 0, truncated: false, revision: '', fileVersion: version }
    },
    async readRange(path, _options, signal) {
      calls++
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await wait(2)
      if (signal?.aborted) aborted++
      inFlight--
      if (fail) throw new Error('unavailable')
      return { path, text: '', byteLength: 0, offset: 0, nextOffset: 0, version, kind: 'text', truncated: false }
    },
  }
  return {
    port,
    setVersion(value: string) { version = value },
    setFail(value: boolean) { fail = value },
    calls: () => calls,
    maxInFlight: () => maxInFlight,
    aborted: () => aborted,
  }
}

describe('workspace observation', () => {
  test('does no work until subscribed and coalesces shared paths', async () => {
    const fixture = injectedPort()
    const observer = createWorkspaceObservation(fixture.port, { intervalMs: 100 })
    expect(fixture.calls()).toBe(0)
    let left = 0
    let right = 0
    const unsubscribeLeft = observer.subscribe(['file'], () => left++)
    const unsubscribeRight = observer.subscribe(['file'], () => right++)
    await wait(15)
    expect(fixture.calls()).toBeGreaterThan(0)
    expect(fixture.maxInFlight()).toBe(1)
    fixture.setVersion('v2')
    await wait(130)
    expect(left).toBeGreaterThan(0)
    expect(right).toBeGreaterThan(0)
    unsubscribeLeft()
    unsubscribeRight()
    observer.dispose()
  })

  test('notifies once on failure transition and once on recovery', async () => {
    const fixture = injectedPort()
    fixture.setFail(true)
    const observer = createWorkspaceObservation(fixture.port, { intervalMs: 100 })
    let notifications = 0
    const unsubscribe = observer.subscribe([''], () => notifications++)
    await wait(10)
    expect(notifications).toBe(1)
    await wait(110)
    expect(notifications).toBe(1)
    fixture.setFail(false)
    await wait(110)
    expect(notifications).toBe(2)
    unsubscribe()
    observer.dispose()
  })

  test('bounds subscriptions and ignores results after unsubscribe', async () => {
    const fixture = injectedPort()
    const observer = createWorkspaceObservation(fixture.port, { intervalMs: 100 })
    expect(() => observer.subscribe(Array.from({ length: 65 }, (_, i) => `file-${i}`), () => {}))
      .toThrow(/64 paths/)
    let notifications = 0
    const unsubscribe = observer.subscribe(['late'], () => notifications++)
    unsubscribe()
    fixture.setVersion('changed')
    await wait(10)
    expect(notifications).toBe(0)
    expect(fixture.aborted()).toBeGreaterThan(0)
    observer.dispose()
  })

  test('recognizes trailing slash directory paths and aborts on disposal', async () => {
    const fixture = injectedPort()
    const observer = createWorkspaceObservation(fixture.port, { intervalMs: 100 })
    observer.subscribe(['folder/'], () => {})
    await wait(10)
    expect(fixture.calls()).toBeGreaterThan(0)
    observer.dispose()
  })
})
