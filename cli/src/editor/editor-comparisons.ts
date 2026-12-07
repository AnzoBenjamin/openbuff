import { createHash } from 'node:crypto'
import { createTextDocument } from '../utils/output-document'

/** The resolver pins a ref to an immutable commit/blob before returning text. */
export type EditorCompareRevision = (path: string, ref: string, signal?: AbortSignal) => Promise<{
  text: string
  /** Identity of the pinned commit and blob, not the mutable requested ref. */
  revision: string
  notice?: string
  truncated: boolean
}>

type BufferCapture = { path: string; version: number; baseHash: string; text: string }
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
// Below the reader's 8,000,000 character / 100,000 logical line limits,
// including metadata, labels and separators. Slice only; never normalize source.
function boundedSource(text: string) {
  let end = Math.min(text.length, 3_900_000)
  let at = -1
  for (let line = 0; line < 49_000; line++) {
    at = text.indexOf('\n', at + 1)
    if (at < 0 || at >= end) break
    if (line === 48_999) end = at
  }
  // A prefix must not split a UTF-16 scalar or CRLF terminator.
  if (end < text.length && end > 0 && (/[\uD800-\uDBFF]/.test(text[end - 1]!) || text[end - 1] === '\r' && text[end] === '\n')) end--
  return text.slice(0, end)
}
const metadata = (value: string) => `${JSON.stringify(value.slice(0, 4096))}${value.length > 4096 ? ' [metadata clipped]' : ''}`

export function createEditorComparison(input: {
  root: string
  buffer: BufferCapture
  source: 'BASE' | 'DISK' | 'COMMIT'
  text: string
  revision: string
  ref?: string
  notice?: string
}) {
  const { buffer, source } = input
  const observed = boundedSource(input.text), local = boundedSource(buffer.text)
  const limited = observed.length !== input.text.length || local.length !== buffer.text.length
  const header = [
    `Buffer path: ${metadata(buffer.path)}`,
    `Buffer version: ${buffer.version}`,
    `Buffer baseHash: ${metadata(buffer.baseHash)}`,
    `Buffer sha256: ${hash(buffer.text)}`,
    ...(input.ref === undefined ? [] : [`Requested ref: ${metadata(input.ref)}`]),
    `Observed revision: ${metadata(input.revision)}`,
    `Observed sha256: ${hash(input.text)}`,
    'Captured comparison only · disk/ref may change after capture · no save or mutation authority',
    ...(limited ? ['Projection limited · sections contain source prefixes only'] : []),
    ...(input.notice ? [`Source notice: ${metadata(input.notice)}`] : []),
    '',
  ].join('\n') + '\n'
  const first = header.split('\n').length - 1
  const middle = `\n\nBUFFER\n`
  const text = `${header}${source}\n${observed}${middle}${local}`
  const document = createTextDocument({
    id: `editor-compare:${input.root}:${buffer.path}:${buffer.version}:${source}`,
    title: `Compare ${source} / BUFFER · ${buffer.path}`,
    text,
    landmarks: [
      { id: source, label: source, line: first, level: 1 },
      { id: 'BUFFER', label: 'BUFFER', line: first + 3 + (observed.match(/\n/g)?.length ?? 0), level: 1 },
    ],
    availability: limited ? 'limited' : 'retained',
    notice: `Captured comparison · ${limited ? 'source prefixes; projection limit reached' : 'complete source sections'} · section copy preserves source bytes · no save authority`,
    provenance: { source: 'capture', identity: buffer.path, version: String(buffer.version), freshness: 'captured', exact: !limited },
    coverage: { reasons: limited ? ['Comparison projection limit reached'] : [] },
  })
  document.copySection = id => id === source ? observed : id === 'BUFFER' ? local : undefined
  return document
}
