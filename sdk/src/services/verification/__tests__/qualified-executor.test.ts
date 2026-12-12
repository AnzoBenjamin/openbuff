import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  buildDarwinConfinementCommand,
  buildLinuxConfinementCommand,
  buildScrubbedVerificationEnv,
  buildWindowsConfinementCommand,
  detectHostIsolationProfiles,
  executeQualifiedVerification,
} from '../qualified-executor'

describe('TV-02 qualified verification executor', () => {
  test('scrubs provider credentials and tokens from child environment', async () => {
    const env = buildScrubbedVerificationEnv(
      {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        OPENAI_API_KEY: 'sk-openai-secret',
        GH_TOKEN: 'ghp_secret',
        SAFE_FLAG: 'yes',
      },
      '/tmp/scratch',
      '/tmp/ro-cache',
    )
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.SAFE_FLAG).toBe('yes')
    expect(env.OPENBUFF_VERIFICATION_SCRATCH).toBe('/tmp/scratch')
    expect(env.OPENBUFF_VERIFICATION_RO_CACHE).toBe('/tmp/ro-cache')
  })

  test('refuses unsupported isolation profile, missing external approval, and cache/scratch collision', async () => {
    const unsupported = await executeQualifiedVerification({
      executable: process.execPath,
      args: ['-e', 'console.log("ok")'],
      cwd: tmpdir(),
      scratchDir: '/tmp/scratch-a',
      effectClass: 'isolated-local',
      requiredProfile: 'wasm-sandbox',
      supportedProfiles: ['native-sandbox'],
      timeoutMs: 5_000,
      maxOutputBytes: 4096,
    })
    expect(unsupported).toMatchObject({
      status: 'refused',
      code: 'UNSUPPORTED_ISOLATION_PROFILE',
      cleanupConfirmed: true,
    })

    const unapproved = await executeQualifiedVerification({
      executable: process.execPath,
      args: ['-e', 'console.log("ok")'],
      cwd: tmpdir(),
      scratchDir: '/tmp/scratch-a',
      effectClass: 'external-preview',
      requiredProfile: 'external-preview',
      supportedProfiles: ['external-preview'],
      timeoutMs: 5_000,
      maxOutputBytes: 4096,
    })
    expect(unapproved).toMatchObject({
      status: 'refused',
      code: 'MISSING_EXTERNAL_APPROVAL',
    })

    const collision = await executeQualifiedVerification({
      executable: process.execPath,
      args: ['-e', 'console.log("ok")'],
      cwd: tmpdir(),
      scratchDir: '/tmp/same-dir',
      readOnlyCacheDir: '/tmp/same-dir',
      effectClass: 'isolated-local',
      requiredProfile: 'native-sandbox',
      supportedProfiles: ['native-sandbox'],
      timeoutMs: 5_000,
      maxOutputBytes: 4096,
    })
    expect(collision).toMatchObject({
      status: 'refused',
      code: 'CACHE_SCRATCH_COLLISION',
    })
  })

  test('bounds output with explicit truncation visibility and enforces timeout cleanup on real subprocesses', async () => {
    const clipped = await executeQualifiedVerification({
      executable: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(2000))'],
      cwd: tmpdir(),
      scratchDir: tmpdir(),
      effectClass: 'isolated-local',
      requiredProfile: 'native-sandbox',
      supportedProfiles: ['native-sandbox'],
      timeoutMs: 5_000,
      maxOutputBytes: 256,
    })
    expect(clipped.status).toBe('completed')
    if (clipped.status === 'completed') {
      expect(clipped.truncated).toBe(true)
      expect(Buffer.byteLength(clipped.stdout, 'utf8')).toBe(256)
    }

    const timedOut = await executeQualifiedVerification({
      executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10_000)'],
      cwd: tmpdir(),
      scratchDir: tmpdir(),
      effectClass: 'isolated-local',
      requiredProfile: 'native-sandbox',
      supportedProfiles: ['native-sandbox'],
      timeoutMs: 120,
      maxOutputBytes: 4096,
    })
    expect(timedOut.status).toBe('timeout')
    expect(timedOut.cleanupConfirmed).toBe(true)
  })

  test('builds strict Linux, macOS, and Windows confinement commands and enforces write canary when supported', async () => {
    const linuxCmd = buildLinuxConfinementCommand({
      executable: '/usr/bin/cargo',
      args: ['check'],
      cwd: '/repo',
      scratchDir: '/tmp/scratch-1',
      readOnlyCacheDir: '/tmp/ro-cache-1',
    })
    expect(linuxCmd.executable).toBe('bwrap')
    expect(linuxCmd.args).toContain('--unshare-net')
    expect(linuxCmd.args).toContain('--die-with-parent')
    expect(linuxCmd.args).toContain('--ro-bind')
    expect(linuxCmd.args).toContain('/tmp/scratch-1')
    expect(linuxCmd.args).toContain('/tmp/ro-cache-1')

    const darwinCmd = buildDarwinConfinementCommand({
      executable: '/usr/bin/cargo',
      args: ['check'],
      scratchDir: '/tmp/scratch-mac',
    })
    expect(darwinCmd.executable).toBe('sandbox-exec')
    expect(darwinCmd.args[0]).toBe('-p')
    expect(darwinCmd.args[1]).toContain('(deny default)')
    expect(darwinCmd.args[1]).toContain('/tmp/scratch-mac')
    expect(darwinCmd.args[1]).not.toContain('allow network')

    const winCmd = buildWindowsConfinementCommand({
      executable: 'C:\\Program Files\\cargo\\cargo.exe',
      args: ['check'],
      scratchDir: 'C:\\temp\\scratch-win',
    })
    expect(winCmd.executable).toBe('pwsh')
    expect(winCmd.args).toContain('-NonInteractive')
    expect(winCmd.args[3]).toContain('C:\\temp\\scratch-win')

    const profiles = detectHostIsolationProfiles()
    if (!profiles.includes('native-sandbox')) {
      // Host cannot enforce bwrap namespaces (e.g. inside nested container); verify refusal.
      const refused = await executeQualifiedVerification({
        executable: process.execPath,
        args: ['-e', 'console.log("ok")'],
        cwd: tmpdir(),
        scratchDir: tmpdir(),
        effectClass: 'isolated-local',
        requiredProfile: 'native-sandbox',
        supportedProfiles: profiles,
        useOsConfinement: true,
        timeoutMs: 5_000,
        maxOutputBytes: 4096,
      })
      expect(refused).toMatchObject({ status: 'refused', code: 'UNSUPPORTED_ISOLATION_PROFILE' })
      return
    }

    const scratch = mkdtempSync(path.join(tmpdir(), 'openbuff-tv02-scratch-'))
    const outside = mkdtempSync(path.join(tmpdir(), 'openbuff-tv02-outside-'))
    try {
      const canaryPath = path.join(outside, 'escape.txt')
      const writeCanary = await executeQualifiedVerification({
        executable: process.execPath,
        args: [
          '-e',
          `const fs = require("node:fs"); try { fs.writeFileSync(${JSON.stringify(canaryPath)}, "escaped"); process.exit(0); } catch { process.exit(42); }`,
        ],
        cwd: scratch,
        scratchDir: scratch,
        effectClass: 'isolated-local',
        requiredProfile: 'native-sandbox',
        supportedProfiles: profiles,
        useOsConfinement: true,
        timeoutMs: 5_000,
        maxOutputBytes: 4096,
      })
      expect(writeCanary.status).toBe('completed')
      if (writeCanary.status === 'completed') {
        expect(writeCanary.exitCode).toBe(42)
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
