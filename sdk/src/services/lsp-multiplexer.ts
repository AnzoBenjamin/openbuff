import { createHash } from 'node:crypto'
import { raceAbort, throwIfAborted } from '../tools/concurrency'
import type { ActionExecutionPort, PreparedLaunch, Result, TargetPermit } from '@codebuff/common/types/contracts/execution-context'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { getLanguageToolSpecs } from '@codebuff/common/util/language-capabilities'
import { getSourceLanguageIdentityForPath } from '@codebuff/common/util/language-profiles'

import { lspInstallHint } from './lsp-install-hints'
import { captureTextDocument } from '@codebuff/common/util/byte-text'
import { compileVersionedSemanticEdit, convertSemanticPosition, spliceSemanticText } from './semantic-workspace-text'
import type { SemanticDocumentBasis, VersionedSemanticOperation } from './semantic-workspace-text'

import type { ChildProcess } from 'node:child_process'
import type {
  LanguageToolSpec,
  SupportedLanguageId,
} from '@codebuff/common/util/language-capabilities'

/**
 * P3-T1 (LI-01): LSP multiplexer.
 *
 * One warm language-server process per (languageId, projectRoot), selected from
 * the LanguageToolSpec registry. LSP uses `Content-Length: <n>\r\n\r\n<json>`
 * framing over stdio (NOT line-delimited JSON like the sidecar supervisor), so
 * this module owns its own framed transport. Every external effect — process
 * spawn, root discovery — sits behind an injected seam so unit tests are
 * hermetic and never spawn a real tsserver/pyright/etc.
 *
 * Design/bounds:
 * - Lazy cold start with a bounded initialize timeout (typed error).
 * - LRU eviction across warm servers (`maxServers`); evicting stops the server.
 * - Per-request timeout and a bounded pending-request map.
 * - Bounded frame-reassembly buffer (fail closed on a runaway peer).
 * - A crashed server is restarted once (with backoff) before failing.
 * - `syncFile` is the seam the mutation broker calls for didOpen/didChange/
 *   didClose; it is intentionally a no-op-safe standalone method.
 */

const DEFAULT_MAX_SERVERS = 4
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000
const DEFAULT_MAX_PENDING_REQUESTS = 256
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024
const RESTART_BACKOFF_MS = 200
/** Poll interval while an evictor waits for reserved-but-starting slots to settle. */
const EVICT_WAIT_POLL_MS = 25
const INITIALIZE_REQUEST_ID = 1
const MAX_SEMANTIC_DOCUMENT_BYTES = 1024 * 1024
const MAX_SEMANTIC_BASIS_BYTES = 8 * MAX_SEMANTIC_DOCUMENT_BYTES
const MAX_SEMANTIC_BASIS_DOCUMENTS = 64

export type LspPositionEncoding = 'utf-16' | 'utf-8'
/** Positions passed into the SDK use UTF-16; returned byte ranges are tagged. */
export type LspPosition = { line: number; character: number }
export type LspRange = { start: LspPosition; end: LspPosition; positionEncoding?: 'utf-8' }
export type LspLocation = { uri: string; range: LspRange }

export type LspHover = {
  contents: unknown
  range?: LspRange
}

export type LspSymbolKind = number
export type LspDocumentSymbol = {
  name: string
  kind: LspSymbolKind
  range: LspRange
  selectionRange: LspRange
  detail?: string
  children?: LspDocumentSymbol[]
}

export type LspWorkspaceSymbol = {
  name: string
  kind: LspSymbolKind
  location: LspLocation
  containerName?: string
}

/**
 * P4-T2 (rename_symbol / code_action v1): a splicable text edit — 0-based LSP
 * range plus its full replacement text. Ranges are consumed verbatim: the
 * service layer owns the 1-based→0-based shift, so this layer never re-bases
 * (shifting twice would corrupt every splice).
 */
export type LspTextEdit = {
  range: LspRange
  newText: string
}

/**
 * A WorkspaceEdit normalized ONCE into per-URI edit lists. Supports both the
 * `changes` and the `documentChanges` ({textDocument:{uri}, edits}) shapes;
 * per-textDocument optional versions are accepted but ignored (on-disk bytes
 * are authoritative), and entries that carry no implementable edit (e.g. a
 * textual-diff document change) are skipped with a recorded reason rather
 * than throwing for the whole workspace edit.
 */
export type LspWorkspaceEditChanges = Record<string, LspTextEdit[]>

/** Prepared replacements from exact documents sent before the rename request. */
export type LspVersionedWorkspaceIntent = {
  encoding: LspPositionEncoding
  operations: VersionedSemanticOperation[]
}

/**
 * P4-T2 (extract_symbol): a fully normalized WorkspaceEdit including what
 * the classic changes-by-uri map cannot express — `kind: 'create'` file
 * creations, surfaced as bare uris. A created uri's CONTENT arrives as
 * ordinary text edits against an empty document (the LSP create-file
 * contract), so it also appears in changesByUri; the createdUris list is the
 * only thing distinguishing a creation from an in-place edit.
 */
export type LspNormalizedEdit = {
  changesByUri: LspWorkspaceEditChanges
  createdUris: string[]
}

export type LspServerUnavailableReason =
  | 'unsupported-language'
  | 'no-server-spec'
  | 'tcp-transport'
  // P4-T2 (rename_symbol/code_action v1): the semantic gate phrases below
  // surface verbatim in `unavailable.reason` so the model can see WHY without
  // parsing the message.
  | 'position is not renameable'
  | 'unsupported action kind (v1 organizes imports only)'
  | 'no organize-imports action available'
  // P4-T2 (extract_symbol): the same verbatim-reason contract for the
  // extract semantic gates.
  | 'no extract action available'
  | 'no new-file destination in the workspace edit'
  // N04 (language-intel-07): the server binary is not on PATH. Carries the
  // missing command and the spec's install hint.
  | 'not-installed'
  // N04 (language-intel-02): the warm server rejected workspace/symbol.
  | 'workspace-symbol-unsupported'

export type LspServerFailureReason =
  | 'spawn-failed'
  | 'timeout'
  | 'crashed'
  | 'unavailable'
  | 'protocol'
  | 'pending-limit'
  | 'stopped'
  | 'disposed'
  | 'unsupported-resource-operation'
  | 'unsynchronized-document'

export class LspServerUnavailableError extends Error {
  readonly reason: LspServerUnavailableReason
  readonly languageId?: SupportedLanguageId
  /** Missing server command (argv[0]) for `not-installed`. */
  readonly command?: string
  /** Install hint from the language spec for `not-installed`. */
  readonly install?: string

  constructor(
    message: string,
    options: ErrorOptions & {
      reason: LspServerUnavailableReason
      languageId?: SupportedLanguageId
      command?: string
      install?: string
    },
  ) {
    super(message, options)
    this.name = 'LspServerUnavailableError'
    this.reason = options.reason
    this.languageId = options.languageId
    this.command = options.command
    this.install = options.install
  }
}

/** A spawn failure that means "the executable is not on PATH". */
export function isMissingExecutableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === 'ENOENT') return true
  const message = (error as { message?: unknown }).message
  return (
    typeof message === 'string' &&
    /\bENOENT\b|executable not found/i.test(message)
  )
}

function notInstalledError(
  command: string,
  languageId: SupportedLanguageId | undefined,
  install: string | undefined,
  cause?: unknown,
): LspServerUnavailableError {
  return new LspServerUnavailableError(
    `Language server '${command}' is not installed (not found on PATH).`,
    { reason: 'not-installed', languageId, command, install, cause },
  )
}

export class LspServerError extends Error {
  readonly reason: LspServerFailureReason

  constructor(
    message: string,
    options: ErrorOptions & { reason: LspServerFailureReason },
  ) {
    super(message, options)
    this.name = 'LspServerError'
    this.reason = options.reason
  }
}

export type LspSpawnSpec = {
  argv: readonly string[]
  cwd: string
}

/**
 * The only external effect: spawn a language-server process. Injected so tests
 * supply a fake Duplex-backed child. The returned object only needs the
 * stdin/stdout/kill surface the multiplexer drives.
 */
export type AdmittedLspLaunch = { launch: PreparedLaunch; permit: TargetPermit }
export type AdmitLspSpawn = (spec: LspSpawnSpec) => Promise<Result<AdmittedLspLaunch>>
export type LspRequestContext = { execution: ActionExecutionPort; signal?: AbortSignal }
export type LspResourceFacade = {
  admitSpawn: AdmitLspSpawn
  nextGeneration(reason: 'observed-adapter-failure' | 'dead-entry-reacquire'): Result<LspResourceFacade>
  request(execution: ActionExecutionPort): ReturnType<ActionExecutionPort['requestResource']>
}
export type LspResourceFactory = (spec: LspSpawnSpec, request: LspRequestContext) => Result<LspResourceFacade>
export type LspSpawner = (spec: LspSpawnSpec, admitted: AdmittedLspLaunch) => LspChildHandle

export class LspExecutionError extends LspServerError {
  constructor(readonly refusal: { ok: false; reason: string; cause: string }) {
    super(`execution-${refusal.reason}: ${refusal.cause}`, { reason: 'unavailable' })
    this.name = 'LspExecutionError'
  }
}

export type LspChildHandle = {
  pid?: number
  stdin: { write(chunk: string): void; end(): void }
  stdout: {
    on(event: 'data', listener: (chunk: Buffer) => void): void
  }
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): void
  on(event: 'error', listener: (error: unknown) => void): void
  kill(signal?: string): void
}

/** Discovers the project root for a file (drives per-root server keying). */
export type LspRootResolver = (params: {
  filePath: string
  rootMarkers: readonly string[]
}) => string

export type LspMultiplexerOptions = {
  resourceFactory?: LspResourceFactory
  spawner: LspSpawner
  rootResolver?: LspRootResolver
  maxServers?: number
  requestTimeoutMs?: number
  startupTimeoutMs?: number
  maxPendingRequests?: number
  maxFrameBytes?: number
  onEvent?: (event: LspMultiplexerEvent) => void
  /**
   * P4-T2 (real-server fixtures): strict servers (observed clangd 23.1.4)
   * refuse document-scoped requests with -32602 'trying to get AST for
   * non-added document' until the document arrives via didOpen. The
   * post-mutation sync path opens documents, but a QUERY against a file the
   * server never received must open it on demand. When this hook is set,
   * before any document-scoped request on a connection where the uri is not
   * yet open, the multiplexer calls it once and issues didOpen with the
   * returned bytes. The CALLER owns content authority (the service wires
   * the containment-checked filesystem); without the hook the request is
   * issued as before and a strict server's protocol error surfaces honestly.
   */
  openFile?: (params: { filePath: string }) => Promise<string>
}

export type LspMultiplexerEvent =
  | { kind: 'started'; key: string; languageId: SupportedLanguageId; rootUri: string }
  | { kind: 'evicted'; key: string }
  | { kind: 'restart'; key: string; reason: string }
  | { kind: 'gave-up'; key: string; reason: string }
  | { kind: 'disposed' }

type PendingEntry = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  method: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function describeValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    ;(timer as { unref: () => void }).unref()
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise<void>((resolve) => {
    unrefTimer(setTimeout(resolve, milliseconds))
  })
}

function filePathToUri(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const withSlash = normalized.startsWith('/') ? normalized : `/${normalized}`
  return `file://${withSlash
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/%3A/g, ':'))
    .join('/')}`
}

type SemanticCodeActionPurpose = 'organize-imports' | 'extract'
const ORGANIZE_IMPORTS = 'source.organizeImports'

/** Choose an alternative, never execute a command or project a partial action. */
function selectConcreteCodeAction(raw: unknown, purpose: SemanticCodeActionPurpose): unknown {
  if (raw !== null && !Array.isArray(raw)) {
    throw new LspServerError('Malformed code action response.', { reason: 'protocol' })
  }
  let commandOffered = false
  for (const action of raw ?? []) {
    if (!isRecord(action) || Array.isArray(action) || 'disabled' in action) continue
    const kind = action.kind
    const matches = purpose === 'organize-imports'
      ? typeof kind === 'string' && (kind === ORGANIZE_IMPORTS || kind.startsWith(`${ORGANIZE_IMPORTS}.`))
      : typeof kind === 'string'
        ? kind === 'refactor.extract' || kind.startsWith('refactor.extract.')
        : kind === undefined && typeof action.title === 'string' && /\bextract\b/i.test(action.title)
    if (!matches) continue
    if ('command' in action) {
      commandOffered = true
      continue
    }
    if ('edit' in action) {
      if (!isRecord(action.edit) || Array.isArray(action.edit)) {
        throw new LspServerError('Malformed concrete code action edit.', { reason: 'protocol' })
      }
      return action.edit
    }
  }
  if (commandOffered) {
    throw new LspServerError('A command-bearing code action cannot be verified as an edit-only operation; no command was sent.', { reason: 'protocol' })
  }
  if (purpose === 'organize-imports') {
    throw new LspServerUnavailableError('The language server offered no concrete organize-imports edit.', { reason: 'no organize-imports action available' })
  }
  throw new LspServerUnavailableError('The language server offered no concrete extract edit.', { reason: 'no extract action available' })
}

function annotateReadOnlyRanges(method: string, raw: unknown, encoding: LspPositionEncoding | null) {
  if (encoding === null || ![
    'textDocument/definition', 'textDocument/references', 'textDocument/hover',
    'textDocument/prepareRename', 'textDocument/documentSymbol', 'workspace/symbol',
  ].includes(method)) return
  const annotate = (range: unknown) => {
    if (!isRecord(range) || !isRecord(range.start) || !isRecord(range.end)) return
    if (encoding === 'utf-8') range.positionEncoding = 'utf-8'
    else delete range.positionEncoding // Never trust an encoding tag supplied in JSON.
  }
  const stack: unknown[] = Array.isArray(raw) ? [...raw] : [raw]
  while (stack.length) {
    const value = stack.pop()
    if (!isRecord(value)) continue
    annotate(value.range)
    if (method === 'textDocument/prepareRename') annotate(value)
    if (method === 'textDocument/definition') {
      annotate(value.targetRange)
      annotate(value.targetSelectionRange)
    }
    if (isRecord(value.location)) annotate(value.location.range)
    if (method === 'textDocument/documentSymbol') {
      annotate(value.selectionRange)
      if (Array.isArray(value.children)) for (const child of value.children) stack.push(child)
    }
  }
}

function editorTextEdits(raw: unknown, text: string, encoding: LspPositionEncoding | null): LspTextEdit[] {
  if (!encoding || !Array.isArray(raw) || raw.length > MAX_EDITOR_EDITS) throw new Error('Invalid editor text edits')
  let bytes = 0
  const edits = raw.map(edit => {
    if (!isRecord(edit) || !isRecord(edit.range) || typeof edit.newText !== 'string' || 'annotationId' in edit)
      throw new Error('Unsupported editor text edit')
    bytes += 16 + Buffer.byteLength(edit.newText)
    if (bytes > MAX_EDITOR_PROPOSAL_BYTES) throw new Error('Editor edit byte limit')
    captureTextDocument(edit.newText) // Refuse malformed Unicode before it becomes replacement text.
    return { newText: edit.newText, range: {
      start: convertSemanticPosition(text, edit.range.start, encoding, 'utf-16'),
      end: convertSemanticPosition(text, edit.range.end, encoding, 'utf-16'),
    } }
  })
  const starts = new Set<string>()
  for (const edit of edits) {
    const key = `${edit.range.start.line}:${edit.range.start.character}`
    if (starts.has(key)) throw new Error('Ambiguous co-located editor edits')
    starts.add(key)
  }
  const after = spliceSemanticText(text, edits, 'utf-16')
  if (Buffer.byteLength(after) > MAX_SEMANTIC_DOCUMENT_BYTES) throw new Error('Editor result exceeds 1 MiB')
  return edits
}

function editorDiagnosticItems(raw: unknown, text: string, encoding: LspPositionEncoding): LspEditorDiagnostic[] {
  if (!Array.isArray(raw)) throw new Error('Invalid diagnostics')
  let bytes = 0
  return raw.slice(0, MAX_EDITOR_ITEMS).map(item => {
    if (!isRecord(item) || typeof item.message !== 'string' || !isRecord(item.range)) throw new Error('Malformed diagnostic')
    bytes += Buffer.byteLength(item.message.slice(0, 8192)) + 128
    if (bytes > 64 * 1024) throw new Error('Diagnostic byte limit')
    const [edit] = editorTextEdits([{ range: item.range, newText: '' }], text, encoding)
    return { range: edit!.range, message: item.message.slice(0, 8192),
      ...(Number.isInteger(item.severity) && Number(item.severity) >= 1 && Number(item.severity) <= 4 ? { severity: Number(item.severity) } : {}),
      ...(typeof item.code === 'string' || typeof item.code === 'number' ? { code: typeof item.code === 'string' ? item.code.slice(0, 256) : item.code } : {}),
      ...(typeof item.source === 'string' ? { source: item.source.slice(0, 256) } : {}),
    }
  })
}

/**
 * One warm language-server connection: owns the framed transport, the
 * initialize handshake, per-request correlation/timeouts, and the document
 * sync notifications for a single (languageId, rootUri).
 */
class LspServerConnection {
  private child: LspChildHandle | null = null
  private readonly pending = new Map<number, PendingEntry>()
  private nextRequestId = INITIALIZE_REQUEST_ID + 1
  private frameBuffer: Buffer = Buffer.alloc(0)
  private running = false
  private readonly opened = new Map<string, { version: number; lease?: symbol }>()
  private readonly semanticBasis = new Map<string, SemanticDocumentBasis>()
  private readonly editorDocuments = new Map<string, EditorDocument>()
  private readonly editorDiagnostics = new Map<string, { wireVersion: number; items: LspEditorDiagnostic[] }>()
  private pullDiagnostics = false
  private semanticBasisBytes = 0
  private semanticEditPending = false
  private encoding: LspPositionEncoding | null = 'utf-16'
  private readonly admitSpawn: AdmitLspSpawn
  private readonly spawner: LspSpawner
  private readonly spawnSpec: LspSpawnSpec
  private readonly requestTimeoutMs: number
  private readonly startupTimeoutMs: number
  private readonly maxPendingRequests: number
  private readonly maxFrameBytes: number
  private readonly onCrash: (reason: string) => void
  private readonly languageId?: SupportedLanguageId
  private readonly install?: string
  private stopRequested = false

  constructor(params: {
    admitSpawn: AdmitLspSpawn
    spawner: LspSpawner
    spawnSpec: LspSpawnSpec
    requestTimeoutMs: number
    startupTimeoutMs: number
    maxPendingRequests: number
    maxFrameBytes: number
    onCrash: (reason: string) => void
    languageId?: SupportedLanguageId
    install?: string
  }) {
    this.admitSpawn = params.admitSpawn
    this.spawner = params.spawner
    this.spawnSpec = params.spawnSpec
    this.requestTimeoutMs = params.requestTimeoutMs
    this.startupTimeoutMs = params.startupTimeoutMs
    this.maxPendingRequests = params.maxPendingRequests
    this.maxFrameBytes = params.maxFrameBytes
    this.onCrash = params.onCrash
    this.languageId = params.languageId
    this.install = params.install
  }

  get isRunning(): boolean {
    return this.running
  }

  async start(rootUri: string): Promise<void> {
    if (this.stopRequested)
      throw new LspServerError('LSP start was stopped.', { reason: 'stopped' })
    const admitted = await this.admitSpawn(this.spawnSpec)
    if (this.stopRequested)
      throw new LspServerError('LSP start was stopped during admission.', {
        reason: 'stopped',
      })
    if (!admitted.ok) throw new LspExecutionError(admitted)
    let child: LspChildHandle
    try {
      child = this.spawner(this.spawnSpec, admitted.value)
    } catch (error) {
      if (isMissingExecutableError(error)) {
        throw notInstalledError(
          this.spawnSpec.argv[0] ?? '',
          this.languageId,
          this.install,
          error,
        )
      }
      throw error
    }
    this.child = child
    this.frameBuffer = Buffer.alloc(0)
    child.stdout.on('data', (chunk) => this.consume(chunk))
    child.on('exit', (code, signal) => {
      this.handleGone(
        `exit code ${code ?? 'null'}${signal ? ` signal ${signal}` : ''}`,
      )
    })
    child.on('error', (error) => {
      // A missing binary is not a crash: reject with a typed not-installed
      // result carrying the install hint (language-intel-07).
      this.handleGone(
        `spawn error: ${error instanceof Error ? error.message : describeValue(error)}`,
        isMissingExecutableError(error)
          ? notInstalledError(
              this.spawnSpec.argv[0] ?? '',
              this.languageId,
              this.install,
              error,
            )
          : undefined,
      )
    })
    const initialization = await this.send(
      INITIALIZE_REQUEST_ID,
      {
        jsonrpc: '2.0',
        id: INITIALIZE_REQUEST_ID,
        method: 'initialize',
        params: {
          processId: null,
          rootUri,
          capabilities: {
            general: { positionEncodings: ['utf-16', 'utf-8'] },
            workspace: { workspaceEdit: {
              documentChanges: true,
              resourceOperations: ['create', 'rename', 'delete'],
              changeAnnotationSupport: { groupsOnLabel: false },
              failureHandling: 'abort', // Sequential edits are not filesystem-wide atomic.
            } },
            textDocument: {
              synchronization: { didSave: false, dynamicRegistration: false },
              publishDiagnostics: { versionSupport: true },
              diagnostic: { dynamicRegistration: false },
              completion: { completionItem: { snippetSupport: true, insertReplaceSupport: true } },
              definition: { dynamicRegistration: false },
              references: { dynamicRegistration: false },
              hover: { dynamicRegistration: false },
              documentSymbol: {
                dynamicRegistration: false,
                hierarchicalDocumentSymbolSupport: true,
              },
            },
          },
        },
      },
      'initialize',
      this.startupTimeoutMs,
    ).catch(async (error) => {
      await this.killChild()
      throw error instanceof LspServerError ||
        error instanceof LspServerUnavailableError
        ? error
        : new LspServerError('LSP initialize handshake failed.', {
            reason: 'protocol',
            cause: error,
          })
    })
    this.pullDiagnostics = isRecord(initialization) && isRecord(initialization.capabilities) && !!initialization.capabilities.diagnosticProvider
    const encoding =
      isRecord(initialization) && isRecord(initialization.capabilities)
        ? initialization.capabilities.positionEncoding
        : undefined
    this.encoding = encoding === undefined || encoding === 'utf-16' ? 'utf-16' : encoding === 'utf-8' ? 'utf-8' : null
    this.notify('initialized', {})
    this.running = true
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    throwIfAborted(signal)
    if (!this.running || !this.child) {
      throw new LspServerError(
        `LSP server is not running; '${method}' rejected.`,
        {
          reason: 'stopped',
        },
      )
    }
    if (this.pending.size >= this.maxPendingRequests) {
      throw new LspServerError(
        `LSP pending-request limit of ${this.maxPendingRequests} reached.`,
        { reason: 'pending-limit' },
      )
    }
    const id = this.nextRequestId++
    return this.send(
      id,
      { jsonrpc: '2.0', id, method, params },
      method,
      this.requestTimeoutMs,
      signal,
    )
  }

  notify(method: string, params: unknown): boolean {
    const child = this.child
    if (!child) return false
    try {
      this.write(child, { jsonrpc: '2.0', method, params })
      return true
    } catch {
      // A transport failure must not produce a semantic basis.
      return false
    }
  }

  private forgetSemanticBasis(uri: string): void {
    this.semanticBasisBytes -= this.semanticBasis.get(uri)?.byteLength ?? 0
    this.semanticBasis.delete(uri)
  }

  private rememberDocument(
    uri: string,
    version: number,
    text: string,
    sent: boolean,
    lease?: symbol,
  ): void {
    this.forgetSemanticBasis(uri)
    if (!sent) {
      this.opened.delete(uri)
      return
    }
    this.opened.set(uri, { version, lease })
    if (
      !Number.isSafeInteger(version) ||
      version < 0 ||
      Buffer.byteLength(text) > MAX_SEMANTIC_DOCUMENT_BYTES
    )
      return
    try {
      const { rawText, rawHash, byteLength } = captureTextDocument(text)
      this.semanticBasis.set(uri, { version, rawText, rawHash, byteLength })
      this.semanticBasisBytes += byteLength
      while (
        this.semanticBasisBytes > MAX_SEMANTIC_BASIS_BYTES ||
        this.semanticBasis.size > MAX_SEMANTIC_BASIS_DOCUMENTS
      ) {
        this.forgetSemanticBasis(this.semanticBasis.keys().next().value!)
      }
    } catch {
      // Still let read-only requests work; a lossy text view is not edit authority.
    }
  }

  didOpen(
    uri: string,
    languageId: string,
    version: number,
    text: string,
    lease?: symbol,
  ): void {
    this.editorDocuments.delete(uri)
    this.editorDiagnostics.delete(uri)
    const previous = this.versionOf(uri)
    const sent = this.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version, text },
    })
    this.rememberDocument(uri, version, text, sent, lease)
    if (previous !== undefined) this.forgetSemanticBasis(uri)
  }

  didChange(uri: string, version: number, text: string, lease?: symbol): void {
    this.editorDocuments.delete(uri)
    this.editorDiagnostics.delete(uri)
    const previous = this.versionOf(uri)
    const sent = this.notify('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    })
    this.rememberDocument(uri, version, text, sent, lease)
    if (previous !== undefined && version <= previous)
      this.forgetSemanticBasis(uri)
  }

  didClose(uri: string): void {
    this.editorDocuments.delete(uri)
    this.editorDiagnostics.delete(uri)
    this.opened.delete(uri)
    this.forgetSemanticBasis(uri)
    this.notify('textDocument/didClose', { textDocument: { uri } })
  }

  get positionEncoding(): LspPositionEncoding | null {
    return this.encoding
  }

  preparePositionedRequest(params: unknown): { params: unknown; assertBasisCurrent(): void } {
    if (!this.encoding) {
      throw new LspServerError('Unsupported LSP position encoding.', { reason: 'protocol' })
    }
    const unchanged = { params, assertBasisCurrent() {} }
    if (this.encoding === 'utf-16' || !isRecord(params) ||
        (!('position' in params) && !('range' in params))) return unchanged
    const uri = isRecord(params.textDocument) ? params.textDocument.uri : undefined
    const basis = typeof uri === 'string' ? this.semanticBasis.get(uri) : undefined
    if (typeof uri !== 'string' || !basis) {
      throw new LspServerError('UTF-8 positions require the matching document basis.', { reason: 'protocol' })
    }
    const convert = (position: unknown) => convertSemanticPosition(basis.rawText, position, 'utf-16', 'utf-8')
    const wire = { ...params }
    try {
      if ('position' in params) wire.position = convert(params.position)
      if ('range' in params) {
        if (!isRecord(params.range)) throw new Error('malformed LSP range')
        wire.range = { start: convert(params.range.start), end: convert(params.range.end) }
      }
    } catch (error) {
      throw new LspServerError(`Cannot convert LSP position: ${error instanceof Error ? error.message : String(error)}`, { reason: 'protocol' })
    }
    return { params: wire, assertBasisCurrent: () => {
      if (this.semanticBasis.get(uri) !== basis) {
        throw new LspServerError('The document changed before its UTF-8 request was sent.', { reason: 'protocol' })
      }
    } }
  }

  async workspaceEditWithBasis(
    uri: string,
    method: 'textDocument/rename' | 'textDocument/codeAction',
    params: unknown,
    selectEdit: (raw: unknown) => unknown = (raw) => raw,
  ): Promise<LspVersionedWorkspaceIntent> {
    const encoding = this.encoding
    if (!encoding) {
      throw new LspServerError('Unsupported semantic edit position encoding.', { reason: 'protocol' })
    }
    if (this.semanticEditPending) {
      throw new LspServerError(
        'A semantic edit is already awaiting its captured basis.',
        { reason: 'pending-limit' },
      )
    }
    if (!this.semanticBasis.has(uri)) {
      throw new LspServerError(
        'A semantic edit requires a pre-request document basis.',
        { reason: 'protocol' },
      )
    }
    // Retain only one in-flight semantic snapshot per connection. Each entry
    // object identifies the exact notification, even if the version is reused.
    const captured = new Map(this.semanticBasis)
    this.semanticEditPending = true
    try {
      const raw = await this.request(method, params)
      const edit = selectEdit(raw)
      try {
        const operations = compileVersionedSemanticEdit(edit, captured, encoding)
        const touched = [
          uri,
          ...operations.flatMap((operation) =>
            operation.kind === 'move'
              ? [operation.uri, operation.destinationUri]
              : [operation.uri],
          ),
        ]
        if (
          !this.isRunning ||
          touched.some(
            (target) => this.semanticBasis.get(target) !== captured.get(target),
          )
        ) {
          throw new Error(
            'semantic document changed while the edit request was in flight',
          )
        }
        return { encoding, operations }
      } catch (error) {
        throw new LspServerError(
          `WorkspaceEdit refused: ${error instanceof Error ? error.message : String(error)}`,
          { reason: 'protocol' },
        )
      }
    } finally {
      this.semanticEditPending = false
    }
  }

  editorDocument(uri: string): EditorDocument | undefined {
    const document = this.editorDocuments.get(uri)
    return document && this.versionOf(uri) === document.wireVersion && this.hasEditorText(uri, document.text) ? document : undefined
  }

  rememberEditorDocument(uri: string, version: number, text: string, lease?: symbol): void {
    const open = this.opened.get(uri)
    if (!open || open.lease !== lease || !this.hasEditorText(uri, text))
      throw new LspServerError('Editor sync basis unavailable.', { reason: 'stopped' })
    this.editorDocuments.set(uri, { version, wireVersion: open.version, text, lease })
    while (this.editorDocuments.size > MAX_SEMANTIC_BASIS_DOCUMENTS)
      this.editorDocuments.delete(this.editorDocuments.keys().next().value!)
  }

  captureEditorDocuments(): Map<string, EditorDocument> {
    return new Map([...this.editorDocuments].filter(([uri]) => this.editorDocument(uri)))
  }

  assertEditorDocuments(captured: Map<string, EditorDocument>, uris: readonly string[]): void {
    if (!this.isRunning || uris.some(uri => !captured.has(uri) || this.editorDocument(uri) !== captured.get(uri)))
      throw new LspServerError('Editor proposal has a stale document basis.', { reason: 'stopped' })
  }

  editorEdit(raw: unknown, captured: Map<string, EditorDocument>): LspEditorWorkspaceEdit {
    if (!isRecord(raw) || Array.isArray(raw) || raw.changeAnnotations !== undefined)
      throw new LspServerError('Unsupported editor WorkspaceEdit or annotations.', { reason: 'protocol' })
    const entries: Array<{ uri: string; version?: unknown; edits: unknown }> = []
    if (raw.changes !== undefined && raw.documentChanges !== undefined)
      throw new LspServerError('Ambiguous editor WorkspaceEdit.', { reason: 'protocol' })
    if (raw.changes !== undefined) {
      if (!isRecord(raw.changes) || Array.isArray(raw.changes)) throw new Error('Malformed WorkspaceEdit changes')
      for (const [uri, edits] of Object.entries(raw.changes)) entries.push({ uri, edits })
    } else if (raw.documentChanges !== undefined) {
      if (!Array.isArray(raw.documentChanges)) throw new Error('Malformed documentChanges')
      for (const item of raw.documentChanges) {
        if (!isRecord(item) || 'kind' in item || !isRecord(item.textDocument) || typeof item.textDocument.uri !== 'string')
          throw new LspServerError('File create/delete/rename and other resource operations are unsupported in the editor.', { reason: 'unsupported-resource-operation' })
        entries.push({ uri: item.textDocument.uri, version: item.textDocument.version, edits: item.edits })
      }
    } else throw new Error('Missing WorkspaceEdit changes')
    if (entries.length > 32) throw new Error('WorkspaceEdit document limit')
    const seen = new Set<string>()
    let bytes = 0, count = 0
    const documents = entries.map(({ uri, version, edits }) => {
      const document = captured.get(uri)
      const file = fileURLToPath(uri)
      const relative = path.relative(this.spawnSpec.cwd, file)
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw new Error('WorkspaceEdit outside workspace')
      if (!document) throw new LspServerError('WorkspaceEdit requires a synchronized editor document.', { reason: 'unsynchronized-document' })
      if (seen.has(uri)) throw new Error('WorkspaceEdit repeats an editor document')
      seen.add(uri)
      if (version !== undefined && version !== null && version !== document.wireVersion) throw new Error('WorkspaceEdit stale document version')
      const normalized = editorTextEdits(edits, document.text, this.encoding)
      count += normalized.length
      bytes += normalized.reduce((n, edit) => n + 16 + Buffer.byteLength(edit.newText), 0)
      if (count > MAX_EDITOR_EDITS || bytes > MAX_EDITOR_PROPOSAL_BYTES) throw new Error('WorkspaceEdit proposal limit')
      return { uri, version: document.version, edits: normalized }
    })
    this.assertEditorDocuments(captured, documents.map(document => document.uri))
    return { documents }
  }

  private acceptEditorDiagnostics(raw: unknown): void {
    if (!isRecord(raw) || typeof raw.uri !== 'string') return
    const basis = this.semanticBasis.get(raw.uri)
    // Unversioned push diagnostics cannot distinguish an old dirty buffer.
    if (!basis || raw.version !== basis.version || !this.encoding) return
    try {
      this.editorDiagnostics.set(raw.uri, { wireVersion: basis.version,
        items: editorDiagnosticItems(raw.diagnostics, basis.rawText, this.encoding) })
    } catch { this.editorDiagnostics.delete(raw.uri) }
  }

  async diagnostics(uri: string, signal?: AbortSignal): Promise<LspEditorDiagnostics> {
    const basis = this.semanticBasis.get(uri)
    if (!basis || !this.encoding) throw new LspServerError('Diagnostics basis unavailable.', { reason: 'stopped' })
    if (!this.pullDiagnostics) {
      const cached = this.editorDiagnostics.get(uri)
      return cached?.wireVersion === basis.version ? { items: cached.items } : { items: [], pending: true }
    }
    const raw = await this.request('textDocument/diagnostic', { textDocument: { uri } }, signal)
    if (this.semanticBasis.get(uri) !== basis) throw new LspServerError('Stale diagnostics.', { reason: 'stopped' })
    if (!isRecord(raw) || raw.kind !== 'full') throw new LspServerError('Unsupported diagnostic report.', { reason: 'protocol' })
    const items = editorDiagnosticItems(raw.items, basis.rawText, this.encoding)
    this.editorDiagnostics.set(uri, { wireVersion: basis.version, items })
    return { items }
  }

  versionOf(uri: string): number | undefined {
    return this.opened.get(uri)?.version
  }

  editorWireVersion(uri: string, lease: symbol): number | undefined {
    const open = this.opened.get(uri)
    return open && open.lease === lease ? open.version : undefined
  }

  hasEditorText(uri: string, text: string): boolean {
    return this.semanticBasis.get(uri)?.rawText === text
  }

  async stop(): Promise<void> {
    this.stopRequested = true
    this.running = false
    if (this.child) {
      try {
        this.notify('exit', undefined)
      } catch {
        /* best-effort */
      }
    }
    this.rejectAll(
      new LspServerError('LSP server stopped with requests in flight.', {
        reason: 'stopped',
      }),
    )
    await this.killChild()
    this.frameBuffer = Buffer.alloc(0)
    this.opened.clear()
    this.editorDocuments.clear()
    this.editorDiagnostics.clear()
    this.semanticBasis.clear()
    this.semanticBasisBytes = 0
  }

  private send(
    id: number,
    message: Record<string, unknown>,
    method: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const child = this.child
      if (!child) {
        reject(
          new LspServerError(`LSP child unavailable for '${method}'.`, {
            reason: 'stopped',
          }),
        )
        return
      }
      const cancel = () => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        this.notify('$/cancelRequest', { id })
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        reject(new LspServerError('LSP request cancelled.', { reason: 'stopped' }))
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', cancel)
        this.notify('$/cancelRequest', { id })
        reject(
          new LspServerError(
            `LSP request '${method}' timed out after ${timeoutMs}ms.`,
            { reason: 'timeout' },
          ),
        )
      }, timeoutMs)
      unrefTimer(timer)
      this.pending.set(id, {
        method,
        resolve: (value) => {
          signal?.removeEventListener('abort', cancel)
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', cancel)
          clearTimeout(timer)
          reject(error)
        },
      })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) { cancel(); return }
      try {
        this.write(child, message)
      } catch (error) {
        signal?.removeEventListener('abort', cancel)
        this.pending.delete(id)
        clearTimeout(timer)
        reject(
          new LspServerError(`Failed to send LSP request '${method}'.`, {
            reason: 'crashed',
            cause: error,
          }),
        )
      }
    })
  }

  private write(child: LspChildHandle, message: Record<string, unknown>): void {
    const body = JSON.stringify(message)
    child.stdin.write(
      `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`,
    )
  }

  private consume(chunk: Buffer): void {
    this.frameBuffer =
      this.frameBuffer.length === 0
        ? chunk
        : Buffer.concat([this.frameBuffer, chunk])
    // Fail closed on a runaway peer before parsing further.
    if (this.frameBuffer.length > this.maxFrameBytes) {
      this.handleGone(`frame buffer exceeded ${this.maxFrameBytes} bytes`)
      return
    }
    for (;;) {
      const headerEnd = this.frameBuffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const header = this.frameBuffer.subarray(0, headerEnd).toString('utf8')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (!match) {
        // Fail closed on a malformed header: a header block with no parseable
        // Content-Length means the peer is not speaking LSP framing (corrupt
        // or hostile server). Resynchronizing mid-stream would let arbitrary
        // bytes be reinterpreted as frames, so the connection is torn down.
        this.handleGone('malformed LSP header: missing Content-Length')
        return
      }
      const length = Number(match[1])
      if (
        !Number.isFinite(length) ||
        length < 0 ||
        length > this.maxFrameBytes
      ) {
        this.handleGone(`invalid Content-Length ${match[1]}`)
        return
      }
      const messageStart = headerEnd + 4
      if (this.frameBuffer.length < messageStart + length) return // partial frame
      const body = this.frameBuffer
        .subarray(messageStart, messageStart + length)
        .toString('utf8')
      this.frameBuffer = this.frameBuffer.subarray(messageStart + length)
      this.handleMessage(body)
    }
  }

  private handleMessage(body: string): void {
    // A response frame that cannot be correlated to a pending request (an
    // unparseable body, or an id that is not a number) would otherwise leave
    // in-flight requests hanging until their timeout. Reject them with a
    // structured protocol error instead; the connection itself stays up.
    // Only broken *framing* tears it down (see consume()).
    const rejectUncorrelated = (detail: string): void => {
      if (this.pending.size === 0) return
      this.rejectAll(
        new LspServerError(
          `LSP server sent a response that could not be correlated (${detail}).`,
          { reason: 'protocol' },
        ),
      )
    }
    let message: unknown
    try {
      message = JSON.parse(body)
    } catch {
      rejectUncorrelated('response body is not valid JSON')
      return
    }
    if (!isRecord(message)) {
      rejectUncorrelated('response body is not a JSON object')
      return
    }
    // A message carrying a `method` is a server->client request or
    // notification, never a response to one of ours; never correlate (or
    // reject pending work) against it. A request (it carries an id) must be
    // answered or the server stalls waiting on its client.
    if (typeof message['method'] === 'string') {
      if (message.method === 'textDocument/publishDiagnostics' && message.id === undefined)
        this.acceptEditorDiagnostics(message.params)
      const requestId = message['id']
      if (typeof requestId === 'number' || typeof requestId === 'string') {
        this.replyToServerRequest(
          requestId,
          message['method'],
          message['params'],
        )
      }
      return
    }
    const id = message['id']
    if (typeof id !== 'number') {
      rejectUncorrelated(`non-numeric response id ${describeValue(id)}`)
      return
    }
    const entry = this.pending.get(id)
    if (!entry) {
      // Unknown id: a duplicate/late response or a reply to a request this
      // client never sent. Ignored silently (one uncorrelated frame is not
      // a reason to reject pending work or tear down the connection).
      return
    }
    this.pending.delete(id)
    const errorPayload = message['error']
    if (errorPayload !== undefined && errorPayload !== null) {
      entry.reject(
        new LspServerError(
          `LSP server returned an error for '${entry.method}': ${describeValue(errorPayload)}`,
          { reason: 'protocol', cause: errorPayload },
        ),
      )
      return
    }
    entry.resolve(message['result'])
  }

  /**
   * Answer a server->client request. This client advertises no dynamic
   * registration, workspace folders or UI capabilities, so only the
   * bookkeeping requests servers send regardless are acknowledged; anything
   * else gets MethodNotFound rather than silence.
   */
  private replyToServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): void {
    const child = this.child
    if (!child) return
    let reply: Record<string, unknown>
    switch (method) {
      case 'workspace/configuration': {
        const items =
          isRecord(params) && Array.isArray(params.items) ? params.items : []
        reply = { jsonrpc: '2.0', id, result: items.map(() => null) }
        break
      }
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'window/workDoneProgress/create':
        reply = { jsonrpc: '2.0', id, result: null }
        break
      default:
        reply = {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`,
          },
        }
    }
    try {
      this.write(child, reply)
    } catch {
      /* a dead transport is reported by the exit/error handlers */
    }
  }

  private handleGone(reason: string, rejection?: Error): void {
    const wasRunning = this.running
    this.running = false
    // Abandoning a child (framing failure, runaway frame) must kill it rather
    // than just forgetting the handle. Killing an already-exited child is a
    // harmless no-op, so every teardown path funnels through here.
    void this.killChild()
    this.rejectAll(
      rejection ??
        new LspServerError(`LSP server died (${reason}).`, {
          reason: 'crashed',
        }),
    )
    if (wasRunning && !this.stopRequested) {
      this.onCrash(reason)
    }
  }

  private rejectAll(error: Error): void {
    for (const [, entry] of this.pending) entry.reject(error)
    this.pending.clear()
  }

  private async killChild(): Promise<void> {
    const child = this.child
    this.child = null
    if (!child) return
    try {
      child.stdin.end()
    } catch {
      /* ignore */
    }
    try {
      child.kill()
    } catch {
      /* already gone */
    }
  }
}

type ServerEntry = {
  resource: LspResourceFacade
  key: string
  languageId: SupportedLanguageId
  rootUri: string
  connection: LspServerConnection
  restarting: Promise<void> | null
}

/** Upper bound on documents whose last-issued version the multiplexer remembers. */
const MAX_DOCUMENT_VERSIONS = 4096

/** Upper bound on the upward rootMarker walk (monorepo depth safety). */
const MAX_ROOT_WALK_DEPTH = 32

/**
 * Memoized directory→root resolutions for the default root resolver
 * (perf: root-resolver-unmemoized-sync-walk-per-acquire). The upward
 * fs.existsSync walk is a sync syscall chain — up to MAX_ROOT_WALK_DEPTH
 * levels per marker — and acquire() runs it on every LSP request, so results
 * are memoized per (start directory, marker list) with a short TTL: repeated
 * definition/hover/references calls against the same subtree pay the walk
 * once per TTL window instead of once per request. Mirrors the
 * buildGraphCache pattern in build-graph.ts (bounded entries, insert-order
 * eviction); tests reset it via clearRootResolutionCache.
 */
const rootResolutionCacheTtlMs = 5_000
const rootResolutionCacheMaxEntries = 512
const rootResolutionCache = new Map<
  string,
  { expiresAt: number; root: string }
>()

/** Drop the memoized directory→root resolutions (tests, workspace changes). */
export function clearRootResolutionCache(): void {
  rootResolutionCache.clear()
}

/**
 * Default root resolution (P3 audit fix): walk upward from the file's
 * directory looking for the spec's rootMarkers — the first marker in array
 * order wins — so a monorepo gets one warm server per project root instead of
 * one per directory (which thrashed the maxServers LRU). When no marker is
 * found within the bounded walk (or the spec declares none), fall back to the
 * file's parent directory, matching the previous behavior. Results are
 * memoized per (start directory, marker list) for rootResolutionCacheTtlMs
 * (bounded at rootResolutionCacheMaxEntries entries, insert-order eviction).
 * Exported for direct tests of the walk + memo contract.
 */
export function defaultRootResolver(params: {
  filePath: string
  rootMarkers: readonly string[]
}): string {
  const normalized = params.filePath.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  const parentDir = index === -1 ? '.' : normalized.slice(0, index)
  if (parentDir === '') return parentDir
  const cacheKey = `${parentDir}\u0000${params.rootMarkers.join('\u0001')}`
  const now = Date.now()
  const cached = rootResolutionCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.root
  let root = parentDir
  // An explicit `found` flag: a marker sitting in the file's own directory is
  // a hit even though the resolved root equals parentDir, so later markers
  // must not walk upward and override it.
  let found = false
  for (const marker of params.rootMarkers) {
    let dir = parentDir
    for (let depth = 0; depth < MAX_ROOT_WALK_DEPTH; depth++) {
      if (fs.existsSync(path.join(dir, marker))) {
        root = dir
        found = true
        break
      }
      const parent = path.dirname(dir)
      if (parent === dir) break // filesystem root
      dir = parent
    }
    if (found) break
  }
  rootResolutionCache.delete(cacheKey)
  if (rootResolutionCache.size >= rootResolutionCacheMaxEntries) {
    const oldest = rootResolutionCache.keys().next()
    if (!oldest.done) rootResolutionCache.delete(oldest.value)
  }
  rootResolutionCache.set(cacheKey, {
    expiresAt: now + rootResolutionCacheTtlMs,
    root,
  })
  return root
}

/**
 * CONSTRUCTED-ONLY (factory creatable, not object-implementable):
 * `LspMultiplexer` is produced exclusively by `createLspMultiplexer` below;
 * the factory builds such an object with exactly this shape is an
 * implementation detail, not an implementability contract.
 *
 * Consumer migration note (this release): the type GAINED a required
 * `executeCommand` method (extract_symbol command resolution). This is
 * BREAKING for any external consumer that structurally implements or
 * mock-builds this type from a partial object literal — their literal no
 * longer satisfies the type until it also supplies `executeCommand`.
 * Consumers that only call the factory (or spread a factory-created object)
 * are unaffected. Prefer building test doubles through the factory seam or
 * extending a factory-created object rather than implementing this type
 * directly.
 */
export type LspEditorWorkspaceEdit = { documents: Array<{ uri: string; version: number; edits: LspTextEdit[] }> }
export type LspEditorCompletion = { label: string; edits: LspTextEdit[] }
export type LspEditorDiagnostic = { range: LspRange; message: string; severity?: number; code?: string | number; source?: string }
export type LspEditorDiagnostics = { items: LspEditorDiagnostic[]; pending?: true }
export type LspEditorCodeAction = { title: string; edit?: LspEditorWorkspaceEdit; unavailable?: string }
type EditorDocument = { version: number; wireVersion: number; text: string; lease?: symbol }

const MAX_EDITOR_ITEMS = 256
const MAX_EDITOR_EDITS = 4096
const MAX_EDITOR_PROPOSAL_BYTES = 1024 * 1024

/** Flatten tabstops/defaults/choices to literal text. Never evaluate variables,
 * transforms or commands. Unsupported syntax refuses this completion only. */
export function editorSnippetText(source: string): string {
  if (source.length > MAX_EDITOR_PROPOSAL_BYTES) throw new Error('snippet-too-large')
  const values = new Map<string, string>()
  let at = 0
  const parse = (nested: boolean, depth: number): string => {
    if (depth > 8) throw new Error('snippet-depth')
    let output = ''
    while (at < source.length) {
      const char = source[at++]!
      if (char === '}' && nested) return output
      if (char === '\\') {
        const escaped = source[at++]
        if (!escaped || !['$', '}', '\\', ',', '|'].includes(escaped)) throw new Error('snippet-escape')
        output += escaped
      } else if (char !== '$') output += char
      else {
        const braced = source[at] === '{'
        if (braced) at++
        const number = /^\d+/.exec(source.slice(at))?.[0]
        if (!number) throw new Error('snippet-variable-or-transform')
        at += number.length
        let value = values.get(number) ?? ''
        if (braced) {
          const delimiter = source[at++]
          if (delimiter === ':') value = parse(true, depth + 1)
          else if (delimiter === '|') {
            let first = '', selected = false, closed = false
            while (at < source.length) {
              const next = source[at++]!
              if (next === '|' && source[at] === '}') { at++; closed = true; break }
              if (next === ',') { selected = true; continue }
              if (next === '\\') {
                const escaped = source[at++]
                if (!escaped || !['\\', ',', '|'].includes(escaped)) throw new Error('snippet-choice')
                if (!selected) first += escaped
              } else if (!selected) first += next
            }
            if (!closed) throw new Error('snippet-choice')
            value = first
          } else if (delimiter !== '}') throw new Error('snippet-transform')
        }
        values.set(number, value)
        output += value
      }
      if (output.length > MAX_EDITOR_PROPOSAL_BYTES) throw new Error('snippet-too-large')
    }
    if (nested) throw new Error('snippet-unclosed')
    return output
  }
  return parse(false, 0)
}

type LspEditorDocument = { filePath: string; text: string; version: number; lease?: symbol }
export type LspEditorClose = { filePath: string; lease: symbol }
export type LspEditorRequest = LspEditorDocument & {
  action: 'symbols' | 'definition' | 'references' | 'hover' | 'completion' | 'format' | 'diagnostics' | 'rename' | 'codeActions'
  position?: LspPosition
  newName?: string
  documents?: LspEditorDocument[]
}

export type LspMultiplexer = {
  /** Human editor queries only; dirty text stays inside this owned session. */
  editorRequest?(params: LspEditorRequest, context?: LspRequestContext): Promise<unknown>
  /** Close a matching editor lease on warm connections only. */
  closeEditorDocument?(params: LspEditorClose, context?: LspRequestContext): Promise<void>
  definition(
    params: {
      filePath: string
      position: LspPosition
    },
    executionContext?: LspRequestContext,
  ): Promise<LspLocation | LspLocation[] | null>
  references(
    params: {
      filePath: string
      position: LspPosition
    },
    executionContext?: LspRequestContext,
  ): Promise<LspLocation[] | null>
  hover(
    params: { filePath: string; position: LspPosition },
    executionContext?: LspRequestContext,
  ): Promise<LspHover | null>
  /**
   * P4-T2 (rename_symbol / code_action v1): rename and codeAction issue the
   * request WITHOUT gating on server capability advertisements — an incapable
   * server's error response becomes the caller's honest LspServerError, the
   * same contract unclean capability matches get on references().
   */
  prepareRenameParams(
    params: {
      filePath: string
      position: LspPosition
    },
    executionContext?: LspRequestContext,
  ): Promise<{ range: LspRange } | null>
  rename(
    params: {
      filePath: string
      position: LspPosition
      newName: string
    },
    executionContext?: LspRequestContext,
  ): Promise<LspWorkspaceEditChanges>
  /** Strict ordered workspace edit used by the built-in rename applicator. */
  renameIntent?(
    params: { filePath: string; position: LspPosition; newName: string },
    executionContext?: LspRequestContext,
  ): Promise<LspVersionedWorkspaceIntent>
  /** Concrete edit-only built-in code actions, using the same request basis as rename. */
  codeActionIntent?(
    params: { filePath: string; position: LspPosition; purpose: SemanticCodeActionPurpose },
    executionContext?: LspRequestContext,
  ): Promise<LspVersionedWorkspaceIntent>
  codeAction(
    params: {
      filePath: string
      position: LspPosition
      only?: string[]
    },
    executionContext?: LspRequestContext,
  ): Promise<
    Array<{
      title: string
      changesByUri: LspWorkspaceEditChanges
      /**
       * P4-T2 (extract_symbol): a command-only action (no edit) is surfaced
       * verbatim instead of dropped — several servers ship extract
       * refactors this way, and executeCommand below resolves them at the
       * CALLER's choice; this layer never runs a command unprompted.
       */
      command?: { command: string; arguments?: unknown[] }
    }>
  >
  /**
   * P4-T2 (extract_symbol): resolve a command-only code action through
   * `workspace/executeCommand` and normalize the returned WorkspaceEdit.
   * Same request seam and no capability gating as rename/codeAction: a null
   * or non-record reply is an EMPTY edit (many servers acknowledge with
   * null / `{ applied: true }` after applying through their own channel),
   * while a server error response throws LspServerError honestly.
   */
  executeCommand(
    params: {
      filePath: string
      command: string
      arguments?: unknown[]
    },
    executionContext?: LspRequestContext,
  ): Promise<LspNormalizedEdit>
  documentSymbol(
    params: {
      filePath: string
    },
    executionContext?: LspRequestContext,
  ): Promise<LspDocumentSymbol[] | null>
  /**
   * P3 audit note: `filePath` is a reserved-for-future-use seam. Production
   * callers (language-intelligence.ts -> run.ts) pass only a `query` today,
   * so the filePath-aware per-language routing branch inside the
   * implementation is unreachable and every query degrades to the
   * context-free warm-anchor path. Activating per-language routing requires
   * threading filePath through workspaceSymbolParams (the tool schema), this
   * service, and the run.ts handler.
   *
   * Result contract (N04): `null` means no warm server could answer; a warm
   * server's empty or null answer is `[]`; a warm server that rejects the
   * request throws LspServerUnavailableError('workspace-symbol-unsupported').
   */
  workspaceSymbol(
    query: string,
    filePath?: string,
    executionContext?: LspRequestContext,
  ): Promise<LspWorkspaceSymbol[] | null>
  syncFile(
    params: {
      filePath: string
      version: number
      text: string
      open?: boolean
      close?: boolean
    },
    executionContext?: LspRequestContext,
  ): Promise<void>
  warmServerCount(): number
  dispose(): Promise<void>
}

/**
 * Creates the multiplexer. `spawner` is required; every other behavior has a
 * bounded default. Selection, cold start, eviction, restart, and document sync
 * are all driven through the registry ToolSpecs.
 */
export function createLspMultiplexer(options: LspMultiplexerOptions): LspMultiplexer {
  const maxServers = options.maxServers ?? DEFAULT_MAX_SERVERS
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  const maxPendingRequests = options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
  const rootResolver = options.rootResolver ?? defaultRootResolver
  const servers = new Map<string, ServerEntry>()
  // In-flight cold starts keyed by (languageId, rootUri): concurrent acquire()
  // callers join the winner's start instead of spawning duplicate servers
  // whose losing child process would leak.
  const starting = new Map<string, Promise<ServerEntry>>()
  let disposed = false
  // Registration critical section (perf: lsp-coldstart-evict-overshoot):
  // concurrent cold starts for distinct (language, root) keys used to each
  // observe room after evictIfNeeded (which awaited connection.stop()
  // outside any lock) and then both register, transiently exceeding
  // maxServers. Eviction + slot reservation are serialized through this
  // promise chain, and the slot is reserved by inserting the entry BEFORE
  // the child starts, so the server count can never exceed the bound.
  let registrationChain: Promise<void> = Promise.resolve()
  const reserveServerSlot = (
    entry: ServerEntry,
    key: string,
  ): Promise<void> => {
    const run = registrationChain.then(async () => {
      if (disposed) {
        throw new LspServerError('LSP multiplexer is disposed.', {
          reason: 'disposed',
        })
      }
      await evictIfNeeded()
      servers.set(key, entry)
    })
    registrationChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function emit(event: LspMultiplexerEvent): void {
    options.onEvent?.(event)
  }

  function resolveSourceLanguage(filePath: string) {
    const source = getSourceLanguageIdentityForPath(filePath)
    if (source) return source
    throw new LspServerUnavailableError(
      `No supported language for file '${filePath}'.`,
      { reason: 'unsupported-language' },
    )
  }

  function selectServerSpec(languageId: SupportedLanguageId): LanguageToolSpec {
    const spec = getLanguageToolSpecs(languageId).find(
      (candidate) => candidate.role === 'languageServer',
    )
    if (!spec) {
      throw new LspServerUnavailableError(
        `Language '${languageId}' has no languageServer tool spec.`,
        { reason: 'no-server-spec', languageId },
      )
    }
    if ((spec.transport ?? 'stdio') !== 'stdio' || spec.argv.length === 0) {
      throw new LspServerUnavailableError(
        `Language '${languageId}' server '${spec.argv.join(' ') || '(tcp)'}' is not a stdio-launchable server.`,
        { reason: 'tcp-transport', languageId },
      )
    }
    return spec
  }

  async function evictIfNeeded(): Promise<void> {
    for (;;) {
      if (servers.size < maxServers) return
      // Prefer evicting a warm (running) server: a reserved-but-still-starting
      // slot is owned by an in-flight cold start, which re-reserves when its
      // slot is stolen. Keys iterate in LRU (insertion) order, so the first
      // running entry is the oldest warm one.
      let oldestKey: string | undefined
      for (const candidate of servers.keys()) {
        if (servers.get(candidate)?.connection.isRunning) {
          oldestKey = candidate
          break
        }
      }
      if (oldestKey !== undefined) {
        const oldest = servers.get(oldestKey)
        servers.delete(oldestKey)
        if (oldest) {
          await oldest.connection.stop()
          emit({ kind: 'evicted', key: oldestKey })
        }
        continue
      }
      // Every registered entry is reserved-but-still-starting (only reachable
      // when concurrent distinct-key cold starts exceed the cap). Stealing a
      // starting slot would orphan its live child and churn respawn loops, so
      // wait for the oldest reservation to settle instead: a start is bounded
      // by startupTimeoutMs, so the entry either becomes a warm (evictable)
      // server or is removed by its failed start within that bound.
      await sleep(EVICT_WAIT_POLL_MS)
    }
  }

  const missingCommands = new Map<string, LspServerUnavailableError>()

  // Per-document version authority. Servers (and strict peers) require each
  // textDocument version to strictly increase, so the multiplexer — not the
  // callers that merely propose versions — hands out every version. It outlives
  // connections (a restarted server resumes above the last version it saw) and
  // didClose (a reopened document keeps climbing). Bounded, LRU-evicted; an
  // evicted document that is still open is covered by the connection's own
  // `opened` map, which the floor below also consults.
  const documentVersions = new Map<string, number>()
  function reserveDocumentVersion(
    uri: string,
    connection: LspServerConnection,
    proposed?: number,
  ): number {
    const seen = documentVersions.get(uri)
    const open = connection.versionOf(uri)
    const last = seen === undefined ? open : open === undefined ? seen : Math.max(seen, open)
    const wanted =
      proposed !== undefined && Number.isSafeInteger(proposed) && proposed >= 0
        ? proposed
        : 1
    const version = last === undefined ? wanted : Math.max(wanted, last + 1)
    documentVersions.delete(uri)
    documentVersions.set(uri, version)
    if (documentVersions.size > MAX_DOCUMENT_VERSIONS) {
      const oldest = documentVersions.keys().next()
      if (!oldest.done) documentVersions.delete(oldest.value)
    }
    return version
  }

  async function acquire(filePath: string, executionContext?: LspRequestContext): Promise<ServerEntry> {
    if (!executionContext || !options.resourceFactory) throw new LspExecutionError({ ok: false, reason: 'unavailable', cause: 'LSP execution context or resource factory is unavailable.' })
    throwIfAborted(executionContext.signal)
    if (disposed) {
      throw new LspServerError('LSP multiplexer is disposed.', { reason: 'disposed' })
    }
    const { profileId: languageId } = resolveSourceLanguage(filePath)
    const spec = selectServerSpec(languageId)
    // Negative cache (language-intel-07): once a server binary is observed
    // missing, later calls answer not-installed without respawning it.
    const knownMissing = missingCommands.get(spec.argv[0] ?? '')
    if (knownMissing) throw knownMissing
    const root = rootResolver({ filePath, rootMarkers: spec.rootMarkers ?? [] })
    const rootUri = filePathToUri(root)
    const key = `${languageId}:${rootUri}`
    let nextResource: LspResourceFacade | undefined
    const existing = servers.get(key)
    if (existing) {
      if (existing.restarting) await existing.restarting
      if (existing.connection.isRunning) {
        // LRU touch: re-insert to move to the most-recent position.
        servers.delete(key)
        servers.set(key, existing)
        return existing
      }
      // Dead entry: a restart that gave up leaves the cached connection
      // permanently not-running, so handing it back would fail every query
      // with 'stopped' until LRU eviction. Treat it as a miss and fall
      // through to the single-flight cold start below, which replaces the
      // entry (single-flight guards against a reconnect storm). A
      // reserved-but-still-starting entry (isRunning false while its own
      // cold start is in flight) is left in place: deleting it would make
      // the in-flight start see its slot as stolen and churn a respawn.
      if (!starting.has(key)) {
        const next = existing.resource.nextGeneration('dead-entry-reacquire')
        if (!next.ok) throw new LspExecutionError(next)
        nextResource = next.value
        servers.delete(key)
      }
    }
    // Single-flight cold start: concurrent acquire() calls for the same
    // (languageId, root) key join one in-flight start instead of each
    // spawning a duplicate server. The bounded-parallel syncMutatedFiles
    // path (concurrency 4) makes this race reachable on every multi-file
    // mutation commit, and the losing child process of a duplicated cold
    // start used to leak permanently.
    const inFlight = starting.get(key)
    if (inFlight) {
      const entry = await inFlight
      // LRU touch on the winner's freshly started entry.
      servers.delete(key)
      servers.set(key, entry)
      return entry
    }
    const startPromise = (async (): Promise<ServerEntry> => {
      const buildEntry = (): ServerEntry => {
        const bound = nextResource ? { ok: true as const, value: nextResource } : options.resourceFactory!({ argv: spec.argv, cwd: root }, executionContext)
        if (!bound.ok) throw new LspExecutionError(bound)
        const resource = bound.value
        const entry: ServerEntry = {
          resource,
          key,
          languageId,
          rootUri,
          restarting: null,
          connection: new LspServerConnection({
            admitSpawn: spec => resource.admitSpawn(spec),
            spawner: options.spawner,
            spawnSpec: { argv: spec.argv, cwd: root },
            requestTimeoutMs,
            startupTimeoutMs,
            maxPendingRequests,
            maxFrameBytes,
            languageId,
            install: lspInstallHint(spec.argv[0] ?? ''),
            onCrash: (reason) => {
              if (entry.resource !== resource || disposed) return
              emit({ kind: 'restart', key, reason })
              entry.restarting = (async () => {
                await sleep(RESTART_BACKOFF_MS)
                try {
                  if (disposed || servers.get(key) !== entry) return
                  const replacement = resource.nextGeneration('observed-adapter-failure')
                  if (!replacement.ok) throw new LspExecutionError(replacement)
                  entry.resource = replacement.value
                  const fresh = new LspServerConnection({
                    admitSpawn: spec => replacement.value.admitSpawn(spec),
                    spawner: options.spawner,
                    spawnSpec: { argv: spec.argv, cwd: root },
                    requestTimeoutMs,
                    startupTimeoutMs,
                    maxPendingRequests,
                    maxFrameBytes,
                    languageId,
                    install: lspInstallHint(spec.argv[0] ?? ''),
                    onCrash: (again) => {
                      emit({ kind: 'gave-up', key, reason: again })
                    },
                  })
                  // Expose the pending connection so dispose/eviction can stop
                  // it while its asynchronous admission is still outstanding.
                  entry.connection = fresh
                  await fresh.start(rootUri)
                } catch {
                  // dispose()/eviction stopping a generation mid-start is not
                  // the server giving up.
                  if (!disposed && servers.get(key) === entry)
                    emit({ kind: 'gave-up', key, reason })
                } finally {
                  entry.restarting = null
                }
              })()
            },
          }),
        }
        return entry
      }
      let entry = buildEntry()
      for (;;) {
        await reserveServerSlot(entry, key)
        try {
          await entry.connection.start(rootUri)
        } catch (error) {
          if (servers.get(key) === entry) servers.delete(key)
          if (
            error instanceof LspServerUnavailableError &&
            error.reason === 'not-installed' &&
            error.command
          ) {
            missingCommands.set(error.command, error)
          }
          throw error
        }
        if (servers.get(key) === entry) break
        // The reserved slot was stolen by a newer cold start while this one
        // was still starting (only reachable when concurrent cold starts
        // exceed the cap): stop the orphan child and re-reserve instead of
        // registering past the bound or leaking the process.
        await entry.connection.stop()
        entry = buildEntry()
      }
      if (disposed) {
        // dispose() ran while this cold start was in flight: stop the child
        // instead of registering a server nobody will ever dispose.
        if (servers.get(key) === entry) servers.delete(key)
        await entry.connection.stop()
        throw new LspServerError('LSP multiplexer is disposed.', {
          reason: 'disposed',
        })
      }
      emit({ kind: 'started', key, languageId, rootUri })
      return entry
    })()
    starting.set(key, startPromise)
    try {
      return await startPromise
    } finally {
      if (starting.get(key) === startPromise) starting.delete(key)
    }
  }

  async function withResourceUse<T>(entry: ServerEntry, context: LspRequestContext | undefined, method: string, params: unknown, use: () => T): Promise<Awaited<T>> {
    if (!context) throw new LspExecutionError({ ok: false, reason: 'unavailable', cause: 'LSP request execution context is unavailable.' })
    throwIfAborted(context.signal)
    const access = entry.resource.request(context.execution)
    if (!access.ok) throw new LspExecutionError(access)
    try {
      const digest = createHash('sha256').update(JSON.stringify([method, params])).digest('hex')
      const admitted = await raceAbort(access.value.admitUse(digest), context.signal)
      if (!admitted.ok) throw new LspExecutionError(admitted)
      throwIfAborted(context.signal)
      const result = access.value.useNow(admitted.value, use)
      if (!result.ok) throw new LspExecutionError(result)
      return await raceAbort(Promise.resolve(result.value), context.signal)
    } finally {
      access.value.release()
    }
  }

  async function syncDocument(entry: ServerEntry, { filePath, version: proposedVersion, text, lease }: LspEditorDocument, context?: LspRequestContext, open?: boolean) {
    const connection = entry.connection
    const uri = filePathToUri(filePath)
    // Wire versions continue across didClose and server generations.
    const version = reserveDocumentVersion(uri, connection, proposedVersion)
    if (open || connection.versionOf(uri) === undefined) {
      const { documentLanguageId } = resolveSourceLanguage(filePath)
      await withResourceUse(entry, context, 'textDocument/didOpen', { uri, languageId: documentLanguageId, version, text },
        () => connection.didOpen(uri, documentLanguageId, version, text, lease))
    } else {
      await withResourceUse(entry, context, 'textDocument/didChange', { uri, version, text },
        () => connection.didChange(uri, version, text, lease))
    }
  }

  async function withServer<T>(
    filePath: string,
    method: string,
    params: unknown,
    executionContext?: LspRequestContext,
    use?: (connection: LspServerConnection, wireParams: unknown) => Promise<T>,
  ): Promise<T | null> {
    const entry = await raceAbort(
      acquire(filePath, executionContext),
      executionContext?.signal,
    )
    if (entry.restarting)
      await raceAbort(entry.restarting, executionContext?.signal)
    // P4-T2 (real-server seam): auto-open an unopened document before a
    // document-scoped request when the caller supplied bytes for it. The
    // version comes from the shared authority (1 for a never-seen document) so
    // it stays above anything this document was ever sent: an earlier
    // generation, or a version used before a didClose.
    if (options.openFile) {
      const uri = filePathToUri(filePath)
      if (entry.connection.versionOf(uri) === undefined) {
        const { documentLanguageId } = resolveSourceLanguage(filePath)
        const text = await options.openFile({ filePath })
        const version = reserveDocumentVersion(uri, entry.connection)
        await withResourceUse(
          entry,
          executionContext,
          'textDocument/didOpen',
          { uri, languageId: documentLanguageId, version, text },
          () => {
            if (entry.connection.versionOf(uri) === undefined)
              entry.connection.didOpen(uri, documentLanguageId, version, text)
          },
        )
      }
    }
    const connection = entry.connection
    if (connection.positionEncoding === 'utf-8' && !use &&
        (method === 'textDocument/rename' || method === 'textDocument/codeAction' || method === 'workspace/executeCommand')) {
      throw new LspServerError('Legacy edit projection is not available on a UTF-8 connection; use the versioned edit path.', { reason: 'protocol' })
    }
    // Bind the permit to the exact encoded payload, then reject if the
    // conversion's document changed while admission was pending.
    const wire = connection.preparePositionedRequest(params)
    const result = (await withResourceUse(entry, executionContext, method, wire.params, () => {
      if (entry.connection !== connection) throw new LspServerError('The language server changed before dispatch.', { reason: 'stopped' })
      wire.assertBasisCurrent()
      return use ? use(connection, wire.params) : connection.request(method, wire.params)
    })) as T | null
    if (!use) annotateReadOnlyRanges(method, result, connection.positionEncoding)
    return result ?? null
  }

  function positionParams(filePath: string, position: LspPosition) {
    return {
      textDocument: { uri: filePathToUri(filePath) },
      position,
    }
  }

  /**
   * P4-T2: normalize a raw textDocument/rename (or an action's edit) into
   * per-URI edit lists — exactly once, here. The `changes` shape is the
   * classic {uri: edits} map; `documentChanges` pairs each entry with an
   * optional document version that is ignored for v1 (on-disk bytes are
   * authoritative). An entry that carries no implementable edit (or a
   * non-array edits list) is skipped with a recorded reason instead of
   * throwing for the whole workspace edit, so one malformed entry can never
   * drop every other file's edits.
   */
  function normalizeWorkspaceEdit(raw: unknown): {
    changesByUri: LspWorkspaceEditChanges
    skipped: string[]
    createdUris: string[]
  } {
    const changesByUri: LspWorkspaceEditChanges = {}
    const skipped: string[] = []
    const createdUris: string[] = []
    if (!isRecord(raw)) {
      return { changesByUri, skipped: ['workspace edit is not an object'], createdUris }
    }
    const pushEdits = (uri: unknown, edits: unknown): boolean => {
      if (typeof uri !== 'string' || uri === '') return false
      if (!Array.isArray(edits)) return false
      const normalized: LspTextEdit[] = []
      let malformed = 0
      for (const edit of edits) {
        // Only a plain text edit is splicable. An AnnotatedTextEdit keeps the
        // extra fields but still carries range/newText, so it is accepted;
        // any other shape (textual-diff/snippet/optional-version-edit) is
        // honestly skipped.
        if (!isRecord(edit)) {
          malformed++
          continue
        }
        const range = edit['range']
        const newText = edit['newText']
        if (
          !isRecord(range) ||
          !isRecord(range['start']) ||
          !isRecord(range['end']) ||
          typeof range['start']['line'] !== 'number' ||
          typeof range['start']['character'] !== 'number' ||
          typeof range['end']['line'] !== 'number' ||
          typeof range['end']['character'] !== 'number' ||
          typeof newText !== 'string'
        ) {
          malformed++
          continue
        }
        normalized.push({
          range: {
            start: { line: range['start']['line'], character: range['start']['character'] },
            end: { line: range['end']['line'], character: range['end']['character'] },
          },
          newText,
        })
      }
      if (malformed > 0) {
        skipped.push(
          `${uri}: ${malformed} edit${malformed === 1 ? '' : 's'} skipped (not a plain text edit)`,
        )
      }
      if (normalized.length > 0) {
        // Last writer wins when both shapes name the same uri; the service
        // dedupes per file before splicing.
        changesByUri[uri] = normalized
      }
      return true
    }
    const changes = raw['changes']
    if (isRecord(changes)) {
      for (const [uri, edits] of Object.entries(changes)) {
        if (!pushEdits(uri, edits)) {
          skipped.push(`${uri}: skipped (not a plain text-edit list)`)
        }
      }
    }
    const documentChanges = raw['documentChanges']
    if (Array.isArray(documentChanges)) {
      for (const entry of documentChanges) {
        if (!isRecord(entry)) {
          skipped.push('documentChanges entry skipped (not an object)')
          continue
        }
        // LSP 3.17 CreateFile: the uri sits at the TOP level next to `kind`
        // (a tolerant server may nest it under textDocument like the edit
        // entries, so both shapes are accepted). The created file's CONTENT
        // is the ordinary text-edit list the server returns for the new uri,
        // so its edits flow through the same pushEdits path as everything
        // else — the createdUris list is what marks a creation.
        if (entry['kind'] === 'create') {
          const createUri = entry['uri']
          const nestedUri = isRecord(entry['textDocument'])
            ? entry['textDocument']['uri']
            : undefined
          const uri =
            typeof createUri === 'string' && createUri !== ''
              ? createUri
              : typeof nestedUri === 'string' && nestedUri !== ''
                ? nestedUri
                : undefined
          if (!uri) {
            skipped.push(
              "documentChanges entry with kind 'create' skipped (no parseable uri)",
            )
            continue
          }
          createdUris.push(uri)
          const edits = entry['edits']
          if (edits !== undefined && !pushEdits(uri, edits)) {
            skipped.push(
              `${uri}: created-file edits skipped (not a plain text-edit list)`,
            )
          }
          continue
        }
        if (entry['kind'] !== undefined && entry['kind'] !== 'edit') {
          // RenameFile / DeleteFile / other non-textual kinds: honestly
          // unimplemented, never silently dropped.
          skipped.push(
            `documentChanges entry with kind '${String(entry['kind'])}' skipped (unsupported document-change kind)`,
          )
          continue
        }
        if (
          !isRecord(entry['textDocument']) ||
          !pushEdits(entry['textDocument']['uri'], entry['edits'])
        ) {
          skipped.push(
            'documentChanges entry skipped (missing textDocument.uri or not a plain text-edit list)',
          )
        }
      }
    }
    return { changesByUri, skipped, createdUris }
  }

  const WARM_ANCHOR_POLL_MS = 50
  const WARM_ANCHOR_TIMEOUT_MS = 2_000

  /**
   * Returns the most-recently-warm server entry so workspace/symbol can reuse
   * it directly. The server map key ('<languageId>:<rootUri>') is NOT a
   * resolvable file path, so routing it back through `withServer`→`acquire`
   * would make `resolveLanguage` throw
   * LspServerUnavailableError('unsupported-language') on the only path where a
   * server is actually warm. This bypasses `acquire` entirely: it never
   * cold-starts a server (workspace/symbol is a warm-server query, per P3-T2)
   * and performs the same LRU touch + restart-await as the warm-hit branch of
   * `acquire`. Bounded wait: returns undefined when no server becomes warm
   * within the timeout so a bare workspace/symbol never hangs.
   */
  function latestWarmEntry(languageId?: SupportedLanguageId): ServerEntry | undefined {
    let latest: ServerEntry | undefined
    for (const entry of servers.values()) {
      if (languageId !== undefined && entry.languageId !== languageId) continue
      // Reserved-but-still-starting entries are not warm yet: answering a
      // workspace/symbol query against one would reject with 'stopped'.
      if (!entry.connection.isRunning) continue
      latest = entry
    }
    if (latest) {
      // LRU touch: re-insert to move to the most-recent position.
      servers.delete(latest.key)
      servers.set(latest.key, latest)
    }
    return latest
  }

  async function warmEntryForWorkspaceSymbol(): Promise<ServerEntry | undefined> {
    const deadline = Date.now() + WARM_ANCHOR_TIMEOUT_MS
    for (;;) {
      const latest = latestWarmEntry()
      if (latest) {
        if (latest.restarting) await latest.restarting
        return latest
      }
      if (disposed || Date.now() >= deadline) return undefined
      await sleep(WARM_ANCHOR_POLL_MS)
    }
  }

  async function requestWorkspaceSymbols(
    entry: ServerEntry,
    query: string,
    executionContext?: LspRequestContext,
  ): Promise<LspWorkspaceSymbol[] | null> {
    // A server that reports a protocol error or lacks support degrades to a
    // typed unavailable ('workspace-symbol-unsupported'), distinct from the
    // no-warm-server null and from a real empty answer.
    try {
      const connection = entry.connection
      const wire = connection.preparePositionedRequest({ query })
      const result = (await withResourceUse(entry, executionContext, 'workspace/symbol', wire.params, () => {
        if (entry.connection !== connection) throw new LspServerError('The language server changed before dispatch.', { reason: 'stopped' })
        return connection.request('workspace/symbol', wire.params)
      })) as LspWorkspaceSymbol[] | null
      annotateReadOnlyRanges('workspace/symbol', result, connection.positionEncoding)
      // A warm server that answered null found nothing: that is an empty
      // answer, not "unavailable". `null` from this function is reserved for
      // "no server could answer" (language-intel-02).
      return result ?? []
    } catch (error) {
      if (
        !(error instanceof LspExecutionError) && error instanceof LspServerError &&
        (error.reason === 'protocol' || error.reason === 'unavailable')
      ) {
        throw new LspServerUnavailableError(
          `The warm '${entry.languageId}' server cannot answer workspace/symbol: ${error.message}`,
          {
            reason: 'workspace-symbol-unsupported',
            languageId: entry.languageId,
            cause: error,
          },
        )
      }
      throw error
    }
  }

  return {
    async closeEditorDocument({ filePath, lease }, context) {
      if (disposed || context?.signal?.aborted) return
      const uri = filePathToUri(filePath)
      await Promise.all([...servers.values()].map(async entry => {
        const connection = entry.connection
        const wireVersion = connection.editorWireVersion(uri, lease)
        if (!connection.isRunning || wireVersion === undefined) return
        await withResourceUse(entry, context, 'textDocument/didClose', { uri }, () => {
          // Admission awaits; neither a restart nor another sync may make
          // this cleanup act on a newer transport document.
          if (entry.connection === connection && connection.isRunning && connection.editorWireVersion(uri, lease) === wireVersion)
            connection.didClose(uri)
        })
      }))
    },
    async editorRequest(input, context) {
      const methods = {
        symbols: 'textDocument/documentSymbol', definition: 'textDocument/definition',
        references: 'textDocument/references', hover: 'textDocument/hover',
        completion: 'textDocument/completion', format: 'textDocument/formatting',
        diagnostics: 'textDocument/diagnostic', rename: 'textDocument/rename', codeActions: 'textDocument/codeAction',
      } as const
      if (!Object.prototype.hasOwnProperty.call(methods, input.action))
        throw new LspServerError('Unsupported editor action.', { reason: 'unavailable' })
      if (!Number.isSafeInteger(input.version) || input.version < 0 || typeof input.text !== 'string' || Buffer.byteLength(input.text) > MAX_SEMANTIC_DOCUMENT_BYTES)
        throw new LspServerError('Invalid editor document/version or document exceeds 1 MiB.', { reason: 'unavailable' })
      captureTextDocument(input.text)
      if (['definition', 'references', 'hover', 'completion', 'rename', 'codeActions'].includes(input.action))
        convertSemanticPosition(input.text, input.position, 'utf-16', 'utf-16')
      if (input.action === 'rename' && (typeof input.newName !== 'string' || !input.newName.trim() ||
          Buffer.byteLength(input.newName) > 1024 || /[\x00-\x1f\x7f]/.test(input.newName)))
        throw new LspServerError('Invalid rename name.', { reason: 'unavailable' })
      // Editor sessions are independently owned; never load disk to fill a dirty
      // basis. Repeated actions on the same version do not invalidate diagnostics.
      const entry = await raceAbort(acquire(input.filePath, context), context?.signal)
      const connection = entry.connection
      const uri = filePathToUri(input.filePath)
      const captures = new Map<string, LspEditorDocument>()
      if (input.documents !== undefined && (!Array.isArray(input.documents) || input.documents.length > MAX_SEMANTIC_BASIS_DOCUMENTS))
        throw new LspServerError('Editor document capture limit.', { reason: 'pending-limit' })
      for (const document of [...(input.documents ?? []), input]) {
        if (!document || typeof document.filePath !== 'string' || typeof document.text !== 'string' ||
            !Number.isSafeInteger(document.version) || document.version < 0 || Buffer.byteLength(document.text) > MAX_SEMANTIC_DOCUMENT_BYTES)
          throw new LspServerError('Invalid captured editor document.', { reason: 'protocol' })
        captureTextDocument(document.text)
        const targetUri = filePathToUri(document.filePath)
        const duplicate = captures.get(targetUri)
        if (duplicate && (duplicate.text !== document.text || duplicate.version !== document.version || duplicate.lease !== document.lease))
          throw new LspServerError('Conflicting captured editor document.', { reason: 'protocol' })
        captures.set(targetUri, { filePath: document.filePath, text: document.text, version: document.version, lease: document.lease })
      }
      if (captures.size > MAX_SEMANTIC_BASIS_DOCUMENTS || [...captures.values()].reduce((n, doc) => n + Buffer.byteLength(doc.text), 0) > MAX_SEMANTIC_BASIS_BYTES)
        throw new LspServerError('Editor capture byte/document limit.', { reason: 'pending-limit' })
      for (const [targetUri, document] of captures) {
        const previous = connection.editorDocument(targetUri)
        if (previous && previous.lease === document.lease && (document.version < previous.version || document.version === previous.version && document.text !== previous.text))
          throw new LspServerError('Stale editor version.', { reason: 'stopped' })
      }
      for (const [targetUri, document] of captures) {
        // A refactor in one language cannot gain authority from another
        // language stream, nor start unrelated servers for retained tabs.
        const source = getSourceLanguageIdentityForPath(document.filePath)
        if (!source || source.profileId !== entry.languageId) continue
        const previous = connection.editorDocument(targetUri)
        if (!previous || previous.lease !== document.lease || previous.version !== document.version) {
          const targetEntry = await raceAbort(acquire(document.filePath, context), context?.signal)
          await syncDocument(targetEntry, document, context)
          if (entry.connection !== connection || !connection.isRunning)
            throw new LspServerError('Editor server generation changed during sync.', { reason: 'stopped' })
          // Only this connection's exact synchronized documents can become
          // targets in the resulting workspace proposal.
          if (targetEntry === entry && connection.hasEditorText(targetUri, document.text))
            connection.rememberEditorDocument(targetUri, document.version, document.text, document.lease)
        }
      }
      const captured = connection.captureEditorDocuments()
      const assertCurrent = () => {
        if (entry.connection !== connection) throw new LspServerError('Editor server generation changed.', { reason: 'stopped' })
        connection.assertEditorDocuments(captured, [uri])
      }
      const method = methods[input.action]
      const params = {
        textDocument: { uri },
        ...(input.position ? { position: input.position } : {}),
        ...(input.action === 'rename' ? { newName: input.newName } : {}),
        ...(input.action === 'codeActions' ? { range: { start: input.position, end: input.position }, context: { diagnostics: [] } } : {}),
        ...(input.action === 'references' ? { context: { includeDeclaration: true } } : {}),
        ...(input.action === 'format' ? { options: { tabSize: 2, insertSpaces: true } } : {}),
      }
      const wire = connection.preparePositionedRequest(params)
      const result = await withResourceUse(entry, context, method, wire.params, () => {
        assertCurrent()
        wire.assertBasisCurrent()
        return input.action === 'diagnostics' ? connection.diagnostics(uri, context?.signal) : connection.request(method, wire.params, context?.signal)
      })
      assertCurrent()
      if (input.action === 'diagnostics') return result
      if (input.action === 'rename') return connection.editorEdit(result, captured)
      if (input.action === 'codeActions') {
        if (result == null) return []
        if (!Array.isArray(result)) throw new LspServerError('Invalid code actions.', { reason: 'protocol' })
        let bytes = 0
        return result.slice(0, MAX_EDITOR_ITEMS).flatMap((item): LspEditorCodeAction[] => {
          if (!isRecord(item) || typeof item.title !== 'string') return []
          const title = item.title.slice(0, 1024)
          if (item.disabled) return [{ title, unavailable: isRecord(item.disabled) && typeof item.disabled.reason === 'string' ? item.disabled.reason.slice(0, 1024) : 'disabled' }]
          if ('command' in item) return [{ title, unavailable: 'command-bearing-actions-unsupported' }]
          if (!item.edit) return [{ title, unavailable: 'unresolved-actions-unsupported' }]
          try {
            const edit = connection.editorEdit(item.edit, captured)
            bytes += Buffer.byteLength(JSON.stringify(edit))
            if (bytes > MAX_EDITOR_PROPOSAL_BYTES) return [{ title, unavailable: 'proposal-limit' }]
            return [{ title, edit }]
          } catch (error) { return [{ title, unavailable: error instanceof Error ? error.message : 'unsupported-edit' }] }
        })
      }
      if (input.action === 'format') return result == null ? [] : editorTextEdits(result, input.text, connection.positionEncoding)
      if (input.action !== 'completion') {
        annotateReadOnlyRanges(method, result, connection.positionEncoding)
        return result
      }
      const items = Array.isArray(result) ? result : isRecord(result) ? result.items : []
      if (!Array.isArray(items)) throw new LspServerError('Invalid completions.', { reason: 'protocol' })
      if (isRecord(result) && result.itemDefaults)
        throw new LspServerError('Completion item defaults are unsupported.', { reason: 'unavailable' })
      let bytes = 0
      return items.slice(0, MAX_EDITOR_ITEMS).flatMap((raw): LspEditorCompletion[] => {
        const item = typeof raw === 'string' ? { label: raw } : raw
        if (!isRecord(item) || typeof item.label !== 'string' || item.insertTextMode === 2 ||
            (item.insertTextFormat !== undefined && item.insertTextFormat !== 1 && item.insertTextFormat !== 2)) return []
        try {
          const encoding = connection.positionEncoding
          if (!encoding || !input.position) return []
          const cursor = convertSemanticPosition(input.text, input.position, 'utf-16', encoding)
          let primary: unknown = item.textEdit
          if (primary !== undefined) {
            if (!isRecord(primary) || typeof primary.newText !== 'string') return []
            if ('insert' in primary || 'replace' in primary) {
              if ('range' in primary || !isRecord(primary.insert) || !isRecord(primary.replace)) return []
              const insert = primary.insert, replace = primary.replace
              const [i] = editorTextEdits([{ range: insert, newText: '' }], input.text, encoding)
              const [r] = editorTextEdits([{ range: replace, newText: '' }], input.text, encoding)
              if (i!.range.start.line !== i!.range.end.line || r!.range.start.line !== r!.range.end.line ||
                  i!.range.start.line !== r!.range.start.line || i!.range.start.character !== r!.range.start.character ||
                  i!.range.end.character > r!.range.end.character || input.position.line !== i!.range.start.line ||
                  input.position.character < i!.range.start.character || input.position.character > i!.range.end.character) return []
              // Explicit replace semantics, never confuse the two alternative ranges.
              primary = { range: replace, newText: primary.newText }
            }
          } else {
            const text = item.insertText ?? item.label
            if (typeof text !== 'string') return []
            primary = { range: { start: cursor, end: cursor }, newText: text }
          }
          if (!isRecord(primary) || typeof primary.newText !== 'string') return []
          if (item.insertTextFormat === 2) primary = { ...primary, newText: editorSnippetText(primary.newText) }
          if (item.additionalTextEdits !== undefined && !Array.isArray(item.additionalTextEdits)) return []
          const edits = editorTextEdits([primary, ...(item.additionalTextEdits as unknown[] ?? [])], input.text, encoding)
          bytes += Buffer.byteLength(JSON.stringify(edits)) + Buffer.byteLength(item.label)
          if (bytes > MAX_EDITOR_PROPOSAL_BYTES) return []
          return [{ label: item.label.slice(0, 1024), edits }]
        } catch { return [] }
      })
    },
    definition: ({ filePath, position }, executionContext) =>
      withServer<LspLocation | LspLocation[]>(
        filePath,
        'textDocument/definition',
        positionParams(filePath, position),
        executionContext,
      ),
    references: ({ filePath, position }, executionContext) =>
      withServer<LspLocation[]>(
        filePath,
        'textDocument/references',
        {
          ...positionParams(filePath, position),
          context: { includeDeclaration: true },
        },
        executionContext,
      ),
    // P4-T2 rename/codeAction: the same request seam as definition/references
    // (prepare-file via acquire + withServer, 0-based LSP positions verbatim —
    // the service layer is the ONLY owner of the 1-based→0-based shift).
    // Deliberately NOT capability-advertisement-gated: an over-cautious
    // client-claimed capability would paper over a server that actually
    // answers; an incapable server's error response surfaces honestly instead.
    prepareRenameParams: async ({ filePath, position }, executionContext) => {
      const result = await withServer<unknown>(
        filePath,
        'textDocument/prepareRename',
        positionParams(filePath, position),
        executionContext,
      )
      // Normalize the two server response shapes — the legacy bare Range and
      // the current { range, placeholder } — into one `{ range }` result;
      // anything else means the position is not renameable (null).
      if (!isRecord(result)) return null
      const candidate = isRecord(result['range']) ? result['range'] : result
      if (
        !isRecord(candidate['start']) ||
        !isRecord(candidate['end']) ||
        typeof candidate['start']['line'] !== 'number' ||
        typeof candidate['start']['character'] !== 'number' ||
        typeof candidate['end']['line'] !== 'number' ||
        typeof candidate['end']['character'] !== 'number'
      ) {
        return null
      }
      return {
        range: {
          ...(candidate.positionEncoding === 'utf-8' ? { positionEncoding: 'utf-8' as const } : {}),
          start: {
            line: candidate['start']['line'],
            character: candidate['start']['character'],
          },
          end: {
            line: candidate['end']['line'],
            character: candidate['end']['character'],
          },
        },
      }
    },
    rename: async ({ filePath, position, newName }, executionContext) => {
      const result = await withServer<unknown>(
        filePath,
        'textDocument/rename',
        {
          ...positionParams(filePath, position),
          newName,
        },
        executionContext,
      )
      // The raw WorkspaceEdit is normalized exactly once, here.
      return normalizeWorkspaceEdit(result).changesByUri
    },
    renameIntent: async ({ filePath, position, newName }, executionContext) => {
      const params = { ...positionParams(filePath, position), newName }
      const intent = await withServer<LspVersionedWorkspaceIntent>(
        filePath,
        'textDocument/rename',
        params,
        executionContext,
        (connection, wireParams) =>
          connection.workspaceEditWithBasis(params.textDocument.uri, 'textDocument/rename', wireParams),
      )
      if (!intent)
        throw new LspServerError(
          'The language server returned no semantic edit intent.',
          { reason: 'protocol' },
        )
      return intent
    },
    codeActionIntent: async ({ filePath, position, purpose }, executionContext) => {
      const { textDocument } = positionParams(filePath, position)
      const params = {
        textDocument,
        range: { start: position, end: position },
        context: { diagnostics: [], only: [purpose === 'organize-imports' ? ORGANIZE_IMPORTS : 'refactor.extract'] },
      }
      const intent = await withServer<LspVersionedWorkspaceIntent>(
        filePath, 'textDocument/codeAction', params, executionContext,
        (connection, wireParams) => connection.workspaceEditWithBasis(textDocument.uri, 'textDocument/codeAction', wireParams,
          raw => selectConcreteCodeAction(raw, purpose)),
      )
      if (!intent) throw new LspServerError('The language server returned no code action edit intent.', { reason: 'protocol' })
      return intent
    },
    codeAction: async ({ filePath, position, only }, executionContext) => {
      const { textDocument } = positionParams(filePath, position)
      const result = await withServer<unknown>(
        filePath,
        'textDocument/codeAction',
        {
          textDocument,
          range: { start: position, end: position },
          context: { diagnostics: [] },
          ...(only !== undefined ? { only } : {}),
        },
        executionContext,
      )
      // Edit-carrying AND command-carrying actions are returned; the command
      // is surfaced verbatim so the caller (extractSymbol) can resolve it
      // through executeCommand. Resolution stays the CALLER's choice — this
      // layer never runs a command unprompted, and a command record without a
      // string `command` field (the organize-imports fixtures pin this shape)
      // is still skipped honestly.
      const actions = Array.isArray(result) ? result : []
      const normalized: Array<{
        title: string
        changesByUri: LspWorkspaceEditChanges
        command?: { command: string; arguments?: unknown[] }
      }> = []
      for (const action of actions) {
        if (!isRecord(action)) continue
        const edit = action['edit']
        const rawCommand = action['command']
        const command =
          isRecord(rawCommand) && typeof rawCommand['command'] === 'string'
            ? {
                command: rawCommand['command'],
                ...(Array.isArray(rawCommand['arguments'])
                  ? { arguments: rawCommand['arguments'] as unknown[] }
                  : {}),
              }
            : undefined
        if (!isRecord(edit) && !command) continue
        normalized.push({
          title:
            typeof action['title'] === 'string'
              ? action['title']
              : '(untitled action)',
          changesByUri: isRecord(edit)
            ? normalizeWorkspaceEdit(edit).changesByUri
            : {},
          ...(command ? { command } : {}),
        })
      }
      return normalized
    },
    executeCommand: async (
      { filePath, command, arguments: commandArguments },
      executionContext,
    ) => {
      const result = await withServer<unknown>(
        filePath,
        'workspace/executeCommand',
        {
          command,
          ...(commandArguments !== undefined
            ? { arguments: commandArguments }
            : {}),
        },
        executionContext,
      )
      // The raw reply is normalized exactly once, here. null / primitives /
      // non-record replies normalize to an EMPTY edit (many servers
      // acknowledge with null or { applied: true } after applying through
      // their own channel) — never an error for those.
      const normalizedEdit = normalizeWorkspaceEdit(result)
      return {
        changesByUri: normalizedEdit.changesByUri,
        createdUris: normalizedEdit.createdUris,
      }
    },
    hover: ({ filePath, position }, executionContext) =>
      withServer<LspHover>(
        filePath,
        'textDocument/hover',
        positionParams(filePath, position),
        executionContext,
      ),
    documentSymbol: ({ filePath }, executionContext) =>
      withServer<LspDocumentSymbol[]>(
        filePath,
        'textDocument/documentSymbol',
        {
          textDocument: { uri: filePathToUri(filePath) },
        },
        executionContext,
      ),
    // workspace/symbol is issued against an already-warm server. When a
    // `filePath` context is provided, the language is derived from its
    // extension via the registry mapping and the query is routed to THAT
    // language's warm server; without a filePath the most-recently-warm
    // server answers. The `query` text is NOT a file path, so the warm
    // server entry is selected directly (never via `withServer` or
    // `acquire`, which would misclassify the server map key as a file path
    // and throw 'unsupported-language'). This keeps workspace/symbol a true
    // warm-server query (per P3-T2) that never cold-starts a server just to
    // answer a symbol search: when no language can be determined or no
    // server for it is warm, the query degrades to the same unavailable
    // result (null) as the context-free path. A server that lacks
    // workspace/symbol support resolves to an empty result rather than
    // throwing.
    workspaceSymbol: async (query, filePath, executionContext) => {
      if (filePath !== undefined) {
        let languageId: SupportedLanguageId
        try {
          languageId = resolveSourceLanguage(filePath).profileId
        } catch {
          // No language can be determined from the query context: degrade
          // to the existing unavailable result instead of throwing.
          return null
        }
        const entry = latestWarmEntry(languageId)
        if (!entry) return null
        return requestWorkspaceSymbols(entry, query, executionContext)
      }
      const entry = await raceAbort(
        warmEntryForWorkspaceSymbol(),
        executionContext?.signal,
      )
      if (!entry) return null
      return requestWorkspaceSymbols(entry, query, executionContext)
    },
    async syncFile({ filePath, version: proposedVersion, text, open, close }, executionContext) {
      const entry = await raceAbort(
        acquire(filePath, executionContext),
        executionContext?.signal,
      )
      const uri = filePathToUri(filePath)
      if (close) {
        await withResourceUse(
          entry,
          executionContext,
          'textDocument/didClose',
          { uri },
          () => entry.connection.didClose(uri),
        )
        return
      }
      await syncDocument(entry, { filePath, version: proposedVersion, text }, executionContext, open)
    },
    warmServerCount: () => servers.size,
    async dispose() {
      disposed = true
      for (const [, entry] of servers) {
        // Stopping the connection is sufficient for a restart still in
        // flight: `entry.connection` is the pending generation, whose start
        // refuses to spawn after admission once stopRequested is set, and the
        // backoff path checks `disposed`. Awaiting `entry.restarting` here
        // would instead block dispose on an admission it is meant to cancel.
        await entry.connection.stop()
      }
      servers.clear()
      emit({ kind: 'disposed' })
    },
  }
}

export type { ChildProcess as LspChildProcess }
