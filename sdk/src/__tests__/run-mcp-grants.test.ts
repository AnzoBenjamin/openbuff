import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { markMCPConfigOrigin } from '@codebuff/common/mcp/client'
import { OpenbuffClient } from '../client'

import type { AgentDefinition, ToolCall } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { MCPConfig } from '@codebuff/common/types/mcp'
import type { RunState } from '../run-state'

function registryFixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'openbuff-mcp-grants-'))
  const allFetch = globalThis.fetch
  const requests: Array<{ tools?: { function: { name: string } }[] }> = []
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.url !== 'https://mcp-fixture.invalid/v1/chat/completions')
      throw new Error(`Unexpected fixture fetch: ${request.url}`)
    requests.push(await request.json() as typeof requests[number])
    const chunk = (delta: object, finish_reason: string | null) => ({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }],
    })
    return new Response([
      chunk({ role: 'assistant', content: 'done' }, null),
      chunk({}, 'stop'),
    ].map((part) => `data: ${JSON.stringify(part)}\n\n`).join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  }, { preconnect: allFetch.preconnect })
  const configPath = path.join(cwd, 'openbuff.json')
  writeFileSync(configPath, JSON.stringify({
    defaultModel: 'fixture/model',
    providers: { fixture: { type: 'openai-compatible', baseURL: 'https://mcp-fixture.invalid/v1', models: ['model'] } },
  }))
  const stallFile = path.join(cwd, 'stall')
  const mcpServers = Object.fromEntries(['first', 'other'].map((name) => {
    const config: MCPConfig = {
      type: 'stdio', command: process.execPath,
      args: [path.join(import.meta.dir, 'fixtures/mcp-external-tool-server.mjs'), '["echo","sibling"]'],
      env: {
        OPENBUFF_MCP_FIXTURE_VALUE: name,
        OPENBUFF_MCP_FIXTURE_LOG: path.join(cwd, name),
        ...(name === 'first' ? { OPENBUFF_MCP_FIXTURE_STALL_FILE: stallFile } : {}),
      },
    }
    markMCPConfigOrigin(config, 'project')
    return [name, config]
  }))
  const client = new OpenbuffClient({
    cwd, projectFiles: {}, knowledgeFiles: {}, userKnowledgeFiles: {},
    repositoryIntelligence: false, approvalMode: 'allow-all',
    harnessStateDir: path.join(cwd, 'harness'),
    handleEvent() {},
    hostConfiguration: {
      environment: { PATH: process.env.PATH ?? '/usr/bin:/bin', OPENBUFF_PROCESS_SUPERVISION: '0', OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1' },
      platform: process.platform, invocationCwd: cwd, projectRoot: cwd,
      home: { kind: 'none' }, globals: { kind: 'disabled' },
      selection: { kind: 'explicit', path: configPath, required: true },
      trust: { ancestorConfig: false, projectReadableRoots: false },
    },
  })
  const agent: AgentDefinition = {
    id: 'mcp-grants-fixture', displayName: 'MCP grants fixture', mcpServers,
    toolNames: ['read_files'], systemPrompt: '{CODEBUFF_TOOLS_PROMPT}',
    maxSteps: 1,
  }
  return {
    agent, client, mcpServers, requests,
    stall: (value: boolean) => value ? writeFileSync(stallFile, '') : rmSync(stallFile, { force: true }),
    wireTools: () => requests.at(-1)?.tools?.map(({ function: { name } }) => name) ?? [],
    peerLog: (name: string) => existsSync(path.join(cwd, name))
      ? readFileSync(path.join(cwd, name), 'utf8').trim().split('\n') : [],
    close: () => { globalThis.fetch = allFetch; rmSync(cwd, { recursive: true, force: true }) },
  }
}

function expectCompleted(run: RunState) {
  expect(run.runOutcome?.termination, JSON.stringify(run.output)).toBe('completed')
}

test('real SDK publishes only the chosen peer and tool', async () => {
  const fixture = registryFixture()
  try {
    const run = await fixture.client.run({
      agent: { ...fixture.agent, toolNames: ['read_files', 'first/echo'] }, prompt: 'fixture',
    })
    expectCompleted(run)
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.wireTools().sort()).toEqual(['first__echo', 'read_files'])
    expect(fixture.peerLog('other')).toEqual([])
    expect(fixture.peerLog('first')).toEqual(['list'])
  } finally { fixture.close() }
})

test('a selector for an unattached peer cannot enable the attached peer', async () => {
  const fixture = registryFixture()
  try {
    expectCompleted(await fixture.client.run({
      agent: { ...fixture.agent, mcpServers: { other: fixture.mcpServers.other }, toolNames: ['read_files', 'first/echo'] },
      prompt: 'missing selected peer',
    }))
    expect(fixture.wireTools()).toEqual(['read_files'])
    expect(fixture.peerLog('other')).toEqual([])
  } finally { fixture.close() }
})

test('real SDK keeps programmatic-only MCP hidden and permits only the declared yield', async () => {
  const fixture = registryFixture()
  try {
    const result = await fixture.client.run({
      agent: {
        ...fixture.agent,
        programmaticToolNames: ['first/echo'],
        handleSteps: function* () {
          for (const marker of ['first-yield', 'second-yield']) {
            const result = yield { toolName: 'first/echo', input: { marker } } as unknown as ToolCall
            if (!JSON.stringify(result.toolResult).includes(marker)) throw new Error('MCP yield did not run')
          }
          yield 'STEP'
        },
      },
      prompt: 'fixture',
    })
    expectCompleted(result)
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.wireTools()).toEqual(['read_files'])
    expect(fixture.peerLog('first')).toEqual(['list', 'call:echo', 'call:echo'])
    expect(fixture.peerLog('other')).toEqual([])
  } finally { fixture.close() }
})

test('explicit empty MCP exposure stays empty on JSON continuation with a deliberate reattachment', async () => {
  const fixture = registryFixture()
  try {
    const first = await fixture.client.run({
      agent: { ...fixture.agent, mcpAllTools: [] }, prompt: 'first turn',
    })
    expectCompleted(first)
    expect(fixture.wireTools()).toEqual(['read_files'])
    const second = await fixture.client.run({
      agent: fixture.agent.id, previousRun: JSON.parse(JSON.stringify(first)) as RunState,
      mcpServers: fixture.mcpServers, prompt: 'continuation',
    })
    expectCompleted(second)
    expect(fixture.requests).toHaveLength(2)
    expect(fixture.wireTools()).toEqual(['read_files'])
    for (const server of ['first', 'other']) expect(fixture.peerLog(server)).toEqual([])
  } finally { fixture.close() }
})

test('fresh server attachments without a selector or explicit all-tools grant do not open a peer', async () => {
  const fixture = registryFixture()
  try {
    expectCompleted(await fixture.client.run({ agent: fixture.agent, prompt: 'attachment only' }))
    expect(fixture.wireTools()).toEqual(['read_files'])
    expect(fixture.peerLog('first')).toEqual([])
    expect(fixture.peerLog('other')).toEqual([])
  } finally { fixture.close() }
})

test('retains an explicit broad compatibility grant only for unchanged attachments', async () => {
  const fixture = registryFixture()
  try {
    const first = await fixture.client.run({ agent: { ...fixture.agent, mcpAllTools: ['first', 'other'] }, prompt: 'explicit compatibility exposure' })
    expectCompleted(first)
    expect(fixture.wireTools().sort()).toEqual(['first__echo', 'first__sibling', 'other__echo', 'other__sibling', 'read_files'])
    const second = await fixture.client.run({
      agent: fixture.agent.id, previousRun: JSON.parse(JSON.stringify(first)) as RunState,
      mcpServers: { first: fixture.mcpServers.first }, prompt: 'unchanged reattachment',
    })
    expectCompleted(second)
    expect(fixture.wireTools().sort()).toEqual(['first__echo', 'first__sibling', 'other__echo', 'other__sibling', 'read_files'])
    const replacement: MCPConfig = { ...fixture.mcpServers.first, env: { OPENBUFF_MCP_FIXTURE_VALUE: 'replacement' } }
    markMCPConfigOrigin(replacement, 'project')
    const third = await fixture.client.run({
      agent: fixture.agent.id, previousRun: JSON.parse(JSON.stringify(second)) as RunState,
      mcpServers: { first: replacement }, prompt: 'changed reattachment',
    })
    expectCompleted(third)
    expect(fixture.wireTools().sort()).toEqual(['other__echo', 'other__sibling', 'read_files'])
  } finally { fixture.close() }
})

test('a real SDK handoff removing the last MCP selector does not list either attached peer', async () => {
  const fixture = registryFixture()
  try {
    const child: AgentDefinition = { ...fixture.agent, toolNames: ['read_files', 'first/echo'] }
    const result = await fixture.client.run({
      agentDefinitions: [child],
      agent: {
        id: 'mcp-handoff-parent', displayName: 'MCP handoff parent',
        spawnableAgents: [child.id], toolNames: ['spawn_agents', 'set_output'], outputMode: 'structured_output',
        handleSteps: function* () {
          const result = yield {
            toolName: 'spawn_agents', input: { agents: [{ agent_type: 'mcp-grants-fixture', prompt: 'narrow child', handoff: {
              schemaVersion: 1, taskId: 'mcp-fixture', role: 'specialist', objective: 'Keep only the built-in read surface.',
              requirements: [], acceptanceCriteria: [], context: [], nonGoals: [], findings: [],
              permissions: { allowedTools: ['read_files'], readablePaths: [], writablePaths: [] },
            } }] },
          }
          yield { toolName: 'set_output', input: { child: result.toolResult } }
        },
      },
      prompt: 'handoff fixture',
    })
    expectCompleted(result)
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.wireTools().filter((tool) => tool !== 'agent_inbox')).toEqual(['read_files'])
    expect(fixture.peerLog('first')).toEqual([])
    expect(fixture.peerLog('other')).toEqual([])
  } finally { fixture.close() }
})

test('real SDK aborts a stalled discovery and probes anew on the next run', async () => {
  const fixture = registryFixture()
  const abort = new AbortController()
  fixture.stall(true)
  const agent = { ...fixture.agent, toolNames: ['read_files', 'first/echo'] }
  const pending = fixture.client.run({ agent, prompt: 'abort fixture', signal: abort.signal })
  try {
    for (let i = 0; i < 200 && fixture.peerLog('first').length === 0; i++) await Bun.sleep(10)
    expect(fixture.peerLog('first')).toEqual(['list'])
    abort.abort(new DOMException('cancel during tools/list', 'AbortError'))
    const cancelled = await pending
    expect(cancelled.runOutcome?.termination).toBe('cancelled')
    expect(fixture.requests).toHaveLength(0)
    fixture.stall(false)
    expectCompleted(await fixture.client.run({ agent, prompt: 'fresh scope' }))
    expect(fixture.wireTools().sort()).toEqual(['first__echo', 'read_files'])
    expect(fixture.peerLog('first')).toEqual(['list', 'list'])
    expect(fixture.peerLog('other')).toEqual([])
  } finally { abort.abort(); await pending; fixture.close() }
})

test('a stalled authorized peer leaves the healthy catalog and built-in tools usable', async () => {
  const fixture = registryFixture()
  try {
    fixture.stall(true)
    const result = await fixture.client.run({
      agent: { ...fixture.agent, toolNames: ['read_files', 'first/echo', 'other/echo'] },
      prompt: 'partial discovery',
      runTimeoutMs: 6_000,
    })
    expectCompleted(result)
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.wireTools().sort()).toEqual(['other__echo', 'read_files'])
    expect(fixture.peerLog('first')).toEqual(['list'])
    expect(fixture.peerLog('other')).toEqual(['list'])
    expect(result.sessionState?.fileContext.mcpCatalogs?.['["mcp-grants-fixture","first"]']).toMatchObject({ complete: false })
  } finally { fixture.close() }
}, 8_000)
