import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { createEditorPersistence } from '../editor/editor-persistence'
import { createLocalWorkspaceFiles } from './workspace-files'
import { captureDiscard, captureDiscardDisk, discardCandidate, withDiscardCheckout,
  withDiscardIndexLock } from './workspace-git-discard-capture'
import { createDiscardRecovery, receiptMatches } from './workspace-git-discard-recovery'
import { checkAbort, gitDeadline, stale } from './workspace-git-observe'

import type { WorkspaceChangeEntry } from './workspace-git'
import type { EditorSaveResult } from '../editor/editor-persistence'

export interface WorkspaceGitDiscardOptions {
  stateDir: string
  /** Production reuses the editor's selected writer and the same broker lock/journal. */
  persistence?: Pick<ReturnType<typeof createEditorPersistence>, 'save'>
  /** Live checks, not render-time snapshots. Paths are exact, project-relative Git paths. */
  hasUnsavedBuffer(path: string): boolean
  /** The selected scope must still be the same local checkout and allowed to act. */
  canMutate?(): boolean
}

export type WorkspaceGitDiscardPreview =
  | { kind: 'ready'; token: string; path: string; before: string; after: string }
  | { kind: 'unavailable'; notice: string }

export type WorkspaceGitDiscardResult =
  | { kind: 'applied'; path: string; recoveryId: string }
  | { kind: 'restored'; path: string; notice?: string }
  | { kind: 'refused'; notice: string }
  | { kind: 'uncertain'; notice: string; recoveryId: string }

export type WorkspaceGitDiscardRecoveryList =
  | { kind: 'available'; records: readonly { id: string; path: string; kind: 'confirmed' | 'unconfirmed' }[] }
  | { kind: 'unavailable'; notice: string }

export interface WorkspaceGitDiscardPort {
  preview(entry: WorkspaceChangeEntry, signal?: AbortSignal): Promise<WorkspaceGitDiscardPreview>
  /** Read-only; confirmed records still require a current postimage check and an explicit preview. */
  listRecovery(signal?: AbortSignal): Promise<WorkspaceGitDiscardRecoveryList>
  previewRecovery(id: string, signal?: AbortSignal): Promise<WorkspaceGitDiscardPreview>
  /** One confirmation; a new preview supersedes older tokens. `stillOwned` checks the exact modal lifetime. */
  apply(token: string, signal?: AbortSignal, stillOwned?: () => boolean): Promise<WorkspaceGitDiscardResult>
}

type Capture = Awaited<ReturnType<typeof captureDiscard>>
type Preview = { token: string; path: string; checkout: string; captured: Capture; after: string;
  recovery?: { id: string; checksum: string; receiptId: string } }
const note = (error: unknown) => error instanceof Error ? error.message : 'Git discard is unavailable.'
const uncertain = (recoveryId: string, reason: string): WorkspaceGitDiscardResult => ({
  kind: 'uncertain', recoveryId, notice: `${reason} The private preimage was retained. Refresh Changes before retrying.`,
})

/** Single local worktree only. This never asks Git to mutate files, refs, or the index. */
export function createLocalWorkspaceGitDiscard(root: string, options: WorkspaceGitDiscardOptions): WorkspaceGitDiscardPort {
  const requested = resolve(root)
  const save = options.persistence ?? createEditorPersistence(requested, options.stateDir)
  const files = createLocalWorkspaceFiles(requested)
  const recovery = createDiscardRecovery(requested, resolve(options.stateDir))
  const { canMutate, hasUnsavedBuffer } = options
  let pending: Preview | undefined
  let generation = 0
  let previewAbort: AbortController | undefined
  let applying = false

  const beginPreview = (cancellation?: AbortSignal) => {
    pending = undefined
    previewAbort?.abort()
    previewAbort = new AbortController()
    const signal = gitDeadline(cancellation ? AbortSignal.any([cancellation, previewAbort.signal]) : previewAbort.signal)
    return { request: ++generation, signal }
  }

  const checkScope = (signal: AbortSignal, stillOwned?: () => boolean) => {
    checkAbort(signal)
    if ((canMutate && !canMutate()) || (stillOwned && !stillOwned()))
      throw new Error('The Git discard confirmation or local workspace scope is no longer active.')
  }
  const guard = (path: string, signal: AbortSignal, stillOwned?: () => boolean) => {
    checkScope(signal, stillOwned)
    if (hasUnsavedBuffer(path)) throw new Error('Save or close the unsaved editor buffer before changing this worktree file.')
    checkAbort(signal)
  }
  const issue = (preview: Omit<Preview, 'token'>, request: number, signal: AbortSignal): WorkspaceGitDiscardPreview => {
    guard(preview.path, signal)
    if (request !== generation || applying) throw new Error('Git discard preview was superseded.')
    const token = randomUUID()
    pending = { ...preview, token }
    return { kind: 'ready', token, path: preview.path, before: preview.captured.disk.before, after: preview.after }
  }
  return {
    async preview(entry, cancellation) {
      const { request, signal } = beginPreview(cancellation)
      try {
        if (applying) throw new Error('Another worktree operation is already in progress.')
        const { path, observed } = discardCandidate(requested, structuredClone(entry))
        guard(path, signal)
        const preview = await withDiscardCheckout(requested, signal, async checkout => {
          if (checkout.key !== observed.checkout) throw stale()
          const captured = await captureDiscard(checkout, path, files, signal)
          if (captured.rowRevision !== observed.revision) throw stale()
          if (captured.disk.before === captured.after) throw new Error('No unstaged text changes to discard.')
          return { path, checkout: checkout.key, captured, after: captured.after }
        })
        return issue(preview, request, signal)
      } catch (error) { return { kind: 'unavailable', notice: note(error) } }
    },
    async listRecovery(cancellation) {
      const signal = gitDeadline(cancellation)
      try {
        checkScope(signal)
        const records = await withDiscardCheckout(requested, signal, async checkout => recovery.list(checkout.key, signal))
        checkScope(signal)
        return { kind: 'available', records }
      } catch (error) { return { kind: 'unavailable', notice: note(error) } }
    },
    async previewRecovery(id, cancellation) {
      const { request, signal } = beginPreview(cancellation)
      try {
        if (applying) throw new Error('Another worktree operation is already in progress.')
        checkScope(signal)
        const preview = await withDiscardCheckout(requested, signal, async checkout => {
          const record = await recovery.read(checkout.key, id, signal)
          const { path, postimage } = record
          guard(path, signal)
          if (!postimage) throw new Error('The original discard has no verified postimage; automatic recovery is unsafe.')
          const captured = await captureDiscard(checkout, path, files, signal)
          if (captured.gitVersion !== record.gitVersion || captured.after !== record.after ||
            captured.disk.before !== record.after || captured.disk.permissions !== record.permissions ||
            captured.disk.basis.generation !== postimage.generation || !receiptMatches(postimage.identity, captured.disk.identity))
            throw new Error('The captured discard postimage or Git basis changed; automatic recovery would be unsafe.')
          return { path, checkout: checkout.key, captured, after: record.before,
            recovery: { id, checksum: record.checksum, receiptId: postimage.receiptId } }
        })
        return issue(preview, request, signal)
      } catch (error) { return { kind: 'unavailable', notice: note(error) } }
    },
    async apply(token, cancellation, stillOwned) {
      if (applying || !pending || pending.token !== token)
        return { kind: 'refused', notice: 'Git discard preview token is stale or unavailable.' }
      const { path, checkout: key, captured, after, recovery: existing } = pending
      pending = undefined
      applying = true
      const signal = gitDeadline(cancellation)
      try {
        guard(path, signal, stillOwned)
        const result = await withDiscardCheckout(requested, signal, opened =>
          withDiscardIndexLock<WorkspaceGitDiscardResult>(opened, key, async checkout => {
          const revalidate = async () => {
            guard(path, signal, stillOwned)
            const now = await captureDiscard(checkout, path, files, signal)
            if (now.gitVersion !== captured.gitVersion || now.rowRevision !== captured.rowRevision ||
              now.after !== captured.after || now.disk.before !== captured.disk.before ||
              now.disk.permissions !== captured.disk.permissions ||
              !receiptMatches(captured.disk.identity, now.disk.identity))
              throw new Error('Git discard preview is stale; refresh Changes before retrying.')
            guard(path, signal, stillOwned)
          }
          await revalidate()
          const retained = existing ? undefined : await recovery.retain(key, signal, {
            path, gitVersion: captured.gitVersion, before: captured.disk.before, after,
            permissions: captured.disk.permissions,
          })
          const id = existing?.id ?? retained!.id
          let publicationEntered = false
          let guardNotice: string | undefined
          let outcome: EditorSaveResult
          try {
            guard(path, signal, stillOwned)
            outcome = await save.save({ path, beforeHash: captured.disk.basis.sha256, text: after,
              expectedIdentity: captured.disk.identity,
              beforePublish: async () => {
                try {
                  // Run under the selected authority's last pre-publication guard.
                  guard(path, signal, stillOwned)
                  const preimage = await recovery.read(key, id, signal)
                  if (preimage.checksum !== (existing ?? retained)!.checksum ||
                    (existing ? preimage.postimage?.receiptId !== existing.receiptId : !!preimage.postimage))
                    throw new Error('The private discard recovery record changed before publication.')
                  await revalidate()
                  publicationEntered = true
                } catch (error) {
                  guardNotice = note(error)
                  throw error
                }
              },
            }, signal)
          } catch (error) {
            if (publicationEntered) return uncertain(id, note(error))
            if (retained) await recovery.forget(key, id).catch(() => {})
            throw error
          }
          if (outcome.status !== 'saved') {
            if (publicationEntered && outcome.status === 'unavailable') return uncertain(id, outcome.message)
            if (retained) await recovery.forget(key, id).catch(() => {})
            return { kind: 'refused', notice: guardNotice ?? outcome.message }
          }
          if (!publicationEntered || !outcome.mutationBasis)
            return uncertain(id, 'The selected file authority did not confirm guarded publication and postimage identity.')

          // A publication receipt wins over cancellation. Reopen independently because the
          // request's signal may now be aborted; evidence handling has its own deadline.
          try {
            const receipt = outcome.mutationBasis
            const verificationSignal = gitDeadline()
            const generation = await withDiscardCheckout(requested, verificationSignal, async current => {
              if (current.key !== key) throw stale()
              await checkout.verifyIndexLock()
              const disk = await captureDiscardDisk(current, path, files, verificationSignal)
              if (disk.before !== after || disk.basis.sha256 !== outcome.revision ||
                disk.permissions !== captured.disk.permissions || !receiptMatches(receipt, disk.identity)) throw stale()
              await checkout.verifyIndexLock()
              return disk.basis.generation
            })
            if (retained) {
              await recovery.confirm(key, id, retained.checksum, { generation, identity: receipt, receiptId: outcome.receiptId })
              return { kind: 'applied', path, recoveryId: id }
            }
            try { await recovery.forget(key, id) }
            catch { return { kind: 'restored', path, notice: 'Bytes restored, but the obsolete private record could not be removed.' } }
            return { kind: 'restored', path }
          } catch (error) { return uncertain(id, `Could not verify the discard or recovery postimage: ${note(error)}`) }
          }))
        return result
      } catch (error) { return { kind: 'refused', notice: note(error) } }
      finally { applying = false }
    },
  }
}
