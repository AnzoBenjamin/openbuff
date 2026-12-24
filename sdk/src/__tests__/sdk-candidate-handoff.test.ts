import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  retainSdkCandidate,
  sdkCandidateArchive,
  sdkCandidateReceipt,
  sdkInstalledReceipt,
  pinnedSdkInstallInputs,
} from '../../scripts/sdk-candidate'

const publisher = resolve(import.meta.dirname, '../../scripts/publish.ts')
const verifier = resolve(import.meta.dirname, '../../scripts/verify.ts')
const name = '@openbuff/sdk'
const version = '1.2.3'
const onPosix = test.skipIf(process.platform === 'win32')

function fixture(run: (root: string) => void) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'openbuff-sdk-candidate-test-')),
  )
  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function archive(
  root: string,
  manifest: object = { name, version, private: false },
) {
  const packageDir = join(root, 'package')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify(manifest))
  const source = join(root, 'original.tgz')
  execFileSync('tar', ['-czf', source, '-C', root, 'package/package.json'])
  const sha256 = createHash('sha256').update(readFileSync(source)).digest('hex')
  return { source, sha256 }
}

function candidate(
  root: string,
  options: { manifest?: object; build?: 'prebuilt-dist' } = {},
) {
  const { source, sha256 } = archive(root, options.manifest)
  const directory = join(root, 'release with spaces')
  retainSdkCandidate(directory, source, {
    name, version, sha256, build: options.build ?? 'built-in-this-invocation',
  })
  return { directory, sha256, source }
}

function check(root: string, args: string[]) {
  // No npm is available to the child (not even a real npm in the workspace PATH).
  const path = join(root, 'path')
  if (!existsSync(path)) {
    mkdirSync(path)
    for (const tool of ['tar', 'gzip']) {
      const binary = Bun.which(tool)
      if (!binary) throw new Error(`SDK candidate test requires ${tool}`)
      symlinkSync(binary, join(path, tool))
    }
  }
  const result = spawnSync(
    process.execPath,
    ['--no-env-file', '--no-install', publisher, '--check', ...args],
    {
      cwd: root,
      env: { PATH: path, HOME: root },
      encoding: 'utf8',
      timeout: 10_000,
    },
  )
  if (result.error) throw result.error
  return result
}

onPosix(
  'production publishing refuses to invoke npm without full signed qualification inputs',
  () =>
    fixture((root) => {
      const { directory, sha256 } = candidate(root)
      const result = spawnSync(
        process.execPath,
        [
          '--no-env-file',
          '--no-install',
          publisher,
          '--publish',
          '--candidate-dir',
          directory,
          '--sha256',
          sha256,
          '--version',
          version,
        ],
        {
          cwd: root,
          env: { PATH: '', HOME: root },
          encoding: 'utf8',
          timeout: 10_000,
        },
      )
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(
        'production publish requires --qualification-dir, --broker-public-key and --release-commit',
      )
    }),
)

onPosix(
  'retains the exact bytes and checks the release identity without npm',
  () =>
    fixture((root) => {
      const { directory, sha256, source } = candidate(root)
      expect(
        readFileSync(join(directory, sdkCandidateArchive)).equals(
          readFileSync(source),
        ),
      ).toBe(true)
      const result = check(root, [
        '--candidate-dir',
        directory,
        '--sha256',
        sha256,
        '--version',
        version,
      ])
      expect(result.status).toBe(0)
      expect(result.stdout).toContain(`${name}@${version}`)
      expect(result.stdout).toContain(sha256)
    }),
)

onPosix(
  'release check requires a pinned clean install receipt for the exact verified candidate',
  () =>
    fixture((root) => {
      const { directory, sha256 } = candidate(root)
      const build = join(directory, sdkCandidateReceipt)
      chmodSync(build, 0o600)
      const receipt = JSON.parse(readFileSync(build, 'utf8'))
      const sdkEsmSha256 = '1'.repeat(64)
      const packed = {
        ...receipt,
        lifecycle: 'packed-esm-loopback-passed',
        members: { 'dist/index.mjs': sdkEsmSha256 },
      }
      writeFileSync(build, JSON.stringify(packed))
      const args = [
        '--require-installed',
        '--candidate-dir',
        directory,
        '--sha256',
        sha256,
        '--version',
        version,
      ]
      expect(check(root, args).stderr).toContain('packed Cargo lifecycle')
      writeFileSync(build, JSON.stringify({ ...packed, cargoLifecycle: 'packed-esm-loopback-passed' }))
      const inputs = pinnedSdkInstallInputs()
      const attestation = {
        schemaVersion: 1,
        name,
        version,
        candidateSha256: sha256,
        ...inputs,
        node: inputs.nodePin,
        sdkEsmSha256,
        hostCell: 'x64-linux-gnu',
        install: 'npm-ci-offline-ignore-scripts',
        candidateReceiptSha256: createHash('sha256')
          .update(readFileSync(build))
          .digest('hex'),
        status: 'passed',
        npmCi: 'passed',
        probes: 'passed',
        nodePinMatched: true,
        lifecycle: 'packed-esm-loopback-passed',
        cargoLifecycle: 'installed-esm-loopback-passed',
      }
      const installed = join(directory, sdkInstalledReceipt)
      expect(check(root, args).stderr).toContain(sdkInstalledReceipt)
      for (const cargoLifecycle of [undefined, 'not-run', 'packed-esm-loopback-passed']) {
        writeFileSync(installed, JSON.stringify({ ...attestation, cargoLifecycle }))
        expect(check(root, args).stderr).toContain('SDK release requires packed and clean-installed Cargo lifecycle evidence')
      }
      writeFileSync(
        installed,
        JSON.stringify({
          ...attestation,
          candidateReceiptSha256: '0'.repeat(64),
        }),
      )
      expect(check(root, args).stderr).toContain(
        'SDK release requires packed and clean-installed Cargo lifecycle evidence',
      )
      writeFileSync(
        installed,
        JSON.stringify({ ...attestation, bunLockSha256: '0'.repeat(64) }),
      )
      expect(check(root, args).stderr).toContain(
        'stale for the current Node pin or dependency locks',
      )
      // Renaming a local receipt must not make it eligible for promotion.
      writeFileSync(installed, JSON.stringify({ ...attestation, scope: 'host-only' }))
      expect(check(root, args).status).not.toBe(0)
      writeFileSync(installed, JSON.stringify(attestation))
      expect(check(root, args).status).toBe(0)
      writeFileSync(build, JSON.stringify({ ...packed, scope: 'host-only' }))
      expect(check(root, args).stderr).toContain('host-only')
    }),
)

onPosix('requires an explicit candidate directory, SHA-256 and version', () =>
  fixture((root) => {
    const result = check(root, [])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(
      'Provide --candidate-dir, --sha256 and --version',
    )
  }),
)

onPosix(
  'refuses a different compressed archive even when the package identity is unchanged',
  () =>
    fixture((root) => {
      const { directory, sha256, source } = candidate(root)
      const file = join(directory, sdkCandidateArchive)
      chmodSync(file, 0o600)
      writeFileSync(
        file,
        Buffer.concat([readFileSync(source), Buffer.from('changed bytes')]),
      )
      const result = check(root, [
        '--candidate-dir',
        directory,
        '--sha256',
        sha256,
        '--version',
        version,
      ])
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('SDK candidate archive SHA-256 mismatch')
    }),
)

onPosix(
  'refuses an expected hash different from the sealed verifier receipt',
  () =>
    fixture((root) => {
      const { directory } = candidate(root)
      const result = check(root, [
        '--candidate-dir',
        directory,
        '--sha256',
        '0'.repeat(64),
        '--version',
        version,
      ])
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('SDK candidate receipt SHA-256 mismatch')
    }),
)

onPosix('refuses a candidate without its completed verification receipt', () =>
  fixture((root) => {
    const { directory, sha256 } = candidate(root)
    rmSync(join(directory, sdkCandidateReceipt))
    const result = check(root, [
      '--candidate-dir',
      directory,
      '--sha256',
      sha256,
      '--version',
      version,
    ])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(sdkCandidateReceipt)
  }),
)

onPosix('refuses prebuilt-dist evidence for release', () =>
  fixture((root) => {
    const { directory, sha256 } = candidate(root, { build: 'prebuilt-dist' })
    const result = check(root, [
      '--candidate-dir',
      directory,
      '--sha256',
      sha256,
      '--version',
      version,
    ])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(
      'release requires a candidate built by verify.ts',
    )
  }),
)

for (const [label, manifest, diagnostic] of [
  ['private', { name, version, private: true }, 'private: false'],
  ['unspecified visibility', { name, version }, 'private: false'],
  [
    'foreign',
    { name: '@other/sdk', version, private: false },
    'Expected @openbuff/sdk',
  ],
  [
    'wrong version',
    { name, version: '1.2.4', private: false },
    'SDK candidate package version mismatch',
  ],
  [
    'publishConfig override',
    {
      name,
      version,
      private: false,
      publishConfig: { registry: 'https://example.invalid' },
    },
    'publishConfig',
  ],
] as const) {
  onPosix(
    `refuses a ${label} packed manifest despite matching archive bytes`,
    () =>
      fixture((root) => {
        const { directory, sha256 } = candidate(root, { manifest })
        const result = check(root, [
          '--candidate-dir',
          directory,
          '--sha256',
          sha256,
          '--version',
          version,
        ])
        expect(result.status).not.toBe(0)
        expect(result.stderr).toContain(diagnostic)
      }),
  )
}

onPosix('rejects link substitution for the retained candidate archive', () =>
  fixture((root) => {
    const { directory, sha256, source } = candidate(root)
    const file = join(directory, sdkCandidateArchive)
    rmSync(file)
    symlinkSync(source, file)
    const result = check(root, [
      '--candidate-dir',
      directory,
      '--sha256',
      sha256,
      '--version',
      version,
    ])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('nonempty regular file')
  }),
)

onPosix(
  'rejects a candidate directory that is accessible to other accounts',
  () =>
    fixture((root) => {
      const { directory, sha256 } = candidate(root)
      chmodSync(directory, 0o755)
      const result = check(root, [
        '--candidate-dir',
        directory,
        '--sha256',
        sha256,
        '--version',
        version,
      ])
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('private SDK candidate directory')
    }),
)

onPosix(
  'retention refuses existing paths and never seals bytes with a mismatched hash',
  () =>
    fixture((root) => {
      const { directory, sha256, source } = candidate(root)
      const evidence = {
        name,
        version,
        sha256,
        build: 'built-in-this-invocation',
      } as const
      expect(() => retainSdkCandidate(directory, source, evidence)).toThrow(
        'already exists',
      )
      expect(
        readFileSync(join(directory, sdkCandidateArchive)).equals(
          readFileSync(source),
        ),
      ).toBe(true)
      const failed = join(root, 'failed')
      expect(() =>
        retainSdkCandidate(failed, source, {
          ...evidence,
          sha256: '0'.repeat(64),
        }),
      ).toThrow('Retained SDK candidate SHA-256 mismatch')
      expect(existsSync(failed)).toBe(false)
    }),
)

onPosix(
  'verify refuses an existing output directory before building or packing',
  () =>
    fixture((root) => {
      const result = spawnSync(
        process.execPath,
        ['--no-env-file', '--no-install', verifier, '--candidate-dir', root],
        {
          cwd: root,
          env: { PATH: '', HOME: root },
          encoding: 'utf8',
          timeout: 10_000,
        },
      )
      if (result.error) throw result.error
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('already exists')
      expect(existsSync(join(root, sdkCandidateReceipt))).toBe(false)
    }),
)
