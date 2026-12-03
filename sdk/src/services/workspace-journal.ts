import {
  advanceWorkspaceState,
  createInitialWorkspaceState,
} from '@codebuff/common/types/workspace-state'

import { RepositoryAuthorityClient, RepositoryAuthorityUnavailable } from './repository-authority-client'
import { LocalHarnessStore } from './local-harness-store'
import { resolveBootstrapWorkspaceIdentity } from './workspace-bootstrap'
import type { WorkspaceIdentitySource } from './workspace-bootstrap'
import type { ExecutionAdapterContext } from '@codebuff/common/types/contracts/execution-context'

import type { LocalHarnessRecord } from './local-harness-store'
import type {
  WorkspaceChangeAction,
  WorkspaceStateV1,
} from '@codebuff/common/types/workspace-state'

type WorkspaceJournalRecord = LocalHarnessRecord & {
  state: WorkspaceStateV1
}

export class WorkspaceJournalService {
  private constructor(
    private readonly store: LocalHarnessStore,
    readonly repositoryId: string,
    readonly workspaceId: string,
    readonly identitySource: WorkspaceIdentitySource,
  ) {}

  static async create(params: {
    rootDir: string
    cwd: string
    executionContext?: ExecutionAdapterContext
  }): Promise<WorkspaceJournalService> {
    const captured = { ...params }
    const identity = await resolveBootstrapWorkspaceIdentity(captured)
    return new WorkspaceJournalService(
      new LocalHarnessStore(captured.rootDir),
      identity.repositoryId,
      identity.workspaceId,
      identity.identitySource,
    )
  }

  read(): WorkspaceStateV1 {
    const record = this.store.read(
      this.repositoryId,
      'workspace-journals',
      'workspace',
    ) as WorkspaceJournalRecord | undefined
    return record?.state ?? createInitialWorkspaceState()
  }

  advance(params: {
    runId: string
    source: string
    operationId?: string
    receiptId?: string
    actions: WorkspaceChangeAction[]
  }): WorkspaceStateV1 {
    return this.store.withKindLock(
      this.repositoryId,
      'workspace-journals',
      () => {
        const existing = this.store.read(
          this.repositoryId,
          'workspace-journals',
          'workspace',
        ) as WorkspaceJournalRecord | undefined
        const current = existing?.state ?? createInitialWorkspaceState()
        const state = advanceWorkspaceState(current, params)
        const timestamp = new Date(state.updatedAt).toISOString()
        this.store.put(
          'workspace-journals',
          {
            schemaVersion: 1,
            id: 'workspace',
            revision: existing ? existing.revision + 1 : 0,
            repositoryId: this.repositoryId,
            workspaceId: this.workspaceId,
            runId: params.runId || 'unknown-run',
            snapshotId: state.snapshotId,
            createdAt: existing?.createdAt ?? timestamp,
            updatedAt: timestamp,
            state,
          },
          existing?.revision,
        )
        return state
      },
    )
  }
}

/** A run owns this projection. Every native advance reads and CASes the
 * daemon's last state, so concurrent runs cannot overwrite its checkpoint. */
export class NativeWorkspaceJournalService {
  readonly identitySource = 'filesystem' as const

  private constructor(
    private readonly socketPath: string,
    private readonly cwd: string,
    readonly repositoryId: string,
    readonly workspaceId: string,
    private state: WorkspaceStateV1,
  ) {}

  static async create(params: { socketPath: string; cwd: string }): Promise<NativeWorkspaceJournalService> {
    const { client, record } = await RepositoryAuthorityClient.connect({ socketPath: params.socketPath })
    try {
      if (record.backend !== 'native' || record.root !== params.cwd)
        throw new RepositoryAuthorityUnavailable('workspace checkpoint and selected daemon roots differ')
      const journal = new NativeWorkspaceJournalService(
        params.socketPath, params.cwd, record.repositoryId, record.namespace, createInitialWorkspaceState(),
      )
      await journal.refresh()
      return journal
    } finally { client.close() }
  }

  read(): WorkspaceStateV1 { return this.state }

  async refresh(): Promise<void> {
    await this.withClient(async (client, epoch) => {
      const { record } = await client.indexRequest<{ record: { value: WorkspaceStateV1 } | null }>(
        'get', { ...this.entryKey(), epoch },
      )
      if (record) this.state = record.value
    })
  }

  async advance(params: Parameters<WorkspaceJournalService['advance']>[0]): Promise<WorkspaceStateV1> {
    return this.withClient(async (client, epoch) => {
      const actionId = crypto.randomUUID()
      const { ticket } = await client.register({
        sessionId: this.workspaceId, runId: params.runId, turnId: actionId,
        taskId: this.workspaceId, actionId: 'workspace-checkpoint', attemptId: actionId,
      })
      const key = this.entryKey()
      for (let attempt = 0; attempt < 8; attempt++) {
        const { record } = await client.indexRequest<{ record: { version: string; value: WorkspaceStateV1 } | null }>(
          'get', { ...key, epoch },
        )
        const current = record?.value ?? this.state
        const state = advanceWorkspaceState(current, params)
        const result = await client.indexRequest<{ committed: boolean }>('batch', {
          epoch, ticket,
          checks: [{ ...key, expectedVersion: record?.version ?? null }],
          puts: [{ ...key, value: state }],
        })
        if (result.committed) {
          this.state = state
          return state
        }
      }
      throw new RepositoryAuthorityUnavailable('workspace checkpoint remained contended')
    })
  }

  private entryKey() {
    return {
      scope: { repositoryId: this.repositoryId, worktreeId: this.workspaceId },
      table: 'workspace_state',
      key: 'head',
    }
  }

  private async withClient<T>(operation: (client: RepositoryAuthorityClient, epoch: number) => Promise<T>): Promise<T> {
    const { client, record } = await RepositoryAuthorityClient.connect({ socketPath: this.socketPath })
    try {
      if (record.root !== this.cwd || record.repositoryId !== this.repositoryId ||
          record.namespace !== this.workspaceId || record.backend !== 'native')
        throw new RepositoryAuthorityUnavailable('workspace checkpoint authority changed')
      return await operation(client, record.epoch)
    } finally { client.close() }
  }
}
