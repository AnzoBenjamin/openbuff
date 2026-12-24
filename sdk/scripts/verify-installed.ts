#!/usr/bin/env bun
/** Read-only verification of a retained SDK tarball using the reviewed npm v3 fixture. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'

import {
  assertOwnedSdkCandidateDirectory,
  assertPublicSdkManifest,
  sdkCandidateArchive,
  sdkCandidateReceipt,
  sdkInstalledReceipt,
  sha256File,
  readSdkEvidence,
  snapshotSdkArchive,
} from './sdk-candidate'
import {
  docs,
  filesBelow,
  repo,
  baseRequiredMembers,
  requiredMembers as releaseMembers,
  rgCells,
  rgMember,
  runSdkConsumerProbes,
  sdkProbeEnvironment,
  sdkProbeRunner,
  sdkRoot,
} from './sdk-candidate-probes'
import {
  assertDeclaredSdkTypeImports,
  assertInstalledSdkGraph,
  installRegistry,
  prefetchLockedNpmCache,
  sdkInstallSlot,
  seedLockedNpmCache,
  sha512Integrity,
  validateSdkInstallLock,
} from './sdk-install-lock'
import { sdkNativeManifest, sdkNativePackageMembers } from './package-native'
import type {
  InstallHost,
  InstallLockInput,
  SdkDependencyManifest,
} from './sdk-install-lock'

// Exact bun.lock releases, reconciled with dependency-provenance where recorded
// and official version metadata for every registry entry. The fixture keeps
// MCP's ajv-formats beside its pinned Ajv 8 for npm peer resolution.
const fixture = join(sdkRoot, 'test/clean-install')
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export function lockedNpmCiArgs(work: string) {
  return [
    'ci',
    '--offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-bin-links',
    '--strict-peer-deps',
    '--engine-strict',
    '--workspaces=false',
    '--include=dev',
    '--include=optional',
    '--registry',
    `${installRegistry}/`,
    '--cache',
    join(work, 'npm-cache'),
    '--userconfig',
    join(work, 'user.npmrc'),
    '--globalconfig',
    join(work, 'global.npmrc'),
  ]
}

export function sdkNodeInCleanNamespace(
  work: string,
  consumer: string,
  node: string,
  env: NodeJS.ProcessEnv,
) {
  const bwrap = Bun.which('bwrap')
  assert(bwrap, 'Clean installed Node probes require Bubblewrap')
  const mounts = ['--ro-bind', '/usr', '/usr', '--ro-bind', node, '/tools/node', '--bind', work, work,
    // The probe owns its profile and copied examples but must not change install bytes.
    '--ro-bind',
    join(consumer, 'node_modules'),
    join(consumer, 'node_modules'),
  ]
  for (const dir of ['/lib', '/lib64', '/bin', '/sbin']) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) mounts.push('--symlink', readlinkSync(dir), dir)
    else if (stat?.isDirectory()) mounts.push('--ro-bind', dir, dir)
  }
  const run = sdkProbeRunner({ ...env, PATH: '/tools:/usr/bin:/bin' })
  return (args: string[]) => {
    run(
      bwrap,
      [
        '--unshare-user',
        '--unshare-net',
        '--unshare-pid',
        '--die-with-parent',
        '--new-session',
        '--tmpfs',
        '/',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        ...mounts,
        '--chdir',
        consumer,
        '/usr/bin/bash',
        '-ec',
        'test ! -e "$1"; shift; exec /tools/node "$@"',
        'sdk-no-checkout',
        repo,
        '--no-global-search-paths',
        '--import',
        './locked-imports.mjs',
        ...args,
      ],
      consumer,
    )
  }
}

function assertOwnedConsumerWork(work: string) {
  assert(
    work !== repo && !work.startsWith(`${repo}/`),
    'The installed fixture must run outside the checkout',
  )
  for (let path = dirname(work); ; path = dirname(path)) {
    assert(
      !lstatSync(join(path, 'node_modules'), { throwIfNoEntry: false }),
      `Unexpected ancestor node_modules: ${path}`,
    )
    if (path === dirname(path)) break
  }
}

async function verifyInstalled(
  candidateDir: string,
  expectedSha: string,
  sourceCache: string | undefined,
  requirePinnedNode: boolean,
  requirePackedCargoLifecycle = false,
  hostOnly = false,
) {
  assert(
    /^[a-f0-9]{64}$/.test(expectedSha),
    'Provide the SHA-256 from the successful candidate verification',
  )
  if (sourceCache !== undefined)
    assert(
      isAbsolute(sourceCache),
      'Provide an absolute read-only source for --npm-cache',
    )
  const retained = assertOwnedSdkCandidateDirectory(candidateDir)
  const original = join(retained, sdkCandidateArchive)
  const receiptPath = join(retained, sdkCandidateReceipt)
  const { data: receipt, sha256: receiptSha } = readSdkEvidence(receiptPath)
  assert(
    receipt.schemaVersion === 1 &&
      receipt.archive === sdkCandidateArchive &&
      receipt.sha256 === expectedSha,
    'SDK candidate handoff does not match the requested archive SHA-256',
  )

  if (hostOnly) {
    assert(requirePinnedNode && requirePackedCargoLifecycle && receipt.scope === 'host-only' &&
      receipt.build === 'prebuilt-dist' && receipt.cargoLifecycle === 'packed-esm-loopback-passed',
      'Host-only verification requires the pinned Node and packed Cargo gates on a host-only archive')
  } else assert(receipt.scope !== 'host-only', 'Host-only archive requires --host-only; not a release candidate')

  const fixtureManifest = readFileSync(join(fixture, 'package.json'))
  const fixtureLock = readFileSync(join(fixture, 'package-lock.json'))
  const bunLock = readFileSync(join(repo, 'bun.lock'))
  const provenance = readFileSync(
    join(repo, 'scripts/dependency-provenance.json'),
  )
  const nodePin = `v${readFileSync(join(repo, '.node-version'), 'utf8').trim()}`
  const evidence = {
    ...(hostOnly && { scope: 'host-only' }),
    candidateSha256: expectedSha, candidateReceiptSha256: receiptSha,
    npmLockSha256: sha256(fixtureLock), fixtureManifestSha256: sha256(fixtureManifest),
    bunLockSha256: sha256(bunLock), dependencyProvenanceSha256: sha256(provenance),
    registry: installRegistry, install: 'npm-ci-offline-ignore-scripts', hostCell: 'x64-linux-gnu',
    nodePin, bun: Bun.version, otherRuntimeCells: 'not-run',
  }
  let result: Record<string, unknown> = { npmCi: 'not-run', probes: 'not-run' }
  const work = realpathSync(
    mkdtempSync(join(tmpdir(), 'openbuff-sdk-installed-')),
  )
  try {
    assertOwnedConsumerWork(work)
    const env = sdkProbeEnvironment(work)
    for (const name of ['user.npmrc', 'global.npmrc'])
      writeFileSync(join(work, name), '', { mode: 0o600 })
    const run = sdkProbeRunner({
      ...env,
      npm_config_userconfig: join(work, 'user.npmrc'),
      npm_config_globalconfig: join(work, 'global.npmrc'),
      npm_config_cache: join(work, 'npm-cache'),
    })
    const selectedNode = Bun.which('node')
    const selectedNpm = Bun.which('npm')
    assert(
      selectedNode && selectedNpm,
      'Clean installed verification requires Node.js and npm',
    )
    const node = realpathSync(selectedNode)
    const npmCli = realpathSync(selectedNpm)
    assert(
      npmCli.endsWith('/npm/bin/npm-cli.js') && lstatSync(npmCli).isFile(),
      'Expected the resolved npm JavaScript CLI, not an executable wrapper',
    )
    // npm must use the same executable whose version and platform we attest;
    // its shebang or a second PATH lookup is not execution evidence.
    const npm = (args: string[], cwd: string, capture = false) =>
      run(node, [npmCli, ...args], cwd, capture)
    const runtime: InstallHost & { node: string; hooks: boolean } = JSON.parse(
      run(
        node,
        [
          '-p',
          'JSON.stringify({node: process.version, platform: process.platform, arch: process.arch, libc: process.report.getReport().header.glibcVersionRuntime ? "glibc" : "unknown", hooks: typeof require("node:module").registerHooks === "function"})',
        ],
        work,
        true,
      ),
    )
    result = {
      ...result,
      node: runtime.node,
      nodePinMatched: runtime.node === nodePin,
      npm: npm(['--version'], work, true).trim(),
    }
    if (requirePinnedNode)
      assert.equal(
        runtime.node,
        nodePin,
        'Clean release verification requires the pinned Node runtime',
      )
    assert(
      runtime.hooks &&
        runtime.platform === 'linux' &&
        runtime.arch === 'x64' &&
        runtime.libc === 'glibc',
      'Only Linux x64 GNU with Node synchronous module hooks is covered; other runtime cells are not run',
    )

    const consumer = join(work, 'consumer')
    mkdirSync(consumer)
    const archive = join(consumer, sdkCandidateArchive)
    snapshotSdkArchive(original, archive, expectedSha)
    const tar = (args: string[]) => run('tar', args, work, true)
    const sdk: SdkDependencyManifest = JSON.parse(
      tar(['-xOzf', archive, 'package/package.json']),
    )
    assertPublicSdkManifest(sdk)
    assert.equal(sdk.name, receipt.name)
    assert.equal(sdk.version, receipt.version)
    const members = Object.keys(receipt.members).sort()
    // This verifier admits only linux-x64 GNU above. The local layout uses a
    // sibling executable; the production layout still requires all five cells.
    const requiredMembers = hostOnly
      ? [...baseRequiredMembers, `dist/${sdkNativeManifest}`, 'dist/openbuff-intelligence']
      : releaseMembers
    const allowed = new Set([
      ...requiredMembers,
      ...docs,
      ...rgCells.map(rgMember),
    ])
    assert(
      members.every((file) => allowed.has(file)) &&
        requiredMembers.every((file) => members.includes(file)),
      'Invalid SDK candidate member inventory',
    )
    assert.deepEqual(
      tar(['-tzf', archive]).trim().split('\n').sort(),
      members.map((file) => `package/${file}`),
      'SDK archive member inventory differs from receipt',
    )

    const { packages: bunPackages } = Bun.JSONC.parse(bunLock.toString()) as {
      packages: InstallLockInput['bunPackages']
    }
    const reviewedLock = JSON.parse(
      fixtureLock.toString(),
    ) as InstallLockInput['lock']
    const sdkSlot = reviewedLock.packages[sdkInstallSlot]
    assert(
      sdkSlot &&
        'resolved' in sdkSlot &&
        sdkSlot.resolved === `file:${sdkCandidateArchive}`,
      'The reviewed fixture must select the local verified SDK archive',
    )
    const candidateIntegrity = sha512Integrity(readFileSync(archive))
    // Rebind only the local artifact identity, never any registry pin or edge.
    // The handoff digest and every extracted member are verified independently.
    sdkSlot.version = sdk.version
    sdkSlot.integrity = candidateIntegrity
    const effectiveLock = Buffer.from(
      JSON.stringify(reviewedLock, null, 2) + '\n',
    )
    const input: InstallLockInput = {
      lock: reviewedLock, manifest: JSON.parse(fixtureManifest.toString()),
      bunPackages, provenance: JSON.parse(provenance.toString()),
      sdk, candidateIntegrity,
    }
    const slots = validateSdkInstallLock(input, runtime)
    const cache = join(work, 'npm-cache')
    result = {
      ...result,
      installedLockSha256: sha256(effectiveLock),
      lockedHostPackages: slots.size,
    }
    // Audit the published type closure *before* populating any package cache.
    const declaration = tar(['-xOzf', archive, 'package/dist/index.d.ts'])
    assertDeclaredSdkTypeImports(declaration, sdk.dependencies)
    const missing =
      sourceCache === undefined
        ? []
        : seedLockedNpmCache(slots, sourceCache, cache)
    result = {
      ...result,
      missingCacheReleases: missing,
      ...(sourceCache === undefined && {
        populatedCache: await prefetchLockedNpmCache(slots, cache),
      }),
    }

    writeFileSync(join(consumer, 'package.json'), fixtureManifest)
    writeFileSync(join(consumer, 'package-lock.json'), effectiveLock)
    const ci = lockedNpmCiArgs(work)
    if (missing.length) {
      // Show npm accepts the graph without representing dry-run output as an install.
      npm([...ci, '--dry-run'], consumer, true)
      result.npmCiDryRun = 'passed'
      throw new Error(
        `${missing.length} locked registry releases absent from the selected cache`,
      )
    }
    result.npmCi = 'failed'
    npm(ci, consumer)
    result.npmCi = 'passed'
    assert.equal(
      sha256File(join(consumer, 'package-lock.json')),
      sha256(effectiveLock),
      'npm changed the reviewed lock',
    )
    assertInstalledSdkGraph(consumer, slots)
    const sdkPackage = join(consumer, sdkInstallSlot)
    const installedMembers = readdirSync(sdkPackage).filter(
      (file) => file !== 'node_modules' && file !== 'dist',
    )
    assert.deepEqual(
      [...installedMembers, ...filesBelow(sdkPackage, 'dist')].sort(),
      members,
      'Installed SDK member inventory differs from receipt',
    )
    for (const file of members)
      assert.equal(
        sha256File(join(sdkPackage, file)),
        receipt.members[file],
        `npm changed SDK member ${file}`,
      )
    await sdkNativePackageMembers(join(sdkPackage, 'dist'), !hostOnly)
    result.sdkEsmSha256 = receipt.members['dist/index.mjs']
    const bundledRipgrep = members.includes(rgMember('x64-linux'))
    cpSync(
      join(fixture, 'locked-imports.mjs'),
      join(consumer, 'locked-imports.mjs'),
    )
    result.probes = 'failed'
    const observations = await runSdkConsumerProbes({
      work,
      consumer,
      bundledRipgrep,
      requireProductionNative: !hostOnly,
      runNode: sdkNodeInCleanNamespace(work, consumer, realpathSync(node), env),
    })
    // The checked-in harness owns the network namespace. Reuse the existing
    // generated agent bundle; do not rebuild this candidate or shared dist.
    run(
      'bash',
      [
        'scripts/run-offline-base2.sh',
        ...(requirePackedCargoLifecycle ? ['--cargo'] : []),
        '--packed-consumer',
        consumer,
      ],
      repo,
    )
    assert.equal(
      sha256File(archive),
      expectedSha,
      'Installed candidate archive changed during verification',
    )
    assert.equal(
      sha256File(original),
      expectedSha,
      'Retained candidate archive changed during verification',
    )
    assert.equal(
      readSdkEvidence(receiptPath).sha256,
      receiptSha,
      'Retained candidate receipt changed during verification',
    )
    result = {
      ...result,
      probes: 'passed',
      ...observations,
      lifecycle: 'packed-esm-loopback-passed',
      cargoLifecycle: requirePackedCargoLifecycle
        ? 'installed-esm-loopback-passed'
        : 'not-run',
      ripgrep: bundledRipgrep ? 'passed' : 'skipped-not-in-archive',
    }
    const completed = {
      schemaVersion: 1,
      ...evidence,
      ...result,
      name: sdk.name,
      version: sdk.version,
      status: 'passed',
    }
    if (requirePinnedNode) {
      // This is a separate, one-shot attestation of the exact handoff. Never
      // overwrite an existing install result or update the build receipt.
      writeFileSync(
        join(retained, hostOnly ? 'host-installed-verification.json' : sdkInstalledReceipt),
        JSON.stringify(completed, null, 2) + '\n',
        { mode: 0o400, flag: 'wx' },
      )
    }
    console.log('P73_INSTALLED ' + JSON.stringify(completed))
  } catch (error) {
    console.error(
      'P73_INSTALLED ' +
        JSON.stringify({
          ...evidence,
          ...result,
          status: 'blocked',
          blocker: error instanceof Error ? error.message : String(error),
        }),
    )
    process.exitCode = 1
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      'candidate-dir': { type: 'string' },
      sha256: { type: 'string' },
      'npm-cache': { type: 'string' },
      'fetch-locked-cache': { type: 'boolean' },
      'require-pinned-node': { type: 'boolean' },
      'host-only': { type: 'boolean' },
      'require-packed-cargo-lifecycle': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(
      'Usage: bun --no-env-file --no-install sdk/scripts/verify-installed.ts --candidate-dir <abs-dir> --sha256 <tested-sha256> (--npm-cache <abs-read-only-cache> | --fetch-locked-cache) [--require-pinned-node] [--require-packed-cargo-lifecycle] [--host-only]',
    )
    console.log(
      'Linux x64 GNU only. Default cache mode has no network; explicit cache setup fetches only digest-pinned official tarballs. No builds, lifecycle scripts or publishing.',
    )
  } else {
    assert(
      values['candidate-dir'] &&
        values.sha256 &&
        Boolean(values['npm-cache']) !== Boolean(values['fetch-locked-cache']),
      'Provide --candidate-dir, --sha256 and exactly one cache source',
    )
    await verifyInstalled(
      values['candidate-dir'],
      values.sha256,
      values['npm-cache'],
      values['require-pinned-node'] === true,
      values['require-packed-cargo-lifecycle'] === true,
      values['host-only'] === true,
    )
  }
}
