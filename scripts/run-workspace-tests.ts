import { readdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

import { assertProjectBun } from '../sdk/src/__tests__/fixtures/assert-project-bun'

const repoRoot = resolve(import.meta.dir, '..')
const pruned = new Set(['node_modules', '.git', 'dist'])
const testSuffix = /\.test\.tsx?$/
export const integrationSuffix = /\.integration\.test\.tsx?$/

export const unitWorkspaces = [
  '.agents', 'agents', 'cli', 'common', 'evals', 'packages/agent-runtime',
  'packages/code-map', 'packages/indexer', 'packages/internal', 'sdk', 'scripts',
] as const
export const integrationWorkspaces = ['cli', 'sdk'] as const
export const agentPrE2e = [
  'e2e/editor-orchestrator-contract.e2e.test.ts',
  'e2e/gate-aux-ordering.e2e.test.ts',
  'e2e/gate-lifecycle.e2e.test.ts',
] as const

export const cliLegacyTmux = 'src/__tests__/integration-tmux.test.ts'
const exclusions: Record<string, Record<string, string>> = {
  agents: {
    'e2e/base-deep.e2e.test.ts': 'live Deep opt-in (RUN_BASE_DEEP_SLOW_E2E)',
  },
  cli: {
    [cliLegacyTmux]: 'legacy interactive tmux smoke (self-skips on CI)',
    'src/__tests__/rerender-perf.integration.test.ts': 'legacy tmux/provider performance smoke (interactive cases self-skip on CI)',
  },
  sdk: {
    'src/__tests__/browser-cleanup.integration.test.ts': 'opt-in Linux Chrome (CHROME_PATH)',
    'src/__tests__/browser-research.integration.test.ts': 'opt-in Linux x64 Chrome and trusted native artifact',
    'src/__tests__/plan-terminal-native.integration.test.ts': 'opt-in Linux x64 native artifact and bubblewrap (OPENBUFF_TEST_PLAN_NATIVE)',
  },
}

type Lane = 'unit' | 'integration' | 'e2e'

/** No shell globs, symlink traversal, or suppression of partial discovery errors. */
export function discoverTestFiles(root: string, directories = ['.'], generated: ReadonlySet<string> = new Set()): string[] {
  const files: string[] = []
  function walk(directory: string) {
    let entries
    try {
      entries = readdirSync(join(root, directory), { withFileTypes: true })
    } catch (cause) {
      throw new Error(`Could not read ${join(root, directory)} while discovering test files`, { cause })
    }
    for (const entry of entries) {
      const file = directory === '.' ? entry.name : `${directory}/${entry.name}`
      if (entry.isDirectory() && !pruned.has(entry.name) && !generated.has(file)) walk(file)
      if (!testSuffix.test(entry.name)) continue
      if (entry.isSymbolicLink()) throw new Error(`Test file is a symlink: ${file}`)
      if (entry.isFile()) files.push(file)
    }
  }
  for (const directory of directories) walk(directory)
  return files.sort()
}

export function selectSuites(workspace: string, lane: Lane, root = join(repoRoot, workspace)) {
  if (!unitWorkspaces.some((entry) => entry === workspace)) throw new Error(`Unknown test workspace: ${workspace}`)
  if (lane === 'integration' && !integrationWorkspaces.some((entry) => entry === workspace)) {
    throw new Error(`No integration lane registered for ${workspace}`)
  }
  if (lane === 'e2e' && workspace !== 'agents' && workspace !== 'sdk') {
    throw new Error(`No E2E lane registered for ${workspace}`)
  }
  const all = discoverTestFiles(root, workspace === '.agents' ? ['__tests__'] : ['.'], workspace === 'evals' ? new Set(['test-repos', 'buffbench/logs', 'buffbench/results']) : undefined)
  const excluded = exclusions[workspace] ?? {}
  const required = [...Object.keys(excluded), ...(workspace === 'agents' ? agentPrE2e : [])]
  const missing = required.filter((file) => !all.includes(file))
  if (missing.length) throw new Error(`Missing required suites (${missing.length}) in ${workspace}: ${missing.join(', ')}`)

  const wanted = (file: string) => {
    if (lane === 'integration') return integrationSuffix.test(file)
    if (integrationSuffix.test(file)) return false
    if (lane === 'e2e') return file.startsWith('e2e/')
    if (workspace === 'agents' && file.startsWith('e2e/')) return agentPrE2e.some((entry) => entry === file)
    return true
  }
  const selected = all.filter((file) => wanted(file) && !Object.hasOwn(excluded, file))
  if (!selected.length) throw new Error(`No test files found in ${workspace} (${lane})`)
  const omitted = Object.entries(excluded)
    .filter(([file]) => wanted(file) || (workspace === 'agents' && lane === 'unit') || file === cliLegacyTmux)
    .map(([file, reason]) => ({ file, reason }))
  return { selected, omitted }
}

export async function runSuites(
  workspace: string,
  lane: Lane,
  argv: string[] = [],
  options: { root?: string; bunArgs?: string[]; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  assertProjectBun(join(repoRoot, 'sdk'))
  const root = options.root ?? join(repoRoot, workspace)
  // Reset the per-attempt receipt before discovery, even when a prior retry reached Bun.
  const receiptPath = process.env.OPENBUFF_TEST_RECEIPT
  const record = (result: object) => {
    const json = JSON.stringify({ workspace, lane, ...result })
    console.log(json)
    if (receiptPath) writeFileSync(receiptPath, json + '\n')
  }
  record({ status: 'discovering' })
  let inventory: ReturnType<typeof selectSuites>
  try {
    inventory = selectSuites(workspace, lane, root)
  } catch (error) {
    record({ status: 'discovery-failed', error: String(error) })
    throw error
  }
  if (argv.includes('--list') && argv.every((arg) => arg === '--list' || arg.startsWith('--timeout='))) {
    record({ status: 'inventory-only', ...inventory })
    return 0
  }
  const omitted = inventory.omitted
  let { selected } = inventory
  const scoped = argv[0] === '--selected-cases-junit'
  let runnerFlags = argv
  // Private host mode: exact inventory membership rather than Bun substring
  // filters. The same startup configuration and native CLI preload apply.
  if (scoped) {
    const [, report, ...paths] = argv
    const allowed = new Set(selected.map(file => `./${file}`))
    if (lane !== 'unit' || !report || !isAbsolute(report) || report.includes('\0') || !paths.length || paths.length > 16 ||
        !paths.every(file => allowed.delete(file))) {
      record({ status: 'refused', reason: 'Requested test files are not an exact unit-lane subset.' })
      return 1
    }
    selected = paths.map(file => file.slice(2))
    runnerFlags = ['--reporter=junit', `--reporter-outfile=${report}`]
  }
  const census = { selectedFiles: selected.length, intentionallyOmittedFiles: omitted.length, omitted }
  if (workspace === 'cli' && lane === 'integration' && (process.platform !== 'linux' || !Bun.which('tmux'))) {
    record({ ...census, status: 'unavailable', reason: 'Linux with tmux is required for the CLI integration lane' })
    return 1
  }
  record({ ...census, status: 'running' })
  // The receipt describes this invocation, not any nested discovery probe or
  // subprocess a test starts while the parent attempt is still running.
  const childEnv = { ...(options.env ?? process.env) }
  delete childEnv.OPENBUFF_TEST_RECEIPT
  const proc = Bun.spawn([
    process.execPath, '--no-env-file', '--no-install', 'test', '--isolate',
    ...(lane === 'integration' ? ['--timeout=60000'] : []),
    ...(options.bunArgs ?? []), ...(scoped ? runnerFlags : []),
    ...selected.map((file) => `./${file}`), ...(scoped ? [] : runnerFlags),
  ], { cwd: root, env: childEnv, stdout: 'inherit', stderr: 'pipe' })

  let fileCount: number | undefined
  const counts = { pass: 0, fail: 0, skip: 0, todo: 0 }
  let pending = ''
  const collect = (line: string) => {
    const count = line.match(/^\s*(\d+) (pass|fail|skip|todo)\s*$/)
    if (count) counts[count[2] as keyof typeof counts] = Number(count[1])
    const ran = line.match(/^Ran \d+ tests? across (\d+) files?\./)
    if (ran) fileCount = Number(ran[1])
  }
  const reader = proc.stderr.pipeThrough(new TextDecoderStream()).getReader()
  try {
    for (;;) {
      const { value: text, done } = await reader.read()
      if (done) break
      process.stderr.write(text)
      const lines = (pending + text).split('\n')
      pending = lines.pop()!
      for (const line of lines) collect(line)
    }
  } finally {
    reader.releaseLock()
  }
  collect(pending)
  const code = await proc.exited
  const ok = code === 0 && fileCount === selected.length && counts.pass > 0
  record({
    ...census,
    status: ok ? 'passed' : 'failed',
    loadedFiles: fileCount ?? null,
    missingFiles: fileCount === undefined ? null : Math.max(0, selected.length - fileCount),
    executedCases: fileCount === undefined ? null : counts.pass + counts.fail,
    skippedCases: fileCount === undefined ? null : counts.skip + counts.todo,
    failedCases: fileCount === undefined ? null : counts.fail,
  })
  return ok ? 0 : code || 1
}

if (import.meta.main) {
  try {
    const [workspace, lane, ...args] = process.argv.slice(2)
    if (workspace === '--all') {
      let failures = 0
      for (const subdir of unitWorkspaces) {
        const proc = Bun.spawn([process.execPath, '--no-env-file', '--no-install', 'run', 'test'], {
          cwd: join(repoRoot, subdir), stdout: 'inherit', stderr: 'inherit',
        })
        if (await proc.exited !== 0) failures++
      }
      process.exitCode = failures ? 1 : 0
    } else {
      if (!workspace || (lane !== 'unit' && lane !== 'integration' && lane !== 'e2e')) throw new Error('Usage: run-workspace-tests.ts <workspace> <unit|integration|e2e> [--list|Bun test flags]')
      process.exitCode = await runSuites(workspace, lane, args)
    }
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}
