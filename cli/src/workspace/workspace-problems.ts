import path from 'node:path'
import { hasWin32AliasedSegment, normalizePathSpelling } from '@codebuff/common/util/project-path-containment'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { getToolOutputValues } from '../utils/tool-result-normalizer'

import type { VerificationResult } from '@codebuff/common/types/toolchain-verification'
import type { WorkspaceExtensionDiagnostic } from './workspace-extensions'
import type { LanguageDiagnostic } from '../editor/editor-language-actions'
import type { ChatMessage, ContentBlock, ToolContentBlock } from '../types/chat'

export type WorkspaceProblemSeverity = 'error' | 'warning' | 'info' | 'hint' | 'unknown'
export type WorkspaceProblemSource = 'editor' | 'agent' | 'task' | 'extension' | 'verification'
export type WorkspaceProblemLocation = Readonly<{ path: string; line: number }>
export type WorkspaceProblem = Readonly<{
  message: string; severity: WorkspaceProblemSeverity
  path?: string; line?: number; column?: number; code?: string; producer?: string
}>
export type WorkspaceProblemBatch = Readonly<{
  id: string; source: WorkspaceProblemSource; receipt: string; revision?: string | number
  freshness: 'live' | 'stale' | 'captured'; limited: boolean; diagnostics: readonly WorkspaceProblem[]
}>
export type WorkspaceProblemsSnapshot = Readonly<{ batches: readonly WorkspaceProblemBatch[]; limited: boolean }>
export type EditorProblemPublication = { publish(items: readonly LanguageDiagnostic[], limited?: boolean): boolean; retire(): void }
type EditorEvidence = {
  revision: number; owner?: symbol; current?: () => boolean; batch?: WorkspaceProblemBatch
}

const MAX_ITEMS = 64, MAX_EDITORS = 32, MAX_TASKS = 12, MAX_AGENT_BATCHES = 24
const MAX_MESSAGES = 48, MAX_BLOCKS = 256, MAX_HOOKS = 24
const MAX_TASK_CHARS = 128 * 1024, MAX_TASK_LINES = 2048
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const positive = (value: unknown): value is number => integer(value) && value > 0
const unsafe = /[\p{Cc}\p{Cf}]/u
const label = (value: unknown, max = 2048) => typeof value === 'string' ? value.slice(0, max).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || undefined : undefined
const token = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 256 && !unsafe.test(value) ? value : undefined
const revisionOf = (value: unknown) => integer(value) ? value : token(value)
const severity = (value: unknown): WorkspaceProblemSeverity =>
  value === 'error' || value === 'warning' || value === 'info' || value === 'hint' ? value : 'unknown'

function relativeTo(root: string, absolute: string) {
  const relative = path.relative(root, absolute)
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? undefined : relative
}
function pathSpelling(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.trim() === value && !unsafe.test(value) &&
    !normalizePathSpelling(value).hasTraversalSegment && (process.platform === 'win32'
      ? !/^[\\/](?![\\/])/.test(value) && !/^[a-z]:(?![\\/])/i.test(value)
      : !value.includes('\\') && !value.startsWith('//'))
}
function workspaceDirectory(root: string, name: unknown, allowRelative = false) {
  if (!pathSpelling(name) || !path.isAbsolute(name) && (!allowRelative || name.includes(':'))) return undefined
  const absolute = path.resolve(root, name)
  return relativeTo(root, absolute) === undefined ? undefined : absolute
}
/** Lexical coordinates only. The Files port remains responsible for physical admission. */
function workspacePath(root: string, name: unknown, cwd?: string) {
  if (!pathSpelling(name) || /[<>|?*]/u.test(name) || /[\\/]$/.test(name) ||
    (!path.isAbsolute(name) && (!cwd || name.includes(':')))) return undefined
  const absolute = path.resolve(cwd ?? root, name), relative = relativeTo(root, absolute)?.split(path.sep).join('/')
  if (!relative || relative.includes(':') || relative.split('/').some(part => part.toLowerCase() === '.git') ||
    (process.platform === 'win32' && hasWin32AliasedSegment(relative)) ||
    isMandatorySensitiveReadPath(relative) || isMandatorySensitiveReadPath(absolute)) return undefined
  return relative
}

function createBatch(batch: Omit<WorkspaceProblemBatch, 'diagnostics'>, rows: WorkspaceProblem[]): WorkspaceProblemBatch {
  return Object.freeze({ ...batch, diagnostics: Object.freeze(rows.map(row => Object.freeze(row))) })
}
const locationTickets = new WeakMap<WorkspaceProblemLocation, { store: WorkspaceProblems; batch: WorkspaceProblemBatch }>()
/** Distinguish a guarded editor jump from an ordinary path/line citation. */
export const isWorkspaceProblemLocation = (location: WorkspaceProblemLocation) => locationTickets.has(location)

/** Exact, producer-owned observations for one worktree and its current Chat. No file or provider I/O. */
export class WorkspaceProblems {
  readonly root: string
  private readonly editors = new Map<string, EditorEvidence>()
  private readonly tasks = new Map<string, WorkspaceProblemBatch>()
  private readonly extensions = new Map<string, WorkspaceProblemBatch>()
  private readonly verifications = new Map<string, WorkspaceProblemBatch>()
  private agents = new Map<string, WorkspaceProblemBatch>()
  private readonly listeners = new Set<() => void>()
  private discarded = false
  private agentLimited = false
  private snapshot: WorkspaceProblemsSnapshot = Object.freeze({ batches: Object.freeze([]), limited: false })

  constructor(root: string) { this.root = path.resolve(root) }
  matchesRoot(root: string): boolean { return path.relative(this.root, path.resolve(root)) === '' }
  getSnapshot = (): WorkspaceProblemsSnapshot => this.snapshot
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  isRetained(batch: WorkspaceProblemBatch): boolean { return this.snapshot.batches.includes(batch) }

  private update() {
    const batches = [...[...this.editors.values()].flatMap(entry => entry.batch ? [entry.batch] : []),
      ...this.agents.values(), ...this.tasks.values(), ...this.extensions.values(), ...this.verifications.values()]
    const limited = this.discarded || this.agentLimited || batches.some(batch => batch.limited)
    if (limited === this.snapshot.limited && batches.length === this.snapshot.batches.length &&
        batches.every((batch, i) => batch === this.snapshot.batches[i])) return
    this.snapshot = Object.freeze({ batches: Object.freeze(batches), limited })
    for (const listener of this.listeners) listener()
  }

  observeExtension(id: string, items: readonly WorkspaceExtensionDiagnostic[]) {
    const rows = items.slice(0, MAX_ITEMS).map(item => ({
      path: workspacePath(this.root, item.path, this.root), line: item.line,
      message: label(item.message) ?? 'No message', severity: severity(item.severity), producer: id,
    }))
    if (!this.extensions.has(id) && this.extensions.size >= 32) {
      this.extensions.delete(this.extensions.keys().next().value!)
      this.discarded = true
    }
    this.extensions.set(id, createBatch({ id: 'extension:' + id, source: 'extension', receipt: id,
      freshness: 'captured', limited: items.length > MAX_ITEMS }, rows))
    this.update()
  }

  /**
   * TV-05c read-only projection of a VerificationResult into WorkspaceProblems.
   * Preserves freshness/stale/revoked/dismissed states and enforces workspace path
   * containment. Never launches checks or grants apply/write authority.
   */
  observeVerificationResult(input: {
    result: VerificationResult
    currentManifestHash?: string
    revoked?: boolean
    dismissed?: boolean
  }): void {
    const { result, currentManifestHash, revoked, dismissed } = input
    const id = `verification:${result.resultId}`
    if (dismissed) {
      if (this.verifications.delete(id)) this.update()
      return
    }
    const manifestMatches =
      currentManifestHash === undefined ||
      currentManifestHash === result.inputManifestHash
    const isFreshLive =
      !revoked && result.freshness === 'fresh' && manifestMatches
    const freshness: WorkspaceProblemBatch['freshness'] = isFreshLive
      ? 'live'
      : revoked || result.freshness === 'stale' || !manifestMatches
        ? 'stale'
        : 'captured'

    const rows: WorkspaceProblem[] = []
    let limited = false
    if (result.payload.kind === 'diagnostics') {
      limited = result.payload.truncated || result.payload.items.length > MAX_ITEMS
      for (const item of result.payload.items.slice(0, MAX_ITEMS)) {
        const file = item.file ? workspacePath(this.root, item.file, this.root) : undefined
        if (item.file && !file) continue
        rows.push({
          path: file,
          line: file && positive(item.line) ? item.line : undefined,
          column: file && positive(item.column) ? item.column : undefined,
          message: label(item.message) ?? 'Verification diagnostic',
          severity: severity(item.severity),
          code: label(item.code, 128),
          producer: label(result.adapterId, 128),
        })
      }
    } else if (result.payload.kind === 'executed-cases') {
      if (result.payload.failedCases > 0 || result.payload.skippedCases > 0) {
        const parts: string[] = []
        if (result.payload.failedCases > 0) parts.push(`${result.payload.failedCases} failed`)
        if (result.payload.skippedCases > 0) parts.push(`${result.payload.skippedCases} skipped`)
        const caseSuffix = result.payload.caseIds?.length
          ? ` (${result.payload.caseIds.slice(0, 5).join(', ')})`
          : ''
        rows.push({
          message:
            label(
              `Verification cases: ${parts.join(', ')} of ${result.payload.executedCases}/${result.payload.requiredCases}${caseSuffix}`,
            ) ?? 'Verification executed cases did not pass',
          severity: result.payload.failedCases > 0 ? 'error' : 'warning',
          producer: label(result.adapterId, 128),
        })
      }
    } else if (result.payload.kind === 'compatibility') {
      limited = result.payload.breakingChanges.length > MAX_ITEMS
      for (const change of result.payload.breakingChanges.slice(0, MAX_ITEMS)) {
        const consumer = change.consumer ? ` [${change.consumer}]` : ''
        rows.push({
          message:
            label(`${change.symbol}${consumer}: ${change.reason}`) ??
            'Breaking compatibility change',
          severity: 'error',
          producer: label(result.adapterId, 128),
        })
      }
    }

    if (!this.verifications.has(id) && this.verifications.size >= 32) {
      this.verifications.delete(this.verifications.keys().next().value!)
      this.discarded = true
    }
    this.verifications.set(
      id,
      createBatch(
        {
          id,
          source: 'verification',
          receipt: result.resultId,
          revision: token(result.inputManifestHash.slice(0, 12)),
          freshness,
          limited,
        },
        rows,
      ),
    )
    this.update()
  }

  private stale(entry: EditorEvidence) {
    entry.current = undefined
    if (entry.batch?.freshness === 'live') entry.batch = Object.freeze({ ...entry.batch, freshness: 'stale' })
  }
  private isCurrent(entry: EditorEvidence): boolean {
    try { if (entry.current?.()) return true } catch { /* unavailable buffer is not a fallback */ }
    this.stale(entry)
    return false
  }
  refreshEditor(): void {
    for (const entry of this.editors.values()) if (entry.current) this.isCurrent(entry)
    this.update()
  }

  /** One attempt lease per document. Beginning a new request immediately preempts the previous proof. */
  beginEditor(input: { path: string; revision: number; bufferVersion: number; owner?: symbol; isCurrent(): boolean }): EditorProblemPublication | undefined {
    const file = workspacePath(this.root, input.path, this.root)
    if (!file || file !== input.path || !integer(input.revision) || !integer(input.bufferVersion)) return undefined
    const previous = this.editors.get(file)
    if (previous && previous.owner === input.owner && previous.revision > input.revision) return undefined
    const entry: EditorEvidence = { revision: input.revision, owner: input.owner, current: input.isCurrent }
    if (!this.isCurrent(entry)) return undefined
    if (previous) { this.stale(previous); entry.batch = previous.batch; this.editors.delete(file) }
    if (this.editors.size >= MAX_EDITORS) {
      const oldest = this.editors.keys().next().value!
      this.stale(this.editors.get(oldest)!)
      this.editors.delete(oldest); this.discarded = true
    }
    this.editors.set(file, entry)
    this.update()
    const { bufferVersion } = input
    let published = false
    return {
      publish: (items, limited = false) => {
        if (published || this.editors.get(file) !== entry || !this.isCurrent(entry)) { this.update(); return false }
        const rows: WorkspaceProblem[] = []
        for (const item of items.slice(0, MAX_ITEMS)) {
          if (item.expectedVersion !== bufferVersion) return false
          const message = label(item.message)
          if (!message || !positive(item.line) || !integer(item.character) || item.character >= Number.MAX_SAFE_INTEGER) continue
          rows.push({ path: file, line: item.line, column: item.character + 1, message,
            severity: severity(['', 'error', 'warning', 'info', 'hint'][item.severity ?? 0]),
            code: label(typeof item.code === 'number' ? String(item.code) : item.code, 128), producer: label(item.source, 128) })
        }
        published = true
        entry.batch = createBatch({ id: JSON.stringify(['editor', file]), source: 'editor', receipt: `LSP reply · buffer v${bufferVersion}`,
          revision: entry.revision, freshness: 'live', limited: limited || items.length > MAX_ITEMS }, rows)
        this.update()
        return true
      },
      retire: () => { if (this.editors.get(file) === entry) { this.stale(entry); this.update() } },
    }
  }

  private currentEditor(file: string, batch: WorkspaceProblemBatch): boolean {
    const entry = this.editors.get(file)
    if (batch.freshness !== 'live' || !entry || entry.batch !== batch) return false
    if (this.isCurrent(entry)) return true
    this.update()
    return false
  }
  editorLocation(batch: WorkspaceProblemBatch, row: WorkspaceProblem): WorkspaceProblemLocation | undefined {
    if (!row.path || row.line === undefined || !batch.diagnostics.includes(row) || !this.currentEditor(row.path, batch)) return undefined
    const location = Object.freeze({ path: row.path, line: row.line })
    locationTickets.set(location, { store: this, batch })
    return location
  }
  canOpenEditor(location: WorkspaceProblemLocation): boolean {
    const ticket = locationTickets.get(location)
    return ticket?.store === this && this.currentEditor(location.path, ticket.batch)
  }

  /** Explicit capture only. Relative paths require a trusted working directory for this output. */
  observeTaskOutput(input: { id: string; revision: string | number; text: string; truncated: boolean; cwd?: string }): number {
    const { revision, text, truncated } = input
    if (!token(input.id) || revisionOf(revision) === undefined || typeof text !== 'string') return 0
    const id = JSON.stringify(['task', input.id]), previous = this.tasks.get(id)
    if (previous?.revision === revision) return previous.diagnostics.length
    if (typeof previous?.revision === 'number' && typeof revision === 'number' && revision < previous.revision) return 0
    const cwd = workspaceDirectory(this.root, input.cwd)
    if (input.cwd !== undefined && !cwd) return 0
    let limited = truncated || text.length > MAX_TASK_CHARS
    const lines = text.slice(0, MAX_TASK_CHARS).split(/\r?\n/)
    // A limited reader can cut either edge; never parse a possible fragment.
    const start = truncated ? 1 : 0, end = lines.length - (limited ? 1 : 0)
    limited ||= end > MAX_TASK_LINES
    const rows: WorkspaceProblem[] = [], seen = new Set<string>()
    for (let i = start; i < Math.min(end, MAX_TASK_LINES); i++) {
      const row = taskDiagnostic(this.root, cwd, lines[i]!)
      if (!row) continue
      const key = JSON.stringify(row)
      if (seen.has(key)) continue
      if (rows.length >= MAX_ITEMS) { limited = true; break }
      seen.add(key); rows.push(row)
    }
    this.tasks.delete(id)
    if (this.tasks.size >= MAX_TASKS) { this.tasks.delete(this.tasks.keys().next().value!); this.discarded = true }
    this.tasks.set(id, createBatch({ id, source: 'task', receipt: input.id, revision, freshness: 'captured', limited }, rows))
    this.update()
    return rows.length
  }

  /** Observe only bounded, recognized data from messages in this Chat, never prose or tool stdout. */
  observeMessages(messages: readonly ChatMessage[]): void {
    const next = new Map<string, WorkspaceProblemBatch>()
    let limited = messages.length > MAX_MESSAGES, remaining = MAX_BLOCKS
    const add = (batch: WorkspaceProblemBatch) => {
      if (next.has(batch.id)) return
      if (next.size === MAX_AGENT_BATCHES) { limited = true; return }
      const previous = this.agents.get(batch.id)
      next.set(batch.id, previous && JSON.stringify(previous) === JSON.stringify(batch) ? previous : batch)
    }
    const visit = (blocks: readonly ContentBlock[], scope: string[], depth: number) => {
      if (depth >= 6) { limited ||= blocks.length > 0; return }
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (remaining <= 0 || next.size === MAX_AGENT_BATCHES) { limited = true; return }
        remaining--
        const block = blocks[i]
        if (block?.type === 'agent' && token(block.agentId) && Array.isArray(block.blocks)) {
          visit(block.blocks, [...scope, block.agentId], depth + 1)
        } else if (block?.type === 'tool' && token(block.toolCallId) &&
            (block.toolName === 'run_targeted_validation' || block.toolName === 'run_file_change_hooks')) {
          const id = JSON.stringify(['agent', ...scope, block.toolName, block.toolCallId])
          const batch = toolDiagnostics(this.root, id, block)
          if (batch) add(batch)
        }
      }
    }
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - MAX_MESSAGES); i--) {
      if (remaining <= 0 || next.size === MAX_AGENT_BATCHES) { limited = true; break }
      const message = messages[i]
      if (!message || message.variant === 'user' || !token(message.id)) continue
      const outcome = message.runOutcome, cause = outcome?.cause
      const description = cause?.origin === 'provider' ? label(cause.message) : undefined
      if (description && outcome && !['completed', 'paused', 'cancelled'].includes(outcome.termination)) {
        const id = JSON.stringify(['agent', message.id, 'provider'])
        add(createBatch({ id, source: 'agent', receipt: message.id, revision: token(message.timestamp), freshness: 'captured', limited: false },
          [{ message: description, severity: 'error', code: label(cause?.code, 128), producer: 'Provider' }]))
      }
      if (Array.isArray(message.blocks)) visit(message.blocks, [message.id], 0)
    }
    this.agents = next; this.agentLimited = limited
    this.update()
  }
}

// Deliberately narrow: terminal text is never parsed as JSON or treated as a proof.
// Ignore logger prefixes/paths with ambiguous whitespace, and require anchored compiler syntax.
const fileToken = /^((?:[A-Za-z]:[\\/])?[\p{L}\p{M}\p{N}._@+/\\-]+)(?:\(([1-9]\d*),([1-9]\d*)\)|:([1-9]\d*)(?::([1-9]\d*))?):\s+(fatal error|error|warning|note|info|hint)(?: ([A-Za-z]+\d+))?:\s+(\S.*)$/iu
function taskDiagnostic(root: string, cwd: string | undefined, value: string): WorkspaceProblem | undefined {
  if (value.length > 4096) return undefined
  const match = fileToken.exec(value.replace(/\x1b\[[\d;]*m/g, ''))
  if (!match) return undefined
  const file = workspacePath(root, match[1], cwd), line = Number(match[2] ?? match[4]), column = Number(match[3] ?? match[5])
  const kind = match[6]!.toLowerCase(), message = label(match[8])
  if (!file || !positive(line) || (match[3] !== undefined || match[5] !== undefined) && !positive(column) || !message) return undefined
  return { path: file, line, ...(positive(column) ? { column } : {}), severity: severity(kind === 'fatal error' ? 'error' : kind === 'note' ? 'info' : kind),
    message, code: label(match[7], 128), producer: 'Compiler output' }
}

function toolDiagnostics(root: string, id: string, block: ToolContentBlock): WorkspaceProblemBatch | undefined {
  const targeted = block.toolName === 'run_targeted_validation'
  if (block.lifecycle === 'queued' || block.lifecycle === 'running') return undefined
  if (Array.isArray(block.outputRaw) && block.outputRaw.length > MAX_HOOKS) return undefined
  const values = getToolOutputValues(block.outputRaw), report = plain(values[0]) ? values[0] : undefined
  if (targeted && (report?.schemaVersion !== 1 || !Array.isArray(report.results))) return undefined
  const hooks: unknown[] = targeted ? report!.results as unknown[] : Array.isArray(values[0]) && values.length === 1 ? values[0] : values
  let limited = hooks.length > MAX_HOOKS, remaining = MAX_ITEMS
  const diagnostics: WorkspaceProblem[] = []
  for (const hook of hooks.slice(0, MAX_HOOKS)) {
    if (!plain(hook) || !token(hook.hookName)) continue
    const after = plain(hook.observations) && plain(hook.observations.after) ? hook.observations.after : undefined
    const rows = hook.hookName === 'diagnostic-delta' ? hook.newDiagnostics ?? after?.diagnostics : hook.diagnostics
    if (!Array.isArray(rows)) continue
    limited ||= rows.length > remaining || hook.truncated === true || (plain(after?.coverage) && after.coverage.status !== 'complete')
    const cwd = hook.validationRoot === undefined ? root : workspaceDirectory(root, hook.validationRoot, true)
    for (const row of rows.slice(0, remaining)) {
      remaining--
      if (!plain(row) || severity(row.severity) === 'unknown') continue
      const message = label(row.message), file = row.file == null ? undefined : workspacePath(root, row.file, cwd)
      if (!message || row.file != null && !file) continue
      const start = plain(row.range) && plain(row.range.start) ? row.range.start : undefined
      diagnostics.push({ message, severity: severity(row.severity), path: file,
        line: file && positive(start?.line) ? start.line : undefined, column: file && positive(start?.column) ? start.column : undefined,
        code: label(row.code, 128), producer: label(row.source, 128) ?? label(hook.hookName, 128) })
    }
  }
  return diagnostics.length || limited ? createBatch({ id, source: 'agent', receipt: block.toolCallId,
    revision: revisionOf(report?.workspaceRevision) ?? revisionOf(report?.snapshotId) ?? revisionOf(block.actionOutcome?.basis?.workspaceRevision),
    freshness: 'captured', limited }, diagnostics) : undefined
}
