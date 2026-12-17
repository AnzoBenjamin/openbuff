import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  packageSdkNativeTarget,
  packageSdkRepositoryIntelligence,
  sdkNativePackageMembers,
  sdkNativeTargets,
  validateSdkNativeAssets,
} from '../../scripts/package-native'
import { nativeHeaderFixture } from '../../../test/fixtures/native-artifact'
import { verifyNativeExecutableTarget } from '../../../packages/indexer/src/native-artifact'
import {
  packageRepositoryIntelligence,
  validateRepositoryIntelligencePackage,
} from '../../../cli/scripts/repository-intelligence-package'

const repositoryRoot = path.resolve(import.meta.dir, '../../..')

describe('bundled native repository intelligence', () => {
  async function targetAssets(root: string) {
    const assets = path.join(root, 'assets')
    await mkdir(assets)
    for (const target of sdkNativeTargets) {
      const executable = path.join(root, `build-${target}`)
      await writeFile(executable, nativeHeaderFixture(target))
      await packageSdkNativeTarget({
        directory: path.join(assets, target),
        target,
        executable,
      })
    }
    return assets
  }

  test('production assembles all five targets and removes root assets that could shadow selection', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sdk-native-production-'))
    try {
      const assets = await targetAssets(root)
      const dist = path.join(root, 'dist')
      await mkdir(dist)
      await writeFile(path.join(dist, 'index.mjs'), 'existing bundle')
      for (const file of [
        'repository-intelligence-manifest.json',
        'openbuff-intelligence',
        'openbuff-intelligence.exe',
      ]) {
        await writeFile(path.join(dist, file), 'stale host artifact')
      }
      await packageSdkRepositoryIntelligence(dist, {
        env: {
          OPENBUFF_SDK_NATIVE_MODE: 'production',
          OPENBUFF_SDK_NATIVE_ASSETS_DIR: assets,
        },
      })
      expect((await readdir(dist)).sort()).toEqual(['index.mjs', 'native'])
      expect((await readdir(path.join(dist, 'native'))).sort()).toEqual(
        [...sdkNativeTargets].sort(),
      )
      await validateSdkNativeAssets(path.join(dist, 'native'))
      const members = await sdkNativePackageMembers(dist, true)
      expect(members).toHaveLength(10)
      expect(members).toContain('dist/native/linux-x64/openbuff-intelligence')
      expect(members).toContain(
        'dist/native/win32-x64/openbuff-intelligence.exe',
      )
      await writeFile(
        path.join(dist, 'repository-intelligence-manifest.json'),
        '{}',
      )
      await expect(sdkNativePackageMembers(dist, true)).rejects.toThrow(
        'host-only root native assets',
      )
      expect(await readFile(path.join(dist, 'index.mjs'), 'utf8')).toBe(
        'existing bundle',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('production refuses missing targets, malformed manifests, mismatched identity, corruption and extra entries', async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), 'sdk-native-invalid-production-'),
    )
    try {
      const assets = await targetAssets(root)
      const target = path.join(assets, 'linux-arm64')
      const manifestPath = path.join(
        target,
        'repository-intelligence-manifest.json',
      )
      const bytes = await readFile(manifestPath)
      const dist = path.join(root, 'dist')
      const assemble = () =>
        packageSdkRepositoryIntelligence(dist, {
          assetsDirectory: assets,
          mode: 'production',
          env: {},
        })
      await rm(manifestPath)
      await expect(assemble()).rejects.toThrow('missing native assets')
      await writeFile(manifestPath, '{broken-json')
      await expect(assemble()).rejects.toThrow(
        'Invalid repository intelligence manifest',
      )
      const manifest = JSON.parse(bytes.toString())
      await writeFile(
        manifestPath,
        JSON.stringify({ ...manifest, arch: 'x64' }),
      )
      await expect(assemble()).rejects.toThrow('target mismatch')
      await writeFile(
        manifestPath,
        JSON.stringify({ ...manifest, file: '../openbuff-intelligence' }),
      )
      await expect(assemble()).rejects.toThrow('Invalid native')
      await writeFile(manifestPath, bytes)
      await writeFile(path.join(target, 'openbuff-intelligence'), 'tampered')
      await expect(assemble()).rejects.toThrow('checksum mismatch')
      await writeFile(
        path.join(target, 'openbuff-intelligence'),
        nativeHeaderFixture('linux-x64'),
      )
      await writeFile(
        manifestPath,
        JSON.stringify({
          ...manifest,
          sha256: createHash('sha256')
            .update(nativeHeaderFixture('linux-x64'))
            .digest('hex'),
        }),
      )
      await expect(assemble()).rejects.toThrow('architecture mismatch')
      await rm(target, { recursive: true })
      await expect(assemble()).rejects.toThrow('all five')
      await mkdir(path.join(assets, 'other-target'))
      await expect(assemble()).rejects.toThrow('all five')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('production requires an absolute artifact root and never builds just the host', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sdk-native-mode-'))
    try {
      await expect(
        packageSdkRepositoryIntelligence(root, { mode: 'production', env: {} }),
      ).rejects.toThrow('absolute OPENBUFF_SDK_NATIVE_ASSETS_DIR')
      await expect(
        packageSdkRepositoryIntelligence(root, {
          assetsDirectory: '../untrusted',
        }),
      ).rejects.toThrow('absolute OPENBUFF_SDK_NATIVE_ASSETS_DIR')
      await expect(
        packageSdkRepositoryIntelligence(root, {
          assetsDirectory: root,
          mode: 'host',
        }),
      ).rejects.toThrow('requires production')
      await expect(
        packageSdkNativeTarget({ directory: root, target: '../linux-x64' }),
      ).rejects.toThrow('Unsupported SDK native target')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('machine checks reject arbitrary bytes and every relabelled platform or architecture', () => {
    for (const target of sdkNativeTargets) {
      const [platform, arch] = target.split('-')
      expect(() =>
        verifyNativeExecutableTarget(
          nativeHeaderFixture(target),
          platform!,
          arch!,
        ),
      ).not.toThrow()
      expect(() =>
        verifyNativeExecutableTarget(
          Buffer.from('arbitrary bytes'),
          platform!,
          arch!,
        ),
      ).toThrow('architecture mismatch')
      for (const other of sdkNativeTargets.filter(
        (other) => other !== target,
      )) {
        expect(() =>
          verifyNativeExecutableTarget(
            nativeHeaderFixture(other),
            platform!,
            arch!,
          ),
        ).toThrow('architecture mismatch')
      }
    }
  })

  test('SDK packages the current host sidecar next to both bundles with its protocol and checksum', async () => {
    const temporary = await mkdtemp(path.join(tmpdir(), 'sdk-native-package-'))
    try {
      const source = path.join(temporary, 'built-sidecar')
      const dist = path.join(temporary, 'dist')
      const bytes = nativeHeaderFixture(`${process.platform}-${process.arch}`)
      await writeFile(source, bytes)
      await packageSdkRepositoryIntelligence(dist, { executable: source })
      const manifest = JSON.parse(
        await readFile(
          path.join(dist, 'repository-intelligence-manifest.json'),
          'utf8',
        ),
      )
      expect(manifest).toEqual({
        protocolVersion: 2,
        backend: 'rust-sqlite',
        platform: process.platform,
        arch: process.arch,
        file:
          process.platform === 'win32'
            ? 'openbuff-intelligence.exe'
            : 'openbuff-intelligence',
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
      expect(await readFile(path.join(dist, manifest.file))).toEqual(bytes)
      expect(
        await validateRepositoryIntelligencePackage(
          dist,
          `${process.platform}-${process.arch}`,
          'rust-sqlite',
        ),
      ).toBe('rust-sqlite')
      expect(await sdkNativePackageMembers(dist)).toHaveLength(2)
      await expect(sdkNativePackageMembers(dist, true)).rejects.toThrow(
        'all five native targets',
      )
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  })

  test('Windows packages a verified .exe and rejects the wrong filename or digest', async () => {
    const temporary = await mkdtemp(
      path.join(tmpdir(), 'windows-native-package-'),
    )
    try {
      const source = path.join(temporary, 'artifact.exe')
      const output = path.join(temporary, 'package')
      await writeFile(source, 'windows-native-artifact')
      await packageRepositoryIntelligence({
        directory: output,
        target: 'win32-x64',
        repositoryRoot,
        executable: source,
      })
      expect(
        await validateRepositoryIntelligencePackage(
          output,
          'win32-x64',
          'rust-sqlite',
        ),
      ).toBe('rust-sqlite')
      await writeFile(
        path.join(output, 'openbuff-intelligence'),
        'foreign-sidecar',
      )
      await expect(
        validateRepositoryIntelligencePackage(
          output,
          'win32-x64',
          'rust-sqlite',
        ),
      ).rejects.toThrow('openbuff-intelligence.exe sidecar')
      await rm(path.join(output, 'openbuff-intelligence'))
      await writeFile(path.join(output, 'openbuff-intelligence.exe'), 'corrupt')
      await expect(
        validateRepositoryIntelligencePackage(
          output,
          'win32-x64',
          'rust-sqlite',
        ),
      ).rejects.toThrow('checksum mismatch')
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  })

  test('cross-target builds fail without a supplied sidecar and remove stale declarations', async () => {
    const temporary = await mkdtemp(
      path.join(tmpdir(), 'cross-native-package-'),
    )
    const target = process.platform === 'win32' ? 'linux-x64' : 'win32-x64'
    try {
      await writeFile(
        path.join(temporary, 'repository-intelligence-manifest.json'),
        '{"backend":"embedded"}',
      )
      await expect(
        packageRepositoryIntelligence({
          directory: temporary,
          target,
          repositoryRoot,
        }),
      ).rejects.toThrow('requires a target sidecar')
      await expect(
        readFile(path.join(temporary, 'repository-intelligence-manifest.json')),
      ).rejects.toThrow()
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === 'win32')(
    'refuses symlinked manifests, sidecars and non-executable POSIX assets',
    async () => {
      const temporary = await mkdtemp(
        path.join(tmpdir(), 'unsafe-native-package-'),
      )
      try {
        const source = path.join(temporary, 'artifact')
        const output = path.join(temporary, 'dist')
        await writeFile(source, 'native-artifact')
        await packageRepositoryIntelligence({
          directory: output,
          target: 'linux-x64',
          repositoryRoot,
          executable: source,
        })
        const executable = path.join(output, 'openbuff-intelligence')
        await chmod(executable, 0o600)
        await expect(
          validateRepositoryIntelligencePackage(
            output,
            'linux-x64',
            'rust-sqlite',
          ),
        ).rejects.toThrow('sidecar')
        await rm(executable)
        await symlink(source, executable)
        await expect(
          validateRepositoryIntelligencePackage(
            output,
            'linux-x64',
            'rust-sqlite',
          ),
        ).rejects.toThrow('sidecar')
        await rm(executable)
        await writeFile(executable, 'native-artifact', { mode: 0o755 })
        const manifest = path.join(
          output,
          'repository-intelligence-manifest.json',
        )
        const bytes = await readFile(manifest)
        await rm(manifest)
        const outside = path.join(temporary, 'manifest.json')
        await writeFile(outside, bytes)
        await symlink(outside, manifest)
        await expect(
          validateRepositoryIntelligencePackage(
            output,
            'linux-x64',
            'rust-sqlite',
          ),
        ).rejects.toThrow('Missing regular')
      } finally {
        await rm(temporary, { recursive: true, force: true })
      }
    },
  )
})
