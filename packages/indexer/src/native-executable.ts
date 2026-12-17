import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { verifyNativeExecutableTarget } from './native-artifact'
import { RepositoryServiceError } from './repository-service-v2-transport'

// Bound in the emitted SDK entry's runtime scope for both ESM and CommonJS.
// An imported module's __dirname can be baked into a bundle by Bun.
declare const __OPENBUFF_SDK_BUNDLE_DIR__: (() => string) | undefined

const binaryName = () =>
  process.platform === 'win32'
    ? 'openbuff-intelligence.exe'
    : 'openbuff-intelligence'

async function manifestedExecutable(
  directory: string,
): Promise<{ binary?: string } | undefined> {
  const manifest = path.join(directory, 'repository-intelligence-manifest.json')
  const info = await lstat(manifest).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!info) return undefined
  const invalid = () =>
    new RepositoryServiceError(
      'Bundled repository service failed integrity verification',
      'protocol',
    )
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size > 16_384
  )
    throw invalid()
  let declared: {
    backend?: string
    protocolVersion?: number
    file?: string
    platform?: string
    arch?: string
    sha256?: string
  }
  try {
    declared = JSON.parse(await readFile(manifest, 'utf8'))
  } catch {
    throw invalid()
  }
  if (!declared || typeof declared !== 'object') throw invalid()
  if (declared.backend === 'embedded') {
    if (
      declared.protocolVersion !== 1 ||
      declared.platform !== process.platform ||
      declared.arch !== process.arch ||
      'file' in declared ||
      'sha256' in declared
    )
      throw invalid()
    return {}
  }
  const file = binaryName()
  const candidate = path.join(directory, file)
  const metadata = await lstat(candidate).catch(() => undefined)
  const canonicalDirectory = await realpath(directory)
  if (
    declared.backend !== 'rust-sqlite' ||
    declared.protocolVersion !== 2 ||
    declared.file !== file ||
    declared.platform !== process.platform ||
    declared.arch !== process.arch ||
    !metadata?.isFile() ||
    metadata.isSymbolicLink() ||
    (process.platform !== 'win32' && (metadata.mode & 0o111) === 0) ||
    typeof declared.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(declared.sha256) ||
    (await realpath(candidate).catch(() => undefined)) !==
      path.join(canonicalDirectory, file)
  )
    throw invalid()
  const bytes = await readFile(candidate)
  if (createHash('sha256').update(bytes).digest('hex') !== declared.sha256)
    throw invalid()
  try {
    verifyNativeExecutableTarget(bytes, process.platform, process.arch)
  } catch {
    throw invalid()
  }
  return { binary: candidate }
}

async function sdkExecutable(
  directory: string,
): Promise<{ binary?: string } | undefined> {
  const nativeRoot = path.join(directory, 'native')
  const info = await lstat(nativeRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!info) return manifestedExecutable(directory)
  const invalid = () =>
    new RepositoryServiceError(
      'Bundled repository service failed integrity verification',
      'protocol',
    )
  if (!info.isDirectory() || info.isSymbolicLink()) throw invalid()
  // Construct names only from this closed roster, never a manifest path or cwd.
  const target = `${process.platform}-${process.arch}`
  if (
    ![
      'linux-x64',
      'linux-arm64',
      'darwin-x64',
      'darwin-arm64',
      'win32-x64',
    ].includes(target)
  )
    return {}
  const entry = path.join(nativeRoot, target)
  const entryStat = await lstat(entry).catch(() => undefined)
  if (
    !entryStat?.isDirectory() ||
    entryStat.isSymbolicLink() ||
    (await realpath(entry)) !== path.join(await realpath(nativeRoot), target)
  )
    throw invalid()
  const selected = await manifestedExecutable(entry)
  if (!selected?.binary) throw invalid()
  return selected
}

/** Discover only host-selected overrides, manifested siblings or checkout artifacts.
 * Installed bundles never search the consumer's cwd or its ancestor directories. */
export async function resolveNativeIntelligenceExecutable(
  env: NodeJS.ProcessEnv = process.env,
  repoBaseDir?: string,
): Promise<string | undefined> {
  const override = env.OPENBUFF_INTELLIGENCE_BINARY?.trim()
  if (override) {
    if (!path.isAbsolute(override))
      throw new RepositoryServiceError(
        'OPENBUFF_INTELLIGENCE_BINARY must be an absolute path',
        'protocol',
      )
    const info = await lstat(override).catch(() => undefined)
    if (!info?.isFile() || info.isSymbolicLink())
      throw new RepositoryServiceError(
        'OPENBUFF_INTELLIGENCE_BINARY does not point to a regular file',
        'unavailable',
      )
    return override
  }

  if (env.CODEBUFF_IS_BINARY === 'true') {
    return (await manifestedExecutable(path.dirname(process.execPath)))?.binary
  }
  if (typeof __OPENBUFF_SDK_BUNDLE_DIR__ === 'function') {
    return (await sdkExecutable(__OPENBUFF_SDK_BUNDLE_DIR__()))?.binary
  }
  const sibling = await manifestedExecutable(path.dirname(process.execPath))
  if (sibling) return sibling.binary

  const moduleUrl = import.meta.url
  const checkoutRoot =
    repoBaseDir ??
    (typeof moduleUrl === 'string'
      ? path.resolve(path.dirname(fileURLToPath(moduleUrl)), '../../..')
      : undefined)
  if (!checkoutRoot) return undefined
  for (const kind of ['release', 'debug']) {
    const candidate = path.join(
      checkoutRoot,
      'rust',
      'target',
      kind,
      binaryName(),
    )
    const info = await lstat(candidate).catch(() => undefined)
    if (info?.isFile() && !info.isSymbolicLink()) return candidate
  }
  return undefined
}
