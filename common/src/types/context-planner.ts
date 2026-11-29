import { z } from 'zod/v4'

import type { ContextArchiveConversationSelector } from './context-archive'

export const contextPlannerModes = ['legacy', 'shadow', 'active'] as const
export type ContextPlannerMode = (typeof contextPlannerModes)[number]

/** Metadata only, no source text, paths, IDs, or prompt/digest exposure. */
export const ContextPlanReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  mode: z.enum(['shadow', 'active']),
  selected: z.enum(['legacy', 'active']),
  fallbackReason: z.literal('estimated-budget').optional(),
  maxInputTokens: z.number().int().positive().optional(),
  legacyTokens: z.number().int().nonnegative(),
  candidateTokens: z.number().int().nonnegative(),
  selectedTokens: z.number().int().nonnegative(),
  sharedHistoryMessages: z.number().int().nonnegative(),
  stablePrefixMessages: z.number().int().nonnegative(),
  sameRequestProjection: z.boolean(),
  omittedDirectives: z.number().int().nonnegative(),
})
export type ContextPlanReceipt = z.infer<typeof ContextPlanReceiptSchema>

export type ContextInputSource = {
  runId: string
  userInputId: string
  kind: 'user' | 'steering'
  archivedMessage?: ContextArchiveConversationSelector
}
export type ContextObligation = {
  id: string
  actionKey: string
  text: string
  polarity: 'required' | 'prohibited' | 'allowed'
  source: ContextInputSource & { startChar: number; endChar: number }
  supersededBy?: string
}
export type ActiveContextWork = {
  schemaVersion: 1
  revision: number
  scope: string
  goal?: { text: string; source: ContextInputSource }
  obligations: ContextObligation[]
  truncated?: boolean
}
