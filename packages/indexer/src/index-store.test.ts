import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { describe, expect, test, spyOn } from 'bun:test'

import {
  buildChunkSidecarDocument,
  diagnoseIndexLock,
  recoverIndexLock,
  withCacheLock,
  CHUNK_SIDECAR_VERSION,
  computeIndexSnapshotId,
  getIndexDir,
  getIndexPublicationToken,
  loadChunkSidecar,
  loadIndex,
  loadSemanticVectors,
  MAX_CARRIED_SEMANTIC_VECTORS,
  MAX_CHUNK_SIDECAR_BYTES,
  MAX_SEMANTIC_VECTOR_CACHE_BYTES,
  MAX_METADATA_INDEX_BYTES,
  reclaimStaleLock,
  fitSemanticCacheToBytes,
  reduceIndexForByteCap,
  releaseOwnedLock,
  sanitizeIndexCacheDir,
  saveChunkSidecar,
  saveLegacyIndex as saveIndex,
  saveSemanticVectors,
  setWriteGitExclude,
} from './index-store'
import type { MetadataIndex } from './types'

describe('index cache ownership', () => {
  test('accepts only a single hidden cache directory name', () => {
    expect(sanitizeIndexCacheDir('.custom-index')).toBe('.custom-index')
    expect(sanitizeIndexCacheDir('src')).toBe('.codebuff-index')
    expect(sanitizeIndexCacheDir('.cache/index')).toBe('.codebuff-index')
    expect(sanitizeIndexCacheDir('.git')).toBe('.codebuff-index')
  })

  test('refuses to claim a non-empty unowned directory', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-cache-owner-'),
    )
    const dir = getIndexDir(root, '.custom-index')
    await fs.promises.mkdir(dir)
    await fs.promises.writeFile(path.join(dir, 'user.txt'), 'mine')
    await expect(
      saveIndex(
        {
          version: '2',
          projectRoot: root,
          builtAt: Date.now(),
          fileCount: 0,
          files: {},
          graph: { nodes: {}, edges: [] },
        },
        root,
        '.custom-index',
      ),
    ).rejects.toThrow('non-owned')
  })

  test('persists semantic vectors by fingerprint and exact embedding hash', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-semantic-cache-'),
    )
    await saveSemanticVectors(root, 'model-a', [
      { path: 'src/a.ts', embeddingHash: 'embedding-a', vector: [1, 2] },
    ])

    expect(await loadSemanticVectors(root, 'model-a')).toEqual([
      { embeddingHash: 'embedding-a', vector: [1, 2] },
    ])
    expect(await loadSemanticVectors(root, 'model-b')).toEqual([])
  })

  test('rejects legacy content-hash vector schemas as unsafe cache misses', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-semantic-migration-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir)
    await fs.promises.writeFile(
      path.join(dir, 'semantic-vectors.json'),
      JSON.stringify({
        version: '1',
        projectRoot: root,
        fingerprint: 'legacy-model',
        vectors: [
          { path: 'old/name.ts', hash: 'same-content', vector: [0.5, 1] },
        ],
      }),
    )

    expect(await loadSemanticVectors(root, 'legacy-model')).toEqual([])
    await saveSemanticVectors(root, 'new-model', [
      { path: 'src/new.ts', embeddingHash: 'new-input', vector: [2, 3] },
    ])

    const migrated = JSON.parse(
      await fs.promises.readFile(
        path.join(dir, 'semantic-vectors.json'),
        'utf8',
      ),
    )
    expect(migrated.version).toBe('3')
    expect(migrated.fingerprints['legacy-model']).toBeUndefined()
    expect(migrated.fingerprints['new-model'].vectors).toEqual({
      'new-input': [2, 3],
    })
  })

  test('treats corrupt or foreign vector caches as safe misses', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-semantic-corrupt-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir)
    await fs.promises.writeFile(
      path.join(dir, 'semantic-vectors.json'),
      '{not json',
    )
    expect(await loadSemanticVectors(root, 'model')).toEqual([])

    await fs.promises.writeFile(
      path.join(dir, 'semantic-vectors.json'),
      JSON.stringify({
        version: '2',
        projectRoot: '/another/project',
        fingerprints: { model: { updatedAt: 1, vectors: { hash: [1] } } },
      }),
    )
    expect(await loadSemanticVectors(root, 'model')).toEqual([])
  })

  test('serializes concurrent metadata writes and preserves the newest snapshot', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-cas-'),
    )
    const base = {
      version: '2' as const,
      projectRoot: root,
      fileCount: 0,
      files: {},
      graph: { nodes: {}, edges: [] },
    }
    await Promise.all([
      saveIndex({ ...base, builtAt: 100 }, root),
      saveIndex({ ...base, builtAt: 200 }, root),
    ])
    expect((await loadIndex(root))?.builtAt).toBe(200)
  })

  test.each([false, true])(
    'full-document CAS admits one real process for same-time same-source graph changes (initial: %s)',
    async (initial) => {
      const root = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'openbuff-index-process-cas-'),
      )
      const base: MetadataIndex = {
        version: '2',
        builtAt: 100,
        projectRoot: root,
        workspaceRevision: 'base',
        fileCount: 0,
        files: {},
        graph: { nodes: {}, edges: [] },
      }
      if (!initial) await saveIndex(base, root)
      const gate = path.join(root, 'go')
      const active = path.join(root, 'active')
      const events = path.join(root, 'events.jsonl')
      const service = path.join(import.meta.dir, 'index-store.ts')
      const children = ['a', 'b'].map((name) => {
        const code = `
        import fs from 'node:fs';
        import {saveLegacyIndex as saveIndex} from ${JSON.stringify(service)};
        const originalOpen=fs.promises.open;
        fs.promises.open=async(...args)=>{
          const handle=await originalOpen(...args);
          // Contenders also open the lock read-only to check ownership.
          if(args[1]==='wx' && String(args[0]).endsWith('.openbuff-index.lock')){
            fs.writeFileSync(${JSON.stringify(active)},String(process.pid),{flag:'wx'});
            fs.appendFileSync(${JSON.stringify(events)},JSON.stringify({event:'enter',pid:process.pid})+'\\n');
            const close=handle.close.bind(handle);
            handle.close=async()=>{
              const owner=fs.readFileSync(args[0],'utf8').split('\\n')[0];
              fs.appendFileSync(${JSON.stringify(events)},JSON.stringify({event:'exit',pid:process.pid,owner})+'\\n');
              fs.unlinkSync(${JSON.stringify(active)});
              return close();
            };
            await new Promise(resolve=>setTimeout(resolve,25));
          }
          return handle;
        };
        fs.writeFileSync(${JSON.stringify(path.join(root, `ready-${name}`))},'ready');
        while(!fs.existsSync(${JSON.stringify(gate)})) await new Promise(resolve=>setTimeout(resolve,2));
        const result=await saveIndex(${JSON.stringify({ ...base, graph: { nodes: { [name]: { id: name, kind: 'file', name, filePath: name } }, edges: [] } })},${JSON.stringify(root)},'.codebuff-index',${JSON.stringify({ expectedBuiltAt: initial ? null : 100, expectedSnapshotId: initial ? null : computeIndexSnapshotId(base), expectedPublicationToken: initial ? null : getIndexPublicationToken(base) })});
        console.log(JSON.stringify({pid:process.pid,result}));
      `
        return Bun.spawn([process.execPath, '-e', code], {
          stdout: 'pipe',
          stderr: 'pipe',
        })
      })
      try {
        const deadline = Date.now() + 5_000
        while (
          (!fs.existsSync(path.join(root, 'ready-a')) ||
            !fs.existsSync(path.join(root, 'ready-b'))) &&
          Date.now() < deadline
        )
          await new Promise((resolve) => setTimeout(resolve, 5))
        expect(fs.existsSync(path.join(root, 'ready-a'))).toBe(true)
        expect(fs.existsSync(path.join(root, 'ready-b'))).toBe(true)
        await fs.promises.writeFile(gate, 'go')
        const outputs = await Promise.all(
          children.map(async (child) => {
            const [exit, stdout, stderr] = await Promise.all([
              child.exited,
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
            ])
            expect(stderr).toBe('')
            expect(exit).toBe(0)
            return JSON.parse(stdout)
          }),
        )
        expect(outputs.filter((output) => output.result)).toHaveLength(1)
        const observations = (await fs.promises.readFile(events, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        expect(observations.map((event) => event.event)).toEqual([
          'enter',
          'exit',
          'enter',
          'exit',
        ])
        expect(
          new Set(
            observations
              .filter((event) => event.owner)
              .map((event) => event.owner),
          ).size,
        ).toBe(2)
        const persisted = (await loadIndex(root))!
        expect(persisted.builtAt).toBe(base.builtAt)
        expect(computeIndexSnapshotId(persisted)).toBe(
          computeIndexSnapshotId(base),
        )
        console.log(
          JSON.stringify({
            b04: 'index-real-process',
            expectedPublicationToken: initial
              ? null
              : getIndexPublicationToken(base),
            actualPublicationToken: getIndexPublicationToken(persisted),
            sourceSnapshotId: computeIndexSnapshotId(base),
            initial,
            outputs,
            observations,
            after: await fs.promises.readFile(
              path.join(getIndexDir(root), 'metadata.json'),
              'utf8',
            ),
          }),
        )
      } finally {
        for (const child of children) child.kill()
        await Promise.all(children.map((child) => child.exited))
        await fs.promises.rm(root, { recursive: true, force: true })
      }
    },
  )

  test('publication tokens bind disk bytes even when load rebuilds query data', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-publication-token-'),
    )
    const base: MetadataIndex = {
      version: '2',
      builtAt: 100,
      projectRoot: root,
      fileCount: 0,
      files: {},
      graph: { nodes: {}, edges: [] },
    }
    try {
      await saveIndex(base, root)
      const loaded = (await loadIndex(root))!
      expect(loaded.queryData).toBeDefined()
      expect(base.queryData).toBeUndefined()
      expect(getIndexPublicationToken(loaded)).toBe(
        getIndexPublicationToken(base),
      )
      const expectedPublicationToken = getIndexPublicationToken(loaded)
      const changed = { ...base, parserDegraded: true }
      expect(
        await saveIndex(changed, root, '.codebuff-index', {
          expectedPublicationToken,
        }),
      ).toBe(true)
      expect(
        await saveIndex(base, root, '.codebuff-index', {
          expectedPublicationToken,
        }),
      ).toBe(false)
      expect((await loadIndex(root))?.parserDegraded).toBe(true)
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true })
    }
  })

  test('supports compare-and-swap metadata persistence', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-explicit-cas-'),
    )
    const base = {
      version: '2' as const,
      projectRoot: root,
      fileCount: 0,
      files: {},
      graph: { nodes: {}, edges: [] },
    }
    expect(await saveIndex({ ...base, builtAt: 100 }, root)).toBe(true)
    expect(
      await saveIndex({ ...base, builtAt: 200 }, root, '.codebuff-index', {
        expectedBuiltAt: 50,
      }),
    ).toBe(false)
    expect((await loadIndex(root))?.builtAt).toBe(100)
    expect(
      await saveIndex({ ...base, builtAt: 200 }, root, '.codebuff-index', {
        expectedBuiltAt: 100,
      }),
    ).toBe(true)
    expect((await loadIndex(root))?.builtAt).toBe(200)
  })

  test('reports a verified exact write only when the CAS succeeds', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-verified-'),
    )
    const index = {
      version: '2' as const,
      projectRoot: root,
      builtAt: 100,
      fileCount: 0,
      files: {},
      graph: { nodes: {}, edges: [] },
    }
    const checks: boolean[] = []
    expect(
      await saveIndex(index, root, '.codebuff-index', {
        expectedBuiltAt: null,
        onVerifiedWrite: (verified) => checks.push(verified),
      }),
    ).toBe(true)
    expect(checks).toEqual([true])
    expect(
      await saveIndex({ ...index, builtAt: 200 }, root, '.codebuff-index', {
        expectedBuiltAt: null,
        onVerifiedWrite: (verified) => checks.push(verified),
      }),
    ).toBe(false)
    expect(checks).toEqual([true])
  })

  test('round-trips durable parse summaries and query accelerators', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-derived-data-'),
    )
    const file = {
      path: 'src/a.ts',
      mtime: 1,
      size: 1,
      hash: 'hash',
      ext: '.ts',
      symbols: ['alpha'],
      imports: [],
      headings: [],
      concepts: [],
    }
    await saveIndex(
      {
        version: '2',
        projectRoot: root,
        builtAt: 1,
        fileCount: 1,
        files: { 'src/a.ts': file },
        graph: { nodes: {}, edges: [] },
        parseData: {
          'src/a.ts': {
            identifiers: ['alpha'],
            calls: [],
            numLines: 1,
          },
        },
      },
      root,
    )

    const loaded = await loadIndex(root)
    expect(loaded?.parseData?.['src/a.ts']?.identifiers).toEqual(['alpha'])
    expect(loaded?.queryData?.postings.alpha).toEqual(['src/a.ts'])
  })

  test('preserves a dead owner and explicitly requires recovery without writes', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-lock-dead-owner-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir, { recursive: true })
    // Find a PID that does not exist so isLockOwnerDead sees ESRCH. Start high
    // and walk down until process.kill(pid, 0) throws ESRCH.
    let deadPid = 0
    for (let candidate = 0x7fffffff; candidate > 1; candidate -= 111_113) {
      try {
        process.kill(candidate, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          deadPid = candidate
          break
        }
      }
    }
    expect(deadPid).toBeGreaterThan(1)
    // Mark the cache dir as owned so assertCacheOwnership does not reject the
    // now-non-empty directory (the lock file below makes it non-empty).
    await fs.promises.writeFile(
      path.join(dir, '.openbuff-index-owner'),
      'openbuff-index\n',
    )
    // Write a lock file with a fresh mtime (not stale by time) but owned by the
    // dead PID, so only the liveness check can reclaim it.
    const lockPath = path.join(dir, '.openbuff-index.lock')
    await fs.promises.writeFile(
      lockPath,
      `${deadPid}:00000000-0000-0000-0000-000000000000\n${Date.now()}\n`,
      'utf8',
    )

    const base = {
      version: '2' as const,
      projectRoot: root,
      fileCount: 0,
      files: {},
      graph: { nodes: {}, edges: [] },
    }
    const started = Date.now()
    const ownerBefore = await fs.promises.readFile(lockPath, 'utf8')
    const namesBefore = await fs.promises.readdir(dir)
    await expect(saveIndex({ ...base, builtAt: 300 }, root)).rejects.toThrow(
      'requires recovery',
    )
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(await loadIndex(root)).toBeNull()
    expect(await fs.promises.readFile(lockPath, 'utf8')).toBe(ownerBefore)
    expect(await fs.promises.readdir(dir)).toEqual(namesBefore)
  })

  test('does not reclaim a lock owned by the current live process', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-lock-live-owner-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir, { recursive: true })
    // Mark the cache dir as owned so assertCacheOwnership does not reject the
    // now-non-empty directory (the lock file below makes it non-empty).
    await fs.promises.writeFile(
      path.join(dir, '.openbuff-index-owner'),
      'openbuff-index\n',
    )
    // A lock naming the current (live) PID must NOT be reclaimed by the
    // liveness check; saveIndex should block on it and time out rather than
    // steal an in-progress operation. Keep the mtime fresh so the stale-time
    // path also does not apply.
    const lockPath = path.join(dir, '.openbuff-index.lock')
    await fs.promises.writeFile(
      lockPath,
      `${process.pid}:00000000-0000-0000-0000-000000000000\n${Date.now()}\n`,
      'utf8',
    )
    // An old mtime must not grant takeover of a slow but live owner.
    await fs.promises.utimes(lockPath, new Date(0), new Date(0))
    const ownerBefore = await fs.promises.readFile(lockPath, 'utf8')
    const base = {
      version: '2' as const,
      projectRoot: root,
      fileCount: 0,
      files: {},
      graph: { nodes: {}, edges: [] },
    }
    await expect(saveIndex({ ...base, builtAt: 400 }, root)).rejects.toThrow(
      'Timed out waiting for index cache lock',
    )
    expect(await fs.promises.readFile(lockPath, 'utf8')).toBe(ownerBefore)
    expect(await loadIndex(root)).toBeNull()
  }, 15_000)

  test('unknown ownership and old recovery artifacts remain intact on refusal', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-unknown-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir)
    const lockPath = path.join(dir, '.openbuff-index.lock')
    const scratch = path.join(dir, '.reclaim.unknown-owner')
    await fs.promises.writeFile(lockPath, '{malformed owner')
    await fs.promises.writeFile(scratch, 'preserved ownership evidence')
    await fs.promises.utimes(scratch, new Date(0), new Date(0))
    const base: MetadataIndex = {
      version: '2',
      builtAt: 100,
      projectRoot: root,
      fileCount: 0,
      files: {},
      graph: { nodes: {}, edges: [] },
    }
    try {
      await expect(saveIndex(base, root)).rejects.toThrow('requires recovery')
      expect(await fs.promises.readFile(lockPath, 'utf8')).toBe(
        '{malformed owner',
      )
      expect(await fs.promises.readFile(scratch, 'utf8')).toBe(
        'preserved ownership evidence',
      )
      expect((await fs.promises.readdir(dir)).sort()).toEqual([
        '.openbuff-index.lock',
        '.reclaim.unknown-owner',
      ])
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true })
    }
  }, 15_000)

  test('merges concurrent semantic fingerprint writes under the cache lock', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-vector-lock-'),
    )
    await Promise.all([
      saveSemanticVectors(root, 'model-a', [
        { path: 'a.ts', embeddingHash: 'a', vector: [1] },
      ]),
      saveSemanticVectors(root, 'model-b', [
        { path: 'b.ts', embeddingHash: 'b', vector: [2] },
      ]),
    ])
    expect(await loadSemanticVectors(root, 'model-a')).toEqual([
      { embeddingHash: 'a', vector: [1] },
    ])
    expect(await loadSemanticVectors(root, 'model-b')).toEqual([
      { embeddingHash: 'b', vector: [2] },
    ])
  })

  test('still unions concurrent same-fingerprint writes within the retention bound', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-vector-union-'),
    )
    await saveSemanticVectors(root, 'model-a', [
      { path: 'a.ts', embeddingHash: 'a', vector: [1] },
    ])
    await saveSemanticVectors(root, 'model-a', [
      { path: 'b.ts', embeddingHash: 'b', vector: [2] },
    ])

    const loaded = await loadSemanticVectors(root, 'model-a')
    expect(loaded).toHaveLength(2)
    expect(loaded.map((entry) => entry.embeddingHash).sort()).toEqual([
      'a',
      'b',
    ])
  })

  test('bounds the per-fingerprint union merge so superseded vectors are pruned', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-vector-bound-'),
    )
    // Simulate a long edit history: more distinct embedding hashes than the
    // carried-over retention bound.
    const history = []
    for (let i = 0; i < MAX_CARRIED_SEMANTIC_VECTORS + 50; i++) {
      history.push({
        path: `src/gen-${i}.ts`,
        embeddingHash: `hash-${i}`,
        vector: [i],
      })
    }
    await saveSemanticVectors(root, 'model-a', history)

    // A later save with a much smaller current index must prune the stale
    // carried-over hashes instead of retaining the full edit history
    // (reliability finding semantic-vector-union-merge-unbounded-growth).
    await saveSemanticVectors(root, 'model-a', [
      { path: 'src/current.ts', embeddingHash: 'hash-current', vector: [0] },
    ])

    const loaded = await loadSemanticVectors(root, 'model-a')
    expect(loaded.length).toBe(MAX_CARRIED_SEMANTIC_VECTORS + 1)
    // The oldest generation was pruned...
    expect(loaded.some((entry) => entry.embeddingHash === 'hash-0')).toBe(false)
    // ...the current index's vector survives...
    expect(loaded.some((entry) => entry.embeddingHash === 'hash-current')).toBe(
      true,
    )
    // ...and the most recent carried-over hashes are retained.
    expect(
      loaded.some(
        (entry) =>
          entry.embeddingHash === `hash-${MAX_CARRIED_SEMANTIC_VECTORS + 49}`,
      ),
    ).toBe(true)
  })

  test('verifies content-addressed snapshot via expectedSnapshotId', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-snapshot-'),
    )
    const file = {
      path: 'src/a.ts',
      mtime: 1,
      size: 1,
      hash: 'hash-a',
      ext: '.ts',
      symbols: ['alpha'],
      imports: [],
      headings: [],
      concepts: [],
    }
    const base = {
      version: '2' as const,
      projectRoot: root,
      fileCount: 1,
      files: { 'src/a.ts': file },
      graph: { nodes: {}, edges: [] },
    }
    expect(await saveIndex({ ...base, builtAt: 1 }, root)).toBe(true)

    // Omitted snapshot id returns the index.
    const loaded = await loadIndex(root)
    expect(loaded?.builtAt).toBe(1)
    expect(loaded?.files['src/a.ts']?.hash).toBe('hash-a')

    // Compute the expected content-addressed id via save/load round-trip
    // (same inputs as the persisted snapshot, no hardcoded hash).
    const expectedSnapshotId = createHash('sha256')
      .update(`2\0${root}\0unknown\0`)
      .update('src/a.ts')
      .update('\0')
      .update('hash-a')
      .digest('hex')

    const verified = await loadIndex(root, '.codebuff-index', {
      expectedSnapshotId,
    })
    expect(verified?.builtAt).toBe(1)
    expect(verified?.files['src/a.ts']?.hash).toBe('hash-a')

    // Mismatched snapshot id is a safe miss.
    expect(
      await loadIndex(root, '.codebuff-index', {
        expectedSnapshotId: '0'.repeat(64),
      }),
    ).toBeNull()

    // The same id no longer matches after content changes.
    expect(
      await saveIndex(
        {
          ...base,
          builtAt: 2,
          files: { 'src/a.ts': { ...file, hash: 'hash-b' } },
        },
        root,
      ),
    ).toBe(true)
    expect(await loadIndex(root)).not.toBeNull()
    expect(
      await loadIndex(root, '.codebuff-index', {
        expectedSnapshotId,
      }),
    ).toBeNull()
  })

  test('persists chunks.json sidecar atomically with metadata.json', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-sidecar-'),
    )
    // Old caches without a sidecar still load/rank: missing file is a safe miss.
    expect(await loadChunkSidecar(root)).toBeNull()
    const file = {
      path: 'src/a.ts',
      mtime: 1,
      size: 10,
      hash: 'hash-a',
      ext: '.ts',
      symbols: ['alpha'],
      imports: [],
      headings: [],
      concepts: [],
      chunks: [
        {
          chunkId: 'chunk-a-0',
          stableChunkId: 'stable-a',
          qualifiedName: 'A/run',
          kind: 'function',
          startLine: 1,
          endLine: 10,
          hash: 'chunk-hash-a',
        },
      ],
    }
    const index = {
      version: '2' as const,
      projectRoot: root,
      builtAt: 1,
      fileCount: 1,
      files: { 'src/a.ts': file },
      graph: { nodes: {}, edges: [] },
    }
    expect(await saveIndex(index, root)).toBe(true)
    // Metadata still loads even though the sidecar is a new file.
    expect((await loadIndex(root))?.files['src/a.ts']?.hash).toBe('hash-a')
    const sidecar = await loadChunkSidecar(root)
    expect(sidecar?.version).toBe(CHUNK_SIDECAR_VERSION)
    expect(sidecar?.projectRoot).toBe(root)
    expect(sidecar?.snapshotId).toBe(computeIndexSnapshotId(index))
    expect(sidecar?.chunks['stable-a']).toEqual({
      file: 'src/a.ts',
      startLine: 1,
      endLine: 10,
      qualifiedName: 'A/run',
      kind: 'function',
      contentHash: 'chunk-hash-a',
    })
    // Deterministic derived document: same index rebuilds the same record.
    expect(buildChunkSidecarDocument(index).chunks).toEqual(
      sidecar?.chunks ?? {},
    )
  })

  test('treats missing/invalid sidecars as safe misses and round-trips helpers', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-sidecar-invalid-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir, { recursive: true })
    await fs.promises.writeFile(path.join(dir, 'chunks.json'), '{not json')
    expect(await loadChunkSidecar(root)).toBeNull()
    await fs.promises.writeFile(
      path.join(dir, 'chunks.json'),
      JSON.stringify({
        version: 999,
        projectRoot: root,
        snapshotId: 'x',
        builtAt: 1,
        chunks: {},
      }),
    )
    expect(await loadChunkSidecar(root)).toBeNull()
    // saveChunkSidecar helper round-trips a validated document.
    const file = {
      path: 'src/a.ts',
      mtime: 1,
      size: 10,
      hash: 'hash-a',
      ext: '.ts',
      symbols: [],
      imports: [],
      headings: [],
      concepts: [],
      chunks: [
        {
          chunkId: 'chunk-a-0',
          stableChunkId: 'stable-helper',
          qualifiedName: 'A/run',
          kind: 'function',
          startLine: 2,
          endLine: 5,
          hash: 'chunk-hash-helper',
        },
      ],
    }
    const index = {
      version: '2' as const,
      projectRoot: root,
      builtAt: 7,
      fileCount: 1,
      files: { 'src/a.ts': file },
      graph: { nodes: {}, edges: [] },
    }
    expect(await saveChunkSidecar(root, buildChunkSidecarDocument(index))).toBe(
      true,
    )
    expect(
      (await loadChunkSidecar(root))?.chunks['stable-helper']?.contentHash,
    ).toBe('chunk-hash-helper')
    // A validator-rejected sidecar returns false instead of silently dropping
    // the write, and prior valid content is left intact for the caller to
    // fall back to chunkId/inline chunks.
    const rejected = buildChunkSidecarDocument(index)
    const leakedEntry = { ...rejected.chunks['stable-helper']!, kind: '' }
    expect(
      await saveChunkSidecar(root, {
        ...rejected,
        chunks: { ...rejected.chunks, 'stable-bad': leakedEntry },
      }),
    ).toBe(false)
    expect((await loadChunkSidecar(root))?.chunks['stable-bad']).toBeUndefined()
  })

  test('generation CAS drops a stale vector write for the same fingerprint', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-vector-cas-'),
    )
    await saveSemanticVectors(root, 'model-a', [
      { path: 'a.ts', embeddingHash: 'a1', vector: [1] },
    ])
    const dir = getIndexDir(root)
    const readGeneration = async (): Promise<number | undefined> => {
      const parsed = JSON.parse(
        await fs.promises.readFile(
          path.join(dir, 'semantic-vectors.json'),
          'utf8',
        ),
      ) as {
        fingerprints?: Record<string, { updatedAt?: number }>
      }
      return parsed.fingerprints?.['model-a']?.updatedAt
    }
    const generation = await readGeneration()
    expect(typeof generation).toBe('number')

    // A parallel writer advances the generation first...
    await saveSemanticVectors(root, 'model-a', [
      { path: 'b.ts', embeddingHash: 'b1', vector: [2] },
    ])
    // ...then the stale writer (pinned to the pre-advance generation) must
    // lose: its vector is dropped and the newer one is preserved.
    await saveSemanticVectors(
      root,
      'model-a',
      [{ path: 'c.ts', embeddingHash: 'c1', vector: [3] }],
      '.codebuff-index',
      { expectedUpdatedAt: generation },
    )
    // The stale writer's c1 vector was CAS-dropped; the winning b1 write
    // union-merged with the pre-existing a1 vector (no-lost-updates), so the
    // store holds both surviving hashes.
    expect(
      (await loadSemanticVectors(root, 'model-a')).map((v) => v.embeddingHash),
    ).toEqual(['a1', 'b1'])
  })

  test('concurrent same-fingerprint vector writers merge without lost updates', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-vector-merge-'),
    )
    await Promise.all([
      saveSemanticVectors(root, 'model-a', [
        { path: 'a.ts', embeddingHash: 'h1', vector: [1] },
      ]),
      saveSemanticVectors(root, 'model-a', [
        { path: 'b.ts', embeddingHash: 'h2', vector: [2] },
      ]),
    ])
    // Union-merge under the lock means neither writer can erase the other's
    // freshly computed vectors.
    expect(
      (await loadSemanticVectors(root, 'model-a'))
        .map((v) => v.embeddingHash)
        .sort(),
    ).toEqual(['h1', 'h2'])
  })

  test('serializes large index artifacts compactly and small ones pretty', async () => {
    // Regression for the M4-S6 pretty-print finding: big data files must not
    // pay the ~2x byte/CPU cost of JSON.stringify(value, null, 2).
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-compact-'),
    )
    const bigFile = {
      path: 'src/big.ts',
      mtime: 1,
      size: 1,
      hash: 'hash-big',
      ext: '.ts',
      symbols: Array.from({ length: 400 }, (_, i) => `symbol${i}`),
      imports: [],
      headings: [],
      concepts: [],
    }
    await saveIndex(
      {
        version: '2',
        projectRoot: root,
        builtAt: 1,
        fileCount: 1,
        files: { 'src/big.ts': bigFile },
        graph: { nodes: {}, edges: [] },
      },
      root,
    )
    const rawIndex = await fs.promises.readFile(
      path.join(getIndexDir(root), 'metadata.json'),
      'utf8',
    )
    // Compact serialization: no pretty-printed indentation remains.
    expect(rawIndex.includes('\n  "')).toBe(false)
    // Still valid, still round-trips.
    expect((await loadIndex(root))?.files['src/big.ts']?.hash).toBe('hash-big')

    // A small document keeps the human-readable pretty format.
    await saveChunkSidecar(root, {
      version: CHUNK_SIDECAR_VERSION,
      snapshotId: 's',
      builtAt: 1,
      projectRoot: root,
      chunks: {},
    })
    const rawSidecar = await fs.promises.readFile(
      path.join(getIndexDir(root), 'chunks.json'),
      'utf8',
    )
    expect(rawSidecar.includes('\n  "')).toBe(true)
  })

  test('does not write .git/info/exclude by default and honors the per-root opt-in', async () => {
    // Regression for the M4-S6 git-exclude finding: the unadvertised git
    // metadata side effect must be opt-in, not opt-out, and the toggle must
    // be scopeable per project root.
    // Reset the module-global toggle first: bun runs every test file in one
    // process, and a sibling suite enabling the toggle would otherwise break
    // this default-off assertion (same cross-file test-bleed class fixed
    // across the sdk/cli/agents suites).
    setWriteGitExclude(false)
    const rootA = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-gitexclude-a-'),
    )
    const rootB = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-gitexclude-b-'),
    )
    for (const root of [rootA, rootB]) {
      await fs.promises.mkdir(path.join(root, '.git', 'info'), {
        recursive: true,
      })
    }
    const excludePathA = path.join(rootA, '.git', 'info', 'exclude')
    const excludePathB = path.join(rootB, '.git', 'info', 'exclude')
    await fs.promises.writeFile(excludePathA, 'original-a\n')
    await fs.promises.writeFile(excludePathB, 'original-b\n')

    // Default (no opt-in): no write at all, not even a read.
    await saveIndex(
      {
        version: '2',
        projectRoot: rootA,
        builtAt: 1,
        fileCount: 0,
        files: {},
        graph: { nodes: {}, edges: [] },
      },
      rootA,
    )
    expect(await fs.promises.readFile(excludePathA, 'utf8')).toBe(
      'original-a\n',
    )

    // Per-root opt-in writes only that root.
    setWriteGitExclude(true, rootB)
    try {
      await saveIndex(
        {
          version: '2',
          projectRoot: rootB,
          builtAt: 1,
          fileCount: 0,
          files: {},
          graph: { nodes: {}, edges: [] },
        },
        rootB,
      )
      const contentB = await fs.promises.readFile(excludePathB, 'utf8')
      expect(contentB).toContain('original-b\n')
      expect(contentB).toContain('/.codebuff-index/')
    } finally {
      setWriteGitExclude(false, rootB)
    }
    // rootA stayed untouched throughout.
    expect(await fs.promises.readFile(excludePathA, 'utf8')).toBe(
      'original-a\n',
    )
  })

  test('refuses to load an oversized metadata.json instead of parsing it', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-overload-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir, { recursive: true })
    // Content is intentionally invalid JSON: the stat-first byte cap (the
    // generous MAX_METADATA_INDEX_BYTES for the metadata core, NOT the 8MB
    // sidecar bound) must reject the artifact before any read+JSON.parse
    // happens. Sparse via truncate so the test never materializes 64MB.
    const handle = await fs.promises.open(path.join(dir, 'metadata.json'), 'w')
    await handle.truncate(MAX_METADATA_INDEX_BYTES + 1)
    await handle.close()
    expect(await loadIndex(root)).toBeNull()
  })

  test('treats an oversized semantic vector cache as a safe miss', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-vectors-overload-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir, { recursive: true })
    // Sparse via truncate so the test never materializes 64MB.
    const handle = await fs.promises.open(
      path.join(dir, 'semantic-vectors.json'),
      'w',
    )
    await handle.truncate(MAX_SEMANTIC_VECTOR_CACHE_BYTES + 1)
    await handle.close()
    expect(await loadSemanticVectors(root, 'model')).toEqual([])
  })

  test('round-trips realistic 1536-dimensional vectors above the old 8MB bound', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-vectors-1536-'),
    )
    const vectors = Array.from({ length: 400 }, (_, i) => ({
      path: `src/f${i}.ts`,
      embeddingHash: `hash-${i}`,
      vector: Array.from({ length: 1536 }, (_, j) => Math.sin(i * 1536 + j) / 3),
    }))
    await saveSemanticVectors(root, 'model-1536', vectors)
    const stat = await fs.promises.stat(
      path.join(getIndexDir(root), 'semantic-vectors.json'),
    )
    expect(stat.size).toBeGreaterThan(MAX_CHUNK_SIDECAR_BYTES)
    const loaded = await loadSemanticVectors(root, 'model-1536')
    expect(loaded).toHaveLength(400)
    expect(loaded[399]!.vector).toEqual(vectors[399]!.vector)
  })

  test('drops carried-over vectors, never current ones, to fit the byte cap', () => {
    const cache = {
      version: 'x',
      projectRoot: '/p',
      fingerprints: {
        old: { updatedAt: 1, vectors: { o: [1, 2, 3] } },
        cur: {
          updatedAt: 2,
          vectors: { a: [1, 2, 3], b: [4, 5, 6], c: [7, 8, 9] },
        },
      },
    }
    const size = Buffer.byteLength(JSON.stringify(cache))
    const fitted = structuredClone(cache)
    expect(
      fitSemanticCacheToBytes(fitted as never, 'cur', new Set(['c']), size - 10),
    ).toBe(true)
    expect(fitted.fingerprints).not.toHaveProperty('old')
    expect(fitted.fingerprints.cur.vectors).toHaveProperty('c')
    const tight = structuredClone(cache)
    expect(
      fitSemanticCacheToBytes(tight as never, 'cur', new Set(['a', 'b', 'c']), 20),
    ).toBe(false)
  })

  test('measures metadata cap in UTF-8 bytes, not UTF-16 length', () => {
    const index = {
      version: '2',
      projectRoot: '/p',
      builtAt: 1,
      fileCount: 1,
      files: {
        'a.ts': {
          path: 'a.ts',
          mtime: 1,
          size: 1,
          hash: 'h',
          ext: '.ts',
          symbols: [],
          imports: [],
          headings: [],
          concepts: [],
          contentSample: '漢字😀'.repeat(200),
        },
      },
      graph: { nodes: {}, edges: [] },
    } as never
    const full = reduceIndexForByteCap(index, Number.MAX_SAFE_INTEGER)
    expect(full.size).toBe(Buffer.byteLength(JSON.stringify(index)))
    expect(full.size).toBeGreaterThan(JSON.stringify(index).length)
    // A budget between UTF-16 length and UTF-8 bytes must trigger reduction.
    const between = JSON.stringify(index).length + 10
    expect(reduceIndexForByteCap(index, between).tiers).toContain('contentSample')
  })

  test('refuses to load an oversized chunks.json sidecar before reading it', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-sidecar-overload-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir, { recursive: true })
    // Content is intentionally invalid JSON: the stat-first byte cap
    // (MAX_CHUNK_SIDECAR_BYTES) must reject the sidecar before any
    // read+JSON.parse happens, treating the oversized artifact as a safe
    // miss. Sparse via truncate so the test never materializes 8MB.
    const handle = await fs.promises.open(path.join(dir, 'chunks.json'), 'w')
    await handle.truncate(MAX_CHUNK_SIDECAR_BYTES + 1)
    await handle.close()
    expect(await loadChunkSidecar(root)).toBeNull()
  })

  test('writes documents over the compact-write threshold with a single compact serialization', async () => {
    // Documents whose JSON length exceeds the 1 MiB compact-write threshold
    // skip the pretty pass entirely and are written straight from the single
    // compact serialization, instead of materializing the pretty form and
    // discarding it (double serialization cost). The written bytes are
    // identical to the previous compact branch, so snapshotId fixtures and
    // the compact-vs-pretty assertions above are unaffected.
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-huge-compact-'),
    )
    const hugeSample = 'x'.repeat(1_100_000)
    await saveIndex(
      {
        version: '2',
        projectRoot: root,
        builtAt: 1,
        fileCount: 1,
        files: {
          'src/huge.ts': {
            path: 'src/huge.ts',
            mtime: 1,
            size: hugeSample.length,
            hash: 'hash-huge',
            ext: '.ts',
            symbols: [],
            imports: [],
            headings: [],
            concepts: [],
            contentSample: hugeSample,
          },
        },
        graph: { nodes: {}, edges: [] },
      },
      root,
    )
    const rawIndex = await fs.promises.readFile(
      path.join(getIndexDir(root), 'metadata.json'),
      'utf8',
    )
    // Compact serialization: no pretty-printed indentation remains.
    expect(rawIndex.includes('\n  "')).toBe(false)
    // Still valid, still round-trips.
    expect((await loadIndex(root))?.files['src/huge.ts']?.hash).toBe(
      'hash-huge',
    )
  })

  test('loads a valid metadata.json larger than the 8MB sidecar cap', async () => {
    // The caps are split: metadata.json uses the generous
    // MAX_METADATA_INDEX_BYTES while the sidecars keep the historical 8MB
    // bound. A valid artifact between the two bounds must LOAD — under the
    // old shared cap it fed the skip→full-rebuild→rewrite-oversized loop.
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-split-cap-'),
    )
    const bigSample = 'x'.repeat(8_500_000)
    await fs.promises.mkdir(getIndexDir(root), { recursive: true })
    await fs.promises.writeFile(
      path.join(getIndexDir(root), 'metadata.json'),
      JSON.stringify({
        version: '2',
        projectRoot: root,
        builtAt: 1,
        fileCount: 1,
        files: {
          'src/big.ts': {
            path: 'src/big.ts',
            mtime: 1,
            size: bigSample.length,
            hash: 'hash-big',
            ext: '.ts',
            symbols: [],
            imports: [],
            headings: [],
            concepts: [],
            contentSample: bigSample,
          },
        },
        graph: { nodes: {}, edges: [] },
      }),
    )
    const loaded = await loadIndex(root)
    expect(loaded?.files['src/big.ts']?.hash).toBe('hash-big')
    expect(loaded?.files['src/big.ts']?.contentSample).toBe(bigSample)
  })

  test('warns once for identical consecutive oversized-skip loads', async () => {
    // index-manager calls loadIndex twice per build cycle (initial load +
    // post-save verification); the skip warning must not print twice for
    // the same artifact.
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-warn-dedupe-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir, { recursive: true })
    // Sparse file via truncate: the stat-first cap fires on stat.size
    // without materializing 64MB of bytes.
    const handle = await fs.promises.open(path.join(dir, 'metadata.json'), 'w')
    await handle.truncate(MAX_METADATA_INDEX_BYTES + 1)
    await handle.close()
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (message: string) => {
      warnings.push(message)
    }
    try {
      await loadIndex(root)
      await loadIndex(root)
    } finally {
      console.warn = originalWarn
    }
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('skipping oversized index artifact')
  })
})

describe('reduceIndexForByteCap', () => {
  const makeIndex = (projectRoot = 'root'): MetadataIndex => {
    const file = {
      path: 'src/a.ts',
      mtime: 1,
      size: 10,
      hash: 'hash-a',
      ext: '.ts',
      symbols: ['a'],
      imports: [],
      headings: [],
      concepts: [],
      contentSample: 'x'.repeat(600),
      chunks: [
        {
          chunkId: 'c1',
          qualifiedName: 'a',
          kind: 'function',
          startLine: 1,
          endLine: 2,
          hash: 'chunk-hash',
        },
      ],
    }
    return {
      version: '2',
      projectRoot,
      builtAt: 1,
      fileCount: 1,
      files: { 'src/a.ts': file },
      graph: { nodes: {}, edges: [] },
      queryData: {
        postings: { a: ['src/a.ts'] },
        documentFrequencies: { a: 1 },
        adjacency: {},
      },
      parseData: {},
    }
  }

  test('returns the original doc untouched when under the cap', () => {
    const index = makeIndex()
    const result = reduceIndexForByteCap(index, JSON.stringify(index).length)
    expect(result.reduced).toBe(false)
    expect(result.tiers).toEqual([])
    // Identity, not a copy: nothing was stripped, so nothing was allocated.
    expect(result.index).toBe(index)
    expect(result.size).toBe(JSON.stringify(index).length)
  })

  test('tier 1 drops queryData/parseData first', () => {
    const index = makeIndex()
    const tier1Size = JSON.stringify({
      ...index,
      queryData: undefined,
      parseData: undefined,
    }).length
    const result = reduceIndexForByteCap(index, tier1Size)
    expect(result.reduced).toBe(true)
    expect(result.tiers).toEqual(['queryData/parseData'])
    expect(result.size).toBe(tier1Size)
    expect(result.index.queryData).toBeUndefined()
    expect(result.index.parseData).toBeUndefined()
    // Later tiers did not fire: contentSample and chunks survive tier 1.
    expect(result.index.files['src/a.ts']?.contentSample).toHaveLength(600)
    expect(result.index.files['src/a.ts']?.chunks).toHaveLength(1)
  })

  test('tier 2 strips contentSample without mutating the caller index', () => {
    const index = makeIndex()
    index.queryData = undefined
    index.parseData = undefined
    const tier2Size = JSON.stringify({
      ...index,
      files: {
        'src/a.ts': { ...index.files['src/a.ts']!, contentSample: undefined },
      },
    }).length
    const result = reduceIndexForByteCap(index, tier2Size)
    expect(result.tiers).toEqual(['contentSample'])
    expect(result.size).toBe(tier2Size)
    expect(result.index.files['src/a.ts']?.contentSample).toBeUndefined()
    // The caller's in-memory entry keeps its contentSample: the stripped
    // entry is a fresh copy, never a delete on the shared object.
    expect(index.files['src/a.ts']?.contentSample).toHaveLength(600)
    expect(index.files['src/a.ts']?.chunks).toHaveLength(1)
    expect(result.index).not.toBe(index)
  })

  test('tier 3 strips chunks after contentSample', () => {
    const index = makeIndex()
    index.queryData = undefined
    index.parseData = undefined
    const tier2Size = JSON.stringify({
      ...index,
      files: {
        'src/a.ts': { ...index.files['src/a.ts']!, contentSample: undefined },
      },
    }).length
    const tier3Size = JSON.stringify({
      ...index,
      files: {
        'src/a.ts': {
          ...index.files['src/a.ts']!,
          contentSample: undefined,
          chunks: undefined,
        },
      },
    }).length
    const result = reduceIndexForByteCap(index, tier2Size - 1)
    expect(result.tiers).toEqual(['contentSample', 'chunks'])
    expect(result.size).toBe(tier3Size)
    expect(result.index.files['src/a.ts']?.chunks).toBeUndefined()
    // The original file entry still holds its chunks.
    expect(index.files['src/a.ts']?.chunks).toHaveLength(1)
  })

  test('reports a size still over the cap when nothing more can be dropped', () => {
    const index = makeIndex()
    const result = reduceIndexForByteCap(index, 16)
    expect(result.tiers).toEqual([
      'queryData/parseData',
      'contentSample',
      'chunks',
    ])
    // saveIndex treats size > maxBytes at this point as tier 4: skip
    // persisting and keep serving the in-memory index.
    expect(result.size).toBeGreaterThan(16)
  })

  test('a fully reduced document still loads with queryData rebuilt', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-reduced-load-'),
    )
    const index = makeIndex(root)
    const result = reduceIndexForByteCap(index, 1)
    expect(result.tiers).toEqual([
      'queryData/parseData',
      'contentSample',
      'chunks',
    ])
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir, { recursive: true })
    await fs.promises.writeFile(
      path.join(dir, 'metadata.json'),
      JSON.stringify(result.index),
    )
    const loaded = await loadIndex(root)
    // Rebuildable fields come back: the authoritative file data survives...
    expect(loaded?.files['src/a.ts']?.hash).toBe('hash-a')
    // ...queryData is rebuilt at load when missing...
    expect(loaded?.queryData).toBeDefined()
    // ...and the stripped fields stay absent.
    expect(loaded?.files['src/a.ts']?.contentSample).toBeUndefined()
    expect(loaded?.files['src/a.ts']?.chunks).toBeUndefined()
  })
})

describe('reclaimStaleLock', () => {
  const makeLockPath = async (prefix: string): Promise<string> =>
    path.join(
      await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix)),
      '.openbuff-index.lock',
    )

  test.each(['stale', 'replacement', 'malformed', 'missing'])(
    'refuses automatic reclaim for %s ownership with zero mutation syscalls',
    async (kind) => {
      const lockPath = await makeLockPath('openbuff-reclaim-refusal-')
      const stale = '2147483647:stale-generation\n1\n'
      const bytes =
        kind === 'stale'
          ? stale
          : kind === 'replacement'
            ? `${process.pid}:replacement-generation\n1\n`
            : '{unknown'
      if (kind !== 'missing') await fs.promises.writeFile(lockPath, bytes)
      const mutations = (
        ['rename', 'unlink', 'rm', 'link', 'writeFile'] as const
      ).map((method) => spyOn(fs.promises, method))
      try {
        const results = await Promise.all([
          reclaimStaleLock(lockPath, stale),
          reclaimStaleLock(lockPath, stale),
        ])
        expect(results).toEqual([false, false])
        for (const mutation of mutations)
          expect(mutation).not.toHaveBeenCalled()
      } finally {
        for (const mutation of mutations) mutation.mockRestore()
      }
      if (kind !== 'missing')
        expect(await fs.promises.readFile(lockPath, 'utf8')).toBe(bytes)
      expect(
        (await fs.promises.readdir(path.dirname(lockPath))).filter((name) =>
          name.includes('.reclaim.'),
        ),
      ).toEqual([])
    },
  )

  test('stale acquisition observations cannot displace replacement generation', async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'openbuff-index-barrier-'),
    )
    const dir = getIndexDir(root)
    await fs.promises.mkdir(dir)
    const lockPath = path.join(dir, '.openbuff-index.lock')
    const stale = '2147483647:stale-generation\n1\n'
    const replacement = `${process.pid}:replacement-generation\n1\n`
    await fs.promises.writeFile(lockPath, stale)
    const originalOpen = fs.promises.open
    let observed = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    // Acquisition reads the already checked no-follow descriptor. Hold both
    // contenders after reading the stale bytes and before returning them.
    const open = spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args)
      if (String(args[0]) === lockPath && typeof args[1] === 'number' &&
          (args[1] & fs.constants.O_CREAT) === 0) {
        const read = handle.readFile.bind(handle)
        handle.readFile = (async (...options: Parameters<typeof read>) => {
          const bytes = await read(...options)
          if (++observed === 2) {
            await fs.promises.writeFile(lockPath, replacement)
            release()
          }
          await barrier
          return bytes
        }) as typeof handle.readFile
      }
      return handle
    })
    const rename = spyOn(fs.promises, 'rename')
    const index: MetadataIndex = {
      version: '2',
      builtAt: 1,
      projectRoot: root,
      fileCount: 0,
      files: {},
      graph: { nodes: {}, edges: [] },
    }
    try {
      const outcomes = await Promise.allSettled([
        saveIndex(index, root),
        saveIndex(index, root),
      ])
      expect(observed).toBe(2)
      expect(
        outcomes.every(
          (outcome) =>
            outcome.status === 'rejected' &&
            String(outcome.reason).includes('requires recovery'),
        ),
      ).toBe(true)
      expect(rename).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
      rename.mockRestore()
    }
    expect(await fs.promises.readFile(lockPath, 'utf8')).toBe(replacement)
    // No metadata, sidecar, owner marker or reclaim scratch was created.
    expect(await fs.promises.readdir(dir)).toEqual(['.openbuff-index.lock'])
  })
})

describe('releaseOwnedLock', () => {
  const makeLockPath = async (prefix: string): Promise<string> =>
    path.join(
      await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix)),
      '.openbuff-index.lock',
    )

  test('releases a lock with our token under the no-takeover protocol', async () => {
    const lockPath = await makeLockPath('openbuff-release-match-')
    const ownerToken = '424242:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    await fs.promises.writeFile(lockPath, `${ownerToken}\n1\n`, 'utf8')

    await releaseOwnedLock(lockPath, ownerToken)

    await expect(fs.promises.readFile(lockPath, 'utf8')).rejects.toThrow(
      'ENOENT',
    )
    expect(
      fs
        .readdirSync(path.dirname(lockPath))
        .filter((name) => name.includes('.release.')),
    ).toEqual([])
  })

  test('preserves another owner when a caller presents a foreign token', async () => {
    // The finding's race: our mtime aged out (silent heartbeat utimes
    // failure), a waiter reclaimed the lock and re-acquired it with a fresh
    // token, and only then did our release run. The release must not delete
    // the waiter's live lock.
    const lockPath = await makeLockPath('openbuff-release-race-')
    const staleToken = '424242:00000000-0000-0000-0000-000000000000'
    const freshContent = `${process.pid}:44444444-4444-4444-4444-444444444444\n${Date.now()}\n`
    await fs.promises.writeFile(lockPath, freshContent, 'utf8')

    await releaseOwnedLock(lockPath, staleToken)

    expect(await fs.promises.readFile(lockPath, 'utf8')).toBe(freshContent)
    expect(
      fs
        .readdirSync(path.dirname(lockPath))
        .filter((name) => name.includes('.release.')),
    ).toEqual([])
  })

  test('treats an already-reclaimed (missing) lock as released', async () => {
    const lockPath = await makeLockPath('openbuff-release-gone-')
    await expect(
      releaseOwnedLock(lockPath, '424242:00000000-0000-0000-0000-000000000000'),
    ).resolves.toBeUndefined()
  })
})

test('recovery refuses foreign ownership, malformed locks and hard links without writing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-recovery-refusal-'))
  try {
    const dir = getIndexDir(root)
    fs.mkdirSync(dir)
    const lock = path.join(dir, '.openbuff-index.lock')
    fs.writeFileSync(lock, '99999999:abandoned\n1\n')
    const receipt = (await diagnoseIndexLock(root)).receipt!
    for (const name of ['.openbuff-index-owner', 'foreign.txt']) {
      const foreign = path.join(dir, name)
      fs.writeFileSync(foreign, 'foreign')
      expect((await diagnoseIndexLock(root)).recoverable).toBe(false)
      expect((await recoverIndexLock(root, receipt)).recovered).toBe(false)
      expect(fs.readdirSync(dir).sort()).toEqual(['.openbuff-index.lock', name].sort())
      fs.unlinkSync(foreign)
    }
    fs.linkSync(lock, path.join(root, 'another-lock'))
    expect((await diagnoseIndexLock(root)).recoverable).toBe(false)
    fs.unlinkSync(path.join(root, 'another-lock'))
    fs.writeFileSync(lock, '99999999:broken\ninvalid timestamp')
    expect((await diagnoseIndexLock(root)).recoverable).toBe(false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ordinary cache writers honor exclusive maintenance ownership', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-maintenance-'))
  try {
    const dir = getIndexDir(root)
    fs.mkdirSync(dir)
    const maintenance = '.openbuff-index-maintenance.lock'
    fs.writeFileSync(path.join(dir, maintenance), 'maintenance owner')
    let entered = false
    await expect(withCacheLock(dir, async () => {
      entered = true
    })).rejects.toThrow('maintenance')
    expect(entered).toBe(false)
    expect(fs.readdirSync(dir)).toEqual([maintenance])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
