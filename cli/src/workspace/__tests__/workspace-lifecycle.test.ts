import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  createWorkspaceLifecycleStore,
  createWorkspaceSessionRecord,
  detachWorkspaceSession,
  markWorkspaceSessionDisconnected,
  reattachWorkspaceSession,
  stopWorkspaceSession,
} from '../workspace-lifecycle'

const tempDirs: string[] = []
const makeTempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbuff-p10-lifecycle-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P10 durable workspace lifecycle', () => {
  test('explicit detach preserves layout, dirty draft pointers, and owned jobs without stopping or replaying', () => {
    const initial = createWorkspaceSessionRecord({
      hostId: 'local-host-1',
      worktreeIdentity: 'a'.repeat(64),
      worktreeRoot: '/repo/worktree-a',
      layout: { activeRoute: 'files', openTabs: ['src/app.ts', 'src/index.ts'], activeTab: 'src/app.ts' },
      dirtyDraftIds: ['draft-1'],
      ownedJobs: [{ jobId: 'job-1', generation: 'gen-1', label: 'dev server', cleanup: 'running' }],
    })

    const detached = detachWorkspaceSession(initial, initial.leaseToken)
    expect(detached.ok).toBe(true)
    if (!detached.ok) return
    expect(detached.record.state).toBe('detached')
    expect(detached.record.ownedJobs).toHaveLength(1)
    expect(detached.record.dirtyDraftIds).toEqual(['draft-1'])

    const reattached = reattachWorkspaceSession(detached.record, {
      hostId: 'local-host-1',
      worktreeIdentity: 'a'.repeat(64),
    })
    expect(reattached.ok).toBe(true)
    if (!reattached.ok) return
    expect(reattached.verifiedLive).toBe(false)
    expect(reattached.replayAllowed).toBe(false)
    expect(reattached.displacedPriorClient).toBe(false)
    expect(reattached.record.clientGeneration).toBe(2)
    expect(reattached.record.leaseToken).not.toBe(initial.leaseToken)
    expect(reattached.retainedObservations.layout.openTabs).toEqual(['src/app.ts', 'src/index.ts'])
    expect(reattached.retainedObservations.dirtyDraftIds).toEqual(['draft-1'])
  })

  test('competing client is refused without explicit takeover, and takeover invalidates prior lease', () => {
    const active = createWorkspaceSessionRecord({
      hostId: 'host-a',
      worktreeIdentity: 'b'.repeat(64),
      worktreeRoot: '/repo/worktree-b',
    })

    const refused = reattachWorkspaceSession(active, {
      hostId: 'host-a',
      worktreeIdentity: 'b'.repeat(64),
    })
    expect(refused).toMatchObject({ ok: false, code: 'COMPETING_CLIENT', replayAllowed: false })

    const takenOver = reattachWorkspaceSession(active, {
      hostId: 'host-a',
      worktreeIdentity: 'b'.repeat(64),
      takeover: true,
    })
    expect(takenOver.ok).toBe(true)
    if (!takenOver.ok) return
    expect(takenOver.displacedPriorClient).toBe(true)
    expect(takenOver.replayAllowed).toBe(false)

    // Prior client's stale lease can no longer detach or stop the session.
    const staleDetach = detachWorkspaceSession(takenOver.record, active.leaseToken)
    expect(staleDetach).toMatchObject({ ok: false, code: 'STALE_LEASE' })
  })

  test('reattach refuses mismatched host or worktree identity', () => {
    const disconnected = markWorkspaceSessionDisconnected(
      createWorkspaceSessionRecord({
        hostId: 'host-a',
        worktreeIdentity: 'c'.repeat(64),
        worktreeRoot: '/repo/worktree-c',
      }),
    )

    expect(
      reattachWorkspaceSession(disconnected, {
        hostId: 'host-other',
        worktreeIdentity: 'c'.repeat(64),
      }),
    ).toMatchObject({ ok: false, code: 'HOST_MISMATCH', replayAllowed: false })

    expect(
      reattachWorkspaceSession(disconnected, {
        hostId: 'host-a',
        worktreeIdentity: 'd'.repeat(64),
      }),
    ).toMatchObject({ ok: false, code: 'WORKTREE_MISMATCH', replayAllowed: false })
  })

  test('partial cleanup remains owned and visible until all jobs confirm cleanup', () => {
    const active = createWorkspaceSessionRecord({
      hostId: 'host-a',
      worktreeIdentity: 'e'.repeat(64),
      worktreeRoot: '/repo/worktree-e',
      ownedJobs: [
        { jobId: 'job-ok', generation: 'g1', label: 'test runner', cleanup: 'running' },
        { jobId: 'job-stuck', generation: 'g2', label: 'child daemon', cleanup: 'running' },
      ],
    })

    const partial = stopWorkspaceSession(
      active,
      active.leaseToken,
      new Map([
        ['job-ok', { cleanup: 'confirmed' }],
        ['job-stuck', { cleanup: 'unconfirmed', notice: 'SIGTERM timed out; descendant may still run.' }],
      ]),
    )
    expect(partial.ok).toBe(true)
    if (!partial.ok) return
    expect(partial.record.state).toBe('stopping')
    expect(partial.record.partialCleanup).toHaveLength(1)
    expect(partial.record.partialCleanup[0]?.jobId).toBe('job-stuck')
    expect(partial.record.ownedJobs).toHaveLength(1)

    // Once the remaining job confirms cleanup, session reaches stopped with empty custody.
    const finished = stopWorkspaceSession(
      partial.record,
      partial.record.leaseToken,
      new Map([['job-stuck', { cleanup: 'confirmed' }]]),
    )
    expect(finished.ok).toBe(true)
    if (!finished.ok) return
    expect(finished.record.state).toBe('stopped')
    expect(finished.record.partialCleanup).toHaveLength(0)
    expect(finished.record.ownedJobs).toHaveLength(0)
  })

  test('private lifecycle store persists versioned records and rejects corrupt/unknown versions safely', () => {
    const dir = makeTempDir()
    const store = createWorkspaceLifecycleStore(dir)
    const record = createWorkspaceSessionRecord({
      sessionId: 'sess-1',
      hostId: 'host-a',
      worktreeIdentity: 'f'.repeat(64),
      worktreeRoot: '/repo/worktree-f',
    })

    store.save(record)
    const loaded = store.load('sess-1')
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.record.sessionId).toBe('sess-1')
      expect(loaded.record.worktreeIdentity).toBe('f'.repeat(64))
    }

    writeFileSync(path.join(dir, 'bad.lifecycle.json'), JSON.stringify({ schemaVersion: 999 }))
    expect(store.load('bad').ok).toBe(false)
  })
})
