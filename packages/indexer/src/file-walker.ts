import * as fs from 'node:fs'
import * as path from 'node:path'

import ignore from 'ignore'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'
import { THREE_D_ASSET_EXTENSIONS } from '@codebuff/common/util/file'

const DEFAULT_EXCLUDE_DIRS = new Set([
  'node_modules',
  '.bun-install',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  '.turbo',
  'coverage',
  '.cache',
  '.codebuff-index',
  '.omx',
  'tmp',
  '.tmp',
  'out',
])

const MAX_FILE_SIZE = 500_000 // 500KB for text parsing
const DEFAULT_MAX_FILES = 20_000

export function isGeneratedOperationalArtifact(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '')
  return (
    normalized === '.agents/sessions' ||
    normalized.startsWith('.agents/sessions/') ||
    normalized === '.openbuff/artifacts' ||
    normalized.startsWith('.openbuff/artifacts/') ||
    normalized === '.openbuff/logs' ||
    normalized.startsWith('.openbuff/logs/') ||
    normalized === '.openbuff/memory' ||
    normalized.startsWith('.openbuff/memory/') ||
    /^debug\/.*\.(?:jsonl|log)(?:\.\d+)?$/i.test(normalized) ||
    /\.(?:sqlite|sqlite3|db)(?:-wal|-shm|-journal)$/i.test(normalized) ||
    /\.tsbuildinfo$/i.test(normalized) ||
    /^evals\/buffbench\/[^/]+-base2-lite-error-[^/]+\.json$/i.test(normalized)
  )
}

export interface WalkProjectResult {
  files: WalkedFile[]
  truncated: boolean
  maxFiles: number
  skippedFiles: number
  skippedPrefixes: string[]
}

/**
 * Binary file extensions that should be skipped during indexing. These files
 * are either binary assets (game engine, 3D models, textures, audio) or
 * file types that cannot be meaningfully parsed as UTF-8 text. Skipping them
 * avoids corrupting the indexer with garbage from binary-reading-as-text and
 * keeps the file count budget available for source files.
 *
 * Game engine binary formats: .uasset, .umap, .assets, .fbx, .obj, .dae,
 * .3ds, .blend. Unity .meta/.prefab/.unity are NOT here — they are YAML text
 * in Unity's text serialization mode and are parsed for asset references.
 *
 * Standard binary/media formats already handled by the size filter or the
 * truncation filter are included here too for defense-in-depth at the walk
 * stage so they never even get stat'd or hashed.
 */
export const BINARY_EXTENSIONS = new Set([
  // Game engine binary asset formats. Unity .meta/.prefab/.unity are
  // intentionally NOT here — they are text (YAML) in Unity's text
  // serialization mode and are parsed for asset references by the indexer.
  '.uasset',
  '.umap',
  '.assets',
  '.fbx',
  '.obj',
  '.dae',
  '.3ds',
  '.blend',
  '.glb',
  '.gltf',
  '.stl',
  '.ply',
  '.usd',
  '.usda',
  '.usdc',
  '.usdz',

  // Image / texture formats
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.tiff',
  '.tif',
  '.webp',
  '.ico',
  '.svg',
  '.dds',
  '.tga',
  '.psd',
  '.exr',
  '.hdr',

  // Audio formats
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.aac',
  '.m4a',
  '.wma',
  '.opus',

  // Video formats
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.wmv',
  '.flv',

  // 3D / animation binary formats
  '.anim',
  '.controller',
  '.mat',
  '.cub',
  '.physicmaterial',

  // Compiled / packaged formats
  '.class',
  '.jar',
  '.war',
  '.dll',
  '.lib',
  '.exe',
  '.so',
  '.dylib',
  '.o',
  '.a',

  // Compressed archives
  '.zip',
  '.tar',
  '.gz',
  '.rar',
  '.7z',
  '.bz2',
  '.xz',
  '.dmg',
  '.iso',
  '.pkg',
  '.deb',
  '.rpm',

  // Binary containers
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.epub',
  '.sqlite',
  '.db',
  '.bin',
  '.dat',
])

export interface WalkedFile {
  absolutePath: string
  relativePath: string
  ext: string
  mtime: number
  size: number
  asset?: { kind: '3d'; format: string }
}

export async function walkProject(
  projectRoot: string,
  extraExclude: string[] = [],
): Promise<WalkedFile[]> {
  return (await walkProjectDetailed(projectRoot, extraExclude)).files
}

type ScopedMatcher = { base: string; matcher: ReturnType<typeof ignore> }

/**
 * Stat specific relative paths without walking the project tree.
 * Applies the same exclusion policy and per-file filters as
 * {@link walkProjectDetailed}: ancestor `.gitignore` / `.openbuffignore` /
 * `.codebuffignore` patterns, `ignore()`-style `extraExclude` globs,
 * basename/prefix excludes, default exclude dirs, size/binary/3D, sensitive,
 * and generated operational artifacts.
 */
export async function statProjectFiles(
  projectRoot: string,
  relativePaths: string[],
  extraExclude: string[] = [],
): Promise<WalkedFile[]> {
  const normalizedExtraExclude = extraExclude.map((item) =>
    normalizeRelativePath(item),
  )
  const extraExcludeSet = new Set(
    normalizedExtraExclude.map((item) => item.replace(/\/$/, '')),
  )
  // Share in-flight directory checks within this request only. A subsequent
  // query must see any new ignore rules, even before a watcher event arrives.
  const directoryMatcherCache = new Map<string, Promise<ScopedMatcher | undefined>>()
  async function inspect(rawPath: string): Promise<WalkedFile | undefined> {
    const relativePath = normalizeRelativePath(rawPath).replace(/^\.\//, '')
    if (!relativePath) return
    if (
      path.isAbsolute(rawPath) ||
      path.isAbsolute(relativePath) ||
      relativePath.startsWith('/') ||
      relativePath.split('/').includes('..')
    ) {
      return
    }
    if (
      isMandatorySensitiveReadPath(relativePath) ||
      isGeneratedOperationalArtifact(relativePath) ||
      isExtraExcludedPath(relativePath, extraExcludeSet) ||
      (await isIgnoredLikeWalk(
        projectRoot,
        relativePath,
        normalizedExtraExclude,
        extraExcludeSet,
        directoryMatcherCache,
      ))
    ) {
      return
    }
    const absolutePath = path.join(projectRoot, relativePath)
    const stat = await fs.promises.lstat(absolutePath).catch(() => undefined)
    if (!stat?.isFile() || stat.isSymbolicLink()) return
    const ext = path.extname(relativePath).toLowerCase()
    const is3dAsset = THREE_D_ASSET_EXTENSIONS.has(ext)
    if (stat.size > MAX_FILE_SIZE && !is3dAsset) return
    if (BINARY_EXTENSIONS.has(ext) && !is3dAsset) return
    return {
      absolutePath,
      relativePath,
      ext,
      mtime: stat.mtimeMs,
      size: stat.size,
      ...(is3dAsset
        ? { asset: { kind: '3d' as const, format: ext.slice(1) } }
        : {}),
    }
  }
  const results: WalkedFile[] = []
  const batchSize = 16
  for (let i = 0; i < relativePaths.length; i += batchSize) {
    const batch = await Promise.all(relativePaths.slice(i, i + batchSize).map(inspect))
    for (const file of batch) if (file) results.push(file)
  }
  return results
}

const IGNORE_FILENAMES = ['.gitignore', '.openbuffignore', '.codebuffignore'] as const
const SCOPED_MATCHER_CACHE_LIMIT = 512
const scopedMatcherCache = new Map<string, { stamp: string; scoped: ScopedMatcher }>()

async function statIgnoreFile(filePath: string): Promise<string> {
  try {
    const s = await fs.promises.lstat(filePath, { bigint: true })
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
  } catch {
    return '-'
  }
}

async function loadScopedMatcher(base: string, extraExclude: string[]): Promise<ScopedMatcher | undefined> {
  const stat = await fs.promises.lstat(base).catch(() => undefined)
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return
  const stamps = await Promise.all(
    IGNORE_FILENAMES.map((name) => statIgnoreFile(path.join(base, name))),
  )
  const stamp = stamps.join('|')
  const cacheKey = `${base}\0${extraExclude.join('\0')}`
  const cached = scopedMatcherCache.get(cacheKey)
  if (cached && cached.stamp === stamp) {
    return cached.scoped
  }
  const patternLists = await Promise.all(
    IGNORE_FILENAMES.map((name, i) =>
      stamps[i] === '-' ? Promise.resolve([]) : loadIgnorePatterns(path.join(base, name)),
    ),
  )
  const patterns = patternLists.flat()
  const scoped: ScopedMatcher = { base, matcher: ignore().add([...patterns, ...extraExclude]) }
  if (scopedMatcherCache.size >= SCOPED_MATCHER_CACHE_LIMIT) {
    const oldestKey = scopedMatcherCache.keys().next().value
    if (oldestKey !== undefined) scopedMatcherCache.delete(oldestKey)
  }
  scopedMatcherCache.set(cacheKey, { stamp, scoped })
  return scoped
}

function isExtraExcludedPath(
  relativePath: string,
  extraExcludeSet: Set<string>,
): boolean {
  const segments = relativePath.split('/')
  for (const exclude of extraExcludeSet) {
    if (!exclude) continue
    if (relativePath === exclude || relativePath.startsWith(`${exclude}/`)) {
      return true
    }
    if (!exclude.includes('/') && segments.includes(exclude)) {
      return true
    }
  }
  return false
}

/**
 * Apply walkProjectDetailed ignore semantics for a single relative path:
 * load ancestor ignore files from projectRoot (O(depth), no tree walk) and
 * evaluate `ignore()` matchers the same way the recursive walk does.
 */
function isIgnoredLikeWalk(
  projectRoot: string,
  relativePath: string,
  extraExclude: string[],
  extraExcludeSet: Set<string>,
  directoryMatcherCache: Map<string, Promise<ScopedMatcher | undefined>>,
): Promise<boolean> {
  return (async () => {
    const segments = relativePath.split('/').filter(Boolean)
    if (segments.length === 0) return true

    let currentAbs = projectRoot
    const parents: ScopedMatcher[] = []

    for (let i = 0; i < segments.length; i++) {
      const name = segments[i]!
      const isLast = i === segments.length - 1

      if (!isLast) {
        if (DEFAULT_EXCLUDE_DIRS.has(name) || extraExcludeSet.has(name)) {
          return true
        }
      }

      let loading = directoryMatcherCache.get(currentAbs)
      if (!loading) {
        loading = loadScopedMatcher(currentAbs, currentAbs === projectRoot ? extraExclude : [])
        directoryMatcherCache.set(currentAbs, loading)
      }
      const directoryMatcher = await loading
      if (!directoryMatcher) return true

      const matchers = [...parents, directoryMatcher]
      const abs = path.join(currentAbs, name)
      const ignored = matchers.some(({ base, matcher }) => {
        const scoped = normalizeRelativePath(path.relative(base, abs))
        return scoped && matcher.ignores(isLast ? scoped : `${scoped}/`)
      })
      if (ignored) return true

      if (!isLast) {
        parents.push(directoryMatcher)
        currentAbs = abs
      }
    }

    return false
  })()
}

export async function walkProjectDetailed(
  projectRoot: string,
  extraExclude: string[] = [],
  maxFiles = DEFAULT_MAX_FILES,
): Promise<WalkProjectResult> {
  const extraExcludeSet = new Set(
    extraExclude
      .map((entry) => entry.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
      .filter(Boolean),
  )
  const candidatesByPrefix = new Map<string, WalkedFile[]>()
  const eligibleCountsByPrefix = new Map<string, number>()

  // Fair selection with spillover. Files are ranked by (position within their
  // top-level prefix bucket, prefix name): the first file of every prefix,
  // then the second of every prefix, and so on. The first `maxFiles` items of
  // that total order are the result, so unused quota from small buckets
  // naturally spills to larger ones. The order of two items never depends on
  // other prefixes, so an item with at least `maxFiles` better-ranked items
  // can never be selected and may be dropped at any time. To keep candidate
  // memory O(maxFiles) the buckets are compacted to the best `maxFiles` items
  // whenever retained candidates reach twice the budget (amortised O(1)).
  let retainedCandidates = 0
  const selectFair = (): {
    selected: WalkedFile[]
    counts: Map<string, number>
  } => {
    const prefixes = [...candidatesByPrefix.keys()].sort()
    const counts = new Map(prefixes.map((prefix) => [prefix, 0]))
    const selected: WalkedFile[] = []
    while (selected.length < maxFiles) {
      let added = false
      for (const prefix of prefixes) {
        if (selected.length >= maxFiles) break
        const offset = counts.get(prefix) ?? 0
        const candidate = candidatesByPrefix.get(prefix)?.[offset]
        if (!candidate) continue
        selected.push(candidate)
        counts.set(prefix, offset + 1)
        added = true
      }
      if (!added) break
    }
    return { selected, counts }
  }
  const compactCandidates = (): void => {
    const { counts } = selectFair()
    retainedCandidates = 0
    for (const [prefix, bucket] of candidatesByPrefix) {
      const keep = counts.get(prefix) ?? 0
      if (bucket.length > keep) candidatesByPrefix.set(prefix, bucket.slice(0, keep))
      retainedCandidates += Math.min(bucket.length, keep)
    }
  }

  type ScopedMatcher = { base: string; matcher: ReturnType<typeof ignore> }

  async function walk(dir: string, parents: ScopedMatcher[]): Promise<void> {
    // No-follow guard at the recursion point (reliability finding
    // walk-dir-swap-after-lstat-window): the caller's lstat re-verify and
    // this readdir are separate path-based operations, so a directory
    // swapped to an out-of-project symlink between them must be refused
    // HERE — this is the last check before any traversal into its bytes.
    // Cheap (one lstat per directory visited), ENOENT tolerated (vanished
    // mid-walk is skipped like any other disappearance).
    try {
      const dirStat = await fs.promises.lstat(dir)
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
    } catch {
      return
    }
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))
    const directoryMatcher = ignore().add([
      ...(await loadDirectoryIgnorePatterns(dir)),
      ...(dir === projectRoot ? extraExclude : []),
    ])
    const matchers = [...parents, { base: dir, matcher: directoryMatcher }]
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const rel = normalizeRelativePath(path.relative(projectRoot, abs))
      const ignored = matchers.some(({ base, matcher }) => {
        const scoped = normalizeRelativePath(path.relative(base, abs))
        return (
          scoped && matcher.ignores(entry.isDirectory() ? `${scoped}/` : scoped)
        )
      })

      if (entry.isDirectory()) {
        if (
          DEFAULT_EXCLUDE_DIRS.has(entry.name) ||
          extraExcludeSet.has(entry.name) ||
          isGeneratedOperationalArtifact(rel)
        ) {
          continue
        }
        if (ignored) continue
        // P8.6 follow-up (reliability finding walk-dir-symlink-toctou):
        // re-verify the directory entry with lstat before recursing — a path
        // swapped from directory to out-of-project symlink between readdir
        // and the recursive readdir must not be followed (the walk's
        // documented no-follow contract). A vanished entry is skipped like
        // any other mid-walk disappearance.
        try {
          const dirStat = await fs.promises.lstat(abs)
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
        } catch {
          continue
        }
        await walk(abs, matchers)
      } else if (entry.isFile()) {
        if (
          ignored ||
          isMandatorySensitiveReadPath(rel) ||
          isGeneratedOperationalArtifact(rel)
        )
          continue
        let stat: fs.Stats
        try {
          // P8.6: lstat (not stat) so a symlink swapped in between readdir
          // and stat is skipped instead of followed, matching the
          // statProjectFiles no-follow contract. An entry that vanished
          // mid-walk lands in the catch below and is skipped.
          stat = await fs.promises.lstat(abs)
        } catch {
          continue
        }
        if (stat.isSymbolicLink()) continue
        if (!stat.isFile()) continue
        const ext = path.extname(entry.name).toLowerCase()
        const is3dAsset = THREE_D_ASSET_EXTENSIONS.has(ext)
        if (stat.size > MAX_FILE_SIZE && !is3dAsset) continue
        if (BINARY_EXTENSIONS.has(ext) && !is3dAsset) continue
        const prefix = rel.includes('/') ? (rel.split('/')[0] ?? rel) : '<root>'
        eligibleCountsByPrefix.set(
          prefix,
          (eligibleCountsByPrefix.get(prefix) ?? 0) + 1,
        )
        let prefixCandidates = candidatesByPrefix.get(prefix)
        if (!prefixCandidates) prefixCandidates = []
        // A bucket compacted earlier already dropped a better-ranked item of
        // this prefix, so this later item cannot be selected either.
        if (
          prefixCandidates.length <
          (eligibleCountsByPrefix.get(prefix) ?? 1) - 1
        ) {
          continue
        }
        retainedCandidates++
        prefixCandidates.push({
          absolutePath: abs,
          relativePath: normalizeRelativePath(rel),
          ext,
          mtime: stat.mtimeMs,
          size: stat.size,
          ...(is3dAsset
            ? { asset: { kind: '3d' as const, format: ext.slice(1) } }
            : {}),
        })
        candidatesByPrefix.set(prefix, prefixCandidates)
        if (retainedCandidates >= Math.max(2, maxFiles * 2)) compactCandidates()
      }
    }
  }

  await walk(projectRoot, [])
  const prefixes = [...candidatesByPrefix.keys()].sort()
  const { selected: results, counts: offsets } = selectFair()
  const eligibleFiles = [...eligibleCountsByPrefix.values()].reduce(
    (sum, count) => sum + count,
    0,
  )
  const skippedFiles = Math.max(0, eligibleFiles - results.length)
  const skippedPrefixes = prefixes.filter(
    (prefix) =>
      (eligibleCountsByPrefix.get(prefix) ?? 0) > (offsets.get(prefix) ?? 0),
  )
  return {
    files: results,
    truncated: skippedFiles > 0,
    maxFiles,
    skippedFiles,
    skippedPrefixes,
  }
}

const MAX_IGNORE_FILE_BYTES = 1024 * 1024

async function loadIgnorePatterns(filePath: string): Promise<string[]> {
  try {
    const stat = await fs.promises.lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_IGNORE_FILE_BYTES) {
      return ['*']
    }
    const content = await fs.promises.readFile(filePath, 'utf8')
    return content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return []
    }
    return ['*']
  }
}

/**
 * Load all three per-directory ignore files concurrently (reliability finding
 * synchronous-readfile-per-directory-in-async-walk): the async walk issues
 * one awaited batch per directory instead of three blocking readFileSync
 * syscalls that interleave with awaited stats.
 */
async function loadDirectoryIgnorePatterns(dir: string): Promise<string[]> {
  const [gitignore, openbuffignore, codebuffignore] = await Promise.all([
    loadIgnorePatterns(path.join(dir, '.gitignore')),
    loadIgnorePatterns(path.join(dir, '.openbuffignore')),
    loadIgnorePatterns(path.join(dir, '.codebuffignore')),
  ])
  return [...gitignore, ...openbuffignore, ...codebuffignore]
}

export function normalizeRelativePath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/')
}
