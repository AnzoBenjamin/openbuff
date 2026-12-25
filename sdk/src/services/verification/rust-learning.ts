import { createHash } from 'node:crypto'
import type { VerificationDiagnostic } from '@codebuff/common/types/toolchain-verification'
import type { InvestigationSnapshot } from '@codebuff/common/types/verification-investigation'
import type { RepositoryIntelligenceSource } from '@codebuff/common/types/contracts/repository-intelligence'
import type { CandidateCompilerRecipe } from './candidate-claim'
import { createVerificationIntelligenceBridge } from './intelligence-learning-bridge'
import type { RustVerticalSliceLiveReviewInput } from './rust-vertical-slice'
import type { VerifiedPatchProposal } from './patch-proposal'

export type RustLearningOptions = Readonly<{ enabled: boolean; source?: RepositoryIntelligenceSource; prefix?: string }>

/** No raw diagnostics, proposal text, source bytes or reviewer prose enter memory. */
export async function prepareRustLearning(input: {
  learning?: RustLearningOptions; evidenceDir: string; recipe: CandidateCompilerRecipe; worktreeScope: string
  manifest: { manifestHash: string; files: readonly { relativePath: string; sha256: string }[] }
  editablePaths: readonly string[]; baselineDiagnostics: readonly VerificationDiagnostic[]; requiredChecks: readonly string[]; signal: AbortSignal
}) {
  const { learning, evidenceDir, recipe, worktreeScope, manifest, signal } = input
  if (!learning?.enabled) return undefined
  const prefix = learning.prefix ?? ''
  const rootCauseCodes = [...new Set(input.baselineDiagnostics.flatMap(d => d.severity === 'error' && /^E[0-9]{4}$/.test(d.code ?? '') ? [d.code!] : []))].slice(0, 16)
  const category = rootCauseCodes.some(c => ['E0382', 'E0499', 'E0502', 'E0597'].includes(c)) ? 'borrow-conflict' as const : 'general' as const
  const policyHash = createHash('sha256').update(JSON.stringify([recipe.toolchainVersion, recipe.executableSha256,
    recipe.supportingToolchain, recipe.args, input.requiredChecks])).digest('hex')
  const hashes = Object.fromEntries(manifest.files.map(f => [prefix + f.relativePath, f.sha256]))
  const dependencyHashes = { ...Object.fromEntries(Object.entries(recipe.protectedInputs).map(([file, hash]) => [prefix + file, hash])),
    [`${prefix}:cargo-policy`]: policyHash }
  const focusPaths = input.editablePaths.map(file => prefix + file)
  const open = () => createVerificationIntelligenceBridge({ storageDir: evidenceDir, intelligenceSource: learning.source })
  const prepare = async () => {
    const bridge = open()
    try {
      bridge.deliverOutbox({ worktreeScope })
      const observedDependencyHashes = { ...hashes, ...dependencyHashes }
      bridge.invalidateByDependencyChanges({ worktreeScope, changedDependencies: observedDependencyHashes })
      return await bridge.preparePlanningPacket({ actor: 'editor', worktreeScope, focusPaths, policyHash, rootCauseCodes, category,
        observedDependencyHashes, query: `Cargo diagnostics ${rootCauseCodes.join(' ')}`, signal, deadlineMs: Date.now() + 2500, maxPacketItems: 16 })
    } finally { bridge.close() }
  }
  const packet = await prepare().catch(() => undefined)
  return { packet, settle(snapshot: InvestigationSnapshot, live: RustVerticalSliceLiveReviewInput | undefined,
    proposals: ReadonlyMap<string, VerifiedPatchProposal>) {
    const terminalEvent = snapshot.terminalEvent
    if (!terminalEvent) return
    try {
      const bridge = open()
      try {
        const failedAlternatives = snapshot.attempts.filter(a => a.status !== 'passed').map(a => `${a.attemptId}:${a.status}`)
        bridge.enqueueTerminalOutcome({ worktreeScope, terminalEvent, extractorVersion: 'cargo-v1', category, rootCauseCodes,
          liveReceiptId: live?.liveResultId, conditions: [policyHash], dependencyHashes, failedAlternatives,
          strategySummary: `Compare isolated Cargo fixes for ${rootCauseCodes.join(', ')} using ${live?.claimBoundary ?? 'unconfirmed checks'} before live review.` })
        bridge.deliverOutbox({ worktreeScope })
        for (const attempt of snapshot.attempts) {
          const proposal = proposals.get(attempt.hypothesisId)
          if (!proposal || !attempt.cheapResult || attempt.status === 'deduplicated') continue
          for (const edit of proposal.edits) {
            const sourceId = prefix + edit.path
            const base = { worktreeScope, sourceId, sourceKind: 'source' as const, policyHash }
            bridge.publishRelation({ ...base, relationScope: 'scratch', targetKind: 'candidate', targetId: attempt.hypothesisId,
              relation: 'proposes-candidate', generationId: snapshot.investigationId, dependencyHashes: { ...hashes, ...dependencyHashes } })
            if (!live || attempt.attemptId !== terminalEvent.selectedAttemptId || terminalEvent.status !== 'succeeded') continue
            const current = { ...base, relationScope: 'live' as const, generationId: live.liveResult.inputManifestHash,
              dependencyHashes: { ...dependencyHashes, [sourceId]: edit.postimageSha256 } }
            bridge.publishRelation({ ...current, targetKind: 'outcome', targetId: terminalEvent.eventId, relation: 'settled-outcome' })
            for (const targetId of live.liveExecutedTests ?? []) bridge.publishRelation({ ...current, targetKind: 'case', targetId, relation: 'executes-case' })
          }
        }
      } finally { bridge.close() }
    } catch { /* Extraction failure cannot reverse the canonical terminal outcome. */ }
  } }
}
