import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod/v4'
import type { RepositoryIntelligenceSource } from '@codebuff/common/types/contracts/repository-intelligence'
import type { GateVerificationRepair, GateWorkspace } from '@codebuff/common/util/gate-workspace'
import { runQualifiedRustVerticalSlice, type QualifiedRustVerticalSliceInput, type RustVerticalSliceProposalRequest } from './rust-vertical-slice'

/** The host supplies an editor inference port, not an agent with an inherited tool roster. */
export type VerificationRepairHost = Pick<QualifiedRustVerticalSliceInput,
  'cargo' | 'publicationHost' | 'reviewLiveResult' | 'evidenceDir' | 'maxCandidates' | 'maxDelegations' |
  'maxTokens' | 'maxCostUsd' | 'maxProposalReadBytes' | 'maxProposalToolCalls' | 'wallClockMs' | 'maxRounds' |
  'requiredTests' | 'verifyRuntimeTests' | 'repeatConfirmations'> & {
  learningEnabled?: boolean
  propose(request: Omit<RustVerticalSliceProposalRequest, 'proposalGuard' | 'proposalInterceptor' | 'projectRoot' | 'protectedPaths'>): Promise<readonly unknown[]> | readonly unknown[]
}

const requestSchema = z.object({ findings: z.array(z.object({
  file: z.string().min(1).max(1024), validationRoot: z.string().max(1024), source: z.literal('cargo'),
  code: z.string().regex(/^E[0-9]{4}$/), line: z.int().positive(), sourceVersion: z.string().regex(/^sha256:[a-f0-9]{64}:\d+$/),
}).strict()).min(1).max(200) }).strict()
const refusal = (reason: string): GateVerificationRepair => ({ status: 'refused', reason, changedFiles: [] })

export function createVerificationRepair(options: {
  root: string; workspace: GateWorkspace; sessionId: string; host: VerificationRepairHost
  source?: RepositoryIntelligenceSource; runSignal: AbortSignal; authorize(signal: AbortSignal): boolean
}): NonNullable<GateWorkspace['verifyProject']> {
  let spent = false
  return async (request, dispatchSignal) => {
    if (spent) return refusal('Verification repair has already been attempted this turn.')
    spent = true
    const { host, workspace, root, sessionId } = options
    const signal = AbortSignal.any([options.runSignal, dispatchSignal])
    try {
      const parsed = requestSchema.safeParse(request)
      if (!parsed.success || signal.aborted || !options.authorize(signal) || !workspace.matchesCheckout(root)) {
        return refusal('Missing current scoped Cargo findings or local verification authority.')
      }
      const projectRoot = fs.realpathSync(host.cargo.projectRoot)
      const relative = path.relative(root, projectRoot).split(path.sep).join('/')
      const prefix = relative ? relative + '/' : ''
      const findings = parsed.data.findings
      if (relative.startsWith('../') || relative === '..' || path.isAbsolute(relative) || projectRoot !== host.cargo.projectRoot ||
          findings.some(f => f.validationRoot !== relative || !f.file.startsWith(prefix) || !host.cargo.editablePaths.includes(f.file.slice(prefix.length)))) {
        return refusal('Cargo findings do not match the admitted package and editable paths.')
      }
      const current = () => workspace.matchesCheckout(root) && findings.every(f => {
        const file = workspace.observe(f.file)
        return file.kind === 'file' && f.sourceVersion === `sha256:${file.digest}:${file.byteLength}`
      })
      const worktree = host.publicationHost.observeWorktree()
      if (!current() || !worktree || worktree.sessionId !== sessionId || worktree.inputClosure !== 'complete-disk') {
        return refusal('Unconfirmed worktree, session or source versions.')
      }
      const evidenceDir = path.resolve(host.evidenceDir)
      let parent = evidenceDir
      while (!fs.existsSync(parent)) parent = path.dirname(parent)
      if (fs.realpathSync(parent) !== parent || [evidenceDir, fs.realpathSync(host.cargo.scratchRoot)].some(dir => dir === root || dir.startsWith(root + path.sep))) {
        return refusal('Verification storage must be outside the checkout.')
      }
      const investigationKey = createHash('sha256').update(JSON.stringify({
        root, sessionId, worktreeScope: worktree.worktreeScope, projectRoot,
        findings: findings.map(f => [f.file, f.code, f.line, f.sourceVersion]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      })).digest('hex')
      const outcome = await runQualifiedRustVerticalSlice({
        ...host, signal, evidenceDir, sessionId, worktreeScope: worktree.worktreeScope,
        investigationKey, maxRounds: host.maxRounds ?? 4,
        cargo: { ...host.cargo, editablePaths: [...new Set(findings.map(f => f.file.slice(prefix.length)))] },
        learning: host.learningEnabled ? { enabled: true, source: options.source, prefix } : undefined,
        generateProposals({ proposalGuard: _guard, proposalInterceptor: _interceptor, projectRoot: _root, protectedPaths: _protected, ...packet }) {
          if (!current() || !findings.every(f => packet.baselineDiagnostics.some(d =>
            d.severity === 'error' && d.code === f.code && prefix + d.file === f.file && d.line === f.line))) return []
          return host.propose(Object.freeze(packet))
        },
      })
      const pub = outcome.publication
      const changedFiles = pub?.status === 'published'
        ? (pub.files ?? [{ path: pub.path!, postimageSha256: pub.postimageSha256! }]).map(f => ({ ...f, path: prefix + f.path })) : []
      if (outcome.status !== 'verified-and-reviewed' || !outcome.liveResultId || !changedFiles.length) {
        return { status: 'blocked', changedFiles, reason: `Qualified repair stopped: ${outcome.status}.` }
      }
      return { status: 'verified', changedFiles, liveResultId: outcome.liveResultId, claimBoundary: outcome.claimBoundary }
    } catch { return refusal('Qualified repair could not be confirmed. Inspect current source before retrying.') }
  }
}
