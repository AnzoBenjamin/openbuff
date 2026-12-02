import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import {
  createHostReadPolicy,
  deriveProjectOnlyReadPolicy,
} from '@codebuff/common/util/project-path-containment'
import { z } from 'zod/v4'

import { openGuardedProjectTarget } from '../../tools/guarded-project-read'
import {
  isTransactionActionId,
  type TransactionStageProof,
} from '../transaction-mutation-proof'
import {
  WORKSPACE_MUTATION_AUTHORITY,
  type WorkspaceMutationBroker,
} from '../workspace-mutation-broker'
import {
  fileIdentity,
  holdMutationDirectory,
} from '../workspace-mutation-recovery'
import {
  ExactProjectId,
  hash,
  unavailable,
  refuse,
} from './reviewed-proposal-basis'
import {
  FILE,
  MAX_FILE_BYTES,
  type Snapshot,
  type WorkspaceBinding,
} from './reviewed-workspace-basis'

import type { ProjectId } from '@codebuff/common/types/memory-v2'
import type { FileHandle } from 'node:fs/promises'

const STORE = 'reviewed-memory-postimages-v1'
const MAX_RECORD_BYTES = 8_192
const MAX_RECORDS = 1_024
const MAX_BROKER_RECORDS = 2_048
const hex = z.string().regex(/^[a-f0-9]{64}(?![\s\S])/)
const brokerId = z.string().regex(/^[a-f0-9]{24}(?![\s\S])/)
const digest = z.string().regex(/^sha256:[a-f0-9]{64}(?![\s\S])/)
const digits = z.string().regex(/^\d{1,32}(?![\s\S])/)
const identity = z.object({ dev: digits, ino: digits })
const incarnation = identity.extend({
  birthtimeNs: digits,
  mode: z.number().int().min(0).max(0o777),
})
const actionId = z.string().refine(isTransactionActionId)
const proposal = z
  .string()
  .regex(/^memory-proposal:workspace:[a-f0-9]{64}(?![\s\S])/)
const intentSchema = z.strictObject({
  version: z.literal(1),
  proposalId: proposal,
  projectId: ExactProjectId,
  workspace: hex,
  repositoryId: brokerId,
  workspaceId: brokerId,
  actionId,
  kind: z.enum(['repository-file', 'derived-map']),
  path: z.literal(FILE),
  parent: identity.strict(),
  before: z.strictObject({ digest, identity: incarnation.strict() }),
  after: z.strictObject({
    digest,
    byteLength: z.number().int().min(0).max(MAX_FILE_BYTES),
  }),
})
const transaction = z
  .string()
  .regex(/^reviewed-memory-v1:[a-f0-9]{64}(?![\s\S])/)
const nativeReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  authorityKind: z.literal(WORKSPACE_MUTATION_AUTHORITY),
  receiptId: actionId,
  brokerRevision: z.number().int().positive(),
  action: z.literal('commit'),
  state: z.enum(['committed', 'recovered_committed']),
  repositoryId: brokerId,
  workspaceId: brokerId,
  correlation: z.strictObject({
    transactionId: transaction,
    actionId,
    from: z.literal(0),
    through: z.literal(0),
  }),
  path: z.literal(FILE),
  parent: identity.extend({ canonicalPath: z.string() }),
  beforeHash: digest,
  expectedHash: digest,
  beforeMode: z.number().int(),
  sourceIdentity: identity,
  sourceBirthtimeNs: digits,
  afterHash: digest,
  afterMode: z.number().int(),
  stagingIdentity: identity,
  stagingBirthtimeNs: digits,
  resultIdentity: incarnation.extend({ ctimeNs: digits }),
})

type Intent = z.infer<typeof intentSchema>
const transactionId = (intent: Intent) => `reviewed-memory-v1:${hash(intent)}`
export type NativeMemoryReceipt = z.infer<typeof nativeReceiptSchema>
export type RetainedMemoryCommit = {
  intent: Intent
  receipt: NativeMemoryReceipt
}

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const occupied = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code === 'EEXIST'
const contained = (parent: string, child: string) => {
  const rel = path.relative(parent, child)
  return (
    !rel ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  )
}
const proc = (handle: FileHandle, name?: string) =>
  `/proc/self/fd/${handle.fd}${name ? `/${name}` : ''}`
const owner = () => BigInt(process.getuid!())
const readPolicy = (root: string) =>
  deriveProjectOnlyReadPolicy(createHostReadPolicy(root, [], (p) => p))

async function ownedDirectory(directory: string) {
  const stat = await fs.lstat(directory, { bigint: true })
  if (!stat.isDirectory() || stat.uid !== owner() || stat.mode & 0o022n)
    throw new Error('Unowned state directory')
  const held = await holdMutationDirectory(directory, {
    canonicalPath: directory,
    ...fileIdentity(stat),
  })
  if (held.handle) return { ...held, handle: held.handle }
  await held.close()
  throw new Error('No native state descriptor')
}

/** No broker initialization, lock acquisition, repair, or filesystem creation on reads. */
async function readPrivate(root: string, relative: string) {
  const leaf = await openGuardedProjectTarget(readPolicy(root), relative)
  try {
    const stat = await leaf.handle.stat({ bigint: true })
    if (
      stat.uid !== owner() ||
      stat.mode & 0o077n ||
      stat.size > BigInt(MAX_RECORD_BYTES)
    )
      throw new Error('Unowned or oversized retained evidence')
    const bytes = Buffer.alloc(Number(stat.size))
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await leaf.handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (!bytesRead) throw new Error('Short evidence read')
      offset += bytesRead
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } finally {
    await leaf.close()
  }
}

async function namesAt(handle: FileHandle, limit: number) {
  const names: string[] = []
  for await (const entry of await fs.opendir(proc(handle))) {
    if (names.length >= limit) throw new Error('Retained evidence limit')
    names.push(entry.name)
  }
  return names
}

const sameIdentity = (
  a: { dev: string; ino: string },
  b: { dev: string; ino: string },
) => a.dev === b.dev && a.ino === b.ino

export function currentPostimage(commit: RetainedMemoryCommit, live: Snapshot) {
  const { intent, receipt } = commit
  const result = receipt.resultIdentity
  return (
    live.basis.revision.workspace === intent.workspace &&
    sameIdentity(live.parent, intent.parent) &&
    live.document.rawHash === intent.after.digest &&
    live.document.byteLength === intent.after.byteLength &&
    sameIdentity(live.identity, result) &&
    live.identity.birthtimeNs === result.birthtimeNs &&
    live.identity.mode === result.mode &&
    live.ctimeNs === result.ctimeNs
  )
}

export class ReviewedWorkspaceRecords {
  private readonly scope: string

  constructor(
    private readonly cwd: string,
    private readonly projectId: ProjectId,
    private readonly workspace: string,
  ) {
    this.scope = hash([projectId, workspace])
  }

  // The configured root is host data. Even a symlink alias is not reused here.
  async stateRoot(configured: string) {
    if (
      !path.isAbsolute(configured) ||
      path.resolve(configured) !== configured ||
      configured === path.parse(configured).root ||
      contained(this.cwd, configured)
    )
      throw new Error('No private retained evidence root')
    const directory = await ownedDirectory(configured)
    await directory.close()
    return configured
  }

  private relative(proposalId: string, kind: 'intent' | 'review') {
    const id = proposal.parse(proposalId).split(':').at(-1)!
    return `${STORE}/${this.scope}-${id}.${kind}.json`
  }

  async readReview(root: string, proposalId: string): Promise<unknown> {
    try {
      return JSON.parse(
        await readPrivate(root, this.relative(proposalId, 'review')),
      ) as unknown
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
  }

  async readReviewerKey(root: string): Promise<string | undefined> {
    try {
      return await readPrivate(root, 'reviewed-memory-reviewer.pub')
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
  }

  async retainReview(root: string, proposalId: string, review: unknown) {
    return await this.writeExclusive(
      root,
      this.relative(proposalId, 'review'),
      review,
    )
  }

  /** Persist only exact identity/hashes, before dispatch. No approval, file text, or mutable paths. */
  async reserve(
    root: string,
    broker: WorkspaceMutationBroker,
    binding: WorkspaceBinding,
  ) {
    const intent = intentSchema.parse({
      version: 1,
      proposalId: binding.proposalId,
      projectId: this.projectId,
      workspace: this.workspace,
      repositoryId: broker.repositoryId,
      workspaceId: broker.workspaceId,
      actionId: randomUUID(),
      kind: binding.candidate.target.kind,
      path: FILE,
      parent: { dev: binding.parent.dev, ino: binding.parent.ino },
      before: { digest: binding.document.rawHash, identity: binding.identity },
      after: binding.after,
    })
    if (
      !(await this.writeExclusive(
        root,
        this.relative(intent.proposalId, 'intent'),
        intent,
      ))
    )
      return undefined
    const proof: TransactionStageProof = {
      fullPath: path.join(this.cwd, FILE),
      index: 0,
      evidence: {
        correlation: {
          actionId: intent.actionId,
          transactionId: transactionId(intent),
          from: 0,
          through: 0,
        },
        stages: [
          {
            path: FILE,
            parent: binding.parent,
            beforeHash: intent.before.digest,
            afterHash: intent.after.digest,
            beforeMode: binding.identity.mode,
            afterMode: binding.identity.mode,
          },
        ],
      },
    }
    return proof
  }

  async lookup(root: string, proposalId: string) {
    let intent: Intent
    const relative = this.relative(proposalId, 'intent')
    try {
      intent = intentSchema.parse(JSON.parse(await readPrivate(root, relative)))
      if (
        intent.proposalId !== proposalId ||
        intent.projectId !== this.projectId ||
        intent.workspace !== this.workspace ||
        intent.before.digest === intent.after.digest
      )
        return unavailable('receipt-mismatch')
    } catch (error) {
      return missing(error)
        ? refuse('receipt-not-found')
        : unavailable('receipt-mismatch')
    }
    try {
      const directory = `${intent.repositoryId}/mutation-brokers/${intent.workspaceId}/receipts`
      const held = await openGuardedProjectTarget(
        readPolicy(root),
        directory,
        'directory',
      )
      let match: string[]
      try {
        match = (await namesAt(held.handle, MAX_BROKER_RECORDS)).filter(
          (name) =>
            /^\d{16}-/.test(name) &&
            name.slice(17) === `${intent.actionId}.json`,
        )
      } finally {
        await held.close()
      }
      if (!match.length) return unavailable('receipt-unconfirmed')
      if (match.length !== 1) return unavailable('receipt-mismatch')
      const file = match[0]!
      const raw = JSON.parse(
        await readPrivate(root, `${directory}/${file}`),
      ) as unknown
      const parsed = nativeReceiptSchema.safeParse(raw)
      if (!parsed.success) return unavailable('receipt-mismatch')
      const receipt = parsed.data
      if (
        file !==
          `${String(receipt.brokerRevision).padStart(16, '0')}-${receipt.receiptId}.json` ||
        receipt.correlation.transactionId !== transactionId(intent) ||
        receipt.correlation.actionId !== intent.actionId ||
        receipt.receiptId !== intent.actionId ||
        receipt.repositoryId !== intent.repositoryId ||
        receipt.workspaceId !== intent.workspaceId ||
        receipt.parent.canonicalPath !== this.cwd ||
        !sameIdentity(receipt.parent, intent.parent) ||
        receipt.beforeHash !== intent.before.digest ||
        receipt.expectedHash !== intent.before.digest ||
        !sameIdentity(receipt.sourceIdentity, intent.before.identity) ||
        receipt.sourceBirthtimeNs !== intent.before.identity.birthtimeNs ||
        receipt.beforeMode !== intent.before.identity.mode ||
        receipt.afterMode !== intent.before.identity.mode ||
        receipt.afterHash !== intent.after.digest ||
        receipt.resultIdentity.mode !== receipt.afterMode ||
        !sameIdentity(receipt.resultIdentity, receipt.stagingIdentity) ||
        receipt.resultIdentity.birthtimeNs !== receipt.stagingBirthtimeNs
      )
        return unavailable('receipt-mismatch')
      // Ensure the original locator still exists unchanged after joining native custody.
      const live = intentSchema.parse(
        JSON.parse(await readPrivate(root, relative)),
      )
      if (hash(live) !== hash(intent)) return unavailable('receipt-mismatch')
      return { outcome: 'retained' as const, commit: { intent, receipt } }
    } catch (error) {
      return unavailable(
        missing(error) ? 'receipt-unconfirmed' : 'receipt-mismatch',
      )
    }
  }

  private async writeExclusive(root: string, relative: string, value: unknown) {
    const text = JSON.stringify(value) + '\n'
    if (Buffer.byteLength(text) > MAX_RECORD_BYTES)
      throw new Error('Retained evidence too large')
    const parent = await ownedDirectory(root)
    try {
      const child = proc(parent.handle, STORE)
      await parent.validate()
      await fs.mkdir(child, { mode: 0o700 }).catch((error) => {
        if (!occupied(error)) throw error
      })
      const directory = await ownedDirectory(path.join(root, STORE))
      try {
        await parent.validate()
        // The opened child must be the entry in the held directory, not a retarget.
        if (
          !sameIdentity(
            fileIdentity(await fs.lstat(child, { bigint: true })),
            directory.identity,
          )
        )
          throw new Error('Retained evidence directory changed')
        const name = path.basename(relative)
        const final = proc(directory.handle, name)
        const existing = await fs.lstat(final).catch((error) => {
          if (missing(error)) return undefined
          throw error
        })
        if (existing) return false
        await namesAt(directory.handle, MAX_RECORDS)
        const temp = proc(directory.handle, `.tmp-${randomUUID()}`)
        const staged = await fs.open(temp, 'wx', 0o600)
        try {
          await staged.writeFile(text)
          await staged.sync()
          await directory.validate()
          await parent.validate()
          try {
            await fs.link(temp, final)
          } catch (error) {
            if (occupied(error)) return false
            throw error
          }
        } finally {
          await staged.close()
          await fs.unlink(temp)
          await directory.handle.sync()
          await parent.handle.sync()
        }
        await directory.validate()
        await parent.validate()
        return true
      } finally {
        await directory.close()
      }
    } finally {
      await parent.close()
    }
  }
}
