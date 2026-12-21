import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { executeQualifiedVerification } from '../qualified-executor'
import {
  createQualifiedRealHost,
  qualifiedFixtureBinaries,
} from './fixtures/qualified-real-host'

const enabled = process.env.OPENBUFF_TEST_QUALIFIED_NATIVE === '1'
const artifact = qualifiedFixtureBinaries.native

async function fixture(options: { cache?: boolean; onNativeEntry?: () => void; onNativePrepared?: () => void } = {}) {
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
      runtimePaths: [fs.realpathSync(process.execPath)],
      onLaunchEvent(event) {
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
      extraArgs?: readonly string[]
      timeoutMs?: number
      maxOutputBytes?: number
      signal?: AbortSignal
    } = {},
  ) =>
    executeQualifiedVerification({
      executable: fs.realpathSync(process.execPath),
      args: [
        '--no-env-file',
        'qualified-target.mjs',
        mode,
        ...(options.extraArgs ?? []),
      ],
      cwd: project,
      inputRoot: project,
      scratchDir: scratchParent,
      includeFiles: ['qualified-target.mjs', 'source.txt'],
      effectClass: 'isolated-local',
      requiredProfile: 'native-sandbox',
      supportedProfiles: ['native-sandbox'],
      timeoutMs: options.timeoutMs ?? 8_000,
      maxOutputBytes: options.maxOutputBytes ?? 16 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
      extraEnv: { QUALIFIED_TEST_FLAG: 'explicit-fixture-value' },
      ambientEnvironment: {
        PATH: '/must-not-be-inherited',
        OPENAI_API_KEY: 'fixture-secret-sentinel',
        IMPORTED_TEST_SENTINEL: 'ambient-fixture-sentinel',
        NODE_OPTIONS: '--inspect=127.0.0.1:9229',
      },
      host: native.host,
      ...(cacheDir ? { readOnlyCacheDir: cacheDir } : {}),
    })
  return { root, run, native, cacheDir }
}

describe('TV-02 actual Linux qualified execution', () => {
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
