import { getCliEnv } from '../utils/env'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { setIndexStorageFactory } from '@codebuff/indexer/storage-port'
import { openRepositoryServiceStorage } from '@codebuff/indexer/repository-service-client'

let initialized: Promise<void> | undefined

/** Backend releases may change executable bytes without changing store identity. */
export function repositoryIntelligenceCacheKey(
  directory: string,
  gitCommonDir?: string,
): string {
  const storageDirectory = gitCommonDir
    ? path.join(gitCommonDir, 'openbuff-index')
    : directory
  return createHash('sha256')
    .update(path.resolve(storageDirectory))
    .digest('hex')
    .slice(0, 24)
}

/** Only host-owned sibling assets can select the packaged native executable. */
export async function verifyBundledRepositoryIntelligence(options: {
  directory: string
  platform: NodeJS.Platform
  arch: string
  required?: boolean
}): Promise<string | undefined> {
  const { directory, platform, arch } = options
  const manifest = path.join(directory, 'repository-intelligence-manifest.json')
  const manifestStat = await lstat(manifest).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    },
  )
  if (!manifestStat) {
    if (options.required)
      throw new Error('Missing bundled repository intelligence manifest')
    return undefined
  }
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink())
    throw new Error(
      'Bundled repository intelligence manifest must be a regular file',
    )
  const declared = JSON.parse(await readFile(manifest, 'utf8'))
  const fileName =
    platform === 'win32' ? 'openbuff-intelligence.exe' : 'openbuff-intelligence'
  const otherName =
    platform === 'win32' ? 'openbuff-intelligence' : 'openbuff-intelligence.exe'
  if (declared?.platform !== platform || declared.arch !== arch)
    throw new Error('Bundled repository intelligence target mismatch')
  const other = await lstat(path.join(directory, otherName)).catch(
    () => undefined,
  )
  if (
    declared.backend === 'embedded' &&
    declared.protocolVersion === 1 &&
    !options.required
  ) {
    if (
      'file' in declared ||
      'sha256' in declared ||
      other ||
      (await lstat(path.join(directory, fileName)).catch(() => undefined))
    ) {
      throw new Error('Invalid embedded repository intelligence package')
    }
    return undefined
  }
  const executable = path.join(directory, fileName)
  const metadata = await lstat(executable).catch(() => undefined)
  const resolvedDir = await realpath(directory)
  if (
    declared.backend !== 'rust-sqlite' ||
    declared.protocolVersion !== 2 ||
    declared.file !== fileName ||
    typeof declared.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(declared.sha256) ||
    !metadata?.isFile() ||
    metadata.isSymbolicLink() ||
    other ||
    (platform !== 'win32' &&
      process.platform !== 'win32' &&
      (metadata.mode & 0o111) === 0) ||
    (await realpath(executable)) !== path.join(resolvedDir, fileName) ||
    createHash('sha256')
      .update(await readFile(executable))
      .digest('hex') !== declared.sha256
  ) {
    throw new Error('Bundled repository service failed integrity verification')
  }
  return executable
}

/** Host-owned bundled infrastructure; project files cannot select its executable. */
export function initializeRepositoryIntelligenceNative(
  options: { cacheRoot?: string } = {},
): Promise<void> {
  const promise = (initialized ??= (async () => {
    const executable = await verifyBundledRepositoryIntelligence({
      directory: path.dirname(process.execPath),
      platform: process.platform,
      arch: process.arch,
      required: getCliEnv().CODEBUFF_IS_BINARY === 'true',
    })
    if (!executable) return
    setIndexStorageFactory(async (storageOptions) => {
      const key = repositoryIntelligenceCacheKey(
        storageOptions.directory,
        storageOptions.identity.gitCommonDir,
      )
      const cache = path.join(
        options.cacheRoot ??
          path.join(homedir(), '.cache', 'openbuff', 'intelligence'),
        key,
      )
      try {
        return await openRepositoryServiceStorage({
          directory: cache,
          executable,
        })
      } catch (error) {
        throw new Error(
          `Repository service unavailable: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    })
  })().catch((error) => {
    if (initialized === promise) initialized = undefined
    throw error
  }))
  return promise
}
