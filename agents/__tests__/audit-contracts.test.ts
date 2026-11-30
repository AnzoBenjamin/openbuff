import { describe, expect, test } from 'bun:test'

import browserUse from '../browser-use/browser-use'
import researcherDocs from '../researcher/researcher-docs'

type DocsContext = Parameters<NonNullable<typeof researcherDocs.handleSteps>>[0]
const agentState = {} as DocsContext['agentState']
const noop = () => {}
const logger = { debug: noop, info: noop, warn: noop, error: noop }

function startDocs(params: DocsContext['params']) {
  return researcherDocs.handleSteps!({ agentState, logger, params })
}

describe('audited specialist contracts', () => {
  test('browser-use advertises read-only inspection and requires an explicit browser opt-in', () => {
    expect(
      browserUse.inputSchema?.params?.properties?.interactionPolicy,
    ).toMatchObject({
      default: 'read-only',
      enum: ['read-only', 'allow-interactions'],
    })
    expect(browserUse.toolNames).not.toContain('run_terminal_command')
    expect(browserUse.terminalPermissionProfile).toBeUndefined()
    expect(browserUse.spawnerPrompt).toContain('allow-interactions')
    expect(browserUse.spawnerPrompt).not.toContain('Chrome: installed')
    const prompts = `${browserUse.systemPrompt}\n${browserUse.instructionsPrompt}`
    expect(prompts).toContain('an exact host-approved origin')
    expect(prompts).toContain('tab list/switch')
    expect(prompts).toContain('plan-only')
    expect(prompts).not.toContain('defaults to allow-interactions')
    expect(prompts).not.toContain('Chrome: installed')
    expect(prompts).toContain('Do not generate all media types')
    expect(prompts).toContain('Use PDF only')
    expect(prompts).toContain('recording start/stop only')
    expect(prompts).not.toContain(
      'explicitly exercise screenshot, pdf, and recording',
    )
  })

  test('researcher-docs exposes structured source, version, and failure state', () => {
    expect(researcherDocs.outputMode).toBe('structured_output')
    expect(researcherDocs.outputSchema?.required).toEqual([
      'status',
      'answer',
      'source',
      'version',
    ])
    expect(researcherDocs.outputSchema?.properties?.status).toMatchObject({
      enum: ['answered', 'partial', 'failed'],
    })
    expect(researcherDocs.outputSchema?.properties).toHaveProperty('failure')
    expect(researcherDocs.outputSchema?.properties).toHaveProperty('failureCode')
    expect(researcherDocs.inputSchema?.params?.properties).toHaveProperty('libraryId')
    expect(researcherDocs.inputSchema?.params?.properties).toHaveProperty('ref')
    expect(researcherDocs.toolNames).toEqual(['read_docs', 'set_output'])
    expect(researcherDocs.spawnableAgents).toEqual([])
    expect(researcherDocs.spawnerPrompt).toMatch(/official version-pinned URL.*researcher-web/)
    expect(researcherDocs.instructionsPrompt).toContain('resolvedRef')
  })

  test('structured documentation pins are dispatched verbatim and an exactness gap ends the child', () => {
    const generator = startDocs({ libraryTitle: 'React', topic: 'hooks', libraryId: '/facebook/react', ref: 'v17.0.2' })
    expect(generator.next().value).toMatchObject({
      toolName: 'read_docs',
      input: { libraryTitle: 'React', topic: 'hooks', libraryId: '/facebook/react', ref: 'v17.0.2' },
    })
    expect(generator.next({
      agentState,
      stepsComplete: true,
      toolResult: [{ type: 'json', value: {
        status: 'wrong_version',
        reason: 'No verified version',
        nextStep: 'Only the parent can hand off an official version-pinned URL.',
      } }],
    }).value).toMatchObject({
      toolName: 'set_output',
      input: {
        status: 'failed', answer: '', source: 'unknown', version: 'unknown',
        failureCode: 'wrong_version', failure: expect.stringContaining('official version-pinned URL'),
      },
    })
    expect(generator?.next().done).toBe(true)
  })

  test('researcher-docs does not accept unqualified docs for a structured pin', () => {
    const generator = startDocs({ libraryTitle: 'React', ref: 'v17.0.2' })
    generator.next()
    expect(generator.next({
      agentState,
      stepsComplete: true,
      toolResult: [{ type: 'json', value: { documentation: 'latest', library: { id: '/facebook/react', branch: 'main' } } }],
    }).value).toMatchObject({
      toolName: 'set_output',
      input: { status: 'failed', answer: '', failureCode: 'unavailable' },
    })
  })
})
