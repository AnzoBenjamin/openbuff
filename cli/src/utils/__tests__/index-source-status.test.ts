import { afterEach, expect, test } from 'bun:test'
import type { IndexStatus } from '@codebuff/indexer'

import {
  _resetIndexStatusTestState,
  _setIndexStatusTestOverrides,
  peekIndexStatus,
} from '../index-status'

afterEach(_resetIndexStatusTestState)

const ready: IndexStatus = {
  backend: 'rust-sqlite',
  state: 'ready',
  ready: true,
  stale: false,
  refreshing: false,
  semantic: 'disabled',
  totalIndexed: 1,
  indexAge: 0,
  diagnostics: [],
  message: 'Ready.',
}

function deferredStatus() {
  let resolve!: (status: IndexStatus) => void
  const pending = new Promise<IndexStatus>((done) => {
    resolve = done
  })
  let calls = 0
  return {
    source: {
      status: () => {
        calls++
        return pending
      },
    },
    calls: () => calls,
    async finish(status: IndexStatus) {
      resolve(status)
      await pending
    },
  }
}

test('async peeks coalesce requests and ignore old results after project switches', async () => {
  const a = deferredStatus()
  const b = deferredStatus()
  let root = '/a'
  let now = 1000
  _setIndexStatusTestOverrides({
    now: () => now,
    getRoot: () => root,
    getSourceIndex: (current) => (current === '/a' ? a.source : b.source),
  })
  expect(peekIndexStatus()).toBeNull()
  now += 1000
  expect(peekIndexStatus()).toBeNull()
  expect(a.calls()).toBe(1)
  root = '/b'
  expect(peekIndexStatus()).toBeNull()
  await b.finish(ready)
  expect(peekIndexStatus()).toEqual({ state: 'ready', refreshing: false })
  await a.finish({ ...ready, state: 'failed' })
  expect(peekIndexStatus()?.state).toBe('ready')
  expect(b.calls()).toBe(1)
})

test('replacing or disabling the controller for the same root clears pending and cached status', async () => {
  const first = deferredStatus()
  const second = deferredStatus()
  let source: typeof first.source | undefined = first.source
  _setIndexStatusTestOverrides({
    now: () => 1000,
    getRoot: () => '/a',
    getSourceIndex: () => source,
  })
  expect(peekIndexStatus()).toBeNull()
  source = second.source
  expect(peekIndexStatus()).toBeNull()
  await first.finish(ready)
  expect(peekIndexStatus()).toBeNull()
  await second.finish({ ...ready, state: 'stale' })
  expect(peekIndexStatus()?.state).toBe('stale')
  source = undefined
  expect(peekIndexStatus()).toBeNull()
})

test('a failed refresh replaces cached health and a later retry can recover', async () => {
  let now = 1000
  let attempts = 0
  const source = {
    async status() {
      if (++attempts === 2) throw new Error('native service unavailable')
      return ready
    },
  }
  _setIndexStatusTestOverrides({
    now: () => now,
    getRoot: () => '/a',
    getSourceIndex: () => source,
  })
  expect(peekIndexStatus()).toBeNull()
  await Bun.sleep(0)
  now += 200
  expect(peekIndexStatus()?.state).toBe('ready')
  await Bun.sleep(0)
  expect(peekIndexStatus()?.state).toBe('failed')
  now += 6000
  peekIndexStatus()
  await Bun.sleep(0)
  expect(peekIndexStatus()?.state).toBe('ready')
  expect(attempts).toBe(3)
})
