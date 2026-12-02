import { describe, expect, test } from 'bun:test'

import { createCliAgent } from '../../.agents/lib/create-cli-agent'
import { CLI_AGENT_TERMINAL_PROFILE } from '../../.agents/lib/cli-agent-schemas'

describe('CLI wrapper receipt profile', () => {
  const agent = createCliAgent({
    id: 'fixture-cli',
    displayName: 'Fixture CLI',
    cliName: 'fixture',
    shortName: 'fixture',
    startCommand: 'fixture',
    permissionNote: 'none',
    model: 'fixture-model',
  })

  test('the receipt profile is the profile the template declares', () => {
    expect(agent.terminalPermissionProfile).toBe(CLI_AGENT_TERMINAL_PROFILE)
    const profileSchema = agent.outputSchema?.properties?.permissionProfile
    expect(profileSchema).toMatchObject({
      enum: [agent.terminalPermissionProfile],
    })
  })

  test('the prompt names the declared profile and does not claim a different one', () => {
    const prompt = agent.instructionsPrompt ?? ''
    expect(prompt).toContain(`"${agent.terminalPermissionProfile}"`)
    expect(prompt).not.toContain('full-access')
  })
})
