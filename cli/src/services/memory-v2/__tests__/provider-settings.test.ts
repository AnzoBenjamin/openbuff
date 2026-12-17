import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

import { memoryV2ClientConfigFromProvider } from '../../../utils/codebuff-client'
import { getMemoryAuthoritySelection } from '../../../utils/env'
import { openBunSQLiteMemoryRepository } from '../bun-sqlite-memory-repository'
import {
  ProjectMemoryV2Provider,
  type MemoryV2ProviderBundle,
} from '../provider'

let dir: string, root: string, profile: string, env: NodeJS.ProcessEnv
let provider: ProjectMemoryV2Provider
const leases: MemoryV2ProviderBundle[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'openbuff-memory-policy-'))
  root = join(dir, 'project-a')
  profile = join(dir, 'profile')
  mkdirSync(root)
  mkdirSync(profile, { mode: 0o700 })
  env = { OPENBUFF_CONFIG_DIR: profile }
  provider = new ProjectMemoryV2Provider(undefined, undefined, () => env)
})
afterEach(async () => {
  await provider.close()
  for (const lease of leases.splice(0)) await lease.release()
  rmSync(dir, { recursive: true, force: true })
})

async function acquire(project = root) {
  const result = await provider.open(project)
  if (result.status !== 'available') throw new Error(result.degradation)
  leases.push(result)
  return result
}

function configure(memory: object, indexing = false) {
  writeFileSync(
    join(profile, 'openbuff.json'),
    JSON.stringify({
      indexing: { enabled: indexing },
      intelligence: { memory },
    }),
  )
}

describe('CLI memory policy', () => {
  test('disabling at the selected project root suppresses SQLite and V1 fallback for every authority', async () => {
    for (const indexing of [true, false]) {
      configure({ enabled: true }, indexing)
      writeFileSync(
        join(root, 'openbuff.json'),
        JSON.stringify({
          intelligence: { memory: { enabled: false } },
        }),
      )
      for (const raw of ['sqlite-v2-opt-in', 'shadow-v2', 'json-v1']) {
        const result = await provider.open(
          root,
          getMemoryAuthoritySelection(raw),
        )
        if (result.status === 'available') leases.push(result)
        expect(result).toMatchObject({
          status: 'unavailable',
          requestedAuthority: raw,
          effectiveAuthority: 'disabled',
          reason: 'disabled',
          retryable: false,
        })
        if (result.effectiveAuthority !== 'disabled')
          throw Error('Expected disabled memory')
        expect(memoryV2ClientConfigFromProvider(result)).toEqual({
          projectId: result.projectId,
          authority: 'sqlite-v2-opt-in',
          capture: 'off',
        })
      }
      expect(existsSync(join(root, '.openbuff', 'memory'))).toBe(false)
    }
  })

  test('an explicit relative selection follows the invocation across project roots', async () => {
    const selected = join(profile, 'selected.json')
    writeFileSync(
      selected,
      JSON.stringify({ intelligence: { memory: { enabled: false } } }),
    )
    const project = join(root, ...Array<string>(12).fill('nested'))
    mkdirSync(project, { recursive: true })
    env.OPENBUFF_PROVIDER_CONFIG = relative(process.cwd(), selected)
    const result = await provider.open(project)
    if (result.status === 'available') leases.push(result)
    expect(result).toMatchObject({
      effectiveAuthority: 'disabled',
      reason: 'disabled',
    })
    expect(existsSync(join(project, '.openbuff', 'memory'))).toBe(false)
  })

  test('memory works with indexing off and SQLite enforces the effective rolling limits', async () => {
    configure({
      retention: { archiveDays: 2, maxSnapshots: 1, maxLogicalBytes: 65536 },
    })
    const { repository } = await acquire()
    const now = Date.now()
    const saved = await repository.persistContextArchiveSnapshots({
      runId: 'policy-run',
      snapshots: [now - 2000, now - 1000].map((archivedAt) => ({
        archivedAt,
        action: 'semantic_compaction',
        keepRecentSteps: 1,
        messages: [
          {
            role: 'tool',
            toolCallId: `call-${archivedAt}`,
            toolName: 'read_files',
            content: [{ type: 'json', value: 'body' }],
          },
        ],
      })),
    })
    expect(saved.retention).toMatchObject({
      mode: 'rolling',
      ttlMs: 172800000,
      maxBytes: 65536,
      retainedSnapshots: 1,
      droppedSnapshots: 1,
    })
    const loaded = await repository.loadContextArchiveSnapshots()
    expect(loaded.snapshots.map((s) => s.archivedAt)).toEqual([now - 1000])
  })

  test('only reuses matching leases and keeps retired leases alive until release', async () => {
    configure({ retention: { archiveDays: 1 } })
    const first = await acquire()
    const same = await acquire()
    expect(same.repository).toBe(first.repository)
    await same.release()
    configure({ retention: { archiveDays: 12 } })
    const changed = await acquire()
    expect(changed.repository).not.toBe(first.repository)
    expect(
      (await first.repository.loadContextArchiveSnapshots()).retention?.ttlMs,
    ).toBe(86400000)
    expect(
      (await changed.repository.loadContextArchiveSnapshots()).retention?.ttlMs,
    ).toBe(12 * 86400000)
    await first.release()
    expect((await first.repository.loadContextArchiveSnapshots()).status).toBe(
      'unavailable',
    )
    configure({ enabled: false })
    expect(await provider.open(root)).toMatchObject({ reason: 'disabled' })
    await changed.release()
    expect(
      (await changed.repository.loadContextArchiveSnapshots()).status,
    ).toBe('unavailable')
  })

  test('a pending open cannot publish after policy changes', async () => {
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    let opens = 0
    provider = new ProjectMemoryV2Provider(
      async (project) => {
        if (++opens === 1) await gate
        return openBunSQLiteMemoryRepository({ repositoryRoot: project })
      },
      undefined,
      () => env,
    )
    configure({ retention: { archiveDays: 1 } })
    const stale = provider.open(root)
    configure({ retention: { archiveDays: 22 } })
    const current = provider.open(root)
    resume()
    const [oldResult, newResult] = await Promise.all([stale, current])
    for (const result of [oldResult, newResult]) {
      if (result.status === 'available') leases.push(result)
    }
    expect(opens).toBe(2)
    expect(oldResult).toMatchObject({ reason: 'reset-during-open' })
    expect(newResult.status).toBe('available')
  })

  test('global preferences follow the private profile across projects and revocation survives reopen', async () => {
    const other = join(dir, 'project-b')
    mkdirSync(other)
    const first = await acquire()
    const now = new Date().toISOString()
    const preference = {
      schemaVersion: 1 as const,
      author: 'operator' as const,
      key: 'runner',
      value: 'bun',
      preferenceId: 'pref:runner',
      scope: 'user-global' as const,
      repoPaths: [],
      sourceEvidenceIds: [],
      createdAt: now,
      updatedAt: now,
    }
    expect(
      (
        await first.operator.preferences({
          action: 'set',
          mode: 'apply',
          preference,
        })
      ).outcome,
    ).toBe('applied')
    await first.repository.upsertPreference({
      ...preference,
      preferenceId: 'pref:local',
      key: 'local',
      scope: 'project',
      projectId: first.projectId,
      repoPaths: ['private.ts'],
    })
    const file = join(profile, 'memory', 'preferences.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      schemaVersion: 1,
      revision: 1,
      records: [preference],
    })
    if (process.platform !== 'win32') {
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
    const list = (lease: MemoryV2ProviderBundle) =>
      lease.repository.listPreferences({
        projectId: lease.projectId,
        includeGlobal: true,
      })
    await first.release()
    const second = await acquire(other)
    expect(await list(second)).toEqual([preference])
    env.OPENBUFF_CONFIG_DIR = join(dir, 'another-profile')
    const isolated = await acquire(other)
    expect(isolated.repository).not.toBe(second.repository)
    expect(await list(isolated)).toEqual([])
    env.OPENBUFF_CONFIG_DIR = profile
    expect(
      (
        await second.operator.preferences({
          action: 'revoke',
          mode: 'apply',
          scope: 'user-global',
          preferenceId: preference.preferenceId,
          revokedBy: 'operator',
        })
      ).outcome,
    ).toBe('applied')
    await second.release()
    await provider.close()
    expect((await list(await acquire())).map((item) => item.key)).toEqual([
      'local',
    ])
  })

  test.skipIf(process.platform === 'win32')(
    'rechecks existing preference permissions before reusing a lease',
    async () => {
      const directory = join(profile, 'memory')
      const file = join(directory, 'preferences.json')
      mkdirSync(directory, { mode: 0o700 })
      writeFileSync(file, '[]', { mode: 0o600 })
      const first = await acquire()
      chmodSync(file, 0o644)
      const result = await provider.open(root)
      if (result.status === 'available') leases.push(result)
      expect(result).toMatchObject({
        status: 'unavailable',
        effectiveAuthority: 'disabled',
        reason: 'configuration-unavailable',
      })
      await first.release()
      expect(
        (await first.repository.loadContextArchiveSnapshots()).status,
      ).toBe('unavailable')
    },
  )

  test('refuses user storage inside the project, including redirected profile directories', async () => {
    env.OPENBUFF_CONFIG_DIR = join(root, 'profile')
    const inside = await provider.open(root)
    if (inside.status === 'available') leases.push(inside)
    expect(inside).toMatchObject({ status: 'unavailable' })
    env.OPENBUFF_CONFIG_DIR = profile
    symlinkSync(root, join(profile, 'memory'), 'junction')
    const redirected = await provider.open(root)
    if (redirected.status === 'available') leases.push(redirected)
    expect(redirected).toMatchObject({ status: 'unavailable' })
    expect(existsSync(join(root, 'preferences.json'))).toBe(false)
  })
})
