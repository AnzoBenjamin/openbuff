import { expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { OpenbuffClient } from '../../../sdk/src/client'
import { computePlanShardingSignals, evaluateShardingVerdict } from '../plan-sharding-signals'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'

// Scripted host fixtures exercise the live SDK event transport, not the stock
// audit prompts or a new model-driven grant. No provider call is permitted.
const picker: AgentDefinition = {
  id: 'file-picker',
  displayName: 'Fixture picker',
  outputMode: 'structured_output',
  toolNames: ['read_files', 'set_output'],
  handleSteps: function* ({ params }) {
    const file = String(params?.file)
    const read = yield { toolName: 'read_files', input: { paths: [file] } }
    const data = read.toolResult?.[0]
    const value = data?.type === 'json' ? (data.value as any) : undefined
    if (
      !value?.results?.some(
        (item: any) => item.path === file && item.status === 'ok' && item.complete,
      )
    )
      throw new Error('Missing live candidate')
    yield {
      toolName: 'set_output',
      input: {
        status: 'completed',
        files: [{ path: file, summary: 'Native project file', basis: 'live' }],
        retrieval: {
          kind: 'file_retrieval_receipt',
          version: 1,
          pathBasis: 'project-relative',
          status: 'complete',
          scope: [file],
          candidateCount: 1,
          omittedCount: 0,
          observations: [{ source: 'live', status: 'complete' }],
        },
      },
    }
  },
}
const auditor: AgentDefinition = {
  id: 'general-agent',
  displayName: 'Fixture auditor',
  outputMode: 'structured_output',
  toolNames: ['read_files', 'write_audit_findings', 'set_output'],
  handleSteps: function* ({ params }) {
    const file = String(params?.filePaths?.[0])
    const read = yield { toolName: 'read_files', input: { paths: [file] } }
    const data = read.toolResult?.[0]
    const value = data?.type === 'json' ? (data.value as any) : undefined
    if (value?.results?.[0]?.content !== 'export function exportFeature() {}\n')
      throw new Error('Unexpected source')
    const written = yield {
      toolName: 'write_audit_findings',
      input: {
        sessionSlug: String(params?.sessionSlug),
        shardId: String(params?.shardId),
        snapshotId: String(params?.snapshotId),
        findings: [],
        noIssuesFound: true,
        coverage: {
          files: [file],
          subsystemIds: [file.split('/')[0]!],
          featureIds: [],
          domains: [
            'security',
            'correctness',
            'state-mutation',
            'error-handling',
            'performance',
            'dependency-hygiene',
            'test-coverage',
            'api-contract',
          ],
        },
      },
    }
    const result = written.toolResult?.[0]
    const receipt = result?.type === 'json' ? (result.value as any)?.structuralReceipt : undefined
    if (!receipt) throw new Error('No native structural receipt')
    yield {
      toolName: 'set_output',
      input: { summary: 'Joined audit shard', structuralReceipt: receipt },
    }
  },
}
const root: AgentDefinition = {
  id: 'fixture-audit',
  displayName: 'Fixture audit',
  outputMode: 'structured_output',
  toolNames: [
    'inspect_codebase_structure',
    'spawn_agents',
    'read_files',
    'inspect_feature_completeness',
    'evaluate_audit_coverage',
    'set_output',
  ],
  spawnableAgents: [picker.id, auditor.id],
  spawnableAgentToolMode: 'generic',
  handleSteps: function* (): ReturnType<NonNullable<AgentDefinition['handleSteps']>> {
    const value = (step: { toolResult?: readonly any[] }) => step.toolResult?.[0]?.value
    const inventory = value(yield { toolName: 'inspect_codebase_structure', input: {} })
    const files: string[] = inventory.files
    const snapshotId: string = inventory.snapshotId
    const discovery = value(
      yield {
        toolName: 'spawn_agents',
        input: {
          agents: files.map((file) => ({
            agent_type: 'file-picker',
            prompt: 'Confirm the candidate',
            params: { file },
          })),
        },
      },
    )
    const shards = value(
      yield {
        toolName: 'spawn_agents',
        input: {
          agents: files.map((file, i) => ({
            agent_type: 'general-agent',
            prompt: 'Inspect the joined candidate',
            params: {
              filePaths: [file],
              auditDiscoveryAgentId: discovery[i].agentId,
              snapshotId,
              sessionSlug: 'trace-fixture',
              shardId: `shard-${i}`,
            },
          })),
        },
      },
    )
    const structural = shards.map((row: any) => row.agentReceipt?.output?.value?.structuralReceipt)
    const feature = value(
      yield {
        toolName: 'inspect_feature_completeness',
        input: { feature: 'export', snapshot_id: snapshotId },
      },
    )
    const read = value(yield { toolName: 'read_files', input: { paths: files } })
    const proofs = read.results.map((item: any) => ({
      path: item.path,
      read_capability: item.editAnchor.readCapability,
    }))
    const gate = value(
      yield {
        toolName: 'evaluate_audit_coverage',
        input: {
          snapshot_id: snapshotId,
          structural_receipts: structural,
          features: [feature.coverageReceipt],
          read_proofs: proofs,
        },
      },
    )
    yield { toolName: 'set_output', input: { inspectionComplete: gate.inspectionComplete } }
  },
}
const plan: AgentDefinition = {
  id: 'fixture-inline-plan',
  displayName: 'Fixture inline plan',
  outputMode: 'structured_output',
  toolNames: ['read_files', 'set_output'],
  programmaticConfig: { planOnly: true },
  handleSteps: function* () {
    const read = yield { toolName: 'read_files', input: { paths: ['sdk/export.ts'] } }
    const data = read.toolResult?.[0]
    const value = data?.type === 'json' ? (data.value as any) : undefined
    if (value?.results?.[0]?.content !== 'export function exportFeature() {}\n')
      throw new Error('Expected a source read')
    yield {
      toolName: 'set_output',
      input: { summary: 'Inline inspection of sdk/export.ts; other files unverified.' },
    }
  },
}

test.skipIf(process.platform !== 'linux')(
  'scores actual SDK joins and separates an actual no-write PLAN run',
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), 'openbuff-audit-trace-'))
    const cwd = path.join(temp, 'repo')
    const config = path.join(temp, 'provider.json')
    const rejectFetch = () => { throw new Error('No inference in this fixture') }
    const forbidFetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
      async () => rejectFetch(), { preconnect: rejectFetch },
    ))
    try {
      for (const dir of ['sdk', 'cli', 'agents']) {
        await mkdir(path.join(cwd, dir), { recursive: true })
        await writeFile(path.join(cwd, dir, 'export.ts'), 'export function exportFeature() {}\n')
      }
      await writeFile(
        config,
        JSON.stringify({
          defaultModel: 'fixture/model',
          indexing: { enabled: false },
          autoFileChangeHooks: false,
          providers: {
            fixture: {
              type: 'openai-compatible',
              baseURL: 'http://127.0.0.1:1/v1',
              models: ['model'],
            },
          },
        }),
      )
      const events: PrintModeEvent[] = []
      const client = new OpenbuffClient({
        cwd,
        inheritEnv: false,
        knowledgeFiles: {},
        userKnowledgeFiles: {},
        harnessStateDir: path.join(temp, 'host'),
        repositoryIntelligence: false,
        agentDefinitions: [root, picker, auditor, plan],
        handleEvent: (event) => {
          events.push(event)
        },
        hostConfiguration: {
          environment: {
            PATH: process.env.PATH,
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
      const prompt = 'Audit the whole codebase.'
      const planResult = await client.run({ agent: plan.id, prompt, runAuthority: 'plan' })
      expect(planResult.runOutcome?.termination, JSON.stringify(planResult.output)).toBe(
        'completed',
      )
      const score = (lane: 'plan' | 'durable', trace = events) =>
        evaluateShardingVerdict(computePlanShardingSignals({ prompt, events: trace, lane }))
      expect(score('plan')).toMatchObject({ verdict: 'skip', coverageEvidence: 'read-only' })
      expect(await readdir(cwd)).not.toContain('.agents')

      events.length = 0
      const auditResult = await client.run({ agent: root.id, prompt })
      expect(auditResult.output).toMatchObject({
        type: 'structuredOutput',
        value: { inspectionComplete: true },
      })
      const audit = score('durable')
      expect(audit.verdict, audit.reasons.join('; ')).toBe('pass')
      expect(audit.signals.coverage.pairs).toHaveLength(3)
      const missing = events.find(
        (event) => event.type === 'subagent_finish' && event.agentType === 'file-picker',
      )
      expect(missing).toBeDefined()
      expect(
        score(
          'durable',
          events.filter((event) => event !== missing),
        ).verdict,
      ).toBe('fail')
      expect(forbidFetch).not.toHaveBeenCalled()
    } finally {
      forbidFetch.mockRestore()
      await rm(temp, { recursive: true, force: true })
    }
  },
)
