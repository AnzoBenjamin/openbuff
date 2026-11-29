import z from 'zod/v4'

import { MAX_COORDINATION_TEXT } from './agent-coordination'

const key = z.string().min(1).max(256)
export const ACTIVITY_METHOD = '_openbuff.dev/activity/v1'
export const CANCEL_ACTIVITY_WAIT = '_openbuff.dev/activity/v1/cancel-wait'
export const ACTIVITY_MAX_ACTORS = 128
export const ACTIVITY_MAX_OUTPUT = 24 * 1024
export const ACTIVITY_MAX_RETAINED_TURNS = 32
export const ACTIVITY_MAX_RECENT_TURNS = 5
export const ACTIVITY_MAX_LIVE_RETAINED_TURNS =
  ACTIVITY_MAX_RETAINED_TURNS - (ACTIVITY_MAX_RECENT_TURNS - 1)
export const ACTIVITY_MAX_TASK = 4096
export const ACTIVITY_MAX_THINKING = 8192
export const ACTIVITY_MAX_CALLS_PER_ACTOR = 12
export const ACTIVITY_MAX_CALL_DETAIL = 2048

// Display-only bounded text, never an executable request or an artifact link.
const servedActivityToolSchema = z.strictObject({
  id: key,
  name: key,
  state: z.enum(['pending', 'completed', 'failed', 'interrupted']),
  args: z.string().max(ACTIVITY_MAX_CALL_DETAIL).optional(),
  result: z.string().max(ACTIVITY_MAX_CALL_DETAIL).optional(),
  omitted: z.boolean().optional(),
})
export type ServedActivityTool = z.infer<typeof servedActivityToolSchema>

const servedActivityTurnSchema = z.strictObject({
  id: key,
  ordinal: z.number().int().positive().safe().optional(),
  running: z.boolean(),
  omittedActors: z.boolean(),
  actors: z
    .array(
      z.strictObject({
        id: key,
        parent: key.optional(),
        agentType: key,
        label: key,
        task: z.string().max(ACTIVITY_MAX_TASK).optional(),
        taskTruncated: z.boolean().optional(),
        thinking: z.string().max(ACTIVITY_MAX_THINKING).optional(),
        thinkingTruncated: z.boolean().optional(),
        tools: z.array(servedActivityToolSchema).max(ACTIVITY_MAX_CALLS_PER_ACTOR).optional(),
        toolsOmitted: z.boolean().optional(),
        status: z.enum([
          'running',
          'completed',
          'failed',
          'cancelled',
          'interrupted',
          'cleanup-unconfirmed',
          'partial',
        ]),
        steerable: z.boolean(),
        text: z.string().max(ACTIVITY_MAX_OUTPUT),
        truncated: z.boolean(),
      }),
    )
    .max(ACTIVITY_MAX_ACTORS),
})

export const servedActivitySchema = z.strictObject({
  revision: z.number().int().nonnegative().safe(),
  turn: servedActivityTurnSchema.optional(),
  retainedTurns: z
    .array(servedActivityTurnSchema)
    .max(ACTIVITY_MAX_RETAINED_TURNS)
    .optional(),
  omittedRetainedTurns: z.boolean().optional(),
})
export type ServedActivity = z.infer<typeof servedActivitySchema>

export const servedActivityRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('snapshot') }),
  z.strictObject({
    op: z.literal('wait'),
    revision: z.number().int().nonnegative().safe(),
    waitId: z.uuid(),
  }),
  z.strictObject({
    op: z.literal('steer'),
    turnId: key,
    agentId: key.optional(),
    text: z.string().max(MAX_COORDINATION_TEXT).regex(/\S/),
  }),
])
export type ServedActivityRequest = z.infer<typeof servedActivityRequestSchema>
export const servedActivityReplySchema = z.strictObject({
  status: z.enum(['ok', 'applied', 'not-delivered', 'unavailable', 'full']),
  activity: servedActivitySchema.optional(),
})
export type ServedActivityReply = z.infer<typeof servedActivityReplySchema>
