import z from 'zod/v4'

export type ProcessSupervisionSetting = boolean | 'off' | 'prefer' | 'require'

export type SupervisionUnavailableReason = 'launcher-unavailable' | 'nested-launcher-unavailable'

const mode = z.enum(['off', 'prefer', 'require'])
const unavailableReason = z.enum([
  'launcher-unavailable',
  'nested-launcher-unavailable',
  'adapter-unverified',
  'writer-authority-not-transportable',
  'internal-pruner-permit-missing',
])

/** Backend selection, not proof of a process start, OS sandbox, or PLAN enforcement. */
export const subagentSupervisionSchema = z.discriminatedUnion('backend', [
  z.object({ mode, backend: z.literal('supervised-process') }).strict(),
  z.object({ mode: z.literal('prefer'), backend: z.literal('supervised-adapter') }).strict(),
  z.object({ mode, backend: z.literal('in-process'), reason: z.union([
    unavailableReason, z.literal('disabled'), z.literal('internal-parent-compaction'),
  ]) }).strict(),
  z.object({ mode: z.literal('require'), backend: z.literal('refused'), reason: unavailableReason }).strict(),
])

export type SubagentSupervision = z.infer<typeof subagentSupervisionSchema>
