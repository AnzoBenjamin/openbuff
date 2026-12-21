import fs from 'node:fs'
import path from 'node:path'

import { createNativeHostRegistry } from '../native-host-execution'
import {
  captureQualifiedCacheIdentity,
  verifyQualifiedCacheIdentity,
} from './qualified-cache'
import {
  strictQualifiedNativeProfile,
  type QualifiedNativeProfileInternal,
} from './qualified-native-internals'

import type { NativeHostExecution } from '../native-host-execution'
import type { NativeClockMapping } from '../native-exec'
import type { ToolchainExecutionContext } from '../toolchain-execution'
import type { QualifiedNativeExecutionHost } from './qualified-types'

export { strictQualifiedNativeProfile }
export type { QualifiedNativeProfileInternal }
export type NativeHostExecutionOptions = Readonly<{
  context: ToolchainExecutionContext
  native: NativeHostExecution
  /** Host-selected shared dependency cache, never supplied by an adapter. */
  cacheDirectory?: string
  cacheIdentity?: string
}>

const registered = new WeakMap<
  QualifiedNativeExecutionHost,
  Readonly<{
    registry: ReturnType<typeof createNativeHostRegistry>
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
  const { context, native } = options
  if (
    context.profile.policy !== 'workspace-write' ||
    context.profile.preferredBackend !== 'native-exec' ||
    context.profile.allowBackendFallback ||
    context.profile.required.includes('memory-limit')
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
      context.profile.required.includes(capability),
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
  if (
    identityIsNotLiveCalibration(options.native.mapping, options.native.clock)
  ) {
    throw new Error('Native calibration is not bound to its selected clock')
  }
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
    ...(cache
      ? {
          runtimePaths: Object.freeze([
            ...native.runtimePaths,
            cache.directory,
          ]),
        }
      : {}),
  })
  const registry = createNativeHostRegistry(
    boundNative,
    native.clock,
    context.spawn,
  )
  // This is the host's private mapping. It cannot be supplied in either plan JSON
  // or a model-supplied execution string. Existing resolved hosts remain bound.
  registry.bind(context.execution)
  const host: QualifiedNativeExecutionHost = Object.freeze({
    kind: 'verified-native-sandbox',
    backend: 'native-exec',
    context: Object.freeze({
      ...context,
      allowedPaths: Object.freeze([]),
      profile: strictQualifiedNativeProfile,
    }),
  })
  registered.set(host, { registry, native: boundNative, cache })
  return host
}

function identityIsNotLiveCalibration(
  calibration: NativeClockMapping,
  clock: { readonly domainId: string },
): boolean {
  return (
    typeof calibration.domainId !== 'string' ||
    calibration.domainId !== clock.domainId ||
    !Number.isFinite(calibration.hostSendMs) ||
    !Number.isFinite(calibration.hostReceiveMs) ||
    calibration.hostReceiveMs < calibration.hostSendMs ||
    !/^\d{1,20}$/.test(calibration.nativeSampleNs)
  )
}

export function qualifiedNativeProfileRegistration(
  host: QualifiedNativeExecutionHost,
): QualifiedNativeProfileInternal {
  const value = registered.get(host)
  if (!value)
    throw new Error('Native host is not registered by this SDK process')
  return Object.freeze({
    context: host.context,
    resolve: value.registry.resolve,
    cache: value.cache,
  })
}
