import fs from 'node:fs'
import path from 'node:path'

import { isRegisteredHostAuthority } from '@codebuff/common/util/execution-context'

import { resolvePortableProfile } from '../../host-execution'
import { createNativeHostRegistry } from '../native-host-execution'
import { nativeExpiryNs } from '../native-exec'
import {
  captureQualifiedCacheIdentity,
  verifyQualifiedCacheIdentity,
} from './qualified-cache'
import { strictQualifiedNativeProfile } from './qualified-native-internals'

import type { NativeHostExecution } from '../native-host-execution'
import type { NativeDispatchOptions } from '../native-exec'
import type { HostAuthority, Result } from '@codebuff/common/types/contracts/execution-context'
import type { ToolchainExecutionContext } from '../toolchain-execution'
import type { QualifiedNativeExecutionHost } from './qualified-types'

export { strictQualifiedNativeProfile }
export type NativeHostExecutionOptions = Readonly<{
  context: ToolchainExecutionContext
  /** Root host authority owning context.execution, e.g. hostServices.execution. */
  authority: HostAuthority
  native: NativeHostExecution
  /** Host-selected shared dependency cache, never supplied by an adapter. */
  cacheDirectory?: string
  cacheIdentity?: string
}>

const registered = new WeakMap<
  QualifiedNativeExecutionHost,
  Readonly<{
    authority: HostAuthority
    native: NativeHostExecution
    cache?: Readonly<{ directory: string; identity: string; verify(): boolean }>
  }>
>()

function canonicalCacheDirectory(directory: string): string {
  if (!path.isAbsolute(directory) || directory.includes('\0')) {
    throw new Error('Shared cache must use an absolute, NUL-free path')
  }
  const resolved = fs.realpathSync(directory)
  const stat = fs.lstatSync(directory)
  if (resolved !== directory || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Shared cache must be a canonical directory, not an alias')
  }
  if (
    typeof stat.uid === 'number' &&
    typeof process.getuid === 'function' &&
    stat.uid !== process.getuid()
  ) {
    throw new Error('Shared cache must be trusted by the current host user')
  }
  return resolved
}

/**
 * Private host registration. Passing JSON that looks like a profile is not enough:
 * the registered object is bound to a genuinely held verified installation.
 */
export function createVerifiedNativeExecutionHost(
  options: NativeHostExecutionOptions,
): QualifiedNativeExecutionHost {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(
      'Qualified native execution is unavailable on this exact host platform',
    )
  }
  const { context, native, authority } = options
  if (!isRegisteredHostAuthority(authority)) {
    throw new Error('Qualified execution requires the registered root host authority')
  }
  const parent = authority.actionRegistration(context.execution)
  if (!parent.ok) throw new Error(parent.cause)
  const profile = parent.value.bounds?.profile ?? context.profile
  if (
    profile.policy !== 'workspace-write' ||
    profile.preferredBackend !== 'native-exec' ||
    profile.allowBackendFallback ||
    profile.required.includes('memory-limit')
  ) {
    throw new Error(
      'Qualified native execution requires its enforced workspace profile and no fallback',
    )
  }
  const required = [
    'exact-env',
    'cooperative-cancellation',
    'filesystem-isolation',
    'network-isolation',
    'process-tree-containment',
    'deadline-termination',
  ] as const
  if (
    !required.every((capability) =>
      profile.required.includes(capability),
    )
  ) {
    throw new Error(
      'Qualified native profile omits required enforcement capabilities',
    )
  }
  if (
    options.native.installation.artifact.platform !== 'linux-x64-gnu' ||
    options.native.installation.artifact.crateVersion !== '0.1.0' ||
    options.native.installation.artifact.workspaceProtocol !== '1' ||
    options.native.network === 'inherit' ||
    options.native.landlock === 'disabled'
  ) {
    throw new Error(
      'Qualified native profile requires the selected artifact, denied network and strengthened filesystem confinement',
    )
  }
  const calibration = nativeExpiryNs(native.mapping, native.installation, native.clock, native.clock.nowMs() + 1000)
  if (!calibration.ok) throw new Error(calibration.cause)
  const cache =
    options.cacheDirectory === undefined
      ? undefined
      : (() => {
          const directory = canonicalCacheDirectory(options.cacheDirectory)
          const identity = captureQualifiedCacheIdentity(directory)
          if (
            options.cacheIdentity !== undefined &&
            options.cacheIdentity !== identity
          ) {
            throw new Error(
              'Shared cache identity differs from its actual read-only contents',
            )
          }
          return Object.freeze({
            directory,
            identity,
            verify: () => verifyQualifiedCacheIdentity(directory, identity),
          })
        })()
  if (cache) {
    options.native.runtimePaths.forEach((runtime) => {
      const absolute = path.resolve(runtime)
      if (
        absolute === cache.directory ||
        absolute.startsWith(cache.directory + path.sep) ||
        cache.directory.startsWith(absolute + path.sep)
      ) {
        throw new Error(
          'Shared cache must have its own dedicated mount, not overlap tool/runtime paths',
        )
      }
    })
  }
  const boundNative = Object.freeze({
    ...native,
    verification: 'read-only-input-private-scratch' as const,
    targetOutput: 'bounded-host-spool' as const,
    runtimePaths: Object.freeze([...native.runtimePaths]),
  })
  const host: QualifiedNativeExecutionHost = Object.freeze({
    kind: 'verified-native-sandbox',
    backend: 'native-exec',
    context: Object.freeze({
      ...context,
      projectRoot: parent.value.bounds?.projectRoot ?? context.projectRoot,
      mode: parent.value.bounds?.mode ?? context.mode,
      allowedPaths: Object.freeze([]),
      profile: strictQualifiedNativeProfile,
    }),
  })
  registered.set(host, { authority, native: boundNative, cache })
  return host
}

export function qualifiedNativeProfileRegistration(
  host: QualifiedNativeExecutionHost,
) {
  const value = registered.get(host)
  if (!value)
    throw new Error('Native host is not registered by this SDK process')
  return Object.freeze({
    cache: value.cache,
    /** A relocated snapshot must not hide an overlap with the operator's original checkout. */
    assertSourceExcluded(sourceRoot: string): void {
      const source = fs.realpathSync(sourceRoot)
      if (source !== sourceRoot) throw new Error('Original qualified source must be canonical.')
      for (const runtime of [...value.native.runtimePaths, ...(value.cache ? [value.cache.directory] : [])]) {
        const canonical = fs.realpathSync(runtime)
        const encloses = (parent: string, child: string) => parent === child || child.startsWith(parent + path.sep)
        if (encloses(canonical, source) || encloses(source, canonical)) {
          throw new Error('Qualified runtime mount overlaps the original source checkout.')
        }
      }
    },
    bindAttempt(input: {
      inputRoot: string
      scratchDir: string
      sourceRoot: string
      useCache: boolean
      remainingMs: number
      qualified: NonNullable<NativeDispatchOptions['qualified']>
    }): Result<ToolchainExecutionContext> {
      const { native } = value
      const runtimePaths = [
        ...native.runtimePaths,
        ...(input.useCache && value.cache ? [value.cache.directory] : []),
      ]
      for (const runtime of runtimePaths) {
        const canonical = fs.realpathSync(runtime)
        const encloses = (parent: string, child: string) =>
          parent === child || child.startsWith(parent + path.sep)
        for (const root of [input.sourceRoot, path.dirname(input.inputRoot)]) {
          if (encloses(canonical, root) || encloses(root, canonical)) {
            return { ok: false, reason: 'denied', cause: 'Qualified runtime mount overlaps the source or private attempt' }
          }
        }
      }
      const registry = createNativeHostRegistry(
        { ...native, runtimePaths }, native.clock, host.context.spawn, {}, input.qualified,
      )
      const bounds = Object.freeze({
        projectRoot: input.inputRoot,
        allowedPaths: Object.freeze([input.scratchDir]),
        profile: strictQualifiedNativeProfile,
        mode: host.context.mode,
      })
      const port = value.authority.bindScopedAction({
        parent: host.context.execution,
        limit: { kind: 'finite', durationMs: input.remainingMs },
        bounds,
        resolveProfile: (request, target) => registry.resolve(request, target, resolvePortableProfile(request)),
      })
      if (!port.ok) return port
      registry.bind(port.value)
      return { ok: true, value: Object.freeze({ ...bounds, execution: port.value, signal: port.value.signal }) }
    },
  })
}
