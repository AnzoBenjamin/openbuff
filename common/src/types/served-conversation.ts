import z from 'zod/v4'

export const SERVED_CONVERSATION_MAX_MESSAGES = 512
export const SERVED_CONVERSATION_MAX_TEXT = 48 * 1024
export const SERVED_CONVERSATION_MAX_BYTES = 2 * 1024 * 1024

export const CONVERSATION_STATUS_METHOD = '_openbuff.dev/conversation/status/v1'
export const CONVERSATION_STATUS_VERSION = 1
export const servedConversationStatusParamsSchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
})

/** Durable observation, not permission to load, steer, or replay a session. */
export const servedConversationStatusSchema = z.strictObject({
  phase: z.enum(['empty', 'running', 'completed']),
  hasCheckpoint: z.boolean(),
  omitted: z.boolean(),
  liveTurn: z.boolean(),
})
export type ServedConversationStatus = z.infer<typeof servedConversationStatusSchema>

/** Context only. This is not executable SDK state or permission evidence. */
export const servedConversationSchema = z.strictObject({
  version: z.literal(1),
  messages: z
    .array(
      z.strictObject({
        // Compacted summaries are historical evidence, not live prompts.
        role: z.enum(['user', 'assistant', 'evidence', 'compacted-summary']),
        text: z.string().min(1).max(SERVED_CONVERSATION_MAX_TEXT),
      }),
    )
    .max(SERVED_CONVERSATION_MAX_MESSAGES),
  omitted: z.boolean(),
})
export type ServedConversation = z.infer<typeof servedConversationSchema>
