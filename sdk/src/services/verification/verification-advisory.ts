import { lstatSync, realpathSync } from 'node:fs'

import type { VerificationAdvisory } from '@codebuff/common/types/toolchain-verification'

import type { StoredEvidenceRecord } from './evidence-and-ranking'

export class VerificationAdvisoryReference {
  private readonly brand = true
  private constructor() {}
}

type Admission = Readonly<{
  root: string
  identity: string
  sessionId: string
  advisory: VerificationAdvisory
}>
const admissions = new WeakMap<VerificationAdvisoryReference, Admission>()

function identifyRoot(root: string) {
  const canonical = realpathSync(root)
  const identity = lstatSync(canonical, { bigint: true })
  if (!identity.isDirectory()) throw new Error('Verification advisory requires a local worktree')
  return { canonical, identity: `${identity.dev}:${identity.ino}` }
}

/** Mint only after the host's worktree/session-authorized store read. */
function issueReference(record: StoredEvidenceRecord): VerificationAdvisoryReference | undefined {
  try {
    const { canonical, identity } = identifyRoot(record.result.projectRoot)
    if (canonical !== record.result.projectRoot) return
    const reference = Object.freeze(Object.create(VerificationAdvisoryReference.prototype)) as VerificationAdvisoryReference
    admissions.set(reference, {
      root: canonical, identity, sessionId: record.sessionId,
      advisory: Object.freeze({ source: record.imported ? 'imported' : 'recorded',
        outcome: record.result.outcome, parserComplete: record.result.parserComplete }),
    })
    return reference
  } catch { return undefined }
}

/** Internal bridge used only after the evidence store has authorized scope. */
export function captureAuthorizedVerificationAdvisory(record: StoredEvidenceRecord): VerificationAdvisoryReference | undefined {
  return issueReference(record)
}

/** Read an already-captured advisory once. It never reopens evidence or executes a check. */
export function consumeVerificationAdvisory(input: {
  reference?: VerificationAdvisoryReference
  projectRoot?: string
  sessionId?: string
}): VerificationAdvisory | undefined {
  const { reference, projectRoot, sessionId } = input
  if (!reference || !projectRoot || !sessionId) return
  const admission = admissions.get(reference)
  if (!admission || admission.sessionId !== sessionId) return
  try {
    const { canonical, identity } = identifyRoot(projectRoot)
    if (admission.root !== canonical || admission.identity !== identity) return
    admissions.delete(reference)
    return admission.advisory
  } catch { return undefined }
}
