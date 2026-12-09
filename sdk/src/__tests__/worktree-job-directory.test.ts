import { expect, test } from 'bun:test'
import { legacyOwnerProjection, captureFeatures } from './fixtures/jobs-v1'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openWorktreeJobDirectory } from '../services/worktree-job-directory'
import type { ServedJobsRequest } from '@codebuff/common/types/served-jobs'

const posix = test.skipIf(typeof process.geteuid !== 'function')
const scope = 'a'.repeat(64)
const otherScope = 'b'.repeat(64)
const ownerId = 'caa25903-9968-42ba-9018-90a10e3112a7'
const proof = 'c'.repeat(64)
const job = {
  jobId: 'job-one',
  label: 'owned job',
  state: 'running',
  createdAt: 1,
  runId: 'run-one',
  agentId: 'basher',
  canStop: true,
} as const

posix(
  'reconnect requires a fresh, proved owner projection; restart never replays a pending stop',
  async () => {
    const temp = realpathSync(
      mkdtempSync(join(tmpdir(), 'worktree-job-directory-')),
    )
    const open = () =>
      openWorktreeJobDirectory(
        join(temp, 'jobs.json'),
        join(temp, 'stops.json'),
      )
    const signal = new AbortController().signal
    try {
      const directory = open()
      let calls = 0
      const owner = directory.attachOwner(
        scope,
        ownerId,
        proof,
        async (req) => {
          calls++
          expect(req).toMatchObject({
            op: 'stop',
            generation: ownerId,
            jobId: job.jobId,
          })
          if (req.op !== 'stop') throw new Error('Unexpected owner action')
          return {
            status: 'receipt',
            receipt: {
              ...req,
              status: 'requested',
              requestedAt: 1,
              updatedAt: 1,
              state: 'stopping',
            },
          }
        },
      )
      const retained = () => legacyOwnerProjection.parse(JSON.parse(readFileSync(join(temp, 'jobs.json'), 'utf8')).owners[0].projection)
      expect(retained()).toEqual({ jobs: [], omitted: 0 })
      // main briefly accepted this owner shape. Ignore the known report, but never persist it or accept unknown fields.
      const local = { jobs: [job], omitted: 0, capabilities: captureFeatures }
      expect(() => owner.publish({ ...local, capabilities: { ...captureFeatures, extra: true } } as typeof local)).toThrow()
      owner.publish(local)
      expect(retained().jobs).toEqual([job])
      const id = `${ownerId}:${job.jobId}`
      const request: ServedJobsRequest = {
        op: 'stop',
        jobId: id,
        generation: directory.generation,
        requestId: 'first',
      }
      const read = (op: ServedJobsRequest) =>
        directory.control(scope, 'operator', op, signal)
      expect(
        await directory.control(otherScope, 'operator', request, signal),
      ).toEqual({ status: 'unavailable' })
      expect(await read(request)).toMatchObject({
        status: 'receipt',
        receipt: { status: 'requested', jobId: id },
      })
      expect(await read(request)).toMatchObject({
        status: 'receipt',
        receipt: { status: 'requested' },
      })
      expect(
        await read({ ...request, requestId: 'different-id' }),
      ).toMatchObject({ status: 'receipt', receipt: { status: 'not-running' } })
      expect(calls).toBe(1)
      // Simulate a relay restart before receipt settlement or graceful detach.
      // Include the on-disk representation emitted by main before capability negotiation.
      const statePath = join(temp, 'jobs.json')
      const persisted = JSON.parse(readFileSync(statePath, 'utf8'))
      persisted.owners[0].projection = { capabilities: captureFeatures, ...persisted.owners[0].projection }
      writeFileSync(statePath, JSON.stringify(persisted))
      const restarted = open()
      const restored = (op: ServedJobsRequest) =>
        restarted.control(scope, 'operator', op, signal)
      expect(await restored({ op: 'snapshot' })).toMatchObject({
        status: 'ok',
        snapshot: {
          jobs: [
            {
              jobId: id,
              state: 'lost',
              cleanup: 'unconfirmed',
              canStop: false,
            },
          ],
        },
      })
      expect(
        await restored({ op: 'receipt', requestId: 'first' }),
      ).toMatchObject({ status: 'receipt', receipt: { status: 'unconfirmed' } })
      expect(
        await restored({ ...request, requestId: 'stale-generation' }),
      ).toEqual({ status: 'stale' })
      expect(() =>
        restarted.attachOwner(otherScope, ownerId, proof, async () => ({
          status: 'unavailable',
        })),
      ).toThrow()
      expect(() =>
        restarted.attachOwner(scope, ownerId, 'd'.repeat(64), async () => ({
          status: 'unavailable',
        })),
      ).toThrow()
      const returning = restarted.attachOwner(
        scope,
        ownerId,
        proof,
        async () => ({ status: 'unavailable' }),
      )
      expect(await restored({ op: 'snapshot' })).toMatchObject({
        snapshot: { jobs: [{ canStop: false }] },
      })
      returning.publish({ jobs: [job], omitted: 0 })
      expect(retained().jobs).toEqual([job])
      expect(await restored({ op: 'snapshot' })).toMatchObject({
        snapshot: { jobs: [{ state: 'running', canStop: true }] },
      })
      expect(calls).toBe(1)
      returning.close()
      const page = Promise.withResolvers<import('@codebuff/common/types/served-jobs').ServedJobsReply>()
      const firstReader = restarted.attachOwner(scope, ownerId, proof, async (req) => {
        expect(req).toMatchObject({ op: 'output', generation: ownerId, jobId: job.jobId })
        return page.promise
      })
      firstReader.publish({ jobs: [job], omitted: 0 })
      const reading = restored({ op: 'output', generation: restarted.generation, jobId: id })
      firstReader.close()
      const newReader = restarted.attachOwner(scope, ownerId, proof, async () => ({ status: 'unavailable' }))
      newReader.publish({ jobs: [job], omitted: 0 })
      page.resolve({ status: 'output', output: { text: 'previous owner capture', truncated: false } })
      expect(await reading).toEqual({ status: 'unavailable' })
      expect(await restarted.control(scope, 'foreign operator', { op: 'receipt', requestId: 'first' }, signal)).toEqual({ status: 'unavailable' })
      newReader.close()
    } finally {
      rmSync(temp, { force: true, recursive: true })
    }
  },
)
