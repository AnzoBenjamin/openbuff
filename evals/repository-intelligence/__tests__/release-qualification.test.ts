import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { validateBundles } from '../gate'
import { computeBundleChecksum, type IntelligenceRunBundle } from '../schemas'
import {
  readReleaseSource,
  verifyReleaseQualification,
  type ReleaseQualificationBody,
} from '../release-verifier'
import { produceReleaseQualification } from '../release-manifest'
import { validateQualificationRun } from '../release-workflow'

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

// Offline protocol fixtures. These never certify the checkout or call providers.
function fixture(run: (f: ReturnType<typeof setup>) => void) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'release-qualification-test-')),
  )
  try {
    run(setup(root))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}
function setup(root: string) {
  const repo = path.join(root, 'repo')
  const evidence = path.join(root, 'evidence')
  const artifacts = path.join(root, 'artifacts')
  for (const dir of [repo, evidence, artifacts]) fs.mkdirSync(dir)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Fixture',
          GIT_AUTHOR_EMAIL: 'fixture@example.test',
          GIT_COMMITTER_NAME: 'Fixture',
          GIT_COMMITTER_EMAIL: 'fixture@example.test',
        },
      },
    ).trim()
  git('init', '--quiet')
  fs.mkdirSync(path.join(repo, 'sdk'))
  fs.writeFileSync(
    path.join(repo, 'sdk/package.json'),
    JSON.stringify({ name: '@openbuff/sdk', version: '1.2.3', private: false }),
  )
  git('add', '.')
  git('commit', '--quiet', '-m', 'Disposable versioned fixture')
  const source = readReleaseSource(repo)
  const key = path.join(root, 'independent.pem')
  fs.writeFileSync(key, pem)
  const stage = path.join(root, 'stage')
  fs.mkdirSync(path.join(stage, 'package/dist/native/linux-x64'), {
    recursive: true,
  })
  fs.writeFileSync(
    path.join(stage, 'package/package.json'),
    JSON.stringify({ name: '@openbuff/sdk', version: '1.2.3', private: false }),
  )
  fs.writeFileSync(
    path.join(stage, 'package/dist/native/linux-x64/openbuff-intelligence'),
    'fixture executable bytes',
  )
  execFileSync('tar', [
    '-czf',
    path.join(artifacts, 'candidate.tgz'),
    '-C',
    stage,
    'package',
  ])
  for (const file of ['verification.json', 'installed-verification.json'])
    fs.writeFileSync(path.join(artifacts, file), '{}')
  const bundle: IntelligenceRunBundle = {
    schemaVersion: 1,
    kind: 'contracts',
    runId: 'fixture',
    status: 'passed',
    ...source,
    runtime: 'bun-1.4.4',
    platform: 'linux',
    arch: 'x64',
    cpus: 8,
    createdAt: '2026-01-01T00:00:00.000Z',
    manifestPath: 'evals/repository-intelligence/manifest.json',
    clockSource: 'monotonic-performance-now',
    payload: { cases: [] },
    checksum: '',
  }
  // sourceTree is release metadata, not an intelligence bundle field.
  delete (bundle as unknown as Record<string, unknown>).sourceTree
  bundle.checksum = computeBundleChecksum(
    bundle.payload,
    bundle.commit,
    bundle.kind,
    bundle,
  )
  fs.writeFileSync(
    path.join(evidence, 'contracts.json'),
    JSON.stringify(bundle),
  )
  const pin = (base: string, name: string) => ({
    path: name,
    sha256: sha(fs.readFileSync(path.join(base, name))),
  })
  const body: ReleaseQualificationBody = {
    schemaVersion: 1,
    operation: 'repository-intelligence-release-v1',
    scope: 'release',
    releaseCertified: true,
    repository: 'owner/project',
    qualificationRunId: '123',
    candidateRunId: '77',
    product: 'sdk',
    version: '1.2.3',
    ...source,
    bundles: [pin(evidence, 'contracts.json')],
    artifacts: [
      'candidate.tgz',
      'verification.json',
      'installed-verification.json',
    ].map((name) => pin(artifacts, name)),
    native: {
      artifact: 'candidate.tgz',
      member: 'package/dist/native/linux-x64/openbuff-intelligence',
      sha256: sha('fixture executable bytes'),
    },
  }
  function seal(value: object = body) {
    fs.writeFileSync(
      path.join(evidence, 'release-qualification.json'),
      JSON.stringify({
        body: value,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(value)),
          privateKey,
        ).toString('base64'),
      }),
    )
  }
  seal()
  const options = {
    qualificationDir: evidence,
    artifactRoot: artifacts,
    brokerPublicKeyPath: key,
    expectedCommit: source.commit,
    product: 'sdk' as const,
    version: '1.2.3',
    repoRoot: repo,
    expectedRunId: '123',
    repository: 'owner/project',
  }
  return { root, repo, evidence, artifacts, body, seal, options, git }
}

// Reaching the full gate here proves that the signatures, source and real
// tar member match; development evidence must STILL be refused.
test('a signed releaseCertified=true claim cannot promote a contracts-only scorecard', () =>
  fixture((f) => {
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'Missing required bundle kind: bench',
    )
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'Missing required bundle kind: train',
    )
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'Missing required bundle kind: paired',
    )
  }))

test('full gate fails closed without an independent key and every required kind', () => {
  const result = validateBundles([])
  expect(result.scorecard.releaseCertified).toBe(false)
  expect(result.errors.join(';')).toContain('independent --broker-public-key')
  for (const kind of ['contracts', 'bench', 'train', 'paired'])
    expect(result.errors).toContain(`Missing required bundle kind: ${kind}`)
})

for (const patch of [
  { scope: 'development-only' },
  { releaseCertified: false },
  { product: 'cli' },
  { version: '1.2.4' },
  { commit: 'b'.repeat(40) },
  { dirtyTreeDigest: 'c'.repeat(24) },
  { sourceTree: 'd'.repeat(40) },
  { qualificationRunId: '124' },
  { candidateRunId: 'untrusted' },
  { repository: 'foreign/project' },
] as const) {
  test(`rejects signed stale or development release metadata: ${Object.keys(patch)[0]}`, () =>
    fixture((f) => {
      f.seal({ ...f.body, ...patch })
      expect(() => verifyReleaseQualification(f.options)).toThrow()
    }))
}

test('rejects an abbreviated expected commit even when evidence matches its prefix', () =>
  fixture((f) => {
    expect(() =>
      verifyReleaseQualification({
        ...f.options,
        expectedCommit: f.body.commit.slice(0, 7),
      }),
    ).toThrow()
  }))
test('rejects modified source and a later committed source revision', () =>
  fixture((f) => {
    fs.appendFileSync(path.join(f.repo, 'sdk/package.json'), '\n')
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'clean committed source tree',
    )
    f.git('add', '.')
    f.git('commit', '--quiet', '-m', 'Disposable source drift')
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'source revision/tree/digest',
    )
  }))
test('rejects a version bump after qualification even if metadata is re-signed', () =>
  fixture((f) => {
    f.seal({ ...f.body, version: '1.2.4' })
    expect(() =>
      verifyReleaseQualification({ ...f.options, version: '1.2.4' }),
    ).toThrow('committed package version')
  }))
test('rejects evidence edited after signing and a self-supplied public key', () =>
  fixture((f) => {
    const file = path.join(f.evidence, 'release-qualification.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.body.commit = 'b'.repeat(40)
    fs.writeFileSync(file, JSON.stringify(raw))
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'signature failed',
    )
    const bundledKey = path.join(f.evidence, 'broker.pem')
    fs.writeFileSync(bundledKey, pem)
    expect(() =>
      verifyReleaseQualification({
        ...f.options,
        brokerPublicKeyPath: bundledKey,
      }),
    ).toThrow('outside the result directories')
  }))
test('rejects missing key, missing manifest, and modified bundle bytes', () =>
  fixture((f) => {
    expect(() =>
      verifyReleaseQualification({ ...f.options, brokerPublicKeyPath: '' }),
    ).toThrow('independent broker public key')
    fs.rmSync(path.join(f.evidence, 'release-qualification.json'))
    expect(() => verifyReleaseQualification(f.options)).toThrow()
    f.seal()
    fs.appendFileSync(path.join(f.evidence, 'contracts.json'), '\n')
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'bundle digest mismatch',
    )
  }))
test('rejects modified archive bytes, missing receipts and unbound extra archives', () =>
  fixture((f) => {
    const archive = path.join(f.artifacts, 'candidate.tgz')
    const original = fs.readFileSync(archive)
    fs.appendFileSync(archive, 'substitution')
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'artifact digest mismatch',
    )
    fs.writeFileSync(archive, original)
    fs.writeFileSync(path.join(f.artifacts, 'extra.tar.gz'), 'unbound')
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'unexpected files',
    )
    fs.rmSync(path.join(f.artifacts, 'extra.tar.gz'))
    fs.rmSync(path.join(f.artifacts, 'installed-verification.json'))
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'unexpected files',
    )
  }))
test('checks actual packaged native bytes against the qualification pin', () =>
  fixture((f) => {
    f.seal({ ...f.body, native: { ...f.body.native, sha256: 'f'.repeat(64) } })
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'Packaged native binary digest mismatch',
    )
  }))
test('rejects a symlink archive and duplicate artifact or evidence pins', () =>
  fixture((f) => {
    f.seal({ ...f.body, artifacts: [...f.body.artifacts, f.body.artifacts[0]] })
    expect(() => verifyReleaseQualification(f.options)).toThrow('artifact set')
    f.seal({ ...f.body, bundles: [...f.body.bundles, f.body.bundles[0]] })
    expect(() => verifyReleaseQualification(f.options)).toThrow(
      'Duplicate qualification bundle',
    )
    f.seal()
    const archive = path.join(f.artifacts, 'candidate.tgz')
    fs.renameSync(archive, path.join(f.root, 'original.tgz'))
    fs.symlinkSync(path.join(f.root, 'original.tgz'), archive)
    expect(() => verifyReleaseQualification(f.options)).toThrow('symlinks')
  }))

test('manifest production retains no certificate for incomplete evidence or a foreign signing key', () =>
  fixture((f) => {
    const output = path.join(f.root, 'output')
    fs.mkdirSync(output)
    const signingKey = path.join(f.root, 'operator-private.pem')
    fs.writeFileSync(
      signingKey,
      privateKey.export({ type: 'pkcs8', format: 'pem' }),
      { mode: 0o600 },
    )
    const options = {
      ...f.options,
      candidateRunId: '77',
      qualificationDir: output,
      brokerPrivateKeyPath: signingKey,
      bundlePaths: [path.join(f.evidence, 'contracts.json')],
    }
    expect(() => produceReleaseQualification(options)).toThrow(
      'Full repository intelligence release qualification rejected',
    )
    expect(fs.readdirSync(output)).toEqual([])
    fs.writeFileSync(
      signingKey,
      generateKeyPairSync('ed25519').privateKey.export({
        type: 'pkcs8',
        format: 'pem',
      }),
    )
    expect(() => produceReleaseQualification(options)).toThrow('does not match')
    expect(fs.readdirSync(output)).toEqual([])
  }))

test('relabeling contracts with arbitrary targets does not bypass duplicate-platform rejection', () =>
  fixture((f) => {
    const original = JSON.parse(
      fs.readFileSync(path.join(f.evidence, 'contracts.json'), 'utf8'),
    ) as IntelligenceRunBundle
    const files = ['linux-x64', 'invented-target'].map((target, index) => {
      const bundle = structuredClone(original)
      bundle.payload.releaseCandidate = { target }
      bundle.checksum = computeBundleChecksum(
        bundle.payload,
        bundle.commit,
        bundle.kind,
        bundle,
      )
      const file = path.join(f.evidence, `duplicate-${index}.json`)
      fs.writeFileSync(file, JSON.stringify(bundle))
      return file
    })
    expect(
      validateBundles(files, { requiredKinds: ['contracts'] }).errors,
    ).toContain('Duplicate contracts bundle for platform: linux/x64')
  }))

test('admission rejects stale, foreign, failed, untrusted and PR qualification runs', () => {
  const expected = {
    runId: '123',
    workflowId: '456',
    commit: 'a'.repeat(40),
    repository: 'owner/project',
  }
  const run = {
    id: 123,
    workflow_id: 456,
    head_sha: expected.commit,
    status: 'completed',
    conclusion: 'success',
    event: 'workflow_dispatch',
    repository: { full_name: expected.repository },
    head_repository: { full_name: expected.repository },
  }
  expect(() => validateQualificationRun(run, expected)).not.toThrow()
  for (const patch of [
    { id: 124 },
    { workflow_id: 999 },
    { head_sha: 'b'.repeat(40) },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { event: 'pull_request' },
    { repository: { full_name: 'foreign/project' } },
    { head_repository: { full_name: 'fork/project' } },
  ]) {
    expect(() =>
      validateQualificationRun({ ...run, ...patch }, expected),
    ).toThrow('protected workflow')
  }
  expect(() =>
    validateQualificationRun(run, { ...expected, workflowId: '' }),
  ).toThrow('protected qualification workflow ID')
})
