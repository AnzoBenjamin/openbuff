import { expect, test, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectIdSchema } from '@codebuff/common/types/memory-v2'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import { BunSQLiteMemoryRepository } from '../../../cli/src/services/memory-v2/bun-sqlite-memory-repository'
import { RepositoryIntelligenceService } from '../services/repository-intelligence'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { OpenbuffClient } from '../client'
import { silentLogger } from './fixtures/fake-llm-server'

const projectId = ProjectIdSchema.parse('project:episode')
const request = {
  actor: { runId: 'run-b', rootRunId: 'run-b', agentId: 'editor' },
  agentType: 'editor',
  userInputId: 'second-turn',
  query: 'reconcile obsolete billing entries',
}

async function open(root: string) {
  const result = await BunSQLiteMemoryRepository.open({ repositoryRoot: root })
  if (result.status !== 'ok') throw Error(result.error.message)
  return result.repository
}

test('eligible episode survives reopen, changed support and role mismatch prevent recall', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'episode-recall-'))
  const content = 'export const marker = 1\n'
  writeFileSync(join(cwd, 'billing.ts'), content)
  let repository = await open(cwd)
  try {
    const at = new Date().toISOString()
    await repository.upsertSixLayerRecord({
      schemaVersion: 1,
      recordId: 'episode:billing',
      projectId,
      layer: 'episodic',
      canonicalLayer: 'episodic',
      owner: 'host-receipt',
      lifecycle: 'supported',
      verificationState: 'verified',
      privacyClass: 'project-bound',
      summary: 'Reconcile obsolete billing entries before summing totals',
      detail: 'Observed in the previous task',
      scopePaths: ['billing.ts'],
      dependencyFingerprints: [getExactContentHash(content)],
      evidenceIds: ['check-one'],
      applicableRoles: ['editor'],
      applicablePhases: [],
      conflictIds: [],
      pinned: false,
      createdAt: at,
    })
    await repository.close()
    repository = await open(cwd)
    const service = new RepositoryIntelligenceService({
      cwd,
      fs: createNodeFileSystem(),
      memory: {
        projectId,
        repository,
        authority: 'sqlite-v2-opt-in',
        capture: 'off',
      },
    })
    const packet = await service.prepare(request)
    expect(packet.sourceBriefing).toContain('Reconcile obsolete billing')
    expect(packet.bands?.episodic).toHaveLength(1)
    expect(packet.visibilityRevision).toBeGreaterThan(0)
    expect(
      (await service.prepare({ ...request, agentType: 'other' })).bands
        ?.episodic,
    ).toEqual([])
    writeFileSync(join(cwd, 'billing.ts'), 'export const marker = 2\n')
    expect((await service.prepare(request)).bands?.episodic).toEqual([])
  } finally {
    await repository.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('one active query and a single task identity for the root actor', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'root-recall-'))
  const repository = await open(cwd)
  const calls = spyOn(repository, 'queryActive')
  const config = join(cwd, 'provider.json')
  writeFileSync(
    config,
    JSON.stringify({
      defaultModel: 'fixture/model',
      indexing: { enabled: false },
      providers: {
        fixture: {
          type: 'openai-compatible',
          baseURL: 'http://127.0.0.1:1/v1',
          models: ['model'],
        },
      },
    }),
  )
  try {
    const client = new OpenbuffClient({
      cwd,
      logger: silentLogger,
      projectFiles: {},
      knowledgeFiles: {},
      userKnowledgeFiles: {},
      harnessStateDir: join(cwd, 'harness'),
      memoryV2: {
        projectId,
        repository,
        authority: 'sqlite-v2-opt-in',
        capture: 'off',
      },
      hostConfiguration: {
        environment: {
          PATH: '/usr/bin:/bin',
          OPENBUFF_PROCESS_SUPERVISION: '0',
          OPENBUFF_TELEMETRY: '0',
          DO_NOT_TRACK: '1',
        },
        platform: process.platform,
        invocationCwd: cwd,
        projectRoot: cwd,
        home: { kind: 'none' },
        globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: config, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    const run = await client.run({
      agent: {
        id: 'probe-actor',
        displayName: 'Probe',
        toolNames: ['set_output'],
        outputMode: 'structured_output',
        handleSteps: function* () {
          yield { toolName: 'set_output', input: { ok: true } }
        },
      },
      prompt: request.query,
    })
    expect(run.output.type).toBe('structuredOutput')
    const state = run.sessionState?.mainAgentState
    expect(state?.repositoryContext?.knowledge?.taskId).toBeDefined()
    expect(state?.repositoryContext?.knowledge?.taskId).toBe(
      state?.memoryV2?.activeTask.taskId,
    )
    expect(calls).toHaveBeenCalledTimes(1)
  } finally {
    calls.mockRestore()
    await repository.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})
