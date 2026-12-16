import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadProviderConfigSync } from '../provider-config'

let dir: string, profile: string, cwd: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'openbuff-memory-config-'))
  profile = join(dir, 'profile')
  cwd = join(dir, 'project')
  mkdirSync(profile)
  mkdirSync(cwd)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function write(directory: string, memory: object, file = 'openbuff.json') {
  writeFileSync(
    join(directory, file),
    JSON.stringify({ intelligence: { memory } }),
  )
}
function load(trusted = false) {
  return loadProviderConfigSync({
    cwd,
    env: {
      OPENBUFF_CONFIG_DIR: profile,
      OPENBUFF_TRUST_PROJECT_CONFIG: trusted ? '1' : '0',
    },
  }).config.intelligence?.memory
}

const user = {
  enabled: false,
  retention: { archiveDays: 2, maxSnapshots: 1000, maxLogicalBytes: 131072 },
  strategyAdaptation: { enabled: false, maxRankDelta: 0.03 },
}
const project = {
  enabled: true,
  retention: { archiveDays: 90, maxSnapshots: 3, maxLogicalBytes: 524288 },
  strategyAdaptation: { enabled: true, maxRankDelta: 0.1 },
}

describe('effective memory settings', () => {
  test('untrusted overrides can only tighten each user limit, trusted overrides apply normally', () => {
    write(profile, user)
    write(cwd, project)
    expect(load()).toEqual({
      ...user,
      retention: { ...user.retention, maxSnapshots: 3 },
    })
    expect(load(true)).toEqual(project)
  })

  test('untrusted projects cannot relax defaults or opt in to adaptation', () => {
    write(cwd, project)
    expect(load()).toEqual({
      enabled: true,
      retention: { archiveDays: 30, maxSnapshots: 3, maxLogicalBytes: 524288 },
      strategyAdaptation: { enabled: false, maxRankDelta: 0.1 },
    })
  })

  test('partial declarations and unrelated intelligence settings preserve earlier policy', () => {
    write(profile, user, 'provider-config.json')
    write(profile, { retention: { archiveDays: 10 } })
    writeFileSync(
      join(cwd, 'openbuff.json'),
      JSON.stringify({ intelligence: { watchBudget: { maxWatches: 64 } } }),
    )
    expect(load()).toEqual({
      ...user,
      retention: { ...user.retention, archiveDays: 10 },
    })
  })

  test('a project file included from user config retains its project restrictions', () => {
    write(profile, user, 'provider-config.json')
    write(cwd, project, 'fragment.json')
    writeFileSync(
      join(profile, 'openbuff.json'),
      JSON.stringify({ include: ['../project/fragment.json'] }),
    )
    expect(load()).toEqual({
      ...user,
      retention: { ...user.retention, maxSnapshots: 3 },
    })
  })
})
