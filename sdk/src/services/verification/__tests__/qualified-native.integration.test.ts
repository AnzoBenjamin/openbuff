import { describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import dgram from 'node:dgram'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { digestQualifiedExecutable, digestQualifiedSupportingFiles, executeQualifiedVerification } from '../qualified-executor'
import { qualifiedNativeProfileRegistration } from '../qualified-native'
import type { QualifiedCargoResources } from '../qualified-types'
import {
  createQualifiedRealHost,
  qualifiedFixtureBinaries,
} from './fixtures/qualified-real-host'

const enabled = process.env.OPENBUFF_TEST_QUALIFIED_NATIVE === '1'
const artifact = qualifiedFixtureBinaries.native

async function fixture(options: { cache?: boolean; runtimePaths?: readonly string[]; runtimeProject?: boolean; onNativeTransport?: () => void; onNativeEntry?: () => void; onNativePrepared?: () => void } = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(tmpdir(), 'openbuff-qualified-native-')),
  )
  const project = path.join(root, 'project')
  const scratchParent = path.join(root, 'scratch')
  fs.mkdirSync(project)
  fs.mkdirSync(scratchParent, { mode: 0o700 })
  fs.copyFileSync(
    path.resolve(import.meta.dir, 'fixtures/qualified-target.mjs'),
    path.join(project, 'qualified-target.mjs'),
  )
  fs.writeFileSync(path.join(project, 'source.txt'), 'bounded-fixture-input\n')
  fs.writeFileSync(
    path.join(project, '.env'),
    'IMPORTED_TEST_SENTINEL=file-only-sentinel\n',
  )
  let cacheDir: string | undefined
  if (options.cache) {
    cacheDir = path.join(root, 'shared-cache')
    fs.mkdirSync(cacheDir)
    fs.writeFileSync(
      path.join(cacheDir, 'fixture.txt'),
      'shared-cache-observation-v1\n',
    )
    fs.chmodSync(cacheDir, 0o500)
    fs.chmodSync(path.join(cacheDir, 'fixture.txt'), 0o400)
  }
  let native: Awaited<ReturnType<typeof createQualifiedRealHost>>
  try {
    native = await createQualifiedRealHost({
      artifact,
      bwrap: '/usr/bin/bwrap',
      projectRoot: project,
      runtimePaths: [fs.realpathSync(process.execPath), ...(options.runtimePaths ?? []), ...(options.runtimeProject ? [project] : [])],
      onLaunchEvent(event) {
        if (event.phase === 'native-transport-observed') options.onNativeTransport?.()
        if (event.phase === 'spawn-observed') options.onNativeEntry?.()
        if (event.phase === 'native-prepared') options.onNativePrepared?.()
      },
      ...(cacheDir ? { readOnlyCacheDir: cacheDir } : {}),
    })
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true })
    throw error
  }
  const run = (
    mode: string,
    options: {
      executable?: string
      extraArgs?: readonly string[]
      timeoutMs?: number
      maxOutputBytes?: number
      signal?: AbortSignal
      cargoResources?: QualifiedCargoResources
      extraEnv?: Readonly<Record<string, string>>
      script?: string
    } = {},
  ) =>
    executeQualifiedVerification({
      executable: fs.realpathSync(options.executable ?? process.execPath),
      args: [
        '--no-env-file',
        options.script ?? 'qualified-target.mjs',
        mode,
        ...(options.extraArgs ?? []),
      ],
      cwd: project,
      inputRoot: project,
      scratchDir: scratchParent,
      includeFiles: ['qualified-target.mjs', 'source.txt', ...(options.script ? [options.script] : [])],
      effectClass: 'isolated-local',
      requiredProfile: 'native-sandbox',
      supportedProfiles: ['native-sandbox'],
      timeoutMs: options.timeoutMs ?? 8_000,
      maxOutputBytes: options.maxOutputBytes ?? 16 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
      extraEnv: { QUALIFIED_TEST_FLAG: 'explicit-fixture-value', ...options.extraEnv },
      ...(options.cargoResources ? { cargoResources: options.cargoResources } : {}),
      ambientEnvironment: {
        PATH: '/must-not-be-inherited',
        OPENAI_API_KEY: 'fixture-secret-sentinel',
        IMPORTED_TEST_SENTINEL: 'ambient-fixture-sentinel',
        NODE_OPTIONS: '--inspect=127.0.0.1:9229',
      },
      host: native.host,
      ...(cacheDir ? { readOnlyCacheDir: cacheDir } : {}),
    })
  return { root, project, scratchParent, run, native, cacheDir }
}

describe('TV-02 actual Linux qualified execution', () => {
  test.skipIf(!enabled)(
    'preserves authenticated sealing refusal causes without preparing or entering a target',
    async () => {
      const resources = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'openbuff-startup-refusal-')))
      const executable = path.join(resources, 'owned-true')
      fs.copyFileSync('/usr/bin/true', executable)
      fs.chmodSync(executable, 0o700)
      let transports = 0
      let prepared = 0
      let entered = 0
      let active: Awaited<ReturnType<typeof fixture>> | undefined
      try {
        active = await fixture({
          runtimePaths: [executable],
          onNativeTransport() {
            transports++
            // Mutate only this fixture-owned image, after host identity capture
            // and before the real entry stub seals it. No production file changes.
            fs.appendFileSync(executable, Buffer.from([0]))
          },
          onNativePrepared: () => { prepared++ },
          onNativeEntry: () => { entered++ },
        })
        const { scratchParent, run, native } = active
        const result = await run('success', { executable })
        expect(transports).toBe(1)
        expect(prepared).toBe(0)
        expect(entered).toBe(0)
        expect(result, JSON.stringify(result)).toMatchObject({
          status: 'unavailable', exitCode: null, cleanupConfirmed: true,
          eligibleForPropertyAnalysis: false, notice: 'sealed executable checksum mismatch',
          enforcedCapabilities: [],
        })
        if (result.status === 'refused') throw new Error(JSON.stringify(result))
        expect(result.identity.postRunExecutableSha256).toBeUndefined()
        expect(result.identity.postRunInputDigest).toBeUndefined()
        expect(result.cleanup.observationsComplete).toBe(false)
        expect(result.cleanup.processScope?.status).toBe('complete')
        expect(fs.readdirSync(scratchParent)).toEqual([])
        expect(native.retainedScopes()).toBe(0)
      } finally {
        if (active) {
          await active.native.dispose()
          fs.rmSync(active.root, { recursive: true, force: true })
        }
        fs.rmSync(resources, { recursive: true, force: true })
      }
    },
    20_000,
  )

  test.skipIf(!enabled)(
    'checks original-source exclusion independently of a relocated qualified allocation',
    async () => {
      for (const overlap of [false, true]) {
        const { root, project, native } = await fixture({ runtimeProject: overlap })
        try {
          const registration = qualifiedNativeProfileRegistration(native.host)
          if (overlap) expect(() => registration.assertSourceExcluded(project)).toThrow(/overlaps the original source/)
          else expect(() => registration.assertSourceExcluded(project)).not.toThrow()
          expect(native.retainedScopes()).toBe(0)
        } finally {
          await native.dispose()
          fs.rmSync(root, { recursive: true, force: true })
        }
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'checks cancellation and the absolute deadline during pre-entry and post-run Cargo hashing without losing confirmed cleanup',
    async () => {
      for (const phase of ['pre-entry', 'post-run'] as const) {
        for (const stop of ['deadline', 'cancelled'] as const) {
          const resourceRoot = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'openbuff-cargo-hash-deadline-')))
          const rustc = path.join(resourceRoot, 'observed-rustc')
          const support = path.join(resourceRoot, 'observed-support.rmeta')
          fs.writeFileSync(rustc, 'inert host-selected compiler')
          fs.writeFileSync(support, Buffer.alloc(2 * 1024 ** 2, 17))
          const resources = {
            rustc, rustcSha256: digestQualifiedExecutable(rustc),
            supportingFiles: [{ path: support, sha256: digestQualifiedExecutable(support) }],
          }
          let prepared = false
          let entries = 0
          const { root, scratchParent, run, native } = await fixture({
            runtimePaths: [resourceRoot],
            onNativePrepared: () => { prepared = true },
            onNativeEntry: () => { entries++ },
          })
          const realNow = performance.now.bind(performance)
          let clockOffset = 0
          const clock = spyOn(performance, 'now').mockImplementation(() => realNow() + clockOffset)
          const controller = new AbortController()
          const originalRead = fs.readSync
          let interrupted = false
          const read = spyOn(fs, 'readSync').mockImplementation(((...args: unknown[]) => {
            const count = Reflect.apply(originalRead, fs, args)
            const armed = phase === 'pre-entry' ? prepared && entries === 0 : entries > 0
            if (!interrupted && armed && fs.readlinkSync(`/proc/self/fd/${args[0]}`) === support) {
              interrupted = true
              if (stop === 'deadline') clockOffset = 30_000
              else controller.abort(new Error('cancelled during resource hashing'))
            }
            return count
          }) as typeof fs.readSync)
          try {
            const result = await run('success', { cargoResources: resources, signal: controller.signal, timeoutMs: 15_000 })
            expect(interrupted).toBe(true)
            expect(result, JSON.stringify({ phase, stop, result })).toMatchObject({
              status: stop === 'deadline' ? 'timeout' : 'cancelled',
              cleanupConfirmed: true, eligibleForPropertyAnalysis: false,
            })
            if (result.status === 'refused') throw new Error(JSON.stringify(result))
            expect(entries).toBe(phase === 'pre-entry' ? 0 : 1)
            expect(result.cleanup.processScope?.status).toBe('complete')
            expect(result.cleanup.privateScratch).toBe(true)
            expect(result.identity.cargo?.postRunSupportingFilesDigest).toBeUndefined()
            expect(result.identity.cargo?.postRunRustcSha256).toBeUndefined()
            if (phase === 'post-run') {
              expect(result.stdout).toBe('qualified-ok\n')
              expect(result.output.stdout.complete).toBe(true)
              expect(result.cleanup.observationsComplete).toBe(true)
            }
            expect(fs.readdirSync(scratchParent)).toEqual([])
            expect(native.retainedScopes()).toBe(0)
          } finally {
            read.mockRestore()
            clock.mockRestore()
            await native.dispose()
            fs.rmSync(root, { recursive: true, force: true })
            fs.rmSync(resourceRoot, { recursive: true, force: true })
          }
        }
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'uses fixed Cargo resource env in the actual writable scratch and records frozen observed generations',
    async () => {
      const resourceRoot = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'openbuff-cargo-runtime-')))
      const support = path.join(resourceRoot, 'host-selected.rmeta')
      fs.writeFileSync(support, 'explicit host runtime manifest\n')
      const rustc = fs.realpathSync(process.execPath)
      const rustcSha256 = digestQualifiedExecutable(rustc)
      const supportSha256 = createHash('sha256').update(fs.readFileSync(support)).digest('hex')
      const expectedSupportDigest = digestQualifiedSupportingFiles([{ path: support, sha256: supportSha256 }])
      const { root, project, scratchParent, run, native } = await fixture({ runtimePaths: [support] })
      try {
        fs.writeFileSync(path.join(project, 'resource-observer.mjs'), `
          import fs from 'node:fs'; import path from 'node:path';
          let inputReadOnly = false;
          try { fs.writeFileSync('source.txt', 'changed'); } catch { inputReadOnly = true; }
          const names = ['HOME', 'TMPDIR', 'CARGO_HOME', 'CARGO_TARGET_DIR'];
          const directories = Object.fromEntries(names.map(name => {
            const selected = process.env[name];
            const exists = fs.statSync(selected).isDirectory();
            fs.writeFileSync(path.join(selected, 'owned-resource-write'), 'private');
            return [name, exists];
          }));
          console.log(JSON.stringify({ env: process.env, cwd: process.cwd(), argv: process.argv.slice(2),
            directories, inputReadOnly, support: fs.readFileSync(process.argv[3], 'utf8') }));
        `)
        const selected = [{ path: support, sha256: supportSha256 }]
        const resources = { rustc, rustcSha256, supportingFiles: selected }
        const pending = run('resources', {
          script: 'resource-observer.mjs',
          extraArgs: [support, '$CARGO_TARGET_DIR'],
          cargoResources: resources,
          extraEnv: {
            CARGO_HOME: '/must-not-be-selected', CARGO_TARGET_DIR: '/must-not-be-selected',
            CARGO_NET_OFFLINE: 'false', CARGO_INCREMENTAL: '1', RUSTC: '/must-not-be-selected',
            cargo_home: '/lowercase-must-not-survive', RUSTDOC: '/must-not-be-selected',
            RUSTC_WRAPPER: '/must-not-be-selected',
          },
        })
        // Mutation after the first await must not change selected nested data or identity.
        resources.rustc = '/mutated-after-await'
        resources.rustcSha256 = '0'.repeat(64)
        selected[0]!.path = '/mutated-support-after-await'
        selected[0]!.sha256 = '0'.repeat(64)
        selected.length = 0
        const result = await pending
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed', exitCode: 0, cleanupConfirmed: true, eligibleForPropertyAnalysis: true })
        if (result.status === 'refused') throw new Error(JSON.stringify(result))
        const observed = JSON.parse(result.stdout)
        const paths = result.identity.paths!
        expect(paths.inputRoot).not.toBe(project)
        expect(paths.scratchDir).not.toBe(scratchParent)
        expect(paths.workingDirectory).toBe(paths.inputRoot)
        expect(observed.cwd).toBe(paths.workingDirectory)
        expect(observed.inputReadOnly).toBe(true)
        expect(observed.support).toBe('explicit host runtime manifest\n')
        expect(observed.directories).toEqual({ HOME: true, TMPDIR: true, CARGO_HOME: true, CARGO_TARGET_DIR: true })
        expect(observed.env).toMatchObject({
          HOME: path.join(paths.scratchDir, 'home'), TMPDIR: path.join(paths.scratchDir, 'tmp'),
          CARGO_HOME: path.join(paths.scratchDir, 'cargo-home'), CARGO_TARGET_DIR: path.join(paths.scratchDir, 'cargo-target'),
          CARGO_NET_OFFLINE: 'true', CARGO_INCREMENTAL: '0', RUSTC: rustc,
        })
        expect(observed.env.RUSTDOC).toBeUndefined()
        expect(observed.env.RUSTC_WRAPPER).toBeUndefined()
        expect(observed.env.cargo_home).toBeUndefined()
        expect(observed.argv).toEqual(['resources', support, '$CARGO_TARGET_DIR'])
        const orderedEnv = Object.entries(observed.env).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        expect(result.identity.environmentDigest).toBe(createHash('sha256').update(JSON.stringify(orderedEnv)).digest('hex'))
        const args = ['--no-env-file', 'resource-observer.mjs', 'resources', support, '$CARGO_TARGET_DIR']
        expect(result.identity.argumentDigest).toBe(createHash('sha256').update(JSON.stringify(args)).digest('hex'))
        expect(result.identity.cargo).toEqual({
          rustc, rustcSha256, supportingFilesDigest: expectedSupportDigest,
          postRunRustcSha256: rustcSha256, postRunSupportingFilesDigest: expectedSupportDigest,
        })
        expect(Object.isFrozen(result.identity.cargo)).toBe(true)
        expect(Object.isFrozen(paths)).toBe(true)
        expect(fs.existsSync(paths.inputRoot)).toBe(false)
        expect(fs.existsSync(paths.scratchDir)).toBe(false)
        expect(fs.readdirSync(scratchParent)).toEqual([])
        // The generic plumbing accepts an empty manifest; strict Cargo recipes may refuse it.
        const empty = await run('success', { cargoResources: { rustc, rustcSha256, supportingFiles: [] } })
        expect(empty, JSON.stringify(empty)).toMatchObject({ status: 'completed', cleanupConfirmed: true, eligibleForPropertyAnalysis: true })
        expect(native.retainedScopes()).toBe(0)
      } finally {
        await native.dispose()
        fs.rmSync(root, { recursive: true, force: true })
        fs.rmSync(resourceRoot, { recursive: true, force: true })
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'rejects missing or changed child runtime generations before target entry and after the run with confirmed cleanup',
    async () => {
      for (const phase of ['pre-entry', 'post-entry'] as const) {
        for (const change of ['missing-support', 'replaced-support', 'changed-rustc'] as const) {
          const resourceRoot = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'openbuff-cargo-drift-')))
          const rustc = path.join(resourceRoot, 'selected-child-rustc')
          // A deliberately inert selected child fixture: it is observed, never invoked as a compiler.
          fs.writeFileSync(rustc, 'host-selected child generation')
          const support = path.join(resourceRoot, 'selected-runtime.rmeta')
          fs.writeFileSync(support, 'host-selected support generation')
          const resources = {
            rustc, rustcSha256: digestQualifiedExecutable(rustc),
            supportingFiles: [{ path: support, sha256: digestQualifiedExecutable(support) }],
          }
          let entries = 0
          const mutate = () => {
            if (change === 'missing-support') fs.unlinkSync(support)
            if (change === 'replaced-support') {
              const replacement = path.join(resourceRoot, 'replacement')
              fs.writeFileSync(replacement, fs.readFileSync(support))
              fs.renameSync(replacement, support)
            }
            if (change === 'changed-rustc') fs.writeFileSync(rustc, 'mutated compiler generation')
          }
          const { root, scratchParent, run, native } = await fixture({
            runtimePaths: [resourceRoot],
            onNativePrepared: () => { if (phase === 'pre-entry') mutate() },
            onNativeEntry: () => { entries++; if (phase === 'post-entry') mutate() },
          })
          try {
            const result = await run('success', { cargoResources: resources })
            expect(result, JSON.stringify({ phase, change, result })).toMatchObject({ status: 'unavailable', cleanupConfirmed: true, eligibleForPropertyAnalysis: false })
            if (result.status === 'refused') throw new Error(JSON.stringify(result))
            expect(entries).toBe(phase === 'pre-entry' ? 0 : 1)
            expect(result.identity.cargo?.postRunSupportingFilesDigest).toBeUndefined()
            expect(result.identity.cargo?.postRunRustcSha256).toBeUndefined()
            expect(fs.readdirSync(scratchParent)).toEqual([])
            expect(native.retainedScopes()).toBe(0)
          } finally {
            await native.dispose()
            fs.rmSync(root, { recursive: true, force: true })
            fs.rmSync(resourceRoot, { recursive: true, force: true })
          }
        }
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'observes successful and genuine nonzero tools and excludes ambient credentials',
    async () => {
      const { root, run, native } = await fixture()
      try {
        const success = await run('success')
        expect(success, JSON.stringify(success)).toMatchObject({
          status: 'completed',
          stdout: 'qualified-ok\n',
          stderr: '',
          cleanupConfirmed: true,
          eligibleForPropertyAnalysis: true,
        })
        if (success.status !== 'refused') {
          expect(success.output.stdout.complete).toBe(true)
          expect(success.output.stderr.complete).toBe(true)
          expect(success.enforcedCapabilities).toEqual(
            expect.arrayContaining([
              'filesystem-isolation',
              'network-isolation',
              'process-tree-containment',
              'deadline-termination',
              'bounded-output',
            ]),
          )
        }
        const repeated = await run('success')
        expect(repeated.status).toBe('completed')
        if (success.status !== 'refused' && repeated.status !== 'refused') {
          expect(repeated.stdout).toBe(success.stdout)
          expect(repeated.output.stdout.sha256).toBe(
            success.output.stdout.sha256,
          )
        }
        const failing = await run('nonzero')
        expect(failing, JSON.stringify(failing)).toMatchObject({
          status: 'completed',
          exitCode: 7,
          stdout: 'failed-property-output\n',
          stderr: 'genuine-failing-tool\n',
          cleanupConfirmed: true,
          eligibleForPropertyAnalysis: true,
        })
        const environment = await run('environment')
        expect(environment, JSON.stringify(environment)).toMatchObject({
          status: 'completed',
        })
        if (environment.status !== 'refused') {
          expect(JSON.parse(environment.stdout)).toEqual({
            explicitFlag: 'explicit-fixture-value',
            ambientTokenPresent: false,
            ambientImportPresent: false,
            nodeOptionsPresent: false,
            scopedHome: true,
            scopedTmp: true,
            selectedInput: 'bounded-fixture-input\n',
            autoEnvFilePresent: false,
          })
        }
        expect(native.retainedScopes()).toBe(0)
      } finally {
        await native.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'retains a private network namespace and denies the owned UDP endpoint after the IPC revision',
    async () => {
      const { root, run, native } = await fixture()
      const server = dgram.createSocket('udp4')
      let messages = 0
      server.on('message', (_message, peer) => {
        messages++
        server.send(Buffer.from('owned-ack'), peer.port, peer.address)
      })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.bind(0, '127.0.0.1', resolve)
        })
        const address = server.address()
        const result = await run('udp-network', { extraArgs: [JSON.stringify({ port: address.port })] })
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed', exitCode: 42,
          stdout: 'udp-denied\n', cleanupConfirmed: true, eligibleForPropertyAnalysis: true })
        expect(messages).toBe(0)
        const namespace = await run('network-namespace')
        expect(namespace.status).toBe('completed')
        if (namespace.status === 'refused') throw new Error(namespace.reason)
        expect(namespace.stdout.trim()).toMatch(/^net:\[\d+\]$/)
        expect(namespace.stdout.trim()).not.toBe(fs.readlinkSync('/proc/self/ns/net'))
        expect(native.retainedScopes()).toBe(0)
      } finally {
        server.close()
        await native.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'denies writes in and beyond the pinned input and denies the owned TCP endpoint',
    async () => {
      const { root, run, native } = await fixture()
      const marker = path.join(root, 'outside', 'must-not-exist')
      let connections = 0
      const sockets = new Set<net.Socket>()
      const server = net.createServer((socket) => {
        connections++
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        socket.end()
      })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', resolve)
        })
        const address = server.address()
        if (!address || typeof address === 'string')
          throw new Error('Missing owned loopback endpoint')
        const readonly = await run('readonly')
        expect(readonly, JSON.stringify(readonly)).toMatchObject({
          status: 'completed',
          exitCode: 42,
          stdout: 'input-write-denied\n',
        })
        const createInReadonly = await run('readonly-create')
        expect(
          createInReadonly,
          JSON.stringify(createInReadonly),
        ).toMatchObject({
          status: 'completed',
          exitCode: 42,
          stdout: 'snapshot-create-denied\n',
        })
        const outside = await run('outside', { extraArgs: [marker] })
        // `/tmp` is a fresh private tmpfs for this attempt, not the host /tmp.
        // The host path, not the target's self-reported status, is the escape assertion.
        expect(outside, JSON.stringify(outside)).toMatchObject({
          status: 'completed',
          exitCode: 0,
          stdout: 'outside-write-allowed\n',
        })
        expect(fs.existsSync(marker)).toBe(false)
        const network = await run('network', {
          extraArgs: [JSON.stringify({ port: address.port })],
        })
        expect(network, JSON.stringify(network)).toMatchObject({
          status: 'completed',
          exitCode: 42,
        })
        expect(connections).toBe(0)
        expect(native.retainedScopes()).toBe(0)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
        for (const socket of sockets) socket.destroy()
        await native.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'bounds oversized output and actually terminates deadline work',
    async () => {
      let onEntry: (() => void) | undefined
      let onPrepared: (() => void) | undefined
      let entries = 0
      const { root, run, native } = await fixture({
        onNativeEntry: () => { entries++; onEntry?.() },
        onNativePrepared: () => onPrepared?.(),
      })
      try {
        const oversized = await run('overflow', { maxOutputBytes: 16 * 1024 })
        expect(oversized, JSON.stringify(oversized)).toMatchObject({
          truncated: true,
          eligibleForPropertyAnalysis: false,
        })
        expect(oversized.status).not.toBe('refused')
        const loop = await run('loop', { timeoutMs: 1_000 })
        expect(loop, JSON.stringify(loop)).toMatchObject({
          status: 'timeout',
          cleanupConfirmed: true,
        })
        const controller = new AbortController()
        // Cancel after the authenticated entry event, not after a guess at
        // how long sandbox/sealed-image preparation takes on a runner.
        onEntry = () => queueMicrotask(() => controller.abort(new Error('owner cancelled this qualified attempt')))
        const cancelled = await run('loop', {
          timeoutMs: 8_000,
          signal: controller.signal,
        })
        onEntry = undefined
        expect(cancelled.status).toBe('cancelled')
        if (cancelled.status === 'refused')
          throw new Error('Active cancellation was refused before execution')
        expect(
          cancelled.cleanup.processScope?.launchFacts?.profile?.active?.backend,
        ).toBe('native-exec')
        expect(cancelled.cleanupConfirmed).toBe(true)
        const beforeEarly = entries
        const earlyController = new AbortController()
        onPrepared = () => earlyController.abort(new Error('cancelled at native preparation'))
        const early = await run('loop', {
          timeoutMs: 8_000,
          signal: earlyController.signal,
        })
        onPrepared = undefined
        expect(early.status).toBe('cancelled')
        if (early.status === 'refused')
          throw new Error('Early cancellation was refused before execution')
        expect(early.eligibleForPropertyAnalysis).toBe(false)
        expect(entries).toBe(beforeEarly)
        expect(native.retainedScopes()).toBe(0)
      } finally {
        await native.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'preserves cold/warm result parity and rejects cache writes and generation drift',
    async () => {
      const { root, run, native, cacheDir } = await fixture({ cache: true })
      if (!cacheDir) throw new Error('Missing shared-cache fixture')
      try {
        const cold = await run('cache')
        const warm = await run('cache')
        expect(cold, JSON.stringify(cold)).toMatchObject({
          status: 'completed',
          exitCode: 42,
          cleanupConfirmed: true,
          stdout: 'shared-cache-observation-v1\n\n',
          stderr: 'cache-write-denied\n',
          eligibleForPropertyAnalysis: true,
        })
        if (cold.status !== 'refused' && warm.status !== 'refused') {
          expect(warm.output.stdout.text).toBe(cold.output.stdout.text)
          expect(warm.output.stdout.sha256).toBe(cold.output.stdout.sha256)
          expect(warm.output.stderr.sha256).toBe(cold.output.stderr.sha256)
          expect(cold.identity.cacheDigest).toMatch(/^[a-f0-9]{64}$/)
          expect(warm.identity.cacheDigest).toBe(cold.identity.cacheDigest)
          expect(warm.identity.postRunCacheDigest).toBe(
            cold.identity.cacheDigest,
          )
          expect(cold.durationMs).toBeGreaterThan(0)
          expect(cold.resourceUsage?.maxRssKiB).toBeGreaterThan(0)
          console.log(
            'TV-02 cold/warm cache observation',
            JSON.stringify({
              platform: 'linux-x64-gnu',
              coldWallClockMs: cold.durationMs,
              coldResource: cold.resourceUsage,
              warmWallClockMs: warm.durationMs,
              warmResource: warm.resourceUsage,
              cacheIdentity: cold.identity.cacheDigest,
              sameBytes:
                warm.output.stdout.sha256 === cold.output.stdout.sha256,
            }),
          )
        }
        expect(fs.existsSync(path.join(cacheDir, 'must-not-be-created'))).toBe(
          false,
        )
        const input = path.join(cacheDir, 'fixture.txt')
        fs.chmodSync(cacheDir, 0o700)
        fs.chmodSync(input, 0o600)
        fs.writeFileSync(input, 'new-cache-generation\n')
        fs.chmodSync(input, 0o400)
        fs.chmodSync(cacheDir, 0o500)
        const drift = await run('cache')
        expect(drift.status).toBe('refused')
        expect(drift.cleanupConfirmed).toBe(true)
        expect(native.retainedScopes()).toBe(0)
      } finally {
        await native.dispose()
        if (fs.existsSync(cacheDir)) fs.chmodSync(cacheDir, 0o700)
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'reaps a detached descendant before confirming the process scope',
    async () => {
      const { root, run, native } = await fixture()
      try {
        const result = await run('tree', { timeoutMs: 4_000 })
        expect(result, JSON.stringify(result)).toMatchObject({
          cleanupConfirmed: true,
        })
        expect(result.status).not.toBe('refused')
        if (result.status !== 'refused') {
          expect(result.cleanup.processScope?.status).toBe('complete')
          expect(result.cleanup.processScope?.satisfiesSelectedTier).toBe(true)
          expect(
            result.cleanup.processScope?.finalObservation.scopePresence,
          ).toBe('absent')
        }
        expect(native.retainedScopes()).toBe(0)
      } finally {
        await native.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
    60_000,
  )
})
