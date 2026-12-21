import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Snapshot preparation is separate from execution; no command is launched here. */
export type QualifiedInputLimits = Readonly<{
  maxFiles: number
  maxBytesPerFile: number
  maxTotalBytes: number
}>

export type QualifiedInputAllocation = Readonly<{
  kind: 'qualified-input-allocation'
  ownershipDigest: string
  manifest: QualifiedInputManifest
  inputRoot: string
  scratchDir: string
  cleanupPrivateRoot(): void
}>

export type QualifiedInputManifest = Readonly<{
  digest: string
  entries: readonly Readonly<{ selector: string; sha256: string; byteLength: number }>[]
}>

/** Materialization failed and no positive removal observation was available. */
export class QualifiedInputCleanupError extends Error {}

type FileIdentity = Readonly<{
  dev: bigint
  ino: bigint
  mode: bigint
  nlink: bigint
  uid: bigint
  gid: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}>

type SnapshotFile = Readonly<{
  path: string
  mode: number
  bytes: Buffer
  sourceIdentity: FileIdentity
}>

type AllocationState = {
  readonly privateRoot: string
  readonly rootIdentity: FileIdentity
  readonly sourceRoot: string
  readonly sourceIdentity: FileIdentity
  readonly files: readonly SnapshotFile[]
  readonly limits: QualifiedInputLimits
  state: 'active' | 'complete' | 'failed'
}

const allocations = new WeakMap<QualifiedInputAllocation, AllocationState>()
const SOURCE_FILE_MODE = 0o400
const PRIVATE_DIRECTORY_MODE = 0o700
const EXCLUDED_DIRECTORIES = new Set(['.git', 'node_modules', '.openbuff'])
const CREDENTIAL_DIRECTORIES = new Set(['.ssh', '.aws', '.gnupg', '.kube'])
const CREDENTIAL_FILES = new Set([
  '.dockerconfigjson',
  '.dockercfg',
  '.git-credentials',
  '.gitconfig',
  '.netrc',
  '.npmrc',
  '.pypirc',
  'credentials',
  'credentials.toml',
  'credentials.json',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_rsa',
])
const CREDENTIAL_SUFFIXES = [
  '.key',
  '.keystore',
  '.jks',
  '.p12',
  '.pfx',
  '.pem',
]

function absolute(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    !path.isAbsolute(value) ||
    value.includes('\0')
  ) {
    throw new Error(`${label} must be an absolute, NUL-free path`)
  }
  return value
}

function noSymlinksInExistingAncestors(root: string): void {
  let current = root
  for (;;) {
    const entry = fs.lstatSync(current)
    if (entry.isSymbolicLink())
      throw new Error('Execution roots must not traverse symlinks')
    const parent = path.dirname(current)
    if (parent === current) return
    current = parent
  }
}

function assertCurrentUserOwner(
  stat: { readonly uid: number | bigint },
  label: string,
): void {
  if (
    typeof process.getuid === 'function' &&
    BigInt(stat.uid) !== BigInt(process.getuid())
  ) {
    throw new Error(`${label} must be owned by the current host user`)
  }
}

function assertOwnedDirectory(
  directory: string,
  privatelyScoped = false,
): fs.Stats {
  noSymlinksInExistingAncestors(directory)
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Execution private directory must be a real directory')
  }
  assertCurrentUserOwner(stat, 'Execution private directory')
  if (privatelyScoped && (stat.mode & 0o077) !== 0) {
    throw new Error(
      'Execution private directory permissions must exclude other users',
    )
  }
  return stat
}

function fileDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function identity(stat: fs.BigIntStats): FileIdentity {
  return Object.freeze({
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode,
    nlink: stat.nlink,
    uid: stat.uid,
    gid: stat.gid,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  })
}

function identitiesMatch(left: FileIdentity, right: FileIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  )
}

function assertIdentity(
  before: FileIdentity,
  after: FileIdentity,
  label: string,
): void {
  if (!identitiesMatch(before, after))
    throw new Error(`${label} changed while preparing the snapshot`)
}

function digestFileList(
  files: readonly Readonly<{ path: string; mode: number; bytes: Buffer }>[],
): string {
  const orderedPaths = files.map((entry) => entry.path)
  if (new Set(orderedPaths).size !== orderedPaths.length)
    throw new Error('Input snapshot contains duplicate paths')
  const ordered = [...files].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  )
  return fileDigest(
    Buffer.from(
      JSON.stringify({
        format: 1,
        files: ordered.map((entry) => ({
          path: entry.path,
          mode: entry.mode,
          digest: fileDigest(entry.bytes),
          bytes: entry.bytes.length,
        })),
      }),
    ),
  )
}

/** Compute the same byte/mode commitment before materializing a reviewed snapshot. */
export function digestQualifiedInputFiles(files: readonly Readonly<{ path: string; bytes: Buffer }>[]): string {
  return digestFileList(files.map((file) => ({ ...file, mode: SOURCE_FILE_MODE })))
}

export function canonicalPrivatePath(candidate: string, label: string): string {
  const resolved = absolute(candidate, label)
  const actual = fs.realpathSync(resolved)
  // A runtime tree may be a host-selected canonical alias. Never synthesize
  // this exception for a private scratch or input snapshot.
  if (actual !== resolved)
    throw new Error(`${label} must be canonical and alias-free`)
  noSymlinksInExistingAncestors(actual)
  return actual
}

export function isPathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate)
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  )
}

function relativeInputPath(candidate: string): string {
  if (
    typeof candidate !== 'string' ||
    candidate.length === 0 ||
    Buffer.byteLength(candidate) > 4096 ||
    candidate.includes('\0') ||
    candidate.includes('\\') ||
    path.posix.isAbsolute(candidate) ||
    path.win32.isAbsolute(candidate)
  ) {
    throw new Error(
      'Selected input paths must be non-empty canonical relative paths',
    )
  }
  const components = candidate.split('/')
  if (
    components.length > 64 ||
    components.some((entry) => !entry || entry === '.' || entry === '..')
  ) {
    throw new Error(
      'Input snapshot paths must not contain traversal or empty components',
    )
  }
  return candidate
}

function hasCredentialPath(relative: string): boolean {
  const components = relative.toLowerCase().split('/')
  if (components.some((entry) => CREDENTIAL_DIRECTORIES.has(entry))) return true
  const basename = components.at(-1)!
  if (
    basename === '.env' ||
    basename.startsWith('.env.') ||
    CREDENTIAL_FILES.has(basename) ||
    CREDENTIAL_SUFFIXES.some((suffix) => basename.endsWith(suffix))
  ) {
    return true
  }
  return (
    components.includes('.config') &&
    components.includes('gcloud') &&
    [
      'credentials.db',
      'application_default_credentials.json',
      'access_tokens.db',
    ].includes(basename)
  )
}

function assertAdmissiblePath(
  relative: string,
  explicitlySelected: boolean,
): void {
  relativeInputPath(relative)
  const components = relative.toLowerCase().split('/')
  if (components.some((entry) => EXCLUDED_DIRECTORIES.has(entry))) {
    throw new Error(
      'Selected input traverses an excluded repository or metadata directory',
    )
  }
  if (hasCredentialPath(relative)) {
    throw new Error(
      `${explicitlySelected ? 'Selected input' : 'Input tree'} uses a credential-bearing conventional path`,
    )
  }
}

export function assertQualifiedCredentialFreePath(relative: string): void {
  relativeInputPath(relative)
  assertAdmissiblePath(relative, true)
}

function captureSourceIdentity(sourceRoot: string): FileIdentity {
  canonicalPrivatePath(sourceRoot, 'Input root')
  const stat = fs.lstatSync(sourceRoot, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('Input root must be a real directory')
  assertCurrentUserOwner(stat, 'Input root')
  return identity(stat)
}

function assertSourceRoot(
  identityAtAdmission: FileIdentity,
  sourceRoot: string,
): void {
  assertIdentity(
    identityAtAdmission,
    captureSourceIdentity(sourceRoot),
    'Input root',
  )
}

function assertSourcePath(
  sourceRoot: string,
  relative: string,
  expected?: 'file' | 'directory',
): fs.BigIntStats {
  let current = sourceRoot
  let stat: fs.BigIntStats | undefined
  const components = relative.split('/')
  for (let index = 0; index < components.length; index++) {
    current = path.join(current, components[index]!)
    if (!isPathInside(sourceRoot, current))
      throw new Error('Input path escapes its source root')
    stat = fs.lstatSync(current, { bigint: true })
    if (stat.isSymbolicLink())
      throw new Error('Input snapshots reject symbolic links')
    assertCurrentUserOwner(stat, 'Input paths')
    const isLast = index === components.length - 1
    const wrongType =
      expected === 'directory'
        ? !stat.isDirectory()
        : expected === 'file'
          ? !stat.isFile()
          : !stat.isFile() && !stat.isDirectory()
    if (isLast ? wrongType : !stat.isDirectory()) {
      throw new Error(
        'Input snapshot path has an inconsistent file or directory context',
      )
    }
  }
  if (!stat) throw new Error('Input snapshot path is empty')
  return stat
}

function readSourceFile(
  sourceRoot: string,
  sourceIdentity: FileIdentity,
  relative: string,
  initialIdentity: FileIdentity,
): { bytes: Buffer; identity: FileIdentity } {
  // Revalidate the root and every path component immediately before every read.
  assertSourceRoot(sourceIdentity, sourceRoot)
  const beforePath = assertSourcePath(sourceRoot, relative, 'file')
  const before = identity(beforePath)
  assertIdentity(initialIdentity, before, 'Initial input file')
  if ((beforePath.mode & 0o400n) === 0n)
    throw new Error('Input file is not readable by its owner')
  const source = path.join(sourceRoot, ...relative.split('/'))
  const descriptor = fs.openSync(
    source,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  )
  let opened: FileIdentity
  try {
    const openedStat = fs.fstatSync(descriptor, { bigint: true })
    if (!openedStat.isFile() || openedStat.isSymbolicLink())
      throw new Error('Input source is not a regular file')
    assertCurrentUserOwner(openedStat, 'Input files')
    opened = identity(openedStat)
    assertIdentity(before, opened, 'Input file')
    const bytes = Buffer.alloc(Number(opened.size))
    let offset = 0
    while (offset < bytes.length) {
      const count = fs.readSync(
        descriptor,
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (count === 0) throw new Error('Input file changed while being read')
      offset += count
    }
    const after = identity(fs.fstatSync(descriptor, { bigint: true }))
    assertIdentity(opened, after, 'Input file')
    const sourceAfterRead = identity(
      assertSourcePath(sourceRoot, relative, 'file'),
    )
    assertIdentity(after, sourceAfterRead, 'Input file path')
    assertSourceRoot(sourceIdentity, sourceRoot)
    return { bytes, identity: after }
  } finally {
    fs.closeSync(descriptor)
  }
}

function readSnapshotFile(
  inputRoot: string,
  relative: string,
  observed?: fs.BigIntStats,
): { bytes: Buffer; identity: FileIdentity } {
  const stat = assertSourcePath(inputRoot, relative, 'file')
  if (observed) assertIdentity(identity(observed), identity(stat), 'Input snapshot file')
  if ((stat.mode & 0o777n) !== BigInt(SOURCE_FILE_MODE)) {
    throw new Error('Input snapshot files must remain read-only')
  }
  const source = path.join(inputRoot, ...relative.split('/'))
  const descriptor = fs.openSync(
    source,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  )
  try {
    const openedStat = fs.fstatSync(descriptor, { bigint: true })
    if (!openedStat.isFile())
      throw new Error('Input snapshot source is not a regular file')
    const opened = identity(openedStat)
    assertIdentity(identity(stat), opened, 'Input snapshot file')
    const bytes = Buffer.alloc(Number(opened.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(
        descriptor,
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (count === 0)
        throw new Error('Input snapshot file changed while being read')
      offset += count
    }
    const after = identity(fs.fstatSync(descriptor, { bigint: true }))
    assertIdentity(opened, after, 'Input snapshot file')
    assertIdentity(
      after,
      identity(assertSourcePath(inputRoot, relative, 'file')),
      'Input snapshot path',
    )
    return { bytes, identity: after }
  } finally {
    fs.closeSync(descriptor)
  }
}

function createDestinationDirectory(
  inputRoot: string,
  relativeDirectory: string,
): void {
  let current = inputRoot
  for (const component of relativeDirectory.split('/').filter(Boolean)) {
    current = path.join(current, component)
    if (!isPathInside(inputRoot, current))
      throw new Error('Snapshot destination escapes its private root')
    try {
      fs.mkdirSync(current, { mode: PRIVATE_DIRECTORY_MODE })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    assertOwnedDirectory(current, true)
  }
}

function writeSnapshotFile(inputRoot: string, entry: SnapshotFile): void {
  const components = entry.path.split('/')
  createDestinationDirectory(inputRoot, components.slice(0, -1).join('/'))
  const destination = path.join(inputRoot, ...components)
  if (!isPathInside(inputRoot, destination) || destination === inputRoot) {
    throw new Error('Snapshot destination escapes its private root')
  }
  fs.writeFileSync(destination, entry.bytes, {
    mode: SOURCE_FILE_MODE,
    flag: 'wx',
  })
  fs.chmodSync(destination, SOURCE_FILE_MODE)
  readSnapshotFile(inputRoot, entry.path)
}

function collectSnapshotDigest(inputRoot: string, limits: QualifiedInputLimits): string {
  const files: { path: string; mode: number; bytes: Buffer }[] = []
  let totalBytes = 0
  let directories = 0
  const visit = (relativeDirectory: string): void => {
    if (++directories > 4096) throw new Error('Input snapshot directory limit exceeded')
    const directory = relativeDirectory
      ? path.join(inputRoot, ...relativeDirectory.split('/'))
      : inputRoot
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('Input snapshot directory is not canonical')
    for (const name of fs.readdirSync(directory).sort()) {
      const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name
      assertAdmissiblePath(relative, false)
      const stat = fs.lstatSync(path.join(inputRoot, ...relative.split('/')), {
        bigint: true,
      })
      if (stat.isSymbolicLink())
        throw new Error('Input snapshot contains a symbolic link')
      if (stat.isDirectory()) {
        visit(relative)
      } else if (stat.isFile()) {
        if (files.length >= limits.maxFiles || stat.size > BigInt(limits.maxBytesPerFile) ||
          (totalBytes += Number(stat.size)) > limits.maxTotalBytes)
          throw new Error('Input snapshot size or membership limit exceeded')
        const file = readSnapshotFile(inputRoot, relative, stat)
        files.push({
          path: relative,
          mode: SOURCE_FILE_MODE,
          bytes: file.bytes,
        })
      } else {
        throw new Error(
          'Input snapshot admits regular files and directories only',
        )
      }
    }
  }
  visit('')
  return digestFileList(files)
}

function observePrivateRoot(privateRoot: string): FileIdentity {
  assertOwnedDirectory(privateRoot, true)
  return identity(fs.lstatSync(privateRoot, { bigint: true }))
}

/** Prepare a private, byte-bound input image and a distinct writable scratch. */
export function prepareQualifiedInput(
  input: Readonly<{
    sourceRoot: string
    scratchParent: string
    limits: QualifiedInputLimits
    /** Canonical source-relative files; omission selects a full-directory snapshot. */
    includeFiles?: readonly string[]
  }>,
): QualifiedInputAllocation {
  for (const name of [
    'maxFiles',
    'maxBytesPerFile',
    'maxTotalBytes',
  ] as const) {
    const value = input.limits[name]
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error(`Invalid input snapshot limit: ${name}`)
  }
  const sourceRoot = canonicalPrivatePath(input.sourceRoot, 'Input root')
  const sourceIdentity = captureSourceIdentity(sourceRoot)
  const scratchParent = canonicalPrivatePath(
    input.scratchParent,
    'Scratch parent',
  )
  if (
    isPathInside(sourceRoot, scratchParent) ||
    isPathInside(scratchParent, sourceRoot)
  ) {
    throw new Error('Writable scratch must not overlap the pinned input tree')
  }
  assertOwnedDirectory(scratchParent, true)
  if (input.includeFiles !== undefined && !Array.isArray(input.includeFiles)) {
    throw new Error('Selected input files must be a host-provided array')
  }
  const explicitFiles =
    input.includeFiles === undefined ? undefined : [...input.includeFiles]
  if (explicitFiles && new Set(explicitFiles).size !== explicitFiles.length) {
    throw new Error('Selected input files must have unique canonical paths')
  }
  const selectedFiles = explicitFiles
    ? explicitFiles.map((relative) => {
        assertAdmissiblePath(relative, true)
        return relative
      })
    : undefined
  if (selectedFiles && selectedFiles.length > input.limits.maxFiles) {
    throw new Error('Input snapshot file limit exceeded')
  }

  const privateRoot = fs.mkdtempSync(
    path.join(scratchParent, 'openbuff-qualified-'),
  )
  let rootIdentity: FileIdentity
  let admissionComplete = false
  const sourceEntries: SnapshotFile[] = []
  let allocation!: QualifiedInputAllocation
  let cleanupState: 'active' | 'complete' | 'failed' = 'active'
  const cleanupPrivateRoot = () => {
    const missing =
      fs.lstatSync(privateRoot, { throwIfNoEntry: false }) === undefined
    if (missing && cleanupState === 'complete') return
    if (missing) throw new Error('Private input root disappeared before removal could be confirmed')
    if (cleanupState === 'complete')
      throw new Error('Private input path reappeared after confirmed cleanup')
    try {
      assertIdentity(
        rootIdentity,
        observePrivateRoot(privateRoot),
        'Private input root',
      )
      fs.rmSync(privateRoot, { recursive: true, force: false, maxRetries: 0 })
      if (fs.lstatSync(privateRoot, { throwIfNoEntry: false }) !== undefined) {
        throw new Error('Private input root remains after attempted removal')
      }
      cleanupState = 'complete'
      const record = allocations.get(allocation)
      if (record) record.state = 'complete'
    } catch (error) {
      cleanupState = 'failed'
      const record = allocations.get(allocation)
      if (record) record.state = 'failed'
      throw error
    }
  }
  try {
    fs.chmodSync(privateRoot, PRIVATE_DIRECTORY_MODE)
    const inputRoot = path.join(privateRoot, 'input')
    const scratchDir = path.join(privateRoot, 'scratch')
    fs.mkdirSync(inputRoot, { mode: PRIVATE_DIRECTORY_MODE })
    fs.mkdirSync(scratchDir, { mode: PRIVATE_DIRECTORY_MODE })
    fs.mkdirSync(path.join(scratchDir, 'home'), {
      mode: PRIVATE_DIRECTORY_MODE,
    })
    fs.mkdirSync(path.join(scratchDir, 'tmp'), { mode: PRIVATE_DIRECTORY_MODE })
    let totalBytes = 0
    const plannedFiles: { path: string; identity: FileIdentity }[] = []
    const planFile = (relative: string, explicitlySelected: boolean): void => {
      assertAdmissiblePath(relative, explicitlySelected)
      assertSourceRoot(sourceIdentity, sourceRoot)
      const observed = assertSourcePath(sourceRoot, relative, 'file')
      if (
        observed.size < 0n ||
        observed.size > BigInt(input.limits.maxBytesPerFile)
      ) {
        throw new Error('Input file exceeds the per-file byte limit')
      }
      if (plannedFiles.length >= input.limits.maxFiles)
        throw new Error('Input snapshot file limit exceeded')
      totalBytes += Number(observed.size)
      if (
        !Number.isSafeInteger(totalBytes) ||
        totalBytes > input.limits.maxTotalBytes
      ) {
        throw new Error('Input snapshot total byte limit exceeded')
      }
      plannedFiles.push({ path: relative, identity: identity(observed) })
    }
    if (selectedFiles) {
      for (const relative of [...selectedFiles].sort((left, right) =>
        left < right ? -1 : left > right ? 1 : 0,
      )) {
        planFile(relative, true)
      }
    } else {
      let directoriesVisited = 0
      const visit = (relativeDirectory: string): void => {
        assertSourceRoot(sourceIdentity, sourceRoot)
        if (++directoriesVisited > 4096)
          throw new Error('Input snapshot directory limit exceeded')
        const directory = relativeDirectory
          ? path.join(sourceRoot, ...relativeDirectory.split('/'))
          : sourceRoot
        const stat = relativeDirectory
          ? assertSourcePath(sourceRoot, relativeDirectory, 'directory')
          : fs.lstatSync(sourceRoot, { bigint: true })
        if (!stat.isDirectory() || stat.isSymbolicLink())
          throw new Error('Input directory is not canonical')
        for (const name of fs.readdirSync(directory).sort()) {
          const relative = relativeDirectory
            ? `${relativeDirectory}/${name}`
            : name
          relativeInputPath(relative)
          const components = relative.toLowerCase().split('/')
          if (components.some((entry) => EXCLUDED_DIRECTORIES.has(entry)))
            continue
          assertAdmissiblePath(relative, false)
          const child = path.join(sourceRoot, ...relative.split('/'))
          if (!isPathInside(sourceRoot, child))
            throw new Error('Input path escapes its source root')
          const childStat = assertSourcePath(sourceRoot, relative)
          if (childStat.isDirectory()) {
            visit(relative)
          } else if (childStat.isFile()) {
            planFile(relative, false)
          } else {
            throw new Error(
              'Input snapshot admits regular files and directories only',
            )
          }
        }
      }
      visit('')
    }
    if (plannedFiles.length === 0)
      throw new Error('Input snapshot has no observed files')
    for (const planned of plannedFiles) {
      const snapshot = readSourceFile(
        sourceRoot,
        sourceIdentity,
        planned.path,
        planned.identity,
      )
      if (
        snapshot.bytes.length !== Number(planned.identity.size) ||
        snapshot.bytes.length > input.limits.maxBytesPerFile
      ) {
        throw new Error(
          'Input file byte count drifted while preparing the snapshot',
        )
      }
      sourceEntries.push(
        Object.freeze({
          path: planned.path,
          mode: SOURCE_FILE_MODE,
          bytes: snapshot.bytes,
          sourceIdentity: snapshot.identity,
        }),
      )
    }
    assertSourceRoot(sourceIdentity, sourceRoot)
    for (const previous of sourceEntries) {
      assertIdentity(
        previous.sourceIdentity,
        identity(assertSourcePath(sourceRoot, previous.path, 'file')),
        'Earlier input file',
      )
    }
    sourceEntries.sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    )
    for (const entry of sourceEntries) writeSnapshotFile(inputRoot, entry)
    const ownershipDigest = digestFileList(sourceEntries)
    const files = Object.freeze([...sourceEntries])
    rootIdentity = observePrivateRoot(privateRoot)
    allocation = Object.freeze({
      kind: 'qualified-input-allocation',
      ownershipDigest,
      manifest: Object.freeze({
        digest: ownershipDigest,
        entries: Object.freeze(files.map((file) => Object.freeze({
          selector: file.path, sha256: fileDigest(file.bytes), byteLength: file.bytes.length,
        }))),
      }),
      inputRoot,
      scratchDir,
      cleanupPrivateRoot,
    })
    allocations.set(allocation, {
      privateRoot,
      rootIdentity,
      sourceRoot,
      sourceIdentity,
      files,
      limits: Object.freeze({ ...input.limits }),
      state: 'active',
    })
    assertQualifiedAllocation(allocation)
    admissionComplete = true
    return allocation
  } finally {
    if (!admissionComplete) {
      try {
        fs.rmSync(privateRoot, { recursive: true, force: false, maxRetries: 0 })
        if (fs.lstatSync(privateRoot, { throwIfNoEntry: false }) !== undefined)
          throw new Error('Unadmitted private input root remains')
      } catch (cause) {
        throw new QualifiedInputCleanupError('Failed to remove an unadmitted private input root', { cause })
      }
    }
  }
}

type PublicationSourceFile = Readonly<{
  path: string
  sha256: string
  byteLength: number
  identity: Readonly<{ dev: string; ino: string }>
}>

export type QualifiedSourceGuard = Readonly<{
  sourceRoot: string
  manifestHash: string
  findFile(relative: string): PublicationSourceFile | undefined
  readBeforeText(relative: string): string
  assertCurrent(postImages?: readonly PublicationSourceFile[]): void
}>

/** Retain the physical basis checked during capture without retaining a second tree or its bytes. */
export function captureQualifiedSourceGuard(allocation: QualifiedInputAllocation): QualifiedSourceGuard {
  const state = allocations.get(allocation)
  if (!state || state.state !== 'active') throw new Error('Source guard requires an active qualified allocation')
  const { sourceRoot, sourceIdentity } = state
  const entries = new Map(state.files.map(({ path, bytes, sourceIdentity: file }) => {
    if (file.nlink !== 1n) throw new Error('Guarded publication requires single-link source files')
    return [path, {
      expected: file,
      file: Object.freeze({ path, sha256: fileDigest(bytes), byteLength: bytes.length,
        identity: Object.freeze({ dev: String(file.dev), ino: String(file.ino) }),
      }),
    }] as const
  }))
  const currentRoot = () => {
    const root = captureSourceIdentity(sourceRoot)
    // The native writer may stage a temporary file alongside a target. That
    // can change directory timestamps, but never the physical checkout root.
    if (root.dev !== sourceIdentity.dev || root.ino !== sourceIdentity.ino ||
        root.mode !== sourceIdentity.mode || root.uid !== sourceIdentity.uid || root.gid !== sourceIdentity.gid) {
      throw new Error('Verification checkout root changed')
    }
    return root
  }
  const read = (root: FileIdentity, relative: string, post?: PublicationSourceFile) => {
    const entry = entries.get(relative)
    if (!entry) throw new Error('Path not in the admitted verification closure')
    const current = identity(assertSourcePath(sourceRoot, relative, 'file'))
    const expected = post ?? entry.file
    // Match bounded byte length and authority before opening the file.
    if (current.nlink !== 1n || String(current.dev) !== expected.identity.dev ||
        String(current.ino) !== expected.identity.ino || current.mode !== entry.expected.mode ||
        current.uid !== entry.expected.uid || current.gid !== entry.expected.gid || current.size !== BigInt(expected.byteLength)) {
      throw new Error(`Verification input identity changed: ${relative}`)
    }
    if (!post) assertIdentity(entry.expected, current, 'Verification source file')
    const read = readSourceFile(sourceRoot, root, relative, current)
    if (fileDigest(read.bytes) !== expected.sha256) throw new Error(`Verification input bytes changed: ${relative}`)
    return read
  }
  return Object.freeze({
    sourceRoot,
    manifestHash: allocation.ownershipDigest,
    findFile: (relative) => entries.get(relative)?.file,
    readBeforeText(relative) {
      const { bytes } = read(currentRoot(), relative)
      const text = bytes.toString('utf8')
      if (!Buffer.from(text).equals(bytes)) throw new Error('Guarded publication requires lossless UTF-8 text')
      return text
    },
    assertCurrent(postImages = []) {
      const root = currentRoot()
      const postByPath = new Map(postImages.map(post => [post.path, post]))
      if (postByPath.size !== postImages.length || postImages.some(post => !entries.has(post.path))) {
        throw new Error('Postimages are duplicate or outside the admitted verification closure')
      }
      const checked = [...entries.keys()].map((relative) => ({ relative,
        identity: read(root, relative, postByPath.get(relative)).identity,
      }))
      for (const { relative, identity: observed } of checked) {
        assertIdentity(observed, identity(assertSourcePath(sourceRoot, relative, 'file')), 'Earlier publication input')
      }
      assertSourceRoot(root, sourceRoot)
    },
  })
}

export function assertQualifiedAllocation(
  allocation: QualifiedInputAllocation,
): void {
  const record = allocations.get(allocation)
  if (!record)
    throw new Error('Input allocation is not registered by this host')
  if (record.state !== 'active')
    throw new Error('Input allocation is no longer active')
  assertIdentity(
    record.rootIdentity,
    observePrivateRoot(record.privateRoot),
    'Private input root',
  )
  if (
    allocation.inputRoot !== path.join(record.privateRoot, 'input') ||
    allocation.scratchDir !== path.join(record.privateRoot, 'scratch')
  ) {
    throw new Error('Input allocation state identity was altered')
  }
  for (const directory of [
    record.privateRoot,
    allocation.inputRoot,
    allocation.scratchDir,
  ]) {
    assertOwnedDirectory(directory, true)
  }
  if (
    digestFileList(record.files) !== allocation.ownershipDigest ||
    collectSnapshotDigest(allocation.inputRoot, record.limits) !== allocation.ownershipDigest
  ) {
    throw new Error('Input snapshot no longer matches its ownership digest')
  }
}
