import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const sdkPackageName = '@openbuff/sdk'
export const sdkCandidateArchive = 'candidate.tgz'
export const sdkCandidateReceipt = 'verification.json'
export const sdkInstalledReceipt = 'installed-verification.json'

export function assertPublicSdkManifest(pkg: unknown): asserts pkg is { name: typeof sdkPackageName; version: string; private: false } {
  assert(pkg && typeof pkg === 'object', 'Expected an SDK package manifest')
  assert('name' in pkg && pkg.name === sdkPackageName, `Expected ${sdkPackageName} in the package manifest`)
  assert('private' in pkg && pkg.private === false, 'SDK package manifest must declare "private": false')
  assert('version' in pkg && typeof pkg.version === 'string' && pkg.version.length > 0, 'Missing SDK package version')
  assert(!('publishConfig' in pkg), 'SDK candidate must not override the release configuration with publishConfig')
}

export function assertNonemptyRegularFile(file: string) {
  const stat = lstatSync(file)
  assert(stat.isFile() && stat.size > 0, `Expected a nonempty regular file: ${file}`)
}

export function sha256File(file: string) {
  return createHash('sha256').update(readHeldRegularFile(file, 256n * 1024n * 1024n)).digest('hex')
}

function readHeldRegularFile(source: string, max: bigint) {
  assertNonemptyRegularFile(source)
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd, { bigint: true })
    assert(before.isFile() && before.size > 0n && before.size <= max, 'Expected bounded regular SDK candidate file')
    const bytes = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      assert(count > 0, 'SDK candidate archive was truncated')
      offset += count
    }
    const after = fstatSync(fd, { bigint: true })
    assert(after.size === before.size && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs,
      'SDK candidate archive changed while reading')
    return bytes
  } finally { closeSync(fd) }
}

export function readSdkEvidence(file: string) {
  const bytes = readHeldRegularFile(file, 4n * 1024n * 1024n)
  return { data: JSON.parse(bytes.toString('utf8')), sha256: createHash('sha256').update(bytes).digest('hex') }
}

/** Copy a bounded regular-file descriptor, never a link. The destination is
 * exclusively installed with its final mode only after checking exact bytes. */
export function snapshotSdkArchive(source: string, destination: string, expectedSha: string, mismatch = 'SDK candidate archive SHA-256 mismatch') {
  const bytes = readHeldRegularFile(source, 256n * 1024n * 1024n)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedSha, mismatch)
  writeFileSync(destination, bytes, { flag: 'wx', mode: 0o400 })
}

export function pinnedSdkInstallInputs() {
  const root = resolve(import.meta.dirname, '../..')
  return {
    nodePin: `v${readFileSync(join(root, '.node-version'), 'utf8').trim()}`,
    npmLockSha256: sha256File(join(root, 'sdk/test/clean-install/package-lock.json')),
    fixtureManifestSha256: sha256File(join(root, 'sdk/test/clean-install/package.json')),
    bunLockSha256: sha256File(join(root, 'bun.lock')),
    dependencyProvenanceSha256: sha256File(join(root, 'scripts/dependency-provenance.json')),
  }
}

function absoluteDirectory(path: string) {
  assert(isAbsolute(path), 'Provide an absolute --candidate-dir')
  assert(!/[\r\n]/.test(path), 'Invalid --candidate-dir')
  assert(process.getuid, 'SDK candidate handoff requires POSIX directory ownership checks')
  return resolve(path)
}

export function assertNewSdkCandidateDirectory(path: string) {
  const directory = absoluteDirectory(path)
  const parent = dirname(directory)
  assert(!lstatSync(directory, { throwIfNoEntry: false }), `SDK candidate directory already exists: ${directory}`)
  assert.equal(realpathSync(parent), parent, `SDK candidate parent must be an existing canonical directory: ${parent}`)
  return directory
}

export function assertOwnedSdkCandidateDirectory(path: string) {
  const directory = absoluteDirectory(path)
  const stat = lstatSync(directory)
  assert(stat.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o077) === 0 && realpathSync(directory) === directory,
    `Expected an owned private SDK candidate directory without symlinks: ${directory}`)
  return directory
}

type CandidateVerification = {
  name: typeof sdkPackageName
  version: string
  sha256: string
  build: 'prebuilt-dist' | 'built-in-this-invocation'
}

export function retainSdkCandidate(path: string, testedArchive: string, evidence: CandidateVerification) {
  const directory = assertNewSdkCandidateDirectory(path)
  // Exclusive creation: never reuse an output directory or replace its files.
  mkdirSync(directory, { mode: 0o700 })
  try {
    const retained = join(directory, sdkCandidateArchive)
    snapshotSdkArchive(testedArchive, retained, evidence.sha256, 'Retained SDK candidate SHA-256 mismatch')
    // Only write the receipt after checking the retained bytes. The caller
    // supplies the SHA observed before tests, not a new one for these bytes.
    writeFileSync(join(directory, sdkCandidateReceipt), JSON.stringify({
      ...evidence,
      schemaVersion: 1,
      archive: sdkCandidateArchive,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o400 })
    return retained
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}
