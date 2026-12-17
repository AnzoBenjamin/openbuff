import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { verify } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'

import { readBrokerPublicKey, trustedKey } from './broker-key'
import { validateBundles } from './gate'
import {
  readReleaseFile,
  readTarMember,
  sha256,
  verifyPlatformBindings,
} from './release-artifacts'
export { readReleaseFile } from './release-artifacts'
import { getDirtyTreeDigest } from './schemas'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const relative = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/)
  .refine((s) =>
    s.split('/').every((part) => part !== '.' && part !== '..' && part !== ''),
  )
const filePin = z.object({ path: relative, sha256: hash }).strict()
export const cliReleaseArchives = [
  'openbuff-linux-x64.tar.gz',
  'openbuff-linux-arm64.tar.gz',
  'openbuff-darwin-x64.tar.gz',
  'openbuff-darwin-x64-legacy.tar.gz',
  'openbuff-darwin-arm64.tar.gz',
  'openbuff-darwin-arm64-legacy.tar.gz',
  'openbuff-win32-x64.tar.gz',
  'cli-package.tgz',
] as const

/** An independent broker signs JSON.stringify(body), preserving property order.
 * Neither a scorecard nor a public key delivered beside the evidence is trust. */
export const ReleaseQualificationBodySchema = z
  .object({
    schemaVersion: z.literal(1),
    operation: z.literal('repository-intelligence-release-v1'),
    scope: z.literal('release'),
    releaseCertified: z.literal(true),
    repository: z.string().regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/),
    qualificationRunId: z.string().regex(/^[1-9][0-9]*$/),
    candidateRunId: z.string().regex(/^[1-9][0-9]*$/),
    product: z.enum(['cli', 'sdk']),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    commit: revision,
    sourceTree: revision,
    dirtyTreeDigest: z.string().regex(/^[a-f0-9]{24}$/),
    bundles: filePin.array().min(1),
    artifacts: filePin.array().min(1),
    native: z
      .object({ artifact: relative, member: relative, sha256: hash })
      .strict(),
  })
  .strict()
const manifestSchema = z
  .object({
    body: z.record(z.string(), z.unknown()),
    signature: z.string().length(88),
  })
  .strict()
export type ReleaseQualificationBody = z.infer<
  typeof ReleaseQualificationBodySchema
>
export type ReleaseQualificationOptions = {
  qualificationDir: string
  brokerPublicKeyPath: string
  expectedCommit: string
  product: 'cli' | 'sdk'
  version: string
  artifactRoot: string
  repoRoot?: string
  expectedRunId?: string
  repository?: string
}

function contained(root: string, rel: string) {
  relative.parse(rel)
  const file = path.join(fs.realpathSync(root), rel)
  assert(
    fs.realpathSync(file) === file,
    'Release file path must not traverse symlinks',
  )
  return file
}

export function readReleaseSource(repoRoot: string) {
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
    }).trim()
  const commit = git(['rev-parse', 'HEAD'])
  revision.parse(commit)
  assert(
    git(['status', '--porcelain=v1', '-uall']) === '',
    'Production promotion requires a clean committed source tree; commit version bumps before qualification',
  )
  return {
    commit,
    sourceTree: git(['rev-parse', 'HEAD^{tree}']),
    dirtyTreeDigest: getDirtyTreeDigest(repoRoot),
  }
}

/** Replays all evidence from signed byte snapshots, then checks the actual
 * release archives and native member. Call immediately before each promotion. */
export function verifyReleaseQualification(
  options: ReleaseQualificationOptions,
) {
  const { qualificationDir, artifactRoot, brokerPublicKeyPath } = options
  assert(
    brokerPublicKeyPath,
    'Production promotion requires an independent broker public key',
  )
  const pem = readBrokerPublicKey(brokerPublicKeyPath, [
    qualificationDir,
    artifactRoot,
    options.repoRoot ?? path.resolve(import.meta.dir, '../..'),
  ])
  const key = trustedKey(pem)
  const signed = manifestSchema.parse(
    JSON.parse(
      readReleaseFile(
        contained(qualificationDir, 'release-qualification.json'),
        1024 * 1024,
      ).toString('utf8'),
    ),
  )
  const signature = Buffer.from(signed.signature, 'base64')
  assert(
    signature.toString('base64') === signed.signature &&
      verify(null, Buffer.from(JSON.stringify(signed.body)), key, signature),
    'Release qualification signature failed verification',
  )
  const body = ReleaseQualificationBodySchema.parse(signed.body)
  return validateReleaseQualificationBody(body, options, pem)
}

/** Shared pre-sign and promotion validation; no claimed scorecard is trusted. */
export function validateReleaseQualificationBody(
  body: ReleaseQualificationBody,
  options: ReleaseQualificationOptions,
  pem: string,
) {
  const { qualificationDir, artifactRoot, product, version } = options
  assert(
    body.product === product && body.version === version,
    'Release product/version mismatch',
  )
  revision.parse(options.expectedCommit)
  assert(
    body.commit === options.expectedCommit,
    'Release qualification commit mismatch',
  )
  if (options.expectedRunId)
    assert(
      body.qualificationRunId === options.expectedRunId,
      'Qualification run mismatch',
    )
  if (options.repository)
    assert(
      body.repository === options.repository,
      'Qualification repository mismatch',
    )
  const source = readReleaseSource(
    options.repoRoot ?? path.resolve(import.meta.dir, '../..'),
  )
  assert(
    source.commit === body.commit &&
      source.sourceTree === body.sourceTree &&
      source.dirtyTreeDigest === body.dirtyTreeDigest,
    'Release qualification does not match current source revision/tree/digest',
  )
  assert(
    new Set(body.bundles.map((f) => f.path)).size === body.bundles.length,
    'Duplicate qualification bundle',
  )
  const requiredArtifacts =
    product === 'cli'
      ? [...cliReleaseArchives]
      : ['candidate.tgz', 'verification.json', 'installed-verification.json']
  assert(
    JSON.stringify(body.artifacts.map((f) => f.path).sort()) ===
      JSON.stringify(requiredArtifacts.sort()),
    'Release artifact set is incomplete or unexpected',
  )
  assert(
    body.native.artifact ===
      (product === 'cli' ? 'openbuff-linux-x64.tar.gz' : 'candidate.tgz') &&
      body.native.member ===
        (product === 'cli'
          ? 'openbuff-intelligence'
          : 'package/dist/native/linux-x64/openbuff-intelligence'),
    'Qualification must bind the shipped Linux x64 intelligence binary',
  )

  assert(
    JSON.stringify(fs.readdirSync(artifactRoot).sort()) ===
      JSON.stringify([...requiredArtifacts].sort()),
    'Downloaded release artifact directory contains missing or unexpected files',
  )
  const packagePath =
    product === 'cli' ? 'cli/release/package.json' : 'sdk/package.json'
  const sourcePackage = JSON.parse(
    fs.readFileSync(
      path.join(
        options.repoRoot ?? path.resolve(import.meta.dir, '../..'),
        packagePath,
      ),
      'utf8',
    ),
  )
  assert(
    sourcePackage.version === version,
    'Qualified version is not the committed package version',
  )

  const work = fs.mkdtempSync(
    path.join(os.tmpdir(), 'openbuff-release-qualification-'),
  )
  try {
    const bundlePaths = body.bundles.map((pin, i) => {
      const bytes = readReleaseFile(contained(qualificationDir, pin.path))
      assert(
        sha256(bytes) === pin.sha256,
        `Qualification bundle digest mismatch: ${pin.path}`,
      )
      const snapshot = path.join(work, `bundle-${i}.json`)
      fs.writeFileSync(snapshot, bytes, { mode: 0o400, flag: 'wx' })
      return snapshot
    })
    const snapshots = new Map<string, { snapshot: string; sha256: string }>()
    for (const pin of body.artifacts) {
      const bytes = readReleaseFile(contained(artifactRoot, pin.path))
      assert(
        sha256(bytes) === pin.sha256,
        `Release artifact digest mismatch: ${pin.path}`,
      )
      const snapshot = path.join(work, pin.path)
      fs.writeFileSync(snapshot, bytes, { mode: 0o400, flag: 'wx' })
      snapshots.set(pin.path, { snapshot, sha256: pin.sha256 })
      if (pin.path === body.native.artifact) {
        assert(
          sha256(readTarMember(snapshot, body.native.member)) ===
            body.native.sha256,
          'Packaged native binary digest mismatch',
        )
      }
      if (
        pin.path === (product === 'cli' ? 'cli-package.tgz' : 'candidate.tgz')
      ) {
        const pkg = JSON.parse(
          readTarMember(snapshot, 'package/package.json', 1024 * 1024).toString(
            'utf8',
          ),
        )
        assert(
          pkg.name === `@openbuff/${product}` &&
            pkg.version === version &&
            pkg.private !== true,
          'Qualified package archive product/version mismatch',
        )
      }
    }
    const result = validateBundles(bundlePaths, {
      expectedCommit: source.commit,
      expectedDirtyTreeDigest: source.dirtyTreeDigest,
      brokerPublicKeyPem: pem,
    })
    assert(
      result.passed &&
        result.scorecard.scope === 'release' &&
        result.scorecard.releaseCertified === true,
      `Full repository intelligence release qualification rejected: ${result.errors.join('; ')}`,
    )
    verifyPlatformBindings(result.bundles, product, snapshots)
    const bench = result.bundles.find((b) => b.kind === 'bench')!
    assert(
      bench.payload.nativeBinarySha256 === body.native.sha256,
      'Benchmark did not test the shipped native binary',
    )
    const paired = result.bundles.find((b) => b.kind === 'paired')!
    const admission = paired.payload.admission as {
      plan: { nativeSha256: string }
    }
    assert(
      admission.plan.nativeSha256 === body.native.sha256,
      'Live paired trial did not test the shipped native binary',
    )
    // The source must still be the admitted source after replay and archive reads.
    assert(
      JSON.stringify(
        readReleaseSource(
          options.repoRoot ?? path.resolve(import.meta.dir, '../..'),
        ),
      ) === JSON.stringify(source),
      'Source changed during release qualification',
    )
    return { body, scorecard: result.scorecard }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        dir: { type: 'string' },
        'broker-public-key': { type: 'string' },
        commit: { type: 'string' },
        product: { type: 'string' },
        version: { type: 'string' },
        'artifact-root': { type: 'string' },
        'run-id': { type: 'string' },
        repository: { type: 'string' },
        help: { type: 'boolean' },
      },
    })
    if (values.help) {
      console.log(
        'Usage: bun evals/repository-intelligence/release-verifier.ts --dir <evidence> --broker-public-key <independent.pem> --commit <full-sha> --product <cli|sdk> --version <version> --artifact-root <archives> [--run-id <trusted-run>] [--repository <owner/repo>]',
      )
    } else {
      assert(
        values.dir &&
          values['broker-public-key'] &&
          values.commit &&
          values.version &&
          values['artifact-root'] &&
          (values.product === 'cli' || values.product === 'sdk'),
        'Provide explicit evidence, independent key, full revision, product, version and artifact root',
      )
      const result = verifyReleaseQualification({
        qualificationDir: values.dir,
        brokerPublicKeyPath: values['broker-public-key'],
        expectedCommit: values.commit,
        product: values.product,
        version: values.version,
        artifactRoot: values['artifact-root'],
        expectedRunId: values['run-id'],
        repository: values.repository,
      })
      console.log(JSON.stringify(result.scorecard, null, 2))
    }
  } catch (error) {
    console.error(
      `[release-qualification] ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exitCode = 1
  }
}
