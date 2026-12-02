import Ajv from 'ajv'
import { describe, expect, it } from 'bun:test'

import { compileToolJsonSchemas } from '../../compile-tool-definitions'
import { recallContextParams } from '../tool/recall-context'

describe('recall_context retrieval selectors', () => {
  const { inputSchema } = recallContextParams

  it('publishes the native selector combinations as enforceable provider JSON Schema', () => {
    const validate = new Ajv().compile(compileToolJsonSchemas().recall_context as object)
    const message = { role: 'assistant', messageId: 'e'.repeat(64) }
    const exact = { message, sourceRunId: 'retained-source' }
    for (const [input, accepted] of [
      [exact, true],
      [{ ...exact, offsetBytes: 5, maxBytes: 3, expectedSha256: '1'.repeat(64) }, true],
      [{ query: 'archive search' }, true],
      [{ toolCallId: 'call', sourceRunId: 'retained-source', maxBytes: 5 }, true],
      [{ query: 'archive search', toolCallId: 'legacy-call' }, true],
      [{ message }, false],
      [{ ...exact, query: 'archive search' }, false],
      [{ ...exact, toolCallId: 'call' }, false],
      [{ ...exact, message: { ...message, role: 'tool' } }, false],
      [{ ...exact, message: { ...message, messageId: 'bad' } }, false],
      [{ query: 'archive search', sourceRunId: 'retained-source' }, false],
      [{ query: 'archive search', offsetBytes: 0 }, false],
      [{}, false],
    ] as const) {
      expect(inputSchema.safeParse(input).success).toBe(accepted)
      expect(validate(input)).toBe(accepted)
    }
  })

  it('requires a source run for typed message selectors', () => {
    const message = { role: 'user', messageId: 'e'.repeat(64) }
    expect(inputSchema.safeParse({ message }).success).toBe(false)
    expect(inputSchema.safeParse({ message, sourceRunId: 'run', toolCallId: 'call' }).success).toBe(false)
    expect(inputSchema.safeParse({ message, sourceRunId: 'run' }).success).toBe(true)
  })

  it('keeps the documented query-only example valid (byte-identical input)', () => {
    // Same object the tool description embeds as its example: the schema
    // change must not invalidate the documented query-only usage.
    const example = { query: 'magic-context eviction floor' }
    expect(inputSchema.safeParse(example).success).toBe(true)
  })

  it('accepts toolCallId alone (exact retrieval, no text search)', () => {
    expect(inputSchema.safeParse({ toolCallId: 'call-abc-123' }).success).toBe(
      true,
    )
  })

  it('accepts both params (the handler resolves the exact-ID path)', () => {
    expect(
      inputSchema.safeParse({
        query: 'eviction floor',
        toolCallId: 'call-abc-123',
      }).success,
    ).toBe(true)
  })

  it('rejects input with NEITHER param', () => {
    const result = inputSchema.safeParse({})
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toBe(
        'Provide query (text search), toolCallId (exact tool retrieval), or message (exact conversation retrieval).',
      )
    }
  })

  it('still enforces the query bounds when query is present', () => {
    expect(inputSchema.safeParse({ query: 'x' }).success).toBe(false)
    expect(inputSchema.safeParse({ query: 'x'.repeat(513) }).success).toBe(
      false,
    )
  })
})
