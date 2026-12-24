import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { createTwoFilesPatch } from 'diff'

import {
  evaluateProposalProfileToolCall,
  normalizeProposalPath,
  PROPOSAL_PROFILE_ALLOWED_TOOLS,
  validatePatchProposal,
  type PatchProposal,
  type PatchProposalLimits,
  type ProposalProfileDecision,
} from '@codebuff/common/types/patch-proposal'

import {
  materializeCandidate,
  type CandidatePatchFile,
  type InputManifest,
} from './candidate-staging'

export type VerifiedPatchProposalEdit = Readonly<{
  path: string
  preimageSha256: string
  postimageSha256: string
  changedBytes: number
  unifiedDiff: string
}>

export type VerifiedPatchProposal = Readonly<{
  proposalId: string
  basisId: string
  hypothesis: string
  diagnosticIds: readonly string[]
  tradeOffs: readonly string[]
  edits: readonly VerifiedPatchProposalEdit[]
  patches: readonly CandidatePatchFile[]
  totalChangedBytes: number
  /** Proposal validation never mutates the live checkout. */
  liveCheckoutUntouched: true
}>

export type VerifyPatchProposalResult =
  | Readonly<{ ok: true; verified: VerifiedPatchProposal }>
  | Readonly<{
      ok: false
      code:
        | 'VALIDATION_FAILED'
        | 'PREIMAGE_MISMATCH'
        | 'POSTIMAGE_MISMATCH'
        | 'SCRATCH_MATERIALIZATION_FAILED'
      reason: string
    }>

const sha256 = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex')

/**
 * Host-side read-only proposal profile guard enforced at spawn and every tool dispatch.
 * Tracks bounded read bytes and tool-call count, and denies writes, terminal,
 * tool expansion, nested delegation, and out-of-scope file reads.
 */
export function createProposalProfileGuard(options: Readonly<{
  approvedReadPaths: readonly string[]
  maxToolCalls?: number
  maxReadBytes?: number
}>) {
  const approvedSet = new Set<string>()
  for (const p of options.approvedReadPaths) {
    const norm = normalizeProposalPath(p)
    if (norm) approvedSet.add(norm)
  }
  const maxToolCalls = options.maxToolCalls ?? 24
  const maxReadBytes = options.maxReadBytes ?? 2 * 1024 * 1024
  let toolCalls = 0
  let bytesRead = 0

  const admitToolCall = (input: {
    toolName: string
    nestedDelegation?: boolean
    requestedPaths?: readonly string[]
    estimatedReadBytes?: number
  }): ProposalProfileDecision => {
    const policy = evaluateProposalProfileToolCall({
      toolName: input.toolName,
      nestedDelegation: input.nestedDelegation,
      requestedPaths: input.requestedPaths,
      approvedReadPaths: approvedSet,
    })
    if (!policy.allowed) return policy

    if (toolCalls >= maxToolCalls) {
      return {
        allowed: false,
        code: 'BUDGET_EXCEEDED',
        reason: `Proposal profile tool-call budget exhausted (${maxToolCalls}).`,
      }
    }
    if (!Number.isSafeInteger(maxReadBytes) || !Number.isSafeInteger(maxToolCalls) ||
        !Number.isSafeInteger(input.estimatedReadBytes ?? 0) || (input.estimatedReadBytes ?? 0) < 0) {
      return { allowed: false, code: 'BUDGET_EXCEEDED', reason: 'Invalid proposal read budget.' }
    }
    const nextBytes = bytesRead + (input.estimatedReadBytes ?? 0)
    if (nextBytes > maxReadBytes) {
      return {
        allowed: false,
        code: 'BUDGET_EXCEEDED',
        reason: `Proposal profile read byte budget exhausted (${nextBytes} > ${maxReadBytes}).`,
      }
    }
    toolCalls++
    bytesRead = nextBytes
    return { allowed: true }
  }

  return Object.freeze({
    admitToolCall,
    stats: () => Object.freeze({ toolCalls, bytesRead, maxToolCalls, maxReadBytes }),
  })
}

export type ProposalDispatchDenial = Readonly<{
  toolName: string
  code: string
  reason: string
  requestedPaths: readonly string[]
}>

function extractRequestedPaths(input: Record<string, unknown> | undefined): string[] {
  if (!input) return []
  const out: string[] = []
  const pushIfString = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) out.push(v)
  }
  for (const key of ['path', 'file_path', 'filePath', 'targetPath']) {
    pushIfString(input[key])
  }
  for (const key of ['paths', 'files', 'filePaths']) {
    const val = input[key]
    if (Array.isArray(val)) {
      for (const item of val) pushIfString(item)
    }
  }
  return out
}

/**
 * TV-05b host-side PatchProposal spawn and dispatch enforcer.
 * - `filterSpawnTools`: strips all mutation, terminal, and delegation tools at child spawn time.
 * - `dispatchTool`: intercepts every tool call before execution, enforces the read-only
 *   proposal profile, blocks nested delegation and out-of-scope reads, and records denials
 *   without invoking the underlying tool handler.
 */
export function createHostProposalDispatchInterceptor(options: Readonly<{
  approvedReadPaths: readonly string[]
  maxToolCalls?: number
  maxReadBytes?: number
}>) {
  const guard = createProposalProfileGuard(options)
  const deniedCalls: ProposalDispatchDenial[] = []

  const filterSpawnTools = (requestedTools: readonly string[]): readonly string[] =>
    Object.freeze(
      requestedTools.filter((tool) => PROPOSAL_PROFILE_ALLOWED_TOOLS.has(tool)),
    )

  const dispatchTool = async <TResult>(
    call: Readonly<{
      toolName: string
      input?: Record<string, unknown>
      nestedDelegation?: boolean
      estimatedReadBytes?: number
    }>,
    handler: () => Promise<TResult> | TResult,
  ): Promise<
    | Readonly<{ allowed: true; result: TResult }>
    | Readonly<{ allowed: false; code: string; reason: string }>
  > => {
    const requestedPaths = extractRequestedPaths(call.input)
    const isNested =
      call.nestedDelegation === true ||
      call.toolName === 'spawn_agents' ||
      call.toolName === 'spawn_agent_inline' ||
      call.toolName === 'spawn_agent'
    const decision = guard.admitToolCall({
      toolName: call.toolName,
      nestedDelegation: isNested,
      requestedPaths: requestedPaths.length > 0 ? requestedPaths : undefined,
      estimatedReadBytes: call.estimatedReadBytes,
    })
    if (!decision.allowed) {
      deniedCalls.push(
        Object.freeze({
          toolName: call.toolName,
          code: decision.code,
          reason: decision.reason,
          requestedPaths: Object.freeze(requestedPaths),
        }),
      )
      return Object.freeze({
        allowed: false,
        code: decision.code,
        reason: decision.reason,
      })
    }
    const result = await handler()
    return Object.freeze({ allowed: true, result })
  }

  return Object.freeze({
    filterSpawnTools,
    dispatchTool,
    stats: guard.stats,
    deniedCalls: () => Object.freeze([...deniedCalls]),
  })
}

/**
 * Validate a PatchProposal against an immutable InputManifest, recompute every diff
 * and postimage SHA-256 inside an isolated private scratch directory, and return a
 * verified candidate patch set ready for TV-02/TV-03 execution.
 */
export function verifyAndMaterializePatchProposal(input: Readonly<{
  proposal: unknown
  manifest: InputManifest
  expectedBasisId: string
  authorizedPaths: readonly string[]
  protectedPaths?: readonly string[]
  scratchRoot: string
  limits?: Partial<PatchProposalLimits>
}>): VerifyPatchProposalResult {
  const validated = validatePatchProposal(input.proposal, {
    expectedBasisId: input.expectedBasisId,
    authorizedPaths: input.authorizedPaths,
    protectedPaths: input.protectedPaths,
    limits: input.limits,
  })
  if (!validated.ok) {
    return {
      ok: false,
      code: 'VALIDATION_FAILED',
      reason: `${validated.code}: ${validated.reason}`,
    }
  }
  const proposal: PatchProposal = validated.proposal

  const manifestMap = new Map(input.manifest.files.map((f) => [f.relativePath, f]))

  // Verify every edit preimage against the immutable baseline manifest.
  for (const edit of proposal.edits) {
    const baselineFile = manifestMap.get(edit.path)
    if (!baselineFile) {
      return {
        ok: false,
        code: 'PREIMAGE_MISMATCH',
        reason: `Target "${edit.path}" is absent from the immutable baseline manifest.`,
      }
    }
    if (baselineFile.sha256 !== edit.preimageSha256) {
      return {
        ok: false,
        code: 'PREIMAGE_MISMATCH',
        reason: `Preimage hash mismatch for "${edit.path}": expected ${baselineFile.sha256}, got ${edit.preimageSha256}.`,
      }
    }
  }

  // Recompute postimages and diffs inside a private scratch directory, never touching live files.
  fs.mkdirSync(input.scratchRoot, { recursive: true, mode: 0o700 })
  const scratchDir = fs.mkdtempSync(path.join(input.scratchRoot, 'proposal-'))
  try {
    const candidatePatches: CandidatePatchFile[] = proposal.edits.map((e) =>
      Object.freeze({ relativePath: e.path, content: e.replacement }),
    )
    const staged = materializeCandidate({
      candidateId: proposal.proposalId,
      manifest: input.manifest,
      scratchDir,
      patches: candidatePatches,
      protectedPaths: input.protectedPaths,
    })
    if (!staged.ok) {
      return {
        ok: false,
        code: 'SCRATCH_MATERIALIZATION_FAILED',
        reason: staged.reason,
      }
    }

    const verifiedEdits: VerifiedPatchProposalEdit[] = []
    let totalChangedBytes = 0

    for (const edit of proposal.edits) {
      const stagedPath = path.join(scratchDir, edit.path)
      const scratchBytes = fs.readFileSync(stagedPath)
      const actualPostHash = sha256(scratchBytes)
      if (actualPostHash !== edit.expectedPostimageSha256) {
        return {
          ok: false,
          code: 'POSTIMAGE_MISMATCH',
          reason: `Recomputed postimage SHA-256 for "${edit.path}" (${actualPostHash}) does not match claimed ${edit.expectedPostimageSha256}.`,
        }
      }
      const baselineText = manifestMap.get(edit.path)!.bytes.toString('utf8')
      const postText = scratchBytes.toString('utf8')
      const unifiedDiff = createTwoFilesPatch(
        `a/${edit.path}`,
        `b/${edit.path}`,
        baselineText,
        postText,
        'baseline',
        proposal.proposalId,
      )
      const changedBytes = scratchBytes.length
      totalChangedBytes += changedBytes
      verifiedEdits.push(
        Object.freeze({
          path: edit.path,
          preimageSha256: edit.preimageSha256,
          postimageSha256: actualPostHash,
          changedBytes,
          unifiedDiff,
        }),
      )
    }

    return {
      ok: true,
      verified: Object.freeze({
        proposalId: proposal.proposalId,
        basisId: proposal.basisId,
        hypothesis: proposal.hypothesis,
        diagnosticIds: proposal.diagnosticIds,
        tradeOffs: proposal.tradeOffs,
        edits: Object.freeze(verifiedEdits),
        patches: Object.freeze(candidatePatches),
        totalChangedBytes,
        liveCheckoutUntouched: true,
      }),
    }
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true })
  }
}
