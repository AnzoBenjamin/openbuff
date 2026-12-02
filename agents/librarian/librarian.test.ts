import { describe, expect, test } from 'bun:test'

import librarian from './librarian'

import type { AgentStepContext } from '../types/agent-definition'

const repoUrl = 'https://github.com/ExpressJS/Express.git/'
const cloneDir = '/tmp/openbuff-librarian-A1b2c3/checkout'
const checkout = {
  schemaVersion: 1,
  custodyId: 'fixture-id',
  agentId: 'librarian-fixture',
  requestedRepoUrl: repoUrl,
  repoUrl: 'https://github.com/expressjs/express',
  cloneDir,
}

type Resume = NonNullable<Parameters<ReturnType<NonNullable<typeof librarian.handleSteps>>['next']>[0]>
const logger = { debug() {}, info() {}, warn() {}, error() {} }

function start(config: Record<string, unknown> = {}) {
  return librarian.handleSteps!({
    config,
    logger,
    agentState: { agentId: checkout.agentId } as AgentStepContext['agentState'],
    params: { repoUrl, retainClone: true, librarianCheckout: checkout },
    prompt: 'What is the entry point?',
  })
}

function resumed(output?: unknown, text?: string): Resume {
  return {
    stepsComplete: true,
    agentState: {
      output,
      messageHistory: text ? [{ role: 'assistant', content: [{ type: 'text', text }] }] : [],
    },
  } as Resume
}

describe('librarian handleSteps', () => {
  test('no host receipt means no exploration; caller parameters cannot supply one', () => {
    expect(start().next().value).toMatchObject({
      toolName: 'set_output',
      input: { status: 'failed', error: expect.stringContaining('host') },
    })
    expect(librarian.terminalPermissionProfile).toBe('read-only')
    expect(librarian.programmaticToolNames ?? []).not.toContain('run_terminal_command')
  })

  test.each([
    { ...checkout, schemaVersion: 2 },
    { ...checkout, agentId: 'different-actor' },
    { ...checkout, requestedRepoUrl: 'https://github.com/acme/repo' },
    { ...checkout, cloneDir: '/tmp/someone-elses-checkout' },
  ])('refuses unknown or mismatching handoffs (%p)', (librarianCheckout) => {
    expect(start({ librarianCheckout }).next().value).toMatchObject({
      toolName: 'set_output', input: { status: 'failed' },
    })
  })

  test('PLAN refuses even with an otherwise positive handoff', () => {
    expect(start({ planOnly: true, librarianCheckout: checkout }).next().value).toMatchObject({
      toolName: 'set_output',
      input: { status: 'failed', error: expect.stringContaining('researcher-web') },
    })
  })

  test('with a matching host handoff the model explores and supplies answer fields only', () => {
    const generator = start({ librarianCheckout: checkout })
    expect(generator.next().value).toMatchObject({
      toolName: 'add_message', input: { content: expect.stringContaining(cloneDir) },
    })
    expect(generator.next().value).toBe('STEP_ALL')
    expect(generator.next(resumed({ status: 'answered', answer: 'index.js', relevantFiles: [] })).done).toBe(true)
    expect(librarian.outputSchema?.properties).not.toHaveProperty('cloneRetained')
  })

  test('guides one retry, then harvests an answer without claiming custody', () => {
    const generator = start({ librarianCheckout: checkout })
    generator.next()
    expect(generator.next().value).toBe('STEP_ALL')
    expect(generator.next(resumed({ answer: 'missing status' })).value).toMatchObject({
      toolName: 'add_message', input: { content: expect.stringContaining('relevantFiles') },
    })
    expect(generator.next().value).toBe('STEP')
    expect(generator.next(resumed(undefined, 'The entry point is index.js.')).value).toEqual({
      toolName: 'set_output',
      input: { status: 'answered', answer: 'The entry point is index.js.', relevantFiles: [], agentHarvestedFallback: true },
      includeToolCall: false,
    })
    expect(generator.next().done).toBe(true)
  })

  test('an empty answer after the retry fails explicitly', () => {
    const generator = start({ librarianCheckout: checkout })
    generator.next()
    generator.next()
    generator.next(resumed())
    expect(generator.next().value).toBe('STEP')
    expect(generator.next(resumed()).value).toMatchObject({
      toolName: 'set_output', input: { status: 'failed', answer: '' },
    })
    expect(generator.next().done).toBe(true)
  })
})

// Retain the old entry guard for consumers of this test module; the public
// clone smoke is intentionally replaced by the runtime's offline fixtures.
export function shouldRunLibrarianAgentTest(
  env: NodeJS.ProcessEnv = process.env,
  isMain = import.meta.main,
): boolean {
  return isMain && env.OPENBUFF_RUN_LIBRARIAN_AGENT_TEST === '1'
}

if (shouldRunLibrarianAgentTest()) {
  console.error('Use bun test agents/librarian/librarian.test.ts packages/agent-runtime/src/__tests__/librarian-cleanup.test.ts (offline).')
  process.exitCode = 1
}
