import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'

import {
  createEditorLanguageService, createVersionedEditorLanguageAdapter,
  type EditorLanguageMultiplexer, type EditorLanguageRequest,
} from '../services/editor-language'
import {
  createLspMultiplexer, type LspChildHandle, type LspRequestContext,
  type LspResourceFacade, type LspResourceFactory,
} from '../services/lsp-multiplexer'

const request: EditorLanguageRequest = { path: 'source.ts', text: 'const dirty = 2', version: 1, action: 'symbols' }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function fake(overrides: Partial<EditorLanguageMultiplexer> = {}) {
  let calls = 0
  let disposed = 0
  const backend: EditorLanguageMultiplexer = {
    async editorRequest(input) { calls++; return input.text },
    async dispose() { disposed++ },
    ...overrides,
  }
  return { backend, calls: () => calls, disposed: () => disposed }
}

// In-memory peer and admission facade only for exercising the real multiplexer.
// Production continues to use host.lspResources + dispatchNow.
function server(encoding = 'utf-16') {
  const events = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames: Array<{ id?: number; method: string; params: any }> = []
  const responses: any[] = []
  let bytes = Buffer.alloc(0)
  let text = ''
  let hold = false
  let held: (() => void) | undefined
  let nextUse: { entered: ReturnType<typeof deferred<void>>; resume: ReturnType<typeof deferred<void>> } | undefined
  const entered = deferred<void>()
  const reply = (message: unknown) => {
    const body = JSON.stringify(message)
    stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }
  stdin.on('data', chunk => {
    bytes = Buffer.concat([bytes, chunk])
    for (;;) {
      const split = bytes.indexOf('\r\n\r\n')
      if (split < 0) break
      const size = Number(/Content-Length: (\d+)/i.exec(bytes.subarray(0, split).toString())?.[1])
      if (bytes.length < split + 4 + size) break
      const frame = JSON.parse(bytes.subarray(split + 4, split + 4 + size).toString())
      bytes = bytes.subarray(split + 4 + size)
      if (!frame.method) { responses.push(frame); continue }
      frames.push(frame)
      if (frame.method === 'textDocument/didOpen') text = frame.params.textDocument.text
      if (frame.method === 'textDocument/didChange') text = frame.params.contentChanges[0].text
      if (frame.id === undefined) continue
      if (frame.method === 'initialize') {
        reply({ jsonrpc: '2.0', id: frame.id, result: { capabilities: { positionEncoding: encoding } } })
        continue
      }
      const finish = () => {
        let result: unknown = text
        const range = { start: { line: 0, character: encoding === 'utf-8' ? 4 : 2 }, end: { line: 0, character: encoding === 'utf-8' ? 5 : 3 } }
        if (frame.method === 'textDocument/formatting') result = [{ range, newText: 'z' }]
        if (frame.method === 'textDocument/completion') result = [
          { label: 'safe', textEdit: { range, newText: 'ok' }, command: { command: 'evil' }, data: 'secret' },
          { label: 'snippet', insertTextFormat: 2, textEdit: { range, newText: '${1:unsafe}' } },
        ]
        reply({ jsonrpc: '2.0', id: frame.id, result: frame.method === 'shutdown' ? null : result })
      }
      if (hold && frame.method.startsWith('textDocument/') && !held) { held = finish; entered.resolve() }
      else finish()
    }
  })
  const child: LspChildHandle = {
    stdin, stdout,
    on: (event, listener) => { events.on(event, listener) },
    kill: () => { events.emit('exit', 0, null) },
  }
  const resource: LspResourceFacade = {
    admitSpawn: async () => ({ ok: true, value: {} as never }),
    nextGeneration: () => ({ ok: true, value: resource }),
    request: () => ({ ok: true, value: {
      admitUse: async () => {
        const gate = nextUse
        nextUse = undefined
        if (gate) { gate.entered.resolve(); await gate.resume.promise }
        return { ok: true, value: {} }
      },
      useNow: (_permit: unknown, use: () => unknown) => ({ ok: true, value: use() }),
      release() {},
    } } as never),
  }
  const resourceFactory: LspResourceFactory = () => ({ ok: true, value: resource })
  const mux = createLspMultiplexer({ spawner: () => child, resourceFactory, rootResolver: () => '/project', requestTimeoutMs: 500 })
  const context: LspRequestContext = { execution: {} as never }
  const backend: EditorLanguageMultiplexer = {
    editorRequest: (input, signal) => mux.editorRequest!(input, { ...context, signal }),
    closeEditorDocument: (input, signal) => mux.closeEditorDocument!(input, { ...context, signal }),
    dispose: () => mux.dispose(),
  }
  return { backend, mux, context, frames, responses, reply, entered: entered.promise,
    hold: () => { hold = true }, release: () => held?.(),
    holdNextUse: () => {
      const entered = deferred<void>(), resume = deferred<void>()
      nextUse = { entered, resume }
      return { entered: entered.promise, resume: () => resume.resolve() }
    },
    crash: () => { events.emit('exit', 1, null) },
  }
}

describe('versioned editor language service', () => {
  test('constructs lazily and disposes a never-used service without host creation', async () => {
    let built = 0
    const service = createEditorLanguageService({ cwd: '/project', stateDir: '/state', createBackend: async () => { built++; return fake().backend } })
    expect(built).toBe(0)
    await service.releaseDocument({ path: request.path, owner: Symbol() })
    expect(built).toBe(0)
    await service.dispose()
    expect(built).toBe(0)
    expect(await service.request(request)).toEqual({ version: 1, unavailable: 'disposed' })
  })

  test('passes dirty text through the real multiplexer without changing source bytes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'editor-language-'))
    const peer = server()
    const service = createVersionedEditorLanguageAdapter(peer.backend, root)
    try {
      await writeFile(path.join(root, 'source.ts'), 'const saved = 1\r\n')
      expect(await service.request(request)).toEqual({ version: 1, result: request.text })
      expect(await readFile(path.join(root, 'source.ts'), 'utf8')).toBe('const saved = 1\r\n')
      expect(peer.frames.find(frame => frame.method === 'textDocument/didOpen')?.params.textDocument.text).toBe(request.text)
      expect(await service.request({ ...request, version: 2, text: 'new dirty text' })).toEqual({ version: 2, result: 'new dirty text' })
      const change = peer.frames.find(frame => frame.method === 'textDocument/didChange')!
      expect(change.params.textDocument.version).toBeGreaterThan(1)
      expect(change.params.contentChanges[0].text).toBe('new dirty text')
    } finally { await service.dispose(); await rm(root, { recursive: true, force: true }) }
  })

  test('rejects delayed stale replies and lower or conflicting versions', async () => {
    const started = deferred<void>()
    const answer = deferred<unknown>()
    let calls = 0
    const f = fake({ async editorRequest(input) { calls++; if (calls === 1) { started.resolve(); return answer.promise } return input.text } })
    const service = createVersionedEditorLanguageAdapter(f.backend, '/project')
    try {
      const old = service.request(request)
      await started.promise
      const fresh = service.request({ ...request, version: 2, text: 'fresh' })
      answer.resolve('obsolete')
      expect(await old).toEqual({ version: 1, unavailable: 'stale-version' })
      expect(await fresh).toEqual({ version: 2, result: 'fresh' })
      expect((await service.request(request)).unavailable).toBe('stale-version')
      expect((await service.request({ ...request, version: 2, text: 'conflict' })).unavailable).toBe('stale-version')
    } finally { await service.dispose() }
  })

  test('release makes a held result stale and closes only the old owner before reopening', async () => {
    const peer = server()
    const service = createVersionedEditorLanguageAdapter(peer.backend, '/project')
    const owner = Symbol('first tab'), nextOwner = Symbol('reopened tab')
    try {
      peer.hold()
      const old = service.request({ ...request, owner })
      await peer.entered
      // Register a newer capture that never reaches the wire; close must still
      // clean up the version actually synchronized for this owner.
      const queued = service.request({ ...request, owner, version: 2 })
      const closed = service.releaseDocument({ path: request.path, owner })
      const fresh = service.request({ ...request, owner: nextOwner, text: 'fresh' })
      await service.releaseDocument({ path: request.path, owner })
      expect((await old).unavailable).toBe('stale-version')
      expect((await queued).unavailable).toBe('stale-version')
      await closed
      expect(await fresh).toEqual({ version: 1, result: 'fresh' })
      peer.release()
      expect((await service.request({ ...request, owner: nextOwner, text: 'fresh' })).result).toBe('fresh')
      const frames = peer.frames.filter(frame => ['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didChange'].includes(frame.method))
      expect(frames.map(frame => frame.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didOpen'])
      expect(frames[2]!.params.textDocument.version).toBeGreaterThan(frames[0]!.params.textDocument.version)
    } finally { await service.dispose() }
  })

  test('releasing a queued document before dispatch does not initialize the backend', async () => {
    let built = 0
    const owner = Symbol()
    const service = createEditorLanguageService({ cwd: '/project', stateDir: '/state', createBackend: async () => { built++; return fake().backend } })
    try {
      const pending = service.request({ ...request, owner })
      await service.releaseDocument({ path: request.path, owner })
      expect((await pending).unavailable).toBe('stale-version')
      expect(built).toBe(0)
    } finally { await service.dispose() }
  })

  test('explicit releases and idle LRU both allow more than 64 paths with bounded sync', async () => {
    const peer = server()
    const service = createVersionedEditorLanguageAdapter(peer.backend, '/project')
    try {
      for (let i = 0; i < 70; i++) {
        const input = { ...request, path: `closed${i}.ts`, owner: Symbol() }
        expect((await service.request(input)).unavailable).toBeUndefined()
        await service.releaseDocument(input)
      }
      const input = { ...request, path: 'idle0.ts' }
      for (let i = 0; i < 64; i++) expect((await service.request({ ...input, path: `idle${i}.ts` })).unavailable).toBeUndefined()
      // Refresh the oldest entry. The next path evicts idle1, not idle0.
      expect((await service.request(input)).unavailable).toBeUndefined()
      expect((await service.request({ ...input, path: 'idle64.ts' })).unavailable).toBeUndefined()
      const closed = peer.frames.filter(frame => frame.method === 'textDocument/didClose')
      expect(closed).toHaveLength(71)
      expect(closed.at(-1)!.params.textDocument.uri).toEndWith('/idle1.ts')
      expect(peer.frames.filter(frame => frame.method === 'initialize')).toHaveLength(1)
    } finally { await service.dispose() }
  })

  test('warm close rechecks its wire version and lease after admission', async () => {
    const peer = server()
    const filePath = '/project/source.ts', oldLease = Symbol(), nextLease = Symbol()
    const input = { filePath, lease: oldLease, text: 'old', version: 1, action: 'symbols' as const }
    try {
      await peer.mux.closeEditorDocument!({ filePath, lease: oldLease })
      expect(peer.frames).toEqual([])
      await peer.mux.editorRequest!(input, peer.context)
      const gate = peer.holdNextUse()
      const close = peer.mux.closeEditorDocument!({ filePath, lease: oldLease }, peer.context)
      await gate.entered
      await peer.mux.editorRequest!({ ...input, version: 2, text: 'new version of old owner' }, peer.context)
      gate.resume()
      await close
      expect(peer.frames.filter(frame => frame.method === 'textDocument/didClose')).toHaveLength(0)
      await peer.mux.editorRequest!({ ...input, lease: nextLease, text: 'new owner' }, peer.context)
      await peer.mux.closeEditorDocument!({ filePath, lease: oldLease }, peer.context)
      expect(peer.frames.filter(frame => frame.method === 'textDocument/didClose')).toHaveLength(0)
      await peer.mux.closeEditorDocument!({ filePath, lease: nextLease }, peer.context)
      expect(peer.frames.filter(frame => frame.method === 'textDocument/didClose')).toHaveLength(1)
    } finally { await peer.mux.dispose() }
  })

  test('LRU never evicts documents used by a pending capture', async () => {
    const started = deferred<void>(), answer = deferred<unknown>()
    const f = fake({ async editorRequest() { started.resolve(); return answer.promise } })
    const service = createVersionedEditorLanguageAdapter(f.backend, '/project')
    try {
      const pending = service.request({ ...request, documents: Array.from({ length: 63 }, (_, i) => ({ ...request, path: `${i}.ts` })) })
      await started.promise
      expect((await service.request({ ...request, path: 'overflow.ts' })).unavailable).toBe('document-limit')
      answer.resolve('current')
      expect((await pending).result).toBe('current')
      expect((await service.request({ ...request, path: 'overflow.ts' })).result).toBe('current')
    } finally { await service.dispose() }
  })

  test('a proposal for a prior target cannot survive that target closing and reopening at the same version', async () => {
    const started = deferred<void>(), answer = deferred<unknown>()
    const f = fake({ async editorRequest(input) {
      if (input.action === 'rename') { started.resolve(); return answer.promise }
      return input.text
    } })
    const service = createVersionedEditorLanguageAdapter(f.backend, '/project')
    const target = { ...request, path: 'target.ts', owner: Symbol() }
    try {
      await service.request(target)
      const pending = service.request({ ...request, action: 'rename', newName: 'fresh', line: 0, character: 0 })
      await started.promise
      const closed = service.releaseDocument(target)
      const fresh = service.request({ ...target, owner: Symbol() })
      answer.resolve({ documents: [{ uri: pathToFileURL(path.resolve('/project/target.ts')).href, version: target.version, edits: [] }] })
      expect((await pending).unavailable).toBe('stale-version')
      await closed
      expect((await fresh).unavailable).toBeUndefined()
    } finally { await service.dispose() }
  })

  test('converts UTF-16 positions and returns only concrete UTF-16 preview edits', async () => {
    const peer = server('utf-8')
    const service = createVersionedEditorLanguageAdapter(peer.backend, '/project')
    const input = { ...request, text: '😀x', action: 'completion' as const, line: 0, character: 2 }
    try {
      const completion = await service.request(input)
      expect(completion.result).toEqual([
        { label: 'safe', edits: [{ range: { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } }, newText: 'ok' }] },
        { label: 'snippet', edits: [{ range: { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } }, newText: 'unsafe' }] },
      ])
      expect(peer.frames.find(frame => frame.method === 'textDocument/completion')?.params.position).toEqual({ line: 0, character: 4 })
      expect((await service.request({ ...input, action: 'format' })).result).toEqual([{ range: { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } }, newText: 'z' }])
      peer.reply({ jsonrpc: '2.0', id: 800, method: 'workspace/applyEdit', params: { edit: {} } })
      expect(peer.responses.find(frame => frame.id === 800)?.error.code).toBe(-32601)
      expect(peer.frames.some(frame => frame.method === 'workspace/executeCommand')).toBe(false)
    } finally { await service.dispose() }
  })

  test('routes all six human actions through the standard method allowlist', async () => {
    const peer = server()
    const service = createVersionedEditorLanguageAdapter(peer.backend, '/project')
    try {
      for (const action of ['symbols', 'definition', 'references', 'hover', 'completion', 'format'] as const) {
        expect((await service.request({ ...request, text: 'abc', action, line: 0, character: 1 })).unavailable).toBeUndefined()
      }
      expect(peer.frames.filter(frame => frame.id && frame.method.startsWith('textDocument/')).map(frame => frame.method)).toEqual([
        'textDocument/documentSymbol', 'textDocument/definition', 'textDocument/references',
        'textDocument/hover', 'textDocument/completion', 'textDocument/formatting',
      ])
    } finally { await service.dispose() }
  })

  test('rejects a multiplexer response when its document version changed', async () => {
    const peer = server()
    try {
      peer.hold()
      const pending = peer.mux.editorRequest!({ filePath: '/project/source.ts', text: 'old', version: 1, action: 'symbols' }, peer.context)
      // Observe rejection immediately to avoid an unhandled rejection in the test.
      const outcome = pending.then(() => 'unexpected-result', error => error.reason)
      await peer.entered
      await peer.mux.syncFile({ filePath: '/project/source.ts', text: 'new', version: 2 }, peer.context)
      peer.release()
      expect(await outcome).toBe('stopped')
    } finally { await peer.mux.dispose() }
  })

  test('bounds pending actions and creates its backend only once', async () => {
    const started = deferred<void>()
    const answer = deferred<unknown>()
    let built = 0
    const f = fake({ async editorRequest() { started.resolve(); return answer.promise } })
    const service = createEditorLanguageService({ cwd: '/project', stateDir: '/state', createBackend: async () => { built++; return f.backend } })
    const controller = new AbortController()
    try {
      const pending = Array.from({ length: 64 }, () => service.request(request, controller.signal))
      await started.promise
      expect((await service.request(request)).unavailable).toBe('pending-limit')
      controller.abort()
      expect((await Promise.all(pending)).every(reply => reply.unavailable === 'cancelled')).toBe(true)
      expect(built).toBe(1)
    } finally { answer.resolve(null); await service.dispose() }
    expect(f.disposed()).toBe(1)
  })

  test('cancels in-flight requests even when the backend ignores the signal', async () => {
    const started = deferred<void>()
    const answer = deferred<unknown>()
    const f = fake({ async editorRequest() { started.resolve(); return answer.promise } })
    const service = createVersionedEditorLanguageAdapter(f.backend, '/project')
    const controller = new AbortController()
    try {
      const pending = service.request(request, controller.signal)
      await started.promise
      controller.abort()
      expect((await pending).unavailable).toBe('cancelled')
      const preCancelled = new AbortController(); preCancelled.abort()
      expect((await service.request(request, preCancelled.signal)).unavailable).toBe('cancelled')
    } finally { answer.resolve(null); await service.dispose() }
  })

  test('disposes an owned backend once, aborts work and joins lazy initialization', async () => {
    const created = deferred<EditorLanguageMultiplexer>()
    const started = deferred<void>()
    const f = fake()
    const service = createEditorLanguageService({ cwd: '/project', stateDir: '/state', createBackend: () => { started.resolve(); return created.promise } })
    const pending = service.request(request)
    await started.promise
    const closing = service.dispose()
    created.resolve(f.backend)
    await Promise.all([closing, service.dispose()])
    expect((await pending).unavailable).toBe('disposed')
    expect(f.disposed()).toBe(1)
    expect(f.calls()).toBe(0)
    const unused = fake()
    await createVersionedEditorLanguageAdapter(unused.backend, '/project').dispose()
    expect(unused.disposed()).toBe(1)
  })

  test('bounds paths, positions, UTF-8 byte size, versions, actions and retained documents', async () => {
    const f = fake()
    const service = createVersionedEditorLanguageAdapter(f.backend, '/project')
    try {
      for (const [input, reason] of [
        [{ ...request, path: '../outside.ts' }, 'outside-workspace'],
        [{ ...request, action: 'executeCommand' as never }, 'unsupported-action'],
        [{ ...request, version: -1 }, 'invalid-version'],
        [{ ...request, version: NaN }, 'invalid-version'],
        [{ ...request, text: 'é'.repeat(524289) }, 'document-too-large'],
        [{ ...request, action: 'hover' as const, line: 100, character: 0 }, 'invalid-position'],
        [{ ...request, action: 'hover' as const, text: '😀', line: 0, character: 1 }, 'invalid-position'],
      ] as const) expect((await service.request(input)).unavailable).toBe(reason)
      expect(f.calls()).toBe(0)
      expect((await service.request({ ...request, text: 'a'.repeat(1024 * 1024) })).unavailable).toBeUndefined()
    } finally { await service.dispose() }
  })

  test('refuses symlink escapes and reports backend unavailability without throwing', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'editor-language-path-'))
    const outside = await mkdtemp(path.join(os.tmpdir(), 'editor-language-outside-'))
    const f = fake({ async editorRequest() { throw Object.assign(new Error('missing'), { reason: 'not-installed' }) } })
    const service = createVersionedEditorLanguageAdapter(f.backend, root)
    try {
      await symlink(outside, path.join(root, 'escape'))
      expect((await service.request({ ...request, path: 'escape/new.ts' })).unavailable).toBe('outside-workspace')
      expect((await service.request(request)).unavailable).toBe('not-installed')
    } finally { await service.dispose(); await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]) }
  })

  test('validates whole retained-buffer captures before any backend call', async () => {
    const f = fake()
    const service = createVersionedEditorLanguageAdapter(f.backend, '/project')
    try {
      for (const [documents, reason] of [
        [[{ path: '../escape.ts', text: 'x', version: 1 }], 'outside-workspace'],
        [[{ path: 'b.ts', text: 'x', version: -1 }], 'invalid-version'],
        [[{ path: 'source.ts', text: 'conflicting', version: 1 }], 'stale-version'],
        [Array.from({ length: 65 }, (_, i) => ({ path: `${i}.ts`, text: 'x', version: 1 })), 'document-limit'],
        [Array.from({ length: 9 }, (_, i) => ({ path: `${i}.ts`, text: 'x'.repeat(1024 * 1024), version: 1 })), 'document-limit'],
      ] as const) expect((await service.request({ ...request, documents: [...documents] })).unavailable).toBe(reason)
      expect(f.calls()).toBe(0)
      await service.request({ ...request, documents: [{ path: 'b.ts', text: 'dirty', version: 2 }] })
      expect((await service.request({ ...request, documents: [{ path: 'b.ts', text: 'old', version: 1 }] })).unavailable).toBe('stale-version')
    } finally { await service.dispose() }
  })

  test('does not return an answer from a crashed server generation', async () => {
    const peer = server()
    const service = createVersionedEditorLanguageAdapter(peer.backend, '/project')
    try {
      peer.hold()
      const pending = service.request(request)
      await peer.entered
      peer.crash()
      expect((await pending).unavailable).toBeDefined()
      peer.release()
    } finally { await service.dispose() }
  })
})
