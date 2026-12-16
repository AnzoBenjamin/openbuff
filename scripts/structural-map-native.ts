import type {
  IndexedFile,
  IndexingConfig,
  QueryIndexResult,
} from '@codebuff/indexer'
import { closeRepositoryIntelligenceV2Sessions } from '@codebuff/indexer/repository-service-client'
import { walkProjectDetailed } from '../packages/indexer/src/file-walker'
import { sanitizeIndexCacheDir } from '../packages/indexer/src/index-store'
import type { SourceIndexController } from '../packages/indexer/src/source-index'
import { inspectCodebaseStructure } from '../sdk/src/services/audit-intelligence'

export interface GraphStats {
  mostImportedFiles: Array<{ path: string; inDegree: number }>
  crossDirEdges: Array<{ from: string; to: string; count: number }>
}

export interface StructuralMapData {
  builtAt: number
  fileCount: number
  files: Record<string, Pick<IndexedFile, 'size' | 'symbols'>>
  graphStats: GraphStats
  graphDescription: string
  entryPoints: string[]
  nativeNote?: string
}

const NATIVE_GRAPH_SAMPLE_SIZE = 16

function topLevelDir(relPath: string): string {
  const idx = relPath.indexOf('/')
  return idx === -1 ? relPath : relPath.slice(0, idx)
}

function computeSampledGraphStats(
  neighborhoods: Array<{ target: string; results: QueryIndexResult[] }>,
): { stats: GraphStats; nodes: number; edges: number } {
  const paths = new Set<string>()
  const edges = new Set<string>()
  const inDegree = new Map<string, number>()
  const crossDir = new Map<
    string,
    { from: string; to: string; count: number }
  >()

  for (const { target, results } of neighborhoods) {
    paths.add(target)
    for (const result of results) {
      paths.add(result.path)
      for (const related of result.relatedFiles ?? []) {
        if (related.reason !== 'imports' && related.reason !== 'imported-by')
          continue
        const from = related.reason === 'imported-by' ? result.path : target
        const to = related.reason === 'imported-by' ? target : result.path
        const key = `${from}\0${to}`
        if (edges.has(key)) continue
        edges.add(key)
        inDegree.set(to, (inDegree.get(to) ?? 0) + 1)
        const fromDir = topLevelDir(from)
        const toDir = topLevelDir(to)
        if (fromDir !== toDir) {
          const pair = `${fromDir}->${toDir}`
          const entry = crossDir.get(pair) ?? {
            from: fromDir,
            to: toDir,
            count: 0,
          }
          entry.count++
          crossDir.set(pair, entry)
        }
      }
    }
  }

  return {
    stats: {
      mostImportedFiles: [...inDegree.entries()]
        .map(([file, degree]) => ({ path: file, inDegree: degree }))
        .sort((a, b) => b.inDegree - a.inDegree)
        .slice(0, 25),
      crossDirEdges: [...crossDir.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 30),
    },
    nodes: paths.size,
    edges: edges.size,
  }
}

export async function dataFromNativeSource(
  source: SourceIndexController,
  root: string,
  config: IndexingConfig,
): Promise<{
  data: StructuralMapData
  inventory: ReturnType<typeof inspectCodebaseStructure>
}> {
  const cacheDir = sanitizeIndexCacheDir(config.cacheDir)
  const exclude = [...(config.exclude ?? []), cacheDir, `${cacheDir}/`]
  const walked = await walkProjectDetailed(root, exclude, config.maxFiles)
  const inventory = inspectCodebaseStructure(root)
  const livePaths = walked.files.map(({ relativePath }) => relativePath)
  const lookup = await source.query('', {
    mode: 'search',
    limit: 1,
    focusPaths: livePaths,
  })
  if (!lookup.ready || !lookup.status.ready) {
    throw new Error(
      'Native source index did not produce a ready structural snapshot',
    )
  }

  const symbolsByPath = new Map(
    (lookup.focusFiles ?? []).map(({ path: file, symbols }) => [
      file,
      symbols ?? [],
    ]),
  )
  const files: StructuralMapData['files'] = {}
  for (const file of walked.files) {
    files[file.relativePath] = {
      size: file.size,
      symbols: symbolsByPath.get(file.relativePath) ?? [],
    }
  }

  // Inspect entrypoints and largest files first, with a hard cap on the number
  // of neighborhoods materialized in TypeScript. Each Rust lookup is itself
  // bounded to 32 neighbors.
  const largest = [...walked.files].sort((a, b) => b.size - a.size)
  const samplePaths = [
    ...new Set([
      ...inventory.entrypoints.filter((file) => Object.hasOwn(files, file)),
      ...largest.map(({ relativePath }) => relativePath),
    ]),
  ].slice(0, NATIVE_GRAPH_SAMPLE_SIZE)
  const neighborhoods: Array<{ target: string; results: QueryIndexResult[] }> =
    []
  for (const target of samplePaths) {
    const result = await source.query('', {
      mode: 'neighbors',
      from: target,
      limit: 32,
    })
    neighborhoods.push({ target, results: result.results })
  }

  const sampled = computeSampledGraphStats(neighborhoods)
  return {
    inventory,
    data: {
      builtAt: Date.now(),
      fileCount: lookup.totalIndexed,
      files,
      graphStats: sampled.stats,
      graphDescription: `${sampled.nodes} sampled nodes, ${sampled.edges} observed edges (${samplePaths.length} bounded native neighborhoods)`,
      entryPoints: inventory.entrypoints.filter((file) =>
        Object.hasOwn(files, file),
      ),
      nativeNote: `> Native metadata uses bounded Rust lookups; graph relationships are sampled from at most ${NATIVE_GRAPH_SAMPLE_SIZE} file neighborhoods, and the native index exposes up to 10 symbols per file.`,
    },
  }
}

export async function closeNativeStructuralMapSource(
  root: string,
): Promise<void> {
  await closeRepositoryIntelligenceV2Sessions(root)
}
