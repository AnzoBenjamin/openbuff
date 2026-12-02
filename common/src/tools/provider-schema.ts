import type { JSONSchema7 } from 'ai'

const readFilesSelectors = ['paths', 'ranges', 'windows', 'around', 'symbol', 'symbols'] as const

/** Add constraints that Zod refinements cannot express in JSON Schema.
 * Call this for every published representation of a built-in input schema.
 */
export function applyToolSchemaConstraints(
  schema: JSONSchema7,
  toolName?: string,
): JSONSchema7 {
  // Zod refinements do not survive JSON Schema conversion. Publish the
  // cross-field requirements explicitly so an empty object is not advertised
  // as a valid call to providers with native schema enforcement.
  const alternatives: Record<string, JSONSchema7[]> = {
    read_files: readFilesSelectors.map((name) => ({
      required: [name],
      properties: { [name]: { minItems: 1 } },
    })),
    read_logs: [{ required: ['path'] }, { required: ['jobId'] }],
    recall_context: [
      {
        required: ['query'],
        not: {
          anyOf: [
            'toolCallId',
            'message',
            'sourceRunId',
            'expectedSha256',
            'offsetBytes',
            'maxBytes',
          ].map((name) => ({ required: [name] })),
        },
      },
      // Legacy query + toolCallId calls still take the exact-tool path.
      { required: ['toolCallId'], not: { required: ['message'] } },
      {
        required: ['message', 'sourceRunId'],
        not: { anyOf: [{ required: ['query'] }, { required: ['toolCallId'] }] },
      },
    ],
    update_plan_status: [
      { required: ['updates'], properties: { updates: { minItems: 1 } } },
      { required: ['append'] },
      { required: ['sessionStatus'] },
      { required: ['currentTask'] },
      { required: ['checkpoint'] },
      {
        required: ['requestCommittedSurfaceReview'],
        properties: { requestCommittedSurfaceReview: { const: true } },
      },
    ],
    query_index: [
      { required: ['query'], properties: { query: { minLength: 1 } } },
      { required: ['mode'], properties: { mode: { const: 'commands' } } },
      {
        required: ['mode', 'query'],
        properties: {
          mode: { enum: ['search', 'explain'] },
          query: { minLength: 1 },
        },
      },
      {
        required: ['mode', 'from'],
        properties: {
          mode: { enum: ['neighbors', 'references'] },
          from: { minLength: 1 },
        },
      },
      {
        required: ['mode', 'query'],
        properties: { mode: { const: 'neighbors' }, query: { minLength: 1 } },
      },
      {
        required: ['mode', 'to'],
        properties: { mode: { const: 'references' }, to: { minLength: 1 } },
      },
      {
        required: ['mode', 'query'],
        properties: { mode: { const: 'references' }, query: { minLength: 1 } },
      },
      {
        required: ['mode', 'from', 'to'],
        properties: {
          mode: { const: 'path' },
          from: { minLength: 1 },
          to: { minLength: 1 },
        },
      },
      {
        required: ['mode', 'query'],
        properties: { mode: { const: 'path' }, query: { minLength: 1 } },
      },
    ],
  }
  if (toolName && alternatives[toolName]) {
    schema.anyOf = alternatives[toolName]
  }
  if (toolName === 'read_files') {
    // Publish the rule on each selector too. Some provider tool generators do
    // not enforce combinations at the object level. The runtime still accepts
    // older clients' empty placeholders when another selector is valid.
    for (const name of readFilesSelectors) {
      const selector = schema.properties?.[name]
      if (selector && typeof selector === 'object' && selector.type === 'array') {
        selector.minItems = Math.max(selector.minItems ?? 0, 1)
      }
    }
  }
  if (toolName === 'update_plan_status') {
    const updates = schema.properties?.updates as JSONSchema7 | undefined
    if (
      updates &&
      !Array.isArray(updates.items) &&
      typeof updates.items === 'object'
    ) {
      updates.items.anyOf = [{ required: ['taskId'] }, { required: ['task'] }]
    }
  }
  return schema
}
