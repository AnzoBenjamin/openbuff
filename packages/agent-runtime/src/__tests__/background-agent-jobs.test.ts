import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { z } from 'zod/v4'

import { checkBackgroundAgentParams } from '@codebuff/common/tools/params/tool/check-background-agent'
import { TEST_USER_ID } from '@codebuff/common/old-constants'
import {
  createTestAgentRuntimeParams,
  TEST_AGENT_RUNTIME_IMPL,
} from '@codebuff/common/testing/fixtures/agent-runtime'
import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { jobRegistry } from '@codebuff/common/util/job-registry'
import { promptAborted, promptSuccess } from '@codebuff/common/util/error'
import { assistantMessage } from '@codebuff/common/util/messages'
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test'

import { createToolCallChunk, mockFileContext } from './test-utils'
import { captureBackgroundAgentPoll } from './fixtures/background-agent-poll'
import { buildWholeFileReadResultV1 } from './read-files-edit-state-fixtures'
import type { RequestFilesFn } from '@codebuff/common/types/contracts/client'
import * as runAgentStep from '../run-agent-step'
const realLoopAgentSteps = runAgentStep.loopAgentSteps
import {
  DEFAULT_CHECK_BACKGROUND_AGENT_FOLLOW_TIMEOUT_MS,
  MAX_CHECK_BACKGROUND_AGENT_FOLLOW_TIMEOUT_MS,
  handleCheckBackgroundAgent,
  resolveCheckBackgroundAgentWaitBounds,
} from '../tools/handlers/tool/check-background-agent'
import { handleSpawnAgents } from '../tools/handlers/tool/spawn-agents'
import {
  abandonPreLaunchBackgroundAgentJob,
  allocateBackgroundAgentJob,
  allocateBackgroundAgentJobBatch,
  assertBackgroundAgentCapacity,
  assertBackgroundAgentJobOwned,
  attachBackgroundAgentPromise,
  registerBackgroundAgentJob,
  appendBackgroundAgentChunk,
  emitBackgroundAgentStatus,
  getBackgroundAgentJob,
  getBackgroundAgentJobCore,
  listRunningBackgroundAgentJobs,
  readNewBackgroundAgentChunks,
  readBackgroundAgentChunks,
  backgroundAgentJobOwnedBy,
  backgroundAgentJobWasCancelled,
  reconcileInterruptedBackgroundAgentIntents,
  snapshotBackgroundAgentJob,
  takeDroppedBackgroundAgentChunkCount,
  cancelBackgroundAgentJob,
  waitForBackgroundAgentJob,
  __clearBackgroundAgentJobsForTest,
} from '../util/background-agent-jobs'
import {
  buildRunResumeReport,
  classifyChildRun,
  createRunJournal,
  planReplayActions,
} from '../util/run-journal'
import { __clearBackgroundReDriveReservationsForTest } from '../util/background-resume'
import {
  buildRuntimeAgentReceipt,
  createAgentState,
} from '../tools/handlers/tool/spawn-agent-utils'

import type {
  BackgroundAgentJob,
  BackgroundAgentJobOwner,
} from '../util/background-agent-jobs'
import type { AgentEnvelope, BackgroundAgentLifecycle } from '@codebuff/common/types/agent-coordination'
import type { AgentReceipt } from '@codebuff/common/types/agent-handoff'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'

const INTERRUPTED_INTENT_MESSAGE =
  'Background agent host process/session ended before a terminal receipt was recorded.'

/**
 * Attach an already-resolved coroutine and flush the two microtask ticks the
 * settle chain needs (the `.then` handler, then the registry sync).
 */
async function settleBackgroundAgentJob(
  job: BackgroundAgentJob,
  result: unknown,
): Promise<void> {
  attachBackgroundAgentPromise(job, Promise.resolve(result))
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * Push the adapter past its 100-VIEW retention cap with SETTLED background
 * agents so the count-cap sweep runs and evicts the oldest settled adapter
 * views. Each filler is settled before the next is allocated, so the
 * running-job quotas (32 total, 8 per root) are never in play.
 */
async function fillPastBackgroundAgentJobCountCap(
  owner: BackgroundAgentJobOwner,
): Promise<void> {
  for (let index = 0; index < 105; index++) {
    const filler = allocateBackgroundAgentJob({
      agentType: 'researcher',
      agentName: `Filler ${index}`,
      owner,
    })
    await settleBackgroundAgentJob(filler, { output: `filler-${index}` })
  }
}

/** Seed a settled shell `process` job directly on the shared registry. */
function seedSettledProcessJob(
  owner: BackgroundAgentJobOwner,
  label: string,
): void {
  const job = jobRegistry.create({ kind: 'process', label, owner })
  jobRegistry.start(job.jobId)
  jobRegistry.emit(job.jobId, { type: 'lifecycle', state: 'completed' })
}

/** Seed a running shell `process` job directly on the shared registry. */
function seedRunningProcessJob(
  owner: BackgroundAgentJobOwner,
  label: string,
): void {
  const job = jobRegistry.create({ kind: 'process', label, owner })
  jobRegistry.start(job.jobId)
}

/** Read the single json part of a tool handler output. */
function readJsonToolValue(output: unknown): Record<string, unknown> {
  const part = Array.isArray(output) ? output[0] : output
  return (part as { value: Record<string, unknown> }).value
}

describe('background-agent-jobs registry', () => {
  beforeEach(() => {
    __clearBackgroundAgentJobsForTest()
  })

  afterAll(() => {
    __clearBackgroundAgentJobsForTest()
  })

  test('B02 fulfilled failed/cancelled receipts settle the job truthfully and retain evidence', async () => {
    for (const termination of [
      'failed',
      'cancelled',
      'budget_exhausted',
      'step_exhausted',
      'completed',
    ] as const) {
      const child = getInitialSessionState(mockFileContext).mainAgentState
      child.runOutcome = {
        termination,
        cause: {
          code: 'fixture-termination',
          message: `fixture ${termination}`,
        },
      }
      child.output = { summary: 'fixture returned' }
      const receipt = buildRuntimeAgentReceipt({
        agentId: child.agentId,
        agentType: 'fixture',
        agentState: child,
        output: child.output,
      })
      const result = { agentReceipt: receipt, output: receipt.output }
      const job = allocateBackgroundAgentJob({
        agentType: 'fixture',
        agentName: 'Fixture',
      })
      await settleBackgroundAgentJob(job, result)
      expect(job.status).toBe(
        termination === 'completed'
          ? 'completed'
          : termination === 'cancelled'
            ? 'cancelled'
            : 'error',
      )
      expect(job.result).toEqual(result)
      expect(getBackgroundAgentJobCore(job.jobId)?.result).toEqual(result)
    }
  })

  test('B02 a completed run with rejected task acceptance remains a completed job', async () => {
    const child = getInitialSessionState(mockFileContext).mainAgentState
    child.runOutcome = { termination: 'completed' }
    child.taskAcceptance = {
      status: 'rejected',
      oracle: 'fixture-oracle',
      scope: 'fixture-task',
      basis: 'fixture-result',
    }
    child.output = { summary: 'fixture task rejected', status: 'failed' }
    const receipt = buildRuntimeAgentReceipt({
      agentId: child.agentId,
      agentType: 'fixture',
      agentState: child,
      output: child.output,
    })
    const job = allocateBackgroundAgentJob({
      agentType: 'fixture',
      agentName: 'Fixture',
    })
    await settleBackgroundAgentJob(job, { agentReceipt: receipt })
    expect(receipt.status).toBe('failed')
    expect(job.status).toBe('completed')
    expect((job.result as any).agentReceipt.taskAcceptance.status).toBe(
      'rejected',
    )
  })

  test('allocateBackgroundAgentJob creates a running job with a unique id', () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    expect(job.jobId).toMatch(/^bg-agent-/)
    expect(job.status).toBe('running')
    expect(job.agentType).toBe('basher')
    expect(job.agentName).toBe('Basher')
    expect(job.chunks).toEqual([])
    expect(job.readOffset).toBe(0)
  })

  test('allocateBackgroundAgentJob produces distinct ids across calls', () => {
    const a = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    const b = allocateBackgroundAgentJob({
      agentType: 'file-picker',
      agentName: 'File Picker',
    })
    expect(a.jobId).not.toBe(b.jobId)
  })

  test('preflights a background batch atomically against the per-root limit', () => {
    const owner = {
      clientSessionId: 'session',
      rootRunId: 'root',
      parentRunId: 'parent',
      parentAgentId: 'agent',
      userInputId: 'input',
    }
    for (let index = 0; index < 7; index++) {
      allocateBackgroundAgentJob({
        agentType: 'researcher',
        agentName: `Researcher ${index}`,
        owner,
      })
    }

    expect(() =>
      assertBackgroundAgentCapacity({ additional: 2, owner }),
    ).toThrow('concurrency limit reached for this run (8)')
    expect(() =>
      assertBackgroundAgentCapacity({ additional: 1, owner }),
    ).not.toThrow()
  })

  test('allocateBackgroundAgentJobBatch claims capacity atomically and launches nothing when over the limit', () => {
    const owner = {
      clientSessionId: 'session-batch-overflow',
      rootRunId: 'root-batch-overflow',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-batch-overflow',
    }
    for (let index = 0; index < 7; index++) {
      allocateBackgroundAgentJob({
        agentType: 'researcher',
        agentName: `Researcher ${index}`,
        owner,
      })
    }
    const runningBefore = listRunningBackgroundAgentJobs(owner).length
    expect(runningBefore).toBe(7)

    // ONE capacity claim covers the whole batch: 7 + 2 > 8, so the batch is
    // rejected before any record exists — no partial launch.
    expect(() =>
      allocateBackgroundAgentJobBatch({
        agents: [
          { agentType: 'researcher', agentName: 'Researcher 7' },
          { agentType: 'researcher', agentName: 'Researcher 8' },
        ],
        owner,
      }),
    ).toThrow('concurrency limit reached for this run (8)')

    expect(listRunningBackgroundAgentJobs(owner).length).toBe(runningBefore)
  })

  test('allocateBackgroundAgentJobBatch pre-allocates one distinct id per requested agent', () => {
    const owner = {
      clientSessionId: 'session-batch',
      rootRunId: 'root-batch',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-batch',
    }
    const agents = [
      { agentType: 'basher', agentName: 'Basher' },
      { agentType: 'file-picker', agentName: 'File Picker' },
      { agentType: 'reviewer', agentName: 'Reviewer' },
    ]

    const jobs = allocateBackgroundAgentJobBatch({ agents, owner })

    expect(jobs.length).toBe(3)
    const ids = jobs.map((job) => job.jobId)
    expect(new Set(ids).size).toBe(3)
    for (const job of jobs) {
      expect(job.jobId).toMatch(/^bg-agent-/)
      expect(job.status).toBe('running')
      // Every id resolves and can buffer chunks before any promise attaches.
      expect(getBackgroundAgentJob(job.jobId)).toBe(job)
      expect(job.chunks).toEqual([])
      expect(job.readOffset).toBe(0)
    }
    expect(
      jobs.map((job) => ({
        agentType: job.agentType,
        agentName: job.agentName,
      })),
    ).toEqual(agents)
    expect(listRunningBackgroundAgentJobs(owner).length).toBe(3)
  })

  test('getBackgroundAgentJob returns the job for a known id', () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    expect(getBackgroundAgentJob(job.jobId)).toBe(job)
  })

  test('getBackgroundAgentJob returns undefined for unknown id', () => {
    expect(getBackgroundAgentJob('bg-agent-does-not-exist')).toBeUndefined()
  })

  test('attachBackgroundAgentPromise transitions to completed on resolve', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    attachBackgroundAgentPromise(job, Promise.resolve({ output: 'done' }))
    // Microtasks run on await.
    await Promise.resolve()
    await Promise.resolve()
    expect(job.status).toBe('completed')
    expect(job.result).toEqual({ output: 'done' })
  })

  test('attachBackgroundAgentPromise transitions to error on reject', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    attachBackgroundAgentPromise(job, Promise.reject(new Error('boom')))
    await Promise.resolve()
    await Promise.resolve()
    expect(job.status).toBe('error')
    expect(job.error).toBe('boom')
  })

  test('attachBackgroundAgentPromise normalizes non-Error rejections', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    attachBackgroundAgentPromise(job, Promise.reject('string reason'))
    await Promise.resolve()
    await Promise.resolve()
    expect(job.status).toBe('error')
    expect(job.error).toBe('string reason')
  })

  test('registerBackgroundAgentJob combines allocation + attachment', async () => {
    const job = registerBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      promise: Promise.resolve(42),
    })
    expect(job.status).toBe('running')
    await Promise.resolve()
    await Promise.resolve()
    expect(job.status).toBe('completed')
    expect(job.result).toBe(42)
  })

  test('appendBackgroundAgentChunk buffers chunks in arrival order', () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: 'first',
      timestamp: 1000,
    })
    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: 'second',
      timestamp: 1001,
    })
    expect(job.chunks.length).toBe(2)
    expect(job.chunks[0]!.payload).toBe('first')
    expect(job.chunks[1]!.payload).toBe('second')
  })

  test('appendBackgroundAgentChunk is a no-op for unknown jobId', () => {
    expect(() =>
      appendBackgroundAgentChunk('bg-agent-unknown', {
        type: 'text',
        payload: 'x',
        timestamp: 1,
      }),
    ).not.toThrow()
  })

  test('emitBackgroundAgentStatus folds bounded milestone into snapshot and wait predicate can match it', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    attachBackgroundAgentPromise(job, new Promise(() => {}))
    const cursor = snapshotBackgroundAgentJob(job.jobId, 0)?.nextCursor ?? 0
    emitBackgroundAgentStatus(job.jobId, 'tool:read')
    const snapshot = snapshotBackgroundAgentJob(job.jobId, cursor)
    expect(snapshot).toBeDefined()
    const statusEvents = (snapshot?.events ?? []).filter(
      (event) => event.payload.type === 'status',
    )
    expect(statusEvents).toHaveLength(1)
    expect(statusEvents[0]?.payload).toMatchObject({
      type: 'status',
      message: 'tool:read',
    })
    // A small-enum wait predicate matches without scanning full JSON dumps.
    const waited = await waitForBackgroundAgentJob(job.jobId, {
      cursor,
      predicate: (event) =>
        event.payload.type === 'status' &&
        (event.payload.message ?? '').includes('tool:read'),
      timeoutMs: 1000,
    })
    expect(waited?.matched?.payload).toMatchObject({
      type: 'status',
      message: 'tool:read',
    })
    // Unknown job is a no-op (core returns undefined) and never throws.
    expect(() =>
      emitBackgroundAgentStatus('bg-agent-unknown', 'tool:read'),
    ).not.toThrow()
    // Messages are bounded to 500 chars.
    emitBackgroundAgentStatus(job.jobId, 'x'.repeat(600))
    const bounded = snapshotBackgroundAgentJob(
      job.jobId,
      snapshot?.nextCursor ?? cursor,
    )?.events.find((event) => event.payload.type === 'status')
    expect(
      (bounded?.payload as { message?: string } | undefined)?.message?.length,
    ).toBe(500)
  })

  test('readNewBackgroundAgentChunks returns only unconsumed chunks and advances offset', () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    for (let i = 0; i < 5; i++) {
      appendBackgroundAgentChunk(job.jobId, {
        type: 'text',
        payload: `chunk-${i}`,
        timestamp: i,
      })
    }
    const first = readNewBackgroundAgentChunks(job)
    expect(first.length).toBe(5)
    expect(first.map((c) => c.payload)).toEqual([
      'chunk-0',
      'chunk-1',
      'chunk-2',
      'chunk-3',
      'chunk-4',
    ])
    expect(job.readOffset).toBe(5)

    // A second read immediately after returns nothing new.
    const second = readNewBackgroundAgentChunks(job)
    expect(second).toEqual([])

    // After appending more, a third read returns only the new chunks.
    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: 'chunk-5',
      timestamp: 5,
    })
    const third = readNewBackgroundAgentChunks(job)
    expect(third.length).toBe(1)
    expect(third[0]!.payload).toBe('chunk-5')
  })

  test('appendBackgroundAgentChunk evicts oldest entries past the ring buffer bound', () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    // MAX_BUFFERED_CHUNKS is 200; push well past it.
    for (let i = 0; i < 210; i++) {
      appendBackgroundAgentChunk(job.jobId, {
        type: 'text',
        payload: i,
        timestamp: i,
      })
    }
    // Buffer should be bounded to ~200 (eviction keeps it from growing).
    expect(job.chunks.length).toBeLessThanOrEqual(200)
    // The oldest chunks should have been evicted; readOffset is adjusted to
    // stay valid so a poll returns only the surviving unconsumed chunks.
    expect(job.readOffset).toBeGreaterThanOrEqual(0)
    const polled = readNewBackgroundAgentChunks(job)
    expect(polled.length).toBe(job.chunks.length)
    expect(takeDroppedBackgroundAgentChunkCount(job)).toBe(10)
    expect(takeDroppedBackgroundAgentChunkCount(job)).toBe(0)
  })

  test('bounds chunks by UTF-8 bytes rather than JavaScript character count', () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: '🙂'.repeat(20_000),
      timestamp: 1,
    })

    expect(job.chunks[0]?.payload).toMatchObject({
      truncated: true,
      originalBytes: 80_002,
    })
    expect(
      Buffer.byteLength(JSON.stringify(job.chunks[0]?.payload), 'utf8'),
    ).toBeLessThanOrEqual(64 * 1024)
  })

  test('caps consumer cursor count and clamps oversized cursors', () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: 'first',
      timestamp: 1,
    })

    for (let index = 0; index < 40; index++) {
      readBackgroundAgentChunks({
        job,
        consumerId: `consumer-${index}`,
        cursor: index === 39 ? Number.MAX_SAFE_INTEGER : undefined,
      })
    }
    expect(job.consumerCursors.size).toBeLessThanOrEqual(32)

    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: 'second',
      timestamp: 2,
    })
    const next = readBackgroundAgentChunks({
      job,
      consumerId: 'consumer-39',
    })
    expect(next.chunks.map((chunk) => chunk.payload)).toEqual(['second'])
    expect(next.nextCursor).toBe(2)
  })

  test('tracks ownership and enforces the per-root running quota', () => {
    const owner = {
      clientSessionId: 'session-1',
      rootRunId: 'root-1',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-1',
    }
    const jobs = Array.from({ length: 8 }, (_, index) =>
      allocateBackgroundAgentJob({
        agentType: 'basher',
        agentName: `Basher ${index}`,
        owner,
      }),
    )

    expect(backgroundAgentJobOwnedBy(jobs[0], owner)).toBe(true)
    expect(
      backgroundAgentJobOwnedBy(jobs[0], {
        clientSessionId: owner.clientSessionId,
        rootRunId: 'another-root',
      }),
    ).toBe(false)
    expect(() =>
      allocateBackgroundAgentJob({
        agentType: 'basher',
        agentName: 'One too many',
        owner,
      }),
    ).toThrow('concurrency limit reached for this run (8)')
  })

  test('assertBackgroundAgentJobOwned returns the core tri-state for a settled job', async () => {
    const owner = {
      clientSessionId: 'session-settled',
      rootRunId: 'root-settled',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-settled',
    }
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner,
    })
    await settleBackgroundAgentJob(job, { output: 'settled' })
    expect(job.status).toBe('completed')

    expect(assertBackgroundAgentJobOwned(job.jobId, owner).ok).toBe(true)
    expect(getBackgroundAgentJob(job.jobId)?.result).toEqual({
      output: 'settled',
    })
    expect(
      assertBackgroundAgentJobOwned(job.jobId, {
        clientSessionId: owner.clientSessionId,
        rootRunId: 'another-root',
      }),
    ).toMatchObject({ ok: false, reason: 'foreign' })

    // Only an id the core itself no longer knows about is not_found.
    expect(
      assertBackgroundAgentJobOwned('bg-agent-job-never-allocated', owner),
    ).toMatchObject({ ok: false, reason: 'not_found' })
  })

  test('a count-cap-evicted settled job stays owned and still reports its core state and result', async () => {
    const owner = {
      clientSessionId: 'session-evicted',
      rootRunId: 'root-evicted',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-evicted',
    }
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner,
    })
    await settleBackgroundAgentJob(job, { output: 'survives-eviction' })

    await fillPastBackgroundAgentJobCountCap(owner)

    // The oldest settled adapter view was evicted by the count cap...
    expect(getBackgroundAgentJob(job.jobId)).toBeUndefined()
    // ...but the core record is the durable home of both the lifecycle state
    // and the settled result, so a parent polling after eviction is still
    // authorized and still sees the child's result.
    expect(assertBackgroundAgentJobOwned(job.jobId, owner).ok).toBe(true)
    const coreJob = getBackgroundAgentJobCore(job.jobId)
    expect(coreJob?.state).toBe('completed')
    expect(coreJob?.result).toEqual({ output: 'survives-eviction' })
  })

  test('the count-cap sweep never evicts a non-terminal job, so it stays cancellable', async () => {
    const owner = {
      clientSessionId: 'session-cancellable',
      rootRunId: 'root-cancellable',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-cancellable',
    }
    const running = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner,
    })
    // A coroutine that never settles keeps the core state non-terminal.
    attachBackgroundAgentPromise(running, new Promise(() => {}))

    await fillPastBackgroundAgentJobCountCap(owner)

    // The view owns this job's AbortController, so the sweep must keep it...
    expect(getBackgroundAgentJob(running.jobId)).toBe(running)
    expect(running.status).toBe('running')
    // ...and cancellation can still reach the coroutine.
    expect(cancelBackgroundAgentJob(running.jobId)).toEqual({
      cancelled: true,
      status: 'cancelled',
    })
    expect(running.abortController.signal.aborted).toBe(true)
  })

  test('cancelBackgroundAgentJob aborts a running coroutine and preserves cancelled status', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    let rejectPromise!: (reason: unknown) => void
    attachBackgroundAgentPromise(
      job,
      new Promise((_resolve, reject) => {
        rejectPromise = reject
      }),
    )
    const result = cancelBackgroundAgentJob(job.jobId)
    expect(result).toEqual({ cancelled: true, status: 'cancelled' })
    expect(job.abortController.signal.aborted).toBe(true)
    rejectPromise(new Error('aborted'))
    await Promise.resolve()
    expect(job.status).toBe('cancelled')
  })

  test('a pre-allocated jobId is available before the promise attaches', () => {
    // Validates the temporal-dead-zone fix: the chunk handler can reference
    // job.jobId synchronously before attachBackgroundAgentPromise is called.
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    const capturedId = job.jobId
    // Simulate a synchronous onResponseChunk firing before the promise exists.
    appendBackgroundAgentChunk(capturedId, {
      type: 'text',
      payload: 'early',
      timestamp: 0,
    })
    // Now attach the coroutine.
    attachBackgroundAgentPromise(job, Promise.resolve('ok'))
    expect(job.chunks.length).toBe(1)
    expect(job.chunks[0]!.payload).toBe('early')
  })

  test('reconcileInterruptedBackgroundAgentIntents only reconciles running intents whose job is gone', () => {
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    const live = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    mainAgentState.backgroundAgentJobs = [
      {
        jobId: live.jobId,
        agentType: 'basher',
        status: 'running',
        startedAt: live.startedAt,
      },
      {
        jobId: 'bg-agent-job-gone',
        agentType: 'researcher',
        status: 'running',
        startedAt: 1,
      },
      {
        jobId: 'bg-agent-job-already-settled',
        agentType: 'researcher',
        status: 'completed',
        startedAt: 2,
        completedAt: 3,
      },
    ]

    reconcileInterruptedBackgroundAgentIntents(mainAgentState)
    // Idempotent: a second pass within the same turn changes nothing.
    reconcileInterruptedBackgroundAgentIntents(mainAgentState)

    const intents = mainAgentState.backgroundAgentJobs!
    // Intents are reconciled, never dropped.
    expect(intents).toHaveLength(3)
    expect(intents[0]!.status).toBe('running')
    expect(intents[1]).toMatchObject({
      status: 'interrupted',
      error: INTERRUPTED_INTENT_MESSAGE,
    })
    expect(typeof intents[1]!.completedAt).toBe('number')
    expect(intents[2]).toMatchObject({ status: 'completed', completedAt: 3 })
  })

  test('shell process jobs do not consume the background-agent concurrency budget', () => {
    const owner = {
      clientSessionId: 'session-kinds',
      rootRunId: 'root-kinds',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-kinds',
    }
    // Dev servers / watchers / tails share the process-wide registry. They are
    // bounded separately, so they must not fill the background-AGENT quotas
    // (8 per root, 32 total) and block every background agent spawn for a run.
    for (let index = 0; index < 40; index++) {
      seedRunningProcessJob(owner, `dev-server-${index}`)
    }

    expect(() =>
      assertBackgroundAgentCapacity({ additional: 1, owner }),
    ).not.toThrow()
    expect(listRunningBackgroundAgentJobs(owner)).toEqual([])

    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner,
    })
    expect(listRunningBackgroundAgentJobs(owner).map((j) => j.jobId)).toEqual([
      job.jobId,
    ])
  })

  test('the view count cap is evaluated over adapter views, not the whole registry', async () => {
    const owner = {
      clientSessionId: 'session-view-cap',
      rootRunId: 'root-view-cap',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-view-cap',
    }
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner,
    })
    await settleBackgroundAgentJob(job, { output: 'kept' })

    // Far more process jobs than the 100-view bound: counting them would evict
    // this settled agent view even though the adapter retains only one.
    for (let index = 0; index < 120; index++) {
      seedSettledProcessJob(owner, `tail-${index}`)
    }

    expect(getBackgroundAgentJob(job.jobId)).toBe(job)
    expect(getBackgroundAgentJob(job.jobId)?.result).toEqual({ output: 'kept' })
  })

  test('cancelBackgroundAgentJob is an idempotent no-op for an already-settled job', async () => {
    const owner = {
      clientSessionId: 'session-idempotent-cancel',
      rootRunId: 'root-idempotent-cancel',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-idempotent-cancel',
    }
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner,
    })
    await settleBackgroundAgentJob(job, { output: 'settled' })

    // Not an error: the caller's poll must still be able to report the settled
    // state/events/result instead of an error-only payload.
    expect(cancelBackgroundAgentJob(job.jobId)).toEqual({
      cancelled: false,
      status: 'completed',
    })

    await fillPastBackgroundAgentJobCountCap(owner)
    expect(getBackgroundAgentJob(job.jobId)).toBeUndefined()
    // Only SETTLED views are ever evicted, so a view-less known id is settled
    // work — reporting not_found here would contradict that invariant.
    expect(cancelBackgroundAgentJob(job.jobId)).toEqual({
      cancelled: false,
      status: 'completed',
    })
    expect(cancelBackgroundAgentJob('bg-agent-job-never-allocated')).toEqual({
      errorMessage:
        'No background agent job found with id "bg-agent-job-never-allocated".',
    })
  })

  test('abandonPreLaunchBackgroundAgentJob releases a stranded pre-launch job', () => {
    const owner = {
      clientSessionId: 'session-abandon',
      rootRunId: 'root-abandon',
      parentRunId: 'parent-run',
      parentAgentId: 'parent-agent',
      userInputId: 'input-abandon',
    }
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner,
    })
    const reason = 'spawn failed before launch'
    abandonPreLaunchBackgroundAgentJob(job, reason)

    expect(getBackgroundAgentJob(job.jobId)).toBeUndefined()
    expect(getBackgroundAgentJobCore(job.jobId)?.state).toBe('error')
    expect(getBackgroundAgentJobCore(job.jobId)?.error).toBe(reason)
    expect(listRunningBackgroundAgentJobs(owner)).toEqual([])
    expect(() =>
      assertBackgroundAgentCapacity({ additional: 1, owner }),
    ).not.toThrow()
  })

  test('backgroundAgentJobWasCancelled distinguishes explicit cancel from running', () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    attachBackgroundAgentPromise(job, new Promise(() => {}))
    expect(backgroundAgentJobWasCancelled(job)).toBe(false)

    expect(cancelBackgroundAgentJob(job.jobId)).toEqual({
      cancelled: true,
      status: 'cancelled',
    })
    expect(backgroundAgentJobWasCancelled(job)).toBe(true)

    const fresh = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
    })
    attachBackgroundAgentPromise(fresh, new Promise(() => {}))
    expect(backgroundAgentJobWasCancelled(fresh)).toBe(false)
  })
})

describe('check_background_agent join semantics', () => {
  test('emits the same paged lifecycle and result shape the transcript consumes', async () => {
    for (const [end, state] of [
      ['partial', 'completed'], ['failed', 'error'], ['cancelled', 'cancelled'],
    ] as const) {
      const { jobId, running, settled } = await captureBackgroundAgentPoll(end)
      const early = readJsonToolValue(running)
      const terminal = readJsonToolValue(settled)
      expect(early).toMatchObject({ jobId, state: 'running' })
      expect(terminal).toMatchObject({ jobId, state })
      expect(terminal.nextCursor as number).toBeGreaterThan(early.nextCursor as number)
      expect(terminal.events).toContainEqual(expect.objectContaining({
        payload: { type: 'agent_chunk', chunkType: 'text', data: 'late output' },
      }))
      if (end === 'partial') expect(terminal.result).toMatchObject({ agentReceipt: { status: 'partial' } })
      else expect(terminal.error).toEqual(expect.any(String))
    }
  })
  const POLL_OWNER: BackgroundAgentJobOwner = {
    clientSessionId: 'session-poll',
    // handleCheckBackgroundAgent derives rootRunId from the agent state, whose
    // initial shape has no ancestors/runId, so it resolves to the agent id.
    rootRunId: 'main-agent',
    parentRunId: 'main-agent',
    parentAgentId: 'main-agent',
    userInputId: 'input-poll',
  }

  /** The generic not-found message the handler emits (shared by M1-T7). */
  const jobNotFoundTemplate = (jobId: string): string =>
    `No background agent job found with id "${jobId}".`

  function startCheckBackgroundAgent(
    input: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    return handleCheckBackgroundAgent({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolName: 'check_background_agent',
        toolCallId: 'poll-background-agent',
        input,
      },
      agentState: mainAgentState,
      clientSessionId: POLL_OWNER.clientSessionId,
      signal: options.signal ?? new AbortController().signal,
    } as unknown as Parameters<typeof handleCheckBackgroundAgent>[0]).then(
      ({ output }) => readJsonToolValue(output),
    )
  }

  beforeEach(() => {
    __clearBackgroundAgentJobsForTest()
  })

  afterAll(() => {
    __clearBackgroundAgentJobsForTest()
  })

  afterEach(() => {
    mock.restore()
  })

  test('follow mode always resolves a finite deadline, capped at the documented maximum', () => {
    // `wait_for` with no timeout used to await the registry with NO deadline,
    // which could block the agent turn for the whole run.
    expect(
      resolveCheckBackgroundAgentWaitBounds({ waitFor: 'milestone' }),
    ).toEqual({
      follow: true,
      timeoutMs: DEFAULT_CHECK_BACKGROUND_AGENT_FOLLOW_TIMEOUT_MS,
    })
    // Poll mode (documented `timeout_seconds: 0`) still returns immediately.
    expect(
      resolveCheckBackgroundAgentWaitBounds({ timeoutSeconds: 0 }),
    ).toEqual({
      follow: false,
      timeoutMs: DEFAULT_CHECK_BACKGROUND_AGENT_FOLLOW_TIMEOUT_MS,
    })
    expect(
      resolveCheckBackgroundAgentWaitBounds({
        waitFor: 'milestone',
        timeoutSeconds: 0,
      }),
    ).toEqual({
      follow: false,
      timeoutMs: DEFAULT_CHECK_BACKGROUND_AGENT_FOLLOW_TIMEOUT_MS,
    })
    expect(
      resolveCheckBackgroundAgentWaitBounds({ timeoutSeconds: 5 }),
    ).toEqual({ follow: true, timeoutMs: 5_000 })
    // A non-finite or negative value is treated as omitted rather than as
    // "no deadline".
    for (const timeoutSeconds of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(
        resolveCheckBackgroundAgentWaitBounds({
          waitFor: 'milestone',
          timeoutSeconds,
        }),
      ).toEqual({
        follow: true,
        timeoutMs: DEFAULT_CHECK_BACKGROUND_AGENT_FOLLOW_TIMEOUT_MS,
      })
    }
    expect(
      resolveCheckBackgroundAgentWaitBounds({ timeoutSeconds: 100_000 }),
    ).toEqual({
      follow: true,
      timeoutMs: MAX_CHECK_BACKGROUND_AGENT_FOLLOW_TIMEOUT_MS,
    })
  })

  test('explicit zero timeout polls immediately even with a wait_for predicate', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    const result = await startCheckBackgroundAgent({
      jobId: job.jobId,
      wait_for: 'not-seen',
      timeout_seconds: 0,
    })
    expect(result.matched).toBe(false)
    expect(result.timedOut).toBeUndefined()
  }, 1000)

  test('a follow-mode wait without an explicit timeout still returns a bounded result', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    let settleCoroutine!: (value: unknown) => void
    attachBackgroundAgentPromise(
      job,
      new Promise((resolve) => {
        settleCoroutine = resolve
      }),
    )

    // No timeout_seconds: the handler must still hand the registry a deadline,
    // so this join resolves as soon as the job settles rather than hanging.
    const pending = startCheckBackgroundAgent({
      jobId: job.jobId,
      wait_for: 'never-appears',
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    settleCoroutine({ output: 'done' })

    expect(await pending).toMatchObject({
      jobId: job.jobId,
      state: 'completed',
      matched: false,
    })
  })

  test('an aborted turn settles a follow-mode wait instead of holding the turn open', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    attachBackgroundAgentPromise(job, new Promise(() => {}))
    const controller = new AbortController()

    const pending = startCheckBackgroundAgent(
      { jobId: job.jobId, wait_for: 'never-appears', timeout_seconds: 600 },
      { signal: controller.signal },
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()

    expect(await pending).toMatchObject({
      jobId: job.jobId,
      state: 'running',
      timedOut: true,
    })
  })

  test('a cursor past the latest sequence does not strand a follow-mode wait', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    let settleCoroutine!: (value: unknown) => void
    attachBackgroundAgentPromise(
      job,
      new Promise((resolve) => {
        settleCoroutine = resolve
      }),
    )

    // Unclamped, this cursor makes the terminal transition fail the
    // `sequence > cursor` test, so the wait could only end by timing out.
    const pending = startCheckBackgroundAgent({
      jobId: job.jobId,
      wait_for: 'never-appears',
      timeout_seconds: 5,
      cursor: 10_000,
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    settleCoroutine({ output: 'done' })

    const value = await pending
    // Events are lifecycle(queued)=1, lifecycle(running)=2, completed=3, so the
    // clamped wait reports the terminal sequence instead of the bogus cursor.
    expect(value).toMatchObject({
      jobId: job.jobId,
      state: 'completed',
      nextCursor: 3,
    })
    expect(value.timedOut).toBeUndefined()
  })

  test('a repeated cancel poll on a settled job still returns its state, events, and result', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: 'progress',
      timestamp: 1,
    })
    await settleBackgroundAgentJob(job, { output: 'settled' })

    const value = await startCheckBackgroundAgent({
      jobId: job.jobId,
      cancel: true,
    })

    expect(value).not.toHaveProperty('errorMessage')
    expect(value).toMatchObject({
      jobId: job.jobId,
      state: 'completed',
      result: { output: 'settled' },
    })
    expect(Array.isArray(value.events)).toBe(true)
    // A no-op cancel must not relabel an already-completed job as cancelled.
    expect(value.cancelled).toBeUndefined()
  })

  test('a cancel poll on a count-cap-evicted settled job reports the settled job instead of not_found', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    await settleBackgroundAgentJob(job, { output: 'survives-eviction' })
    await fillPastBackgroundAgentJobCountCap(POLL_OWNER)
    expect(getBackgroundAgentJob(job.jobId)).toBeUndefined()

    const value = await startCheckBackgroundAgent({
      jobId: job.jobId,
      cancel: true,
    })

    expect(value).not.toHaveProperty('errorMessage')
    expect(value).toMatchObject({
      jobId: job.jobId,
      state: 'completed',
      result: { output: 'survives-eviction' },
    })
  })

  test('reports not_found only for an id the core never knew', async () => {
    expect(
      await startCheckBackgroundAgent({
        jobId: 'bg-agent-job-never-allocated',
      }),
    ).toEqual({
      jobId: 'bg-agent-job-never-allocated',
      errorMessage:
        'No background agent job found with id "bg-agent-job-never-allocated".',
    })
  })

  test('cursorless polls return only chunks since the last poll', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    attachBackgroundAgentPromise(job, new Promise(() => {}))
    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: 'chunk-A',
      timestamp: 1,
    })

    const first = await startCheckBackgroundAgent({ jobId: job.jobId })
    expect(JSON.stringify(first.events)).toContain('chunk-A')
    expect(first.truncated).toBe(false)
    const firstCursor = first.nextCursor as number

    appendBackgroundAgentChunk(job.jobId, {
      type: 'text',
      payload: 'chunk-B',
      timestamp: 2,
    })

    const second = await startCheckBackgroundAgent({ jobId: job.jobId })
    expect(JSON.stringify(second.events)).toContain('chunk-B')
    expect(JSON.stringify(second.events)).not.toContain('chunk-A')
    expect(second.nextCursor as number).toBeGreaterThan(firstCursor)
    expect(second.truncated).toBe(false)
  })

  test('idle running poll sets stop_polling + hint; terminal poll sets do_not_repoll', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    attachBackgroundAgentPromise(job, new Promise(() => {}))
    await startCheckBackgroundAgent({ jobId: job.jobId })
    const idle = await startCheckBackgroundAgent({ jobId: job.jobId })
    expect(idle.state).toBe('running')
    expect(idle.events).toEqual([])
    expect(idle.stop_polling).toBe(true)
    expect(idle.hint).toBe(
      'No new events — do other work, do not re-poll for 30s',
    )
    expect(idle.do_not_repoll).toBeUndefined()
  })

  test('terminal poll sets do_not_repoll without stop_polling', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    await settleBackgroundAgentJob(job, { output: 'done' })
    const settled = await startCheckBackgroundAgent({ jobId: job.jobId })
    expect(settled.state).toBe('completed')
    expect(settled.do_not_repoll).toBe(true)
    expect(settled.stop_polling).toBeUndefined()
  })

  // M1-T7 boundary contract: the handler's CodebuffToolOutput is a 1-TUPLE of
  // json blocks. The pre-fix handler returned a bare {type:'json',value}
  // object through `as unknown as` casts, so output[0] was undefined
  // downstream and every check_background_agent result was unrenderable.
  test('handler output is a 1-tuple json block that validates against the tool output schema', async () => {
    const job = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: POLL_OWNER,
    })
    await settleBackgroundAgentJob(job, { output: 'done' })
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    const handlerResult = await handleCheckBackgroundAgent({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolName: 'check_background_agent',
        toolCallId: 'boundary-contract',
        input: { jobId: job.jobId },
      },
      agentState: mainAgentState,
      clientSessionId: POLL_OWNER.clientSessionId,
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof handleCheckBackgroundAgent>[0])

    // Shape: tuple of exactly one json block (the CRITICAL shape break).
    expect(Array.isArray(handlerResult.output)).toBe(true)
    expect(handlerResult.output).toHaveLength(1)
    expect(handlerResult.output[0]!.type).toBe('json')

    // Contract: the tuple validates against the declared outputSchema.
    const parsed = checkBackgroundAgentParams.outputSchema.safeParse(
      handlerResult.output,
    )
    expect(parsed.success).toBe(true)
  })

  // M1-T7 anti-enumeration: a FOREIGN job id must return the SAME generic
  // not-found payload as an unknown id, so a caller can never probe for other
  // sessions' background agent activity (ids are counter-ordered with modest
  // entropy — a distinguishable 'foreign' message would be an oracle).
  test('foreign job ids are indistinguishable from unknown ids', async () => {
    const foreignOwner: BackgroundAgentJobOwner = {
      clientSessionId: 'other-session',
      rootRunId: 'other-root',
      parentRunId: 'other-root',
      parentAgentId: 'other-agent',
      userInputId: 'other-input',
    }
    const foreignJob = allocateBackgroundAgentJob({
      agentType: 'basher',
      agentName: 'Basher',
      owner: foreignOwner,
    })
    attachBackgroundAgentPromise(foreignJob, new Promise(() => {}))

    const bogusValue = await startCheckBackgroundAgent({
      jobId: 'bg-agent-does-not-exist',
    })
    const foreignValue = await startCheckBackgroundAgent({
      jobId: foreignJob.jobId,
    })

    // Both return the SAME generic not-found template (only the caller-supplied
    // id is echoed, exactly as for a bogus id) — no 'foreign' distinction that
    // would leak the existence of another session's job.
    expect(bogusValue.errorMessage).toBe(
      jobNotFoundTemplate('bg-agent-does-not-exist'),
    )
    expect(foreignValue.errorMessage).toBe(
      jobNotFoundTemplate(foreignJob.jobId),
    )
    expect(String(foreignValue.errorMessage)).not.toContain('not owned')
  })
})

describe('spawn_agents background intent reconciliation', () => {
  let baseParams: ParamsExcluding<
    typeof handleSpawnAgents,
    'agentState' | 'agentTemplate' | 'localAgentTemplates' | 'toolCall'
  >

  const createMockAgent = (
    id: string,
    spawnableAgents: string[] = [],
  ): AgentTemplate => ({
    id,
    displayName: `Mock ${id}`,
    outputMode: 'last_message' as const,
    inputSchema: {
      prompt: z.string(),
    },
    spawnerPrompt: '',
    model: '',
    includeMessageHistory: true,
    inheritParentSystemPrompt: false,
    mcpServers: {},
    toolNames: [],
    spawnableAgents,
    systemPrompt: '',
    instructionsPrompt: '',
    stepPrompt: '',
  })

  beforeEach(() => {
    __clearBackgroundAgentJobsForTest()
    baseParams = {
      ...TEST_AGENT_RUNTIME_IMPL,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      previousToolCallFinished: Promise.resolve(),
      repoId: undefined,
      repoUrl: undefined,
      sendSubagentChunk: mock(() => {}),
      signal: new AbortController().signal,
      system: 'Test system prompt',
      userId: TEST_USER_ID,
      userInputId: 'test-input',
      writeToClient: () => {},
    }
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => ({
        agentState: {
          ...options.agentState,
          messageHistory: [assistantMessage('Mock agent response')],
        },
        output: {
          type: 'lastMessage',
          value: [assistantMessage('Mock agent response')],
        },
      }),
    )
  })

  afterAll(() => {
    __clearBackgroundAgentJobsForTest()
  })

  afterEach(() => {
    mock.restore()
  })

  test('a late refusal reports each accepted background ID and still runs joined siblings', async () => {
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    const started: string[] = []
    const events: BackgroundAgentLifecycle[] = []
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(async (options) => {
      started.push(options.prompt!)
      return { agentState: options.agentState, output: { type: 'lastMessage', value: [assistantMessage('done')] } }
    })
    const { output } = await handleSpawnAgents({
      ...baseParams,
      agentState: mainAgentState,
      agentTemplate: createMockAgent('parent', ['thinker']),
      localAgentTemplates: { thinker: createMockAgent('thinker') },
      backgroundAgentLifecycle(event) {
        if (event.state !== 'launched') return
        events.push(event)
        if (events.length === 2) throw new Error('durable reservation refused')
        return true
      },
      toolCall: {
        toolName: 'spawn_agents', toolCallId: 'admission-refusal', input: {
          agents: [
            { agent_type: 'thinker', prompt: 'first', background: true },
            { agent_type: 'thinker', prompt: 'refused', background: true },
            { agent_type: 'thinker', prompt: 'joined' },
          ],
        },
      },
    })
    const reports = (output[0] as any).value
    expect(reports[0].value).toMatchObject({ background: true, jobId: events[0]!.jobId, delivery: 'durable' })
    expect(reports[1].value).toEqual({ status: 'rejected', errorMessage: 'durable reservation refused' })
    expect(reports[2].agentReceipt.status).toBe('completed')
    expect(started).toEqual(['first', 'joined'])
    expect(getBackgroundAgentJob(events[1]!.jobId)).toBeUndefined()
    await getBackgroundAgentJob(events[0]!.jobId)!.promise
  })

  test('a supervised worker refuses only detached entries rather than valid joined siblings', async () => {
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    const nested = spyOn(runAgentStep, 'loopAgentSteps')
    const { output } = await handleSpawnAgents({
      ...baseParams,
      detachedAgentUnavailable: true,
      agentState: mainAgentState,
      agentTemplate: createMockAgent('parent', ['thinker']),
      localAgentTemplates: { thinker: createMockAgent('thinker') },
      toolCall: { toolName: 'spawn_agents', toolCallId: 'worker-mixed', input: { agents: [
        { agent_type: 'thinker', prompt: 'not independently owned', background: true },
        { agent_type: 'thinker', prompt: 'joined' },
      ] } },
    })
    const reports = (output[0] as any).value
    expect(reports[0].value).toMatchObject({ status: 'rejected', errorMessage: expect.stringContaining('supervised worker') })
    expect(reports[1].agentReceipt.status).toBe('completed')
    expect(nested).toHaveBeenCalledTimes(1)
    expect(mainAgentState.backgroundAgentJobs).toHaveLength(0)
  })

  test('cancellation accepted before the cutoff wins over a late successful execution response', async () => {
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    const barrier = Promise.withResolvers<void>()
    const done = Promise.withResolvers<AgentEnvelope>()
    let launched: BackgroundAgentLifecycle | undefined
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(async (options) => {
      await barrier.promise
      options.agentState.runOutcome = { termination: 'completed' }
      return { agentState: options.agentState, output: { type: 'lastMessage', value: [assistantMessage('work raced cancellation')] } }
    })
    try {
      const { output } = await handleSpawnAgents({
        ...baseParams,
        agentState: mainAgentState,
        agentTemplate: createMockAgent('parent', ['thinker']),
        localAgentTemplates: { thinker: createMockAgent('thinker') },
        backgroundAgentLifecycle(event) {
          if (event.state === 'launched') { launched = event; return false }
          done.resolve(event.outcome!)
          return undefined
        },
        toolCall: { toolName: 'spawn_agents', toolCallId: 'early-cancel', input: { agents: [
          { agent_type: 'thinker', prompt: 'races cancel', background: true },
        ] } },
      })
      expect((output[0] as any).value[0].value.delivery).toBe('live-only')
      const job = getBackgroundAgentJob(launched!.jobId)!
      expect(launched!.cancel?.()).toBe('requested')
      expect(job.abortController.signal.aborted).toBe(true)
      expect(job.status).toBe('running')
      expect(launched!.cancel?.()).toBe('too-late')
      barrier.resolve()
      expect((await done.promise).completion).toMatchObject({ status: 'cancelled', termination: 'cancelled' })
      expect(job.status).toBe('cancelled')
      expect(mainAgentState.backgroundAgentJobs?.[0]?.receipt?.status).toBe('cancelled')
      expect(getBackgroundAgentJobCore(job.jobId)?.result).toMatchObject({ agentReceipt: { status: 'cancelled' } })
    } finally {
      barrier.resolve()
    }
  })

  test('inline and supervised exhaustion publish the same typed partial outcomes', async () => {
    for (const supervised of [false, true]) {
      for (const termination of ['step_exhausted', 'budget_exhausted'] as const) {
        const { mainAgentState } = getInitialSessionState(mockFileContext)
        const runOutcome = { termination, cause: { code: termination, message: `fixture ${termination}` } }
        const answer = { type: 'lastMessage' as const, value: [assistantMessage('partial work')] }
        const done = Promise.withResolvers<AgentEnvelope>()
        spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(async (options) => {
          options.agentState.runOutcome = runOutcome
          return { agentState: options.agentState, output: answer }
        })
        await handleSpawnAgents({
          ...baseParams,
          processSupervision: supervised,
          spawnSupervised: async () => ({
            outcome: 'ok', exitCode: 0, durationMs: 1, stdoutBytes: 0, killed: false, stderrTail: '',
            receipt: {
              ...buildRuntimeAgentReceipt({ agentType: 'thinker', agentId: 'fixture-supervised-child', output: answer }),
              // Simulate a worker with an older generic failure projection.
              runOutcome, status: 'failed',
            },
          }),
          agentState: mainAgentState,
          agentTemplate: createMockAgent('parent', ['thinker']),
          localAgentTemplates: { thinker: createMockAgent('thinker') },
          backgroundAgentLifecycle(event) {
            if (event.state === 'launched') return false
            done.resolve(event.outcome!)
            return undefined
          },
          toolCall: { toolName: 'spawn_agents', toolCallId: 'exhausted', input: { agents: [
            { agent_type: 'thinker', prompt: 'report useful unfinished work', background: true },
          ] } },
        })
        const outcome = await done.promise
        const intent = mainAgentState.backgroundAgentJobs![0]!
        expect(outcome.completion).toEqual({ jobId: intent.jobId, status: 'partial', termination })
        expect(outcome.text).toContain(runOutcome.cause.message)
        expect(intent.receipt).toMatchObject({ status: 'partial', runOutcome })
      }
    }
  })

  test('cleanup-unconfirmed is reported immediately while the original lease remains quarantined', async () => {
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    const done = Promise.withResolvers<AgentEnvelope>()
    const cleanup = Promise.withResolvers<void>()
    const journal = createRunJournal({ path: ':memory:' })
    mainAgentState.runId = 'p33-cleanup-parent'
    let custody: Promise<unknown> | undefined
    try {
      await handleSpawnAgents({
        ...baseParams,
        processSupervision: true,
        spawnSupervised: async () => ({
          outcome: 'crashed', exitCode: null, durationMs: 1, stdoutBytes: 0, killed: true, stderrTail: '',
          cleanup: {
            attemptId: 'attempt', scopeId: 'scope', status: 'unknown', selectedTier: 'posix-owned-group',
            observedTier: 'posix-owned-group', satisfiesSelectedTier: false, trigger: 'normal-leader-exit',
            originalDeadline: { kind: 'unbounded', limitId: 'scope' }, firstStopAtMs: 0, killAtMs: 1, observeUntilMs: 2,
            signals: [], finalObservation: {
              sampledAtMs: 2, clockDomainId: 'fixture', leader: 'exited-reaped', scopePresence: 'unknown',
              members: [], membershipComplete: false, identity: 'verified',
              streams: { stdin: 'closed', stdout: 'drained', stderr: 'drained' },
            },
            output: { stdoutSeenBytes: 0, stderrSeenBytes: 0, retainedBytes: 0, droppedBytes: 0, complete: true },
            cleanupAuthorityRetained: true, selectedLimitSatisfied: false,
          },
          whenCleanupConfirmed: cleanup.promise,
        }),
        agentState: mainAgentState,
        agentTemplate: createMockAgent('parent', ['thinker']),
        localAgentTemplates: { thinker: createMockAgent('thinker') },
        workspacePathLeaseOptions: { scheduleHeartbeat: () => () => {} },
        journalWriter: journal,
        journalReader: journal,
        retainDetachedAgent: (settled) => { custody = settled },
        backgroundAgentLifecycle(event) {
          if (event.state === 'launched') return false
          done.resolve(event.outcome!)
          return undefined
        },
        toolCall: { toolName: 'spawn_agents', toolCallId: 'unconfirmed-cleanup', input: { agents: [
          { agent_type: 'thinker', prompt: 'quarantine required', background: true, handoff: {
            schemaVersion: 1, taskId: 'quarantine-fixture', role: 'thinker', objective: 'Exercise cleanup quarantine',
            requirements: [], acceptanceCriteria: [], context: [], nonGoals: [], findings: [],
            permissions: { readablePaths: [], writablePaths: ['src/cleanup-quarantine.ts'], allowedTools: [] },
          } },
        ] } },
      })
      const outcome = await done.promise
      expect(outcome.completion).toMatchObject({ status: 'cleanup-unconfirmed', termination: 'cleanup_failure', settlementPersistence: { status: 'confirmed' } })
      expect(outcome.text).toContain('recovery is required')
      expect(custody).toBeDefined()
      expect(await Promise.race([custody!.then(() => 'released'), Bun.sleep(1_750).then(() => 'held')])).toBe('released')
      expect(await Promise.race([journal.close().then(() => 'closed'), Bun.sleep(1_750).then(() => 'held')])).toBe('closed')
      expect(mainAgentState.workspacePathLeases?.[0]?.status).toBe('active')
      expect(mainAgentState.backgroundAgentJobs?.[0]?.receipt?.runOutcome).toMatchObject({ termination: 'cleanup_failure' })
    } finally {
      cleanup.resolve()
      await journal.close()
    }
    expect(mainAgentState.workspacePathLeases?.[0]?.status).toBe('released')
  })

  test('B02 real failed/cancelled child runs survive foreground and background fulfilled settlement', async () => {
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(realLoopAgentSteps)
    for (const background of [false, true]) {
      for (const termination of ['failed', 'cancelled'] as const) {
        const parentAgent = createMockAgent('parent', ['file-picker'])
        const childAgent = createMockAgent('file-picker')
        childAgent.handleSteps =
          termination === 'failed'
            ? function* () {
                throw new Error('fixture fatal child')
              }
            : function* () {
                yield { type: 'GENERATE_N', n: 2 }
              }
        const { mainAgentState } = getInitialSessionState(mockFileContext)
        const deps = createTestAgentRuntimeParams()
        const { output } = await handleSpawnAgents({
          ...baseParams,
          ...deps,
          promptAiSdk: async () => promptAborted('fixture child cancellation'),
          agentState: mainAgentState,
          agentTemplate: parentAgent,
          localAgentTemplates: { 'file-picker': childAgent },
          toolCall: {
            toolName: 'spawn_agents',
            toolCallId: `fixture-${background}-${termination}`,
            input: {
              agents: [
                { agent_type: 'file-picker', prompt: 'fixture', background },
              ],
            },
          },
        })
        const reports = (output[0] as any).value
        if (background) {
          const intent = mainAgentState.backgroundAgentJobs![0]!
          const job = getBackgroundAgentJob(intent.jobId)!
          await job.promise
          await Promise.resolve()
          expect(intent.status).toBe(
            termination === 'cancelled' ? 'cancelled' : 'error',
          )
          expect(job.status).toBe(
            termination === 'cancelled' ? 'cancelled' : 'error',
          )
          expect(intent.receipt?.runOutcome?.termination).toBe(termination)
          expect((job.result as any).agentReceipt.runOutcome.termination).toBe(
            termination,
          )
        } else {
          expect(reports[0].agentReceipt.runOutcome.termination).toBe(
            termination,
          )
          expect(reports[0].agentReceipt.status).toBe(termination)
        }
        expect(mainAgentState.discoveryCoverage?.shards).toHaveLength(1)
        expect(mainAgentState.discoveryCoverage?.shards[0]?.status).toBe(
          'failed',
        )
      }
    }
  })

  test('a background spawn succeeds when the parent still lists running intents whose jobs are gone', async () => {
    const parentAgent = createMockAgent('parent', ['thinker'])
    const childAgent = createMockAgent('thinker')
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    // The whole per-root background budget is consumed by intents whose jobs no
    // longer exist (settled + count-cap evicted, or from a previous session).
    mainAgentState.backgroundAgentJobs = Array.from(
      { length: 8 },
      (_, index) => ({
        jobId: `bg-agent-job-gone-${index}`,
        agentType: 'researcher',
        status: 'running' as const,
        startedAt: index,
      }),
    )

    const { output } = await handleSpawnAgents({
      ...baseParams,
      agentState: mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { thinker: childAgent },
      toolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-background-after-eviction',
        input: {
          agents: [
            { agent_type: 'thinker', prompt: 'background', background: true },
          ],
        },
      },
    })

    const intents = mainAgentState.backgroundAgentJobs ?? []
    // The stale intents were reconciled (not dropped), freeing the budget, and
    // the newly launched job was appended.
    expect(intents).toHaveLength(9)
    expect(intents.slice(0, 8).map((intent) => intent.status)).toEqual(
      Array.from({ length: 8 }, () => 'interrupted'),
    )
    expect(intents[0]!.error).toBe(INTERRUPTED_INTENT_MESSAGE)
    expect(typeof intents[0]!.completedAt).toBe('number')

    const newJobId = intents[8]!.jobId
    expect(newJobId).toMatch(/^bg-agent-/)
    expect(output[0]?.type).toBe('json')
    expect(JSON.stringify(output)).toContain('"background":true')
    expect(JSON.stringify(output)).toContain(newJobId)
  })

  test('a completed background agent folds its cost into the parent creditsUsed', async () => {
    const parentAgent = createMockAgent('parent', ['thinker'])
    const childAgent = createMockAgent('thinker')
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    mainAgentState.creditsUsed = 40

    // The detached background child incurs 125 credits.
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => ({
        agentState: {
          ...options.agentState,
          creditsUsed: 125,
          messageHistory: [assistantMessage('Mock agent response')],
        },
        output: {
          type: 'lastMessage',
          value: [assistantMessage('Mock agent response')],
        },
      }),
    )

    await handleSpawnAgents({
      ...baseParams,
      agentState: mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { thinker: childAgent },
      toolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-background-cost',
        input: {
          agents: [
            { agent_type: 'thinker', prompt: 'background', background: true },
          ],
        },
      },
    })

    // The parent returns before the detached coroutine settles, so wait for
    // the settle chain (buildReceipt -> reconcile -> cost aggregation) to run.
    await new Promise((resolve) => setTimeout(resolve, 20))

    const intents = mainAgentState.backgroundAgentJobs ?? []
    expect(intents).toHaveLength(1)
    expect(intents[0]!.status).toBe('completed')
    // Parent starts at 40 and folds in the background child's 125 exactly once.
    expect(mainAgentState.creditsUsed).toBe(165)
  })

  test('the actual detached spawn renews one generation across shortened lease periods', async () => {
    const parent = createMockAgent('parent', ['thinker'])
    const child = createMockAgent('thinker')
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    let time = 10
    let starts = 0
    let unblock!: () => void
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      unblock = resolve
    })
    const ticks = new Set<() => void>()
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async ({ agentState }) => {
        starts++
        if (starts === 1) {
          entered()
          await barrier
        }
        const history = [assistantMessage('owned lease completion')]
        return {
          agentState: { ...agentState, messageHistory: history },
          output: { type: 'lastMessage', value: history },
        }
      },
    )
    const launch = (file: string, background = true) =>
      handleSpawnAgents({
        ...baseParams,
        agentState: mainAgentState,
        agentTemplate: parent,
        localAgentTemplates: { thinker: child },
        clock: { now: () => time },
        workspacePathLeaseOptions: {
          leaseMs: 30,
          scheduleHeartbeat: (tick) => {
            ticks.add(tick)
            return () => {
              ticks.delete(tick)
            }
          },
        },
        toolCall: {
          toolName: 'spawn_agents',
          toolCallId: `b16-${file}`,
          input: {
            agents: [
              {
                agent_type: 'thinker',
                prompt: 'Hold an owned scope for a local test',
                background,
                handoff: {
                  schemaVersion: 1,
                  taskId: `owned-${file}`,
                  role: 'thinker',
                  objective: 'Prove owned lease lifetime',
                  requirements: [],
                  acceptanceCriteria: [],
                  context: [],
                  nonGoals: [],
                  findings: [],
                  permissions: {
                    readablePaths: [],
                    writablePaths: [file],
                    allowedTools: [],
                  },
                },
              },
            ],
          },
        },
      })
    let running: BackgroundAgentJob | undefined
    try {
      await launch('src/b16-owned.ts')
      await ready
      running = getBackgroundAgentJob(
        mainAgentState.backgroundAgentJobs![0]!.jobId,
      )
      expect(running).toBeDefined()
      const [receipt] = mainAgentState.workspacePathLeases!
      expect(receipt?.status).toBe('active')
      expect(receipt?.expiresAt).toBe(40)
      const id = receipt?.leaseId
      for (const moment of [41, 72, 103]) {
        time = moment
        await expect(launch('src/b16-owned.ts', false)).rejects.toThrow(
          'Workspace path lease conflict',
        )
        expect(starts).toBe(1)
        for (const tick of ticks) tick()
        expect(receipt).toMatchObject({
          leaseId: id,
          status: 'active',
          expiresAt: moment + 30,
        })
      }
      await launch('src/b16-disjoint.ts', false)
      expect(starts).toBe(2)
      expect(receipt?.status).toBe('active')
      unblock()
      await running!.promise
      expect(receipt?.status).toBe('released')
      expect(ticks.size).toBe(0)
      await launch('src/b16-owned.ts', false)
      expect(starts).toBe(3)
    } finally {
      unblock()
      await running?.promise.catch(() => undefined)
    }
  })

  test('a rejected background batch terminates the spawn_started events it already emitted', async () => {
    const parentAgent = createMockAgent('parent', ['thinker'])
    const childAgent = createMockAgent('thinker')
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    // Saturate the per-root background-agent quota with REAL running jobs so
    // the batch allocation throws AFTER spawn_started was already emitted.
    const owner = {
      clientSessionId: 'test-session',
      rootRunId: mainAgentState.agentId,
      parentRunId: mainAgentState.agentId,
      parentAgentId: mainAgentState.agentId,
      userInputId: 'test-input',
    }
    for (let index = 0; index < 8; index++) {
      allocateBackgroundAgentJob({
        agentType: 'researcher',
        agentName: `Researcher ${index}`,
        owner,
      })
    }

    await expect(
      handleSpawnAgents({
        ...baseParams,
        agentState: mainAgentState,
        agentTemplate: parentAgent,
        localAgentTemplates: { thinker: childAgent },
        toolCall: {
          toolName: 'spawn_agents',
          toolCallId: 'spawn-background-over-quota',
          input: {
            agents: [
              { agent_type: 'thinker', prompt: 'background', background: true },
            ],
          },
        },
      }),
    ).rejects.toThrow('concurrency limit reached for this run (8)')

    const events = mainAgentState.orchestrationLedger?.events ?? []
    const startedSpawnIds = events.flatMap((event) =>
      event.type === 'spawn_started' ? [event.spawnId] : [],
    )
    const interruptedSpawnIds = events.flatMap((event) =>
      event.type === 'interrupted' && event.subjectType === 'spawn'
        ? [event.subjectId]
        : [],
    )

    expect(startedSpawnIds).toHaveLength(1)
    // The rollback must settle the emitted spawn, or the ledger keeps reporting
    // a spawn that never launched as in-flight for the rest of the turn.
    expect(interruptedSpawnIds).toEqual(startedSpawnIds)
    expect(
      mainAgentState.workspacePathLeases?.filter(
        (lease) => lease.status === 'active',
      ) ?? [],
    ).toHaveLength(0)
  })
})

describe('background agent journaling (P2-T2)', () => {
  let baseParams: Record<string, unknown>
  let childRunCounter = 0

  const createMockAgent = (
    id: string,
    spawnableAgents: string[] = [],
  ): AgentTemplate => ({
    id,
    displayName: `Mock ${id}`,
    outputMode: 'last_message' as const,
    inputSchema: {
      prompt: z.string(),
    },
    spawnerPrompt: '',
    model: 'claude-3-5-sonnet-20241022',
    includeMessageHistory: true,
    inheritParentSystemPrompt: false,
    mcpServers: {},
    toolNames: ['read_files', 'end_turn'],
    spawnableAgents,
    systemPrompt: '',
    instructionsPrompt: '',
    stepPrompt: '',
    ...(id === 'thinker'
      ? {
          // One real programmatic tool call so the child's own journal
          // carries the tool_call/tool_result boundary pair, then STEP so
          // the loop journals a terminal step_boundary when the turn ends.
          handleSteps: function* () {
            yield { toolName: 'read_files', input: { paths: ['file1.txt'] } }
            yield 'STEP'
          } as unknown as AgentTemplate['handleSteps'],
        }
      : {}),
  })

  beforeEach(() => {
    __clearBackgroundAgentJobsForTest()
    baseParams = {
      ...TEST_AGENT_RUNTIME_IMPL,
      ancestorRunIds: [],
      clientSessionId: 'test-session-journal',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      previousToolCallFinished: Promise.resolve(),
      repoId: undefined,
      repoUrl: undefined,
      sendSubagentChunk: mock(() => {}),
      signal: new AbortController().signal,
      system: 'Test system prompt',
      userId: TEST_USER_ID,
      userInputId: 'test-input',
      writeToClient: () => {},
      // The child coroutine runs the REAL loopAgentSteps here (no spy), so
      // every dep the loop touches must be non-throwing.
      handleStepsLogChunk: () => {},
      requestFiles: async ({
        filePaths,
        capabilityIssuer,
      }: Parameters<RequestFilesFn>[0]) =>
        buildWholeFileReadResultV1(
          filePaths,
          () => 'owned background fixture\n',
          capabilityIssuer,
        ),
      requestToolCall: async () => ({ success: true, result: 'mock result' }),
      consumeCreditsWithFallback: async () => {},
      // Unique child runIds per test: run-programmatic-step caches
      // generators by runId, so a shared id across tests would resume a
      // stale generator.
      startAgentRun: async () => `journal-child-run-${++childRunCounter}`,
      promptAiSdkStream: mock(async function* () {
        yield { type: 'text' as const, text: 'Thinking...' }
        yield createToolCallChunk('end_turn', {})
        return promptSuccess('journal-mock-message')
      }),
    }
  })

  afterAll(() => {
    __clearBackgroundAgentJobsForTest()
  })

  afterEach(() => {
    mock.restore()
  })

  test('a background child journals its own stream under its own runId in the shared parent journal DB', async () => {
    const journal = createRunJournal({
      path: ':memory:',
      clock: { now: () => 1_000 },
      createDatabase: (path) => new Database(path),
    })
    try {
      const { mainAgentState } = getInitialSessionState(mockFileContext)
      mainAgentState.runId = 'parent-run-journal'

      const { output } = await handleSpawnAgents({
        ...baseParams,
        agentState: mainAgentState,
        agentTemplate: createMockAgent('parent', ['thinker']),
        localAgentTemplates: { thinker: createMockAgent('thinker') },
        journalWriter: journal,
        journalReader: journal,
        toolCall: {
          toolName: 'spawn_agents',
          toolCallId: 'spawn-background-journal',
          input: {
            agents: [
              { agent_type: 'thinker', prompt: 'background', background: true },
            ],
          },
        },
      } as unknown as Parameters<typeof handleSpawnAgents>[0])

      const intent = (mainAgentState.backgroundAgentJobs ?? [])[0]!
      // The parent's durable spawn intent landed in the shared journal DB at
      // LAUNCH time, correlated on the allocated jobId (the child's runId is
      // only minted later, inside the child's own loopAgentSteps call).
      const parentEvents = journal.events('parent-run-journal')
      // P2-T2b: the child also journals a backgroundLink spawn event under the
      // parent runId once its own runId is minted, so the launch-time intent
      // is identified by payload shape (backgroundLink NOT set) — never by
      // counting every parent-stream spawn event.
      const launchIntents = parentEvents.filter((event) => {
        const launchPayload = event.payload as Record<string, unknown> | null
        return (
          event.eventType === 'spawn' &&
          launchPayload?.backgroundLink !== true &&
          launchPayload?.backgroundSettled !== true
        )
      })
      expect(launchIntents).toHaveLength(1)
      expect(launchIntents[0]).toMatchObject({
        eventType: 'spawn',
        correlation: intent.jobId,
        payload: {
          agentType: 'thinker',
          background: true,
          jobId: intent.jobId,
        },
      })

      // Wait (bounded) for the detached coroutine to settle.
      const deadline = Date.now() + 10_000
      while (intent.status === 'running' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(intent.status).toBe('completed')

      // The child journaled its OWN stream under its OWN runId in the SAME
      // journal DB — none of the child's events leaked under the parent runId.
      const childRunId = intent.childRunId
      expect(typeof childRunId).toBe('string')
      const childEventTypes = new Set(
        journal.events(childRunId!).map((event) => event.eventType),
      )
      for (const eventType of [
        'llm_request',
        'llm_response',
        'tool_call',
        'tool_result',
        'step_boundary',
      ] as const) {
        expect(childEventTypes.has(eventType)).toBe(true)
      }
      // P2-T2b: once the child's own runId existed, the child journaled its
      // backgroundLink event under the PARENT runId — the durable
      // job -> childRunId record a later resume reads
      // (findBackgroundChildLinkage) to locate the child's own journal stream.
      const settledParentEvents = journal.events('parent-run-journal')
      const linkage = settledParentEvents.find(
        (event) =>
          event.eventType === 'spawn' &&
          (event.payload as Record<string, unknown> | null)?.backgroundLink ===
            true,
      )
      expect(linkage).toMatchObject({
        eventType: 'spawn',
        correlation: intent.jobId,
        payload: {
          jobId: intent.jobId,
          childRunId,
          agentType: 'thinker',
        },
      })
      expect(
        parentEvents.some((event) => event.eventType === 'llm_request'),
      ).toBe(false)

      // The settled child tail classifies as completed for resume planning.
      expect(classifyChildRun(journal, childRunId!).kind).toBe(
        'child_completed',
      )
      expect(output[0]?.type).toBe('json')
    } finally {
      await journal.close()
    }
  })

  test.each(['rejects', 'stalls', 'loses its owner'] as const)('bounds terminal journal retention when the real adapter %s', async (fault) => {
    const journal = createRunJournal({ path: ':memory:' })
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    mainAgentState.runId = 'p33-settlement-parent'
    const publication = Promise.withResolvers<AgentEnvelope>()
    const unblock = Promise.withResolvers<void>()
    const append = journal.appendDurable!.bind(journal)
    let writes = 0
    let recovering = false
    journal.appendDurable = async (runId, event) => {
      if ((event.payload as { backgroundSettled?: boolean })?.backgroundSettled && !recovering) {
        writes++
        if (fault === 'stalls') await unblock.promise
        else {
          if (fault === 'loses its owner') __clearBackgroundAgentJobsForTest()
          throw new Error('synthetic settlement disk outage')
        }
      }
      return append(runId, event)
    }
    let close: Promise<void> | undefined
    try {
      const thinker = createMockAgent('thinker')
      await handleSpawnAgents({
        ...baseParams,
        agentState: mainAgentState,
        agentTemplate: createMockAgent('parent', ['thinker']),
        localAgentTemplates: { thinker },
        journalWriter: journal,
        journalReader: journal,
        backgroundAgentLifecycle(event: BackgroundAgentLifecycle) {
          if (event.state === 'settled') publication.resolve(event.outcome)
        },
        toolCall: { toolName: 'spawn_agents', toolCallId: 'p33-outage', input: {
          agents: [{ agent_type: 'thinker', prompt: 'finish once', background: true }],
        } },
      } as unknown as Parameters<typeof handleSpawnAgents>[0])
      close = journal.close()
      const outcome = await Promise.race([publication.promise, Bun.sleep(1_750).then(() => null)])
      const expectedPersistence = {
        status: 'unconfirmed',
        reason: fault === 'stalls' ? 'deadline' : fault === 'loses its owner' ? 'owner-lost' : 'write-failed',
      }
      expect(outcome?.completion).toMatchObject({ status: 'completed', settlementPersistence: expectedPersistence })
      const intent = mainAgentState.backgroundAgentJobs![0]!
      expect(intent).toMatchObject({ status: 'completed', settlementPersistence: expectedPersistence })
      expect(await Promise.race([close.then(() => 'closed'), Bun.sleep(1_750).then(() => 'hung')])).toBe('closed')
      const attempts = writes
      expect(attempts).toBe(fault === 'rejects' ? 3 : 1)
      await Bun.sleep(200)
      expect(writes).toBe(attempts)
      const restored = { ...intent, status: 'running' as const, receipt: undefined, settlementPersistence: undefined }
      __clearBackgroundAgentJobsForTest()
      reconcileInterruptedBackgroundAgentIntents({ ...mainAgentState, backgroundAgentJobs: [restored] })
      expect(restored).toMatchObject({ status: 'interrupted', settlementPersistence: { status: 'unconfirmed', reason: 'terminal-proof-missing' } })
    } finally {
      recovering = true
      unblock.resolve()
      await (close ?? journal.close())
    }
  }, 6_000)

  test.each([
    'foreign proof before write',
    'conflicting proof during write',
    'matching proof after rejection',
    'late ACK without a durable row',
    'late ACK with a durable row',
  ] as const)('publishes honest detached settlement and never plans a relaunch: %s', async (fault) => {
    const journal = createRunJournal({ path: ':memory:' })
    const parent = getInitialSessionState(mockFileContext).mainAgentState
    const parentRunId = parent.runId = 'p33-proof-parent'
    const childRunId = 'p33-proof-child'
    const startAgentRun = mock(async () => childRunId)
    const published = Promise.withResolvers<AgentEnvelope | undefined>()
    const releaseAck = Promise.withResolvers<void>()
    const lateAck = Promise.withResolvers<void>()
    const append = journal.appendDurable!.bind(journal)
    const hasConflict = fault === 'foreign proof before write' || fault === 'conflicting proof during write'
    const isLate = fault === 'late ACK without a durable row' || fault === 'late ACK with a durable row'
    const conflicts = { status: 'unconfirmed', reason: 'terminal-proof-conflict' } as const
    const expired = { status: 'unconfirmed', reason: 'deadline' } as const
    const confirmed = { status: 'confirmed' } as const
    const notices: AgentEnvelope[] = []
    let attempts = 0
    let custody: Promise<unknown> | undefined
    journal.appendDurable = async (runId, event) => {
      const payload = event.payload as { backgroundSettled?: boolean; receipt: AgentReceipt }
      if (!payload.backgroundSettled) return append(runId, event)
      attempts++
      if (isLate) {
        await releaseAck.promise
        try {
          if (fault === 'late ACK with a durable row') append(runId, event)
        } finally {
          lateAck.resolve()
        }
        return
      }
      if (fault === 'conflicting proof during write') {
        append(runId, {
          ...event,
          // Even the same receiptId and childRunId cannot settle different contents.
          payload: { ...payload, receipt: { ...payload.receipt, output: 'different terminal evidence' } },
        })
      }
      append(runId, event)
      if (fault === 'matching proof after rejection') throw new Error('Lost ACK after commit')
    }
    try {
      await handleSpawnAgents({
        ...baseParams,
        agentState: parent,
        agentTemplate: createMockAgent('parent', ['thinker']),
        localAgentTemplates: { thinker: createMockAgent('thinker') },
        startAgentRun,
        journalWriter: journal,
        journalReader: journal,
        retainDetachedAgent(settled: Promise<unknown>) { custody = settled },
        backgroundAgentLifecycle(event: BackgroundAgentLifecycle) {
          if (event.state === 'settled') {
            if (event.outcome) notices.push(event.outcome)
            published.resolve(event.outcome)
          }
          if (event.state === 'launched' && fault === 'foreign proof before write') {
            append(parentRunId, { eventType: 'spawn', stepNumber: 0, correlation: event.jobId,
              payload: {
                backgroundSettled: true, jobId: event.jobId, agentType: 'foreign', childRunId,
                receipt: buildRuntimeAgentReceipt({
                  agentType: 'foreign',
                  agentId: event.agentId,
                  status: 'completed',
                  output: { type: 'structuredOutput', value: { summary: 'Foreign terminal proof' } },
                }),
              },
            })
          }
        },
        toolCall: { toolName: 'spawn_agents', toolCallId: 'p33-proof', input: {
          agents: [{ agent_type: 'thinker', prompt: 'Complete only once', background: true }],
        } },
      } as unknown as Parameters<typeof handleSpawnAgents>[0])
      const outcome = await published.promise
      if (!outcome) throw new Error('Expected a completion envelope for the settled child')
      const expected = hasConflict ? conflicts : isLate ? expired : confirmed
      expect(outcome.completion).toMatchObject({ status: 'completed', settlementPersistence: expected })
      if (expected.status === 'unconfirmed') expect(outcome.text).toContain(`Terminal journal retention unconfirmed (${expected.reason}).`)
      expect(custody).toBeDefined()
      await custody
      expect(attempts).toBe(fault === 'foreign proof before write' ? 0 : 1)
      const intent = parent.backgroundAgentJobs![0]!
      expect(intent).toMatchObject({ status: 'completed', settlementPersistence: expected, receipt: { status: 'completed' } })
      const terminalReceipt = intent.receipt
      const restored = { ...parent, backgroundAgentJobs: [{ ...intent, status: 'running' as const, receipt: undefined,
        childRunId: undefined, completedAt: undefined, settlementPersistence: undefined,
      }] }
      const recovered = restored.backgroundAgentJobs[0]!
      __clearBackgroundAgentJobsForTest()
      const recover = (state: typeof parent) => reconcileInterruptedBackgroundAgentIntents(state, 1234, journal)
      const planned = () => planReplayActions(buildRunResumeReport({
        reader: journal, runId: parentRunId, intents: restored.backgroundAgentJobs, isRerunnable: () => true,
      })).actions
      recover(restored)
      if (expected.status === 'confirmed') {
        expect(recovered).toMatchObject({ status: 'completed', settlementPersistence: confirmed, receipt: terminalReceipt })
        expect(planned()).toEqual([])
      } else {
        expect(recovered).toMatchObject({ status: 'interrupted', settlementPersistence: hasConflict ? conflicts : {
          status: 'unconfirmed', reason: 'terminal-proof-missing',
        } })
        expect(recovered.receipt).toBeUndefined()
        expect(planned()).toEqual([expect.objectContaining({ kind: 'needs_confirmation', jobId: intent.jobId })])
      }
      if (isLate) {
        releaseAck.resolve()
        await lateAck.promise
        await Promise.resolve()
        expect(intent.settlementPersistence).toEqual(expired)
        expect(outcome.completion?.settlementPersistence).toEqual(expired)
      }
      recover(parent)
      recover(restored)
      if (fault === 'late ACK with a durable row') {
        expect(intent.settlementPersistence).toEqual(confirmed)
        expect(recovered).toMatchObject({ status: 'completed', settlementPersistence: confirmed, receipt: terminalReceipt })
        expect(planned()).toEqual([])
      } else {
        expect(intent.settlementPersistence).toEqual(expected)
      }
      expect(intent.receipt).toEqual(terminalReceipt)
      expect(notices).toHaveLength(1)
      expect(startAgentRun).toHaveBeenCalledTimes(1)
    } finally {
      releaseAck.resolve()
      await journal.close()
    }
  }, 6_000)

  test.each(['completed', 'cancelled'] as const)('a detached %s child retains durable terminal evidence after the parent requests journal close', async (terminal) => {
    const root = mkdtempSync(
      path.join(tmpdir(), 'openbuff-background-journal-'),
    )
    const journalPath = path.join(root, 'journal.sqlite')
    const journal = createRunJournal({
      path: journalPath,
      batching: { maxBatchEvents: 32, maxBatchDelayMs: 60_000 },
    })
    let settlementAttempts = 0
    const appendDurable = journal.appendDurable!.bind(journal)
    const firstSettlement = Promise.withResolvers<void>()
    const allowPersistence = Promise.withResolvers<void>()
    journal.appendDurable = async (runId, event) => {
      if ((event.payload as { backgroundSettled?: boolean })?.backgroundSettled && terminal === 'completed') {
        settlementAttempts++
        if (settlementAttempts === 1) {
          firstSettlement.resolve()
          throw new Error('fixture transient settlement failure')
        }
        await allowPersistence.promise
      }
      return appendDurable(runId, event)
    }
    let entered!: () => void
    const atModel = new Promise<void>((resolve) => {
      entered = resolve
    })
    let allowFinish!: () => void
    const barrier = new Promise<void>((resolve) => {
      allowFinish = resolve
    })
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    mainAgentState.runId = 'b16-retained-parent'
    let physicalClose: Promise<void> | undefined
    try {
      await handleSpawnAgents({
        ...baseParams,
        agentState: mainAgentState,
        agentTemplate: createMockAgent('parent', ['thinker']),
        localAgentTemplates: { thinker: createMockAgent('thinker') },
        journalWriter: journal,
        journalReader: journal,
        startAgentRun: async () => 'b16-retained-child',
        promptAiSdkStream: async function* () {
          entered()
          await barrier
          if (terminal === 'cancelled') throw new DOMException('Cancelled', 'AbortError')
          yield { type: 'text' as const, text: 'child finished after the turn' }
          yield createToolCallChunk('end_turn', {})
          return promptSuccess('b16-child-final')
        },
        toolCall: {
          toolName: 'spawn_agents',
          toolCallId: 'b16-retained-test',
          input: {
            agents: [
              {
                agent_type: 'thinker',
                prompt: 'finish later',
                background: true,
              },
            ],
          },
        },
      } as unknown as Parameters<typeof handleSpawnAgents>[0])
      await atModel
      let closed = false
      physicalClose = journal.close().then(() => {
        closed = true
      })
      await Promise.resolve()
      expect(closed).toBe(false)
      expect(mainAgentState.backgroundAgentJobs?.[0]?.status).toBe('running')
      // Simulate another same-process connection rotating the local store.
      const maintenance = createRunJournal({ path: journalPath })
      try {
        maintenance.pruneRuns([])
      } finally {
        await maintenance.close()
      }
      const beforeSettlement = JSON.stringify({
        jobId: mainAgentState.backgroundAgentJobs![0]!.jobId,
        parentRunId: 'b16-retained-parent',
      })
      if (terminal === 'cancelled') {
        expect(cancelBackgroundAgentJob(mainAgentState.backgroundAgentJobs![0]!.jobId)).toEqual({ cancelled: true, status: 'cancelled' })
      }
      allowFinish()
      if (terminal === 'completed') {
        await firstSettlement.promise
        expect(cancelBackgroundAgentJob(mainAgentState.backgroundAgentJobs![0]!.jobId)).toEqual({ cancelled: false, status: 'completed' })
        expect(closed).toBe(false)
        allowPersistence.resolve()
      }
      await physicalClose
      if (terminal === 'completed') expect(settlementAttempts).toBe(2)
      expect(closed).toBe(true)
      // A fresh runtime process has no job registry or local run object. It
      // may hydrate a completed result from the original stream, never drive it.
      const check = Bun.spawnSync(
        [
          process.execPath,
          '--no-env-file',
          '--no-install',
          '-e',
          `
        import {createRunJournal} from ${JSON.stringify(path.resolve(import.meta.dir, '../util/run-journal.ts'))}
        import {reconcileInterruptedBackgroundAgentIntents} from ${JSON.stringify(path.resolve(import.meta.dir, '../util/background-agent-jobs.ts'))}
        const snapshot = JSON.parse(process.argv[2]);
        const journal = createRunJournal({ path: process.argv[1] });
        const job = { ...snapshot, status: 'running', agentType: 'thinker', startedAt: 1 };
        reconcileInterruptedBackgroundAgentIntents({ runId: 'next-turn', backgroundAgentJobs: [job] }, 0, journal);
        await journal.close();
        console.log(JSON.stringify(job));
      `,
          journalPath,
          beforeSettlement,
        ],
        { env: { PATH: '/usr/bin:/bin' }, timeout: 8_000 },
      )
      expect(check.exitCode).toBe(0)
      expect(
        JSON.parse(check.stdout.toString().trim().split('\n').at(-1)!),
      ).toMatchObject({
        status: terminal,
        childRunId: 'b16-retained-child',
        receipt: expect.objectContaining({ status: terminal }),
      })
      const reopened = createRunJournal({ path: journalPath })
      try {
        if (terminal === 'completed') {
          expect(classifyChildRun(reopened, 'b16-retained-child').kind).toBe(
            'child_completed',
          )
          expect(reopened.events('b16-retained-child')).toContainEqual(
            expect.objectContaining({
              eventType: 'llm_response',
              payload: expect.objectContaining({
                fullResponse: 'child finished after the turn',
              }),
            }),
          )
          expect(reopened.lastEvent('b16-retained-child')).toMatchObject({
            eventType: 'step_boundary',
            payload: { terminal: true, status: 'completed' },
          })
        }
        expect(reopened.events('b16-retained-parent')).toContainEqual(
          expect.objectContaining({
            eventType: 'spawn',
            payload: expect.objectContaining({
              backgroundSettled: true,
              childRunId: 'b16-retained-child',
              receipt: expect.any(Object),
            }),
          }),
        )
      } finally {
        await reopened.close()
      }
    } finally {
      allowFinish()
      allowPersistence.resolve()
      await (physicalClose ?? journal.close())
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a failing journal writer never fails the background job (fail-open intent append)', async () => {
    const { mainAgentState } = getInitialSessionState(mockFileContext)
    mainAgentState.runId = 'parent-run-fail-open'
    const boomWriter = {
      append: () => {
        throw new Error('SQLITE_BUSY: busy-retry exhausted')
      },
    }

    const { output } = await handleSpawnAgents({
      ...baseParams,
      agentState: mainAgentState,
      agentTemplate: createMockAgent('parent', ['thinker']),
      localAgentTemplates: { thinker: createMockAgent('thinker') },
      journalWriter: boomWriter,
      toolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-background-journal-fail-open',
        input: {
          agents: [
            { agent_type: 'thinker', prompt: 'background', background: true },
          ],
        },
      },
    } as unknown as Parameters<typeof handleSpawnAgents>[0])

    // The handler still resolved and the job still launched: the journaled
    // intent is best-effort, so a busy-retry-exhausted append only logs.
    const intent = (mainAgentState.backgroundAgentJobs ?? [])[0]!
    expect(intent.jobId).toMatch(/^bg-agent-/)
    expect(output[0]?.type).toBe('json')
    expect(JSON.stringify(output)).toContain(intent.jobId)
    // Let the detached child (whose every append also throws against the
    // failing writer) settle inside the test instead of after it.
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
})

describe('unverified background replay admission (B15)', () => {
  let baseParams: Record<string, unknown>

  const createMockAgent = (id: string): AgentTemplate => ({
    id,
    displayName: `Mock ${id}`,
    outputMode: 'last_message' as const,
    inputSchema: {
      prompt: z.string(),
    },
    spawnerPrompt: '',
    model: 'claude-3-5-sonnet-20241022',
    includeMessageHistory: true,
    inheritParentSystemPrompt: false,
    mcpServers: {},
    toolNames: ['read_files', 'end_turn'],
    spawnableAgents: [],
    systemPrompt: '',
    instructionsPrompt: '',
    stepPrompt: '',
    ...(id === 'thinker'
      ? {
          // One real programmatic tool call so the re-driven child journals the
          // tool_call/tool_result boundary pair, then STEP hands control to
          // the model step so the loop journals a terminal step_boundary.
          handleSteps: function* () {
            yield { toolName: 'read_files', input: { paths: ['file1.txt'] } }
            yield 'STEP'
          } as unknown as AgentTemplate['handleSteps'],
        }
      : {}),
  })

  const makeJournal = () =>
    createRunJournal({
      path: ':memory:',
      clock: { now: () => 1_000 },
      createDatabase: (path) => new Database(path),
    })

  /** Seed the pre-crash parent + child journal streams a resume replays from. */
  const seedCrashedBackgroundJob = (
    journal: ReturnType<typeof makeJournal>,
    parentRunId: string,
    childRunId: string,
    jobId: string,
  ): void => {
    // The launch-time durable intent (correlated on jobId).
    journal.append(parentRunId, {
      eventType: 'spawn',
      stepNumber: 0,
      correlation: jobId,
      payload: { agentType: 'thinker', background: true, jobId },
    })
    // The child's own backgroundLink record (jobId -> childRunId), journaled
    // at the child's runId-mint site before the crash.
    journal.append(parentRunId, {
      eventType: 'spawn',
      stepNumber: 0,
      correlation: jobId,
      payload: {
        backgroundLink: true,
        jobId,
        childRunId,
        agentType: 'thinker',
      },
    })
    // The child's last llm_request: the step-level reconstruction source.
    journal.append(childRunId, {
      eventType: 'llm_request',
      stepNumber: 0,
      correlation: 'cl-0',
      payload: {
        model: 'm',
        system: 's',
        n: null,
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'do the background thing' }],
          },
        ],
      },
    })
  }

  beforeEach(() => {
    __clearBackgroundAgentJobsForTest()
    __clearBackgroundReDriveReservationsForTest()
    baseParams = {
      ...TEST_AGENT_RUNTIME_IMPL,
      ancestorRunIds: [],
      clientSessionId: 'test-session-resume',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      previousToolCallFinished: Promise.resolve(),
      repoId: undefined,
      repoUrl: undefined,
      sendSubagentChunk: mock(() => {}),
      signal: new AbortController().signal,
      system: 'Test system prompt',
      userId: TEST_USER_ID,
      userInputId: 'test-input',
      writeToClient: () => {},
      // The programmatic tool path emits handler chunks through this callback;
      // without it a direct loopAgentSteps call (the pinned test's thinker)
      // throws mid-run before tool_result/step_boundary journal. The spawn
      // path always provides one (executeSubagent); direct calls must too.
      onResponseChunk: () => {},
      // The loops below (parent turns + the re-drive) run the REAL
      // loopAgentSteps, so every dep the loop touches must be non-throwing.
      handleStepsLogChunk: () => {},
      requestFiles: async ({
        filePaths,
        capabilityIssuer,
      }: Parameters<RequestFilesFn>[0]) =>
        buildWholeFileReadResultV1(
          filePaths,
          () => 'owned resumed fixture\n',
          capabilityIssuer,
        ),
      requestToolCall: async () => ({ success: true, result: 'mock result' }),
      consumeCreditsWithFallback: async () => {},
      promptAiSdkStream: mock(async function* () {
        yield { type: 'text' as const, text: 'Thinking...' }
        yield createToolCallChunk('end_turn', {})
        return promptSuccess('resume-mock-message')
      }),
    }
  })

  afterEach(() => {
    mock.restore()
  })

  afterAll(() => {
    __clearBackgroundAgentJobsForTest()
    __clearBackgroundReDriveReservationsForTest()
  })

  test('a pinned run ID cannot admit an unverified re-drive', async () => {
    const journal = makeJournal()
    try {
      const { mainAgentState: parentState } =
        getInitialSessionState(mockFileContext)
      const thinker = createMockAgent('thinker')
      const childState = createAgentState('thinker', thinker, parentState, {})
      const pinnedRunId = 'pinned-unverified-child'
      childState.runId = pinnedRunId
      const startAgentRun = mock(async () => 'should-not-mint')
      await expect(
        runAgentStep.loopAgentSteps({
          ...baseParams,
          agentType: 'thinker',
          agentTemplate: thinker,
          agentState: childState,
          prompt: '',
          pinnedRunId,
          journalWriter: journal,
          journalReader: journal,
          localAgentTemplates: { thinker },
          startAgentRun,
        } as unknown as Parameters<typeof runAgentStep.loopAgentSteps>[0]),
      ).rejects.toMatchObject({
        code: 'replay_unavailable',
        reason: 'prefix_unverified',
        runId: pinnedRunId,
      })
      expect(startAgentRun).not.toHaveBeenCalled()
      expect(childState.runId).toBe(pinnedRunId)
      expect(journal.events(pinnedRunId)).toEqual([])
    } finally {
      await journal.close()
    }
  })

  test('explicit new turns retain an interrupted child without marking or re-driving it', async () => {
    const journal = makeJournal()
    const parentRunId = 'parent-with-interrupted-child'
    const childRunId = 'retained-child-before-replay'
    const jobId = 'retained-background-job'
    try {
      seedCrashedBackgroundJob(journal, parentRunId, childRunId, jobId)
      const parentRows = journal.events(parentRunId)
      const childRows = journal.events(childRunId)
      const resumeDriver = mock(async () => undefined)
      const childRequests = mock(() => {})
      const steps = mock(async function* (params: { agentId?: string }) {
        if (params.agentId === 'thinker') childRequests()
        yield { type: 'text' as const, text: 'New turn' }
        yield createToolCallChunk('end_turn', {})
        return promptSuccess('separate-turn')
      })
      for (const newRunId of ['fresh-parent-one', 'fresh-parent-two']) {
        const { mainAgentState: state } =
          getInitialSessionState(mockFileContext)
        state.runId = parentRunId
        state.backgroundAgentJobs = [
          { jobId, agentType: 'thinker', status: 'interrupted', startedAt: 1 },
        ]
        const result = await runAgentStep.loopAgentSteps({
          ...baseParams,
          agentType: 'parent',
          agentTemplate: createMockAgent('parent'),
          agentState: state,
          prompt: 'Explicit separate turn',
          journalWriter: journal,
          journalReader: journal,
          resumeDriver,
          localAgentTemplates: { thinker: createMockAgent('thinker') },
          startAgentRun: async () => newRunId,
          promptAiSdkStream: steps,
        } as unknown as Parameters<typeof runAgentStep.loopAgentSteps>[0])
        expect(result.agentState.runId).toBe(newRunId)
        expect(result.agentState.backgroundAgentJobs?.[0]?.status).toBe(
          'interrupted',
        )
        expect(journal.events(parentRunId)).toEqual(parentRows)
        expect(journal.events(childRunId)).toEqual(childRows)
      }
      expect(steps).toHaveBeenCalledTimes(2)
      expect(childRequests).not.toHaveBeenCalled()
      expect(resumeDriver).not.toHaveBeenCalled()
    } finally {
      await journal.close()
    }
  })
})
