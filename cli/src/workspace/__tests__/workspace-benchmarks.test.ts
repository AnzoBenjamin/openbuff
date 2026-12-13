import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

// Requires ~1 GiB of scratch disk. Each cell writes and traverses real data,
// checks its results and measures RSS in its own independent process.
for (const cell of ['inventory', '104857600', '1073741824']) {
  test.skipIf(process.env.OPENBUFF_WORKSPACE_BENCHMARKS !== '1')(
    'workspace document and inventory budget ' + cell,
    () => {
      const script = path.resolve(import.meta.dir, '../../../scripts/benchmark-workspace-documents.ts')
      const run = spawnSync(
        process.execPath,
        ['--no-env-file', '--no-install', script, '--cell', cell],
        { encoding: 'utf8', timeout: 600000 },
      )
      expect(run.status, run.stderr).toBe(0)
      const receipt = JSON.parse(run.stdout)
      console.log(JSON.stringify(receipt))
      expect(receipt.fixture.realWritten).toBe(true)
      expect(receipt.passed).toBe(true)
      if (cell === 'inventory') {
        expect(receipt.observation.scanned).toBe(100000)
        expect(receipt.observation.cancelled).toBe(true)
        expect(receipt.timings.firstDirectoryPageMs).toBeLessThanOrEqual(100)
        expect(receipt.timings.firstFilePageMs).toBeLessThanOrEqual(100)
      } else {
        expect(receipt.fixture.byteLength).toBe(Number(cell))
        expect(receipt.timings.firstWindowMs).toBeLessThanOrEqual(300)
        expect(receipt.timings.indexedSeekMs).toBeLessThanOrEqual(100)
        expect(receipt.memory.peakSampledIncrementBytes).toBeLessThanOrEqual(64 * 1024 * 1024)
      }
    },
    610000,
  )
}
