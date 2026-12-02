import { PRIMARY_KNOWLEDGE_FILE_NAME } from '@codebuff/common/constants/knowledge'
import { captureTextDocument } from '@codebuff/common/util/byte-text'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import { z } from 'zod/v4'

import {
  ExactProjectId,
  hash,
  refuse,
  unavailable,
} from './reviewed-proposal-basis'

export const WORKSPACE_PROPOSAL_PREFIX = 'memory-proposal:workspace:'
export const FILE = PRIMARY_KNOWLEDGE_FILE_NAME
export const MAX_FILE_BYTES = 64 * 1024

const PRODUCER = 'knowledge-outline-v1'
const OPEN = '<!-- openbuff:knowledge-outline:v1 -->'
const CLOSE = '<!-- /openbuff:knowledge-outline:v1 -->'
const MAX_DELTA_BYTES = 2_048

export const WorkspaceTarget = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('repository-file'),
    projectId: ExactProjectId,
    path: z.literal(FILE),
  }),
  z.strictObject({
    kind: z.literal('derived-map'),
    projectId: ExactProjectId,
    producer: z.literal(PRODUCER),
  }),
])
const exactText = z
  .string()
  .max(1_024)
  .refine(
    (text) =>
      !text.includes('\0') &&
      Buffer.byteLength(text) <= 1_024 &&
      Buffer.from(text).toString('utf8') === text,
  )
export const WorkspaceChange = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('replace'),
    before: exactText.refine((text) => text.length > 0),
    after: exactText,
  }),
  z.strictObject({ action: z.literal('rebuild-derived') }),
])
export type WorkspaceTarget = z.infer<typeof WorkspaceTarget>
export type WorkspaceCandidate = {
  target: WorkspaceTarget
  change: z.infer<typeof WorkspaceChange>
}

export type Identity = {
  dev: string
  ino: string
  birthtimeNs: string
  mode: number
}
export type WorkspaceBasis = {
  source: { path: typeof FILE; digest: string; byteLength: number }
  revision: { digest: string; workspace: string }
}
export type Snapshot = {
  outcome: 'bound'
  basis: WorkspaceBasis
  document: ReturnType<typeof captureTextDocument>
  identity: Identity
  ctimeNs: string
  parent: { canonicalPath: string; dev: string; ino: string }
}
export type WorkspaceBinding = Snapshot & {
  kind: 'workspace'
  candidate: WorkspaceCandidate
  proposalId: string
  content: string
  delta: { startByte: number; before: string; after: string }
  after: { digest: string; byteLength: number }
}

function footer(text: string) {
  const start = text.indexOf(OPEN)
  const end = text.indexOf(CLOSE)
  if (start < 0 && end < 0) return undefined
  const eol = /^\r?\n/.exec(text.slice(start + OPEN.length))?.[0]
  const body = start + OPEN.length + (eol?.length ?? 0)
  if (
    start < 0 ||
    !eol ||
    end < body ||
    (start !== 0 &&
      text[start - 1] !== '\n' &&
      !(start === 1 && text.startsWith('\uFEFF'))) ||
    (end !== body && text[end - 1] !== '\n') ||
    text.indexOf(OPEN, start + 1) !== -1 ||
    !['', '\n', '\r\n'].includes(text.slice(end + CLOSE.length))
  )
    return null
  return { start, body, end, eol }
}

/** Bounded ATX outline, not the structural graph, index, or a general Markdown parser.
 * Inputs and output share a CAS unit; rebuilding cannot race a different source file. */
function produceOutline(
  text: string,
  owned: NonNullable<ReturnType<typeof footer>>,
) {
  const source = text.slice(0, owned.start)
  const headings: { line: number; depth: number; title: string }[] = []
  let fence: string | undefined
  for (const [index, line] of captureTextDocument(source)
    .observation.split('\n')
    .entries()) {
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (
        opening &&
        opening[1]!.startsWith(fence) &&
        /^[ \t]*$/.test(opening[2]!)
      )
        fence = undefined
      continue
    }
    if (opening && (opening[1]![0] === '~' || !opening[2]!.includes('`'))) {
      fence = opening[1]
      continue
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/.exec(line)
    if (heading) {
      headings.push({
        line: index + 1,
        depth: heading[1]!.length,
        title: heading[2]!.replace(/[ \t]+#+[ \t]*$/, '').trimEnd(),
      })
      if (headings.length > 40) return undefined
    }
  }
  if (fence || headings.length === 0) return undefined
  const json = JSON.stringify(
    { sourceDigest: getExactContentHash(source), headings },
    null,
    2,
  ).replace(/[<`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) =>
    c === '\n'
      ? c
      : c
          .split('')
          .map(
            (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
          )
          .join(''),
  )
  return ['```json', json.replaceAll('\n', owned.eol), '```', ''].join(
    owned.eol,
  )
}

export function outlineCurrent(text: string): boolean {
  const owned = footer(text)
  return (
    !!owned && produceOutline(text, owned) === text.slice(owned.body, owned.end)
  )
}

export function selectWorkspaceTarget(
  target: WorkspaceTarget,
  snapshot: Snapshot,
) {
  const text = snapshot.document.rawText
  const owned = footer(text)
  if (
    owned === null ||
    (target.kind === 'derived-map' &&
      (!owned || produceOutline(text, owned) === undefined))
  )
    return unavailable('unsupported-target')
  return {
    kind: 'workspace' as const,
    outcome: 'bound' as const,
    target,
    basis: snapshot.basis,
  }
}

export function bindWorkspace(
  candidate: WorkspaceCandidate,
  current: Snapshot,
  selectedRevision?: string,
):
  | WorkspaceBinding
  | ReturnType<typeof refuse>
  | ReturnType<typeof unavailable> {
  if (
    selectedRevision !== undefined &&
    selectedRevision !== current.basis.revision.digest
  )
    return refuse('stale')
  const { target, change } = candidate
  const text = current.document.rawText
  const owned = footer(text)
  if (owned === null) return unavailable('unsupported-target')
  let offset: number, before: string, after: string
  if (target.kind === 'repository-file' && change.action === 'replace') {
    before = change.before
    after = change.after
    offset = text.indexOf(before)
    if (offset < 0) return refuse('match-not-found')
    if (text.indexOf(before, offset + 1) !== -1)
      return refuse('ambiguous-match')
    if (owned && offset + before.length > owned.start)
      return unavailable('unsupported-target')
  } else if (
    target.kind === 'derived-map' &&
    change.action === 'rebuild-derived'
  ) {
    const output = owned && produceOutline(text, owned)
    if (
      !owned ||
      output === undefined ||
      Buffer.byteLength(output) > MAX_DELTA_BYTES
    )
      return unavailable('unsupported-target')
    offset = owned.body
    before = text.slice(owned.body, owned.end)
    after = output
  } else return unavailable('unsupported-action')

  if (before === after) return refuse('no-change')
  const content =
    text.slice(0, offset) + after + text.slice(offset + before.length)
  if (
    Buffer.byteLength(before) > MAX_DELTA_BYTES ||
    Buffer.byteLength(content) > MAX_FILE_BYTES
  )
    return unavailable('preview-limit')
  if (change.action === 'replace') {
    const next = footer(content)
    if (
      next === null ||
      !!owned !== !!next ||
      (owned && next && text.slice(owned.start) !== content.slice(next.start))
    )
      return unavailable('unsupported-target')
  }
  const delta = {
    startByte: Buffer.byteLength(text.slice(0, offset)),
    before,
    after,
  }
  const result = {
    digest: getExactContentHash(content),
    byteLength: Buffer.byteLength(content),
  }
  const proposalId = `${WORKSPACE_PROPOSAL_PREFIX}${hash({ version: 1, candidate, basis: current.basis, delta, after: result })}`
  return {
    ...current,
    kind: 'workspace',
    proposalId,
    candidate,
    content,
    delta,
    after: result,
  }
}
