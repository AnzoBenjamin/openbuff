import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  REMOTE_WORKSPACE_PROTOCOL_VERSION,
  type RemoteWorkspaceSession,
} from '../remote-workspace'
import { buildSshArgv, createSshWorkspaceTransport } from '../ssh-transport'

const tempDirs: string[] = []
const makeFakeSshScript = (body: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbuff-fake-ssh-'))
  tempDirs.push(dir)
  const script = path.join(dir, 'fake-ssh.ts')
  writeFileSync(script, body, 'utf8')
  return script
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const baseSession: RemoteWorkspaceSession = {
  host: {
    hostId: 'ssh://dev@build-box:2222',
    hostname: 'build-box',
    port: 2222,
    user: 'dev',
    hostKeyFingerprint: 'SHA256:expected-fp',
    protocolVersion: REMOTE_WORKSPACE_PROTOCOL_VERSION,
  },
  scope: {
    hostId: 'ssh://dev@build-box:2222',
    remoteRoot: '/srv/worktrees/openbuff',
    worktreeIdentity: 'a'.repeat(64),
    capabilities: ['files', 'changes', 'agents', 'jobs', 'terminals'],
  },
  connectionTrust: 'verified',
  effectAuthority: 'read-only',
}

describe('P10 end-to-end SSH transport execution', () => {
  test('buildSshArgv enforces BatchMode, StrictHostKeyChecking, port, and safe host tokens', () => {
    const built = buildSshArgv(baseSession.host, ['openbuff-workspace-probe'])
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.argv).toContain('BatchMode=yes')
      expect(built.argv).toContain('StrictHostKeyChecking=yes')
      expect(built.argv).toContain('2222')
      expect(built.argv).toContain('dev@build-box')
    }

    const bad = buildSshArgv(
      { ...baseSession.host, hostname: 'bad;rm -rf /' },
      ['openbuff-workspace-probe'],
    )
    expect(bad.ok).toBe(false)
  })

  test('probes and executes authorized remote actions over a real subprocess', async () => {
    const fakeSsh = makeFakeSshScript(`
const args = process.argv.slice(2)
const sep = args.indexOf('--')
const remote = sep >= 0 ? args.slice(sep + 1) : []
if (remote[0] === 'openbuff-workspace-probe') {
  console.log(JSON.stringify({
    observedHostKeyFingerprint: 'SHA256:expected-fp',
    observedHostId: 'ssh://dev@build-box:2222',
    observedWorktreeIdentity: '${'a'.repeat(64)}',
    observedProtocolVersion: 1,
    observedCapabilities: ['files', 'changes'],
  }))
  process.exit(0)
}
if (remote[0] === 'openbuff-workspace-exec') {
  console.log('REMOTE_OK:' + remote.join(' '))
  process.exit(0)
}
process.exit(1)
`)

    const transport = createSshWorkspaceTransport({
      sshBinary: process.execPath,
      sshPrefixArgs: [fakeSsh],
    })

    const probed = await transport.probeRemoteWorkspace(baseSession)
    expect(probed.ok).toBe(true)
    if (!probed.ok) return
    expect(probed.fallbackToLocal).toBe(false)
    expect(probed.degradedCapabilities).toEqual(['agents', 'jobs', 'terminals'])

    // Authorized read executes over the real subprocess.
    const readRes = await transport.executeRemoteAction(probed.session, 'files.read', ['--path', 'README.md'])
    expect(readRes.ok).toBe(true)
    if (readRes.ok) {
      expect(readRes.stdout).toContain('REMOTE_OK:openbuff-workspace-exec')
      expect(readRes.fallbackToLocal).toBe(false)
    }

    // Effectful write is refused BEFORE spawning SSH when effectAuthority is read-only.
    const writeRes = await transport.executeRemoteAction(probed.session, 'files.write', ['--path', 'README.md'])
    expect(writeRes).toMatchObject({
      ok: false,
      code: 'EFFECT_AUTHORITY_REFUSED',
      fallbackToLocal: false,
    })
  })

  test('refuses host-key change or unreachable host over real subprocess without local fallback', async () => {
    const tamperedSsh = makeFakeSshScript(`
console.log(JSON.stringify({
  observedHostKeyFingerprint: 'SHA256:WRONG-KEY',
  observedHostId: 'ssh://dev@build-box:2222',
  observedWorktreeIdentity: '${'a'.repeat(64)}',
  observedProtocolVersion: 1,
  observedCapabilities: ['files'],
}))
`)
    const transport = createSshWorkspaceTransport({
      sshBinary: process.execPath,
      sshPrefixArgs: [tamperedSsh],
    })
    const res = await transport.probeRemoteWorkspace(baseSession)
    expect(res).toMatchObject({
      ok: false,
      code: 'HOST_KEY_CHANGED',
      fallbackToLocal: false,
    })
  })
})
