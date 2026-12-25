import { createHash } from 'node:crypto'
import fs from 'fs'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'path'

import micromatch from 'micromatch'

import { fileChangeHookRootSchema, fileChangeHookSharedOutputsSchema, mergeFileChangeHooks } from '../provider-config'
import {
  deriveExecutionContext,
  ExecutionRefusalError,
  executionLimitSeconds,
  executionRefusal,
  isExecutionRefusalError,
  refusalForSignal,
} from '../services/execution-launch'
import {
  mapWithConcurrency,
  raceAbort,
  throwIfAborted,
  withFilesystemSlot,
} from './concurrency'
import { hasHostProcessFileSystem } from '../services/host-filesystem'
import { discoverCargoHookOwners, type CargoHookOwner } from './cargo-hook-ownership'
import { parseLanguageDiagnostics } from './language-diagnostics'
import { runTerminalCommand, terminalRefusalKind } from './run-terminal-command'
import { executionRefusalSchema } from '@codebuff/common/tools/params/execution-refusal'
import { processCleanupSchema } from '@codebuff/common/tools/params/process-cleanup'
import {
  terminalCommandOutputSchema,
  terminalExecutionStatusSchema,
  type TerminalExecutionStatus,
} from '@codebuff/common/tools/params/tool/run-terminal-command'

import type { CodebuffToolOutput } from '@codebuff/common/tools/list'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { ExecutionAdapterContext, Refusal, Result } from '@codebuff/common/types/contracts/execution-context'
import type {
  DiagnosticCapture,
  DiagnosticDeltaPreflightResult,
} from '../services/diagnostic-delta'
import type {
  DiagnosticPathContext,
  DiagnosticRootIdentity,
} from './language-diagnostics'

export type FileChangeHook = {
  name?: string
  command: string
  /** Optional glob; the hook runs only when a changed file matches it. */
  filePattern?: string
  /** Omission adds no local limit; explicit limits and the host deadline still apply. */
  timeoutSeconds?: number
  /** Run the command once per matching changed file instead of project-wide. */
  runPerFile?: boolean
  /** Run this configured check from a directory beneath the checkout. */
  root?: string
  /** Selecting any member schedules every check declared for the contract. */
  contractGroup?: string
  /** Literal workspace-relative files or directories that must not be used by overlapping hooks. */
  sharedOutputs?: readonly string[]
}

// Only compile-only clippy is registered: test binaries can forge compiler JSON
// in captured runtime output. No new relative-path trust is given to test runs.
// Authority belongs only to these exact frozen inference objects. Capturing,
// spreading, serializing, or configuring an identical command does not copy it.
type CompilerOrigin = NonNullable<DiagnosticPathContext['compilerOrigin']>
const inferredCompilers = new WeakMap<FileChangeHook, CompilerOrigin['kind']>()
function compilerHook(hook: FileChangeHook, kind: CompilerOrigin['kind']): FileChangeHook {
  inferredCompilers.set(hook, kind)
  return Object.freeze(hook)
}

const inferredCargoHooks = new WeakMap<FileChangeHook, string>()
const inferredCargoFamily = new WeakSet<FileChangeHook>()
const inferredCargoOwners = new WeakMap<FileChangeHook, CargoHookOwner>()
function inferredCargoHook(hook: FileChangeHook, manifest: string | undefined): FileChangeHook {
  Object.freeze(hook)
  if (manifest !== undefined) inferredCargoHooks.set(hook, manifest)
  return hook
}

function cargoFamilyHooks(manifest: string | undefined, owner?: CargoHookOwner): FileChangeHook[] {
  const scope = owner?.root ? { root: owner.root } : {}
  const hooks = [
    { name: 'cargo fmt', command: 'cargo fmt --check', filePattern: '**/*.rs', ...scope },
    inferredCargoHook({
      name: 'cargo clippy',
      command: 'cargo clippy --all-targets --all-features --message-format=json -- -D warnings',
      filePattern: '**/*.rs', ...scope,
    }, manifest),
    { name: 'cargo test', command: 'cargo test --workspace --all-targets --message-format=json', filePattern: '**/*.rs', ...scope },
  ]
  for (const hook of hooks) {
    Object.freeze(hook)
    inferredCargoFamily.add(hook)
    if (owner) inferredCargoOwners.set(hook, owner)
  }
  return hooks
}

export function captureFileChangeHook(hook: Readonly<FileChangeHook>): Readonly<FileChangeHook> {
  return Object.freeze({
    ...hook,
    ...(Array.isArray(hook.sharedOutputs) ? { sharedOutputs: Object.freeze([...hook.sharedOutputs]) } : {}),
  })
}

/** SDK-only view of the root's immutable configuration snapshot. */
export type CapturedHookConfiguration = Readonly<{
  autoFileChangeHooks?: boolean
  fileChangeHooks: readonly Readonly<FileChangeHook>[]
}>

// Productive validation work has no implicit wall-clock cutoff. Explicit
// timeoutSeconds and any captured parent deadline still apply, as does cancellation.
const HOOK_DEFAULT_TIMEOUT_SECONDS = -1
const MAX_HOOK_OUTPUT_CHARS = 6000
const MAX_MANIFEST_BYTES = 512_000
const MAX_PROJECT_SCAN_ENTRIES = 2_000
const MAX_PROJECT_SCAN_DEPTH = 5
const MAX_PER_FILE_HOOK_FILES = 50
const MAX_ACTIVE_FILE_CHANGE_HOOKS = 4
const MAX_PENDING_FILE_CHANGE_HOOKS = 64
// Concurrent manifest probes, dotnet-walk directory listings, and dotnet-walk
// entry stats. Same width the module's other async walks use, for the same
// reason: libuv's default thread pool is four threads and it also serves the
// render loop's own fs work.
const HOOK_SNAPSHOT_PROBE_CONCURRENCY = 8

let snapshotProbesInFlight = 0
let snapshotMaxProbesInFlight = 0

/**
 * Test seam: the widest snapshot fan-out (manifest probes plus dotnet-walk
 * listing and stat calls) reached since the last reset.
 *
 * The adapter path used to queue all 36 manifest probes at once and then walk
 * the tree one serial `stat` at a time, so its cost was unobservable from
 * outside. The bound and the cache are pinned separately on purpose: a change
 * that kept the cache but restored the unbounded fan-out would leave every
 * snapshot/walk count identical.
 */
export function __getSnapshotMaxProbesInFlightForTest(): number {
  return snapshotMaxProbesInFlight
}

export function __resetSnapshotMaxProbesInFlightForTest(): void {
  snapshotMaxProbesInFlight = 0
}

/**
 * Runs one snapshot filesystem call under the process-wide fan-out gate, with
 * per-module in-flight bookkeeping.
 *
 * The count rises only after a gate slot is granted, so the high-water mark
 * reports the fan-out the snapshot had actually ISSUED. It is bounded by
 * FILESYSTEM_FANOUT_CONCURRENCY rather than by this module's own width on
 * purpose: `collectManifestSnapshotAsync` starts the dotnet walk alongside the
 * manifest probes, so those two phases overlap by design and a per-phase width
 * of 8 let the pair reach 16 on libuv's four-thread pool — the pool the render
 * loop's own fs work is served from. A per-observable counter alone cannot see
 * that aggregate, which is why the bound moved into the shared gate.
 */
async function trackSnapshotProbe<T>(
  probe: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return withFilesystemSlot(async () => {
    snapshotProbesInFlight += 1
    if (snapshotProbesInFlight > snapshotMaxProbesInFlight) {
      snapshotMaxProbesInFlight = snapshotProbesInFlight
    }
    try {
      return await probe()
    } finally {
      snapshotProbesInFlight -= 1
    }
  }, signal)
}

const PROJECT_SCAN_EXCLUDED_DIRS = new Set([
  '.git',
  '.gradle',
  '.godot',
  '.idea',
  '.openbuff',
  '.venv',
  'bin',
  'node_modules',
  'build',
  'dist',
  'obj',
  'target',
  'vendor',
])

type PackageJson = {
  scripts?: Record<string, unknown>
  dependencies?: Record<string, unknown>
  devDependencies?: Record<string, unknown>
  packageManager?: unknown
}

type ComposerJson = {
  scripts?: Record<string, unknown>
  require?: Record<string, unknown>
  'require-dev'?: Record<string, unknown>
}

type ManifestSnapshot = {
  existing: Set<string>
  contents: Map<string, string>
  dotnetTarget?: string
}

const KNOWN_PROJECT_PATHS = [
  '.rubocop.yml',
  '.swift-format',
  'bun.lock',
  'bun.lockb',
  'build.gradle',
  'build.gradle.kts',
  'build/CMakeCache.txt',
  'build/meson-private/coredata.dat',
  'build.ninja',
  'Cargo.toml',
  'CMakeLists.txt',
  'CMakePresets.json',
  'composer.json',
  'Gemfile',
  'go.mod',
  'gradlew',
  'gradlew.bat',
  'Makefile',
  'mvnw',
  'mvnw.cmd',
  'package-lock.json',
  'package.json',
  'Package.swift',
  'phpstan.neon',
  'phpstan.neon.dist',
  'pnpm-lock.yaml',
  'pom.xml',
  'project.godot',
  'pyproject.toml',
  'pyrightconfig.json',
  'requirements-dev.txt',
  'requirements.txt',
  'settings.gradle',
  'settings.gradle.kts',
  'tox.ini',
  'yarn.lock',
] as const

/**
 * Hooks that should run for this set of changed files: those with no
 * filePattern (always run) or whose glob matches at least one changed file.
 */
export function selectMatchingHooks(
  hooks: FileChangeHook[],
  files: string[],
): FileChangeHook[] {
  const directlySelected = new Set(hooks.filter(hook =>
    hook.filePattern ? micromatch.some(files, hook.filePattern) :
      hook.root === undefined || files.some(file => file.startsWith(`${hook.root}/`)),
  ))
  const groups = new Set([...directlySelected].flatMap(hook => hook.contractGroup ? [hook.contractGroup] : []))
  return hooks.filter(hook => directlySelected.has(hook) || Boolean(hook.contractGroup && groups.has(hook.contractGroup)))
}

async function observeHookRoot(cwd: string, root: string) {
  if (!fileChangeHookRootSchema.safeParse(root).success)
    throw new ExecutionRefusalError(executionRefusal('invalid-context', 'Invalid validation root.'))
  const checkout = await realpath(cwd)
  const target = path.join(checkout, root)
  const metadata = await lstat(target, { bigint: true }).catch(() => undefined)
  if (!metadata?.isDirectory() || await realpath(target).catch(() => undefined) !== target)
    throw new ExecutionRefusalError(executionRefusal('unavailable', 'Validation root is missing or traverses a symbolic link.'))
  return { target, dev: metadata.dev, ino: metadata.ino }
}

function observeProjectRoot(cwd: string) {
  try {
    const target = fs.realpathSync(cwd)
    const metadata = fs.lstatSync(target, { bigint: true })
    return metadata.isDirectory() ? { target, dev: metadata.dev, ino: metadata.ino } : undefined
  } catch {
    return undefined
  }
}

function diagnosticRootIdentity(observed: { dev: bigint; ino: bigint }): DiagnosticRootIdentity {
  return { dev: String(observed.dev), ino: String(observed.ino) }
}

export function inferFileChangeHooks(cwd: string): FileChangeHook[] {
  return inferHooksFromSnapshot(collectManifestSnapshot(cwd))
}

/**
 * Hook-inference cache, shared by BOTH inference entry points. A snapshot stats
 * ~40 manifest paths and then walks the project tree for `.sln`/`.csproj`
 * targets (up to MAX_PROJECT_SCAN_ENTRIES entries), and the CLI TUI renders on
 * the same event loop as the SDK, so an uncached snapshot on every Enter press
 * is a visible freeze. `runFileChangeHooks` takes the ADAPTER path in
 * production (`sdk/src/run.ts` always passes the run filesystem), so caching
 * only the adapter-less path left the per-Enter cost on the path that ships.
 * Manifests change far more slowly than source files, so a short TTL keeps the
 * edit/validate loop cheap while still picking up a newly added manifest; the
 * bounded Map caps memory for long sessions that visit many working
 * directories.
 *
 * An entry is either the in-flight snapshot (`pending`) or its resolved hooks.
 * The pending form is what makes the cache cover the case the TTL exists for: a
 * burst of overlapping Enter presses used to find no entry at all and each take
 * a full snapshot, so the cache only removed repeated sequential cost. Entries
 * are kept in least-recently-used order (a hit re-inserts), so a hot project
 * root cannot be evicted by a run of one-off cwds.
 */
const HOOK_INFERENCE_CACHE_TTL_MS = 5_000
const HOOK_INFERENCE_CACHE_MAX_ENTRIES = 32
/**
 * One snapshot in flight, tagged with its own identity object.
 *
 * Both write paths compare `snapshot` against the entry the map still holds, so
 * a clear (or an eviction, or a newer snapshot for the same key) that lands
 * while this one runs wins: the pre-invalidation hooks can never be published
 * over the slot a caller asked to have refreshed, and a rejected snapshot can
 * never delete a replacement entry it no longer owns.
 */
type PendingHookInferenceCacheEntry = {
  pending: Promise<FileChangeHook[]>
  snapshot: object
  /**
   * The group's OWN controller, never linked to any caller's signal: binding
   * the starting caller's signal rejected the shared snapshot the moment that
   * one originator aborted, so every deduped joiner's run failed with a
   * foreign AbortError it did not cause. The controller fires only from
   * `awaitHookInferenceGroup`, once the last caller waiting on the group has
   * stopped waiting — the harness tools cache's `awaitToolProbeGroup` pattern,
   * so an unwanted snapshot stops issuing filesystem work instead of running
   * to completion for callers that are gone.
   */
  controller: AbortController
  /** Callers currently awaiting `pending`; the last one out aborts the group. */
  waiters: number
}
type HookInferenceCacheEntry =
  | PendingHookInferenceCacheEntry
  | { expiresAt: number; result: FileChangeHook[] }
const hookInferenceCache = new Map<string, HookInferenceCacheEntry>()

/**
 * Identity for a caller-supplied filesystem adapter, so entries can be keyed by
 * resolved cwd AND adapter. The run filesystem is a long-lived object reused
 * across a session, so a WeakMap id names it without retaining it.
 */
const fileSystemCacheIds = new WeakMap<CodebuffFileSystem, number>()
let nextFileSystemCacheId = 1

/**
 * Cache key for one inference request. Both entry points resolve to the same
 * helper below, and their keys never collide: a snapshot taken through one
 * adapter must not be served to another, or an adapter with a different view of
 * the project would inherit someone else's hooks.
 */
function hookInferenceCacheKey(
  root: string,
  fileSystem?: CodebuffFileSystem,
): string {
  if (!fileSystem) return `node\0${root}`
  let id = fileSystemCacheIds.get(fileSystem)
  if (id === undefined) {
    id = nextFileSystemCacheId++
    fileSystemCacheIds.set(fileSystem, id)
  }
  return `fs${id}\0${root}`
}

/**
 * Drop every cached inference result. For tests, and for callers that just
 * scaffolded project manifests and want the next run to see them.
 */
export function clearFileChangeHooksCache(): void {
  // Snapshots already in flight publish through the identity check below, so
  // dropping the map here also drops their claim on the slot: a caller that
  // just scaffolded manifests gets fresh hooks on the next run instead of the
  // pre-clear answer with a brand-new TTL.
  hookInferenceCache.clear()
}

/**
 * Async default inference path for run_file_change_hooks. Reads manifests
 * through `node:fs/promises` so inference never blocks the event loop the TUI
 * renders on. The inferred hook list depends only on manifest presence/content,
 * which is exactly the staleness HOOK_INFERENCE_CACHE_TTL_MS bounds.
 */
export async function inferFileChangeHooksAsync(
  cwd: string,
  signal?: AbortSignal,
): Promise<FileChangeHook[]> {
  return inferFileChangeHooksCached(cwd, undefined, signal)
}

/**
 * The one cached implementation behind BOTH entry points, memoized per resolved
 * cwd plus adapter identity.
 *
 * `runFileChangeHooks` selects `inferFileChangeHooksFromFileSystem` whenever the
 * caller supplies a filesystem, and the SDK's single production dispatch of that
 * tool always does (`sdk/src/run.ts` passes `fileSystem: fs`). Caching only the
 * adapter-less call therefore certified a cost the shipped path did not pay
 * down, and every Enter press re-took the whole snapshot. Both shapes share this
 * memo, so the per-Enter cost is one snapshot per TTL window on the live path.
 */
async function inferFileChangeHooksCached(
  cwd: string,
  fileSystem?: CodebuffFileSystem,
  signal?: AbortSignal,
  inferenceScope?: string,
): Promise<FileChangeHook[]> {
  const root = path.resolve(cwd)
  const baseKey = hookInferenceCacheKey(root, fileSystem)
  const key = inferenceScope === undefined ? baseKey : JSON.stringify([baseKey, inferenceScope])
  const cached = hookInferenceCache.get(key)
  if (cached) {
    // Overlapping callers share the snapshot already being taken instead of
    // each starting their own. The shared group is never cancellable on one
    // caller's behalf — another run may still want it — so every caller, the
    // one that started the group included, registers as a waiter through
    // `awaitHookInferenceGroup` and races only its OWN signal.
    if ('pending' in cached) return awaitHookInferenceGroup(key, cached, signal)
    if (cached.expiresAt > Date.now()) {
      // Re-insert on hit so eviction drops the least-recently-used key.
      hookInferenceCache.delete(key)
      hookInferenceCache.set(key, cached)
      return cached.result
    }
  }
  // An already-aborted caller never starts a snapshot whose filesystem work it
  // could not own.
  throwIfAborted(signal)
  // Stored synchronously, before the first await, so a concurrent caller sees
  // the pending entry rather than an empty slot. The snapshot token is this
  // snapshot's identity inside that slot.
  const snapshot = {}
  // The group's own detached controller is the ONLY signal the snapshot sees.
  // It is never linked to a caller's signal, so no single caller's abort can
  // reject the shared snapshot out from under the callers still deduping onto
  // it; it fires solely from the last-waiter release in
  // `awaitHookInferenceGroup`, and the aborted-signal guard inside
  // `collectAndCacheHookInference` keeps an abort-settled group out of the TTL
  // cache.
  const controller = new AbortController()
  const entry: PendingHookInferenceCacheEntry = {
    pending: collectAndCacheHookInference(
      key,
      root,
      snapshot,
      fileSystem,
      controller.signal,
    ),
    snapshot,
    controller,
    waiters: 0,
  }
  storeHookInferenceEntry(key, entry)
  return awaitHookInferenceGroup(key, entry, signal)
}

/**
 * True when `key`'s slot still holds the pending entry belonging to `snapshot`.
 * Both write paths are gated on it so a clear, an eviction, or a newer snapshot
 * that landed mid-flight cannot be overwritten or deleted by this one.
 */
function ownsHookInferenceSnapshot(key: string, snapshot: object): boolean {
  const current = hookInferenceCache.get(key)
  return (
    current !== undefined &&
    'pending' in current &&
    current.snapshot === snapshot
  )
}

/**
 * Awaits the shared snapshot on behalf of one caller. The caller registers as a
 * waiter: a cancelling caller stops waiting (`raceAbort` rejects with its OWN
 * reason) without rejecting the shared snapshot anyone else is still deduping
 * onto, and once the LAST waiter is gone the group's own controller aborts so
 * the snapshot stops issuing filesystem work for callers that no longer exist.
 * Mirrors the harness tools cache's `awaitToolProbeGroup` waiter accounting.
 */
async function awaitHookInferenceGroup(
  key: string,
  entry: PendingHookInferenceCacheEntry,
  signal?: AbortSignal,
): Promise<FileChangeHook[]> {
  throwIfAborted(signal)
  entry.waiters += 1
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    entry.waiters -= 1
    if (entry.waiters === 0) {
      entry.controller.abort()
      // Retire the pending entry: the group now settles under cancellation
      // and must not be adopted by a later caller as a dead shared promise —
      // the next caller misses the cache and starts a live snapshot instead.
      // Identity-checked, so a resolved entry the group already published (or
      // a replacement another caller stored) is never dropped.
      if (ownsHookInferenceSnapshot(key, entry.snapshot)) {
        hookInferenceCache.delete(key)
      }
    }
  }
  try {
    return await raceAbort(entry.pending, signal)
  } finally {
    release()
  }
}

async function collectAndCacheHookInference(
  key: string,
  root: string,
  snapshot: object,
  fileSystem?: CodebuffFileSystem,
  signal?: AbortSignal,
): Promise<FileChangeHook[]> {
  try {
    const result = inferHooksFromSnapshot(
      fileSystem
        ? await collectManifestSnapshotFromFileSystem(root, fileSystem, signal)
        : await collectManifestSnapshotAsync(root, signal),
    )
    // Belt-and-braces: a group whose own controller fired (every waiter left)
    // settled for callers that are gone, and an abort-truncated snapshot must
    // never be published — the slot is dropped instead so the next caller
    // re-runs it. The walks re-throw cancellation, so reaching here settled
    // means the snapshot completed; this guard covers any settle path that
    // might someday grow another swallow.
    if (signal?.aborted) {
      if (ownsHookInferenceSnapshot(key, snapshot)) {
        hookInferenceCache.delete(key)
      }
      return result
    }
    // TTL anchored to completion, so a slow snapshot does not eat into the
    // window it just refreshed. Published only while this snapshot still owns
    // the slot: a clear that landed during the snapshot asked for fresh hooks,
    // and republishing the pre-clear answer for another 5s is exactly what it
    // was trying to avoid.
    if (ownsHookInferenceSnapshot(key, snapshot)) {
      storeHookInferenceEntry(key, {
        expiresAt: Date.now() + HOOK_INFERENCE_CACHE_TTL_MS,
        result,
      })
    }
    return result
  } catch (error) {
    // A rejected snapshot must not wedge the slot with a dead promise — but
    // only while it still owns that slot, so it cannot delete a replacement
    // entry another caller stored after this one was evicted.
    if (ownsHookInferenceSnapshot(key, snapshot)) hookInferenceCache.delete(key)
    throw error
  }
}

function storeHookInferenceEntry(
  key: string,
  entry: HookInferenceCacheEntry,
): void {
  hookInferenceCache.delete(key)
  if (hookInferenceCache.size >= HOOK_INFERENCE_CACHE_MAX_ENTRIES) {
    // Pending entries are skipped: one is an in-flight snapshot that other
    // callers are deduping onto, so evicting it would both orphan their slot
    // and let a second snapshot start for the same key. Only resolved entries
    // are cold enough to drop, and when every entry is in flight the bound is
    // briefly exceeded by work that is already running and about to settle.
    for (const [candidate, candidateEntry] of hookInferenceCache) {
      if ('pending' in candidateEntry) continue
      hookInferenceCache.delete(candidate)
      break
    }
  }
  hookInferenceCache.set(key, entry)
}

/**
 * Inference through a caller-supplied filesystem adapter — the shape
 * `run_file_change_hooks` actually dispatches with in production. Shares the
 * same TTL cache and in-flight promise as `inferFileChangeHooksAsync`, keyed by
 * resolved cwd plus adapter identity.
 */
export async function inferFileChangeHooksFromFileSystem(
  cwd: string,
  fileSystem: CodebuffFileSystem,
  signal?: AbortSignal,
): Promise<FileChangeHook[]> {
  return inferFileChangeHooksCached(cwd, fileSystem, signal)
}

function inferHooksFromSnapshot(snapshot: ManifestSnapshot): FileChangeHook[] {
  const hooks: FileChangeHook[] = []
  const packageJson = parseJson<PackageJson>(
    snapshot.contents.get('package.json'),
  )
  if (packageJson) {
    hooks.push(
      ...inferPackageJsonHooks(packageJson, detectPackageRunner(snapshot)),
    )
  }

  if (snapshot.existing.has('go.mod')) {
    hooks.push(
      {
        name: 'gofmt',
        command: `gofmt -l . | awk 'NF { found=1 } END { exit found ? 1 : 0 }'`,
        filePattern: '**/*.go',
      },
      { name: 'go vet', command: 'go vet ./...', filePattern: '**/*.go' },
      { name: 'go test', command: 'go test ./...', filePattern: '**/*.go' },
    )
  }

  if (snapshot.dotnetTarget) {
    const target = shellQuote(snapshot.dotnetTarget)
    hooks.push(
      {
        name: 'dotnet format',
        command: `dotnet format ${target} --verify-no-changes --no-restore`,
        filePattern: '**/*.{cs,csproj,sln}',
      },
      {
        name: 'dotnet build',
        command: `dotnet build ${target} --nologo --no-restore`,
        filePattern: '**/*.{cs,csproj,sln}',
      },
      {
        name: 'dotnet test',
        command: `dotnet test ${target} --nologo --no-restore`,
        filePattern: '**/*.{cs,csproj,sln}',
      },
    )
  }

  if (snapshot.existing.has('Cargo.toml')) {
    hooks.push(...cargoFamilyHooks(snapshot.contents.get('Cargo.toml')))
  }

  hooks.push(...inferPythonHooks(snapshot))
  hooks.push(...inferRubyHooks(snapshot))

  if (snapshot.existing.has('Package.swift')) {
    if (snapshot.existing.has('.swift-format')) {
      hooks.push({
        name: 'swift-format',
        command: 'swift-format lint --recursive .',
        filePattern: '**/*.swift',
      })
    }
    hooks.push({
      name: 'swift build',
      command: 'swift build --jobs 2',
      filePattern: '**/*.{swift,xcodeproj}',
    })
    hooks.push({
      name: 'swift test',
      command: 'swift test --parallel',
      filePattern: '**/*.{swift,xcodeproj}',
    })
  }

  hooks.push(...inferJvmHooks(snapshot))
  hooks.push(...inferPhpHooks(snapshot))
  hooks.push(...inferCppHooks(snapshot))

  if (snapshot.existing.has('project.godot')) {
    hooks.push({
      name: 'godot validation',
      command: 'godot --headless --editor --quit --path .',
      filePattern: '**/*.{gd,gdshader,tscn,tres,godot}',
    })
  }

  return hooks
}

function inferPackageJsonHooks(
  packageJson: PackageJson,
  packageRunner: string,
): FileChangeHook[] {
  const hooks: FileChangeHook[] = []
  const dependencies = {
    ...(packageJson.dependencies ?? {}),
    ...(packageJson.devDependencies ?? {}),
  }
  const lintScript = findScript(packageJson.scripts, ['lint'])
  const typecheckScript = findScript(packageJson.scripts, [
    'typecheck',
    'type-check',
    'check:types',
  ])

  if (lintScript) {
    hooks.push({
      name: `script:${lintScript}`,
      command: `${packageRunner} run ${shellQuote(lintScript)}`,
      filePattern: '**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
    })
  } else if ('eslint' in dependencies) {
    hooks.push({
      name: 'lint',
      command: localPackageExecutableCommand(packageRunner, 'eslint', '.'),
      filePattern: '**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
    })
  }

  if (typecheckScript) {
    hooks.push({
      name: `script:${typecheckScript}`,
      command: `${packageRunner} run ${shellQuote(typecheckScript)}`,
      filePattern: '**/*.{ts,tsx,mts,cts}',
    })
  } else if ('typescript' in dependencies) {
    const hook = {
      name: 'typecheck',
      command: localPackageExecutableCommand(packageRunner, 'tsc', '--noEmit'),
      filePattern: '**/*.{ts,tsx,mts,cts}',
    }
    hooks.push(packageRunner === 'bun' || packageRunner === 'npm' ? compilerHook(hook, 'tsc') : hook)
  }

  return hooks
}

function localPackageExecutableCommand(
  packageRunner: string,
  executable: string,
  args: string,
): string {
  switch (packageRunner) {
    case 'bun':
      return `bunx --no-install ${executable} ${args}`
    case 'pnpm':
      return `pnpm exec ${executable} ${args}`
    case 'yarn':
      return `yarn exec ${executable} ${args}`
    default:
      return `npx --no-install ${executable} ${args}`
  }
}

function inferPythonHooks(snapshot: ManifestSnapshot): FileChangeHook[] {
  const projectConfig = [
    snapshot.contents.get('pyproject.toml') ?? '',
    snapshot.contents.get('requirements.txt') ?? '',
    snapshot.contents.get('requirements-dev.txt') ?? '',
    snapshot.contents.get('tox.ini') ?? '',
  ]
    .join('\n')
    .toLowerCase()
  if (!projectConfig && !snapshot.existing.has('pyrightconfig.json')) return []

  const hooks: FileChangeHook[] = []
  if (/\bruff\b|\[tool\.ruff\]/.test(projectConfig)) {
    hooks.push({
      name: 'ruff',
      command: 'ruff check .',
      filePattern: '**/*.py',
    })
  }
  if (
    snapshot.existing.has('pyrightconfig.json') ||
    /\bpyright\b/.test(projectConfig)
  ) {
    hooks.push({ name: 'pyright', command: 'pyright', filePattern: '**/*.py' })
  } else if (/\bmypy\b|\[tool\.mypy\]/.test(projectConfig)) {
    hooks.push({ name: 'mypy', command: 'mypy .', filePattern: '**/*.py' })
  }
  if (/\bpytest\b|\[tool\.pytest/.test(projectConfig)) {
    hooks.push({
      name: 'pytest',
      command: 'python -m pytest',
      filePattern: '**/*.py',
    })
  }
  return hooks
}

function inferRubyHooks(snapshot: ManifestSnapshot): FileChangeHook[] {
  const gemfile = snapshot.contents.get('Gemfile')?.toLowerCase() ?? ''
  const hooks: FileChangeHook[] = []
  if (snapshot.existing.has('.rubocop.yml') || /\brubocop\b/.test(gemfile)) {
    hooks.push({
      name: 'rubocop',
      command: snapshot.existing.has('Gemfile')
        ? 'bundle exec rubocop'
        : 'rubocop',
      filePattern: '**/*.rb',
    })
  }
  if (/\brspec\b/.test(gemfile)) {
    hooks.push({
      name: 'rspec',
      command: 'bundle exec rspec',
      filePattern: '**/*.rb',
    })
  }
  return hooks
}

function inferJvmHooks(snapshot: ManifestSnapshot): FileChangeHook[] {
  const hasGradle =
    snapshot.existing.has('build.gradle') ||
    snapshot.existing.has('build.gradle.kts') ||
    snapshot.existing.has('settings.gradle') ||
    snapshot.existing.has('settings.gradle.kts')
  if (hasGradle) {
    const gradle = snapshot.existing.has('gradlew')
      ? './gradlew'
      : snapshot.existing.has('gradlew.bat')
        ? './gradlew.bat'
        : 'gradle'
    return [
      {
        name: 'gradle check',
        command: `${gradle} --no-daemon --console=plain --max-workers=2 check`,
        filePattern: '**/*.{java,kt,kts,gradle}',
      },
    ]
  }
  if (!snapshot.existing.has('pom.xml')) return []
  const maven = snapshot.existing.has('mvnw')
    ? './mvnw'
    : snapshot.existing.has('mvnw.cmd')
      ? './mvnw.cmd'
      : 'mvn'
  return [
    {
      name: 'maven test',
      command: `${maven} -q test`,
      filePattern: '**/*.{java,kt,kts,xml}',
    },
  ]
}

function inferPhpHooks(snapshot: ManifestSnapshot): FileChangeHook[] {
  const composer = parseJson<ComposerJson>(
    snapshot.contents.get('composer.json'),
  )
  if (!composer) return []
  const hooks: FileChangeHook[] = [
    {
      name: 'composer validate',
      command: 'composer validate --no-check-publish --no-interaction',
      filePattern: '**/composer.{json,lock}',
    },
  ]
  const script = findScript(composer.scripts, [
    'check',
    'lint',
    'analyse',
    'analyze',
    'static-analysis',
    'test',
  ])
  if (script) {
    hooks.push({
      name: `composer:${script}`,
      command: `composer run-script --no-interaction ${shellQuote(script)}`,
      filePattern: '**/*.php',
    })
    return hooks
  }

  const dependencies = {
    ...(composer.require ?? {}),
    ...(composer['require-dev'] ?? {}),
  }
  if (
    'phpstan/phpstan' in dependencies ||
    snapshot.existing.has('phpstan.neon') ||
    snapshot.existing.has('phpstan.neon.dist')
  ) {
    hooks.push({
      name: 'phpstan',
      command:
        'vendor/bin/phpstan analyse --error-format=raw --no-progress --memory-limit=1G',
      filePattern: '**/*.php',
    })
  } else if ('vimeo/psalm' in dependencies) {
    hooks.push({
      name: 'psalm',
      command: 'vendor/bin/psalm --no-progress --threads=2',
      filePattern: '**/*.php',
    })
  } else {
    hooks.push(compilerHook({
      name: 'php syntax',
      command: 'php -l',
      filePattern: '**/*.php',
      runPerFile: true,
    }, 'php-lint'))
  }
  return hooks
}

function inferCppHooks(snapshot: ManifestSnapshot): FileChangeHook[] {
  const pattern = '**/*.{c,cc,cpp,cxx,h,hh,hpp,hxx}'
  const presets = parseJson<{
    buildPresets?: Array<{ name?: unknown; hidden?: unknown }>
  }>(snapshot.contents.get('CMakePresets.json'))
  const preset = presets?.buildPresets?.find(
    (item) =>
      item.hidden !== true &&
      typeof item.name === 'string' &&
      /^[A-Za-z0-9_.-]+$/.test(item.name),
  )?.name
  if (typeof preset === 'string') {
    return [
      {
        name: 'cmake build',
        command: `cmake --build --preset ${shellQuote(preset)} --parallel 2`,
        filePattern: pattern,
      },
    ]
  }
  if (snapshot.existing.has('build/CMakeCache.txt')) {
    return [
      {
        name: 'cmake build',
        command: 'cmake --build build --parallel 2',
        filePattern: pattern,
      },
      {
        name: 'ctest',
        command: 'ctest --test-dir build --output-on-failure -j 2',
        filePattern: pattern,
      },
    ]
  }
  if (snapshot.existing.has('build/meson-private/coredata.dat')) {
    return [
      {
        name: 'meson compile',
        command: 'meson compile -C build -j 2',
        filePattern: pattern,
      },
    ]
  }
  if (snapshot.existing.has('build.ninja')) {
    return [{ name: 'ninja', command: 'ninja -j 2', filePattern: pattern }]
  }
  const makefile = snapshot.contents.get('Makefile') ?? ''
  const target = ['check', 'test', 'lint'].find((name) =>
    new RegExp(`^${name}\\s*:`, 'm').test(makefile),
  )
  return target
    ? [
        {
          name: `make ${target}`,
          command: `make -j 2 ${target}`,
          filePattern: pattern,
        },
      ]
    : []
}

// Sync reference implementation, so it deliberately takes no signal: a
// `readdirSync` walk cannot observe one, and an accepted-but-ignored parameter
// would imply cancellability this path cannot deliver.
function collectManifestSnapshot(cwd: string): ManifestSnapshot {
  const existing = new Set<string>()
  const contents = new Map<string, string>()
  for (const relativePath of KNOWN_PROJECT_PATHS) {
    const filePath = path.join(cwd, relativePath)
    try {
      const stats = fs.statSync(filePath)
      existing.add(relativePath)
      if (stats.isFile() && stats.size <= MAX_MANIFEST_BYTES) {
        contents.set(relativePath, fs.readFileSync(filePath, 'utf8'))
      }
    } catch {
      // Missing or unreadable project metadata is not an inference failure.
    }
  }
  return {
    existing,
    contents,
    dotnetTarget: findDotnetTarget(cwd),
  }
}

/**
 * Async snapshot through a caller-supplied adapter — the shape the SDK's
 * production dispatch of run_file_change_hooks uses.
 *
 * The probes are batched at HOOK_SNAPSHOT_PROBE_CONCURRENCY instead of queued as
 * one unbounded `Promise.all`: the adapter's reads are served from the same
 * libuv pool the render loop's own fs work uses, which is the reason both walks
 * in this module cap their fan-out. Results come back index-aligned and are
 * folded over KNOWN_PROJECT_PATHS in order, so `existing`/`contents` keep the
 * insertion order the sync reference implementation produces. The walk starts
 * before the probes are awaited, so a cache miss costs the slower phase rather
 * than their sum.
 */
async function collectManifestSnapshotFromFileSystem(
  cwd: string,
  fileSystem: CodebuffFileSystem,
  signal?: AbortSignal,
): Promise<ManifestSnapshot> {
  manifestSnapshotCount += 1
  const dotnetTarget = trackManifestSnapshotPhase(
    'dotnetWalk',
    findDotnetTargetInFileSystem(cwd, fileSystem, signal).catch(
      (error: unknown) => {
        // A walk FAILURE degrades to "no dotnet target", but CANCELLATION must
        // not: a walk settled by an abort has walked only a truncated prefix
        // of the tree, and resolving the snapshot normally would publish that
        // truncation into the TTL cache. Re-throw so the run observes its own
        // cancellation and the next caller re-runs the walk.
        if (signal?.aborted) throw error
        return undefined
      },
    ),
  )
  const probes = await trackManifestSnapshotPhase(
    'manifestProbes',
    mapWithConcurrency(
      KNOWN_PROJECT_PATHS,
      HOOK_SNAPSHOT_PROBE_CONCURRENCY,
      async (relativePath): Promise<ManifestProbe> => {
        const filePath = path.join(cwd, relativePath)
        try {
          const stats = await trackSnapshotProbe(
            () => fileSystem.stat(filePath),
            signal,
          )
          if (stats.isFile() && stats.size <= MAX_MANIFEST_BYTES) {
            return {
              found: true,
              contents: String(
                await trackSnapshotProbe(
                  () => fileSystem.readFile(filePath, 'utf8'),
                  signal,
                ),
              ),
            }
          }
          return { found: true }
        } catch {
          // Missing or unreadable project metadata is not an inference failure.
          // Cancellation is NOT a probe failure though: it must propagate so the
          // caller stops queueing probes and the slot counters unwind.
          throwIfAborted(signal)
          return { found: false }
        }
      },
      signal,
    ),
  )
  const existing = new Set<string>()
  const contents = new Map<string, string>()
  for (let index = 0; index < KNOWN_PROJECT_PATHS.length; index++) {
    const probe = probes[index]
    if (!probe?.found) continue
    const relativePath = KNOWN_PROJECT_PATHS[index]
    existing.add(relativePath)
    if (probe.contents !== undefined) {
      contents.set(relativePath, probe.contents)
    }
  }
  return {
    existing,
    contents,
    dotnetTarget: await dotnetTarget,
  }
}

let manifestSnapshotCount = 0
let dotnetWalkCount = 0

/**
 * Test seam: how many async manifest snapshots this module has taken. Pins the
 * hook-inference cache's "one snapshot per TTL window" baseline so a change that
 * silently re-walks on every call fails loudly instead of just getting slower.
 */
export function __getManifestSnapshotCountForTest(): number {
  return manifestSnapshotCount
}

/**
 * Test seam: how many project-tree dotnet walks this module has run. Pairs with
 * `__getManifestSnapshotCountForTest` so the cache baseline pins that a cached
 * run pays for NEITHER phase, on the adapter path the SDK's production dispatch
 * actually takes as well as the adapter-less one.
 */
export function __getDotnetWalkCountForTest(): number {
  return dotnetWalkCount
}

type ManifestProbe = { found: boolean; contents?: string }

type ManifestSnapshotPhase = 'manifestProbes' | 'dotnetWalk'
type ManifestSnapshotPhaseEvent = {
  phase: ManifestSnapshotPhase
  event: 'start' | 'settle'
}

/**
 * Retention bound for the phase log below, in events.
 *
 * The log is test observability that stays wired into the shipped snapshot, so
 * it must not keep every entry forever: one cache miss pushes a start and a
 * settle per phase, and a long CLI session takes a miss per TTL window per
 * working directory. Accumulating those for the process lifetime was pure
 * production retention for a reader that truncates the log before it reads. A
 * snapshot contributes four entries and each test resets the log before the
 * snapshot it attributes, so sixteen entries always hold a complete snapshot's
 * events in order while production retention stays O(1).
 */
const MANIFEST_SNAPSHOT_PHASE_EVENT_LIMIT = 16

const manifestSnapshotPhaseEvents: ManifestSnapshotPhaseEvent[] = []

/** Records one event, dropping the oldest once the retention bound is reached. */
function recordManifestSnapshotPhaseEvent(
  event: ManifestSnapshotPhaseEvent,
): void {
  manifestSnapshotPhaseEvents.push(event)
  if (
    manifestSnapshotPhaseEvents.length > MANIFEST_SNAPSHOT_PHASE_EVENT_LIMIT
  ) {
    manifestSnapshotPhaseEvents.shift()
  }
}

/**
 * Test seam: the manifest-probe and dotnet-walk phase start/settle log, in
 * event order, bounded to the most recent MANIFEST_SNAPSHOT_PHASE_EVENT_LIMIT
 * entries so the getter copies a fixed-size window instead of the whole session.
 * `collectManifestSnapshotAsync` documents that the walk and the probes overlap —
 * "a cache miss then costs the slower of the two phases instead of their sum" —
 * and every sibling claim in this change is pinned by an observable counter.
 * Without this log a change that re-serialised the pair would keep every
 * inferred hook list identical while silently restoring the summed latency.
 */
export function __getManifestSnapshotPhaseEventsForTest(): ManifestSnapshotPhaseEvent[] {
  return manifestSnapshotPhaseEvents.map((entry) => ({ ...entry }))
}

/**
 * Reset the phase log so a test attributes one snapshot's overlap to it, and so
 * the retained window starts at that test's own snapshot.
 */
export function __resetManifestSnapshotPhaseEventsForTest(): void {
  manifestSnapshotPhaseEvents.length = 0
}

function trackManifestSnapshotPhase<T>(
  phase: ManifestSnapshotPhase,
  work: Promise<T>,
): Promise<T> {
  recordManifestSnapshotPhaseEvent({ phase, event: 'start' })
  const settle = () => {
    recordManifestSnapshotPhaseEvent({ phase, event: 'settle' })
  }
  return work.then(
    (value) => {
      settle()
      return value
    },
    (error: unknown) => {
      settle()
      throw error
    },
  )
}

/**
 * Async twin of collectManifestSnapshot for the default run_file_change_hooks
 * path.
 *
 * The probes are batched at HOOK_SNAPSHOT_PROBE_CONCURRENCY, exactly like the
 * adapter twin above, and each stat/read is wrapped in `trackSnapshotProbe`.
 * Both inference entry points therefore share ONE fan-out bound and ONE
 * observable: an unbounded `Promise.all` here kept every result identical while
 * queueing all 36 probes (plus up to 512 KB of manifest reads) onto the libuv
 * pool the render loop's own fs work is served from, and the high-water-mark
 * baseline could not see it because the counter was wired only into the adapter
 * path. Only the COLLECTION is re-serialised: `existing`/`contents` are rebuilt
 * by walking KNOWN_PROJECT_PATHS a second time over the index-aligned results,
 * so their insertion order — the only observable they expose — still matches
 * the sync reference implementation byte for byte.
 */
async function collectManifestSnapshotAsync(
  cwd: string,
  signal?: AbortSignal,
): Promise<ManifestSnapshot> {
  manifestSnapshotCount += 1
  // The manifest probes and the dotnet walk are independent reads of the same
  // cwd, so start the walk before awaiting the probes: a cache miss then costs
  // the slower of the two phases instead of their sum. The catch keeps a walk
  // failure from surfacing as an unhandled rejection while the probes run, and
  // both phases are logged so that overlap is regression-checked rather than
  // only asserted in prose.
  //
  // `signal` is threaded into BOTH phases. Hook inference is driven by an agent
  // run that can be aborted between Enter presses, so a cancelled snapshot must
  // stop issuing readdir/stat/read calls against the shared pool instead of
  // holding the processes' filesystem slots for a caller that is gone. The
  // `.catch` absorbs a walk FAILURE only; cancellation is re-thrown inside it,
  // so an abort landing mid-walk can never resolve the snapshot with a
  // truncated target list that the caller-side cache would then serve.
  const dotnetTarget = trackManifestSnapshotPhase(
    'dotnetWalk',
    findDotnetTargetAsync(cwd, signal).catch((error: unknown) => {
      // See the adapter twin above: a walk failure degrades to "no dotnet
      // target", but a walk settled by CANCELLATION has only a truncated
      // prefix of the candidate list and must not be mistaken for one.
      if (signal?.aborted) throw error
      return undefined
    }),
  )
  const probes = await trackManifestSnapshotPhase(
    'manifestProbes',
    mapWithConcurrency(
      KNOWN_PROJECT_PATHS,
      HOOK_SNAPSHOT_PROBE_CONCURRENCY,
      async (relativePath): Promise<ManifestProbe> => {
        const filePath = path.join(cwd, relativePath)
        try {
          const stats = await trackSnapshotProbe(() => stat(filePath), signal)
          if (stats.isFile() && stats.size <= MAX_MANIFEST_BYTES) {
            return {
              found: true,
              contents: await trackSnapshotProbe(
                () => readFile(filePath, 'utf8'),
                signal,
              ),
            }
          }
          return { found: true }
        } catch {
          // Missing or unreadable project metadata is not an inference failure.
          // Cancellation is NOT a probe failure though: it must propagate so the
          // caller stops queueing probes and the slot counters unwind.
          throwIfAborted(signal)
          return { found: false }
        }
      },
      signal,
    ),
  )
  const existing = new Set<string>()
  const contents = new Map<string, string>()
  for (let index = 0; index < KNOWN_PROJECT_PATHS.length; index++) {
    const probe = probes[index]
    if (!probe?.found) continue
    const relativePath = KNOWN_PROJECT_PATHS[index]
    existing.add(relativePath)
    if (probe.contents !== undefined) {
      contents.set(relativePath, probe.contents)
    }
  }
  return {
    existing,
    contents,
    dotnetTarget: await dotnetTarget,
  }
}

// Sync twin: like `collectManifestSnapshot` above, no signal — a
// `readdirSync` loop runs to completion on the calling thread and cannot
// observe one.
function findDotnetTarget(cwd: string): string | undefined {
  const candidates: string[] = []
  const budget = { remaining: MAX_PROJECT_SCAN_ENTRIES }
  const visit = (directory: string, depth: number): void => {
    if (depth > MAX_PROJECT_SCAN_DEPTH || budget.remaining <= 0) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (--budget.remaining < 0) return
      const entryPath = path.join(directory, entry.name)
      if (entry.isFile() && /\.(?:sln|csproj)$/.test(entry.name)) {
        candidates.push(toPosixPath(path.relative(cwd, entryPath)))
      } else if (
        entry.isDirectory() &&
        !PROJECT_SCAN_EXCLUDED_DIRS.has(entry.name)
      ) {
        visit(entryPath, depth + 1)
      }
    }
  }
  visit(cwd, 0)
  return preferDotnetTarget(candidates)
}

/**
 * Adapter twin of `findDotnetTargetAsync`: same entry budget, depth ceiling,
 * excluded directories, candidate ordering, and level-parallel traversal, so it
 * selects the same target.
 *
 * This used to be a depth-first walk that awaited one `stat` per directory entry
 * in turn, so a cache miss could cost up to MAX_PROJECT_SCAN_ENTRIES serial
 * syscall round trips on the libuv pool the render loop's own fs work shares.
 * Directories at the current depth are now listed in one bounded batch and then
 * their entries are stat'd in one bounded batch (an adapter's `readdir` returns
 * names, so the stat is a separate call the node walk gets from
 * `withFileTypes`). Both passes run at HOOK_SNAPSHOT_PROBE_CONCURRENCY, and
 * entries are consumed in sorted directory-then-name order so the shared entry
 * budget is spent deterministically. The listing batch is ALSO trimmed to the
 * entries the budget can still charge before it is dispatched, so a level
 * larger than the remaining budget never readdir's directories whose names the
 * budget would immediately discard — the same rule the node twin below applies.
 */
async function findDotnetTargetInFileSystem(
  cwd: string,
  fileSystem: CodebuffFileSystem,
  signal?: AbortSignal,
): Promise<string | undefined> {
  dotnetWalkCount += 1
  const candidates: string[] = []
  let remaining = MAX_PROJECT_SCAN_ENTRIES
  let level: string[] = [cwd]
  for (let depth = 0; depth <= MAX_PROJECT_SCAN_DEPTH; depth++) {
    // Same batch-boundary cancellation rule as the node twin: a cancelled
    // snapshot stops issuing readdirs and stats instead of walking the budget.
    throwIfAborted(signal)
    if (level.length === 0 || remaining <= 0) break
    // Charge before fetching. Every directory this level lists was itself an
    // entry charged against the budget, so a level can never need more listings
    // than the budget still has room for; a monorepo level of thousands of
    // directories therefore stops being readdir'ed at the budget instead of
    // materialising a name list per directory and discarding nearly all of
    // them. `remaining` is re-checked by the loop condition above for the next
    // level, so a level whose entries the budget would discard is never
    // fetched at all.
    const batch = level.length > remaining ? level.slice(0, remaining) : level
    const listings = await mapWithConcurrency(
      batch,
      HOOK_SNAPSHOT_PROBE_CONCURRENCY,
      async (directory) => {
        try {
          const names = (
            (await trackSnapshotProbe(
              () => fileSystem.readdir(directory),
              signal,
            )) as string[]
          ).slice()
          names.sort((left, right) => left.localeCompare(right))
          return { directory, names }
        } catch {
          // A cancelled listing is not a missing directory: propagate.
          throwIfAborted(signal)
          return { directory, names: [] as string[] }
        }
      },
      signal,
    )
    // One flat pass over this level's entries, not a batch per directory: a
    // per-directory stat batch nested inside the listing batch would multiply
    // the fan-out past the stated width.
    const entryPaths: string[] = []
    for (const { directory, names } of listings) {
      for (const name of names) {
        if (remaining <= 0) break
        remaining -= 1
        entryPaths.push(path.join(directory, name))
      }
      if (remaining <= 0) break
    }
    const stats = await mapWithConcurrency(
      entryPaths,
      HOOK_SNAPSHOT_PROBE_CONCURRENCY,
      async (entryPath) => {
        try {
          const value = await trackSnapshotProbe(
            () => fileSystem.stat(entryPath),
            signal,
          )
          return {
            entryPath,
            isFile: value.isFile(),
            isDirectory: value.isDirectory(),
          }
        } catch {
          // A cancelled stat is not an unusable entry: propagate.
          throwIfAborted(signal)
          return undefined
        }
      },
      signal,
    )
    const nextLevel: string[] = []
    for (const entry of stats) {
      if (!entry) continue
      const name = path.basename(entry.entryPath)
      if (entry.isFile && /\.(?:sln|csproj)$/.test(name)) {
        candidates.push(toPosixPath(path.relative(cwd, entry.entryPath)))
      } else if (entry.isDirectory && !PROJECT_SCAN_EXCLUDED_DIRS.has(name)) {
        nextLevel.push(entry.entryPath)
      }
    }
    level = nextLevel
  }
  return preferDotnetTarget(candidates)
}

/**
 * Async twin of findDotnetTarget: same entry budget, depth ceiling, excluded
 * directories, and name ordering, so the chosen target matches the sync walk.
 *
 * The walk is breadth-first BY LEVEL: directories at the current depth are read
 * in concurrent batches, so the cache-miss cost is a fraction of one syscall
 * round trip per directory (up to MAX_PROJECT_SCAN_ENTRIES serial round trips
 * issued from the same pool that serves the render loop).
 *
 * The fan-out is capped at DOTNET_WALK_READDIR_CONCURRENCY listings in flight
 * because a level can hold thousands of directories: queueing them all at once
 * saturates libuv's 4-thread pool (starving the render loop's own fs work) and
 * materialises a Dirent array per directory. A batch's listings are consumed
 * before the next batch is issued, and no further readdir starts once the entry
 * budget is spent, so a listing the budget would discard is never fetched.
 * Entries and directories are visited in sorted, level order and the shared
 * budget is consumed in that same order, so the walk stays deterministic.
 */
const DOTNET_WALK_READDIR_CONCURRENCY = 8

async function findDotnetTargetAsync(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  dotnetWalkCount += 1
  const candidates: string[] = []
  let remaining = MAX_PROJECT_SCAN_ENTRIES
  let level: string[] = [cwd]
  for (let depth = 0; depth <= MAX_PROJECT_SCAN_DEPTH; depth++) {
    // Cancellation is checked at the batch boundary, before any readdir for this
    // level is issued: a snapshot whose run was aborted must stop queueing
    // filesystem work instead of walking up to MAX_PROJECT_SCAN_ENTRIES
    // directories for a caller that no longer exists.
    throwIfAborted(signal)
    if (level.length === 0 || remaining <= 0) break
    const nextLevel: string[] = []
    for (
      let offset = 0;
      offset < level.length;
      offset += DOTNET_WALK_READDIR_CONCURRENCY
    ) {
      // Budget spent on an earlier batch: skip the remaining readdirs.
      if (remaining <= 0) return preferDotnetTarget(candidates)
      throwIfAborted(signal)
      const batch = level.slice(
        offset,
        offset + DOTNET_WALK_READDIR_CONCURRENCY,
      )
      const listings = await Promise.all(
        batch.map(async (directory) => {
          try {
            const entries = await withFilesystemSlot(
              () => readdir(directory, { withFileTypes: true }),
              signal,
            )
            entries.sort((left, right) => left.name.localeCompare(right.name))
            return { directory, entries }
          } catch {
            // A cancelled listing is not a missing directory: propagate so the
            // batch stops instead of returning an empty listing and continuing.
            throwIfAborted(signal)
            return { directory, entries: [] as fs.Dirent[] }
          }
        }),
      )
      for (const { directory, entries } of listings) {
        for (const entry of entries) {
          if (remaining <= 0) return preferDotnetTarget(candidates)
          remaining -= 1
          const entryPath = path.join(directory, entry.name)
          if (entry.isFile() && /\.(?:sln|csproj)$/.test(entry.name)) {
            candidates.push(toPosixPath(path.relative(cwd, entryPath)))
          } else if (
            entry.isDirectory() &&
            !PROJECT_SCAN_EXCLUDED_DIRS.has(entry.name)
          ) {
            nextLevel.push(entryPath)
          }
        }
      }
    }
    level = nextLevel
  }
  return preferDotnetTarget(candidates)
}

function preferDotnetTarget(candidates: string[]): string | undefined {
  // Path-sorted so selection is deterministic no matter which walk order
  // produced the candidates (depth-first sync walk vs level-parallel async
  // walk), keeping both implementations in agreement.
  const sorted = [...candidates].sort((left, right) =>
    left.localeCompare(right),
  )
  return (
    sorted.find((candidate) => candidate.endsWith('.sln')) ??
    sorted.find((candidate) => candidate.endsWith('.csproj'))
  )
}

function detectPackageRunner(snapshot: ManifestSnapshot): string {
  const packageJson = parseJson<PackageJson>(
    snapshot.contents.get('package.json'),
  )
  if (typeof packageJson?.packageManager === 'string') {
    const manager = packageJson.packageManager.split('@')[0]
    if (['bun', 'npm', 'pnpm', 'yarn'].includes(manager)) return manager
  }
  if (snapshot.existing.has('bun.lock') || snapshot.existing.has('bun.lockb')) {
    return 'bun'
  }
  if (snapshot.existing.has('pnpm-lock.yaml')) return 'pnpm'
  if (snapshot.existing.has('yarn.lock')) return 'yarn'
  return 'npm'
}

function findScript(
  scripts: Record<string, unknown> | undefined,
  candidates: string[],
): string | undefined {
  return candidates.find(
    (candidate) =>
      typeof scripts?.[candidate] === 'string' &&
      (scripts[candidate] as string).trim().length > 0,
  )
}

function parseJson<T>(value: string | undefined): T | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined
    }
    return parsed as T
  } catch {
    return undefined
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/')
}

type RunCommand = typeof runTerminalCommand
type HookRecord = CodebuffToolOutput<'run_file_change_hooks'>[number]['value'][number]

type HookWork = {
  outputs: readonly string[]
  signal?: AbortSignal
  getRefusal: () => Refusal | undefined
  run: () => Promise<HookRecord>
}

type QueuedHook = HookWork & {
  finish: (result: PromiseSettledResult<HookRecord>) => void
  cancel: () => void
}

// One pool per SDK process. Separate calls checking the same worktree must
// not bypass each other's reservations or multiply the execution cap.
const pendingHooks: QueuedHook[] = []
const activeHooks = new Set<QueuedHook>()

function hookOutputsOverlap(left: readonly string[], right: readonly string[]): boolean {
  const prefix = (key: string) => key.endsWith(path.sep) ? key : key + path.sep
  return left.some(a => right.some(b => a === b || a.startsWith(prefix(b)) || b.startsWith(prefix(a))))
}

function hookOutputIsBlocked(hook: HookWork, blockers: Iterable<HookWork>): boolean {
  for (const other of blockers) {
    if (hookOutputsOverlap(hook.outputs, other.outputs)) return true
  }
  return false
}

function dispatchQueuedHooks(): void {
  const earlierBlocked: QueuedHook[] = []
  for (let i = 0; i < pendingHooks.length && activeHooks.size < MAX_ACTIVE_FILE_CHANGE_HOOKS;) {
    const hook = pendingHooks[i]!
    if (hookOutputIsBlocked(hook, activeHooks) || hookOutputIsBlocked(hook, earlierBlocked)) {
      // Even a waiting hook reserves FIFO order for its outputs, but it
      // must not consume capacity or block an unrelated hook behind it.
      earlierBlocked.push(hook)
      i++
      continue
    }
    pendingHooks.splice(i, 1)
    hook.signal?.removeEventListener('abort', hook.cancel)
    activeHooks.add(hook)
    void Promise.resolve().then(hook.run).then(
      value => finish({ status: 'fulfilled', value }),
      reason => finish({ status: 'rejected', reason }),
    )
    function finish(result: PromiseSettledResult<HookRecord>): void {
      // A cancelled or failing runner still holds its slot until it settles.
      activeHooks.delete(hook)
      hook.finish(result)
      dispatchQueuedHooks()
    }
  }
}

function enqueueHook(input: HookWork): Promise<PromiseSettledResult<HookRecord>> {
  return new Promise(resolve => {
    const entry: QueuedHook = { ...input, finish: resolve, cancel: () => {
      const index = pendingHooks.indexOf(entry)
      if (index === -1) return
      pendingHooks.splice(index, 1)
      input.signal?.removeEventListener('abort', entry.cancel)
      resolve({ status: 'rejected', reason: new ExecutionRefusalError(input.getRefusal() ??
        executionRefusal('cancelled', 'Queued hook was cancelled')) })
      dispatchQueuedHooks()
    } }
    const refusal = input.getRefusal()
    if (refusal) {
      resolve({ status: 'rejected', reason: new ExecutionRefusalError(refusal) })
      return
    }
    if (pendingHooks.length >= MAX_PENDING_FILE_CHANGE_HOOKS && (
      activeHooks.size >= MAX_ACTIVE_FILE_CHANGE_HOOKS ||
      hookOutputIsBlocked(entry, activeHooks) || hookOutputIsBlocked(entry, pendingHooks)
    )) {
      resolve({ status: 'rejected', reason: new ExecutionRefusalError(
        executionRefusal('unavailable', 'The file-change hook queue is full.'),
      ) })
      return
    }
    pendingHooks.push(entry)
    input.signal?.addEventListener('abort', entry.cancel, { once: true })
    dispatchQueuedHooks()
  })
}

function normalizeSharedOutputs(cwd: string, outputs: readonly string[]): string[] {
  const foldCase = process.platform === 'win32' || process.platform === 'darwin'
  return [...new Set(outputs.map(output => {
    const absolute = path.resolve(cwd, output.replaceAll('\\', '/'))
    return foldCase ? absolute.toLowerCase() : absolute
  }))]
}

/** Shared by the raw terminal projection and targeted validation, before schema stripping. */
export function hasHookExitEvidence(value: Record<string, unknown>, cwd: string): value is Record<string, unknown> & { exitCode: number } {
  const code = value.exitCode
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code < 0) return false
  if (value.startingCwd !== undefined && (typeof value.startingCwd !== 'string' ||
    !path.isAbsolute(value.startingCwd) || path.relative(cwd, value.startingCwd) !== '')) return false
  if (['errorMessage', 'executionRefusal', 'executionSignal', 'backgroundProcessStatus', 'processId',
    'jobId', 'logError', 'validationStatus', 'diagnosticStatus'].some(key => value[key] !== undefined) ||
    ['timedOut', 'spawnFailed', 'permissionDenied', 'safetyPreflightFailed'].some(key => value[key] !== undefined && value[key] !== false) ||
    (value.status !== undefined && value.status !== (code === 0 ? 'passed' : 'failed')) ||
    (value.success !== undefined && value.success !== (code === 0)) ||
    (value.executionWaitStatusSource !== undefined && !['direct-target', 'native-target-wait', 'bwrap-target-exit'].some(source => source === value.executionWaitStatusSource)) ||
    (value.logPersisted !== undefined && value.logPersisted !== true) ||
    (value.logComplete !== undefined && value.logComplete !== true)) return false
  if (value.logPersisted === true && (value.logComplete !== true ||
    typeof value.fullLogPath !== 'string' || !value.fullLogPath || typeof value.logBytes !== 'number' ||
    !Number.isSafeInteger(value.logBytes) || value.logBytes <= 0)) return false
  if (value.processCleanup !== undefined) {
    const cleanup = processCleanupSchema.safeParse(value.processCleanup)
    if (!cleanup.success || cleanup.data.status !== 'complete' || cleanup.data.trigger !== 'normal-leader-exit' ||
      !cleanup.data.satisfiesSelectedTier || !cleanup.data.output.complete) return false
  }
  return true
}

function hookExecutionStatus(value: Record<string, unknown>, cwd: string): TerminalExecutionStatus {
  const refusal = executionRefusalSchema.safeParse(value.executionRefusal)
  const cleanup = value.processCleanup as { status?: unknown; satisfiesSelectedTier?: unknown; trigger?: unknown; output?: { complete?: unknown } } | null | undefined
  const legacyKind = cleanup != null && (cleanup.status !== 'complete' || cleanup.satisfiesSelectedTier === false)
    ? 'cleanup-uncertain'
    : value.timedOut === true ? 'timed-out'
    : refusal.success && refusal.data.reason === 'cancelled' ? 'cancelled'
    : value.spawnFailed === true ? 'failed-to-start'
    : value.permissionDenied === true || value.safetyPreflightFailed === true ? 'refused'
    : refusal.success ? terminalRefusalKind(refusal.data.reason)
    : cleanup?.trigger === 'output-limit' ? 'output-limit'
    : value.logPersisted === false || value.logError !== undefined ? 'log-failed'
    : cleanup?.output?.complete === false || value.logComplete === false ? 'missing'
    : value.executionSignal !== undefined ? 'signalled'
    : value.backgroundProcessStatus === 'running' && typeof value.jobId === 'string' ? 'background-started'
    : 'legacy-unclassified'
  // Do not infer exits or failure categories from free-form stdout/stderr.
  const exitCode = legacyKind === 'legacy-unclassified' && hasHookExitEvidence(value, cwd) ? value.exitCode : undefined
  if (value.executionStatus !== undefined) {
    const status = terminalExecutionStatusSchema.safeParse(value.executionStatus)
    if (!status.success || (status.data.kind === 'exited' && status.data.exitCode !== exitCode)) {
      return { version: 1, kind: 'malformed' }
    }
    return status.data
  }
  return exitCode !== undefined
    ? { version: 1, kind: 'exited', exitCode, source: 'legacy-exit-code' }
    : { version: 1, kind: legacyKind }
}

const CARGO_METADATA_COMMAND = 'cargo metadata --no-deps --offline --format-version 1'
const MAX_CARGO_METADATA_BYTES = 512_000

async function readCargoManifest(manifestPath: string) {
  try {
    const physical = await realpath(manifestPath)
    const handle = await fs.promises.open(manifestPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || info.size > BigInt(MAX_MANIFEST_BYTES)) return undefined
      const bytes = Buffer.alloc(Number(info.size) + 1)
      let bytesRead = 0
      while (bytesRead < bytes.length) {
        const result = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead)
        if (!result.bytesRead) break
        bytesRead += result.bytesRead
      }
      const after = await handle.stat({ bigint: true })
      if (bytesRead !== Number(info.size) || after.dev !== info.dev || after.ino !== info.ino ||
          after.size !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs ||
          await realpath(manifestPath) !== physical) return undefined
      return { physical, bytes: bytes.subarray(0, bytesRead), dev: info.dev, ino: info.ino }
    } finally { await handle.close() }
  } catch { return undefined }
}

// Only observe host-selected paths, never arbitrary output text. Missing files,
// aliases, replacements and budget overflow retain diagnostics without provenance.
async function captureDiagnosticFiles(
  project: string, files: readonly string[], owner: CargoHookOwner | undefined, signal?: AbortSignal,
) {
  const paths = new Set(files)
  if (paths.size > 64) paths.clear()
  if (owner) {
    // Record possible workspace manifests *before* metadata selects the ancestor.
    let dir = owner.canonicalRoot
    while (dir !== project && dir !== path.dirname(dir)) {
      dir = path.dirname(dir)
      paths.add(toPosixPath(path.relative(project, path.join(dir, 'Cargo.toml'))))
    }
  }
  const observe = (absolute: string) => withFilesystemSlot(async () => {
    const info = await lstat(absolute, { bigint: true })
    if (!info.isFile() || info.nlink !== 1n || await realpath(absolute) !== absolute) return undefined
    const parent = await lstat(path.dirname(absolute), { bigint: true })
    return [parent.dev, parent.ino, info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':')
  }, signal).catch(() => undefined)
  const before = new Map<string, string>()
  for (const file of paths) {
    throwIfAborted(signal)
    if (file.length > 1024 || /[\\:\x00-\x1f\x7f<>]/.test(file) ||
        file.split('/').some(part => !part || part === '.' || part === '..')) continue
    const generation = await observe(path.join(project, file))
    if (generation) before.set(file, generation)
  }
  return async (workspace?: string) => {
    const sources = new Map<string, string>()
    for (const [file, generation] of before) {
      throwIfAborted(signal)
      const absolute = path.join(project, file)
      if (await observe(absolute) !== generation) continue
      if (owner && workspace && workspace !== owner.canonicalRoot && file.endsWith('.rs')) {
        const spelling = path.relative(workspace, absolute)
        let ambiguous = false
        for (const base of new Set([owner.canonicalRoot, project])) {
          if (base === workspace) continue
          try { await withFilesystemSlot(() => lstat(path.join(base, spelling)), signal); ambiguous = true }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ambiguous = true }
        }
        if (ambiguous) continue
      }
      sources.set(file, absolute)
    }
    if (workspace && owner && workspace !== owner.canonicalRoot &&
        !sources.has(toPosixPath(path.relative(project, path.join(workspace, 'Cargo.toml'))))) sources.clear()
    return sources
  }
}

async function cargoMetadataOrigin(
  out: unknown, executionRoot: string, manifestPath: string, project: string,
): Promise<DiagnosticPathContext['cargoOrigin']> {
  if (!Array.isArray(out) || out.length !== 1 || out[0]?.type !== 'json') return undefined
  const value = out[0].value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const refusal = executionRefusalSchema.safeParse(value.executionRefusal)
  if (refusal.success) throw new ExecutionRefusalError(refusal.data)
  const status = hookExecutionStatus(value, executionRoot)
  if (['cancelled', 'refused', 'timed-out'].includes(status.kind))
    throw new ExecutionRefusalError(executionRefusal(
      status.kind === 'cancelled' ? 'cancelled' : status.kind === 'timed-out' ? 'deadline-exhausted' : 'denied',
      'Cargo origin metadata execution was refused or stopped.',
    ))
  // Require typed confirmed exit, not a synthetic exitCode-only legacy receipt.
  if (value.command !== CARGO_METADATA_COMMAND || value.startingCwd !== executionRoot || value.executionStatus?.kind !== 'exited' ||
      value.executionStatus.source !== 'host' ||
      status.kind !== 'exited' || status.exitCode !== 0 ||
      !terminalCommandOutputSchema.safeParse(value).success ||
      typeof value.stdout !== 'string' || Buffer.byteLength(value.stdout) > MAX_CARGO_METADATA_BYTES) return undefined
  let data: unknown
  try { data = JSON.parse(value.stdout) } catch { return undefined }
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  if (!record(data) || typeof data.workspace_root !== 'string' ||
      !Array.isArray(data.packages) || !data.packages.length || data.packages.length > 64 ||
      !Array.isArray(data.workspace_members) || data.workspace_members.length !== data.packages.length) return undefined
  const workspaceRoot = data.workspace_root
  const within = (root: string, file: string) => file === root || file.startsWith(`${root}${path.sep}`)
  const projectRelativePath = (root: string, file: string) => {
    const relative = path.relative(root, file).replace(/\\/g, '/')
    return relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative) &&
      !/[\\:\u0000-\u001f\u007f<>]/.test(relative) &&
      relative.split('/').every(part => part && part !== '.' && part !== '..')
  }
  if (!within(project, workspaceRoot) || !within(workspaceRoot, executionRoot) ||
      await realpath(workspaceRoot).catch(() => undefined) !== workspaceRoot) return undefined
  const members = new Set(data.workspace_members)
  const manifests = new Set<string>()
  const targetPaths: string[] = []
  let packageId: string | undefined
  let targets = 0
  for (const pkg of data.packages) {
    if (!record(pkg) || typeof pkg.id !== 'string' || !pkg.id || !members.delete(pkg.id) ||
        typeof pkg.manifest_path !== 'string' || path.basename(pkg.manifest_path) !== 'Cargo.toml' ||
        !within(workspaceRoot, pkg.manifest_path) || manifests.has(pkg.manifest_path) ||
        !Array.isArray(pkg.targets) || !pkg.targets.length || (targets += pkg.targets.length) > 200 ||
        await realpath(pkg.manifest_path).catch(() => undefined) !== pkg.manifest_path) return undefined
    manifests.add(pkg.manifest_path)
    const selected = pkg.manifest_path === manifestPath
    if (selected) packageId = pkg.id
    const root = path.dirname(pkg.manifest_path)
    for (const target of pkg.targets) {
      if (!record(target) || typeof target.src_path !== 'string') return undefined
      const source = target.src_path
      // `path.relative` uses the native separator. Normalize the resulting
      // project-relative spelling before applying the path safety checks so a
      // Windows Cargo response is admitted under the same rules as POSIX.
      if (!within(root, source) || !projectRelativePath(root, source) ||
          await realpath(source).catch(() => undefined) !== source) return undefined
      if (selected) targetPaths.push(source)
      else if (within(executionRoot, source) && !within(executionRoot, root)) return undefined
    }
  }
  if (!packageId || members.size || !targetPaths.length) return undefined
  return { executionRoot, workspaceRoot, manifestPath, packageId, targetPaths }
}

function projectHookTerminalResult(
  out: unknown,
  command: string,
  hookName: string,
  context: {
    executionRoot: string
    projectRoot: string
    projectRootIdentity?: DiagnosticRootIdentity
    cargoOrigin?: DiagnosticPathContext['cargoOrigin']
    compilerOrigin?: CompilerOrigin
    boundCompiler: boolean
    configuredCommandHash: string
    validationRoot?: string
    validationRootIdentity?: DiagnosticRootIdentity
  },
): HookRecord {
  const parts = Array.isArray(out) ? out : []
  const part = parts[0]
  if (!part || part.type !== 'json' || !part.value || typeof part.value !== 'object' ||
      Array.isArray(part.value) || parts.length !== 1) {
    return { command, hookName, errorMessage: `Hook "${hookName}" produced no valid terminal receipt.`,
      executionStatus: { version: 1, kind: part ? 'malformed' : 'missing' } }
  }
  const value = part.value as Record<string, unknown>
  const executionStatus: TerminalExecutionStatus = value.command === undefined || value.command === command
    ? hookExecutionStatus(value, context.executionRoot) : { version: 1, kind: 'malformed' }
  const receipt = terminalCommandOutputSchema.safeParse({
    ...value, command, executionStatus,
    ...(executionStatus.kind !== 'exited' && typeof value.errorMessage !== 'string'
      ? { errorMessage: `Hook "${hookName}" has no confirmed exit (${executionStatus.kind}).` }
      : {}),
  })
  if (!receipt.success) return {
    command, hookName, errorMessage: `Hook "${hookName}" produced a malformed terminal receipt.`,
    executionStatus: { version: 1, kind: 'malformed' },
  }
  const stdout = typeof value.stdout === 'string' ? value.stdout : ''
  const stderr = typeof value.stderr === 'string' ? value.stderr : ''
  const confirmed = value.command === command && value.startingCwd === context.executionRoot &&
    executionStatus.kind === 'exited' && executionStatus.source === 'host' && executionStatus.exitCode !== 0
  const pathContext: DiagnosticPathContext | undefined = context.projectRootIdentity &&
    (!context.boundCompiler || (confirmed && (context.cargoOrigin || context.compilerOrigin)))
    ? {
        projectRoot: context.projectRoot,
        projectRootIdentity: context.projectRootIdentity,
        ...(context.cargoOrigin ? { cargoOrigin: context.cargoOrigin } : {}),
        ...(context.compilerOrigin ? { compilerOrigin: context.compilerOrigin } : {}),
      }
    : undefined
  const diagnostics = parseLanguageDiagnostics({
    command,
    cwd: context.executionRoot,
    stdout,
    stderr,
    ...(pathContext ? { pathContext } : {}),
  })
  return {
    ...receipt.data,
    stdout: truncateOutput(stdout),
    stderr: truncateOutput(stderr),
    hookName,
    configuredCommandHash: context.configuredCommandHash,
    ...(context.validationRoot ? { validationRoot: context.validationRoot } : {}),
    ...(context.validationRootIdentity ? { validationRootIdentity: context.validationRootIdentity } : {}),
    ...(diagnostics.length > 0 && { diagnostics }),
  }
}

/**
 * Opt-in diagnostic-delta preflight flag. Unset/empty/'0'/'false'/'no'/'off'
 * means OFF; any other value enables it. When OFF the delta block inside
 * runFileChangeHooks is skipped entirely, leaving the default hook behavior
 * byte-identical. Truthy-set semantics match the repo's other OPENBUFF_* flags.
 */
export const DIAGNOSTIC_PREFLIGHT_FLAG = 'OPENBUFF_DIAGNOSTIC_PREFLIGHT'

export function isDiagnosticPreflightEnabled(
  env: Readonly<Record<string, string | undefined>> = {},
): boolean {
  const raw = env[DIAGNOSTIC_PREFLIGHT_FLAG]
  if (raw === undefined) return false
  const normalized = raw.trim().toLowerCase()
  return (
    normalized !== '' &&
    normalized !== '0' &&
    normalized !== 'false' &&
    normalized !== 'no' &&
    normalized !== 'off'
  )
}

/**
 * Injected delta-preflight seam. Hooks observe already-changed files, so they
 * cannot reconstruct the pre-edit baseline themselves; the caller that owns
 * before/after (the mutation-broker path) supplies this. Kept injected so the
 * default hook path stays byte-identical and the broker is never touched here.
 */
function completeDiagnosticCapture(
  capture: DiagnosticCapture | undefined,
): boolean {
  return Boolean(
    capture &&
    capture.coverage.status === 'complete' &&
    capture.commands.length > 0 &&
    capture.commands.every(
      (command) =>
        command.status === 'completed' &&
        command.coverageStatus === 'complete' &&
        !command.outputTruncated,
    ),
  )
}

export type DiagnosticDeltaHook = (params: {
  files: string[]
  cwd: string
  env?: Record<string, string | undefined>
  signal?: AbortSignal
  executionContext?: ExecutionAdapterContext
}) => Promise<DiagnosticDeltaPreflightResult | undefined>

/**
 * Run the configured file-change hooks (typecheck/lint/test) for a set of
 * changed files — the verification gate's executor. Returns one result per
 * hook (the terminal output plus a hookName), matching run_file_change_hooks'
 * output schema. `hooks` and `runCommand` are injectable for testing.
 */
export async function runFileChangeHooks(params: {
  files: string[]
  cwd: string
  env?: Record<string, string | undefined>
  hooks?: FileChangeHook[]
  runCommand?: RunCommand
  signal?: AbortSignal
  fileSystem?: CodebuffFileSystem
  /**
   * Opt-in diagnostic-delta preflight (requires OPENBUFF_DIAGNOSTIC_PREFLIGHT).
   * Injected so the caller owns the pre/post-edit baseline; omitted by default.
   */
  diagnosticDelta?: DiagnosticDeltaHook
  executionContext?: ExecutionAdapterContext
  capturedConfiguration?: CapturedHookConfiguration
  /** Captured host flag; child environment cannot select diagnostic policy. */
  diagnosticPreflightEnabled?: boolean
  /** Targeted validation's captured checkout, checked again at the execution boundary. */
  assertCheckout?: () => Promise<void>
  sharedOutputRoot?: string
  /** Keep targeted inference from reusing a different checkout/snapshot's manifest cache. */
  inferenceScope?: string
  terminalShell?: Parameters<typeof runTerminalCommand>[0]['terminalShell']
  getTerminalLaunchMetadata?: Parameters<typeof runTerminalCommand>[0]['getTerminalLaunchMetadata']
}): Promise<CodebuffToolOutput<'run_file_change_hooks'>> {
  params = {
    ...params,
    terminalShell: params.terminalShell ? {
      executable: params.terminalShell.executable, args: [...params.terminalShell.args],
    } : undefined,
  }
  const files = [...params.files]
  const cwd = params.cwd
  const env = params.env ? { ...params.env } : undefined
  const hostSignal = params.executionContext?.signal
  const signal = params.signal && hostSignal && params.signal !== hostSignal
    ? AbortSignal.any([params.signal, hostSignal])
    : params.signal ?? hostSignal
  throwIfAborted(signal)
  // Copy the hook view before the first await. Root retains the frozen source
  // snapshot; no later ambient load or mutation can change this invocation.
  const captured = params.capturedConfiguration
  const configuredHooks = captured?.fileChangeHooks.map(captureFileChangeHook)
  const explicitHooks = params.hooks?.map(captureFileChangeHook)
  if (explicitHooks === undefined && captured === undefined) {
    return [{
      type: 'json',
      value: [{
        validationStatus: 'hooks_unavailable',
        errorMessage: 'Captured file-change hook configuration is unavailable.',
        executionRefusal: {
          ok: false,
          reason: 'unavailable',
          cause: 'Captured file-change hook configuration is unavailable.',
        },
      }],
    }] as CodebuffToolOutput<'run_file_change_hooks'>
  }
  // Register known local caps before inference or any per-hook preflight.
  // Retries under this same action keep the original memoized expiry.
  const configuredContexts = new Map<FileChangeHook, Result<ExecutionAdapterContext>>()
  for (const [index, hook] of (explicitHooks ?? configuredHooks ?? []).entries()) {
    const limit = executionLimitSeconds(hook.timeoutSeconds ?? HOOK_DEFAULT_TIMEOUT_SECONDS)
    configuredContexts.set(hook, limit.ok
      ? deriveExecutionContext(params.executionContext, `configured-hook:${index}`, limit.value)
      : limit)
  }
  const inferredLimit = executionLimitSeconds(HOOK_DEFAULT_TIMEOUT_SECONDS)
  const inferredContext = captured?.autoFileChangeHooks === true && explicitHooks === undefined
    ? inferredLimit.ok ? deriveExecutionContext(params.executionContext, 'inferred-hooks-preflight', inferredLimit.value) : inferredLimit
    : undefined
  if (inferredContext && !inferredContext.ok) {
    return [{ type: 'json', value: [{
      validationStatus: 'hooks_unavailable', errorMessage: inferredContext.cause,
      executionRefusal: inferredContext,
    }] }] as CodebuffToolOutput<'run_file_change_hooks'>
  }
  const inferenceHostSignal = inferredContext?.ok ? inferredContext.value.signal : hostSignal
  const inferenceSignal = params.signal && inferenceHostSignal && params.signal !== inferenceHostSignal
    ? AbortSignal.any([params.signal, inferenceHostSignal])
    : params.signal ?? inferenceHostSignal
  let ownershipRefusal: Refusal | undefined
  const hooks =
    explicitHooks ??
    (await (async () => {
      // The captured host opt-in permits validation commands selected from
      // manifests, including project scripts. Terminal admission still applies.
      if (captured!.autoFileChangeHooks !== true) return configuredHooks!
      await params.assertCheckout?.()
      // Inference threads the caller's signal: hook inference is driven by an
      // agent run that can be aborted, and a cancelled run must stop issuing
      // snapshot filesystem probes instead of holding the shared pool's slots.
      let inferred = await inferFileChangeHooksCached(cwd, params.fileSystem, inferenceSignal, params.inferenceScope)
      if (files.some(file => file.endsWith('.rs'))) {
        try {
          const owners = await discoverCargoHookOwners({ cwd, files, fileSystem: params.fileSystem, signal: inferenceSignal })
          inferred = [
            ...inferred.filter(hook => !inferredCargoFamily.has(hook)),
            ...owners.flatMap(owner => cargoFamilyHooks(owner.manifest, owner)),
          ]
        } catch (error) {
          throwIfAborted(inferenceSignal)
          ownershipRefusal = executionRefusal('unavailable', error instanceof Error ? error.message : 'Cargo ownership could not be established.')
          return []
        }
      }
      return mergeFileChangeHooks(inferred, configuredHooks!)
    })())
  throwIfAborted(signal)
  if (ownershipRefusal) return [{ type: 'json', value: [{
    validationStatus: 'hooks_unavailable', errorMessage: ownershipRefusal.cause,
    executionRefusal: ownershipRefusal,
  }] }] as CodebuffToolOutput<'run_file_change_hooks'>
  const matching = selectMatchingHooks(hooks, files)
  if (hooks.length === 0) {
    return [
      {
        type: 'json',
        value: [
          {
            validationStatus: 'no_hooks_configured',
            message: 'No configured file-change hooks ran.',
            changedFiles: files,
          },
        ],
      },
    ] as CodebuffToolOutput<'run_file_change_hooks'>
  }
  if (matching.length === 0) {
    return [
      {
        type: 'json',
        value: [
          {
            validationStatus: 'hooks_skipped',
            message:
              'Configured file-change hooks were skipped because none matched the changed files.',
            configuredHookCount: hooks.length,
            changedFiles: files,
          },
        ],
      },
    ] as CodebuffToolOutput<'run_file_change_hooks'>
  }

  const run = params.runCommand ?? runTerminalCommand
  let sharedOutputRoot = params.sharedOutputRoot

  // Finish preparing the entire batch before registering any queued work.
  // Effects start under their captured contexts, and receipts stay ordered.
  const prepared = matching.map((hook, index): PromiseSettledResult<HookRecord> | HookWork => {
    const hookName = hook.name ?? hook.command
    const commandIdentity = createHash('sha256').update(hook.command).digest('hex')
    const configured = configuredContexts.has(hook)
    const context = configuredContexts.get(hook) ?? deriveExecutionContext(
      inferredContext?.ok ? inferredContext.value : params.executionContext,
      `inferred-hook:${index}`,
      { kind: 'unbounded' },
    )
    if (!context.ok) return { status: 'rejected', reason: new ExecutionRefusalError(context) }
    const hookCwd = hook.root ? path.resolve(cwd, hook.root) : cwd
    const hookCommand = buildHookCommand(hook, files, cwd, hookCwd)
    if ('errorMessage' in hookCommand) return {
      status: 'fulfilled', value: {
        command: hook.command, hookName, configuredCommandHash: commandIdentity,
        errorMessage: `Hook "${hookName}" was not run: ${hookCommand.errorMessage}`,
        executionStatus: { version: 1, kind: 'refused' },
      },
    }
    const sharedOutputs = fileChangeHookSharedOutputsSchema.safeParse(hook.sharedOutputs === undefined ? [] : hook.sharedOutputs)
    if (!sharedOutputs.success) return {
      status: 'rejected', reason: new ExecutionRefusalError(executionRefusal('invalid-context', 'Invalid shared output declaration.')),
    }
    if (sharedOutputs.data.length > 0 && sharedOutputRoot === undefined) {
      // One root lookup only for matching, valid declarations. Targeted
      // validation already captured it. Path aliases of the same checkout
      // must not split reservations between targeted and ordinary hook calls.
      try { sharedOutputRoot = fs.realpathSync.native(cwd) }
      catch { sharedOutputRoot = path.resolve(cwd) }
    }
    const hookSignal = context.value.signal
    const queueSignal = signal && hookSignal && signal !== hookSignal ? AbortSignal.any([signal, hookSignal])
      : signal ?? hookSignal
    const getRefusal = () => hookSignal?.aborted && hookSignal.reason === queueSignal?.reason ? refusalForSignal(hookSignal)
      : signal?.aborted ? refusalForSignal(signal) : undefined
    return {
      outputs: normalizeSharedOutputs(sharedOutputRoot ?? cwd, sharedOutputs.data),
      signal: queueSignal,
      getRefusal,
      run: async () => {
        // A granted slot may be cancelled before the runner starts, or while
        // it rechecks the captured checkout. Neither can renew the deadline.
        const assertActive = () => {
          const refusal = getRefusal()
          if (refusal) throw new ExecutionRefusalError(refusal)
        }
        assertActive()
        if (params.assertCheckout) {
          await params.assertCheckout()
          assertActive()
        }
        const owner = inferredCargoOwners.get(hook)
        const project = observeProjectRoot(cwd)
        const root = hook.root === undefined ? undefined : await observeHookRoot(cwd, hook.root)
        const assertOwner = async () => {
          if (!owner) return
          try {
            await owner.assertCurrent()
            if (params.fileSystem) for (const missing of owner.absentManifests) {
              try { await lstat(missing) }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
                throw error
              }
              throw new Error('The execution filesystem contains a nearer Cargo manifest.')
            }
          }
          catch (error) {
            assertActive()
            throw new ExecutionRefusalError(executionRefusal('stale-authority', error instanceof Error ? error.message : 'Inferred Cargo ownership changed.'))
          }
          const actual = root ?? project
          if (!actual || actual.target !== owner.canonicalRoot || String(actual.dev) !== owner.rootIdentity.dev ||
              String(actual.ino) !== owner.rootIdentity.ino) {
            throw new ExecutionRefusalError(executionRefusal('stale-authority', 'Inferred Cargo root no longer agrees with the execution filesystem.'))
          }
        }
        await assertOwner()
        assertActive()
        const executionRoot = root?.target ?? project?.target ?? cwd
        const assertRoots = async () => {
          await assertOwner()
          if (inferredManifest !== undefined) {
            assertActive()
            await params.assertCheckout?.()
          }
          if (root && hook.root !== undefined) {
            const after = await observeHookRoot(cwd, hook.root)
            if (root.target !== after.target || root.dev !== after.dev || root.ino !== after.ino)
              throw new ExecutionRefusalError(executionRefusal('stale-authority', 'Validation root changed while the check was running.'))
          }
          if (project) {
            const after = observeProjectRoot(cwd)
            if (!after || project.target !== after.target || project.dev !== after.dev || project.ino !== after.ino)
              throw new ExecutionRefusalError(executionRefusal('stale-authority', 'Project root changed while the check was running.'))
          }
          if (inferredManifest !== undefined) assertActive()
        }
        const manifestPath = path.join(executionRoot, 'Cargo.toml')
        const inferredManifest = inferredCargoHooks.get(hook) ?? owner?.manifest
        const manifest = inferredManifest === undefined ? undefined : await readCargoManifest(manifestPath)
        if (owner && (!manifest || manifest.physical !== manifestPath || String(manifest.dev) !== owner.manifestIdentity.dev ||
            String(manifest.ino) !== owner.manifestIdentity.ino)) {
          throw new ExecutionRefusalError(executionRefusal('stale-authority', 'Inferred Cargo manifest no longer agrees with the execution filesystem.'))
        }
        if (manifest && manifest.bytes.toString('utf8') !== inferredManifest)
          throw new ExecutionRefusalError(executionRefusal('stale-authority', 'Inferred Cargo manifest changed.'))
        const assertOrigin = async () => {
          await assertRoots()
          if (manifest) {
            const after = await readCargoManifest(manifestPath)
            if (!after || after.physical !== manifest.physical || after.dev !== manifest.dev ||
                after.ino !== manifest.ino || !after.bytes.equals(manifest.bytes))
              throw new ExecutionRefusalError(executionRefusal('stale-authority', 'Cargo manifest changed while establishing diagnostic origin.'))
          }
        }
        // Metadata uses the exact same admitted runner/context, without renewing
        // a parent deadline. Its receipt is never emitted as validation evidence.
        const compiler = inferredCompilers.get(hook)
        const clippy = inferredCargoHooks.has(hook)
        const observeSources = project && (compiler || (clippy && owner)) &&
          (!params.fileSystem || hasHostProcessFileSystem(params.fileSystem))
          ? await captureDiagnosticFiles(project.target, owner?.files ?? files.filter(file =>
              compiler === 'tsc' ? /\.[cm]?tsx?$/.test(file) :
                file.endsWith('.php') && hookCommand.command === `php -l ${shellQuote(file)}`), owner, queueSignal)
          : undefined
        assertActive()
        let cargoOrigin: DiagnosticPathContext['cargoOrigin']
        if (manifest && manifest.physical === manifestPath && clippy) {
          await assertOrigin()
          try {
            const metadata = await run({
              command: CARGO_METADATA_COMMAND, process_type: 'SYNC', cwd: executionRoot,
              projectRoot: project?.target ?? cwd,
              timeout_seconds: hook.timeoutSeconds ?? HOOK_DEFAULT_TIMEOUT_SECONDS,
              env, signal: run === runTerminalCommand ? params.signal : queueSignal,
              executionContext: context.value, executionFamily: 'configured-hook',
              executionBranchId: 'hook.inferred-opt-in.cargo-origin',
              terminalShell: params.terminalShell,
              getTerminalLaunchMetadata: params.getTerminalLaunchMetadata,
            })
            cargoOrigin = await cargoMetadataOrigin(metadata, executionRoot, manifestPath, project?.target ?? cwd)
          } catch (error) {
            if (isExecutionRefusalError(error)) throw error
            // Unsupported/unavailable metadata is display-only, not hook success.
          }
          await assertOrigin()
        }
        if (manifest) await assertOrigin()
        const out = await run({
          command: hookCommand.command,
          process_type: 'SYNC',
          cwd: executionRoot,
          projectRoot: project?.target ?? cwd,
          timeout_seconds: hook.timeoutSeconds ?? HOOK_DEFAULT_TIMEOUT_SECONDS,
          env,
          // The terminal adapter joins its own host signal and caller signal
          // separately; injected runners need the composed hook-local signal.
          signal: run === runTerminalCommand ? params.signal : queueSignal,
          executionContext: context.value,
          executionFamily: 'configured-hook',
          executionBranchId: `hook.${configured ? 'configured' : 'inferred-opt-in'}.${hook.runPerFile ? 'per-file' : 'project'}`,
          terminalShell: params.terminalShell,
          getTerminalLaunchMetadata: params.getTerminalLaunchMetadata,
        })
        const sources = await observeSources?.(cargoOrigin?.workspaceRoot)
        await assertOrigin()
        const result = projectHookTerminalResult(out, hookCommand.command, hookName, {
          executionRoot,
          boundCompiler: inferredCargoFamily.has(hook) || !!compiler,
          ...(cargoOrigin && sources ? { cargoOrigin: { ...cargoOrigin, sources } } : {}),
          ...(compiler && sources ? { compilerOrigin: { kind: compiler, command: hookCommand.command, sources } } : {}),
          projectRoot: project?.target ?? cwd,
          ...(project ? { projectRootIdentity: diagnosticRootIdentity(project) } : {}),
          configuredCommandHash: commandIdentity,
          ...(hook.root ? { validationRoot: hook.root } : {}),
          ...(root ? { validationRootIdentity: diagnosticRootIdentity(root) } : {}),
        })
        const stopped = getRefusal()
        // A runner returning a stale success after its deadline has settled
        // but did not validate within that deadline. Preserve typed cleanup.
        if (stopped && !('executionRefusal' in result && result.executionRefusal)) throw new ExecutionRefusalError(stopped)
        return result
      },
    }
  })
  const scheduled = prepared.map(hook => 'status' in hook ? hook : enqueueHook(hook))
  const settled = await Promise.all(scheduled)

  // The queue dropped unstarted work and joined every started runner. Keep
  // run cancellation distinct from an individual hook's failure or timeout.
  throwIfAborted(signal)

  const results = settled.map((s, i): HookRecord => {
    const hook = matching[i]!
    const scope = {
      configuredCommandHash: createHash('sha256').update(hook.command).digest('hex'),
      ...(hook.root !== undefined ? { validationRoot: hook.root } : {}),
      ...(hook.contractGroup ? { contractGroup: hook.contractGroup } : {}),
    }
    if (s.status === 'fulfilled') return { ...s.value, ...scope }
    const command = matching[i].command
    const hookName = matching[i].name ?? command
    const refusal = isExecutionRefusalError(s.reason) ? s.reason.refusal : undefined
    return {
      ...scope,
      command, hookName,
      errorMessage: `Hook "${hookName}" failed to run: ${
        refusal?.cause ?? (s.reason instanceof Error ? s.reason.message : String(s.reason))
      }`,
      executionStatus: { version: 1, kind: refusal ? terminalRefusalKind(refusal.reason) : 'missing' },
      ...(refusal ? { executionRefusal: refusal } : {}),
      ...(refusal?.reason === 'deadline-exhausted' ? { timedOut: true } : {}),
      ...(refusal?.reason === 'denied' ? { permissionDenied: true } : {}),
    }
  })

  // Opt-in diagnostic-delta preflight. When the flag is unset/empty this block
  // is skipped entirely, and when no injector is supplied it is also a no-op,
  // so the default hook behavior is byte-identical. Hooks observe
  // already-changed files, so the injected `diagnosticDelta` owns the
  // before/after baseline (the mutation-broker path); the broker is untouched.
  //
  // P3 audit note — this delta block sits AFTER the early returns for
  // `hooks.length === 0` and `matching.length === 0`, so the preflight only
  // runs when at least one hook matches the changed files: it is part of the
  // hook gate, not an independent check. A repository with no matching hooks
  // (or none configured) gets NO preflight result — no
  // diagnostic_delta_passed/rejected entry — even when the flag is on.
  // A selected but refused/malformed check is not permission to run a
  // different process-backed diagnostic adapter. Keep no-check paths inert.
  if (params.diagnosticPreflightEnabled === true && params.diagnosticDelta &&
    results.some(row => 'executionStatus' in row && row.executionStatus?.kind === 'exited')) {
    let preflight: DiagnosticDeltaPreflightResult | undefined
    try {
      if (params.assertCheckout) await params.assertCheckout()
      throwIfAborted(signal)
      // Keep missing/unsupported languages visible in the capture coverage.
      preflight = await params.diagnosticDelta({
        files,
        cwd,
        env,
        signal,
        executionContext: params.executionContext,
      })
    } catch (error) {
      preflight = isExecutionRefusalError(error) ? {
        rejected: false,
        diagnosticStatus: error.refusal.reason === 'cancelled' ? 'cancelled'
          : error.refusal.reason === 'unavailable' ? 'unavailable' : 'failed',
        executionRefusal: error.refusal,
      } : undefined
    }
    let diagnosticStatus =
      preflight?.diagnosticStatus ??
      (preflight?.rejected
        ? 'new_errors'
        : signal?.aborted
          ? 'cancelled'
          : 'unknown')
    if (diagnosticStatus === 'passed') {
      const observation = preflight?.observations
      if (
        !completeDiagnosticCapture(observation?.after) ||
        (observation?.basis === 'before_after' &&
          !completeDiagnosticCapture(observation.before)) ||
        !observation ||
        observation.basis === 'unknown' ||
        (observation.basis === 'current_only' &&
          observation.after!.diagnostics.some(
            (entry) => entry.severity === 'error',
          ))
      )
        diagnosticStatus = 'unknown'
    }
    results.push({
      hookName: 'diagnostic-delta',
      validationStatus: `diagnostic_delta_${diagnosticStatus === 'new_errors' ? 'rejected' : diagnosticStatus}`,
      diagnosticStatus,
      observations: preflight?.observations ?? {
        basis: 'unknown',
        reason: 'missing_observation',
      },
      ...(preflight?.executionRefusal ? { executionRefusal: preflight.executionRefusal } : {}),
      ...(preflight?.rejected
        ? { newDiagnostics: preflight.newDiagnostics, fixIts: preflight.fixIts }
        : {}),
    })
  }

  throwIfAborted(signal)
  return [{ type: 'json', value: results }]
}

function buildHookCommand(
  hook: FileChangeHook,
  files: string[],
  cwd: string,
  hookCwd = cwd,
): { command: string } | { errorMessage: string } {
  if (!hook.runPerFile) return { command: hook.command }
  const matchingFiles = hook.filePattern
    ? micromatch(files, hook.filePattern)
    : files
  const safeFiles = matchingFiles.flatMap((file) => {
    const absolute = path.resolve(cwd, file)
    const relative = path.relative(hookCwd, absolute)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      return []
    }
    return [toPosixPath(relative)]
  })
  if (safeFiles.length === 0) return { errorMessage: 'no safe files matched' }
  if (safeFiles.length > MAX_PER_FILE_HOOK_FILES) {
    return {
      errorMessage: `matched ${safeFiles.length} files, exceeding the ${MAX_PER_FILE_HOOK_FILES}-file safety limit`,
    }
  }
  return {
    command: safeFiles
      .map((file) => `${hook.command} ${shellQuote(file)}`)
      .join(' && '),
  }
}

function truncateOutput(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.length > MAX_HOOK_OUTPUT_CHARS
    ? value.slice(0, MAX_HOOK_OUTPUT_CHARS) + '\n…[truncated]'
    : value
}
