import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cliLegacyTmux, discoverTestFiles, selectSuites } from '../../../scripts/run-workspace-tests'

const root = join(import.meta.dir, '../..')

describe('CLI test inventory', () => {
  it('splits both integration suffixes and excludes the legacy interactive tests', () => {
    const unit = selectSuites('cli', 'unit', root)
    const integration = selectSuites('cli', 'integration', root)
    expect(unit.selected).toEqual([...unit.selected].sort())
    expect(unit.selected).toContain('src/components/__tests__/grid-layout.test.tsx')
    expect(unit.selected).not.toContain(cliLegacyTmux)
    expect(unit.selected.some((f) => /\.integration\.test\.tsx?$/.test(f))).toBe(false)
    expect(integration.selected).toContain('src/components/__tests__/grid-layout.integration.test.tsx')
    expect(integration.selected).toContain('src/__tests__/managed-workers.integration.test.ts')
    expect(integration.omitted.some(({ file }) => file.endsWith('rerender-perf.integration.test.ts'))).toBe(true)
  })

  it('ignores nested build/dependency directories and preserves spaces in paths', () => {
    const tree = mkdtempSync(join(tmpdir(), 'cli-test-discovery-'))
    try {
      for (const dir of ['src', 'src/node_modules', '.git', 'dist']) {
        mkdirSync(join(tree, dir), { recursive: true })
        writeFileSync(join(tree, dir, 'fixture with spaces.test.tsx'), '')
      }
      expect(discoverTestFiles(tree)).toEqual(['src/fixture with spaces.test.tsx'])
    } finally {
      rmSync(tree, { recursive: true, force: true })
    }
  })

  it('uses the same package script from CI with the renderer preload', async () => {
    const proc = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', 'run', 'test', '--list',
    ], { cwd: root, stdout: 'pipe', env: { ...process.env, OPENBUFF_TEST_RECEIPT: '' } })
    const output = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    const summary = JSON.parse(output.trim().split('\n').at(-1)!)
    expect(summary).toMatchObject({ status: 'inventory-only', selected: selectSuites('cli', 'unit', root).selected })
    const runner = await Bun.file(join(root, 'scripts/run-cli-tests.ts')).text()
    expect(runner).toContain("bunArgs: ['--preload', './scripts/preload-opentui.ts']")
  })
})
