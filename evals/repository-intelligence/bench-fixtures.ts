import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { statProjectFiles } from '../../packages/indexer/src/file-walker'
import { buildMetadataIndex } from '../../packages/indexer/src/metadata-indexer'
import type {
  RetrievalQualityCase,
  RetrievalQualityCorpus,
} from '../../packages/indexer/src/retrieval-quality'

// A full 50k polyglot run has more code files than the interactive parser's
// default 10k limit. Keep the byte budgets and reject partial reference data.
export async function buildBenchmarkIndex(
  root: string,
  config: { maxFiles: number },
) {
  const index = await buildMetadataIndex(root, config, {
    maxFiles: config.maxFiles,
  })
  const parser = index.coverage?.parser
  if (
    !parser ||
    parser.truncated ||
    parser.parsedFiles !== parser.requestedFiles
  ) {
    throw new Error(
      `Incomplete reference parse (${parser?.parsedFiles ?? 0}/${parser?.requestedFiles ?? 'unknown'} files, ${parser?.skippedFiles ?? 'unknown'} skipped, file budget exceeded ${parser?.fileBudgetExceeded ?? 'unknown'}, byte budget exceeded ${parser?.byteBudgetExceeded ?? 'unknown'})`,
    )
  }
  return index
}

export type Question = RetrievalQualityCase & { ext?: string }
export interface Corpus {
  corpusId: string
  questions: Question[]
}

function save(root: string, relative: string, content: string) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function symbolQuestion(query: string, relative: string): Question {
  return {
    id: query,
    query,
    ext: path.extname(relative).slice(1),
    relevant: [{ path: relative, relevance: 3 }],
  }
}

export function generateSmall(root: string): Corpus {
  const questions = []
  const symbol = (i: number) => `computeMetricK${String(i).padStart(3, '0')}X`
  for (let i = 0; i < 60; i++) {
    const relative = `src/mod_${i % 10}/service_${i}.ts`
    const dependency =
      i === 0
        ? ''
        : `import { ${symbol(i - 1)} } from '../mod_${(i - 1) % 10}/service_${i - 1}'\n`
    save(
      root,
      relative,
      `${dependency}export function ${symbol(i)}(value: number): number {\n  return value * ${i + 1}\n}\n`,
    )
    if (i < 30) questions.push(symbolQuestion(symbol(i), relative))
  }
  return { corpusId: 'synthetic-small-60', questions }
}

function polyglotFile(i: number) {
  const tag = String(i).padStart(3, '0')
  const languages = [
    [
      'ts',
      `polyglotHandlerTsK${tag}X`,
      `export function NAME(input: string): string {\n  return input + '-ts-${i}'\n}\n`,
    ],
    [
      'py',
      `polyglot_worker_py_k${tag}x`,
      `def NAME(payload: str) -> str:\n    return f"{payload}-py-${i}"\n`,
    ],
    [
      'go',
      `PolyglotServeGoK${tag}X`,
      `package mod${i % 8}\n\nfunc NAME(req string) string {\n\treturn req\n}\n`,
    ],
    [
      'rs',
      `polyglot_kernel_rs_k${tag}x`,
      `pub fn NAME(seed: u64) -> u64 {\n    seed.wrapping_add(${i})\n}\n`,
    ],
    [
      'java',
      `PolyglotServiceJavaK${tag}X`,
      `package app.mod${i % 8};\npublic class NAME {\n  public int execute${i}(int v) { return v + ${i}; }\n}\n`,
    ],
    [
      'md',
      `polyglotRunbookK${tag}X`,
      `# Polyglot Architecture Guide NAME\n\nExplains subsystem routing for module ${i}.\n`,
    ],
  ] as const
  const [ext, name, template] = languages[i % languages.length]!
  const relative = `${ext === 'md' ? 'docs' : ext}/pkg_${i % 12}/unit_${tag}.${ext}`
  return { relative, name, content: template.replace('NAME', name) }
}

export function generatePolyglot(root: string, fileCount: number): Corpus {
  // Keep every original labeled query. Spread the additional targets over
  // the entire corpus, including files outside the deliberately capped set.
  const targets = new Set([0, 1, 2, 3, 4, 5, 12, 13, 14, 15])
  const additional = Math.min(90, fileCount - 16)
  for (let n = 0; n < additional; n++) {
    targets.add(16 + Math.floor(((fileCount - 16) * n) / additional))
  }
  const questions = []
  for (let i = 0; i < fileCount; i++) {
    const { relative, name, content } = polyglotFile(i)
    // A real, ungraded cross-package import for path and caller checks.
    const dependency = i === 6 ? "import '../pkg_0/unit_000'\n" : ''
    save(root, relative, dependency + content)
    if (targets.has(i)) questions.push(symbolQuestion(name, relative))
  }
  return { corpusId: `polyglot-monorepo-${fileCount}`, questions }
}

export async function snapshotSelf(
  repoRoot: string,
  root: string,
): Promise<Corpus[]> {
  // Pin the tracked source selection, excluding generated files and local
  // data. Both engines and all mutation probes run on this private copy.
  const tracked = execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--',
      'agents',
      'cli',
      'common',
      'docs',
      'evals',
      'packages',
      'sdk',
      'scripts',
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean)
  const eligible = await statProjectFiles(repoRoot, tracked, [
    'docs/execution',
    'scripts/body-fixtures',
    'evals/repository-intelligence/results',
  ])
  for (const { relativePath, absolutePath } of eligible) {
    if (fs.realpathSync(absolutePath) !== absolutePath)
      throw new Error('Symlink in self fixture')
    const destination = path.join(root, relativePath)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(absolutePath, destination)
  }
  return [
    ['openbuff-self-repo', 'openbuff'],
    ['openbuff-heldout-54', 'heldout'],
  ].map(([corpusId, fixture]) => {
    const file = path.join(
      root,
      `packages/indexer/fixtures/retrieval-quality-${fixture}-v2.json`,
    )
    const { queries } = JSON.parse(
      fs.readFileSync(file, 'utf8'),
    ) as RetrievalQualityCorpus
    return { corpusId: corpusId!, questions: queries }
  })
}
