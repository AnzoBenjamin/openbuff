import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createLiveProducerController,
  type LiveProducerHost,
} from '../live-producers'
import { collectLspRelationships, runLspWorker } from '../lsp-worker'
import { ProducerRegistry } from '../producer-registry'
import { openRepositoryIntelligenceV2Client } from '../repository-service-client'
import type { NativeScipClient } from '../native-scip'
import type { IndexEdge } from '../types'

const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true })
})
function project(
  files: Record<string, string> = {
    'src/main.ts': 'export function invoice() {}',
    'src/helper.ts': 'export const helper = 1',
  },
) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-live-producer-')),
  )
  directories.push(root)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
  }
  return root
}
const fixture = fileURLToPath(
  new URL('./fixtures/producer-lsp.mjs', import.meta.url),
)
const edge: IndexEdge = {
  from: 'src/main.ts',
  to: 'src/helper.ts',
  type: 'references',
  weight: 1,
  confidence: 'precise',
}
function native(generation = 1, sourceDigest = 'sha256:one') {
  const state = { generation, sourceDigest, pending: false, uncertainty: false }
  const submissions: Parameters<
    NonNullable<NativeScipClient['submitPrecise']>
  >[0][] = []
  const client: NativeScipClient = {
    supportedCapabilities: ['submit_precise'],
    getStatus: async () => ({ ...state }),
    lookupFiles: async (request) => ({
      ...state,
      results: request.paths.map((path) => ({ path, uncertainty: false })),
    }),
    submitPrecise: async (request) => {
      if (
        request.generation !== state.generation ||
        request.sourceDigest !== state.sourceDigest
      )
        throw Error('Stale basis')
      submissions.push(request)
      return {
        accepted: request.edges.length,
        generation: ++state.generation,
        retrievalDigest: `receipt:${state.generation}`,
      }
    },
  }
  return { client, state, submissions }
}
function host(run: LiveProducerHost['run']): LiveProducerHost {
  return {
    discover: async () => ({ available: true, producerId: 'fixture' }),
    run,
  }
}

test('debounced live LSP runs bidirectional protocol and submits an acknowledged native contribution', async () => {
  const root = project()
  const n = native(2, 'sha256:two')
  let starts = 0
  const controller = createLiveProducerController({
    root,
    client: n.client,
    debounceMs: 10_000,
    host: host(async (req) => {
      starts++
      return runLspWorker({
        ...req,
        binary: process.execPath,
        args: [fixture],
        fromProjectConfiguredTool: true,
        hostApproved: true,
      })
    }),
  })
  controller.update({
    generation: 1,
    sourceDigest: 'sha256:one',
    paths: ['src/main.ts'],
  })
  controller.update({
    generation: 2,
    sourceDigest: 'sha256:two',
    paths: ['src/helper.ts'],
    invalidatedPaths: ['src/main.ts'],
  })
  const report = await controller.flush()
  expect(starts).toBe(1)
  expect(report).toEqual([
    { language: 'typescript', status: 'ok', accepted: 1 },
  ])
  expect(n.submissions).toHaveLength(1)
  expect(n.submissions[0]).toMatchObject({
    generation: 2,
    sourceDigest: 'sha256:two',
    producer: 'lsp:typescript',
    edges: [{ from: 'src/main.ts', to: 'src/helper.ts' }],
  })
  expect(
    controller.capabilities().find((c) => c.language === 'typescript')
      ?.activeTier,
  ).toBe('precise')
  await controller.dispose()
})

test('late obsolete producer output cannot be submitted or adopted', async () => {
  const root = project()
  const n = native()
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  let oldSignal: AbortSignal | undefined
  const controller = createLiveProducerController({
    root,
    client: n.client,
    host: host(async (req) => {
      calls++
      if (calls === 1) {
        oldSignal = req.signal
        started()
        await blocked
      }
      return {
        status: 'ok',
        language: req.language,
        durationMs: 0,
        edges: calls === 1 ? [edge] : [],
      }
    }),
  })
  controller.update({ generation: 1, sourceDigest: 'sha256:one' })
  const first = controller.flush()
  await ready
  n.state.generation = 2
  n.state.sourceDigest = 'sha256:two'
  controller.update({
    generation: 2,
    sourceDigest: 'sha256:two',
    invalidatedPaths: ['src/main.ts'],
  })
  expect(oldSignal?.aborted).toBe(true)
  release()
  await first
  await controller.flush()
  expect(n.submissions).toHaveLength(1)
  expect(n.submissions[0]?.generation).toBe(2)
  expect(n.submissions[0]?.edges).toEqual([])
  await controller.dispose()
})

test('unavailable host and refused execution expose structural capabilities without submission', async () => {
  const root = project()
  const n = native()
  const absent = createLiveProducerController({ root, client: n.client })
  absent.update({ generation: 1, sourceDigest: 'sha256:one' })
  await absent.flush()
  expect(
    absent
      .capabilities()
      .every(
        (c) =>
          c.activeTier === 'structural' &&
          c.reason === 'trusted-lsp-host-unavailable',
      ),
  ).toBe(true)
  await absent.dispose()
  const refused = createLiveProducerController({
    root,
    client: n.client,
    host: host(async (req) => ({
      status: 'refused',
      language: req.language,
      edges: [],
      durationMs: 0,
      reason: 'execution-admission-required',
    })),
  })
  refused.update({ generation: 1, sourceDigest: 'sha256:one' })
  expect(await refused.flush()).toEqual([
    {
      language: 'typescript',
      status: 'refused',
      accepted: 0,
      reason: 'execution-admission-required',
    },
  ])
  expect(n.submissions).toEqual([])
  expect(
    refused.capabilities().find((c) => c.language === 'typescript')?.activeTier,
  ).toBe('structural')
  await refused.dispose()
})

test('precise acknowledgement and source basis are required before capability promotion', async () => {
  const root = project()
  const n = native()
  n.client.submitPrecise = async () => ({
    accepted: 99,
    generation: 1,
    retrievalDigest: '',
  })
  const controller = createLiveProducerController({
    root,
    client: n.client,
    host: host(async (req) => ({
      status: 'ok',
      language: req.language,
      edges: [edge],
      durationMs: 0,
    })),
  })
  controller.update({ generation: 1, sourceDigest: 'sha256:one' })
  expect((await controller.flush())[0]).toMatchObject({
    status: 'failed',
    reason: 'Invalid native precise acknowledgement',
  })
  expect(
    controller.capabilities().find((c) => c.language === 'typescript')
      ?.activeTier,
  ).toBe('structural')
  await controller.dispose()
})

test('a transient host-context refusal retries on the next verified basis without a source edit', async () => {
  const root = project()
  const n = native()
  let available = false
  let calls = 0
  const controller = createLiveProducerController({
    root,
    client: n.client,
    host: host(async (req) => {
      calls++
      if (!available) throw Error('Root actor is not registered yet')
      return {
        status: 'ok',
        language: req.language,
        durationMs: 0,
        edges: [edge],
      }
    }),
  })
  controller.update({ generation: 1, sourceDigest: 'sha256:one' })
  expect((await controller.flush())[0]?.status).toBe('failed')
  available = true
  controller.update({ generation: 1, sourceDigest: 'sha256:one' })
  expect((await controller.flush())[0]?.status).toBe('ok')
  expect(calls).toBe(2)
  // Our acknowledged retrieval-only generation must not schedule a third run.
  controller.update({
    generation: n.state.generation,
    sourceDigest: 'sha256:one',
  })
  await controller.flush()
  expect(calls).toBe(2)
  await controller.dispose()
})

test('dependency invalidation removes cached references to an edited target', () => {
  const registry = new ProducerRegistry()
  registry.advanceProjectBasis({
    projectRoot: '/repo',
    generation: 1,
    sourceDigest: 'one',
    invalidatedPaths: [],
  })
  registry.adoptPreciseEdges({
    projectRoot: '/repo',
    generation: 1,
    sourceDigest: 'one',
    language: 'typescript',
    edges: [edge],
  })
  expect(registry.getPreciseEdgesForFile('/repo', edge.from)).toHaveLength(1)
  registry.advanceProjectBasis({
    projectRoot: '/repo',
    generation: 2,
    sourceDigest: 'two',
    invalidatedPaths: [edge.to],
  })
  expect(registry.getPreciseEdgesForFile('/repo', edge.from)).toEqual([])
  registry.dispose()
})

test('host relationship collector rejects outside URIs and preserves request cancellation', async () => {
  const root = project()
  const signal = new AbortController()
  const result = await collectLspRelationships(
    {
      projectRoot: root,
      language: 'typescript',
      relativePaths: ['src/main.ts'],
      signal: signal.signal,
    },
    {
      documentSymbols: async () => [
        {
          name: 'invoice',
          selectionRange: { start: { line: 0, character: 16 } },
        },
      ],
      definition: async () => [
        { uri: new URL(`file://${root}/src/helper.ts`).href },
        { uri: 'file:///etc/passwd' },
      ],
      references: async () => [],
    },
  )
  expect(result.status).toBe('ok')
  expect(result.edges).toEqual([{ ...edge, label: 'invoice' }])
  signal.abort()
  const cancelled = await collectLspRelationships(
    {
      projectRoot: root,
      language: 'typescript',
      relativePaths: ['src/main.ts'],
      signal: signal.signal,
    },
    {
      documentSymbols: async () => {
        throw Error('should not dispatch')
      },
      definition: async () => [],
      references: async () => [],
    },
  )
  expect(cancelled.status).toBe('aborted')
})

test('dispose cancels promptly even when a host returns late', async () => {
  const root = project()
  const n = native()
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const controller = createLiveProducerController({
    root,
    client: n.client,
    host: host(async (req) => {
      started()
      await blocked
      return {
        status: 'ok',
        language: req.language,
        edges: [edge],
        durationMs: 0,
      }
    }),
  })
  controller.update({ generation: 1, sourceDigest: 'sha256:one' })
  const pending = controller.flush()
  await ready
  await controller.dispose()
  expect(n.submissions).toEqual([])
  release()
  await pending
  expect(n.submissions).toEqual([])
})

const nativeExecutable = fileURLToPath(
  new URL(
    '../../../../rust/target/debug/openbuff-intelligence',
    import.meta.url,
  ),
)
test.skipIf(!fs.existsSync(nativeExecutable) || process.platform === 'win32')(
  'live producer output reaches the real Rust query graph and source edits invalidate it',
  async () => {
    const root = project()
    const directory = project({})
    const client = await openRepositoryIntelligenceV2Client({
      directory,
      executable: nativeExecutable,
      canonicalRoot: root,
      repositoryId: 'live-producer-repo',
      worktreeId: 'tree',
    })
    const controller = createLiveProducerController({
      root,
      client,
      host: host((req) =>
        runLspWorker({
          ...req,
          binary: process.execPath,
          args: [fixture],
          hostApproved: true,
          fromProjectConfiguredTool: true,
        }),
      ),
    })
    try {
      const status = await client.reconcile()
      controller.update({
        generation: Number(status.generation),
        sourceDigest: String(status.sourceDigest),
      })
      expect(await controller.flush()).toEqual([
        { language: 'typescript', status: 'ok', accepted: 1 },
      ])
      const neighbors = await client.query({
        mode: 'neighbors',
        from: 'src/main.ts',
      })
      expect(neighbors.outgoing).toEqual(['src/helper.ts'])
      expect(neighbors.edges).toContainEqual(
        expect.objectContaining({
          from: 'src/main.ts',
          to: 'src/helper.ts',
          layer: 'scip',
          producer: 'lsp:typescript',
        }),
      )
      fs.writeFileSync(
        path.join(root, 'src/helper.ts'),
        'export const changed = 2\n',
      )
      await client.applyMutations({
        changes: [{ path: 'src/helper.ts', kind: 'modified' }],
      })
      await client.reconcile()
      const invalidated = await client.query({
        mode: 'neighbors',
        from: 'src/main.ts',
      })
      expect(invalidated.outgoing).toEqual([])
    } finally {
      await controller.dispose()
      await client.close()
    }
  },
  15_000,
)

const clangd = '/usr/bin/clangd'
test.skipIf(!fs.existsSync(clangd))(
  'installed clangd produces a live cross-file reference through the controller',
  async () => {
    const root = project({
      'main.c': '#include "helper.h"\nint main(void) { return invoice(); }\n',
      'helper.h': 'int invoice(void);\n',
    })
    const n = native()
    const controller = createLiveProducerController({
      root,
      client: n.client,
      host: host((req) =>
        runLspWorker({
          ...req,
          binary: clangd,
          args: ['--background-index=false'],
          probes: [
            {
              relativePath: 'main.c',
              line: 1,
              character: 25,
              symbolName: 'invoice',
            },
          ],
          timeoutMs: 10_000,
        }),
      ),
    })
    controller.update({ generation: 1, sourceDigest: 'sha256:one' })
    const report = await controller.flush()
    expect(report[0]?.status).toBe('ok')
    expect(n.submissions[0]?.edges).toContainEqual({
      from: 'main.c',
      to: 'helper.h',
    })
    await controller.dispose()
  },
  15_000,
)
