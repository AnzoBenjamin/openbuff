import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { createTerminalExecutionFixture } from '../../../../__tests__/fixtures/b19-terminal-execution'
import { resolvePortableProfile } from '../../../../host-execution'
import {
  calibrateNativeClock,
  joinNativeScopeCleanup,
  retainedNativeScopes,
  verifyNativeInstallation,
} from '../../../native-exec'
import { createVerifiedNativeExecutionHost } from '../../qualified-executor'
import { createVerifiedWasmExecutionHost } from '../../qualified-wasm'
import { qualifiedNativeProfileRegistration } from '../../qualified-native'
import { strictQualifiedNativeProfile } from '../../qualified-native-internals'

import type { Result } from '@codebuff/common/types/contracts/execution-context'
import type {
  QualifiedNativeExecutionHost,
  QualifiedWasmEngine,
} from '../../qualified-types'

/** Resolve selected real test artifacts independently of the test runner cwd. */
const fixtureRepositoryRoot = fs.realpathSync(
  path.resolve(import.meta.dir, '../../../../../..'),
)
export const qualifiedFixtureBinaries = Object.freeze({
  native: path.join(fixtureRepositoryRoot, 'rust/target/debug/openbuff-native'),
  wasmtime: path.join(
    fixtureRepositoryRoot,
    'rust/target/release/openbuff-verification-wasm',
  ),
})

function required<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.cause)
  return result.value
}

export async function createQualifiedRealHost(options: {
  artifact: string
  bwrap: string
  projectRoot: string
  runtimePaths?: readonly string[]
  readOnlyCacheDir?: string
  wasmEngine?: QualifiedWasmEngine
}): Promise<
  Readonly<{
    host: QualifiedNativeExecutionHost
    retainedScopes(): number
    dispose(): Promise<void>
  }>
> {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('This real fixture requires Linux x64')
  }
  const artifact = fs.realpathSync(options.artifact)
  const bwrap = fs.realpathSync(options.bwrap)
  const identity = (executable: string) => ({
    path: executable,
    sha256: createHash('sha256')
      .update(fs.readFileSync(executable))
      .digest('hex'),
    platform: 'linux-x64-gnu' as const,
    crateVersion: '0.1.0' as const,
    workspaceProtocol: '1' as const,
  })
  const installation = required(
    verifyNativeInstallation({
      artifact: identity(artifact),
      bwrap: {
        path: bwrap,
        sha256: createHash('sha256')
          .update(fs.readFileSync(bwrap))
          .digest('hex'),
      },
    }),
  )
  let resolveNative:
    ReturnType<typeof qualifiedNativeProfileRegistration>['resolve'] | undefined
  const terminal = createTerminalExecutionFixture({
    projectRoot: options.projectRoot,
    allowedPaths: [options.projectRoot],
    policy: 'workspace-write',
    bindProcessClock: true,
    resolveProfile: (request, target) => {
      if (!resolveNative)
        throw new Error('Qualified native resolver is not ready')
      return resolveNative(request, target, resolvePortableProfile(request))
    },
    actionLimit: { kind: 'finite', durationMs: 120_000 },
  })
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    for (const event of terminal.events) {
      if ('facts' in event)
        await joinNativeScopeCleanup(event.facts.hostContextId)
    }
    terminal.dispose()
    installation.close()
  }
  try {
    const mapping = required(
      await calibrateNativeClock(
        installation,
        terminal.clock,
        (fd) => {
          const child = spawn(`/proc/self/fd/${fd}`, ['version', '--json'], {
            env: { LANG: 'C' },
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
          })
          const closed = new Promise<void>((resolve, reject) => {
            child.once('error', reject)
            child.once('close', () => resolve())
          })
          void closed.catch(() => {})
          return { ok: true, value: child }
        },
        terminal.context.signal,
      ),
    )
    const context = Object.freeze({
      ...terminal.context,
      profile: strictQualifiedNativeProfile,
    })
    const hostOptions = {
      context,
      native: {
        installation,
        mapping,
        clock: terminal.clock,
        runtimePaths: Object.freeze([
          ...new Set(
            (options.runtimePaths ?? []).map((value) => fs.realpathSync(value)),
          ),
          '/usr',
          '/bin',
          '/lib',
          '/lib64',
        ]),
        network: 'deny' as const,
        landlock: 'optional' as const,
      },
      ...(options.readOnlyCacheDir
        ? {
            cacheDirectory: options.readOnlyCacheDir,
          }
        : {}),
    }
    const host = options.wasmEngine
      ? createVerifiedWasmExecutionHost({
          ...hostOptions,
          wasmEngine: options.wasmEngine,
        })
      : createVerifiedNativeExecutionHost(hostOptions)
    resolveNative = qualifiedNativeProfileRegistration(host).resolve
    return {
      host,
      retainedScopes() {
        const ids = terminal.events.flatMap((event) =>
          'facts' in event ? [event.facts.hostContextId] : [],
        )
        return new Set(ids.flatMap((id) => [...retainedNativeScopes(id)])).size
      },
      dispose,
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
