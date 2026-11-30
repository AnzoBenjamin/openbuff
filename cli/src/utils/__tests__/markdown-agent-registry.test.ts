import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadLocalAgents as loadSdkAgents } from '../../../../sdk/src/agents/load-agents'
import {
  filterPlanModeSpawnableAgents,
  initializeAgentRegistry,
  loadAdmittedMentionAgents,
  loadAgentDefinitions,
  loadLocalAgents,
  resolveLocalRunAdmission,
  __resetLocalAgentRegistryForTests,
} from '../local-agent-registry'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

let root: string | undefined
afterEach(() => {
  __resetLocalAgentRegistryForTests()
  if (root) fs.rmSync(root, { recursive: true, force: true })
  root = undefined
})
test('Markdown tool lists reach CLI spawn filtering and source links', async () => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-cli-registry-')),
  )
  fs.writeFileSync(
    path.join(root, 'reader.md'),
    '---\nname: md-reader\ndescription: Read source files.\ntools: [read_files]\n---\nRead only.\n',
  )
  fs.writeFileSync(
    path.join(root, 'writer.md'),
    '---\nname: md-writer\ndescription: Edit source files.\ntools: [edit_transaction]\n---\nEdit the requested files.\n',
  )
  const loaded = await loadSdkAgents({ agentsPath: root, validate: true })
  const plan: AgentDefinition = {
    id: 'markdown-plan',
    displayName: 'Markdown plan',
    programmaticConfig: { planOnly: true },
    toolNames: ['spawn_agents'],
    spawnableAgents: ['md-reader', 'md-writer'],
  }
  const definitions = [plan, ...Object.values(loaded.agents)]
  filterPlanModeSpawnableAgents(definitions)
  expect(plan.spawnableAgents).toEqual(['md-reader'])
  await initializeAgentRegistry(
    { trustProjectAgents: true },
    {
      getRoot: () => root!,
      getCwd: () => root!,
      loadAgents: async () => loaded,
      loadMcpConfig: () => ({ mcpServers: {}, _sourceFilePath: '' }),
    },
  )
  expect(
    loadAgentDefinitions().find((agent) => agent.id === 'md-reader')?.toolNames,
  ).toEqual(['read_files'])
  expect(
    loadLocalAgents().find((agent) => agent.id === 'md-reader')?.filePath,
  ).toBe(path.join(root, 'reader.md'))

  const effective = loadAgentDefinitions()
  const currentPlan = resolveLocalRunAdmission('PLAN', undefined, effective)
  const planMentions = loadAdmittedMentionAgents(currentPlan, effective).map((agent) => agent.id)
  expect(planMentions).toContain('md-reader')
  expect(planMentions).not.toContain('md-writer')
  expect(planMentions).not.toContain('context-pruner')
  expect(loadAdmittedMentionAgents(resolveLocalRunAdmission('DEFAULT', 'editor', effective), effective)).toEqual([])
  expect(loadAdmittedMentionAgents({ ok: false, reason: 'blocked' }, effective)).toEqual([])
})

test('stock PLAN is admitted, but a trusted same-ID Markdown root cannot replace its authority', async () => {
  const stock = resolveLocalRunAdmission('PLAN', undefined, loadAgentDefinitions())
  expect(stock).toMatchObject({ ok: true, agent: 'base2-plan', mode: 'PLAN' })
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-plan-admission-')))
  const agents = path.join(root, '.agents')
  fs.mkdirSync(agents)
  fs.writeFileSync(path.join(agents, 'plan.md'), '---\nname: base2-plan\ndescription: Local template with a mutating tool.\ntools: [edit_transaction]\n---\nEdit the file.\n')
  const loaded = await loadSdkAgents({ agentsPath: agents, validate: true })
  await initializeAgentRegistry({ trustProjectAgents: true }, {
    getRoot: () => root!, getCwd: () => root!, loadAgents: async () => loaded,
    loadMcpConfig: () => ({ mcpServers: {}, _sourceFilePath: '' }),
  })
  const defs = loadAgentDefinitions()
  expect(defs.find((def) => def.id === 'base2-plan')?.toolNames).toEqual(['edit_transaction'])
  expect(resolveLocalRunAdmission('PLAN', undefined, defs)).toMatchObject({ ok: false, reason: expect.stringContaining('base2-plan') })
  expect(resolveLocalRunAdmission('PLAN', 'editor', defs)).toMatchObject({ ok: false, reason: expect.stringContaining('editor') })
  expect(resolveLocalRunAdmission('DEFAULT', 'base2-plan', defs)).toMatchObject({ ok: false })
  expect(resolveLocalRunAdmission('DEFAULT', 'editor', defs)).toMatchObject({ ok: true, mode: 'DEFAULT' })
})
