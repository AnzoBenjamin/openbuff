import path from 'node:path'
import { getContentHash, getObservationContentHash } from '@codebuff/common/util/content-hash'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { createTextDocument, type OutputDocument } from '../utils/output-document'
import { findToolResultByKind, getToolOutputRecords } from '../utils/tool-result-normalizer'
import { capturedReviewLines } from './workspace-review-reanchor'
import { readWorkspaceLineWindow } from './workspace-lines'
import type { WorkspaceFilesPort } from './workspace-files'
import type { ChatMessage } from '../types/chat'

export type AnswerLocation = Readonly<{ path: string; line: number; endLine: number }>
type Answer = Pick<ChatMessage, 'content' | 'blocks'>
const MAX_LOCATIONS = 32, MAX_PROSE = 65_536, MAX_LINES = 120, MAX_EXCERPT = 16_384
const label = (location: AnswerLocation) => `${location.path}:${location.line}${location.endLine === location.line ? '' : `–${location.endLine}`}`

/** Lexical matching only. Opening a path always uses the bound workspace port. */
function relativeName(input: string, root?: string) {
  if (!input || /[\p{Cc}\p{Cf}<>|?*#%]/u.test(input) || input.length > 1024) return
  const windows = !!root && /^[a-z]:[\\/]/i.test(root)
  const name = windows ? input.replaceAll('\\', '/') : input
  // A rooted Windows path without a drive is relative to the process's current drive.
  // A tilde in the trusted checkout root (e.g. RUNNER~1) is fine; validate the relative target below.
  if (name.includes('\\') || (windows && name.startsWith('/')) || name.startsWith('//') || name.split('/').some(segment => segment === '..' || segment.toLowerCase() === '.git')) return
  let relative = name.replace(/^\.\//, '')
  if (name.startsWith('/') || /^[a-z]:\//i.test(name)) {
    if (!root) return
    const paths = windows ? path.win32 : path.posix
    relative = paths.relative(root, name).replaceAll(paths.sep, '/')
  }
  if (!relative || relative.includes(':') || /[^\p{L}\p{M}\p{N}._@+ /-]/u.test(relative) ||
      relative.split('/').some(segment => !segment || segment === '.' || segment === '..') || isMandatorySensitiveReadPath(relative)) return
  if (!relative.includes('/') && !relative.includes('.') && !/^(?:Makefile|Dockerfile|Containerfile|README|LICENSE|Gemfile|Rakefile|Procfile)$/i.test(relative)) return
  return relative
}

/** Read public answer prose only, in display order. No filesystem reads during render. */
export function answerLocations(answer: Answer, root?: string) {
  const locations: AnswerLocation[] = [], seen = new Set<string>()
  let remaining = MAX_PROSE, limited = false
  const scan = (prose: string) => {
    const part = prose.slice(0, remaining); remaining -= part.length
    const clipped = part.length < prose.length
    limited ||= clipped
    // Consume Markdown links as units: never reinterpret the link label of an external URL as a local target.
    const tokens = /\[[^\[\]\n]{0,1024}\]\(([^()\n]{1,2048})\)|`([^`\n]+)`|[^\s`()[\]<>]+/gu
    for (const match of part.matchAll(tokens)) {
      if (clipped && match.index! + match[0].length === part.length) break
      const raw = match[1] ?? match[2] ?? match[0]
      const token = raw.replace(/[.,;!]+$/, '').replace(/^\*\*(.+)\*\*$/, '$1')
      const coordinate = /^(.+?)(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:[-–](\d+)|:\d+)?)$/.exec(token)
      if (!coordinate) continue
      const file = relativeName(coordinate[1]!, root)
      const line = Number(coordinate[2] ?? coordinate[4]), endLine = Number(coordinate[3] ?? coordinate[5] ?? line)
      if (!file || !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(endLine) || endLine < line) continue
      const item = { path: file, line, endLine }, key = label(item)
      if (seen.has(key)) continue
      if (locations.length === MAX_LOCATIONS) { limited = true; return }
      seen.add(key); locations.push(item)
    }
  }
  const blocks = answer.blocks ?? []
  let hasTextBlocks = false
  for (let i = 0; i < Math.min(blocks.length, 512); i++) {
    const block = blocks[i]!
    if (block.type !== 'text') continue
    hasTextBlocks = true
    if (block.textType === 'reasoning' || block.textType === 'status') continue
    if (!remaining) { limited = true; break }
    scan(block.content)
  }
  limited ||= blocks.length > 512
  if (!hasTextBlocks && blocks.length <= 512) scan(answer.content)
  return { locations, limited }
}

function excerpt(text: string, start: number, location: AnswerLocation) {
  // Bound both lines and a pathological single line before constructing a reader document.
  let at = 0, line = start
  const breaks = /\r\n|\r|\n/g
  while (line < location.line) { const next = breaks.exec(text); if (!next) return; at = breaks.lastIndex; line++ }
  const count = Math.min(MAX_LINES, location.endLine - location.line + 1)
  const piece = text.slice(at, at + MAX_EXCERPT + 1)
  const available = piece.split(/\r\n|\r|\n/, count + 1)
  const lines = available.slice(0, count)
  const body = lines.join('\n')
  const truncated = body.length > MAX_EXCERPT || lines.length < location.endLine - location.line + 1 ||
    (available.length <= count && at + piece.length < text.length)
  // Do not end a UTF-16 slice between surrogate halves.
  return { text: body.slice(0, MAX_EXCERPT).replace(/[\uD800-\uDBFF]$/, ''), truncated }
}

type ReadCapture = { text: string; truncated: boolean; version?: string; notice: string }
function retainedSource(message: ChatMessage, location: AnswerLocation, root?: string): ReadCapture | undefined {
  const blocks = message.blocks ?? []
  let budget = 2 * 1024 * 1024, rows = 0
  for (let i = blocks.length - 1; i >= Math.max(0, blocks.length - 256); i--) {
    const block = blocks[i]!
    if (block.type !== 'tool' || (block.lifecycle && block.lifecycle !== 'succeeded')) continue
    if (block.toolName === 'get_change_review_bundle') {
      const bundle = getToolOutputRecords(block.outputRaw)[0]
      if (bundle?.truncated === false && (bundle.patchOffset ?? 0) === 0 && typeof bundle.snapshotId === 'string' &&
          /^[0-9a-f]{64}$/.test(bundle.snapshotId) && typeof bundle.diff === 'string' && bundle.diff.length <= Math.min(budget, 256 * 1024)) {
        budget -= bundle.diff.length
        const end = Math.min(location.endLine, location.line + MAX_LINES - 1)
        const source = capturedReviewLines(bundle.diff, location.path, location.line, end)
        if (source !== undefined) {
          const part = excerpt(source, location.line, location)!
          return { ...part, version: bundle.snapshotId, notice: `Retained diff from this answer · ${block.toolCallId}` }
        }
      }
      continue
    }
    if (block.toolName !== 'read_files') continue
    const result = findToolResultByKind(block.outputRaw, 'read_files_result')
    if (result?.version !== 1 || !Array.isArray(result.results)) continue
    for (const row of result.results) {
      if (++rows > 512) return
      if (!row || row.status !== 'ok' || row.complete !== true || typeof row.path !== 'string' || relativeName(row.path, root) !== location.path) continue
      const whole = row.selector === 'file'
      if (!whole && !['range', 'window', 'around', 'symbol'].includes(row.selector)) continue
      const start = whole ? 1 : row.startLine
      if (!Number.isSafeInteger(start) || start < 1 || start > location.line ||
          (!whole && (!Number.isSafeInteger(row.endLine) || row.endLine < location.endLine))) continue
      const raw = whole ? row.rawSourceContent : row.sourceContent
      const text = raw ?? (whole && row.editAnchor?.contentHash ? row.content : undefined)
      if (typeof text !== 'string' || text.length > 1024 * 1024 || text.length > budget) continue
      budget -= text.length
      const version = row.editAnchor?.contentHash
      if (version !== undefined && version !== (whole ? getObservationContentHash(text) : getContentHash(text))) continue
      const selected = excerpt(text, start, location)
      if (selected) return { ...selected, version, notice: `Retained read from this answer · ${block.toolCallId}` }
    }
  }
  return undefined
}

/** Captures belong to this answer, never to another message that mentions the same path. */
export function createAnswerCitations(message: ChatMessage, root?: string) {
  const { locations, limited } = answerLocations(message, root)
  const id = `answer-citations:${crypto.randomUUID()}`
  const document = createTextDocument({ id, title: 'Answer citations', text: locations.map(label).join('\n'),
    notice: `${locations.length} location(s) in answer order${limited ? ' · list limited' : ''} · Enter previews a retained read or current source` })
  async function preview(index: number, files: WorkspaceFilesPort | undefined, signal: AbortSignal): Promise<OutputDocument> {
    signal.throwIfAborted()
    const location = locations[index]
    if (!location) throw new Error('No source location on this line.')
    let selected = retainedSource(message, location, root)
    if (!selected) {
      if (!files?.readRange) throw new Error('Current source unavailable on this host; no matching retained read.')
      const window = await readWorkspaceLineWindow(files, location.path, location.line, signal)
      signal.throwIfAborted()
      const part = excerpt(window.text, window.startLine, location)
      if (!part || window.kind !== 'text') throw new Error('Cited line is unavailable.')
      selected = { ...part, truncated: part.truncated || (window.lineTruncated && location.endLine >= window.endLine),
        version: window.version, notice: 'Current source · not an answer-time snapshot' }
    }
    const { text, notice, truncated, version } = selected
    return createTextDocument({ id: `${id}:${index}`, title: `${notice} · ${label(location)}`, text,
      notice: `${notice}${truncated ? ' · bounded excerpt' : ''}`, availability: truncated ? 'limited' : 'retained',
      provenance: { source: 'capture', freshness: 'captured', identity: location.path, startLine: location.line, version, exact: !truncated } })
  }
  return { document, locations, preview }
}
