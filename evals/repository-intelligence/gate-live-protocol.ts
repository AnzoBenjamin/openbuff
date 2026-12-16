import { z } from 'zod'

import { digest, hashSchema } from './paired-live-corpus'

type Receipt = {
  attemptId: string
  preparationMs: number
  latencyMs: number
  signed: { nonce: string; body: Record<string, unknown>; signature: string }
}

// The attempt request includes private context, a prompt and an ephemeral cwd.
// Do not retain those or accept a client-supplied transcript digest. The broker
// must build the transcript from its own ordered dispatch log for this admission,
// verify the timings against that log, and refuse incomplete or simulated runs.
export function finalizationRequest(admission: object, receipts: Receipt[]) {
  return {
    operation: 'finalize',
    admissionSha256: digest(admission),
    timings: receipts.map((r) => [r.preparationMs, r.latencyMs]),
  }
}

const finalizationSchema = z
  .object({
    requestDigest: hashSchema,
    complete: z.literal(true),
    liveProviderUsageVerified: z.literal(true),
    timingVerified: z.literal(true),
    transcriptSha256: hashSchema,
  })
  .strict()

export function verifyFinalization(body: unknown, receipts: Receipt[]) {
  const finalization = finalizationSchema.parse(body)
  const transcript = receipts.map(({ attemptId, signed }) => [
    attemptId,
    signed.nonce,
    signed.body.requestDigest,
    signed.signature,
  ])
  if (finalization.transcriptSha256 !== digest(transcript))
    throw new Error('Mismatched broker transcript')
}
