import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openWorkspaceWorkerAuthority } from '../services/workspace-worker-authority'

test.skipIf(process.platform !== 'linux')('a crashed worker host releases only its writer fence, never its uncertain execution custody', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ob-worker-crash-')))
  const cwd = join(directory, 'workspace')
  mkdirSync(cwd)
  const source = new URL('../services/workspace-worker-authority.ts', import.meta.url).pathname
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
    import { openWorkspaceWorkerAuthority } from ${JSON.stringify(source)}
    const [, directory, cwd] = process.argv
    const host = openWorkspaceWorkerAuthority(directory)
    const grant = host.approveGrant({cwd, leadSessionId:'lead', roster:['worker'], mode:'write', approvalMode:'strict',
      capUsdMicros:1000000, maxConcurrent:1, expiresAt:Date.now()+35000})
    const reserved = host.reserve({ grantId:grant.id, leadSessionId:'lead', requestId:'first', taskId:'first', agentId:'worker', budgetUsdMicros:400000 })
    if (reserved.status !== 'reserved') throw new Error('No reservation')
    const admitted = host.admitLaunch({ reservationId:reserved.reservation.sessionId, leadSessionId:'lead' })
    if (admitted.status !== 'admitted') throw new Error('No admission')
    console.log('admitted')
    setInterval(() => {}, 1000)
  `, '--', directory, cwd], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 7_000 })
  try {
    const info = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(info.value)).toContain('admitted')
    expect(() => openWorkspaceWorkerAuthority(directory)).toThrow('already has an owner')
    child.kill('SIGKILL')
    await child.exited
    const restarted = openWorkspaceWorkerAuthority(directory)
    try {
      const { grants: [grant], reservations: [first] } = restarted.snapshot()
      expect(first?.phase).toBe('cleanup-unconfirmed')
      expect(restarted.admitLaunch({ reservationId: first!.sessionId, leadSessionId: 'lead' })).toEqual({ status: 'denied' })
      expect(restarted.reserve({ grantId: grant!.id, leadSessionId: 'lead', requestId: 'second', taskId: 'second', agentId: 'worker', budgetUsdMicros: 400000 })).toEqual({ status: 'capacity' })
    } finally { restarted.close() }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await child.exited
    rmSync(directory, { recursive: true, force: true })
  }
}, 14_000)
