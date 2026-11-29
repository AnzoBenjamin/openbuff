import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { getConfigDir } from './credentials'
import { getSystemProcessEnv } from './env'
import {
  getCapturedProviderConfig,
  loadHostConfigSnapshot,
} from './host-config'
import { getProjectTrustOverride, PROJECT_TRUST_ENV_VAR } from './project-trust'
import {
  OPENBUFF_TRUST_ANCESTOR_CONFIG_ENV_VAR,
  PROVIDER_CONFIG_ENV_VAR,
  loadProviderConfigForHost,
  providerConfigFileSchema,
} from './provider-config'

import type { HostConfigurationInputs } from './host-config'
import type {
  ConfigReadFs,
  LoadedProviderConfig,
  ProviderConfigFileInput,
} from './provider-config'

export type ProviderConfigEditScope = 'global' | 'project' | 'explicit'
export type ProviderConfigEditTarget = Readonly<{
  scope: ProviderConfigEditScope
  path: string
}>
/** Paths address object keys, not array offsets. Unset removes a declaration, not its inherited value. */
export type ProviderConfigPatch = readonly (
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }
)[]

type EditContext = { cwd?: string; env?: NodeJS.ProcessEnv }
type PatchOptions = EditContext & {
  scope: ProviderConfigEditScope
  patch: ProviderConfigPatch
}
type EditResult = ProviderConfigEditTarget & {
  /** Selected document revision. Pass the preview revision as `expectedRevision`. */
  revision: string
  changed: boolean
  /** Effective config, not the selected document. May reflect inherited or trust-gated settings. */
  loaded: LoadedProviderConfig
  warnings: readonly string[]
}
export type ProviderConfigPatchPreview = EditResult & {
  verification: 'preview'
}
export type ProviderConfigPatchResult = EditResult & {
  verification: 'verified' | 'unavailable'
}

const MAX_BYTES = 1_048_576
const MAX_DEPTH = 48
const MAX_PATCH_OPS = 256
const INCLUDE_KEYS = ['extends', 'include', 'includes']
const LOCK_SUFFIX = '.openbuff-edit.lock'
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0
const DIR = fs.constants.O_DIRECTORY ?? 0

type Document = Record<string, unknown>
type Observed = { bytes?: Buffer; revision: string }
const empty = (): Document => Object.create(null)
const code = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException).code
const stat = (file: string): fs.BigIntStats | undefined => {
  try {
    return fs.lstatSync(file, { bigint: true })
  } catch (error) {
    if (code(error) !== 'ENOENT') throw error
    return undefined
  }
}
const identity = (s: fs.BigIntStats) => `${s.dev}:${s.ino}`
const version = (s: fs.BigIntStats) =>
  `${identity(s)}:${s.mode}:${s.uid}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
const currentUid = () => process.getuid?.()
const isObject = (value: unknown): value is Document =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const label = (file: string) => JSON.stringify(file)

function context(options: EditContext) {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const env = options.env ?? getSystemProcessEnv()
  const globalDir = path.resolve(
    cwd,
    getConfigDir({
      OPENBUFF_CONFIG_DIR: env.OPENBUFF_CONFIG_DIR,
      XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      APPDATA: env.APPDATA,
    }),
  )
  const selector = env[PROVIDER_CONFIG_ENV_VAR]
  const explicit = selector ? path.resolve(cwd, selector) : undefined
  if (
    [cwd, globalDir, explicit].some(
      (file) =>
        file &&
        (file.includes('\0') ||
          file.length > 4096 ||
          (process.platform === 'win32' &&
            file.slice(path.parse(file).root.length).includes(':'))),
    )
  ) {
    throw new Error('Invalid provider configuration path')
  }
  return { cwd, env, globalDir, explicit }
}

type Context = ReturnType<typeof context>

function targets({
  cwd,
  globalDir,
  explicit,
}: Context): readonly ProviderConfigEditTarget[] {
  if (explicit) return [{ scope: 'explicit', path: explicit }]
  const canonical = path.join(globalDir, 'openbuff.json')
  const legacy = path.join(globalDir, 'provider-config.json')
  const global = !stat(canonical) && stat(legacy) ? legacy : canonical
  const project = path.join(cwd, 'openbuff.json')
  if (global === project) return [{ scope: 'global', path: global }]
  return [
    { scope: 'global', path: global },
    { scope: 'project', path: project },
  ]
}

/** Lists the editable owner layers. Fragment discovery does not grant write authority. */
export function getProviderConfigEditTargets(
  options: EditContext = {},
): readonly ProviderConfigEditTarget[] {
  return targets(context(options))
}

function sensitivePath(file: string): boolean {
  const normalized =
    process.platform === 'win32'
      ? file
          .split(/[\\/]/)
          .map((part) => part.replace(/[ .]+$/, ''))
          .join('/')
      : file
  return isMandatorySensitiveReadPath(normalized)
}

function select(
  ctx: Context,
  scope: ProviderConfigEditScope,
): ProviderConfigEditTarget {
  const target = targets(ctx).find((entry) => entry.scope === scope)
  if (!target)
    throw new Error(
      ctx.explicit
        ? `Provider configuration is pinned by ${PROVIDER_CONFIG_ENV_VAR}; only scope 'explicit' can be edited`
        : `Provider configuration edit scope '${scope}' is not active`,
    )
  if (
    target.scope === 'explicit' &&
    (sensitivePath(target.path) ||
      /^(?:project-trust\.json|mcp\.json|\.env(?:\..*)?)$/i.test(
        path.basename(target.path).replace(/[ .]+$/, ''),
      ))
  ) {
    throw new Error(
      `Refusing to edit a reserved file as provider configuration: ${label(target.path)}`,
    )
  }
  return target
}

function unsafe(file: string, reason: string): never {
  throw new Error(
    `Unsafe provider configuration target ${label(file)}: ${reason}`,
  )
}

/** Reject symlinks on every component, not just the file being replaced. */
function inspectDirectories(
  directory: string,
  create: boolean,
): fs.BigIntStats | undefined {
  const root = path.parse(directory).root
  let current = root
  let entry = stat(root)!
  const uid = currentUid()
  for (const part of path
    .relative(root, directory)
    .split(path.sep)
    .filter(Boolean)) {
    current = path.join(current, part)
    let next = stat(current)
    if (!next) {
      if (!create) return undefined
      try {
        fs.mkdirSync(current, { mode: 0o700 })
      } catch (error) {
        if (code(error) !== 'EEXIST') throw error
      }
      next = stat(current)
    }
    if (!next?.isDirectory() || next.isSymbolicLink())
      unsafe(current, 'expected a real directory, not a symlink')
    const isParent = current === directory
    if (
      uid !== undefined &&
      next.uid !== BigInt(uid) &&
      (isParent || next.uid !== 0n)
    ) {
      unsafe(
        current,
        'directory is not owned by the current user or a trusted system owner',
      )
    }
    if (
      uid !== undefined &&
      (next.mode & 0o022n) !== 0n &&
      (isParent || (next.mode & 0o1000n) === 0n)
    ) {
      unsafe(current, 'directory is writable by other users')
    }
    entry = next
  }
  if (
    uid !== undefined &&
    (entry.uid !== BigInt(uid) || (entry.mode & 0o300n) !== 0o300n)
  ) {
    unsafe(
      directory,
      'owning directory is not writable and searchable by the current user',
    )
  }
  return entry
}

function readBounded(file: string, opened: fs.BigIntStats, fd: number): Buffer {
  if (opened.size > BigInt(MAX_BYTES))
    throw new Error(
      `Provider configuration exceeds the byte limit: ${label(file)}`,
    )
  const bytes = Buffer.alloc(Number(opened.size) + 1)
  let read = 0
  while (read < bytes.length) {
    const n = fs.readSync(fd, bytes, read, bytes.length - read, read)
    if (!n) break
    read += n
  }
  if (
    read !== Number(opened.size) ||
    version(opened) !== version(fs.fstatSync(fd, { bigint: true }))
  ) {
    throw new Error(
      `Provider configuration changed while reading ${label(file)}; preview again`,
    )
  }
  return bytes.subarray(0, read)
}

function observe(file: string, location = file): Observed {
  const entry = stat(location)
  const hash = createHash('sha256').update(file).update('\0')
  if (!entry) return { revision: hash.update('absent').digest('hex') }
  if (!entry.isFile() || entry.nlink !== 1n)
    unsafe(
      file,
      'expected a regular file, not a symlink, hard link, or directory',
    )
  const uid = currentUid()
  if (
    uid !== undefined &&
    (entry.uid !== BigInt(uid) ||
      (entry.mode & 0o422n) !== 0o400n ||
      (entry.mode & 0o200n) === 0n)
  ) {
    unsafe(file, 'file must be owner-writable and not writable by other users')
  }
  const fd = fs.openSync(location, fs.constants.O_RDONLY | NO_FOLLOW | NONBLOCK)
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (version(entry) !== version(opened))
      throw new Error(
        `Provider configuration changed while opening ${label(file)}; preview again`,
      )
    const bytes = readBounded(file, opened, fd)
    return {
      bytes,
      revision: hash
        .update(version(opened))
        .update('\0')
        .update(bytes)
        .digest('hex'),
    }
  } finally {
    fs.closeSync(fd)
  }
}

function safeKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= 2048 &&
    !/[\x00-\x1f\x7f]/.test(key) &&
    !['__proto__', 'prototype', 'constructor', '.', '..'].includes(key)
  )
}

/** Copy only JSON data, never run value getters or JSON hooks. Bound depth, size and duplicate references. */
function copyJson(
  value: unknown,
  budget: { left: number },
  depth = 0,
  omitUndefined = false,
): unknown {
  if (--budget.left < 0 || depth > MAX_DEPTH)
    throw new Error('Provider configuration JSON is too large or deeply nested')
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value
  if (typeof value === 'string') {
    budget.left -= Buffer.byteLength(value)
    if (budget.left < 0)
      throw new Error('Provider configuration JSON exceeds the byte limit')
    return value
  }
  if (Array.isArray(value)) {
    if (value.length > budget.left)
      throw new Error('Provider configuration JSON exceeds the item limit')
    return Array.from({ length: value.length }, (_, index) => {
      const entry = Object.getOwnPropertyDescriptor(value, index)
      if (!entry || !('value' in entry))
        throw new Error(
          'Provider configuration requires JSON data without getters or sparse arrays',
        )
      return copyJson(entry.value, budget, depth + 1, omitUndefined)
    })
  }
  if (
    !isObject(value) ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(value))
  ) {
    throw new Error('Provider configuration requires JSON data')
  }
  const result = empty()
  for (const key of Object.keys(value)) {
    if (!safeKey(key))
      throw new Error('Unsafe provider configuration object key')
    const entry = Object.getOwnPropertyDescriptor(value, key)!
    if (!('value' in entry))
      throw new Error(
        'Provider configuration requires JSON data without getters',
      )
    if (omitUndefined && entry.value === undefined) continue
    budget.left -= Buffer.byteLength(key)
    result[key] = copyJson(entry.value, budget, depth + 1, omitUndefined)
  }
  return result
}

function parseDocument(bytes: Buffer | undefined, file: string): Document {
  if (!bytes) return empty()
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    )
    if (!isObject(parsed)) throw new Error()
    return copyJson(parsed, { left: MAX_BYTES }) as Document
  } catch {
    throw new Error(
      `Invalid or unsafe provider configuration document at ${label(file)}`,
    )
  }
}

function validateDocument(document: Document, file: string) {
  const result = providerConfigFileSchema.safeParse(document)
  if (!result.success)
    throw new Error(
      `Invalid provider configuration at ${label(file)} (${result.error.issues.length} invalid setting(s))`,
    )
  return result.data
}

function applyOperations(document: Document, patch: ProviderConfigPatch) {
  if (!Array.isArray(patch) || patch.length > MAX_PATCH_OPS)
    throw new Error('Provider config patch exceeds the operation limit')
  const budget = { left: MAX_BYTES }
  for (const operation of patch) {
    if (
      !operation ||
      !['set', 'unset'].includes(operation.op) ||
      !Array.isArray(operation.path) ||
      operation.path.length === 0 ||
      operation.path.length > MAX_DEPTH ||
      !Array.from(operation.path).every(safeKey) ||
      INCLUDE_KEYS.includes(operation.path[0])
    ) {
      throw new Error(
        'Unsafe provider config patch path or operation; include declarations cannot be edited here',
      )
    }
    if (operation.op === 'set') {
      const entry = Object.getOwnPropertyDescriptor(operation, 'value')
      if (!entry || !('value' in entry))
        throw new Error('A provider config set requires a JSON value')
    }
    let parent = document
    const keys = [...operation.path]
    const key = keys.pop()!
    let missing = false
    for (const segment of keys) {
      if (!Object.hasOwn(parent, segment)) {
        if (operation.op === 'unset') {
          missing = true
          break
        }
        parent[segment] = empty()
      }
      const child = parent[segment]
      if (!isObject(child)) {
        if (operation.op === 'unset') {
          missing = true
          break
        }
        throw new Error('Provider config patch paths can only traverse objects')
      }
      parent = child
    }
    if (missing) continue
    if (operation.op === 'set')
      parent[key] = copyJson(operation.value, budget, keys.length + 1)
    else delete parent[key]
  }
}

function serialize(document: Document): Buffer {
  const output = Buffer.from(JSON.stringify(document, null, 2) + '\n')
  if (output.length > MAX_BYTES)
    throw new Error('Edited provider configuration exceeds the byte limit')
  return output
}

/** Bounded read-only port, optionally projecting the single selected document. */
function configReader(file: string, proposed?: Buffer): ConfigReadFs {
  let bytesLeft = 12 * MAX_BYTES
  let operationsLeft = 2048
  function count() {
    if (--operationsLeft < 0)
      throw new Error('Provider configuration exceeds the read graph limit')
  }
  const overlay = (name: string) => proposed !== undefined && file === name
  return {
    stat: (name) => {
      count()
      if (overlay(name))
        return { kind: 'file', size: proposed!.length, revision: 'preview' }
      const state = fs.statSync(name, { bigint: true })
      return {
        kind: state.isFile()
          ? 'file'
          : state.isDirectory()
            ? 'directory'
            : 'other',
        size: Number(state.size),
        revision: version(state),
      }
    },
    realpath: (name) => {
      count()
      return overlay(name) ? name : fs.realpathSync(name)
    },
    readDirectory: (name) => {
      count()
      const directory = fs.opendirSync(name)
      try {
        const names: string[] = []
        let entry: fs.Dirent | null
        while ((entry = directory.readSync())) {
          count()
          names.push(entry.name)
        }
        return names
      } finally {
        directory.closeSync()
      }
    },
    readFile: (name) => {
      count()
      // Resolve even observations which the host reads by lexical name (e.g. trust store).
      const location = overlay(name) ? name : fs.realpathSync(name)
      if (sensitivePath(name) || sensitivePath(location)) {
        throw new Error(
          'Refusing to read a sensitive file as provider configuration',
        )
      }
      const data = overlay(location)
        ? proposed!
        : (() => {
            const fd = fs.openSync(
              location,
              fs.constants.O_RDONLY | NO_FOLLOW | NONBLOCK,
            )
            try {
              const opened = fs.fstatSync(fd, { bigint: true })
              if (!opened.isFile() || opened.nlink !== 1n)
                throw new Error(
                  `Provider configuration input is not a single-link regular file: ${label(name)}`,
                )
              return readBounded(name, opened, fd)
            } finally {
              fs.closeSync(fd)
            }
          })()
      bytesLeft -= data.length
      if (bytesLeft < 0)
        throw new Error(
          'Provider configuration exceeds the aggregate byte limit',
        )
      return data
    },
  }
}

function loadEffective(
  ctx: Context,
  file: string,
  proposed?: Buffer,
): LoadedProviderConfig {
  const override =
    getProjectTrustOverride(ctx.cwd, { rootGrantOnly: true }) ??
    (ctx.env[PROJECT_TRUST_ENV_VAR] === '1' ? 'trusted' : undefined)
  const inputs: HostConfigurationInputs = {
    environment: {}, // The host read uses only selection/trust inputs, never credentials.
    platform: process.platform,
    invocationCwd: ctx.cwd,
    projectRoot: ctx.cwd,
    home: { kind: 'path', path: os.homedir() },
    globals: { kind: 'directory', path: ctx.globalDir },
    selection: ctx.explicit
      ? { kind: 'explicit', path: ctx.explicit, required: true }
      : { kind: 'discover' },
    trust: {
      ancestorConfig: ctx.env[OPENBUFF_TRUST_ANCESTOR_CONFIG_ENV_VAR] === '1',
      projectReadableRoots:
        ctx.env.OPENBUFF_TRUST_PROJECT_READABLE_ROOTS === '1',
      ...(override ? { projectConfig: override } : {}),
    },
  }
  const snapshot = loadHostConfigSnapshot({
    inputs,
    fs: configReader(file, proposed),
  })
  if (snapshot.status === 'unavailable') {
    throw new Error(
      `Cannot verify effective provider configuration for ${label(file)}; check the selected configuration and its includes.`,
    )
  }
  // Expose the same plain-data shape as the compatibility loader. The host
  // snapshot's frozen null-prototype maps are an implementation detail.
  return structuredClone(getCapturedProviderConfig(snapshot.snapshot))
}

function at(value: unknown, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (!isObject(value) || !Object.hasOwn(value, key)) return undefined
    value = value[key]
  }
  return value
}

function normalizedPath(keys: readonly string[]): readonly string[] {
  const [root, key, field] = keys
  if (root === 'provider') return ['providers', ...keys.slice(1)]
  if (root === 'defaultModel' || root === 'visionModel') {
    if (key === 'model') return [root]
    if (key === 'reasoningEffort')
      return [root.replace('Model', 'ReasoningEffort')]
  }
  if (root === 'agents' || root === 'modes') {
    if (field === 'model') return [root, key]
    if (field === 'reasoningEffort')
      return [
        root === 'agents' ? 'agentReasoningEfforts' : 'modeReasoningEfforts',
        key,
      ]
  }
  return keys
}

function warningsFor(
  config: LoadedProviderConfig,
  local: LoadedProviderConfig['config'],
  patch: ProviderConfigPatch,
): string[] {
  const warnings = new Set<string>()
  for (const operation of patch) {
    const keys = normalizedPath(operation.path)
    const wanted = at(local, keys)
    const effective = at(config.config, keys)
    const name = JSON.stringify(operation.path)
    if (
      operation.op === 'set' &&
      wanted !== undefined &&
      !isDeepStrictEqual(wanted, effective)
    ) {
      warnings.add(
        `Setting ${name} is shadowed, merged with another layer, or withheld by trust; check the effective configuration and its sources.`,
      )
    } else if (operation.op === 'unset' && effective !== undefined) {
      warnings.add(
        `Setting ${name} still has an inherited, alternate, or default value after removing the local declaration.`,
      )
    }
  }
  return [...warnings]
}

function plan(
  ctx: Context,
  target: ProviderConfigEditTarget,
  before: Observed,
  patch: ProviderConfigPatch,
) {
  const original = parseDocument(before.bytes, target.path)
  const raw = copyJson(original, { left: MAX_BYTES }) as Document
  applyOperations(raw, patch)
  const local = validateDocument(raw, target.path)
  const changed = !isDeepStrictEqual(original, raw)
  const bytes = changed ? serialize(raw) : (before.bytes ?? Buffer.alloc(0))
  const loaded = loadEffective(ctx, target.path, changed ? bytes : undefined)
  return { bytes, changed, local, loaded }
}

export function previewProviderConfigPatch(
  options: PatchOptions,
): ProviderConfigPatchPreview {
  const ctx = context(options)
  const target = select(ctx, options.scope)
  inspectDirectories(path.dirname(target.path), false)
  const before = observe(target.path)
  const { changed, local, loaded } = plan(ctx, target, before, options.patch)
  return {
    ...target,
    revision: before.revision,
    changed,
    loaded,
    warnings: warningsFor(loaded, local, options.patch),
    verification: 'preview',
  }
}

function withLock<T>(
  file: string,
  operation: (target: {
    file: string
    install: (bytes: Buffer, revision: string) => string[]
  }) => T,
): T {
  const directory = path.dirname(file)
  const owner = inspectDirectories(directory, true)!
  const dirFd =
    process.platform === 'win32'
      ? undefined
      : fs.openSync(directory, fs.constants.O_RDONLY | DIR | NO_FOLLOW)
  const base =
    process.platform === 'linux' &&
    dirFd !== undefined &&
    fs.existsSync(`/proc/self/fd/${dirFd}`)
      ? `/proc/self/fd/${dirFd}`
      : directory
  const location = path.join(base, path.basename(file))
  const lock = location + LOCK_SUFFIX
  let lockFd: number | undefined
  const assertDirectory = () => {
    const now = inspectDirectories(directory, false)
    if (
      !now ||
      identity(owner) !== identity(now) ||
      (dirFd !== undefined &&
        identity(owner) !== identity(fs.fstatSync(dirFd, { bigint: true })))
    ) {
      unsafe(directory, 'directory changed while editing')
    }
  }
  try {
    assertDirectory()
    try {
      lockFd = fs.openSync(lock, 'wx', 0o600)
    } catch (error) {
      if (code(error) === 'EEXIST')
        throw new Error(
          `A concurrent provider configuration edit is locked at ${label(file + LOCK_SUFFIX)}; retry after the other editor finishes`,
        )
      throw error
    }
    return operation({
      file: location,
      install: (bytes, expected) => {
        const temp = path.join(
          base,
          `.${path.basename(file)}.tmp.${randomUUID()}`,
        )
        const fd = fs.openSync(temp, 'wx', 0o600)
        try {
          try {
            fs.writeFileSync(fd, bytes)
            fs.fsyncSync(fd)
          } finally {
            fs.closeSync(fd)
          }
          assertDirectory()
          assertRevision(file, observe(file, location), expected)
          fs.renameSync(temp, location) // One replacement, never move the old target aside.
          if (dirFd !== undefined) {
            try {
              fs.fsyncSync(dirFd)
            } catch (error) {
              if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(code(error) ?? '')) {
                return [
                  'The provider config was replaced, but syncing its directory failed. Durability after a crash could not be verified.',
                ]
              }
            }
          }
          return []
        } finally {
          try {
            fs.unlinkSync(temp)
          } catch {
            /* Never roll back a committed rename. */
          }
        }
      },
    })
  } finally {
    if (lockFd !== undefined) {
      try {
        const current = stat(lock)
        if (
          current &&
          identity(current) === identity(fs.fstatSync(lockFd, { bigint: true }))
        )
          fs.unlinkSync(lock)
      } catch {
        /* A leftover lock is safer than deleting another editor's lock. */
      }
      try {
        fs.closeSync(lockFd)
      } catch {
        /* Never fail after the commit point. */
      }
    }
    if (dirFd !== undefined) {
      try {
        fs.closeSync(dirFd)
      } catch {
        /* Never fail after the commit point. */
      }
    }
  }
}

function assertRevision(file: string, observed: Observed, expected?: string) {
  if (expected !== undefined && observed.revision !== expected) {
    throw new Error(
      `Stale provider configuration revision at ${label(file)}; preview the edit again before saving`,
    )
  }
}

export function applyProviderConfigPatch(
  options: PatchOptions & { expectedRevision?: string },
): ProviderConfigPatchResult {
  const ctx = context(options)
  const target = select(ctx, options.scope)
  inspectDirectories(path.dirname(target.path), false)
  // Check before creating directories or taking the lock, and again while holding it.
  assertRevision(target.path, observe(target.path), options.expectedRevision)
  return withLock(target.path, (lock) => {
    const before = observe(target.path, lock.file)
    assertRevision(target.path, before, options.expectedRevision)
    const candidate = plan(ctx, target, before, options.patch)
    if (select(ctx, options.scope).path !== target.path)
      throw new Error(
        'Provider configuration edit target changed; preview again',
      )
    const commitWarnings = candidate.changed
      ? lock.install(candidate.bytes, before.revision)
      : []
    let revision = before.revision
    try {
      const after = observe(target.path, lock.file)
      if (candidate.changed && !after.bytes?.equals(candidate.bytes))
        throw new Error(
          'Provider configuration changed immediately after the write',
        )
      revision = after.revision
      const loaded = loadEffective(ctx, target.path)
      assertRevision(target.path, observe(target.path, lock.file), revision)
      return {
        ...target,
        revision,
        changed: candidate.changed,
        loaded,
        warnings: [
          ...commitWarnings,
          ...warningsFor(loaded, candidate.local, options.patch),
        ],
        verification: 'verified',
      }
    } catch (error) {
      if (!candidate.changed) throw error
      return {
        ...target,
        revision,
        changed: true,
        loaded: candidate.loaded,
        verification: 'unavailable',
        warnings: [
          ...commitWarnings,
          'The write committed but effective configuration could not be verified. Reload before continuing.',
        ],
      }
    }
  })
}

const KEEP_ON_FORCE = [
  ...INCLUDE_KEYS,
  'approvalMode',
  'sandbox',
  'execution',
  'terminalTimeoutPolicy',
  'adaptiveReasoning',
  'readableRoots',
  'fileChangeHooks',
  'autoFileChangeHooks',
  'spending',
  'maxAgentSteps',
  'maxMissingOutputRetries',
]
const ROUTE_MAPS = [
  'agents',
  'modes',
  'agentReasoningEfforts',
  'modeReasoningEfforts',
]

/** Legacy project writer. Includes are always read-only and unrelated policies survive. */
export function writeProviderConfigFile(options: {
  cwd?: string
  config: ProviderConfigFileInput
  force?: boolean
}): string {
  const ctx = context(options)
  const file = path.join(ctx.cwd, 'openbuff.json')
  if (ctx.explicit && ctx.explicit !== file) {
    throw new Error(
      `Provider configuration is pinned by ${PROVIDER_CONFIG_ENV_VAR}; use the explicit edit scope instead of writing a project config`,
    )
  }
  const incoming = copyJson(
    options.config,
    { left: MAX_BYTES },
    0,
    true,
  ) as Document
  const incomingConfig = validateDocument(incoming, file)
  // Include directives historically were not writable through the normalized writer.
  for (const key of INCLUDE_KEYS) delete incoming[key]
  return withLock(file, (lock) => {
    const before = observe(file, lock.file)
    let patch = incoming
    try {
      const existing = parseDocument(before.bytes, file)
      if (options.force) {
        for (const key of KEEP_ON_FORCE)
          if (!Object.hasOwn(patch, key) && Object.hasOwn(existing, key))
            patch[key] = existing[key]
      } else if (before.bytes) {
        // Inspect only the project document and its fragments, never global/ancestor configuration.
        // This is a read-only inspection of declarations; no decision here grants project trust.
        const local = loadProviderConfigForHost({
          configPaths: [{ path: file, required: true }],
          reader: configReader(file),
          isTrustedPath: () => true,
          projectTrust: {
            projectRoot: ctx.cwd,
            isUserScope: () => true,
            isUserTimeoutDeclaration: () => true,
          },
        }).config
        patch = existing
        if (
          Object.hasOwn(incoming, 'provider') ||
          Object.hasOwn(incoming, 'providers')
        ) {
          patch.providers = {
            ...(isObject(patch.providers) ? patch.providers : {}),
            ...(isObject(incoming.provider) ? incoming.provider : {}),
            ...(isObject(incoming.providers) ? incoming.providers : {}),
          }
        }
        for (const [key, value] of Object.entries(incoming)) {
          if (key === 'providers' || key === 'provider') continue
          const normalized = at(incomingConfig, [key])
          if (ROUTE_MAPS.includes(key) && isObject(value)) {
            for (const [name, entry] of Object.entries(value)) {
              if (at(local, [key, name]) !== undefined) continue
              if (!isObject(patch[key])) patch[key] = empty()
              ;(patch[key] as Document)[name] = entry
            }
          } else if (
            !Object.hasOwn(patch, key) &&
            (normalized === undefined || !isLegacyDeclared(local, key))
          ) {
            patch[key] = value
          }
        }
      }
    } catch (error) {
      if (!options.force)
        throw new Error(
          `Cannot merge with existing config at ${label(file)}; repair it or use --force to overwrite it.`,
          { cause: error },
        )
      // Force can repair a malformed root, but filesystem ownership/shape failures above are never bypassed.
    }
    validateDocument(patch, file)
    const bytes = serialize(patch)
    if (!before.bytes?.equals(bytes)) lock.install(bytes, before.revision)
    return path.join(options.cwd ?? process.cwd(), 'openbuff.json')
  })
}

function isLegacyDeclared(
  local: LoadedProviderConfig['config'],
  key: string,
): boolean {
  const value = at(local, [key])
  // Merged config always supplies these defaults, so use the existing raw declaration if any.
  if (key === 'approvalMode') return value !== 'balanced'
  if (key === 'indexing')
    return !isDeepStrictEqual(
      value,
      providerConfigFileSchema.parse({}).indexing,
    )
  if (
    Array.isArray(value) &&
    ['readableRoots', 'fileChangeHooks'].includes(key)
  )
    return value.length > 0
  return value !== undefined
}
