import path from 'node:path'

import {
  evaluateAuditCoverageParams,
  inspectCodebaseStructureParams,
  inspectFeatureCompletenessParams,
} from '@codebuff/common/tools/params/tool/audit-intelligence'
import type { ReadCapabilityIssuer } from '@codebuff/common/util/content-hash'
import type { output } from 'zod/v4'

import {
  captureAuditSnapshot,
  captureAuditSnapshotAsync,
  confirmedAuditReads,
  evaluateAuditCoverage,
  inspectCodebaseStructure,
} from '../services/audit-intelligence'
import type {
  CodebaseInventory,
  FeatureCompletenessRecord,
} from '../services/audit-intelligence'
import type { CodebuffToolOutput } from '../../../common/src/tools/list'
import type { JSONObject } from '../../../common/src/types/json'
import { createNodeFileSystem } from './node-filesystem'
import { recoverAuditFindings } from './write-audit-findings'

const json = (value: JSONObject): [{ type: 'json'; value: JSONObject }] => [
  { type: 'json', value },
]

// Cache only scope discovery; an ID hit never authorizes bytes or membership.
const scopeCache = new Map<string, string[] | undefined>()
const scopeCacheLimit = 16

function cacheScope(inventory: CodebaseInventory): void {
  const key = `${inventory.root}\0${inventory.snapshotId}`
  if (scopeCache.has(key)) return
  if (scopeCache.size >= scopeCacheLimit) {
    const oldest = scopeCache.keys().next().value
    if (oldest !== undefined) scopeCache.delete(oldest)
  }
  scopeCache.set(key, inventory.scope?.slice())
}

type AttestationError = { errorMessage: string; sourceBinding: JSONObject }

function checkAttestation(
  capture: ReturnType<typeof captureAuditSnapshot>,
  snapshotId: string,
): ReturnType<typeof captureAuditSnapshot> | AttestationError {
  const { inventory } = capture
  if (inventory.snapshotId !== snapshotId)
    return {
      errorMessage:
        'The codebase snapshot is stale. Re-run inspect_codebase_structure.',
      sourceBinding: {
        status: 'stale',
        expectedSnapshotId: snapshotId,
        observedSnapshotId: inventory.snapshotId,
      },
    }
  cacheScope(inventory)
  return capture
}

function unavailable(error: unknown, snapshotId?: string): AttestationError {
  return {
    errorMessage: error instanceof Error ? error.message : String(error),
    sourceBinding: {
      status: 'unavailable',
      ...(snapshotId === undefined ? {} : { expectedSnapshotId: snapshotId }),
    },
  }
}

function auditFailure(
  error: unknown,
  signal?: AbortSignal,
  snapshotId?: string,
): AttestationError {
  if (!signal?.aborted) return unavailable(error, snapshotId)
  return {
    errorMessage: 'Audit source attestation was cancelled.',
    sourceBinding: {
      status: 'cancelled',
      ...(snapshotId === undefined ? {} : { expectedSnapshotId: snapshotId }),
    },
  }
}

function snapshotScope(cwd: string, snapshotId: string, scope?: string[]) {
  return scope ?? scopeCache.get(`${path.resolve(cwd)}\0${snapshotId}`)
}

function attestInventory(
  cwd: string,
  snapshotId: string,
  scope?: string[],
  features: readonly string[] = [],
): ReturnType<typeof captureAuditSnapshot> | AttestationError {
  try {
    return checkAttestation(
      captureAuditSnapshot(
        cwd,
        snapshotScope(cwd, snapshotId, scope),
        features,
      ),
      snapshotId,
    )
  } catch (error) {
    return unavailable(error, snapshotId)
  }
}

export function inspectCodebaseStructureTool(
  cwd: string,
  scope?: string[],
): CodebuffToolOutput<'inspect_codebase_structure'> {
  const inventory = inspectCodebaseStructure(cwd, scope)
  cacheScope(inventory)
  return json(inventory as unknown as JSONObject)
}

export function inspectFeatureCompletenessTool(
  cwd: string,
  input: { feature: string; snapshot_id: string; scope?: string[] },
): CodebuffToolOutput<'inspect_feature_completeness'> {
  const attestation = attestInventory(cwd, input.snapshot_id, input.scope, [
    input.feature,
  ])
  if ('errorMessage' in attestation) return json(attestation)
  return json(auditFeatureOutput(attestation.featureRecords[0]!))
}

// Optional SDK host bridge. The existing single-feature tool stays synchronous.
// A batch shares one root, scope and expected ID, never freshness across calls.
export async function inspectFeatureCompletenessBatchTool(
  cwd: string,
  input: { features: string[]; snapshot_id: string; scope?: string[] },
  signal?: AbortSignal,
): Promise<[{ type: 'json'; value: JSONObject }]> {
  const snapshotId = input.snapshot_id
  try {
    const capture = await captureAuditSnapshotAsync(
      cwd,
      snapshotScope(cwd, snapshotId, input.scope),
      input.features,
      signal,
    )
    signal?.throwIfAborted()
    const attestation = checkAttestation(capture, snapshotId)
    if ('errorMessage' in attestation) return json(attestation)
    return json({ records: attestation.featureRecords.map(auditFeatureOutput) })
  } catch (error) {
    return json(auditFailure(error, signal, snapshotId))
  }
}

export function auditFeatureOutput(record: FeatureCompletenessRecord): JSONObject {
  const { failureStates, ...evidence } = record.evidence
  return {
    ...record,
    coverageReceipt: {
      schema_version: 1,
      snapshot_id: record.snapshotId,
      feature: record.feature,
      evidence_kind: record.evidenceKind,
      maturity: record.maturity,
      status: record.status,
      missing: record.missing,
      evidence: {
        ...evidence,
        failure_states: failureStates,
      },
    },
  } as unknown as JSONObject
}

type CoverageInput = output<typeof evaluateAuditCoverageParams.inputSchema>

export function evaluateAuditCoverageTool(
  cwd: string,
  input: CoverageInput,
): CodebuffToolOutput<'evaluate_audit_coverage'> {
  const attestation = attestInventory(
    cwd,
    input.snapshot_id,
    input.scope,
    featureNames(input),
  )
  if ('errorMessage' in attestation) return json(attestation)
  // The sync compatibility tool has no admitted run / read issuer.
  return renderCoverage(attestation, input)
}

type WireStructuralReceipt = CoverageInput['structural_receipts'][number]

function featureNames(input: CoverageInput): string[] {
  return [...new Set(input.features.map((receipt) => receipt.feature))]
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function samePaths(a: readonly string[], b: readonly string[]): boolean {
  if (sameList(a, b)) return true
  if (a.length !== b.length) return false
  const expected = new Set(b)
  return a.every((file) => expected.delete(file))
}

async function attestStructuralReceipts(
  root: string,
  input: CoverageInput,
  signal?: AbortSignal,
) {
  const accepted: WireStructuralReceipt[] = []
  const invalid: string[] = []
  const fs = createNodeFileSystem()
  const recoveries = new Map<
    string,
    Awaited<ReturnType<typeof recoverAuditFindings>>
  >()
  for (const submitted of input.structural_receipts) {
    signal?.throwIfAborted()
    const { schema_version, snapshot_id, shard_id, artifact } = submitted
    if (!artifact || snapshot_id !== input.snapshot_id) {
      invalid.push(shard_id)
      continue
    }
    const key = `${artifact.session_slug}/${shard_id}/${artifact.content_hash}`
    let recovered = recoveries.get(key)
    if (!recovered) {
      recovered = await recoverAuditFindings({
        cwd: root,
        fs,
        signal,
        reference: { schema_version, snapshot_id, shard_id, artifact },
      })
      recoveries.set(key, recovered)
    }
    signal?.throwIfAborted()
    const canonical =
      recovered.status === 'recovered' && recovered.receipt.structuralReceipt
    if (
      !canonical ||
      !sameList(submitted.subsystem_ids, canonical.subsystem_ids) ||
      !sameList(submitted.files, canonical.files) ||
      !sameList(submitted.domains, canonical.domains)
    ) {
      invalid.push(shard_id)
      continue
    }
    accepted.push(canonical)
  }
  return { accepted, invalid }
}

function renderCoverage(
  capture: ReturnType<typeof captureAuditSnapshot>,
  input: CoverageInput,
  issuer?: ReadCapabilityIssuer,
  structural?: Awaited<ReturnType<typeof attestStructuralReceipts>>,
): CodebuffToolOutput<'evaluate_audit_coverage'> {
  const { inventory } = capture
  const captured = new Map(
    capture.featureRecords.map((record) => [record.feature, record]),
  )
  const structuralReceipts = (
    structural?.accepted ?? input.structural_receipts
  ).map((receipt) => ({
    schemaVersion: receipt.schema_version,
    snapshotId: receipt.snapshot_id,
    shardId: receipt.shard_id,
    subsystemIds: receipt.subsystem_ids,
    files: receipt.files,
    domains: receipt.domains,
  }))
  const featureRecords: FeatureCompletenessRecord[] = input.features.map(
    (receipt) => {
      const { failure_states, ...paths } = receipt.evidence
      const evidence = { ...paths, failureStates: failure_states }
      const canonical = captured.get(receipt.feature)
      if (
        canonical &&
        receipt.snapshot_id === canonical.snapshotId &&
        (receipt.status === undefined || receipt.status === canonical.status) &&
        (receipt.maturity === undefined ||
          receipt.maturity === canonical.maturity) &&
        (receipt.missing === undefined ||
          sameList(receipt.missing, canonical.missing)) &&
        (Object.keys(evidence) as Array<keyof typeof evidence>).every((key) =>
          samePaths(evidence[key], canonical.evidence[key]),
        )
      )
        return canonical
      // Keep an invalid receipt visible to the evaluator; it has no producer
      // attestation and cannot be promoted even with valid reads of its paths.
      return {
        feature: receipt.feature,
        snapshotId: receipt.snapshot_id,
        evidenceKind: 'heuristic',
        evidence,
        status: 'unknown',
        missing: Object.entries(evidence)
          .filter(([, files]) => files.length === 0)
          .map(([name]) => name),
      }
    },
  )
  return json(
    evaluateAuditCoverage({
      inventory,
      structuralReceipts,
      invalidStructuralReceipts: structural?.invalid,
      featureRecords,
      outOfScope: input.out_of_scope,
      readEvidence:
        issuer && input.read_proofs
          ? { issuer, proofs: input.read_proofs }
          : undefined,
    }) as unknown as JSONObject,
  )
}

export type NativeAuditWorkspace = Readonly<{
  root: string
  issuer?: ReadCapabilityIssuer
}>

/** Host admission can additionally require same-run full reads of every
 * assigned file, not just the paths used by the native feature probes. */
export async function evaluateNativeAuditCoverage(params: {
  input: CoverageInput
  workspace: NativeAuditWorkspace
  signal?: AbortSignal
  requiredReadPaths?: readonly string[]
}): Promise<CodebuffToolOutput<'evaluate_audit_coverage'>> {
  const { input, workspace, signal, requiredReadPaths } = params
  const { root, issuer } = workspace
  try {
    const scope = requiredReadPaths
      ? input.scope
      : snapshotScope(root, input.snapshot_id, input.scope)
    const readEvidence = issuer && input.read_proofs
      ? { issuer, proofs: input.read_proofs }
      : undefined
    const structural = await attestStructuralReceipts(root, input, signal)
    // All compatible probes and read witnesses share one fresh byte pass.
    const capture = await captureAuditSnapshotAsync(
      root,
      scope,
      featureNames(input),
      signal,
      readEvidence?.proofs.map(({ path }) => path),
    )
    signal?.throwIfAborted()
    const attested = checkAttestation(capture, input.snapshot_id)
    if ('errorMessage' in attested) return json(attested)
    if (requiredReadPaths) {
      const confirmed = confirmedAuditReads(attested.inventory, readEvidence)
      if (!requiredReadPaths.every((file) => confirmed.has(file)))
        throw new Error('Not every assigned audit file has a matching whole-read proof.')
    }
    return renderCoverage(attested, input, issuer, structural)
  } catch (error) {
    return json(auditFailure(error, signal, input.snapshot_id))
  }
}

type NativeAuditTool =
  | 'inspect_codebase_structure'
  | 'inspect_feature_completeness'
  | 'evaluate_audit_coverage'

export function isNativeAuditTool(tool: string): tool is NativeAuditTool {
  return (
    tool === 'inspect_codebase_structure' ||
    tool === 'inspect_feature_completeness' ||
    tool === 'evaluate_audit_coverage'
  )
}

export async function dispatchNativeAuditTool(params: {
  tool: NativeAuditTool
  input: unknown
  workspace?: NativeAuditWorkspace
  signal?: AbortSignal
}): Promise<[{ type: 'json'; value: JSONObject }]> {
  const { tool, workspace, signal } = params
  let snapshotId: string | undefined
  try {
    signal?.throwIfAborted()
    if (!workspace)
      throw new Error(
        'Native audit requires the host-owned, unfiltered disk workspace.',
      )
    const { root } = workspace
    if (tool === 'inspect_codebase_structure') {
      const input = inspectCodebaseStructureParams.inputSchema.parse(
        params.input,
      )
      const { inventory } = await captureAuditSnapshotAsync(
        root,
        input.scope,
        [],
        signal,
      )
      signal?.throwIfAborted()
      cacheScope(inventory)
      return json(inventory as unknown as JSONObject)
    }
    if (tool === 'inspect_feature_completeness') {
      const input = inspectFeatureCompletenessParams.inputSchema.parse(
        params.input,
      )
      snapshotId = input.snapshot_id
      const scope = snapshotScope(root, snapshotId, input.scope)
      const capture = await captureAuditSnapshotAsync(
        root,
        scope,
        [input.feature],
        signal,
      )
      signal?.throwIfAborted()
      const attested = checkAttestation(capture, snapshotId)
      return 'errorMessage' in attested
        ? json(attested)
        : json(auditFeatureOutput(attested.featureRecords[0]!))
    }
    const input = evaluateAuditCoverageParams.inputSchema.parse(params.input)
    snapshotId = input.snapshot_id
    return await evaluateNativeAuditCoverage({ input, workspace, signal })
  } catch (error) {
    return json(auditFailure(error, signal, snapshotId))
  }
}
