export const PATCH_PROPOSAL_SCHEMA_VERSION = 1 as const

export const DEFAULT_PATCH_PROPOSAL_LIMITS = Object.freeze({
  maxEdits: 32,
  maxBytesPerEdit: 512 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxHypothesisChars: 2000,
  maxTradeOffs: 16,
})

export type PatchProposalLimits = Readonly<{
  maxEdits: number
  maxBytesPerEdit: number
  maxTotalBytes: number
  maxHypothesisChars?: number
  maxTradeOffs?: number
}>

export type PatchProposalEdit = Readonly<{
  path: string
  preimageSha256: string
  expectedPostimageSha256: string
  /** Exact full-file replacement bytes encoded as UTF-8 text. */
  replacement: string
  summary?: string
}>

export type PatchProposal = Readonly<{
  schemaVersion: typeof PATCH_PROPOSAL_SCHEMA_VERSION
  proposalId: string
  basisId: string
  hypothesis: string
  diagnosticIds: readonly string[]
  authorizedPaths: readonly string[]
  edits: readonly PatchProposalEdit[]
  tradeOffs: readonly string[]
}>

export type PatchProposalValidationResult =
  | Readonly<{ ok: true; proposal: PatchProposal }>
  | Readonly<{
      ok: false
      code:
        | 'UNSUPPORTED_VERSION'
        | 'INVALID_SHAPE'
        | 'BASIS_MISMATCH'
        | 'SIZE_EXCEEDED'
        | 'UNSAFE_PATH'
        | 'OVERLAPPING_EDIT'
        | 'OUT_OF_SCOPE_PATH'
        | 'PROTECTED_PATH'
      reason: string
    }>

/**
 * Strict read-only tool allowlist enforced by the host proposal profile at spawn
 * and dispatch. Mutations, terminal access, tool expansion, nested delegation,
 * and implicit command execution are always denied.
 */
export const PROPOSAL_PROFILE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'read_files',
  'read_outline',
  'read_subtree',
  'code_search',
  'find_files',
  'glob',
  'list_directory',
  'read_verification_result',
  'set_output',
  'end_turn',
])

export type ProposalProfileDecision =
  | Readonly<{ allowed: true }>
  | Readonly<{
      allowed: false
      code:
        | 'WRITE_DENIED'
        | 'TERMINAL_DENIED'
        | 'DELEGATION_DENIED'
        | 'EXECUTION_DENIED'
        | 'TOOL_EXPANSION_DENIED'
        | 'PATH_OUT_OF_SCOPE'
        | 'BUDGET_EXCEEDED'
      reason: string
    }>

const WRITE_TOOLS = new Set([
  'edit_transaction',
  'write_file',
  'str_replace',
  'delete_file',
  'create_file',
  'apply_patch',
])
const TERMINAL_TOOLS = new Set(['run_terminal_command', 'basher', 'tmux_cli'])
const DELEGATION_TOOLS = new Set([
  'spawn_agents',
  'spawn_agent_inline',
  'spawn_agents_async',
  'task',
])
const EXECUTION_TOOLS = new Set([
  'run_file_change_hooks',
  'run_targeted_validation',
  'verify_project',
  'review_runtime',
])

const SHA256_HEX = /^[a-f0-9]{64}$/

export function normalizeProposalPath(raw: string): string | null {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || /[\r\n]/.test(raw)) {
    return null
  }
  const slash = raw.replace(/\\/g, '/')
  if (slash.startsWith('/') || /^[A-Za-z]:\//.test(slash)) {
    return null
  }
  const parts = slash.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    return null
  }
  return parts.join('/')
}

/**
 * Pure host-side policy check for read-only proposal mode (spawn and tool dispatch).
 */
export function evaluateProposalProfileToolCall(input: {
  toolName: string
  nestedDelegation?: boolean
  requestedPaths?: readonly string[]
  approvedReadPaths?: ReadonlySet<string>
}): ProposalProfileDecision {
  const { toolName } = input
  if (input.nestedDelegation || DELEGATION_TOOLS.has(toolName)) {
    return {
      allowed: false,
      code: 'DELEGATION_DENIED',
      reason: `Proposal profile denies nested delegation or child spawn ("${toolName}").`,
    }
  }
  if (WRITE_TOOLS.has(toolName)) {
    return {
      allowed: false,
      code: 'WRITE_DENIED',
      reason: `Proposal profile is read-only and denies write tool "${toolName}".`,
    }
  }
  if (TERMINAL_TOOLS.has(toolName)) {
    return {
      allowed: false,
      code: 'TERMINAL_DENIED',
      reason: `Proposal profile denies terminal tool "${toolName}".`,
    }
  }
  if (EXECUTION_TOOLS.has(toolName)) {
    return {
      allowed: false,
      code: 'EXECUTION_DENIED',
      reason: `Proposal profile denies implicit verification/hook execution tool "${toolName}".`,
    }
  }
  if (!PROPOSAL_PROFILE_ALLOWED_TOOLS.has(toolName)) {
    return {
      allowed: false,
      code: 'TOOL_EXPANSION_DENIED',
      reason: `Proposal profile denies non-allowlisted tool "${toolName}".`,
    }
  }
  if (input.requestedPaths && input.approvedReadPaths) {
    for (const rawPath of input.requestedPaths) {
      const normalized = normalizeProposalPath(rawPath)
      if (!normalized || !input.approvedReadPaths.has(normalized)) {
        return {
          allowed: false,
          code: 'PATH_OUT_OF_SCOPE',
          reason: `Proposal profile denies read outside approved paths: "${rawPath}".`,
        }
      }
    }
  }
  return { allowed: true }
}

/**
 * Validate a versioned PatchProposal against host constraints (basis, authorized scope,
 * protected files, size limits, and non-overlapping target paths).
 */
export function validatePatchProposal(
  input: unknown,
  constraints: Readonly<{
    expectedBasisId: string
    authorizedPaths: readonly string[]
    protectedPaths?: readonly string[]
    limits?: Partial<PatchProposalLimits>
  }>,
): PatchProposalValidationResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'INVALID_SHAPE', reason: 'PatchProposal must be an object.' }
  }
  const raw = input as Partial<PatchProposal>
  if (raw.schemaVersion !== PATCH_PROPOSAL_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      reason: `Unsupported PatchProposal schemaVersion: ${String(raw.schemaVersion)}.`,
    }
  }

  const limits: PatchProposalLimits = {
    ...DEFAULT_PATCH_PROPOSAL_LIMITS,
    ...constraints.limits,
  }

  if (
    typeof raw.proposalId !== 'string' ||
    !raw.proposalId.trim() ||
    typeof raw.basisId !== 'string' ||
    !raw.basisId.trim() ||
    typeof raw.hypothesis !== 'string' ||
    !raw.hypothesis.trim() ||
    !Array.isArray(raw.diagnosticIds) ||
    raw.diagnosticIds.some((d) => typeof d !== 'string' || !d.trim()) ||
    !Array.isArray(raw.authorizedPaths) ||
    !Array.isArray(raw.edits) ||
    raw.edits.length === 0 ||
    !Array.isArray(raw.tradeOffs) ||
    raw.tradeOffs.some((t) => typeof t !== 'string' || !t.trim())
  ) {
    return {
      ok: false,
      code: 'INVALID_SHAPE',
      reason: 'PatchProposal is missing required fields or has empty edits.',
    }
  }

  if (raw.basisId !== constraints.expectedBasisId) {
    return {
      ok: false,
      code: 'BASIS_MISMATCH',
      reason: `PatchProposal basisId "${raw.basisId}" does not match expected basis "${constraints.expectedBasisId}".`,
    }
  }

  if (raw.proposalId.length > 256 || raw.diagnosticIds.length > 200 || raw.authorizedPaths.length > 256 ||
      raw.diagnosticIds.some(id => id.length > 256) || raw.tradeOffs.some(text => text.length > 2000) ||
      raw.authorizedPaths.some(file => typeof file !== 'string' || file.length > 1024)) {
    return { ok: false, code: 'SIZE_EXCEEDED', reason: 'Proposal metadata exceeds the host limits.' }
  }
  if (raw.hypothesis.length > (limits.maxHypothesisChars ?? 2000)) {
    return {
      ok: false,
      code: 'SIZE_EXCEEDED',
      reason: 'PatchProposal hypothesis exceeds maximum length.',
    }
  }
  if (raw.tradeOffs.length > (limits.maxTradeOffs ?? 16)) {
    return {
      ok: false,
      code: 'SIZE_EXCEEDED',
      reason: 'PatchProposal tradeOffs exceeds maximum count.',
    }
  }
  if (raw.edits.length > limits.maxEdits) {
    return {
      ok: false,
      code: 'SIZE_EXCEEDED',
      reason: `PatchProposal edit count (${raw.edits.length}) exceeds limit (${limits.maxEdits}).`,
    }
  }

  const hostAuthorized = new Set<string>()
  for (const p of constraints.authorizedPaths) {
    const norm = normalizeProposalPath(p)
    if (norm) hostAuthorized.add(norm)
  }
  const hostProtected = new Set<string>()
  for (const p of constraints.protectedPaths ?? []) {
    const norm = normalizeProposalPath(p)
    if (norm) hostProtected.add(norm)
  }

  // Validate proposal's declared authorizedPaths subset against host authority.
  const proposalAuthorized: string[] = []
  for (const p of raw.authorizedPaths) {
    const norm = normalizeProposalPath(p)
    if (!norm) {
      return { ok: false, code: 'UNSAFE_PATH', reason: `Unsafe authorizedPath: "${String(p)}".` }
    }
    if (!hostAuthorized.has(norm)) {
      return {
        ok: false,
        code: 'OUT_OF_SCOPE_PATH',
        reason: `Proposal declares unauthorized path "${norm}".`,
      }
    }
    proposalAuthorized.push(norm)
  }

  const seenPaths = new Set<string>()
  let totalBytes = 0
  const normalizedEdits: PatchProposalEdit[] = []

  for (const edit of raw.edits) {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
      return { ok: false, code: 'INVALID_SHAPE', reason: 'Every proposal edit must be an object.' }
    }
    const normPath = normalizeProposalPath(edit.path)
    if (!normPath) {
      return {
        ok: false,
        code: 'UNSAFE_PATH',
        reason: `Proposal edit path is unsafe or invalid: "${String(edit.path)}".`,
      }
    }
    if (seenPaths.has(normPath)) {
      return {
        ok: false,
        code: 'OVERLAPPING_EDIT',
        reason: `Proposal contains duplicate or overlapping edits for "${normPath}".`,
      }
    }
    seenPaths.add(normPath)

    if (hostProtected.has(normPath)) {
      return {
        ok: false,
        code: 'PROTECTED_PATH',
        reason: `Proposal attempts to modify protected path "${normPath}".`,
      }
    }
    if (!hostAuthorized.has(normPath)) {
      return {
        ok: false,
        code: 'OUT_OF_SCOPE_PATH',
        reason: `Proposal edit targets out-of-scope path "${normPath}".`,
      }
    }
    if (
      typeof edit.preimageSha256 !== 'string' ||
      !SHA256_HEX.test(edit.preimageSha256) ||
      typeof edit.expectedPostimageSha256 !== 'string' ||
      !SHA256_HEX.test(edit.expectedPostimageSha256) ||
      typeof edit.replacement !== 'string'
    ) {
      return {
        ok: false,
        code: 'INVALID_SHAPE',
        reason: `Proposal edit for "${normPath}" has invalid preimage/postimage hashes or replacement.`,
      }
    }

    const byteLen = Buffer.byteLength(edit.replacement, 'utf8')
    if (byteLen > limits.maxBytesPerEdit) {
      return {
        ok: false,
        code: 'SIZE_EXCEEDED',
        reason: `Edit for "${normPath}" exceeds maxBytesPerEdit (${byteLen} > ${limits.maxBytesPerEdit}).`,
      }
    }
    totalBytes += byteLen
    if (totalBytes > limits.maxTotalBytes) {
      return {
        ok: false,
        code: 'SIZE_EXCEEDED',
        reason: `Proposal total edit bytes (${totalBytes}) exceeds maxTotalBytes (${limits.maxTotalBytes}).`,
      }
    }

    normalizedEdits.push(
      Object.freeze({
        path: normPath,
        preimageSha256: edit.preimageSha256,
        expectedPostimageSha256: edit.expectedPostimageSha256,
        replacement: edit.replacement,
        ...(typeof edit.summary === 'string' ? { summary: edit.summary } : {}),
      }),
    )
  }

  return {
    ok: true,
    proposal: Object.freeze({
      schemaVersion: PATCH_PROPOSAL_SCHEMA_VERSION,
      proposalId: raw.proposalId,
      basisId: raw.basisId,
      hypothesis: raw.hypothesis,
      diagnosticIds: Object.freeze([...raw.diagnosticIds]),
      authorizedPaths: Object.freeze(proposalAuthorized),
      edits: Object.freeze(normalizedEdits),
      tradeOffs: Object.freeze([...raw.tradeOffs]),
    }),
  }
}
