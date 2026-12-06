import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { type EditorEdit } from './editor-buffer'
import { type EditorTabs } from './editor-tabs'
import { type WorkspaceEditDocument } from './editor-workspace-edits'

export type LanguageBasis = { path: string; text: string; version: number; offset?: number }
export type LanguageEditChoice = { label: string; path: string; expectedVersion: number; edits: EditorEdit[] }
export type LanguageLocation = { path: string; line: number; character: number; positionEncoding?: 'utf-8' }
export type LanguageDiagnostic = { message: string; line: number; character: number; severity?: number; code?: string | number; source?: string; start: number; end: number; expectedVersion: number }
export type LanguageWorkspaceChoice = { label: string; documents: WorkspaceEditDocument[] }
export type LanguageDocumentVersion = number | { version: number; bufferVersion: number; text: string }

const MAX_ITEMS = 256
const MAX_EDITS = 4096
const MAX_BYTES = 1024 * 1024
const encoder = new TextEncoder()
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const clean = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 8192)

function validText(text: string): boolean {
  if (text.length > MAX_BYTES || encoder.encode(text).length > MAX_BYTES) return false
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false
  }
  return true
}

/** Exact UTF-16 offset. CRLF and bare CR are line terminators, not columns. */
export function languagePositionOffset(text: string, position: unknown): number | undefined {
  if (!record(position) || !integer(position.line) || !integer(position.character)) return undefined
  let line = 0, start = 0
  for (let end = 0; end <= text.length; end++) {
    const unit = text.charCodeAt(end)
    if (end < text.length && unit !== 13 && unit !== 10) continue
    if (line === position.line) {
      if (position.character > end - start) return undefined
      const offset = start + position.character
      const char = text.charCodeAt(offset)
      if (offset < end && char >= 0xdc00 && char <= 0xdfff) return undefined
      return offset
    }
    if (unit === 13 && text.charCodeAt(end + 1) === 10) end++
    start = end + 1
    line++
  }
  return undefined
}

function rangeOffsets(raw: unknown, text: string): { start: number; end: number } | undefined {
  if (!record(raw) || raw.positionEncoding !== undefined && raw.positionEncoding !== 'utf-16') return undefined
  const start = languagePositionOffset(text, raw.start), end = languagePositionOffset(text, raw.end)
  return start !== undefined && end !== undefined && start <= end ? { start, end } : undefined
}

function offsets(raw: unknown, text: string): EditorEdit[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_EDITS || !validText(text)) return undefined
  let bytes = 0
  const edits: EditorEdit[] = []
  for (const item of raw) {
    if (!record(item) || typeof item.newText !== 'string' || !validText(item.newText) || 'annotationId' in item) return undefined
    const range = rangeOffsets(item.range, text)
    if (!range) return undefined
    bytes += 16 + encoder.encode(item.newText).length
    if (bytes > MAX_BYTES) return undefined
    edits.push({ ...range, text: item.newText })
  }
  edits.sort((a, b) => a.start - b.start || a.end - b.end)
  const graphemes = new Set<number>([0, text.length])
  for (const part of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) graphemes.add(part.index)
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!, previous = edits[i - 1]
    if (!graphemes.has(edit.start) || !graphemes.has(edit.end) || previous && (previous.end > edit.start || previous.start === edit.start)) return undefined
  }
  let after = '', current = 0
  for (const edit of edits) { after += text.slice(current, edit.start) + edit.text; current = edit.end }
  after += text.slice(current)
  return validText(after) ? edits : undefined
}

function validBasis(basis: LanguageBasis): boolean {
  return typeof basis.path === 'string' && !!basis.path && !basis.path.includes('\0') && integer(basis.version) && validText(basis.text)
}

/** Consume normalized backend completions. Plain label/string captures also
 * become exact cursor insertions. Snippet interpretation belongs to the backend:
 * raw snippet/command/default/insert-replace payloads are never guessed here. */
export function completionChoices(value: unknown, basis: LanguageBasis): LanguageEditChoice[] {
  if (!validBasis(basis)) return []
  const items = Array.isArray(value) ? value : record(value) && !value.itemDefaults ? value.items : []
  if (!Array.isArray(items)) return []
  let bytes = 0
  return items.slice(0, MAX_ITEMS).flatMap((raw): LanguageEditChoice[] => {
    const item = typeof raw === 'string' ? { label: raw } : raw
    if (!record(item) || typeof item.label !== 'string' || item.insertTextFormat === 2 || item.insertTextMode === 2) return []
    let edits: EditorEdit[] | undefined
    if (item.edits !== undefined) edits = offsets(item.edits, basis.text)
    else if (item.textEdit !== undefined) {
      if (item.additionalTextEdits !== undefined && !Array.isArray(item.additionalTextEdits)) return []
      edits = offsets([item.textEdit, ...(item.additionalTextEdits as unknown[] ?? [])], basis.text)
    } else {
      const text = item.insertText ?? item.label
      if (typeof text !== 'string' || !integer(basis.offset) || basis.offset > basis.text.length) return []
      const before = basis.text.slice(0, basis.offset).split(/\r\n|\r|\n/)
      const position = { line: before.length - 1, character: before.at(-1)!.length }
      edits = offsets([{ range: { start: position, end: position }, newText: text }], basis.text)
    }
    if (!edits) return []
    bytes += edits.reduce((n, edit) => n + 16 + encoder.encode(edit.text).length, 0)
    if (bytes > MAX_BYTES) return []
    return [{ label: clean(item.label), path: basis.path, expectedVersion: basis.version, edits }]
  })
}

export function formatChoice(value: unknown, basis: LanguageBasis): LanguageEditChoice | undefined {
  if (!validBasis(basis)) return undefined
  const edits = offsets(value, basis.text)
  return edits ? { label: 'Format', path: basis.path, expectedVersion: basis.version, edits } : undefined
}

function relativeUri(uri: unknown, root: string): string | undefined {
  if (typeof uri !== 'string' || uri.includes('\0') || uri.length > 16384) return undefined
  try {
    const parsed = new URL(uri)
    if (parsed.protocol !== 'file:' || parsed.search || parsed.hash) return undefined
    const file = fileURLToPath(parsed), relative = path.relative(path.resolve(root), file)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || relative.includes('\0')) return undefined
    return relative.split(path.sep).join('/')
  } catch { return undefined }
}

/** Location and LocationLink targets; no file reads, startup or implicit open.
 * Columns stay tagged when the target has not been captured for UTF-8 conversion. */
export function languageLocations(value: unknown, root: string): LanguageLocation[] {
  const raw = Array.isArray(value) ? value : value == null ? [] : [value]
  const seen = new Set<string>()
  return raw.slice(0, MAX_ITEMS).flatMap((item): LanguageLocation[] => {
    if (!record(item)) return []
    const target = relativeUri(item.targetUri ?? item.uri, root)
    const range = item.targetSelectionRange ?? item.targetRange ?? item.range
    if (!target || !record(range) || !record(range.start) || !record(range.end) || !integer(range.start.line) || !integer(range.start.character) ||
        !integer(range.end.line) || !integer(range.end.character) || range.end.line < range.start.line ||
        range.end.line === range.start.line && range.end.character < range.start.character) return []
    const key = `${target}:${range.start.line}:${range.start.character}`
    if (seen.has(key)) return []
    seen.add(key)
    return [{ path: target, line: range.start.line + 1, character: range.start.character,
      ...(range.positionEncoding === 'utf-8' ? { positionEncoding: 'utf-8' as const } : {}) }]
  })
}

export function languageDiagnostics(value: unknown, basis: LanguageBasis): LanguageDiagnostic[] {
  if (!validBasis(basis)) return []
  const items = Array.isArray(value) ? value : record(value) ? value.items : undefined
  if (!Array.isArray(items)) return []
  return items.slice(0, MAX_ITEMS).flatMap((item): LanguageDiagnostic[] => {
    if (!record(item) || typeof item.message !== 'string') return []
    const range = rangeOffsets(item.range, basis.text)
    if (!range || !record(item.range) || !record(item.range.start)) return []
    return [{ ...range, expectedVersion: basis.version, message: clean(item.message),
      line: Number(item.range.start.line) + 1, character: Number(item.range.start.character),
      ...(typeof item.severity === 'number' && item.severity >= 1 && item.severity <= 4 ? { severity: item.severity } : {}),
      ...(typeof item.code === 'string' || typeof item.code === 'number' ? { code: typeof item.code === 'string' ? clean(item.code) : item.code } : {}),
      ...(typeof item.source === 'string' ? { source: clean(item.source) } : {}),
    }]
  })
}

/** Only retained complete editable buffers can participate. Transport versions
 * optionally map to live buffer versions. Supply snapshot entries rather than
 * numbers when transport versions differ: `{ version, bufferVersion, text }`
 * rejects edits made while awaiting the response. Numeric entries require the
 * caller to perform the equivalent request-time exact-buffer guard.
 * No file load, server command or disk write occurs at this boundary. */
export function renameChoice(value: unknown, root: string, tabs: EditorTabs, versions?: ReadonlyMap<string, LanguageDocumentVersion>): LanguageWorkspaceChoice | undefined {
  if (!record(value) || !Array.isArray(value.documents) || !value.documents.length || value.documents.length > 32) return undefined
  let bytes = 0
  const seen = new Set<string>(), documents: WorkspaceEditDocument[] = []
  for (const item of value.documents) {
    if (!record(item) || !integer(item.version)) return undefined
    const target = relativeUri(item.uri, root)
    if (!target || seen.has(target)) return undefined
    seen.add(target)
    const tab = tabs.entries.get(target)
    if (!tab || tab.limited) return undefined
    const basis = tab.buffer.snapshot()
    const synchronized = versions?.get(target)
    if (item.version !== (typeof synchronized === 'object' ? synchronized.version : synchronized ?? basis.version)) return undefined
    if (typeof synchronized === 'object' && (synchronized.bufferVersion !== basis.version || synchronized.text !== basis.text)) return undefined
    const edits = offsets(item.edits, basis.text)
    if (!edits) return undefined
    bytes += edits.reduce((n, edit) => n + 16 + encoder.encode(edit.text).length, 0)
    if (bytes > MAX_BYTES) return undefined
    documents.push({ path: target, get buffer() { return tabs.entries.get(target)?.buffer },
      get readOnly() { const live = tabs.entries.get(target); return !live || live.limited },
      expectedVersion: basis.version, edits })
  }
  return { label: 'Rename', documents }
}

export function codeActionChoices(value: unknown, root: string, tabs: EditorTabs, versions?: ReadonlyMap<string, LanguageDocumentVersion>): LanguageWorkspaceChoice[] {
  if (!Array.isArray(value)) return []
  let bytes = 0
  return value.slice(0, MAX_ITEMS).flatMap((item): LanguageWorkspaceChoice[] => {
    if (!record(item) || typeof item.title !== 'string' || item.unavailable || item.disabled || item.command) return []
    const proposal = renameChoice(item.edit, root, tabs, versions)
    if (!proposal) return []
    bytes += proposal.documents.reduce((n, doc) => n + doc.edits.reduce((sum, edit) => sum + 16 + encoder.encode(edit.text).length, 0), 0)
    return bytes <= MAX_BYTES ? [{ ...proposal, label: clean(item.title) }] : []
  })
}
