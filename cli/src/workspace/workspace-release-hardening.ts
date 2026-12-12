import { stripVTControlCharacters } from 'node:util'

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

const COMBINING_MARK = /^[\p{Mn}\p{Me}\u200B-\u200D\uFE0E\uFE0F]$/u
const WIDE_CHAR =
  /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\p{Extended_Pictographic}]/u

/** Estimate terminal cell width for a single Unicode code point. */
function codePointCellWidth(char: string): number {
  if (COMBINING_MARK.test(char)) return 0
  if (WIDE_CHAR.test(char)) return 2
  return 1
}

/** Measure visible terminal cell width after stripping VT control sequences. */
export function measureTerminalCells(text: string): number {
  const clean = stripVTControlCharacters(text)
  let cells = 0
  for (const ch of clean) {
    cells += codePointCellWidth(ch)
  }
  return cells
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

  const budget = maxCells - ellipsisWidth
  let used = 0
  let out = ''
  for (const ch of clean) {
    const w = codePointCellWidth(ch)
    if (w > 0 && used + w > budget) break
    out += ch
    used += w
  }
  return out + ellipsis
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

  const latencyOk = finite.length > 0 && p95Ms <= target.p95MaxMs
  const memoryOk =
    target.maxMemoryDeltaMiB === undefined ||
    memoryDeltaMiB === undefined ||
    memoryDeltaMiB <= target.maxMemoryDeltaMiB

  const passed = latencyOk && memoryOk
  let reason: string | undefined
  if (finite.length === 0) {
    reason = 'No valid latency samples recorded.'
  } else if (!latencyOk) {
    reason = `p95 latency ${p95Ms.toFixed(2)}ms exceeded budget ${target.p95MaxMs}ms.`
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
