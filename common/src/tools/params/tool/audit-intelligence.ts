import z from 'zod/v4'
import { jsonToolResultSchema } from '../utils'
import { jsonObjectSchema } from '../../../types/json'
import type { $ToolParams } from '../../constants'

export const auditCoverageDomains = [
  'security',
  'correctness',
  'state-mutation',
  'error-handling',
  'performance',
  'dependency-hygiene',
  'test-coverage',
  'api-contract',
] as const

export const auditCoverageDomainSchema = z.enum(auditCoverageDomains)

/** Inventory and coverage group repository paths by their first directory. */
export function auditSubsystemId(file: string): string {
  const slash = file.indexOf('/')
  return slash === -1 ? '.' : file.slice(0, slash)
}
export const capabilityMaturitySchema = z.enum([
  'unknown',
  'absent',
  'partial',
  'unwired',
])
export const featureCompletenessStatusSchema = z.enum([
  'complete',
  'partial',
  'implemented_but_unreachable',
  'documented_but_unimplemented',
  'tested_without_runtime_wiring',
  'runtime_wired_without_failure_coverage',
  'unknown',
])

export const auditReadProofSchema = z
  .object({
    path: z.string().min(1).max(4096),
    read_capability: z.string().min(1).max(1024),
  })
  .strict()

export type AuditReadProof = z.infer<typeof auditReadProofSchema>

export const auditArtifactCustodySchema = z
  .object({
    session_slug: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9._-]+$/)
      .refine((value) => value !== '.' && value !== '..'),
    content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict()
  .describe(
    'Copy from write_audit_findings; identifies the exact retained artifact bytes for this shard.',
  )

function normalizeAuditCoverageInput(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  const snapshotId = record.snapshot_id ?? record.snapshotId
  const rawStructuralReceipts =
    record.structural_receipts ?? record.structuralReceipts
  const structuralReceipts = Array.isArray(rawStructuralReceipts)
    ? rawStructuralReceipts.map((receipt) => {
        if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
          return receipt
        }
        const item = receipt as Record<string, unknown>
        return {
          schema_version:
            item.schema_version ??
            item.schemaVersion ??
            (item.artifact === undefined ? 1 : undefined),
          snapshot_id: item.snapshot_id ?? item.snapshotId,
          shard_id: item.shard_id ?? item.shardId,
          subsystem_ids: item.subsystem_ids ?? item.subsystemIds,
          files: item.files,
          artifact: item.artifact,
          domains: Array.isArray(item.domains)
            ? item.domains.map((domain) =>
                domain === 'api-abi' ? 'api-contract' : domain,
              )
            : item.domains,
        }
      })
    : rawStructuralReceipts
  const rawFeatures = record.features ?? record.featureReceipts
  const features = Array.isArray(rawFeatures)
    ? rawFeatures.map((feature) => {
        if (!feature || typeof feature !== 'object' || Array.isArray(feature)) {
          return feature
        }
        const item = feature as Record<string, unknown>
        const evidence =
          item.evidence &&
          typeof item.evidence === 'object' &&
          !Array.isArray(item.evidence)
            ? (item.evidence as Record<string, unknown>)
            : {}
        return {
          schema_version: item.schema_version ?? item.schemaVersion ?? 1,
          snapshot_id: item.snapshot_id ?? item.snapshotId,
          feature: item.feature,
          evidence_kind: item.evidence_kind ?? item.evidenceKind,
          maturity: item.maturity,
          status: item.status,
          missing: item.missing,
          evidence: {
            entrypoints: evidence.entrypoints,
            implementation: evidence.implementation,
            consumers: evidence.consumers,
            tests: evidence.tests,
            docs: evidence.docs,
            failure_states: evidence.failure_states ?? evidence.failureStates,
          },
        }
      })
    : rawFeatures
  const rawReadProofs = record.read_proofs ?? record.readProofs
  return {
    ...record,
    snapshot_id: snapshotId,
    structural_receipts: structuralReceipts,
    features,
    read_proofs: Array.isArray(rawReadProofs)
      ? rawReadProofs.map((proof) => {
          if (!proof || typeof proof !== 'object' || Array.isArray(proof))
            return proof
          const { readCapability, ...item } = proof as Record<string, unknown>
          return {
            ...item,
            read_capability: item.read_capability ?? readCapability,
          }
        })
      : rawReadProofs,
    out_of_scope: record.out_of_scope ?? record.outOfScope,
  }
}

export const inspectCodebaseStructureParams = {
  toolName: 'inspect_codebase_structure',
  endsAgentStep: true,
  description:
    'Builds a snapshot-bound structural inventory of subsystems, entrypoints, routes, commands, public APIs, tests, manifests, and generated files without executing repository scripts.',
  inputSchema: z.object({ scope: z.array(z.string().min(1)).optional() }),
  outputSchema: jsonToolResultSchema(jsonObjectSchema),
} satisfies $ToolParams

export const inspectFeatureCompletenessParams = {
  toolName: 'inspect_feature_completeness',
  endsAgentStep: true,
  description:
    'Evaluates one claimed feature across entrypoints, implementation, consumers, tests, docs, and failure-state evidence against an exact structural snapshot. Returns a heuristic coverageReceipt for evaluate_audit_coverage. Whole-file read_files capabilities can substantiate its cited paths there.',
  inputSchema: z.object({
    feature: z.string().min(1),
    snapshot_id: z.string().min(1),
    scope: z.array(z.string().min(1)).optional(),
  }),
  outputSchema: jsonToolResultSchema(jsonObjectSchema),
} satisfies $ToolParams

export const evaluateAuditCoverageParams = {
  toolName: 'evaluate_audit_coverage',
  endsAgentStep: true,
  description:
    'Checks source inspection coverage against a freshly attested snapshot. Copy structuralReceipt from write_audit_findings including artifact custody; legacy geometry without custody cannot prove coverage. Copy coverageReceipt from inspect_feature_completeness. Every nested receipt carries its own snapshot id. Provide read_proofs with the exact project-relative path and opaque editAnchor.readCapability copied from each successful whole-file read_files result in this run. Evidence labels alone do not verify reads. Complete means source inspection, not runtime readiness.',
  inputSchema: z.preprocess(
    normalizeAuditCoverageInput,
    z.object({
      snapshot_id: z.string().min(1),
      structural_receipts: z.array(
        z
          .object({
            schema_version: z.literal(1),
            snapshot_id: z.string().min(1),
            shard_id: z.string().min(1),
            subsystem_ids: z.array(z.string().min(1)).min(1),
            files: z.array(z.string().min(1)).min(1),
            domains: z.array(auditCoverageDomainSchema).min(1),
            artifact: auditArtifactCustodySchema.optional(),
          })
          .strict(),
      ),
      features: z
        .array(
          z
            .object({
              schema_version: z.literal(1),
              snapshot_id: z.string().min(1),
              feature: z.string().min(1),
              evidence_kind: z.enum(['heuristic', 'verified']),
              maturity: capabilityMaturitySchema.optional(),
              status: featureCompletenessStatusSchema.optional(),
              missing: z.array(z.string()).optional(),
              evidence: z
                .object({
                  entrypoints: z.array(z.string()),
                  implementation: z.array(z.string()),
                  consumers: z.array(z.string()),
                  tests: z.array(z.string()),
                  docs: z.array(z.string()),
                  failure_states: z.array(z.string()),
                })
                .strict(),
            })
            .strict(),
        )
        .min(1),
      read_proofs: z.array(auditReadProofSchema).max(256).optional(),
      out_of_scope: z
        .array(z.object({ id: z.string(), reason: z.string().min(1) }))
        .optional(),
      scope: z.array(z.string().min(1)).optional(),
    }),
  ),
  outputSchema: jsonToolResultSchema(jsonObjectSchema),
} satisfies $ToolParams
