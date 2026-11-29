import { expect, test } from 'bun:test'
import { chmod, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  createBrowserArtifacts,
  projectBrowserEvidence,
} from '../tools/browser-research-artifacts'
import { createResearchNavigationGate } from '../tools/browser-research-pressure'

test('browser evidence does not claim unchanged or accessible bytes after replacement', async () => {
  const keep = createBrowserArtifacts()
  const original = Buffer.from('original browser observation')
  const artifact = await keep(original, 'text/plain')
  const signal = new AbortController().signal
  try {
    expect(await projectBrowserEvidence([artifact], false, signal)).toEqual([
      { artifact, status: 'local' },
    ])
    expect(await projectBrowserEvidence([artifact], true, signal)).toEqual([
      { artifact, status: 'inline', data: original.toString('base64') },
    ])
    await chmod(artifact.path, 0o600)
    await writeFile(artifact.path, Buffer.alloc(original.length, 65))
    expect(await projectBrowserEvidence([artifact], true, signal)).toEqual([
      {
        artifact,
        status: 'unavailable',
        reason: 'Browser evidence no longer matches its receipt.',
      },
    ])
    await rm(artifact.path)
    expect(
      await projectBrowserEvidence([artifact], false, signal),
    ).toMatchObject([{ status: 'unavailable' }])
  } finally {
    await rm(path.dirname(artifact.path), { recursive: true, force: true })
  }
})

test('concurrent researcher navigations serialize per hostname and a cancelled waiter cannot overtake', async () => {
  const withHost = createResearchNavigationGate()
  const live = new AbortController().signal
  const cancelled = new AbortController()
  const entered = Promise.withResolvers<void>()
  const leave = Promise.withResolvers<void>()
  const order: string[] = []
  const first = withHost('https://example.com/a', live, async () => {
    order.push('first')
    entered.resolve()
    await leave.promise
  })
  await entered.promise
  const aborted = withHost(
    'https://example.com/b',
    cancelled.signal,
    async () => {
      order.push('unexpected')
    },
  )
  const rejected = aborted.then(
    () => false,
    () => true,
  )
  const third = withHost('http://example.com/c', live, async () => {
    order.push('third')
  })
  await withHost('https://example.net/d', live, async () => {
    order.push('different host')
  })
  cancelled.abort()
  expect(await rejected).toBe(true)
  expect(order).toEqual(['first', 'different host'])
  leave.resolve()
  await Promise.all([first, third])
  expect(order).toEqual(['first', 'different host', 'third'])
})
