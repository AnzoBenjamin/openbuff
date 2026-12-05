import { afterEach, describe, expect, test } from 'bun:test'

import {
  __resetSkillRegistryForTests,
  getDisabledSkills,
  getLoadedSkills,
  getSkillSettingsDiagnostics,
  initializeSkillRegistry,
} from '../skill-registry'

const skill = (name: string) => ({
  name,
  description: `${name} skill`,
  content: '',
  filePath: `/p/.agents/skills/${name}/SKILL.md`,
})
const loadSkills = async () => ({ meta: skill('meta'), other: skill('other') })
const settings = (skills: Record<string, { enabled?: boolean }>, diagnostics: any[] = []) =>
  async () => ({ settings: { skills, mcpServers: {} }, sources: ['/p/.agents/extensions.json'], diagnostics })

describe('skill registry + extensions.json', () => {
  afterEach(() => __resetSkillRegistryForTests())

  test('no settings: all skills loaded (unchanged behavior)', async () => {
    await initializeSkillRegistry({}, { getRoot: () => '/p', loadSkills, loadSettings: settings({}) })
    expect(Object.keys(getLoadedSkills())).toEqual(['meta', 'other'])
    expect(getDisabledSkills()).toEqual({})
    expect(getSkillSettingsDiagnostics()).toEqual([])
  })

  test('enabled:false hides the skill but keeps it for the UI', async () => {
    await initializeSkillRegistry({}, { getRoot: () => '/p', loadSkills, loadSettings: settings({ other: { enabled: false } }) })
    expect(Object.keys(getLoadedSkills())).toEqual(['meta'])
    expect(Object.keys(getDisabledSkills())).toEqual(['other'])
  })

  test('unknown name warns; settings load failure keeps all skills', async () => {
    await initializeSkillRegistry({}, { getRoot: () => '/p', loadSkills, loadSettings: settings({ typo: { enabled: false } }) })
    expect(getSkillSettingsDiagnostics().map((d) => d.code)).toEqual(['invalid_name'])
    await initializeSkillRegistry({}, {
      getRoot: () => '/p', loadSkills,
      loadSettings: async () => { throw new Error('boom') },
    })
    expect(Object.keys(getLoadedSkills())).toEqual(['meta', 'other'])
  })
})
