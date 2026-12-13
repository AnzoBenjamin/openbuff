import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildIndexStatusContentBlock,
  handleIndexCommand,
  handleIndexCommandBlocks,
} from '../index-command'

/** Minimal valid MetadataIndex fixture for the /index scip seams. */
const scipSnapshot = {
  version: '2' as const,
  projectRoot: '/root',
  builtAt: 1,
  fileCount: 0,
  files: {},
  graph: { nodes: {}, edges: [] as Array<never> },
}

const createDeps = (overrides: Record<string, unknown> = {}) => {
  const manager = {
    markStale: () => {},
    ensureBuilt: () => {},
    waitUntilReady: async () => {},
    query: () => ({
      results: [],
      ready: true,
      totalIndexed: 42,
      indexAge: 65_000,
      snapshot: { snapshotId: 'snap-1' },
      status: {
        state: 'ready' as const,
        ready: true,
        stale: false,
        refreshing: false,
        semantic: 'unavailable' as const,
        totalIndexed: 42,
        indexAge: 65_000,
        diagnostics: [],
        message: 'Index ready.',
      },
    }),
    queryBlended: async () => ({
      results: [
        {
          path: 'src/auth.ts',
          score: 12.345,
          matchedOn: ['symbol'],
          explanation: 'Defines authenticate.',
        },
      ],
      ready: true,
      totalIndexed: 42,
      indexAge: 65_000,
      status: {
        state: 'ready' as const,
        ready: true,
        stale: false,
        refreshing: false,
        semantic: 'unavailable' as const,
        totalIndexed: 42,
        indexAge: 65_000,
        diagnostics: [],
        message: 'Index ready.',
      },
    }),
    isSemanticReady: () => false,
    getSnapshot: () => scipSnapshot,
    adoptMergedIndex: async () => true,
    ...overrides,
  }
  return {
    manager,
    deps: {
      getManager: () => ({
        enabled: true,
        semanticEnabled: true,
        manager,
      }),
      // P3-T4: the scip tests must not hit the real getProjectRoot() (unset
      // in tests); a stub root keeps the runner seam fully injectable.
      getRoot: () => scipSnapshot.projectRoot,
    },
  }
}

describe('/index command', () => {
  test('reports readiness, age, corpus size, and semantic fallback', async () => {
    const { deps } = createDeps()

    const result = await handleIndexCommand('status', deps)

    expect(result).toContain('Index status: ready')
    expect(result).toContain('42 indexed files')
    expect(result).toContain('Age: 1m')
    expect(result).toContain('metadata-only fallback')
  })

  test('renders stale, degraded, coverage, and parser diagnostics faithfully', async () => {
    const { deps } = createDeps({
      query: () => ({
        results: [],
        ready: true,
        totalIndexed: 100,
        indexAge: 2_000,
        status: {
          state: 'degraded' as const,
          ready: true,
          stale: true,
          refreshing: true,
          semantic: 'failed' as const,
          totalIndexed: 100,
          indexAge: 2_000,
          diagnostics: [
            { filePath: 'src/bad.ts', stage: 'parse', message: 'syntax error' },
          ],
          coverage: {
            truncated: true,
            maxFiles: 100,
            skippedFiles: 12,
            skippedPrefixes: ['vendor'],
          },
          message: 'Index ready with parser diagnostics.',
        },
      }),
    })

    const result = await handleIndexCommand('status', deps)

    expect(result).toContain('degraded · refreshing')
    expect(result).toContain('Coverage: partial')
    expect(result).toContain('src/bad.ts (parse): syntax error')
    expect(result).toContain('failed (metadata-only fallback)')
  })

  test('requests a safe refresh and waits for status', async () => {
    let marked = false
    let ensured = false
    let waited = false
    const { deps } = createDeps({
      markStale: () => {
        marked = true
      },
      ensureBuilt: () => {
        ensured = true
      },
      waitUntilReady: async () => {
        waited = true
      },
    })

    const result = await handleIndexCommand('rebuild', deps)

    expect({ marked, ensured, waited }).toEqual({
      marked: true,
      ensured: true,
      waited: true,
    })
    expect(result).toContain('Index refresh requested')
  })

  test('explains ranked results with provenance', async () => {
    const { deps } = createDeps()

    const result = await handleIndexCommand('explain authentication', deps)

    expect(result).toContain('src/auth.ts')
    expect(result).toContain('matched symbol')
    expect(result).toContain('Defines authenticate.')
  })

  test('reports disabled indexing without creating a manager', async () => {
    const result = await handleIndexCommand('status', {
      getManager: () => ({
        enabled: false,
        semanticEnabled: false,
        manager: null,
      }),
    })

    expect(result).toContain('disabled in openbuff.json')
    expect(result).toContain('read_subtree, glob, or code_search')
  })
})

describe('buildIndexStatusContentBlock prefix parsing', () => {
  const baseResult = () => ({
    results: [] as Array<{ path: string; score: number }>,
    ready: true,
    totalIndexed: 99,
    indexAge: 61_000,
    status: {
      state: 'ready' as const,
      ready: true,
      stale: false,
      refreshing: false,
      semantic: 'ready' as const,
      totalIndexed: 99,
      indexAge: 61_000,
      diagnostics: [] as Array<{
        filePath: string
        stage: string
        message: string
      }>,
      message: 'Index ready.',
    },
  })

  test('strips Corpus:/Age:/Vector: prefixes correctly', () => {
    const result = baseResult()
    const block = buildIndexStatusContentBlock(result, true, true)

    expect(block.statusLine).toContain('Index status: ready')
    expect(block.corpusLine).toBe('99 indexed files.')
    expect(block.corpusLine).not.toContain('Corpus:')
    expect(block.ageLine).toBe('1m')
    expect(block.ageLine).not.toContain('Age:')
    expect(block.vectorLine).toBe('ready')
    expect(block.vectorLine).not.toContain('Vector embeddings:')
    expect(block.hintLine).toContain('Use /index explain')
    expect(block.lines.length).toBeGreaterThan(3)
  })

  test('parses coverage and diagnostics when present', () => {
    const result = {
      ...baseResult(),
      status: {
        ...baseResult().status,
        state: 'degraded' as const,
        refreshing: true,
        coverage: {
          truncated: true,
          maxFiles: 100,
          skippedFiles: 5,
          skippedPrefixes: ['vendor'],
        },
        diagnostics: [
          { filePath: 'src/bad.ts', stage: 'parse', message: 'oops' },
          { filePath: 'src/bad2.ts', stage: 'index', message: 'fail' },
        ],
      },
    }
    const block = buildIndexStatusContentBlock(result, false, true)

    expect(block.coverageLine).toContain('Coverage: partial')
    expect(block.diagnosticsLines).toBeDefined()
    expect(block.diagnosticsLines?.[0]).toContain('Diagnostics:')
    expect(block.diagnosticsLines?.join('\n')).toContain('src/bad.ts')
  })

  test('handles empty age and vector disabled', () => {
    const result = {
      ...baseResult(),
      indexAge: 0,
      status: { ...baseResult().status, indexAge: 0 },
    }
    const block = buildIndexStatusContentBlock(result, false, false)

    expect(block.ageLine).toBe('not available')
    expect(block.vectorLine).toBe('disabled')
  })

  test('handles not-ready hint and zero corpus edge', () => {
    const result = {
      results: [],
      ready: false,
      totalIndexed: 0,
      indexAge: 0,
      status: {
        state: 'building' as const,
        ready: false,
        stale: false,
        refreshing: true,
        semantic: 'building' as const,
        totalIndexed: 0,
        indexAge: 0,
        diagnostics: [],
        message: 'Building index...',
      },
    }
    const block = buildIndexStatusContentBlock(result, false, true)

    expect(block.corpusLine).toBe('0 indexed files.')
    expect(block.hintLine).toContain('Retry shortly')
  })

  test('corpus singular vs plural boundary', () => {
    const one = {
      ...baseResult(),
      status: { ...baseResult().status, totalIndexed: 1 },
    }
    const block = buildIndexStatusContentBlock(one, true, true)
    expect(block.corpusLine).toBe('1 indexed file.')
  })
})

describe('handleIndexCommandBlocks disabled vs status/rebuild', () => {
  test('returns disabled block without corpus/age/vector', async () => {
    const block = (await handleIndexCommandBlocks('status', {
      getManager: () => ({
        enabled: false,
        semanticEnabled: false,
        manager: null,
      }),
    })) as import('../../types/chat').IndexStatusContentBlock

    expect(block.type).toBe('index-status')
    expect(block.statusLine).toContain('disabled in openbuff.json')
    expect(block.corpusLine).toBe('')
    expect(block.ageLine).toBe('')
    expect(block.vectorLine).toBe('')
    expect(block.lines[0]).toContain('disabled')
  })

  test('status parses same as buildIndexStatusContentBlock', async () => {
    const { deps, manager } = createDeps()
    const expected = buildIndexStatusContentBlock(
      manager.query(),
      manager.isSemanticReady(),
      true,
    )
    const block = (await handleIndexCommandBlocks(
      'status',
      deps,
    )) as import('../../types/chat').IndexStatusContentBlock

    expect(block.statusLine).toBe(expected.statusLine)
    expect(block.corpusLine).toBe(expected.corpusLine)
    expect(block.ageLine).toBe(expected.ageLine)
    expect(block.vectorLine).toBe(expected.vectorLine)
  })

  test('rebuild prefixes message and lines', async () => {
    const { deps } = createDeps()
    const block = (await handleIndexCommandBlocks(
      'rebuild',
      deps,
    )) as import('../../types/chat').IndexStatusContentBlock

    expect(block.messageLine).toContain('Index refresh requested')
    expect(block.messageLine).toContain('\n')
    expect(block.lines[0]).toContain('Index refresh requested')
    expect(block.lines[1]).toContain('Index status:')
    expect(block.corpusLine).not.toContain('Corpus:')
    expect(block.corpusLine).toContain('indexed files')
  })

  test('disabled rebuild path also returns disabled block', async () => {
    const block = (await handleIndexCommandBlocks('rebuild', {
      getManager: () => ({
        enabled: false,
        semanticEnabled: false,
        manager: null,
      }),
    })) as import('../../types/chat').IndexStatusContentBlock
    expect(block.statusLine).toContain('disabled')
  })
})

describe('/index scip', () => {
  test('renders per-indexer lines, the total, and adopts the merged snapshot', async () => {
    const mergedIndex = {
      ...scipSnapshot,
      graph: {
        nodes: {},
        edges: [
          {
            from: 'file:a.ts',
            to: 'file:b.ts',
            type: 'references' as const,
            weight: 0.9,
            confidence: 'precise' as const,
          },
        ],
      },
    }
    const adoptions: Array<{ merged: unknown; expectedSnapshotId: string }> = []
    const { deps } = createDeps({
      adoptMergedIndex: async (
        merged: unknown,
        expectedSnapshotId: string,
      ) => {
        adoptions.push({ merged, expectedSnapshotId })
        return true
      },
    })
    let capturedOpts: { index?: unknown; indexers?: string[] } | undefined
    const runScipIngest = async (
      _root: string,
      opts?: { index?: unknown; indexers?: string[] },
    ) => {
      capturedOpts = opts
      return {
        results: [
          { indexer: 'typescript', status: 'ok' as const, edgesMerged: 12 },
          {
            indexer: 'python',
            status: 'unavailable' as const,
            error: 'scip-python not available (detection exit -1)',
          },
        ],
        mergedTotal: 12,
        mergedIndex,
      }
    }

    const result = await handleIndexCommand('scip typescript', {
      ...deps,
      runScipIngest,
    })

    expect(result).toContain('typescript: ok (12 precise edges merged)')
    expect(result).toContain(
      'python: unavailable — scip-python not available (detection exit -1)',
    )
    expect(result).toContain(
      'SCIP ingestion: 12 precise edges merged across 2 indexer(s).',
    )
    expect(result).toContain('adopted')
    expect(adoptions).toHaveLength(1)
    expect(adoptions[0]!.merged).toBe(mergedIndex)
    expect(adoptions[0]!.expectedSnapshotId).toBe('snap-1')
    expect(capturedOpts!.index).toBe(scipSnapshot)
    expect(capturedOpts!.indexers).toEqual(['typescript'])
  })

  test('hints at PATH install when every indexer is unavailable', async () => {
    const { deps } = createDeps()
    const runScipIngest = async () => ({
      results: [
        {
          indexer: 'typescript',
          status: 'unavailable' as const,
          error: 'scip-typescript not available (detection exit -1)',
        },
      ],
      mergedTotal: 0,
    })

    const result = await handleIndexCommand('scip', { ...deps, runScipIngest })

    expect(result).toContain(
      'typescript: unavailable — scip-typescript not available (detection exit -1)',
    )
    expect(result).toContain(
      'SCIP ingestion: 0 precise edges merged across 1 indexer(s).',
    )
    expect(result).toContain('PATH')
    expect(result).not.toContain('adopted')
  })

  test('forwards the execution context and preserves policy refusal without a PATH install hint', async () => {
    const { deps } = createDeps()
    const context = { execution: {} } as NonNullable<import('../index-command').IndexCommandDeps['executionContext']>
    let received: unknown
    const result = await handleIndexCommand('scip', { ...deps, executionContext: context,
      runScipIngest: async (_root, options) => {
        received = options?.executionContext
        return { results: [{ indexer: 'typescript', status: 'unavailable',
          error: 'execution-denied: policy rejected launch',
          executionRefusal: { ok: false, reason: 'denied', cause: 'policy rejected launch' },
        }], mergedTotal: 0 }
      },
    })
    expect(received).toBe(context)
    expect(result).toContain('execution-denied: policy rejected launch')
    expect(result).not.toContain('PATH')
  })

  test('renders a runner failure fail-open instead of throwing', async () => {
    const { deps } = createDeps()
    const runScipIngest = async () => {
      throw new Error('indexer exploded')
    }

    const result = await handleIndexCommand('scip', { ...deps, runScipIngest })

    expect(result).toContain('SCIP ingestion failed: indexer exploded')
  })

  test('discards merged edges when a concurrent rebuild swapped the snapshot', async () => {
    const { deps } = createDeps({ adoptMergedIndex: async () => false })
    const runScipIngest = async () => ({
      results: [
        { indexer: 'typescript', status: 'ok' as const, edgesMerged: 5 },
      ],
      mergedTotal: 5,
      mergedIndex: scipSnapshot,
    })

    const result = await handleIndexCommand('scip', { ...deps, runScipIngest })

    expect(result).toContain(
      'Index rebuilt during scan; merged edges discarded',
    )
    expect(result).toContain('rerun /index scip')
  })

  test('reports not-ready when the manager has no snapshot', async () => {
    const { deps } = createDeps({ getSnapshot: () => null })

    const result = await handleIndexCommand('scip', deps)

    expect(result).toBe('Index not ready; run /index rebuild first.')
  })

  test('respects the disabled index state', async () => {
    const result = await handleIndexCommand('scip', {
      getManager: () => ({
        enabled: false,
        semanticEnabled: false,
        manager: null,
      }),
    })

    expect(result).toContain('disabled in openbuff.json')
  })

  test('blocks path returns the scip report as a string like explain', async () => {
    const { deps } = createDeps()
    const runScipIngest = async () => ({
      results: [
        { indexer: 'typescript', status: 'ok' as const, edgesMerged: 3 },
      ],
      mergedTotal: 3,
      mergedIndex: scipSnapshot,
    })

    const result = await handleIndexCommandBlocks('scip', {
      ...deps,
      runScipIngest,
    })

    expect(typeof result).toBe('string')
    expect(result as string).toContain(
      'SCIP ingestion: 3 precise edges merged across 1 indexer(s).',
    )
  })

  test('usage line lists the scip subcommand', async () => {
    const { deps } = createDeps()

    const result = await handleIndexCommand('bogus', deps)

    expect(result).toContain('scip')
  })
})

describe('/index status tag-query degradation (N09)', () => {
  const allMissing = {
    total: 14,
    available: [],
    missing: [
      'tree-sitter-typescript-tags.scm',
      'tree-sitter-javascript-tags.scm',
      'tree-sitter-python-tags.scm',
      'tree-sitter-rust-tags.scm',
    ],
  }

  test('says degraded when the tag queries are missing', async () => {
    const { deps } = createDeps()
    const result = await handleIndexCommand('status', {
      ...deps,
      getTagQueryStatus: () => ({ ...allMissing, total: 4 }),
    })
    expect(result).toContain('Index status: degraded.')
    expect(result).toContain('degraded: no queries')
    expect(result).toContain('all of 4 tree-sitter tag queries missing')
    expect(result).toContain('tree-sitter-typescript-tags.scm')
    expect(result).toContain('and 1 more')
    // The manager's own message is kept below the degradation line.
    expect(result).toContain('Index ready.')
  })

  test('block renderer and rebuild path report the same degradation', async () => {
    const { deps } = createDeps()
    const withMissing = { ...deps, getTagQueryStatus: () => allMissing }
    const block = (await handleIndexCommandBlocks('status', withMissing)) as {
      statusLine: string
      messageLine: string
    }
    expect(block.statusLine).toBe('Index status: degraded.')
    expect(block.messageLine).toContain('4 of 14 tree-sitter tag queries missing')

    const rebuilt = await handleIndexCommand('rebuild', withMissing)
    expect(rebuilt).toContain('Index status: degraded.')
  })

  test('stays ready when every query is available', async () => {
    const { deps } = createDeps()
    const result = await handleIndexCommand('status', {
      ...deps,
      getTagQueryStatus: () => ({
        total: 1,
        available: ['tree-sitter-typescript-tags.scm'],
        missing: [],
      }),
    })
    expect(result).toContain('Index status: ready.')
    expect(result).not.toContain('no queries')
  })

  test('default seam finds the in-repo queries', async () => {
    const { deps } = createDeps()
    const result = await handleIndexCommand('status', deps)
    expect(result).not.toContain('no queries')
  })
})

describe('/index recover diagnosis and quarantined apply (I1)', () => {
  test('diagnoses dead lock read-only, refuses mismatched receipt, and quarantines on valid receipt', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-idx-recover-'))
    try {
      const cacheDir = path.join(tmpRoot, '.codebuff-index')
      fs.mkdirSync(cacheDir, { recursive: true })
      const lockPath = path.join(cacheDir, '.openbuff-index.lock')
      fs.writeFileSync(
        lockPath,
        `99999999:dead-cli-owner\n${Date.now() - 10_000}\n`,
        'utf8',
      )

      const { deps } = createDeps()
      const testDeps = { ...deps, getRoot: () => tmpRoot }

      const diagOut = await handleIndexCommand('recover', testDeps)
      expect(diagOut).toContain('Index recovery diagnosis (read-only)')
      expect(diagOut).toContain('Owner status: dead (PID 99999999)')
      const receiptMatch = /Recovery receipt: ([^\s]+)/.exec(diagOut)
      expect(receiptMatch).not.toBeNull()
      const receipt = receiptMatch![1]!

      const missingArg = await handleIndexCommand('recover --apply', testDeps)
      expect(missingArg).toContain('Usage: /index recover --apply <receipt>')

      const refused = await handleIndexCommand('recover --apply invalid.receipt', testDeps)
      expect(refused).toContain('Index recovery refused:')
      expect(fs.existsSync(lockPath)).toBe(true)

      const applied = (await handleIndexCommandBlocks(
        `recover --apply ${receipt}`,
        testDeps,
      )) as string
      expect(applied).toContain('Index lock recovered:')
      expect(applied).toContain('Quarantined lock:')
      expect(applied).toContain('Recovery record:')
      expect(fs.existsSync(lockPath)).toBe(false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

test('recovery binds the chat and configured cache, then publishes a fresh markerless index', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-idx-recover-real-'))
  try {
    const { IndexManager } = await import('@codebuff/indexer')
    const cacheDir = '.custom-index'
    const dir = path.join(root, cacheDir)
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(root, 'auth.ts'), 'export function loginUser() {}')
    const lock = path.join(dir, '.openbuff-index.lock')
    fs.writeFileSync(lock, '99999999:dead-owner\n1\n')
    const manager = IndexManager.getInstance(root, { cacheDir })
    expect(await manager.waitUntilReconciled()).toBe(false)
    expect(await manager.waitUntilReconciled()).toBe(false)
    let session = 'first'
    const deps = {
      getRoot: () => root,
      getSessionId: () => session,
      getManager: () => ({ enabled: true, semanticEnabled: false, manager, cacheDir }),
    }
    const diagnosis = await handleIndexCommand('recover', deps)
    const receipt = /Recovery receipt: (\S+)/.exec(diagnosis)?.[1]
    expect(receipt).toBeTruthy()
    const apply = () => handleIndexCommand('recover --apply ' + receipt, deps)
    session = 'second'
    expect(await apply()).toContain('Index recovery refused')
    expect(fs.existsSync(lock)).toBe(true)
    session = 'first'
    expect(await apply()).toContain('Index lock recovered')
    expect(manager.getStatus().lastBuildError).toBeUndefined()
    expect(manager.query('loginUser').results[0]?.path).toBe('auth.ts')
    expect(fs.existsSync(path.join(root, '.codebuff-index'))).toBe(false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
