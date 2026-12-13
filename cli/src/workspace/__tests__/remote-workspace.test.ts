import { describe, expect, test } from 'bun:test'

import {
  REMOTE_WORKSPACE_PROTOCOL_VERSION,
  authorizeRemoteAction,
  resolveRemoteReconnect,
  verifyRemoteHostKey,
  type RemoteWorkspaceSession,
} from '../remote-workspace'

const baseSession: RemoteWorkspaceSession = {
  host: {
    hostId: 'ssh://dev@build-box:22',
    hostname: 'build-box',
    port: 22,
    user: 'dev',
    hostKeyFingerprint: 'SHA256:expected-key-fingerprint',
    protocolVersion: REMOTE_WORKSPACE_PROTOCOL_VERSION,
  },
  scope: {
    hostId: 'ssh://dev@build-box:22',
    remoteRoot: '/srv/worktrees/openbuff',
    worktreeIdentity: '1'.repeat(64),
    capabilities: ['files', 'changes', 'agents', 'jobs', 'terminals'],
  },
  connectionTrust: 'verified',
  effectAuthority: 'read-only',
}

describe('P10 SSH and remote workspace parity', () => {
  test('host key mismatch is refused and never falls back to local', () => {
    expect(verifyRemoteHostKey('SHA256:a', 'SHA256:b')).toMatchObject({
      ok: false,
      code: 'HOST_KEY_CHANGED',
    })

    const decision = resolveRemoteReconnect(baseSession, {
      reachable: true,
      observedHostKeyFingerprint: 'SHA256:tampered-key',
      observedHostId: baseSession.host.hostId,
      observedWorktreeIdentity: baseSession.scope.worktreeIdentity,
    })
    expect(decision).toMatchObject({
      ok: false,
      code: 'HOST_KEY_CHANGED',
      fallbackToLocal: false,
    })
  })

  test('unreachable host or wrong worktree refuses reconnect without local fallback', () => {
    expect(resolveRemoteReconnect(baseSession, { reachable: false })).toMatchObject({
      ok: false,
      code: 'HOST_UNREACHABLE',
      fallbackToLocal: false,
    })

    expect(
      resolveRemoteReconnect(baseSession, {
        reachable: true,
        observedHostKeyFingerprint: baseSession.host.hostKeyFingerprint,
        observedHostId: baseSession.host.hostId,
        observedWorktreeIdentity: '2'.repeat(64),
      }),
    ).toMatchObject({
      ok: false,
      code: 'WORKTREE_MISMATCH',
      fallbackToLocal: false,
    })
  })

  test('older host capability degradation is explicit and never widens capabilities', () => {
    const decision = resolveRemoteReconnect(baseSession, {
      reachable: true,
      observedHostKeyFingerprint: baseSession.host.hostKeyFingerprint,
      observedHostId: baseSession.host.hostId,
      observedWorktreeIdentity: baseSession.scope.worktreeIdentity,
      observedProtocolVersion: 1,
      observedCapabilities: ['files', 'changes'],
    })

    expect(decision.ok).toBe(true)
    if (!decision.ok) return
    expect(decision.fallbackToLocal).toBe(false)
    expect(decision.degradedCapabilities).toEqual(['agents', 'jobs', 'terminals'])
    expect(decision.notice).toContain('terminals')
    expect(authorizeRemoteAction(decision.session, 'files.read')).toEqual({ ok: true })
    expect(authorizeRemoteAction(decision.session, 'terminals.start')).toMatchObject({
      ok: false,
      code: 'MISSING_CAPABILITY',
    })
  })

  test('connection trust is distinct from effect authority and PLAN refuses mutations', () => {
    // Verified connection with read-only effectAuthority allows reads, refuses writes/control.
    expect(authorizeRemoteAction(baseSession, 'files.read')).toEqual({ ok: true })
    expect(authorizeRemoteAction(baseSession, 'changes.read')).toEqual({ ok: true })
    expect(authorizeRemoteAction(baseSession, 'files.write')).toMatchObject({
      ok: false,
      code: 'EFFECT_AUTHORITY_REFUSED',
    })
    expect(authorizeRemoteAction(baseSession, 'git.mutate')).toMatchObject({
      ok: false,
      code: 'EFFECT_AUTHORITY_REFUSED',
    })

    // Explicit effectAuthority grant allows mutations on negotiated capabilities.
    const granted: RemoteWorkspaceSession = { ...baseSession, effectAuthority: 'granted' }
    expect(authorizeRemoteAction(granted, 'files.write')).toEqual({ ok: true })
    expect(authorizeRemoteAction(granted, 'terminals.start')).toEqual({ ok: true })

    // PLAN mode refuses effectful actions even when capabilities exist.
    const planSession: RemoteWorkspaceSession = { ...baseSession, effectAuthority: 'plan-refused' }
    expect(authorizeRemoteAction(planSession, 'jobs.control')).toMatchObject({
      ok: false,
      code: 'EFFECT_AUTHORITY_REFUSED',
    })
  })
})

test('reconnect requires a supported explicit protocol and cannot acquire new capabilities', () => {
  const session: RemoteWorkspaceSession = {
    ...baseSession,
    scope: { ...baseSession.scope, capabilities: ['files'] },
  }
  const probe = {
    reachable: true,
    observedHostId: session.host.hostId,
    observedHostKeyFingerprint: session.host.hostKeyFingerprint,
    observedWorktreeIdentity: session.scope.worktreeIdentity,
    observedCapabilities: ['jobs', 'files'] as const,
  }
  for (const observedProtocolVersion of [undefined, 99])
    expect(resolveRemoteReconnect(session, { ...probe, observedProtocolVersion }).ok).toBe(false)
  const result = resolveRemoteReconnect(session, { ...probe, observedProtocolVersion: 1 })
  expect(result.ok && result.session.scope.capabilities).toEqual(['files'])
})
