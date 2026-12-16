import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildSshArgv,
  createSshWorkspaceTransport,
  workspaceRequest,
  type WorkspaceRequest,
} from '../ssh-transport'

const target = { user: 'dev', hostname: 'example.test', port: 2222, hostKey: 'host.pub' }
const request: WorkspaceRequest = {
  operation: 'attach',
  name: 'sample',
  protocol: 1,
  root: '/project with spaces',
}
test('fixed SSH host protocol verifies pinned key and round-trips paths without shell interpolation', () => {
  const argv = buildSshArgv(target, '/pin', request)
  expect(argv).toContain('StrictHostKeyChecking=yes')
  expect(argv).toContain('BatchMode=yes')
  expect(argv).toContain('HostKeyAlias=openbuff-pinned')
  expect(argv).toContain('dev@example.test')
  expect(argv).toContain('-tt')
  expect(argv.slice(-4, -1)).toEqual(['openbuff', 'workspace-session', 'host'])
  expect(workspaceRequest.parse(JSON.parse(Buffer.from(argv.at(-1)!, 'base64url').toString()))).toEqual(
    request,
  )
  expect(buildSshArgv(target, '/pin', { ...request, operation: 'probe' })).toContain('-T')
})
test('invalid SSH identities, roots, ports and host protocol versions fail before dispatch', () => {
  for (const t of [
    { user: '-user' },
    { hostname: 'bad name' },
    { port: 0 },
    { remoteCli: 'not absolute' },
    { hostKey: '' },
    { hostKey: '/bad\nkey.pub' },
    { identityFile: '/bad\nidentity' },
  ]) {
    expect(() => buildSshArgv({ ...target, ...t }, '/pin', request)).toThrow()
  }
  for (const badPin of ['', '/tmp/pin"quote', '/tmp/pin\nnext']) {
    expect(() => buildSshArgv(target, badPin, request)).toThrow()
  }
  expect(() => buildSshArgv(target, '/pin', { ...request, root: 'relative' })).toThrow()
  expect(workspaceRequest.safeParse({ ...request, protocol: 2 }).success).toBe(false)
})

test('host key loader allows comments and blank lines while rejecting multi-key bundles and malformed base64', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'openbuff-hostkey-'))
  try {
    const commentedKey = path.join(directory, 'commented.pub')
    writeFileSync(commentedKey, '# pinned host key\n\nssh-ed25519 Zml4dHVyZQ== operator@example\n')
    expect(() => createSshWorkspaceTransport({ ...target, hostKey: commentedKey })).not.toThrow()

    const multiKey = path.join(directory, 'bundle.pub')
    writeFileSync(multiKey, 'ssh-ed25519 Zml4dHVyZQ== first\nssh-rsa Zml4dHVyZQ== second\n')
    expect(() => createSshWorkspaceTransport({ ...target, hostKey: multiKey })).toThrow('one OpenSSH public host key')

    const knownHostsLine = path.join(directory, 'known_hosts')
    writeFileSync(knownHostsLine, 'example.test ssh-ed25519 Zml4dHVyZQ==\n')
    expect(() => createSshWorkspaceTransport({ ...target, hostKey: knownHostsLine })).toThrow()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

const probe = {
  protocol: 1,
  root: request.root,
  hostId: 'build/1000',
  worktreeIdentity: 'a'.repeat(64),
  capabilities: ['jobs'],
}
const summary = {
  session: request.name,
  hostId: probe.hostId,
  worktreeIdentity: probe.worktreeIdentity,
  root: request.root,
  generation: '6750324a-5f55-4489-800c-f41281376e70',
  revision: 12,
  jobs: [{ jobId: 'worker:1', state: 'lost', createdAt: 35, cleanup: 'unconfirmed' } as const],
  omitted: 3,
}

function simulateHost(observed: unknown, reply: unknown = summary) {
  const directory = mkdtempSync(path.join(tmpdir(), 'openbuff-transport-'))
  const hostKey = path.join(directory, 'host.pub')
  const calls: WorkspaceRequest[] = []
  const warnings: string[] = []
  try {
    writeFileSync(hostKey, 'ssh-ed25519 Zml4dHVyZQ==\n')
    const connect = createSshWorkspaceTransport({ ...target, hostKey }, {
      ssh(argv, options) {
        const sent = workspaceRequest.parse(JSON.parse(Buffer.from(argv.at(-1)!, 'base64url').toString()))
        calls.push(sent)
        expect(argv).toContain('StrictHostKeyChecking=yes')
        if (sent.operation === 'tasks') {
          expect(argv).toContain('-T')
          expect(options.stdio).not.toBe('inherit')
          expect(options.maxBuffer).toBeLessThanOrEqual(128 * 1024)
        }
        return { status: 0, stdout: JSON.stringify(sent.operation === 'probe' ? observed : reply) }
      },
      warn(message) { warnings.push(message) },
    })
    return { calls, warnings, connect }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('Jobs-only v1 host permits status with explicit degradation while full control stays refused', () => {
  const { calls, warnings, connect } = simulateHost(probe)
  connect({ ...request, operation: 'status' }, false)
  expect(calls.map((call) => call.operation)).toEqual(['probe', 'status'])
  expect(calls[1]!.identity).toBe(probe.worktreeIdentity)
  expect(warnings.join(' ')).toContain('files, changes, agents, terminals')
  for (const operation of ['start', 'attach'] as const) {
    expect(() => connect({ ...request, operation }, true)).toThrow()
  }
  expect(calls.slice(2).map((call) => call.operation)).toEqual(['probe', 'probe'])
  const partial = simulateHost({ ...probe, capabilities: ['terminals', 'jobs'] })
  expect(() => partial.connect(request, true)).toThrow()
  expect(partial.calls).toHaveLength(1)
})

test('an explicit task sharing grant only goes to the start request after a matching probe', () => {
  const full = { ...probe, capabilities: ['files', 'changes', 'agents', 'jobs', 'terminals'] }
  const { calls, warnings, connect } = simulateHost(full)
  const start = { ...request, operation: 'start' as const, shareTasks: true as const, detached: true }
  connect(start, true)
  expect(calls).toEqual([
    { ...request, operation: 'probe' },
    { ...start, identity: probe.worktreeIdentity },
  ])
  expect(warnings).toEqual([])
  expect(() => connect({ ...start, identity: 'f'.repeat(64) }, true)).toThrow('worktree identity')
  expect(calls.slice(2).map((call) => call.operation)).toEqual(['probe'])
})

test('ungranted control never probes and incompatible reads never dispatch', () => {
  const control = simulateHost(probe)
  expect(() => control.connect({ ...request, operation: 'start', detached: true }, false)).toThrow('--allow-interactive')
  expect(control.calls).toHaveLength(0)
  for (const observed of [
    { ...probe, capabilities: ['files'] },
    { ...probe, protocol: 2 },
    { ...probe, root: '/replaced' },
  ]) {
    for (const operation of ['status', 'tasks'] as const) {
      const { calls, connect } = simulateHost(observed)
      expect(() => connect({ ...request, operation }, false)).toThrow()
      expect(calls.map((call) => call.operation)).toEqual(['probe'])
    }
  }
})

test('task reads are bound to the probed scope and reject extra controls, logs and mismatched replies', () => {
  const tasks = { ...request, operation: 'tasks' as const }
  const { calls, connect } = simulateHost(probe)
  expect(connect(tasks, false)).toEqual(summary)
  expect(calls.map((call) => call.operation)).toEqual(['probe', 'tasks'])
  expect(calls[1]!.identity).toBe(probe.worktreeIdentity)
  for (const patch of [
    { session: 'other' }, { hostId: 'other' }, { worktreeIdentity: 'other' }, { root: '/other' },
    { output: 'private' }, { jobs: [{ ...summary.jobs[0], canStop: true }] },
    { jobs: Array(129).fill(summary.jobs[0]) },
  ]) {
    expect(() => simulateHost(probe, { ...summary, ...patch }).connect(tasks, false)).toThrow()
  }
  expect(workspaceRequest.safeParse({ ...tasks, shareTasks: true }).success).toBe(false)
  expect(workspaceRequest.safeParse({ ...tasks, takeover: true }).success).toBe(false)
})
