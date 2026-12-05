import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { closeIndexStorage } from '@codebuff/indexer'
import { OpenbuffClient } from '@openbuff/sdk'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { GateWorkspace } from '@codebuff/common/util/gate-workspace'

import * as project from '../../project-files'
import * as providers from '../../utils/create-run-config'
import * as providerConfig from '../../utils/openbuff-provider'
import { createEventHandlerState } from '../../utils/create-event-handler-state'
import { createMessageUpdater } from '../../utils/message-updater'
import { createStreamController } from '../../hooks/stream-state'
import { __resetIndexWorkspaceWatchersForTests } from '../../utils/index-workspace-watcher'

const logger = { debug() {}, info() {}, warn() {}, error() {} }

const leaf: AgentDefinition = {
  id: 'native-read-leaf', displayName: 'Native read leaf',
  toolNames: ['query_index', 'inspect_codebase_structure', 'set_output'],
  outputMode: 'structured_output',
  handleSteps: function* () {
    const structure = yield { toolName: 'inspect_codebase_structure', input: { scope: ['src'] } }
    const index = yield { toolName: 'query_index', input: { query: 'retrievalcanary' } }
    const structureValue = structure.toolResult?.[0]
    const indexValue = index.toolResult?.[0]
    yield { toolName: 'set_output', input: {
      structureBound: structureValue?.type === 'json' && typeof structureValue.value === 'object' && structureValue.value !== null && 'sourceBinding' in structureValue.value,
      indexBound: indexValue?.type === 'json' && typeof indexValue.value === 'object' && indexValue.value !== null && 'snapshot' in indexValue.value,
    } }
  },
}

const rootAgent: AgentDefinition = {
  id: 'base2-native-read-fixture', displayName: 'CLI native reads',
  toolNames: ['inspect_codebase_structure', 'inspect_feature_completeness', 'query_index', 'get_affected_tests', 'spawn_agents', 'set_output'],
  spawnableAgents: [leaf.id], spawnableAgentToolMode: 'generic',
  programmaticConfig: { base2TurnContext: true, automaticValidation: true },
  outputMode: 'structured_output',
  handleSteps: function* ({ params }) {
    const control = params?.orchestrationControlPlane as { gateWorkspace?: GateWorkspace } | undefined
    const structure = yield { toolName: 'inspect_codebase_structure', input: { scope: ['src'] } }
    const snapshot = structure.toolResult?.[0]
    const snapshotId = snapshot?.type === 'json' && typeof snapshot.value === 'object' && snapshot.value !== null && 'snapshotId' in snapshot.value ? snapshot.value.snapshotId : undefined
    if (typeof snapshotId !== 'string') throw new Error('Native audit snapshot unavailable')
    const feature = yield { toolName: 'inspect_feature_completeness', input: { scope: ['src'], snapshot_id: snapshotId, feature: 'retrievalcanary' } }
    const index = yield { toolName: 'query_index', input: { query: 'retrievalcanary' } }
    const affected = yield { toolName: 'get_affected_tests', input: { files: ['src/engine.ts'] } }
    const children = yield { toolName: 'spawn_agents', input: { agents: [{ agent_type: 'native-read-leaf', prompt: 'Inspect the native source.' }] } }
    yield { toolName: 'set_output', input: {
      structure: structure.toolResult, feature: feature.toolResult, index: index.toolResult,
      affected: affected.toolResult, children: children.toolResult,
      selectedTestsAvailable: typeof control?.gateWorkspace?.checkSelectedTests === 'function',
    } }
  },
}

test.skipIf(process.platform !== 'linux')('ordinary CLI config admits native audit, root/child retrieval and selected-test verification', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-cli-native-read-')))
  const cwd = join(dir, 'project')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  writeFileSync(join(cwd, 'src/engine.ts'), 'export const retrievalcanary = 1\n')
  writeFileSync(join(cwd, 'src/smoke.test.ts'), "import { retrievalcanary } from './engine'\nconsole.log(retrievalcanary)\n")
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { test: 'bun test' } }))
  writeFileSync(join(cwd, 'bun.lock'), '')
  execFileSync('git', ['init', '--quiet', '--template='], { cwd })
  const configPath = join(dir, 'provider.json')
  writeFileSync(configPath, JSON.stringify({ defaultModel: 'fixture/model', indexing: { enabled: true }, providers: {
    fixture: { type: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', models: ['model'] },
  } }))
  const rootSpy = spyOn(project, 'getProjectRoot').mockReturnValue(cwd)
  const configSpy = spyOn(providerConfig, 'loadProviderConfigSync').mockReturnValue({ config: {
    indexing: { enabled: false }, sandbox: { mode: 'unrestricted' },
  } } as ReturnType<typeof providerConfig.loadProviderConfigSync>)
  try {
    const eventHandlerState = createEventHandlerState({
      streamRefs: createStreamController(), setStreamingAgents() {}, setStreamStatus() {},
      setContextWindowUsage() {}, setCompactionNotice() {}, aiMessageId: 'fixture',
      updater: createMessageUpdater('fixture', () => {}), hasReceivedContentRef: { current: false },
      addActiveSubagent() {}, removeActiveSubagent() {}, agentMode: 'DEFAULT',
      setHasReceivedPlanResponse() {}, logger, setIsRetrying() {},
    })
    const config = providers.createRunConfig({
      agent: rootAgent, prompt: 'Inspect native fixture', content: undefined, previousRunState: null,
      agentDefinitions: [rootAgent, leaf], eventHandlerState, logger, signal: new AbortController().signal,
    })
    expect(config.fileFilter).toBeUndefined()
    const client = new OpenbuffClient({
      cwd, logger, harnessStateDir: join(dir, 'state'), knowledgeFiles: {}, userKnowledgeFiles: {},
      hostConfiguration: {
        environment: { PATH: process.env.PATH, OPENBUFF_PROCESS_SUPERVISION: '0', OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1' },
        platform: process.platform, invocationCwd: cwd, projectRoot: cwd,
        home: { kind: 'none' }, globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: configPath, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    const result = await client.run({ ...config, repositoryIntelligence: false, handleEvent() {}, handleStreamChunk() {} })
    expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe('completed')
    expect(result.output.type).toBe('structuredOutput')
    const text = JSON.stringify(result.output)
    expect(text).toContain('"sourceBinding":{"status":"complete"')
    expect(text).toContain('"coverageReceipt"')
    expect(text).toContain('"graph":["src/smoke.test.ts"]')
    expect(text).toContain('"selectedTestsAvailable":true')
    expect(text).toContain('"structureBound":true')
    expect(text).toContain('"indexBound":true')
    expect(text).toContain('"status":"completed"')
    expect(text.match(/"indexedHash"/g)?.length).toBeGreaterThanOrEqual(1)
    expect(text).not.toContain('query_index_unavailable')
    expect(text).not.toContain('unfiltered disk workspace')

    // Custom filters must still refuse native scans instead of reading around a host policy.
    const filteredAgent: AgentDefinition = { ...leaf, handleSteps: function* (): ReturnType<NonNullable<AgentDefinition['handleSteps']>> {
      const structure = yield { toolName: 'inspect_codebase_structure', input: {} }
      const index = yield { toolName: 'query_index', input: { query: 'retrievalcanary' } }
      yield { toolName: 'set_output', input: { structure: structure.toolResult, index: index.toolResult } }
    } }
    const refused = await client.run({
      agent: filteredAgent, prompt: 'Inspect the filtered view', agentDefinitions: [leaf],
      repositoryIntelligence: false, fileFilter: () => ({ status: 'blocked' }),
    })
    expect(JSON.stringify(refused.output)).toContain('unfiltered disk workspace')
    expect(JSON.stringify(refused.output)).toContain('query_index_unavailable')
  } finally {
    configSpy.mockRestore()
    rootSpy.mockRestore()
    __resetIndexWorkspaceWatchersForTests()
    await closeIndexStorage(cwd)
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)
