import { expect, spyOn, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { IndexManager } from '@codebuff/indexer'
import { createSourceIndex } from '@codebuff/indexer/source-index'
import {
  closeRepositoryIntelligenceV2Sessions,
  getNativeIndexClient,
} from '@codebuff/indexer/repository-service-client'
import {
  nativeBinary,
  startNativeRepositoryAuthority,
} from './fixtures/native-repository-authority'

test.skipIf(!nativeBinary)(
  'public SDK controllers release their own connections and keep the shared publisher alive',
  async () => {
    const { createSourceIndex: create } = await import('../index')
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bound-release-')))
    const root = join(dir, 'repo')
    mkdirSync(root)
    writeFileSync(
      join(root, 'logic.ts'),
      'export function AdjustQuantity() {}\n',
    )
    const daemon = await startNativeRepositoryAuthority(
      root,
      join(dir, 'daemon'),
    )
    try {
      const options = {
        root,
        config: {},
        env: { OPENBUFF_REPOSITORY_AUTHORITY_SOCKET: daemon.socketPath },
      }
      const first = create(options)
      const second = create(options)
      const [a, b] = await Promise.all([
        first.query('AdjustQuantity'),
        second.query('AdjustQuantity'),
      ])
      expect(a.snapshot?.snapshotId).toBe(b.snapshot?.snapshotId)
      expect(a.status.backend).toBe('rust-sqlite')
      expect(b.results[0]?.path).toBe('logic.ts')
      const liveClient = await second.nativeClient!()
      const inFlight = first.query('AdjustQuantity')
      const closing = first.close()
      await expect(first.query('other')).rejects.toThrow(/closed/i)
      expect((await inFlight).results[0]?.path).toBe('logic.ts')
      await closing
      await first.close()
      await expect(first.status()).rejects.toThrow(/closed/i)
      expect((await liveClient.getStatus()).totalIndexed).toBe(1)
      writeFileSync(
        join(root, 'logic.ts'),
        'export function AdjustCount() {}\n',
      )
      await second.changed({ complete: true, changedPaths: ['logic.ts'] })
      expect((await second.query('AdjustCount')).results[0]?.path).toBe(
        'logic.ts',
      )
      await second.close()
      await expect(liveClient.getStatus()).rejects.toThrow(/closed/i)
    } finally {
      await closeRepositoryIntelligenceV2Sessions(root)
      await daemon.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  30_000,
)

test.skipIf(!nativeBinary)(
  'the bound daemon owns compiler references, semantic queries and edits',
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bound-engine-')))
    const root = join(dir, 'repo')
    mkdirSync(root)
    writeFileSync(
      join(root, 'invoice.ts'),
      'export function calculateInvoice() {}\n',
    )
    writeFileSync(join(root, 'caller.ts'), 'calculateInvoice()\n')
    writeFileSync(join(root, 'private.ts'), 'export const PrivateCanary = 1\n')
    const manager = spyOn(IndexManager, 'getInstance')
    const daemon = await startNativeRepositoryAuthority(
      root,
      join(dir, 'daemon'),
    )
    try {
      const env = {
        OPENBUFF_REPOSITORY_AUTHORITY_SOCKET: daemon.socketPath,
        OPENBUFF_INTELLIGENCE_BINARY: join(dir, 'unavailable-standalone'),
      }
      const inputs: string[] = []
      const embedder = Object.assign(
        async (texts: string[]) => {
          inputs.push(...texts)
          return texts.map((t) =>
            t.includes('invoice.ts') || t === 'payment' ? [1, 0] : [0, 1],
          )
        },
        { cacheKey: 'local-test' },
      )
      const source = createSourceIndex({
        root,
        env,
        embedder,
        config: {
          exclude: ['private.ts'],
          semantic: { enabled: true, model: 'test/embedding' },
        },
      })
      const first = await source.query('payment', {
        focusPaths: ['invoice.ts', 'private.ts'],
      })
      expect(first.status.totalIndexed).toBe(2)
      expect(first.status.backend).toBe('rust-sqlite')
      expect(first.results[0]?.path).toBe('invoice.ts')
      expect(first.results[0]?.matchedOn).toContain('semantic')
      expect(first.focusFiles?.map((file) => file.path)).toEqual(['invoice.ts'])
      expect(inputs.join('\n')).not.toMatch(/private.ts|PrivateCanary/)
      const client = await getNativeIndexClient({ root, env })
      expect(await source.nativeClient?.()).toBe(client)
      expect(client.supportedCapabilities).toContain('submit_precise')
      const head = await client.getStatus()
      const pin = await client.openGeneration()
    expect(await client.cancel({ pinHandle: String(pin.pinHandle) })).toMatchObject({ releasedPin: true })
    const secondPin = await client.openGeneration()
    expect(await client.cancel({ pinHandle: String(secondPin.pinHandle) })).toMatchObject({ releasedPin: true })
    const result = await client.submitPrecise({
        generation: Number(head.generation),
        sourceDigest: String(head.sourceDigest),
        producer: 'scip-typescript',
        edges: [{ from: 'caller.ts', to: 'invoice.ts' }],
      })
      expect(result.accepted).toBe(1)
      expect(result.retrievalDigest).not.toBe(head.retrievalDigest)
      expect((await client.getStatus()).sourceDigest).toBe(head.sourceDigest)
      const refs = () =>
        source.query('invoice.ts', { mode: 'references', from: 'invoice.ts' })
      expect((await refs()).results.map((row) => row.path)).toEqual([
        'caller.ts',
      ])
      writeFileSync(join(root, 'caller.ts'), 'export const NewCaller = 1\n')
      await source.changed({ complete: true, changedPaths: ['caller.ts'] })
      expect((await refs()).results).toHaveLength(0)
      expect(
        (await source.query('NewCaller')).results.some((row) =>
          row.symbols?.includes('NewCaller'),
        ),
      ).toBe(true)
      rmSync(join(root, '.openbuff/repository-authority-store.json'))
      await expect(source.query('NewCaller')).rejects.toThrow(/binding changed/)
      await expect(source.changed({ complete: false })).rejects.toThrow(
        /binding changed/,
      )
      expect(manager).not.toHaveBeenCalled()
    } finally {
      manager.mockRestore()
      await closeRepositoryIntelligenceV2Sessions(root)
      await daemon.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  30_000,
)
