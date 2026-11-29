import { z } from 'zod/v4'

import { MAX_COORDINATION_TEXT } from './agent-coordination'

export const MAX_COORDINATION_TASKS = 64
export const MAX_COORDINATION_TASK_TITLE = 120

// Validation must not normalize identifiers: request IDs are exact retry keys.
const id = z.string().min(1).max(256).regex(/\S/)
const text = z.string().min(1).max(MAX_COORDINATION_TEXT).regex(/\S/)
const summary = z.string().max(MAX_COORDINATION_TEXT)
const token = z.string().regex(/^[0-9a-f]{64}$/)
const time = z.number().nonnegative()

export const coordinationTaskOutcomeSchema = z.enum([
  'completed',
  'partial',
  'failed',
  'cancelled',
  'interrupted',
])
export type CoordinationTaskOutcome = z.infer<
  typeof coordinationTaskOutcomeSchema
>

export const coordinationTaskOfferSchema = z.strictObject({
  action: z.literal('offer'),
  peer: id,
  text,
  requestId: id,
})

export const coordinationTaskCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  coordinationTaskOfferSchema,
  z.strictObject({ action: z.literal('accept'), id }),
  z.strictObject({ action: z.literal('claim'), id }),
  z.strictObject({ action: z.literal('status'), id }),
  z.strictObject({ action: z.literal('detail'), id }),
  z.strictObject({ action: z.literal('archive'), id }),
  z.strictObject({ action: z.literal('cancel'), id }),
  z.strictObject({
    action: z.literal('finish'),
    id,
    token,
    outcome: coordinationTaskOutcomeSchema,
    summary: summary.optional(),
  }),
])
export type CoordinationTaskCommand = z.infer<
  typeof coordinationTaskCommandSchema
>

export const coordinationTaskViewSchema = z.strictObject({
  id,
  lead: id,
  worker: id,
  status: z.enum([
    'offered',
    'accepted',
    'running',
    'cancelling',
    ...coordinationTaskOutcomeSchema.options,
  ]),
  title: z.string().min(1).max(MAX_COORDINATION_TASK_TITLE),
  createdAt: time,
  updatedAt: time,
  summary: summary.optional(),
})
export type CoordinationTaskView = z.infer<typeof coordinationTaskViewSchema>

export const coordinationTaskRunSchema = z.strictObject({ token, prompt: text })
export type CoordinationTaskRun = z.infer<typeof coordinationTaskRunSchema>

export const coordinationTaskReplySchema = z.strictObject({
  status: z.enum(['ok', 'denied', 'unavailable', 'full', 'queued']),
  message: summary.optional(),
  tasks: z
    .array(coordinationTaskViewSchema)
    .max(MAX_COORDINATION_TASKS)
    .optional(),
  task: coordinationTaskViewSchema.optional(),
  taskPrompt: text.optional(),
  taskRun: coordinationTaskRunSchema.optional(),
})
export type CoordinationTaskReply = z.infer<typeof coordinationTaskReplySchema>
