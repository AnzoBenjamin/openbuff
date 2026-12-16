import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { runScipIngest } from '@codebuff/indexer/scip-runner'
import type { IndexStatus } from '@codebuff/indexer'
import type { SourceIndexController } from '@codebuff/indexer/source-index'

import { handleIndexCommand, handleIndexCommandBlocks } from '../index-command'

function nativeFixture(root = '/virtual/project') {
  const events: string[] = []
  const status: IndexStatus = {
    backend: 'rust-sqlite',
    state: 'ready',
    ready: true,
    stale: false,
    refreshing: false,
    semantic: 'ready',
    totalIndexed: 27,
    indexAge: 1000,
    diagnostics: [],
    message: 'Published.',
  }
  const source: SourceIndexController = {
    root,
    async status() {
      events.push('status')
      return status
    },
    async reconcile(force) {
      events.push(`reconcile:${force}`)
      return true
    },
    async embedded() {
      events.push('embedded?')
      return undefined
    },
    async query(text, options) {
      events.push(`${options?.mode}:${text}:${options?.limit}`)
      return {
        results: [],
        ready: true,
        totalIndexed: 27,
        indexAge: 1000,
        indexMutationEpoch: 1,
        status,
      }
    },
    async changed() {},
    async warmVectors() {
      return 0
    },
  }
  const basis = {
    generation: 2,
    sourceDigest: 'source',
    retrievalDigest: 'graph',
    cursor: 5,
    overlayRevision: 5,
    pending: false,
    totalIndexed: 27,
    unresolvedGaps: [],
  }
  const client = {
    handle: 'worktree',
    supportedCapabilities: ['recover'],
    async lookupFiles({ paths }: { paths: readonly string[] }) {
      events.push(`lookup:${paths.join(',')}`)
      return {
        ...basis,
        results: paths
          .filter((p) => p !== 'absent.ts')
          .map((path) => ({ path })),
      }
    },
    async getStatus() {
      events.push('diagnose')
      return { ...basis }
    },
    async recover() {
      events.push('recover')
      return { state: 'completed', recovery: { restoredGeneration: 2 } }
    },
  }
  const deps = {
    getSourceIndex: () => source,
    getNativeClient: async (root: string) => {
      expect(root).toBe(source.root)
      return client
    },
    getSessionId: () => 'chat',
    getTagQueryStatus: () => {
      events.push('tags')
      return { total: 1, available: [], missing: ['ts.scm'] }
    },
  }
  return { deps, source, client, basis, events }
}

describe('shared source /index', () => {
  test('plain and structured status and rebuild use the selected source', async () => {
    const { deps, events, source } = nativeFixture()
    const status = await handleIndexCommand('', deps)
    expect(status).toContain('Index status: ready.')
    expect(status).toContain('rust-sqlite')
    expect(status).toContain('Vector embeddings: ready')
    const block = await handleIndexCommandBlocks('rebuild', deps)
    if (typeof block === 'string') throw Error(block)
    expect(block.corpusLine).toBe('27 indexed files.')
    expect(block.messageLine).toContain('rust-sqlite')
    expect(block.messageLine).toContain('Index refresh requested')
    expect(events).toEqual(['status', 'reconcile:true', 'status'])
    source.reconcile = async () => false
    expect(await handleIndexCommand('rebuild', deps)).toContain('pending')
  })

  test('explain also uses the selected source, including in the blocks path', async () => {
    const { deps, events } = nativeFixture()
    expect(await handleIndexCommandBlocks('explain my fn', deps)).toContain(
      '27 indexed files',
    )
    expect(events).toEqual(['explain:my fn:10'])
  })

  test('unavailable or disabled views never select a second engine', async () => {
    const { deps, source, events } = nativeFixture()
    source.status = async () => {
      throw Error('Authority offline')
    }
    expect(await handleIndexCommand('status', deps)).toContain(
      'Authority offline',
    )
    expect(
      await handleIndexCommand('rebuild', { getSourceIndex: () => undefined }),
    ).toContain('disabled')
    expect(events).toEqual([])
  })

  test('tag-query degradation is still applied to a shared embedded source', async () => {
    const { deps, source } = nativeFixture()
    const current = await source.status()
    source.status = async () => ({ ...current, backend: 'embedded' })
    expect(await handleIndexCommand('status', deps)).toContain(
      'degraded: no queries',
    )
  })

  test('native recovery requires read-only diagnosis and a current, single-use chat receipt', async () => {
    const { deps, events, basis } = nativeFixture()
    const diagnose = async () => {
      const result = await handleIndexCommand('recover', deps)
      expect(result).toContain('read-only')
      expect(result).not.toContain('Lock path')
      const receipt = /Recovery receipt: (\S+)/.exec(result)?.[1]
      expect(receipt).toBeTruthy()
      return `recover --apply ${receipt}`
    }
    const first = await diagnose()
    expect(await handleIndexCommand('recover --apply bad', deps)).toContain(
      'refused',
    )
    expect(
      await handleIndexCommand(first, { ...deps, getSessionId: () => 'other' }),
    ).toContain('refused')
    basis.generation++
    expect(await handleIndexCommand(first, deps)).toContain('refused')
    expect(events).not.toContain('recover')
    const next = await diagnose()
    expect(await handleIndexCommandBlocks(next, deps)).toContain('rust-sqlite')
    expect(events.slice(-3)).toEqual(['recover', 'reconcile:true', 'status'])
    expect(await handleIndexCommand(next, deps)).toContain('refused')
    expect(events.filter((event) => event === 'recover')).toHaveLength(1)
  })

  test('native SCIP chains acknowledged generations and forwards only eligible file pairs and exclusions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-scip-'))
    try {
      const { deps, client, events, basis } = nativeFixture(root)
      const submissions: unknown[] = []
      const paths = [
        'target.ts',
        'source.ts',
        'absent.ts',
        '.env',
        'ignored.ts',
        'excluded.ts',
        'missing.ts',
      ]
      for (const path of paths.slice(0, -1)) writeFileSync(join(root, path), '')
      writeFileSync(join(root, '.gitignore'), 'ignored.ts\n')
      const documents = paths.map((relative_path, i) => ({
        relative_path,
        occurrences: ['symbol one', 'symbol two'].map((symbol) => ({
          symbol,
          range: [0, 0, 1],
          symbol_roles: i === 0 ? 1 : 0,
        })),
      }))
      const native = {
        ...client,
        supportedCapabilities: ['submit_precise', 'lookup_files'],
        async submitPrecise(request: unknown) {
          submissions.push(request)
          basis.generation += 3 // Require the acknowledged value, even if non-consecutive.
          return {
            accepted: 1,
            generation: basis.generation,
            retrievalDigest: 'new-graph',
          }
        },
      }
      const options = {
        ...deps,
        indexing: { exclude: ['excluded.ts'], cacheDir: '.cache-index' },
        getNativeClient: async () => native,
        runScipIngest: ((dir, options) => {
          events.push(`run:${options?.indexers?.join(',')}`)
          return runScipIngest(dir, {
            ...options,
            asyncRunner: async ({ argv }) => {
              if (argv[0] === 'index')
                writeFileSync(argv[2]!, JSON.stringify({ documents }))
              return { status: 0, stdout: '', stderr: '' }
            },
          })
        }) satisfies typeof runScipIngest,
      }
      const output = await handleIndexCommand('scip typescript,python', options)
      expect(events.slice(0, 4)).toEqual([
        'embedded?',
        'reconcile:false',
        'diagnose',
        'run:typescript',
      ])
      expect(events.filter((e) => e.startsWith('lookup:')).join()).not.toMatch(
        /\.env|ignored.ts|excluded.ts|missing.ts/,
      )
      expect(events.filter((e) => e === 'diagnose')).toHaveLength(1)
      expect(submissions).toEqual(
        ['scip-typescript', 'scip-python'].map((producer, i) => ({
          producer,
          generation: i === 0 ? 2 : 5,
          sourceDigest: 'source',
          edges: [{ from: 'source.ts', to: 'target.ts' }],
          exclude: ['excluded.ts', '.cache-index', '.cache-index/'],
        })),
      )
      expect(output).toContain('generation 8')
      expect(output).toContain('2 precise edges accepted')
      expect(output).toContain('missing.ts')
      expect(output).toContain('absent.ts')
      expect(output).not.toContain('symbol one')
      native.submitPrecise = async (request) => {
        submissions.push(request)
        basis.generation++
        throw Error('generation changed')
      }
      const stale = await handleIndexCommand('scip typescript', options)
      expect(stale).toContain('generation changed')
      expect(stale).not.toContain('1 precise edges accepted')
      expect(submissions).toHaveLength(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('refuses to run native producers without a reconciled generation', async () => {
    const { deps, source, events, client, basis } = nativeFixture()
    const options = {
      ...deps,
      getNativeClient: async () => ({
        ...client,
        supportedCapabilities: ['submit_precise', 'lookup_files'],
        async submitPrecise() {
          throw Error('Unexpected submission')
        },
      }),
      async runScipIngest() {
        events.push('run')
        return { results: [], mergedTotal: 0 }
      },
    }
    basis.sourceDigest = ''
    expect(await handleIndexCommand('scip', options)).toContain('rebuild')
    basis.sourceDigest = 'source'
    source.reconcile = async () => false
    expect(await handleIndexCommand('scip', options)).toContain('rebuild')
    expect(events).not.toContain('run')
  })

  test('unsupported native SCIP does not launch a producer or pretend to merge', async () => {
    const { deps, events } = nativeFixture()
    const output = await handleIndexCommandBlocks('scip typescript', {
      ...deps,
      async runScipIngest() {
        events.push('run')
        return { results: [], mergedTotal: 0 }
      },
    })
    expect(output).toContain('SCIP')
    expect(output).toContain('generation')
    expect(output).not.toContain('merged')
    expect(events).not.toContain('run')
  })
})
