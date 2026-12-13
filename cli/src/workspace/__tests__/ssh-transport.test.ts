import { expect, test } from 'bun:test'
import { buildSshArgv, workspaceRequest, type WorkspaceRequest } from '../ssh-transport'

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
  ]) {
    expect(() => buildSshArgv({ ...target, ...t }, '/pin', request)).toThrow()
  }
  expect(() => buildSshArgv(target, '/pin', { ...request, root: 'relative' })).toThrow()
  expect(workspaceRequest.safeParse({ ...request, protocol: 2 }).success).toBe(false)
})
