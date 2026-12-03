import { randomBytes } from 'node:crypto'

import type { BackgroundAgentLifecycle } from '@codebuff/common/types/agent-coordination'
import type { SpawnSupervisedFn } from '@codebuff/agent-runtime/supervision/supervised-spawn'
import {
  RepositoryAuthorityClient,
  RepositoryAuthorityRefusal,
  RepositoryAuthorityUnavailable,
  type ChildAuthorityFence,
  type ChildAuthorityObservation,
  type ChildProcessMonitor,
} from './repository-authority-client'

type ChildIdentity = {
  childId: string
  kind: ChildAuthorityObservation['kind']
  runId: string
  parentId: string
}

export type RepositoryChildHandle = {
  settle(outcome: object, cleanupConfirmed: boolean): Promise<void>
  transferCancellation(owner: string): Promise<ChildAuthorityFence>
}

/** Custody tracks the runtime's real cancellation and cleanup capabilities. */
export class RepositoryChildCustody {
  private readonly detached = new Map<string, RepositoryChildHandle>()

  constructor(
    private readonly root: string,
    private readonly socketPath: string,
    private readonly owner: string,
  ) {}

  async begin(identity: ChildIdentity, cancel: () => unknown): Promise<RepositoryChildHandle> {
    let fence: ChildAuthorityFence | undefined
    const ttlMs = 30_000
    const ownerSecret = randomBytes(32).toString('hex')
    const monitorSecret = randomBytes(32).toString('hex')
    await this.withClient(async (client, epoch) => {
      const registered = await client.childRegister({ ...identity, epoch, ownerSecret, monitorSecret, owner: this.owner, ttlMs })
      fence = { childId: identity.childId, epoch, ownerSecret, generation: registered.generation }
    })
    const monitor: ChildProcessMonitor = { childId: identity.childId, epoch: fence!.epoch, monitorSecret }
    let cancellationOwner: ChildAuthorityFence | undefined = fence
    let pending: Promise<void> | undefined
    let active = true
    const pulse = async () => {
      await this.withClient(async (client) => {
        const result = await client.childMonitor({ ...monitor, ttlMs })
        if (active && result.cancelRequested) cancel()
      })
    }
    const timer = setInterval(() => {
      if (!active || pending) return
      pending = pulse().catch(() => {
        // A lost observer or expired control lease never declares cleanup.
      }).finally(() => { pending = undefined })
    }, 1_000).unref()
    return {
      settle: async (outcome, cleanupConfirmed) => {
        active = false
        clearInterval(timer)
        await pending
        await this.withClient(async (client) => {
          await client.childSettle({ ...monitor, cleanupConfirmed, outcome })
        })
      },
      transferCancellation: async (owner) => {
        const prior = cancellationOwner
        if (!prior) throw new RepositoryAuthorityRefusal('child-owner-fenced', 'cancellation already transferred')
        const nextSecret = randomBytes(32).toString('hex')
        const result = await this.withClient(client => client.childAdopt({
          ...prior, owner, newOwnerSecret: nextSecret, ttlMs,
        }))
        cancellationOwner = undefined
        return { ...prior, generation: result.generation, ownerSecret: nextSecret }
      },
    }
  }

  async background(event: BackgroundAgentLifecycle): Promise<void> {
    if (event.state === 'launched') {
      const handle = await this.begin({
        childId: event.jobId,
        kind: 'detached',
        runId: event.agentId,
        parentId: event.parent.runId,
      }, () => event.cancel?.())
      this.detached.set(event.jobId, handle)
      return
    }
    const handle = this.detached.get(event.jobId)
    if (!handle) return
    const completion = event.outcome?.completion
    await handle.settle({
      status: completion?.status ?? 'unknown',
      termination: completion?.termination,
      childRunId: completion?.childRunId,
      settlementPersistence: completion?.settlementPersistence,
    }, completion !== undefined && completion.status !== 'cleanup-unconfirmed')
    this.detached.delete(event.jobId)
  }

  wrapSupervised(spawn: SpawnSupervisedFn): SpawnSupervisedFn {
    return async (request, options) => {
      const parent = request.executionHostOperation?.actor ?? request.executionIdentity
      const child = request.child?.agentId
      if (!parent || !child) throw new RepositoryAuthorityRefusal('invalid-child', 'supervised launch requires its host identities')
      const controller = new AbortController()
      const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
      signal.throwIfAborted()
      const handle = await this.begin({
        childId: `supervised:${parent.runId}:${child}`,
        kind: 'supervised',
        runId: child,
        parentId: parent.runId,
      }, () => controller.abort(new Error('Repository child cancellation requested')))
      let result: Awaited<ReturnType<SpawnSupervisedFn>>
      try {
        result = await spawn(request, { ...options, signal })
      } catch (error) {
        // A thrown adapter cannot prove whether a child escaped cleanup.
        await handle.settle({ status: 'unconfirmed', error: error instanceof Error ? error.name : 'unknown' }, false).catch(() => {})
        throw error
      }
      const outcome = {
        status: result.outcome,
        childRunId: result.childRunId,
        exitCode: result.exitCode,
        termination: result.outcome,
        cleanup: result.cleanup?.status,
      }
      const confirmed = result.cleanup?.status === 'complete' || result.executionRefusal !== undefined
      await handle.settle(outcome, confirmed).catch(() => {})
      if (!confirmed && result.whenCleanupConfirmed) {
        void result.whenCleanupConfirmed.then(() => handle.settle(outcome, true)).catch(() => {})
      }
      return result
    }
  }

  private async withClient<T>(operation: (client: RepositoryAuthorityClient, epoch: number) => Promise<T>): Promise<T> {
    const { client, record } = await RepositoryAuthorityClient.connect({ socketPath: this.socketPath, timeoutMs: 5_000 })
    try {
      if (record.root !== this.root) throw new RepositoryAuthorityUnavailable('daemon and child custody refer to different repositories')
      return await operation(client, record.epoch)
    } finally {
      client.close()
    }
  }
}
