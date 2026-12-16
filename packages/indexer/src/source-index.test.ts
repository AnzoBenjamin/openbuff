import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { IndexManager } from './index-manager'
import { closeIndexStorage } from './durable-index-store'
import { closeRepositoryIntelligenceV2Sessions } from './repository-service-client'
import { createSourceIndex } from './source-index'

const binary = resolve(
  import.meta.dir,
  '../../../rust/target/release/openbuff-intelligence',
)
const roots: string[] = []
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'engine-')))
  roots.push(root)
  writeFileSync(
    join(root, 'invoice.ts'),
    'export function QuokkaAlgebra() {}\n',
  )
  return root
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await closeRepositoryIntelligenceV2Sessions(root)
    await closeIndexStorage(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(
  process.platform === 'win32' ||
    (!existsSync(binary) &&
      process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'),
)(
  'native mutation epoch follows the persisted snapshot across controller lifetimes',
  async () => {
    const root = fixture()
    async function readOnce() {
      const source = createSourceIndex({
        root,
        config: { backend: 'rust-sqlite' },
        env: { OPENBUFF_INTELLIGENCE_BINARY: binary },
      })
      try {
        const result = await source.query('QuokkaAlgebra')
        const revision = result.snapshot?.workspaceRevision
        if (typeof revision !== 'number')
          throw new Error('Missing native generation')
        expect(result.indexMutationEpoch).toBe(revision)
        return result.indexMutationEpoch
      } finally {
        await source.close()
      }
    }
    const before = await readOnce()
    writeFileSync(
      join(root, 'invoice.ts'),
      'export function QuokkaAlgebra() { return 42 }\n',
    )
    const after = await readOnce()
    expect(after).toBeGreaterThan(before)
    expect(await readOnce()).toBe(after)
  },
  20_000,
)

test('explicit native cannot silently start an embedded publisher', async () => {
  const root = fixture()
  const source = createSourceIndex({
    root,
    config: { backend: 'rust-sqlite' },
    env: { OPENBUFF_INTELLIGENCE_BINARY: join(root, 'missing') },
  })
  const manager = spyOn(IndexManager, 'getInstance')
  try {
    await expect(source.query('QuokkaAlgebra')).rejects.toThrow()
    expect(manager).not.toHaveBeenCalled()
  } finally {
    manager.mockRestore()
  }
})

test.skipIf(
  process.platform === 'win32' ||
    (!existsSync(binary) &&
      process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'),
)(
  'native coverage matches the walker and refills across cap and policy changes',
  async () => {
    const root = fixture()
    const { walkProjectDetailed } = await import('./file-walker')
    const paths = [
      'invoice.ts',
      'a.ts',
      'alpha/1.ts',
      'alpha/2.ts',
      'bravo/1.ts',
      'ignored/a.ts',
      'aaa.png',
      'alpha/0.key',
    ]
    for (const file of paths.slice(1)) {
      mkdirSync(resolve(root, file, '..'), { recursive: true })
      writeFileSync(join(root, file), 'export function QuokkaAlgebra() {}\n')
    }
    const env = { OPENBUFF_INTELLIGENCE_BINARY: binary }
    for (const [maxFiles, exclude] of [
      [3, ['ignored']],
      [3, ['ignored']],
      [10, ['bravo']],
    ] as const) {
      const config = {
        backend: 'rust-sqlite' as const,
        maxFiles,
        exclude: [...exclude],
      }
      const source = createSourceIndex({ root, config, env })
      const expected = await walkProjectDetailed(root, config.exclude, maxFiles)
      const answer = await source.query('QuokkaAlgebra', { focusPaths: paths })
      const status = await source.status()
      expect(answer.status.coverage).toMatchObject({
        maxFiles,
        truncated: expected.truncated,
        skippedFiles: expected.skippedFiles,
        skippedPrefixes: expected.skippedPrefixes,
      })
      expect(status.coverage).toEqual(answer.status.coverage)
      expect(status.state).toBe(expected.truncated ? 'degraded' : 'ready')
      expect(answer.focusFiles?.map((f) => f.path).sort()).toEqual(
        expected.files.map((f) => f.relativePath).sort(),
      )
      if (existsSync(join(root, 'a.ts'))) {
        rmSync(join(root, 'a.ts'))
        await source.changed({ deletedPaths: ['a.ts'], complete: true })
      }
      await closeRepositoryIntelligenceV2Sessions(root)
    }
  },
  20000,
)

test.skipIf(
  process.platform !== 'linux' ||
    (!existsSync(binary) &&
      process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'),
)(
  'watch limits report uncovered roots without inventing file truncation',
  async () => {
    const root = fixture()
    mkdirSync(join(root, 'src'))
    writeFileSync(
      join(root, 'src/helper.ts'),
      'export function Sidekick() {}\n',
    )
    const source = createSourceIndex({
      root,
      config: { backend: 'rust-sqlite', watchBudget: { maxWatches: 1 } },
      env: { OPENBUFF_INTELLIGENCE_BINARY: binary },
    })
    const answer = await source.query('Sidekick')
    expect(answer.results[0]?.path).toBe('src/helper.ts')
    for (const status of [answer.status, await source.status()]) {
      expect(status.state).toBe('degraded')
      expect(status.freshness).toBe('unverified')
      expect(status.coverage).toMatchObject({
        truncated: false,
        skippedFiles: 0,
        skippedPrefixes: [],
        watch: {
          active: true,
          complete: false,
          watchedDirectories: 1,
          uncoveredRoots: ['src'],
        },
      })
    }
  },
)

test.skipIf(
  process.platform === 'win32' ||
    (!existsSync(binary) &&
      process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'),
)(
  'warm native search reuses complete inventory only for its model and generation',
  async () => {
    const root = fixture()
    const calls: string[] = []
    const create = (model: string) =>
      createSourceIndex({
        root,
        config: { backend: 'rust-sqlite', semantic: { enabled: true, model } },
        env: { OPENBUFF_INTELLIGENCE_BINARY: binary },
        embedder: Object.assign(
          async (texts: string[]) => {
            calls.push(...texts)
            return texts.map(() => [1, 0])
          },
          { cacheKey: model, maxBatchSize: 1 },
        ),
      })
    const source = create('one')
    const other = create('two')
    const client = await source.nativeClient!()
    const scan = spyOn(client, 'embeddingInputs')
    try {
      const first = await source.query('payment')
      expect(first.vectorMethod).toBe('exhaustive')
      expect(first.status.semantic).toBe('ready')
      expect((await source.query('balance')).activeChannels).toContain('vector')
      expect(scan).toHaveBeenCalledTimes(1)
      expect(calls.filter((t) => t.includes('invoice.ts'))).toHaveLength(1)
      writeFileSync(
        join(root, 'invoice.ts'),
        'export function FreshInvoice() {}\n',
      )
      await source.changed({ complete: true, changedPaths: ['invoice.ts'] })
      expect((await source.query('payment')).activeChannels).toContain('vector')
      expect(scan).toHaveBeenCalledTimes(2)
      expect(calls.filter((t) => t.includes('FreshInvoice'))).toHaveLength(1)
      expect((await other.query('payment')).activeChannels).toContain('vector')
      expect(calls.filter((t) => t.includes('FreshInvoice'))).toHaveLength(2)
      expect((await source.query('balance')).activeChannels).toContain('vector')
      expect(scan).toHaveBeenCalledTimes(3)
      const racing = createSourceIndex({
        root,
        config: {
          backend: 'rust-sqlite',
          semantic: { enabled: true, model: 'race' },
        },
        env: { OPENBUFF_INTELLIGENCE_BINARY: binary },
        embedder: Object.assign(
          async (texts: string[]) => {
            if (texts[0] === 'concurrent') {
              writeFileSync(
                join(root, 'new.ts'),
                'export function LateArrival() {}\n',
              )
              await source.changed({ complete: true, changedPaths: ['new.ts'] })
            }
            calls.push(...texts)
            return texts.map(() => [1, 0])
          },
          { cacheKey: 'race' },
        ),
      })
      try {
        const edited = await racing.query('concurrent')
        expect(edited.status.semantic).toBe('building')
        expect((await racing.query('next')).status.semantic).toBe('ready')
        expect(calls.filter((t) => t.includes('LateArrival'))).toHaveLength(1)
      } finally {
        await racing.close()
      }
    } finally {
      scan.mockRestore()
      await Promise.all([source.close(), other.close()])
    }
  },
  20000,
)

for (const backend of ['embedded', 'rust-sqlite'] as const) {
  test.skipIf(
    backend === 'rust-sqlite' &&
      (process.platform === 'win32' ||
        (!existsSync(binary) &&
          process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1')),
  )(
    `one ${backend} engine answers focus, ranked, status and edits`,
    async () => {
      const root = fixture()
      const source = createSourceIndex({
        root,
        config: { backend },
        env: { OPENBUFF_INTELLIGENCE_BINARY: binary },
      })
      const manager = spyOn(IndexManager, 'getInstance')
      try {
        const first = await source.query('QuokkaAlgebra', {
          focusPaths: ['invoice.ts'],
        })
        expect(first.status.backend).toBe(backend)
        expect(first.ready).toBe(true)
        expect(first.focusFiles?.[0]?.symbols).toContain('QuokkaAlgebra')
        expect(first.results[0]?.path).toBe('invoice.ts')
        writeFileSync(
          join(root, 'invoice.ts'),
          'export function ZebraTrillium() {}\n',
        )
        await source.changed({
          complete: true,
          changedPaths: ['invoice.ts'],
          revision: 11,
        })
        const next = await source.query('ZebraTrillium')
        expect(next.results[0]?.symbols).toContain('ZebraTrillium')
        expect(next.snapshot?.snapshotId).not.toBe(first.snapshot?.snapshotId)
        expect((await source.query('QuokkaAlgebra')).results).toHaveLength(0)
        expect((await source.status()).ready).toBe(true)
        if (backend === 'rust-sqlite') expect(manager).not.toHaveBeenCalled()
        else expect(manager).toHaveBeenCalled()
      } finally {
        manager.mockRestore()
      }
    },
    20000,
  )
}
