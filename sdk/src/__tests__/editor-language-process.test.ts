import { describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createVersionedEditorLanguageAdapter, type EditorLanguageMultiplexer } from '../services/editor-language'
import { createLspMultiplexer, editorSnippetText, type LspRequestContext, type LspResourceFacade } from '../services/lsp-multiplexer'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { resolve, promise }
}
async function peer(pull = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'editor-lsp-process-'))
  const frames: any[] = []
  const notifications: any[] = []
  const waiters = new Map<string, ReturnType<typeof deferred<any>>>()
  const children: ReturnType<typeof spawn>[] = []
  const resource: LspResourceFacade = {
    admitSpawn: async () => ({ ok: true, value: {} as never }),
    nextGeneration: () => ({ ok: true, value: resource }),
    request: () => ({ ok: true, value: {
      admitUse: async () => ({ ok: true, value: {} }),
      useNow: (_permit: unknown, use: () => unknown) => ({ ok: true, value: use() }), release() {},
    } } as never),
  }
  const mux = createLspMultiplexer({
    resourceFactory: () => ({ ok: true, value: resource }), rootResolver: () => root,
    requestTimeoutMs: 2000,
    spawner: () => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/editor-language-server.ts', import.meta.url)), ...(pull ? ['--pull'] : [])], { stdio: ['pipe', 'pipe', 'pipe'] })
      children.push(child)
      let bytes = Buffer.alloc(0)
      child.stdout.on('data', chunk => {
        bytes = Buffer.concat([bytes, chunk])
        for (;;) {
          const split = bytes.indexOf('\r\n\r\n')
          if (split < 0) return
          const size = Number(/Content-Length: (\d+)/i.exec(bytes.subarray(0, split).toString())?.[1])
          if (bytes.length < split + 4 + size) return
          const frame = JSON.parse(bytes.subarray(split + 4, split + 4 + size).toString())
          bytes = bytes.subarray(split + 4 + size)
          notifications.push(frame)
          if (frame.method === '$/fixture') waiters.get(frame.params.event)?.resolve(frame.params)
        }
      })
      return {
        stdin: { write(chunk) { // Capture what actually crosses the process pipe.
          const split = chunk.indexOf('\r\n\r\n')
          frames.push(JSON.parse(chunk.slice(split + 4)))
          child.stdin.write(chunk)
        }, end: () => child.stdin.end() },
        stdout: child.stdout,
        on: (event, listener) => { child.on(event, listener as never) },
        kill: signal => { child.kill(signal as NodeJS.Signals) },
      }
    },
  })
  const context: LspRequestContext = { execution: {} as never }
  const backend: EditorLanguageMultiplexer = {
    editorRequest: (input, signal) => mux.editorRequest!(input, { ...context, signal }),
    closeEditorDocument: (input, signal) => mux.closeEditorDocument!(input, { ...context, signal }),
    dispose: () => mux.dispose(),
  }
  const service = createVersionedEditorLanguageAdapter(backend, root)
  const input = { path: 'a.ts', text: '😀name', version: 10, action: 'symbols' as const }
  const waitFor = (event: string) => {
    const existing = notifications.find(frame => frame.method === '$/fixture' && frame.params.event === event)
    if (existing) return Promise.resolve(existing.params)
    const waiter = deferred<any>(); waiters.set(event, waiter)
    return waiter.promise
  }
  return { root, service, mux, context, frames, input, waitFor,
    async close() {
      await service.dispose()
      await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => child.once('exit', () => resolve()))))
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('editor language real fake-server process', () => {
  test('releases dirty buffers on the real process pipe and reopens at a higher wire version', async () => {
    const p = await peer()
    const input = { ...p.input, owner: Symbol() }
    try {
      await writeFile(path.join(p.root, 'a.ts'), 'saved bytes\r\n')
      expect((await p.service.request(input)).unavailable).toBeUndefined()
      await p.service.releaseDocument(input)
      expect((await p.service.request({ ...input, owner: Symbol(), text: '😀reopened' })).unavailable).toBeUndefined()
      const frames = p.frames.filter(frame => ['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didChange'].includes(frame.method))
      expect(frames.map(frame => frame.method)).toEqual(['textDocument/didOpen', 'textDocument/didClose', 'textDocument/didOpen'])
      expect(frames[2].params.textDocument.version).toBeGreaterThan(frames[0].params.textDocument.version)
      expect(await readFile(path.join(p.root, 'a.ts'), 'utf8')).toBe('saved bytes\r\n')
    } finally { await p.close() }
  })

  test('versions dirty didOpen/change, converts actionable completions and format without disk writes', async () => {
    const p = await peer()
    try {
      await writeFile(path.join(p.root, 'a.ts'), 'saved bytes\r\n')
      await p.service.request(p.input)
      const request = { ...p.input, version: 11, action: 'completion' as const, line: 0, character: 2 }
      const completion = await p.service.request(request)
      expect(completion.unavailable).toBeUndefined()
      expect((completion.result as any[]).map(item => item.label)).toEqual(['plain', 'insert', 'snippet', 'replace'])
      expect((completion.result as any[])[2].edits).toEqual([{ range: { start: { line: 0, character: 2 }, end: { line: 0, character: 6 } }, newText: 'call(arg)' }])
      expect((completion.result as any[])[3].edits[0].newText).toBe('replacement')
      expect(p.frames.find(frame => frame.method === 'textDocument/completion').params.position.character).toBe(4)
      expect((await p.service.request({ ...request, action: 'format' })).result).toEqual([{ range: { start: { line: 0, character: 2 }, end: { line: 0, character: 6 } }, newText: 'formatted' }])
      const sync = p.frames.filter(frame => ['textDocument/didOpen', 'textDocument/didChange'].includes(frame.method))
      const location = await p.service.request({ ...request, action: 'definition' })
      expect((location.result as any[])[0].targetSelectionRange.positionEncoding).toBe('utf-8')
      expect(sync.map(frame => frame.params.textDocument.version)).toEqual([10, 11])
      expect(sync[0].params.textDocument.text).toBe('😀name')
      expect(sync[1].params.contentChanges[0].text).toBe('😀name')
      expect(await readFile(path.join(p.root, 'a.ts'), 'utf8')).toBe('saved bytes\r\n')
      expect(p.frames.some(frame => frame.method === 'workspace/executeCommand')).toBe(false)
    } finally { await p.close() }
  })

  test('retains only matching versioned push diagnostics and converts UTF-8 ranges', async () => {
    const p = await peer()
    try {
      await p.service.request({ ...p.input, text: '😀name push' })
      await p.waitFor('published')
      const result = await p.service.request({ ...p.input, text: '😀name push', action: 'diagnostics' })
      expect(result.result).toEqual({ items: [{ message: 'dirty diagnostic', severity: 1, source: 'fixture',
        range: { start: { line: 0, character: 2 }, end: { line: 0, character: 6 } } }] })
      // A new version immediately invalidates all old diagnostics.
      expect((await p.service.request({ ...p.input, version: 11, action: 'diagnostics' })).result).toEqual({ items: [], pending: true })
      expect(p.frames.some(frame => frame.method === 'textDocument/diagnostic')).toBe(false)
    } finally { await p.close() }
  })

  test('pull diagnostics reject stale replies and cancellation reaches the actual server', async () => {
    const p = await peer(true)
    try {
      const controller = new AbortController()
      const pending = p.service.request({ ...p.input, text: '😀name hold', action: 'diagnostics' }, controller.signal)
      await p.waitFor('held')
      const cancelled = p.waitFor('cancelled')
      controller.abort()
      expect((await pending).unavailable).toBe('cancelled')
      await cancelled
      expect(p.frames.some(frame => frame.method === '$/cancelRequest')).toBe(true)
      const fresh = await p.service.request({ ...p.input, version: 11, action: 'diagnostics' })
      expect((fresh.result as any).items[0].range.start.character).toBe(2)
    } finally { await p.close() }
  })

  test('a delayed diagnostic response cannot survive direct document resynchronization', async () => {
    const p = await peer(true)
    try {
      const pending = p.mux.editorRequest!({ filePath: path.join(p.root, 'a.ts'), text: '😀name hold', version: 10, action: 'diagnostics' }, p.context)
      const outcome = pending.then(() => 'unexpected', error => error.reason)
      await p.waitFor('held')
      await p.mux.syncFile({ filePath: path.join(p.root, 'a.ts'), text: '😀name new', version: 11 }, p.context)
      expect(await outcome).toBe('stopped')
    } finally { await p.close() }
  })

  test('rename and code actions return all version-bound dirty file edits and reject resource operations', async () => {
    const p = await peer()
    try {
      for (const file of ['a.ts', 'b.ts']) await writeFile(path.join(p.root, file), `saved ${file}`)
      const input = { ...p.input, action: 'rename' as const, line: 0, character: 2, newName: 'renamed', documents: [
        { path: 'b.ts', text: '😀name dirty target', version: 3 },
      ] }
      const renamed = await p.service.request(input)
      expect(renamed.unavailable).toBeUndefined()
      expect(p.frames.find(frame => frame.method === 'textDocument/didOpen' && frame.params.textDocument.uri.endsWith('/b.ts')).params.textDocument.text).toBe('😀name dirty target')
      expect((renamed.result as any).documents.map((doc: any) => [path.basename(fileURLToPath(doc.uri)), doc.version, doc.edits[0].newText]).sort((a: any, b: any) => a[0].localeCompare(b[0]))).toEqual([
        ['a.ts', 10, 'renamed'], ['b.ts', 3, 'renamed'],
      ])
      expect((renamed.result as any).documents[0].edits[0].range).toEqual({ start: { line: 0, character: 2 }, end: { line: 0, character: 6 } })
      for (const newName of ['create', 'delete', 'rename', 'stale', 'unknown']) {
        const refused = await p.service.request({ ...input, newName })
        expect(refused.result).toBeUndefined()
        expect(refused.unavailable).toBeDefined()
      }
      expect((await p.service.request({ ...input, newName: 'create' })).unavailable).toBe('unsupported-resource-operation')
      const actions = await p.service.request({ ...input, action: 'codeActions' })
      expect((actions.result as any[]).map(action => [action.title, !!action.edit, !!action.unavailable])).toEqual([
        ['Concrete fix', true, false], ['Command', false, true], ['Resource edit', false, true],
      ])
      expect((await p.service.request({ ...input, newName: undefined })).unavailable).toBe('invalid-new-name')
      expect(await readFile(path.join(p.root, 'a.ts'), 'utf8')).toBe('saved a.ts')
      expect(await readFile(path.join(p.root, 'b.ts'), 'utf8')).toBe('saved b.ts')
    } finally { await p.close() }
  })

  test('multi-file rename refuses any target changed while the response is in flight', async () => {
    const p = await peer()
    try {
      await p.service.request({ ...p.input, path: 'b.ts', version: 3 })
      const old = p.service.request({ ...p.input, text: '😀name hold', action: 'rename', line: 0, character: 2, newName: 'renamed' })
      await p.waitFor('held')
      const fresh = p.service.request({ ...p.input, path: 'b.ts', version: 4, text: '😀name newer' })
      expect((await old).unavailable).toBe('stale-version')
      expect((await fresh).unavailable).toBeUndefined()
    } finally { await p.close() }
  })

  test('normalizes snippet defaults and mirrors without variables, transforms, or interpolation', () => {
    expect(editorSnippetText('${1:name}($1, ${2|first,second|})$0')).toBe('name(name, first)')
    expect(editorSnippetText('${1:outer ${2:inner}} $2')).toBe('outer inner inner')
    expect(editorSnippetText('\\$literal \\} \\\\')).toBe('$literal } \\')
    for (const source of ['$TM_FILEPATH', '${1/x/y/}', '${1:missing', '${1|missing}', '${1:${2:${3:${4:${5:${6:${7:${8:${9:x}}}}}}}}}'])
      expect(() => editorSnippetText(source)).toThrow()
  })
})
