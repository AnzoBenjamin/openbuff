import { describe, expect, test } from 'bun:test'

import {
  getAgentDisplayPrompt,
  getAgentFinalResult,
  getBasherFinishedOutputPreview,
  truncateToSingleLinePreview,
} from '../agent-display'

import type { AgentContentBlock } from '../../types/chat'

const createAgentBlock = (
  overrides: Partial<AgentContentBlock>,
): AgentContentBlock => ({
  type: 'agent',
  agentId: 'agent-1',
  agentName: 'Basher',
  agentType: 'basher',
  content: '',
  status: 'running',
  blocks: [],
  initialPrompt: '',
  ...overrides,
})

describe('getAgentFinalResult', () => {
  test('preserves final paragraphs and prioritizes settled result evidence over streamed text', () => {
    const result = 'Reviewed the API.\n\nTwo findings:\n1. Missing validation.\n2. Retry behavior needs coverage.'
    const block = createAgentBlock({ status: 'complete', content: 'Earlier progress', blocks: [
      { type: 'text', content: result, agentEvidence: 'final-result' },
      { type: 'text', content: 'Some diagnostic', textType: 'status' },
    ] })
    expect(getAgentFinalResult(block)).toBe(result)
    expect(getAgentFinalResult({ ...block, status: 'running' })).toBeUndefined()
  })

  test('uses an accepted set_output summary but ignores a rejected proposal', () => {
    const block = createAgentBlock({ status: 'partial', blocks: [{
      type: 'tool', toolName: 'set_output', toolCallId: 'final',
      lifecycle: 'succeeded', input: { summary: 'Completed the API checks.\nDatabase checks remain.' },
      outputRaw: [{ type: 'json', value: { message: 'Output set' } }],
    }] })
    expect(getAgentFinalResult(block)).toBe('Completed the API checks.\nDatabase checks remain.')
    expect(getAgentFinalResult({ ...block, blocks: [{ ...block.blocks![0], lifecycle: 'failed' } as any] })).toBeUndefined()
  })
})

describe('getAgentDisplayPrompt', () => {
  test('uses initial prompt when present', () => {
    const block = createAgentBlock({
      initialPrompt: 'Run tests',
      params: {
        what_to_summarize: 'Summarize failures',
      },
    })

    expect(getAgentDisplayPrompt(block)).toBe('Run tests')
  })

  test('uses basher what_to_summarize when prompt is omitted', () => {
    const block = createAgentBlock({
      params: {
        command: 'bun test',
        what_to_summarize: 'Summarize failing tests only',
      },
    })

    expect(getAgentDisplayPrompt(block)).toBe('Summarize failing tests only')
  })

  test('normalizes scoped and versioned basher agent ids', () => {
    const block = createAgentBlock({
      agentType: 'openbuff/basher@1.0.0',
      params: {
        what_to_summarize: 'Summarize command output',
      },
    })

    expect(getAgentDisplayPrompt(block)).toBe('Summarize command output')
  })

  test('ignores non-basher what_to_summarize params', () => {
    const block = createAgentBlock({
      agentName: 'file-picker',
      agentType: 'file-picker',
      params: {
        what_to_summarize: 'This is not a basher prompt',
      },
    })

    expect(getAgentDisplayPrompt(block)).toBeUndefined()
  })
})

describe('getBasherFinishedOutputPreview', () => {
  test('returns undefined while basher is still running', () => {
    const block = createAgentBlock({
      status: 'running',
      params: {
        what_to_summarize: 'Report the test result',
      },
      blocks: [{ type: 'text', content: 'Tests passed' }],
    })

    expect(getBasherFinishedOutputPreview(block)).toBeUndefined()
  })

  test('uses finished basher text output before what_to_summarize', () => {
    const block = createAgentBlock({
      status: 'complete',
      params: {
        what_to_summarize: 'Report the test result',
      },
      blocks: [
        {
          type: 'text',
          content: 'Tests passed\n42 assertions completed',
          textType: 'text',
        },
      ],
    })

    expect(getBasherFinishedOutputPreview(block)).toBe(
      'Tests passed 42 assertions completed',
    )
  })

  test('falls back to command output when no text block exists', () => {
    const block = createAgentBlock({
      status: 'complete',
      blocks: [
        {
          type: 'tool',
          toolCallId: 'tool-1',
          toolName: 'run_terminal_command',
          input: { command: 'git status --short' },
          output: ' M cli/src/app.tsx\n',
        },
      ],
    })

    expect(getBasherFinishedOutputPreview(block)).toBe('M cli/src/app.tsx')
  })

  test('ignores non-basher output', () => {
    const block = createAgentBlock({
      agentType: 'file-picker',
      status: 'complete',
      blocks: [{ type: 'text', content: 'Search results' }],
    })

    expect(getBasherFinishedOutputPreview(block)).toBeUndefined()
  })
})

describe('truncateToSingleLinePreview', () => {
  test('collapses whitespace and truncates to the requested length', () => {
    expect(truncateToSingleLinePreview('one\ntwo   three four', 13)).toBe(
      'one two th...',
    )
  })
})

describe('folded agent outcome previews', () => {
  test('failed, partial and completed content leads before the original request', async () => {
    const { getAgentOutcomePreview } = await import('../agent-display')
    for (const status of ['failed', 'partial', 'complete'] as const) {
      const block = createAgentBlock({
        status,
        agentType: 'custom',
        initialPrompt: 'Original request',
        content: 'Captured final outcome',
      })
      expect(getAgentOutcomePreview(block)).toContain('Captured final outcome')
      expect(getAgentOutcomePreview(block)).not.toContain('Original request')
      expect(getAgentDisplayPrompt(block)).toBe('Original request')
    }
  })
  test('empty output and failed retained tool evidence are explicit', async () => {
    const { getAgentOutcomePreview } = await import('../agent-display')
    expect(getAgentOutcomePreview(createAgentBlock({ status: 'failed' }))).toBe(
      'Failed · no captured output',
    )
    expect(
      getAgentOutcomePreview(
        createAgentBlock({
          status: 'failed',
          blocks: [
            {
              type: 'tool',
              toolName: 'read_files',
              toolCallId: 'f',
              input: {},
              outputRaw: [
                {
                  type: 'json',
                  value: { errorMessage: 'captured failure cause' },
                },
              ],
            },
          ],
        }),
      ),
    ).toContain('captured failure cause')
  })

  test('restored agents with missing lifecycle do not imply completion', async () => {
    const { getAgentOutcomePreview } = await import('../agent-display')
    expect(
      getAgentOutcomePreview(createAgentBlock({ status: undefined })),
    ).toBe('Outcome unknown · no captured output')
  })
  test('accepted NON_BLOCKING retains its exact verdict and pending proposal cannot attest it', async () => {
    const { getAgentOutcomeVerdict } = await import('../agent-display')
    const receipt = {
      type: 'tool' as const,
      toolName: 'set_output' as const,
      toolCallId: 'r',
      input: { status: 'NON_BLOCKING' } as never,
      lifecycle: 'succeeded' as const,
      outputRaw: [{ type: 'json', value: { success: true } }],
    }
    expect(
      getAgentOutcomeVerdict(
        createAgentBlock({ status: 'complete', blocks: [receipt] }),
      ),
    ).toBe('NON_BLOCKING')
    expect(
      getAgentOutcomeVerdict(
        createAgentBlock({
          status: 'complete',
          blocks: [{ ...receipt, lifecycle: 'running' }],
        }),
      ),
    ).toBeNull()
  })
})
