import { z } from 'zod/v4'

/** Receipt for retained bytes; the path is local to the SDK host. */
export const webArtifactSchema = z.object({
  path: z.string(),
  sha256: z.string(),
  bytes: z.number().int().nonnegative(),
  mediaType: z.enum([
    'text/plain',
    'image/png',
    'image/jpeg',
    'image/apng',
    'application/pdf',
  ]),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  expiresAt: z.string(),
})
export type WebArtifact = z.infer<typeof webArtifactSchema>

/** SDK-host evidence only; data is optional and never sent back to the model. */
export const browserEvidenceSchema = z.object({
  artifact: webArtifactSchema,
  status: z.enum(['local', 'inline', 'unavailable']),
  data: z.string().optional(),
  reason: z.string().optional(),
})
export type BrowserEvidence = z.infer<typeof browserEvidenceSchema>
