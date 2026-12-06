import { expect, test } from 'bun:test'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { isRepositoryAuthorityEndpoint, RepositoryAuthorityClient } from '../repository-authority-client'

test('authority endpoints admit only local Windows pipes and absolute Unix sockets', () => {
  expect(isRepositoryAuthorityEndpoint('\\\\.\\pipe\\openbuff-authority-test_1', 'win32')).toBe(true)
  for (const name of ['\\\\server\\pipe\\openbuff-authority-test', '\\\\?\\pipe\\openbuff-authority-test',
    '\\\\.\\pipe\\other-service', '\\\\.\\pipe\\openbuff-authority-../escape',
    '\\\\.\\pipe\\openbuff-authority-a\\nested', '\\\\.\\pipe\\openbuff-authority-',
    '\\\\.\\pipe\\openbuff-authority-a\0', 'relative.sock', 'C:\\temp\\authority.sock', '/tmp/authority.sock']) {
    expect(isRepositoryAuthorityEndpoint(name, 'win32')).toBe(false)
  }
  expect(isRepositoryAuthorityEndpoint('/tmp/authority.sock', 'linux')).toBe(true)
  expect(isRepositoryAuthorityEndpoint('/tmp/authority.sock', 'darwin')).toBe(true)
  expect(isRepositoryAuthorityEndpoint('relative.sock', 'linux')).toBe(false)
  expect(isRepositoryAuthorityEndpoint('/tmp/a\0', 'linux')).toBe(false)
})

test('invalid authority endpoint rejects before connecting', async () => {
  await expect(RepositoryAuthorityClient.connect({ socketPath: 'relative.sock' })).rejects.toThrow('absolute Unix socket or local Windows')
})

test.skipIf(process.platform !== 'win32')('SDK negotiates, sends requests and reports daemon loss over a real local named pipe', async () => {
  const socketPath = `\\\\.\\pipe\\openbuff-authority-client-${randomUUID()}`
  const connections = new Set<net.Socket>()
  const server = net.createServer(socket => {
    connections.add(socket); socket.on('close', () => connections.delete(socket))
    let buffered = ''
    socket.on('data', data => {
      buffered += data.toString()
      let index: number
      while ((index = buffered.indexOf('\n')) >= 0) {
        const request = JSON.parse(buffered.slice(0, index)); buffered = buffered.slice(index + 1)
        const record = { repositoryId: 'pipe-test', root: 'C:\\fixture', backend: 'native', epoch: 2, phase: 'native-active', namespace: 'ns', protocol: 1, storeSchema: 1 }
        socket.write(JSON.stringify({ ok: true, ...record, ...(request.op === 'status' ? { tickets: 0 } : {}) }) + '\n')
      }
    })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
  let client: RepositoryAuthorityClient | undefined
  try {
    const opened = await RepositoryAuthorityClient.connect({ socketPath })
    client = opened.client
    expect(opened.record.repositoryId).toBe('pipe-test')
    expect((await client.status()).epoch).toBe(2)
    for (const socket of connections) socket.destroy()
    await Bun.sleep(10)
    await expect(client.status()).rejects.toThrow()
  } finally {
    client?.close()
    for (const socket of connections) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
