import type { MemoryV2ProviderResult } from '../services/memory-v2/provider'
import type { MemoryContentBlock } from '../types/chat'

const USAGE = [
  'Usage: /memory operator select <projectId> <observationId> <sourceEventId>',
  '       /memory operator select-file <projectId> knowledge.md',
  '       /memory operator select-map <projectId> knowledge-outline-v1',
  '       /memory operator stage <selectionId> retire | stage <selectionId> revise <replacement JSON string>',
  '       /memory operator stage <selectionId> replace {"before":"exact UTF-8 text","after":"new text"} | stage <selectionId> rebuild-derived',
  '       /memory operator preview <proposalId> | approve <proposalId> <previewId> | apply <proposalId> <approvalId> | verify <proposalId>',
  '       /memory operator review <workspaceProposalId> | attest <workspaceProposalId> <offlineSignature>',
]
const REVIEWER_SETUP =
  'Enroll a separately controlled Ed25519 reviewer public key as Base64URL SPKI DER in the private harness file reviewed-memory-reviewer.pub (0600).'
const UNSUPPORTED =
  'Workspace scope: existing root knowledge.md and its opt-in knowledge-outline-v1 footer on supported native hosts. Other files, graph/index maps and custom producers are not supported.'
const OUTLINE_SETUP = [
  'The outline requires an existing terminal block in knowledge.md, delimited on separate lines by:',
  '<!-- openbuff:knowledge-outline:v1 -->',
  '<!-- /openbuff:knowledge-outline:v1 -->',
]
const EXACT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/
const SELECTION_ID = /^selection:[a-f0-9]{48}$/
const PROPOSAL_ID = /^memory-proposal:(?:workspace:)?[a-f0-9]{64}$/
const PREVIEW_ID = /^preview:[a-f0-9]{48}$/
const APPROVAL_ID = /^approval:[a-f0-9]{48}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/

type Change =
  | { action: 'retire' }
  | { action: 'revise'; replacement: string }
  | { action: 'replace'; before: string; after: string }
  | { action: 'rebuild-derived' }
type Target =
  | {
      kind: 'canonical-observation'
      projectId: string
      observationId: string
      sourceEventId: string
    }
  | { kind: 'repository-file'; projectId: string; path: 'knowledge.md' }
  | { kind: 'derived-map'; projectId: string; producer: 'knowledge-outline-v1' }
type Request =
  | { verb: 'select'; target: Target }
  | { verb: 'stage'; selectionId: string; change: Change }
  | { verb: 'preview' | 'verify' | 'review'; proposalId: string }
  | { verb: 'approve' | 'apply' | 'attest'; proposalId: string; token: string }

function parse(raw: string): Request | undefined {
  if (Buffer.byteLength(raw) > 8_192) return
  const [, rawVerb, arg = ''] =
    /^operator\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(raw.trim()) ?? []
  const verb = rawVerb?.toLowerCase()
  if (verb === 'stage') {
    const [, selectionId, rawAction, replacement] =
      /^(\S+)\s+(retire|revise|replace|rebuild-derived)(?:\s+([\s\S]+))?$/i.exec(
        arg,
      ) ?? []
    if (!selectionId || !SELECTION_ID.test(selectionId)) return
    const action = rawAction?.toLowerCase()
    if (
      (action === 'retire' || action === 'rebuild-derived') &&
      replacement === undefined
    )
      return { verb, selectionId, change: { action } }
    if ((action === 'revise' || action === 'replace') && replacement) {
      try {
        const exact: unknown = JSON.parse(replacement)
        if (action === 'revise' && typeof exact === 'string')
          return { verb, selectionId, change: { action, replacement: exact } }
        if (
          action === 'replace' &&
          exact &&
          typeof exact === 'object' &&
          Object.keys(exact).length === 2 &&
          'before' in exact &&
          typeof exact.before === 'string' &&
          'after' in exact &&
          typeof exact.after === 'string'
        )
          return {
            verb,
            selectionId,
            change: { action, before: exact.before, after: exact.after },
          }
      } catch {
        /* Only typed literal data, never an executable selector or prose. */
      }
    }
    return
  }
  const [first, second, third, ...extra] = arg.split(/\s+/)
  if (verb === 'select') {
    if (
      !first ||
      !second ||
      !third ||
      extra.length ||
      ![first, second, third].every((id) => EXACT_ID.test(id))
    )
      return
    return {
      verb,
      target: {
        kind: 'canonical-observation',
        projectId: first,
        observationId: second,
        sourceEventId: third,
      },
    }
  }
  if (first && EXACT_ID.test(first) && third === undefined) {
    if (verb === 'select-file' && second === 'knowledge.md')
      return {
        verb: 'select',
        target: { kind: 'repository-file', projectId: first, path: second },
      }
    if (verb === 'select-map' && second === 'knowledge-outline-v1')
      return {
        verb: 'select',
        target: { kind: 'derived-map', projectId: first, producer: second },
      }
  }
  if (!first || !PROPOSAL_ID.test(first) || third !== undefined) return
  if (
    (verb === 'preview' || verb === 'verify' || verb === 'review') &&
    second === undefined
  )
    return { verb, proposalId: first }
  if (
    second &&
    ((verb === 'approve' && PREVIEW_ID.test(second)) ||
      (verb === 'apply' && APPROVAL_ID.test(second)) ||
      (verb === 'attest' && SIGNATURE.test(second)))
  )
    return { verb, proposalId: first, token: second }
  return undefined
}

const successfulOutcome = {
  select: 'selected',
  stage: 'staged',
  preview: 'preview',
  approve: 'approved',
  apply: 'applied',
  verify: 'verified',
  review: 'review-request',
  attest: 'reviewed',
} as const

function report(
  lines: string[],
  tone: 'secondary' | 'success' | 'warning' | 'error' = 'secondary',
  next?: string,
): MemoryContentBlock {
  return {
    type: 'memory',
    state: 'report',
    title: 'Reviewed memory proposal',
    lines,
    tone,
    ...(next
      ? {
          insertCommands: [
            { label: 'Insert command for review', command: next },
          ],
        }
      : {}),
  }
}

const absent = (verb: Request['verb']) =>
  report(
    [
      'Reviewed memory operator unavailable: this command requires an explicitly hosted, authoritative Memory V2 operator with exact selection.',
      verb === 'verify'
        ? 'The prior effect was not confirmed.'
        : 'No change was made.',
    ],
    'warning',
  )

function quoted(text: string) {
  return JSON.stringify(text).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`,
  )
}

type Revision = { eventId: string; sequence: number; digest: string }
function revision(rev: Revision) {
  const id = EXACT_ID.test(rev.eventId) ? rev.eventId : quoted(rev.eventId)
  return `#${rev.sequence} ${id} ${rev.digest}`
}
function basisLines(basis: { source: Revision; revision: Revision }) {
  return [
    `Canonical source: ${revision(basis.source)}`,
    `Canonical revision: ${revision(basis.revision)} (retained inventory digest)`,
    `Read the source record: /memory inspect ${basis.source.eventId}`,
  ]
}

// MemoryBox clips individual report lines at 120 columns. Each chunk is a
// complete ASCII JSON string, including escapes for Unicode and invisible
// bytes; joining the decoded chunks recovers the exact UTF-8 change.
function byteLines(side: 'Before' | 'After', text: string) {
  const chunks: string[] = []
  let chunk = ''
  for (const scalar of text) {
    const escaped = JSON.stringify(scalar)
      .slice(1, -1)
      .replace(
        /[^\x20-\x7e]/g,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
      )
    if (chunk.length + escaped.length > 96) {
      chunks.push(chunk)
      chunk = ''
    }
    chunk += escaped
  }
  chunks.push(chunk)
  return chunks.map((part, index) => `${side} bytes ${index + 1}: "${part}"`)
}

function workspaceBasisLines(basis: {
  source: { path: string; digest: string; byteLength: number }
  revision: { digest: string }
}) {
  return [
    `Target: ${basis.source.path} (${basis.source.byteLength} bytes)`,
    `Before digest: ${basis.source.digest}`,
    `Revision: ${basis.revision.digest}`,
  ]
}

function partial(proposalId: string, reason: string) {
  const verify = `/memory operator verify ${proposalId}`
  return report(
    [
      `Outcome: partial (${reason}). The effect could not be confirmed. Do not replay the approval.`,
      `Recovery (read-only): ${verify}`,
    ],
    'warning',
    verify,
  )
}

export async function runReviewedMemoryCommand(
  raw: string,
  getV2: () => Promise<MemoryV2ProviderResult>,
): Promise<MemoryContentBlock> {
  const request = parse(raw)
  if (!request)
    return report(
      [
        ...USAGE,
        'Find the current project ID with /memory inspect. Select an exact target and enter the change yourself.',
        'Manager/reviewer JSON and free-text targets cannot be staged.',
        UNSUPPORTED,
        ...OUTLINE_SETUP,
      ],
      'warning',
    )

  let v2: MemoryV2ProviderResult | undefined
  let applyDispatched = false
  try {
    v2 = await getV2()
    if (
      v2.status !== 'available' ||
      v2.effectiveAuthority !== 'sqlite-v2-opt-in' ||
      typeof v2.operator?.reviewedProposals !== 'function'
    )
      return absent(request.verb)
    const service = v2.operator.reviewedProposals(v2.projectId)
    if (
      typeof service?.select !== 'function' ||
      typeof service[request.verb] !== 'function'
    )
      return absent(request.verb)
    applyDispatched = request.verb === 'apply'
    const result =
      request.verb === 'select'
        ? await service.select(request.target)
        : request.verb === 'stage'
          ? await service.stage(request.selectionId, request.change)
          : request.verb === 'preview'
            ? await service.preview(request.proposalId)
            : request.verb === 'approve'
              ? await service.approve(request.proposalId, request.token)
              : request.verb === 'apply'
                ? await service.apply(request.proposalId, request.token)
                : request.verb === 'review'
                  ? await service.review(request.proposalId)
                  : request.verb === 'attest'
                    ? await service.attest(request.proposalId, request.token)
                    : await service.verify(request.proposalId)
    if (
      (result.outcome !== successfulOutcome[request.verb] &&
        result.outcome !== 'refused' &&
        result.outcome !== 'unavailable' &&
        !(request.verb === 'apply' && result.outcome === 'partial')) ||
      ('proposalId' in request &&
        'proposalId' in result &&
        request.proposalId !== result.proposalId) ||
      (request.verb === 'preview' &&
        result.outcome === 'preview' &&
        request.proposalId !== result.proposal?.proposalId)
    ) {
      return request.verb === 'apply'
        ? partial(request.proposalId, 'result-mismatch')
        : report(
            ['The reviewed memory operator returned a mismatched outcome.'],
            'warning',
          )
    }
    switch (result.outcome) {
      case 'selected':
        if ('workspace' in result) {
          const { target } = result
          const isMap = target.kind === 'derived-map'
          return report([
            `Selected project: ${target.projectId}`,
            ...workspaceBasisLines(result.basis),
            ...(isMap ? [`Producer: ${target.producer}`] : []),
            `Selection: ${result.selectionId}`,
            isMap
              ? `/memory operator stage ${result.selectionId} rebuild-derived`
              : `/memory operator stage ${result.selectionId} replace {"before":"exact text","after":"new text"}`,
            'Selection lasts up to 10 minutes in this host. No change was made.',
          ])
        }
        return report([
          `Selected project: ${result.target.projectId}; observation: ${result.target.observationId}`,
          ...basisLines(result.basis),
          `Selection: ${result.selectionId}`,
          `Choose the exact change: /memory operator stage ${result.selectionId} retire`,
          `Or enter a correction: /memory operator stage ${result.selectionId} revise <replacement JSON string>`,
          'Selection lasts up to 10 minutes in this host. It does not approve or change memory.',
        ])
      case 'staged': {
        const preview = `/memory operator preview ${result.proposalId}`
        return report(
          [
            `Proposal: ${result.proposalId}`,
            result.proposalId.startsWith('memory-proposal:workspace:')
              ? 'Change staged against the selected file revision. No change was made.'
              : 'Change staged against the selected canonical revision. No change was made.',
            preview,
          ],
          'secondary',
          preview,
        )
      }
      case 'preview': {
        const p = result.proposal
        const approval = `/memory operator approve ${p.proposalId} ${result.previewId}`
        if ('delta' in p) {
          const { startByte, before, after } = p.delta
          return report(
            [
              `Proposal: ${p.proposalId}`,
              `Project: ${p.target.projectId}`,
              ...workspaceBasisLines(p.basis),
              ...(p.target.kind === 'derived-map'
                ? [`Producer: ${p.target.producer}`]
                : []),
              `After digest: ${p.after.digest}`,
              `Change at byte ${startByte} (zero-based): ${Buffer.byteLength(before)} → ${Buffer.byteLength(after)} bytes; all other bytes unchanged.`,
              'Exact UTF-8 change below as numbered JSON strings. Expand all lines before approving.',
              ...byteLines('Before', before),
              ...byteLines('After', after),
              'No change was made. Approve only if this exact change is intended.',
              approval,
            ],
            'secondary',
            approval,
          )
        }
        return report(
          [
            `Proposal: ${p.proposalId}`,
            `Project: ${p.target.projectId}; task: ${quoted(p.taskId)}; observation: ${p.target.observationId}`,
            ...basisLines(p.basis),
            `Before: ${quoted(p.originalSummary)}`,
            p.action === 'retire'
              ? 'After: retire from active memory, preserving canonical history and artifact references.'
              : `After: ${quoted(p.replacement)} (unverified correction; no inherited evidence).`,
            'No change was made. Approve only if this exact change is intended.',
            approval,
          ],
          'secondary',
          approval,
        )
      }
      case 'approved': {
        const apply = `/memory operator apply ${result.proposalId} ${result.approvalId}`
        return report(
          [
            'Single-use approval issued for this proposal in this host. It will not survive restart.',
            'No change was made.',
            apply,
          ],
          'secondary',
          apply,
        )
      }
      case 'review-request': {
        const [domain, fingerprint] = result.signingPrefix.split('\n')
        return report([
          'Offline review request. No provider was called.',
          `Reviewer key: ${result.signer}`,
          `Postimage: ${result.receipt.path} (${result.receipt.byteLength} bytes)`,
          `Postimage digest: ${result.receipt.afterDigest}`,
          `Signing prefix line 1: ${domain}`,
          `Signing prefix line 2: ${fingerprint}`,
          'The independent reviewer must inspect the complete file matching this digest.',
          'To accept, sign both prefix lines (LF after each), followed by the exact raw file bytes.',
          'Submit the Base64URL Ed25519 signature via /memory operator attest <proposalId> <signature>.',
        ])
      }
      case 'applied':
      case 'verified':
      case 'reviewed':
        if ('review' in result) {
          const verify = `/memory operator verify ${result.proposalId}`
          const review = `/memory operator review ${result.proposalId}`
          const independent = result.review.status === 'independently-verified'
          return report(
            [
              `Outcome: ${result.outcome}.`,
              result.review.status === 'independently-verified'
                ? `Independent review: verified by offline key ${result.review.signer}`
                : `Independent review: pending (${result.review.reason}).`,
              `Native receipt: ${result.receipt.brokerReceiptId} (${result.receipt.path})`,
              `Live exact bytes: ${result.receipt.afterDigest} (${result.receipt.byteLength} bytes)`,
              'No index, validation, or gate credit was granted.',
              ...(result.outcome === 'applied'
                ? ['Recheck live bytes now or after restart:', verify]
                : !independent
                  ? ['Request explicit offline review:', review]
                  : []),
            ],
            independent ? 'success' : 'secondary',
            result.outcome === 'applied'
              ? verify
              : !independent
                ? review
                : undefined,
          )
        }
        return report(
          [
            `Outcome: ${result.outcome}.`,
            `Canonical receipt: ${revision(result.receipt)}`,
            'This confirms the exact retained historical change, not approval provenance or the truth or current validity of the claim.',
          ],
          'success',
        )
      case 'partial':
        return partial(result.proposalId, result.reason)
      case 'refused':
        if (request.verb === 'verify')
          return report(
            [
              `Outcome: refused (${result.reason}); the prior effect was not confirmed. Verification is read-only; do not replay an uncertain apply.`,
              ...(request.proposalId.startsWith('memory-proposal:workspace:') &&
              result.reason === 'receipt-not-found'
                ? [
                    'No retained workspace binding was found. Inspect the worktree and native mutation receipt before starting any new change.',
                  ]
                : []),
            ],
            'warning',
          )
        return report(
          [
            `Outcome: refused (${result.reason}). No new change was made.`,
            ...(result.reason === 'selection-required' ||
            result.reason === 'approval-required' ||
            result.reason === 'unknown-proposal' ||
            result.reason === 'stale'
              ? [
                  'Select the current exact target, stage the change, then preview and approve in this host.',
                ]
              : []),
            ...(result.reason === 'replayed' && 'proposalId' in request
              ? [
                  `Check retained status: /memory operator verify ${request.proposalId}`,
                ]
              : []),
          ],
          'error',
        )
      case 'unavailable':
        return report(
          [
            `Outcome: unavailable (${result.reason}).`,
            request.verb === 'verify'
              ? 'The prior effect was not confirmed. Do not replay an uncertain apply.'
              : result.reason === 'review-publication-unconfirmed' &&
                  'proposalId' in request
                ? `Review publication was uncertain. Verify with /memory operator verify ${request.proposalId}; do not replay apply.`
                : 'No new change was made.',
            ...(result.reason === 'reviewer-unavailable'
              ? [REVIEWER_SETUP]
              : []),
            ...(result.reason === 'unsupported-action' ||
            result.reason === 'unsupported-target'
              ? [
                  UNSUPPORTED,
                  ...(request.verb === 'select' &&
                  request.target.kind === 'derived-map'
                    ? OUTLINE_SETUP
                    : []),
                ]
              : []),
          ],
          'warning',
        )
    }
  } catch {
    if (!applyDispatched) return absent(request.verb)
  } finally {
    if (v2?.status === 'available') {
      try {
        await v2.release?.()
      } catch {
        /* Lease cleanup cannot change a proposal outcome. */
      }
    }
  }
  return request.verb === 'apply'
    ? partial(request.proposalId, 'dispatch-unconfirmed')
    : report(
        ['The reviewed memory operator did not return a recognized outcome.'],
        'warning',
      )
}
