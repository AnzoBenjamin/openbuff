import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  repositoryIntelligenceCacheKey,
  verifyBundledRepositoryIntelligence,
} from '../repository-intelligence-native'

test('native store identity depends on the source store, independently of executable upgrades', () => {
  expect(repositoryIntelligenceCacheKey('/tmp/project/store')).toBe(
    repositoryIntelligenceCacheKey('/tmp/project/./store'),
  )
  expect(repositoryIntelligenceCacheKey('/tmp/project/store')).not.toBe(
    repositoryIntelligenceCacheKey('/tmp/other/store'),
  )
  expect(repositoryIntelligenceCacheKey('/tmp/project/store')).toMatch(
    /^[a-f0-9]{24}$/,
  )
  expect(
    repositoryIntelligenceCacheKey('/tmp/worktree-a/store', '/tmp/repo/.git'),
  ).toBe(
    repositoryIntelligenceCacheKey('/tmp/worktree-b/store', '/tmp/repo/.git'),
  )
})

test('bundled initialization verifies Windows executable identity and fails closed for missing or corrupt native assets', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cli-native-verify-'))
  const options = {
    directory,
    platform: 'win32' as const,
    arch: 'x64',
    required: true,
  }
  try {
    await expect(verifyBundledRepositoryIntelligence(options)).rejects.toThrow(
      'Missing bundled',
    )
    const manifest = {
      backend: 'rust-sqlite',
      protocolVersion: 2,
      platform: 'win32',
      arch: 'x64',
      file: 'openbuff-intelligence.exe',
      sha256: createHash('sha256').update('windows-native').digest('hex'),
    }
    await writeFile(path.join(directory, manifest.file), 'windows-native')
    await writeFile(
      path.join(directory, 'repository-intelligence-manifest.json'),
      JSON.stringify(manifest),
    )
    expect(await verifyBundledRepositoryIntelligence(options)).toBe(
      path.join(directory, manifest.file),
    )
    await writeFile(path.join(directory, manifest.file), 'corrupt')
    await expect(verifyBundledRepositoryIntelligence(options)).rejects.toThrow(
      'integrity verification',
    )
    await writeFile(
      path.join(directory, 'repository-intelligence-manifest.json'),
      JSON.stringify({ ...manifest, backend: 'embedded', protocolVersion: 1 }),
    )
    await expect(verifyBundledRepositoryIntelligence(options)).rejects.toThrow(
      'integrity verification',
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
