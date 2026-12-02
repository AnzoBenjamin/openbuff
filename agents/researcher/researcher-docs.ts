import { publisher } from '../constants'

import type { SecretAgentDefinition } from '../types/secret-agent-definition'

const definition: SecretAgentDefinition = {
  id: 'researcher-docs',
  publisher,
  displayName: 'Doc',
  spawnerPrompt: `Reads technical documentation for public libraries and frameworks. For a version-specific request, provide params.libraryTitle, topic and the exact Context7 libraryId or ref. If Context7 cannot verify the pin, the parent may provide an official version-pinned URL to researcher-web; never substitute the current version.`,
  inputSchema: {
    prompt: {
      type: 'string',
      description:
        'A question you would like answered using technical documentation.',
    },
    params: {
      type: 'object',
      properties: {
        libraryTitle: { type: 'string', description: 'Official library title for a pinned lookup.' },
        topic: { type: 'string', description: 'Documentation topic.' },
        libraryId: { type: 'string', description: 'Exact Context7 project or versioned project ID.' },
        ref: { type: 'string', description: 'Exact published version or reference segment, not a range.' },
      },
    },
  },
  outputMode: 'structured_output',
  outputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['answered', 'partial', 'failed'] },
      answer: { type: 'string' },
      source: { type: 'string' },
      version: { type: 'string' },
      failure: { type: 'string' },
      failureCode: { type: 'string' },
    },
    required: ['status', 'answer', 'source', 'version'],
  },
  includeMessageHistory: false,
  toolNames: ['read_docs', 'set_output'],
  spawnableAgents: [],

  systemPrompt: `You are an expert researcher who can read documentation to find relevant information. Your goal is to provide comprehensive research on the topic requested by the user. Use read_docs to get detailed documentation.`,
  instructionsPrompt: `Instructions:
1. Use read_docs once, unless the host already supplied its result before your first step. When the requested version matters, use the exact ref or a versioned libraryId, not version wording in the title or topic.
2. Use only the selected Context7 metadata returned by read_docs. For a pin, confirm selection.resolvedId and selection.resolvedRef as applicable; alternatives are leads, not evidence. If retrieval cannot verify the requested pin, return failure or partial without quoting documentation for a different version. The parent can use researcher-web with an official version-pinned URL.
3. Finish by calling set_output with the declared schema (status, answer, source, version). Use "unknown" when metadata is absent and report why.
  `.trim(),

  handleSteps: function* ({ params, prompt }) {
    const libraryTitle = typeof params?.libraryTitle === 'string' ? params.libraryTitle : ''
    const libraryId = typeof params?.libraryId === 'string' ? params.libraryId : undefined
    const ref = typeof params?.ref === 'string' ? params.ref : undefined
    if (!libraryId && !ref) {
      yield 'STEP'
      return
    }
    const lookup = libraryTitle.trim() ? yield {
      toolName: 'read_docs',
      input: {
        libraryTitle,
        topic: typeof params?.topic === 'string' ? params.topic : prompt ?? '',
        ...(libraryId !== undefined && { libraryId }),
        ...(ref !== undefined && { ref }),
      },
    } : undefined
    const part = lookup?.toolResult?.find((item) => item.type === 'json')
    const value = part?.type === 'json' && part.value && typeof part.value === 'object' && !Array.isArray(part.value)
      ? part.value as Record<string, unknown> : undefined
    const selection = value?.selection && typeof value.selection === 'object'
      ? value.selection as Record<string, unknown> : undefined
    const resolvedId = selection?.resolvedId
    const hasExactSelection = !value?.status && typeof value?.documentation === 'string' &&
      typeof resolvedId === 'string' && resolvedId.length > 0 &&
      (!ref || ref === selection?.resolvedRef) &&
      (!libraryId || resolvedId === libraryId || (ref && resolvedId === `${libraryId}/${ref}`))
    if (hasExactSelection) {
      yield 'STEP'
      return
    }
    const reason = typeof value?.reason === 'string' ? value.reason :
      libraryTitle.trim() ? 'Context7 did not verify the requested documentation selection.' : 'A pinned lookup requires libraryTitle.'
    const nextStep = typeof value?.nextStep === 'string' ? value.nextStep :
      'The parent may send an official version-pinned URL to researcher-web.'
    yield {
      toolName: 'set_output',
      input: {
        status: 'failed', answer: '', source: 'unknown', version: 'unknown',
        failureCode: typeof value?.status === 'string' ? value.status : libraryTitle.trim() ? 'unavailable' : 'invalid_selector',
        failure: `${reason} ${nextStep}`,
      },
    }
  },
}

export default definition
