import fs from 'node:fs'
import path from 'node:path'

import {
  getConfirmedAppliedActionsV1,
  isFileMutationResultV1,
} from '@codebuff/common/tools/results/filesystem'
import { captureTextDocument } from '@codebuff/common/util/byte-text'
import { captureGateWorkspace } from '@codebuff/common/util/gate-workspace'
import {
  createHostReadPolicy,
  deriveProjectOnlyReadPolicy,
} from '@codebuff/common/util/project-path-containment'

import { WorkspaceMutationBroker } from '../workspace-mutation-broker'
import { changeFile } from '../../tools/change-file'
import { openGuardedProjectTarget } from '../../tools/guarded-project-read'
import { ReviewedPostimageAttestations } from './reviewed-postimage-attestation'
import { hash, partial, refuse, unavailable } from './reviewed-proposal-basis'
import {
  bindWorkspace,
  FILE,
  MAX_FILE_BYTES,
  outlineCurrent,
  selectWorkspaceTarget,
  type Snapshot,
  type WorkspaceBasis,
  type WorkspaceBinding,
  type WorkspaceCandidate,
  type WorkspaceTarget,
} from './reviewed-workspace-basis'
import {
  currentPostimage,
  ReviewedWorkspaceRecords,
} from './reviewed-workspace-records'

import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { ProjectId } from '@codebuff/common/types/memory-v2'
import type {
  FilesystemAuthorityPolicy,
  FilesystemPolicyContext,
} from '../../tools/filesystem-authority'
import type { WorkspaceMutationCommitResult } from '../workspace-mutation-broker'
import type { TransactionStageProof } from '../transaction-mutation-proof'

/** Only a host can compose this physical workspace. No run or tool receives it. */
export type ReviewedMemoryWorkspaceOptions = Readonly<{
  projectId: ProjectId
  cwd: string
  getStateDir: () => string
  filesystemPolicy?: FilesystemAuthorityPolicy
}>

export function createReviewedMemoryWorkspace(
  options: ReviewedMemoryWorkspaceOptions,
) {
  if (
    typeof options.getStateDir !== 'function' ||
    !path.isAbsolute(options.cwd)
  )
    return undefined
  try {
    const cwd = fs.realpathSync.native(options.cwd)
    const workspace = captureGateWorkspace(cwd)
    if (workspace) return new ReviewedMemoryWorkspace(cwd, workspace, options)
  } catch {
    // No portable adapter or absolute-path fallback.
  }
  return undefined
}

class ReviewedMemoryWorkspace {
  private readonly readPolicy
  private readonly absolutePath: string
  private readonly evaluate?: FilesystemAuthorityPolicy['evaluate']
  private readonly getStateDir: () => string
  private readonly records: ReviewedWorkspaceRecords
  readonly postimageReviews: ReviewedPostimageAttestations

  constructor(
    private readonly cwd: string,
    private readonly workspace: NonNullable<
      ReturnType<typeof captureGateWorkspace>
    >,
    options: ReviewedMemoryWorkspaceOptions,
  ) {
    const policy = options.filesystemPolicy
    this.evaluate = policy?.evaluate.bind(policy)
    this.getStateDir = options.getStateDir
    this.records = new ReviewedWorkspaceRecords(
      cwd,
      options.projectId,
      workspace.identity,
    )
    this.postimageReviews = new ReviewedPostimageAttestations(
      this.records,
      (id) => this.checkedPostimage(id),
    )
    this.absolutePath = path.join(cwd, FILE)
    this.readPolicy = deriveProjectOnlyReadPolicy(
      createHostReadPolicy(cwd, [], fs.realpathSync.native),
    )
  }

  private async permits(
    operation: FilesystemPolicyContext['operation'],
    phase: FilesystemPolicyContext['phase'],
  ) {
    if (!this.evaluate) return true
    try {
      return (
        (
          await this.evaluate({
            operation,
            phase,
            portablePath: FILE,
            canonicalPath: this.absolutePath,
            canonicalParentPath: this.cwd,
          })
        ).allowed === true
      )
    } catch {
      return false
    }
  }

  private async capture(): Promise<
    Snapshot | ReturnType<typeof refuse> | ReturnType<typeof unavailable>
  > {
    if (!(await this.permits('read', 'resolve'))) return refuse('denied')
    if (!this.workspace.matchesCheckout(this.cwd)) return refuse('stale')
    try {
      const directory = await fs.promises.lstat(this.cwd, { bigint: true })
      const target = await openGuardedProjectTarget(this.readPolicy, FILE)
      let document: Snapshot['document']
      let info: fs.BigIntStats
      try {
        info = await target.handle.stat({ bigint: true })
        // Refuse executable, special-mode, read-only and foreign-owned files.
        if (
          !(info.mode & 0o200n) ||
          info.mode & 0o7111n ||
          info.uid !== BigInt(process.getuid!())
        )
          return refuse('denied')
        if (info.size > BigInt(MAX_FILE_BYTES) || info.birthtimeNs <= 0n)
          return unavailable('repository-read')
        const bytes = Buffer.alloc(Number(info.size))
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await target.handle.read(
            bytes,
            offset,
            bytes.length - offset,
            offset,
          )
          if (!bytesRead) return refuse('stale')
          offset += bytesRead
        }
        document = captureTextDocument(bytes)
        if (document.rawText.includes('\0'))
          return unavailable('repository-read')
      } finally {
        // The native guard rechecks descriptor generation, link count and attachment.
        await target.close()
      }
      if (!this.workspace.matchesCheckout(this.cwd)) return refuse('stale')
      const parent = {
        canonicalPath: this.cwd,
        dev: String(directory.dev),
        ino: String(directory.ino),
      }
      const identity = {
        dev: String(info.dev),
        ino: String(info.ino),
        birthtimeNs: String(info.birthtimeNs),
        mode: Number(info.mode & 0o7777n),
      }
      const source: WorkspaceBasis['source'] = {
        path: FILE,
        digest: document.rawHash,
        byteLength: document.byteLength,
      }
      const workspace = this.workspace.identity
      const digest = `sha256:${hash([workspace, parent, source, identity, String(info.ctimeNs), String(info.mtimeNs)])}`
      return {
        outcome: 'bound',
        document,
        parent,
        identity,
        ctimeNs: String(info.ctimeNs),
        basis: { source, revision: { workspace, digest } },
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return code === 'ENOENT'
        ? refuse('target-not-found')
        : code === 'ESTALE'
          ? refuse('stale')
          : unavailable('repository-read')
    }
  }

  async select(target: WorkspaceTarget) {
    const current = await this.capture()
    return current.outcome === 'bound'
      ? selectWorkspaceTarget(target, current)
      : current
  }

  async bind(candidate: WorkspaceCandidate, selectedRevision?: string) {
    const current = await this.capture()
    return current.outcome === 'bound'
      ? bindWorkspace(candidate, current, selectedRevision)
      : current
  }

  async apply(binding: WorkspaceBinding, active: () => boolean) {
    const { proposalId, content, document, parent } = binding
    let receipt: WorkspaceMutationCommitResult | undefined
    let broker: WorkspaceMutationBroker | undefined
    let proof: TransactionStageProof | undefined
    let replayed = false
    let dispatched = false
    let stale = false
    let denied = false
    const fresh = async () => {
      const latest = await this.capture()
      denied ||= latest.outcome === 'refused' && latest.reason === 'denied'
      return (
        active() &&
        latest.outcome === 'bound' &&
        latest.basis.revision.digest === binding.basis.revision.digest
      )
    }
    // The editor receives only this one bounded, broker-backed overwrite.
    // A read failure can never become a create or a portable write.
    const noWrite = async (): Promise<never> => {
      throw new Error('No portable writer')
    }
    const adapter: CodebuffFileSystem = {
      hostReadPolicy: this.readPolicy,
      realpath: fs.promises.realpath,
      stat: fs.promises.stat,
      lstat: fs.promises.lstat,
      readdir: noWrite,
      mkdir: noWrite,
      unlink: noWrite,
      writeFile: noWrite,
      readFile: (async (file: unknown) => {
        if (file !== this.absolutePath) throw new Error('Wrong file')
        const read = await this.capture()
        if (read.outcome !== 'bound') {
          denied ||= read.reason === 'denied'
          stale ||=
            read.reason === 'stale' || read.reason === 'target-not-found'
          throw new Error('No exact read')
        }
        return Buffer.from(read.document.rawText)
      }) as CodebuffFileSystem['readFile'],
      conditionalCommit: async (file, bytes, { expectedHash }) => {
        if (
          file !== this.absolutePath ||
          expectedHash !== document.rawHash ||
          bytes !== content ||
          dispatched
        )
          throw new Error('Unbound write')
        if (!(await fresh())) {
          stale = true
          return { applied: false, actualHash: null }
        }
        const stateDir = this.getStateDir()
        if (!path.isAbsolute(stateDir))
          throw new Error('No private broker state')
        broker = await WorkspaceMutationBroker.create({
          cwd: this.cwd,
          stateDir,
          sandboxPolicy: { mode: 'project', allowPaths: [] },
        })
        if (broker.workspaceRoot !== this.cwd || !(await fresh())) {
          stale = true
          return { applied: false, actualHash: null }
        }
        const root = await this.records.stateRoot(stateDir)
        await broker.preflightTransactionActions(1)
        if (!(await fresh())) {
          stale = true
          return { applied: false, actualHash: null }
        }
        proof = await this.records.reserve(root, broker, binding)
        if (!proof) {
          replayed = true
          return { applied: false, actualHash: null }
        }
        if (!(await fresh())) {
          stale = true
          return { applied: false, actualHash: null }
        }
        // The broker rechecks exact bytes, parent and mode under its cooperative lock.
        dispatched = true
        receipt = await broker.conditionalCommit(
          file,
          bytes,
          expectedHash,
          {
            parent,
            expectedMode: binding.identity.mode,
          },
          proof.evidence,
        )
        return receipt
      },
    }
    try {
      const output = await changeFile({
        parameters: {
          path: FILE,
          type: 'file',
          content,
          expectedHash: document.observationHash,
          expectedRawHash: document.rawHash,
        },
        cwd: this.cwd,
        fs: Object.freeze(adapter),
        callId: proposalId,
        filesystemPolicy: {
          name: 'reviewed-memory-exact-file',
          evaluate: async (ctx) => {
            const allowed =
              ctx.operation === 'overwrite' &&
              ctx.portablePath === FILE &&
              ctx.canonicalPath === this.absolutePath &&
              ctx.canonicalParentPath === this.cwd &&
              (await this.permits(ctx.operation, ctx.phase))
            denied ||= !allowed
            return { allowed }
          },
        },
      })
      const result = output[0]?.value
      if (!dispatched) {
        if (denied) return refuse('denied')
        if (replayed) return refuse('replayed')
        return stale ||
          (isFileMutationResultV1(result) &&
            result.errors.some((error) => error.code === 'stale_state'))
          ? refuse('stale')
          : unavailable('repository-writer')
      }
      if (receipt?.applied === false) return refuse('stale')
      if (!receipt?.applied || !broker || !proof)
        return partial(proposalId, 'commit-unconfirmed')
      const verified = await this.verify(proposalId)
      if (
        verified.outcome !== 'verified' ||
        verified.receipt.brokerReceiptId !== receipt.receipt.receiptId
      )
        return partial(proposalId, 'receipt-unconfirmed')
      // The already-durable locator now owns recovery; release the native pin
      // only after the broker independently rejoins the committed stage.
      await broker.withVerifiedTransactionCommit([proof], async () => ({
        ok: true,
      }))
      if (
        !isFileMutationResultV1(result) ||
        result.outcome !== 'applied' ||
        result.authorityTier !== 'conditional_commit' ||
        result.authorityReceipt?.callId !== proposalId ||
        result.actions.length !== 1 ||
        !getConfirmedAppliedActionsV1(result).some(
          (action) =>
            action.action === 'update' &&
            action.path === FILE &&
            action.beforeHash === document.rawHash &&
            action.afterHash === binding.after.digest,
        )
      )
        return partial(proposalId, 'acknowledgment-mismatch')
      return { ...verified, outcome: 'applied' as const }
    } catch {
      return dispatched
        ? partial(proposalId, 'commit-unconfirmed')
        : unavailable('repository-writer')
    }
  }

  private async checkedPostimage(proposalId: string) {
    let root: string
    try {
      root = await this.records.stateRoot(this.getStateDir())
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
        ? refuse('receipt-not-found')
        : unavailable('receipt-mismatch')
    }
    const retained = await this.records.lookup(root, proposalId)
    if (retained.outcome !== 'retained') return retained
    const live = await this.capture()
    if (live.outcome !== 'bound') return live
    if (!currentPostimage(retained.commit, live)) return refuse('stale')
    if (
      retained.commit.intent.kind === 'derived-map' &&
      !outlineCurrent(live.document.rawText)
    )
      return unavailable('receipt-mismatch')
    return { outcome: 'current' as const, root, live, commit: retained.commit }
  }

  /** Passive native proof; never creates a broker or performs recovery writes. */
  async verify(proposalId: string) {
    return this.postimageReviews.verify(proposalId)
  }
}
