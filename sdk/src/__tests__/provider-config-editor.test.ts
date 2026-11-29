import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createProviderPresetConfig,
  writeProviderConfigFile,
} from '../provider-config'
import {
  applyProviderConfigPatch,
  getProviderConfigEditTargets,
  previewProviderConfigPatch,
} from '../provider-config-editor'

import type { ProviderConfigPatch } from '../provider-config-editor'

let root: string
let cwd: string
let project: string
let globalDir: string
let env: NodeJS.ProcessEnv

const local = {
  baseURL: 'http://127.0.0.1:11434/v1',
  models: ['chat', 'backup'],
}
const save = (file: string, data: unknown) =>
  fs.writeFileSync(file, JSON.stringify(data))
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'))

beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-editor-')),
  )
  cwd = path.join(root, 'project')
  project = path.join(cwd, 'openbuff.json')
  globalDir = path.join(root, 'profile')
  env = { OPENBUFF_CONFIG_DIR: globalDir }
  fs.mkdirSync(cwd)
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('provider config scoped editor', () => {
  const addDefault = [
    { op: 'set', path: ['defaultModel'], value: 'local/chat' },
  ] as const

  test('fresh global writes use the canonical path and do not copy project declarations', () => {
    const canonical = path.join(globalDir, 'openbuff.json')
    save(project, {
      unrecognized: ['project-only'],
      sandbox: { mode: 'project' },
    })
    expect(getProviderConfigEditTargets({ cwd, env })).toEqual([
      { scope: 'global', path: canonical },
      { scope: 'project', path: project },
    ])
    const options = {
      cwd,
      env,
      scope: 'global' as const,
      patch: [
        { op: 'set', path: ['providers', 'local'], value: local },
        ...addDefault,
      ] as const,
    }
    const preview = previewProviderConfigPatch(options)
    expect(preview.loaded.config.defaultModel).toBe('local/chat')
    expect(preview.verification).toBe('preview')
    expect(preview.warnings).toEqual([])
    expect(fs.existsSync(globalDir)).toBe(false)
    const applied = applyProviderConfigPatch({
      ...options,
      expectedRevision: preview.revision,
    })
    expect(applied).toMatchObject({
      path: canonical,
      changed: true,
      verification: 'verified',
      warnings: [],
    })
    expect(applied.revision).not.toBe(preview.revision)
    expect(applied.loaded.sourceFiles?.providers?.local).toBe(canonical)
    expect(read(canonical)).toEqual({
      defaultModel: 'local/chat',
      providers: { local },
    })
    expect(read(project)).toEqual({
      unrecognized: ['project-only'],
      sandbox: { mode: 'project' },
    })
    if (process.getuid) expect(fs.statSync(canonical).mode & 0o777).toBe(0o600)
  })

  test('updates the legacy global alias in place until the canonical alias is present', () => {
    fs.mkdirSync(globalDir)
    const legacy = path.join(globalDir, 'provider-config.json')
    const canonical = path.join(globalDir, 'openbuff.json')
    save(legacy, { provider: { local }, unknown: { future: true } })
    const patch = [
      { op: 'set', path: ['provider', 'local', 'models'], value: ['chat'] },
    ] as const
    expect(
      applyProviderConfigPatch({ cwd, env, scope: 'global', patch }).path,
    ).toBe(legacy)
    expect(read(legacy)).toEqual({
      provider: { local: { ...local, models: ['chat'] } },
      unknown: { future: true },
    })
    expect(fs.existsSync(canonical)).toBe(false)
    const oldLegacy = fs.readFileSync(legacy, 'utf8')
    save(canonical, { providers: { local }, adaptiveReasoning: true })
    expect(
      applyProviderConfigPatch({ cwd, env, scope: 'global', patch: addDefault })
        .path,
    ).toBe(canonical)
    expect(fs.readFileSync(legacy, 'utf8')).toBe(oldLegacy)
    expect(read(canonical).adaptiveReasoning).toBe(true)
  })

  test('uses only the explicitly pinned file and resolves it against captured cwd', () => {
    const explicit = path.join(root, 'active.json')
    const pinned = { ...env, OPENBUFF_PROVIDER_CONFIG: '../active.json' }
    save(project, { other: true })
    save(explicit, { providers: { local } })
    expect(getProviderConfigEditTargets({ cwd, env: pinned })).toEqual([
      { scope: 'explicit', path: explicit },
    ])
    for (const scope of ['project', 'global'] as const) {
      expect(() =>
        applyProviderConfigPatch({
          cwd,
          env: pinned,
          scope,
          patch: addDefault,
        }),
      ).toThrow("only scope 'explicit'")
    }
    expect(() =>
      previewProviderConfigPatch({
        cwd,
        env: { ...pinned, OPENBUFF_PROVIDER_CONFIG: '.' },
        scope: 'explicit',
        patch: addDefault,
      }),
    ).toThrow('regular file')
    const active = applyProviderConfigPatch({
      cwd,
      env: pinned,
      scope: 'explicit',
      patch: addDefault,
    })
    expect(active.loaded.sourceFilePaths).toEqual([explicit])
    expect(read(project)).toEqual({ other: true })
    expect(fs.existsSync(globalDir)).toBe(false)
  })

  test('does not write an explicitly selected vault record or other sensitive file', () => {
    for (const relative of [
      'provider-credentials/obcred_1291655b-8ec0-47c2-abf4-8dd6fe4ee56b.credentials.json',
      '.aws/config',
    ]) {
      const file = path.join(cwd, relative)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      save(file, { fixture: true })
      const options = {
        cwd,
        env: { ...env, OPENBUFF_PROVIDER_CONFIG: relative },
        scope: 'explicit' as const,
        patch: addDefault,
      }
      expect(() => previewProviderConfigPatch(options)).toThrow('reserved file')
      expect(() => applyProviderConfigPatch(options)).toThrow('reserved file')
      expect(read(file)).toEqual({ fixture: true })
    }
  })

  test('preserves fragment bytes, routes, raw unknown values and security policy', () => {
    const fragment = path.join(root, 'remote-fragment.json')
    const originalFragment =
      '{ "failoverModels": ["local/backup"], "approvalMode": "strict" }\n'
    fs.writeFileSync(fragment, originalFragment)
    const policy = {
      sandbox: { mode: 'project', futurePolicy: { value: 1 } },
      approvalMode: 'strict',
      adaptiveReasoning: true,
    }
    const original = {
      ...policy,
      providers: { local },
      include: '../remote-fragment.json',
      defaultModel: { model: 'local/chat', reasoningEffort: 'high' },
      foreign: ['preserved'],
    }
    save(project, original)
    const pinned = { ...env, OPENBUFF_PROVIDER_CONFIG: project }
    const applied = applyProviderConfigPatch({
      cwd,
      env: pinned,
      scope: 'explicit',
      patch: [
        { op: 'unset', path: ['defaultModel', 'reasoningEffort'] },
        { op: 'set', path: ['failoverModels'], value: [] },
      ],
    })
    expect(applied.loaded.config.failoverModels).toEqual([])
    expect(applied.loaded.config.defaultReasoningEffort).toBeUndefined()
    expect(applied.loaded.config.approvalMode).toBe('strict')
    expect(applied.loaded.config.sandbox?.mode).toBe('project')
    expect(read(project)).toEqual({
      ...original,
      defaultModel: { model: 'local/chat' },
      failoverModels: [],
    })
    expect(fs.readFileSync(fragment, 'utf8')).toBe(originalFragment)
    const inherited = applyProviderConfigPatch({
      cwd,
      env: pinned,
      scope: 'explicit',
      patch: [{ op: 'unset', path: ['failoverModels'] }],
    })
    expect(inherited.loaded.config.failoverModels).toEqual(['local/backup'])
    expect(inherited.warnings.join('\n')).toContain('still has an inherited')
  })

  test('projects changes accurately when a later config layer or trust gate wins', () => {
    fs.mkdirSync(globalDir)
    save(path.join(globalDir, 'openbuff.json'), { providers: { local } })
    save(path.join(root, 'openbuff.json'), { defaultModel: 'local/backup' })
    const review = previewProviderConfigPatch({
      cwd,
      env,
      scope: 'global',
      patch: addDefault,
    })
    expect(review.loaded.config.defaultModel).toBe('local/backup')
    expect(review.warnings.join('\n')).toContain('shadowed')

    const gated = applyProviderConfigPatch({
      cwd,
      env,
      scope: 'project',
      patch: [
        {
          op: 'set',
          path: ['providers', 'gated'],
          value: {
            type: 'openai-compatible',
            apiKeyEnv: 'EDITOR_FIXTURE_UNUSED',
            baseURL: 'https://example.invalid/v1',
            models: ['chat'],
          },
        },
      ],
    })
    expect(gated.loaded.config.providers.gated).toBeUndefined()
    expect(gated.loaded.projectTrust?.status).not.toBe('trusted')
    expect(gated.warnings.join('\n')).toContain('withheld by trust')
    expect(read(project).providers.gated.apiKeyEnv).toBe(
      'EDITOR_FIXTURE_UNUSED',
    )
  })

  test('rejects stale revisions even for equal-size intervening writes and respects the lock', () => {
    const options = { cwd, env, scope: 'project' as const, patch: addDefault }
    save(project, { unknown: 'a' })
    const preview = previewProviderConfigPatch(options)
    save(project, { unknown: 'b' })
    expect(() =>
      applyProviderConfigPatch({
        ...options,
        expectedRevision: preview.revision,
      }),
    ).toThrow('Stale provider configuration revision')
    expect(read(project)).toEqual({ unknown: 'b' })

    const lock = `${project}.openbuff-edit.lock`
    fs.writeFileSync(lock, 'owned by another editor', {
      flag: 'wx',
      mode: 0o600,
    })
    expect(() => applyProviderConfigPatch(options)).toThrow(
      'concurrent provider configuration edit',
    )
    expect(fs.readFileSync(lock, 'utf8')).toBe('owned by another editor')
    fs.unlinkSync(lock)
    expect(applyProviderConfigPatch(options).changed).toBe(true)
    expect(applyProviderConfigPatch(options).changed).toBe(false)
    expect(read(project)).toEqual({ unknown: 'b', defaultModel: 'local/chat' })
  })

  test('rechecks the revision immediately before rename', () => {
    save(project, { otherEditor: false })
    const options = { cwd, env, scope: 'project' as const, patch: addDefault }
    const preview = previewProviderConfigPatch(options)
    const sync = fs.fsyncSync
    fs.fsyncSync = (fd) => {
      sync(fd)
      save(project, { otherEditor: true })
    }
    try {
      expect(() =>
        applyProviderConfigPatch({
          ...options,
          expectedRevision: preview.revision,
        }),
      ).toThrow('Stale provider configuration revision')
    } finally {
      fs.fsyncSync = sync
    }
    expect(read(project)).toEqual({ otherEditor: true })
    expect(fs.readdirSync(cwd)).toEqual(['openbuff.json'])
  })

  test('late cleanup failure never rolls back a completed replacement', () => {
    save(project, { previous: true })
    const unlink = fs.unlinkSync
    fs.unlinkSync = (file) => {
      if (String(file).endsWith('.openbuff-edit.lock'))
        throw new Error('simulated lock cleanup failure')
      unlink(file)
    }
    try {
      const result = applyProviderConfigPatch({
        cwd,
        env,
        scope: 'project',
        patch: addDefault,
      })
      expect(result.verification).toBe('verified')
    } finally {
      fs.unlinkSync = unlink
    }
    expect(read(project)).toEqual({
      previous: true,
      defaultModel: 'local/chat',
    })
  })

  test('rejects unsafe patch keys, include changes, non-JSON data and oversized input', () => {
    save(project, { approvalMode: 'strict' })
    const invalidPatches = [
      [{ op: 'set', path: ['constructor', 'prototype', 'bad'], value: true }],
      [{ op: 'set', path: ['agents', '__proto__'], value: 'x' }],
      [
        {
          op: 'set',
          path: ['extra'],
          value: JSON.parse('{"__proto__":{"bad":true}}'),
        },
      ],
      [
        {
          op: 'set',
          path: ['extra'],
          value: {
            get invalid() {
              throw new Error('must not run')
            },
          },
        },
      ],
      [{ op: 'set', path: ['extra'], value: 'x'.repeat(1_048_577) }],
      [{ op: 'unset', path: ['include'] }],
      [{ op: 'set', path: ['sandbox', 'mode'], value: 'not-a-mode' }],
    ] satisfies ProviderConfigPatch[]
    for (const patch of invalidPatches) {
      expect(() =>
        applyProviderConfigPatch({ cwd, env, scope: 'project', patch }),
      ).toThrow(/provider config/i)
    }
    expect(Object.hasOwn(Object.prototype, 'bad')).toBe(false)
    expect(read(project)).toEqual({ approvalMode: 'strict' })
    expect(fs.readdirSync(cwd)).toEqual(['openbuff.json'])
  })

  test.skipIf(process.platform === 'win32')(
    'rejects symlink escapes, hard links and writable-by-others targets',
    () => {
      const outside = path.join(root, 'outside.json')
      save(outside, { untouched: true })
      fs.symlinkSync(outside, project)
      const options = { cwd, env, scope: 'project' as const, patch: addDefault }
      expect(() => applyProviderConfigPatch(options)).toThrow('symlink')
      expect(() =>
        writeProviderConfigFile({
          cwd,
          config: { defaultModel: 'local/chat' },
          force: true,
        }),
      ).toThrow('symlink')
      fs.unlinkSync(project)
      fs.linkSync(outside, project)
      expect(() => applyProviderConfigPatch(options)).toThrow('hard link')
      fs.unlinkSync(project)
      save(project, {})
      fs.chmodSync(project, 0o666)
      expect(() => applyProviderConfigPatch(options)).toThrow(
        'not writable by other users',
      )
      fs.symlinkSync(cwd, globalDir, 'dir')
      expect(() =>
        applyProviderConfigPatch({ ...options, scope: 'global' }),
      ).toThrow('real directory, not a symlink')
      expect(read(outside)).toEqual({ untouched: true })
      expect(read(project)).toEqual({})
    },
  )
})

describe('legacy provider config writer', () => {
  test('adds a preset without weakening policies, materializing included routes or writing elsewhere', () => {
    const fragment = path.join(root, 'routes.json')
    const outsideBytes =
      '{ "defaultModel": "local/chat", "agents": { "repair-editor": "local/chat" } }\n'
    fs.writeFileSync(fragment, outsideBytes)
    const policy = {
      approvalMode: 'strict',
      sandbox: { mode: 'project' },
      adaptiveReasoning: false,
    }
    save(project, {
      ...policy,
      include: fragment,
      unknownKey: true,
      defaultReasoningEffort: 'low',
    })
    writeProviderConfigFile({
      cwd,
      config: createProviderPresetConfig('openai'),
    })
    expect(read(project)).toMatchObject({
      ...policy,
      include: fragment,
      unknownKey: true,
      defaultReasoningEffort: 'low',
    })
    expect(read(project).providers.openai).toBeDefined()
    expect(read(project).defaultModel).toBeUndefined()
    expect(read(project).agents['repair-editor']).toBeUndefined()
    expect(fs.readFileSync(fragment, 'utf8')).toBe(outsideBytes)
    writeProviderConfigFile({
      cwd,
      force: true,
      config: { providers: { local }, failoverModels: ['local/backup'] },
    })
    expect(read(project)).toMatchObject({
      ...policy,
      include: fragment,
      failoverModels: ['local/backup'],
    })
    expect(read(project).defaultReasoningEffort).toBeUndefined()
    expect(fs.readFileSync(fragment, 'utf8')).toBe(outsideBytes)
  })

  test('does not silently write an inactive project file under explicit selection', () => {
    const previous = process.env.OPENBUFF_PROVIDER_CONFIG
    process.env.OPENBUFF_PROVIDER_CONFIG = path.join(root, 'pinned.json')
    try {
      expect(() =>
        writeProviderConfigFile({ cwd, config: { providers: { local } } }),
      ).toThrow('pinned')
      expect(fs.existsSync(project)).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.OPENBUFF_PROVIDER_CONFIG
      else process.env.OPENBUFF_PROVIDER_CONFIG = previous
    }
  })
})
