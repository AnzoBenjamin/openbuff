import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import type {
  JournalEvent,
  JournalWriter,
} from '@codebuff/common/types/contracts/agent-runtime'

// Each event kind needs an explicit bridge policy. Expanding JournalEvent
// without classifying the new kind should fail typechecking, not a child run.
const retainedEvents = {
  llm_request: true,
  llm_response: true,
  provider_route: true, // Selection metadata, not a model response or replay authority.
  llm_replay_boundary: true,
  tool_call: true,
  tool_result: true,
  programmatic_observation: false,
  read_plan_basis: false,
  spawn: true,
  step_boundary: true,
  error: true,
} satisfies Record<JournalEvent['eventType'], boolean>
export const SUPERVISED_JOURNAL_MAX_RECORD_BYTES = 64 * 1024 * 1024
export const SUPERVISED_JOURNAL_MAX_APPEND_BYTES =
  SUPERVISED_JOURNAL_MAX_RECORD_BYTES + 1024
export const SUPERVISED_JOURNAL_CHUNK_BYTES = 8 * 1024 * 1024
const inlineAppendBytes = SUPERVISED_JOURNAL_CHUNK_BYTES
const maxPendingWrites = 64

/** Generic child observations only. The bridge cannot grant an immutable replay claim. */
export function readSupervisedJournalAppend(raw: unknown): {
  runId: string
  event: JournalEvent
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid supervised journal append')
  const { runId, event } = raw as { runId?: unknown; event?: unknown }
  if (
    typeof runId !== 'string' ||
    runId.length === 0 ||
    runId.length > 256 ||
    !event ||
    typeof event !== 'object' ||
    Array.isArray(event)
  )
    throw new Error('Invalid supervised journal append')
  const item = event as JournalEvent
  if (
    !Object.hasOwn(retainedEvents, item.eventType) ||
    !retainedEvents[item.eventType] ||
    !Number.isSafeInteger(item.stepNumber) ||
    item.stepNumber < 0 ||
    !Object.hasOwn(item, 'payload') ||
    (item.correlation != null &&
      (typeof item.correlation !== 'string' ||
        item.correlation.length > 512)) ||
    Object.keys(item).some(
      (key) =>
        !['eventType', 'stepNumber', 'correlation', 'payload'].includes(key),
    )
  )
    throw new Error('Invalid supervised journal event')
  if (
    Buffer.byteLength(JSON.stringify(item)) > SUPERVISED_JOURNAL_MAX_RECORD_BYTES
  )
    throw new Error(
      `Supervised journal event exceeds the ${SUPERVISED_JOURNAL_MAX_RECORD_BYTES}-byte limit`,
    )
  return { runId, event: item }
}

type SupervisedJournalChunk = {
  transferId: string
  index: number
  chunkCount: number
  totalBytes: number
  sha256: string
  data: string
}

function readSupervisedJournalChunk(raw: unknown): SupervisedJournalChunk & {
  bytes: Buffer
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid supervised journal chunk')
  const chunk = raw as Partial<SupervisedJournalChunk>
  const maxChunks = Math.ceil(
    SUPERVISED_JOURNAL_MAX_APPEND_BYTES / SUPERVISED_JOURNAL_CHUNK_BYTES,
  )
  if (
    typeof chunk.transferId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(chunk.transferId) ||
    !Number.isSafeInteger(chunk.index) ||
    !Number.isSafeInteger(chunk.chunkCount) ||
    !Number.isSafeInteger(chunk.totalBytes) ||
    (chunk.index as number) < 0 ||
    (chunk.chunkCount as number) < 1 ||
    (chunk.chunkCount as number) > maxChunks ||
    (chunk.totalBytes as number) < 1 ||
    (chunk.totalBytes as number) > SUPERVISED_JOURNAL_MAX_APPEND_BYTES ||
    chunk.chunkCount !==
      Math.ceil((chunk.totalBytes as number) / SUPERVISED_JOURNAL_CHUNK_BYTES) ||
    (chunk.index as number) >= (chunk.chunkCount as number) ||
    typeof chunk.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(chunk.sha256) ||
    typeof chunk.data !== 'string'
  )
    throw new Error('Invalid supervised journal chunk')

  const expectedBytes = Math.min(
    SUPERVISED_JOURNAL_CHUNK_BYTES,
    (chunk.totalBytes as number) -
      (chunk.index as number) * SUPERVISED_JOURNAL_CHUNK_BYTES,
  )
  const bytes = Buffer.from(chunk.data, 'base64')
  if (
    bytes.byteLength !== expectedBytes ||
    bytes.toString('base64') !== chunk.data
  )
    throw new Error('Invalid supervised journal chunk data')
  return { ...chunk, bytes } as SupervisedJournalChunk & { bytes: Buffer }
}

/** Publishes a bounded inline record or a checksummed sequence of bridge chunks. */
export function createSupervisedJournalPublisher(
  call: (
    method: 'appendRunJournal' | 'appendRunJournalChunk',
    params: unknown,
  ) => Promise<unknown>,
): (append: { runId: string; event: JournalEvent }) => Promise<unknown> {
  let nextTransferId = 0
  return async (append) => {
    const serialized = JSON.stringify(append)
    const bytes = Buffer.from(serialized, 'utf8')
    if (bytes.byteLength > SUPERVISED_JOURNAL_MAX_APPEND_BYTES) {
      throw new Error(
        `Supervised journal append exceeds the ${SUPERVISED_JOURNAL_MAX_APPEND_BYTES}-byte transport limit`,
      )
    }
    if (bytes.byteLength <= inlineAppendBytes)
      return call('appendRunJournal', append)

    nextTransferId += 1
    const transferId = `journal-${nextTransferId}`
    const chunkCount = Math.ceil(bytes.byteLength / SUPERVISED_JOURNAL_CHUNK_BYTES)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    for (let index = 0; index < chunkCount; index += 1) {
      const start = index * SUPERVISED_JOURNAL_CHUNK_BYTES
      const data = bytes
        .subarray(start, start + SUPERVISED_JOURNAL_CHUNK_BYTES)
        .toString('base64')
      await call('appendRunJournalChunk', {
        transferId,
        index,
        chunkCount,
        totalBytes: bytes.byteLength,
        sha256,
        data,
      })
    }
    return null
  }
}

/** Reassembles one ordered transfer and persists only its verified final record. */
export function createSupervisedJournalChunkReceiver(
  persist: (append: { runId: string; event: JournalEvent }) => Promise<unknown>,
): { append(raw: unknown): Promise<unknown>; reset(): void } {
  let transfer:
    | (Pick<SupervisedJournalChunk, 'transferId' | 'chunkCount' | 'totalBytes' | 'sha256'> & {
        nextIndex: number
        chunks: Buffer[]
      })
    | undefined
  let tail = Promise.resolve()

  const appendNext = async (raw: unknown): Promise<unknown> => {
    try {
      const chunk = readSupervisedJournalChunk(raw)
      if (!transfer) {
        if (chunk.index !== 0)
          throw new Error('Supervised journal chunk transfer must start at index 0')
        transfer = {
          transferId: chunk.transferId,
          chunkCount: chunk.chunkCount,
          totalBytes: chunk.totalBytes,
          sha256: chunk.sha256,
          nextIndex: 0,
          chunks: [],
        }
      }
      if (
        transfer.transferId !== chunk.transferId ||
        transfer.chunkCount !== chunk.chunkCount ||
        transfer.totalBytes !== chunk.totalBytes ||
        transfer.sha256 !== chunk.sha256 ||
        transfer.nextIndex !== chunk.index
      )
        throw new Error('Supervised journal chunk sequence is invalid')

      transfer.chunks.push(chunk.bytes)
      transfer.nextIndex += 1
      if (transfer.nextIndex < transfer.chunkCount) return { accepted: true }

      const completed = transfer
      transfer = undefined
      const bytes = Buffer.concat(completed.chunks, completed.totalBytes)
      if (
        bytes.byteLength !== completed.totalBytes ||
        createHash('sha256').update(bytes).digest('hex') !== completed.sha256
      )
        throw new Error('Supervised journal chunk checksum mismatch')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      const append = readSupervisedJournalAppend(JSON.parse(text))
      await persist(append)
      return null
    } catch (error) {
      transfer = undefined
      throw error
    }
  }

  return {
    append(raw) {
      const result = tail.then(() => appendNext(raw))
      tail = result.then(
        () => undefined,
        () => undefined,
      )
      return result
    },
    reset() {
      transfer = undefined
    },
  }
}

/** Keep enqueue-time bytes and ordered durable acknowledgements; a gap poisons the tape. */
export function createSupervisedJournalWriter(
  publish: (append: { runId: string; event: JournalEvent }) => Promise<unknown>,
): JournalWriter & { flush(): Promise<void> } {
  let tail = Promise.resolve()
  let failure: Error | undefined
  let pending = 0
  function enqueue(runId: string, event: JournalEvent): Promise<void> {
    if (failure) throw failure
    let captured: ReturnType<typeof readSupervisedJournalAppend>
    try {
      if (pending >= maxPendingWrites)
        throw new Error('Supervised journal queue is full')
      captured = readSupervisedJournalAppend(
        JSON.parse(
          JSON.stringify({
            runId,
            event: { ...event, payload: event.payload ?? null },
          }),
        ),
      )
    } catch (error) {
      failure =
        error instanceof Error
          ? error
          : new Error('Supervised journal serialization failed')
      throw failure
    }
    pending++
    const result = tail
      .then(async () => {
        if (failure) throw failure
        await publish(captured)
      })
      .catch((error) => {
        failure ??=
          error instanceof Error
            ? error
            : new Error('Supervised journal acknowledgement failed')
        throw failure
      })
      .finally(() => {
        pending--
      })
    tail = result
    void result.catch(() => {}) // void append callers observe a poisoned tape at flush or the next durable boundary
    return result
  }
  return {
    append(runId, event) {
      void enqueue(runId, event)
    },
    appendDurable: enqueue,
    async flush() {
      await tail
      if (failure) throw failure
    },
  }
}
