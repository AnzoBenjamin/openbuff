export const REMOTE_WORKSPACE_PROTOCOL_VERSION = 1

export type RemoteWorkspaceCapability = 'files' | 'changes' | 'agents' | 'jobs' | 'terminals'

export type RemoteEffectAuthority = 'read-only' | 'granted' | 'plan-refused'

export type RemoteHostIdentity = Readonly<{
  hostId: string
  hostname: string
  port: number
  user: string
  hostKeyFingerprint: string
  protocolVersion: number
}>

export type RemoteWorktreeScope = Readonly<{
  hostId: string
  remoteRoot: string
  worktreeIdentity: string
  capabilities: readonly RemoteWorkspaceCapability[]
}>

export type RemoteWorkspaceSession = Readonly<{
  host: RemoteHostIdentity
  scope: RemoteWorktreeScope
  connectionTrust: 'verified' | 'unverified'
  effectAuthority: RemoteEffectAuthority
}>

export type RemoteWorkspaceAction =
  | 'files.read'
  | 'changes.read'
  | 'agents.read'
  | 'jobs.read'
  | 'files.write'
  | 'git.mutate'
  | 'jobs.control'
  | 'terminals.start'

export type RemoteReconnectProbe = Readonly<{
  reachable: boolean
  observedHostKeyFingerprint?: string
  observedHostId?: string
  observedWorktreeIdentity?: string
  observedProtocolVersion?: number
  observedCapabilities?: readonly RemoteWorkspaceCapability[]
}>

export type RemoteReconnectDecision =
  | Readonly<{
      ok: true
      session: RemoteWorkspaceSession
      degradedCapabilities: readonly RemoteWorkspaceCapability[]
      notice?: string
      fallbackToLocal: false
    }>
  | Readonly<{
      ok: false
      code:
        | 'HOST_UNREACHABLE'
        | 'HOST_KEY_CHANGED'
        | 'HOST_MISMATCH'
        | 'WORKTREE_MISMATCH'
        | 'UNSUPPORTED_PROTOCOL'
      reason: string
      fallbackToLocal: false
    }>

export type RemoteActionDecision =
  | Readonly<{ ok: true }>
  | Readonly<{
      ok: false
      code: 'UNVERIFIED_CONNECTION' | 'MISSING_CAPABILITY' | 'EFFECT_AUTHORITY_REFUSED'
      reason: string
    }>

const ACTION_CAPABILITY: Record<RemoteWorkspaceAction, RemoteWorkspaceCapability> = {
  'files.read': 'files',
  'files.write': 'files',
  'changes.read': 'changes',
  'git.mutate': 'changes',
  'agents.read': 'agents',
  'jobs.read': 'jobs',
  'jobs.control': 'jobs',
  'terminals.start': 'terminals',
}

const EFFECTFUL_ACTIONS = new Set<RemoteWorkspaceAction>([
  'files.write',
  'git.mutate',
  'jobs.control',
  'terminals.start',
])

const ALL_CAPABILITIES: readonly RemoteWorkspaceCapability[] = [
  'files',
  'changes',
  'agents',
  'jobs',
  'terminals',
]

export function verifyRemoteHostKey(
  expectedFingerprint: string,
  observedFingerprint: string,
): { ok: true } | { ok: false; code: 'HOST_KEY_CHANGED'; reason: string } {
  if (!expectedFingerprint || !observedFingerprint || expectedFingerprint !== observedFingerprint) {
    return {
      ok: false,
      code: 'HOST_KEY_CHANGED',
      reason: 'Remote SSH host key fingerprint changed or is missing; connection refused.',
    }
  }
  return { ok: true }
}

/**
 * Evaluate reconnect against the exact remote host and worktree identity.
 * Invariant: reconnect NEVER falls back to local workspace paths or local execution.
 */
export function resolveRemoteReconnect(
  session: RemoteWorkspaceSession,
  probe: RemoteReconnectProbe,
): RemoteReconnectDecision {
  if (!probe.reachable) {
    return {
      ok: false,
      code: 'HOST_UNREACHABLE',
      reason: `Remote host ${session.host.hostname} is unreachable. Retained view remains read-only; no local fallback.`,
      fallbackToLocal: false,
    }
  }

  const keyCheck = verifyRemoteHostKey(
    session.host.hostKeyFingerprint,
    probe.observedHostKeyFingerprint ?? '',
  )
  if (!keyCheck.ok) {
    return {
      ok: false,
      code: 'HOST_KEY_CHANGED',
      reason: keyCheck.reason,
      fallbackToLocal: false,
    }
  }

  if (session.scope.hostId !== session.host.hostId || probe.observedHostId !== session.host.hostId) {
    return {
      ok: false,
      code: 'HOST_MISMATCH',
      reason: 'Remote host identity changed during reconnect; refusing to bind to a different host.',
      fallbackToLocal: false,
    }
  }

  if (probe.observedWorktreeIdentity !== session.scope.worktreeIdentity) {
    return {
      ok: false,
      code: 'WORKTREE_MISMATCH',
      reason: 'Remote worktree identity does not match the expected worktree; reconnect refused.',
      fallbackToLocal: false,
    }
  }

  const observedProtocol = probe.observedProtocolVersion
  if (
    observedProtocol !== REMOTE_WORKSPACE_PROTOCOL_VERSION ||
    session.host.protocolVersion !== observedProtocol ||
    !Array.isArray(probe.observedCapabilities) ||
    probe.observedCapabilities.some((c) => typeof c !== 'string')
  ) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PROTOCOL',
      reason: 'Remote host advertised an unsupported workspace protocol version.',
      fallbackToLocal: false,
    }
  }

  const capabilities = Object.freeze(
    session.scope.capabilities.filter(
      (c) => ALL_CAPABILITIES.includes(c) && probe.observedCapabilities!.includes(c),
    ),
  )
  const degradedCapabilities = Object.freeze(
    session.scope.capabilities.filter((c) => !capabilities.includes(c)),
  )

  const nextSession: RemoteWorkspaceSession = Object.freeze({
    ...session,
    host: Object.freeze({ ...session.host, protocolVersion: observedProtocol }),
    scope: Object.freeze({ ...session.scope, capabilities }),
    connectionTrust: 'verified',
  })

  return {
    ok: true,
    session: nextSession,
    degradedCapabilities,
    ...(degradedCapabilities.length > 0
      ? {
          notice: `Remote host does not advertise: ${degradedCapabilities.join(', ')}. Those actions remain disabled.`,
        }
      : {}),
    fallbackToLocal: false,
  }
}

/**
 * Connection trust is distinct from effect authority:
 * verifying an SSH connection permits read-only observation of negotiated capabilities,
 * while mutating or control actions require explicit effect authority.
 */
export function authorizeRemoteAction(
  session: RemoteWorkspaceSession,
  action: RemoteWorkspaceAction,
): RemoteActionDecision {
  if (
    session.connectionTrust !== 'verified' ||
    session.host.protocolVersion !== REMOTE_WORKSPACE_PROTOCOL_VERSION ||
    session.scope.hostId !== session.host.hostId
  ) {
    return {
      ok: false,
      code: 'UNVERIFIED_CONNECTION',
      reason: 'Remote host connection trust is not verified.',
    }
  }

  const requiredCapability = ACTION_CAPABILITY[action]
  if (!session.scope.capabilities.includes(requiredCapability)) {
    return {
      ok: false,
      code: 'MISSING_CAPABILITY',
      reason: `Remote host does not advertise the "${requiredCapability}" capability for ${action}.`,
    }
  }

  if (EFFECTFUL_ACTIONS.has(action) && session.effectAuthority !== 'granted') {
    return {
      ok: false,
      code: 'EFFECT_AUTHORITY_REFUSED',
      reason:
        session.effectAuthority === 'plan-refused'
          ? `Action ${action} is refused in PLAN mode on remote host.`
          : `Connection trust alone does not grant effect authority for ${action}.`,
    }
  }

  return { ok: true }
}
