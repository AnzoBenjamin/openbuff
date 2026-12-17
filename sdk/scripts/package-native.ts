import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
} from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'

import {
  packageRepositoryIntelligence,
  repositoryIntelligenceTarget,
  repositoryIntelligenceTargets,
  validateRepositoryIntelligencePackage,
} from '../../cli/scripts/repository-intelligence-package'
import { verifyNativeExecutableTarget } from '../../packages/indexer/src/native-artifact'

export const sdkNativeTargets = Object.keys(
  repositoryIntelligenceTargets,
) as (keyof typeof repositoryIntelligenceTargets)[]
export const sdkNativeManifest = 'repository-intelligence-manifest.json'
export const sdkProductionNativeMembers = sdkNativeTargets.flatMap((target) => [
  `dist/native/${target}/${sdkNativeManifest}`,
  `dist/native/${target}/${repositoryIntelligenceTarget(target).file}`,
])
const siblingNames = [
  sdkNativeManifest,
  'openbuff-intelligence',
  'openbuff-intelligence.exe',
]
const repositoryRoot = path.resolve(import.meta.dir, '../..')
export type SdkNativeMode = 'host' | 'production'

export function sdkNativeMode(env: NodeJS.ProcessEnv): SdkNativeMode {
  const mode =
    env.OPENBUFF_SDK_NATIVE_MODE ??
    (env.OPENBUFF_SDK_NATIVE_ASSETS_DIR ? 'production' : 'host')
  if (mode !== 'host' && mode !== 'production')
    throw new Error(`Invalid OPENBUFF_SDK_NATIVE_MODE: ${mode}`)
  return mode
}

async function realDirectory(directory: string): Promise<string> {
  const stat = await lstat(directory).catch(() => undefined)
  if (!stat?.isDirectory() || stat.isSymbolicLink())
    throw new Error(`Expected a regular native assets directory: ${directory}`)
  return realpath(directory)
}

/** Validate one exact target entry, including its machine header and checksum. */
export async function validateSdkNativeTarget(
  directory: string,
  target: string,
  exactEntries = true,
): Promise<void> {
  if (!sdkNativeTargets.includes(target as (typeof sdkNativeTargets)[number]))
    throw new Error(`Unsupported SDK native target: ${target}`)
  await realDirectory(directory)
  const identity = repositoryIntelligenceTarget(target)
  const entries = (await readdir(directory)).sort()
  if (
    exactEntries &&
    JSON.stringify(entries) !==
      JSON.stringify([sdkNativeManifest, identity.file].sort())
  ) {
    throw new Error(`Unexpected or missing native assets for ${target}`)
  }
  await validateRepositoryIntelligencePackage(directory, target, 'rust-sqlite')
  verifyNativeExecutableTarget(
    await readFile(path.join(directory, identity.file)),
    identity.platform,
    identity.arch,
  )
}

/** Validate a release's complete five-target roster before copying any assets. */
export async function validateSdkNativeAssets(
  directory: string,
): Promise<void> {
  const root = await realDirectory(directory)
  if (
    JSON.stringify((await readdir(directory)).sort()) !==
    JSON.stringify([...sdkNativeTargets].sort())
  ) {
    throw new Error(
      'SDK production native assets must contain exactly all five supported targets',
    )
  }
  await Promise.all(
    sdkNativeTargets.map(async (target) => {
      const entry = path.join(directory, target)
      if ((await realDirectory(entry)) !== path.join(root, target))
        throw new Error(
          `Native assets escape the selected directory: ${target}`,
        )
      await validateSdkNativeTarget(entry, target)
    }),
  )
}

/** Build one matrix artifact on its actual target host; no consumer install hook. */
export async function packageSdkNativeTarget(options: {
  directory: string
  target: string
  executable?: string
  env?: NodeJS.ProcessEnv
}): Promise<void> {
  if (
    !sdkNativeTargets.includes(
      options.target as (typeof sdkNativeTargets)[number],
    )
  )
    throw new Error(`Unsupported SDK native target: ${options.target}`)
  const identity = repositoryIntelligenceTarget(options.target)
  const env = { ...(options.env ?? process.env) }
  if (identity.platform === 'darwin')
    env.MACOSX_DEPLOYMENT_TARGET ??= identity.arch === 'x64' ? '13.0' : '11.0'
  await packageRepositoryIntelligence({ ...options, repositoryRoot, env })
  try {
    await validateSdkNativeTarget(options.directory, options.target, false)
  } catch (error) {
    await rm(path.join(options.directory, sdkNativeManifest), { force: true })
    throw error
  }
}

/** Production builds assemble all targets; source builds retain a host sibling. */
export async function packageSdkRepositoryIntelligence(
  directory: string,
  options: {
    executable?: string
    assetsDirectory?: string
    mode?: SdkNativeMode
    env?: NodeJS.ProcessEnv
  } = {},
): Promise<void> {
  const env = options.env ?? process.env
  const assets = options.assetsDirectory ?? env.OPENBUFF_SDK_NATIVE_ASSETS_DIR
  const mode =
    options.mode ??
    sdkNativeMode({
      ...env,
      ...(assets ? { OPENBUFF_SDK_NATIVE_ASSETS_DIR: assets } : {}),
    })
  const output = path.resolve(directory)
  if (mode === 'host') {
    if (assets)
      throw new Error(
        'OPENBUFF_SDK_NATIVE_ASSETS_DIR requires production native packaging',
      )
    await rm(path.join(output, 'native'), { recursive: true, force: true })
    await packageSdkNativeTarget({
      directory: output,
      target: `${process.platform}-${process.arch}`,
      executable: options.executable ?? env.OPENBUFF_SDK_INTELLIGENCE_BINARY,
      env,
    })
    return
  }
  if (mode !== 'production')
    throw new Error(`Invalid SDK native packaging mode: ${mode}`)
  if (!assets || !path.isAbsolute(assets))
    throw new Error(
      'SDK production native packaging requires an absolute OPENBUFF_SDK_NATIVE_ASSETS_DIR',
    )
  if (options.executable || env.OPENBUFF_SDK_INTELLIGENCE_BINARY)
    throw new Error(
      'SDK production native packaging requires all five target entries, not a host binary override',
    )
  await validateSdkNativeAssets(assets)
  await mkdir(output, { recursive: true })
  const stage = await mkdtemp(path.join(output, '.native-stage-'))
  try {
    await Promise.all(
      sdkNativeTargets.map(async (target) => {
        const destination = path.join(stage, target)
        await mkdir(destination)
        for (const file of [
          sdkNativeManifest,
          repositoryIntelligenceTarget(target).file,
        ]) {
          await copyFile(
            path.join(assets, target, file),
            path.join(destination, file),
          )
        }
      }),
    )
    await validateSdkNativeAssets(stage)
    await rm(path.join(output, 'native'), { recursive: true, force: true })
    await rename(stage, path.join(output, 'native'))
    // A host-only manifest must never shadow the platform-selected release tree.
    await Promise.all(
      siblingNames.map((file) => rm(path.join(output, file), { force: true })),
    )
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

/** Inventory the verified native package; release candidates always require all five. */
export async function sdkNativePackageMembers(
  dist: string,
  requireProduction = false,
): Promise<string[]> {
  const native = path.join(dist, 'native')
  if (await lstat(native).catch(() => undefined)) {
    await validateSdkNativeAssets(native)
    for (const file of siblingNames) {
      if (await lstat(path.join(dist, file)).catch(() => undefined))
        throw new Error(
          'Production SDK must not contain host-only root native assets',
        )
    }
    return sdkProductionNativeMembers
  }
  if (requireProduction)
    throw new Error(
      'SDK release candidates require all five native targets in dist/native',
    )
  const target = `${process.platform}-${process.arch}`
  await validateSdkNativeTarget(dist, target, false)
  return [
    `dist/${sdkNativeManifest}`,
    `dist/${repositoryIntelligenceTarget(target).file}`,
  ]
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      target: { type: 'string' },
      output: { type: 'string' },
      executable: { type: 'string' },
      help: { type: 'boolean' },
    },
  })
  if (values.help) {
    console.log(
      'Target artifact: bun sdk/scripts/package-native.ts --target <platform-arch> --output <directory> [--executable <absolute-built-artifact>]',
    )
    console.log(
      'SDK assets: OPENBUFF_SDK_NATIVE_MODE=production OPENBUFF_SDK_NATIVE_ASSETS_DIR=<absolute-five-target-root> bun sdk/scripts/package-native.ts <dist-directory>',
    )
  } else {
    const output = values.output ?? positionals[0]
    if (!output || positionals.length > 1)
      throw new Error('Provide one native output directory')
    if (values.target)
      await packageSdkNativeTarget({
        directory: path.resolve(output),
        target: values.target,
        executable: values.executable,
      })
    else
      await packageSdkRepositoryIntelligence(path.resolve(output), {
        executable: values.executable,
      })
  }
}
