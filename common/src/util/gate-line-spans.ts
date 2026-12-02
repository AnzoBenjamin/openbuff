/** 1-indexed, inclusive line range in the current document. */
export type GateLineRange = readonly [startLine: number, endLine: number]

/** Content byte span of one line: `[startByte, endByteExclusive)`. */
export type GateByteSpan = readonly [startByte: number, endByteExclusive: number]

/**
 * Byte span of every line's content in the raw document, matching the line
 * model `read_files` reports in `rawBasis`: CRLF and LF terminate a line (a
 * lone CR is content), a leading UTF-8 BOM (kept in `text` as U+FEFF) is not
 * part of line 1, and the document always ends with one final line, which is
 * empty after a trailing terminator. Spans exclude the terminator, so a read
 * whose reported end includes or omits it both cover the line.
 */
export function lineContentSpans(text: string): GateByteSpan[] {
  const spans: GateByteSpan[] = []
  let index = 0
  let byte = 0
  if (text.charCodeAt(0) === 0xfeff) {
    index = 1
    byte = 3
  }
  let lineStart = byte
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (code === 0x0d && text.charCodeAt(index + 1) === 0x0a) {
      spans.push([lineStart, byte])
      index += 2
      byte += 2
      lineStart = byte
      continue
    }
    if (code === 0x0a) {
      spans.push([lineStart, byte])
      index += 1
      byte += 1
      lineStart = byte
      continue
    }
    if (code < 0x80) {
      index += 1
      byte += 1
    } else if (code < 0x800) {
      index += 1
      byte += 2
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < text.length &&
      (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00
    ) {
      index += 2
      byte += 4
    } else {
      index += 1
      byte += 3
    }
  }
  spans.push([lineStart, byte])
  return spans
}

/**
 * Content spans for the given 1-indexed inclusive line ranges, or undefined
 * when any range is malformed or outside the document.
 */
export function spansForLineRanges(
  text: string,
  ranges: readonly GateLineRange[],
): GateByteSpan[] | undefined {
  const spans = lineContentSpans(text)
  const selected: GateByteSpan[] = []
  for (const [startLine, endLine] of ranges) {
    if (
      !Number.isSafeInteger(startLine) ||
      !Number.isSafeInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      endLine > spans.length
    ) {
      return undefined
    }
    for (let line = startLine; line <= endLine; line++) {
      selected.push(spans[line - 1]!)
    }
  }
  return selected
}
