import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConnection } from 'node:net'
import { z } from 'zod/v4'

import { CoordinationRelayWire, listenCoordinationSocket, waitForRelayConnect } from '../services/coordination-relay-wire'
import { captureFeatures, legacyOriginsReply } from './fixtures/jobs-v1'
import { serveCoordinationRelay } from '../services/coordination-relay'
import { CoordinationHost } from '../services/coordination-session'
import { openWorktreeJobDirectory, worktreeScope } from '../services/worktree-job-directory'
import { connectWorktreeJobsViewer } from '../services/worktree-jobs-relay'
import type {
  ServedJobsReply,
  ServedJobsSnapshot,
} from '@codebuff/common/types/served-jobs'

const unix = test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')
// Darwin's sockaddr_un limit is 103 bytes; $TMPDIR may already occupy most of it.
const socketTmp = process.platform === 'darwin' ? '/tmp' : tmpdir()
async function snapshot(
  view: { jobs(value: { op: 'snapshot' }): Promise<ServedJobsReply> },
  ready: (view: ServedJobsSnapshot) => boolean,
) {
  const deadline = performance.now() + 5_000
  do {
    const r = await view.jobs({ op: 'snapshot' })
    if (r.status === 'ok' && ready(r.snapshot)) return r.snapshot
    await Bun.sleep(25)
  } while (performance.now() < deadline)
  throw new Error('Timed out observing the owned multi-process Jobs fixture.')
}

unix(
  'separate processes expose exact worktree jobs through the relay, with durable stop and fresh ownership after relay restart',
  async () => {
    const directory = realpathSync(
      mkdtempSync(join(socketTmp, 'openbuff-worktree-jobs-wire-')),
    )
    const cwd = join(directory, 'a')
    const other = join(directory, 'b')
    mkdirSync(cwd)
    mkdirSync(other)
    const socketPath = join(directory, 'r.sock')
    const token = 'owned-profile-fixture'
    const runRelay = () =>
      serveCoordinationRelay({
        socketPath,
        token,
        host: new CoordinationHost({ path: join(directory, 'inbox.json') }),
        worktreeJobs: openWorktreeJobDirectory(
          join(directory, 'jobs.json'),
          join(directory, 'stops.json'),
        ),
      })
    const viewers: Awaited<ReturnType<typeof connectWorktreeJobsViewer>>[] = []
    const workers: ReturnType<typeof Bun.spawn>[] = []
    const attach = async (root: string, operator?: string) => {
      const view = await connectWorktreeJobsViewer({
        cwd: root,
        socketPath,
        token,
        operator,
      })
      viewers.push(view)
      return view
    }
    let relay: Awaited<ReturnType<typeof runRelay>> | undefined
    try {
      relay = await runRelay()
      const viewer = await attach(cwd)
      const outsider = await attach(other)
      const initial = await snapshot(viewer, (view) => view.jobs.length === 0)
      expect(initial.capabilities).toEqual(captureFeatures)
      const waiting = viewer.jobs({
        op: 'wait',
        generation: initial.generation,
        revision: initial.revision,
        waitId: 'startup-watch',
      })
      for (const [root, label] of [
        [cwd, 'OWNER-ONE'],
        [cwd, 'OWNER-TWO'],
        [other, 'OTHER-WORKTREE'],
      ]) {
        workers.push(
          Bun.spawn(
            [
              process.execPath,
              join(import.meta.dir, 'fixtures', 'worktree-job-owner.ts'),
              root!,
              socketPath,
              token,
              label!,
            ],
            {
              cwd: root!,
              env: {
                PATH: process.env.PATH ?? '/usr/bin:/bin',
                DO_NOT_TRACK: '1',
                OPENBUFF_TELEMETRY: '0',
              },
              stdout: 'ignore',
              stderr: 'inherit',
            },
          ),
        )
      }
      const changed = await waiting
      expect(
        changed.status === 'ok' &&
          changed.snapshot.jobs.some((job) => job.state === 'running'),
      ).toBe(true)
      expect(changed).toMatchObject({ status: 'ok', snapshot: { capabilities: captureFeatures } })
      const initialJobs = await snapshot(
        viewer,
        (view) => view.jobs.length === 2,
      )
      const jobOne = initialJobs.jobs.find((job) =>
        job.label.includes('OWNER-ONE'),
      )!
      const jobTwo = initialJobs.jobs.find((job) =>
        job.label.includes('OWNER-TWO'),
      )!
      expect(jobOne).toBeDefined()
      expect(jobTwo).toBeDefined()
      expect(jobOne.sessionId).toBe('session-OWNER-ONE')
      expect(jobTwo.sessionId).toBe('session-OWNER-TWO')
      // The very same listener also serves operators that only know the
      // original strict v1 hello, jobs-control and origins-aware reply.
      const socket = createConnection(socketPath)
      const old = new CoordinationRelayWire(socket, { request() { throw new Error('Unexpected reverse request') } })
      try {
        await waitForRelayConnect(socket, 2_000)
        expect(await old.request({ op: 'worktree-jobs', version: 1, token, scope: worktreeScope(cwd), role: 'operator', operator: 'old-viewer' }).response).toBe(true)
        for (const request of [{ op: 'snapshot' }, { op: 'wait', generation: initialJobs.generation, revision: Number.MAX_SAFE_INTEGER, waitId: 'old' }]) {
          const result = legacyOriginsReply.parse(await old.request({ op: 'jobs-control', request }).response)
          expect(result.snapshot.jobs).toContainEqual(jobOne)
        }
      } finally {
        await old.close()
      }
      expect(jobOne.jobId.slice(0, 36)).not.toBe(jobTwo.jobId.slice(0, 36))
      expect(
        (await snapshot(outsider, (view) => view.jobs.length === 1)).jobs[0]
          ?.label,
      ).toContain('OTHER-WORKTREE')
      const stop = {
        op: 'stop',
        generation: initialJobs.generation,
        jobId: jobOne.jobId,
        requestId: 'stop-one',
      } as const
      expect(await outsider.jobs(stop)).toEqual({ status: 'unavailable' })
      expect(
        await outsider.jobs({
          op: 'output',
          generation: stop.generation,
          jobId: stop.jobId,
        }),
      ).toEqual({ status: 'unavailable' })
      const outputDeadline = performance.now() + 3_000
      let captured = ''
      do {
        const res = await viewer.jobs({
          op: 'output',
          generation: stop.generation,
          jobId: stop.jobId,
        })
        if (res.status === 'output') captured = res.output.text
        if (captured.includes('OWNER-ONE')) break
        await Bun.sleep(30)
      } while (performance.now() < outputDeadline)
      expect(captured).toContain('OWNER-ONE')
      expect(captured).not.toContain('OWNER-TWO')
      expect(await viewer.jobs(stop)).toMatchObject({
        status: 'receipt',
        receipt: { jobId: jobOne.jobId },
      })
      const confirmed = await snapshot(viewer, (view) =>
        view.receipts.some(
          (row) =>
            row.requestId === stop.requestId && row.status === 'confirmed',
        ),
      )
      expect(
        confirmed.jobs.find((job) => job.jobId === jobTwo.jobId)?.state,
      ).toBe('running')
      expect(await viewer.jobs(stop)).toMatchObject({
        status: 'receipt',
        receipt: { status: 'confirmed', jobId: jobOne.jobId },
      })
      expect(
        await outsider.jobs({ op: 'receipt', requestId: stop.requestId }),
      ).toEqual({ status: 'unavailable' })

      await relay.close()
      relay = await runRelay()
      const refreshed = await attach(cwd)
      const online = await snapshot(refreshed, (view) =>
        view.jobs.some((job) => job.jobId === jobTwo.jobId && job.canStop),
      )
      expect(online.generation).not.toBe(stop.generation)
      expect(
        await refreshed.jobs({
          ...stop,
          requestId: 'old-view-stop',
          jobId: jobTwo.jobId,
        }),
      ).toEqual({ status: 'stale' })
      expect(
        await refreshed.jobs({ op: 'receipt', requestId: stop.requestId }),
      ).toMatchObject({ status: 'receipt', receipt: { status: 'confirmed' } })
      expect(
        await refreshed.jobs({
          ...stop,
          generation: online.generation,
          jobId: jobTwo.jobId,
          requestId: 'stop-two',
        }),
      ).toMatchObject({ status: 'receipt' })
      await snapshot(refreshed, (view) =>
        view.receipts.some(
          (row) => row.requestId === 'stop-two' && row.status === 'confirmed',
        ),
      )
    } finally {
      for (const viewer of viewers) await viewer.close()
      for (const worker of workers) worker.kill('SIGTERM')
      for (const worker of workers) {
        // The fixture stops its own admitted process before relinquishing its seat.
        const timer = setTimeout(() => worker.kill('SIGKILL'), 2_000)
        await worker.exited
        clearTimeout(timer)
      }
      await relay?.close()
      rmSync(directory, { recursive: true, force: true })
    }
  },
  16_000,
)

unix('new operator still reads a strict pre-capabilities relay without upgrading its v1 hello or control frames', async () => {
  const cwd = realpathSync(mkdtempSync(join(socketTmp, 'jobs-old-relay-')))
  const socketPath = join(cwd, 'r.sock')
  const token = 'old-relay-token'
  const hello = z.strictObject({ op: z.literal('worktree-jobs'), version: z.literal(1), token: z.literal(token), scope: z.literal(worktreeScope(cwd)), role: z.literal('operator'), operator: z.literal('fixture') })
  const list = z.strictObject({ op: z.literal('jobs-control'), request: z.strictObject({ op: z.literal('snapshot') }) })
  const reply = legacyOriginsReply.parse({ status: 'ok', snapshot: {
    generation: crypto.randomUUID(), revision: 4, omitted: 0, receipts: [], jobs: [
      { jobId: 'old-job', label: 'old job', state: 'running', runId: 'r', agentId: 'a', createdAt: 1, canStop: true },
    ],
  } })
  const wires: CoordinationRelayWire[] = []
  const relay = await listenCoordinationSocket(socketPath, (socket) => {
    let admitted = false
    wires.push(new CoordinationRelayWire(socket, { request(data) {
      if (!admitted) { hello.parse(data); admitted = true; return true }
      list.parse(data) // Unknown extensions fail, just as they did in v1.
      return reply
    } }))
  }, () => wires.map((wire) => wire.close()))
  try {
    const viewer = await connectWorktreeJobsViewer({ socketPath, token, cwd, operator: 'fixture' })
    try {
      expect(await viewer.jobs({ op: 'snapshot' })).toEqual(reply)
    } finally { await viewer.close() }
  } finally {
    await relay.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})
