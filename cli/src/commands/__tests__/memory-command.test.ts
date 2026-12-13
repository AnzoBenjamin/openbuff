import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildMemoryContentBlock,
  formatAge,
  GOAL_PREVIEW_CHARS,
  handleMemoryCommand,
  handleMemoryCommandBlocks,
  PRUNE_FAILURE_CAUSES,
  STALE_PATHS_SHOWN,
} from '../memory-command'

import type { MemoryCommandDeps } from '../memory-command'
import {
  MemoryEventEnvelopeSchema,
  MemoryV2OperatorService,
  ProjectIdSchema,
} from '@openbuff/sdk'
import { BunSQLiteMemoryRepository } from '../../services/memory-v2/bun-sqlite-memory-repository'
import type { TaskMemoryPruneOutcome, WorkspaceMoveRecord } from '@openbuff/sdk'
import type {
  TaskMemoryEvidenceV1,
  TaskMemoryV1,
} from '@codebuff/common/types/task-memory'
import {
  computeTriggerSignature,
  MemoryPlaybookSchema,
  type MemoryPlaybook,
  type PlaybookCounters,
  type PlaybookTrigger,
} from '@codebuff/common/types/memory-playbook'

function makeEvidence(
  overrides: Partial<TaskMemoryEvidenceV1> = {},
): TaskMemoryEvidenceV1 {
  return {
    id: 'ev-1',
    kind: 'read',
    summary: 'Read a file',
    ...overrides,
  } as TaskMemoryEvidenceV1
}

function makeMemory(overrides: Partial<TaskMemoryV1> = {}): TaskMemoryV1 {
  return {
    schemaVersion: 1,
    goal: 'Ship cross-session memory',
    requirements: ['req-1'],
    decisions: ['decision-1', 'decision-2'],
    filesInspected: ['a.ts'],
    editsMade: ['b.ts'],
    validationResults: ['typecheck ok'],
    reviewReceipts: [],
    blockers: [],
    nextActions: ['next-1'],
    historicalSummary: '',
    evidence: [],
    revision: 3,
    updatedAt: Date.now(),
    checksum: 'deadbeef',
    ...overrides,
  } as TaskMemoryV1
}

/**
 * Build injected deps. `memory` is what load returns (undefined = no record);
 * `reconciled` is what reconciliation reports back (defaults to `memory`);
 * `pruneOutcome` is the store's prune verdict (defaults to `no-record`).
 * `workspaceMoves` is what the journal reports; both subcommands must forward
 * it so moved-file evidence rebinds instead of reconciling stale.
 */
function createDeps(options: {
  memory?: TaskMemoryV1
  reconciled?: TaskMemoryV1
  pruneOutcome?: TaskMemoryPruneOutcome
  workspaceMoves?: WorkspaceMoveRecord[]
  loadThrows?: boolean
  pruneThrows?: boolean
  movesThrow?: boolean
}): {
  deps: MemoryCommandDeps
  calls: {
    prune: number
    moves: number
    reconcileMoves: (WorkspaceMoveRecord[] | undefined)[]
    pruneMoves: (WorkspaceMoveRecord[] | undefined)[]
  }
} {
  const calls = {
    prune: 0,
    moves: 0,
    reconcileMoves: [] as (WorkspaceMoveRecord[] | undefined)[],
    pruneMoves: [] as (WorkspaceMoveRecord[] | undefined)[],
  }
  const deps = {
    getRootDir: () => '/fake/project',
    loadPersistedTaskMemory: async () => {
      if (options.loadThrows) throw new Error('load exploded')
      return options.memory
    },
    inspectPersistedTaskMemoryV1: async () =>
      options.memory
        ? { status: 'valid' as const, memory: options.memory }
        : { status: 'absent' as const },
    reconcileTaskMemoryEvidence: async (params: {
      workspaceMoves?: WorkspaceMoveRecord[]
    }) => {
      calls.reconcileMoves.push(params.workspaceMoves)
      return options.reconciled ?? options.memory!
    },
    pruneStaleTaskMemoryEvidence: async (params: {
      workspaceMoves?: WorkspaceMoveRecord[]
    }) => {
      calls.prune += 1
      calls.pruneMoves.push(params.workspaceMoves)
      if (options.pruneThrows) throw new Error('prune exploded')
      return options.pruneOutcome ?? { status: 'no-record' as const }
    },
    getWorkspaceMoves: async () => {
      calls.moves += 1
      if (options.movesThrow) throw new Error('journal exploded')
      return options.workspaceMoves ?? []
    },
  } as unknown as MemoryCommandDeps
  return { deps, calls }
}

describe('/memory command', () => {
  test('status reports absence when no record has been persisted yet', async () => {
    const { deps } = createDeps({ memory: undefined })

    const result = await handleMemoryCommand('', deps)

    expect(result).toContain('No persisted task memory')
    expect(result).toContain('first successful run')
  })

  test('legacy typed dependency injectors may omit the V1 inspector', async () => {
    const { deps } = createDeps({ memory: undefined })
    const {
      inspectPersistedTaskMemoryV1: _newInspector,
      ...legacyDependencies
    } = deps
    const compatibleDependencies: MemoryCommandDeps = legacyDependencies

    const result = await handleMemoryCommand(
      'audit-migration',
      compatibleDependencies,
    )

    expect(result).toContain('Outcome: absent')
  })

  test('status summarizes counts and lists stale evidence paths', async () => {
    const memory = makeMemory({
      updatedAt: Date.now() - 2 * 60 * 60 * 1_000,
      evidence: [
        makeEvidence({ id: 'ev-fresh', path: 'fresh.ts', stale: false }),
        makeEvidence({ id: 'ev-stale-1', path: 'gone-1.ts', stale: true }),
        makeEvidence({ id: 'ev-stale-2', path: 'gone-2.ts', stale: true }),
      ],
    })
    const { deps } = createDeps({ memory, reconciled: memory })

    const result = await handleMemoryCommand('status', deps)

    expect(result).toContain('revision 3')
    expect(result).toContain('2h 0m ago')
    expect(result).toContain('Ship cross-session memory')
    expect(result).toContain('Decisions: 2')
    expect(result).toContain('Requirements: 1')
    expect(result).toContain('Evidence: 1 fresh, 2 stale (of 3).')
    expect(result).toContain('- gone-1.ts')
    expect(result).toContain('- gone-2.ts')
    expect(result).toContain('/memory prune')
  })

  test('status omits the prune hint when every entry is fresh', async () => {
    const memory = makeMemory({
      goal: '',
      updatedAt: Date.now(),
      evidence: [makeEvidence({ id: 'ev-ok', path: 'ok.ts', stale: false })],
    })
    const { deps } = createDeps({ memory, reconciled: memory })

    const result = await handleMemoryCommand('status', deps)

    expect(result).toContain('Evidence: 1 fresh, 0 stale (of 1).')
    expect(result).toContain('Goal: (none recorded)')
    expect(result).not.toContain('/memory prune')
    expect(result).not.toContain('Stale evidence paths:')
  })

  test('status caps the stale path list at five entries', async () => {
    const memory = makeMemory({
      evidence: Array.from({ length: 8 }, (_, index) =>
        makeEvidence({
          id: `ev-${index}`,
          path: `stale-${index}.ts`,
          stale: true,
        }),
      ),
    })
    const { deps } = createDeps({ memory, reconciled: memory })

    const result = await handleMemoryCommand('status', deps)

    expect(result).toContain('- stale-4.ts')
    expect(result).not.toContain('- stale-5.ts')
  })

  test('status degrades to a message instead of throwing', async () => {
    const { deps } = createDeps({ loadThrows: true })

    const result = await handleMemoryCommand('status', deps)

    expect(result).toContain('Memory status failed')
    expect(result).not.toContain('load exploded')
  })

  test('status forwards journal moves so moved-file evidence rebinds', async () => {
    const memory = makeMemory({
      evidence: [makeEvidence({ id: 'ev-moved', path: 'old.ts' })],
    })
    const moves: WorkspaceMoveRecord[] = [
      { from: 'old.ts', to: 'nested/new.ts' },
    ]
    const { deps, calls } = createDeps({
      memory,
      reconciled: memory,
      workspaceMoves: moves,
    })

    await handleMemoryCommand('status', deps)

    expect(calls.moves).toBe(1)
    expect(calls.reconcileMoves).toEqual([moves])
  })

  test('prune forwards journal moves so a rename does not delete valid evidence', async () => {
    const moves: WorkspaceMoveRecord[] = [
      { from: 'old.ts', to: 'nested/new.ts' },
    ]
    const { deps, calls } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 0, remaining: 1 },
      workspaceMoves: moves,
    })

    const result = await handleMemoryCommand('prune', deps)

    expect(calls.pruneMoves).toEqual([moves])
    expect(result).toContain('Nothing to prune')
  })

  test('an unreadable move journal fails the command instead of pruning blind', async () => {
    // Pruning with an unknown move set would delete evidence that hydration
    // would have rebound, so the failure must surface rather than proceed.
    const { deps, calls } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 3, remaining: 0 },
      movesThrow: true,
    })

    const result = await handleMemoryCommand('prune', deps)

    expect(result).toContain('Memory prune failed')
    expect(result).not.toContain('journal exploded')
    expect(calls.prune).toBe(0)
  })

  test('prune reports removal and remaining counts', async () => {
    const { deps, calls } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 2, remaining: 5 },
    })

    const result = await handleMemoryCommand('prune', deps)

    expect(calls.prune).toBe(1)
    expect(result).toBe('Pruned 2 stale evidence entries; 5 remain.')
  })

  test('prune singularizes a single removal', async () => {
    const { deps } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 1, remaining: 0 },
    })

    expect(await handleMemoryCommand('prune', deps)).toBe(
      'Pruned 1 stale evidence entry; 0 remain.',
    )
  })

  test('prune reports nothing to do for a fully fresh record', async () => {
    const { deps } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 0, remaining: 4 },
    })

    const result = await handleMemoryCommand('prune', deps)

    expect(result).toContain('Nothing to prune')
    expect(result).toContain('all 4 evidence entries are fresh')
  })

  test('prune reports a missing record', async () => {
    const { deps } = createDeps({ pruneOutcome: { status: 'no-record' } })

    expect(await handleMemoryCommand('prune', deps)).toBe(
      'No persisted task memory to prune for this project.',
    )
  })

  test('a failed prune is reported as a failure, never as a missing record', async () => {
    // Each failure reason must name its own cause, must NOT claim there is
    // nothing to prune, and must say the stale entries are still present.
    const cases: Array<
      [Extract<TaskMemoryPruneOutcome, { status: 'failed' }>['reason'], string]
    > = [
      ['write-failed', 'atomic renames'],
      ['concurrent-write', 'changed while pruning'],
      ['invalid-record', 'schema validation'],
    ]
    for (const [reason, expectedCause] of cases) {
      const { deps } = createDeps({
        pruneOutcome: { status: 'failed', reason, removed: 3, remaining: 2 },
      })

      const result = await handleMemoryCommand('prune', deps)

      expect(result).toContain('Memory prune failed')
      expect(result).toContain(expectedCause)
      expect(result).toContain('The record is unchanged')
      expect(result).toContain('3 stale evidence entries still present')
      expect(result).toContain('(2 fresh)')
      expect(result).not.toContain('No persisted task memory')
      expect(result).not.toContain('Nothing to prune')
    }
  })

  test('a failed prune singularizes a single remaining stale entry', async () => {
    const { deps } = createDeps({
      pruneOutcome: {
        status: 'failed',
        reason: 'write-failed',
        removed: 1,
        remaining: 0,
      },
    })

    expect(await handleMemoryCommand('prune', deps)).toContain(
      '1 stale evidence entry still present',
    )
  })

  test('prune degrades to a message instead of throwing', async () => {
    const { deps } = createDeps({ pruneThrows: true })

    const result = await handleMemoryCommand('prune', deps)

    expect(result).toContain('Memory prune failed')
    expect(result).not.toContain('prune exploded')
  })

  test('reviewed operator accepts only exact local commands and reports an absent or legacy surface', async () => {
    const { deps } = createDeps({})
    const id = `memory-proposal:${'a'.repeat(64)}`
    expect(await handleMemoryCommand('operator', deps)).toContain(
      '/memory operator select',
    )
    expect(await handleMemoryCommand(`operator verify ${id}`, deps)).toContain(
      'Reviewed memory operator unavailable',
    )

    let opened = 0
    let dispatched = 0
    let released = 0
    const legacy = () => ({
      apply: async () => {
        dispatched++
      },
    })
    deps.getMemoryV2 = async () => {
      opened++
      return {
        status: 'available',
        effectiveAuthority: 'sqlite-v2-opt-in',
        projectId: 'project:own',
        release: async () => {
          released++
        },
        operator: { reviewedProposals: legacy },
      } as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    }
    const selection = `selection:${'c'.repeat(48)}`
    for (const args of [
      `operator apply ${id} --apply`,
      `operator stage {"action":"retire","target":"find a decision"}`,
      `operator stage ${selection} revise "new words" --apply`,
      `operator stage ${selection} rebuild-derived {"replacement":"untrusted graph text"}`,
      `operator select project:own knowledge.md`,
      `operator select {"kind":"repository-file","path":"knowledge.md"}`,
      `operator select {"kind":"derived-map","path":"map.json"}`,
    ]) {
      const refusal = await handleMemoryCommandBlocks(args, deps)
      expect(refusal).toMatchObject({ state: 'report', tone: 'warning' })
      expect(refusal).not.toHaveProperty('insertCommands')
    }
    expect(opened).toBe(0)
    const approval = `approval:${'b'.repeat(48)}`
    expect(
      await handleMemoryCommand(`operator apply ${id} ${approval}`, deps),
    ).toContain('Reviewed memory operator unavailable')
    expect(opened).toBe(1)
    expect(dispatched).toBe(0)
    expect(released).toBe(1)
  })

  test('reviewed apply keeps uncertainty through mismatched results, dispatch throws and lease release failures', async () => {
    const { deps } = createDeps({})
    const id = `memory-proposal:${'a'.repeat(64)}`
    const approval = `approval:${'b'.repeat(48)}`
    const calls: unknown[][] = []
    const projectId = 'project:own'
    let response: 'partial' | 'throw' | 'mismatch' = 'partial'
    let released = 0
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        effectiveAuthority: 'sqlite-v2-opt-in',
        projectId,
        release: async () => {
          released++
          throw new Error('internal lease error')
        },
        operator: {
          reviewedProposals: (boundProject: string) => {
            expect(boundProject).toBe(projectId)
            return {
              select: async () => {
                throw new Error('unused')
              },
              apply: async (...args: unknown[]) => {
                calls.push(args)
                if (response === 'throw')
                  throw new Error('internal append error')
                if (response === 'mismatch')
                  return { outcome: 'staged', proposalId: id }
                return {
                  outcome: 'partial',
                  proposalId: id,
                  reason: 'commit-unconfirmed',
                  recovery: 'verify',
                }
              },
              verify: async () => ({
                outcome: 'refused',
                reason: 'receipt-not-found',
              }),
            }
          },
        },
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    for (const outcome of ['partial', 'throw', 'mismatch'] as const) {
      response = outcome
      const result = await handleMemoryCommandBlocks(
        `operator apply ${id} ${approval}`,
        deps,
      )
      if (result.state !== 'report') throw new Error(JSON.stringify(result))
      expect(result.tone).toBe('warning')
      expect(result.lines.join('\n')).toContain('Outcome: partial')
      expect(result.lines.join('\n')).not.toMatch(
        /no.*change|internal|please retry/i,
      )
      expect(result.insertCommands?.map(({ command }) => command)).toEqual([
        `/memory operator verify ${id}`,
      ])
    }
    expect(calls).toEqual(Array.from({ length: 3 }, () => [id, approval]))
    const recovery = await handleMemoryCommand(`operator verify ${id}`, deps)
    expect(recovery).toContain('prior effect was not confirmed')
    expect(recovery).not.toContain('No new change was made')
    expect(calls).toHaveLength(3)
    expect(released).toBe(4)
  })

  test('reviewed CLI apply appends only an exact approved lifecycle event and reverifies after SQLite reopen', async () => {
    const root = mkdtempSync(join(tmpdir(), 'reviewed-memory-'))
    const projectId = ProjectIdSchema.parse('project:reviewed-cli')
    let repository: BunSQLiteMemoryRepository | undefined
    const open = async () => {
      const opened = await BunSQLiteMemoryRepository.open({
        repositoryRoot: root,
      })
      if (opened.status !== 'ok') throw new Error(opened.error.message)
      return opened.repository
    }
    try {
      const { deps } = createDeps({})
      const installHost = (current: BunSQLiteMemoryRepository) => {
        const operator = new MemoryV2OperatorService(current)
        deps.getMemoryV2 = async () => ({
          status: 'available',
          requestedAuthority: 'sqlite-v2-opt-in',
          effectiveAuthority: 'sqlite-v2-opt-in',
          projectId,
          repository: current,
          operator,
          release: async () => {},
        })
      }
      repository = await open()
      installHost(repository)
      const source = MemoryEventEnvelopeSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'observation.recorded',
        eventId: 'event:cli-source',
        projectId,
        sessionId: 'session:source',
        occurredAt: '2026-09-10T19:41:53.753Z',
        sequence: 1,
        payload: {
          payloadSchemaVersion: 1,
          observation: {
            observationId: 'observation:cli-source',
            taskId: 'task:cli-source',
            kind: 'decision',
            summary: 'Prior guidance',
            detail: 'Prior guidance',
            confidence: 0.5,
            observedAt: '2026-09-10T19:41:53.753Z',
            tags: ['sdk-capture', 'decision'],
            evidence: [
              {
                artifact: {
                  artifactId: 'test.txt',
                  location: 'test.txt',
                  classification: {
                    kind: 'source',
                    generated: false,
                    sensitivity: 'internal',
                    labels: [],
                  },
                },
                selector: { kind: 'file', path: 'test.txt' },
                provenance: {
                  origin: 'tool',
                  recordedBy: 'sdk-memory-v2',
                  sourceEventIds: [],
                  metadata: {},
                },
                capturedAt: '2026-09-10T19:41:53.753Z',
              },
            ],
            provenance: {
              origin: 'tool',
              recordedBy: 'sdk-memory-v2',
              toolName: 'record_decision',
              sourceSessionId: 'session:source',
              sourceEventIds: [],
              metadata: {},
            },
          },
        },
      })
      if (source.eventType !== 'observation.recorded')
        throw new Error('fixture')
      const { sequence: _sequence, ...draft } = source
      expect(
        (
          await repository.append({
            schemaVersion: 2,
            projectId,
            events: [draft],
          })
        ).outcome,
      ).toBe('appended')
      const next = async (command: string) => {
        const block = await handleMemoryCommandBlocks(
          command.replace(/^\/memory /, ''),
          deps,
        )
        if (block.state !== 'report' || block.insertCommands?.length !== 1)
          throw new Error(JSON.stringify(block))
        return {
          command: block.insertCommands[0]!.command,
          lines: block.lines.join('\n'),
        }
      }
      const replacement = 'Reviewed words with  exact spacing'
      const select = `operator select ${projectId} observation:cli-source event:cli-source`
      const stageExact = async () => {
        const selected = await handleMemoryCommand(select, deps)
        const selectionId = selected.match(/selection:[a-f0-9]{48}/)?.[0]
        expect(selected).toContain(
          'Canonical source: #1 event:cli-source sha256:',
        )
        expect(selected).toContain('Canonical revision:')
        if (!selectionId) throw new Error(selected)
        const stageArgs = `operator stage ${selectionId} revise ${JSON.stringify(replacement)}`
        const { command } = await next(stageArgs)
        return { stageArgs, command, id: command.split(' ').at(-1)! }
      }
      const read = async () => {
        const page = await repository!.export({
          schemaVersion: 2,
          projectId,
          limit: 10,
        })
        if (page.outcome !== 'page') throw new Error(JSON.stringify(page))
        return page.events
      }
      expect(
        await handleMemoryCommand(
          select.replace(projectId, 'project:foreign'),
          deps,
        ),
      ).toContain('refused (foreign-project)')
      const staged = await stageExact()
      const { id } = staged
      const preview = await next(staged.command)
      expect(preview.lines).toContain('Before: "Prior guidance"')
      expect(preview.lines).toContain(
        `After: ${JSON.stringify(replacement)} (unverified`,
      )
      const applyWithoutApproval = `operator apply ${id} approval:${'f'.repeat(48)}`
      expect(await handleMemoryCommand(applyWithoutApproval, deps)).toContain(
        'refused (approval-required)',
      )
      const approval = await next(preview.command)
      const oldApply = approval.command.replace(/^\/memory /, '')
      expect(await read()).toEqual([source])

      await repository.close()
      repository = undefined
      repository = await open()
      installHost(repository)
      expect(await handleMemoryCommand(staged.stageArgs, deps)).toContain(
        'refused (selection-required)',
      )
      expect(await handleMemoryCommand(oldApply, deps)).toContain(
        'refused (approval-required)',
      )
      expect(await read()).toEqual([source])
      const freshStage = await stageExact()
      expect(freshStage.id).toBe(id)
      const freshPreview = await next(freshStage.command)
      const freshApproval = await next(freshPreview.command)
      const staleApply = freshApproval.command.replace(/^\/memory /, '')
      expect(staleApply).not.toBe(oldApply)
      expect(await handleMemoryCommand(oldApply, deps)).toContain(
        'refused (approval-required)',
      )
      expect(await read()).toEqual([source])

      // Another legitimate append changes the selected evidence revision.
      const attached = MemoryEventEnvelopeSchema.parse({
        ...source,
        eventType: 'evidence.attached',
        eventId: 'event:cli-additional-evidence',
        sequence: 2,
        payload: {
          payloadSchemaVersion: 1,
          observationId: source.payload.observation.observationId,
          evidence: [
            {
              ...source.payload.observation.evidence[0],
              excerpt: 'New test evidence',
            },
          ],
        },
      })
      const { sequence: _attachedSequence, ...attachedDraft } = attached
      expect(
        (
          await repository.append({
            schemaVersion: 2,
            projectId,
            events: [attachedDraft],
          })
        ).outcome,
      ).toBe('appended')
      expect(await handleMemoryCommand(staleApply, deps)).toContain(
        'refused (stale)',
      )
      expect(await read()).toEqual([source, attached])
      const current = await stageExact()
      expect(current.id).not.toBe(id)
      const finalPreview = await next(current.command)
      const finalApproval = await next(finalPreview.command)
      const args = finalApproval.command.replace(/^\/memory /, '')
      expect(await handleMemoryCommand(args, deps)).toContain(
        'Outcome: applied',
      )
      const events = await read()
      expect(events).toHaveLength(3)
      expect(events.slice(0, 2)).toEqual([source, attached])
      expect(events[2]).toMatchObject({
        eventType: 'claim.corrected',
        payload: {
          correction: {
            summary: 'Reviewed words with  exact spacing',
            evidence: [],
          },
        },
      })
      await repository.close()
      repository = undefined
      repository = await open()
      installHost(repository)
      expect(await handleMemoryCommand(args, deps)).toContain(
        'refused (replayed)',
      )
      expect(
        await handleMemoryCommand(`operator verify ${current.id}`, deps),
      ).toContain('Outcome: verified')
      expect(await read()).toEqual(events)
    } finally {
      await repository?.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('unknown subcommands return expanded V2 usage without touching the V1 store', async () => {
    const { deps, calls } = createDeps({ memory: makeMemory() })

    expect(await handleMemoryCommand('wat', deps)).toContain(
      'Usage: /memory [status|authority|diagnose|audit-migration|query <text>',
    )
    expect(await handleMemoryCommand('PRUNE-ish', deps)).toContain(
      'Usage: /memory [status|authority|diagnose|audit-migration|query <text>',
    )
    expect(calls.prune).toBe(0)
  })

  test('authority reports valid values and current selection without mutation', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getMemoryV2 = async () => ({
      status: 'unavailable',
      requestedAuthority: 'sqlite-v2-opt-in',
      effectiveAuthority: 'json-v1',
      degradation: 'fallback',
      retryable: true,
    })
    const result = await handleMemoryCommand('authority', deps)
    expect(result).toContain('json-v1, shadow-v2, sqlite-v2-opt-in')
    expect(result).toContain('Requested: sqlite-v2-opt-in; effective: json-v1')
    expect(result).toContain('Release N')
    expect(result).toContain(
      'json-v1 and shadow-v2 remain supported but are deprecated',
    )
    expect(result).toContain('sqlite-v2-opt-in is the default and replacement')
    expect(result).toContain('reset/restart')
  })

  test('subcommands are case-insensitive and tolerate extra whitespace', async () => {
    const { deps } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 0, remaining: 1 },
    })

    expect(await handleMemoryCommand('  PRUNE  ', deps)).toContain(
      'Nothing to prune',
    )
  })

  test('age formatting spans seconds, minutes, hours, and days', async () => {
    const cases: Array<[number, string]> = [
      [500, '<1s'],
      [30 * 1_000, '30s'],
      [5 * 60 * 1_000, '5m'],
      [3 * 60 * 60 * 1_000 + 7 * 60 * 1_000, '3h 7m'],
      [2 * 24 * 60 * 60 * 1_000 + 5 * 60 * 60 * 1_000, '2d 5h'],
    ]
    for (const [ageMs, expected] of cases) {
      const memory = makeMemory({ updatedAt: Date.now() - ageMs })
      const { deps } = createDeps({ memory, reconciled: memory })
      expect(await handleMemoryCommand('status', deps)).toContain(
        `updated ${expected} ago`,
      )
    }
  })
})

describe('/memory blocks', () => {
  test('all state-changing V2 commands preview by default and only apply explicitly', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    const calls: Array<{ method: string; request: unknown }> = []
    const invoke = (method: string) => async (request: unknown) => {
      calls.push({ method, request })
      return { outcome: 'preview', plannedEvents: [] }
    }
    const observation = {
      observationId: 'observation-1',
      taskId: 'task-1',
      kind: 'discovery',
      summary: 'old',
      detail: 'old',
      confidence: 1,
      selectors: [],
      evidence: [],
      tags: [],
      observedAt: '2025-01-01T00:00:00.000Z',
    }
    const observationEvent = MemoryEventEnvelopeSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'observation.recorded',
      eventId: 'observation-event-1',
      projectId: 'project-1',
      sessionId: 'session-1',
      sequence: 1,
      occurredAt: '2025-01-01T00:00:00.000Z',
      payload: { payloadSchemaVersion: 1, observation },
    })
    const operator = {
      consolidate: invoke('consolidate'),
      repair: invoke('repair'),
      revalidate: invoke('revalidate'),
      correct: invoke('correct'),
    }
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator,
        repository: {
          export: async () => ({
            outcome: 'page',
            events: [observationEvent],
            nextAfterEventId: null,
          }),
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const commands = [
      'consolidate',
      'repair',
      'correct observation-1 replacement',
      'forget observation-1',
      'pin observation-1',
    ]
    for (const command of commands) {
      const preview = await handleMemoryCommandBlocks(command, deps)
      const applied = await handleMemoryCommandBlocks(
        `${command} --apply`,
        deps,
      )
      expect(preview.state).toBe('report')
      expect(applied.state).toBe('report')
      const previewCall = calls.at(-2)?.request as { mode?: string }
      const applyCall = calls.at(-1)?.request as { mode?: string }
      expect(previewCall.mode).toBe('preview')
      expect(applyCall.mode).toBe('apply')
      if (preview.state === 'report')
        expect(preview.insertCommands?.[0]?.command).toContain('--apply')
    }
  })

  test('failed rejected and busy mutators render error tone with sanitized retryability', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    const outcomes = [
      {
        outcome: 'failed',
        error: { message: '/secret/store.sqlite locked', retryable: true },
      },
      {
        outcome: 'rejected',
        error: { message: 'Request was rejected.', retryable: false },
      },
      {
        outcome: 'busy',
        error: { message: 'Try again shortly.', retryable: true },
      },
    ]
    let index = 0
    const observationEvent = MemoryEventEnvelopeSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'observation.recorded',
      eventId: 'observation-one',
      projectId: 'project-1',
      sessionId: 'session-1',
      sequence: 1,
      occurredAt: '2025-01-01T00:00:00.000Z',
      payload: {
        payloadSchemaVersion: 1,
        observation: {
          observationId: 'one',
          taskId: 'task-1',
          kind: 'discovery',
          summary: 'Canonical observation',
          detail: 'Canonical observation detail',
          confidence: 1,
          selectors: [],
          evidence: [],
          tags: [],
          observedAt: '2025-01-01T00:00:00.000Z',
        },
      },
    })
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: { correct: async () => outcomes[index++]! },
        repository: {
          export: async () => ({
            outcome: 'page',
            events: [observationEvent],
            nextAfterEventId: null,
          }),
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    for (const command of ['pin one', 'pin one', 'pin one']) {
      const block = await handleMemoryCommandBlocks(command, deps)
      if (block.state !== 'report') throw new Error('expected report')
      expect(block.tone).toBe('error')
      expect(block.lines.join('\n')).toContain('Retryable:')
      expect(block.lines.join('\n')).not.toContain('/secret')
      expect(block.lines.join('\n')).not.toContain('sqlite')
    }
  })

  test('audit-migration blocks every non-valid inspection before provider acquisition', async () => {
    const cases = [
      [{ status: 'absent' as const }, 'Outcome: absent', 'secondary'],
      [
        { status: 'invalid' as const, reason: 'malformed-json' as const },
        'malformed JSON',
        'warning',
      ],
      [
        { status: 'invalid' as const, reason: 'schema-invalid' as const },
        'schema validation',
        'warning',
      ],
      [
        { status: 'invalid' as const, reason: 'checksum-mismatch' as const },
        'checksum validation',
        'warning',
      ],
      [
        { status: 'unreadable' as const, reason: 'read-failed' as const },
        'could not be read safely',
        'error',
      ],
    ] as const
    for (const [inspection, expected, tone] of cases) {
      const { deps } = createDeps({ memory: makeMemory() })
      let providers = 0
      let audits = 0
      deps.inspectPersistedTaskMemoryV1 = async () => inspection
      deps.getMemoryV2 = async () => {
        providers++
        throw new Error('/private/provider')
      }
      deps.auditTaskMemoryV1Migration = async () => {
        audits++
        return { outcome: 'no-record' }
      }
      const block = await handleMemoryCommandBlocks('audit-migration', deps)
      if (block.state !== 'report') throw new Error('expected report')
      expect(block.tone).toBe(tone)
      expect(block.lines.join('\n')).toContain(expected)
      expect(block.lines.join('\n')).not.toMatch(/private|provider/i)
      expect(providers).toBe(0)
      expect(audits).toBe(0)
    }
  })

  test('audit-migration sanitizes an inspector throw without opening V2', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    let providers = 0
    deps.inspectPersistedTaskMemoryV1 = async () => {
      throw new Error('/secret/v1.json contents')
    }
    deps.getMemoryV2 = async () => {
      providers++
      throw new Error('unused')
    }
    const block = await handleMemoryCommandBlocks('audit-migration', deps)
    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    expect(block.lines.join('\n')).not.toMatch(/secret|v1\.json|contents/i)
    expect(providers).toBe(0)
  })

  test('audit-migration preserves valid unavailable authority behavior without audit or release', async () => {
    const memory = makeMemory()
    const { deps } = createDeps({ memory })
    let audits = 0
    let releases = 0
    deps.getMemoryV2 = async () => ({
      status: 'unavailable',
      requestedAuthority: 'sqlite-v2-opt-in',
      effectiveAuthority: 'sqlite-v2-opt-in',
      degradation:
        'Memory V2 storage is unavailable; V1 remains disabled under opt-in authority.',
      retryable: true,
    })
    deps.auditTaskMemoryV1Migration = async () => {
      audits++
      return { outcome: 'no-record' }
    }
    const block = await handleMemoryCommandBlocks('audit-migration', deps)
    if (block.state !== 'report') throw new Error('expected report')
    expect(block.lines.join('\n')).toContain(
      'Requested authority: sqlite-v2-opt-in; active authority: sqlite-v2-opt-in',
    )
    expect(audits).toBe(0)
    expect(releases).toBe(0)
  })

  test('audit-migration renders an exact lossless SDK outcome with success tone', async () => {
    const memory = makeMemory()
    const { deps, calls } = createDeps({ memory })
    const repository = {
      append: async () => {
        throw new Error('must not append')
      },
    }
    let request: unknown
    let releases = 0
    deps.auditTaskMemoryV1Migration = async (value) => {
      request = value
      return {
        outcome: 'exact',
        revision: 3,
        checksum: 'full-source-checksum',
        identity: 'v1:3:id',
        markerEventId: 'marker',
        repositoryLastEventId: 'tail',
        importedTaskId: 'task',
        importedObservationIds: ['observation-1', 'observation-2'],
        omittedFields: 0,
        warnings: [],
      } as unknown as Awaited<
        ReturnType<MemoryCommandDeps['auditTaskMemoryV1Migration']>
      >
    }
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'sqlite-v2-opt-in',
        effectiveAuthority: 'sqlite-v2-opt-in',
        projectId: 'project-1',
        operator: {},
        repository,
        release: async () => {
          releases++
        },
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const block = await handleMemoryCommandBlocks('audit-migration', deps)

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('success')
    expect(block.lines.join('\n')).toContain('Outcome: exact')
    expect(block.lines.join('\n')).toContain('Source revision: 3')
    expect(block.lines.join('\n')).toContain(
      'Source checksum: full-source-checksum',
    )
    expect(block.lines.join('\n')).toContain(
      'Marker verification and full deterministic source-derived task/observation body equality: exact',
    )
    expect(block.lines.join('\n')).toContain('Imported observations: 2')
    expect(block.lines.join('\n')).toContain('Omitted fields: 0')
    expect(block.lines.join('\n')).toContain('Truncated fields: 0')
    expect(block.lines.join('\n')).toContain('Warnings: 0 (none)')
    expect(block.lines.join('\n')).toContain('Lossless migration evidence: yes')
    expect(block.lines.join('\n')).toContain('No writes were performed')
    expect(request).toEqual({ memory, projectId: 'project-1', repository })
    expect(calls.prune).toBe(0)
    expect(releases).toBe(1)
  })

  test('audit-migration warns when an exact outcome documents loss', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    deps.auditTaskMemoryV1Migration = async () =>
      ({
        outcome: 'exact',
        revision: 3,
        checksum: 'checksum',
        identity: 'v1:3:id',
        markerEventId: 'marker',
        repositoryLastEventId: 'tail',
        importedTaskId: 'task',
        importedObservationIds: [],
        omittedFields: 2,
        truncatedFields: 1,
        warnings: ['text-truncated', 'goal-excluded'],
      }) as unknown as Awaited<
        ReturnType<MemoryCommandDeps['auditTaskMemoryV1Migration']>
      >
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {},
        repository: {},
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const block = await handleMemoryCommandBlocks('audit-migration', deps)

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('warning')
    expect(block.lines.join('\n')).toContain('Omitted fields: 2')
    expect(block.lines.join('\n')).toContain('Truncated fields: 1')
    expect(block.lines.join('\n')).toContain(
      'Warnings: 2 (text-truncated, goal-excluded)',
    )
    expect(block.lines.join('\n')).toContain('Lossless migration evidence: no')
  })

  test('audit-migration renders every non-exact outcome distinctly and sanitizes failures', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    const outcomes = [
      { outcome: 'no-record' },
      { outcome: 'not-migrated', revision: 3, checksum: 'checksum' },
      {
        outcome: 'incomplete',
        reason: 'reservation-only',
        revision: 3,
        checksum: 'checksum',
      },
      {
        outcome: 'mismatch',
        reason: 'imported-body-mismatch',
        revision: 3,
        checksum: 'checksum',
      },
      { outcome: 'rejected', reason: 'repository-rejected' },
      { outcome: 'failed', reason: 'repository-failed' },
    ] as const
    let index = 0
    let releases = 0
    deps.auditTaskMemoryV1Migration = async () =>
      outcomes[index++] as unknown as Awaited<
        ReturnType<MemoryCommandDeps['auditTaskMemoryV1Migration']>
      >
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {},
        repository: {},
        release: async () => {
          releases++
        },
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const rendered = []
    for (let i = 0; i < outcomes.length; i++) {
      const block = await handleMemoryCommandBlocks('audit-migration', deps)
      if (block.state !== 'report') throw new Error('expected report')
      rendered.push(block.lines.join('\n'))
    }
    expect(rendered[0]).toContain('Outcome: no-record')
    expect(rendered[0]).toContain('No currently loaded V1')
    expect(rendered[1]).toContain('Outcome: not-migrated')
    expect(rendered[2]).toContain('Outcome: incomplete')
    expect(rendered[3]).toContain('Outcome: mismatch')
    expect(rendered[4]).toContain('Outcome: rejected')
    expect(rendered[5]).toContain('Outcome: failed')
    expect(rendered.join('\n')).not.toMatch(/\.sqlite|SELECT|\/secret/i)
    expect(releases).toBe(outcomes.length)
  })

  test('audit-migration releases the provider lease once when the injected audit throws', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    let releases = 0
    deps.auditTaskMemoryV1Migration = async () => {
      throw new Error('/secret/store.sqlite SELECT token')
    }
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {},
        repository: {},
        release: async () => {
          releases++
        },
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const block = await handleMemoryCommandBlocks('audit-migration', deps)

    expect(releases).toBe(1)
    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    expect(block.lines.join('\n')).not.toMatch(/secret|sqlite|SELECT|token/i)
  })

  test('query and diagnose render bounded generic reports', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        projectId: 'project-1',
        operator: {},
        repository: {
          query: async () => ({
            outcome: 'result',
            result: {
              matchedTasks: [],
              verifiedKnowledge: [],
              reusableDiscovery: [],
              rereadRequired: [],
              historicalContext: [],
              degradation: { state: 'none' },
            },
          }),
          health: async () => ({
            status: 'healthy',
            authority: { kind: 'authoritative' },
            backend: {
              backendId: 'bun-sqlite-memory-v2',
              capabilities: ['query'],
            },
            issues: [],
          }),
          kernelHealth: async () => ({
            status: 'healthy',
            schemaVersion: 2,
            projectionCursor: 0,
          }),
          getCapabilities: async () => ({
            status: 'ok',
            capabilities: [{ name: 'query', available: true }],
          }),
          export: async () => ({
            outcome: 'page',
            events: [],
            nextAfterEventId: null,
          }),
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    const query = await handleMemoryCommandBlocks(
      'query deterministic lookup',
      deps,
    )
    const diagnose = await handleMemoryCommandBlocks('diagnose', deps)
    expect(query.state).toBe('report')
    expect(diagnose.state).toBe('report')
    if (query.state === 'report') expect(query.lines[0]).toContain('Tasks: 0')
    if (diagnose.state === 'report') {
      expect(diagnose.lines.join('\n')).toContain('Kernel: healthy')
      expect(diagnose.lines.join('\n')).toContain('Release N')
      expect(diagnose.lines.join('\n')).toContain(
        'json-v1 and shadow-v2 remain supported but are deprecated',
      )
    }
  })

  test('inspect and diagnose use project-scoped canonical export inventories', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    let exports = 0
    let lowLevelLists = 0
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {},
        repository: {
          export: async () => {
            exports++
            return { outcome: 'page', events: [], nextAfterEventId: null }
          },
          listEvents: async () => {
            lowLevelLists++
            return { status: 'ok', events: [] }
          },
          health: async () => ({
            status: 'healthy',
            authority: { kind: 'authoritative' },
            backend: { backendId: 'bun-sqlite-memory-v2', capabilities: [] },
            issues: [],
          }),
          kernelHealth: async () => ({
            status: 'healthy',
            schemaVersion: 2,
            projectionCursor: 0,
          }),
          getCapabilities: async () => ({ status: 'ok', capabilities: [] }),
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    await handleMemoryCommandBlocks('inspect', deps)
    await handleMemoryCommandBlocks('diagnose', deps)
    expect(exports).toBe(2)
    expect(lowLevelLists).toBe(0)
  })

  test('export rejects symlinked output ancestors and reports bounded safe failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-command-export-'))
    const outside = mkdtempSync(join(tmpdir(), 'memory-command-outside-'))
    mkdirSync(join(root, '.openbuff'), { mode: 0o700 })
    symlinkSync(outside, join(root, '.openbuff', 'memory'))
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getRootDir = () => root
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {
          exportManifest: async () => ({
            outcome: 'exported',
            manifest: {
              checksum: 'sha256:1234567890abcdef',
              canonicalEventCount: 0,
              events: [],
              warnings: [],
            },
          }),
        },
        repository: {},
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    const block = await handleMemoryCommandBlocks('export', deps)
    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    expect(block.lines.join('\n')).not.toContain(outside)
  })

  test('import rejects absolute traversal symlink oversize malformed and nonempty inputs without mutation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-command-import-'))
    const validDir = join(root, 'imports')
    mkdirSync(validDir)
    const malformed = join(validDir, 'malformed.json')
    writeFileSync(malformed, '{')
    const oversized = join(validDir, 'oversized.json')
    writeFileSync(oversized, Buffer.alloc(8 * 1024 * 1024 + 1))
    const link = join(validDir, 'link.json')
    symlinkSync(malformed, link)
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getRootDir = () => root
    let imports = 0
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {
          importManifest: async () => {
            imports++
            return { outcome: 'imported' }
          },
        },
        repository: {
          export: async () => ({
            outcome: 'page',
            events: [{ eventId: 'existing' }],
            nextAfterEventId: null,
          }),
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    for (const path of [
      '/absolute.json',
      '../escape.json',
      'imports/link.json',
      'imports/oversized.json',
      'imports/malformed.json',
    ]) {
      const block = await handleMemoryCommandBlocks(`import ${path}`, deps)
      if (block.state !== 'report') throw new Error('expected report')
      expect(block.tone).toBe('error')
    }
    expect(imports).toBe(0)
  })

  test('available command leases release exactly once on success and throw', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    let releases = 0
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {},
        repository: {
          query: async () => ({
            outcome: 'result',
            result: {
              matchedTasks: [],
              verifiedKnowledge: [],
              reusableDiscovery: [],
              rereadRequired: [],
              historicalContext: [],
              degradation: { state: 'none' },
            },
          }),
        },
        release: async () => {
          releases++
        },
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    expect((await handleMemoryCommandBlocks('query safe', deps)).state).toBe(
      'report',
    )
    expect(releases).toBe(1)
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {},
        repository: {
          query: async () => {
            throw new Error('/secret/store.sqlite SELECT token')
          },
        },
        release: async () => {
          releases++
        },
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    const failed = await handleMemoryCommandBlocks('query safe', deps)
    expect(releases).toBe(2)
    if (failed.state !== 'report') throw new Error('expected report')
    expect(failed.lines.join('\n')).not.toMatch(/secret|sqlite|SELECT|token/i)
  })

  test('pagination rejects repeated and empty cursors without leaking details', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    let calls = 0
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {},
        repository: {
          export: async () => {
            calls++
            return { outcome: 'page', events: [], nextAfterEventId: 'same' }
          },
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    const block = await handleMemoryCommandBlocks('inspect target', deps)
    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    expect(calls).toBe(2)
    expect(block.lines.join('\n')).toContain(
      'operation could not be completed safely',
    )
  })

  test('sanitized boundary hides arbitrary provider failures', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getMemoryV2 = async () => {
      throw new Error('/home/private/store.sqlite SELECT api_key=secret')
    }
    const block = await handleMemoryCommandBlocks('diagnose', deps)
    if (block.state !== 'report') throw new Error('expected report')
    const output = block.lines.join('\n')
    expect(output).toContain('Please retry')
    expect(output).not.toMatch(/home|sqlite|SELECT|api_key|secret/i)
  })

  test('STALE_PATHS_SHOWN is 5 and PRUNE_FAILURE_CAUSES covers all reasons', () => {
    expect(STALE_PATHS_SHOWN).toBe(5)
    expect(PRUNE_FAILURE_CAUSES['invalid-record']).toContain(
      'schema validation',
    )
    expect(PRUNE_FAILURE_CAUSES['concurrent-write']).toContain(
      'changed while pruning',
    )
    expect(PRUNE_FAILURE_CAUSES['write-failed']).toContain('atomic renames')
    expect(Object.keys(PRUNE_FAILURE_CAUSES).sort()).toEqual([
      'concurrent-write',
      'invalid-record',
      'write-failed',
    ])
  })

  test('formatAge covers boundary buckets directly', () => {
    expect(formatAge(500)).toBe('<1s')
    expect(formatAge(30 * 1_000)).toBe('30s')
    expect(formatAge(5 * 60 * 1_000)).toBe('5m')
    expect(formatAge(3 * 60 * 60 * 1_000 + 7 * 60 * 1_000)).toBe('3h 7m')
    expect(formatAge(2 * 24 * 60 * 60 * 1_000 + 5 * 60 * 60 * 1_000)).toBe(
      '2d 5h',
    )
  })

  test('empty state block when no record has been persisted yet', async () => {
    const { deps } = createDeps({ memory: undefined })

    const block = await handleMemoryCommandBlocks('', deps)

    expect(block).toEqual({ type: 'memory', state: 'empty' })
  })

  test('empty state via buildMemoryContentBlock alias', async () => {
    const { deps } = createDeps({ memory: undefined })

    const block = await buildMemoryContentBlock('status', deps)

    expect(block.type).toBe('memory')
    expect(block.state).toBe('empty')
  })

  test('status block reports stale/fresh split and counts', async () => {
    const memory = makeMemory({
      goal: 'Ship cross-session memory',
      decisions: ['d1', 'd2'],
      requirements: ['r1'],
      editsMade: ['e1', 'e2', 'e3'],
      validationResults: ['v1'],
      blockers: ['b1', 'b2'],
      nextActions: ['n1'],
      revision: 7,
      updatedAt: Date.now() - 1_000,
      evidence: [
        makeEvidence({ id: 'ev-fresh-1', path: 'fresh-1.ts', stale: false }),
        makeEvidence({ id: 'ev-fresh-2', path: 'fresh-2.ts', stale: false }),
        makeEvidence({ id: 'ev-stale-1', path: 'gone-1.ts', stale: true }),
        makeEvidence({ id: 'ev-stale-2', path: 'gone-2.ts', stale: true }),
      ],
    })
    const { deps } = createDeps({ memory, reconciled: memory })

    const block = await handleMemoryCommandBlocks('status', deps)

    expect(block.type).toBe('memory')
    if (block.state !== 'status') throw new Error('expected status block')
    expect(block.revision).toBe(7)
    expect(block.goal).toBe('Ship cross-session memory')
    expect(block.isGoalTruncated).toBe(false)
    expect(block.counts).toEqual({
      decisions: 2,
      requirements: 1,
      editsMade: 3,
      validationResults: 1,
      blockers: 2,
      nextActions: 1,
    })
    expect(block.evidence).toEqual({ fresh: 2, stale: 2, total: 4 })
    expect(block.stalePaths).toEqual(['gone-1.ts', 'gone-2.ts'])
    expect(block.totalStaleCount).toBe(2)
  })

  test('status block caps stalePaths at STALE_PATHS_SHOWN but preserves totalStaleCount', async () => {
    const memory = makeMemory({
      evidence: Array.from({ length: 8 }, (_, index) =>
        makeEvidence({
          id: `ev-${index}`,
          path: `stale-${index}.ts`,
          stale: true,
        }),
      ),
    })
    const { deps } = createDeps({ memory, reconciled: memory })

    const block = await handleMemoryCommandBlocks('status', deps)

    if (block.state !== 'status') throw new Error('expected status block')
    expect(block.stalePaths).toHaveLength(STALE_PATHS_SHOWN)
    expect(block.stalePaths).toEqual([
      'stale-0.ts',
      'stale-1.ts',
      'stale-2.ts',
      'stale-3.ts',
      'stale-4.ts',
    ])
    expect(block.evidence.stale).toBe(8)
    expect(block.totalStaleCount).toBe(8)
    expect(block.stalePaths).not.toContain('stale-5.ts')
  })

  test('status block omits stalePaths when every entry is fresh', async () => {
    const memory = makeMemory({
      goal: '',
      evidence: [makeEvidence({ id: 'ev-ok', path: 'ok.ts', stale: false })],
    })
    const { deps } = createDeps({ memory, reconciled: memory })

    const block = await handleMemoryCommandBlocks('status', deps)

    if (block.state !== 'status') throw new Error('expected status block')
    expect(block.evidence).toEqual({ fresh: 1, stale: 0, total: 1 })
    expect(block.stalePaths).toEqual([])
    expect(block.totalStaleCount).toBe(0)
  })

  test('goal truncation sets isGoalTruncated and caps goalPreview at GOAL_PREVIEW_CHARS', async () => {
    const longGoal = 'g'.repeat(GOAL_PREVIEW_CHARS + 40)
    const memory = makeMemory({ goal: longGoal })
    const { deps } = createDeps({ memory, reconciled: memory })

    const block = await handleMemoryCommandBlocks('status', deps)

    if (block.state !== 'status') throw new Error('expected status block')
    expect(block.goal).toBe(longGoal)
    expect(block.isGoalTruncated).toBe(true)
    expect(block.goalPreview).toBe(longGoal.slice(0, GOAL_PREVIEW_CHARS))
    expect(block.goalPreview).toHaveLength(GOAL_PREVIEW_CHARS)
  })

  test('short goal is not truncated', async () => {
    const memory = makeMemory({ goal: 'short goal' })
    const { deps } = createDeps({ memory, reconciled: memory })

    const block = await handleMemoryCommandBlocks('status', deps)

    if (block.state !== 'status') throw new Error('expected status block')
    expect(block.goal).toBe('short goal')
    expect(block.goalPreview).toBe('short goal')
    expect(block.isGoalTruncated).toBe(false)
  })

  test('empty goal yields null goal and placeholder preview', async () => {
    const memory = makeMemory({ goal: '' })
    const { deps } = createDeps({ memory, reconciled: memory })

    const block = await handleMemoryCommandBlocks('status', deps)

    if (block.state !== 'status') throw new Error('expected status block')
    expect(block.goal).toBeNull()
    expect(block.goalPreview).toBe('(none recorded)')
    expect(block.isGoalTruncated).toBe(false)
  })

  test('goal exactly at GOAL_PREVIEW_CHARS is not truncated', async () => {
    const exactGoal = 'x'.repeat(GOAL_PREVIEW_CHARS)
    const memory = makeMemory({ goal: exactGoal })
    const { deps } = createDeps({ memory, reconciled: memory })

    const block = await handleMemoryCommandBlocks('status', deps)

    if (block.state !== 'status') throw new Error('expected status block')
    expect(block.isGoalTruncated).toBe(false)
    expect(block.goalPreview).toBe(exactGoal)
  })

  test('pruned block carries removed and remaining counts', async () => {
    const { deps } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 2, remaining: 5 },
    })

    const block = await handleMemoryCommandBlocks('prune', deps)

    expect(block).toEqual({
      type: 'memory',
      state: 'pruned',
      removed: 2,
      remaining: 5,
    })
  })

  test('pruned block via buildMemoryContentBlock alias', async () => {
    const { deps } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 1, remaining: 0 },
    })

    const block = await buildMemoryContentBlock('prune', deps)

    expect(block).toEqual({
      type: 'memory',
      state: 'pruned',
      removed: 1,
      remaining: 0,
    })
  })

  test('nothing-to-prune block when removed is zero', async () => {
    const { deps } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 0, remaining: 4 },
    })

    const block = await handleMemoryCommandBlocks('prune', deps)

    expect(block).toEqual({
      type: 'memory',
      state: 'nothing-to-prune',
      remaining: 4,
    })
  })

  test('no-record block when store has no persisted memory', async () => {
    const { deps } = createDeps({ pruneOutcome: { status: 'no-record' } })

    const block = await handleMemoryCommandBlocks('prune', deps)

    expect(block).toEqual({ type: 'memory', state: 'no-record' })
  })

  test('failed block for invalid-record carries cause and unchanged counts', async () => {
    const { deps } = createDeps({
      pruneOutcome: {
        status: 'failed',
        reason: 'invalid-record',
        removed: 3,
        remaining: 2,
      },
    })

    const block = await handleMemoryCommandBlocks('prune', deps)

    expect(block.type).toBe('memory')
    if (block.state !== 'failed') throw new Error('expected failed block')
    expect(block.reason).toBe('invalid-record')
    expect(block.cause).toBe(PRUNE_FAILURE_CAUSES['invalid-record'])
    expect(block.cause).toContain('schema validation')
    expect(block.removed).toBe(3)
    expect(block.remaining).toBe(2)
  })

  test('failed block for concurrent-write carries cause and unchanged counts', async () => {
    const { deps } = createDeps({
      pruneOutcome: {
        status: 'failed',
        reason: 'concurrent-write',
        removed: 1,
        remaining: 0,
      },
    })

    const block = await handleMemoryCommandBlocks('prune', deps)

    if (block.state !== 'failed') throw new Error('expected failed block')
    expect(block.reason).toBe('concurrent-write')
    expect(block.cause).toBe(PRUNE_FAILURE_CAUSES['concurrent-write'])
    expect(block.cause).toContain('changed while pruning')
    expect(block.removed).toBe(1)
    expect(block.remaining).toBe(0)
  })

  test('failed block for write-failed carries cause and unchanged counts', async () => {
    const { deps } = createDeps({
      pruneOutcome: {
        status: 'failed',
        reason: 'write-failed',
        removed: 5,
        remaining: 1,
      },
    })

    const block = await handleMemoryCommandBlocks('prune', deps)

    if (block.state !== 'failed') throw new Error('expected failed block')
    expect(block.reason).toBe('write-failed')
    expect(block.cause).toBe(PRUNE_FAILURE_CAUSES['write-failed'])
    expect(block.cause).toContain('atomic renames')
    expect(block.removed).toBe(5)
    expect(block.remaining).toBe(1)
  })

  test('failed blocks never collapse to no-record or nothing-to-prune', async () => {
    const reasons: Array<
      'invalid-record' | 'concurrent-write' | 'write-failed'
    > = ['invalid-record', 'concurrent-write', 'write-failed']
    for (const reason of reasons) {
      const { deps } = createDeps({
        pruneOutcome: { status: 'failed', reason, removed: 2, remaining: 1 },
      })
      const block = await handleMemoryCommandBlocks('prune', deps)
      expect(block.state).toBe('failed')
      expect(block.state).not.toBe('no-record')
      expect(block.state).not.toBe('nothing-to-prune')
    }
  })

  test('error state block for status when load throws', async () => {
    const { deps } = createDeps({ loadThrows: true })

    const block = await handleMemoryCommandBlocks('status', deps)

    expect(block.type).toBe('memory')
    expect(block.state).toBe('error')
    if (block.state !== 'error') throw new Error('expected error block')
    expect(block.message).toContain('Memory status failed')
    expect(block.message).not.toContain('load exploded')
  })

  test('error state block for status when journal moves throw', async () => {
    const memory = makeMemory()
    const { deps } = createDeps({
      memory,
      reconciled: memory,
      movesThrow: true,
    })

    const block = await handleMemoryCommandBlocks('status', deps)

    if (block.state !== 'error') throw new Error('expected error block')
    expect(block.message).toContain('Memory status failed')
    expect(block.message).not.toContain('journal exploded')
  })

  test('error state block for prune when prune throws', async () => {
    const { deps } = createDeps({ pruneThrows: true })

    const block = await handleMemoryCommandBlocks('prune', deps)

    if (block.state !== 'error') throw new Error('expected error block')
    expect(block.message).toContain('Memory prune failed')
    expect(block.message).not.toContain('prune exploded')
  })

  test('error state block for prune when journal moves throw before prune', async () => {
    const { deps, calls } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 3, remaining: 0 },
      movesThrow: true,
    })

    const block = await handleMemoryCommandBlocks('prune', deps)

    if (block.state !== 'error') throw new Error('expected error block')
    expect(block.message).toContain('Memory prune failed')
    expect(block.message).not.toContain('journal exploded')
    expect(calls.prune).toBe(0)
  })

  test('unknown subcommand returns report block with expanded usage', async () => {
    const { deps, calls } = createDeps({ memory: makeMemory() })

    const block = await handleMemoryCommandBlocks('wat', deps)

    expect(block.type).toBe('memory')
    expect(block.state).toBe('report')
    if (block.state === 'report')
      expect(block.lines.join('\n')).toContain(
        'Usage: /memory [status|authority|diagnose|audit-migration|query <text>',
      )
    expect(calls.prune).toBe(0)
    expect(calls.moves).toBe(0)
  })

  test('V2 status lines include Release N authority deprecation guidance', async () => {
    const memory = makeMemory()
    const { deps } = createDeps({ memory, reconciled: memory })
    deps.getMemoryV2 = async () => ({
      status: 'unavailable',
      requestedAuthority: 'shadow-v2',
      effectiveAuthority: 'json-v1',
      degradation: 'V1 JSON memory is authoritative; SQLite was not opened.',
      retryable: false,
    })

    const output = await handleMemoryCommand('status', deps)

    expect(output).toContain('Release N')
    expect(output).toContain(
      'json-v1 and shadow-v2 remain supported but are deprecated',
    )
    expect(output).toContain('sqlite-v2-opt-in is the default and replacement')
  })

  test('STATUS-03 actual V2 unavailable result remains typed when fresh V1 memory or no V1 record is captured', async () => {
    for (const memory of [makeMemory(), undefined]) {
      const { deps } = createDeps({ memory, reconciled: memory })
      deps.getMemoryV2 = async () => ({
        status: 'unavailable',
        requestedAuthority: 'sqlite-v2-opt-in',
        effectiveAuthority: 'sqlite-v2-opt-in',
        degradation: 'Storage is offline',
        retryable: true,
      })
      const block = await handleMemoryCommandBlocks('status', deps)
      expect(block.state).toBe(memory ? 'status' : 'empty')
      expect(block).toMatchObject({ memoryV2Status: 'unavailable' })
      if (block.state !== 'status' && block.state !== 'empty')
        throw new Error('expected captured memory status')
      expect(
        block.v2Lines?.some((line) => line.startsWith('Memory V2: ')),
      ).toBe(true)
    }
  })

  test('status forwards journal moves so evidence rebinds', async () => {
    const memory = makeMemory({
      evidence: [makeEvidence({ id: 'ev-moved', path: 'old.ts' })],
    })
    const moves = [{ from: 'old.ts', to: 'nested/new.ts' }] as any
    const { deps, calls } = createDeps({
      memory,
      reconciled: memory,
      workspaceMoves: moves,
    })

    await handleMemoryCommandBlocks('status', deps)

    expect(calls.reconcileMoves).toEqual([moves])
  })

  test('prune forwards journal moves', async () => {
    const moves = [{ from: 'old.ts', to: 'nested/new.ts' }] as any
    const { deps, calls } = createDeps({
      pruneOutcome: { status: 'pruned', removed: 0, remaining: 1 },
      workspaceMoves: moves,
    })

    await handleMemoryCommandBlocks('prune', deps)

    expect(calls.pruneMoves).toEqual([moves])
  })
})

describe('/memory blocks compact-memory', () => {
  test('a changed source generation expires the offered compaction apply action before writes', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    let sourceCount = 2
    let applies = 0
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        projectId: 'project-1',
        repository: {
          getStoreStats: async () => ({ eventCount: sourceCount, bytes: 512 }),
          export: async () => ({
            outcome: 'page',
            events: [],
            nextAfterEventId: null,
          }),
        },
        operator: {
          compact: async (request: { mode: string }) => {
            if (request.mode === 'apply') applies++
            return {
              outcome: 'preview',
              candidateCount: 2,
              candidateEventIds: ['event-1', 'event-2'],
              archiveByteEstimate: 512,
              warnings: [],
            }
          },
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    const preview = await handleMemoryCommandBlocks(
      'compact-memory --older-than-days 60 --max-events 500',
      deps,
    )
    if (preview.state !== 'report') throw new Error('expected preview report')
    const apply = preview.insertCommands![0]!.command.replace('/memory ', '')
    expect(apply).toContain('--preview-token')
    sourceCount++
    const expired = await handleMemoryCommandBlocks(apply, deps)
    if (expired.state !== 'report') throw new Error('expected expired report')
    expect(expired.lines.join('\n')).toContain('preview expired')
    expect(expired.lines.join('\n')).toContain('No archive was written')
    expect(applies).toBe(0)
  })
  test('canonical inspection reaches event 101 and exposes its retained detail', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    const events = Array.from({ length: 150 }, (_, index) =>
      makeCompactEnvelope(
        `event-${index + 1}`,
        index + 1,
        `observation-${index + 1}`,
      ),
    )
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        projectId: 'project-1',
        repository: {
          export: async () => ({
            outcome: 'page',
            events,
            nextAfterEventId: null,
          }),
        },
        operator: {},
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    const page = await handleMemoryCommandBlocks('inspect --page 2', deps)
    if (page.state !== 'report') throw new Error('expected report')
    expect(page.lines.join('\n')).toContain('150 canonical events')
    expect(page.lines.join('\n')).toContain('#101 event-101')
    expect(page.lines.join('\n')).not.toContain('#100 event-100')
    const detail = await handleMemoryCommandBlocks('inspect event-101', deps)
    if (detail.state !== 'report') throw new Error('expected report')
    expect(detail.lines.join('\n')).toContain(
      'Canonical observation detail observation-101',
    )
  })
  test('degraded query warns even with no reread requirements', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        projectId: 'project-1',
        repository: {
          query: async () => ({
            outcome: 'result',
            result: {
              matchedTasks: [],
              verifiedKnowledge: [],
              reusableDiscovery: [],
              rereadRequired: [],
              historicalContext: [],
              degradation: {
                state: 'partial',
                reasons: [{ detail: 'Only a retained subset is available' }],
              },
            },
          }),
        },
        operator: {},
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    const result = await handleMemoryCommandBlocks('query work', deps)
    if (result.state !== 'report') throw new Error('expected report')
    expect(result.tone).toBe('warning')
    expect(result.lines.join('\n')).toContain('Only a retained subset')
  })
  function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
    if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>).sort(
        ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
      )
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
    }
    return JSON.stringify(value) ?? 'null'
  }

  function makeCompactEnvelope(
    eventId: string,
    sequence: number,
    observationId: string,
  ) {
    return MemoryEventEnvelopeSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'observation.recorded',
      eventId,
      projectId: 'project-1',
      sessionId: 'session-1',
      sequence,
      occurredAt: '2025-01-01T00:00:00.000Z',
      payload: {
        payloadSchemaVersion: 1,
        observation: {
          observationId,
          taskId: 'task-1',
          kind: 'discovery',
          summary: `Canonical observation ${observationId}`,
          detail: `Canonical observation detail ${observationId}`,
          confidence: 1,
          selectors: [],
          evidence: [],
          tags: [],
          observedAt: '2025-01-01T00:00:00.000Z',
        },
      },
    })
  }

  function makeForgottenEnvelope(
    eventId: string,
    sequence: number,
    observationIds: string[],
  ) {
    return MemoryEventEnvelopeSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'claim.forgotten',
      eventId,
      projectId: 'project-1',
      sessionId: 'session-1',
      sequence,
      occurredAt: '2025-01-01T00:00:00.000Z',
      payload: {
        payloadSchemaVersion: 1,
        observationIds,
        reason: 'user-request',
        requestedBy: 'test',
        evidenceDisposition: 'retain-artifacts',
      },
    })
  }

  function collectArchiveFiles(root: string): string[] {
    const dir = join(root, '.openbuff', 'memory', 'archive')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .map((entry) => join(dir, entry))
      .filter((path) => path.endsWith('.jsonl'))
  }

  test.each([
    ['compact-memory', 30, 1000],
    ['compact-memory --older-than-days 60 --max-events 500', 60, 500],
    ['compact-memory --older-than 45 --max-events 7', 45, 7],
  ] as const)(
    'preview %s retains its options in the apply shortcut without writes',
    async (command, olderThanDays, maxEvents) => {
      const root = mkdtempSync(join(tmpdir(), 'memory-compact-preview-'))
      const { deps } = createDeps({ memory: makeMemory() })
      deps.getRootDir = () => root
      const compactCalls: Array<Record<string, unknown>> = []
      deps.getMemoryV2 = async () =>
        ({
          status: 'available',
          requestedAuthority: 'shadow-v2',
          effectiveAuthority: 'shadow-v2',
          projectId: 'project-1',
          operator: {
            compact: async (request: Record<string, unknown>) => {
              compactCalls.push(request)
              return {
                outcome: 'preview',
                candidateEventIds: [
                  'observation-event-1',
                  'observation-event-2',
                ],
                candidateCount: 2,
                archiveByteEstimate: 512,
                warnings: ['preview-warning'],
              }
            },
          },
          repository: {
            export: async () => ({
              outcome: 'page',
              events: [],
              nextAfterEventId: null,
            }),
          },
          release: async () => {},
        }) as unknown as Awaited<
          ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
        >

      const block = await handleMemoryCommandBlocks(command, deps)

      if (block.state !== 'report') throw new Error('expected report')
      expect(block.tone).toBe('secondary')
      const text = block.lines.join('\n')
      expect(text).toContain('Candidates')
      expect(text).toContain('Archive estimate')
      expect(text).toContain('Warnings')
      expect(text).toContain('Preview only')
      expect(block.insertCommands?.[0]?.command).toContain('--apply')
      expect(block.insertCommands?.[0]?.command).toContain('--confirm')
      expect(compactCalls).toHaveLength(1)
      expect(compactCalls[0]?.['mode']).toBe('preview')
      expect(compactCalls[0]?.['olderThanDays']).toBe(olderThanDays)
      expect(compactCalls[0]?.['maxEvents']).toBe(maxEvents)
      const applyCommand = block.insertCommands![0]!.command
      // Reparse the offered command as another preview: no mutation is needed
      // to verify that the chosen age/count survive the UI shortcut boundary.
      await handleMemoryCommandBlocks(
        applyCommand
          .replace('/memory ', '')
          .replace(' --apply', '')
          .replace(' --confirm', ''),
        deps,
      )
      expect(compactCalls[1]?.['olderThanDays']).toBe(olderThanDays)
      expect(compactCalls[1]?.['maxEvents']).toBe(maxEvents)
      expect(collectArchiveFiles(root)).toHaveLength(0)
    },
  )

  test('--apply without --confirm returns usage error without calling compact', async () => {
    const { deps } = createDeps({ memory: makeMemory() })
    let compacts = 0
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {
          compact: async () => {
            compacts++
            return {
              outcome: 'preview',
              candidateEventIds: [],
              candidateCount: 0,
              archiveByteEstimate: 0,
              warnings: [],
            }
          },
        },
        repository: {
          export: async () => ({
            outcome: 'page',
            events: [],
            nextAfterEventId: null,
          }),
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const block = await handleMemoryCommandBlocks(
      'compact-memory --apply',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    expect(block.lines.join('\n')).toMatch(/usage|--confirm/i)
    expect(compacts).toBe(0)
  })

  test('invalid compact options return usage error without calling compact', async () => {
    for (const command of [
      'compact-memory --older-than-days 0',
      'compact-memory --max-events 20000',
    ]) {
      const { deps } = createDeps({ memory: makeMemory() })
      let compacts = 0
      deps.getMemoryV2 = async () =>
        ({
          status: 'available',
          requestedAuthority: 'shadow-v2',
          effectiveAuthority: 'shadow-v2',
          projectId: 'project-1',
          operator: {
            compact: async () => {
              compacts++
              return {
                outcome: 'preview',
                candidateEventIds: [],
                candidateCount: 0,
                archiveByteEstimate: 0,
                warnings: [],
              }
            },
          },
          repository: {
            export: async () => ({
              outcome: 'page',
              events: [],
              nextAfterEventId: null,
            }),
          },
          release: async () => {},
        }) as unknown as Awaited<
          ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
        >

      const block = await handleMemoryCommandBlocks(command, deps)

      if (block.state !== 'report')
        throw new Error(`expected report for ${command}`)
      expect(block.tone).toBe('error')
      expect(block.lines.join('\n')).toMatch(/usage/i)
      expect(compacts).toBe(0)
    }
  })

  test('apply success writes canonical archive and reports success', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-compact-apply-'))
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getRootDir = () => root
    const first = makeCompactEnvelope('observation-event-1', 1, 'observation-1')
    const second = makeCompactEnvelope(
      'observation-event-2',
      2,
      'observation-2',
    )
    // The apply batch is recomputed from the canonical inventory, so the
    // fixture needs a retracted (forgotten) observation group to be eligible.
    const forgotten = makeForgottenEnvelope('forgotten-event-3', 3, [
      'observation-1',
      'observation-2',
    ])
    // Small sorted-keys helper mirroring CLI jsonl serialization.
    const expectedLines = [first, second, forgotten].map((event) =>
      stableJson(event),
    )
    const expectedHash =
      'sha256:' +
      createHash('sha256').update(stableJson(expectedLines)).digest('hex')
    const fileName = 'archive-' + expectedHash.slice(7, 71) + '.jsonl'
    const compactCalls: Array<Record<string, unknown>> = []
    let releases = 0
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {
          compact: async (request: Record<string, unknown>) => {
            compactCalls.push(request)
            if (request?.['mode'] === 'preview') {
              return {
                outcome: 'preview',
                candidateEventIds: [
                  'observation-event-1',
                  'observation-event-2',
                  'forgotten-event-3',
                ],
                candidateCount: 3,
                archiveByteEstimate: 512,
                warnings: [],
              }
            }
            return {
              outcome: 'applied',
              archivedEventIds: [
                'observation-event-1',
                'observation-event-2',
                'forgotten-event-3',
              ],
              archivePath: '.openbuff/memory/archive/' + fileName,
              archiveHash: expectedHash,
              beforeCount: 3,
              afterCount: 1,
              beforeBytes: 1024,
              afterBytes: 512,
              warnings: [],
            }
          },
        },
        repository: {
          export: async () => ({
            outcome: 'page',
            events: [first, second, forgotten],
            nextAfterEventId: null,
          }),
        },
        release: async () => {
          releases++
        },
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const block = await handleMemoryCommandBlocks(
      'compact-memory --apply --confirm',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('success')
    const text = block.lines.join('\n')
    expect(text).toContain('Archive file')
    expect(compactCalls.length).toBeGreaterThanOrEqual(2)
    expect(compactCalls[0]?.['mode']).toBe('preview')
    expect(compactCalls.at(-1)?.['mode']).toBe('apply')
    const files = collectArchiveFiles(root)
    expect(files).toHaveLength(1)
    // The local mirror file must be the canonical full 64-hex digest filename
    // the SDK's claim.archived references (suffix check must succeed).
    expect(files[0]!.endsWith(fileName)).toBe(true)
    // INV7: the archive jsonl is owner-only 0600.
    expect(statSync(files[0]!).mode & 0o777).toBe(0o600)
    const content = readFileSync(files[0]!, 'utf8')
    const lines = content.split('\n').filter(Boolean)
    expect(lines).toHaveLength(expectedLines.length)
    expect(lines).toEqual(expectedLines)
    for (const line of lines) {
      const parsed = MemoryEventEnvelopeSchema.parse(JSON.parse(line))
      expect(parsed.projectId as string).toBe('project-1')
    }
    expect(releases).toBe(1)
  })

  test('apply mismatch warns and names both hashes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-compact-mismatch-'))
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getRootDir = () => root
    const first = makeCompactEnvelope('observation-event-1', 1, 'observation-1')
    const second = makeCompactEnvelope(
      'observation-event-2',
      2,
      'observation-2',
    )
    const forgotten = makeForgottenEnvelope('forgotten-event-3', 3, [
      'observation-1',
      'observation-2',
    ])
    const fakeHash =
      'sha256:0000000000000000000000000000000000000000000000000000000000000000'
    const fakePath = join(root, 'mismatch-archive.jsonl')
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {
          compact: async (request: Record<string, unknown>) => {
            if (request?.['mode'] === 'preview') {
              return {
                outcome: 'preview',
                candidateEventIds: [
                  'observation-event-1',
                  'observation-event-2',
                  'forgotten-event-3',
                ],
                candidateCount: 3,
                archiveByteEstimate: 512,
                warnings: [],
              }
            }
            return {
              outcome: 'applied',
              archivedEventIds: [
                'observation-event-1',
                'observation-event-2',
                'forgotten-event-3',
              ],
              archivePath: fakePath,
              archiveHash: fakeHash,
              beforeCount: 3,
              afterCount: 1,
              beforeBytes: 1024,
              afterBytes: 512,
              warnings: [],
            }
          },
        },
        repository: {
          export: async () => ({
            outcome: 'page',
            events: [first, second, forgotten],
            nextAfterEventId: null,
          }),
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const block = await handleMemoryCommandBlocks(
      'compact-memory --apply --confirm',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('warning')
    const text = block.lines.join('\n')
    expect(text).toContain('Mismatch')
    expect(text).toContain(fakeHash)
    // Both hashes are named: the returned fake hash and the CLI-computed one.
    const hashes = text.match(/sha256:[0-9a-f]+/gi) ?? []
    expect(hashes.length).toBeGreaterThanOrEqual(2)
    expect(hashes).toContain(fakeHash)
  })

  test('apply no-op when preview reports zero candidates', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-compact-noop-'))
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getRootDir = () => root
    const compactCalls: Array<Record<string, unknown>> = []
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {
          compact: async (request: Record<string, unknown>) => {
            compactCalls.push(request)
            return {
              outcome: 'preview',
              candidateEventIds: [],
              candidateCount: 0,
              archiveByteEstimate: 0,
              warnings: [],
            }
          },
        },
        repository: {
          export: async () => ({
            outcome: 'page',
            events: [],
            nextAfterEventId: null,
          }),
        },
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >

    const block = await handleMemoryCommandBlocks(
      'compact-memory --apply --confirm',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('secondary')
    expect(block.lines.join('\n')).toContain('Outcome: no-op.')
    expect(block.lines.join('\n')).toContain(
      'No compaction candidates are eligible for archival.',
    )
    expect(compactCalls).toHaveLength(1)
    expect(compactCalls[0]?.['mode']).toBe('preview')
    expect(collectArchiveFiles(root)).toHaveLength(0)
  })
})

describe('/memory blocks playbooks', () => {
  const NOW = Date.now()
  const DAY_MS = 24 * 60 * 60 * 1000

  function makePlaybookRow(overrides: {
    playbookId: string
    title: string
    /** Lets an existing-row fixture carry a proposal's exact trigger. */
    trigger?: PlaybookTrigger
    enforcement?: 'block' | 'warn' | 'inject-only'
    status?: 'candidate' | 'active' | 'verified' | 'retired'
    counters?: Partial<PlaybookCounters>
    createdAt?: number
    expiresAt?: number
  }): MemoryPlaybook {
    // The trigger override flows into the row AND its triggerSignature, so
    // a fixture row and the proposal it collides with hash identically —
    // no second fixture shape is needed for the same-signature find().
    const trigger: PlaybookTrigger = overrides.trigger ?? {
      tool: 'run_terminal_command',
      requireEvidence: [],
    }
    return MemoryPlaybookSchema.parse({
      schemaVersion: 1,
      playbookId: overrides.playbookId,
      workspaceId: 'project-1',
      title: overrides.title,
      instruction: `Instruction for ${overrides.title}`,
      trigger,
      scope: { repos: [] },
      status: overrides.status ?? 'active',
      enforcement: overrides.enforcement ?? 'warn',
      counters: {
        fired: 0,
        blocked: 0,
        compliedAfterBlock: 0,
        falsePositives: 0,
        bypassed: 0,
        ...overrides.counters,
      },
      provenance: {
        origin: 'repository',
        recordedBy: 'test',
        sourceEventIds: [],
        metadata: {},
      },
      triggerSignature: computeTriggerSignature(trigger, { repos: [] }),
      ...(overrides.expiresAt !== undefined
        ? { expiresAt: overrides.expiresAt }
        : {}),
      createdAt: overrides.createdAt ?? NOW - 60_000,
      updatedAt: NOW - 60_000,
    })
  }

  /** One row per lifecycle branch plus a row that yields no action. */
  function makeLifecycleRows(): MemoryPlaybook[] {
    return [
      makePlaybookRow({
        playbookId: 'pb-promote',
        title: 'Shadow candidate rule',
        enforcement: 'inject-only',
        counters: { fired: 8, lastFiredAt: NOW - 60_000 },
      }),
      makePlaybookRow({
        playbookId: 'pb-verify',
        title: 'Enforced effective rule',
        counters: { fired: 10, blocked: 3, compliedAfterBlock: 3 },
      }),
      makePlaybookRow({
        playbookId: 'pb-noise',
        title: 'Noisy rule',
        counters: { fired: 4, falsePositives: 2 },
      }),
      makePlaybookRow({
        playbookId: 'pb-dud',
        title: 'Stale shadow rule',
        enforcement: 'inject-only',
        createdAt: NOW - 31 * DAY_MS,
        counters: { fired: 1 },
      }),
      makePlaybookRow({
        playbookId: 'pb-quiet',
        title: 'Quiet healthy rule',
        counters: { fired: 2 },
      }),
    ]
  }

  function playbookRepository(rows: MemoryPlaybook[]) {
    const statusCalls: Array<{ playbookId: string; status: string }> = []
    const upsertCalls: Array<Record<string, unknown>> = []
    const repository = {
      listAllPlaybooks: async () => rows,
      setPlaybookStatus: async (playbookId: string, status: string) => {
        statusCalls.push({ playbookId, status })
      },
      upsertPlaybookByTriggerSignature: async (input: unknown) => {
        upsertCalls.push(input as Record<string, unknown>)
        return rows[0]
      },
    }
    return { repository, statusCalls, upsertCalls }
  }

  function playbooksDeps(
    repository: unknown,
  ): ReturnType<typeof createDeps>['deps'] {
    const { deps } = createDeps({ memory: makeMemory() })
    deps.getMemoryV2 = async () =>
      ({
        status: 'available',
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'shadow-v2',
        projectId: 'project-1',
        operator: {},
        repository,
        release: async () => {},
      }) as unknown as Awaited<
        ReturnType<NonNullable<MemoryCommandDeps['getMemoryV2']>>
      >
    return deps
  }

  async function applyReviewedPlaybooks(deps: MemoryCommandDeps) {
    const preview = await handleMemoryCommandBlocks('playbooks', deps)
    if (preview.state !== 'report' || !preview.insertCommands?.[0]) throw new Error('Missing apply command')
    return handleMemoryCommandBlocks(preview.insertCommands[0].command.slice('/memory '.length), deps)
  }

  test('playbooks refuses missing or stale review revisions', async () => {
    const { repository, statusCalls, upsertCalls } = playbookRepository(makeLifecycleRows())
    for (const command of ['playbooks --apply', 'playbooks --apply --review-revision stale']) {
      const result = await handleMemoryCommandBlocks(command, playbooksDeps(repository))
      expect(result).toMatchObject({state:'report',tone:'error'})
    }
    expect(statusCalls).toHaveLength(0)
    expect(upsertCalls).toHaveLength(0)
  })

  test('playbooks previews rows and proposed transitions without writes', async () => {
    const rows = makeLifecycleRows()
    const { repository, statusCalls, upsertCalls } = playbookRepository(rows)
    const deps = playbooksDeps(repository)

    const block = await handleMemoryCommandBlocks('playbooks', deps)

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('secondary')
    const text = block.lines.join('\n')
    expect(text).toContain('Playbooks: 5 total.')
    expect(text).toContain(
      '- [active/inject-only] Shadow candidate rule — fired 8, blocked 0, complied 0, FP 0, bypassed 0, last fired',
    )
    expect(text).toContain('Proposed lifecycle transitions:')
    // The reason is the evaluator's canonical promote sentence (pinned in
    // playbook-lifecycle.test.ts); the fixture fired 60s ago, so the computed
    // last-fired distance is 0d.
    expect(text).toContain(
      'Promote Shadow candidate rule → active/warn (Shadow rule fired 8 times with zero false positives, last fired 0d ago; promote to warn enforcement.)',
    )
    expect(text).toContain('Verify Enforced effective rule → verified')
    expect(text).toContain('Retire Noisy rule → retired/noise')
    expect(text).toContain('Retire Stale shadow rule → retired/dud')
    expect(text).not.toContain('Quiet healthy rule →')
    expect(text).not.toContain('No lifecycle transitions proposed.')
    expect(
      block.lines.filter((line) => /^- (Promote|Verify|Retire) /.test(line)),
    ).toHaveLength(4)
    expect(block.insertCommands).toEqual([
      { label: 'Insert apply command', command: expect.stringMatching(/^\/memory playbooks --review-revision [a-f0-9]{16} --apply$/) },
    ])
    // Dry-run default: no writes at all.
    expect(statusCalls).toHaveLength(0)
    expect(upsertCalls).toHaveLength(0)
  })

  test('playbooks --apply performs the proposed transitions', async () => {
    const rows = makeLifecycleRows()
    const promote = rows[0]!
    const { repository, statusCalls, upsertCalls } = playbookRepository(rows)
    const deps = playbooksDeps(repository)

    const block = await applyReviewedPlaybooks(deps)

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('success')
    const text = block.lines.join('\n')
    expect(text).toContain('Outcome: applied.')
    expect(text).toContain(
      'Applied: Promote Shadow candidate rule → active/warn',
    )
    // Verify/retire actions go through setPlaybookStatus, in the evaluator's
    // deterministic action order (code-point sort by playbookId: dud, noise,
    // promote, verify — the promote goes through the upsert instead).
    expect(statusCalls).toEqual([
      { playbookId: 'pb-dud', status: 'retired' },
      { playbookId: 'pb-noise', status: 'retired' },
      { playbookId: 'pb-verify', status: 'verified' },
    ])
    // The promote goes through the signature upsert — enforcement flips to
    // 'warn' (never 'block') and the row's current contents are passed
    // verbatim so operator edits are preserved.
    expect(upsertCalls).toHaveLength(1)
    expect(upsertCalls[0]).toMatchObject({
      workspaceId: 'project-1',
      title: promote.title,
      instruction: promote.instruction,
      trigger: promote.trigger,
      scope: promote.scope,
      provenance: promote.provenance,
      status: 'active',
      enforcement: 'warn',
    })
    expect(block.insertCommands).toBeUndefined()
  })

  test('playbooks --apply preserves an expiring row expiry in the promote upsert', async () => {
    const expiresAt = NOW + 7 * DAY_MS
    // A single expiring shadow candidate whose counters earn the promote, so
    // the promote upsert is the batch's only write.
    const rows = [
      makePlaybookRow({
        playbookId: 'pb-promote',
        title: 'Expiring shadow candidate rule',
        enforcement: 'inject-only',
        counters: { fired: 8, lastFiredAt: NOW - 60_000 },
        expiresAt,
      }),
    ]
    const { repository, statusCalls, upsertCalls } = playbookRepository(rows)
    const deps = playbooksDeps(repository)

    const block = await applyReviewedPlaybooks(deps)

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('success')
    expect(block.lines.join('\n')).toContain('Outcome: applied.')
    // The promote upsert forwards the row's CURRENT expiry verbatim: the
    // repository's UPDATE binds expires_at unconditionally, so a promote
    // that dropped the field would silently clear the operator-set expiry
    // while flipping enforcement to 'warn'.
    expect(upsertCalls).toHaveLength(1)
    expect(upsertCalls[0]).toMatchObject({
      workspaceId: 'project-1',
      title: 'Expiring shadow candidate rule',
      status: 'active',
      enforcement: 'warn',
      expiresAt,
    })
    expect(statusCalls).toHaveLength(0)
  })

  test('playbooks bounds shown transitions and apply performs exactly the shown batch', async () => {
    // 62 promote-eligible rows exceed both render bounds while report()
    // caps at 100 lines: the preview must count what it hides, and --apply
    // must perform exactly the batch the preview showed.
    const rows = Array.from({ length: 62 }, (_, index) =>
      makePlaybookRow({
        playbookId: `pb-promote-${String(index).padStart(2, '0')}`,
        title: `Shadow candidate ${index}`,
        enforcement: 'inject-only',
        counters: { fired: 8, lastFiredAt: NOW - 60_000 },
      }),
    )
    const { repository, statusCalls, upsertCalls } = playbookRepository(rows)
    const deps = playbooksDeps(repository)

    const preview = await handleMemoryCommandBlocks('playbooks', deps)

    if (preview.state !== 'report') throw new Error('expected report')
    expect(preview.tone).toBe('secondary')
    const previewText = preview.lines.join('\n')
    expect(previewText).toContain('Playbooks: 62 total.')
    expect(previewText).toContain('Showing the first 30 of 62 playbooks.')
    expect(previewText).toContain(
      'Showing the first 60 of 62 proposed transitions; --apply performs the shown batch.',
    )
    expect(
      preview.lines.filter((line) => /^- (Promote|Verify|Retire) /.test(line)),
    ).toHaveLength(60)
    // The hidden tail is truly hidden — counted, never silently rendered.
    expect(previewText).not.toContain('Shadow candidate 60')
    expect(previewText).not.toContain('Shadow candidate 61')
    // Worst case stays under report()'s 100-line cap:
    // 1 total + 30 rows + 1 rows-overflow + 1 header + 60 transitions + 1 overflow.
    expect(preview.lines).toHaveLength(94)

    const applied = await applyReviewedPlaybooks(deps)

    if (applied.state !== 'report') throw new Error('expected report')
    expect(applied.tone).toBe('success')
    const appliedText = applied.lines.join('\n')
    expect(appliedText).toContain('Outcome: applied.')
    expect(appliedText).toContain(
      '2 more proposed transitions remain; re-run /memory playbooks to review the next batch.',
    )
    expect(appliedText).not.toContain('Shadow candidate 60')
    // 1 Outcome + 60 Applied lines + 1 remainder — under report()'s cap.
    expect(applied.lines).toHaveLength(62)
    // Apply performs exactly the shown batch — the first 60 promote-eligible
    // rows in the evaluator's deterministic playbookId code-point order.
    expect(upsertCalls).toHaveLength(60)
    expect(statusCalls).toHaveLength(0)
    expect(upsertCalls[0]).toMatchObject({ title: 'Shadow candidate 0' })
    expect(upsertCalls[59]).toMatchObject({ title: 'Shadow candidate 59' })
  })

  test('playbooks reports a clean error when the operator read is absent', async () => {
    const deps = playbooksDeps({})

    const block = await handleMemoryCommandBlocks('playbooks', deps)

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    const text = block.lines.join('\n')
    expect(text).toContain('not available')
    expect(text).not.toMatch(/undefined|TypeError|cannot read/i)
  })

  test('playbooks --apply reports a clean error when writers are absent', async () => {
    const rows = makeLifecycleRows()
    // The operator read exists but neither writer does: apply mode must fail
    // closed before any write is attempted.
    const deps = playbooksDeps({
      listAllPlaybooks: async () => rows,
    })

    const block = await applyReviewedPlaybooks(deps)

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    const text = block.lines.join('\n')
    expect(text).toContain('not available')
    expect(text).not.toMatch(/undefined|TypeError|cannot read/i)
  })

  test('playbooks on an empty store reports no transitions and no apply affordance', async () => {
    const { repository, statusCalls, upsertCalls } = playbookRepository([])
    const deps = playbooksDeps(repository)

    const block = await handleMemoryCommandBlocks('playbooks', deps)

    if (block.state !== 'report') throw new Error('expected report')
    const text = block.lines.join('\n')
    expect(text).toContain('Playbooks: 0 total.')
    expect(text).toContain('No lifecycle transitions proposed.')
    expect(block.insertCommands).toBeUndefined()
    expect(statusCalls).toHaveLength(0)
    expect(upsertCalls).toHaveLength(0)
  })

  // ---------------------------------------------------------------------
  // `playbooks propose` — the Phase-4 candidate authoring path. Candidates
  // ride the inject-only shadow channel (status 'active', enforcement
  // 'inject-only'), so authoring can never enforce; promotion to 'warn' is
  // the lifecycle evaluator's job, never this verb's.
  // ---------------------------------------------------------------------

  const PROPOSAL = {
    title: 'Verify CI before push',
    instruction:
      'Run the local CI check in a separate command before the first push.',
    // requireEvidence is required by PlaybookTriggerSchema (a candidate
    // with no evidence requirements carries an empty array), and the two
    // literals need const assertions so the trigger satisfies the schema's
    // literal union types at the computeTriggerSignature call sites below.
    trigger: {
      tool: 'run_terminal_command' as const,
      terminalAction: 'git-push' as const,
      requireEvidence: [],
    },
  }

  /** playbooksDeps plus a real mkdtemp root so the proposal file is contained. */
  function proposeDeps(
    repository: unknown,
    root: string,
  ): ReturnType<typeof createDeps>['deps'] {
    const deps = playbooksDeps(repository)
    deps.getRootDir = () => root
    return deps
  }

  function writeProposal(root: string, name: string, body: unknown): void {
    writeFileSync(
      join(root, name),
      typeof body === 'string' ? body : JSON.stringify(body),
    )
  }

  test('propose previews the shadow candidate without writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-preview-'))
    writeProposal(root, 'proposal.json', PROPOSAL)
    const { repository, upsertCalls } = playbookRepository([])
    const deps = proposeDeps(repository, root)

    const block = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('secondary')
    const text = block.lines.join('\n')
    expect(text).toContain(`Proposal: ${PROPOSAL.title}.`)
    expect(text).toContain('Trigger: run_terminal_command git-push.')
    expect(text).toContain('Scope: repos 0.')
    expect(text).toContain('Expires at: (none).')
    expect(text).toContain('Would create: active/inject-only shadow candidate')
    expect(text).toContain(
      `signature ${computeTriggerSignature(PROPOSAL.trigger, { repos: [] })}`,
    )
    // Fresh creation: the existing-rule framing and delta lines appear only
    // when a same-signature row is found.
    expect(text).not.toContain('Existing rule found')
    expect(text).not.toContain('Would update the existing rule')
    expect(text).toContain('Preview only; no writes were performed.')
    expect(block.insertCommands?.[0]?.command).toBe(
      '/memory playbooks propose proposal.json --apply',
    )
    expect(block.insertCommands?.[0]?.command).toContain('--apply')
    // Dry-run default: no writes at all.
    expect(upsertCalls).toHaveLength(0)
  })

  test('propose --apply creates an active/inject-only shadow candidate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-apply-'))
    writeProposal(root, 'proposal.json', PROPOSAL)
    const { repository, upsertCalls } = playbookRepository([])
    const deps = proposeDeps(repository, root)

    const block = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json --apply',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('success')
    const text = block.lines.join('\n')
    expect(text).toContain('Outcome: applied.')
    expect(text).toContain(
      `Created candidate: ${PROPOSAL.title} (active/inject-only — shadow channel).`,
    )
    // The preservation-only line is gone: a fresh create has no existing
    // rule to preserve, and a same-signature refresh reports the concrete
    // delta instead (see the existing-rule tests below).
    expect(text).not.toContain('refreshed in place')
    expect(upsertCalls).toHaveLength(1)
    expect(upsertCalls[0]).toMatchObject({
      workspaceId: 'project-1',
      title: PROPOSAL.title,
      instruction: PROPOSAL.instruction,
      status: 'active',
      enforcement: 'inject-only',
      provenance: { origin: 'user', recordedBy: 'memory-cli' },
    })
    // A proposal without an expiry must not carry an expiresAt key at all:
    // the store binds expires_at unconditionally from this field.
    expect('expiresAt' in (upsertCalls[0] ?? {})).toBe(false)
    expect(block.insertCommands).toBeUndefined()
  })

  test('propose --apply forwards an explicit expiry through the upsert', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-expiry-'))
    const expiresAt = NOW + 7 * DAY_MS
    writeProposal(root, 'proposal.json', { ...PROPOSAL, expiresAt })
    const { repository, upsertCalls } = playbookRepository([])
    const deps = proposeDeps(repository, root)

    const block = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json --apply',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('success')
    expect(upsertCalls).toHaveLength(1)
    expect(upsertCalls[0]).toMatchObject({
      status: 'active',
      enforcement: 'inject-only',
      expiresAt,
    })
  })

  test('propose surfaces the existing same-signature delta and preserves the row expiry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-existing-'))
    writeProposal(root, 'proposal.json', PROPOSAL)
    const expiresAt = NOW + 7 * DAY_MS
    const signature = computeTriggerSignature(PROPOSAL.trigger, { repos: [] })
    // A lifecycle-promoted (warn) rule carrying the proposal's exact trigger
    // and an operator-set expiry: re-proposing it must never silently clear
    // the expiry or demote warn → inject-only without surfacing the delta.
    const rows = [
      makePlaybookRow({
        playbookId: 'pb-existing',
        title: 'Existing promoted rule',
        trigger: PROPOSAL.trigger,
        enforcement: 'warn',
        counters: { fired: 5, lastFiredAt: NOW - 60_000 },
        expiresAt,
      }),
    ]
    const { repository, statusCalls, upsertCalls } = playbookRepository(rows)
    const deps = proposeDeps(repository, root)

    const preview = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json',
      deps,
    )

    if (preview.state !== 'report') throw new Error('expected report')
    expect(preview.tone).toBe('secondary')
    const previewText = preview.lines.join('\n')
    expect(previewText).toContain(
      `Existing rule found: "Existing promoted rule" (active/warn, expires at ${expiresAt}).`,
    )
    expect(previewText).toContain(
      'Enforcement: warn → inject-only (shadow channel).',
    )
    expect(previewText).toContain(
      `Expiry: ${expiresAt} preserved from the existing rule.`,
    )
    expect(previewText).toContain(
      `Would update the existing rule (signature ${signature}): warn → inject-only (shadow channel); ${expiresAt} preserved from the existing rule.`,
    )
    // The proposal-state lines render the EFFECTIVE state: the proposal
    // omits an expiry, so the preview shows the preserved one a write keeps.
    expect(previewText).toContain(`Expires at: ${expiresAt} epoch ms.`)
    expect(previewText).not.toContain('Would create:')
    expect(previewText).toContain('Preview only; no writes were performed.')
    // Dry-run default: no writes at all.
    expect(upsertCalls).toHaveLength(0)
    expect(statusCalls).toHaveLength(0)

    const applied = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json --apply',
      deps,
    )

    if (applied.state !== 'report') throw new Error('expected report')
    expect(applied.tone).toBe('success')
    const appliedText = applied.lines.join('\n')
    expect(appliedText).toContain('Outcome: applied.')
    expect(appliedText).toContain(
      `Updated existing rule "Existing promoted rule" (signature ${signature}).`,
    )
    expect(appliedText).toContain(
      'Enforcement: warn → inject-only (shadow channel).',
    )
    expect(appliedText).toContain(
      `Expiry: ${expiresAt} preserved from the existing rule.`,
    )
    expect(appliedText).toContain(
      'Id, createdAt, and counters are preserved; row contents are refreshed from the proposal.',
    )
    expect(appliedText).not.toContain('Created candidate:')
    // The upsert forwards the EXISTING row's expiry — the proposal omits
    // one, and the store binds expires_at unconditionally — while still
    // riding the inject-only shadow channel.
    expect(upsertCalls).toHaveLength(1)
    expect(upsertCalls[0]).toMatchObject({
      workspaceId: 'project-1',
      status: 'active',
      enforcement: 'inject-only',
      expiresAt,
    })
  })

  test('propose surfaces a newly-set expiry delta and forwards the proposed expiry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-new-expiry-'))
    const expiresAt = NOW + 14 * DAY_MS
    writeProposal(root, 'proposal.json', { ...PROPOSAL, expiresAt })
    const signature = computeTriggerSignature(PROPOSAL.trigger, { repos: [] })
    // An existing same-signature rule with NO expiry: an explicit proposal
    // expiry is honored as intent and the delta names the change.
    const rows = [
      makePlaybookRow({
        playbookId: 'pb-existing',
        title: 'Existing unexpired rule',
        trigger: PROPOSAL.trigger,
        enforcement: 'inject-only',
        counters: { fired: 2 },
      }),
    ]
    const { repository, upsertCalls } = playbookRepository(rows)
    const deps = proposeDeps(repository, root)

    const preview = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json',
      deps,
    )

    if (preview.state !== 'report') throw new Error('expected report')
    const previewText = preview.lines.join('\n')
    expect(previewText).toContain(
      'Existing rule found: "Existing unexpired rule" (active/inject-only).',
    )
    expect(previewText).toContain(`Expiry: newly set to ${expiresAt}.`)
    expect(previewText).toContain(
      `Would update the existing rule (signature ${signature}): newly set to ${expiresAt}.`,
    )
    // Already active/inject-only with no prior expiry: no enforcement or
    // status delta is invented — only the expiry change is enumerated.
    expect(previewText).not.toContain('Enforcement:')
    expect(previewText).not.toContain('Status:')

    const applied = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json --apply',
      deps,
    )

    if (applied.state !== 'report') throw new Error('expected report')
    const appliedText = applied.lines.join('\n')
    expect(appliedText).toContain('Outcome: applied.')
    expect(appliedText).toContain(`Expiry: newly set to ${expiresAt}.`)
    expect(appliedText).toContain(
      'Id, createdAt, and counters are preserved; row contents are refreshed from the proposal.',
    )
    // The upsert carries the PROPOSAL's expiry — explicit intent wins.
    expect(upsertCalls).toHaveLength(1)
    expect(upsertCalls[0]).toMatchObject({
      status: 'active',
      enforcement: 'inject-only',
      expiresAt,
    })
  })

  test('propose surfaces a status change in the existing-rule delta', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-status-'))
    writeProposal(root, 'proposal.json', PROPOSAL)
    const signature = computeTriggerSignature(PROPOSAL.trigger, { repos: [] })
    const rows = [
      makePlaybookRow({
        playbookId: 'pb-retired',
        title: 'Retired shadow rule',
        trigger: PROPOSAL.trigger,
        status: 'retired',
        enforcement: 'inject-only',
      }),
    ]
    const { repository, upsertCalls } = playbookRepository(rows)
    const deps = proposeDeps(repository, root)

    const preview = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json',
      deps,
    )

    if (preview.state !== 'report') throw new Error('expected report')
    const text = preview.lines.join('\n')
    expect(text).toContain(
      'Existing rule found: "Retired shadow rule" (retired/inject-only).',
    )
    expect(text).toContain('Status: retired → active.')
    expect(text).toContain(
      `Would update the existing rule (signature ${signature}): retired → active.`,
    )
    expect(upsertCalls).toHaveLength(0)
  })

  test('propose refreshes an identical existing rule without inventing a delta', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-no-delta-'))
    writeProposal(root, 'proposal.json', PROPOSAL)
    const signature = computeTriggerSignature(PROPOSAL.trigger, { repos: [] })
    const rows = [
      makePlaybookRow({
        playbookId: 'pb-same',
        title: 'Existing shadow rule',
        trigger: PROPOSAL.trigger,
        enforcement: 'inject-only',
      }),
    ]
    const { repository, upsertCalls } = playbookRepository(rows)
    const deps = proposeDeps(repository, root)

    const preview = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json',
      deps,
    )

    if (preview.state !== 'report') throw new Error('expected report')
    const text = preview.lines.join('\n')
    expect(text).toContain(
      'Existing rule found: "Existing shadow rule" (active/inject-only).',
    )
    // Nothing changes but the refreshed row contents, so the framing line
    // says exactly that instead of inventing an enforcement/status/expiry
    // delta.
    expect(text).toContain(
      `Would update the existing rule (signature ${signature}): no enforcement, status, or expiry change; row contents are refreshed from the proposal.`,
    )
    expect(text).not.toContain('Enforcement:')
    expect(text).not.toContain('Expiry:')
    expect(upsertCalls).toHaveLength(0)
  })

  test('propose fails closed with a clean error when the operator read is absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-noread-'))
    writeProposal(root, 'proposal.json', PROPOSAL)
    // The existing-row read is load-bearing for the preservation/delta
    // contract, so both the preview and --apply must fail closed without it.
    const deps = proposeDeps({}, root)

    for (const command of [
      'playbooks propose proposal.json',
      'playbooks propose proposal.json --apply',
    ]) {
      const block = await handleMemoryCommandBlocks(command, deps)
      if (block.state !== 'report') throw new Error('expected report')
      expect(block.tone).toBe('error')
      const text = block.lines.join('\n')
      expect(text).toContain('not available')
      expect(text).not.toMatch(/undefined|TypeError|cannot read/i)
    }
  })

  test('propose reports a clean error for malformed JSON', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-malformed-'))
    writeProposal(root, 'malformed.json', '{')
    const { repository, upsertCalls } = playbookRepository([])
    const deps = proposeDeps(repository, root)

    const block = await handleMemoryCommandBlocks(
      'playbooks propose malformed.json',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    const text = block.lines.join('\n')
    expect(text).toContain('could not be validated safely')
    expect(text).not.toMatch(/\/tmp|SyntaxError/i)
    expect(upsertCalls).toHaveLength(0)
  })

  test('propose rejects a traversal path with a clean error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-traversal-'))
    const { repository, upsertCalls } = playbookRepository([])
    const deps = proposeDeps(repository, root)

    const block = await handleMemoryCommandBlocks(
      'playbooks propose ../escape.json',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    const text = block.lines.join('\n')
    expect(text).toContain('Proposal requires a project-relative JSON path.')
    expect(text).not.toMatch(/\/tmp|escape/i)
    expect(upsertCalls).toHaveLength(0)
  })

  test('propose --apply reports a clean error when the writer is absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-nowriter-'))
    writeProposal(root, 'proposal.json', PROPOSAL)
    const deps = proposeDeps({ listAllPlaybooks: async () => [] }, root)

    const block = await handleMemoryCommandBlocks(
      'playbooks propose proposal.json --apply',
      deps,
    )

    if (block.state !== 'report') throw new Error('expected report')
    expect(block.tone).toBe('error')
    const text = block.lines.join('\n')
    expect(text).toContain('not available')
    expect(text).not.toMatch(/undefined|TypeError|cannot read/i)
  })

  test('propose without a JSON path returns the usage error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-propose-usage-'))
    const { repository, upsertCalls } = playbookRepository([])
    const deps = proposeDeps(repository, root)

    for (const command of [
      'playbooks propose',
      'playbooks propose notes.txt',
    ]) {
      const block = await handleMemoryCommandBlocks(command, deps)
      if (block.state !== 'report') throw new Error('expected report')
      expect(block.tone).toBe('error')
      const text = block.lines.join('\n')
      expect(text).toContain('Usage: /memory')
      expect(text).toContain('playbooks propose <project-relative-json-path>')
    }
    expect(upsertCalls).toHaveLength(0)
  })
})
