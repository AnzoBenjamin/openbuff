import { runOutcomeSchema } from '@codebuff/common/types/run-outcome'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import z from 'zod/v4'

import { createEditorPrivateStorage } from '../editor/editor-private-storage'
import { verifiedWorkspaceReviewProvenance, workspaceReviewNoteIdPattern } from './source-selection'

import type { PendingAttachment } from '../types/store'
import type { FilesystemMutationEvent, RunOptions, RunState } from '@openbuff/sdk'

const MAX_RECORD_BYTES = 64 * 1024
const MAX_RECEIPT_BYTES = 32 * 1024
const MAX_RECEIPTS = 32
const MAX_ACTIONS_PER_RECEIPT = 32
const suffix = '.review-run.v1.json'
const hex = /^[0-9a-f]{64}$/
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const digest = (key: readonly string[]) => createHash('sha256').update(JSON.stringify(key)).digest('hex')

class ReviewRunRecordChangedError extends Error {}

const idSchema = z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/)
const noteIdSchema = z.string().regex(workspaceReviewNoteIdPattern)
const revisionSchema = z.string().min(1).max(1024)
const hashSchema = z.string().regex(hex)
const terminalOutcomeSchema = z.strictObject({
  termination: runOutcomeSchema.shape.termination.or(z.literal('unknown')),
  causeCode: z.string().regex(/^[a-z0-9_-]{1,100}$/i).optional(),
})
const acceptanceSchema = z.strictObject({
  status: z.enum(['accepted', 'rejected']),
  oracle: idSchema,
})
const relativePath = z.string().min(1).refine(value => Buffer.byteLength(value) <= 4096 &&
  !value.includes('\0') && !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value) &&
  !/^[a-z]:/i.test(value) && !value.split(/[\\/]/).some(part => part === '..'))
const receiptActionSchema = z.strictObject({
  action: z.enum(['create', 'update', 'delete', 'move']),
  path: relativePath,
  destinationPath: relativePath.optional(),
  beforeHash: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/).nullable(),
  afterHash: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/).nullable(),
})
const receiptSchema = z.strictObject({
  runId: idSchema,
  toolName: idSchema,
  callId: idSchema,
  operationId: idSchema,
  receiptId: idSchema.optional(),
  workspaceRevision: z.number().int().nonnegative(),
  workspaceSnapshotId: idSchema,
  actions: z.array(receiptActionSchema).min(1).max(MAX_ACTIONS_PER_RECEIPT),
})
const baseSchema = z.strictObject({
  id: hashSchema,
  noteId: noteIdSchema,
  revision: revisionSchema,
  contentDigest: hashSchema,
  chatId: idSchema,
  chatSessionId: idSchema,
  userMessageId: idSchema,
  aiMessageId: idSchema,
  submittedAt: z.number().int().nonnegative().max(8.64e15),
  terminalOutcome: terminalOutcomeSchema.optional(),
})
const linkSchema = z.discriminatedUnion('kind', [
  baseSchema.extend({ kind: z.literal('submission') }),
  baseSchema.extend({
    kind: z.literal('run'),
    runId: idSchema,
    verifiedAcceptance: acceptanceSchema.optional(),
    receipts: z.array(receiptSchema).max(MAX_RECEIPTS),
    receiptsTruncated: z.boolean(),
  }),
])

export type WorkspaceReviewRunLink = z.infer<typeof linkSchema>
export type WorkspaceReviewMutationReceipt = z.infer<typeof receiptSchema>
type LinkBase = z.infer<typeof baseSchema>
type TerminalOutcome = z.infer<typeof terminalOutcomeSchema>

function linkId(link: Omit<LinkBase, 'id' | 'submittedAt' | 'terminalOutcome'>) {
  return digest([link.noteId, link.revision, link.contentDigest, link.chatId,
    link.chatSessionId, link.userMessageId, link.aiMessageId])
}

export function workspaceReviewRunStateDir(profileDir: string) {
  return path.join(profileDir, 'state', 'review-run-links')
}

/** Each exact turn owns one atomic record. Different turns and processes never rewrite a shared list. */
export function createWorkspaceReviewRunStore(root: string, stateDir: string) {
  const absoluteRoot = path.resolve(root)
  const storage = createEditorPrivateStorage(absoluteRoot, path.resolve(stateDir))
  type Directory = Awaited<ReturnType<typeof storage.openRecoveryDirectory>>
  let pinnedRoot: string | undefined
  async function rootIdentity() {
    const real = await realpath(absoluteRoot)
    const stat = await lstat(real, { bigint: true })
    if (!stat.isDirectory()) throw new Error('Review run workspace is not a directory')
    return digest([real, String(stat.dev), String(stat.ino)])
  }
  async function withDirectory<T>(noteId: string, revision: string, create: boolean, work: (dir: Directory) => Promise<T>) {
    noteIdSchema.parse(noteId)
    revisionSchema.parse(revision)
    const identity = await rootIdentity()
    if (pinnedRoot !== undefined && pinnedRoot !== identity) throw new Error('Review run workspace changed')
    pinnedRoot = identity
    const dir = await storage.openRecoveryDirectory(digest([identity, noteId, revision]), create)
    try {
      if (await rootIdentity() !== identity) throw new Error('Review run workspace changed')
      return await work(dir)
    } finally { await dir.close() }
  }
  async function readRecord(dir: Directory, id: string, noteId: string, revision: string) {
    const filename = path.join(dir.location, id + suffix)
    await dir.verify()
    await storage.verifyPrivateFile(filename)
    const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || before.size > MAX_RECORD_BYTES) throw new Error('Unsafe review run record')
      if (before.nlink !== 1n) throw new ReviewRunRecordChangedError('Review run record changed during open')
      const bytes = Buffer.alloc(Number(before.size) + 1)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      const after = await lstat(filename, { bigint: true })
      if (bytesRead !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs)
        throw new ReviewRunRecordChangedError('Review run record changed during read')
      await storage.verifyPrivateFile(filename)
      await dir.verify()
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)))
      const link = linkSchema.parse(value)
      if (link.id !== id || linkId(link) !== id || link.noteId !== noteId || link.revision !== revision)
        throw new Error('Review run record identity mismatch')
      return link
    } finally { await handle.close() }
  }
  return {
    async list(noteId: string, revision: string): Promise<WorkspaceReviewRunLink[]> {
      try {
        return await withDirectory(noteId, revision, false, async dir => {
          const entries = await opendir(dir.location)
          const links: WorkspaceReviewRunLink[] = []
          for await (const entry of entries) {
            if (!entry.name.endsWith(suffix)) continue
            const id = entry.name.slice(0, -suffix.length)
            if (!hex.test(id)) continue
            // The live run may atomically replace a record while it is being read.
            for (let attempt = 0; ; attempt++) {
              try { links.push(await readRecord(dir, id, noteId, revision)); break }
              catch (error) { if (!(error instanceof ReviewRunRecordChangedError) || attempt === 3) throw error }
            }
          }
          return links.sort((a, b) => b.submittedAt - a.submittedAt || a.id.localeCompare(b.id))
        })
      } catch (error) { if (missing(error)) return []; throw error }
    },
    async record(link: WorkspaceReviewRunLink): Promise<void> {
      const value = linkSchema.parse(link)
      if (value.id !== linkId(value)) throw new Error('Invalid review run link ID')
      const bytes = JSON.stringify(value)
      if (Buffer.byteLength(bytes) > MAX_RECORD_BYTES) throw new Error('Review run record exceeds storage limits')
      await withDirectory(value.noteId, value.revision, true, async dir => {
        const temporary = path.join(dir.location, `.${randomUUID()}.review-run.tmp`)
        const handle = await storage.createPrivateFile(temporary)
        try {
          try { await handle.writeFile(bytes, 'utf8'); await handle.sync() } finally { await handle.close() }
          await dir.verify()
          await rename(temporary, path.join(dir.location, value.id + suffix))
          await dir.sync()
        } finally { await unlink(temporary).catch(error => { if (!missing(error)) throw error }) }
      })
    },
  }
}

/** A tracker belongs to one committed local Chat send, never a queued item or a previous SDK state. */
export function bindWorkspaceReviewRun(params: {
  attachments: readonly PendingAttachment[]
  root: string
  stateDir: string
  chatId: string
  chatSessionId: string
  userMessageId: string
  aiMessageId: string
  isCurrent: () => boolean
  onUnavailable: () => void
}) {
  const { chatId, chatSessionId, userMessageId, aiMessageId, isCurrent } = params
  const root = path.resolve(params.root)
  const bases = new Map<string, LinkBase>()
  const submittedAt = Date.now()
  for (const attachment of params.attachments) {
    if (attachment.kind !== 'text') continue
    const provenance = verifiedWorkspaceReviewProvenance(attachment, root)
    if (!provenance) continue
    const { noteId, revision, contentDigest } = provenance
    const fields = { noteId, revision, contentDigest, chatId, chatSessionId, userMessageId, aiMessageId }
    const id = linkId(fields)
    bases.set(id, { id, ...fields, submittedAt })
  }
  if (bases.size === 0) return undefined

  const store = createWorkspaceReviewRunStore(root, params.stateDir)
  const receipts: WorkspaceReviewMutationReceipt[] = []
  const observed = new Set<string>()
  let runId: string | undefined
  let receiptsTruncated = false
  let receiptLimitReached = false
  let receiptBytes = 0
  let closed = false
  let warned = false
  let pending: Promise<void> = Promise.resolve()
  function persist(project: (link: LinkBase) => WorkspaceReviewRunLink) {
    // Snapshot at observation time; async storage may complete after switching UI scopes.
    const links = [...bases.values()].map(project)
    pending = pending.then(async () => {
      for (const link of links) {
        try { await store.record(link) }
        catch {
          if (!warned) {
            warned = true
            try { params.onUnavailable() } catch { /* Keep evidence failures local. */ }
          }
        }
      }
    })
    return pending
  }
  const receiptFields = () => ({ receipts: receipts.slice(), receiptsTruncated })
  const onRootRunRegistered: NonNullable<RunOptions['onRootRunRegistered']> = id => {
    if (closed || runId || !isCurrent() || !idSchema.safeParse(id).success) return
    runId = id
    void persist(base => ({ ...base, kind: 'run', runId: id, ...receiptFields() }))
  }
  function onFilesystemMutation(event: FilesystemMutationEvent) {
    if (closed || !runId || event.owner?.rootRunId !== runId || receiptLimitReached || !isCurrent()) return
    const { toolName, callId, receiptId, operationId, workspaceRevision, workspaceSnapshotId, actions } = event
    // Do not split a receipt or retain model/tool output, patches, or file bytes.
    const parsed = actions.length <= MAX_ACTIONS_PER_RECEIPT && receiptSchema.safeParse({
      runId: event.owner.runId, toolName, callId, operationId, receiptId, workspaceRevision, workspaceSnapshotId,
      actions: actions.map(({ action, path, destinationPath, beforeHash, afterHash }) =>
        ({ action, path, destinationPath, beforeHash, afterHash })),
    })
    if (parsed && parsed.success) {
      const key = JSON.stringify([parsed.data.runId, callId, operationId, receiptId])
      if (observed.has(key)) return
      const bytes = Buffer.byteLength(JSON.stringify(parsed.data))
      if (receipts.length < MAX_RECEIPTS && receiptBytes + bytes <= MAX_RECEIPT_BYTES) {
        observed.add(key)
        receiptBytes += bytes
        receipts.push(parsed.data)
      } else {
        receiptsTruncated = true
        receiptLimitReached = true
      }
    } else {
      if (receiptsTruncated) return
      receiptsTruncated = true
    }
    const id = runId
    void persist(base => ({ ...base, kind: 'run', runId: id, ...receiptFields() }))
  }
  function settle(terminalOutcome: TerminalOutcome, result?: RunState) {
    if (closed) return pending
    closed = true
    if (!isCurrent()) return pending
    const id = runId
    if (!id) return persist(base => ({ ...base, kind: 'submission', terminalOutcome }))
    const task = result?.taskAcceptance
    const acceptance = result?.sessionState?.mainAgentState.runId === id && acceptanceSchema.safeParse({
      status: task?.status, oracle: task?.oracle,
    })
    return persist(base => ({ ...base, kind: 'run', runId: id, terminalOutcome, ...receiptFields(),
      ...(acceptance && acceptance.success && { verifiedAcceptance: acceptance.data }),
    }))
  }
  return {
    recordSubmission: () => persist(base => ({ ...base, kind: 'submission' })),
    onRootRunRegistered,
    onFilesystemMutation,
    finish(result: RunState) {
      const outcome = result.runOutcome
      const code = outcome?.cause?.code
      return settle({ termination: outcome?.termination ?? (result.output.type === 'error' ? 'failed' : 'unknown'),
        ...(code && /^[a-z0-9_-]{1,100}$/i.test(code) && { causeCode: code }),
      }, result)
    },
    failed(cancelled: boolean) {
      return settle({ termination: cancelled ? 'cancelled' : 'failed', causeCode: 'sdk_run_rejected' })
    },
  }
}
