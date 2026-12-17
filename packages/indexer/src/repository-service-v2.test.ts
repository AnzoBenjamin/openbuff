import { afterEach, expect, test } from 'bun:test'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  REPOSITORY_AUTHORITY_BINDING,
  withRepositoryAuthoritySocket,
} from '@codebuff/common/util/repository-authority-client'
import {
  closeRepositoryIntelligenceV2Sessions,
  getNativeIndexClient,
  openRepositoryIntelligenceV2Client,
  queryRepositoryIntelligenceV2,
} from './repository-service-client'

const unix = test.skipIf(process.platform === 'win32')
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

async function fixture() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ob-v2-')))
  const root = path.join(dir, 'project')
  await mkdir(root)
  cleanup.push(async () => {
    await closeRepositoryIntelligenceV2Sessions(root)
    await rm(dir, { recursive: true, force: true })
  })
  return { root, dir, executable: path.join(dir, 'must-not-launch') }
}

type Frame = {
  id: string
  op?: string
  method: string
  epoch?: number
  scope?: unknown
  ticket?: string
  params: Record<string, unknown>
}

async function peer(
  socketPath: string,
  reply: (frame: Frame, serial: number) => unknown,
) {
  const frames: Frame[] = []
  const sockets = new Set<net.Socket>()
  let serial = 0
  const server = net.createServer((socket) => {
    const connection = ++serial
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      while (buffer.includes('\n')) {
        const end = buffer.indexOf('\n')
        const frame: Frame = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        frames.push(frame)
        const body = reply(frame, connection)
        if (body == null) {
          socket.destroy()
          return
        }
        socket.write(JSON.stringify(body) + '\n')
      }
    })
  })
  server.listen(socketPath)
  await once(server, 'listening')
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { frames, sockets }
}

unix(
  'standalone renews idle and expired handles, never replays a lost mutation',
  async () => {
    const { root, dir: directory, executable } = await fixture()
    let expire = false
    const { sockets, frames } = await peer(
      path.join(directory, 'service.sock'),
      (frame, n) => {
        const { id, method, params } = frame
        if (method === 'hello') {
          return {
            id,
            ok: true,
            result: {
              protocolVersion: 2,
              backend: 'rust-intelligence-v2',
              accepted: true,
              handle: `handle-${n}`,
              supportedCapabilities: params.mandatoryCapabilities,
            },
          }
        }
        if (params.handle !== `handle-${n}`)
          return { id, ok: false, error: { message: 'wrong handle' } }
        if (expire) {
          expire = false
          return {
            id,
            ok: false,
            error: { message: 'Scoped handle expired due to idle timeout' },
          }
        }
        if (method === 'apply_mutations') return null
        return { id, ok: true, result: { connection: n } }
      },
    )
    const client = await openRepositoryIntelligenceV2Client({
      directory,
      executable,
      canonicalRoot: root,
      repositoryId: 'r',
      worktreeId: 'w',
    })
    try {
      expect((await client.getStatus()).connection).toBe(1)
      for (const socket of sockets) socket.end()
      await Bun.sleep(20)
      const [reconciled, status] = await Promise.all([
        client.reconcile(),
        client.getStatus(),
      ])
      expect(reconciled.connection).toBe(2)
      expect(status.connection).toBe(2)
      expect(frames.filter((f) => f.method === 'hello')).toHaveLength(2)
      expire = true
      expect(
        (await client.reconcile({ operationId: 'explicit' })).connection,
      ).toBe(3)
      expect(
        frames
          .filter((f) => f.method === 'reconcile')
          .map((f) => f.params.operationId),
      ).toEqual([expect.any(String), 'explicit', 'explicit'])
      const error = await client.applyMutations({ changes: [] }).catch((e) => e)
      expect(error.outcome).toBe('indeterminate')
      expect(typeof error.operationId).toBe('string')
      const writes = frames.filter((f) => f.method === 'apply_mutations')
      expect(writes).toHaveLength(1)
      expect(writes[0]?.params.operationId).toBe(error.operationId)
      expect((await client.getStatus()).connection).toBe(4)
      await mkdir(path.join(root, '.openbuff'))
      await writeFile(path.join(root, REPOSITORY_AUTHORITY_BINDING), '{}')
      await expect(client.applyMutations({ changes: [] })).rejects.toThrow(
        /binding changed/,
      )
      expect(frames.filter((f) => f.method === 'apply_mutations')).toHaveLength(
        1,
      )
    } finally {
      await client.close()
    }
    expect(frames.at(-1)?.method).toBe('release')
    expect(frames.some((f) => f.method === 'shutdown')).toBe(false)
  },
)

async function authority() {
  const options = await fixture()
  const { root, dir } = options
  await mkdir(path.join(root, '.openbuff'))
  await writeFile(path.join(root, REPOSITORY_AUTHORITY_BINDING), '{}')
  const socketPath = path.join(dir, 'owner.sock')
  const record = {
    root,
    backend: 'native',
    phase: 'native-active',
    namespace: 'ns',
    repositoryId: 'repo',
    epoch: 4,
    protocol: 1,
    storeSchema: 1,
  }
  const registration = { ticket: 'ticket', epoch: 4 }
  const basis = {
    generation: 3,
    cursor: 2,
    overlayRevision: 2,
    sourceDigest: 'source',
    retrievalDigest: 'retrieval',
  }
  const barrier = {
    state: 'completed',
    committed: true,
    generation: 3,
    cursor: 2,
  }
  const result: Record<string, unknown> = {
    activeChannels: ['vector'],
    uncertainty: false,
    unresolvedGaps: [],
    results: [{ path: 'ranked.ts', matchedOn: ['vector'], score: 1 }],
  }
  const focus: Record<string, unknown> = {
    results: [{ path: 'focus.ts', indexedHash: 'hash', symbols: ['focus'] }],
  }
  const replies: Record<string, unknown> = {
    owner: 'openbuff-native',
    epoch: 4,
    state: 'completed',
  }
  const drop = new Set<string>()
  const { frames } = await peer(socketPath, ({ op, method, params }) => {
    if (op === 'hello') return { ok: true, ...record }
    if (op === 'register') return { ok: true, ...registration }
    if (op !== 'intelligence-v2') return { ok: false, error: 'unsupported' }
    if (drop.has(method)) return null
    const response = {
      operation_status: {
        operation: { operationId: params.operationId, state: 'completed' },
      },
      get_status: { protocolVersion: 2, pendingOverlayPaths: 1 },
      reconcile: barrier,
      query_current: {
        barrier,
        query: { ...basis, ...result, focusFiles: focus.results },
      },
      query: { ...basis, ...result },
      lookup_files: { ...basis, ...focus },
      embedding_inputs: { inputs: [], remaining: 0 },
      submit_vectors: { accepted: 1 },
    }[method]
    return { ok: true, ...replies, ...response }
  })
  return {
    options: {
      ...options,
      env: { OPENBUFF_REPOSITORY_AUTHORITY_SOCKET: socketPath },
    },
    frames,
    record,
    registration,
    replies,
    basis,
    barrier,
    result,
    focus,
    drop,
  }
}

unix(
  'bound queries and embedding operations share one fenced client and reconcile every time',
  async () => {
    const { options, frames, basis, result, focus, barrier } = await authority()
    const client = await getNativeIndexClient(options)
    expect(await getNativeIndexClient(options)).toBe(client)
    expect((await client.getStatus()).pending).toBe(true)
    await client.applyMutations({
      changes: [{ path: 'a.ts', kind: 'modified' }],
    })
    const modelFingerprint = 'mock-model'
    const queryVector = [1, 0]
    const inputs = [
      {
        path: 'a.ts',
        chunkId: 'a',
        sourceDigest: 'source',
        startLine: 1,
        endLine: 2,
        vector: queryVector,
      },
    ]
    const embed = { modelFingerprint, limit: 2, exclude: ['vendor'] }
    expect((await client.embeddingInputs(embed)).remaining).toBe(0)
    expect(
      (await client.submitVectors({ modelFingerprint, inputs })).accepted,
    ).toBe(1)
    const query = () =>
      queryRepositoryIntelligenceV2({
        ...options,
        query: 'ranked',
        focusPaths: ['focus.ts'] as const,
        modelFingerprint,
        queryVector,
      })
    const first = await query()
    expect(first.stale).toBe(false)
    expect(first.results.map((r) => r.path)).toEqual(['ranked.ts'])
    expect(first.results[0]?.matchedOn).toEqual(['semantic'])
    expect(first.activeChannels).toEqual(['vector'])
    expect(first.focusFiles?.[0]).toMatchObject({
      path: 'focus.ts',
      indexedHash: 'hash',
      symbols: ['focus'],
    })
    const ids = new Set([first.snapshot.retrievalGenerationId])
    for (const update of [
      { retrievalDigest: 'other' },
      { cursor: 3 },
      { overlayRevision: 5 },
    ]) {
      Object.assign(basis, update)
      const next = await query()
      expect(next.snapshot.snapshotId).toBe(first.snapshot.snapshotId)
      ids.add(next.snapshot.retrievalGenerationId)
    }
    expect(ids.size).toBe(4)
    basis.overlayRevision = basis.cursor
    result.results = [{ path: 'ranked.ts', uncertainty: true }]
    const uncertain = await query()
    expect(uncertain.results[0]?.uncertainty).toBe(true)
    expect(uncertain.stale).toBe(true)
    result.results = []
    Object.assign(result, {
      uncertainty: true,
      pending: true,
      unresolvedGaps: ['ignored'],
    })
    expect(await query()).toMatchObject({
      stale: true,
      pending: true,
      uncertainty: true,
      unresolvedGaps: ['ignored'],
    })
    Object.assign(result, {
      uncertainty: false,
      pending: false,
      unresolvedGaps: [],
    })
    barrier.cursor = 10
    expect((await query()).stale).toBe(true)
    const calls = frames.filter((f) => f.op === 'intelligence-v2')
    for (const frame of calls) {
      expect(frame).toMatchObject({
        epoch: 4,
        scope: { repositoryId: 'repo', worktreeId: 'ns' },
        ticket: 'ticket',
      })
    }
    expect(frames.filter((f) => f.op === 'register')).toHaveLength(1)
    expect(
      calls.find((f) => f.method === 'embedding_inputs')?.params,
    ).toMatchObject(embed)
    expect(
      calls.find((f) => f.method === 'submit_vectors')?.params,
    ).toMatchObject({ modelFingerprint, inputs })
    expect(
      calls.find((f) => f.method === 'query_current')?.params,
    ).toMatchObject({
      modelFingerprint,
      queryVector,
      focusPaths: ['focus.ts'],
    })
    expect(calls.filter((f) => f.method === 'lookup_files')).toHaveLength(0)
    expect(calls.filter((f) => f.method === 'reconcile')).toHaveLength(0)
    const currentQueries = calls.filter((f) => f.method === 'query_current')
    expect(currentQueries).toHaveLength(7)
    expect(new Set(currentQueries.map((f) => f.params.operationId)).size).toBe(
      7,
    )
    await closeRepositoryIntelligenceV2Sessions(options.root)
    expect(
      frames.some((f) => f.method === 'shutdown' || f.method === 'release'),
    ).toBe(false)
    expect(existsSync(path.join(options.root, '.codebuff-index'))).toBe(false)
  },
)

unix(
  'a lost authority write can be inspected by ID after reconnect without replay',
  async () => {
    const { options, frames, drop, record } = await authority()
    const client = await getNativeIndexClient(options)
    drop.add('apply_mutations')
    const error = await client.applyMutations({ changes: [] }).catch((e) => e)
    expect(error.outcome).toBe('indeterminate')
    expect(typeof error.operationId).toBe('string')
    const status = await client.operationStatus(error.operationId)
    expect(status.operation).toEqual({
      operationId: error.operationId,
      state: 'completed',
    })
    const writes = frames.filter((frame) => frame.method === 'apply_mutations')
    expect(writes).toHaveLength(1)
    expect(writes[0]?.params.operationId).toBe(error.operationId)
    expect(frames.filter((frame) => frame.op === 'register')).toHaveLength(2)
    drop.add('open_generation')
    await expect(client.openGeneration()).rejects.toMatchObject({
      outcome: 'indeterminate',
    })
    expect(frames.filter((f) => f.method === 'open_generation')).toHaveLength(1)
    drop.add('reconcile')
    await expect(client.reconcile()).rejects.toMatchObject({
      outcome: 'indeterminate',
    })
    record.namespace = 'other-worktree'
    await expect(client.getStatus()).rejects.toThrow(/scope/)
    expect(frames.filter((frame) => frame.method === 'reconcile')).toHaveLength(
      1,
    )
  },
)

unix(
  'binding denies missing endpoint, wrong root, inactive phase, stale ticket or epoch',
  async () => {
    const { options, frames, record, registration, replies } = await authority()
    const query = () =>
      queryRepositoryIntelligenceV2({ ...options, query: 'a' })
    await expect(
      withRepositoryAuthoritySocket(undefined, query),
    ).rejects.toThrow(/socket/i)
    record.root = '/wrong'
    await expect(query()).rejects.toThrow(/root|repositories/i)
    record.root = options.root
    record.phase = 'ts-quiescing'
    await expect(query()).rejects.toThrow(/native-active/i)
    record.phase = 'native-active'
    registration.epoch = 3
    await expect(query()).rejects.toThrow(/ticket|epoch/i)
    registration.epoch = 4
    replies.epoch = 3
    await expect(query()).rejects.toThrow(/epoch/i)
    expect(frames.filter((f) => f.method === 'query_current')).toHaveLength(1)
    expect(existsSync(path.join(options.root, '.codebuff-index'))).toBe(false)
  },
)

const executable = path.resolve(
  import.meta.dir,
  '../../../rust/target/debug/openbuff-intelligence',
)
test.skipIf(process.platform === 'win32' || !existsSync(executable))(
  'real engine observes an edit on the very next query and survives a client close',
  async () => {
    const { root, dir } = await fixture()
    const options = { root, executable, env: { XDG_RUNTIME_DIR: dir } }
    const file = path.join(root, 'index.ts')
    await writeFile(file, 'export function QuokkaAlgebra() {return 111}\n')
    const query = (query: string) =>
      queryRepositoryIntelligenceV2({ ...options, query })
    const first = await getNativeIndexClient(options)
    try {
      expect((await query('QuokkaAlgebra')).results[0]?.path).toBe('index.ts')
      await writeFile(file, 'export function ZebraTrillium() {return 222}\n')
      expect((await query('QuokkaAlgebra')).results).toEqual([])
      expect((await query('ZebraTrillium')).results[0]?.path).toBe('index.ts')
      await first.close()
      expect(await getNativeIndexClient(options)).not.toBe(first)
      expect((await query('ZebraTrillium')).stale).toBe(false)
    } finally {
      await (await getNativeIndexClient(options)).shutdown()
    }
  },
  10_000,
)
