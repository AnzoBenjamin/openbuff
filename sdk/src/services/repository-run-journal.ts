import { randomUUID } from 'node:crypto'

import { inheritJournalChildCustody } from '@codebuff/agent-runtime/util/run-journal'
import type { JournalEvent, JournalWriter } from '@codebuff/common/types/contracts/agent-runtime'
import {
  RepositoryAuthorityClient,
  RepositoryAuthorityUnavailable,
} from './repository-authority-client'

/** Use the existing local writer as a replay projection after native admission. */
export function createRepositoryRunJournal(params: {
  root: string; socketPath: string; projection: JournalWriter
}): JournalWriter {
  const host = randomUUID()
  let queue = Promise.resolve()
  let pending = 0
  let pendingBytes = 0
  let failure: unknown

  const publish = (runId: string, event: JournalEvent, durable: boolean): Promise<void> => {
    if (pending >= 128) {
      failure ??= new RepositoryAuthorityUnavailable('the run journal publication queue is full')
      return Promise.reject(failure)
    }
    const id = randomUUID()
    let snapshot: JournalEvent
    let bytes: number
    try {
      const serialized = JSON.stringify(event)
      bytes = Buffer.byteLength(serialized)
      if (bytes > 4 * 1024 * 1024 || pendingBytes + bytes > 8 * 1024 * 1024)
        throw new RepositoryAuthorityUnavailable('the run journal event exceeds the daemon transport bound')
      snapshot = JSON.parse(serialized) as JournalEvent
    } catch (error) {
      failure ??= error
      return Promise.reject(error)
    }
    pending++
    pendingBytes += bytes
    const published = queue.then(async () => {
      if (failure !== undefined) throw failure
      const { client, record } = await RepositoryAuthorityClient.connect({ socketPath: params.socketPath })
      try {
        if (record.root !== params.root || record.backend !== 'native') {
          throw new RepositoryAuthorityUnavailable('run journal and selected daemon roots differ')
        }
        const { ticket } = await client.register({
          sessionId: host, runId, turnId: host, taskId: runId, actionId: 'publish-run-journal', attemptId: id,
        })
        await client.publishRunEvent({ epoch: record.epoch, ticket, runId, eventId: id, event: snapshot })
      } finally {
        client.close()
      }
      if (durable && params.projection.appendDurable) await params.projection.appendDurable(runId, snapshot)
      else params.projection.append(runId, snapshot)
    }).finally(() => {
      pending--
      pendingBytes -= bytes
    })
    queue = published.catch(error => { failure ??= error })
    return published
  }
  const flush = async () => {
    await queue
    if (failure !== undefined) throw failure
    if (params.projection.forceFlush) await params.projection.forceFlush()
    else await params.projection.flush?.()
  }
  const journal: JournalWriter = {
    ...(params.projection.captureProgrammaticReplay ? { captureProgrammaticReplay: true } : {}),
    append(runId, event) { void publish(runId, event, false).catch(() => {}) },
    appendDurable: (runId, event) => publish(runId, event, true),
    forceFlush: flush,
    flush,
  }
  inheritJournalChildCustody(params.projection, journal)
  return journal
}
