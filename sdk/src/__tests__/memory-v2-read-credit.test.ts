import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import { ProjectIdSchema } from '@codebuff/common/types/memory-v2'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import { BunSQLiteMemoryRepository } from '../../../cli/src/services/memory-v2/bun-sqlite-memory-repository'
import { OpenbuffClient } from '../client'
import { nodeConfigReadFs } from '../host-config'
import { silentLogger } from './fixtures/fake-llm-server'

const actor: AgentDefinition = {
  id: 'learning-credit',
  displayName: 'Learning credit fixture',
  model: 'fixture/model',
  toolNames: ['read_files', 'write_file', 'set_output'],
  outputMode: 'structured_output',
  handleSteps: function* ({ params }) {
    let gotSource = false
    if (params?.read) {
      const { toolResult } = yield {
        toolName: 'read_files',
        input: { paths: ['account.ts'] },
      }
      gotSource = JSON.stringify(toolResult).includes('recomputeInvoices')
    }
    if (params?.write) {
      yield {
        toolName: 'write_file',
        input: {
          instructions: 'Create the invoice total fixture.',
          path: 'invoice.ts',
          content: 'export const total = 32\n',
        },
      }
    }
    yield { toolName: 'set_output', input: { gotSource } }
  },
}

for (const scenario of [
  'no read',
  'only a read',
  'a read and a write',
] as const) {
  const read = scenario !== 'no read'
  const write = scenario === 'a read and a write'
  test(`SDK run with ${scenario} credits only actual file changes and leaves task acceptance unknown`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'openbuff-read-credit-'))
    const projectId = ProjectIdSchema.parse('project:read-credit')
    const config = join(root, 'openbuff.json')
    writeFileSync(
      join(root, 'account.ts'),
      'export function recomputeInvoices() { return 32 }\n',
    )
    writeFileSync(
      config,
      JSON.stringify({
        autoFileChangeHooks: false,
        indexing: { enabled: false },
        defaultModel: 'fixture/model',
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: 'https://fixture.invalid/v1',
            models: ['model'],
          },
        },
      }),
    )
    const opened = await BunSQLiteMemoryRepository.open({
      repositoryRoot: root,
    })
    if (opened.status !== 'ok') throw new Error(opened.error.message)
    const { repository } = opened
    try {
      const client = new OpenbuffClient({
        cwd: root,
        projectFiles: {},
        knowledgeFiles: {},
        userKnowledgeFiles: {},
        harnessStateDir: join(root, 'harness'),
        configReadFs: nodeConfigReadFs,
        logger: silentLogger,
        approvalMode: 'allow-all',
        hostConfiguration: {
          environment: {
            PATH: '/usr/bin:/bin',
            OPENBUFF_PROCESS_SUPERVISION: '0',
            OPENBUFF_TELEMETRY: '0',
            DO_NOT_TRACK: '1',
          },
          platform: process.platform,
          invocationCwd: root,
          projectRoot: root,
          home: { kind: 'none' },
          globals: { kind: 'disabled' },
          selection: { kind: 'explicit', path: config, required: true },
          trust: { ancestorConfig: false, projectReadableRoots: false },
        },
      })
      const result = await client.run({
        agent: actor,
        params: { read, write },
        prompt: 'Fix invoice totals and validate the change.',
        memoryV2: {
          repository,
          projectId,
          authority: 'sqlite-v2-opt-in',
          capture: 'safe',
        },
        runTimeoutMs: 9000,
      })
      expect(
        result.runOutcome?.termination,
        JSON.stringify(result.output),
      ).toBe('completed')
      expect(result.output).toMatchObject({
        type: 'structuredOutput',
        value: { gotSource: read },
      })
      const page = await repository.export({
        schemaVersion: 2,
        projectId,
        limit: 100,
      })
      if (page.outcome !== 'page') throw new Error(page.error.message)
      const terminal = page.events.find(
        (event) =>
          event.eventType === 'task.transitioned' &&
          event.payload.toStatus === 'completed',
      )
      const jobs = await repository.listExtractionOutbox({ projectId })
      expect(jobs).toHaveLength(1)
      if (!terminal) throw Error('Missing completed task transition')
      expect(jobs[0]?.terminalEventId).toBe(terminal.eventId)
      if (write)
        expect(readFileSync(join(root, 'invoice.ts'), 'utf8')).toBe(
          'export const total = 32\n',
        )
      expect(
        jobs[0]?.candidate.changedPaths,
        JSON.stringify(
          page.events.filter(
            (event) => event.eventType === 'observation.recorded',
          ),
        ),
      ).toEqual(write ? ['invoice.ts'] : [])
      expect(jobs[0]?.candidate.hostAttestedReceiptIds).toHaveLength(
        write ? 1 : 0,
      )
      expect(jobs[0]?.candidate.regressionTest).toBeUndefined()
      expect(await repository.listStrategyPolicies({ projectId })).toEqual([])
      const episodes = await repository.querySixLayerRecords({
        projectId,
        layers: ['episodic'],
        excludeStale: true,
      })
      expect(episodes.records).toHaveLength(write ? 1 : 0)
      if (write)
        expect(episodes.records[0]).toMatchObject({
          predicate: 'task-outcome-episode',
          verificationState: 'verified',
          scopePaths: ['invoice.ts'],
          dependencyFingerprints: [
            getExactContentHash('export const total = 32\n'),
          ],
        })
      expect(
        await repository.getSixLayerStatusSummary({ projectId }),
      ).toMatchObject({
        deliveredRecords: 0,
        opportunities: 0,
        verifiedOutcomes: 0,
      })
    } finally {
      await repository.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 15_000)
}
