import { describe, expect, it } from 'bun:test'
import { getInitialAgentState } from '@codebuff/common/types/session-state'

import { BASE2_TIER_TOOL_NAMES } from '../../../../util/base2-tool-tiers'
import { handleToolLoad } from '../tool-load'
import { handleToolSearch } from '../tool-search'

import type { ToolName } from '@codebuff/common/tools/constants'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'

const allNames: ToolName[] = Object.values(BASE2_TIER_TOOL_NAMES).flat()

function fixture(fullToolSurface?: ToolName[]) {
  const agentState = getInitialAgentState()
  const agentTemplate: AgentTemplate = {
    id: 'base2',
    displayName: 'Tool discovery fixture',
    spawnerPrompt: 'Tool discovery test fixture',
    inputSchema: {},
    outputMode: 'last_message',
    includeMessageHistory: true,
    inheritParentSystemPrompt: false,
    mcpServers: {},
    toolNames: [],
    spawnableAgents: [],
    systemPrompt: '',
    instructionsPrompt: '',
    stepPrompt: '',
    programmaticConfig: { progressiveToolDisclosure: true, fullToolSurface },
  }
  return {
    agentState,
    async search(input: { query?: string; loadIfExact?: boolean } = {}) {
      const { output } = await handleToolSearch({
        agentTemplate,
        agentState,
        toolCall: { toolName: 'tool_search', toolCallId: 'search-1', input },
      })
      return output[0].value
    },
    async load(tier: 'implement' | 'audit') {
      const { output } = await handleToolLoad({
        agentTemplate,
        agentState,
        toolCall: {
          toolName: 'tool_load',
          toolCallId: 'load-1',
          input: { tier },
        },
      })
      return output[0].value
    },
  }
}

describe('progressive tool discovery', () => {
  it('describes every loadable tool without returning schemas or loading anything when browsing', async () => {
    const run = fixture(allNames)
    const result = await run.search()
    expect(result.tiers.length).toBe(4)
    expect(
      result.tiers.find(({ tier }) => tier === 'job_extra')?.summary,
    ).toContain('Stop')
    for (const tier of result.tiers) {
      expect(tier.toolDetails?.map(({ name }) => name)).toEqual(tier.tools)
      for (const detail of tier.toolDetails ?? []) {
        expect(detail.purpose.trim()).not.toBe('')
        expect(detail.aliases.length).toBeGreaterThan(0)
        expect(detail).not.toHaveProperty('inputSchema')
      }
    }
    expect(result.autoLoaded).toBeUndefined()
    expect(run.agentState.unlockedToolTiers).toBeUndefined()
  })

  it('loads an exact alias idempotently and lets manual loading use the same state', async () => {
    const run = fixture(allNames)
    const result = await run.search({ query: '  RUN   TESTS  ' })
    expect(result.autoLoaded).toEqual({
      tier: 'implement',
      tool: 'run_targeted_validation',
    })
    expect(run.agentState.unlockedToolTiers).toEqual(['implement'])
    await run.search({ query: 'run_targeted_validation' })
    expect(run.agentState.unlockedToolTiers).toEqual(['implement'])
    const manual = await run.load('audit')
    expect(manual.available).toBe(true)
    expect(run.agentState.unlockedToolTiers).toEqual(['implement', 'audit'])
  })

  it.each([
    ['coverage', ['inspect_feature_completeness', 'evaluate_audit_coverage']],
    ['implement', ['edit_transaction']],
    ['workspace snapshot', ['run_targeted_validation']],
  ])(
    'returns suggestions for ambiguity, tier names, or descriptions without auto-loading (%s)',
    async (query, tools) => {
      const run = fixture(allNames)
      const result = await run.search({ query })
      expect(result.tiers.flatMap((tier) => tier.tools)).toEqual(
        expect.arrayContaining(tools),
      )
      expect(result.autoLoaded).toBeUndefined()
      expect(run.agentState.unlockedToolTiers).toBeUndefined()
    },
  )

  it('honors search-only mode even for an exact name', async () => {
    const run = fixture(allNames)
    const result = await run.search({
      query: 'edit_transaction',
      loadIfExact: false,
    })
    expect(result.tiers[0]?.toolDetails?.[0]?.name).toBe('edit_transaction')
    expect(result.autoLoaded).toBeUndefined()
    expect(run.agentState.unlockedToolTiers).toBeUndefined()
  })

  it('searches and loads only tools allowed by the current ceiling', async () => {
    const run = fixture(['create_plan', 'get_task'])
    const hidden = await run.search({ query: 'edit_transaction' })
    expect(hidden.tiers).toEqual([])
    expect(hidden.autoLoaded).toBeUndefined()
    expect(run.agentState.unlockedToolTiers).toBeUndefined()
    const visible = await run.search({ query: 'create_plan' })
    expect(visible.autoLoaded).toEqual({
      tier: 'implement',
      tool: 'create_plan',
    })
    expect(visible.tiers.flatMap((tier) => tier.tools)).toEqual(['create_plan'])
    expect((await run.load('implement')).loadedTools).toEqual(['create_plan'])
  })

  it('fails closed without a full tool ceiling', async () => {
    const run = fixture(undefined)
    expect(await run.search({ query: 'run_targeted_validation' })).toEqual({
      status: 'unavailable',
      query: 'run_targeted_validation',
      tiers: [],
    })
    expect(run.agentState.unlockedToolTiers).toBeUndefined()
    expect((await run.load('implement')).status).toBe('unavailable')
  })
})
