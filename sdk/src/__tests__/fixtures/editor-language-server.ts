// A real stdio process fixture. No project code is executed and no files are written.
export {}
let bytes = Buffer.alloc(0)
const documents = new Map<string, { version: number; text: string }>()
const frames: any[] = []
const send = (message: unknown) => {
  const body = JSON.stringify(message)
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}
const range = { start: { line: 0, character: 4 }, end: { line: 0, character: 8 } }
const diagnostics = [{ range, message: 'dirty diagnostic', severity: 1, source: 'fixture' }]
process.stdin.on('data', chunk => {
  bytes = Buffer.concat([bytes, chunk])
  for (;;) {
    const split = bytes.indexOf('\r\n\r\n')
    if (split < 0) return
    const size = Number(/Content-Length: (\d+)/i.exec(bytes.subarray(0, split).toString())?.[1])
    if (bytes.length < split + 4 + size) return
    const frame = JSON.parse(bytes.subarray(split + 4, split + 4 + size).toString())
    bytes = bytes.subarray(split + 4 + size)
    frames.push(frame)
    const { method, params } = frame
    if (method === 'exit') { process.exit(0) }
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id: frame.id, result: { capabilities: { positionEncoding: 'utf-8',
        ...(process.argv.includes('--pull') ? { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } } : {}),
      } } })
      continue
    }
    if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
      const { uri, version } = params.textDocument
      const text = method === 'textDocument/didOpen' ? params.textDocument.text : params.contentChanges[0].text
      documents.set(uri, { version, text })
      // Delivery happens after the sync notification's metadata is registered.
      if (text.includes('push')) setTimeout(() => {
        for (const diagnosticVersion of [version, version - 1, undefined])
          send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, version: diagnosticVersion, diagnostics:
            diagnosticVersion === version ? diagnostics : [{ ...diagnostics[0], message: 'stale diagnostic' }] } })
        send({ jsonrpc: '2.0', method: '$/fixture', params: { event: 'published' } })
      }, 5)
      continue
    }
    if (method === '$/cancelRequest') {
      send({ jsonrpc: '2.0', method: '$/fixture', params: { event: 'cancelled', id: params.id } })
      continue
    }
    if (frame.id === undefined) continue
    const document = documents.get(params?.textDocument?.uri)
    let result: unknown = null
    if (method === 'textDocument/documentSymbol') result = { frames, documents: Object.fromEntries(documents) }
    if (method === 'textDocument/diagnostic') result = { kind: 'full', items: diagnostics }
    if (method === 'textDocument/hover') result = { contents: document?.text }
    if (method === 'textDocument/definition') result = [{ targetUri: params.textDocument.uri, targetRange: range, targetSelectionRange: range }]
    if (method === 'textDocument/references') result = [{ uri: params.textDocument.uri, range }]
    if (method === 'textDocument/formatting') result = [{ range, newText: 'formatted' }]
    if (method === 'textDocument/completion') result = [
      'plain', { label: 'insert', insertText: 'literal' },
      { label: 'snippet', insertTextFormat: 2, textEdit: { range, newText: '${1:call}(${2|arg,other|})$0' } },
      { label: 'replace', textEdit: { insert: { start: range.start, end: range.start }, replace: range, newText: 'replacement' } },
      { label: 'unsafeVariable', insertTextFormat: 2, insertText: '$TM_FILEPATH' },
      { label: 'unsafeTransform', insertTextFormat: 2, insertText: '${1/x/y/}' },
      { label: 'badRanges', textEdit: { insert: range, replace: { start: { line: 0, character: 5 }, end: range.end }, newText: 'bad' } },
      { label: 'overlap', textEdit: { range, newText: 'bad' }, additionalTextEdits: [{ range, newText: 'bad' }] },
    ]
    const workspace = { documentChanges: [...documents].map(([uri, target]) => ({ textDocument: { uri, version: params.newName === 'stale' ? target.version - 1 : target.version }, edits: [{ range, newText: params.newName ?? 'fixed' }] })) }
    if (method === 'textDocument/rename') {
      result = params.newName === 'unknown' ? { changes: { 'file:///outside.ts': [{ range, newText: 'escape' }] } }
        : ['create', 'delete', 'rename'].includes(params.newName) ? { documentChanges: [{ kind: params.newName, uri: params.textDocument.uri }] }
        : workspace
    }
    if (method === 'textDocument/codeAction') result = [
      { title: 'Concrete fix', edit: workspace }, { title: 'Command', command: { command: 'evil' } },
      { title: 'Resource edit', edit: { documentChanges: [{ kind: 'delete', uri: params.textDocument.uri }] } },
    ]
    if (document?.text.includes('hold') && ['textDocument/hover', 'textDocument/diagnostic', 'textDocument/rename'].includes(method)) {
      send({ jsonrpc: '2.0', method: '$/fixture', params: { event: 'held', id: frame.id } })
      setTimeout(() => send({ jsonrpc: '2.0', id: frame.id, result }), 100)
    } else send({ jsonrpc: '2.0', id: frame.id, result })
  }
})
