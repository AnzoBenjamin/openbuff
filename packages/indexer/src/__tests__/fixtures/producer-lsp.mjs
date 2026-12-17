import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.cwd()
let buffer = Buffer.alloc(0)
const write = message => {
  const body = Buffer.from(JSON.stringify(message))
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
}
const reply = (id, result) => write({ jsonrpc: '2.0', id, result })
let initializeId
function handle(message) {
  // A real bidirectional request deliberately reuses a pending client ID.
  if (message.method === 'initialize') {
    initializeId = message.id
    write({ jsonrpc: '2.0', id: message.id, method: 'workspace/configuration', params: { items: [{ section: 'fixture' }] } })
  } else if (!message.method && message.id === initializeId) {
    if (!Array.isArray(message.result)) process.exit(10)
    reply(initializeId, { capabilities: { documentSymbolProvider: true, definitionProvider: true, referencesProvider: true } })
  } else if (message.method === 'textDocument/documentSymbol') {
    reply(message.id, [{ name: 'invoice', selectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 11 } } }])
  } else if (message.method === 'textDocument/definition') {
    reply(message.id, [{ uri: pathToFileURL(path.join(root, 'src/helper.ts')).href }])
  } else if (message.method === 'textDocument/references') {
    reply(message.id, [])
  } else if (message.method === 'shutdown') reply(message.id, null)
  else if (message.method === 'exit') process.exit(0)
}
process.stdin.on('data', data => {
  buffer = Buffer.concat([buffer, data])
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n')
    if (end < 0) return
    const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString())[1])
    if (buffer.length < end + 4 + length) return
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString())
    buffer = buffer.subarray(end + 4 + length)
    handle(message)
  }
})
