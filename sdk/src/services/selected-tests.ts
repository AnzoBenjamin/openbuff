import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod/v4'

import { createDiagnosticCommandRunner } from './diagnostic-delta-runner'
import { prepareHarnessRouting } from './harness-intelligence'
import { trustedNodeSpawn } from './execution-launch'

import type { ExecutionAdapterContext } from '@codebuff/common/types/contracts/execution-context'
import type { GateSelectedTestsResult, GateWorkspace } from '@codebuff/common/util/gate-workspace'

const maxReportBytes = 512 * 1024
const marker = /^sha256:[a-f0-9]{64}:\d+$/
const repoPath = z.string().min(1).max(512).refine((value) =>
  !/[\\:\x00-\x1f\x7f]/.test(value) && value.split('/').every((part) => part && part !== '.' && part !== '..'),
)
const inputSchema = z.strictObject({
  packageRoot: z.union([z.literal('.'), repoPath]),
  files: z.array(z.strictObject({ path: repoPath, marker: z.string().regex(marker) })).min(1).max(64),
  cases: z.array(z.strictObject({
    criterionId: z.string().regex(/^[a-z0-9-]{1,64}$/), path: repoPath,
    name: z.string().min(1).max(256).refine((value) => value.trim() === value && !/[\x00-\x1f\x7f]/.test(value)),
  })).min(1).max(32),
})

function decodeXmlAttribute(encoded: string) {
  if (/&(?!amp;|lt;|gt;|quot;|apos;)/.test(encoded)) return undefined
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  return encoded.replace(/&(amp|lt|gt|quot|apos);/g, (_match, key: string) => entities[key]!)
}

function attrs(raw: string) {
  const result = new Map<string, string>()
  for (const match of raw.matchAll(/ +([a-z]+)="([^"<>]*)"/gy)) {
    if (result.has(match[1]!)) return undefined
    const decoded = decodeXmlAttribute(match[2]!)
    if (decoded === undefined) return undefined
    result.set(match[1]!, decoded)
  }
  return /^([ ]+[a-z]+="[^"<>]*")+$/.test(raw) ? result : undefined
}

const count = (value: string | undefined) => value && /^(?:0|[1-9][0-9]{0,5})$/.test(value) ? Number(value) : NaN

/** Observe the pinned runner's bounded, success/skip report, not stdout prose.
 * Test code is already authorized to execute; this is runner evidence, not
 * tamper resistance against a deliberately deceptive executable or test suite.
 */
export function parseBunCaseReport(text: string, selectedFiles: ReadonlySet<string>) {
  if (Buffer.byteLength(text) > maxReportBytes || text.includes('\uFFFD') || /<!/.test(text)) return undefined
  const lines = text.trimEnd().split('\n').map((line) => line.trim())
  if (lines.shift() !== '<?xml version="1.0" encoding="UTF-8"?>' || lines.pop() !== '</testsuites>') return undefined
  const header = /^<testsuites( .*)>$/.exec(lines.shift() ?? '')
  const summary = header && attrs(header[1]!)
  if (!summary || summary.get('name') !== 'bun test' || count(summary.get('failures')) !== 0) return undefined
  const scopes: Array<string | null> = []
  const cases = new Map<string, number | null>()
  let executed = 0, skipped = 0, assertions = 0
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (line === '</testsuite>') {
      if (!scopes.length) return undefined
      scopes.pop()
      continue
    }
    const suite = /^<testsuite( .*)>$/.exec(line)
    if (suite) {
      const attributes = attrs(suite[1]!)
      const file = attributes?.get('file')
      // The isolated Bun worker omits file on suite nodes; its testcases
      // still carry the concrete relative file position.
      if (!attributes || (file && (!selectedFiles.has(file) || scopes.some(parent => parent && parent !== file))) ||
          scopes.length >= 32) return undefined
      scopes.push(file ?? null)
      continue
    }
    const row = /^<testcase( .*?)( \/)?>$/.exec(line)
    if (!row || !scopes.length) return undefined
    const entry = attrs(row[1]!)
    const file = entry?.get('file'), name = entry?.get('name'), checks = count(entry?.get('assertions'))
    if (!file || !selectedFiles.has(file) || scopes.some(scope => scope && scope !== file) || !name || !Number.isSafeInteger(checks)) return undefined
    const key = JSON.stringify([file, name])
    if (row[2]) { executed++; assertions += checks }
    else {
      if (lines[++index] !== '<skipped />' || lines[++index] !== '</testcase>' || checks !== 0) return undefined
      skipped++
    }
    // A repeated leaf title in the same file is ambiguous, even if one passed.
    cases.set(key, cases.has(key) || !row[2] ? null : checks)
  }
  if (scopes.length || executed + skipped !== count(summary.get('tests')) || skipped !== count(summary.get('skipped')) ||
      assertions !== count(summary.get('assertions'))) return undefined
  return { executed, skipped, cases }
}

async function readReport(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxReportBytes)) return undefined
    const buffer = Buffer.alloc(Number(before.size) + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await lstat(file, { bigint: true })
    if (offset !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev ||
        before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size) return undefined
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))
  } finally { await handle.close() }
}

export async function checkSelectedTests({ root, workspace, input, executionContext, signal }: {
  root: string
  workspace: GateWorkspace
  input: unknown
  executionContext: ExecutionAdapterContext
  signal: AbortSignal
}): Promise<GateSelectedTestsResult> {
  const refuse = (reason: string): GateSelectedTestsResult => ({ status: 'refused', reason })
  const unknown = (reason: string): GateSelectedTestsResult => ({ status: 'inconclusive', reason })
  const parsed = inputSchema.safeParse(input)
  if (!parsed.success) return refuse('Selected tests require named criteria, exact scoped artifacts and current bytes.')
  const { files, cases, packageRoot } = parsed.data
  const selected = [...new Set(cases.map(({ path }) => path))]
  const supplied = new Map(files.map(({ path, marker }) => [path, marker]))
  if (signal.aborted || executionContext.mode !== 'assistant' || executionContext.profile.policy === 'read-only' ||
      executionContext.projectRoot !== root || !workspace.matchesCheckout(root) || supplied.size !== files.length || selected.length > 16 ||
      selected.some(file => !supplied.has(file) || !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) ||
        (packageRoot !== '.' && !file.startsWith(`${packageRoot}/`)))) return refuse('Selected test scope is unavailable or is outside the admitted checkout.')
  const observe = (file: string) => {
    const current = workspace.observe(file)
    return current.kind === 'file' ? `sha256:${current.digest}:${current.byteLength}` : current.kind === 'absent' ? 'absent' : undefined
  }
  const fresh = () => !signal.aborted && workspace.matchesCheckout(root) &&
    [...supplied].every(([file, marker]) => observe(file) === marker)
  if (!fresh()) return refuse('Selected test or source bytes changed before the check.')

  const routing = await prepareHarnessRouting(root, selected, signal)
  const route = routing.scopes[0]?.route
  const check = route?.checks.find(({ kind }) => kind === 'test')
  if (!route || !check || route.workspace.root !== packageRoot || route.workspace.confidence === 'unknown' ||
      routing.scopes.length !== selected.length || !routing.scopes.every(({ route: item }) => item?.workspace.manifest === route.workspace.manifest) ||
      !supplied.has(check.manifest) || !await routing.checkRoot()) return unknown('No verified test runner owns every selected file.')
  const runner = route.fileRunner
  if (runner?.executable !== 'bun' && !route.selectedSuiteRunner) return unknown('This package runner does not provide supported exact case evidence. Run its documented test command separately.')
  const workingDirectory = path.join(root, packageRoot)
  if (workingDirectory !== check.cwd) return refuse('Selected runner cwd does not match its owning workspace.')
  const config = path.posix.join(packageRoot, 'bunfig.toml')
  const routingFiles = [...new Set([...check.evidencePaths, config])]
  const runnerBasis = routingFiles.map((file) => [file, observe(file)] as const)
  const basisFresh = () => fresh() && runnerBasis.every(([file, basis]) => basis !== undefined && observe(file) === basis)
  if (!basisFresh()) return refuse('Selected runner configuration or asserted files could not be confirmed.')

  // Use a private, non-shared leaf. Never publish its name or recursively
  // clean an unknown/replaced scratch directory. The process is joined first.
  let scratch: string
  try { scratch = await mkdtemp(path.join(await realpath(tmpdir()), 'openbuff-selected-tests-')) }
  catch { return unknown('Private test reporter scratch is unavailable.') }
  const owned = await lstat(scratch, { bigint: true }).catch(() => undefined)
  const attached = async () => {
    const current = await lstat(scratch, { bigint: true }).catch(() => undefined)
    return owned?.isDirectory() === true && current?.isDirectory() === true && owned.ino === current.ino && owned.dev === current.dev
  }
  const report = path.join(scratch, 'receipt.xml')
  const local = selected.map(file => path.posix.relative(packageRoot, file))
  const options = ['--no-env-file', '--no-install', ...(route.selectedSuiteRunner
    ? ['run', 'test', '--selected-cases-junit'] : ['test', ...(runner?.argv.includes('--isolate') ? ['--isolate'] : []), '--reporter=junit'])]
  const fileArgs = local.map(file => `./${file}`)
  const args = [...options, route.selectedSuiteRunner ? report : `--reporter-outfile=${report}`, ...fileArgs]
  const visibleArgv = ['bun', ...options, '<private case report>', ...fileArgs]
  const receiptId = `selected-tests:${randomUUID()}`
  let result: GateSelectedTestsResult = unknown('No usable Bun case observations were retained.')
  let cleanupMayRace = false
  let processCleanupDetail: string | undefined
  try {
    if (!owned || (owned.mode & 0o077n) !== 0n || !await attached() || !basisFresh()) return refuse('Selected test launch basis changed.')
    const run = createDiagnosticCommandRunner({ spawn: trustedNodeSpawn(executionContext), selection: { argv: ['bun', ...args], id: 'selected-bun-tests' } })
    const settled = await run({ command: 'Selected Bun test files', cwd: workingDirectory, timeoutSeconds: 120, signal, executionContext,
      env: { OPENBUFF_TEST_RECEIPT: undefined } })
    cleanupMayRace = settled.cleanupUnconfirmed === true
    processCleanupDetail = settled.errorMessage?.replace(/\s+/g, ' ').slice(0, 512)
    if (settled.executionRefusal || settled.errorMessage || settled.outputTruncated || settled.exitCode === undefined) {
      result = unknown('The selected test process or its cleanup was not confirmed.')
    } else if (settled.exitCode !== 0) {
      result = { status: 'failed', reason: `Selected Bun tests exited with status ${settled.exitCode}.` }
    } else if (!basisFresh()) {
      result = unknown('Selected test, source or runner bytes changed during validation.')
    } else if (await attached()) {
      const text = await readReport(report)
      const observed = text && parseBunCaseReport(text, new Set(local))
      if (observed) {
        const witnessed = cases.map(row => ({ ...row, assertions: observed.cases.get(JSON.stringify([path.posix.relative(packageRoot, row.path), row.name])) }))
        if (observed.executed > 0 && witnessed.every(row => typeof row.assertions === 'number' && row.assertions > 0) && basisFresh()) {
          result = { status: 'passed', receiptId, cwd: workingDirectory, runner: 'bun-junit', argv: [...visibleArgv],
            executed: observed.executed, skipped: observed.skipped, cases: witnessed as Array<(typeof cases)[number] & { assertions: number }>,
            files: [...supplied].map(([path, marker]) => ({ path, marker })),
            routingBasis: runnerBasis.map(([path, marker]) => ({ path, marker: marker! })) }
        } else result = unknown('The run did not confirm a non-skipped case with assertions for each requested criterion.')
      }
    }
  } catch {
    result = unknown('Could not read complete selected test execution evidence.')
  } finally {
    if (cleanupMayRace) {
      result = unknown(processCleanupDetail
        ? `Selected test process cleanup was not confirmed: ${processCleanupDetail}`
        : 'Selected test process cleanup was not confirmed.')
    } else {
      try {
        if (!await attached()) throw new Error('Scratch ownership unconfirmed')
        await unlink(report).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
        await rmdir(scratch)
      } catch { result = unknown('Selected test reporter ownership or removal was not confirmed.') }
    }
  }
  return result
}
