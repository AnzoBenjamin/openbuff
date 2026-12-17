/**
 * External LSP Stdio Worker Runner (`R1`):
 * - Executes language servers behind `ProducerRegistry` over standard LSP
 *   JSON-RPC 2.0 `Content-Length` stdio framing.
 * - Enforces argv-only spawn (no shell), host-approval gating for project-local
 *   binaries, project-root URI containment, hard timeouts, frame size caps, and
 *   `AbortSignal` cancellation when a newer source generation supersedes work.
 * - Fails open with structured status values so structural tree-sitter coverage
 *   always remains intact when an external LSP server is absent or times out.
 */

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { statProjectFiles } from './file-walker'
import {
  DEFAULT_PRODUCER_DESCRIPTORS,
  type SupportedCodeMapLanguage,
} from './producer-registry'
import type { IndexEdge } from './types'

const MAX_LSP_FRAME_BYTES = 8 * 1024 * 1024
const DEFAULT_LSP_TIMEOUT_MS = 15_000
const MAX_PROBES_PER_FILE = 24

export const DEFAULT_LSP_SERVER_ARGS: Readonly<
  Partial<Record<SupportedCodeMapLanguage, readonly string[]>>
> = {
  typescript: ['--stdio'],
  javascript: ['--stdio'],
  rust: [],
  go: ['serve'],
  python: ['--stdio'],
  java: [],
  c: [],
  cpp: [],
  csharp: [],
  ruby: [],
  php: ['--stdio'],
  swift: [],
  kotlin: [],
}

export interface LspWorkerRequest {
  projectRoot: string
  language: SupportedCodeMapLanguage
  /** Repo-relative file paths to analyze with the LSP worker. */
  relativePaths: readonly string[]
  /** Deleted documents to close on a warm host before collecting replacements. */
  closedPaths?: readonly string[]
  /** Override binary path/name (defaults to `DEFAULT_PRODUCER_DESCRIPTORS[language].lspBinary`). */
  binary?: string
  /** Override argv passed to the LSP binary (defaults to `DEFAULT_LSP_SERVER_ARGS[language]`). */
  args?: readonly string[]
  /** Optional explicit symbol positions to query for definitions/references. */
  probes?: ReadonlyArray<{
    relativePath: string
    line: number
    character: number
    symbolName?: string
  }>
  fromProjectConfiguredTool?: boolean
  hostApproved?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
}

export interface LspWorkerResult {
  status: 'ok' | 'unavailable' | 'refused' | 'aborted' | 'timeout' | 'failed'
  language: SupportedCodeMapLanguage
  binary?: string
  edges: IndexEdge[]
  durationMs: number
  reason?: string
}

export interface LspRelationshipPort {
  documentSymbols(relativePath: string, signal?: AbortSignal): Promise<unknown>
  definition(
    relativePath: string,
    position: { line: number; character: number },
    signal?: AbortSignal,
  ): Promise<unknown>
  references(
    relativePath: string,
    position: { line: number; character: number },
    signal?: AbortSignal,
  ): Promise<unknown>
}

/** Collect through a host's already admitted LSP resource, without spawning.
 * All positions are LSP UTF-16 positions; the host handles negotiated encoding.
 */
export async function collectLspRelationships(
  req: LspWorkerRequest,
  port: LspRelationshipPort,
): Promise<LspWorkerResult> {
  const started = performance.now()
  const edges = new Map<string, IndexEdge>()
  const root = path.resolve(req.projectRoot)
  const eligible = await statProjectFiles(root, [...req.relativePaths], [])
  const available = new Set(eligible.map((file) => file.relativePath))
  let successfulProbes = 0
  const add = (from: string, to: string, name?: string) => {
    if (from === to) return
    const key = `${from}\0${to}`
    edges.set(key, {
      from,
      to,
      type: 'references',
      weight: 1,
      confidence: 'precise',
      ...(name ? { label: name } : {}),
    })
  }
  try {
    for (const relativePath of available) {
      if (req.signal?.aborted)
        throw req.signal.reason ?? Error('Producer cancelled')
      const probes: Array<{ line: number; character: number; name?: string }> =
        []
      if (req.probes?.length) {
        probes.push(
          ...req.probes
            .filter((p) => p.relativePath === relativePath)
            .map((p) => ({
              line: p.line,
              character: p.character,
              name: p.symbolName,
            })),
        )
      } else {
        collectSymbolPositions(
          await port.documentSymbols(relativePath, req.signal),
          probes,
        )
      }
      for (const probe of probes.slice(0, MAX_PROBES_PER_FILE)) {
        if (req.signal?.aborted)
          throw req.signal.reason ?? Error('Producer cancelled')
        const position = { line: probe.line, character: probe.character }
        const definitions = await port.definition(
          relativePath,
          position,
          req.signal,
        )
        for (const uri of extractLocationUris(definitions)) {
          const target = toRepoRelativePath(root, uri)
          if (target) add(relativePath, target, probe.name)
        }
        const references = await port.references(
          relativePath,
          position,
          req.signal,
        )
        successfulProbes++
        for (const uri of extractLocationUris(references)) {
          const target = toRepoRelativePath(root, uri)
          if (target) add(target, relativePath, probe.name)
        }
      }
    }
    return {
      status: successfulProbes ? 'ok' : 'unavailable',
      ...(!successfulProbes
        ? { reason: 'no-successful-relationship-probes' }
        : {}),
      language: req.language,
      edges: [...edges.values()],
      durationMs: performance.now() - started,
    }
  } catch (error) {
    return {
      status: req.signal?.aborted ? 'aborted' : 'failed',
      language: req.language,
      edges: [],
      durationMs: performance.now() - started,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

interface LspPosition {
  line: number
  character: number
}

interface LspRange {
  start: LspPosition
  end: LspPosition
}

interface LspLocation {
  uri: string
  range?: LspRange
}

interface LspLocationLink {
  targetUri: string
  targetRange?: LspRange
  targetSelectionRange?: LspRange
}

interface LspDocumentSymbol {
  name?: string
  range?: LspRange
  selectionRange?: LspRange
  children?: LspDocumentSymbol[]
}

function lspLanguageId(language: SupportedCodeMapLanguage): string {
  switch (language) {
    case 'typescript':
      return 'typescript'
    case 'javascript':
      return 'javascript'
    case 'rust':
      return 'rust'
    case 'go':
      return 'go'
    case 'python':
      return 'python'
    case 'java':
      return 'java'
    case 'c':
      return 'c'
    case 'cpp':
      return 'cpp'
    case 'csharp':
      return 'csharp'
    case 'ruby':
      return 'ruby'
    case 'php':
      return 'php'
    case 'swift':
      return 'swift'
    case 'kotlin':
      return 'kotlin'
    case 'gdscript':
      return 'gdscript'
  }
}

function toRepoRelativePath(
  resolvedRoot: string,
  uri: string,
): string | undefined {
  if (!uri.startsWith('file://')) return undefined
  let fsPath: string
  try {
    fsPath = path.resolve(fileURLToPath(uri))
  } catch {
    return undefined
  }
  const rel = path.relative(resolvedRoot, fsPath)
  if (
    !rel ||
    rel.startsWith('..') ||
    path.isAbsolute(rel)
  ) {
    return undefined
  }
  return rel.replace(/\\/g, '/')
}

function extractLocationUris(raw: unknown): string[] {
  if (!raw) return []
  const items = Array.isArray(raw) ? raw : [raw]
  const uris: string[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const loc = item as Partial<LspLocation & LspLocationLink>
    if (typeof loc.uri === 'string') uris.push(loc.uri)
    else if (typeof loc.targetUri === 'string') uris.push(loc.targetUri)
  }
  return uris
}

function collectSymbolPositions(
  symbols: unknown,
  out: Array<{ line: number; character: number; name?: string }>,
): void {
  if (!Array.isArray(symbols)) return
  for (const item of symbols) {
    if (out.length >= MAX_PROBES_PER_FILE) return
    if (!item || typeof item !== 'object') continue
    const sym = item as LspDocumentSymbol & { location?: LspLocation }
    const pos =
      sym.selectionRange?.start ??
      sym.range?.start ??
      sym.location?.range?.start
    if (
      pos &&
      typeof pos.line === 'number' &&
      typeof pos.character === 'number'
    ) {
      out.push({
        line: pos.line,
        character: pos.character,
        name: typeof sym.name === 'string' ? sym.name : undefined,
      })
    }
    if (Array.isArray(sym.children)) {
      collectSymbolPositions(sym.children, out)
    }
  }
}

class StdioLspSession {
  private nextId = 1
  private buffer: Buffer = Buffer.alloc(0)
  private closed = false
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
    }
  >()

  constructor(
    private readonly child: ReturnType<typeof spawn>,
    private readonly root: string,
  ) {
    child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk))
    child.on('error', (err) => this.failAll(err))
    child.on('close', () => {
      this.closed = true
      this.failAll(new Error('LSP worker exited'))
    })
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(error)
    }
    this.pending.clear()
  }

  private onData(chunk: Buffer): void {
    this.buffer =
      this.buffer.length === 0
        ? chunk
        : Buffer.concat([this.buffer, chunk])
    if (this.buffer.length > MAX_LSP_FRAME_BYTES * 2) {
      this.child.kill('SIGKILL')
      this.failAll(new Error('LSP response exceeded maximum frame size'))
      return
    }
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const headerText = this.buffer.subarray(0, headerEnd).toString('ascii')
      const match = /content-length:\s*(\d+)/i.exec(headerText)
      if (!match) {
        this.child.kill('SIGKILL')
        this.failAll(new Error('Malformed LSP Content-Length header'))
        return
      }
      const length = Number.parseInt(match[1]!, 10)
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_LSP_FRAME_BYTES) {
        this.child.kill('SIGKILL')
        this.failAll(new Error('Invalid LSP Content-Length value'))
        return
      }
      const bodyStart = headerEnd + 4
      if (this.buffer.length < bodyStart + length) return
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
      this.buffer = this.buffer.subarray(bodyStart + length)
      let msg: {
        id?: number | string
        method?: string
        params?: { items?: unknown[] }
        result?: unknown
        error?: { message?: string }
      }
      try {
        msg = JSON.parse(body)
      } catch {
        continue
      }
      if (msg.method && msg.id !== undefined) {
        const result =
          msg.method === 'workspace/configuration'
            ? (msg.params?.items ?? []).map(() => ({}))
            : msg.method === 'workspace/workspaceFolders'
              ? [
                  {
                    uri: pathToFileURL(this.root).href,
                    name: path.basename(this.root),
                  },
                ]
              : msg.method === 'workspace/applyEdit'
                ? {
                    applied: false,
                    failureReason: 'Indexing cannot apply workspace edits',
                  }
                : null
        const supported = [
          'workspace/configuration',
          'workspace/workspaceFolders',
          'client/registerCapability',
          'client/unregisterCapability',
          'window/workDoneProgress/create',
          'workspace/applyEdit',
        ].includes(msg.method)
        this.writeMessage({
          jsonrpc: '2.0',
          id: msg.id,
          ...(supported
            ? { result }
            : {
                error: {
                  code: -32601,
                  message: 'Unsupported indexing client request',
                },
              }),
        })
        continue
      }
      if (typeof msg.id === 'number') {
        const waiter = this.pending.get(msg.id)
        if (waiter) {
          this.pending.delete(msg.id)
          if (msg.error) {
            waiter.reject(new Error(msg.error.message ?? 'LSP request error'))
          } else {
            waiter.resolve(msg.result)
          }
        }
      }
    }
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('LSP worker stdin closed')
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const header = Buffer.from(
      `Content-Length: ${body.length}\r\n\r\n`,
      'ascii',
    )
    this.child.stdin.write(Buffer.concat([header, body]))
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.writeMessage({ jsonrpc: '2.0', method, params })
  }

  request(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.writeMessage({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }
}

/**
 * Runs one bounded LSP stdio worker session to extract precise cross-file
 * `IndexEdge` relationships (`references` / `imports`) for `relativePaths`.
 */
export async function runLspWorker(
  req: LspWorkerRequest,
): Promise<LspWorkerResult> {
  const started = performance.now()
  const desc = DEFAULT_PRODUCER_DESCRIPTORS[req.language]
  const binary = req.binary ?? desc?.lspBinary
  if (req.fromProjectConfiguredTool && req.hostApproved !== true) {
    return {
      status: 'refused',
      language: req.language,
      binary,
      edges: [],
      durationMs: performance.now() - started,
      reason: 'project-configured-tool-requires-host-approval',
    }
  }
  if (!binary) {
    return {
      status: 'unavailable',
      language: req.language,
      edges: [],
      durationMs: performance.now() - started,
      reason: 'no-lsp-binary-configured-for-language',
    }
  }
  if (req.signal?.aborted) {
    return {
      status: 'aborted',
      language: req.language,
      binary,
      edges: [],
      durationMs: performance.now() - started,
      reason: 'aborted-before-spawn',
    }
  }

  const resolvedRoot = path.resolve(req.projectRoot)
  const args = [...(req.args ?? DEFAULT_LSP_SERVER_ARGS[req.language] ?? [])]
  const timeoutMs = Math.max(500, req.timeoutMs ?? DEFAULT_LSP_TIMEOUT_MS)

  let child: ReturnType<typeof spawn>
  try {
    child = spawn(binary, args, {
      cwd: resolvedRoot,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: req.env ?? process.env,
    })
  } catch (err) {
    return {
      status: 'unavailable',
      language: req.language,
      binary,
      edges: [],
      durationMs: performance.now() - started,
      reason: err instanceof Error ? err.message : String(err),
    }
  }

  let timedOut = false
  let aborted = false
  const killChild = () => {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
  const timer = setTimeout(() => {
    timedOut = true
    killChild()
  }, timeoutMs)
  const onAbort = () => {
    aborted = true
    killChild()
  }
  req.signal?.addEventListener('abort', onAbort, { once: true })

  let spawnErrorCode: string | undefined
  child.once('error', (err: NodeJS.ErrnoException) => {
    spawnErrorCode = err.code
  })

  const session = new StdioLspSession(child, resolvedRoot)
  const edgeMap = new Map<string, IndexEdge>()
  const addEdge = (from: string, to: string, symbol?: string) => {
    if (from === to) return
    const key = `${from}\0${to}\0${symbol ?? ''}`
    if (!edgeMap.has(key)) {
      edgeMap.set(key, {
        from,
        to,
        type: 'references',
        weight: 1,
        confidence: 'precise',
        ...(symbol ? { label: symbol } : {}),
      })
    }
  }

  try {
    const initialized = await session.request('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(resolvedRoot).href,
      capabilities: {
        textDocument: {
          definition: { linkSupport: true },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        },
      },
    })
    session.notify('initialized', {})
    const advertised = (
      initialized as {
        capabilities?: {
          definitionProvider?: unknown
          referencesProvider?: unknown
          documentSymbolProvider?: unknown
        }
      } | null
    )?.capabilities
    if (
      (!advertised?.definitionProvider && !advertised?.referencesProvider) ||
      (!req.probes?.length && !advertised?.documentSymbolProvider)
    ) {
      return {
        status: 'unavailable',
        language: req.language,
        binary,
        edges: [],
        durationMs: performance.now() - started,
        reason: 'language-server-missing-relationship-capabilities',
      }
    }
    let successfulRelationshipRequests = 0

    const openedUris = new Map<string, string>()
    const eligibleFiles = await statProjectFiles(
      resolvedRoot,
      [...req.relativePaths],
      [],
    )
    for (const { relativePath: rel } of eligibleFiles) {
      if (req.signal?.aborted || timedOut) break
      const abs = path.resolve(resolvedRoot, rel)
      const safeRel = path.relative(resolvedRoot, abs).replace(/\\/g, '/')
      if (!safeRel || safeRel.startsWith('..') || path.isAbsolute(safeRel)) {
        continue
      }
      let text: string
      try {
        text = await readFile(abs, 'utf8')
      } catch {
        continue
      }
      const uri = pathToFileURL(abs).href
      openedUris.set(safeRel, uri)
      session.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: lspLanguageId(req.language),
          version: 1,
          text,
        },
      })
    }

    const probesByFile = new Map<
      string,
      Array<{ line: number; character: number; name?: string }>
    >()
    if (req.probes?.length) {
      for (const p of req.probes) {
        const norm = p.relativePath.replace(/\\/g, '/')
        const list = probesByFile.get(norm) ?? []
        list.push({
          line: p.line,
          character: p.character,
          name: p.symbolName,
        })
        probesByFile.set(norm, list)
      }
    } else {
      for (const [rel, uri] of openedUris.entries()) {
        if (req.signal?.aborted || timedOut) break
        try {
          const symbols = await session.request('textDocument/documentSymbol', {
            textDocument: { uri },
          })
          const found: Array<{
            line: number
            character: number
            name?: string
          }> = []
          collectSymbolPositions(symbols, found)
          if (found.length) probesByFile.set(rel, found)
        } catch {
          // Optional capability on some LSP servers.
        }
      }
    }

    for (const [rel, probes] of probesByFile.entries()) {
      const uri = openedUris.get(rel)
      if (!uri) continue
      for (const probe of probes.slice(0, MAX_PROBES_PER_FILE)) {
        if (req.signal?.aborted || timedOut) break
        const position = { line: probe.line, character: probe.character }
        try {
          const defs = advertised.definitionProvider
            ? await session.request('textDocument/definition', {
                textDocument: { uri },
                position,
              })
            : []
          if (advertised.definitionProvider) successfulRelationshipRequests++
          for (const targetUri of extractLocationUris(defs)) {
            const targetRel = toRepoRelativePath(resolvedRoot, targetUri)
            if (targetRel) addEdge(rel, targetRel, probe.name)
          }
        } catch {
          // Best-effort per probe.
        }
        try {
          const refs = advertised.referencesProvider
            ? await session.request('textDocument/references', {
                textDocument: { uri },
                position,
                context: { includeDeclaration: false },
              })
            : []
          if (advertised.referencesProvider) successfulRelationshipRequests++
          for (const refUri of extractLocationUris(refs)) {
            const refRel = toRepoRelativePath(resolvedRoot, refUri)
            if (refRel) addEdge(refRel, rel, probe.name)
          }
        } catch {
          // Best-effort per probe.
        }
      }
    }

    try {
      await session.request('shutdown', {})
      session.notify('exit', {})
    } catch {
      // ignore clean-exit race
    }

    return {
      status: aborted
        ? 'aborted'
        : timedOut
          ? 'timeout'
          : successfulRelationshipRequests
            ? 'ok'
            : 'unavailable',
      ...(!aborted && !timedOut && !successfulRelationshipRequests
        ? { reason: 'no-successful-relationship-probes' }
        : {}),
      language: req.language,
      binary,
      edges: [...edgeMap.values()],
      durationMs: performance.now() - started,
    }
  } catch (err) {
    if (aborted) {
      return {
        status: 'aborted',
        language: req.language,
        binary,
        edges: [],
        durationMs: performance.now() - started,
        reason: 'aborted-during-lsp-session',
      }
    }
    if (timedOut) {
      return {
        status: 'timeout',
        language: req.language,
        binary,
        edges: [],
        durationMs: performance.now() - started,
        reason: `lsp-worker-timeout-${timeoutMs}ms`,
      }
    }
    if (spawnErrorCode === 'ENOENT') {
      return {
        status: 'unavailable',
        language: req.language,
        binary,
        edges: [],
        durationMs: performance.now() - started,
        reason: `lsp-binary-not-found:${binary}`,
      }
    }
    return {
      status: 'failed',
      language: req.language,
      binary,
      edges: [],
      durationMs: performance.now() - started,
      reason: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', onAbort)
    killChild()
  }
}
