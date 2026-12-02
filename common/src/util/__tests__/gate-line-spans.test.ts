import { describe, expect, test } from 'bun:test'

import { lineContentSpans, spansForLineRanges } from '../gate-line-spans'

const bytesOf = (text: string, [start, end]: readonly [number, number]) =>
  Buffer.from(text, 'utf8').subarray(start, end).toString('utf8')

describe('lineContentSpans', () => {
  test('LF and CRLF terminate lines, a lone CR is content, and spans exclude terminators', () => {
    const text = 'alpha\r\nbeta\ngam\rma\n'
    const spans = lineContentSpans(text)
    expect(spans.map((span) => bytesOf(text, span))).toEqual([
      'alpha',
      'beta',
      'gam\rma',
      '',
    ])
    expect(spans[0]).toEqual([0, 5])
    expect(spans[1]).toEqual([7, 11])
  })

  test('a leading BOM is not part of line 1 and multi-byte characters advance by their UTF-8 width', () => {
    const text = '﻿é😀\nz'
    const spans = lineContentSpans(text)
    // BOM (3) + é (2) + 😀 (4) = line 1 spans bytes 3..9.
    expect(spans).toEqual([
      [3, 9],
      [10, 11],
    ])
    expect(Buffer.from(text, 'utf8').subarray(3, 9).toString('utf8')).toBe('é😀')
  })

  test('a document without a trailing terminator has no extra empty line', () => {
    expect(lineContentSpans('a\nb')).toEqual([
      [0, 1],
      [2, 3],
    ])
    expect(lineContentSpans('')).toEqual([[0, 0]])
  })
})

describe('spansForLineRanges', () => {
  test('returns the content spans of every line in each range', () => {
    expect(spansForLineRanges('a\nbb\nccc\n', [[2, 3]])).toEqual([
      [2, 4],
      [5, 8],
    ])
  })

  test('rejects malformed and out-of-document ranges', () => {
    const text = 'a\nb\n'
    expect(spansForLineRanges(text, [[0, 1]])).toBeUndefined()
    expect(spansForLineRanges(text, [[2, 1]])).toBeUndefined()
    expect(spansForLineRanges(text, [[1, 9]])).toBeUndefined()
    expect(spansForLineRanges(text, [[1.5, 2]])).toBeUndefined()
  })
})
