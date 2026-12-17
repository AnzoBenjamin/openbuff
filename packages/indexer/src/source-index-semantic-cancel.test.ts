import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSourceIndex } from './source-index'
import { closeIndexStorage } from './durable-index-store'

const executable = resolve(
  import.meta.dir,
  '../../../rust/target/release',
  process.platform === 'win32'
    ? 'openbuff-intelligence.exe'
    : 'openbuff-intelligence',
)
test.skipIf(
  !existsSync(executable) &&
    process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1',
)(
  'cancelled semantic warmup cannot publish provider results after the query has ended',
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'source-semantic-cancel-')),
    )
    writeFileSync(
      join(root, 'module.ts'),
      'export function SemanticDeadlineCanary() {}\n',
    )
    let started!: () => void, finish!: (vectors: number[][]) => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const reply = new Promise<number[][]>((resolve) => {
      finish = resolve
    })
    const source = createSourceIndex({
      root,
      config: {
        backend: 'rust-sqlite',
        semantic: { enabled: true, model: 'cancelled-model' },
      },
      env: { OPENBUFF_INTELLIGENCE_BINARY: executable },
      embedder: Object.assign(
        async (_texts: string[]) => {
          started()
          return reply
        },
        { cacheKey: 'cancelled-model' },
      ),
    })
    const startupDeadline = AbortSignal.timeout(2_000)
    try {
      await source.reconcile()
      const native = await source.nativeClient!()
      const before = await native.getStatus()
      const stop = new AbortController()
      const query = source.query('semantic evidence', {
        signal: stop.signal,
        timeoutMs: 5_000,
      })
      const outcome = query.then(
        () => ({ error: undefined as unknown }),
        (error) => ({ error }),
      )
      await Promise.race([
        entered,
        outcome.then(() => {
          throw Error('Query returned without embedding')
        }),
        new Promise<never>((_, reject) =>
          startupDeadline.addEventListener(
            'abort',
            () => reject(Error('Embedding callback was never entered')),
            { once: true },
          ),
        ),
      ])
      stop.abort(new Error('cancel semantic preparation'))
      expect(String((await outcome).error)).toContain(
        'cancel semantic preparation',
      )
      finish([[1, 0]])
      // Join a round trip after the resolved provider continuation.
      await native.getStatus()
      const inventory = await native.embeddingInputs({
        modelFingerprint: 'probe-other-model',
        limit: 64,
      })
      expect(inventory.inputs.length).toBeGreaterThan(0)
      const after = await native.getStatus()
      expect(after.generation).toBe(before.generation)
      expect(after.retrievalDigest).toBe(before.retrievalDigest)
    } finally {
      finish?.([[1, 0]])
      await (await source.nativeClient!()).shutdown().catch(() => {})
      await source.close()
      await closeIndexStorage(root)
      rmSync(root, { recursive: true, force: true })
    }
  },
  15_000,
)
