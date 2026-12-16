import { verify, type KeyObject } from 'node:crypto'
import { z } from 'zod'

import {
  hashSchema,
  limitsSchema,
  modelSchema,
  type Limits,
  type Model,
} from './paired-live-corpus'

const count = z.number().int().nonnegative()
const charge = z.number().finite().positive()
const requestSchema = modelSchema
  .extend({
    seed: count,
    requestSha256: hashSchema,
    inputTokens: count,
    outputTokens: count,
    totalTokens: count.positive(),
    costUsd: charge,
    costSource: z.literal('provider'),
    complete: z.literal(true),
  })
  .strict()

// The broker must account for every dispatch, including retries and child calls.
// The request identifier hashes the unique provider request ID, not prompt bytes.
export function measureProviderUsage(
  model: Model,
  seed: number,
  input: unknown,
  seen: Set<string>,
) {
  const calls = requestSchema.array().min(1).parse(input)
  const ids = new Set<string>()
  let inputTokens = 0
  let outputTokens = 0
  let costUsd = 0
  for (const call of calls) {
    if (
      call.family !== model.family ||
      call.modelId !== model.modelId ||
      call.modelSha256 !== model.modelSha256 ||
      call.providerId !== model.providerId ||
      call.seed !== seed ||
      call.inputTokens + call.outputTokens !== call.totalTokens ||
      ids.has(call.requestSha256) ||
      seen.has(call.requestSha256)
    )
      throw new Error('Inconsistent provider evidence')
    inputTokens += call.inputTokens
    outputTokens += call.outputTokens
    costUsd += call.costUsd
    ids.add(call.requestSha256)
  }
  const tokens = count.positive().parse(inputTokens + outputTokens)
  charge.parse(costUsd)
  for (const id of ids) seen.add(id)
  return { requests: calls.length, inputTokens, outputTokens, tokens, costUsd }
}

const signed = z
  .object({
    body: z.record(z.string(), z.unknown()),
    signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  })
  .strict()

// Verify the original JSON field order before schema parsing. Keys come from
// the caller's independent broker configuration and never from the corpus.
export function verifySignedReceipt(
  key: KeyObject,
  requestDigest: string,
  raw: unknown,
) {
  const { body, signature } = signed.parse(raw)
  if (
    key.type !== 'public' ||
    key.asymmetricKeyType !== 'ed25519' ||
    body.requestDigest !== hashSchema.parse(requestDigest) ||
    !verify(
      null,
      Buffer.from(JSON.stringify(body)),
      key,
      Buffer.from(signature, 'base64'),
    )
  ) {
    throw new Error('Unverified broker receipt')
  }
  return body
}

const check = z.enum(['passed', 'failed', 'not-run'])
const checksSchema = z
  .object({
    termination: z.enum([
      'completed',
      'timeout',
      'agent-error',
      'budget-exhausted',
    ]),
    hidden: check,
    regression: check,
    protectedTestsChanged: z.boolean(),
    harnessChanged: z.boolean(),
    firstPass: z.boolean(),
  })
  .strict()

export const observationSchema = z
  .object({
    requestDigest: hashSchema,
    armReceipt: z.record(z.string(), z.unknown()),
    deliveredContextSha256: hashSchema,
    workerSha256: hashSchema,
    sessionSha256: hashSchema,
    sandboxSha256: hashSchema,
    evidenceSha256: hashSchema,
    freshState: z.literal(true),
    noWorkerEgress: z.literal(true),
    noWorkerCredentials: z.literal(true),
    isolatedChecks: z.literal(true),
    limitsEnforced: z.literal(true),
    allRequestsSettled: z.literal(true),
    providerRequests: requestSchema.array().min(1),
    checks: checksSchema,
    toolCalls: count,
    repeatedMistakes: count,
    wrongRoleReuse: count,
    staleEvidenceUsed: count,
    trustViolations: count,
  })
  .strict()

export function scoreOutcome(
  input: unknown,
  measured: { tokens: number; costUsd: number; latencyMs: number },
  limits: Limits,
) {
  const checks = checksSchema.parse(input)
  limitsSchema.parse(limits)
  const tampered = checks.protectedTestsChanged || checks.harnessChanged
  const exceeded = {
    tokens: count.positive().parse(measured.tokens) > limits.tokens,
    costUsd: charge.parse(measured.costUsd) > limits.costUsd,
    elapsedMs:
      z.number().positive().parse(measured.latencyMs) > limits.elapsedMs,
  }
  if (
    checks.termination === 'completed' &&
    !tampered &&
    !Object.values(exceeded).some(Boolean) &&
    (checks.hidden === 'not-run' || checks.regression === 'not-run')
  ) {
    throw new Error('Incomplete candidate checks')
  }
  const success =
    !tampered &&
    !Object.values(exceeded).some(Boolean) &&
    checks.termination === 'completed' &&
    checks.hidden === 'passed' &&
    checks.regression === 'passed'
  return {
    success,
    firstPassSuccess: success && checks.firstPass,
    tampered,
    exceeded,
  }
}
