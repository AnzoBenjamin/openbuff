import { expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { nativeHeaderFixture } from '../../../test/fixtures/native-artifact'
import {
  inspectReleaseNative,
  nativeLayout,
  readTarMember,
  releaseTargets,
  sha256,
  verifyPlatformBindings,
} from '../release-artifacts'
import { qualificationBundlePaths } from '../release-qualify'
import { validateQualificationRun } from '../release-workflow'

function fixture(
  product: 'cli' | 'sdk',
  run: (f: ReturnType<typeof setup>) => void,
) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qualification-artifacts-')),
  )
  try {
    run(setup(root, product))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}
function setup(root: string, product: 'cli' | 'sdk') {
  // Synthetic machine headers prove packaging checks only. No execution credit.
  const stage = path.join(root, 'stage')
  fs.mkdirSync(stage)
  const artifacts = new Map<string, { snapshot: string; sha256: string }>()
  const bundles = releaseTargets(product).map((target) => {
    const layout = nativeLayout(product, target)
    const bytes = Buffer.concat([
      nativeHeaderFixture(`${layout.platform}-${layout.arch}`),
      Buffer.from(target),
    ])
    const manifest = {
      protocolVersion: 2,
      backend: 'rust-sqlite',
      file: layout.file,
      platform: layout.platform,
      arch: layout.arch,
      sha256: sha256(bytes),
    }
    fs.mkdirSync(path.dirname(path.join(stage, layout.member)), {
      recursive: true,
    })
    fs.writeFileSync(path.join(stage, layout.member), bytes)
    fs.writeFileSync(
      path.join(stage, layout.manifest),
      JSON.stringify(manifest),
    )
    return {
      kind: 'contracts',
      platform: layout.platform,
      arch: layout.arch,
      payload: {
        nativeBinarySha256: manifest.sha256,
        releaseCandidate: {
          product,
          target,
          archive: layout.archive,
          archiveSha256: '',
          consumerSmoke:
            product === 'cli' ? 'packaged-cli-native-passed' : undefined,
        },
      },
    }
  })
  const pack = () => {
    for (const target of releaseTargets(product)) {
      const layout = nativeLayout(product, target)
      const snapshot = path.join(root, layout.archive)
      const members =
        product === 'sdk'
          ? ['package']
          : [layout.file, 'repository-intelligence-manifest.json']
      if (product === 'cli') {
        const i = releaseTargets(product).indexOf(target)
        const bytes = Buffer.concat([
          nativeHeaderFixture(`${layout.platform}-${layout.arch}`),
          Buffer.from(target),
        ])
        fs.writeFileSync(path.join(stage, layout.member), bytes)
        fs.writeFileSync(
          path.join(stage, layout.manifest),
          JSON.stringify({
            protocolVersion: 2,
            backend: 'rust-sqlite',
            file: layout.file,
            platform: layout.platform,
            arch: layout.arch,
            sha256: bundles[i]!.payload.nativeBinarySha256,
          }),
        )
      }
      execFileSync('tar', ['-czf', snapshot, '-C', stage, ...members])
      artifacts.set(layout.archive, {
        snapshot,
        sha256: sha256(fs.readFileSync(snapshot)),
      })
    }
    for (const bundle of bundles)
      bundle.payload.releaseCandidate.archiveSha256 = artifacts.get(
        bundle.payload.releaseCandidate.archive,
      )!.sha256
  }
  pack()
  return { root, stage, bundles, artifacts, pack }
}

for (const product of ['cli', 'sdk'] as const) {
  test(`${product}: every platform receipt must match the actual archive, manifest and machine header`, () =>
    fixture(product, (f) => {
      expect(() =>
        verifyPlatformBindings(f.bundles, product, f.artifacts),
      ).not.toThrow()
      if (product === 'cli') {
        const withoutSmoke = structuredClone(f.bundles)
        withoutSmoke[0]!.payload.releaseCandidate.consumerSmoke = undefined
        expect(() =>
          verifyPlatformBindings(withoutSmoke, product, f.artifacts),
        ).toThrow('do not bind')
      }
      for (const index of f.bundles.keys()) {
        const changed = structuredClone(f.bundles)
        changed[index]!.payload.nativeBinarySha256 = 'f'.repeat(64)
        expect(() =>
          verifyPlatformBindings(changed, product, f.artifacts),
        ).toThrow('do not bind')
        const wrongArchive = structuredClone(f.bundles)
        wrongArchive[index]!.payload.releaseCandidate.archiveSha256 =
          'f'.repeat(64)
        expect(() =>
          verifyPlatformBindings(wrongArchive, product, f.artifacts),
        ).toThrow('do not bind')
      }
      expect(() =>
        verifyPlatformBindings(f.bundles.slice(1), product, f.artifacts),
      ).toThrow('number')
      expect(() =>
        verifyPlatformBindings(
          [...f.bundles, f.bundles[0]!],
          product,
          f.artifacts,
        ),
      ).toThrow('number')
      const foreign = structuredClone(f.bundles)
      foreign[0]!.platform = 'darwin'
      expect(() =>
        verifyPlatformBindings(foreign, product, f.artifacts),
      ).toThrow('do not bind')
      const relabeled = structuredClone(f.bundles)
      relabeled[0]!.payload.releaseCandidate.target = 'nonexistent'
      expect(() =>
        verifyPlatformBindings(relabeled, product, f.artifacts),
      ).toThrow('one actual')
    }), 20_000)
}

test('SDK refuses a substituted target even with a matching self-declared manifest hash', () =>
  fixture('sdk', (f) => {
    const target = nativeLayout('sdk', 'linux-arm64')
    const wrong = nativeHeaderFixture('linux-x64')
    fs.writeFileSync(path.join(f.stage, target.member), wrong)
    const manifestFile = path.join(f.stage, target.manifest)
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    fs.writeFileSync(
      manifestFile,
      JSON.stringify({ ...manifest, sha256: sha256(wrong) }),
    )
    f.pack()
    expect(() => verifyPlatformBindings(f.bundles, 'sdk', f.artifacts)).toThrow(
      'architecture mismatch',
    )
  }))

test('archive reads reject duplicate members, symlinks, traversal and missing platform manifests', () =>
  fixture('sdk', (f) => {
    const layout = nativeLayout('sdk', 'linux-x64')
    const archive = f.artifacts.get('candidate.tgz')!.snapshot
    const original = fs.readFileSync(archive)
    execFileSync('tar', [
      '-czf',
      archive,
      '-C',
      f.stage,
      layout.member,
      layout.member,
    ])
    expect(() => readTarMember(archive, layout.member)).toThrow('duplicate')
    fs.writeFileSync(archive, original)
    fs.rmSync(path.join(f.stage, layout.member))
    fs.symlinkSync('elsewhere', path.join(f.stage, layout.member))
    f.pack()
    expect(() => inspectReleaseNative(archive, 'sdk', 'linux-x64')).toThrow(
      'regular archive member',
    )
    expect(() => readTarMember(archive, '../outside')).toThrow('Unsafe')
    expect(() => readTarMember(archive, '/absolute')).toThrow('Unsafe')
    fs.rmSync(path.join(f.stage, layout.manifest))
    f.pack()
    expect(() => readTarMember(archive, layout.manifest)).toThrow('Missing')
  }))

test('qualification input roster rejects missing platform evidence and unexpected external inputs', () =>
  fixture('sdk', (f) => {
    const contracts = path.join(f.root, 'contracts')
    const signed = path.join(f.root, 'signed')
    fs.mkdirSync(contracts)
    fs.mkdirSync(signed)
    expect(() => qualificationBundlePaths('sdk', contracts, signed)).toThrow(
      'platform',
    )
    for (const target of releaseTargets('sdk'))
      fs.writeFileSync(path.join(contracts, `contracts-${target}.json`), '{}')
    expect(() => qualificationBundlePaths('sdk', contracts, signed)).toThrow(
      'exactly',
    )
    for (const kind of ['bench', 'train', 'paired'])
      fs.writeFileSync(path.join(signed, `${kind}.json`), '{}')
    expect(qualificationBundlePaths('sdk', contracts, signed)).toHaveLength(8)
    fs.writeFileSync(path.join(signed, 'broker.pem'), 'untrusted')
    expect(() => qualificationBundlePaths('sdk', contracts, signed)).toThrow(
      'exactly',
    )
  }))

test('concrete workflow admission requires exact path, full final SHA and original repository', () => {
  const expected = {
    runId: '123',
    commit: 'a'.repeat(40),
    repository: 'owner/project',
    workflowPath: '.github/workflows/repository-intelligence-qualification.yml',
  }
  const run = {
    id: 123,
    head_sha: expected.commit,
    path: expected.workflowPath,
    status: 'completed',
    conclusion: 'success',
    event: 'workflow_dispatch',
    repository: { full_name: expected.repository },
    head_repository: { full_name: expected.repository },
  }
  expect(() => validateQualificationRun(run, expected)).not.toThrow()
  for (const patch of [
    { path: '.github/workflows/sdk-release.yml' },
    { head_sha: 'b'.repeat(40) },
    { conclusion: 'failure' },
    { event: 'pull_request_target' },
    { head_repository: { full_name: 'fork/project' } },
  ]) {
    expect(() =>
      validateQualificationRun({ ...run, ...patch }, expected),
    ).toThrow('protected workflow')
  }
})

test('qualification entry rejects incomplete invocation before signing or invoking providers', () => {
  const entry = path.resolve(import.meta.dir, '../release-qualify.ts')
  const result = spawnSync(
    process.execPath,
    ['--no-env-file', '--no-install', entry, 'seal', '--product', 'sdk'],
    {
      env: { PATH: '' },
      encoding: 'utf8',
      timeout: 10_000,
    },
  )
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain('Qualification rejected')
})
