import z from 'zod/v4'

import {
  fileMutationResultV1Schema,
  getConfirmedAppliedActionsV1,
} from '../tools/results/filesystem'
import { auditArtifactCustodySchema } from '../tools/params/tool/audit-intelligence'
import { auditIdentifierSchema } from '../tools/params/tool/write-audit-findings'

export type AuditLane = 'durable' | 'plan' | 'read-only' | 'unwritable'

// Host metadata, never a model-facing spawn parameter. Being well-formed does
// not confer custody: the host must first join the expected shards, recover
// their exact artifacts, and confirm complete current source inspection.
export const auditSynthesisBindingSchema = z.discriminatedUnion('lane', [
  z.strictObject({
    schemaVersion: z.literal(1),
    lane: z.enum(['plan', 'read-only', 'unwritable']),
  }),
  z
    .strictObject({
      schemaVersion: z.literal(1),
      lane: z.literal('durable'),
      inspection: z.literal('source_inspection'),
      sessionSlug: auditIdentifierSchema,
      snapshotId: auditIdentifierSchema,
      expectedShardIds: z.array(auditIdentifierSchema).min(1).max(128),
      artifacts: z
        .array(
          z.strictObject({
            path: z.string(),
            reference: z.strictObject({
              schema_version: z.literal(1),
              snapshot_id: auditIdentifierSchema,
              shard_id: auditIdentifierSchema,
              artifact: auditArtifactCustodySchema,
            }),
          }),
        )
        .min(1)
        .max(128),
      reportPath: z.string(),
    })
    .refine((binding) => {
      const {
        sessionSlug,
        snapshotId,
        expectedShardIds,
        artifacts,
        reportPath,
      } = binding
      const base = `.agents/sessions/${sessionSlug}`
      const remaining = new Set(expectedShardIds)
      return (
        remaining.size === expectedShardIds.length &&
        artifacts.length === expectedShardIds.length &&
        reportPath === `${base}/AUDIT-REPORT.md` &&
        artifacts.every(
          ({ path, reference }) =>
            reference.snapshot_id === snapshotId &&
            reference.artifact.session_slug === sessionSlug &&
            path === `${base}/findings/${reference.shard_id}.md` &&
            remaining.delete(reference.shard_id),
        )
      )
    }, 'Bind one snapshot and session to exactly one artifact per expected shard and the canonical report path.'),
])

export type AuditSynthesisBinding = z.output<typeof auditSynthesisBindingSchema>

export const auditSynthesisWrittenReportSchema = z.strictObject({
  status: z.literal('written'),
  message: z.string().min(1),
  reportPath: z.string(),
  reportReceipt: z.strictObject({
    schemaVersion: z.literal(1),
    sessionSlug: auditIdentifierSchema,
    snapshotId: auditIdentifierSchema,
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    mutationReceiptId: z.string().min(1),
  }),
})

/** `nativeMutation` must be the correlated SDK effect for this actor/action,
 * never a mutation-shaped value taken out of assistant or child output. */
export function confirmsAuditSynthesisReport(
  binding: AuditSynthesisBinding | undefined,
  output: unknown,
  nativeMutation: unknown,
): boolean {
  if (binding?.lane !== 'durable') return false
  const report = auditSynthesisWrittenReportSchema.safeParse(output)
  const mutation = fileMutationResultV1Schema.safeParse(nativeMutation)
  if (
    !report.success ||
    !mutation.success ||
    mutation.data.outcome !== 'applied' ||
    mutation.data.authorityReceipt?.status !== 'committed' ||
    mutation.data.authorityReceipt.actions.length !== 1 ||
    Object.keys(mutation.data.authorityReceipt.finalHashes).length !== 1 ||
    mutation.data.actions.length !== 1
  )
    return false
  const { reportPath, reportReceipt } = report.data
  if (
    reportPath !== binding.reportPath ||
    reportReceipt.sessionSlug !== binding.sessionSlug ||
    reportReceipt.snapshotId !== binding.snapshotId ||
    reportReceipt.mutationReceiptId !== mutation.data.receiptId
  )
    return false
  return getConfirmedAppliedActionsV1(mutation.data).some(
    (action) =>
      action.action === 'create' &&
      action.index === 0 &&
      mutation.data.authorityReceipt?.actions[0]?.status === 'committed' &&
      action.path === reportPath &&
      action.destinationPath === undefined &&
      action.beforeHash === null &&
      action.afterHash === reportReceipt.contentHash,
  )
}

const readInput = z.strictObject({ paths: z.array(z.string()).min(1).max(128) })
const createInput = z.strictObject({
  edits: z.tuple([
    z.strictObject({
      type: z.literal('create'),
      path: z.string(),
      content: z
        .string()
        .min(1)
        .max(64 * 1024),
    }),
  ]),
})

/** Lexical dispatch ceiling for the authenticated synthesis actor. Enforce in
 * addition to guarded project reads and exact-path, exclusive native creation;
 * a symlink/alias or a generic tool override is not an authorized operation. */
export function allowsAuditSynthesisFileCall(
  binding: AuditSynthesisBinding | undefined,
  toolName: string,
  input: unknown,
): boolean {
  if (binding?.lane !== 'durable') return false
  if (toolName === 'read_files') {
    const read = readInput.safeParse(input)
    if (!read.success) return false
    const allowed = new Set(binding.artifacts.map(({ path }) => path))
    return read.data.paths.every((path) => allowed.delete(path))
  }
  if (toolName === 'edit_transaction') {
    const create = createInput.safeParse(input)
    return create.success && create.data.edits[0].path === binding.reportPath
  }
  return false
}
