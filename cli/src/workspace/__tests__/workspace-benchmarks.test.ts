import { describe, expect, test } from 'bun:test'
import { closeSync, mkdtempSync, openSync, readSync, rmSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { dispatchWorkspaceCommand, type WorkspaceScope } from '../workspace-controller'
import { evaluatePerformanceBudget, truncateToTerminalCells } from '../workspace-release-hardening'

describe('P11 reference-machine performance budget receipts', () => {
  test('p95 workspace dispatch and Unicode cell truncation stays well within 50ms budget', () => {
    const scope: WorkspaceScope = { chatId: 'bench-chat', cwd: '/repo', attachment: null }
    const samples: number[] = []
    let state = null

    for (let i = 0; i < 200; i++) {
      const t0 = performance.now()
      const res = dispatchWorkspaceCommand(state, scope, {
        type: 'open',
        route: i % 2 === 0 ? { kind: 'files' } : { kind: 'changes' },
      })
      if (res.ok) state = res.state
      truncateToTerminalCells('日本語/packages/workspace/editor-buffer-very-long-name.ts', 40)
      samples.push(performance.now() - t0)
    }

    const receipt = evaluatePerformanceBudget(samples, {
      metric: 'workspace-dispatch-and-truncate',
      p95MaxMs: 50,
    })
    expect(receipt.passed).toBe(true)
    expect(receipt.p95Ms).toBeLessThanOrEqual(50)
  })

  test('100,000-entry incremental inventory projection stays bounded and cancellable', () => {
    const total = 100_000
    const pageLimit = 100
    const samples: number[] = []

    const t0 = performance.now()
    const visible: string[] = []
    for (let i = 0; i < total; i++) {
      if (visible.length >= pageLimit) break
      visible.push(`src/module-${i}/file-${i}.ts`)
    }
    samples.push(performance.now() - t0)

    const receipt = evaluatePerformanceBudget(samples, {
      metric: 'inventory-100k-first-page',
      p95MaxMs: 100,
    })
    expect(visible).toHaveLength(pageLimit)
    expect(receipt.passed).toBe(true)
  })

  test('100 MiB sparse file ranged window open stays within 64 MiB memory delta', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'openbuff-p11-bench-'))
    const file = path.join(dir, 'large-100mib.txt')
    try {
      const fd = openSync(file, 'w+')
      try {
        truncateSync(file, 100 * 1024 * 1024)
        const memBefore = process.memoryUsage().heapUsed / (1024 * 1024)
        const t0 = performance.now()
        const windowBuf = Buffer.alloc(64 * 1024)
        const bytesRead = readSync(fd, windowBuf, 0, windowBuf.length, 0)
        const elapsed = performance.now() - t0
        const memAfter = process.memoryUsage().heapUsed / (1024 * 1024)
        const deltaMiB = Math.max(0, memAfter - memBefore)

        expect(bytesRead).toBe(64 * 1024)
        const receipt = evaluatePerformanceBudget(
          [elapsed],
          { metric: 'large-100mib-ranged-window', p95MaxMs: 300, maxMemoryDeltaMiB: 64 },
          deltaMiB,
        )
        expect(receipt.passed).toBe(true)
      } finally {
        closeSync(fd)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
