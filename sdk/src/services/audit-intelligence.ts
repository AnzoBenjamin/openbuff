import { createHash } from 'node:crypto'
import fs from 'node:fs'
import type { BigIntStats } from 'node:fs'
import path from 'node:path'

import {
  decodeReadCapabilityToken,
  readCapabilityMatchesScope,
  type ReadCapabilityIssuer,
} from '@codebuff/common/util/content-hash'
import {
  auditSubsystemId,
  type AuditReadProof,
} from '@codebuff/common/tools/params/tool/audit-intelligence'

const ignored = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
])
export const ignoredLiveStateDirectories = [
  '.openbuff',
  '.codebuff-index',
  '.omx',
  '.tmp',
  'debug',
  'scratch-logs',
] as const
const artifactDirectories = new Set(['release', 'release-staging', 'bin'])
export const ignoredLiveStateFileSuffixes = [
  '.log',
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
] as const
const ignoredLiveStateDirectorySet = new Set<string>(
  ignoredLiveStateDirectories,
)
const ignoredLiveStateFileSuffixList: readonly string[] =
  ignoredLiveStateFileSuffixes

export function isIgnoredPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/')
  const segments = normalized.split('/')
  if (normalized.startsWith('.agents/sessions/')) return true
  const artifactIndex = segments.findIndex((segment) =>
    artifactDirectories.has(segment),
  )
  if (
    segments.some(
      (segment, index) =>
        ignoredLiveStateDirectorySet.has(segment) &&
        !(segment === 'debug' && artifactIndex >= 0 && index > artifactIndex),
    )
  )
    return true
  return ignoredLiveStateFileSuffixList.some((suffix) =>
    normalized.endsWith(suffix),
  )
}
const sourceExtensions = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.cs',
  '.cpp',
  '.c',
  '.rb',
  '.php',
  '.swift',
  '.kt',
  '.gd',
])
const testPattern =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i
const docPattern = /(?:^|\/)(?:README|CHANGELOG|ROADMAP|docs?\/)/i
const generatedPattern = /(?:\.generated\.|\/generated\/|\/dist\/|\/build\/)/i
export const auditDomains = [
  'security',
  'correctness',
  'state-mutation',
  'error-handling',
  'performance',
  'dependency-hygiene',
  'test-coverage',
  'api-contract',
] as const
export type AuditDomain = (typeof auditDomains)[number]

export type CodebaseInventory = {
  schemaVersion: 1
  snapshotId: string
  root: string
  files: string[]
  subsystems: Array<{
    id: string
    files: number
    sourceFiles: number
    tests: number
    docs: number
  }>
  entrypoints: string[]
  manifests: string[]
  routes: string[]
  commands: string[]
  publicApis: string[]
  tests: string[]
  generatedFiles: string[]
  capabilityPacket: { languages: string[]; frameworks: string[] }
  uncoveredDirectories: string[]
  scope?: string[]
  sourceBinding?: {
    status: 'complete'
    identity: 'full-file-sha256'
    shippedMembership: 'all-non-live-entries'
    symlinkIdentity: 'link-target-bytes'
    shippedSourceFiles: string[]
  }
  directoryDispositions?: Array<{
    id: string
    status:
      'inventoried' | 'generated' | 'live-state' | 'out-of-scope' | 'empty'
    reason: string
  }>
}

const maxFileBytes = 256_000
const readChunkBytes = 64 * 1024
const maxDirectoryDepth = 128
const maxBatchFeatures = 16
const maxFeatureLength = 1024
const asyncCheckpointStride = 64
const failurePattern = /error|retry|cancel|timeout|empty|loading|permission/i

function sameSourceMetadata(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  )
}

function changed(relative: string): Error {
  return new Error(
    `Source changed during snapshot attestation: ${relative || '.'}`,
  )
}

type AuditRead = {
  fd: number
  buffer: Buffer
  offset: number
  length: number
  position: number
}

type AuditStep = AuditRead | { directory: string } | undefined
type AuditStepResult = number | fs.Dirent[]

type AuditCapture = {
  inventory: CodebaseInventory
  featureRecords: FeatureCompletenessRecord[]
}

type AuditReadWitness = { rawHash: string; bytes: number }
// Only observations made by the confined capture participate. A serialized
// inventory (even with the right snapshot ID) cannot supply its own witnesses.
const readWitnesses = new WeakMap<
  CodebaseInventory,
  {
    root: string
    snapshotId: string
    files: ReadonlyMap<string, AuditReadWitness>
  }
>()

// A caller-supplied receipt can propose evidence, not create a captured record.
const capturedFeatureRoots = new WeakMap<FeatureCompletenessRecord, string>()

function captureFeatureRecord(record: FeatureCompletenessRecord, root: string) {
  for (const paths of Object.values(record.evidence)) Object.freeze(paths)
  Object.freeze(record.evidence)
  Object.freeze(record.missing)
  capturedFeatureRoots.set(Object.freeze(record), root)
  return record
}

function* captureAudit(
  cwd: string,
  scope: string[] | undefined,
  features: readonly string[],
  readPaths: readonly string[],
): Generator<AuditStep, AuditCapture, AuditStepResult> {
  const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants
  if (
    process.platform !== 'linux' ||
    !O_NOFOLLOW ||
    !O_DIRECTORY ||
    !O_NONBLOCK
  )
    throw new Error('Audit source attestation requires Linux /proc/self/fd')
  if (features.length > maxBatchFeatures)
    throw new Error(
      `An audit batch can contain at most ${maxBatchFeatures} features`,
    )
  if (features.some((feature) => feature.length > maxFeatureLength))
    throw new Error(
      `An audit feature can contain at most ${maxFeatureLength} characters`,
    )
  const root = path.resolve(cwd)
  const requested = scope?.length ? [...scope] : undefined
  const scopeExact = new Set(requested)
  const scopePrefixes = new Set(
    requested?.map((prefix) => prefix.replace(/\/$/, '')),
  )
  const scopeParents = new Set<string>()
  for (const prefix of scopeExact) {
    for (
      let i = prefix.lastIndexOf('/');
      i > 0;
      i = prefix.lastIndexOf('/', i - 1)
    ) {
      scopeParents.add(prefix.slice(0, i))
    }
  }
  const inScope = (relative: string) => {
    if (!requested || scopeExact.has(relative)) return true
    for (
      let i = relative.lastIndexOf('/');
      i >= 0;
      i = relative.lastIndexOf('/', i - 1)
    ) {
      if (scopePrefixes.has(relative.slice(0, i))) return true
    }
    return false
  }
  const probes = features.map((feature) => {
    const terms = new Set(feature.toLowerCase().match(/[a-z0-9]{3,}/g))
    return {
      feature,
      // Only literal ASCII terms enter the alternation.
      pattern: terms.size ? new RegExp([...terms].join('|')) : undefined,
      matches: new Set<string>(),
    }
  })
  const wantsContent = probes.some(({ pattern }) => pattern !== undefined)
  const failureStates = new Set<string>()
  const buffer = Buffer.allocUnsafe(
    wantsContent ? maxFileBytes : readChunkBytes,
  )
  const eofProbe = Buffer.allocUnsafe(1)
  const records: Array<{ file: string; frame: string }> = []
  const selectedReads = new Set(readPaths)
  const observedReads = new Map<string, AuditReadWitness>()
  const topDirectories: string[] = []

  function* readSource(
    lookup: string,
    relative: string,
    wasLink: boolean,
  ): Generator<AuditStep, void, AuditStepResult> {
    const stat = fs.lstatSync(lookup, { bigint: true })
    const contentHash = createHash('sha256')
    if (wasLink) {
      if (!stat.isSymbolicLink()) throw changed(relative)
      // Link text is structural evidence only. Never open or classify its target.
      contentHash.update(fs.readlinkSync(lookup, { encoding: 'buffer' }))
      if (!sameSourceMetadata(stat, fs.lstatSync(lookup, { bigint: true })))
        throw changed(relative)
    } else {
      if (!stat.isFile()) throw changed(relative)
      const fd = fs.openSync(lookup, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
      const size = Number(stat.size)
      const retain = wantsContent && size <= maxFileBytes
      try {
        const before = fs.fstatSync(fd, { bigint: true })
        if (!sameSourceMetadata(stat, before) || !Number.isSafeInteger(size))
          throw changed(relative)
        // Bound the stream to the opened size, even if a writer keeps appending.
        for (let position = 0; position < size;) {
          const offset = retain ? position : 0
          const length = Math.min(readChunkBytes, size - position)
          const count = (yield {
            fd,
            buffer,
            offset,
            length,
            position,
          }) as number
          if (count === 0) throw changed(relative)
          contentHash.update(buffer.subarray(offset, offset + count))
          position += count
        }
        // Check for actual EOF without streaming past the admitted size (e.g.
        // if a writer appends or a pseudo-file exposes a nonstandard size).
        const extra = yield {
          fd,
          buffer: eofProbe,
          offset: 0,
          length: 1,
          position: size,
        }
        if (
          extra !== 0 ||
          !sameSourceMetadata(before, fs.fstatSync(fd, { bigint: true })) ||
          !sameSourceMetadata(before, fs.lstatSync(lookup, { bigint: true }))
        )
          throw changed(relative)
      } finally {
        fs.closeSync(fd)
      }
      if (wantsContent) {
        const name = relative.toLowerCase()
        const text = retain
          ? buffer.toString('utf8', 0, size).toLowerCase()
          : ''
        let matched = false
        for (const { pattern, matches } of probes) {
          if (pattern && (pattern.test(name) || pattern.test(text))) {
            matches.add(relative)
            matched = true
          }
        }
        if (matched && failurePattern.test(text)) failureStates.add(relative)
      }
    }
    const digest = contentHash.digest('hex')
    if (!wasLink && selectedReads.has(relative))
      observedReads.set(relative, {
        rawHash: `sha256:${digest}`,
        bytes: Number(stat.size),
      })
    // Preserve the v2 ordering and framing, including full binary/tail bytes
    // and link text. Bodies cannot impersonate another source record.
    records.push({
      file: relative,
      frame:
        JSON.stringify([
          relative,
          stat.mode.toString(),
          wasLink ? 'link' : 'file',
          digest,
        ]) + '\n',
    })
  }

  function* walk(
    lookup: string,
    relative: string,
    depth: number,
    artifactsOnly: boolean,
    inArtifact: boolean,
  ): Generator<AuditStep, void, AuditStepResult> {
    if (depth > maxDirectoryDepth)
      throw new Error('Audit directory depth limit exceeded')
    const before = fs.lstatSync(lookup, { bigint: true })
    if (!before.isDirectory()) throw changed(relative)
    const fd = fs.openSync(lookup, O_RDONLY | O_NOFOLLOW | O_DIRECTORY)
    try {
      if (!sameSourceMetadata(before, fs.fstatSync(fd, { bigint: true })))
        throw changed(relative)
      // Resolve each child relative to its held parent, never by re-opening
      // a multi-component path that may have been replaced with a symlink.
      const held = `/proc/self/fd/${fd}`
      // O_NOFOLLOW on the root protects only its final component. Verify
      // the held root before I/O so a symlinked ancestor cannot silently
      // point the scan at a different workspace.
      if (!relative && fs.readlinkSync(held) !== root) throw changed(relative)
      for (const entry of (yield { directory: held }) as fs.Dirent[]) {
        yield undefined
        if (entry.name.includes('\\') || entry.name.includes('\ufffd'))
          throw new Error(`Unsupported audit filename in ${relative || '.'}`)
        const file = relative ? `${relative}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          if (!relative) topDirectories.push(entry.name)
          if (
            file === '.agents/sessions' ||
            isIgnoredPath(file) ||
            entry.name === '.git' ||
            entry.name === 'node_modules' ||
            (!inScope(file) && !scopeParents.has(file))
          )
            continue
          const shipped = inArtifact || artifactDirectories.has(entry.name)
          yield* walk(
            `${held}/${entry.name}`,
            file,
            depth + 1,
            !shipped && (artifactsOnly || ignored.has(entry.name)),
            shipped,
          )
        } else if (
          (entry.isFile() || entry.isSymbolicLink()) &&
          !artifactsOnly &&
          !ignored.has(entry.name) &&
          !isIgnoredPath(file) &&
          inScope(file)
        ) {
          yield* readSource(
            `${held}/${entry.name}`,
            file,
            entry.isSymbolicLink(),
          )
        }
      }
      if (
        !sameSourceMetadata(before, fs.lstatSync(lookup, { bigint: true })) ||
        (!relative && fs.readlinkSync(held) !== root)
      )
        throw changed(relative)
    } finally {
      fs.closeSync(fd)
    }
  }

  yield* walk(root, '', 0, false, false)
  const hash = createHash('sha256').update('openbuff-source-snapshot-v2\n')
  const files: string[] = []
  for (const { file, frame } of yield* orderRecords(records)) {
    yield undefined
    files.push(file)
    hash.update(frame)
  }
  const inventory = yield* buildInventory(
    root,
    requested,
    files,
    topDirectories,
    hash.digest('hex'),
  )
  const candidates = new Set<string>()
  const entrypoints = new Set<string>()
  if (probes.length) {
    const entrypointGroups = [
      inventory.entrypoints,
      inventory.routes,
      inventory.commands,
    ]
    for (const group of entrypointGroups) {
      for (const file of group) {
        candidates.add(file)
        entrypoints.add(file)
        yield undefined
      }
    }
    for (const group of [
      inventory.publicApis,
      inventory.tests,
      inventory.files,
    ]) {
      for (const file of group) {
        candidates.add(file)
        yield undefined
      }
    }
  }
  const featureRecords: FeatureCompletenessRecord[] = []
  for (const { feature, matches } of probes) {
    const record = yield* classifyFeature(
      feature,
      inventory.snapshotId,
      candidates,
      matches,
      entrypoints,
      failureStates,
    )
    featureRecords.push(captureFeatureRecord(record, root))
  }
  if (observedReads.size)
    readWitnesses.set(inventory, {
      root,
      snapshotId: inventory.snapshotId,
      files: observedReads,
    })
  return { inventory, featureRecords }
}

// V2 uses lexical order. Sort fixed-size runs and checkpoint during merging.
function* orderRecords<T extends { file: string }>(
  records: T[],
): Generator<AuditStep, T[], AuditStepResult> {
  const compare = (a: T, b: T) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : 0
  const chunkSize = 1024
  if (records.length <= chunkSize) return records.sort(compare)
  for (let from = 0; from < records.length; from += chunkSize) {
    const chunk = records.slice(from, from + chunkSize).sort(compare)
    for (let i = 0; i < chunk.length; i++) records[from + i] = chunk[i]!
    yield undefined
  }
  let scratch = new Array<T>(records.length)
  for (let width = chunkSize; width < records.length; width *= 2) {
    for (let start = 0; start < records.length; start += width * 2) {
      let left = start
      const mid = Math.min(start + width, records.length)
      let right = mid
      const end = Math.min(right + width, records.length)
      for (let i = start; i < end; i++) {
        scratch[i] =
          right === end ||
          (left < mid && compare(records[left]!, records[right]!) <= 0)
            ? records[left++]!
            : records[right++]!
        yield undefined
      }
    }
    ;[records, scratch] = [scratch, records]
  }
  return records
}

export function captureAuditSnapshot(
  cwd: string,
  scope?: string[],
  features: readonly string[] = [],
  readPaths: readonly string[] = [],
): AuditCapture {
  const scan = captureAudit(cwd, scope, features, readPaths)
  try {
    let state = scan.next()
    while (!state.done) {
      const step = state.value
      state = scan.next(
        !step
          ? 0
          : 'directory' in step
            ? fs.readdirSync(step.directory, { withFileTypes: true })
            : fs.readSync(
                step.fd,
                step.buffer,
                step.offset,
                step.length,
                step.position,
              ),
      )
    }
    return state.value
  } finally {
    scan.return(undefined as never)
  }
}

// The batch driver uses the same capture and checks as the sync exports. Wait
// for any in-flight read before unwinding; no descriptor is closed under I/O.
export async function captureAuditSnapshotAsync(
  cwd: string,
  scope: string[] | undefined,
  features: readonly string[],
  signal?: AbortSignal,
  readPaths: readonly string[] = [],
): Promise<AuditCapture> {
  const scan = captureAudit(cwd, scope, features, readPaths)
  try {
    signal?.throwIfAborted()
    let state = scan.next()
    let steps = 0
    while (!state.done) {
      let result: AuditStepResult = 0
      const step = state.value
      if (step && 'directory' in step) {
        result = await fs.promises.readdir(step.directory, {
          withFileTypes: true,
        })
      } else if (step) {
        result = await new Promise<number>((resolve, reject) => {
          fs.read(
            step.fd,
            step.buffer,
            step.offset,
            step.length,
            step.position,
            (error, bytesRead) => (error ? reject(error) : resolve(bytesRead)),
          )
        })
      } else if (++steps % asyncCheckpointStride === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      signal?.throwIfAborted()
      state = scan.next(result)
    }
    return state.value
  } finally {
    scan.return(undefined as never)
  }
}

export function inspectCodebaseStructure(
  cwd: string,
  scope?: string[],
): CodebaseInventory {
  return captureAuditSnapshot(cwd, scope).inventory
}

function* buildInventory(
  root: string,
  scope: string[] | undefined,
  files: string[],
  topDirectories: string[],
  snapshotId: string,
): Generator<AuditStep, CodebaseInventory, AuditStepResult> {
  const subsystemMap = new Map<
    string,
    CodebaseInventory['subsystems'][number]
  >()
  const manifests: string[] = []
  const tests: string[] = []
  const entrypoints: string[] = []
  const routes: string[] = []
  const commands: string[] = []
  const publicApis: string[] = []
  const generatedFiles: string[] = []
  const shippedSourceFiles: string[] = []
  const languages = new Set<string>()
  const extensionLanguages: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.py': 'python',
    '.rs': 'rust',
    '.go': 'go',
    '.java': 'java',
    '.cs': 'csharp',
    '.cpp': 'cpp',
    '.c': 'c',
    '.rb': 'ruby',
    '.php': 'php',
    '.swift': 'swift',
    '.kt': 'kotlin',
    '.gd': 'gdscript',
  }
  const frameworkSignals: Array<[RegExp, string]> = [
    [/(^|\/)next\.config\./, 'nextjs'],
    [/(^|\/)vite\.config\./, 'vite'],
    [/(^|\/)angular\.json$/, 'angular'],
    [/(^|\/)svelte\.config\./, 'svelte'],
    [/(^|\/)Cargo\.toml$/, 'cargo'],
    [/(^|\/)go\.mod$/, 'go-modules'],
    [/(^|\/)pyproject\.toml$/, 'python-packaging'],
    [/(^|\/)project\.godot$/, 'godot'],
  ]
  const manifest =
    /(^|\/)(package\.json|Cargo\.toml|pyproject\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|Package\.swift|project\.godot)$/
  const frameworkMatches = new Set<string>()
  for (const file of files) {
    yield undefined
    const id = auditSubsystemId(file)
    let tally = subsystemMap.get(id)
    if (!tally) {
      tally = { id, files: 0, sourceFiles: 0, tests: 0, docs: 0 }
      subsystemMap.set(id, tally)
    }
    tally.files++
    const language = extensionLanguages[path.extname(file).toLowerCase()]
    if (language) {
      languages.add(language)
      tally.sourceFiles++
    }
    if (testPattern.test(file)) {
      tally.tests++
      tests.push(file)
    }
    if (docPattern.test(file)) tally.docs++
    if (manifest.test(file)) manifests.push(file)
    if (/(^|\/)(index|main|app|server|cli)\.[^.]+$/i.test(file))
      entrypoints.push(file)
    if (
      /(^|\/)(routes?|pages?|app)\//i.test(file) ||
      /route\.[^.]+$/i.test(file)
    )
      routes.push(file)
    if (/(^|\/)(commands?|scripts)\//i.test(file)) commands.push(file)
    if (
      /(^|\/)(index|mod|lib)\.[^.]+$/i.test(file) ||
      /(^|\/)exports?\.[^.]+$/i.test(file)
    )
      publicApis.push(file)
    if (generatedPattern.test(file)) generatedFiles.push(file)
    if (file.split('/').some((segment) => artifactDirectories.has(segment)))
      shippedSourceFiles.push(file)
    for (const [pattern, framework] of frameworkSignals) {
      if (!frameworkMatches.has(framework) && pattern.test(file))
        frameworkMatches.add(framework)
    }
  }
  const frameworks = frameworkSignals
    .map(([, id]) => id)
    .filter((id) => frameworkMatches.has(id))
  const scopeDirectories =
    scope && new Set(scope.map((prefix) => prefix.split('/', 1)[0]!))
  const directoryDispositions: NonNullable<
    CodebaseInventory['directoryDispositions']
  > = []
  for (const id of topDirectories) {
    yield undefined
    if (subsystemMap.has(id))
      directoryDispositions.push({
        id,
        status: 'inventoried',
        reason: 'Included in source snapshot',
      })
    else if (ignored.has(id))
      directoryDispositions.push({
        id,
        status: 'generated',
        reason: 'Dependency, VCS or generated directory',
      })
    else if (ignoredLiveStateDirectorySet.has(id))
      directoryDispositions.push({
        id,
        status: 'live-state',
        reason: 'Runtime state excluded from source identity',
      })
    else if (scopeDirectories && !scopeDirectories.has(id))
      directoryDispositions.push({
        id,
        status: 'out-of-scope',
        reason: 'Excluded by requested scope',
      })
    else
      directoryDispositions.push({
        id,
        status: 'empty',
        reason: 'No included source files',
      })
  }
  return {
    schemaVersion: 1,
    snapshotId,
    root,
    ...(scope ? { scope } : {}),
    files,
    subsystems: [...subsystemMap.values()],
    entrypoints,
    manifests,
    routes,
    commands,
    publicApis,
    tests,
    generatedFiles,
    capabilityPacket: { languages: [...languages], frameworks },
    uncoveredDirectories: [],
    directoryDispositions,
    sourceBinding: {
      status: 'complete',
      identity: 'full-file-sha256',
      shippedMembership: 'all-non-live-entries',
      symlinkIdentity: 'link-target-bytes',
      shippedSourceFiles,
    },
  }
}

export type FeatureCompletenessRecord = {
  feature: string
  snapshotId?: string
  evidenceKind: 'heuristic' | 'verified'
  maturity?: 'unknown' | 'absent' | 'partial' | 'unwired'
  inspectionStatus?: 'complete' | 'partial'
  evidence: {
    entrypoints: string[]
    implementation: string[]
    consumers: string[]
    tests: string[]
    docs: string[]
    failureStates: string[]
  }
  status:
    | 'complete'
    | 'partial'
    | 'implemented_but_unreachable'
    | 'documented_but_unimplemented'
    | 'tested_without_runtime_wiring'
    | 'runtime_wired_without_failure_coverage'
    | 'unknown'
  missing: string[]
}

export function inspectFeatureCompleteness(
  cwd: string,
  feature: string,
  inventory: CodebaseInventory,
): FeatureCompletenessRecord {
  if (path.resolve(cwd) !== inventory.root)
    throw new Error('Audit inventory belongs to a different root')
  const { inventory: observed, featureRecords } = captureAuditSnapshot(
    cwd,
    inventory.scope,
    [feature],
  )
  if (observed.snapshotId !== inventory.snapshotId)
    throw new Error(
      'The codebase snapshot is stale. Re-run inspect_codebase_structure.',
    )
  return featureRecords[0]!
}

function* classifyFeature(
  feature: string,
  snapshotId: string,
  candidates: ReadonlySet<string>,
  matches: ReadonlySet<string>,
  entrypoints: ReadonlySet<string>,
  failureStates: ReadonlySet<string>,
): Generator<AuditStep, FeatureCompletenessRecord, AuditStepResult> {
  const evidence: FeatureCompletenessRecord['evidence'] = {
    entrypoints: [],
    implementation: [],
    consumers: [],
    tests: [],
    docs: [],
    failureStates: [],
  }
  for (const file of candidates) {
    yield undefined
    if (!matches.has(file)) continue
    if (entrypoints.has(file)) evidence.entrypoints.push(file)
    if (testPattern.test(file)) evidence.tests.push(file)
    else if (sourceExtensions.has(path.extname(file).toLowerCase()))
      evidence.implementation.push(file)
    if (/(?:cli|ui|components?|pages?|routes?|sdk)\//i.test(file))
      evidence.consumers.push(file)
    if (docPattern.test(file)) evidence.docs.push(file)
    if (failureStates.has(file)) evidence.failureStates.push(file)
  }
  const missing = Object.entries(evidence)
    .filter(([, value]) => value.length === 0)
    .map(([key]) => key)
  let status: FeatureCompletenessRecord['status'] =
    missing.length === 0 ? 'unknown' : 'partial'
  if (!evidence.implementation.length && evidence.docs.length)
    status = 'documented_but_unimplemented'
  else if (
    evidence.implementation.length &&
    !evidence.entrypoints.length &&
    !evidence.consumers.length
  )
    status = 'implemented_but_unreachable'
  else if (evidence.tests.length && !evidence.entrypoints.length)
    status = 'tested_without_runtime_wiring'
  else if (evidence.entrypoints.length && !evidence.failureStates.length)
    status = 'runtime_wired_without_failure_coverage'
  else if (matches.size === 0) status = 'unknown'
  return {
    feature,
    snapshotId,
    evidenceKind: 'heuristic',
    maturity: 'unknown',
    inspectionStatus: 'partial',
    evidence,
    status,
    missing,
  }
}

export type AuditReadEvidence = {
  issuer: ReadCapabilityIssuer
  proofs: readonly AuditReadProof[]
}

export function confirmedAuditReads(
  inventory: CodebaseInventory,
  evidence?: AuditReadEvidence,
): ReadonlySet<string> {
  const confirmed = new Set<string>()
  const capture = readWitnesses.get(inventory)
  if (
    !evidence ||
    !capture ||
    capture.root !== inventory.root ||
    capture.snapshotId !== inventory.snapshotId ||
    path.resolve(evidence.issuer.projectId) !== capture.root
  )
    return confirmed
  for (const proof of evidence.proofs) {
    const observed = capture.files.get(proof.path)
    if (!observed) continue
    const decoded = decodeReadCapabilityToken(proof.read_capability)
    if (
      typeof decoded === 'string' ||
      decoded.tokenVersion !== 'v4' ||
      !readCapabilityMatchesScope(decoded, {
        ...evidence.issuer,
        path: proof.path,
      })
    )
      continue
    const basis = decoded.rawBasis
    // An adapter/display view, a range, or an after-edit capability is not
    // this checked whole-file descriptor read. The exact raw digest also
    // needs to agree with the independently re-attested audit snapshot.
    if (
      basis?.scope === 'whole' &&
      basis.view === 'descriptor' &&
      basis.coherence === 'checked' &&
      basis.documentRawHash === observed.rawHash &&
      basis.documentBytes === observed.bytes
    )
      confirmed.add(proof.path)
  }
  return confirmed
}

export function promoteFeatureEvidence(
  record: FeatureCompletenessRecord,
  inventory: CodebaseInventory,
  evidence?: AuditReadEvidence | readonly string[],
) {
  // Historical callers may still pass path lists, but those confer no authority.
  return assessFeatureEvidence(
    record,
    inventory,
    new Set(inventory.files),
    evidence && 'issuer' in evidence
      ? confirmedAuditReads(inventory, evidence)
      : new Set(),
    new Map(),
  )
}

function assessFeatureEvidence(
  record: FeatureCompletenessRecord,
  inventory: CodebaseInventory,
  inventoryFiles: ReadonlySet<string>,
  confirmed: ReadonlySet<string>,
  exclusions: ReadonlyMap<string, string>,
) {
  const paths = new Set(Object.values(record.evidence).flat())
  const outside = [...paths].filter(
    (file) => !inventoryFiles.has(file) || exclusions.has(auditSubsystemId(file)),
  )
  const unread = [...paths].filter((file) => !confirmed.has(file))
  const authoritative = capturedFeatureRoots.get(record) === inventory.root
  const reason =
    record.snapshotId !== inventory.snapshotId
      ? 'snapshot_mismatch'
      : !authoritative
        ? 'unverified_feature_receipt'
        : !paths.size || outside.length
          ? 'incomplete_source_evidence'
          : unread.length
            ? 'unverified_evidence'
            : undefined
  const checked = reason === undefined
  const assessed: FeatureCompletenessRecord = {
    ...record,
    evidenceKind: checked ? 'verified' : 'heuristic',
    inspectionStatus: checked ? 'complete' : 'partial',
    maturity: record.maturity ?? 'unknown',
  }
  return {
    record: authoritative
      ? captureFeatureRecord(assessed, inventory.root)
      : assessed,
    verified: checked,
    unattested: [
      ...new Set([
        ...outside,
        ...unread,
        ...(reason === 'snapshot_mismatch' ? ['snapshot_id'] : []),
      ]),
    ],
    reason,
  }
}

export type AuditCoverageReceipt = {
  schemaVersion: 1
  snapshotId: string
  shardId: string
  subsystemIds: string[]
  files: string[]
  domains: AuditDomain[]
}

export function evaluateAuditCoverage(params: {
  inventory: CodebaseInventory
  structuralReceipts: AuditCoverageReceipt[]
  invalidStructuralReceipts?: readonly string[]
  featureRecords: FeatureCompletenessRecord[]
  outOfScope?: Array<{ id: string; reason: string }>
  readEvidence?: AuditReadEvidence
}) {
  const exclusions = new Map(
    (params.outOfScope ?? []).map((item) => [item.id, item.reason]),
  )
  const inventoryFiles = new Set(params.inventory.files)
  const invalidReceipts = [...(params.invalidStructuralReceipts ?? [])]
  const coveredFiles = new Set<string>()
  const domainsBySubsystem = new Map<string, Set<AuditDomain>>()
  for (const receipt of params.structuralReceipts) {
    const fileSubsystems = new Set(receipt.files.map(auditSubsystemId))
    if (
      receipt.schemaVersion !== 1 ||
      receipt.snapshotId !== params.inventory.snapshotId ||
      !receipt.shardId ||
      !receipt.files.length ||
      !receipt.subsystemIds.length ||
      !receipt.domains.length ||
      !receipt.files.every((file) => inventoryFiles.has(file)) ||
      !receipt.subsystemIds.every((id) => fileSubsystems.has(id))
    ) {
      invalidReceipts.push(receipt.shardId)
      continue
    }
    for (const file of receipt.files) coveredFiles.add(file)
    for (const id of receipt.subsystemIds) {
      let domains = domainsBySubsystem.get(id)
      if (!domains) domainsBySubsystem.set(id, (domains = new Set()))
      for (const domain of receipt.domains) domains.add(domain)
    }
  }
  const uncoveredSubsystems = params.inventory.subsystems
    .map(({ id }) => id)
    .filter(
      (id) =>
        !exclusions.has(id) &&
        auditDomains.some((domain) => !domainsBySubsystem.get(id)?.has(domain)),
    )
  const uncoveredFiles = params.inventory.files.filter(
    (file) => !exclusions.has(auditSubsystemId(file)) && !coveredFiles.has(file),
  )
  const confirmed = confirmedAuditReads(params.inventory, params.readEvidence)
  const assessments = params.featureRecords.map((item) =>
    assessFeatureEvidence(
      item,
      params.inventory,
      inventoryFiles,
      confirmed,
      exclusions,
    ),
  )
  const incompleteFeatures = assessments.filter((item) => !item.verified)
  const inspectionComplete =
    params.featureRecords.length > 0 &&
    invalidReceipts.length === 0 &&
    uncoveredSubsystems.length === 0 &&
    uncoveredFiles.length === 0 &&
    incompleteFeatures.length === 0
  return {
    schemaVersion: 1 as const,
    snapshotId: params.inventory.snapshotId,
    complete: inspectionComplete,
    inspectionComplete,
    readinessComplete: false,
    assurance: inspectionComplete
      ? 'source_inspection'
      : 'incomplete_inspection',
    sourceBinding: {
      status: 'current',
      snapshotId: params.inventory.snapshotId,
    },
    featureAssessments: assessments.map(({ record, verified }) => ({
      feature: record.feature,
      maturity: record.maturity,
      status: record.status,
      assurance: verified ? 'source_inspection' : 'heuristic',
      runtimeReadiness: 'not_assessed',
      missing: record.missing,
    })),
    invalidReceipts,
    uncoveredSubsystems,
    uncoveredFiles,
    directoryDispositions: params.inventory.directoryDispositions ?? [],
    incompleteFeatures: incompleteFeatures.map(
      ({ record, reason, unattested }) => ({
        feature: record.feature,
        status: record.status,
        missing: record.missing,
        reason,
        unattestedFiles: unattested,
      }),
    ),
    outOfScope: [...exclusions].map(([id, reason]) => ({ id, reason })),
  }
}
