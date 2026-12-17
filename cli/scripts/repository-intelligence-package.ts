import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'

type IntelligenceBackend = 'embedded' | 'rust-sqlite'

export const repositoryIntelligenceTargets = {
  'linux-x64': {
    platform: 'linux',
    arch: 'x64',
    rustTarget: 'x86_64-unknown-linux-gnu',
  },
  'linux-arm64': {
    platform: 'linux',
    arch: 'arm64',
    rustTarget: 'aarch64-unknown-linux-gnu',
  },
  'darwin-x64': {
    platform: 'darwin',
    arch: 'x64',
    rustTarget: 'x86_64-apple-darwin',
  },
  'darwin-arm64': {
    platform: 'darwin',
    arch: 'arm64',
    rustTarget: 'aarch64-apple-darwin',
  },
  'win32-x64': {
    platform: 'win32',
    arch: 'x64',
    rustTarget: 'x86_64-pc-windows-msvc',
  },
} as const

export function repositoryIntelligenceTarget(target: string) {
  const normalized = target.replace(/-legacy$/, '')
  const identity =
    repositoryIntelligenceTargets[
      normalized as keyof typeof repositoryIntelligenceTargets
    ]
  if (!identity)
    throw new Error(`Unsupported repository intelligence target: ${target}`)
  return {
    ...identity,
    file:
      identity.platform === 'win32'
        ? 'openbuff-intelligence.exe'
        : 'openbuff-intelligence',
  }
}

/** Build-time only: consumers receive an executable, never a Cargo install hook. */
export async function packageRepositoryIntelligence(options: {
  directory: string
  target: string
  repositoryRoot: string
  executable?: string
  env?: NodeJS.ProcessEnv
}): Promise<void> {
  const { directory, repositoryRoot, executable } = options
  const target = repositoryIntelligenceTarget(options.target)
  const env = { ...process.env, ...options.env }
  const output = path.resolve(directory)
  await mkdir(output, { recursive: true })
  // A failed build cannot leave a manifest advertising an old or absent binary.
  for (const file of [
    'repository-intelligence-manifest.json',
    'openbuff-intelligence',
    'openbuff-intelligence.exe',
  ]) {
    await rm(path.join(output, file), { force: true })
  }
  let source = executable
  if (!source) {
    if (target.platform !== process.platform || target.arch !== process.arch) {
      throw new Error(
        `Native repository intelligence for ${options.target} requires a target sidecar; build it on that target or supply OPENBUFF_INTELLIGENCE_BINARY`,
      )
    }
    const rustRoot = path.join(repositoryRoot, 'rust')
    const result = spawnSync(
      'cargo',
      [
        'build',
        '--release',
        '--locked',
        '-p',
        'openbuff-intelligence',
        '--target',
        target.rustTarget,
      ],
      {
        cwd: rustRoot,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    if (result.error || result.status !== 0) {
      throw new Error(
        `Native repository intelligence build failed: ${result.error?.message ?? result.stderr ?? `exit ${result.status}`}`,
      )
    }
    const targetDir = env.CARGO_TARGET_DIR
      ? path.resolve(rustRoot, env.CARGO_TARGET_DIR)
      : path.join(rustRoot, 'target')
    source = path.join(targetDir, target.rustTarget, 'release', target.file)
  }
  const sourceStat = await lstat(source).catch(() => undefined)
  if (!sourceStat?.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error(
      `Missing regular native repository intelligence sidecar: ${source}`,
    )
  }
  const destination = path.join(output, target.file)
  await copyFile(source, destination)
  if (target.platform !== 'win32') await chmod(destination, 0o755)
  const sha256 = createHash('sha256')
    .update(await readFile(destination))
    .digest('hex')
  await writeFile(
    path.join(output, 'repository-intelligence-manifest.json'),
    JSON.stringify(
      {
        protocolVersion: 2,
        backend: 'rust-sqlite',
        file: target.file,
        sha256,
        platform: target.platform,
        arch: target.arch,
      },
      null,
      2,
    ) + '\n',
  )
  await validateRepositoryIntelligencePackage(
    output,
    options.target,
    'rust-sqlite',
  )
}

export async function validateRepositoryIntelligencePackage(
  directory: string,
  target: string,
  expectedBackend: IntelligenceBackend,
): Promise<IntelligenceBackend> {
  const identity = repositoryIntelligenceTarget(target)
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
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Manifest must be an object')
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
      `Repository intelligence manifest target mismatch: expected ${target.replace(/-legacy$/, '')}`,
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
    manifest.protocolVersion !== 2 ||
    manifest.file !== identity.file ||
    typeof manifest.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256)
  ) {
    throw new Error('Invalid native repository intelligence manifest')
  }
  const executable = path.join(root, identity.file)
  const executableStat = await lstat(executable).catch(() => undefined)
  const resolvedRoot = await realpath(root)
  if (
    !executableStat?.isFile() ||
    executableStat.isSymbolicLink() ||
    (await realpath(executable)) !== path.join(resolvedRoot, identity.file) ||
    nativeNames.some((name) => name !== identity.file && entries.has(name)) ||
    (identity.platform !== 'win32' &&
      process.platform !== 'win32' &&
      (executableStat.mode & 0o111) === 0)
  ) {
    throw new Error(`Missing regular executable ${identity.file} sidecar`)
  }
  const digest = createHash('sha256')
    .update(await readFile(executable))
    .digest('hex')
  if (digest !== manifest.sha256)
    throw new Error('Repository intelligence sidecar checksum mismatch')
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
