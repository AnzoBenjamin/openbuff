import { randomUUID } from 'node:crypto'
import path from 'node:path'
import z from 'zod/v4'

import {
  auditCoverageDomains,
  auditSubsystemId,
  evaluateAuditCoverageParams,
} from '@codebuff/common/tools/params/tool/audit-intelligence'
import { auditFindingSchema, writeAuditFindingsParams } from '@codebuff/common/tools/params/tool/write-audit-findings'
import { getConfirmedAppliedActionsV1 } from '@codebuff/common/tools/results/filesystem'
import {
  allowsAuditSynthesisFileCall,
  auditSynthesisBindingSchema,
  auditSynthesisWrittenReportSchema,
  confirmsAuditSynthesisReport,
} from '@codebuff/common/types/audit-synthesis'
import { getWriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import {
  createHostReadPolicy,
  deriveProjectOnlyReadPolicy,
} from '@codebuff/common/util/project-path-containment'

import { auditFeatureOutput, evaluateNativeAuditCoverage } from '../tools/audit-intelligence'
import { changeFile } from '../tools/change-file'
import { captureNodeMutationBroker } from '../tools/node-filesystem'
import { getFilesStructured } from '../tools/read-files'
import {
  auditFindingsArtifactPath,
  findFileMutationResult,
  writeAuditFindings,
} from '../tools/write-audit-findings'
import { captureAuditSnapshotAsync, confirmedAuditReads } from './audit-intelligence'
import {
  allocateAuditScratch,
  auditSessionsDirectory,
  captureWritableAuditScratch,
  createScopedAuditWriter,
} from './audit-scratch'
import { bindHostFileSystem, hasGuardedProjectReads } from './host-filesystem'

import type {
  AgentDefinition,
  AgentState,
} from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { AuditReadProof } from '@codebuff/common/tools/params/tool/audit-intelligence'
import type { FileMutationResultV1 } from '@codebuff/common/tools/results/filesystem'
import type { AuditLane, AuditSynthesisBinding } from '@codebuff/common/types/audit-synthesis'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { ToolResultOutput } from '@codebuff/common/types/messages/content-part'
import type { CodebaseInventory } from './audit-intelligence'

type DurableBinding = Extract<AuditSynthesisBinding, { lane: 'durable' }>
type Shard = Readonly<{
  subsystemId: string
  files: readonly Readonly<{ path: string; content: string }>[]
  domains: typeof auditCoverageDomains
  signal?: AbortSignal
}>

/** Private SDK host composition, not an agent tool, RunOptions field, or replay
 * input. The host chooses the lane/workspace and supplies foreground callbacks.
 * Workers receive data only; none of the callbacks can return authority. */
export type HostAuditOptions = {
  lane: AuditLane
  cwd: string
  fs: CodebuffFileSystem
  scope?: readonly string[]
  features: readonly string[]
  outOfScope?: readonly { id: string; reason: string }[]
  auditShard: (shard: Shard) => unknown | Promise<unknown>
  /** Host-selected trusted generator, never resolved from a model's role/ID. */
  handleSteps: NonNullable<AgentDefinition['handleSteps']>
  /** Private draft generation, with no tools, child dispatch or session history. */
  draft: (input: Readonly<{ evidence: string; signal?: AbortSignal }>) => unknown | Promise<unknown>
  signal?: AbortSignal
  logger?: Logger
}

export type HostAuditResult =
  | { status: 'inline'; lane: AuditLane; reason: string; inspectionComplete: false }
  | (z.output<typeof auditSynthesisWrittenReportSchema> & {
      lane: 'durable'
      inspectionComplete: true
      readinessComplete: false
    })

const inline = (lane: AuditLane, reason: string): HostAuditResult => ({
  status: 'inline',
  lane,
  reason,
  inspectionComplete: false,
})
const maxShards = 128
const maxFiles = 256 // Whole-read proof budget of the native coverage tool.
const maxSourceBytes = 1024 * 1024
const maxDraftBytes = 64 * 1024
const domains = Object.freeze([...auditCoverageDomains] as typeof auditCoverageDomains)
export const hostAuditWorkerOutput = z.strictObject({
  findings: z.array(auditFindingSchema).max(128),
  noIssuesFound: z.boolean(),
  coverage: z.strictObject({
    files: z.array(z.string()).max(maxFiles),
    domains: z.array(z.string()).max(domains.length),
  }),
})
const noop = () => {}
const silentLogger: Logger = { debug: noop, info: noop, warn: noop, error: noop }
const json = (value: unknown): ToolResultOutput[] => [
  { type: 'json', value: value as Extract<ToolResultOutput, { type: 'json' }>['value'] },
]
const exactMembers = (actual: readonly string[], expected: readonly string[]) => {
  const remaining = new Set(expected)
  return actual.length === expected.length && actual.every((value) => remaining.delete(value))
}

function planAssignments(inventory: CodebaseInventory, exclusions: HostAuditOptions['outOfScope']) {
  const outOfScope = (exclusions ?? []).map(({ id, reason }) => ({ id, reason: reason.trim() }))
  const directories = inventory.directoryDispositions ?? []
  const excluded = new Set(outOfScope.map(({ id }) => id))
  const known = new Set([
    ...inventory.subsystems.map(({ id }) => id),
    ...directories.filter(({ status }) => status === 'out-of-scope').map(({ id }) => id),
  ])
  if (
    excluded.size !== outOfScope.length ||
    outOfScope.some(({ id, reason }) => !known.has(id) || !reason) ||
    directories.some(({ id, status }) => status === 'out-of-scope' && !excluded.has(id))
  )
    return

  const assignments = new Map<string, string[]>()
  for (const { id } of inventory.subsystems) {
    if (!excluded.has(id)) assignments.set(id, [])
  }
  const requiredReadPaths = inventory.files.filter((file) => !excluded.has(auditSubsystemId(file)))
  if (
    !requiredReadPaths.length ||
    requiredReadPaths.length > maxFiles ||
    assignments.size > maxShards
  )
    return
  for (const file of requiredReadPaths) {
    const group = assignments.get(auditSubsystemId(file))
    if (!group) return
    group.push(file)
  }
  if ([...assignments.values()].some((paths) => !paths.length)) return
  // This backstop uses one deterministic native discovery partition per
  // subsystem. It does not infer the intent or credit of stock model children.
  return { assignments, outOfScope, requiredReadPaths }
}

function confirmsCreate(
  mutation: FileMutationResultV1 | undefined,
  callId: string,
  file: string,
  hash: string,
) {
  return (
    mutation?.outcome === 'applied' &&
    mutation.authorityReceipt?.status === 'committed' &&
    mutation.authorityReceipt.callId === callId &&
    mutation.authorityReceipt.actions.length === 1 &&
    mutation.authorityReceipt.actions[0]?.status === 'committed' &&
    Object.keys(mutation.authorityReceipt.finalHashes).length === 1 &&
    mutation.actions.length === 1 &&
    getConfirmedAppliedActionsV1(mutation).some(
      (action) =>
        action.action === 'create' &&
        action.index === 0 &&
        action.path === file &&
        action.destinationPath === undefined &&
        action.beforeHash === null &&
        action.afterHash === hash,
    )
  )
}

/** A single in-memory, foreground attempt. No serialized binding or caller
 * receipt may enter here. Only native, no-clobber creations from this invocation
 * can become recovery references in its private synthesis grant. */
export async function runHostAudit(options: HostAuditOptions): Promise<HostAuditResult> {
  const { lane, fs, signal, auditShard, handleSteps, draft, logger = silentLogger } = options
  if (lane !== 'durable') return inline(lane, 'no-write-lane')
  const cwd = path.resolve(options.cwd)
  const broker = captureNodeMutationBroker(fs)
  if (
    process.platform !== 'linux' ||
    broker?.workspaceRoot !== cwd ||
    fs.hostReadPolicy ||
    getWriterMutationConstraint()
  )
    return inline('unwritable', 'native-scratch-unavailable')
  const guarded = bindHostFileSystem(
    fs,
    deriveProjectOnlyReadPolicy(createHostReadPolicy(cwd, [], (value) => value)),
  )
  if (!hasGuardedProjectReads(guarded)) return inline('unwritable', 'native-scratch-unavailable')
  // Missing reads must never enumerate neighboring paths for suggestions.
  const readFs: CodebuffFileSystem = Object.create(guarded, {
    readdir: {
      value: async () => {
        throw new Error('Directory listing is outside an exact audit read')
      },
    },
  })

  let phase = 'scope-unverified'
  try {
    signal?.throwIfAborted()
    const scratch = await captureWritableAuditScratch(cwd).catch(() => undefined)
    if (!scratch) return inline('unwritable', 'native-scratch-unavailable')
    const scope = options.scope?.slice()
    const features = options.features.map((feature) => feature.trim())
    if (
      !features.length ||
      features.some((feature) => !feature) ||
      new Set(features).size !== features.length ||
      (scope &&
        (!scope.length ||
          scope.some(
            (prefix) =>
              /[\\\x00-\x1f\x7f]/.test(prefix) ||
              prefix.split('/').some((segment) => !segment || segment === '.' || segment === '..'),
          )))
    )
      return inline('durable', phase)
    const { inventory, featureRecords } = await captureAuditSnapshotAsync(
      cwd,
      scope,
      features,
      signal,
    )
    const snapshotId = inventory.snapshotId
    const plan = planAssignments(inventory, options.outOfScope)
    if (
      !plan ||
      scope?.some(
        (prefix) =>
          !inventory.files.some((file) => file === prefix || file.startsWith(`${prefix}/`)),
      )
    )
      return inline('durable', phase)

    phase = 'unverified-shard'
    const workspace = { root: cwd, issuer: { projectId: cwd, runId: randomUUID() } }
    // Obtain independent raw witnesses once for the bounded assignment set.
    // An edit between discovery and a worker read must not put unadmitted
    // bytes in an outbound packet, even when final re-attestation would fail.
    const { inventory: boundReads } = await captureAuditSnapshotAsync(cwd, scope, [], signal, plan.requiredReadPaths)
    if (boundReads.snapshotId !== snapshotId) return inline('durable', 'source-basis-changed')
    const read_proofs: AuditReadProof[] = []
    let sourceBytes = 0
    const sessionSlug = `audit-${randomUUID()}`
    const pending = []
    for (const [subsystemId, paths] of plan.assignments) {
      const read = await getFilesStructured({
        cwd,
        fs: readFs,
        filePaths: paths,
        capabilityIssuer: workspace.issuer,
        signal,
      })
      const files = []
      const shardProofs: AuditReadProof[] = []
      for (const [i, item] of read.results.entries()) {
        if (
          item.path !== paths[i] ||
          item.selector !== 'file' ||
          item.status !== 'ok' ||
          !item.complete ||
          item.template ||
          !item.editAnchor ||
          typeof item.content !== 'string'
        )
          return inline('durable', phase)
        sourceBytes += Buffer.byteLength(item.content)
        if (sourceBytes > maxSourceBytes) return inline('durable', phase)
        files.push(Object.freeze({ path: item.path, content: item.content }))
        shardProofs.push({ path: item.path, read_capability: item.editAnchor.readCapability })
      }
      if (files.length !== paths.length || confirmedAuditReads(boundReads, { issuer: workspace.issuer, proofs: shardProofs }).size !== paths.length)
        return inline('durable', 'source-basis-changed')
      read_proofs.push(...shardProofs)
      signal?.throwIfAborted()
      const submitted = hostAuditWorkerOutput.safeParse(
        await auditShard(
          Object.freeze({ subsystemId, files: Object.freeze(files), domains, signal }),
        ),
      )
      signal?.throwIfAborted()
      if (!submitted.success) return inline('durable', phase)
      const { findings, noIssuesFound, coverage } = submitted.data
      const parsed = writeAuditFindingsParams.inputSchema.safeParse({
        sessionSlug,
        snapshotId,
        shardId: `shard-${pending.length + 1}`,
        findings,
        noIssuesFound,
        coverage: { ...coverage, subsystemIds: [subsystemId], featureIds: [] },
      })
      if (
        !parsed.success ||
        !parsed.data.coverage.domains ||
        !exactMembers(parsed.data.coverage.files, paths) ||
        !exactMembers(parsed.data.coverage.domains, domains) ||
        parsed.data.findings.some(({ path: file }) => !paths.includes(file))
      )
        return inline('durable', phase)
      pending.push(parsed.data)
    }

    phase = 'native-scratch-unavailable'
    const parents = await allocateAuditScratch(cwd, scratch, sessionSlug, signal)
    const reportPath = `${auditSessionsDirectory}/${sessionSlug}/AUDIT-REPORT.md`
    const write = createScopedAuditWriter(
      cwd,
      broker,
      new Map([
        [reportPath, parents.report],
        ...pending.map((params) => [auditFindingsArtifactPath(params), parents.findings] as const),
      ]),
    )
    const structural_receipts = []
    const artifacts = []
    phase = 'shard-write-unconfirmed'
    for (const parameters of pending) {
      signal?.throwIfAborted()
      const file = auditFindingsArtifactPath(parameters)
      const callId = randomUUID()
      const { output, mutation } = await write(file, (fs) =>
        writeAuditFindings({ cwd, fs, parameters, signal, callId, logger }),
      )
      const compact = output[0]?.value
      if (
        !compact ||
        !('structuralReceipt' in compact) ||
        compact.artifactPath !== file ||
        compact.artifacts[0] !== file ||
        !confirmsCreate(mutation, callId, file, compact.contentHash)
      )
        return inline('durable', phase)
      const structural = compact.structuralReceipt
      const artifact = structural?.artifact
      if (
        !structural ||
        !artifact ||
        structural.snapshot_id !== snapshotId ||
        structural.shard_id !== parameters.shardId ||
        artifact.session_slug !== sessionSlug ||
        artifact.content_hash !== compact.contentHash
      )
        return inline('durable', phase)
      structural_receipts.push(structural)
      artifacts.push({
        path: file,
        reference: {
          schema_version: 1,
          snapshot_id: snapshotId,
          shard_id: structural.shard_id,
          artifact,
        },
      })
    }

    phase = 'coverage-incomplete'
    const input = evaluateAuditCoverageParams.inputSchema.parse({
      scope,
      snapshot_id: snapshotId,
      structural_receipts,
      read_proofs,
      features: featureRecords.map((record) => auditFeatureOutput(record).coverageReceipt),
      out_of_scope: plan.outOfScope,
    })
    const reattest = async () => {
      const [result] = await evaluateNativeAuditCoverage({
        input,
        workspace,
        signal,
        requiredReadPaths: plan.requiredReadPaths,
      })
      return (
        result?.value?.snapshotId === snapshotId &&
        result.value.inspectionComplete === true &&
        result.value.assurance === 'source_inspection'
      )
    }
    if (!(await reattest())) return inline('durable', phase)
    const binding = auditSynthesisBindingSchema.parse({
      schemaVersion: 1,
      lane,
      inspection: 'source_inspection',
      sessionSlug,
      snapshotId,
      expectedShardIds: pending.map(({ shardId }) => shardId),
      artifacts,
      reportPath,
    })
    if (binding.lane !== 'durable') return inline('durable', phase)
    phase = 'synthesis-unconfirmed'
    return await render({
      cwd,
      readFs,
      binding,
      write,
      reattest,
      handleSteps,
      draft,
      signal,
      logger,
    })
  } catch {
    return inline(
      phase === 'native-scratch-unavailable' ? 'unwritable' : 'durable',
      signal?.aborted ? 'cancelled' : phase,
    )
  }
}

async function render(
  params: {
    cwd: string
    readFs: CodebuffFileSystem
    binding: DurableBinding
    write: ReturnType<typeof createScopedAuditWriter>
    reattest: () => Promise<boolean>
  } & Pick<HostAuditOptions, 'handleSteps' | 'draft' | 'signal'> & { logger: Logger },
): Promise<HostAuditResult> {
  const { cwd, readFs, binding, write, reattest, handleSteps, draft, signal, logger } = params
  const runId = randomUUID()
  const agentState: AgentState = {
    agentId: `audit-render-${runId}`,
    runId,
    parentId: undefined,
    messageHistory: [],
    output: undefined,
    systemPrompt: '',
    toolDefinitions: {},
    contextTokenCount: 0,
  }
  const remaining = new Map(
    binding.artifacts.map(({ path, reference }) => [path, reference.artifact.content_hash]),
  )
  const refused = () => inline('durable', 'synthesis-unconfirmed')
  const gen = handleSteps({
    agentState,
    config: { auditSynthesis: structuredClone(binding) },
    logger,
  })
  let evidence: string | undefined
  let expectedDraft: string | undefined
  let native: FileMutationResultV1 | undefined
  try {
    let step = gen.next()
    for (let i = 0; i < binding.artifacts.length + 4 && !step.done; i++) {
      signal?.throwIfAborted()
      const call = step.value
      let toolResult: ToolResultOutput[] | undefined
      let nResponses: string[] | undefined
      if (typeof call !== 'object') return refused()
      if ('type' in call) {
        if (call.type !== 'GENERATE_N' || call.n !== 1 || !evidence || expectedDraft)
          return refused()
        const text = await draft({ evidence, signal })
        if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) >= maxDraftBytes)
          return refused()
        expectedDraft = `${text.trim()}\n`
        nResponses = [text]
      } else if (call.toolName === 'add_message') {
        if (
          remaining.size ||
          evidence ||
          call.input.role !== 'user' ||
          typeof call.input.content !== 'string' ||
          Buffer.byteLength(call.input.content) > 512 * 1024
        )
          return refused()
        evidence = call.input.content
      } else if (call.toolName === 'set_output') {
        const summary = auditSynthesisWrittenReportSchema.safeParse(call.input)
        if (
          !summary.success ||
          !confirmsAuditSynthesisReport(binding, summary.data, native) ||
          !gen.next({ agentState, stepsComplete: false, toolResult: undefined }).done
        )
          return refused()
        return {
          ...summary.data,
          lane: 'durable',
          inspectionComplete: true,
          readinessComplete: false,
        }
      } else {
        if (!allowsAuditSynthesisFileCall(binding, call.toolName, call.input)) return refused()
        if (call.toolName === 'read_files') {
          const files = call.input.paths?.slice()
          if (evidence || !files?.length || !files.every((file) => remaining.has(file)))
            return refused()
          const read = await getFilesStructured({
            cwd,
            fs: readFs,
            filePaths: files,
            capabilityIssuer: { projectId: cwd, runId },
            signal,
          })
          if (read.results.length !== files.length) return refused()
          for (const [i, item] of read.results.entries()) {
            const hash = remaining.get(item.path)
            if (
              !hash ||
              item.path !== files[i] ||
              item.selector !== 'file' ||
              item.status !== 'ok' ||
              !item.complete ||
              item.template ||
              typeof item.content !== 'string' ||
              getExactContentHash(item.content) !== hash
            )
              return refused()
            remaining.delete(item.path)
          }
          toolResult = json(read)
        } else if (call.toolName === 'edit_transaction') {
          const [edit] = call.input.edits
          if (
            !expectedDraft ||
            native ||
            !edit ||
            typeof edit === 'string' ||
            edit.type !== 'create' ||
            edit.content !== expectedDraft ||
            !(await reattest())
          )
            return refused()
          const content = expectedDraft
          const callId = randomUUID()
          const output = await write(binding.reportPath, (fs) =>
            changeFile({
              parameters: { type: 'file', path: binding.reportPath, content, expectedHash: null },
              cwd,
              fs,
              callId,
              signal,
              logger,
            }),
          )
          native = findFileMutationResult(output)
          if (!confirmsCreate(native, callId, binding.reportPath, getExactContentHash(content)))
            return refused()
          toolResult = structuredClone(output)
        } else return refused()
      }
      signal?.throwIfAborted()
      step = gen.next({ agentState, stepsComplete: false, toolResult, nResponses })
    }
    return refused()
  } finally {
    gen.return()
  }
}
