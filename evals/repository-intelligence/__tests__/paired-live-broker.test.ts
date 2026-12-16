import { afterEach, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { loadBroker } from '../paired-live-broker'

const executable = path.resolve(
  import.meta.dir,
  '../../../rust/target/release/openbuff-intelligence',
)
const sha = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex')
const roots: string[] = []
const servers: net.Server[] = []
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  )
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true })
})

test('local broker exchanges only signed nonce-bound receipts over a private socket', async () => {
  if (!fs.existsSync(executable) || !process.getuid) return
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-broker-'))
  roots.push(root)
  const corpus = path.join(root, 'corpus')
  const privateDir = path.join(root, 'private')
  fs.mkdirSync(corpus)
  fs.mkdirSync(privateDir, { mode: 0o700 })
  fs.chmodSync(privateDir, 0o700)
  const socket = path.join(privateDir, 'broker.sock')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const manifestSha256 = sha('pinned manifest')
  const nativeSha256 = sha(fs.readFileSync(executable))
  const config = path.join(privateDir, 'broker.json')
  fs.writeFileSync(
    config,
    JSON.stringify({
      schemaVersion: 1,
      socket,
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
      manifestSha256,
      workerSha256: sha('worker'),
      models: [
        {
          family: 'test-family-a',
          providerId: 'fixture-provider',
          modelId: 'fixture-a',
          modelSha256: sha('model-a'),
        },
        {
          family: 'test-family-b',
          providerId: 'fixture-provider',
          modelId: 'fixture-b',
          modelSha256: sha('model-b'),
        },
      ],
      native: { executable, sha256: nativeSha256 },
      providerIds: ['fixture-provider'],
      policies: [
        {
          strategyId: 'path-affinity',
          strategyVersion: 'v1',
          taskClass: 'bug-fix',
          matchedTasks: 30,
          distinctRepos: 5,
          verifiedSuccesses: 27,
          verifiedFailures: 3,
          additionalRegressions: 0,
          ciLower95: 0.01,
        },
      ],
    }),
    { mode: 0o600 },
  )
  const server = net.createServer((channel) => {
    let input = ''
    channel.setEncoding('utf8')
    channel.on('data', (chunk) => {
      input += chunk
      if (!input.includes('\n')) return
      const request = JSON.parse(input)
      const body = { requestDigest: sha(input.slice(0, input.indexOf('\\n'))) }
      const receipt = {
        body,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(body)),
          privateKey,
        ).toString('base64'),
      }
      channel.end(JSON.stringify(receipt) + '\n')
    })
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, resolve)
  })
  const broker = loadBroker(corpus, config, manifestSha256)
  const receipt = await broker.exchange(
    { operation: 'preflight', attempt: 'offline' },
    1000,
  )
  expect(receipt.body.requestDigest).toMatch(/^[a-f0-9]{64}$/)
  expect(receipt.nonce).toMatch(/^[0-9a-f-]{36}$/)
  await expect(
    broker.exchange({ operation: 'attempt' }, 1000),
  ).resolves.toBeDefined()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  servers.splice(servers.indexOf(server), 1)
  const replacement = net.createServer()
  servers.push(replacement)
  await new Promise<void>((resolve, reject) => {
    replacement.once('error', reject)
    replacement.listen(socket, resolve)
  })
  await expect(broker.exchange({ operation: 'attempt' }, 1000)).rejects.toThrow(
    'endpoint changed',
  )
})

test('refuses broker trust material inside the corpus', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-broker-path-'))
  roots.push(root)
  const corpus = path.join(root, 'corpus')
  fs.mkdirSync(corpus)
  expect(() =>
    loadBroker(corpus, path.join(corpus, 'broker.json'), 'a'.repeat(64)),
  ).toThrow()
})
