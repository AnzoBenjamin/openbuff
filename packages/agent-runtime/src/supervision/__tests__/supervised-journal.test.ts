import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import {
  createSupervisedJournalChunkReceiver,
  createSupervisedJournalPublisher,
  createSupervisedJournalWriter,
  readSupervisedJournalAppend,
  SUPERVISED_JOURNAL_CHUNK_BYTES,
} from '../supervised-journal'
import type { JournalEvent } from '@codebuff/common/types/contracts/agent-runtime'

const step: JournalEvent = {
  eventType: 'step_boundary',
  stepNumber: 2,
  payload: { terminal: true },
}

test('supervised journal snapshots enqueue-time bytes and acknowledges in order', async () => {
  const gate = Promise.withResolvers<void>()
  const events: JournalEvent[] = []
  const writer = createSupervisedJournalWriter(async ({ runId, event }) => {
    expect(runId).toBe('owned')
    if (!events.length) await gate.promise
    events.push(event)
  })
  const mutable = { data: 'before' }
  writer.append('owned', {
    eventType: 'tool_call',
    stepNumber: 1,
    payload: mutable,
  })
  mutable.data = 'after'
  const confirmation = writer.appendDurable!('owned', step)
  await Promise.resolve()
  expect(events).toEqual([])
  gate.resolve()
  await confirmation
  await writer.flush()
  expect(events.map((event) => event.payload)).toEqual([
    { data: 'before' },
    { terminal: true },
  ])
})

test('supervised journal rejection poisons later operations and refuses a clean flush', async () => {
  const calls: string[] = []
  const writer = createSupervisedJournalWriter(async ({ event }) => {
    calls.push(event.eventType)
    throw new Error('durable sink refused')
  })
  writer.append('owned', {
    eventType: 'tool_call',
    stepNumber: 1,
    payload: null,
  })
  await expect(writer.appendDurable!('owned', step)).rejects.toThrow(
    'durable sink refused',
  )
  await expect(writer.flush()).rejects.toThrow('durable sink refused')
  expect(calls).toEqual(['tool_call'])
})

test('supervised generic bridge rejects replay authority and invalid event inputs', () => {
  for (const event of [
    { ...step, eventType: 'read_plan_basis' },
    { ...step, eventType: 'programmatic_observation' },
    { ...step, stepNumber: Infinity },
    { ...step, foreignIdentity: 'root' },
  ])
    expect(() =>
      readSupervisedJournalAppend({ runId: 'owned', event }),
    ).toThrow()
})

test('large context records are chunked and persisted before a later durable tool call', async () => {
  const persisted: JournalEvent[] = []
  const receiver = createSupervisedJournalChunkReceiver(async ({ event }) => {
    persisted.push(event)
  })
  const publisher = createSupervisedJournalPublisher(async (method, params) => {
    if (method === 'appendRunJournalChunk') {
      const result = await receiver.append(params)
      if (persisted.length === 0) expect(result).toEqual({ accepted: true })
      return result
    }
    const append = readSupervisedJournalAppend(params)
    persisted.push(append.event)
    return null
  })
  const contextText = 'x'.repeat(9 * 1024 * 1024)
  const contextEvent: JournalEvent = {
    eventType: 'llm_request',
    stepNumber: 1,
    payload: { messages: [{ content: contextText }] },
  }

  await publisher({ runId: 'owned', event: contextEvent })
  expect(persisted).toHaveLength(1)
  expect(persisted[0]).toEqual(contextEvent)

  const toolEvent: JournalEvent = {
    eventType: 'tool_call',
    stepNumber: 2,
    payload: { tool: 'read_files' },
  }
  await publisher({ runId: 'owned', event: toolEvent })
  expect(persisted).toEqual([contextEvent, toolEvent])
})

test('incomplete or checksum-invalid chunk transfers never reach durable persistence', async () => {
  const persisted: JournalEvent[] = []
  const receiver = createSupervisedJournalChunkReceiver(async ({ event }) => {
    persisted.push(event)
  })
  const firstChunkBytes = Buffer.alloc(SUPERVISED_JOURNAL_CHUNK_BYTES, 97)
  const sha256 = 'a'.repeat(64)
  const transfer = {
    transferId: 'journal-incomplete',
    chunkCount: 2,
    totalBytes: SUPERVISED_JOURNAL_CHUNK_BYTES + 1,
    sha256,
  }

  await expect(
    receiver.append({
      ...transfer,
      index: 0,
      data: firstChunkBytes.toString('base64'),
    }),
  ).resolves.toEqual({ accepted: true })
  expect(persisted).toEqual([])
  receiver.reset()
  await expect(
    receiver.append({
      ...transfer,
      index: 1,
      data: Buffer.from([97]).toString('base64'),
    }),
  ).rejects.toThrow('must start at index 0')
  expect(persisted).toEqual([])

  const eventBytes = Buffer.from(
    JSON.stringify({ runId: 'owned', event: step }),
    'utf8',
  )
  const validDigest = createHash('sha256').update(eventBytes).digest('hex')
  const invalidDigest = `${validDigest[0] === '0' ? '1' : '0'}${validDigest.slice(1)}`
  await expect(
    receiver.append({
      transferId: 'journal-checksum',
      index: 0,
      chunkCount: 1,
      totalBytes: eventBytes.byteLength,
      sha256: invalidDigest,
      data: eventBytes.toString('base64'),
    }),
  ).rejects.toThrow('checksum mismatch')
  expect(persisted).toEqual([])
})
