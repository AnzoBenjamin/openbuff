import { describe, expect, test } from 'bun:test'

import browserUse from '../browser-use/browser-use'
import researcherDocs from '../researcher/researcher-docs'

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
    expect(browserUse.spawnerPrompt).toContain('user authorization')
    expect(browserUse.spawnerPrompt).not.toContain('Chrome: installed')

    const prompts = `${browserUse.systemPrompt}\n${browserUse.instructionsPrompt}`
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
  })
})
