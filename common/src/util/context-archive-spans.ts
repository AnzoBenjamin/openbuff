import { CONTEXT_ARCHIVE_MAX_PAGE_BYTES } from './context-archive-body'

const STOP_WORDS = new Set([
  'after',
  'before',
  'check',
  'compact',
  'continue',
  'current',
  'first',
  'from',
  'latest',
  'please',
  'request',
  'resume',
  'should',
  'that',
  'their',
  'this',
  'with',
])
const TOKEN = /[\p{L}\p{N}][\p{L}\p{N}_./-]{2,63}/gu
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function archiveSearchTerms(query: string): string[] {
  return [
    ...new Set(
      (query.slice(0, 2_048).toLowerCase().match(TOKEN) ?? [])
        .map((term) => term.replace(/[./-]+$/g, ''))
        .filter((term) => term.length >= 3 && !STOP_WORDS.has(term)),
    ),
  ].slice(0, 12)
}

export type ArchiveMatchSpan = {
  startByte: number
  endByte: number
  score: number
}

/** Return a byte-aligned page centered on observed text, not an offset inferred from a clipped snippet. */
export function findArchiveMatchSpan(
  text: string,
  query: string,
  maxPageBytes = 640,
): ArchiveMatchSpan | undefined {
  if (
    !Number.isSafeInteger(maxPageBytes) ||
    maxPageBytes < 1 ||
    maxPageBytes > CONTEXT_ARCHIVE_MAX_PAGE_BYTES
  )
    return undefined
  const terms = archiveSearchTerms(query)
  if (!terms.length || !text) return undefined
  const needles = terms.map((term) => ({
    term,
    regex: new RegExp(escapeRegExp(term), 'giu'),
  }))
  let best: { start: number; end: number; score: number } | undefined
  for (const { term, regex } of needles) {
    // Look beyond common early matches, but bound the work for enormous repeated logs.
    for (let matchCount = 0; matchCount < 16; matchCount++) {
      const match = regex.exec(text)
      if (!match) break
      const matchBytes = Buffer.byteLength(match[0], 'utf8')
      if (matchBytes > maxPageBytes) continue
      const leftBudget = Math.floor((maxPageBytes - matchBytes) / 3)
      let start = match.index
      let leftBytes = 0
      while (start > 0) {
        const last = text.charCodeAt(start - 1)
        const before = text.charCodeAt(start - 2)
        const next =
          last >= 0xdc00 &&
          last <= 0xdfff &&
          before >= 0xd800 &&
          before <= 0xdbff
            ? start - 2
            : start - 1
        const bytes = Buffer.byteLength(text.slice(next, start), 'utf8')
        if (leftBytes + bytes > leftBudget) break
        start = next
        leftBytes += bytes
      }
      let end = match.index + match[0].length
      let bytes = matchBytes + leftBytes
      while (end < text.length) {
        const next = end + (text.codePointAt(end)! > 0xffff ? 2 : 1)
        const width = Buffer.byteLength(text.slice(end, next), 'utf8')
        if (bytes + width > maxPageBytes) break
        end = next
        bytes += width
      }
      const excerpt = text.slice(start, end).toLowerCase()
      const coverage = terms.filter((value) => excerpt.includes(value)).length
      const score = coverage * 100 + Math.min(99, term.length)
      if (
        !best ||
        score > best.score ||
        (score === best.score && start < best.start)
      )
        best = { start, end, score }
    }
  }
  if (!best) return undefined
  const startByte = Buffer.byteLength(text.slice(0, best.start), 'utf8')
  return {
    startByte,
    endByte:
      startByte + Buffer.byteLength(text.slice(best.start, best.end), 'utf8'),
    score: best.score,
  }
}
