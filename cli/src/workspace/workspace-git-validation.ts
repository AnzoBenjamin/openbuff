import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

import { planExecutionClaimSchema, planExecutionProofSchema } from '@codebuff/common/types/plan-execution-proof'
import { base2GateVerificationSchema } from '@codebuff/common/types/run-outcome'
import { z } from 'zod/v4'

import type { SessionState } from '@codebuff/common/types/session-state'

export type WorkspaceGitValidation = 'fresh' | 'files-match' | 'stale' | 'unavailable'

export function stagedValidationLabel(status?: WorkspaceGitValidation) {
  switch (status) {
    case 'fresh': return 'Validation: fresh plan checks for this staged delta'
    case 'files-match': return 'Validation: staged files match checks, tree unverified'
    case 'stale': return 'Validation: stale for this staged tree'
    default: return 'Validation: unavailable for this staged tree'
  }
}

const fingerprint = /^v3:[a-f0-9]{64}$/
const receiptSchema = z.object({
  runId: z.string().min(1).max(512),
  assurance: z.literal('full'),
  files: z.array(z.string().min(1).max(4096).regex(/^[^\0\t\r\n]+$/)).min(1).max(1000),
  fileMarkers: z.record(z.string(), z.string().regex(/^(?:missing|sha256:[a-f0-9]{64}:\d{1,10})$/)),
  summary: z.string().min(1).max(64 * 1024),
  snapshotFingerprint: z.string().regex(fingerprint),
})

type CheckedFile = Readonly<{ path: string; marker: string; mode?: string }>
export type WorkspaceGitValidationEvidence = Readonly<{
  root: string
  files: readonly CheckedFile[]
  plan?: { workspaceIdentity: string; comparisonBasis: string }
}>

/** Match Base2's files-v4 encoding, including the separate content-only gate
 * and validation-summary fingerprints. Other versions carry no freshness. */
function gateFingerprint(basis: string, files: readonly CheckedFile[], summary: string) {
  const parts = files.map(file => `${file.path}\t${file.marker}`)
  const modes = files.flatMap(file => file.mode ? [[file.path, file.mode]] : [])
  const details = `files-v4\nworkspace-basis:${basis}\n${parts.join('\n')}\n--\n${summary}${modes.length ? `\ngit-modes:${JSON.stringify(modes)}` : ''}`
  return `v3:${createHash('sha256').update(details).digest('hex')}`
}

/** Display evidence only. Never use transcript text, tool stdout, or an agent's
 * completion status as a check result. Pass no summary or command to Git. */
export function captureWorkspaceGitValidation(session?: SessionState): WorkspaceGitValidationEvidence | undefined {
  const agent = session?.mainAgentState
  const root = session?.fileContext?.projectRoot
  const work = agent?.base2ActiveWork
  if (!agent || !root || !isAbsolute(root) || session?.fileContext.fileTreeSource === 'virtual' || !work ||
    typeof work.gateWorkspaceBasis !== 'string' || !fingerprint.test(work.gateWorkspaceBasis) || !Array.isArray(work.validationEvidence)) return
  const gate = base2GateVerificationSchema.safeParse(agent.base2GateVerification)
  const receipt = receiptSchema.safeParse(work.validationEvidence.at(-1))
  if (!gate.success || gate.data.runId !== agent.runId || gate.data.validation !== 'passed' || gate.data.workRemaining ||
    !receipt.success || receipt.data.runId !== agent.runId || receipt.data.summary.startsWith('REDUCED_ASSURANCE:')) return
  const { files: paths, fileMarkers, summary, snapshotFingerprint } = receipt.data
  if (new Set(paths).size !== paths.length || Object.keys(fileMarkers).length !== paths.length) return
  const files: CheckedFile[] = []
  const modes = work.gatePassedFileModes
  for (const path of paths.sort()) {
    if (!Object.hasOwn(fileMarkers, path)) return
    const marker = fileMarkers[path]!
    const mode = modes && typeof modes === 'object' && Object.hasOwn(modes, path) ? (modes as Record<string, unknown>)[path] : undefined
    if (marker === 'missing') {
      if (mode !== undefined) return
      files.push({ path, marker })
    } else {
      if (mode !== '100644' && mode !== '100755') return
      files.push({ path, marker, mode })
    }
  }
  if (gateFingerprint(work.gateWorkspaceBasis, files, '') !== gate.data.snapshotFingerprint ||
    gateFingerprint(work.gateWorkspaceBasis, files, summary) !== snapshotFingerprint) return

  // Finishing a plan task clears its claim and proof. The remaining gate can
  // attest changed file bytes and modes, but has no inspectable Git parent.
  if (agent.planExecutionProof === undefined) return { root, files }
  const proof = planExecutionProofSchema.safeParse(agent.planExecutionProof)
  const claim = planExecutionClaimSchema.safeParse(agent.planExecutionClaim)
  if (!proof.success || !claim.success || claim.data.runId !== agent.runId || gate.data.review !== 'passed' ||
    JSON.stringify(claim.data) !== JSON.stringify(proof.data.claim) || proof.data.fingerprint !== gate.data.snapshotFingerprint ||
    proof.data.files.length !== files.length || new Set(proof.data.files.map(file => file.path)).size !== files.length ||
    proof.data.files.some(file => fileMarkers[file.path] !== file.marker)) return
  const { workspaceIdentity, comparisonBasis } = proof.data
  return { root, files, plan: { workspaceIdentity, comparisonBasis } }
}

/** The Git service supplies the verified tree's complete, sorted HEAD delta.
 * Only staged object IDs from that tree may be passed to readBlob. */
export async function stagedValidation(
  evidence: WorkspaceGitValidationEvidence | undefined,
  checkout: { root: string; workspaceIdentity: string }, head: string | null,
  paths: readonly string[], staged: ReadonlyMap<string, string>, readBlob: (oid: string) => Promise<Buffer>,
): Promise<WorkspaceGitValidation> {
  if (!evidence) return 'unavailable'
  const evidenceRoot = evidence.root === checkout.root
    ? evidence.root
    : await realpath(evidence.root).catch(() => undefined)
  if (evidenceRoot !== checkout.root) return 'unavailable'
  const { files, plan } = evidence
  if (plan && plan.workspaceIdentity !== checkout.workspaceIdentity) return 'unavailable'
  if (plan && plan.comparisonBasis !== (head ?? 'unborn')) return 'stale'
  if (files.length !== paths.length || files.some((file, i) => file.path !== paths[i])) return 'stale'
  const markers = new Map<string, string>()
  for (const file of files) {
    const entry = staged.get(file.path)
    if (!entry) {
      if (file.marker !== 'missing') return 'stale'
      continue
    }
    if (entry.slice(0, 6) !== file.mode) return 'stale'
    const oid = entry.slice(7)
    if (!markers.has(oid)) {
      const bytes = await readBlob(oid)
      const blob = createHash(oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
      if (blob !== oid) throw new Error('Staged blob does not match its Git identity.')
      markers.set(oid, `sha256:${createHash('sha256').update(bytes).digest('hex')}:${bytes.length}`)
    }
    if (file.marker !== markers.get(oid)) return 'stale'
  }
  return plan ? 'fresh' : 'files-match'
}
