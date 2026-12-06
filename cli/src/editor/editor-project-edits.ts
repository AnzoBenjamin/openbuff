import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { EditorBuffer, type EditorEdit } from './editor-buffer'
import { EditorTabs, type EditorTab } from './editor-tabs'
import type { EditorLifecycle, EditorRegistration, EditorTrackedState } from './editor-lifecycle'
import type { createEditorPersistence } from './editor-persistence'
import { prepareWorkspaceEdits, type WorkspaceEditDocument, type WorkspaceEditSlotSource } from './editor-workspace-edits'
import { createScopedWorkspaceFiles, workspacePathInScope, workspaceScopeOf } from '../workspace/workspace-scope'
import { sameWorkspaceMutationBasis, type WorkspaceFilesPort, type WorkspaceFileSnapshot } from '../workspace/workspace-files'

export type ProjectEditDocument = Readonly<{ path: string; count: number; before: string; after: string }>
export type ProjectEditResult = { ok: true; paths: string[] } | { ok: false; reason: string }
export type ProjectEditPreview = Readonly<{
  documents: readonly ProjectEditDocument[]
  count: number
  /** Disk checks await; the final live-slot/version checks and commits do not. */
  apply(signal?: AbortSignal, isActive?: () => boolean): Promise<ProjectEditResult>
}>
export type ProjectEditPreparation = { ok: true; preview: ProjectEditPreview } | { ok: false; reason: string }
export type ProjectEditRecovery = {
  persistence: Pick<ReturnType<typeof createEditorPersistence>, 'save'>
  lifecycle?: EditorLifecycle
}
type Context = { files: WorkspaceFilesPort; tabs: EditorTabs; recovery?: ProjectEditRecovery; signal?: AbortSignal }
type Candidate = { snapshot: WorkspaceFileSnapshot; buffer: EditorBuffer; tab?: EditorTab; version: number }
const MAX_FILES = 10000, MAX_BYTES = 32 * 1024 * 1024, MAX_MATCHES = 10000
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)
function refuse(message: string): never { throw new Error(message) }
const check = (signal?: AbortSignal) => signal?.throwIfAborted()
const validPath = (value: string) => value.length > 0 && value.length <= 4096 &&
  !value.includes('\\') && !value.includes('\0') && !value.includes(':') &&
  !value.startsWith('/') && !value.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')
const scopedContext = (input: Context): Context => ({ ...input,
  files: workspaceScopeOf(input.files) ? input.files : createScopedWorkspaceFiles(input.files) })
const complete = (s: WorkspaceFileSnapshot, p: string) => {
  if (s.path !== p || s.kind !== 'text' || s.truncated || s.byteLength !== Buffer.byteLength(s.text) || s.byteLength > 256 * 1024)
    refuse(`${p}: partial/truncated or unsupported document; replacement refused.`)
}
const sameDisk = (a: WorkspaceFileSnapshot, b: WorkspaceFileSnapshot) =>
  a.path === b.path && a.kind === b.kind && !b.truncated && a.byteLength === b.byteLength &&
  a.text === b.text && a.revision === b.revision && a.fileVersion === b.fileVersion &&
  sameWorkspaceMutationBasis(a.mutationBasis, b.mutationBasis)

/** Adapter reads the Map anew on every lookup, including after close/reopen. */
export function editorTabsSlotSource(tabs: EditorTabs): WorkspaceEditSlotSource {
  return { get: p => {
    const tab = tabs.entries.get(p)
    return tab ? { buffer: tab.buffer, readOnly: tab.limited || !!tab.buffer.snapshot().conflict } : undefined
  } }
}

async function candidate(context: Context, p: string, observed?: WorkspaceFileSnapshot): Promise<Candidate> {
  if (!validPath(p)) refuse(`Outside workspace or invalid path: ${p}`)
  if (!await workspacePathInScope(context.files, p, context.signal)) refuse(`${p}: outside the selected workspace scope.`)
  check(context.signal)
  const tab = context.tabs.entries.get(p)
  if (tab?.limited || tab?.buffer.snapshot().conflict) refuse(`${p}: limited or conflicted live buffer is unsupported.`)
  const buffer = tab?.buffer
  const before = buffer?.snapshot()
  const snapshot = observed ?? await context.files.readFile(p, context.signal)
  check(context.signal)
  complete(snapshot, p)
  if (buffer) {
    const live = context.tabs.entries.get(p)
    if (live?.buffer !== buffer || live.limited || buffer.snapshot().version !== before!.version ||
      buffer.snapshot().baseText !== before!.baseText || snapshot.text !== before!.baseText ||
      hash(snapshot.text) !== before!.baseHash || (before!.mutationBasis &&
        !sameWorkspaceMutationBasis(before!.mutationBasis, snapshot.mutationBasis)))
      refuse(`${p}: disk or live buffer is stale; refresh/resolve before preview.`)
  }
  return { snapshot: Object.freeze({ ...snapshot }), buffer: buffer ?? new EditorBuffer({ path: p, text: snapshot.text,
    baseHash: hash(snapshot.text), mutationBasis: snapshot.mutationBasis }),
    tab, version: before?.version ?? 0 }
}

/** A pane registration wins if mounted; this one owns dirty retained tabs even
 * before the pane mounts and after it unmounts. Never save a detached tab. */
function retainedRegistration(tabs: EditorTabs, tab: EditorTab, admitted: WorkspaceFileSnapshot,
  persistence: ProjectEditRecovery['persistence'], lifecycle: EditorLifecycle): EditorRegistration & { isCurrent(): boolean } {
  const path = admitted.path, buffer = tab.buffer
  const isCurrent = () => tabs.entries.get(path) === tab && tab.buffer === buffer
  let saving = false
  return {
    isCurrent,
    snapshot: () => buffer.snapshot(),
    async save() {
      if (saving || !isCurrent() || tab.limited) return false
      const basis = buffer.snapshot()
      if (!basis.dirty) return true
      saving = true
      try {
        const expectedIdentity = basis.mutationBasis ?? admitted.mutationBasis
        const result = await persistence.save({ path, beforeHash: basis.baseHash, text: basis.text,
          ...(expectedIdentity ? { expectedIdentity } : {}) })
        if (result.status !== 'saved' || !isCurrent()) return false
        buffer.markSaved({ version: basis.version, text: basis.text, hash: result.revision, mutationBasis: result.mutationBasis })
        const byteLength = Buffer.byteLength(basis.text)
        tab.snapshot = { path, kind: 'text', text: basis.text, byteLength, truncated: false,
          revision: `sha256:${result.revision}:${byteLength}`, mutationBasis: result.mutationBasis }
        const saved = buffer.snapshot()
        if (saved.dirty) lifecycle.track(saved)
        return !saved.dirty
      } finally { saving = false }
    },
  }
}

function stage(context: Context, candidates: Candidate[], edits: EditorEdit[][]): ProjectEditPreview {
  if (!candidates.length) refuse('No changes: no matching text edits.')
  if (candidates.length > 32) refuse('Partial coverage: more than 32 affected documents; narrow the scope.')
  const pending = new Map(candidates.filter(c => !c.tab).map(({ snapshot, buffer }) => [snapshot.path, {
    buffer, snapshot, pinned: true, limited: false, scroll: 0, startLine: 1, nextOffset: snapshot.byteLength,
  } satisfies EditorTab]))
  const live = editorTabsSlotSource(context.tabs)
  const slots: WorkspaceEditSlotSource = { get: p => live.get(p) ?? (pending.has(p) ? { buffer: pending.get(p)!.buffer } : undefined) }
  const documents: WorkspaceEditDocument[] = candidates.map((c, i) => ({ path: c.snapshot.path,
    buffer: c.buffer, expectedVersion: c.version, edits: edits[i]! }))
  const plan = prepareWorkspaceEdits(documents, slots)
  if (!plan) refuse('Unsupported edits, stale versions, text/transaction budget, or undo capacity exceeded; nothing applied.')
  const current = () => {
    for (const c of candidates) {
      const tab = context.tabs.entries.get(c.snapshot.path)
      if (tab !== c.tab || (tab && tab.buffer !== c.buffer)) return false
    }
    return plan!.isCurrent()
  }
  if (!current()) refuse('Live buffer changed during preview; rebuild the preview.')
  if (context.tabs.entries.size + pending.size > 32) refuse('Retained tab capacity exceeded (32); close tabs first. No tabs were evicted.')
  let used = false
  return Object.freeze({
    documents: Object.freeze(plan!.documents.map((d, i) => Object.freeze({ path: d.path, before: d.before, after: d.after, count: edits[i]!.length }))),
    count: edits.reduce((sum, e) => sum + e.length, 0),
    async apply(signal?: AbortSignal, isActive?: () => boolean): Promise<ProjectEditResult> {
      try {
        check(signal)
        if (isActive && !isActive()) refuse('Input ownership changed; nothing applied.')
        if (used || !current()) refuse('Stale or already applied preview; rebuild before applying.')
        if (context.tabs.entries.size + pending.size > 32) refuse('Tab capacity changed; nothing applied and no tabs evicted.')
        const recovery = context.recovery, lifecycle = recovery?.lifecycle
        if (!lifecycle || !recovery) refuse('Durable batch recovery is unavailable; nothing applied.')
        try { await lifecycle.ready }
        catch (error) { refuse(`Recovery unavailable; nothing applied: ${reason(error)}`) }
        check(signal)
        if (isActive && !isActive()) refuse('Input ownership changed during recovery setup; nothing applied.')
        // All asynchronous I/O happens before the last live/version preflight.
        for (const c of candidates) {
          if (!await workspacePathInScope(context.files, c.snapshot.path, signal)) refuse(`${c.snapshot.path}: workspace scope changed; nothing applied.`)
          const disk = await context.files.readFile(c.snapshot.path, signal)
          check(signal)
          if (!sameDisk(c.snapshot, disk)) refuse(`${c.snapshot.path}: disk changed since preview; nothing applied.`)
        }
        check(signal)
        if (isActive && !isActive()) refuse('Input ownership changed during validation; nothing applied.')
        if (!current() || context.tabs.entries.size + pending.size > 32) refuse('Live buffers or capacity changed during disk validation; nothing applied.')
        const affected = candidates.map(c => c.tab ?? pending.get(c.snapshot.path)!)
        const registrations = new Map(candidates.map((c, index) => [c.snapshot.path,
          retainedRegistration(context.tabs, affected[index]!, c.snapshot, recovery.persistence, lifecycle)]))
        let journaled: readonly EditorTrackedState[] = []
        if (!plan!.apply(states => {
          try { lifecycle.journalBatch(states) }
          catch (error) { refuse(`Recovery journal failed; nothing applied: ${reason(error)}`) }
          journaled = states
        })) refuse('Live versions changed; nothing applied.')
        // The entire batch is durable. Publish ownership synchronously, without
        // calling EditorTabs.open (which could evict an unrelated preview).
        for (const [name, tab] of pending) context.tabs.entries.set(name, tab)
        for (const tab of affected) tab.pinned = true
        lifecycle.adoptBatch(journaled, registrations)
        used = true
        return { ok: true, paths: candidates.map(c => c.snapshot.path) }
      } catch (error) { return { ok: false, reason: signal?.aborted ? 'Cancelled; nothing applied.' : reason(error) } }
    },
  })
}

/** Literal, case-sensitive replacement over complete UTF-8 files and dirty live
 * buffers in the supplied shared listing/.gitignore scope. Any incomplete coverage fails closed.
 * Unopened documents are detached until apply; no disk writes or tab eviction. */
export async function prepareProjectReplacement(input: Context & { query: string; replacement: string }): Promise<ProjectEditPreparation> {
  try {
    const context = scopedContext(input)
    const { files, tabs, signal } = context
    const { query, replacement } = input
    check(signal)
    if (!query || query === replacement || Buffer.byteLength(query) > 256 * 1024 || Buffer.byteLength(replacement) > 1024 * 1024)
      refuse('Enter nonempty literal query and a different replacement within the text budget.')
    const paths = new Set<string>()
    for (const p of tabs.entries.keys()) if (await workspacePathInScope(files, p, signal)) paths.add(p)
    const stack = [{ path: '', offset: 0, revision: undefined as string | undefined }]
    const visited = new Set([''])
    while (stack.length) {
      check(signal)
      const item = stack.pop()!
      const listing = await files.listDirectory(item.path, signal, { offset: item.offset, limit: 256, revision: item.revision })
      check(signal)
      if (listing.nextOffset !== undefined) {
        if (listing.nextOffset <= item.offset || !listing.revision) refuse('Partial directory listing; replacement refused.')
        stack.push({ ...item, offset: listing.nextOffset, revision: listing.revision })
      } else if (listing.truncated) refuse('Partial/truncated directory listing; replacement refused.')
      for (const entry of listing.entries) {
        if (!validPath(entry.path)) refuse('Unsupported directory entry; replacement refused.')
        if (entry.kind === 'directory' && !visited.has(entry.path)) {
          visited.add(entry.path)
          if (visited.size > 2000) refuse('Partial coverage: directory budget exceeded.')
          stack.push({ path: entry.path, offset: 0, revision: undefined })
        } else if (entry.kind === 'file') paths.add(entry.path)
        if (paths.size > MAX_FILES) refuse('Partial coverage: file budget exceeded.')
      }
    }
    const selected: Candidate[] = [], edits: EditorEdit[][] = []
    let bytes = 0, matches = 0
    for (const p of paths) {
      check(signal)
      // Binary files are outside the explicit eligible text scope.
      const observed = await files.readFile(p, signal)
      check(signal)
      if (observed.kind === 'binary' && !tabs.entries.has(p)) continue
      const c = await candidate(context, p, observed)
      const text = c.buffer.snapshot().text
      bytes += Buffer.byteLength(text)
      if (bytes > MAX_BYTES) refuse('Partial coverage: text scan budget exceeded.')
      const found: EditorEdit[] = []
      let at = text.indexOf(query)
      while (at >= 0) {
        if (++matches > MAX_MATCHES) refuse('Partial coverage: match budget exceeded.')
        found.push({ start: at, end: at + query.length, text: replacement })
        at = text.indexOf(query, at + query.length)
      }
      if (found.length) { selected.push(c); edits.push(found) }
    }
    check(signal)
    return { ok: true, preview: stage(context, selected, edits) }
  } catch (error) { return { ok: false, reason: input.signal?.aborted ? 'Cancelled; no preview or changes applied.' : reason(error) } }
}

type Position = { line: number; character: number }
type TextEdit = { range: { start: Position; end: Position }; newText: string }
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** SDK must normalize negotiated server positions to UTF-16 before calling. */
function offset(text: string, position: Position): number {
  if (!record(position) || !Number.isSafeInteger(position.line) || !Number.isSafeInteger(position.character) || position.line < 0 || position.character < 0)
    return refuse('Invalid normalized UTF-16 position.')
  const lines = text.split(/\r\n|\r|\n/)
  if (position.line >= lines.length || position.character > lines[position.line]!.length) refuse('Range outside document.')
  let start = 0, line = 0
  for (const match of text.matchAll(/\r\n|\r|\n/g)) { if (line++ === position.line) break; start = match.index! + match[0].length }
  return start + position.character
}

/** Accept LSP changes or text-only documentChanges. Resource operations,
 * annotations and foreign URI schemes/scopes are refused, never dropped. */
export async function prepareSemanticWorkspaceEdits(input: Context & { root: string; edit: unknown }): Promise<ProjectEditPreparation> {
  try {
    const context = scopedContext(input)
    check(input.signal)
    const raw = input.edit
    if (!record(raw) || ('changes' in raw) === ('documentChanges' in raw) || 'changeAnnotations' in raw)
      refuse('Unsupported semantic WorkspaceEdit form or annotations.')
    const documents: { uri: string; version?: number | null; edits: unknown }[] = []
    if (record(raw!.changes)) {
      for (const [uri, edits] of Object.entries(raw!.changes)) documents.push({ uri, edits })
    } else if (Array.isArray(raw!.documentChanges)) {
      for (const entry of raw!.documentChanges) {
        if (!record(entry) || !record(entry.textDocument) || 'kind' in entry || typeof entry.textDocument.uri !== 'string')
          refuse('Resource operations or malformed document changes are unsupported.')
        const version = entry.textDocument.version
        if (version !== undefined && version !== null && (!Number.isSafeInteger(version) || (version as number) < 0)) refuse('Invalid semantic document version.')
        documents.push({ uri: entry.textDocument.uri, version: version as number | null | undefined, edits: entry.edits })
      }
    } else refuse('Malformed semantic document list.')
    if (!documents.length || documents.length > 32) refuse('Semantic document count must be 1–32.')
    const selected: Candidate[] = [], edits: EditorEdit[][] = [], seen = new Set<string>()
    for (const doc of documents) {
      const uri = new URL(doc.uri)
      if (uri.protocol !== 'file:' || uri.host || uri.search || uri.hash) refuse('Only local in-workspace file URIs are supported.')
      const p = path.relative(path.resolve(input.root), fileURLToPath(uri)).split(path.sep).join('/')
      if (!validPath(p) || seen.has(p)) refuse('Duplicate or outside-scope semantic document.')
      seen.add(p)
      const c = await candidate(context, p)
      if (doc.version !== undefined && doc.version !== null && doc.version !== c.version) refuse(`${p}: stale semantic document version.`)
      if (!Array.isArray(doc.edits) || !doc.edits.length || doc.edits.length > MAX_MATCHES) refuse('Unsupported semantic text edit list.')
      const text = c.buffer.snapshot().text
      const converted = (doc.edits as TextEdit[]).map((e) => {
        if (!record(e) || !record(e.range) || typeof e.newText !== 'string' || 'annotationId' in e) refuse('Unsupported semantic text edit.')
        return { start: offset(text, e.range.start), end: offset(text, e.range.end), text: e.newText }
      })
      selected.push(c); edits.push(converted)
    }
    check(input.signal)
    return { ok: true, preview: stage(context, selected, edits) }
  } catch (error) { return { ok: false, reason: input.signal?.aborted ? 'Cancelled; no changes applied.' : reason(error) } }
}
