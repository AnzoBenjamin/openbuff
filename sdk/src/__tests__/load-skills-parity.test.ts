import fs from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { loadSkills, loadSkillsDetailed } from '../skills/load-skills'

const skill = (root: string, dir: string, name = dir, desc = `${dir} skill`) => {
  const d = path.join(root, dir)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(
    path.join(d, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${dir}\n`,
  )
}

describe('loadSkills parity', () => {
  let tmp: string
  let home: string
  let cwd: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-parity-'))
    home = path.join(tmp, 'home')
    cwd = path.join(tmp, 'proj')
    skill(path.join(home, '.claude', 'skills'), 'shared', 'shared', 'home claude')
    skill(path.join(home, '.agents', 'skills'), 'shared', 'shared', 'home agents')
    skill(path.join(home, '.agents', 'skills'), 'global-only')
    skill(path.join(cwd, '.claude', 'skills'), 'shared', 'shared', 'proj claude')
    skill(path.join(cwd, '.agents', 'skills'), 'proj-only')
    skill(path.join(cwd, '.agents', 'skills'), 'mismatch', 'other-name')
    skill(path.join(cwd, '.agents', 'skills'), 'Bad_Name')
    fs.mkdirSync(path.join(cwd, '.agents', 'skills', 'nofront'), { recursive: true })
    fs.writeFileSync(path.join(cwd, '.agents', 'skills', 'nofront', 'SKILL.md'), '# no frontmatter\n')
  })

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  // Expected Object.assign merge over ~/.claude, ~/.agents, ./.claude, ./.agents
  // (later wins; invalid/mismatched/frontmatter-less skills dropped).
  const variants: [object, Record<string, string>][] = [
    [{}, { shared: 'proj claude', 'global-only': 'global-only skill', 'proj-only': 'proj-only skill' }],
    [{ includeProjectSkills: false }, { shared: 'home agents', 'global-only': 'global-only skill' }],
    [{ includeGlobalSkills: false }, { shared: 'proj claude', 'proj-only': 'proj-only skill' }],
  ]

  for (const [v, expected] of variants) {
    test(`matches legacy merge ${JSON.stringify(v)}`, async () => {
      const next = await loadSkills({ cwd, homeDir: home, ...v })
      const got = Object.fromEntries(
        Object.entries(next).map(([k, s]) => [k, s.description]),
      )
      expect(got).toEqual(expected)
      expect(Object.keys(got)).toEqual(Object.keys(expected))
    })
  }

  test('detailed snapshot exposes shadows, scopes and diagnostics', async () => {
    const snap = await loadSkillsDetailed({ cwd, homeDir: home })
    const shared = snap.entries.find((e) => e.id === 'shared')!
    expect(shared.scope).toBe('project')
    expect(shared.value.description).toBe('proj claude')
    expect(shared.shadows.map((s) => s.value.description)).toEqual([
      'home agents',
      'home claude',
    ])
    expect(snap.entries.find((e) => e.id === 'global-only')?.scope).toBe('global')
    const codes = snap.diagnostics.map((d) => d.code).sort()
    expect(codes).toEqual(['invalid_frontmatter', 'invalid_name', 'name_mismatch'])
  })
})
