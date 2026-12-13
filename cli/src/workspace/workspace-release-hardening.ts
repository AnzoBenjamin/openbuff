import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'string-width'

import type { CliEnv } from '../types/env'
import { sliceTextCells } from '../utils/text-boundaries'

export type WorkspaceDisplay = Readonly<{ locale: 'en' | 'zh-CN'; asciiFallback: boolean }>

/** Display-only. Limited terminals need ASCII labels even when the requested locale is Chinese. */
export function resolveWorkspaceDisplay(
  env: Pick<CliEnv, 'OPENBUFF_ASCII' | 'TERM' | 'OPENBUFF_WORKSPACE_LOCALE'>,
  forceAscii = false,
): WorkspaceDisplay {
  const asciiFallback = forceAscii || env.OPENBUFF_ASCII === '1' || env.TERM === 'dumb'
  const locale = !asciiFallback && env.OPENBUFF_WORKSPACE_LOCALE === 'zh-CN' ? 'zh-CN' : 'en'
  return { locale, asciiFallback }
}

export type AccessibleThemePolicy = Readonly<{
  asciiFallback: boolean
  backgroundColor: string | null
  highContrast: boolean
  borders: Readonly<{
    horizontal: string
    vertical: string
    topLeft: string
    topRight: string
    bottomLeft: string
    bottomRight: string
  }>
  ellipsis: string
}>

export type PerformanceBudgetTarget = Readonly<{
  metric: string
  p95MaxMs: number
  maxMemoryDeltaMiB?: number
}>

export type PerformanceBenchmarkReceipt = Readonly<{
  metric: string
  sampleCount: number
  p50Ms: number
  p95Ms: number
  maxMs: number
  memoryDeltaMiB?: number
  passed: boolean
  reason?: string
}>

export function measureTerminalCells(text: string): number {
  return stringWidth(stripVTControlCharacters(text))
}

/**
 * Truncate text to a maximum terminal cell width without splitting wide glyphs
 * or leaving orphan combining marks. Supports ASCII fallback ellipsis.
 */
export function truncateToTerminalCells(
  text: string,
  maxCells: number,
  options?: { asciiFallback?: boolean },
): string {
  const clean = stripVTControlCharacters(text)
  if (maxCells <= 0) return ''
  if (measureTerminalCells(clean) <= maxCells) return clean

  const ellipsis = options?.asciiFallback ? '...' : '…'
  const ellipsisWidth = measureTerminalCells(ellipsis)
  if (maxCells <= ellipsisWidth) {
    return ellipsis.slice(0, maxCells)
  }

  return sliceTextCells(clean, 0, maxCells - ellipsisWidth) + ellipsis
}

export function resolveAccessibleThemePolicy(input: {
  asciiFallback?: boolean
  terminalDefaultBackground?: boolean
  highContrast?: boolean
  themeBackground?: string
}): AccessibleThemePolicy {
  const asciiFallback = Boolean(input.asciiFallback)
  const highContrast = Boolean(input.highContrast)
  return Object.freeze({
    asciiFallback,
    backgroundColor: input.terminalDefaultBackground ? null : (input.themeBackground ?? '#111111'),
    highContrast,
    borders: Object.freeze(
      asciiFallback
        ? {
            horizontal: '-',
            vertical: '|',
            topLeft: '+',
            topRight: '+',
            bottomLeft: '+',
            bottomRight: '+',
          }
        : {
            horizontal: '─',
            vertical: '│',
            topLeft: '┌',
            topRight: '┐',
            bottomLeft: '└',
            bottomRight: '┘',
          },
    ),
    ellipsis: asciiFallback ? '...' : '…',
  })
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

/**
 * Evaluate latency and memory samples against a target budget and emit a
 * source-content-free benchmark receipt.
 */
export function evaluatePerformanceBudget(
  samplesMs: readonly number[],
  target: PerformanceBudgetTarget,
  memoryDeltaMiB?: number,
): PerformanceBenchmarkReceipt {
  const finite = samplesMs.filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b)
  const p50Ms = percentile(finite, 50)
  const p95Ms = percentile(finite, 95)
  const maxMs = finite.length > 0 ? finite[finite.length - 1]! : 0

  const latencyOk = finite.length === samplesMs.length && finite.length > 0 && p95Ms <= target.p95MaxMs
  const memoryOk =
    target.maxMemoryDeltaMiB === undefined ||
    (memoryDeltaMiB !== undefined &&
      Number.isFinite(memoryDeltaMiB) &&
      memoryDeltaMiB >= 0 &&
      memoryDeltaMiB <= target.maxMemoryDeltaMiB)

  const passed = latencyOk && memoryOk
  let reason: string | undefined
  if (finite.length === 0) {
    reason = 'No valid latency samples recorded.'
  } else if (finite.length !== samplesMs.length) {
    reason = 'Invalid latency sample.'
  } else if (!latencyOk) {
    reason = `p95 latency ${p95Ms.toFixed(2)}ms exceeded budget ${target.p95MaxMs}ms.`
  } else if (
    !memoryOk &&
    (memoryDeltaMiB === undefined || !Number.isFinite(memoryDeltaMiB) || memoryDeltaMiB < 0)
  ) {
    reason = 'Missing or invalid memory sample.'
  } else if (!memoryOk) {
    reason = `Memory delta ${memoryDeltaMiB?.toFixed(2)} MiB exceeded budget ${target.maxMemoryDeltaMiB} MiB.`
  }

  return Object.freeze({
    metric: target.metric,
    sampleCount: finite.length,
    p50Ms,
    p95Ms,
    maxMs,
    ...(memoryDeltaMiB !== undefined ? { memoryDeltaMiB } : {}),
    passed,
    ...(reason ? { reason } : {}),
  })
}
