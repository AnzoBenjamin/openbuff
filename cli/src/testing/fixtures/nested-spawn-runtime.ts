import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenbuffClient } from '../../../../sdk/src/client'
import { createRunSteering } from '../../../../sdk/src/run-steering'
import { silentLogger, startFakeLlmServer } from '../../../../sdk/src/__tests__/fixtures/fake-llm-server'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { StreamChunkEvent } from '../../utils/sdk-event-handlers'

/** Real SDK/runtime tool translation; only the upstream provider is scripted. */
export async function runNestedSpawnFixture(
  onEvent: (event: PrintModeEvent) => void,
  onChunk: (event: StreamChunkEvent) => void,
) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-cli-nested-spawn-')))
  const root: AgentDefinition = {
    id: 'base', displayName: 'Fixture root', model: 'local/fixture', systemPrompt: 'WIRE_ROOT_MARKER',
    toolNames: ['spawn_agents'], spawnableAgents: ['wire-parent'], spawnableAgentToolMode: 'generic',
  }
  const parent: AgentDefinition = {
    ...root, id: 'wire-parent', displayName: 'Fixture parent', systemPrompt: 'WIRE_PARENT_MARKER',
    spawnableAgents: ['wire-child'],
  }
  const child: AgentDefinition = {
    id: 'wire-child', displayName: 'Same child name', model: 'local/fixture', systemPrompt: 'WIRE_CHILD_MARKER',
    programmaticToolNames: ['set_output'], outputMode: 'structured_output',
    handleSteps: function* () {
      yield { type: 'STEP_TEXT', text: 'Fixture streamed prose.' }
      yield { toolName: 'set_output', input: { data: { verdict: 'BLOCKING', summary: 'Fixture final verdict.' } } }
    },
  }
  const server = startFakeLlmServer({ openAiReply: ({ body }) => {
    const history = Array.isArray(body.messages) ? body.messages as Array<{ role: string; content: unknown }> : []
    const system = JSON.stringify(history.filter((message) => message.role === 'system'))
    const hasToolResult = history.some((message) => message.role === 'tool')
    if (system.includes('WIRE_CHILD_MARKER')) throw new Error('Programmatic child must not request a model.')
    if (hasToolResult) return { text: 'Fixture parent answer.' }
    return { tool: 'spawn_agents', input: { agents: system.includes('WIRE_PARENT_MARKER')
      ? [
          { agent_type: 'wire-child', prompt: 'joined child' },
          { agent_type: 'wire-denied', prompt: 'denied child' },
          { agent_type: 'wire-child', prompt: 'detached child', background: true },
        ]
      : [{ agent_type: 'wire-parent', prompt: 'run the nested batch' }] } }
  } })
  try {
    const configPath = join(cwd, 'provider.json')
    writeFileSync(configPath, JSON.stringify({
      defaultModel: 'local/fixture',
      providers: { local: { type: 'openai-compatible', models: ['fixture'], baseURL: `${server.baseURL}/v1` } },
    }))
    const client = new OpenbuffClient({
      cwd, projectFiles: {}, knowledgeFiles: {}, userKnowledgeFiles: {}, repositoryIntelligence: false,
      harnessStateDir: join(cwd, 'harness'), logger: silentLogger, runTimeoutMs: 8_000,
      hostConfiguration: {
        environment: { OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1', OPENBUFF_PROCESS_SUPERVISION: '0' },
        platform: process.platform, invocationCwd: cwd, projectRoot: cwd,
        home: { kind: 'none' }, globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: configPath, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    return await client.run({ agent: root, agentDefinitions: [parent, child], prompt: 'Run the fixture.',
      steering: createRunSteering(), handleEvent: onEvent, handleStreamChunk: onChunk })
  } finally {
    server.stop()
    rmSync(cwd, { recursive: true, force: true })
  }
}
