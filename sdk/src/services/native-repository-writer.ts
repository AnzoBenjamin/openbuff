import { AsyncLocalStorage } from 'node:async_hooks'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type {
  CodebuffConditionalCommitResult,
  CodebuffFileContent,
  CodebuffFileSystem,
} from '@codebuff/common/types/filesystem'
import type { PathLike } from 'node:fs'
import {
  type AuthorityIdentity,
  type AuthorityRecord,
  type NativeTransactionChange,
  type NativeTransactionOutcome,
  RepositoryAuthorityClient,
  RepositoryAuthorityRefusal,
  RepositoryAuthorityUnavailable,
  isRepositoryAuthorityEndpoint,
} from './repository-authority-client'

const action = new AsyncLocalStorage<AuthorityIdentity>()
export const withNativeRepositoryAction = <T>(identity: AuthorityIdentity, operation: () => T): T =>
  action.run(identity, operation)

const nativeFileSystems = new WeakMap<CodebuffFileSystem, NativeRepositoryWriter>()
export const captureNativeRepositoryWriter = (fs: CodebuffFileSystem) => nativeFileSystems.get(fs)
export const usesNativeRepositoryWriter = (fs: CodebuffFileSystem) => nativeFileSystems.has(fs)
export const markNativeRepositoryFileSystem = (fs: CodebuffFileSystem, writer: NativeRepositoryWriter) =>
  nativeFileSystems.set(fs, writer)

export const MAX_NATIVE_PUBLICATION_GROUP_FILES = 16

export type NativeTransactionFile = Omit<NativeTransactionChange, 'generation' | 'scope' | 'contentHex'> & {
  path: PathLike
  content: string | null
}

export class NativeCommitUnconfirmed extends Error {
  constructor(cause: unknown) {
    super('The native authority could not confirm the mutation. Inspect its journal before retrying.', { cause })
    this.name = 'NativeCommitUnconfirmed'
  }
}

export class NativeRepositoryWriter {
  static async select(cwd: string, socketPath: string): Promise<NativeRepositoryWriter | undefined> {
    if (!isRepositoryAuthorityEndpoint(socketPath)) throw new RepositoryAuthorityUnavailable('select an absolute Unix socket or local Windows authority named pipe')
    const root = await realpath(cwd)
    const { client, record } = await RepositoryAuthorityClient.connect({ socketPath })
    try {
      if (record.root !== root) throw new RepositoryAuthorityUnavailable('daemon and writer refer to different repositories')
      return record.backend === 'native' ? new NativeRepositoryWriter(root, socketPath, record) : undefined
    } finally {
      client.close()
    }
  }

  private constructor(
    private readonly root: string,
    private readonly socketPath: string,
    private readonly selected: AuthorityRecord,
  ) {}

  /** The writer pins the selected root, repository and epoch again at dispatch. */
  isBoundToProjectRoot(root: string): boolean {
    return root === this.root
  }

  async commit(filePath: PathLike, data: CodebuffFileContent, basis: string | null): Promise<CodebuffConditionalCommitResult> {
    const scope = this.scopeFor(filePath)
    const content = typeof data === 'string'
      ? Buffer.from(data)
      : Buffer.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    if (content.byteLength > 4 * 1024 * 1024)
      throw new RepositoryAuthorityRefusal('content-too-large', 'native repository writes are limited to 4 MiB')
    return this.withPathLeases([scope], async (client, epoch, ticket, generations) => {
      try {
        await client.commit({ epoch, ticket, scope, generation: generations.get(scope)!, content, basis })
        return { applied: true }
      } catch (error) {
        if (error instanceof RepositoryAuthorityRefusal && error.code === 'basis-conflict') {
          const observed = error.detail?.observed
          if (typeof observed === 'string' || observed === null) return { applied: false, actualHash: observed }
        }
        throw this.commitFailure(error)
      }
    })
  }

  async commitTransaction(transactionId: string, files: readonly NativeTransactionFile[], beforePublish?: () => void | Promise<void>): Promise<NativeTransactionOutcome> {
    const changes = files.map(({ path: filePath, content, ...basis }) => ({
      ...basis,
      scope: this.scopeFor(filePath),
      contentHex: content === null ? null : Buffer.from(content).toString('hex'),
    }))
    if (beforePublish) {
      const limit = process.platform === 'linux' ? MAX_NATIVE_PUBLICATION_GROUP_FILES : 1
      if (changes.length < 1 || changes.length > limit ||
          new Set(changes.map(change => change.scope)).size !== changes.length ||
          changes.some(change => !change.expectedIdentity || change.basis === null ||
            change.contentHex === null || change.securityFrom !== undefined)) {
        throw new RepositoryAuthorityRefusal('unsupported-publication-check', 'publication checks require a supported group of distinct identity-bound existing-file replacements')
      }
    }
    if (changes.reduce((total, row) => total + (row.contentHex?.length ?? 0), 0) > 8 * 1024 * 1024 ||
        Buffer.byteLength(JSON.stringify(changes)) > 8 * 1024 * 1024 + 50 * 1024) {
      throw new RepositoryAuthorityRefusal('content-too-large', 'a native file group is limited to 4 MiB of new content')
    }
    return this.withPathLeases(changes.map(change => change.scope), async (client, epoch, ticket, generations) => {
      try {
        let checkError: unknown
        const outcome = await client.commitTransaction({
          epoch, ticket, transactionId,
          changes: changes.map(change => ({ ...change, generation: generations.get(change.scope)! })),
        }, beforePublish ? async () => {
          try { await beforePublish() }
          catch (error) { checkError = error; throw error }
        } : undefined).catch(error => {
          if (checkError !== undefined && error instanceof RepositoryAuthorityRefusal &&
              error.code === 'publication-check-refused') throw checkError
          throw error
        })
        // A verified committed result wins even if cancellation arrives later.
        if (outcome.status === 'aborted' && checkError !== undefined) throw checkError
        return outcome
      } catch (error) {
        throw this.commitFailure(error)
      }
    })
  }

  private scopeFor(filePath: PathLike): string {
    const name = typeof filePath === 'string'
      ? filePath
      : Buffer.isBuffer(filePath) ? filePath.toString() : fileURLToPath(filePath)
    const scope = path.relative(this.root, path.resolve(this.root, name)).split(path.sep).join('/')
    if (!scope || scope === '..' || scope.startsWith('../') || path.isAbsolute(scope))
      throw new RepositoryAuthorityUnavailable('native mutation target is outside the repository')
    return scope
  }

  private commitFailure(error: unknown): unknown {
    return error instanceof RepositoryAuthorityUnavailable ||
      (error instanceof RepositoryAuthorityRefusal && ['write-unconfirmed', 'store-error'].includes(error.code))
      ? new NativeCommitUnconfirmed(error)
      : error
  }

  private async withPathLeases<T>(
    scopes: readonly string[],
    operation: (client: RepositoryAuthorityClient, epoch: number, ticket: string, generations: Map<string, number>) => Promise<T>,
  ): Promise<T> {
    const identity = action.getStore()
    if (!identity) throw new RepositoryAuthorityUnavailable('native mutation requires a registered SDK action')
    const { client, record } = await RepositoryAuthorityClient.connect({ socketPath: this.socketPath, timeoutMs: 30_000 })
    try {
      if (record.root !== this.root || record.repositoryId !== this.selected.repositoryId ||
          record.epoch !== this.selected.epoch || record.backend !== 'native') {
        throw new RepositoryAuthorityUnavailable('the selected native repository authority changed')
      }
      const { ticket } = await client.register(identity)
      const generations = new Map<string, number>()
      try {
        for (const scope of [...new Set(scopes)].sort()) {
          const { generation } = await client.leaseAcquire(record.epoch, ticket, scope, 60_000)
          generations.set(scope, generation)
        }
        return await operation(client, record.epoch, ticket, generations)
      } finally {
        // A refused publication challenge closes the original connection. Try
        // releasing the same fenced leases on a fresh connection to the same
        // authority. A failed release cannot undo a commit; leases expire.
        const release = async (connection: RepositoryAuthorityClient) => {
          await Promise.all([...generations].map(([scope, generation]) =>
            connection.leaseRelease(record.epoch, ticket, scope, generation)))
        }
        try {
          await release(client)
        } catch {
          if (generations.size > 0 && !client.connected) {
            try {
              const next = await RepositoryAuthorityClient.connect({ socketPath: this.socketPath })
              try {
                if (next.record.backend === 'native' && next.record.root === record.root &&
                    next.record.repositoryId === record.repositoryId && next.record.epoch === record.epoch) {
                  await release(next.client)
                }
              } finally { next.client.close() }
            } catch { /* The original lease expires; never change the write outcome. */ }
          }
        }
      }
    } finally {
      client.close()
    }
  }
}
