import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runLspWorker } from '../lsp-worker'
import { ProducerRegistry } from '../producer-registry'
import { computeWindowsIntelligencePipeName } from '../repository-service-client'

/**
 * Writes a real child-process LSP JSON-RPC 2.0 stdio server using standard
 * `Content-Length` framing for end-to-end worker & ProducerRegistry testing.
 */
function writeFakeLspServer(dir: string, options?: { delayMs?: number }): string {
  const scriptPath = path.join(dir, 'fake-lsp.mjs')
  const delayMs = options?.delayMs ?? 0
  fs.writeFileSync(
    scriptPath,
    `
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const delayMs = ${delayMs};
let buf = Buffer.alloc(0);

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii');
  process.stdout.write(Buffer.concat([header, body]));
}

function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { definitionProvider: true, referencesProvider: true, documentSymbolProvider: true } } });
  } else if (msg.method === 'textDocument/documentSymbol') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [{ name: 'computeTotal', range: { start: { line: 0, character: 16 }, end: { line: 0, character: 28 } }, selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 28 } } }],
    });
  } else if (msg.method === 'textDocument/definition') {
    const respond = () => send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        { uri: pathToFileURL(path.join(root, 'src/math.ts')).href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } } },
        // Out-of-root URI must be dropped by containment check!
        { uri: pathToFileURL('/etc/passwd').href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
      ],
    });
    if (delayMs > 0) setTimeout(respond, delayMs);
    else respond();
  } else if (msg.method === 'textDocument/references') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        { uri: pathToFileURL(path.join(root, 'src/caller.ts')).href, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 12 } } },
      ],
    });
  } else if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
  } else if (msg.method === 'exit') {
    process.exit(0);
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) return;
    const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('ascii'));
    if (!m) return;
    const len = Number.parseInt(m[1], 10);
    if (buf.length < idx + 4 + len) return;
    const body = buf.subarray(idx + 4, idx + 4 + len).toString('utf8');
    buf = buf.subarray(idx + 4 + len);
    handle(JSON.parse(body));
  }
});
`,
    'utf8',
  )
  return scriptPath
}

describe('External LSP stdio worker & ProducerRegistry integration', () => {
  test('extracts precise cross-file edges over real LSP stdio JSON-RPC, enforces root containment, and adopts into ProducerRegistry', async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-lsp-')))
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'src/invoice.ts'), 'export function computeTotal() { return 1 }\n')
      fs.writeFileSync(path.join(tmp, 'src/math.ts'), 'export const add = (a: number, b: number) => a + b\n')
      fs.writeFileSync(path.join(tmp, 'src/caller.ts'), 'import { computeTotal } from "./invoice"\ncomputeTotal()\n')
      const serverScript = writeFakeLspServer(tmp)

      const registry = new ProducerRegistry({
        installedBinaries: new Set(['typescript-language-server']),
      })
      registry.advanceProjectBasis({
        projectRoot: tmp,
        generation: 1,
        sourceDigest: 'sha256:gen1',
        invalidatedPaths: [],
      })

      const result = await registry.runLspProducer({
        projectRoot: tmp,
        language: 'typescript',
        relativePaths: ['src/invoice.ts'],
        binary: process.execPath,
        args: [serverScript],
      })

      expect(result.workerStatus).toBe('ok')
      expect(result.accepted).toBe(true)
      expect(result.adoptedCount).toBe(2)

      const invoiceEdges = registry.getPreciseEdgesForFile(tmp, 'src/invoice.ts')
      expect(invoiceEdges).toHaveLength(1)
      expect(invoiceEdges[0]?.to).toBe('src/math.ts')
      expect(invoiceEdges[0]?.confidence).toBe('precise')
      // Out-of-root /etc/passwd URI was dropped
      expect(invoiceEdges.some((e) => e.to.includes('passwd'))).toBe(false)

      const callerEdges = registry.getPreciseEdgesForFile(tmp, 'src/caller.ts')
      expect(callerEdges).toHaveLength(1)
      expect(callerEdges[0]?.to).toBe('src/invoice.ts')
      registry.dispose()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('refuses unapproved project-configured LSP binaries before spawning', async () => {
    const res = await runLspWorker({
      projectRoot: os.tmpdir(),
      language: 'typescript',
      relativePaths: ['src/a.ts'],
      binary: process.execPath,
      fromProjectConfiguredTool: true,
      hostApproved: false,
    })
    expect(res.status).toBe('refused')
    expect(res.reason).toBe('project-configured-tool-requires-host-approval')
  })

  test('fails open cleanly when binary is missing and aborts in-flight worker on generation supersession', async () => {
    const missing = await runLspWorker({
      projectRoot: os.tmpdir(),
      language: 'rust',
      relativePaths: ['src/lib.rs'],
      binary: 'nonexistent-openbuff-lsp-binary-xyz',
    })
    expect(missing.status).toBe('unavailable')

    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-lsp-abort-')))
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'src/invoice.ts'), 'export function computeTotal() { return 1 }\n')
      const slowServer = writeFakeLspServer(tmp, { delayMs: 5000 })

      const registry = new ProducerRegistry()
      registry.advanceProjectBasis({
        projectRoot: tmp,
        generation: 1,
        sourceDigest: 'sha256:g1',
        invalidatedPaths: [],
      })

      const inFlight = registry.runLspProducer({
        projectRoot: tmp,
        language: 'typescript',
        relativePaths: ['src/invoice.ts'],
        binary: process.execPath,
        args: [slowServer],
        timeoutMs: 10_000,
      })
      // Supersede generation immediately while LSP worker is in flight
      setTimeout(() => {
        registry.advanceProjectBasis({
          projectRoot: tmp,
          generation: 2,
          sourceDigest: 'sha256:g2',
          invalidatedPaths: ['src/invoice.ts'],
        })
      }, 60)

      const res = await inFlight
      expect(res.workerStatus).toBe('aborted')
      expect(res.accepted).toBe(false)
      expect(registry.getPreciseEdgesForFile(tmp, 'src/invoice.ts')).toEqual([])
      registry.dispose()
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('computeWindowsIntelligencePipeName normalizes verbatim prefixes and case consistently with Rust', () => {
    const a = computeWindowsIntelligencePipeName('/tmp/openbuff-pipe-test')
    const b = computeWindowsIntelligencePipeName('/tmp/openbuff-pipe-test/')
    expect(a).toBe(b)
    expect(a.startsWith('\\\\.\\pipe\\openbuff-intelligence-')).toBe(true)
    expect(a.length).toBe('\\\\.\\pipe\\openbuff-intelligence-'.length + 32)
  })
})
