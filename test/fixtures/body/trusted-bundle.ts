import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  TrustedBundleError,
  defaultTrustedBundleStore,
  resolveTrustedBundleHandleSteps,
  trustedBundleFile,
} from '../../../common/src/templates/trusted-bundle'
import {
  captureValueSha256,
  inspectReplayCapture,
  sealReplayCapture,
  verifyReplayWitness,
  type ReplayBasis,
  type ReplayCapture,
  type ReplayCaptureSeal,
  type ReplayEntry,
  type ReplayRequest,
  type ReplayWitness,
} from '../../../packages/agent-runtime/src/util/recorded-replay-prefix'
import { loadLocalAgents } from '../../../sdk/src/agents/load-agents'
import type { JSONValue } from '../../../common/src/types/json'

type Ref = { sha256: string; exportName: string }
type Checkpoint = {
  basis: ReplayBasis
  seal: ReplayCaptureSeal
  original: Ref
  edited: Ref
}

const repo = path.resolve(import.meta.dir, '../../..')
const verifier = 'packages/agent-runtime/src/util/recorded-replay-prefix.ts'
const configuration = { lane: 'owned-bundle-fixture' }
const input = { prompt: 'Record this owned bundled agent' }
const fileHash = (file: string) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const json = <T>(file: string): T => {
  assert(fs.statSync(file).size <= 2 * 1024 * 1024, 'Fixture file is too large')
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T
}
const writeJson = (file: string, value: unknown) =>
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  })

const helper = (limit: number) =>
  `export const LIMIT = ${limit}\nexport const label = (n: number) => \`step-\${n}\`\n`
// The owned agent. Its helper and a module constant must travel inside the
// bundle; host-level node builtins stay external.
const agentSource = `import path from 'node:path'
import { LIMIT, label } from '../lib/helper'

const config = { prefix: 'cfg' }

export default {
  id: 'bundled-fixture',
  displayName: 'Bundled fixture',
  model: 'anthropic/claude-sonnet-4',
  handleSteps: function* () {
    const replies: unknown[] = []
    for (let i = 0; i < LIMIT; i++) {
      replies.push(
        yield {
          kind: 'STEP',
          input: { prompt: label(i), prefix: config.prefix, base: path.basename('/a/b') },
        },
      )
    }
    return { count: replies.length }
  },
}
`

function generator(ref: Ref, store: string) {
  return resolveTrustedBundleHandleSteps(ref, store) as () => Generator<
    ReplayRequest,
    JSONValue,
    JSONValue
  >
}

function basisFor(
  runId: string,
  executable: string,
  bundleSha256: string,
): ReplayBasis {
  return {
    runId,
    bundleSha256,
    runtimeSha256: fileHash(executable),
    contractSha256: fileHash(path.join(repo, verifier)),
    configurationSha256: captureValueSha256(configuration),
    inputSha256: captureValueSha256(input),
  }
}

function record(basis: ReplayBasis, run: () => Generator<ReplayRequest, JSONValue, JSONValue>): ReplayCapture {
  const iterator = run()
  const entries: ReplayEntry[] = []
  const occurrences = new Map<string, number>()
  let next = iterator.next()
  while (!next.done) {
    const request = next.value
    const requestSha256 = captureValueSha256(request)
    const occurrence = occurrences.get(requestSha256) ?? 0
    occurrences.set(requestSha256, occurrence + 1)
    const result = { text: `recorded reply ${entries.length}` }
    entries.push({
      ordinal: entries.length,
      occurrence,
      request,
      completion: { kind: 'recorded', requestSha256, result },
    })
    next = iterator.next(result)
  }
  return { version: 1, basis, entries, terminal: { output: next.value } }
}

function reconstruct(
  capture: ReplayCapture,
  basis: ReplayBasis,
  seal: ReplayCaptureSeal,
  run: () => Generator<ReplayRequest, JSONValue, JSONValue>,
) {
  const observations = inspectReplayCapture(capture, basis, seal)
  const witness: ReplayWitness = { requests: [] }
  let entered = false
  if (observations.status === 'eligible_observations') {
    entered = true
    const iterator = run()
    let prior: JSONValue = null
    for (const pair of observations.pairs) {
      const next = iterator.next(prior)
      if (next.done) break
      witness.requests.push(next.value)
      if (captureValueSha256(next.value) !== pair.requestSha256) break
      prior = pair.result
    }
    if (
      observations.stop === 'terminal' &&
      witness.requests.length === observations.pairs.length &&
      witness.requests.every(
        (request, index) =>
          captureValueSha256(request) ===
          observations.pairs[index]!.requestSha256,
      )
    ) {
      const terminal = iterator.next(prior)
      if (terminal.done) witness.terminal = { output: terminal.value }
      else witness.requests.push(terminal.value)
    }
  }
  return {
    entered,
    verification: verifyReplayWitness(capture, basis, seal, witness),
    terminal: witness.terminal,
  }
}

const codeOf = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    return error instanceof TrustedBundleError ? error.code : String(error)
  }
  return undefined
}

function worker(directory: string) {
  const store = defaultTrustedBundleStore(path.join(directory, 'project'))
  const checkpoint = json<Checkpoint>(path.join(directory, 'checkpoint.json'))
  const capture = json<ReplayCapture>(path.join(directory, 'capture.json'))
  const executable = fs.realpathSync(process.execPath)
  const cases: Record<string, unknown> = {}

  // 1. The verified bundle behaves as the original module, and the later edit
  //    to the helper on disk does not leak into it.
  const original = generator(checkpoint.original, store)
  const edited = generator(checkpoint.edited, store)
  const drain = (run: () => Generator<ReplayRequest, JSONValue, JSONValue>) => {
    const iterator = run()
    const requests: ReplayRequest[] = []
    let next = iterator.next()
    while (!next.done) {
      requests.push(next.value)
      next = iterator.next(null)
    }
    return { requests, output: next.value }
  }
  const originalRun = drain(original)
  assert.equal(originalRun.requests.length, 3)
  assert.deepEqual(originalRun.requests[0], {
    kind: 'STEP',
    input: { prompt: 'step-0', prefix: 'cfg', base: 'b' },
  })
  assert.equal(drain(edited).requests.length, 2)
  cases.importedHelperAndConstants = { yielded: originalRun.requests.length }

  // 2. The positive recorded prefix replays against the same bundle.
  const basis = checkpoint.basis
  assert.deepEqual(
    basisFor(basis.runId, executable, checkpoint.original.sha256),
    basis,
    'The selected fixture runtime or contract changed',
  )
  cases.recorded = reconstruct(capture, basis, checkpoint.seal, original)
  assert.deepEqual((cases.recorded as { verification: unknown }).verification, {
    status: 'verified',
    verifiedSteps: 3,
    liveReplayPermitted: false,
  })

  // 3. A changed bundle, runtime or contract refuses before any reconstruction.
  for (const [name, changed] of [
    [
      'changedBundle',
      basisFor(basis.runId, executable, checkpoint.edited.sha256),
    ],
    [
      'changedRuntime',
      { ...basis, runtimeSha256: captureValueSha256({ runtime: 'other' }) },
    ],
    [
      'changedContract',
      { ...basis, contractSha256: captureValueSha256({ contract: 'other' }) },
    ],
  ] as const) {
    const result = reconstruct(capture, changed, checkpoint.seal, original)
    assert.equal(result.entered, false, name)
    assert.deepEqual(result.verification, {
      status: 'unavailable',
      reason: 'basis_mismatch',
      verifiedSteps: 0,
      liveReplayPermitted: false,
    })
    cases[name] = result
  }

  // 4. Different code under the unchanged basis does not verify. This is the
  //    case where a caller reuses the old recorded basis with a new program.
  const wrongProgram = reconstruct(capture, basis, checkpoint.seal, edited)
  assert.notEqual(wrongProgram.verification.status, 'verified')
  assert.equal(wrongProgram.verification.liveReplayPermitted, false)
  cases.differentProgramUnderOldBasis = wrongProgram

  // 5. Store integrity: tampered, missing and malformed references refuse.
  const copy = path.join(directory, 'store-copy')
  fs.mkdirSync(copy, { mode: 0o700 })
  const file = trustedBundleFile(store, checkpoint.original.sha256)
  const tampered = trustedBundleFile(copy, checkpoint.original.sha256)
  fs.writeFileSync(tampered, fs.readFileSync(file, 'utf8') + '\n// edited\n')
  cases.tampered = codeOf(() =>
    resolveTrustedBundleHandleSteps(checkpoint.original, copy),
  )
  cases.missing = codeOf(() =>
    resolveTrustedBundleHandleSteps(
      { sha256: '0'.repeat(64), exportName: 'default' },
      store,
    ),
  )
  cases.pathLike = codeOf(() =>
    resolveTrustedBundleHandleSteps(
      { sha256: '../../etc/passwd', exportName: 'default' },
      store,
    ),
  )
  assert.equal(cases.tampered, 'bundle_hash_mismatch')
  assert.equal(cases.missing, 'bundle_missing')
  assert.equal(cases.pathLike, 'bundle_ref_invalid')
  process.stdout.write('B29_BUNDLE ' + JSON.stringify(cases) + '\n')
}

async function parent(args: string[]) {
  assert.equal(
    args.length,
    4,
    'Usage: --manifest <file> --evidence-dir <fresh directory>',
  )
  const flag = (name: string) => {
    const index = args.indexOf(name)
    assert((index === 0 || index === 2) && args[index + 1], `Missing ${name}`)
    return path.resolve(args[index + 1]!)
  }
  const executable = fs.realpathSync(process.execPath)
  const manifestPath = flag('--manifest')
  const manifest = json<{
    schemaVersion: number
    type: string
    tools: {
      bun: {
        expectedVersion: string
        expectedSha256ByHost: Record<string, string>
      }
    }
  }>(manifestPath)
  const host = `${process.platform}-${process.arch}`
  const manifestSha256 = fileHash(manifestPath)
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.type, 'body-bootstrap-selection')
  assert.equal(Bun.version, manifest.tools.bun.expectedVersion)
  assert.equal(
    fileHash(executable),
    manifest.tools.bun.expectedSha256ByHost[host],
  )

  const directory = flag('--evidence-dir')
  const project = path.join(directory, 'project')
  fs.mkdirSync(directory, { mode: 0o700 })
  fs.mkdirSync(path.join(project, '.agents'), { recursive: true })
  fs.mkdirSync(path.join(project, 'lib'))
  const helperFile = path.join(project, 'lib', 'helper.ts')
  fs.writeFileSync(path.join(project, '.agents', 'agent.ts'), agentSource)
  const store = defaultTrustedBundleStore(project)
  const load = async (): Promise<Ref> => {
    const loaded = (await loadLocalAgents({
      agentsPath: path.join(project, '.agents'),
      trustedBundles: { projectRoot: project },
      validate: true,
    })) as { agents: Record<string, any>; validationErrors: unknown[] }
    assert.deepEqual(loaded.validationErrors, [])
    const ref = loaded.agents['bundled-fixture']?.trustedBundleRef as Ref
    assert(ref, 'The loader did not attach a bundle reference')
    return ref
  }

  fs.writeFileSync(helperFile, helper(3))
  const original = await load()
  assert.deepEqual(await load(), original, 'Building is not deterministic')
  const basis = basisFor(crypto.randomUUID(), executable, original.sha256)
  const capture = record(basis, generator(original, store))
  assert.equal(capture.entries.length, 3)
  fs.writeFileSync(helperFile, helper(2))
  const edited = await load()
  assert.notEqual(edited.sha256, original.sha256)

  writeJson(path.join(directory, 'capture.json'), capture)
  writeJson(path.join(directory, 'checkpoint.json'), {
    basis,
    seal: sealReplayCapture(capture),
    original,
    edited,
  } satisfies Checkpoint)
  const bundleFiles = [original, edited].map((ref) =>
    trustedBundleFile(store, ref.sha256),
  )
  const files = ['capture.json', 'checkpoint.json']
  const hashes = () => ({
    ...Object.fromEntries(
      files.map((file) => [file, fileHash(path.join(directory, file))]),
    ),
    ...Object.fromEntries(
      bundleFiles.map((file) => [path.basename(file), fileHash(file)]),
    ),
  })
  const before = hashes()
  const command = [
    executable,
    '--no-env-file',
    '--no-install',
    'run',
    import.meta.path,
    '--worker',
    directory,
  ]
  const observed = Bun.spawnSync({
    cmd: command,
    cwd: directory,
    env: { PATH: '/usr/bin:/bin', HOME: directory, DO_NOT_TRACK: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  })
  const stdout = observed.stdout.toString()
  const stderr = observed.stderr.toString()
  fs.writeFileSync(path.join(directory, 'worker.stdout.log'), stdout)
  fs.writeFileSync(path.join(directory, 'worker.stderr.log'), stderr)
  assert.equal(observed.exitCode, 0, stderr)
  assert.deepEqual(hashes(), before, 'The worker changed an owned artifact')
  assert.equal(fileHash(manifestPath), manifestSha256)
  const line = stdout.split('\n').filter((text) => text.startsWith('B29_BUNDLE '))
  assert.equal(line.length, 1)
  const cases = JSON.parse(line[0]!.slice('B29_BUNDLE '.length))
  writeJson(path.join(directory, 'observations.json'), cases)
  writeJson(path.join(directory, 'receipt.json'), {
    schemaVersion: 1,
    kind: 'local-trusted-bundle-evidence',
    node: 'B29',
    accepted: false,
    basis,
    bundles: { original, edited },
    command,
    exitCode: observed.exitCode,
    manifestPath,
    manifestSha256,
    host,
    bunVersion: Bun.version,
    artifactSha256: {
      ...before,
      observations: fileHash(path.join(directory, 'observations.json')),
    },
    scope:
      'Owned agent built by the shipped loader opt-in into a content-addressed bundle, then resolved, replay-checked and refused in a fresh process. A bundle fixes code, not mutable module state or I/O. This is not permission to resume live execution, and it does not cover custom-strategy full-access or route-override behavior.',
  })
  console.log(
    `B29 bundle: ${Object.keys(cases).length} controls; original ${original.sha256.slice(0, 12)}, edited ${edited.sha256.slice(0, 12)}`,
  )
}

const args = process.argv.slice(2)
if (args[0] === '--worker') {
  assert.equal(args.length, 2)
  worker(path.resolve(args[1]!))
} else await parent(args)
