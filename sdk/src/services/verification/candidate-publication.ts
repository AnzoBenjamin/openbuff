import { createHash, randomUUID } from 'node:crypto'

import type { AuthorityIdentity } from '@codebuff/common/util/repository-authority-client'

import {
  MAX_NATIVE_PUBLICATION_GROUP_FILES,
  NativeRepositoryWriter,
  withNativeRepositoryAction,
} from '../native-repository-writer'
import { RepositoryAuthorityRefusal } from '../repository-authority-client'
import { digestQualifiedExecutable } from './qualified-executor'
import type { QualifiedSourceGuard } from './qualified-inputs'

/** The host must observe a complete disk-only closure for this verification recipe. */
export type CandidatePublicationWorkspace = Readonly<{
  worktreeScope: string
  sessionId: string
  /** Generation of the selected worktree, recipe, runtime and buffer admission. */
  generation: string
  inputClosure: 'complete-disk'
}>

type CandidatePublicationBasis = Readonly<{
  candidateId: string
  resultId: string
  manifestHash: string
  workspace: CandidatePublicationWorkspace
  executableSha256: string
}>

type CandidatePublicationChange = Readonly<{
  path: string
  before: string
  after: string
  beforeSha256: string
  afterSha256: string
}>

export type CandidatePublicationPreview = CandidatePublicationBasis &
  CandidatePublicationChange

export type CandidateGroupPublicationPreview = CandidatePublicationBasis &
  Readonly<{
    changes: readonly CandidatePublicationChange[]
  }>

/** Trusted embedder composition; neither function is available to agents or adapter output. */
export type CandidatePublicationHost = Readonly<{
  writer: NativeRepositoryWriter
  /** A local observation only: do not acquire native authority or launch a tool here. */
  observeWorktree(): CandidatePublicationWorkspace | undefined
  /** Obtain fresh operator approval for this exact preview and return its action identity. */
  requestApproval(
    preview: CandidatePublicationPreview,
  ): Promise<AuthorityIdentity | undefined>
  /** Separate opt-in so a single-file approval handler never sees a partial group preview. */
  requestGroupApproval?(
    preview: CandidateGroupPublicationPreview,
  ): Promise<AuthorityIdentity | undefined>
  signal?: AbortSignal
}>

const approvalBrand: unique symbol = Symbol('CandidatePublicationApproval')
export type CandidatePublicationApproval = Readonly<{ [approvalBrand]: true }>

export type CandidatePublicationRefusal = Readonly<{
  status: 'refused' | 'stale' | 'unavailable' | 'unconfirmed'
  reason: string
  transactionId?: string
}>
export type CandidatePublicationOutcome =
  | CandidatePublicationRefusal
  | Readonly<{
      status: 'published'
      transactionId: string
      path: string
      postimageSha256: string
      files?: never
      requiresLiveValidation: true
    }>
  | Readonly<{
      status: 'published'
      transactionId: string
      path?: never
      postimageSha256?: never
      files: readonly Readonly<{ path: string; postimageSha256: string }>[]
      requiresLiveValidation: true
    }>

export type CandidatePublication = Readonly<{
  requestApproval(): Promise<
    | CandidatePublicationRefusal
    | Readonly<{ status: 'approved'; reference: CandidatePublicationApproval }>
  >
  apply(
    reference: CandidatePublicationApproval,
  ): Promise<CandidatePublicationOutcome>
}>

const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex')
const elapsedNow = () => performance.now()
const approvalLifetimeMs = 30_000
// The native transaction supports up to 4 MiB. Keep previews small and complete.
const maxPreviewFileBytes = 256 * 1024
const maxPreviewGroupBytes = 2 * maxPreviewFileBytes

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

class PublicationCheckpointRefused extends Error {
  constructor(
    readonly status: 'refused' | 'stale',
    cause: unknown,
  ) {
    super('Candidate publication checkpoint failed', { cause })
  }
}

export function captureCandidatePublicationWorkspace(
  host: CandidatePublicationHost,
): CandidatePublicationWorkspace | undefined {
  try {
    const observed = host.observeWorktree()
    if (
      !observed ||
      observed.inputClosure !== 'complete-disk' ||
      !observed.generation ||
      !observed.worktreeScope ||
      !observed.sessionId
    )
      return
    return Object.freeze({
      worktreeScope: observed.worktreeScope,
      sessionId: observed.sessionId,
      generation: observed.generation,
      inputClosure: 'complete-disk',
    })
  } catch {
    return undefined
  }
}

export function createCandidatePublication(input: {
  host: CandidatePublicationHost
  projectRoot: string
  baseline: QualifiedSourceGuard
  workspace: CandidatePublicationWorkspace
  recipe: Readonly<{ executable: string; executableSha256: string }>
  candidateId: string
  resultId: string
  patches: readonly Readonly<{
    relativePath: string
    expectedPreimageSha256: string | null
    postimageSha256: string
    bytes: Buffer
  }>[]
}): CandidatePublication | undefined {
  const { host, baseline, projectRoot, candidateId, resultId } = input
  const { writer, signal } = host
  const workspace = Object.freeze({ ...input.workspace })
  const requestApproval = host.requestApproval.bind(host)
  const requestGroupApproval = host.requestGroupApproval?.bind(host)
  const observedHost = {
    ...host,
    observeWorktree: host.observeWorktree.bind(host),
  }
  if (
    process.platform !== 'linux' ||
    !(writer instanceof NativeRepositoryWriter) ||
    !writer.isBoundToProjectRoot(projectRoot) ||
    baseline.sourceRoot !== projectRoot ||
    workspace.inputClosure !== 'complete-disk' ||
    !candidateId ||
    !resultId
  )
    return
  const { executable, executableSha256 } = input.recipe
  if (
    input.patches.length < 1 ||
    input.patches.length > MAX_NATIVE_PUBLICATION_GROUP_FILES ||
    (input.patches.length > 1 && !requestGroupApproval)
  )
    return
  const changes: Array<{
    file: NonNullable<ReturnType<QualifiedSourceGuard['findFile']>>
    after: string
    postimageSha256: string
    byteLength: number
  }> = []
  const paths = new Set<string>()
  let totalBytes = 0
  for (const patch of [...input.patches].sort((a, b) =>
    comparePaths(a.relativePath, b.relativePath),
  )) {
    const { relativePath, expectedPreimageSha256, postimageSha256, bytes } =
      patch
    const file = baseline.findFile(relativePath)
    if (
      !file ||
      paths.has(relativePath) ||
      !expectedPreimageSha256 ||
      file.sha256 !== expectedPreimageSha256 ||
      file.byteLength > maxPreviewFileBytes ||
      bytes.length > maxPreviewFileBytes ||
      sha256(bytes) !== postimageSha256 ||
      postimageSha256 === expectedPreimageSha256
    )
      return
    totalBytes += file.byteLength + bytes.length
    if (totalBytes > maxPreviewGroupBytes) return
    const after = bytes.toString('utf8')
    if (!Buffer.from(after).equals(bytes)) return
    paths.add(relativePath)
    changes.push({ file, after, postimageSha256, byteLength: bytes.length })
  }

  const assertWorkspace = () => {
    const observed = captureCandidatePublicationWorkspace(observedHost)
    if (
      !observed ||
      observed.worktreeScope !== workspace.worktreeScope ||
      observed.sessionId !== workspace.sessionId ||
      observed.generation !== workspace.generation
    ) {
      throw new Error('Verification worktree admission changed')
    }
  }
  const assertTool = () => {
    if (digestQualifiedExecutable(executable) !== executableSha256)
      throw new Error('Verified executable changed')
  }
  let requested = false
  let issued:
    | {
        reference: CandidatePublicationApproval
        identity: AuthorityIdentity
        expiresAt: number
      }
    | undefined

  return Object.freeze<CandidatePublication>({
    async requestApproval() {
      if (requested || signal?.aborted)
        return {
          status: 'refused',
          reason:
            'Approval is no longer available for this verification result.',
        }
      requested = true
      let previewChanges: readonly CandidatePublicationChange[]
      try {
        assertWorkspace()
        assertTool()
        baseline.assertCurrent()
        previewChanges = Object.freeze(
          changes.map(({ file, after, postimageSha256 }) =>
            Object.freeze({
              path: file.path,
              before: baseline.readBeforeText(file.path),
              after,
              beforeSha256: file.sha256,
              afterSha256: postimageSha256,
            }),
          ),
        )
      } catch {
        return {
          status: 'stale',
          reason:
            'The verified source, tool or worktree changed before approval.',
        }
      }
      let identity: AuthorityIdentity | undefined
      try {
        const basis = {
          workspace,
          candidateId,
          resultId,
          manifestHash: baseline.manifestHash,
          executableSha256,
        }
        identity =
          previewChanges.length === 1
            ? await requestApproval(
                Object.freeze({ ...basis, ...previewChanges[0]! }),
              )
            : await requestGroupApproval!(
                Object.freeze({ ...basis, changes: previewChanges }),
              )
      } catch {
        return {
          status: 'refused',
          reason: 'The host did not grant publication approval.',
        }
      }
      if (
        signal?.aborted ||
        identity?.sessionId !== workspace.sessionId ||
        !identity.runId ||
        !identity.turnId ||
        !identity.taskId ||
        !identity.actionId ||
        !identity.attemptId
      ) {
        return {
          status: 'refused',
          reason: 'Missing current operator approval for this session.',
        }
      }
      const reference = Object.freeze({ [approvalBrand]: true as const })
      issued = {
        reference,
        identity: Object.freeze({ ...identity }),
        expiresAt: elapsedNow() + approvalLifetimeMs,
      }
      return { status: 'approved', reference }
    },
    async apply(reference) {
      const approval = issued
      if (!approval || approval.reference !== reference)
        return {
          status: 'refused',
          reason: 'No matching unspent publication approval.',
        }
      // Consume before invoking a writer. Failure, expiry and unknown effects
      // never make this reference replayable, even across concurrent callers.
      issued = undefined
      const authorizationValid = () =>
        !signal?.aborted && elapsedNow() < approval.expiresAt
      if (!authorizationValid())
        return {
          status: 'refused',
          reason: 'Publication approval expired or was cancelled.',
        }
      try {
        assertWorkspace()
      } catch {
        return {
          status: 'stale',
          reason: 'Verification worktree changed before publication.',
        }
      }
      const transactionId = randomUUID()
      let checkpointPassed = false
      try {
        const result = await withNativeRepositoryAction(approval.identity, () =>
          writer.commitTransaction(
            transactionId,
            changes.map(({ file, after }) => ({
              path: file.path,
              content: after,
              requireParent: true,
              basis: `sha256:${file.sha256}`,
              expectedIdentity: file.identity,
            })),
            () => {
              try {
                if (!authorizationValid())
                  throw new Error(
                    'Publication approval expired or was cancelled',
                  )
                assertWorkspace()
                assertTool()
                baseline.assertCurrent()
                if (!authorizationValid())
                  throw new Error(
                    'Publication approval expired or was cancelled',
                  )
                checkpointPassed = true
              } catch (error) {
                // Scope details stay local rather than becoming transaction output.
                throw new PublicationCheckpointRefused(
                  authorizationValid() ? 'stale' : 'refused',
                  error,
                )
              }
            },
          ),
        )
        const postImages = Array.isArray(result.postImages)
          ? result.postImages
          : []
        const postByPath = new Map(
          postImages.map((entry) => [entry?.scope, entry?.identity]),
        )
        const complete =
          postImages.length === changes.length &&
          postByPath.size === changes.length &&
          changes.every(({ file }) => {
            const id = postByPath.get(file.path)
            return (
              id &&
              typeof id.dev === 'string' &&
              /^\d+$/.test(id.dev) &&
              typeof id.ino === 'string' &&
              /^\d+$/.test(id.ino)
            )
          })
        if (
          result.transactionId !== transactionId ||
          !['committed', 'aborted', 'rolled-back'].includes(result.status) ||
          (result.status === 'committed' && (!checkpointPassed || !complete))
        ) {
          return {
            status: 'unconfirmed',
            transactionId,
            reason:
              'Inspect the native journal before attempting another publication.',
          }
        }
        if (result.status !== 'committed')
          return {
            status: 'stale',
            reason: 'The native writer did not publish the verified candidate.',
          }
        // Non-cooperating writers and late worktree changes may still interfere.
        // Report that honestly; never roll back over another actor’s bytes.
        try {
          baseline.assertCurrent(
            changes.map(({ file, postimageSha256, byteLength }) => ({
              path: file.path,
              sha256: postimageSha256,
              byteLength,
              identity: postByPath.get(file.path)!,
            })),
          )
          assertWorkspace()
          assertTool()
        } catch {
          return {
            status: 'unconfirmed',
            transactionId,
            reason:
              'Publication was acknowledged, but the resulting verification basis changed. Inspect the live checkout.',
          }
        }
        const files = Object.freeze(
          changes.map(({ file, postimageSha256 }) =>
            Object.freeze({ path: file.path, postimageSha256 }),
          ),
        )
        return files.length === 1
          ? {
              status: 'published',
              transactionId,
              ...files[0]!,
              requiresLiveValidation: true,
            }
          : {
              status: 'published',
              transactionId,
              files,
              requiresLiveValidation: true,
            }
      } catch (error) {
        if (error instanceof PublicationCheckpointRefused) {
          return {
            status: error.status,
            reason:
              'The approved verification basis did not pass native publication admission.',
          }
        }
        if (error instanceof RepositoryAuthorityRefusal) {
          if (error.code === 'basis-conflict')
            return {
              status: 'stale',
              reason: 'The native writer rejected the verified file basis.',
            }
          if (
            error.code === 'lease-held' ||
            error.code === 'unsupported-publication-check' ||
            (changes.length > 1 &&
              !checkpointPassed &&
              error.code === 'bad-transaction') ||
            error.code === 'unknown-op'
          ) {
            return {
              status: 'unavailable',
              reason:
                'The selected native writer could not admit this publication.',
            }
          }
        }
        return {
          status: 'unconfirmed',
          transactionId,
          reason:
            'Publication could not be confirmed. Inspect the native journal before retrying.',
        }
      }
    },
  })
}
