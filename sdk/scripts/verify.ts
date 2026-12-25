#!/usr/bin/env bun
/**
 * Local SDK candidate verification with staged workspace links. No dependency
 * installation or publication. For the separate clean lane see verify-installed.ts.
 * From sdk/: bun --no-env-file --no-install run scripts/verify.ts [--skip-build] [--candidate-dir <new-abs-path>]
 * By default only print the checked identity. With --candidate-dir retain the
 * exact archive and completed verification receipt in a new private directory.
 */
import assert from 'node:assert/strict'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { parseArgs } from 'node:util'

import { resolveGrammarWasmSource } from '../../packages/code-map/src/grammar-wasm-repair'
import { LANGUAGE_WASM_FILES } from '../../packages/code-map/src/wasm-files'
import {
  assertNewSdkCandidateDirectory,
  assertPublicSdkManifest,
  retainSdkCandidate,
  sha256File,
} from './sdk-candidate'
import {
  baseRequiredMembers,
  docs,
  filesBelow,
  repo,
  rgCells,
  rgMember,
  runSdkConsumerProbes,
  sdkPackFilename,
  sdkProbeEnvironment,
  sdkProbeRunner,
  sdkRoot,
  wasmFiles,
} from './sdk-candidate-probes'
import { sdkNativePackageMembers } from './package-native'

function readJson(file: string) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

// The ordinary SDK build may repair a missing grammar from the network. Admit
// only locally present checksum-pinned inputs before calling that exact build.
async function assertLocalBuildInputs() {
  sha256File(join(repo, 'node_modules/web-tree-sitter/tree-sitter.wasm'))
  for (const wasmFile of LANGUAGE_WASM_FILES) {
    const sourceName =
      wasmFile === 'tree-sitter-c-sharp.wasm'
        ? 'tree-sitter-c_sharp.wasm'
        : wasmFile
    await resolveGrammarWasmSource({
      wasmFile,
      candidates: [
        join(repo, 'node_modules/tree-sitter-wasms/out', sourceName),
        join(repo, 'node_modules/@vscode/tree-sitter-wasm/wasm', wasmFile),
        join(repo, 'cli/bin', wasmFile),
      ],
      repairDir: join(sdkRoot, 'dist/wasm'),
      repairImpl: async ({ onFailure }) => {
        onFailure?.('local verification does not download missing build inputs')
        return null
      },
    })
  }
}

type DependencyManifest = {
  name: string
  version: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

function stageExistingDependencies(
  consumer: string,
  dependencies: Record<string, string>,
  devDependencies: Record<string, string>,
) {
  const modulesRoots = [sdkRoot, repo].map((root) => join(root, 'node_modules'))
  const stage = new Map<
    string,
    { directory: string; manifest: DependencyManifest; direct: boolean }
  >()
  const localPackage = (from: string, name: string) => {
    // Never resolve workspace SDK/agent packages or path-like dependency keys.
    assert(
      /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name) &&
        !/^@(?:codebuff|openbuff)\//.test(name),
      `Unexpected SDK consumer dependency: ${name}`,
    )
    const directory = join(from, name)
    const path = join(directory, 'package.json')
    if (!existsSync(path)) return undefined
    const manifest: DependencyManifest = readJson(path)
    assert.equal(manifest.name, name)
    return { directory, manifest }
  }
  const direct = {
    ...Object.fromEntries(
      Object.entries(devDependencies).filter(([name]) =>
        name.startsWith('@types/'),
      ),
    ),
    '@types/node': '*',
    ...dependencies,
  }
  for (const [name, range] of Object.entries(direct)) {
    const available = modulesRoots.flatMap((root) => {
      const observed = localPackage(root, name)
      return observed ? [observed] : []
    })
    const match = available.find((dep) =>
      Bun.semver.satisfies(dep.manifest.version, range),
    )
    assert(
      match,
      `No existing ${name}@${range} (${available.map((dep) => dep.manifest.version).join(', ') || 'none found'}); lock/cache-backed installs are not supported here`,
    )
    stage.set(name, { ...match, direct: true })
  }

  // The local packages retain their own nested resolution. Expose only the
  // observed hoisted dependencies they actually declare, not the whole
  // workspace node_modules. This is still not an isolated npm install: e.g.
  // a generated public type can reach an existing transitive hoist here.
  const visited = new Set<string>()
  function visit(info: { directory: string; manifest: DependencyManifest }) {
    const directory = realpathSync(info.directory)
    if (visited.has(directory)) return
    visited.add(directory)
    for (const name of Object.keys({
      ...info.manifest.dependencies,
      ...info.manifest.optionalDependencies,
      ...info.manifest.peerDependencies,
    })) {
      for (let from = directory; ; from = dirname(from)) {
        const rel = relative(repo, from)
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) break
        const observed = localPackage(join(from, 'node_modules'), name)
        if (!observed) continue
        if (
          !stage.has(name) &&
          modulesRoots.some((root) => join(root, name) === observed.directory)
        ) {
          stage.set(name, { ...observed, direct: false })
        }
        visit(observed)
        break
      }
    }
  }
  for (const info of stage.values()) visit(info)
  const versions = Object.fromEntries(
    [...stage]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, dep]) => {
        const target = join(consumer, 'node_modules', name)
        mkdirSync(dirname(target), { recursive: true })
        symlinkSync(realpathSync(dep.directory), target, 'junction')
        return [name, dep.manifest.version]
      }),
  )
  return {
    versions,
    hoistedTransitives: [...stage]
      .filter(([, dep]) => !dep.direct)
      .map(([name]) => name)
      .sort(),
  }
}

async function verify(options: {
  skipBuild?: boolean
  candidateDir?: string
  hostCandidateDir?: string
  requirePackedLifecycle?: boolean
  requirePackedCargoLifecycle?: boolean
}) {
  // Host-only retention is deliberately limited to prebuilt inspection evidence.
  // It must never change the production inventory required by --candidate-dir.
  const hostDir = options.hostCandidateDir === undefined
    ? undefined : assertNewSdkCandidateDirectory(options.hostCandidateDir)
  if (hostDir) assert(options.candidateDir === undefined && options.skipBuild && options.requirePackedCargoLifecycle,
    '--host-candidate-dir requires --skip-build and --require-packed-cargo-lifecycle, without --candidate-dir')
  const candidateDir =
    options.candidateDir === undefined
      ? undefined
      : assertNewSdkCandidateDirectory(options.candidateDir)
  console.log(
    'Scope: extracted local SDK tarball with existing workspace dependencies; no dependency installs, release operations or live providers.',
  )
  console.log(
    'Not covered: clean npm ci (see scripts/verify-installed.ts), CLI executable/CLI SDK bundle, other host runtime cells.',
  )
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-sdk-verify-')))
  try {
    const probeEnvironment = sdkProbeEnvironment(work)
    const run = sdkProbeRunner(probeEnvironment)
    assertPublicSdkManifest(readJson(join(sdkRoot, 'package.json')))
    if (!options.skipBuild) {
      await assertLocalBuildInputs()
      // Native build inputs are host-selected only; consumer probes receive no
      // compiler, executable override or artifact-directory environment values.
      const hostCargoHome =
        process.env.CARGO_HOME ??
        (existsSync(join(homedir(), '.cargo'))
          ? join(homedir(), '.cargo')
          : undefined)
      const hostRustupHome =
        process.env.RUSTUP_HOME ??
        (existsSync(join(homedir(), '.rustup'))
          ? join(homedir(), '.rustup')
          : undefined)
      const buildRun = sdkProbeRunner({
        ...probeEnvironment,
        OPENBUFF_SDK_NATIVE_ASSETS_DIR:
          process.env.OPENBUFF_SDK_NATIVE_ASSETS_DIR,
        OPENBUFF_SDK_INTELLIGENCE_BINARY:
          process.env.OPENBUFF_SDK_INTELLIGENCE_BINARY,
        OPENBUFF_SDK_NATIVE_MODE: candidateDir
          ? 'production'
          : process.env.OPENBUFF_SDK_NATIVE_MODE,
        CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR,
        ...(hostCargoHome ? { CARGO_HOME: hostCargoHome } : {}),
        ...(hostRustupHome ? { RUSTUP_HOME: hostRustupHome } : {}),
      })
      buildRun(
        process.execPath,
        ['--no-env-file', '--no-install', 'run', 'build'],
        sdkRoot,
      )
    } else {
      console.log(
        'Using prebuilt dist: artifact origin must be established separately.',
      )
    }
    run(
      process.execPath,
      ['--no-env-file', '--no-install', 'run', 'typecheck'],
      sdkRoot,
    )

    // Snapshot only the expected build/package paths. Reject private fixture,
    // profile, source and dependency entries, including stray data inside dist.
    const packagedDocs = docs.filter((file) => existsSync(join(sdkRoot, file)))
    const nativeMembers = await sdkNativePackageMembers(
      join(sdkRoot, 'dist'),
      Boolean(candidateDir),
    )
    if (hostDir) assert(!nativeMembers.some(f => f.startsWith('dist/native/')), 'Expected host-only SDK assets')
    const requiredMembers = [...baseRequiredMembers, ...nativeMembers]
    const allowed = new Set([
      ...requiredMembers,
      ...packagedDocs,
      ...rgCells.map(rgMember),
    ])
    for (const file of requiredMembers) {
      assert(
        existsSync(join(sdkRoot, file)),
        `Incomplete SDK build: missing ${file}; require a successful SDK build before packaging`,
      )
    }
    const members = [
      'package.json',
      ...packagedDocs,
      ...filesBelow(sdkRoot, 'dist'),
    ].sort()
    const hashes = Object.fromEntries(
      members.map((file) => {
        assert(allowed.has(file), `Unexpected SDK candidate member: ${file}`)
        return [file, sha256File(join(sdkRoot, file))]
      }),
    )
    const wasmManifest = readJson(
      join(sdkRoot, 'dist/wasm/tree-sitter-manifest.json'),
    )
    assert.equal(wasmManifest.schemaVersion, 1)
    assert.deepEqual(
      wasmManifest.files,
      Object.fromEntries(
        wasmFiles.map((file) => [file, hashes[`dist/wasm/${file}`]]),
      ),
    )

    const packDir = join(work, 'pack')
    mkdirSync(packDir)
    const packages = JSON.parse(
      run(
        'npm',
        [
          'pack',
          '--ignore-scripts',
          '--offline',
          '--json',
          '--pack-destination',
          packDir,
          '--cache',
          join(work, 'npm-cache'),
          '--userconfig',
          join(work, 'user.npmrc'),
          '--globalconfig',
          join(work, 'global.npmrc'),
          sdkRoot,
        ],
        work,
        true,
      ),
    )
    const filename = sdkPackFilename(packages)
    const archive = join(packDir, filename)
    const testedSha256 = sha256File(archive)
    const tarMembers = run('tar', ['-tzf', archive], work, true)
      .trim()
      .split('\n')
      .sort()
    assert.deepEqual(
      tarMembers,
      members.map((file) => `package/${file}`),
      'Exact npm tarball member list differs from the build snapshot',
    )
    const relocated = join(work, 'unpack')
    const consumer = join(work, 'consumer')
    const sdkPackage = join(consumer, 'node_modules/@openbuff/sdk')
    mkdirSync(relocated)
    mkdirSync(dirname(sdkPackage), { recursive: true })
    run('tar', ['-xzf', archive, '-C', relocated], work)
    renameSync(join(relocated, 'package'), sdkPackage)
    for (const file of members)
      assert.equal(
        sha256File(join(sdkPackage, file)),
        hashes[file],
        `Pack changed ${file}`,
      )
    const pkg = readJson(join(sdkPackage, 'package.json'))
    // Capture the dependency declarations before narrowing to the public identity contract.
    const { dependencies, devDependencies } = pkg
    assertPublicSdkManifest(pkg)
    const dependencyEvidence = stageExistingDependencies(
      consumer,
      dependencies,
      devDependencies,
    )
    const hostCell = `${process.arch}-${process.platform}`

    const bundledRipgrep = Boolean(hashes[rgMember(hostCell)])
    await runSdkConsumerProbes({
      work,
      consumer,
      bundledRipgrep,
      requireProductionNative: nativeMembers.some((file) =>
        file.startsWith('dist/native/'),
      ),
      runNode: (args) => {
        run('node', args, consumer)
      },
    })
    if (!bundledRipgrep) {
      console.log(
        `Skipped bundled ripgrep runtime cell ${hostCell}: no vendored binary in the candidate.`,
      )
    }
    if (options.requirePackedLifecycle || options.requirePackedCargoLifecycle) {
      run(
        process.execPath,
        [
          '--no-env-file',
          '--no-install',
          'run',
          './cli/scripts/prebuild-agents.ts',
        ],
        repo,
      )
      run(
        'bash',
        [
          'scripts/run-offline-base2.sh',
          ...(options.requirePackedCargoLifecycle ? ['--cargo'] : []),
          '--packed-consumer',
          consumer,
        ],
        repo,
      )
    }
    // Do not expose a completed handoff until all extracted consumer checks
    // succeed and the compressed bytes still match the tested identity.
    assert.equal(
      sha256File(archive),
      testedSha256,
      'SDK archive changed during verification',
    )
    const evidence = {
      ...(hostDir && { scope: 'host-only' }),
      name: pkg.name,
      version: pkg.version,
      sha256: testedSha256,
      members: hashes,
      hostCell,
      build: options.skipBuild
        ? ('prebuilt-dist' as const)
        : ('built-in-this-invocation' as const),
      bun: Bun.version,
      node: run('node', ['--version'], work, true).trim(),
      npm: run('npm', ['--version'], work, true).trim(),
      dependencies: {
        kind: 'existing-workspace-links-not-lock-verified',
        ...dependencyEvidence,
      },
      ripgrep: hashes[rgMember(hostCell)] ? 'passed' : 'skipped-not-in-archive',
      nativeTargets: nativeMembers
        .filter((file) =>
          file.endsWith('repository-intelligence-manifest.json'),
        )
        .map((file) => file.split('/').slice(0, -1).join('/')),
      lifecycle:
        options.requirePackedLifecycle || options.requirePackedCargoLifecycle
          ? 'packed-esm-loopback-passed'
          : 'not-run',
      cargoLifecycle: options.requirePackedCargoLifecycle
        ? 'packed-esm-loopback-passed'
        : 'not-run',
    }
    const output = candidateDir ?? hostDir
    const retained = output && retainSdkCandidate(output, archive, evidence)
    console.log(
      'P73_CANDIDATE ' +
        JSON.stringify({ archive: filename, retained, ...evidence }),
    )
    console.log(
      `SDK candidate checks passed for ${hostCell}. Other platform runtime cells were not run; not release acceptance.`,
    )
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      'skip-build': { type: 'boolean' },
      'candidate-dir': { type: 'string' },
      'host-candidate-dir': { type: 'string' },
      'require-packed-lifecycle': { type: 'boolean' },
      'require-packed-cargo-lifecycle': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(
      'Usage from sdk/: bun --no-env-file --no-install run scripts/verify.ts [--skip-build] [--require-packed-lifecycle | --require-packed-cargo-lifecycle] [--candidate-dir <new-abs-path> | --host-candidate-dir <new-abs-path>]',
    )
    console.log(
      'Choose a new directory with an existing canonical parent on POSIX. --skip-build retains inspection evidence only, not a release handoff.',
    )
  } else {
    await verify({
      skipBuild: values['skip-build'],
      candidateDir: values['candidate-dir'],
      hostCandidateDir: values['host-candidate-dir'],
      requirePackedLifecycle: values['require-packed-lifecycle'],
      requirePackedCargoLifecycle: values['require-packed-cargo-lifecycle'],
    })
  }
}
