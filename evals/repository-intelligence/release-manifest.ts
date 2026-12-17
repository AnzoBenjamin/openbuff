import assert from 'node:assert/strict'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { readTarMember } from './release-artifacts'
import { readBrokerPublicKey, trustedKey } from './broker-key'
import {
  cliReleaseArchives,
  readReleaseFile,
  readReleaseSource,
  ReleaseQualificationBodySchema,
  validateReleaseQualificationBody,
  type ReleaseQualificationOptions,
} from './release-verifier'

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** For the independent qualification operator. Never runs in promotion jobs;
 * never manufactures training, benchmark, platform or live outcome evidence. */
export function produceReleaseQualification(
  options: ReleaseQualificationOptions & {
    brokerPrivateKeyPath: string
    bundlePaths: string[]
    expectedRunId: string
    candidateRunId: string
    repository: string
  },
) {
  const {
    artifactRoot,
    qualificationDir,
    brokerPrivateKeyPath,
    brokerPublicKeyPath,
    product,
  } = options
  assert(
    options.bundlePaths.length > 0,
    'Supply every platform contracts receipt plus bench, train and live paired bundles',
  )
  const keyPath = fs.realpathSync(brokerPrivateKeyPath)
  const repoRoot = options.repoRoot ?? path.resolve(import.meta.dir, '../..')
  for (const root of [qualificationDir, artifactRoot, repoRoot]) {
    const rel = path.relative(fs.realpathSync(root), keyPath)
    assert(
      rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel),
      'Signing key must be independent of evidence and artifacts',
    )
  }
  const pem = readBrokerPublicKey(brokerPublicKeyPath, [
    qualificationDir,
    artifactRoot,
    repoRoot,
  ])
  const publicKey = trustedKey(pem)
  const privateKey = createPrivateKey(
    readReleaseFile(brokerPrivateKeyPath, 4096),
  )
  assert(
    privateKey.asymmetricKeyType === 'ed25519' &&
      createPublicKey(privateKey)
        .export({ type: 'spki', format: 'der' })
        .equals(publicKey.export({ type: 'spki', format: 'der' })),
    'Signing key does not match the independently supplied broker public key',
  )
  const source = readReleaseSource(repoRoot)
  assert(
    source.commit === options.expectedCommit,
    'Signing source must be the final release revision',
  )
  const artifactNames =
    product === 'cli'
      ? [...cliReleaseArchives]
      : ['candidate.tgz', 'verification.json', 'installed-verification.json']
  const nativeArtifact =
    product === 'cli' ? 'openbuff-linux-x64.tar.gz' : 'candidate.tgz'
  const nativeMember =
    product === 'cli'
      ? 'openbuff-intelligence'
      : 'package/dist/native/linux-x64/openbuff-intelligence'
  const work = fs.mkdtempSync(
    path.join(os.tmpdir(), 'openbuff-release-manifest-'),
  )
  try {
    const bundles = options.bundlePaths.map((file, i) => {
      const bytes = readReleaseFile(file)
      const name = `evidence-${i}.json`
      fs.writeFileSync(path.join(work, name), bytes, {
        mode: 0o400,
        flag: 'wx',
      })
      return { path: name, sha256: sha(bytes) }
    })
    const artifacts = artifactNames.map((name) => ({
      path: name,
      sha256: sha(readReleaseFile(path.join(artifactRoot, name))),
    }))
    const nativeSnapshot = path.join(work, 'native.tgz')
    fs.writeFileSync(
      nativeSnapshot,
      readReleaseFile(path.join(artifactRoot, nativeArtifact)),
      { mode: 0o400, flag: 'wx' },
    )
    const nativeBytes = readTarMember(nativeSnapshot, nativeMember)
    const body = ReleaseQualificationBodySchema.parse({
      schemaVersion: 1,
      operation: 'repository-intelligence-release-v1',
      scope: 'release',
      releaseCertified: true,
      repository: options.repository,
      qualificationRunId: options.expectedRunId,
      candidateRunId: options.candidateRunId,
      product,
      version: options.version,
      ...source,
      bundles,
      artifacts,
      native: {
        artifact: nativeArtifact,
        member: nativeMember,
        sha256: sha(nativeBytes),
      },
    })
    // Replay all contracts, signed harness evidence and actual archive bindings
    // before asking the independent key to sign a release certification.
    const result = validateReleaseQualificationBody(
      body,
      { ...options, qualificationDir: work },
      pem,
    )
    const signed = {
      body,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(body)),
        privateKey,
      ).toString('base64'),
    }

    for (const pin of bundles)
      fs.writeFileSync(
        path.join(qualificationDir, pin.path),
        readReleaseFile(path.join(work, pin.path)),
        { mode: 0o600, flag: 'wx' },
      )
    fs.writeFileSync(
      path.join(qualificationDir, 'release-qualification.json'),
      JSON.stringify(signed, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' },
    )
    return result
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        dir: { type: 'string' },
        'artifact-root': { type: 'string' },
        'broker-public-key': { type: 'string' },
        'broker-private-key': { type: 'string' },
        commit: { type: 'string' },
        product: { type: 'string' },
        version: { type: 'string' },
        'run-id': { type: 'string' },
        'candidate-run-id': { type: 'string' },
        repository: { type: 'string' },
        bundle: { type: 'string', multiple: true },
        help: { type: 'boolean' },
      },
    })
    if (values.help) {
      console.log(
        'Independent operator: bun evals/repository-intelligence/release-manifest.ts --dir <existing-external-output> --artifact-root <exact-archives> --broker-public-key <independent.pem> --broker-private-key <independent-private.pem> --commit <final-sha> --product <cli|sdk> --version <version> --run-id <qualification-workflow-run> --candidate-run-id <immutable-candidate-run> --repository <owner/repo> --bundle <contracts-linux-x64.json> --bundle <each-other-platform-and-kind.json>',
      )
    } else {
      assert(
        values.dir &&
          values['artifact-root'] &&
          values['broker-public-key'] &&
          values['broker-private-key'] &&
          values.commit &&
          values.version &&
          values['run-id'] &&
          values['candidate-run-id'] &&
          values.repository &&
          values.bundle &&
          (values.product === 'cli' || values.product === 'sdk'),
        'Provide all explicit release metadata, independent keys and every evidence bundle',
      )
      const result = produceReleaseQualification({
        qualificationDir: values.dir,
        artifactRoot: values['artifact-root'],
        brokerPublicKeyPath: values['broker-public-key'],
        brokerPrivateKeyPath: values['broker-private-key'],
        expectedCommit: values.commit,
        version: values.version,
        product: values.product,
        expectedRunId: values['run-id'],
        candidateRunId: values['candidate-run-id'],
        repository: values.repository,
        bundlePaths: values.bundle,
      })
      console.log(JSON.stringify(result.scorecard, null, 2))
    }
  } catch (error) {
    // Do not print raw signing/parser exceptions, which can include key bytes.
    console.error(
      '[release-manifest] Qualification rejected; no release manifest retained',
    )
    process.exitCode = 1
  }
}
