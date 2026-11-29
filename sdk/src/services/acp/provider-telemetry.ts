import { printModeProviderStatusSchema, printModeUsageSchema } from '@codebuff/common/types/print-mode'
import z from 'zod/v4'

import { sanitizeOutbound } from '../../serve/outbound-filter'

const CAPABILITY = 'openbuff.dev/providerTelemetry'
export const PROVIDER_TELEMETRY_OFFER = { [CAPABILITY]: 1 } as const
export const PROVIDER_TELEMETRY_NOTIFICATION = '_openbuff.dev/provider_telemetry'

export function offersProviderTelemetry(meta: unknown): boolean {
  return !!meta && typeof meta === 'object' && CAPABILITY in meta && meta[CAPABILITY] === 1
}

// These are labels, never endpoints, config, errors, headers, or credential
// env names. The host's captured credential roster also checks opaque values.
const label = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:/#@-]*$/)
  .refine((value) => !value.includes('://') && sanitizeOutbound(value) === value)
const status = printModeProviderStatusSchema.omit({ apiKeyEnv: true }).extend({
  model: label.optional(),
  nextModel: label.optional(),
  providerId: label.optional(),
  attemptId: label.optional(),
  candidateId: label.optional(),
  logicalModel: label.optional(),
  accountId: label.optional(),
  nextProviderId: label.optional(),
  nextAccountId: label.optional(),
})
const usage = printModeUsageSchema.omit({ costReason: true, cachePrefix: true }).extend({
  runId: label,
  agentId: label.optional(),
  model: label.optional(),
  providerId: label.optional(),
})
const eventSchema = z.discriminatedUnion('type', [status, usage])
export type ProviderTelemetryEvent = z.infer<typeof eventSchema>
export const providerTelemetryNotificationSchema = z.object({
  sessionId: z.string().min(1).max(512),
  event: eventSchema,
})
export const providerCostUsdSchema = z.object({
  currency: z.literal('USD'),
  amount: z.number().nonnegative(),
})

export function projectProviderTelemetry(event: unknown, credentials: readonly string[]) {
  if (!event || typeof event !== 'object') return undefined
  const projected = { ...event } as Record<string, unknown>
  for (const key of ['runId', 'agentId', 'model', 'nextModel', 'providerId', 'attemptId', 'candidateId', 'logicalModel', 'accountId', 'nextProviderId', 'nextAccountId']) {
    const value = projected[key]
    if (!label.safeParse(value).success || credentials.some((secret) =>
      secret.length > 0 && typeof value === 'string' && value.includes(secret),
    )) delete projected[key]
  }
  // Zod strips all unspecified fields. Keep only reported counts and settlement
  // facts; in particular no free-text provider error or cost diagnostic.
  const parsed = eventSchema.safeParse(projected)
  return parsed.success ? parsed.data : undefined
}
