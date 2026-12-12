import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'

import {
  buildScrubbedVerificationEnv,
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
})
