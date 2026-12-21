import { createHash } from 'node:crypto'
import path from 'node:path'

import {
  descriptorsForTargetPath,
  targetOperationSupport,
  verificationTargetDescriptor,
  type VerificationTargetDescriptor,
  type VerificationTargetOperation,
} from '@codebuff/common/util/verification-targets'

export type VerificationInventoryFile = Readonly<{
  path: string
  kind: 'file' | 'directory'
  /** Bounded, host-approved manifest text. No commands are read or executed. */
  text?: string
}>

export type VerificationToolObservation = Readonly<{
  available: boolean
  version?: string
  /** Host-verified executable identity, never a digest supplied by project text. */
  executableSha256?: string
  reason?: string
}>

export type VerificationTargetProbe = (
  descriptor: VerificationTargetDescriptor["prerequisites"][number],
) => Promise<VerificationToolObservation>

export type VerificationDiscoveryStatus =
  | 'selected'
  | 'unclassified'
  | 'unknown-descriptor'
  | 'unsupported-operation'
  | 'ambiguous-owner'
  | 'missing-root'
  | 'invalid-input'

export type VerificationDiscoveryReport = Readonly<{
  schemaVersion: 1
  sourcePath: string
  status: VerificationDiscoveryStatus
  descriptor?: VerificationTargetDescriptor
  root?: string
  manifest?: string
  lockfiles: readonly string[]
  packageExports?: unknown
  compilerFlags?: unknown
  recipeId?: string
  owners: readonly Readonly<{ descriptorId: string; root: string; manifest?: string }>[]
  unsupportedReason?: string
  tools: readonly Readonly<{
    tool: string
    status: 'unprobed' | 'available' | 'unavailable' | 'incompatible'
    version?: string
    executableSha256?: string
    reason?: string
  }>[]
  policy: Readonly<{ status: 'unadmitted'; reason: string }>
  enforcement: Readonly<{ status: 'not-requested'; reason: string }>
  coverage: Readonly<{ status: 'discovery-only'; reason: string }>
}>

export const VERIFICATION_LOCKFILES = [
  'Cargo.lock', 'bun.lock', 'bun.lockb', 'package-lock.json',
  'pnpm-lock.yaml', 'yarn.lock', 'uv.lock', 'poetry.lock', 'Pipfile.lock', 'go.sum',
] as const

function normalizeRelative(value: string): string | undefined {
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!normalized || normalized === '.') return ''
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) || /[\u0000-\u001f\u007f]/.test(normalized)) return undefined
  const parts = normalized.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return undefined
  return normalized
}

function parent(relative: string): string {
  const directory = path.posix.dirname(relative)
  return directory === '.' ? '' : directory
}

function basename(relative: string): string {
  const index = relative.lastIndexOf('/')
  return index < 0 ? relative : relative.slice(index + 1)
}

function joinRelative(root: string, name: string): string {
  return root ? `${root}/${name}` : name
}

function manifestText(file: VerificationInventoryFile): unknown {
  if (!file.text?.trim()) return undefined
  try {
    return JSON.parse(file.text)
  } catch {
    return undefined
  }
}

function numericVersion(value: string): number[] | undefined {
  const match = value.match(/\d+(?:\.\d+){0,3}/)
  if (!match) return undefined
  return match[0].split('.').map((part) => Number(part))
}

function compareVersions(actual: string, expected: string): number | undefined {
  const left = numericVersion(actual), right = numericVersion(expected)
  if (!left || !right) return undefined
  for (let index = 0; index < 4; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference) return difference
  }
  return 0
}

function toolObservation(
  observation: VerificationToolObservation,
  descriptor: VerificationTargetDescriptor["prerequisites"][number],
): VerificationDiscoveryReport['tools'][number] {
  const parsedVersion = observation.version ? numericVersion(observation.version) : undefined
  const compare = observation.version && descriptor.minVersion
    ? compareVersions(observation.version, descriptor.minVersion)
    : undefined
  const maximum = observation.version && descriptor.maxExclusiveVersion
    ? compareVersions(observation.version, descriptor.maxExclusiveVersion)
    : undefined
  const versionCompatible = parsedVersion !== undefined &&
    (!descriptor.minVersion || (compare !== undefined && compare >= 0)) &&
    (!descriptor.maxExclusiveVersion || (maximum !== undefined && maximum < 0))
  return {
    tool: descriptor.tool,
    status: observation.available && versionCompatible && /^[a-f0-9]{64}$/.test(observation.executableSha256 ?? '') ? 'available'
      : observation.available && parsedVersion && !versionCompatible ? 'incompatible'
      : 'unavailable',
    ...(observation.version ? { version: observation.version } : {}),
    ...(observation.executableSha256 ? { executableSha256: observation.executableSha256 } : {}),
    ...(!observation.available || !/^[a-f0-9]{64}$/.test(observation.executableSha256 ?? '') || parsedVersion === undefined
      ? { reason: observation.reason ?? 'The host did not provide a usable tool version and verified executable identity.' }
      : !versionCompatible
        ? { reason: `Version ${observation.version} does not satisfy the adapter range.` }
        : {}),
  }
}

type OwnerMatch = {
  descriptor: VerificationTargetDescriptor
  root: string
  manifest?: string
  depth: number
}

/**
 * Pure ownership and recipe selection over host-captured metadata. There is no
 * shell/process adapter in this API: a manifest's commands never execute here.
 */
export async function discoverVerificationTarget(input: {
  projectRoot: string
  targetPath: string
  inventory: readonly VerificationInventoryFile[]
  descriptorId?: string
  rootOverride?: string
  operation?: VerificationTargetOperation
  probe?: VerificationTargetProbe
}): Promise<VerificationDiscoveryReport> {
  const sourcePath = normalizeRelative(input.targetPath)
  const rootOverride = input.rootOverride === undefined ? undefined : normalizeRelative(input.rootOverride)
  const files = input.inventory.map((file) => ({ ...file, normalizedPath: normalizeRelative(file.path) }))
  const byPath = new Map(files.map((file) => [file.normalizedPath, file]))
  const base = {
    schemaVersion: 1 as const,
    sourcePath: sourcePath ?? input.targetPath,
    lockfiles: [] as readonly string[],
    owners: [],
    tools: [],
    policy: { status: 'unadmitted' as const, reason: 'Discovery grants no command, filesystem, network, or cluster authority.' },
    enforcement: { status: 'not-requested' as const, reason: 'An owning root or SDK path policy is not OS confinement.' },
    coverage: { status: 'discovery-only' as const, reason: 'No execution or proof of use occurred during discovery.' },
  }
  if (sourcePath === undefined || (input.rootOverride !== undefined && rootOverride === undefined)) {
    return { ...base, status: 'invalid-input', unsupportedReason: 'Target or root is outside the canonical repository-relative scope.' }
  }
  if (byPath.has(undefined) || byPath.size !== files.length) {
    return { ...base, status: 'invalid-input', unsupportedReason: 'Inventory contains an unsafe or duplicate canonical path.' }
  }
  const selectedDescriptor = input.descriptorId === undefined ? undefined : verificationTargetDescriptor(input.descriptorId)
  if (input.descriptorId !== undefined && !selectedDescriptor) {
    return { ...base, status: 'unknown-descriptor', unsupportedReason: `Unknown verification descriptor "${input.descriptorId}".` }
  }
  const candidates = (selectedDescriptor ? [selectedDescriptor] : descriptorsForTargetPath(sourcePath)) as VerificationTargetDescriptor[]
  if (candidates.length === 0) {
    return { ...base, status: 'unclassified', unsupportedReason: 'No registered verification descriptor accepts this input.' }
  }
  if (candidates.length === 1 && input.operation) {
    const supported = targetOperationSupport(candidates[0]!, input.operation)
    if (!supported.supported) return { ...base, descriptor: candidates[0], status: 'unsupported-operation', unsupportedReason: supported.reason }
  }

  const targetDirectory = parent(sourcePath)
  const roots: OwnerMatch[] = candidates.flatMap((descriptor) => {
    if (rootOverride !== undefined) {
      if (descriptor.rootMarkers.length > 0) {
        const marker = descriptor.rootMarkers.find((marker) => files.some((file) =>
          file.normalizedPath === joinRelative(rootOverride, marker) && file.kind === 'file'))
        if (!marker) return []
        return [{ descriptor, root: rootOverride, manifest: joinRelative(rootOverride, marker), depth: Number.MAX_SAFE_INTEGER }]
      }
      return [{ descriptor, root: rootOverride, depth: Number.MAX_SAFE_INTEGER }]
    }
    const matches: Array<{ descriptor: VerificationTargetDescriptor; root: string; manifest: string; depth: number }> = []
    let current = targetDirectory
    for (;;) {
      for (const marker of descriptor.rootMarkers) {
        const manifest = joinRelative(current, marker)
        if (files.some((file) => file.normalizedPath === manifest && (file.kind === 'file' || file.kind === 'directory'))) {
          matches.push({ descriptor, root: current, manifest, depth: current.split('/').filter(Boolean).length })
        }
      }
      if (!current) break
      current = parent(current)
    }
    if (matches.length > 0) {
      const nearestDepth = Math.max(...matches.map((match) => match.depth))
      const nearest = matches.filter((match) => match.depth === nearestDepth)
      const uniqueOwners = new Map<string, typeof nearest[number]>()
      for (const match of nearest) {
        const key = `${match.descriptor.id}\0${match.root}`
        const existing = uniqueOwners.get(key)
        if (!existing || match.descriptor.manifestNames.indexOf(basename(match.manifest)) <
          existing.descriptor.manifestNames.indexOf(basename(existing.manifest))) {
          uniqueOwners.set(key, match)
        }
      }
      return [...uniqueOwners.values()]
    }
    if (descriptor.rootMarkers.length > 0) {
      // A missing manifest can make one descriptor unusable. It must never
      // hide another plausible owner for an ambiguous suffix.
      return candidates.length > 1
        ? [{ descriptor, root: rootOverride ?? '', manifest: undefined, depth: -1 }]
        : []
    }
    // Artifact-only profiles can be meaningful without a source manifest. Other
    // descriptors remain discovered but have an explicitly undeclared root.
    return [{ descriptor, root: rootOverride ?? '', manifest: undefined, depth: -1 }]
  })
  if (roots.length === 0) {
    return { ...base, descriptor: selectedDescriptor ?? candidates[0], status: 'missing-root', unsupportedReason: 'The required root manifest or explicit override was not observed.' }
  }
  const deepestOwnerDepth = Math.max(...roots.map((entry) => entry.depth))
  const selected = roots.filter((entry) => entry.depth === deepestOwnerDepth)
  const owner = selected[0]
  const owners = selected.map(({ descriptor, root, manifest }) => ({ descriptorId: descriptor.id, root, manifest }))
  if (selected.length !== 1 || !owner) {
    return { ...base, status: 'ambiguous-owner', owners, unsupportedReason: 'Multiple plausible owning targets require an explicit descriptor and root selection before freezing a recipe.' }
  }
  const descriptor = owner.descriptor
  const manifest = owner.manifest
  if (input.operation) {
    const supported = targetOperationSupport(descriptor, input.operation)
    if (!supported.supported) {
      return { ...base, status: 'unsupported-operation', descriptor, root: owner.root, ...(manifest ? { manifest } : {}), owners, unsupportedReason: supported.reason }
    }
  }
  const marker = byPath.get(manifest)
  const metadata = manifest && marker && basename(manifest).endsWith('.json') ? manifestText(marker) : undefined
  const manifestRoot = owner.root
  const configNames = descriptor.languageId === 'typescript' || descriptor.id === 'language.typescript'
    ? ['tsconfig.json', 'jsconfig.json'] : []
  const configPaths = [...new Set([...descriptor.rootMarkers, ...configNames])]
    .map((name) => joinRelative(manifestRoot, name)).filter((file) => byPath.has(file)).sort()
  const compilerMetadata = configNames.map((name) => byPath.get(joinRelative(manifestRoot, name))).filter((file) => file?.kind === 'file')
    .map((file) => manifestText(file!) as { compilerOptions?: unknown } | undefined)
    .find((config) => config?.compilerOptions !== undefined)
  const compilerFlags = compilerMetadata?.compilerOptions ?? (metadata as { compilerOptions?: unknown } | undefined)?.compilerOptions
  const lockfiles = VERIFICATION_LOCKFILES.flatMap((name) => {
    let current = manifestRoot
    for (;;) {
      const candidate = joinRelative(current, name)
      if (files.some((file) => file.normalizedPath === candidate && file.kind === 'file')) return [candidate]
      if (!current) return []
      current = parent(current)
    }
  })
  const testCommandDeclared = Boolean(metadata && typeof metadata === 'object' &&
    typeof (metadata as { scripts?: { test?: unknown } }).scripts?.test === 'string')
  const recipeId = createHash('sha256').update(JSON.stringify({
    schemaVersion: 1,
    descriptorId: descriptor.id,
    dialect: descriptor.dialect,
    projectScope: path.resolve(input.projectRoot),
    targetPath: sourcePath,
    root: manifestRoot,
    manifest,
    // This is discovery metadata identity, not a transitive executable input manifest.
    metadata: [...new Set([...(manifest ? [manifest] : []), ...configPaths, ...lockfiles])].sort().map((file) => {
      const entry = byPath.get(file)!
      return [file, entry.kind, entry.text === undefined ? null : createHash('sha256').update(entry.text).digest('hex')]
    }),
    operation: input.operation ?? null,
    testCommandDeclared,
    packageExports: metadata && typeof metadata === 'object' && 'exports' in metadata ? (metadata as { exports?: unknown }).exports : undefined,
  })).digest('hex')
  const tools: Array<VerificationDiscoveryReport['tools'][number]> = descriptor.prerequisites.map((prerequisite) => ({ tool: prerequisite.tool, status: 'unprobed' as const }))
  for (const [index, prerequisite] of descriptor.prerequisites.entries()) {
    if (!input.probe) continue
    try {
      tools[index] = toolObservation(await input.probe(prerequisite), prerequisite)
    } catch {
      tools[index] = { tool: prerequisite.tool, status: 'unavailable', reason: 'The host toolchain probe failed.' }
    }
  }
  return {
    ...base,
    status: 'selected',
    descriptor,
    root: manifestRoot,
    ...(manifest ? { manifest } : {}),
    lockfiles,
    ...(metadata && typeof metadata === 'object' && 'exports' in metadata ? { packageExports: (metadata as { exports?: unknown }).exports } : {}),
    ...(compilerFlags !== undefined ? { compilerFlags } : {}),
    recipeId,
    owners,
    tools,
  }
}
