import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import path from 'node:path'

import {
  activeWorkspaceHost,
  observeWorkspaceTasks,
  runWorkspaceSession,
  trackWorkspaceHostExit,
} from '../workspace-session'
import { createWorkspaceLifecycleStore, createWorkspaceSessionRecord } from '../../workspace/workspace-lifecycle'

const generation = '6750324a-5f55-4489-800c-f41281376e70'

test('ordinary clients and markers without initial pane ownership have no active host', () => {
  expect(activeWorkspaceHost()).toBeUndefined()
  trackWorkspaceHostExit('invalid')
  expect(activeWorkspaceHost()).toBeUndefined()
  trackWorkspaceHostExit(`unknown:${randomUUID()}`)
  expect(activeWorkspaceHost()).toBeUndefined()
})

test('task observation uses one existing relay snapshot and projects no control or arbitrary text', async () => {
  const calls: unknown[] = []
  const summary = await observeWorkspaceTasks('/fixture', () => true, async (...args) => {
    calls.push(args)
    return {
      async jobs(request) {
        calls.push(request)
        return {
          status: 'ok',
          snapshot: {
            generation, revision: 8, omitted: 4, receipts: [],
            jobs: [{
              jobId: 'owner:id', label: 'private', state: 'lost', runId: 'private',
              agentId: 'private', createdAt: 25, canStop: true, cleanup: 'unconfirmed',
            }],
          },
        }
      },
      async close() { calls.push('close') },
    }
  })
  expect(calls).toEqual([['/fixture', 'workspace-session-tasks', true], { op: 'snapshot' }, 'close'])
  expect(summary).toEqual({
    generation, revision: 8, omitted: 4,
    jobs: [{ jobId: 'owner:id', state: 'lost', createdAt: 25, cleanup: 'unconfirmed' }],
  })
})

test('task observation refuses absent grant, changed scope and unavailable relay, closing the viewer', async () => {
  let opens = 0
  let closes = 0
  let admitted = false
  const connect = async () => {
    opens++
    return {
      async jobs() {
        admitted = false
        return { status: 'ok' as const, snapshot: { generation, revision: 1, omitted: 0, jobs: [], receipts: [] } }
      },
      async close() { closes++ },
    }
  }
  await expect(observeWorkspaceTasks('/root', () => admitted, connect)).rejects.toThrow()
  expect(opens).toBe(0)
  admitted = true
  await expect(observeWorkspaceTasks('/root', () => admitted, connect)).rejects.toThrow()
  expect(opens).toBe(1)
  expect(closes).toBe(1)
  await expect(observeWorkspaceTasks('/root', () => true, async () => {
    throw new Error('relay unavailable')
  })).rejects.toThrow()
})

test('task aggregation validates every explicit SSH admission before reading a host', () => {
  const host = ['example', '--ssh', 'dev@example.test', '--host-key', '/missing', '--root', '/repo']
  for (const args of [
    ['tasks', 'local'], ['tasks', ...host, '--takeover'], ['tasks', ...host, '--allow-interactive'],
    ['tasks', ...host, '--and', 'missing'], ['tasks', ...host, '--and', ...host, '--share-tasks'],
    ['tasks', ...host, ...Array.from({ length: 8 }, () => ['--and', ...host]).flat()],
    ['status', 'example', '--share-tasks'], ['attach', 'example', '--share-tasks'],
  ]) expect(() => runWorkspaceSession(args)).toThrow()
})

test.skipIf(process.platform === 'win32')('ownerless stopping status retains unresolved custody and fences restart and takeover', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'openbuff-partial-')))
  try {
    const hostId = hostname() + '/' + process.getuid!()
    const stat = statSync(root, { bigint: true })
    const worktreeIdentity = createHash('sha256')
      .update(JSON.stringify([hostId, root, String(stat.dev), String(stat.ino)]))
      .digest('hex')
    const store = createWorkspaceLifecycleStore(path.join(root, 'state', 'workspace-sessions'))
    const hostGeneration = randomUUID()
    const session = createWorkspaceSessionRecord({
      sessionId: 'partial', hostId, worktreeRoot: root, worktreeIdentity,
      ownedJobs: [
        { jobId: 'workspace-host', label: 'partial', generation: hostGeneration, cleanup: 'running' },
        { jobId: 'terminal:scope:1', label: 'private', generation, cleanup: 'running' },
      ],
    })
    store.save(session)
    expect(store.confirmHostExit('partial', hostGeneration)).toBe(true)
    const run = (op: string, ...args: string[]) => spawnSync(process.execPath, [
      '--no-env-file', '--no-install', path.resolve(import.meta.dir, '../../binary-entry.ts'),
      'workspace-session', op, 'partial', '--root', root, ...args,
    ], { cwd: root, encoding: 'utf8', env: { OPENBUFF_CONFIG_DIR: root, PATH: '' } })
    const status = run('status')
    expect(status.status).toBe(0)
    expect(JSON.parse(status.stdout)).toMatchObject({
      state: 'stopping', host: 'ended', clients: 0, cleanup: 'unconfirmed', partialCleanup: 1,
    })
    expect(status.stdout).not.toContain('private')
    expect(run('attach', '--takeover').status).toBe(1)
    expect(run('start', '--detached').status).toBe(1)
    expect(store.load('partial')).toMatchObject({ ok: true, record: { state: 'stopping', clientGeneration: 1 } })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
