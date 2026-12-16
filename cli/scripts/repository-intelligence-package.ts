import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'

type IntelligenceBackend = 'embedded' | 'rust-sqlite'

const validTargets = new Map([
  ['linux-x64', { platform: 'linux', arch: 'x64' }],
  ['linux-arm64', { platform: 'linux', arch: 'arm64' }],
  ['darwin-x64', { platform: 'darwin', arch: 'x64' }],
  ['darwin-arm64', { platform: 'darwin', arch: 'arm64' }],
  ['win32-x64', { platform: 'win32', arch: 'x64' }],
])

export async function validateRepositoryIntelligencePackage(
  directory: string,
  target: string,
  expectedBackend: IntelligenceBackend,
): Promise<IntelligenceBackend> {
  const normalizedTarget = target.replace(/-legacy$/, '')
  const identity = validTargets.get(normalizedTarget)
  if (!identity)
    throw new Error(`Unsupported repository intelligence target: ${target}`)
  if (expectedBackend !== 'embedded' && expectedBackend !== 'rust-sqlite') {
    throw new Error(
      `Invalid expected repository intelligence backend: ${expectedBackend}`,
    )
  }

  const root = path.resolve(directory)
  const manifestPath = path.join(root, 'repository-intelligence-manifest.json')
  const manifestStat = await lstat(manifestPath).catch(() => undefined)
  if (!manifestStat?.isFile() || manifestStat.isSymbolicLink()) {
    throw new Error('Missing regular repository-intelligence-manifest.json')
  }

  let manifest: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Manifest must be an object')
    }
    manifest = parsed as Record<string, unknown>
  } catch (error) {
    throw new Error(
      `Invalid repository intelligence manifest: ${String(error)}`,
    )
  }

  if (
    manifest.platform !== identity.platform ||
    manifest.arch !== identity.arch
  ) {
    throw new Error(
      `Repository intelligence manifest target mismatch: expected ${normalizedTarget}`,
    )
  }
  if (manifest.backend !== expectedBackend) {
    throw new Error(
      `Repository intelligence backend mismatch: expected ${expectedBackend}, received ${String(manifest.backend)}`,
    )
  }

  const entries = new Set(await readdir(root))
  const nativeNames = ['openbuff-intelligence', 'openbuff-intelligence.exe']
  if (manifest.backend === 'embedded') {
    if (
      manifest.protocolVersion !== 1 ||
      'file' in manifest ||
      'sha256' in manifest ||
      nativeNames.some((name) => entries.has(name))
    ) {
      throw new Error('Invalid embedded repository intelligence package')
    }
    return 'embedded'
  }

  if (
    identity.platform === 'win32' ||
    manifest.protocolVersion !== 2 ||
    manifest.file !== 'openbuff-intelligence' ||
    typeof manifest.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256)
  ) {
    throw new Error('Invalid native repository intelligence manifest')
  }

  const executable = path.join(root, 'openbuff-intelligence')
  const executableStat = await lstat(executable).catch(() => undefined)
  const resolvedRoot = await realpath(root).catch(() => root)
  if (
    !executableStat?.isFile() ||
    executableStat.isSymbolicLink() ||
    (await realpath(executable)) !== path.join(resolvedRoot, 'openbuff-intelligence') ||
    !entries.has('openbuff-intelligence') ||
    entries.has('openbuff-intelligence.exe') ||
    (process.platform !== 'win32' && (executableStat.mode & 0o111) === 0)
  ) {
    throw new Error('Missing regular executable openbuff-intelligence sidecar')
  }
  const digest = createHash('sha256')
    .update(await readFile(executable))
    .digest('hex')
  if (digest !== manifest.sha256) {
    throw new Error('Repository intelligence sidecar checksum mismatch')
  }

  return 'rust-sqlite'
}

if (import.meta.main) {
  const [, , directory, target, backend] = process.argv
  if (!directory || !target || !backend) {
    console.error(
      'Usage: bun repository-intelligence-package.ts <directory> <target> <embedded|rust-sqlite>',
    )
    process.exit(2)
  }
  try {
    console.log(
      await validateRepositoryIntelligencePackage(
        directory,
        target,
        backend as IntelligenceBackend,
      ),
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
