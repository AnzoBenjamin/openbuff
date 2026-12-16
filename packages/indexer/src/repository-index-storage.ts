import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import {
  isRepositoryAuthorityEndpoint,
  getRepositoryAuthoritySocket,
  hasRepositoryAuthorityBinding,
  RepositoryAuthorityClient,
  RepositoryAuthorityUnavailable,
  withTsRepositoryWriter,
} from '@codebuff/common/util/repository-authority-client'
import {
  INDEX_STORAGE_PROTOCOL_VERSION,
  type IndexStorageFactory,
  type IndexStorageIdentity,
  type IndexStoragePort,
  type IndexStorageRecord,
  type IndexStorageQueryResult,
  type IndexStorageBatchResult,
  type IndexStorageStats,
} from './storage-port'

export async function selectRepositoryIndexAuthority(projectRoot: string, env?: NodeJS.ProcessEnv) {
  if (!await hasRepositoryAuthorityBinding(projectRoot)) return
  const socketPath = getRepositoryAuthoritySocket(env)
  if (!socketPath || !isRepositoryAuthorityEndpoint(socketPath)) {
    throw new RepositoryAuthorityUnavailable('index publication requires the bound repository daemon socket')
  }
  const root = await realpath(projectRoot)
  const { client, record } = await RepositoryAuthorityClient.connect({ socketPath })
  try {
    if (record.root !== root) throw new RepositoryAuthorityUnavailable('index and daemon refer to different repositories')
    const identity: IndexStorageIdentity = { projectRoot: root, repositoryId: record.repositoryId, worktreeId: record.namespace }
    return { socketPath, record, identity }
  } finally { client.close() }
}

export async function withLegacyIndexWriter<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
  if (!await hasRepositoryAuthorityBinding(projectRoot)) return operation()
  const root = await realpath(projectRoot)
  return withTsRepositoryWriter({ root, socketPath: getRepositoryAuthoritySocket(), operation })
}

export const createRepositoryIndexStorage: IndexStorageFactory = async ({ identity }) => {
  const selected = await selectRepositoryIndexAuthority(identity.projectRoot)
  if (!selected || selected.record.backend !== 'native' ||
      identity.repositoryId !== selected.identity.repositoryId || identity.worktreeId !== selected.identity.worktreeId) {
    throw new RepositoryAuthorityUnavailable('the selected native index backend changed')
  }
  const host = randomUUID()
  const { client, record } = await RepositoryAuthorityClient.connect({ socketPath: selected.socketPath, timeoutMs: 30_000 })
  try {
    if (record.backend !== 'native' || record.epoch !== selected.record.epoch ||
        record.root !== identity.projectRoot || record.repositoryId !== identity.repositoryId) {
      throw new RepositoryAuthorityUnavailable('the selected native index backend changed')
    }
    const { ticket } = await client.register({
      sessionId: host, runId: host, turnId: host, taskId: identity.worktreeId, actionId: 'publish-index', attemptId: host,
    })
    const epoch = record.epoch
    const port: IndexStoragePort = {
      protocolVersion: INDEX_STORAGE_PROTOCOL_VERSION,
      async get<T>(request: Parameters<IndexStoragePort['get']>[0]) {
        const { record } = await client.indexRequest<{ record: IndexStorageRecord<T> | null }>('get', { ...request, epoch })
        return record
      },
      query<T>(request: Parameters<IndexStoragePort['query']>[0]) {
        return client.indexRequest<IndexStorageQueryResult<T>>('query', { ...request, epoch })
      },
      batch(request) {
        return client.indexRequest<IndexStorageBatchResult>('batch', { ...request, epoch, ticket })
      },
      stats(request) {
        return client.indexRequest<IndexStorageStats>('stats', { ...request, epoch })
      },
      async close() { client.close() },
    }
    client.unref()
    return port
  } catch (error) {
    client.close()
    throw error
  }
}
