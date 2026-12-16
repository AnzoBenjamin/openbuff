import { request } from 'node:http'
import { z } from 'zod'

import { summarizeLatencies } from './schemas'
import type { EmbedFn } from '../../packages/indexer/src/semantic'

// The only supported host is a locally provisioned Ollama installation. Never
// load provider configuration, pull models, follow redirects or use a proxy.
export const localModel = 'qwen3-embedding:0.6b'
const dimension = 1024

export function localModelPin(env: NodeJS.ProcessEnv): string | undefined {
  const sha256 = env.OPENBUFF_BENCH_QWEN3_EMBEDDING_SHA256
  if (sha256 === undefined) return undefined
  return validateModelPin(sha256)
}

export function validateModelPin(sha256: string) {
  if (
    typeof sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    /^(.)\1+$/.test(sha256)
  ) {
    throw new Error(
      'Expected an explicit lowercase SHA-256 pin for the local embedding model',
    )
  }
  return sha256
}

export class LocalModelError extends Error {}

const inventory = z.object({
  models: z.array(z.object({ name: z.string() }).passthrough()),
})

// Check both the installed tag and the loaded model. An Ollama cloud alias
// can have a local manifest and a digest even when it has no local weights.
export function verifyLocalModel(response: unknown, pin: string) {
  const parsed = inventory.safeParse(response)
  if (!parsed.success) throw new LocalModelError('invalid-model-inventory')
  const matches = parsed.data.models.filter((row) => row.name === localModel)
  if (!matches.length) throw new LocalModelError('local-model-missing')
  const model = matches[0]!
  if (
    matches.length !== 1 ||
    model.digest !== pin ||
    (model.model !== undefined && model.model !== localModel) ||
    model.remote_host ||
    model.remote_model ||
    !z.object({ format: z.literal('gguf') }).safeParse(model.details).success
  ) {
    throw new LocalModelError('local-model-pin-mismatch')
  }
}

async function ollama(
  route: 'tags' | 'ps' | 'embed',
  texts?: string[],
): Promise<unknown> {
  const signal = AbortSignal.timeout(texts ? 120_000 : 5_000)
  try {
    return await new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: 11434,
          path: `/api/${route}`,
          method: texts ? 'POST' : 'GET',
          agent: false,
          signal,
          headers: { 'content-type': 'application/json' },
        },
        (res) => {
          res.on('error', reject)
          if (res.statusCode !== 200) {
            res.destroy()
            reject(new LocalModelError('local-model-http-error'))
            return
          }
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            body += chunk
            if (body.length > 2 * 1024 * 1024) {
              res.destroy()
              reject(new LocalModelError('oversized-model-reply'))
            }
          })
          res.on('end', () => {
            try {
              resolve(JSON.parse(body))
            } catch {
              reject(new LocalModelError('invalid-model-reply'))
            }
          })
        },
      )
      req.on('error', reject)
      req.end(
        texts
          ? JSON.stringify({ model: localModel, input: texts, truncate: false })
          : undefined,
      )
    })
  } catch (err) {
    if (err instanceof LocalModelError) throw err
    throw new LocalModelError(
      signal.aborted ? 'local-model-timeout' : 'local-model-unreachable',
    )
  }
}

const embeddings = z.object({
  model: z.literal(localModel),
  embeddings: z.array(z.array(z.number().finite()).length(dimension)),
})

export async function openLocalModel(pin: string) {
  validateModelPin(pin)
  const verifyInstalled = async () =>
    verifyLocalModel(await ollama('tags'), pin)
  await verifyInstalled()
  let embedded = 0
  // createSourceIndex deliberately falls back on provider errors. Preserve
  // the reason (including timeouts) even if the SDK returns lexical hits.
  let failure: LocalModelError | undefined
  const embedder: EmbedFn = async (texts) => {
    if (failure) throw failure
    try {
      const reply = embeddings.safeParse(await ollama('embed', texts))
      if (
        !reply.success ||
        reply.data.embeddings.length !== texts.length ||
        reply.data.embeddings.some((v) => !v.some((x) => x !== 0))
      ) {
        throw new LocalModelError('invalid-embedding')
      }
      verifyLocalModel(await ollama('ps'), pin)
      embedded += texts.length
      return reply.data.embeddings
    } catch (error) {
      if (error instanceof LocalModelError) failure = error
      throw error
    }
  }
  embedder.maxBatchSize = 8
  embedder.cacheKey = JSON.stringify(['ollama', localModel, pin, dimension])
  return {
    embedder,
    verifyInstalled,
    get failure() {
      return failure
    },
    get embedded() {
      return embedded
    },
  }
}

type Channels = {
  semantic?: string
  activeChannels?: string[]
  omittedChannels?: string[]
}

export function confirmHybrid(evidence: Channels) {
  return (
    evidence.semantic === 'ready' &&
    evidence.activeChannels?.includes('lexical') === true &&
    evidence.activeChannels.includes('vector') &&
    evidence.omittedChannels?.length === 0
  )
}

// Never compute a percentile from just the successful subset of a run.
export function confirmedHybridLatency(
  attempts: readonly (Channels & { elapsedMs: number })[],
  expected: number,
) {
  if (
    !attempts.length ||
    attempts.length !== expected ||
    !attempts.every(confirmHybrid)
  )
    return undefined
  return summarizeLatencies(attempts.map((a) => a.elapsedMs))
}
