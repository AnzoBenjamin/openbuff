import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { z } from 'zod'

import { trustedKey } from './broker-key'
import { checkNativePin, policySchema } from './paired-live-arms'
import { hashSchema, modelSchema, sha256, unique } from './paired-live-corpus'
import { verifySignedReceipt } from './paired-live-evidence'
import { containsUnredactedSecret } from './schemas'

// Supplied separately by the trial operator. No provider keys or executable
// commands are read from the held-out corpus. The broker owns the worker,
// outbound BYOK admission and private reference/check fixtures.
const configSchema = z
  .object({
    schemaVersion: z.literal(1),
    socket: z.string(),
    publicKeyPem: z.string().startsWith('-----BEGIN PUBLIC KEY-----'),
    manifestSha256: hashSchema,
    workerSha256: hashSchema,
    trainingBundle: z.string().min(1).optional(),
    models: modelSchema
      .array()
      .length(2)
      .refine(
        (models) =>
          unique(models.map((model) => model.family)) &&
          unique(models.map((model) => model.modelId)),
      ),
    native: z.object({ executable: z.string(), sha256: hashSchema }).strict(),
    providerIds: z.array(z.string().min(1)).min(1).refine(unique),
    policies: policySchema
      .array()
      .min(1)
      .refine((rows) => unique(rows.map((p) => p.taskClass))),
  })
  .strict()

function externalPath(root: string, name: string) {
  const file = fs.realpathSync(name)
  const rel = path.relative(root, file)
  if (
    !path.isAbsolute(name) ||
    !(rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
  ) {
    throw new Error('Broker configuration must be outside the corpus')
  }
  return file
}

// A freshly bound Unix socket can immediately reuse its predecessor's inode.
function socketIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`
}

export function loadBroker(
  corpus: string,
  file: string,
  manifestSha256: string,
) {
  const root = fs.realpathSync(corpus)
  const location = externalPath(root, file)
  if (!fs.lstatSync(location).isFile())
    throw new Error('Invalid broker configuration')
  const config = configSchema.parse(
    JSON.parse(fs.readFileSync(location, 'utf8')),
  )
  if (config.manifestSha256 !== manifestSha256)
    throw new Error('Unpinned corpus')
  const publicKey = trustedKey(config.publicKeyPem)
  if (config.trainingBundle) externalPath(root, config.trainingBundle)
  externalPath(root, config.native.executable)
  checkNativePin(config.native)
  const socket = externalPath(root, config.socket)
  const parent = fs.statSync(path.dirname(socket))
  const endpoint = fs.lstatSync(socket, { bigint: true })
  const endpointIdentity = socketIdentity(endpoint)
  if (
    !endpoint.isSocket() ||
    !process.getuid ||
    endpoint.uid !== BigInt(process.getuid()) ||
    parent.uid !== process.getuid() ||
    (parent.mode & 0o077) !== 0
  ) {
    throw new Error('Expected private local broker socket')
  }
  return {
    ...config,
    keySha256: sha256(publicKey.export({ type: 'spki', format: 'der' })),
    async exchange(request: object, timeoutMs: number) {
      const current = fs.lstatSync(socket, { bigint: true })
      if (socketIdentity(current) !== endpointIdentity || !current.isSocket()) {
        throw new Error('Broker endpoint changed')
      }
      const nonce = randomUUID()
      const message = JSON.stringify({ schemaVersion: 1, nonce, ...request })
      const requestDigest = sha256(message)
      const response = await send(socket, message, timeoutMs)
      const body = verifySignedReceipt(publicKey, requestDigest, response)
      if (containsUnredactedSecret(body)) throw new Error('Unsafe receipt')
      return { nonce, body, signature: response.signature }
    },
  }
}
export type Broker = ReturnType<typeof loadBroker>

// One compact JSON line per connection. A lost reply might have incurred
// spend, so never replay a failed exchange. Deadline includes connection time.
function send(socket: string, message: string, timeoutMs: number) {
  return new Promise<{ body: unknown; signature: string }>(
    (resolve, reject) => {
      const channel = net.createConnection(socket)
      const timer = setTimeout(
        () => channel.destroy(new Error('Broker deadline')),
        timeoutMs,
      )
      let data = ''
      channel.setEncoding('utf8')
      channel.once('connect', () => channel.write(message + '\n'))
      channel.once('error', reject)
      channel.once('close', () => {
        clearTimeout(timer)
        reject(new Error('Missing broker response'))
      })
      channel.on('data', (chunk) => {
        data += chunk
        if (data.length > 4 * 1024 * 1024) {
          channel.destroy(new Error('Oversized receipt'))
        } else if (data.includes('\n')) {
          try {
            resolve(JSON.parse(data))
          } catch (error) {
            reject(error)
          }
          channel.destroy()
        }
      })
    },
  )
}
