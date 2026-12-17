import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { resolveNativeIntelligenceExecutable } from './native-executable'
import { nativeHeaderFixture } from '../../../test/fixtures/native-artifact'

const binName =
  process.platform === 'win32'
    ? 'openbuff-intelligence.exe'
    : 'openbuff-intelligence'
const releaseBin = path.resolve(
  import.meta.dir,
  '../../../rust/target/release',
  binName,
)
const skipNative =
  !existsSync(releaseBin) &&
  process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'

async function manifest(
  directory: string,
  changes: Record<string, unknown> = {},
) {
  const binary = path.join(directory, binName)
  await writeFile(
    path.join(directory, 'repository-intelligence-manifest.json'),
    JSON.stringify({
      backend: 'rust-sqlite',
      protocolVersion: 2,
      file: binName,
      platform: process.platform,
      arch: process.arch,
      sha256: createHash('sha256')
        .update(await readFile(binary))
        .digest('hex'),
      ...changes,
    }),
  )
}

async function installedProbe(format: 'esm' | 'cjs') {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'ob-install-')))
  const buildDir = path.join(root, 'build')
  const installed = path.join(root, 'consumer/node_modules/@openbuff/sdk/dist')
  const workspace = path.join(root, 'consumer/workspace')
  const runtimeDir = path.join(root, 'runtime')
  const entry = path.join(root, 'probe.ts')
  await Promise.all([
    mkdir(buildDir),
    mkdir(installed, { recursive: true }),
    mkdir(workspace, { recursive: true }),
    mkdir(runtimeDir, { mode: 0o700 }),
  ])
  await writeFile(
    path.join(workspace, 'README.md'),
    '# InstalledSourceCanary\n',
  )
  await writeFile(
    entry,
    `
    import { resolveNativeIntelligenceExecutable } from ${JSON.stringify(path.join(import.meta.dir, 'native-executable.ts'))};
    import { createSourceIndex } from ${JSON.stringify(path.join(import.meta.dir, 'source-index.ts'))};
    import { closeIndexStorage } from ${JSON.stringify(path.join(import.meta.dir, 'durable-index-store.ts'))};
    import { writeFile, rm } from 'node:fs/promises';
    import path from 'node:path';
    export { resolveNativeIntelligenceExecutable as resolve, createSourceIndex };
    export async function probe(root, runtimeDir, lifecycle = false) {
      const executable = await resolveNativeIntelligenceExecutable({});
      const source = createSourceIndex({ root, config: {}, env: { XDG_RUNTIME_DIR: runtimeDir } });
      let backend;
      try {
        const answer = await source.query('InstalledSourceCanary', { timeoutMs: 10000 });
        backend = answer.status.backend;
        let edited, deleted;
        if (lifecycle) {
          const feature = path.join(root, 'feature.ts');
          await writeFile(feature, 'export function originalCanary() {}\\n');
          await source.changed({ changedPaths: ['feature.ts'], complete: true });
          const original = await source.query('originalCanary');
          await writeFile(feature, 'export function modifiedCanary() {}\\n');
          await source.changed({ changedPaths: ['feature.ts'], complete: true });
          edited = original.results.some(row => row.symbols?.includes('originalCanary')) &&
            (await source.query('modifiedCanary')).results.some(row => row.symbols?.includes('modifiedCanary')) &&
            !(await source.query('originalCanary')).results.some(row => row.symbols?.includes('originalCanary'));
          await rm(feature);
          await source.changed({ changedPaths: ['feature.ts'], complete: true });
          deleted = !(await source.query('modifiedCanary')).results.some(row => row.path === 'feature.ts');
        }
        return { executable: executable ?? null, backend, ready: answer.ready, paths: answer.results.map(row => row.path),
          ...(lifecycle ? { edited, deleted } : {}) };
      } finally {
        if (backend === 'rust-sqlite') await (await source.nativeClient()).shutdown();
        await source.close();
        await closeIndexStorage(root);
      }
    }
  `,
  )
  const filename = format === 'esm' ? 'index.mjs' : 'index.cjs'
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: buildDir,
    target: 'node',
    format,
    naming: filename,
    env: 'disable',
    banner:
      format === 'esm'
        ? "import { fileURLToPath as __assetURLToPath } from 'node:url';\nconst __OPENBUFF_SDK_BUNDLE_DIR__ = () => __assetURLToPath(new URL('.', import.meta.url));"
        : "const __OPENBUFF_SDK_BUNDLE_DIR__ = () => require('node:path').dirname(module.filename);",
    ...(format === 'cjs'
      ? {
          define: {
            'import.meta.url': 'undefined',
            'import.meta': 'undefined',
          },
        }
      : {}),
  })
  if (!built.success) throw new Error(built.logs.map(String).join('\n'))
  await copyFile(path.join(buildDir, filename), path.join(installed, filename))
  // Relocation must not leave a resolver dependent on the compiler's tree.
  await rm(buildDir, { recursive: true })
  const installedEntry = path.join(installed, filename)
  const imported =
    format === 'esm'
      ? `await import(${JSON.stringify(pathToFileURL(installedEntry).href)})`
      : `createRequire(import.meta.url)(${JSON.stringify(installedEntry)})`
  const run = (
    expression = `module.probe(${JSON.stringify(workspace)}, ${JSON.stringify(runtimeDir)})`,
  ) =>
    execFileSync(
      'node',
      [
        '--input-type=module',
        '--eval',
        `import { createRequire } from 'node:module'; const module = ${imported}; console.log(JSON.stringify(await ${expression}));`,
      ],
      {
        cwd: workspace,
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          ...process.env,
          CODEBUFF_IS_BINARY: '',
          OPENBUFF_INTELLIGENCE_BINARY: '',
          OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE: '',
          OPENBUFF_REPOSITORY_AUTHORITY_SOCKET: '',
        },
        stdio: 'pipe',
      },
    ).trim()
  return { root, installed, workspace, runtimeDir, run }
}

describe('native executable discovery', () => {
  test('only admits an explicit absolute regular override and checkout siblings', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ob-resolver-'))
    try {
      const binary = path.join(root, 'selected')
      await writeFile(binary, 'selected')
      expect(
        await resolveNativeIntelligenceExecutable({
          OPENBUFF_INTELLIGENCE_BINARY: binary,
        }),
      ).toBe(binary)
      await expect(
        resolveNativeIntelligenceExecutable({
          OPENBUFF_INTELLIGENCE_BINARY: 'selected',
        }),
      ).rejects.toThrow('absolute')
      await expect(
        resolveNativeIntelligenceExecutable({
          OPENBUFF_INTELLIGENCE_BINARY: root,
        }),
      ).rejects.toThrow('regular file')
      await symlink(binary, path.join(root, 'link'))
      await expect(
        resolveNativeIntelligenceExecutable({
          OPENBUFF_INTELLIGENCE_BINARY: path.join(root, 'link'),
        }),
      ).rejects.toThrow('regular file')
      const debug = path.join(root, 'rust/target/debug', binName)
      const release = path.join(root, 'rust/target/release', binName)
      await Promise.all([
        mkdir(path.dirname(debug), { recursive: true }),
        mkdir(path.dirname(release), { recursive: true }),
      ])
      await writeFile(debug, 'debug')
      expect(await resolveNativeIntelligenceExecutable({}, root)).toBe(debug)
      await writeFile(release, 'release')
      expect(await resolveNativeIntelligenceExecutable({}, root)).toBe(release)
      expect(
        await resolveNativeIntelligenceExecutable(
          { CODEBUFF_IS_BINARY: 'true' },
          root,
        ),
      ).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test.each(['esm', 'cjs'] as const)(
    'relocated %s default source selects embedded without a sidecar and never executes workspace artifacts',
    async (format) => {
      const fixture = await installedProbe(format)
      try {
        const rogue = path.join(
          fixture.workspace,
          'rust/target/release',
          binName,
        )
        await mkdir(path.dirname(rogue), { recursive: true })
        await writeFile(rogue, 'untrusted workspace artifact')
        expect(JSON.parse(fixture.run())).toEqual({
          executable: null,
          backend: 'embedded',
          ready: true,
          paths: ['README.md'],
        })
      } finally {
        await rm(fixture.root, { recursive: true, force: true })
      }
    },
    30_000,
  )

  test.skipIf(skipNative).each(['esm', 'cjs'] as const)(
    'relocated %s default source executes its verified packaged Rust sibling',
    async (format) => {
      const fixture = await installedProbe(format)
      try {
        const executable = path.join(fixture.installed, binName)
        await copyFile(releaseBin, executable)
        await chmod(executable, 0o755)
        await manifest(fixture.installed)
        expect(JSON.parse(fixture.run())).toEqual({
          executable,
          backend: 'rust-sqlite',
          ready: true,
          paths: ['README.md'],
        })
        expect((await lstat(executable)).isFile()).toBe(true)
      } finally {
        await rm(fixture.root, { recursive: true, force: true })
      }
    },
    30_000,
  )

  test.skipIf(skipNative).each(['esm', 'cjs'] as const)(
    'relocated %s selects its current platform directory over root assets and executes query/edit/delete',
    async (format) => {
      const fixture = await installedProbe(format)
      try {
        const selected = path.join(
          fixture.installed,
          'native',
          `${process.platform}-${process.arch}`,
        )
        await mkdir(selected, { recursive: true })
        const executable = path.join(selected, binName)
        await copyFile(releaseBin, executable)
        await chmod(executable, 0o755)
        await manifest(selected)
        // Even a malformed development manifest must not shadow the release tree.
        await writeFile(
          path.join(fixture.installed, 'repository-intelligence-manifest.json'),
          '{bad-root-manifest',
        )
        expect(
          JSON.parse(
            fixture.run(
              `module.probe(${JSON.stringify(fixture.workspace)}, ${JSON.stringify(fixture.runtimeDir)}, true)`,
            ),
          ),
        ).toEqual({
          executable,
          backend: 'rust-sqlite',
          ready: true,
          paths: ['README.md'],
          edited: true,
          deleted: true,
        })
      } finally {
        await rm(fixture.root, { recursive: true, force: true })
      }
    },
    30_000,
  )

  test.skipIf(skipNative).each(['esm', 'cjs'] as const)(
    'packed narrow %s consumer validates all targets and executes the current Rust sidecar without overrides',
    async (format) => {
      const fixture = await installedProbe(format)
      const packageRoot = path.dirname(fixture.installed)
      const consumer = path.dirname(path.dirname(path.dirname(packageRoot)))
      try {
        const targets = [
          'linux-x64',
          'linux-arm64',
          'darwin-x64',
          'darwin-arm64',
          'win32-x64',
        ]
        for (const target of targets) {
          const directory = path.join(fixture.installed, 'native', target)
          await mkdir(directory, { recursive: true })
          const file =
            target === 'win32-x64'
              ? 'openbuff-intelligence.exe'
              : 'openbuff-intelligence'
          const binary = path.join(directory, file)
          if (target === `${process.platform}-${process.arch}`)
            await copyFile(releaseBin, binary)
          else await writeFile(binary, nativeHeaderFixture(target))
          await chmod(binary, 0o755)
          const [platform, arch] = target.split('-')
          await writeFile(
            path.join(directory, 'repository-intelligence-manifest.json'),
            JSON.stringify({
              backend: 'rust-sqlite',
              protocolVersion: 2,
              file,
              platform,
              arch,
              sha256: createHash('sha256')
                .update(await readFile(binary))
                .digest('hex'),
            }),
          )
        }
        await writeFile(
          path.join(packageRoot, 'package.json'),
          JSON.stringify({
            name: '@openbuff/sdk',
            version: '0.0.0-test',
            private: false,
            type: 'module',
            files: ['dist'],
            exports: {
              '.': { import: './dist/index.mjs', require: './dist/index.cjs' },
              './package.json': './package.json',
            },
          }),
        )
        const packed: unknown = JSON.parse(
          execFileSync(
            'npm',
            [
              'pack',
              '--ignore-scripts',
              '--offline',
              '--json',
              '--pack-destination',
              fixture.root,
              '--cache',
              path.join(fixture.root, 'npm-cache'),
            ],
            {
              cwd: packageRoot,
              encoding: 'utf8',
              stdio: 'pipe',
              timeout: 20_000,
            },
          ),
        )
        const archive = path.join(
          fixture.root,
          Object.values(packed as Record<string, { filename: string }>)[0]!
            .filename,
        )
        await rm(packageRoot, { recursive: true })
        await mkdir(packageRoot)
        execFileSync(
          'tar',
          ['-xzf', archive, '--strip-components=1', '-C', packageRoot],
          { stdio: 'pipe' },
        )
        const script = path.join(consumer, 'native-index-consumer.mjs')
        await copyFile(
          path.resolve(
            import.meta.dir,
            '../../../sdk/scripts/fixtures/native-index-consumer.mjs',
          ),
          script,
        )
        const output = execFileSync(
          'node',
          [
            script,
            format,
            path.join(fixture.root, 'installed-project'),
            '--production',
          ],
          {
            cwd: consumer,
            encoding: 'utf8',
            timeout: 20_000,
            stdio: 'pipe',
            env: {
              ...process.env,
              CODEBUFF_IS_BINARY: '',
              OPENBUFF_INTELLIGENCE_BINARY: '',
              OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE: '',
              OPENBUFF_REPOSITORY_AUTHORITY_SOCKET: '',
              NODE_PATH: '',
              XDG_RUNTIME_DIR: fixture.runtimeDir,
            },
          },
        ).trim()
        expect(JSON.parse(output)).toMatchObject({
          smoke: 'installed native repository intelligence ok',
          mode: format,
          backend: 'rust-sqlite',
          nativeTargets: targets,
          query: true,
          edit: true,
          delete: true,
        })
        // Other-platform files above are synthetic header fixtures; only this
        // host's real executable is run. This is not a full SDK release bundle.
      } finally {
        await rm(fixture.root, { recursive: true, force: true })
      }
    },
    30_000,
  )

  test.each(['esm', 'cjs'] as const)(
    '%s platform discovery refuses missing or malformed selected assets without root fallback',
    async (format) => {
      const fixture = await installedProbe(format)
      const resolveOnly =
        'module.resolve({}).then(binary => ({ binary: binary ?? null }), error => ({ outcome: error.outcome }))'
      try {
        const rootBinary = path.join(fixture.installed, binName)
        await writeFile(
          rootBinary,
          nativeHeaderFixture(`${process.platform}-${process.arch}`),
          { mode: 0o755 },
        )
        await manifest(fixture.installed)
        const native = path.join(fixture.installed, 'native')
        await mkdir(native)
        expect(JSON.parse(fixture.run(resolveOnly))).toEqual({
          outcome: 'protocol',
        })
        const current = path.join(native, `${process.platform}-${process.arch}`)
        await mkdir(current)
        expect(JSON.parse(fixture.run(resolveOnly))).toEqual({
          outcome: 'protocol',
        })
        await writeFile(
          path.join(current, binName),
          nativeHeaderFixture(`${process.platform}-${process.arch}`),
          { mode: 0o755 },
        )
        await manifest(current, { file: `../../${binName}` })
        expect(JSON.parse(fixture.run(resolveOnly))).toEqual({
          outcome: 'protocol',
        })
        await manifest(current, { arch: 'wrong' })
        expect(JSON.parse(fixture.run(resolveOnly))).toEqual({
          outcome: 'protocol',
        })
        await manifest(current)
        expect(JSON.parse(fixture.run(resolveOnly))).toEqual({
          binary: path.join(current, binName),
        })
        await rm(current, { recursive: true })
        const outside = path.join(fixture.root, 'outside-native')
        await mkdir(outside)
        await symlink(outside, current, 'junction')
        expect(JSON.parse(fixture.run(resolveOnly))).toEqual({
          outcome: 'protocol',
        })
        await rm(native, { recursive: true })
        await symlink(outside, native, 'junction')
        expect(JSON.parse(fixture.run(resolveOnly))).toEqual({
          outcome: 'protocol',
        })
      } finally {
        await rm(fixture.root, { recursive: true, force: true })
      }
    },
    30_000,
  )

  test.each(['esm', 'cjs'] as const)(
    '%s manifested discovery rejects corruption, foreign platform, path escapes, and links',
    async (format) => {
      const fixture = await installedProbe(format)
      const resolveOnly =
        'module.resolve({}).then(binary => ({ binary: binary ?? null }), error => ({ error: error.message, outcome: error.outcome }))'
      try {
        const binary = path.join(fixture.installed, binName)
        await writeFile(
          binary,
          nativeHeaderFixture(`${process.platform}-${process.arch}`),
          { mode: 0o755 },
        )
        await manifest(fixture.installed)
        expect(JSON.parse(fixture.run(resolveOnly))).toEqual({ binary })
        for (const changes of [
          { sha256: '0'.repeat(64) },
          { platform: 'foreign' },
          { arch: 'foreign' },
          { protocolVersion: 1 },
          { file: `../${binName}` },
          { backend: 'unknown' },
        ]) {
          await manifest(fixture.installed, changes)
          expect(JSON.parse(fixture.run(resolveOnly))).toMatchObject({
            outcome: 'protocol',
            error: 'Bundled repository service failed integrity verification',
          })
        }
        await manifest(fixture.installed)
        await writeFile(binary, 'tampered-after-manifest')
        expect(JSON.parse(fixture.run(resolveOnly))).toMatchObject({
          outcome: 'protocol',
        })
        await writeFile(
          binary,
          nativeHeaderFixture(`${process.platform}-${process.arch}`),
        )
        await manifest(fixture.installed)
        const outside = path.join(fixture.root, 'outside-binary')
        await copyFile(binary, outside)
        await rm(binary)
        await symlink(outside, binary)
        expect(JSON.parse(fixture.run(resolveOnly))).toMatchObject({
          outcome: 'protocol',
        })
        await rm(binary)
        await copyFile(outside, binary)
        await manifest(fixture.installed)
        const manifestPath = path.join(
          fixture.installed,
          'repository-intelligence-manifest.json',
        )
        const outsideManifest = path.join(fixture.root, 'outside-manifest.json')
        await copyFile(manifestPath, outsideManifest)
        await rm(manifestPath)
        await symlink(outsideManifest, manifestPath)
        expect(JSON.parse(fixture.run(resolveOnly))).toMatchObject({
          outcome: 'protocol',
        })
      } finally {
        await rm(fixture.root, { recursive: true, force: true })
      }
    },
    30_000,
  )
})
