import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import {
  inspectReleaseNative,
  nativeLayout,
  readReleaseFile,
  releaseTargets,
  sha256,
  stageCandidateParsers,
  type ReleaseProduct,
  tarMembers,
  readTarMember,
} from './release-artifacts'
import { readReleaseSource } from './release-verifier'
import { produceReleaseQualification } from './release-manifest'

function smokeCandidateCli(snapshot: string, target: string, work: string) {
  const root = path.join(work, 'installed-cli')
  fs.mkdirSync(root)
  const executableName = target === 'win32-x64' ? 'openbuff.exe' : 'openbuff'
  const allowed = new RegExp(
    `^(?:${executableName.replace('.', '\\.')}|openbuff-intelligence(?:\\.exe)?|tree-sitter[a-zA-Z0-9._-]*\\.wasm|tree-sitter-manifest\\.json|repository-intelligence-manifest\\.json|libopentui\\.dylib|rg|tree-sitter-queries/[a-zA-Z0-9._-]+\\.scm)$`,
  )
  for (const member of tarMembers(snapshot)) {
    assert(allowed.test(member), `Unexpected packaged CLI member: ${member}`)
    const destination = path.join(root, member)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.writeFileSync(
      destination,
      readTarMember(snapshot, member, 512 * 1024 * 1024),
      { mode: 0o700, flag: 'wx' },
    )
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE: '1',
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    XDG_CONFIG_HOME: root,
    XDG_CACHE_HOME: root,
    XDG_RUNTIME_DIR: root,
    OPENBUFF_CONFIG_DIR: root,
    OPENBUFF_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    CODEBUFF_WASM_DIR: root,
  }
  delete env.OPENBUFF_INTELLIGENCE_BINARY
  const executable = path.join(root, executableName)
  const invoke = (flag: string) =>
    execFileSync(executable, [flag], {
      cwd: root,
      env,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000,
    })
  invoke('--help')
  const observation = invoke('--smoke-intelligence')
  assert(
    observation.split(/\r?\n/).some((line) => {
      try {
        const smoke = JSON.parse(line)
        return (
          smoke.backend === 'rust-sqlite' &&
          smoke.edit === true &&
          smoke.delete === true &&
          smoke.reopen === true &&
          smoke.memorySchemaVersion === 8
        )
      } catch {
        return false
      }
    }),
    'Packaged CLI did not verify native edits, deletion, reopening and memory',
  )
}

/** Execute the shipped candidate on its real OS/architecture; never rebuild it. */
export async function qualifyCandidateContracts(options: {
  product: ReleaseProduct
  target: string
  artifactRoot: string
  commit: string
  outDir: string
  runId: string
}) {
  const layout = nativeLayout(options.product, options.target)
  assert(
    process.platform === layout.platform && process.arch === layout.arch,
    'Candidate contracts require the actual native platform and architecture',
  )
  const repoRoot = path.resolve(import.meta.dir, '../..')
  const source = readReleaseSource(repoRoot)
  assert(
    source.commit === options.commit,
    'Candidate contracts source revision mismatch',
  )
  const work = fs.mkdtempSync(
    path.join(os.tmpdir(), 'openbuff-candidate-contracts-'),
  )
  const previous = {
    binary: process.env.OPENBUFF_INTELLIGENCE_BINARY,
    wasm: process.env.CODEBUFF_WASM_DIR,
  }
  try {
    const snapshot = path.join(work, layout.archive)
    const bytes = readReleaseFile(
      path.join(options.artifactRoot, layout.archive),
    )
    const archiveSha256 = sha256(bytes)
    fs.writeFileSync(snapshot, bytes, { flag: 'wx', mode: 0o400 })
    const native = inspectReleaseNative(
      snapshot,
      options.product,
      options.target,
    )
    if (options.product === 'cli')
      smokeCandidateCli(snapshot, options.target, work)
    const executable = path.join(work, layout.file)
    fs.writeFileSync(executable, native.bytes, { flag: 'wx', mode: 0o700 })
    const parsers = path.join(work, 'parsers')
    stageCandidateParsers(snapshot, options.product, parsers)
    process.env.OPENBUFF_INTELLIGENCE_BINARY = executable
    process.env.CODEBUFF_WASM_DIR = parsers
    const { runContracts } = await import('./contracts')
    const bundle = await runContracts(
      `qualification-${options.runId}-${options.target}`,
      {
        outDir: options.outDir,
        buildNativeIfMissing: false,
        releaseCandidate: {
          product: options.product,
          target: options.target,
          archive: layout.archive,
          archiveSha256,
          ...(options.product === 'cli'
            ? { consumerSmoke: 'packaged-cli-native-passed' as const }
            : {}),
        },
      },
    )
    assert(bundle.status === 'passed', 'Candidate platform contracts failed')
    assert(
      bundle.payload.nativeBinarySha256 === native.nativeSha256,
      'Contracts tested a different executable',
    )
    assert(
      JSON.stringify(readReleaseSource(repoRoot)) === JSON.stringify(source),
      'Source changed during platform contracts',
    )
    assert(
      sha256(
        readReleaseFile(path.join(options.artifactRoot, layout.archive)),
      ) === archiveSha256,
      'Candidate archive changed during platform contracts',
    )
    fs.renameSync(
      path.join(options.outDir, 'contracts.json'),
      path.join(options.outDir, `contracts-${options.target}.json`),
    )
    return bundle
  } finally {
    if (previous.binary === undefined)
      delete process.env.OPENBUFF_INTELLIGENCE_BINARY
    else process.env.OPENBUFF_INTELLIGENCE_BINARY = previous.binary
    if (previous.wasm === undefined) delete process.env.CODEBUFF_WASM_DIR
    else process.env.CODEBUFF_WASM_DIR = previous.wasm
    fs.rmSync(work, { recursive: true, force: true })
  }
}

export function qualificationBundlePaths(
  product: ReleaseProduct,
  contractsDir: string,
  signedDir: string,
) {
  const contracts = releaseTargets(product)
    .map((target) => `contracts-${target}.json`)
    .sort()
  assert(
    JSON.stringify(fs.readdirSync(contractsDir).sort()) ===
      JSON.stringify(contracts),
    'Missing or unexpected platform contracts receipts',
  )
  const signed = ['bench.json', 'paired.json', 'train.json']
  assert(
    JSON.stringify(fs.readdirSync(signedDir).sort()) === JSON.stringify(signed),
    'Supply exactly bench.json, train.json and paired.json from the signed harness',
  )
  return [
    ...contracts.map((name) => path.join(contractsDir, name)),
    ...signed.map((name) => path.join(signedDir, name)),
  ]
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        product: { type: 'string' },
        target: { type: 'string' },
        'artifact-root': { type: 'string' },
        commit: { type: 'string' },
        dir: { type: 'string' },
        'run-id': { type: 'string' },
        'contracts-dir': { type: 'string' },
        'signed-dir': { type: 'string' },
        'broker-public-key': { type: 'string' },
        'broker-private-key': { type: 'string' },
        'candidate-run-id': { type: 'string' },
        version: { type: 'string' },
        repository: { type: 'string' },
      },
    })
    assert(
      (values.product === 'cli' || values.product === 'sdk') &&
        values.commit &&
        values.dir &&
        values['run-id'] &&
        values['artifact-root'],
      'Provide explicit product, source revision, output, artifact root and run ID',
    )
    if (positionals.length === 1 && positionals[0] === 'contracts') {
      assert(values.target, 'Provide native contract target')
      await qualifyCandidateContracts({
        product: values.product,
        target: values.target,
        artifactRoot: values['artifact-root'],
        commit: values.commit,
        outDir: values.dir,
        runId: values['run-id'],
      })
    } else {
      assert(
        positionals.length === 1 &&
          positionals[0] === 'seal' &&
          values['contracts-dir'] &&
          values['signed-dir'] &&
          values['broker-public-key'] &&
          values['broker-private-key'] &&
          values['candidate-run-id'] &&
          values.version &&
          values.repository,
        'Seal requires all platform receipts, signed harness bundles, independent keys and complete release metadata',
      )
      const result = produceReleaseQualification({
        product: values.product,
        artifactRoot: values['artifact-root'],
        qualificationDir: values.dir,
        expectedCommit: values.commit,
        expectedRunId: values['run-id'],
        candidateRunId: values['candidate-run-id'],
        version: values.version,
        repository: values.repository,
        brokerPublicKeyPath: values['broker-public-key'],
        brokerPrivateKeyPath: values['broker-private-key'],
        bundlePaths: qualificationBundlePaths(
          values.product,
          values['contracts-dir'],
          values['signed-dir'],
        ),
      })
      console.log(JSON.stringify(result.scorecard, null, 2))
    }
  } catch {
    // Avoid exposing signing material or raw externally supplied bundle fields.
    console.error(
      '[release-qualify] Qualification rejected; no promotion is authorized',
    )
    process.exitCode = 1
  }
}
