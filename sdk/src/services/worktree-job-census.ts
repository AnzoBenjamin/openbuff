import {
  WORKSPACE_JOBS_MAX_ROWS,
  workspaceJobSummarySchema,
  workspaceJobsCapabilitiesSchema,
} from '@codebuff/common/types/served-jobs'
import { serviceFingerprintSchema } from '@codebuff/common/types/worktree-services'
import { z } from 'zod/v4'

import type { WorktreeServiceEvidence } from './worktree-service-reservations'

export const MAX_OWNERS = 32
export const worktreeScopeSchema = serviceFingerprintSchema
export const ownerGenerationSchema = z.uuid()
const ownedJob = workspaceJobSummarySchema.extend({
  service: z
    .strictObject({
      id: z.uuid(),
      fingerprint: serviceFingerprintSchema,
      ready: z.boolean(),
    })
    .optional(),
})
export const worktreeOwnerProjectionSchema = z
  .strictObject({
    capabilities: workspaceJobsCapabilitiesSchema.optional(),
    jobs: z.array(ownedJob).max(WORKSPACE_JOBS_MAX_ROWS),
    omitted: z.number().int().nonnegative().max(1_000_000),
  })
  .refine(
    ({ jobs }) =>
      jobs.every((job) => job.jobId.length <= 123) &&
      new Set(jobs.map(({ jobId }) => jobId)).size === jobs.length,
  )
export type WorktreeOwnerProjection = z.infer<
  typeof worktreeOwnerProjectionSchema
>
// Retain the optional report in the decoder for already-persisted v1 records from main.
// New publications carry only the original owner fields, including per-job service evidence.
export function projectWorktreeOwner(input: WorktreeOwnerProjection) {
  const { jobs, omitted } = worktreeOwnerProjectionSchema.parse(input)
  return { jobs, omitted }
}
const ownerSchema = z.strictObject({
  scope: worktreeScopeSchema,
  id: ownerGenerationSchema,
  proof: worktreeScopeSchema,
  at: z.number().int().nonnegative(),
  projection: worktreeOwnerProjectionSchema,
})
export const directorySchema = z
  .strictObject({
    version: z.literal(1),
    owners: z.array(ownerSchema).max(MAX_OWNERS),
  })
  .refine(
    ({ owners }) => new Set(owners.map(({ id }) => id)).size === owners.length,
  )
export type DirectoryState = z.infer<typeof directorySchema>
export type WorktreeOwnerCensus = z.infer<typeof ownerSchema>
export const publicJobId = (ownerId: string, jobId: string) =>
  `${ownerId}:${jobId}`

/** A known job must be present in exactly one current, authenticated owner. */
export function findServiceEvidence(
  owners: readonly WorktreeOwnerCensus[],
  scope: string,
  jobId: string,
  isLive: (owner: string) => boolean,
  serviceId?: string,
): WorktreeServiceEvidence | undefined {
  let result: WorktreeServiceEvidence | undefined
  for (const owner of owners) {
    if (owner.scope !== scope || !isLive(owner.id)) continue
    for (const job of owner.projection.jobs) {
      const tag = job.service
      const qualified = publicJobId(owner.id, job.jobId)
      if (
        !tag ||
        (serviceId
          ? tag.id !== serviceId || job.jobId !== jobId
          : qualified !== jobId)
      )
        continue
      if (result) return undefined
      result = {
        ...tag,
        jobId: qualified,
        state: job.state,
        cleanup: job.cleanup,
        canStop: job.canStop,
      }
    }
  }
  return result
}
