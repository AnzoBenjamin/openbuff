#!/usr/bin/env bun

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { verifyReleaseQualification } from '../../evals/repository-intelligence/release-verifier'

import {
  assertNonemptyRegularFile, assertOwnedSdkCandidateDirectory, assertPublicSdkManifest,
  sdkCandidateArchive, sdkCandidateReceipt, sdkInstalledReceipt, sdkPackageName, readSdkEvidence, snapshotSdkArchive, pinnedSdkInstallInputs,
} from './sdk-candidate'

function main() {
  const { values } = parseArgs({
    options: {
      'candidate-dir': { type: 'string' },
      sha256: { type: 'string' },
      version: { type: 'string' },
      check: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      publish: { type: 'boolean' },
      'require-installed': { type: 'boolean' },
      'qualification-dir': { type: 'string' },
      'broker-public-key': { type: 'string' },
      'release-commit': { type: 'string' },
      'qualification-run-id': { type: 'string' },
      repository: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(
      'Usage from sdk/: bun --no-env-file --no-install run scripts/publish.ts (--check | --publish) --candidate-dir <abs-path> --sha256 <tested-sha256> --version <expected-version>',
    )
    console.log(
      '--check (also --dry-run) validates the development handoff without invoking npm. --publish additionally requires --qualification-dir, --broker-public-key and --release-commit, and replays full signed release evidence.',
    )
    return
  }

  const checkOnly = values.check || values['dry-run']
  assert(
    Boolean(checkOnly) !== Boolean(values.publish),
    'Select exactly one of --check or --publish',
  )
  const directory = values['candidate-dir']
  const expectedSha256 = values.sha256
  const expectedVersion = values.version
  assert(
    directory && expectedSha256 && expectedVersion,
    'Provide --candidate-dir, --sha256 and --version from the successful SDK verification and release inputs',
  )
  assert(
    /^[0-9a-f]{64}$/.test(expectedSha256),
    'Expected a lowercase hex SHA-256 digest from verify.ts',
  )
  if (values.publish || values['qualification-dir']) {
    assert(
      values['qualification-dir'] &&
        values['broker-public-key'] &&
        values['release-commit'],
      'SDK production publish requires --qualification-dir, --broker-public-key and --release-commit for full release qualification',
    )
  }
  const candidateDir = assertOwnedSdkCandidateDirectory(directory)
  const receiptPath = join(candidateDir, sdkCandidateReceipt)
  const { data: receipt, sha256: receiptSha } = readSdkEvidence(receiptPath)
  assert(
    receipt?.schemaVersion === 1 &&
      receipt.name === sdkPackageName &&
      receipt.archive === sdkCandidateArchive,
    'Invalid SDK candidate verification receipt',
  )
  assert.equal(
    receipt.sha256,
    expectedSha256,
    'SDK candidate receipt SHA-256 mismatch',
  )
  assert.equal(
    receipt.version,
    expectedVersion,
    'SDK candidate receipt version mismatch',
  )
  assert(receipt.scope !== 'host-only', 'A host-only SDK archive is not a release candidate')
  assert(
    receipt.build === 'built-in-this-invocation',
    'SDK release requires a candidate built by verify.ts, not prebuilt dist',
  )
  if (!checkOnly || values['require-installed']) {
    assert(
      receipt.lifecycle === 'packed-esm-loopback-passed',
      'SDK release requires the offline packed lifecycle gate',
    )
    assert(receipt.cargoLifecycle === 'packed-esm-loopback-passed', 'SDK release requires the packed Cargo lifecycle')
    const installedPath = join(candidateDir, sdkInstalledReceipt)
    const { data: installed } = readSdkEvidence(installedPath)
    assert(
      installed?.schemaVersion === 1 &&
        installed.name === sdkPackageName &&
        installed.version === expectedVersion &&
        installed.candidateSha256 === expectedSha256 &&
        installed.candidateReceiptSha256 === receiptSha &&
        installed.status === 'passed' &&
        installed.npmCi === 'passed' &&
        installed.probes === 'passed' &&
        installed.nodePinMatched === true &&
        installed.lifecycle === 'packed-esm-loopback-passed' &&
        installed.cargoLifecycle === 'installed-esm-loopback-passed' &&
        installed.scope !== 'host-only' &&
        installed.hostCell === 'x64-linux-gnu' &&
        installed.install === 'npm-ci-offline-ignore-scripts' &&
        installed.sdkEsmSha256 === receipt.members?.['dist/index.mjs'] &&
        /^[a-f0-9]{64}$/.test(installed.sdkEsmSha256 ?? ''),
      'SDK release requires packed and clean-installed Cargo lifecycle evidence for this exact candidate on pinned Node',
    )
    const current = pinnedSdkInstallInputs()
    assert(
      installed.node === current.nodePin &&
        Object.entries(current).every(
          ([key, value]) => installed[key] === value,
        ),
      'Installed SDK verification is stale for the current Node pin or dependency locks',
    )
  }

  // npm receives a byte copy in this process's private directory, not a path
  // it can resolve to workspace source (or to later changes to the handoff).
  // Hash the snapshot that npm would open, before inspecting any of its data.
  const archive = join(candidateDir, sdkCandidateArchive)
  assertNonemptyRegularFile(archive)
  const work = realpathSync(
    mkdtempSync(join(tmpdir(), 'openbuff-sdk-publish-')),
  )
  try {
    const snapshot = join(work, sdkCandidateArchive)
    snapshotSdkArchive(archive, snapshot, expectedSha256)
    const pkg: unknown = JSON.parse(
      execFileSync('tar', ['-xOzf', snapshot, 'package/package.json'], {
        cwd: work,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      }),
    )
    assertPublicSdkManifest(pkg)
    assert.equal(
      pkg.version,
      expectedVersion,
      'SDK candidate package version mismatch',
    )
    if (values.publish || values['qualification-dir']) {
      const qualification = verifyReleaseQualification({
        qualificationDir: values['qualification-dir']!,
        brokerPublicKeyPath: values['broker-public-key']!,
        expectedCommit: values['release-commit']!,
        product: 'sdk',
        version: expectedVersion,
        artifactRoot: candidateDir,
        expectedRunId: values['qualification-run-id'],
        repository: values.repository,
      })
      assert.equal(
        qualification.body.artifacts.find(
          (pin) => pin.path === sdkCandidateArchive,
        )?.sha256,
        expectedSha256,
        'SDK publication snapshot differs from the qualified archive',
      )
    }
    console.log(
      `Verified SDK release handoff: ${pkg.name}@${pkg.version} sha256=${expectedSha256}`,
    )
    if (checkOnly) return

    execFileSync(
      'npm',
      [
        'publish',
        snapshot,
        '--ignore-scripts',
        '--access=public',
        '--registry=https://registry.npmjs.org/',
      ],
      { cwd: work, stdio: 'inherit' },
    )
    console.log(`Published ${pkg.name}@${pkg.version} sha256=${expectedSha256}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) main()
