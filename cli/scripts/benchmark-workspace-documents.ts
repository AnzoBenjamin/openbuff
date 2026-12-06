import { mkdir, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { createWorkspaceDocument } from '../src/workspace/workspace-document'
import { createLocalWorkspaceFiles } from '../src/workspace/workspace-files'
import { createScopedWorkspaceFiles } from '../src/workspace/workspace-scope'
import { searchWorkspace } from '../src/workspace/workspace-search'

// Run from the repo: bun cli/scripts/benchmark-workspace-documents.ts [evidence-dir]
// Each size/inventory cell runs in its own fresh process. Fixtures contain actual
// written data, not sparse holes. No external service, provider or copied code.
const cell = process.argv[2]
const clock = () => performance.now()
const rss = () => process.memoryUsage().rss
const environment = { platform: process.platform, arch: process.arch, bun: Bun.version,
  node: process.version, cpus: os.cpus().length, cpu: os.cpus()[0]?.model,
  totalMemoryBytes: os.totalmem() }
async function documentCell(size: number) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openbuff-document-bench-'))
  const target = path.join(root, 'fixture.txt')
  try {
    const seed = 'row 世界 🐈 '
    const line = seed + 'a'.repeat(128 - Buffer.byteLength(seed) - 2) + '\r\n'
    const block = Buffer.from(line.repeat(8192)) // exactly 1 MiB
    const handle = await open(target, 'w')
    const fixtureStart = clock()
    try {
      for (let offset = 0; offset < size; offset += block.length) await handle.write(block, 0, Math.min(block.length, size - offset), offset)
      const marker = Buffer.from('OPENBUFF_BENCH_NEEDLE_END')
      await handle.write(marker, 0, marker.length, size - 128 + 32)
      await handle.sync()
    } finally { await handle.close() }
    const fixtureMs = clock() - fixtureStart
    const disk = await stat(target)
    Bun.gc(true)
    const baseline = rss()
    let peak = baseline
    const sample = () => { peak = Math.max(peak, rss()) }
    const timer = setInterval(sample, 10)
    try {
      const document = createWorkspaceDocument(createLocalWorkspaceFiles(root), 'fixture.txt')
      let start = clock()
      const first = await document.readWindow({ startLine: 1, maxBytes: 32 * 1024, lineCount: 100 })
      const firstWindowMs = clock() - start; sample(); const firstWindowRss = rss()
      start = clock()
      const seek = await document.readWindow({ startLine: size / 128 - 1000, lineCount: 20 })
      const coldSeekMs = clock() - start; sample(); const seekRss = rss()
      start = clock()
      const indexed = await document.readWindow({ startLine: size / 128 - 999, lineCount: 20 })
      const indexedSeekMs = clock() - start; sample()
      start = clock()
      const matches = []
      for await (const hit of document.searchLiteral('OPENBUFF_BENCH_NEEDLE_END')) matches.push({ line: hit.line, byteOffset: hit.byteOffset, version: hit.version })
      const fullSearchMs = clock() - start; sample()
      if (first.startLine !== 1 || seek.startLine !== size / 128 - 1000 || indexed.startLine !== size / 128 - 999 || matches.length !== 1 || matches[0]!.byteOffset !== size - 128 + 32) throw new Error('Benchmark correctness assertion failed')
      return { cell: `${size / (1024 * 1024)}MiB`, environment, fixture: { byteLength: disk.size, allocatedBytes: disk.blocks * 512, lineBytes: 128, creationMs: fixtureMs, realWritten: true, sparse: disk.blocks * 512 < disk.size },
        timings: { firstWindowMs, coldSeekMs, indexedSeekMs, fullSearchMs },
        memory: { baselineRssBytes: baseline, firstWindowRssBytes: firstWindowRss, seekRssBytes: seekRss, peakSampledRssBytes: peak,
          peakSampledIncrementBytes: peak - baseline, processMaxRssBytes: process.resourceUsage().maxRSS * 1024, samplingIntervalMs: 10 },
        cache: document.cacheStats(), matches, passed: true,
        limitations: ['Single Linux host when platform=linux; no other OS execution credit', 'Warm filesystem cache after actual fixture writes; not a cold-storage latency claim', 'One independent process/sample per fixture size; not a p95 distribution', 'Read-only document; dirty and undo memory are separate editor budgets'] }
    } finally { clearInterval(timer) }
  } finally { await rm(root, { recursive: true, force: true }) }
}
async function inventoryCell() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openbuff-inventory-bench-'))
  try {
    const creationStart = clock()
    for (let d = 0; d < 100; d++) {
      const directory = path.join(root, `dir-${String(d).padStart(3, '0')}`)
      await mkdir(directory)
      for (let begin = 0; begin < 1000; begin += 64) await Promise.all(Array.from({ length: Math.min(64, 1000 - begin) }, (_, n) => writeFile(path.join(directory, `entry-${String(begin + n).padStart(4, '0')}.txt`), 'fixture\n')))
    }
    const creationMs = clock() - creationStart
    Bun.gc(true)
    const baseline = rss(); let peak = baseline
    const timer = setInterval(() => { peak = Math.max(peak, rss()) }, 10)
    try {
      const files = createScopedWorkspaceFiles(createLocalWorkspaceFiles(root))
      let start = clock()
      const first = await files.listDirectory('', undefined, { limit: 32 })
      const firstDirectoryPageMs = clock() - start
      start = clock()
      const page = await files.listDirectory(first.entries[0]!.path, undefined, { limit: 128 })
      const firstFilePageMs = clock() - start
      start = clock()
      const inventory = await searchWorkspace(files, 'entry-0999', { kind: 'path', maxFiles: 100000, maxResults: 200 })
      const fullInventoryMs = clock() - start
      const controller = new AbortController(); let calls = 0
      start = clock()
      let aborted = false
      try {
        await searchWorkspace({ ...files, listDirectory: async (...args) => {
          if (++calls === 2) controller.abort()
          return files.listDirectory(...args)
        } }, '', { kind: 'path', maxFiles: 100000 }, controller.signal)
      } catch (error) { aborted = (error as Error).name === 'AbortError' }
      const cancellationMs = clock() - start
      peak = Math.max(peak, rss())
      if (first.entries.length !== 32 || page.entries.length !== 128 || inventory.scanned !== 100000 || inventory.matches.length !== 100 || inventory.limited || !aborted) throw new Error('Inventory correctness assertion failed')
      return { cell: '100k-inventory', environment, fixture: { files: 100000, directories: 100, creationMs, realWritten: true },
        timings: { firstDirectoryPageMs, firstFilePageMs, fullInventoryMs, cancellationMs },
        memory: { baselineRssBytes: baseline, peakSampledRssBytes: peak, peakSampledIncrementBytes: peak - baseline, processMaxRssBytes: process.resourceUsage().maxRSS * 1024 },
        observation: { initialDirectoryEntries: first.entries.length, initialFileEntries: page.entries.length, initialFilePageTruncated: page.truncated, scanned: inventory.scanned, matches: inventory.matches.length, limited: inventory.limited, cancelled: aborted, directoryCallsBeforeCancellation: calls }, passed: true,
        limitations: ['Single process/sample on the recorded host', 'Inventory is 100 directories of 1000 files, not a single 100k-entry directory', 'Fixture creation excluded from traversal timings'] }
    } finally { clearInterval(timer) }
  } finally { await rm(root, { recursive: true, force: true }) }
}
if (cell === '--cell') {
  const kind = process.argv[3]!
  const result = kind === 'inventory' ? await inventoryCell() : await documentCell(Number(kind))
  console.log(JSON.stringify(result))
} else {
  const output = path.resolve(cell ?? '.agents/sessions/fresh-workspaces/evidence')
  await mkdir(output, { recursive: true })
  for (const [name, argument] of [['100mib', String(100 * 1024 * 1024)], ['1gib', String(1024 * 1024 * 1024)], ['100k-inventory', 'inventory']]) {
    const run = spawnSync(process.execPath, ['--no-env-file', '--no-install', import.meta.path, '--cell', argument!], { encoding: 'utf8', timeout: 600000 })
    if (run.status !== 0) throw new Error(`${name} benchmark failed: ${run.stderr}\n${run.stdout}`)
    const result = { ...JSON.parse(run.stdout), recordedAt: new Date().toISOString(), command: `bun cli/scripts/benchmark-workspace-documents.ts --cell ${argument}`, exitCode: run.status }
    await writeFile(path.join(output, `workspace-${name}.json`), JSON.stringify(result, null, 2) + '\n')
    console.log(JSON.stringify({ file: path.join(output, `workspace-${name}.json`), ...result }))
  }
}
