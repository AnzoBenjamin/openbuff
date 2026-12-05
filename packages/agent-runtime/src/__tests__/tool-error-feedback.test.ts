import { describe, expect, test } from 'bun:test'

import { isTransientTransportError } from '../run-agent-step'
import { formatExcerptValue, parseRawToolCall } from '../tools/tool-executor'

describe('selectorless read_files feedback', () => {
  // Observed in buffbench: { "paths": [] } and nothing else, after which the
  // model edited as if the announced read had happened.
  test('says nothing was read and asks for the exact paths', () => {
    const parsed = parseRawToolCall({
      rawToolCall: { toolName: 'read_files', toolCallId: 'empty-read', input: { paths: [] } },
    })
    expect(parsed).toHaveProperty('error')
    const error = (parsed as { error: string }).error
    expect(error).toContain('No files were read.')
    expect(error).toContain('Each scoped selector needs its exact path')
    expect(error).toContain('{"paths":["src/file.ts"]}')
  })

  test('shows the matching selector shape for a malformed explicit selector', () => {
    const parsed = parseRawToolCall({
      rawToolCall: { toolName: 'read_files', toolCallId: 'bad-around', input: { around: ['oops'] } },
    })
    expect(parsed).toHaveProperty('error')
    const error = (parsed as { error: string }).error
    expect(error).toContain('{"around":[{"path":"src/file.ts","match":"export function run"}]}')
    expect(error).not.toContain('{"paths":["src/file.ts"]}')
  })
})

describe('invalid-input excerpts', () => {
  test('a malformed JSON string is shortened instead of echoed in full', () => {
    // Shape of the corrupted write_todos payload from the degenerate burst.
    const corrupted = `[{"\t\t, "completed": true, "task": "Add shared default constant"\t\t, "completed": true\t\t, \t"}, ${'x'.repeat(2_000)}`
    const rendered = formatExcerptValue(corrupted)
    expect(rendered.length).toBeLessThan(400)
    expect(rendered).toContain('more characters omitted')
    expect(rendered).toContain('Send the array itself as the argument value, not as a string.')
  })

  test('valid JSON strings and ordinary values keep the full excerpt', () => {
    expect(formatExcerptValue('[{"task":"a","completed":false}]')).toContain('completed')
    expect(formatExcerptValue('[{"task":"a","completed":false}]')).not.toContain('malformed JSON')
    expect(formatExcerptValue({ paths: [] })).toContain('paths')
    expect(formatExcerptValue('plain text')).not.toContain('malformed JSON')
  })
})

describe('isTransientTransportError', () => {
  test('recognizes the AI SDK stream failure with an ECONNRESET cause', () => {
    const error = Object.assign(new Error('Failed to process successful response'), {
      statusCode: 200,
      isRetryable: true,
      cause: Object.assign(new TypeError('ECONNRESET: The socket connection was closed unexpectedly'), { code: 'ECONNRESET' }),
    })
    expect(isTransientTransportError(error)).toBe(true)
    expect(
      isTransientTransportError({ message: 'wrapped', cause: { code: 'econnreset' } }),
    ).toBe(true)
  })

  test('rejects deterministic failures', () => {
    expect(isTransientTransportError(new Error('maximum context length is 4096 tokens'))).toBe(false)
    expect(isTransientTransportError(Object.assign(new Error('Bad Request'), { statusCode: 400, isRetryable: false }))).toBe(false)
    expect(isTransientTransportError(undefined)).toBe(false)
  })
})

describe('appendErrorCauses', () => {
  test('carries a wrapped transport cause into the recorded message', async () => {
    const { appendErrorCauses } = await import('../run-agent-step')
    const error = Object.assign(new Error('Failed to process successful response'), {
      cause: Object.assign(new TypeError('ECONNRESET: The socket connection was closed unexpectedly'), { code: 'ECONNRESET' }),
    })
    expect(appendErrorCauses(error.message, error)).toBe(
      'Failed to process successful response (cause: ECONNRESET: The socket connection was closed unexpectedly)',
    )
    const plain = new Error('No output generated. Check the stream for errors.')
    expect(appendErrorCauses(plain.message, plain)).toBe(plain.message)
  })
})
