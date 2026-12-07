import { expect, test } from 'bun:test'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { RepositoryAuthorityClient } from '../repository-authority-client'

async function fixture(run: (endpoint: string, requests: Record<string, any>[]) => Promise<void>, mode = 'normal') {
  const directory = await mkdtemp(join(tmpdir(), 'publication-wire-'))
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\openbuff-authority-test-${randomUUID()}` : join(directory, 'authority.sock')
  const requests: Record<string, any>[] = []
  const server = createServer(socket => {
    let buffer = ''
    socket.on('data', bytes => {
      buffer += bytes.toString()
      for (let end; (end = buffer.indexOf('\n')) >= 0;) {
        const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); requests.push(message)
        if (message.op === 'hello') socket.write(JSON.stringify({ ok: true, backend: 'native', epoch: 2 }) + '\n')
        else if (message.op === 'commit-transaction-with-publication-check') {
          if (mode === 'old') socket.write(JSON.stringify({ ok: false, error: 'unknown-operation' }) + '\n')
          else if (mode === 'null') socket.write('null\n')
          else if (mode === 'replay') socket.write(JSON.stringify({ ok: true, status: 'committed', transactionId: message.transactionId, publicationCheckReplayed: true }) + '\n')
          else if (mode === 'omit') socket.write(JSON.stringify({ ok: true, status: 'committed' }) + '\n')
          else socket.write(JSON.stringify({ ok: true, publicationCheck: { transactionId: mode === 'wrong' ? 'foreign' : message.transactionId } }) + '\n')
        } else if (message.op === 'authorize-publication') socket.write(JSON.stringify({ ok: true, transactionId: message.transactionId, status: message.authorized ? 'committed' : 'aborted', restored: [] }) + '\n')
      }
    })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve) })
  try { await run(endpoint, requests) } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }) }
}
const input = { epoch: 2, ticket: 'owner', transactionId: 'exact', changes: [{ scope: 'source', basis: 'sha256:before', contentHex: '61', generation: 1, requireParent: true, expectedIdentity: { dev: '1', ino: '2' } }] }

test('publication callback runs once on its exact challenge before a terminal commit', () => fixture(async (socketPath, requests) => {
  const { client } = await RepositoryAuthorityClient.connect({ socketPath })
  try {
    let checked = 0
    expect(await client.commitTransaction(input, () => { checked++; expect(requests.at(-1)?.op).toBe('commit-transaction-with-publication-check') })).toMatchObject({ status: 'committed' })
    expect(checked).toBe(1)
    expect(requests.at(-1)).toEqual({ op: 'authorize-publication', transactionId: 'exact', authorized: true })
  } finally { client.close() }
}))
test('failed callback refuses authorization and leaves a terminal aborted result', () => fixture(async (socketPath, requests) => {
  const { client } = await RepositoryAuthorityClient.connect({ socketPath })
  try {
    expect(await client.commitTransaction(input, () => { throw new Error('owner lost') })).toMatchObject({ status: 'aborted' })
    expect(requests.at(-1)?.authorized).toBe(false)
  } finally { client.close() }
}))
for (const mode of ['old', 'wrong', 'omit', 'null']) test(`publication protocol refuses ${mode} daemon behavior without authorizing`, () => fixture(async (socketPath, requests) => {
  const { client } = await RepositoryAuthorityClient.connect({ socketPath })
  try {
    let checked = false
    await expect(client.commitTransaction(input, () => { checked = true })).rejects.toThrow()
    expect(checked).toBe(false); expect(requests.some(request => request.op === 'authorize-publication')).toBe(false)
  } finally { client.close() }
}, mode))
test('an explicitly identified terminal replay returns the daemon receipt without running a new guard', () => fixture(async (socketPath, requests) => {
  const { client } = await RepositoryAuthorityClient.connect({ socketPath })
  try {
    expect(await client.commitTransaction(input, () => { throw new Error('terminal replay must not run callback') })).toMatchObject({ transactionId: 'exact', status: 'committed', publicationCheckReplayed: true })
    expect(requests.some(request => request.op === 'authorize-publication')).toBe(false)
  } finally { client.close() }
}, 'replay'))
test('an event-loop-blocking check cannot authorize after the absolute request deadline', () => fixture(async (socketPath, requests) => {
  const { client } = await RepositoryAuthorityClient.connect({ socketPath, timeoutMs: 30 })
  try {
    await expect(client.commitTransaction(input, () => {
      const until = performance.now() + 80
      while (performance.now() < until) { /* Deliberately block delivery of the timer. */ }
    })).rejects.toThrow('timed out')
    expect(requests.some(request => request.op === 'authorize-publication')).toBe(false)
  } finally { client.close() }
}))
test('callback completion after the request deadline cannot authorize publication', () => fixture(async (socketPath, requests) => {
  const { client } = await RepositoryAuthorityClient.connect({ socketPath, timeoutMs: 50 })
  let finish!: () => void
  try {
    const pending = new Promise<void>(resolve => { finish = resolve })
    await expect(client.commitTransaction(input, () => pending)).rejects.toThrow('timed out')
    finish(); await Promise.resolve(); await Promise.resolve()
    expect(requests.some(request => request.op === 'authorize-publication')).toBe(false)
  } finally { client.close() }
}))
