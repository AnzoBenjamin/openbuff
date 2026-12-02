import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, spyOn, test } from 'bun:test'

import { OpenbuffClient } from '../client'
import { silentLogger } from './fixtures/fake-llm-server'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

const child: AgentDefinition = {
  id: 'wire-child', displayName: 'Worker', model: 'local/fixture',
  systemPrompt: 'AUTHORIZED-CHILD-MARKER',
}
const roster = [child, ...['wire-off-roster', 'wire-clash', 'context-pruner', 'apply-patch'].map(id => ({
  ...child, id, systemPrompt: 'FORBIDDEN-CHILD-MARKER',
}))]

function reply(delta: object, terminal: boolean): Response {
  const packet = (value: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: 'spawn-admission-fixture', choices: [{ index: 0, delta: value, finish_reason }] })}\n\n`
  return new Response(packet({ role: 'assistant', ...delta }, null) +
    packet({}, terminal ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

for (const supportsTools of [true, false]) {
  for (const mode of ['direct', 'generic'] as const) {
    test(`${supportsTools ? 'native' : 'legacy text'} provider ${mode} spawn admission matches its publication`, async () => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-spawn-wire-')))
      const configPath = join(cwd, 'provider.json')
      const endpoint = 'https://spawn-fixture.invalid/v1/chat/completions'
      const root: AgentDefinition = {
        id: mode === 'generic' ? 'base' : 'wire-root',
        displayName: 'Parent', model: 'local/fixture', systemPrompt: 'SPAWN-ROOT-MARKER',
        toolNames: mode === 'generic' ? ['spawn_agents', 'spawn_agent_inline'] : ['spawn_agent_inline'],
        spawnableAgents: [child.id, 'wire-missing', 'context-pruner', 'apply-patch', 'wire-clash', 'wire_clash'],
        spawnableAgentToolMode: mode,
      }
      const steps = mode === 'direct'
        ? [
          { name: 'wire_clash', args: {} },
          { name: 'spawn_agents', args: { agents: [{ agent_type: child.id }] } },
          { name: 'wire_child', args: {} },
        ]
        : [
          { name: 'wire_child', args: {} },
          { name: 'spawn_agent_inline', args: { agent_type: 'context-pruner' } },
          { name: 'spawn_agents', args: { agents: ['wire_off_roster', 'wire_child', 'wire-missing', 'context_pruner', 'apply_patch', 'wire_clash'].map(agent_type => ({ agent_type })) } },
        ]
      const rootRequests: Record<string, unknown>[] = []
      let childRequests = 0
      let forbiddenRequests = 0
      const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          expect(String(input)).toBe(endpoint)
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          const messages = JSON.stringify(body.messages)
          if (messages.includes('FORBIDDEN-CHILD-MARKER')) {
            forbiddenRequests++
            return reply({ content: 'Forbidden child ran' }, true)
          }
          if (messages.includes('AUTHORIZED-CHILD-MARKER')) {
            childRequests++
            return reply({ content: 'Authorized child completed' }, true)
          }
          expect(messages).toContain('SPAWN-ROOT-MARKER')
          rootRequests.push(body)
          const step = steps[rootRequests.length - 1]
          if (!step) return reply({ content: 'Parent completed' }, true)
          return supportsTools
            ? reply({ tool_calls: [{ index: 0, id: `wire-${rootRequests.length}`, type: 'function',
                function: { name: step.name, arguments: JSON.stringify(step.args) } }] }, false)
            : reply({ content: `<codebuff_tool_call>${JSON.stringify({ cb_tool_name: step.name, ...step.args })}</codebuff_tool_call>` }, true)
        },
        { preconnect: () => {} },
      ))
      try {
        writeFileSync(configPath, JSON.stringify({
          defaultModel: 'local/fixture', providers: { local: {
            type: 'openai-compatible', models: ['fixture'],
            baseURL: 'https://spawn-fixture.invalid/v1', compatibility: { supportsTools },
          } },
        }))
        const client = new OpenbuffClient({
          cwd, projectFiles: {}, knowledgeFiles: {}, userKnowledgeFiles: {},
          repositoryIntelligence: false, harnessStateDir: join(cwd, 'harness'),
          logger: silentLogger, runTimeoutMs: 10_000,
          hostConfiguration: {
            environment: { OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1', OPENBUFF_PROCESS_SUPERVISION: '0' },
            platform: process.platform, invocationCwd: cwd, projectRoot: cwd,
            home: { kind: 'none' }, globals: { kind: 'disabled' },
            selection: { kind: 'explicit', path: configPath, required: true },
            trust: { ancestorConfig: false, projectReadableRoots: false },
          },
        })
        await client.run({ agent: root, agentDefinitions: roster, prompt: 'Probe spawn routing.' })
        expect(rootRequests).toHaveLength(steps.length + 1)
        const first = rootRequests[0]!
        const messages = (first.messages as Array<{ content?: string }>).map(message => message.content ?? '').join('\n')
        const publication = supportsTools ? JSON.stringify(first.tools) : messages
        const publishedNames = supportsTools
          ? (first.tools as Array<{ function: { name: string } }>).map(({ function: tool }) => tool.name)
          : [...messages.matchAll(/^\{"name":"([^\"]+)"/gm)].map(([, name]) => name)
        const expectedNames = mode === 'direct' ? ['agent_inbox', 'wire_child'] : ['spawn_agents', 'agent_inbox']
        expect(publishedNames).toEqual(expectedNames)
        expect(messages).toContain(`Prepared model tools: ${expectedNames.join(', ')}\n`)
        if (mode === 'direct') expect(messages).toContain('wire_child → spawn_agents (wire-child)')
        expect(publication).not.toContain(mode === 'direct' ? '"name":"spawn_agents"' : '"name":"wire_child"')
        expect(publication).not.toContain('"name":"spawn_agent_inline"')
        expect(publication).not.toContain('wire-missing')
        expect(publication).not.toContain('context-pruner')
        expect(publication).not.toContain('apply-patch')
        expect(publication).not.toContain('wire-clash')
        expect(publication).not.toContain('wire_clash')
        for (const withheld of ['wire-missing', 'context-pruner', 'apply-patch', 'wire-clash']) {
          expect(messages).not.toContain(`- ${withheld}`)
        }
        if (mode === 'generic') expect(publication).toContain('"enum":["wire-child","wire_child"]')
        if (!supportsTools) expect(first.tools).toBeUndefined()
        expect(forbiddenRequests).toBe(0)
        expect(childRequests).toBe(1)
        const receipts = JSON.stringify(rootRequests.at(-1)?.messages)
        expect(receipts).toContain('Authorized child completed')
        if (mode === 'generic') {
          expect(receipts).toContain('spawn_not_allowed')
          expect(receipts).toContain('spawn_unavailable')
        }
      } finally {
        fetch.mockRestore()
        rmSync(cwd, { recursive: true, force: true })
      }
    })
  }
}
