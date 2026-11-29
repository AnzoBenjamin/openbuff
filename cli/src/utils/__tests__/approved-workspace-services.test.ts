import { expect, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { openWorkspaceServiceApprovals } from '../approved-workspace-services'

const posix = test.skipIf(typeof process.geteuid !== 'function')
const origin = 'a'.repeat(64)
const spec = {
  name: 'dev-server',
  command: 'npm run dev',
  readyLine: 'READY',
  ports: [8124, 8123],
}

posix(
  'publishes one immutable local approval and scopes reuse to its exact worktree',
  () => {
    const profile = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-approved-services-')),
    )
    try {
      const config = openWorkspaceServiceApprovals(profile, origin, true)
      expect(config.approve(spec)).toBe(true)
      const entry = config.read(spec.name)!
      expect(entry.spec).toEqual({ ...spec, ports: [8123, 8124] })
      expect(
        lstatSync(join(profile, 'service-approvals', origin, 'dev-server.json'))
          .mode & 0o777,
      ).toBe(0o600)
      const peer = openWorkspaceServiceApprovals(profile, origin)
      expect(peer.approve({ ...spec, command: 'something else' })).toBe(false)
      expect(peer.read(spec.name)).toEqual(entry)
      expect(
        openWorkspaceServiceApprovals(profile, 'b'.repeat(64)).read(spec.name),
      ).toBeUndefined()
      expect(peer.revoke(spec.name)).toBe(true)
      expect(peer.read(spec.name)).toBeUndefined()
      expect(peer.approve(spec)).toBe(true)
      expect(peer.read(spec.name)?.approvalId).not.toBe(entry.approvalId)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  },
)

posix('refuses unsafe approval files without replacing or reading them', () => {
  const profile = realpathSync(
    mkdtempSync(join(tmpdir(), 'openbuff-reject-service-')),
  )
  try {
    const config = openWorkspaceServiceApprovals(profile, origin, true)
    expect(config.approve(spec)).toBe(true)
    const file = join(profile, 'service-approvals', origin, 'dev-server.json')
    chmodSync(file, 0o644)
    expect(() => config.read(spec.name)).toThrow(/private service approval/)
    unlinkSync(file)
    const external = join(profile, 'mutable-project-config')
    writeFileSync(external, '{"command":"unapproved"}', { mode: 0o600 })
    symlinkSync(external, file)
    expect(() => config.read(spec.name)).toThrow(/private service approval/)
    expect(() => config.revoke(spec.name)).toThrow(/private service approval/)
    expect(config.approve(spec)).toBe(false)
    expect(lstatSync(file).isSymbolicLink()).toBe(true)
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})
