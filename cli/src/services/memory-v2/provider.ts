import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import {
  createConfiguredEmbedder,
  getConfigDir,
  getHarnessStateDir,
  loadProviderConfigSync,
  MemoryV2OperatorService,
  ProjectIdSchema,
} from '@openbuff/sdk'

import {
  getMemoryAuthoritySelection,
  getMemoryConfigEnv,
  getSystemProcessEnv,
  type MemoryAuthoritySelection,
} from '../../utils/env'
import { getProjectRoot, getProjectStorageKey } from '../../project-files'
import {
  BunSQLiteMemoryRepository,
  openBunSQLiteMemoryRepository,
  type BunSQLiteMemoryRepositoryOpenResult,
  type BunSQLiteMemoryRepositoryOptions,
} from './bun-sqlite-memory-repository'
import { expandConceptRecall, type ConceptEmbedFn } from './concept-index'

export type MemoryV2ProviderBundle<
  Repository extends BunSQLiteMemoryRepository = BunSQLiteMemoryRepository,
> = {
  status: 'available'
  requestedAuthority: string
  effectiveAuthority: 'shadow-v2' | 'sqlite-v2-opt-in'
  projectId: ReturnType<typeof ProjectIdSchema.parse>
  repository: Repository
  operator: MemoryV2OperatorService
  /** Releases this acquisition. Safe to call repeatedly. */
  release: () => Promise<void>
}

export type MemoryV2ProviderUnavailable = {
  status: 'unavailable'
  requestedAuthority: string
  degradation: string
  retryable: boolean
} & (
  | {
      effectiveAuthority: 'json-v1' | 'sqlite-v2-opt-in'
      projectId?: ReturnType<typeof ProjectIdSchema.parse>
      reason?: 'invalid-authority' | 'storage-unavailable' | 'reset-during-open'
    }
  | {
      effectiveAuthority: 'disabled'
      projectId: ReturnType<typeof ProjectIdSchema.parse>
      reason: 'disabled' | 'configuration-unavailable'
    }
)

export type MemoryV2ProviderResult<
  Repository extends BunSQLiteMemoryRepository = BunSQLiteMemoryRepository,
> = MemoryV2ProviderBundle<Repository> | MemoryV2ProviderUnavailable

type RepositoryOpener<Repository extends BunSQLiteMemoryRepository> = (
  root: string,
  options: BunSQLiteMemoryRepositoryOptions,
) => Promise<
  | { status: 'ok'; repository: Repository }
  | Extract<BunSQLiteMemoryRepositoryOpenResult, { status: 'error' }>
>

type Resource<Repository extends BunSQLiteMemoryRepository> = {
  root: string
  settingsKey: string
  authority: 'shadow-v2' | 'sqlite-v2-opt-in'
  requestedAuthority: string
  projectId: ReturnType<typeof ProjectIdSchema.parse>
  repository: Repository
  operator: MemoryV2OperatorService
  leaseCount: number
  retired: boolean
  closePromise: Promise<void> | null
}

type Pending<Repository extends BunSQLiteMemoryRepository> = {
  root: string
  settingsKey: string
  authority: 'shadow-v2' | 'sqlite-v2-opt-in'
  requestedAuthority: string
  projectId: ReturnType<typeof ProjectIdSchema.parse>
  generation: number
  promise: Promise<Resource<Repository> | MemoryV2ProviderUnavailable>
}

const defaultOpener: RepositoryOpener<BunSQLiteMemoryRepository> = (_, options) =>
  openBunSQLiteMemoryRepository(options)

/** Resolve existing ancestors without creating anything on a read-only open. */
function canonicalPath(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync.native(path)
  const parent = dirname(path)
  if (path === parent) throw new Error('Storage root unavailable.')
  return resolve(canonicalPath(parent), basename(path))
}

function preferencePath(root: string, profile: string): string {
  const directory = resolve(profile, 'memory')
  const file = resolve(directory, 'preferences.json')
  const fromProject = relative(canonicalPath(resolve(root)), canonicalPath(directory))
  if (!isAbsolute(fromProject) && fromProject !== '..' && !fromProject.startsWith(`..${sep}`)) {
    throw new Error('Global memory preferences require a profile outside the project.')
  }
  for (const path of [profile, directory, file]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) continue
    const privateMode = path === profile ? 0o022 : 0o077
    if (
      (path === file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) ||
      (process.platform !== 'win32' &&
        (stat.uid !== process.getuid?.() || (stat.mode & privateMode) !== 0))
    ) throw new Error('Unsafe global memory preference storage.')
  }
  return file
}

function repositorySettings(root: string, env: NodeJS.ProcessEnv) {
  const configEnv = getMemoryConfigEnv(env)
  const profile = resolve(getConfigDir({
    OPENBUFF_CONFIG_DIR: configEnv.OPENBUFF_CONFIG_DIR,
    XDG_CONFIG_HOME: configEnv.XDG_CONFIG_HOME,
    APPDATA: configEnv.APPDATA,
  }))
  configEnv.OPENBUFF_CONFIG_DIR = profile
  const { config } = loadProviderConfigSync({ cwd: root, env: configEnv })
  const memory = config.intelligence?.memory
  if (memory?.enabled === false) return null
  const retention = memory?.retention
  const options: BunSQLiteMemoryRepositoryOptions = {
    repositoryRoot: root,
    userGlobalPreferencesPath: preferencePath(root, profile),
    contextArchiveRetention: retention && {
      mode: 'rolling',
      ttlMs: retention.archiveDays * 86_400_000,
      maxSnapshots: retention.maxSnapshots,
      maxBytes: retention.maxLogicalBytes,
    },
  }
  // Semantic expansion is advisory. A routing failure must still allow local memory.
  const semantic = config.indexing.enabled ? config.indexing.semantic : undefined
  let embed: ConceptEmbedFn | null = null
  try {
    if (semantic?.enabled && semantic.model) {
      embed = createConfiguredEmbedder(semantic.model, configEnv)
    }
    if (embed) {
      const projectRoot = resolve(root)
      options.recallExpander = (params) =>
        expandConceptRecall({
          projectRoot,
          embed,
          request: params.request,
          corpus: params.corpus,
        })
    }
  } catch (error) {
    console.warn(
      `[memory-v2] indexing config composition failed at stage '${
        error instanceof Error ? error.name : 'unknown'
      }'; advisory recall expansion disabled (open unaffected)`,
    )
    // Advisory only: recall expansion stays off when composition fails.
  }
  const settingsKey = JSON.stringify([
    options.userGlobalPreferencesPath, memory, semantic, embed?.cacheKey,
  ])
  return { options, settingsKey }
}

function projectIdForRoot(
  root: string,
): ReturnType<typeof ProjectIdSchema.parse> {
  const storageKey = getProjectStorageKey(root)
  return ProjectIdSchema.parse(
    `project:${storageKey.slice(0, 96)}:${storageKey.slice(-12)}`,
  )
}

/** Owns project-scoped resources while handing each caller an independent lease. */
export class ProjectMemoryV2Provider<
  Repository extends BunSQLiteMemoryRepository = BunSQLiteMemoryRepository,
> {
  private generation = 0
  private current: Resource<Repository> | null = null
  private pending: Pending<Repository> | null = null

  constructor(
    private readonly opener: RepositoryOpener<Repository> = defaultOpener as RepositoryOpener<Repository>,
    private readonly getHarnessDir: () => string = getHarnessStateDir,
    private readonly getEnv: () => NodeJS.ProcessEnv = getSystemProcessEnv,
  ) {}

  private unavailable(
    requestedAuthority: string,
    authority: 'shadow-v2' | 'sqlite-v2-opt-in',
    projectId: ReturnType<typeof ProjectIdSchema.parse>,
    reason: 'storage-unavailable' | 'reset-during-open',
    retryable: boolean,
  ): MemoryV2ProviderUnavailable {
    if (authority === 'sqlite-v2-opt-in') {
      return {
        status: 'unavailable',
        requestedAuthority,
        effectiveAuthority: authority,
        projectId,
        reason,
        degradation:
          reason === 'reset-during-open'
            ? 'Memory V2 was reset while opening; V1 remains disabled under opt-in authority.'
            : 'Memory V2 storage is unavailable; V1 remains disabled under opt-in authority.',
        retryable,
      }
    }
    return {
      status: 'unavailable',
      requestedAuthority,
      effectiveAuthority: 'json-v1',
      reason,
      degradation:
        reason === 'reset-during-open'
          ? 'Memory V2 was reset while opening; continuing with V1 memory.'
          : 'Memory V2 storage is unavailable; continuing with V1 memory.',
      retryable,
    }
  }

  private closeResource(resource: Resource<Repository>): Promise<void> {
    if (!resource.closePromise) {
      resource.closePromise = Promise.resolve().then(() =>
        resource.repository.close(),
      )
    }
    return resource.closePromise
  }

  private retire(resource: Resource<Repository>): Promise<void> {
    resource.retired = true
    return resource.leaseCount === 0
      ? this.closeResource(resource)
      : Promise.resolve()
  }

  private acquire(
    resource: Resource<Repository>,
  ): MemoryV2ProviderBundle<Repository> {
    resource.leaseCount++
    let released = false
    return {
      status: 'available',
      requestedAuthority: resource.requestedAuthority,
      effectiveAuthority: resource.authority,
      projectId: resource.projectId,
      repository: resource.repository,
      operator: resource.operator,
      release: async () => {
        if (released) return
        released = true
        resource.leaseCount--
        if (resource.retired && resource.leaseCount === 0)
          await this.closeResource(resource)
      },
    }
  }

  async open(
    root: string,
    selected?: MemoryAuthoritySelection,
  ): Promise<MemoryV2ProviderResult<Repository>> {
    const env = this.getEnv()
    const authority = selected ?? getMemoryAuthoritySelection(env.OPENBUFF_MEMORY_AUTHORITY ?? '')
    const projectId = projectIdForRoot(root)
    let settings: ReturnType<typeof repositorySettings> | undefined
    try {
      settings = repositorySettings(root, env)
    } catch {
      // An unreadable policy or unsafe profile must not activate default storage.
    }
    if (!settings) {
      await this.close()
      return {
        status: 'unavailable',
        requestedAuthority: authority.requested,
        effectiveAuthority: 'disabled',
        projectId,
        reason: settings === null ? 'disabled' : 'configuration-unavailable',
        degradation: settings === null
          ? 'Memory is disabled by intelligence.memory.enabled.'
          : 'Memory configuration or private preference storage is unavailable.',
        retryable: settings !== null,
      }
    }
    if (authority.effective === 'json-v1') {
      await this.close()
      return {
        status: 'unavailable',
        requestedAuthority: authority.requested,
        effectiveAuthority: 'json-v1',
        ...(authority.reason ? { reason: authority.reason } : {}),
        degradation: authority.reason
          ? 'Invalid memory authority; using V1 memory only.'
          : 'V1 JSON memory is authoritative; SQLite was not opened.',
        retryable: false,
      }
    }

    const effectiveAuthority = authority.effective
    const { options, settingsKey } = settings
    if (
      this.current?.root === root &&
      this.current.projectId === projectId &&
      this.current.settingsKey === settingsKey &&
      this.current.authority === effectiveAuthority &&
      !this.current.retired
    ) {
      return this.acquire(this.current)
    }
    if (
      this.pending?.root === root &&
      this.pending.projectId === projectId &&
      this.pending.settingsKey === settingsKey &&
      this.pending.authority === effectiveAuthority
    ) {
      const result = await this.pending.promise
      return 'repository' in result ? this.acquire(result) : result
    }
    const closing = this.current || this.pending ? this.close() : undefined
    const generation = this.generation
    const pending: Pending<Repository> = {
      root,
      settingsKey,
      authority: effectiveAuthority,
      requestedAuthority: authority.requested,
      projectId,
      generation,
      promise: Promise.resolve(null as never),
    }
    // Publish the pending key before awaiting retirement. A later disable or
    // policy change can then invalidate this open while the old store closes.
    const openRepository = async () => {
      if (closing) await closing
      if (generation !== this.generation) return null
      return this.opener(root, options)
    }
    pending.promise = openRepository()
      .then(async (opened) => {
        if (!opened) {
          return this.unavailable(
            authority.requested, effectiveAuthority, projectId, 'reset-during-open', true,
          )
        }
        if (opened.status === 'error') {
          if (this.pending === pending) this.pending = null
          return this.unavailable(
            authority.requested,
            effectiveAuthority,
            projectId,
            'storage-unavailable',
            opened.error.retryable,
          )
        }
        if (generation !== this.generation || this.pending !== pending) {
          await opened.repository.close()
          return this.unavailable(
            authority.requested,
            effectiveAuthority,
            projectId,
            'reset-during-open',
            true,
          )
        }
        const resource: Resource<Repository> = {
          root,
          settingsKey,
          authority: effectiveAuthority,
          requestedAuthority: authority.requested,
          projectId,
          repository: opened.repository,
          operator: new MemoryV2OperatorService(
            opened.repository,
            effectiveAuthority === 'sqlite-v2-opt-in'
              ? { cwd: root, projectId, getStateDir: this.getHarnessDir }
              : undefined,
          ),
          leaseCount: 0,
          retired: false,
          closePromise: null,
        }
        this.current = resource
        this.pending = null
        return resource
      })
      .catch(() => {
        if (this.pending === pending) this.pending = null
        return this.unavailable(
          authority.requested,
          effectiveAuthority,
          projectId,
          'storage-unavailable',
          false,
        )
      })
    this.pending = pending
    const result = await pending.promise
    return 'repository' in result ? this.acquire(result) : result
  }

  async close(): Promise<void> {
    this.generation++
    const current = this.current
    this.current = null
    this.pending = null
    if (current) await this.retire(current)
  }
}

const projectMemoryV2Provider = new ProjectMemoryV2Provider()

export function getProjectMemoryV2Provider(
  root = getProjectRoot(),
  authority?: MemoryAuthoritySelection,
): Promise<MemoryV2ProviderResult> {
  return projectMemoryV2Provider.open(root, authority)
}

export function resetProjectMemoryV2Provider(): Promise<void> {
  return projectMemoryV2Provider.close()
}
