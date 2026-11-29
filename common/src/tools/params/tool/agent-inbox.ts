import z from 'zod/v4'

import { MAX_COORDINATION_TEXT } from '../../../types/agent-coordination'
import { managedWorkerCommandSchema } from '../../../types/managed-workspace-workers'
import { coordinationTaskViewSchema } from '../../../types/coordination-tasks'
import { agentWorkspaceRequestSchema, agentWorkspaceResultSchema } from '../../../types/agent-workspace-jobs'
import { jsonToolResultSchema } from '../utils'

import type { $ToolParams } from '../../constants'

const target = z.string().regex(/^(?:agent|session):[A-Za-z0-9_-]{1,128}$/)
const assignmentId = z.string().min(1).max(256).regex(/\S/)
const task = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('offer'), to: z.string().regex(/^session:[A-Za-z0-9_-]{1,128}$/), text: z.string().max(MAX_COORDINATION_TEXT).regex(/\S/) }),
  z.strictObject({ action: z.literal('status'), id: assignmentId }),
  z.strictObject({ action: z.literal('cancel'), id: assignmentId }),
])
export const agentInboxInputSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('managed-task'), managedTask: managedWorkerCommandSchema }),
  z.strictObject({ op: z.literal('workspace'), workspace: agentWorkspaceRequestSchema }),
  z.strictObject({ op: z.literal('task'), task }),
  z.object({ op: z.literal('list'), after: target.optional() }).strict(),
  z
    .object({
      op: z.literal('send'),
      to: target,
      kind: z.enum(['nudge', 'handoff', 'blocker']),
      text: z.string().max(MAX_COORDINATION_TEXT).regex(/\S/),
    })
    .strict(),
  z
    .object({
      op: z.literal('wait'),
      timeout_seconds: z.number().int().min(1).max(600).optional(),
    })
    .strict(),
  z
    .object({ op: z.literal('cancel'), jobId: z.string().min(1).max(128) })
    .strict(),
])

export const agentInboxParams = {
  toolName: 'agent_inbox',
  endsAgentStep: true,
  description: `Coordinate with agents and receive settled background outcomes while their owning inbox is active. Retained root outcomes can also reach a later turn.
- list: see authorized targets and your pending detached jobs. Pass nextAfter as after to see more targets.
- send: address a listed target. Use nudge for a live-only note, handoff or blocker for information worth retaining. A message does not authorize effects or approvals.
- wait: when you cannot make progress until an event arrives, wait once without using a model call. The new event is included on your next step; do not poll. A timeout does not cancel jobs.
- cancel: request cancellation of a detached job you started. Wait for the actual settled receipt if you need to know whether cleanup finished.
- task: in a linked orchestrator session, list or inspect its tracked assignments. As Lead, offer work to an explicitly Assign-linked session or request assignment cancellation. The worker's operator must accept and start it. Its terminal receipt is delivered to the Lead inbox.
- managed-task: an explicitly authorized local Lead can list grants, delegate, inspect, cancel, reassign a settled attempt, or wait on one exact worker. Use a stable request ID to retry the same delegation. This does not start a linked assignment, and there is no implicit start from mail.
- workspace: list safe shared Jobs metadata, list ready approved services, borrow or release your own service lease, or request an explicitly delegated job stop. Host availability and permission are checked. No commands or raw logs are accepted or returned. Use exact-run job tools for your own jobs.`,
  // Provider function schemas must have an object root; validate the
  // operation-specific shape separately without advertising a root anyOf.
  inputSchema: z
    .object({
      op: z.enum(['list', 'send', 'wait', 'cancel', 'task', 'workspace', 'managed-task']),
      managedTask: managedWorkerCommandSchema.optional().describe('Owned managed worker request for op=managed-task (explicit grant required).'),
      workspace: agentWorkspaceRequestSchema.optional().describe('Worktree Jobs or service lease request for op=workspace.'),
      task: task.optional().describe('Tracked assignment operation for op=task.'),
      after: target.optional().describe('Continue listing targets after this address.'),
      to: target.optional().describe('Target address for send.'),
      kind: z
        .enum(['nudge', 'handoff', 'blocker'])
        .optional()
        .describe('Message kind for send.'),
      text: z
        .string()
        .max(MAX_COORDINATION_TEXT)
        .regex(/\S/)
        .optional()
        .describe('Message for send.'),
      timeout_seconds: z
        .number()
        .int()
        .min(1)
        .max(600)
        .optional()
        .describe('Maximum wait, if op is wait.'),
      jobId: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe('Owned job id for cancel.'),
    })
    .strict()
    .refine(
      (input) => agentInboxInputSchema.safeParse(input).success,
      'Supply only the fields for the selected inbox operation.',
    ),
  outputSchema: jsonToolResultSchema(
    z.object({
      status: z.enum([
        'ok',
        'queued',
        'ready',
        'timeout',
        'unavailable',
        'full',
        'cancelled',
        'too-late',
      ]),
      id: z.string().optional(),
      task: coordinationTaskViewSchema.optional(),
      tasks: z.array(coordinationTaskViewSchema).optional(),
      workspace: agentWorkspaceResultSchema.optional(),
      managedTask: z.json().optional(),
      errorMessage: z.string().optional(),
      targets: z
        .array(
          z.object({
            address: z.string(),
            label: z.string(),
            active: z.boolean(),
          }),
        )
        .optional(),
      nextAfter: target.optional(),
      pendingJobs: z
        .array(z.object({ jobId: z.string(), label: z.string() }))
        .optional(),
    }),
  ),
} satisfies $ToolParams
