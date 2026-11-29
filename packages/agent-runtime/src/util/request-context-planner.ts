import { isDeepStrictEqual } from 'node:util'

import { countTokensJson } from './token-counter'

import type {
  ContextPlanReceipt,
  ContextPlannerMode,
} from '@codebuff/common/types/context-planner'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'

/** Pure comparison at the request boundary; both views retain the exact same settled prefix. */
export function planAgentRequestContext(params: {
  mode: ContextPlannerMode
  settled: Message[]
  legacyBands: Message[]
  proposedBands?: Message[]
  reminder?: Message
  system: string
  toolTokens: number
  maxInputTokens?: number
  model?: string
  omittedDirectives?: number
}): {
  messages: Message[]
  selected: 'legacy' | 'active'
  receipt?: ContextPlanReceipt
} {
  const { mode, settled, legacyBands, reminder, model } = params
  const join = (bands: Message[]) => [
    ...settled,
    ...bands,
    ...(reminder ? [reminder] : []),
  ]
  if (mode === 'legacy')
    return { messages: join(legacyBands), selected: 'legacy' }

  const proposed = params.proposedBands ?? legacyBands
  // Charge the shared prefix once. This is a model-aware estimate; the SDK
  // still guards final provider-specific wire shaping and failovers.
  const staticTokens =
    countTokensJson({ system: params.system, messages: settled }, model) +
    params.toolTokens
  const legacyTokens =
    staticTokens +
    countTokensJson([...legacyBands, ...(reminder ? [reminder] : [])], model)
  const candidateTokens =
    staticTokens +
    countTokensJson([...proposed, ...(reminder ? [reminder] : [])], model)
  const budget =
    Number.isSafeInteger(params.maxInputTokens) && params.maxInputTokens! > 0
      ? params.maxInputTokens
      : undefined
  const fits = budget === undefined || candidateTokens <= budget
  const selected = mode === 'active' && fits ? 'active' : 'legacy'
  let sharedBandPrefix = 0
  while (
    sharedBandPrefix < Math.min(legacyBands.length, proposed.length) &&
    isDeepStrictEqual(legacyBands[sharedBandPrefix], proposed[sharedBandPrefix])
  )
    sharedBandPrefix++
  const sameBands =
    sharedBandPrefix === legacyBands.length &&
    sharedBandPrefix === proposed.length
  return {
    messages: join(selected === 'active' ? proposed : legacyBands),
    selected,
    receipt: {
      schemaVersion: 1,
      mode,
      selected,
      ...(fits ? {} : { fallbackReason: 'estimated-budget' }),
      ...(budget === undefined ? {} : { maxInputTokens: budget }),
      legacyTokens,
      candidateTokens,
      selectedTokens: selected === 'active' ? candidateTokens : legacyTokens,
      sharedHistoryMessages:
        settled.length + sharedBandPrefix + Number(sameBands && !!reminder),
      stablePrefixMessages: settled.length,
      sameRequestProjection: sameBands,
      omittedDirectives: params.omittedDirectives ?? 0,
    },
  }
}
