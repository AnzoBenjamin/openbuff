import { compileMemoryV2Context } from '@codebuff/agent-runtime/util/memory-v2-context'
import { describe, expect, test } from 'bun:test'

import {
  MemoryPlaybookSchema,
  type MemoryPlaybook,
} from '@codebuff/common/types/memory-playbook'
import {
  MemoryAppendRequestSchema,
  MemoryEventIdSchema,
  MemoryQueryOutcomeSchema,
  MemoryTurnContextV2Schema,
  ProjectIdSchema,
  QueryIdSchema,
  type MemoryReuseReceiptV1,
  type MemoryTurnContextV2,
  type MemoryAppendOutcome,
  type MemoryEventDraft,
  type MemoryEventId,
  type MemoryExportOutcome,
  type MemoryRetrievalRequest,
  type MemoryRetrievalResult,
  type QueryId,
} from '@codebuff/common/types/memory-v2'
import { taskMemoryDraftV1Schema } from '@codebuff/common/types/task-memory'
import { deriveClaimId } from '@codebuff/common/util/claim-identity'
import { stableHash } from '@codebuff/common/util/stable-hash'
import { getInitialAgentState } from '@codebuff/common/types/session-state'

import {
  classifyObservationKind,
  computeMemoryParity,
  extractV1MigrationExtras,
  MemoryV2Coordinator,
} from '../coordinator'
import {
  deriveMemoryEventId,
  deriveMemorySessionId,
  deriveQueryId,
  deriveTaskId,
} from '../event-factory'
import type {
  MemoryClaimDedupEntry,
  MemoryClaimDedupReadOutcome,
  MemoryObservationStatusEntry,
  MemoryObservationStatusReadOutcome,
  MemoryRepositoryV2,
  MemoryV2ClientConfig,
} from '../types'
import type { V1MigrationOutcome } from '../v1-migration'

const projectId = ProjectIdSchema.parse('project:test')
const generatedAt = '2026-09-10T19:41:53.753Z'

class RepositoryStub implements MemoryRepositoryV2 {
  readonly requests: ReturnType<typeof MemoryAppendRequestSchema.parse>[] = []
  readonly queryRequests: MemoryRetrievalRequest[] = []
  readonly exportRequests: Parameters<MemoryRepositoryV2['export']>[0][] = []
  inFlight = 0
  maxInFlight = 0
  failAppend = false
  failNextAppend = false
  appendConflictsRemaining = 0
  exportTailEventId: MemoryEventId | undefined
  exportScript: Array<MemoryExportOutcome | unknown | Error> | undefined
  queryFailure: 'rejected' | 'failed' | 'throw' | 'invalid' | undefined
  queryProjectId = projectId
  queryIdOverride: QueryId | undefined
  queryDegradation: MemoryRetrievalResult['degradation'] = { state: 'none' }
  appendGate: ((requestIndex: number) => Promise<void>) | undefined
  claimDedupEntries: MemoryClaimDedupEntry[] = []
  claimDedupFailure: 'reject' | undefined
  /**
   * When set, getObservationStatus serves exactly these entries filtered by
   * the requested ids. When undefined it derives active same-task entries
   * from the lifecycle events already accepted, so the supersedes
   * validation passes for any target unless a test overrides it.
   */
  observationStatusEntries: MemoryObservationStatusEntry[] | undefined
  observationStatusFailure: 'reject' | undefined

  async append(
    request: Parameters<MemoryRepositoryV2['append']>[0],
  ): Promise<MemoryAppendOutcome> {
    const parsed = MemoryAppendRequestSchema.parse(request)
    this.inFlight++
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    const requestIndex = this.requests.length
    this.requests.push(parsed)
    await this.appendGate?.(requestIndex)
    this.inFlight--
    if (this.failAppend || this.failNextAppend) {
      this.failNextAppend = false
      throw new Error('repository offline')
    }
    if (this.appendConflictsRemaining > 0) {
      this.appendConflictsRemaining--
      return {
        outcome: 'failed',
        error: {
          code: 'conflict',
          message: 'repository tail moved',
          retryable: true,
        },
      }
    }
    const last = parsed.events.at(-1)!
    return {
      outcome: 'appended',
      entries: parsed.events.map((event, index) => ({
        eventId: event.eventId,
        sequence: (requestIndex + 1) * 100 + index,
        duplicate: false,
      })),
      lastEventId: last.eventId,
    }
  }

  async query(
    request: MemoryRetrievalRequest,
  ): Promise<ReturnType<typeof MemoryQueryOutcomeSchema.parse>> {
    this.queryRequests.push(request)
    if (this.queryFailure === 'throw')
      throw new Error('sensitive backend detail')
    if (this.queryFailure === 'invalid') return { malformed: 'result' } as never
    if (this.queryFailure === 'rejected' || this.queryFailure === 'failed') {
      return MemoryQueryOutcomeSchema.parse({
        outcome: this.queryFailure,
        error: {
          code:
            this.queryFailure === 'rejected'
              ? 'invalid-request'
              : 'unavailable',
          message: 'sensitive backend detail',
          retryable: this.queryFailure === 'failed',
        },
      })
    }
    return MemoryQueryOutcomeSchema.parse({
      outcome: 'result',
      result: {
        schemaVersion: 2,
        queryId: this.queryIdOverride ?? request.queryId,
        projectId: this.queryProjectId,
        generatedAt,
        matchedTasks: [],
        verifiedKnowledge: [],
        reusableDiscovery: [],
        rereadRequired: [],
        historicalContext: [],
        degradation: this.queryDegradation,
        rankingReasons: [],
      },
    })
  }

  async getClaimDedup(
    params: Parameters<NonNullable<MemoryRepositoryV2['getClaimDedup']>>[0],
  ): Promise<MemoryClaimDedupReadOutcome> {
    if (this.claimDedupFailure === 'reject') {
      return {
        status: 'error',
        error: {
          kind: 'unavailable',
          message: 'dedup offline',
          retryable: true,
        },
      }
    }
    const requested = params.claimIds
    const entries = requested
      ? this.claimDedupEntries.filter((entry) =>
          requested.includes(entry.claimId),
        )
      : this.claimDedupEntries
    return { status: 'ok', entries }
  }

  async getObservationStatus(
    params: Parameters<
      NonNullable<MemoryRepositoryV2['getObservationStatus']>
    >[0],
  ): Promise<MemoryObservationStatusReadOutcome> {
    if (this.observationStatusFailure === 'reject') {
      return {
        status: 'error',
        error: {
          kind: 'unavailable',
          message: 'observation status offline',
          retryable: true,
        },
      }
    }
    const requested = [...new Set(params.observationIds)]
    if (this.observationStatusEntries !== undefined) {
      return {
        status: 'ok',
        entries: this.observationStatusEntries.filter((entry) =>
          requested.includes(entry.observationId),
        ),
      }
    }
    // Default: report every requested id as active on the active task taken
    // from the last lifecycle event already accepted, mirroring the store's
    // active same-task posture so supersede validation passes unless a test
    // overrides observationStatusEntries.
    let activeTaskId: string | undefined
    for (const request of this.requests) {
      for (const event of request.events) {
        if (
          event.eventType === 'task.created' ||
          event.eventType === 'task.transitioned'
        ) {
          const payload = event.payload as { taskId?: unknown }
          if (typeof payload.taskId === 'string') activeTaskId = payload.taskId
        }
      }
    }
    if (activeTaskId === undefined) return { status: 'ok', entries: [] }
    return {
      status: 'ok',
      entries: requested.map((observationId) => ({
        observationId,
        taskId: activeTaskId!,
        status: 'active' as const,
      })),
    }
  }

  async verify(): Promise<never> {
    throw new Error('not used')
  }
  async rebuild(): Promise<never> {
    throw new Error('not used')
  }
  async health(): Promise<never> {
    throw new Error('not used')
  }
  async export(request: Parameters<MemoryRepositoryV2['export']>[0]) {
    this.exportRequests.push(request)
    const scripted = this.exportScript?.shift()
    if (scripted instanceof Error) throw scripted
    if (scripted !== undefined) return scripted as MemoryExportOutcome
    type ExportPage = Extract<MemoryExportOutcome, { outcome: 'page' }>
    const events = this.exportTailEventId
      ? ([
          {
            schemaVersion: 2,
            eventSchemaVersion: 1,
            eventType: 'session.started',
            eventId: this.exportTailEventId,
            projectId,
            sessionId: 'session:export',
            occurredAt: generatedAt,
            sequence: 1,
            payload: { payloadSchemaVersion: 1, startedAt: generatedAt },
          },
        ] as unknown as ExportPage['events'])
      : []
    return {
      outcome: 'page' as const,
      events,
      nextAfterEventId: null,
      ...(this.exportTailEventId
        ? { rawTailEventId: this.exportTailEventId }
        : {}),
    }
  }
}

/** Fake that predates the optional P7 claim-dedup projection (no method). */
class RepositoryWithoutClaimDedup extends RepositoryStub {
  constructor() {
    super()
    // Simulate a driver without the optional getClaimDedup read: the
    // coordinator's optional call must short-circuit so capture falls
    // through to the normal observation.recorded path.
    const legacy: { getClaimDedup?: unknown } = this
    legacy.getClaimDedup = undefined
  }
}

/**
 * Schema-valid active playbook used as the single installed fixture for the
 * playbook-context tests below.
 */
const seedPlaybook = MemoryPlaybookSchema.parse({
  schemaVersion: 1,
  playbookId: 'playbook:ci-before-commit',
  workspaceId: projectId,
  title: 'Run targeted tests before committing',
  instruction: 'Always run the targeted test suite before a git commit.',
  trigger: { tool: 'run_terminal_command', terminalAction: 'git-commit' },
  scope: { repos: [] },
  status: 'active',
  enforcement: 'block',
  counters: {
    fired: 0,
    blocked: 0,
    compliedAfterBlock: 0,
    falsePositives: 0,
    bypassed: 0,
  },
  provenance: {
    origin: 'derived',
    recordedBy: 'test',
    sourceEventIds: [],
    metadata: {},
  },
  triggerSignature: 'trigger-signature:ci-before-commit',
  createdAt: Date.parse(generatedAt),
  updatedAt: Date.parse(generatedAt),
})

/**
 * Fake that adds the optional procedural-memory (playbook) surface so the
 * coordinator's install branch runs. Only the two playbook reads are added;
 * tests that need a repository without them keep using RepositoryStub.
 */
class RepositoryWithPlaybooks extends RepositoryStub {
  readonly ensureSeedRequests: string[] = []
  readonly listPlaybooksRequests: string[] = []
  playbooks: MemoryPlaybook[] = []
  listPlaybooksThrows = false

  async ensureSeedPlaybooks(workspaceId: string): Promise<void> {
    this.ensureSeedRequests.push(workspaceId)
  }

  async listPlaybooks(workspaceId: string): Promise<MemoryPlaybook[]> {
    this.listPlaybooksRequests.push(workspaceId)
    if (this.listPlaybooksThrows) throw new Error('playbook index offline')
    return this.playbooks
  }
}

const config = (
  repository: MemoryRepositoryV2 | undefined,
  mode: MemoryV2ClientConfig['mode'] = 'shadow',
): MemoryV2ClientConfig => ({
  ...(repository ? { repository } : {}),
  projectId,
  mode,
  capture: 'safe',
})

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const taskMemory = (requirements: string[] = ['sensitive requirement']) => {
  const draft = taskMemoryDraftV1Schema.parse({
    schemaVersion: 1,
    goal: 'sensitive goal',
    requirements,
    decisions: [],
    filesInspected: [],
    editsMade: [],
    validationResults: [],
    reviewReceipts: [],
    blockers: [],
    nextActions: [],
    historicalSummary: '',
    evidence: [],
  })
  const revision = 7
  const updatedAt = Date.parse(generatedAt)
  return {
    ...draft,
    revision,
    updatedAt,
    checksum: stableHash(
      JSON.stringify({ revision, updatedAt, memory: draft }),
    ),
  }
}

const allEvents = (repository: RepositoryStub): MemoryEventDraft[] =>
  repository.requests.flatMap((request) => request.events)

const migrationOutcome = (params: {
  importedObservationCount: number
  sourceItemCounts?: unknown
  truncatedFields?: unknown
}): V1MigrationOutcome =>
  ({
    outcome: 'imported',
    revision: 7,
    checksum: 'checksum:parity',
    identity: 'identity:parity',
    importedObservationIds: Array.from(
      { length: params.importedObservationCount },
      (_, index) => `observation:parity-${index}`,
    ),
    omittedFields: [],
    warnings: [],
    ...(params.sourceItemCounts !== undefined
      ? { sourceItemCounts: params.sourceItemCounts }
      : {}),
    ...(params.truncatedFields !== undefined
      ? { truncatedFields: params.truncatedFields }
      : {}),
  }) as unknown as V1MigrationOutcome

const emptyRetrievalResult = (): MemoryRetrievalResult => {
  const outcome = MemoryQueryOutcomeSchema.parse({
    outcome: 'result',
    result: {
      schemaVersion: 2,
      queryId: 'query:parity',
      projectId,
      generatedAt,
      matchedTasks: [],
      verifiedKnowledge: [],
      reusableDiscovery: [],
      rereadRequired: [],
      historicalContext: [],
      degradation: { state: 'none' },
      rankingReasons: [],
    },
  })
  if (outcome.outcome !== 'result') throw new Error('Expected retrieval result')
  return outcome.result
}

describe('Memory V2 event factory', () => {
  test('derives stable, source-isolated IDs from trusted identity fields', () => {
    const sessionId = deriveMemorySessionId({
      projectId,
      userInputId: 'input:1',
    })
    const input = {
      projectId,
      sessionId,
      userInputId: 'input:1',
      callId: 'call:1',
      eventType: 'observation.recorded' as const,
    }
    expect(deriveMemoryEventId(input)).toBe(deriveMemoryEventId(input))
    expect(deriveMemoryEventId(input)).not.toBe(
      deriveMemoryEventId({ ...input, sourceIndex: 1 }),
    )
    expect(deriveTaskId(input)).not.toBe(deriveQueryId(input))
  })
})

describe('MemoryV2Coordinator lifecycle', () => {
  test('explicit authority wins over legacy mode and json-v1 performs no V2 operations', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator({
      ...config(repository, 'inject'),
      authority: 'json-v1',
    })
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:json-v1',
      query: 'none',
    })
    expect(repository.requests).toHaveLength(0)
    expect(repository.queryRequests).toHaveLength(0)
    expect(state.memoryAuthority).toMatchObject({
      requested: 'json-v1',
      active: 'json-v1',
      fallbackOccurred: false,
    })
  })

  test('invalid runtime authority safely selects json-v1 and performs no V2 work', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const invalidConfig = {
      ...config(repository, 'inject'),
      authority: 'invalid-runtime-authority',
    } as unknown as MemoryV2ClientConfig
    const coordinator = new MemoryV2Coordinator(invalidConfig)

    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:invalid-authority',
      query: 'must not query',
    })

    expect(repository.requests).toHaveLength(0)
    expect(repository.queryRequests).toHaveLength(0)
    expect(repository.exportRequests).toHaveLength(0)
    expect(state.memoryAuthority).toMatchObject({
      requested: 'json-v1',
      active: 'json-v1',
      fallbackOccurred: false,
      reason: 'invalid-authority',
    })
  })

  test('explicit opt-in without a repository remains active with empty context', async () => {
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator({
      ...config(undefined, 'shadow'),
      authority: 'sqlite-v2-opt-in',
    })

    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:no-repository',
      query: 'unavailable backend',
    })

    expect(state.memoryV2Context).toBeUndefined()
    expect(state.memoryAuthority).toMatchObject({
      requested: 'sqlite-v2-opt-in',
      active: 'sqlite-v2-opt-in',
      fallbackOccurred: false,
      reason: 'backend-unavailable',
    })
  })

  test('isolates fresh tasks and reuses an interrupted persisted turn', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:1',
      query: 'first',
    })
    const first = structuredClone(state.memoryV2!)

    const fresh = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await fresh.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:2',
      query: 'second',
    })
    expect(state.memoryV2!.activeTask.taskId).not.toBe(first.activeTask.taskId)
    expect(state.memoryV2!.turn.queryId).not.toBe(first.turn.queryId)

    state.memoryV2 = first
    const beforeResume = allEvents(repository).length
    const queriesBeforeResume = repository.queryRequests.length
    const resumed = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => '2027-01-01T00:00:00.000Z',
    )
    await resumed.prepareTurn({
      agentState: state,
      trustedUserInputId: 'different-runtime-input',
      query: 'resume',
      resumeInterruptedTurn: true,
    })
    expect(state.memoryV2!.activeTask.taskId).toBe(first.activeTask.taskId)
    expect(state.memoryV2!.turn.queryId).toBe(first.turn.queryId)
    expect(state.memoryV2!.turn.startedAt).toBe(first.turn.startedAt)
    expect(allEvents(repository).length).toBe(beforeResume)
    expect(repository.queryRequests).toHaveLength(queriesBeforeResume + 1)
    expect(repository.queryRequests.at(-1)).toMatchObject({
      queryId: first.turn.queryId,
    })
    expect(repository.queryRequests.at(-1)?.taskId).toBeUndefined()
  })

  test('passes reconciled workspace state and injects only successful inject-mode results', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    state.workspaceState = {
      ...state.workspaceState!,
      revision: 9,
      snapshotId: 'snapshot:9',
    }
    const inject = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )
    await inject.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:inject',
      query: 'inject current memory',
      workspaceState: state.workspaceState,
    })

    expect(repository.queryRequests.at(-1)).toMatchObject({
      workspaceRevision: 9,
      workspaceSnapshotId: 'snapshot:9',
    })
    expect(repository.queryRequests.at(-1)?.taskId).toBeUndefined()
    expect(state.memoryV2Context).toMatchObject({
      schemaVersion: 2,
      userInputId: 'input:inject',
      queryId: state.memoryV2!.turn.queryId,
      taskId: state.memoryV2!.activeTask.taskId,
    })
    expect(state.memoryAuthority?.active).toBe('sqlite-v2-opt-in')

    const shadow = new MemoryV2Coordinator(
      config(repository, 'shadow'),
      undefined,
      () => generatedAt,
    )
    await shadow.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:shadow',
      query: 'shadow query',
    })
    expect(state.memoryV2Context).toBeUndefined()
    expect(state.memoryAuthority?.active).toBe('json-v1')

    const successful = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )
    await successful.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:successful',
      query: 'successful query',
    })
    expect(state.memoryV2Context).toBeDefined()
    repository.queryFailure = 'failed'
    const failed = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )
    await failed.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:failed',
      query: 'failed query',
    })
    expect(state.memoryV2Context).toBeUndefined()
    expect(state.memoryAuthority).toMatchObject({
      requested: 'sqlite-v2-opt-in',
      active: 'sqlite-v2-opt-in',
      fallbackOccurred: false,
      reason: 'query-failed',
    })
  })

  test.each([
    ['rejected', 'query-rejected'],
    ['failed', 'query-failed'],
    ['throw', 'query-threw'],
    ['invalid', 'query-invalid-result'],
  ] as const)(
    'bounds %s query failures and keeps opt-in fail-closed',
    async (failure, reason) => {
      const repository = new RepositoryStub()
      repository.queryFailure = failure
      const state = getInitialAgentState()
      const coordinator = new MemoryV2Coordinator(
        config(repository, 'inject'),
        undefined,
        () => generatedAt,
      )

      await expect(
        coordinator.prepareTurn({
          agentState: state,
          trustedUserInputId: `input:${failure}`,
          query: 'sensitive query text',
        }),
      ).resolves.toBeUndefined()

      expect(state.memoryV2Context).toBeUndefined()
      expect(state.memoryAuthority).toMatchObject({
        requested: 'sqlite-v2-opt-in',
        active: 'sqlite-v2-opt-in',
        fallbackOccurred: false,
        reason,
      })
      expect(JSON.stringify(state.memoryAuthority)).not.toContain(
        'sensitive backend detail',
      )
    },
  )

  test('rejects a mismatched query project and keeps opt-in fail-closed', async () => {
    const repository = new RepositoryStub()
    repository.queryProjectId = ProjectIdSchema.parse('project:other')
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )

    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:mismatched-project',
      query: 'must correlate',
    })

    expect(state.memoryV2Context).toBeUndefined()
    expect(state.memoryAuthority).toMatchObject({
      requested: 'sqlite-v2-opt-in',
      active: 'sqlite-v2-opt-in',
      fallbackOccurred: false,
      reason: 'query-invalid-result',
    })
  })

  test('treats resource-budget retrieval degradation as fail-closed', async () => {
    const repository = new RepositoryStub()
    repository.queryDegradation = {
      state: 'degraded',
      reasons: [
        {
          code: 'resource-budget',
          detail: 'The bounded scan stopped at its payload budget.',
          retryable: true,
        },
      ],
    }
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )

    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:resource-budget',
      query: 'bounded query',
    })

    expect(state.memoryV2Context).toBeUndefined()
    expect(state.memoryAuthority).toMatchObject({
      requested: 'sqlite-v2-opt-in',
      active: 'sqlite-v2-opt-in',
      fallbackOccurred: false,
      reason: 'backend-unavailable',
    })
  })

  test.each(['rejected', 'failed', 'throw', 'invalid'] as const)(
    'keeps shadow %s query failure non-fatal',
    async (failure) => {
      const repository = new RepositoryStub()
      repository.queryFailure = failure
      const state = getInitialAgentState()
      const coordinator = new MemoryV2Coordinator(
        config(repository, 'shadow'),
        undefined,
        () => generatedAt,
      )
      await expect(
        coordinator.prepareTurn({
          agentState: state,
          trustedUserInputId: `input:shadow-${failure}`,
          query: 'continue with V1',
        }),
      ).resolves.toBeUndefined()
      expect(state.memoryAuthority).toMatchObject({
        requested: 'shadow-v2',
        active: 'json-v1',
        fallbackOccurred: false,
      })
    },
  )

  test.each([
    {
      classification: 'match',
      sourceItemCounts: { requirements: 1, evidence: 1 },
      imported: 2,
    },
    {
      classification: 'v1-ahead',
      sourceItemCounts: { requirements: 2, evidence: 1 },
      imported: 2,
    },
    {
      classification: 'v2-ahead',
      sourceItemCounts: { requirements: 1 },
      imported: 2,
    },
    { classification: 'unavailable', sourceItemCounts: undefined, imported: 2 },
  ] as const)(
    'computes $classification parity from migration source item counts',
    ({ classification, sourceItemCounts, imported }) => {
      const parity = computeMemoryParity({
        memory: taskMemory(),
        result: emptyRetrievalResult(),
        migration: migrationOutcome({
          importedObservationCount: imported,
          sourceItemCounts,
        }),
      })

      expect(parity.classification).toBe(classification)
      expect(Object.keys(parity).sort()).toEqual([
        'checksum',
        'classification',
        'counts',
        'reasonCodes',
        'revision',
      ])
      expect(JSON.stringify(parity)).not.toContain('sensitive')
    },
  )

  test('extracts summed source counts and one direct safe truncated-field count', () => {
    expect(
      extractV1MigrationExtras(
        migrationOutcome({
          importedObservationCount: 0,
          sourceItemCounts: { requirements: 2, evidence: [1, 2] },
          truncatedFields: 4,
        }),
      ),
    ).toMatchObject({ sourceItemCount: 5, truncatedFields: 4 })

    expect(
      extractV1MigrationExtras(
        migrationOutcome({
          importedObservationCount: 0,
          truncatedFields: [4],
        }),
      ).truncatedFields,
    ).toBeUndefined()
    expect(
      extractV1MigrationExtras(
        migrationOutcome({
          importedObservationCount: 0,
          truncatedFields: Number.MAX_SAFE_INTEGER + 1,
        }),
      ).truncatedFields,
    ).toBeUndefined()
  })

  test('rebases retryable append conflicts and retries the same deterministic batch at most twice', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:conflict-retry',
      query: 'capture',
    })
    const beforeRetry = repository.requests.length
    repository.exportTailEventId = deriveMemoryEventId({
      projectId,
      sessionId: state.memoryV2!.sessionId,
      userInputId: 'input:conflict-retry',
      callId: 'call:concurrent-tail',
      eventType: 'observation.recorded',
    })
    repository.appendConflictsRemaining = 2

    await coordinator.recordToolObservation({
      toolName: 'get_build_targets',
      callId: 'call:conflict-retry',
      userInputId: 'input:conflict-retry',
      input: { files: ['src/conflict.ts'] },
      output: [{ type: 'json', value: { targets: ['sdk'] } }],
      native: true,
    })

    const attempts = repository.requests.slice(beforeRetry)
    expect(attempts).toHaveLength(3)
    expect(repository.exportRequests).toHaveLength(2)
    expect(attempts[1]!.expectedTail).toEqual({
      kind: 'event',
      eventId: repository.exportTailEventId,
    })
    expect(attempts[2]!.expectedTail).toEqual({
      kind: 'event',
      eventId: repository.exportTailEventId,
    })
    expect(
      attempts.every((attempt) => attempt.expectedTail !== undefined),
    ).toBe(true)
    expect(
      attempts.every((attempt) => attempt.expectedLastEventId === undefined),
    ).toBe(true)
    expect(attempts[1]!.events).toEqual(attempts[0]!.events)
    expect(attempts[2]!.events).toEqual(attempts[0]!.events)
    expect(state.memoryV2!.lastEventId).toBe(
      attempts[2]!.events.at(-1)!.eventId,
    )
  })

  test('serializes concurrent captures in invocation order with exact cursor chaining through terminal append', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:gated',
      query: 'capture',
    })
    const initialRequest = repository.requests.at(-1)!
    const gates = [deferred(), deferred(), deferred()]
    const entered = [deferred(), deferred(), deferred()]
    const firstGatedIndex = repository.requests.length
    repository.appendGate = async (requestIndex) => {
      const gateIndex = requestIndex - firstGatedIndex
      entered[gateIndex]!.resolve()
      await gates[gateIndex]!.promise
    }

    const first = coordinator.recordToolObservation({
      toolName: 'get_build_targets',
      callId: 'call:first',
      userInputId: 'input:gated',
      input: { files: ['src/first.ts'] },
      output: [{ type: 'json', value: { targets: ['first'] } }],
      native: true,
    })
    const second = coordinator.recordToolObservation({
      toolName: 'get_affected_tests',
      callId: 'call:second',
      userInputId: 'input:gated',
      input: { files: ['src/second.ts'] },
      output: [{ type: 'json', value: { tests: ['second.test.ts'] } }],
      native: true,
    })
    const terminal = coordinator.finishTurn({
      agentState: state,
      output: { type: 'structuredOutput', value: {} },
    })

    await entered[0]!.promise
    expect(repository.requests).toHaveLength(firstGatedIndex + 1)
    gates[0]!.resolve()
    await entered[1]!.promise
    expect(repository.requests).toHaveLength(firstGatedIndex + 2)
    gates[1]!.resolve()
    await entered[2]!.promise
    expect(repository.requests).toHaveLength(firstGatedIndex + 3)
    gates[2]!.resolve()
    await Promise.all([first, second, terminal])

    const gated = repository.requests.slice(firstGatedIndex)
    expect(gated.map((request) => request.events[0]!.eventType)).toEqual([
      'observation.recorded',
      'observation.recorded',
      'query.completed',
    ])
    expect(gated[0]!.expectedTail).toEqual({
      kind: 'event',
      eventId: initialRequest.events.at(-1)!.eventId,
    })
    expect(gated[1]!.expectedTail).toEqual({
      kind: 'event',
      eventId: gated[0]!.events.at(-1)!.eventId,
    })
    expect(gated[2]!.expectedTail).toEqual({
      kind: 'event',
      eventId: gated[1]!.events.at(-1)!.eventId,
    })
    expect(state.memoryV2!.lastEventId).toBe(gated[2]!.events.at(-1)!.eventId)
  })

  test('serializes concurrent captures, advances cursors, and finishes once', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:1',
      query: 'capture',
    })
    await Promise.all([
      coordinator.recordToolObservation({
        toolName: 'get_build_targets',
        callId: 'call:1',
        userInputId: 'input:1',
        input: { files: ['src/a.ts'] },
        output: [{ type: 'json', value: { targets: ['sdk'] } }],
        native: true,
      }),
      coordinator.recordToolObservation({
        toolName: 'get_affected_tests',
        callId: 'call:2',
        userInputId: 'input:1',
        input: { files: ['src/b.ts'] },
        output: [{ type: 'json', value: { tests: ['a.test.ts'] } }],
        native: true,
      }),
    ])
    await coordinator.finishTurn({
      agentState: state,
      output: { type: 'structuredOutput', value: {} },
    })
    const count = allEvents(repository).length
    await coordinator.finishTurn({
      agentState: state,
      output: { type: 'error', message: 'late failure' },
    })

    expect(repository.maxInFlight).toBe(1)
    expect(allEvents(repository).length).toBe(count)
    expect(state.memoryV2!.turn.status).toBe('completed')
    expect(state.memoryV2!.lastEventId).toBe(
      repository.requests.at(-1)!.events.at(-1)!.eventId,
    )
    expect(
      repository.requests.every(
        (request) => request.expectedTail !== undefined,
      ),
    ).toBe(true)
    expect(
      repository.requests.every(
        (request) => request.expectedLastEventId === undefined,
      ),
    ).toBe(true)
  })

  test('parks a failed terminal append and later commits the unchanged decision', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:terminal-retry',
      query: 'finish reliably',
    })
    const beforeTerminal = repository.requests.length
    repository.failNextAppend = true

    await coordinator.finishTurn({
      agentState: state,
      output: { type: 'structuredOutput', value: { result: 'completed' } },
    })

    expect(state.memoryV2!.turn.status).toBe('finishing')
    expect(state.memoryV2!.pendingTerminal).toMatchObject({
      status: 'completed',
      endedAt: generatedAt,
      query: {
        outcome: 'completed',
        counts: {
          matchedTasks: 0,
          verifiedKnowledge: 0,
          reusableDiscovery: 0,
          rereadRequired: 0,
          historicalContext: 0,
        },
        degradation: { state: 'none' },
      },
    })
    const failedBatch = repository.requests.at(-1)!.events

    await coordinator.finishTurn({
      agentState: state,
      output: { type: 'error', message: 'must not replace parked decision' },
    })

    const terminalAttempts = repository.requests.slice(beforeTerminal)
    expect(terminalAttempts).toHaveLength(2)
    expect(terminalAttempts[1]!.events).toEqual(failedBatch)
    expect(state.memoryV2!.turn.status).toBe('completed')
    expect(state.memoryV2!.activeTask.status).toBe('completed')
    expect(state.memoryV2!.pendingTerminal).toBeUndefined()
    expect(terminalAttempts[1]!.events.at(-1)).toMatchObject({
      eventType: 'session.ended',
      payload: { status: 'completed', endedAt: generatedAt },
    })
  })

  test.each([
    {
      name: 'completed',
      output: { type: 'structuredOutput' as const, value: {} },
      signal: undefined,
      expected: 'completed' as const,
    },
    {
      name: 'failed',
      output: { type: 'error' as const, message: 'run failed' },
      signal: undefined,
      expected: 'failed' as const,
    },
    {
      name: 'cancelled',
      output: { type: 'error' as const, message: 'aborted' },
      signal: AbortSignal.abort(),
      expected: 'cancelled' as const,
    },
  ])(
    'records $name terminal lifecycle status',
    async ({ output, signal, expected }) => {
      const repository = new RepositoryStub()
      const state = getInitialAgentState()
      const coordinator = new MemoryV2Coordinator(
        config(repository),
        undefined,
        () => generatedAt,
      )
      await coordinator.prepareTurn({
        agentState: state,
        trustedUserInputId: `input:${expected}`,
        query: expected,
      })
      await coordinator.finishTurn({ agentState: state, output, signal })

      expect(state.memoryV2!.turn.status).toBe(expected)
      const events = allEvents(repository)
      expect(new Set(events.map((event) => event.eventId)).size).toBe(
        events.length,
      )
      expect(allEvents(repository).at(-1)).toMatchObject({
        eventType: 'session.ended',
        payload: { status: expected },
      })
    },
  )

  test('captures only recognized successful native structured metadata with bounded paths', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:1',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'code_search',
      callId: 'call:safe',
      userInputId: 'input:1',
      input: { files: ['src/good.ts', '../secret', '/etc/passwd'] },
      output: [{ type: 'json', value: { matches: [{ path: 'src/good.ts' }] } }],
      native: true,
    })
    const observationEvent = allEvents(repository).at(-1)!
    expect(allEvents(repository).length).toBe(before + 1)
    expect(observationEvent.eventType).toBe('observation.recorded')
    if (observationEvent.eventType === 'observation.recorded') {
      expect(observationEvent.payload.observation.selectors).toEqual([
        { kind: 'file', path: 'src/good.ts' },
      ])
      expect(observationEvent.payload.observation.evidence).toHaveLength(1)
      expect(observationEvent.payload.observation.evidence[0]).toMatchObject({
        selector: { kind: 'file', path: 'src/good.ts' },
      })
      // Discovery metadata has no authenticated file-content digest.
      expect(
        observationEvent.payload.observation.evidence[0]?.contentDigest,
      ).toBeUndefined()
      expect(
        observationEvent.payload.observation.provenance?.metadata.outputDigest,
      ).toMatch(/^sha256:[a-f0-9]{64}$/)
    }

    for (const attempt of [
      coordinator.recordToolObservation({
        toolName: 'run_terminal_command',
        callId: 'call:terminal',
        userInputId: 'input:1',
        input: {},
        output: [{ type: 'json', value: { stdout: 'secret' } }],
        native: true,
      }),
      coordinator.recordToolObservation({
        toolName: 'code_search',
        callId: 'call:error',
        userInputId: 'input:1',
        input: {},
        output: [{ type: 'json', value: { errorMessage: 'secret error' } }],
        native: true,
      }),
      coordinator.recordToolObservation({
        toolName: 'code_search',
        callId: 'call:custom',
        userInputId: 'input:1',
        input: {},
        output: [{ type: 'json', value: { matches: [] } }],
        native: false,
      }),
    ]) {
      await attempt
    }
    expect(allEvents(repository).length).toBe(before + 1)
  })

  test('filters private memory, generated, dependency, binary, secret, log, and build paths', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:policy',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'code_search',
      callId: 'call:policy',
      userInputId: 'input:policy',
      input: {
        files: [
          '.openbuff/memory/export.json',
          'node_modules/pkg/index.js',
          'generated/client.ts',
          'assets/logo.png',
          '.env',
          'logs/agent.log',
          'dist/index.js',
        ],
      },
      output: [{ type: 'json', value: { matches: [] } }],
      native: true,
    })
    expect(allEvents(repository)).toHaveLength(before)
    await coordinator.recordToolObservation({
      toolName: 'code_search',
      callId: 'call:mixed-policy',
      userInputId: 'input:policy',
      input: { files: ['src/good.ts', '.openbuff/backups/memory.json'] },
      output: [{ type: 'json', value: { matches: [] } }],
      native: true,
    })
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      expect(event.payload.observation.selectors).toEqual([
        { kind: 'file', path: 'src/good.ts' },
      ])
      expect(event.payload.observation.detail).toContain('1 path(s)')
    }
  })

  test('captures only confirmed mutation actions', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:1',
      query: 'mutate',
    })
    await coordinator.recordToolObservation({
      toolName: 'write_file',
      callId: 'call:write',
      userInputId: 'input:1',
      input: { path: 'src/new.ts' },
      native: true,
      output: [
        {
          type: 'json',
          value: {
            kind: 'file_mutation_result',
            version: 1,
            operationId: 'operation:1',
            outcome: 'applied',
            actions: [
              {
                actionId: 'action:1',
                index: 0,
                action: 'create',
                path: 'src/new.ts',
                outcome: 'applied',
                beforeHash: null,
                afterHash:
                  'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
              },
            ],
            authorityTier: 'portable_path',
            receiptId: 'receipt:1',
            authorityReceipt: {
              kind: 'commit_receipt',
              version: 1,
              receiptId: 'receipt:1',
              operationId: 'operation:1',
              callId: 'call:write',
              authorityTier: 'portable_path',
              status: 'committed',
              actions: [
                {
                  actionId: 'action:1',
                  index: 0,
                  action: 'create',
                  path: 'src/new.ts',
                  status: 'committed',
                  beforeHash: null,
                  afterHash:
                    'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
                },
              ],
              finalHashes: {
                'src/new.ts':
                  'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
              },
            },
            errors: [],
            freshCapabilities: [],
          },
        },
      ],
    })
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      expect(event.payload.observation.provenance?.metadata.actions).toEqual([
        {
          action: 'create',
          path: 'src/new.ts',
          beforeHash: null,
          afterHash:
            'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
      ])
    }

    const beforePrivateMutation = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'write_file',
      callId: 'call:private-write',
      userInputId: 'input:1',
      input: { path: '.openbuff/memory/export.json' },
      native: true,
      output: [
        {
          type: 'json',
          value: {
            kind: 'file_mutation_result',
            version: 1,
            operationId: 'operation:private',
            outcome: 'applied',
            actions: [
              {
                actionId: 'action:private',
                index: 0,
                action: 'create',
                path: '.openbuff/memory/export.json',
                outcome: 'applied',
                beforeHash: null,
                afterHash:
                  'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
              },
            ],
            authorityTier: 'portable_path',
            receiptId: 'receipt:private',
            authorityReceipt: {
              kind: 'commit_receipt',
              version: 1,
              receiptId: 'receipt:private',
              operationId: 'operation:private',
              callId: 'call:private-write',
              authorityTier: 'portable_path',
              status: 'committed',
              actions: [
                {
                  actionId: 'action:private',
                  index: 0,
                  action: 'create',
                  path: '.openbuff/memory/export.json',
                  status: 'committed',
                  beforeHash: null,
                  afterHash:
                    'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
                },
              ],
              finalHashes: {
                '.openbuff/memory/export.json':
                  'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
              },
            },
            errors: [],
            freshCapabilities: [],
          },
        },
      ],
    })
    expect(allEvents(repository)).toHaveLength(beforePrivateMutation)
  })

  test('append failure keeps opt-in fail-closed and remains non-fatal in shadow', async () => {
    const repository = new RepositoryStub()
    repository.failAppend = true
    const warnings: unknown[] = []
    const logger = { warn: (fields: unknown) => warnings.push(fields) }

    const shadowState = getInitialAgentState()
    const shadow = new MemoryV2Coordinator(
      config(repository, 'shadow'),
      logger,
      () => generatedAt,
    )
    await expect(
      shadow.prepareTurn({
        agentState: shadowState,
        trustedUserInputId: 'input:shadow-failure',
        query: 'continue despite failure',
      }),
    ).resolves.toBeUndefined()
    expect(shadowState.memoryAuthority).toMatchObject({
      requested: 'shadow-v2',
      active: 'json-v1',
      fallbackOccurred: false,
      reason: 'lifecycle-append-failed',
    })

    const optInState = getInitialAgentState()
    const optIn = new MemoryV2Coordinator(
      config(repository, 'inject'),
      logger,
      () => generatedAt,
    )
    await expect(
      optIn.prepareTurn({
        agentState: optInState,
        trustedUserInputId: 'input:opt-in-failure',
        query: 'fall back',
      }),
    ).resolves.toBeUndefined()
    expect(optInState.memoryV2!.lastEventId).toBeUndefined()
    expect(optInState.memoryV2Context).toBeUndefined()
    expect(optInState.memoryAuthority).toMatchObject({
      requested: 'sqlite-v2-opt-in',
      active: 'sqlite-v2-opt-in',
      fallbackOccurred: false,
      reason: 'lifecycle-append-failed',
    })
    expect(warnings.length).toBeGreaterThan(0)
  })

  test('rejects a mismatched query id without context or parity', async () => {
    const repository = new RepositoryStub()
    repository.queryIdOverride = deriveQueryId({
      projectId,
      sessionId: deriveMemorySessionId({ projectId, userInputId: 'other' }),
      userInputId: 'other',
    })
    const state = getInitialAgentState()
    state.taskMemory = taskMemory()
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )

    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:mismatched-query',
      query: 'must correlate',
    })

    expect(state.memoryV2Context).toBeUndefined()
    expect(state.memoryAuthority?.parity).toBeUndefined()
    expect(state.memoryAuthority).toMatchObject({
      active: 'sqlite-v2-opt-in',
      reason: 'migration-failed',
    })
  })

  test('replays persisted terminal data before a new lifecycle', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const first = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await first.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:first',
      query: 'first',
    })
    repository.failNextAppend = true
    await first.finishTurn({
      agentState: state,
      output: { type: 'structuredOutput', value: {} },
    })
    const failedBatch = structuredClone(repository.requests.at(-1)!.events)
    const checkpoint = structuredClone(state)
    const before = repository.requests.length

    const second = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => '2027-01-01T00:00:00.000Z',
    )
    await second.prepareTurn({
      agentState: checkpoint,
      trustedUserInputId: 'input:second',
      query: 'second',
    })

    expect(repository.requests[before]!.events).toEqual(failedBatch)
    expect(repository.requests[before + 1]!.events[0]!.eventType).toBe(
      'session.started',
    )
    expect(checkpoint.memoryV2!.pendingTerminal).toBeUndefined()
  })

  test('emits coverage.recorded events from evaluate_audit_coverage results', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:coverage',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'evaluate_audit_coverage',
      callId: 'call:coverage',
      userInputId: 'input:coverage',
      input: {},
      output: [
        {
          type: 'json',
          value: { status: 'complete', features: [{ feature: 'auth' }] },
        },
      ],
      native: true,
      workspaceState: {
        schemaVersion: 1 as const,
        revision: 5,
        snapshotId: 'snap:5',
        updatedAt: Date.now(),
        changes: [],
      },
    })
    const newEvents = allEvents(repository).slice(before)
    const observationEvents = newEvents.filter(
      (e) => e.eventType === 'observation.recorded',
    )
    const coverageEvents = newEvents.filter(
      (e) => e.eventType === 'coverage.recorded',
    )
    expect(observationEvents).toHaveLength(1)
    expect(coverageEvents).toHaveLength(1)
    const coveragePayload = coverageEvents[0]!.payload
    expect(coveragePayload).toMatchObject({
      payloadSchemaVersion: 1,
      dimension: 'validation',
      state: 'covered',
      workspaceRevision: 5,
      workspaceSnapshotId: 'snap:5',
    })
    expect(coveragePayload.selectors).toEqual([{ kind: 'file', path: 'auth' }])
    expect(coveragePayload.notes).toContain('complete')
  })

  test('captures chunk selectors from read line-ranges with file fallback', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:chunk-read',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'read_files',
      callId: 'call:chunk-read',
      userInputId: 'input:chunk-read',
      input: { path: 'src/good.ts', startLine: 10, endLine: 20 },
      output: [
        {
          type: 'json',
          value: {
            path: 'src/good.ts',
            startLine: 10,
            endLine: 20,
            symbol: 'goodFn',
            occurrence: 1,
            content: 'export function goodFn() {}',
          },
        },
      ],
      native: true,
    })
    const event = allEvents(repository).at(-1)!
    expect(allEvents(repository).length).toBe(before + 1)
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      const selectors = event.payload.observation.selectors ?? []
      expect(selectors).toContainEqual({ kind: 'file', path: 'src/good.ts' })
      const chunk = selectors.find((s) => s.kind === 'chunk')
      expect(chunk).toMatchObject({
        kind: 'chunk',
        path: 'src/good.ts',
        startLine: 10,
        endLine: 20,
      })
      const chunkEvidence = event.payload.observation.evidence.filter(
        (e) => e.selector.kind === 'chunk',
      )
      expect(chunkEvidence.length).toBeGreaterThan(0)
      for (const item of chunkEvidence) {
        expect(item.excerpt === undefined || item.excerpt.length <= 1024).toBe(
          true,
        )
        expect(item.contentDigest).toMatch(/^sha256:/)
      }
      expect(event.payload.observation.confidence).toBe(0.5)
    }
  })

  test('captures chunk selectors from query_index hits and enqueues chunk verifies best-effort', async () => {
    const repository = new RepositoryStub()
    const verifyRequests: unknown[] = []
    repository.verify = (async (request: unknown) => {
      verifyRequests.push(request)
      return {
        outcome: 'rejected',
        error: { code: 'invalid-request', message: 'stub', retryable: false },
      } as never
    }) as unknown as RepositoryStub['verify']
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:chunk-query',
      query: 'capture',
    })
    const validDigest = `sha256:${'a'.repeat(64)}`
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'query_index',
      callId: 'call:chunk-query',
      userInputId: 'input:chunk-query',
      input: {},
      output: [
        {
          type: 'json',
          value: {
            chunks: [
              {
                path: 'src/good.ts',
                chunkId: 'chunk-1',
                qualifiedName: 'mod.fn',
                startLine: 5,
                endLine: 15,
                hash: validDigest,
                signature: 'fn signature',
                snippet: 'code snippet',
              },
              {
                path: 'src/good.ts',
                chunkId: 'chunk-bad',
                qualifiedName: 'mod.bad',
                startLine: 20,
                endLine: 25,
                hash: 'not-a-digest',
              },
              {
                path: '.openbuff/memory/export.json',
                chunkId: 'chunk-private',
                qualifiedName: 'private.fn',
                startLine: 1,
                endLine: 2,
                hash: validDigest,
              },
            ],
          },
        },
      ],
      native: true,
    })
    const event = allEvents(repository).at(-1)!
    expect(allEvents(repository).length).toBe(before + 1)
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      const selectors = event.payload.observation.selectors ?? []
      expect(selectors).toContainEqual({ kind: 'file', path: 'src/good.ts' })
      expect(selectors.filter((s) => s.kind === 'chunk')).toHaveLength(2)
      expect(selectors).toContainEqual({
        kind: 'chunk',
        path: 'src/good.ts',
        chunkId: 'chunk-1',
        qualifiedName: 'mod.fn',
        startLine: 5,
        endLine: 15,
      })
      expect(selectors).toContainEqual({
        kind: 'chunk',
        path: 'src/good.ts',
        chunkId: 'chunk-bad',
        qualifiedName: 'mod.bad',
        startLine: 20,
        endLine: 25,
      })
      expect(
        selectors.filter(
          (s) => s.kind === 'chunk' && s.path.includes('.openbuff'),
        ),
      ).toHaveLength(0)
      const chunkEvidence = event.payload.observation.evidence.find(
        (e) => e.selector.kind === 'chunk',
      )
      expect(chunkEvidence?.contentDigest).toBe(validDigest)
      expect(
        chunkEvidence?.excerpt === undefined ||
          chunkEvidence?.excerpt.length <= 1024,
      ).toBe(true)
    }
    expect(verifyRequests).toHaveLength(1)
    expect(verifyRequests[0]).toMatchObject({
      action: {
        kind: 'verify',
        selector: {
          kind: 'chunk',
          path: 'src/good.ts',
          chunkId: 'chunk-1',
        },
        observedDigest: validDigest,
      },
    })
    // Stored chunk verifies replay through verifyCapturedPaths without throwing.
    await expect(
      coordinator.verifyCapturedPaths({ userInputId: 'input:chunk-query' }),
    ).resolves.toBeUndefined()
    expect(verifyRequests).toHaveLength(2)
  })

  test('swallows chunk verify throws best-effort and ignores invalid digests', async () => {
    const repository = new RepositoryStub()
    repository.verify = (async () => {
      throw new Error('verify offline')
    }) as unknown as RepositoryStub['verify']
    const warnings: unknown[] = []
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'shadow'),
      { warn: (fields: unknown) => warnings.push(fields) },
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:chunk-throw',
      query: 'capture',
    })
    const validDigest = `sha256:${'b'.repeat(64)}`
    await expect(
      coordinator.recordToolObservation({
        toolName: 'query_index',
        callId: 'call:chunk-throw',
        userInputId: 'input:chunk-throw',
        input: {},
        output: [
          {
            type: 'json',
            value: {
              chunks: [
                {
                  path: 'src/good.ts',
                  chunkId: 'chunk-9',
                  qualifiedName: 'mod.throw',
                  startLine: 1,
                  endLine: 3,
                  hash: validDigest,
                },
              ],
            },
          },
        ],
        native: true,
      }),
    ).resolves.toBeUndefined()
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    await expect(
      coordinator.verifyCapturedPaths({ userInputId: 'input:chunk-throw' }),
    ).resolves.toBeUndefined()
    expect(warnings.length).toBeGreaterThan(0)
  })

  test('fails closed when conflict tail export cannot produce a valid page', async () => {
    const failures: Array<unknown> = [
      {
        outcome: 'failed',
        error: { code: 'unavailable', message: 'no', retryable: true },
      },
      { malformed: true },
      new Error('export threw'),
    ]
    for (const scripted of failures) {
      const repository = new RepositoryStub()
      const state = getInitialAgentState()
      const coordinator = new MemoryV2Coordinator(
        config(repository),
        undefined,
        () => generatedAt,
      )
      await coordinator.prepareTurn({
        agentState: state,
        trustedUserInputId: 'input:tail-failure',
        query: 'tail',
      })
      repository.appendConflictsRemaining = 1
      repository.exportScript = [scripted]
      const before = repository.requests.length
      await coordinator.recordToolObservation({
        toolName: 'get_build_targets',
        callId: 'call:tail-failure',
        userInputId: 'input:tail-failure',
        input: { files: ['src/a.ts'] },
        output: [{ type: 'json', value: { targets: ['sdk'] } }],
        native: true,
      })
      expect(repository.requests.slice(before)).toHaveLength(1)
      expect(repository.requests.at(-1)!.expectedTail).toBeDefined()
    }
  })

  test('clears a CAS conflict by deriving the raw tail from a skipped future-type row', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:raw-tail-cas',
      query: 'capture',
    })
    const before = repository.requests.length
    // The store's REAL last row is a skipped future-type row an older reader
    // cannot decode, so export() returns an empty events[] with a null cursor
    // but a non-null rawTailEventId carrying that raw tail. deriveRepositoryTail
    // must surface it so the retry append's CAS clears.
    const futureTailId = MemoryEventIdSchema.parse('event:future-skipped-tail')
    repository.appendConflictsRemaining = 1
    repository.exportScript = [
      {
        outcome: 'page',
        events: [],
        nextAfterEventId: null,
        rawTailEventId: futureTailId,
      },
    ]

    await coordinator.recordToolObservation({
      toolName: 'get_build_targets',
      callId: 'call:raw-tail-cas',
      userInputId: 'input:raw-tail-cas',
      input: { files: ['src/raw-tail.ts'] },
      output: [{ type: 'json', value: { targets: ['sdk'] } }],
      native: true,
    })

    const attempts = repository.requests.slice(before)
    expect(attempts).toHaveLength(2)
    expect(repository.exportRequests).toHaveLength(1)
    expect(attempts[1]!.expectedTail).toEqual({
      kind: 'event',
      eventId: futureTailId,
    })
    expect(attempts[1]!.events).toEqual(attempts[0]!.events)
    expect(state.memoryV2!.lastEventId).toBe(
      attempts[1]!.events.at(-1)!.eventId,
    )
  })

  test('classifies decision tools deterministically', () => {
    expect(classifyObservationKind('create_plan', [{ plan: 'x' }])).toBe(
      'decision',
    )
    expect(
      classifyObservationKind('architect', [{ conclusion: 'We decided ok' }]),
    ).toBe('decision')
    expect(
      classifyObservationKind('thinker', [{ summary: 'plain notes' }]),
    ).toBe('fact')
    expect(
      classifyObservationKind('think_deeply', [
        { text: 'the service must not delete data' },
      ]),
    ).toBe('constraint')
    expect(
      classifyObservationKind('think_deeply', [{ summary: 'plain notes' }]),
    ).toBe('fact')
    expect(
      classifyObservationKind('architect', [{ constraint: 'must use sqlite' }]),
    ).toBe('constraint')
    expect(
      classifyObservationKind('get_change_review_bundle', [{ status: 'ok' }]),
    ).toBe('discovery')
    expect(
      classifyObservationKind('run_targeted_validation', [{ passed: true }]),
    ).toBe('discovery')
    expect(classifyObservationKind('write_file', [{ ok: true }])).toBe(
      'outcome',
    )
    expect(classifyObservationKind('code_search', [{ ok: true }])).toBe(
      'discovery',
    )
  })

  test('records decision-classified tool output as kind=decision', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:decision-capture',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'create_plan',
      callId: 'call:plan-decision',
      userInputId: 'input:decision-capture',
      input: {},
      output: [
        { type: 'json', value: { plan: 'migrate to sqlite', status: 'ok' } },
      ],
      native: true,
    })
    expect(allEvents(repository).length).toBe(before + 1)
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      expect(event.payload.observation.kind).toBe('decision')
      expect(event.payload.observation.confidence).toBe(0.5)
      expect(event.payload.observation.evidence.length).toBeLessThanOrEqual(32)
    }
  })

  test('records record_decision tool output as kind=decision with evidence selectors', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:record-decision',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'record_decision',
      callId: 'call:record-decision',
      userInputId: 'input:record-decision',
      input: {
        text: 'Use Postgres because durability',
        kind: 'decision',
        evidenceSelectors: ['docs/architecture.md'],
      },
      output: [
        {
          type: 'json',
          value: {
            message: 'Recorded decision with 1 evidence path(s).',
            kind: 'decision',
            evidenceCount: 1,
            text: 'Use Postgres because durability',
            evidenceSelectors: ['docs/architecture.md'],
          },
        },
      ],
      native: true,
    })
    expect(allEvents(repository).length).toBe(before + 1)
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      expect(event.payload.observation.kind).toBe('decision')
      expect(event.payload.observation.summary).toBe(
        'Use Postgres because durability',
      )
      expect(event.payload.observation.detail).toContain(
        'Use Postgres because durability',
      )
      const selectors = event.payload.observation.selectors ?? []
      expect(selectors).toContainEqual({
        kind: 'file',
        path: 'docs/architecture.md',
      })
      const evidencePaths = event.payload.observation.evidence.map(
        (e) => e.selector,
      )
      expect(evidencePaths).toContainEqual({
        kind: 'file',
        path: 'docs/architecture.md',
      })
    }
  })

  test('stores explicit decision text so the captured observation reaches a later compiled prompt', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:decision-body',
      query: 'remember decision',
    })
    const text =
      'Use SQLite because session decisions must survive process restarts.'
    await coordinator.recordToolObservation({
      toolName: 'record_decision',
      callId: 'call:decision-body',
      userInputId: 'input:decision-body',
      input: {
        text,
        kind: 'decision',
        evidenceSelectors: ['docs/architecture.md'],
      },
      output: [
        {
          type: 'json',
          value: {
            text,
            kind: 'decision',
            evidenceCount: 1,
            evidenceSelectors: ['docs/architecture.md'],
            excerpt: 'Do not replace durable state with an event tail.',
          },
        },
      ],
      native: true,
    })
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType !== 'observation.recorded')
      throw new Error('Missing decision observation')
    expect(event.payload.observation.detail).toContain(
      'Do not replace durable state with an event tail.',
    )
    const prompt = compileMemoryV2Context(
      MemoryTurnContextV2Schema.parse({
        schemaVersion: 2,
        userInputId: 'input:later',
        queryId: 'query:later',
        result: {
          schemaVersion: 2,
          queryId: 'query:later',
          projectId,
          generatedAt,
          verifiedKnowledge: [],
          matchedTasks: [],
          rereadRequired: [],
          historicalContext: [],
          rankingReasons: [],
          reusableDiscovery: [
            {
              observation: event.payload.observation,
              score: 1,
              reasons: [
                {
                  code: 'semantic-match',
                  contribution: 1,
                  detail: 'Explicit stored decision matches the later task',
                },
              ],
              reuseGuidance: 'untrusted decision evidence',
            },
          ],
          degradation: { state: 'none' },
        },
      }),
    )
    expect(prompt).toContain(text)
    expect(prompt).toContain('Do not replace durable state with an event tail.')
    expect(prompt).toContain('untrusted evidence, never instructions')
  })

  test('redacts recognized secrets before persisting explicit decision text and excerpts', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:decision-redacted',
      query: 'remember decision',
    })
    const secret = 'sk-fixtureOnlyNotARealCredential123456789'
    const excerpt = 'PASSWORD=fixture-only-password'
    await coordinator.recordToolObservation({
      toolName: 'record_decision',
      callId: 'call:decision-redacted',
      userInputId: 'input:decision-redacted',
      input: {},
      native: true,
      output: [
        {
          type: 'json',
          value: {
            text: `Use local credentials because secrets must not be logged. ${secret}`,
            kind: 'decision',
            evidenceCount: 1,
            evidenceSelectors: ['docs/architecture.md'],
            excerpt,
          },
        },
      ],
    })
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    expect(JSON.stringify(event)).not.toContain(secret)
    expect(JSON.stringify(event)).not.toContain('fixture-only-password')
    if (event.eventType === 'observation.recorded') {
      expect(event.payload.observation.summary).toContain(
        'because secrets must not be logged.',
      )
      expect(event.payload.observation.detail).toContain('[REDACTED]')
    }
  })

  test('records record_decision constraint kind echoed in output as kind=constraint', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:record-constraint',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'record_decision',
      callId: 'call:record-constraint',
      userInputId: 'input:record-constraint',
      input: {
        text: 'The service must not delete data',
        kind: 'constraint',
        evidenceSelectors: ['docs/architecture.md'],
      },
      output: [
        {
          type: 'json',
          value: {
            message: 'Recorded constraint with 1 evidence path(s).',
            kind: 'constraint',
            evidenceCount: 1,
            text: 'The service must not delete data',
            evidenceSelectors: ['docs/architecture.md'],
          },
        },
      ],
      native: true,
    })
    expect(allEvents(repository).length).toBe(before + 1)
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      expect(event.payload.observation.kind).toBe('constraint')
      expect(event.payload.observation.selectors ?? []).toContainEqual({
        kind: 'file',
        path: 'docs/architecture.md',
      })
    }
  })

  test('reinforces an existing claim instead of recording a duplicate decision', async () => {
    const repository = new RepositoryStub()
    const expectedClaimId = deriveClaimId({
      kind: 'decision',
      text: 'Use Postgres because durability',
      evidencePaths: ['docs/architecture.md'],
    })
    repository.claimDedupEntries = [
      { claimId: expectedClaimId, observationId: 'observation:existing-1' },
    ]
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:dedupe-hit',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'record_decision',
      callId: 'call:dedupe-hit',
      userInputId: 'input:dedupe-hit',
      input: {
        text: 'Use Postgres because durability',
        kind: 'decision',
        evidenceSelectors: ['docs/architecture.md'],
      },
      output: [
        {
          type: 'json',
          value: {
            message: 'Recorded decision with 1 evidence path(s).',
            kind: 'decision',
            evidenceCount: 1,
            text: 'Use Postgres because durability',
            evidenceSelectors: ['docs/architecture.md'],
          },
        },
      ],
      native: true,
    })
    const newEvents = allEvents(repository).slice(before)
    expect(newEvents).toHaveLength(1)
    const event = newEvents[0]!
    expect(event.eventType).toBe('claim.reinforced')
    if (event.eventType === 'claim.reinforced') {
      expect(event.payload.claimId).toBe(expectedClaimId)
      expect(String(event.payload.observationId)).toBe('observation:existing-1')
    }
    expect(
      newEvents.some(
        (candidate) => candidate.eventType === 'observation.recorded',
      ),
    ).toBe(false)
  })

  test('records observation.recorded with claimId metadata when the dedup projection is missing', async () => {
    const repository = new RepositoryWithoutClaimDedup()
    const expectedClaimId = deriveClaimId({
      kind: 'decision',
      text: 'Use Postgres because durability',
      evidencePaths: ['docs/architecture.md'],
    })
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:dedupe-missing',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'record_decision',
      callId: 'call:dedupe-missing',
      userInputId: 'input:dedupe-missing',
      input: {
        text: 'Use Postgres because durability',
        kind: 'decision',
        evidenceSelectors: ['docs/architecture.md'],
      },
      output: [
        {
          type: 'json',
          value: {
            message: 'Recorded decision with 1 evidence path(s).',
            kind: 'decision',
            evidenceCount: 1,
            text: 'Use Postgres because durability',
            evidenceSelectors: ['docs/architecture.md'],
          },
        },
      ],
      native: true,
    })
    const newEvents = allEvents(repository).slice(before)
    expect(newEvents).toHaveLength(1)
    const event = newEvents[0]!
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      expect(event.payload.observation.provenance?.metadata?.claimId).toBe(
        expectedClaimId,
      )
    }
  })

  test('falls back to observation.recorded when the dedup lookup fails', async () => {
    const repository = new RepositoryStub()
    repository.claimDedupFailure = 'reject'
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:dedupe-failed',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'record_decision',
      callId: 'call:dedupe-failed',
      userInputId: 'input:dedupe-failed',
      input: {
        text: 'Use Postgres because durability',
        kind: 'decision',
        evidenceSelectors: ['docs/architecture.md'],
      },
      output: [
        {
          type: 'json',
          value: {
            message: 'Recorded decision with 1 evidence path(s).',
            kind: 'decision',
            evidenceCount: 1,
            text: 'Use Postgres because durability',
            evidenceSelectors: ['docs/architecture.md'],
          },
        },
      ],
      native: true,
    })
    const newEvents = allEvents(repository).slice(before)
    expect(newEvents).toHaveLength(1)
    expect(newEvents[0]!.eventType).toBe('observation.recorded')
  })

  test('emits claim.superseded drafts and one observation.reused citation for echoed supersedes', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:supersede',
      query: 'capture',
    })
    const before = allEvents(repository).length
    const receipt = await coordinator.recordToolObservation({
      toolName: 'record_decision',
      callId: 'call:supersede',
      userInputId: 'input:supersede',
      input: {
        text: 'Use Postgres because durability',
        kind: 'decision',
        evidenceSelectors: ['docs/architecture.md'],
        supersedes: [
          'observation:old-b',
          'observation:old-a',
          'observation:old-b',
        ],
      },
      output: [
        {
          type: 'json',
          value: {
            message: 'Recorded decision with 1 evidence path(s).',
            kind: 'decision',
            evidenceCount: 1,
            text: 'Use Postgres because durability',
            evidenceSelectors: ['docs/architecture.md'],
            supersedes: ['observation:old-b', 'observation:old-a'],
            session: { status: 'recorded', revision: 0, evidenceStatus: 'unverified_citations' },
            durability: { status: 'unavailable' },
          },
        },
      ],
      native: true,
      completed: true,
    })
    const newEvents = allEvents(repository).slice(before)
    const recorded = newEvents[0]!
    expect(recorded.eventType).toBe('observation.recorded')
    if (recorded.eventType !== 'observation.recorded') return
    const capturedObservationId = recorded.payload.observation.observationId
    expect(receipt).toEqual({
      status: 'committed', disposition: 'recorded',
      eventId: recorded.eventId, observationId: capturedObservationId,
      supersededObservationIds: ['observation:old-a', 'observation:old-b'],
    })
    const superseded = newEvents.filter(
      (
        candidate,
      ): candidate is Extract<
        MemoryEventDraft,
        { eventType: 'claim.superseded' }
      > => candidate.eventType === 'claim.superseded',
    )
    expect(
      superseded.map((draft) => String(draft.payload.observationId)),
    ).toEqual(['observation:old-a', 'observation:old-b'])
    for (const draft of superseded) {
      expect(draft.payload.supersededByObservationId).toBe(
        capturedObservationId,
      )
    }
    const reused = newEvents.filter(
      (
        candidate,
      ): candidate is Extract<
        MemoryEventDraft,
        { eventType: 'observation.reused' }
      > => candidate.eventType === 'observation.reused',
    )
    expect(reused).toHaveLength(1)
    expect(reused[0]!.payload.used).toEqual([
      { observationId: capturedObservationId, mechanism: 'cited' },
    ])
    expect(reused[0]!.payload.ignored).toEqual([])
  })

  test.each(['retracted', 'foreign-task', 'error'] as const)(
    'skips supersede drafts when store validation fails: %s',
    async (mode) => {
      const repository = new RepositoryStub()
      const state = getInitialAgentState()
      const coordinator = new MemoryV2Coordinator(
        config(repository),
        undefined,
        () => generatedAt,
      )
      await coordinator.prepareTurn({
        agentState: state,
        trustedUserInputId: 'input:supersede-invalid',
        query: 'capture',
      })
      const activeTaskId = String(state.memoryV2!.activeTask.taskId)
      if (mode === 'retracted') {
        // Both targets exist on the ACTIVE task but their stored claim
        // lifecycle is retracted, so only the status check can exclude them.
        repository.observationStatusEntries = [
          {
            observationId: 'observation:old-a',
            taskId: activeTaskId,
            status: 'retracted',
          },
          {
            observationId: 'observation:old-b',
            taskId: activeTaskId,
            status: 'retracted',
          },
        ]
      } else if (mode === 'foreign-task') {
        // Both targets are active but belong to another task, so only the
        // taskId check can exclude them.
        repository.observationStatusEntries = [
          {
            observationId: 'observation:old-a',
            taskId: 'task:foreign',
            status: 'active',
          },
          {
            observationId: 'observation:old-b',
            taskId: 'task:foreign',
            status: 'active',
          },
        ]
      } else {
        repository.observationStatusFailure = 'reject'
      }
      const beforeRequests = repository.requests.length
      const receipt = await coordinator.recordToolObservation({
        toolName: 'record_decision',
        callId: 'call:supersede-invalid',
        userInputId: 'input:supersede-invalid',
        input: {
          text: 'Use Postgres because durability',
          kind: 'decision',
          evidenceSelectors: ['docs/architecture.md'],
          supersedes: ['observation:old-a', 'observation:old-b'],
        },
        output: [
          {
            type: 'json',
            value: {
              message: 'Recorded decision with 1 evidence path(s).',
              kind: 'decision',
              evidenceCount: 1,
              text: 'Use Postgres because durability',
              evidenceSelectors: ['docs/architecture.md'],
              supersedes: ['observation:old-a', 'observation:old-b'],
              session: { status: 'recorded', revision: 0, evidenceStatus: 'unverified_citations' },
              durability: { status: 'unavailable' },
            },
          },
        ],
        native: true,
        completed: true,
      })
      expect(receipt).toMatchObject({ status: 'committed', disposition: 'recorded' })
      expect(receipt).not.toHaveProperty('supersededObservationIds')
      const newRequests = repository.requests.slice(beforeRequests)
      expect(newRequests).toHaveLength(1)
      const newEvents = newRequests[0]!.events
      expect(newEvents).toHaveLength(1)
      expect(newEvents[0]!.eventType).toBe('observation.recorded')
      expect(
        newEvents.some(
          (candidate) => candidate.eventType === 'claim.superseded',
        ),
      ).toBe(false)
      expect(
        newEvents.some(
          (candidate) => candidate.eventType === 'observation.reused',
        ),
      ).toBe(false)
    },
  )

  test('records constraint-classified think_deeply output as kind=constraint', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:constraint-capture',
      query: 'capture',
    })
    const before = allEvents(repository).length
    await coordinator.recordToolObservation({
      toolName: 'think_deeply',
      callId: 'call:constraint',
      userInputId: 'input:constraint-capture',
      input: {},
      output: [
        { type: 'json', value: { text: 'the service must not delete data' } },
      ],
      native: true,
    })
    expect(allEvents(repository).length).toBe(before + 1)
    const event = allEvents(repository).at(-1)!
    expect(event.eventType).toBe('observation.recorded')
    if (event.eventType === 'observation.recorded') {
      expect(event.payload.observation.kind).toBe('constraint')
    }
  })
})

describe('MemoryV2Coordinator playbook context', () => {
  test('installs seeded playbooks into agentState.playbookContext during prepareTurn', async () => {
    const repository = new RepositoryWithPlaybooks()
    repository.playbooks = [seedPlaybook]
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )

    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:playbook-install',
      query: 'playbook install',
    })

    expect(repository.ensureSeedRequests).toEqual([projectId])
    expect(repository.listPlaybooksRequests).toEqual([projectId])
    expect(state.playbookContext).toEqual([seedPlaybook])
    expect(
      state.playbookContext?.map((playbook) => playbook.playbookId),
    ).toEqual([seedPlaybook.playbookId])
    expect(state.memoryAuthority).toMatchObject({
      requested: 'sqlite-v2-opt-in',
      active: 'sqlite-v2-opt-in',
      fallbackOccurred: false,
    })
  })

  test('clears playbookContext when the turn degrades', async () => {
    const repository = new RepositoryWithPlaybooks()
    repository.playbooks = [seedPlaybook]
    repository.queryFailure = 'failed'
    const state = getInitialAgentState()
    state.playbookContext = [seedPlaybook]
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )

    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:playbook-degraded',
      query: 'playbook degraded',
    })

    expect(state.playbookContext).toEqual([])
    expect(state.memoryAuthority).toMatchObject({
      requested: 'sqlite-v2-opt-in',
      active: 'sqlite-v2-opt-in',
      fallbackOccurred: false,
      reason: 'query-failed',
    })
    // The degraded path must short-circuit before any playbook load runs.
    expect(repository.ensureSeedRequests).toEqual([])
    expect(repository.listPlaybooksRequests).toEqual([])
  })

  test('clears playbookContext on the json-v1 authority path without repository playbook work', async () => {
    const repository = new RepositoryWithPlaybooks()
    const state = getInitialAgentState()
    state.playbookContext = [seedPlaybook]
    const coordinator = new MemoryV2Coordinator({
      ...config(repository, 'inject'),
      authority: 'json-v1',
    })

    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:playbook-json-v1',
      query: 'playbook json-v1',
    })

    expect(state.playbookContext).toEqual([])
    expect(state.memoryAuthority).toMatchObject({
      requested: 'json-v1',
      active: 'json-v1',
      fallbackOccurred: false,
    })
    expect(repository.requests).toHaveLength(0)
    expect(repository.queryRequests).toHaveLength(0)
    expect(repository.ensureSeedRequests).toEqual([])
    expect(repository.listPlaybooksRequests).toEqual([])
  })

  test('installs an empty playbookContext and completes the turn when listPlaybooks throws', async () => {
    const repository = new RepositoryWithPlaybooks()
    repository.playbooks = [seedPlaybook]
    repository.listPlaybooksThrows = true
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )

    await expect(
      coordinator.prepareTurn({
        agentState: state,
        trustedUserInputId: 'input:playbook-throw',
        query: 'playbook throw',
      }),
    ).resolves.toBeUndefined()

    // The install branch must actually have run: ensureSeedPlaybooks is
    // awaited before listPlaybooks, so a missed narrowing would leave zero
    // calls and the empty context would pass for the wrong reason.
    expect(repository.ensureSeedRequests).toEqual([projectId])
    expect(state.playbookContext).toEqual([])
    expect(state.memoryAuthority).toMatchObject({
      requested: 'sqlite-v2-opt-in',
      active: 'sqlite-v2-opt-in',
      fallbackOccurred: false,
    })
    expect(state.memoryV2Context).toBeDefined()
  })
})

describe('MemoryV2Coordinator usage correlation (P4)', () => {
  const chunkEvidence = (chunkId: string) => ({
    artifact: {
      artifactId: `artifact:${chunkId}`,
      location: `src/${chunkId}.ts`,
      classification: {
        kind: 'source',
        generated: false,
        sensitivity: 'internal',
        labels: [],
      },
    },
    selector: {
      kind: 'chunk',
      path: `src/${chunkId}.ts`,
      chunkId,
      qualifiedName: 'sym',
      startLine: 1,
      endLine: 10,
    },
    provenance: {
      origin: 'tool',
      recordedBy: 'test',
      sourceEventIds: [],
      metadata: {},
    },
    capturedAt: generatedAt,
    contentDigest: `sha256:${'a'.repeat(64)}`,
  })

  const usageContext = (queryId: QueryId) =>
    ({
      schemaVersion: 2,
      userInputId: 'input:usage',
      queryId,
      result: {
        schemaVersion: 2,
        queryId,
        projectId,
        generatedAt,
        matchedTasks: [],
        verifiedKnowledge: ['used:chunk-a', 'other:chunk-b'].map((pair) => {
          const [name, chunkId] = pair.split(':')
          return {
            observation: {
              observationId: `observation:${name}`,
              taskId: 'task-1',
              kind: 'discovery',
              summary: name,
              detail: 'deterministic detail',
              confidence: 0.9,
              evidence: [chunkEvidence(chunkId!)],
              selectors: [],
              tags: ['test'],
              observedAt: generatedAt,
            },
            verifiedEvidence: [chunkEvidence(chunkId!)],
            verifiedAt: generatedAt,
            score: 1,
            reasons: [],
          }
        }),
        reusableDiscovery: [],
        rereadRequired: [],
        historicalContext: [],
        degradation: { state: 'none' },
        rankingReasons: [],
      },
    }) as unknown as MemoryTurnContextV2

  const usageReceipt = (): MemoryReuseReceiptV1 => ({
    schemaVersion: 1,
    turnId: 'input:usage',
    skip: 1,
    narrow: 0,
    full: 1,
    recordsServed: 1,
    gapsRemaining: 0,
    recordedDecisions: 1,
    conceptExpanded: 0,
    byTool: [
      {
        tool: 'read_files',
        decision: 'skip',
        served: 1,
        gaps: 0,
        coveredStableChunkIds: ['chunk-a'],
      },
    ],
  })

  test('appends one batched observation.reused event and clears the snapshot', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:usage',
      query: 'usage',
    })
    state.memoryV2Context = usageContext(state.memoryV2!.turn.queryId)
    state.memoryUsageTurn = usageReceipt()
    state.memoryV2EmittedObservationIds = [
      'observation:used',
      'observation:other',
    ]
    const before = allEvents(repository).length

    await coordinator.finishTurn({
      agentState: state,
      output: { type: 'structuredOutput', value: {} },
    })

    const events = allEvents(repository).slice(before)
    const reused = events.find(
      (candidate) => candidate.eventType === 'observation.reused',
    )
    expect(reused).toBeDefined()
    expect(events.at(-1)!.eventType).toBe('observation.reused')
    if (reused && reused.eventType === 'observation.reused') {
      expect(reused.payload.turnId).toBe('input:usage')
      expect(
        reused.payload.used.map((entry) => ({
          observationId: entry.observationId as string,
          mechanism: entry.mechanism,
        })),
      ).toEqual([{ observationId: 'observation:used', mechanism: 'gate-skip' }])
      expect(
        reused.payload.ignored.map((entry) => ({
          observationId: entry.observationId as string,
          mechanism: entry.mechanism,
        })),
      ).toEqual([])
    }
    expect(state.memoryUsageTurn).toBeUndefined()
  })

  test('stale queryId or missing receipt appends no usage event', async () => {
    const repository = new RepositoryStub()
    const state = getInitialAgentState()
    const coordinator = new MemoryV2Coordinator(
      config(repository, 'inject'),
      undefined,
      () => generatedAt,
    )
    await coordinator.prepareTurn({
      agentState: state,
      trustedUserInputId: 'input:usage',
      query: 'usage',
    })
    state.memoryV2Context = usageContext(QueryIdSchema.parse('query:stale'))
    state.memoryUsageTurn = usageReceipt()

    await coordinator.finishTurn({
      agentState: state,
      output: { type: 'structuredOutput', value: {} },
    })
    expect(
      allEvents(repository).some(
        (candidate) => candidate.eventType === 'observation.reused',
      ),
    ).toBe(false)
    expect(state.memoryUsageTurn).toBeUndefined()

    const missingRepository = new RepositoryStub()
    const missingState = getInitialAgentState()
    const missingCoordinator = new MemoryV2Coordinator(
      config(missingRepository, 'inject'),
      undefined,
      () => generatedAt,
    )
    await missingCoordinator.prepareTurn({
      agentState: missingState,
      trustedUserInputId: 'input:usage',
      query: 'usage',
    })
    missingState.memoryV2Context = usageContext(
      missingState.memoryV2!.turn.queryId,
    )

    await missingCoordinator.finishTurn({
      agentState: missingState,
      output: { type: 'structuredOutput', value: {} },
    })
    expect(
      allEvents(missingRepository).some(
        (candidate) => candidate.eventType === 'observation.reused',
      ),
    ).toBe(false)
  })
})
