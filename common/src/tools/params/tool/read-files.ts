import z from 'zod/v4'

import { coerceToArray, jsonToolResultSchema, parseJsonBounded } from '../utils'
import {
  READ_FILES_BLOCK_CONTENT_MAX_BYTES,
  readFilesResultV1Schema,
  readFilesSliceSchema,
} from '../../results/filesystem'
import type { $ToolParams } from '../../constants'

const DEFAULT_WINDOW_SIZE = 400
const DEFAULT_CONTEXT_LINES = 40

export const MAX_WINDOW_SIZE = 5_000
export const MAX_CONTEXT_LINES = 2_000
/**
 * Byte budget enforced independently on each window/around/symbol block payload
 * (the decorated `content` and the exact `sourceContent`), not on their sum.
 * Re-exported from the result contract so the budget documented in the tool
 * description cannot drift from the bound enforced on block result items.
 */
export const MAX_READ_BLOCK_BYTES = READ_FILES_BLOCK_CONTENT_MAX_BYTES

export const readFilesWindowSelectorSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      'File path to read in contiguous line windows, absolute or relative to the project root; access follows the configured sandbox policy.',
    ),
  windowSize: z
    .number()
    .int()
    .min(1)
    .max(MAX_WINDOW_SIZE)
    .optional()
    .describe(
      `Lines per window. Defaults to ${DEFAULT_WINDOW_SIZE}, capped at ${MAX_WINDOW_SIZE}.`,
    ),
  window: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      '1-indexed window number to return. Omit to get the window manifest (totalLines, windowSize, windowCount) plus the first window.',
    ),
})

export const readFilesAroundSelectorSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      'File path to read a content-anchored block from, absolute or relative to the project root; access follows the configured sandbox policy.',
    ),
  match: z
    .string()
    .min(1)
    .describe(
      'Exact literal string to anchor on. Robust to line-number drift.',
    ),
  occurrence: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('1-indexed occurrence of `match` to anchor on. Defaults to 1.'),
  contextLines: z
    .number()
    .int()
    .min(0)
    .max(MAX_CONTEXT_LINES)
    .optional()
    .describe(
      `Lines of context to include on each side of the match, clamped at file boundaries. Defaults to ${DEFAULT_CONTEXT_LINES}, capped at ${MAX_CONTEXT_LINES}.`,
    ),
})

export const readFilesSymbolSelectorSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      'File path to extract a symbol slice from, absolute or relative to the project root; access follows the configured sandbox policy.',
    ),
  name: z
    .string()
    .min(1)
    .describe(
      'Top-level symbol name (function, class, interface, method) to pull, as shown by read_outline.',
    ),
  occurrence: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'When multiple top-level symbols share this name, the 1-indexed one to return. Defaults to 1. Matches rewrite_symbol occurrence semantics.',
    ),
})

export const fileContentsSchema = z.union([
  z.object({
    summary: z.object({
      ok: z.number(),
      failed: z.number(),
      requested: z.number(),
    }),
  }),
  z.object({
    path: z.string(),
    content: z.string(),
    referencedBy: z.record(z.string(), z.string().array()).optional(),
  }),
  z.object({
    path: z.string(),
    contentOmittedForLength: z.literal(true),
  }),
  z.object({
    path: z.string(),
    slices: z.array(readFilesSliceSchema),
    errorMessage: z.string().optional(),
  }),
])

const toolName = 'read_files'
const endsAgentStep = true
/** Selector arrays a transport may have stringified and split on commas. */
const FRAGMENTED_SELECTOR_KEYS = [
  'ranges',
  'windows',
  'around',
  'symbol',
  'symbols',
] as const

const decodeFragmentedSelectors = (input: unknown): unknown => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const record = input as Record<string, unknown>
  const repaired: Record<string, unknown> = { ...record }
  let decodedAny = false
  for (const key of FRAGMENTED_SELECTOR_KEYS) {
    const selectors = record[key]
    if (!Array.isArray(selectors) || selectors.length === 0) continue
    if (!selectors.every((value) => typeof value === 'string')) continue

    const encoded = (selectors as string[]).join(',')
    try {
      const decoded = JSON.parse(encoded) as unknown
      if (!Array.isArray(decoded)) continue
      repaired[key] = decoded
      decodedAny = true
    } catch {
      continue
    }
  }
  return decodedAny ? repaired : input
}

const inferSingleSelectorPath = (input: unknown): unknown => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const record = input as Record<string, unknown>
  const paths = Array.isArray(record.paths)
    ? record.paths
    : typeof record.paths === 'string'
      ? [record.paths]
      : []
  if (paths.length !== 1 || typeof paths[0] !== 'string') return input
  let inferredPath = false
  const inferPath = (selectors: unknown): unknown => {
    const coerced = coerceToArray(selectors)
    if (!Array.isArray(coerced)) return selectors
    return coerced.map((selector) => {
      if (
        !selector ||
        typeof selector !== 'object' ||
        Array.isArray(selector)
      ) {
        return selector
      }
      const selectorRecord = selector as Record<string, unknown>
      if (selectorRecord.path !== undefined) return selector
      inferredPath = true
      return { ...selectorRecord, path: paths[0] }
    })
  }
  const ranges = inferPath(record.ranges)
  const windows = inferPath(record.windows)
  const around = inferPath(record.around)
  const symbol = inferPath(record.symbol)
  const symbols = inferPath(record.symbols)
  if (!inferredPath) return input

  // The sole path is acting as shorthand for the scoped selector, not as a
  // second whole-file selector. This also recovers the common model shape
  // `{ paths: [file], symbols: [{ names }] }` without weakening ambiguous
  // multi-file validation.
  return { ...record, paths: [], ranges, windows, around, symbol, symbols }
}

/**
 * Upper bound for a plain-string selector anchor this repair will wrap. A
 * longer string is almost certainly a broken payload (e.g. a truncated
 * serialized selector), so the repair fails closed and leaves it for schema
 * validation to reject.
 */
export const MAX_REPAIRABLE_SELECTOR_STRING_LENGTH = 4_096

// Observability seam for the selector shape repair below: no logger exists
// inside a Zod preprocess in common, so this exported counter is the
// common-layer seam — every applied repair increments `total` plus its kind.
// The runtime layer (parseRawToolCall in agent-runtime's tool-executor)
// snapshots this counter around schema validation and emits a logger.debug
// diagnostic per repaired call, the same counter-plus-diagnostic contract as
// `toolArgNormalizationStats` there. Tests read/reset the counters directly
// via the getter and the test-only reset below.
export const readFilesSelectorRepairStats: {
  total: number
  byKind: Record<string, number>
} = { total: 0, byKind: {} }

export function getReadFilesSelectorRepairStats(): {
  total: number
  byKind: Record<string, number>
} {
  return readFilesSelectorRepairStats
}

export function __resetReadFilesSelectorRepairStatsForTest(): void {
  readFilesSelectorRepairStats.total = 0
  readFilesSelectorRepairStats.byKind = {}
}

const recordSelectorRepair = (kind: string): void => {
  readFilesSelectorRepairStats.total += 1
  readFilesSelectorRepairStats.byKind[kind] =
    (readFilesSelectorRepairStats.byKind[kind] ?? 0) + 1
}

/**
 * True only for a plain string that can be nothing but a selector anchor: it
 * does not parse as JSON (`parseJsonBounded` returns it unchanged), it does
 * not look like a JSON fragment (no leading `{`/`[` after trim), and it fits
 * the repairable length bound. Serialized and fragment-looking strings stay
 * untouched so the per-field `coerceToArray` preprocess or schema validation
 * handles or rejects them — a fragment is never guessed into an anchor.
 */
const isPlainAnchorString = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  if (value.length > MAX_REPAIRABLE_SELECTOR_STRING_LENGTH) return false
  if (parseJsonBounded(value) !== value) return false
  const trimmed = value.trim()
  return !trimmed.startsWith('{') && !trimmed.startsWith('[')
}

/** Wrapping key for a plain-string anchor, per selector field. */
const STRING_ANCHOR_WRAP_KEYS = {
  around: 'match',
  symbol: 'name',
  symbols: 'names',
} as const

const wrapPlainAnchorString = (
  field: keyof typeof STRING_ANCHOR_WRAP_KEYS,
  value: string,
): Record<string, unknown> => {
  const key = STRING_ANCHOR_WRAP_KEYS[field]
  // `symbols` entries hold a `names` ARRAY; the singular selectors hold the
  // anchor string directly.
  return key === 'names' ? { names: [value] } : { [key]: value }
}

/**
 * Clamps a 0-valued 1-indexed selector field to 1. Only the exact integer 0
 * is clamped: negative, non-integer, and non-number values are left for
 * schema validation to reject. Returns the original entry when unchanged.
 */
const withZeroIndexClamped = (
  entry: unknown,
  key: 'window' | 'occurrence',
): unknown => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
  const entryRecord = entry as Record<string, unknown>
  // Object.is(-0, 0) is false, so a negative zero fails validation like
  // every other out-of-range value instead of being silently accepted.
  if (!Object.is(entryRecord[key], 0)) return entry
  recordSelectorRepair(
    key === 'window' ? 'window_zero_index' : 'occurrence_zero_index',
  )
  return { ...entryRecord, [key]: 1 }
}

/**
 * Fail-closed repair of model-emitted selector SHAPE mistakes that survive
 * fragment decoding: plain strings in `around`/`symbol`/`symbols` selector
 * positions (which can only be the match/name anchor) and 0-valued 1-indexed
 * `window`/`occurrence` fields. `ranges` and `windows` string entries have no
 * unambiguous mapping and are deliberately left for schema validation to
 * reject. Returns the ORIGINAL reference when nothing was repaired.
 */
const repairSelectorEntryShapes = (input: unknown): unknown => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const record = input as Record<string, unknown>
  const repaired: Record<string, unknown> = { ...record }
  let repairedAny = false

  for (const field of ['around', 'symbol', 'symbols'] as const) {
    const value = record[field]
    if (typeof value === 'string') {
      if (!isPlainAnchorString(value)) continue
      repaired[field] = wrapPlainAnchorString(field, value)
      recordSelectorRepair(`${field}_string`)
      repairedAny = true
      continue
    }
    if (!Array.isArray(value)) continue
    let wrappedAny = false
    const entries = value.map((entry) => {
      if (typeof entry !== 'string' || !isPlainAnchorString(entry)) {
        return entry
      }
      wrappedAny = true
      recordSelectorRepair(`${field}_string`)
      return wrapPlainAnchorString(field, entry)
    })
    if (wrappedAny) {
      repaired[field] = entries
      repairedAny = true
    }
  }

  // Singular/plural symbol selector mix-ups: a `symbol` entry carrying the
  // batch `names` array belongs in `symbols`, and a `symbols` entry carrying a
  // singular `name` string is a one-name batch. Only entries that have exactly
  // the other selector's shape (and no `occurrence`, which only `symbol`
  // supports) are moved; anything else stays for schema validation.
  const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((name) => typeof name === 'string')
  const asEntryList = (value: unknown): unknown[] | undefined =>
    Array.isArray(value)
      ? value
      : value && typeof value === 'object'
        ? [value]
        : undefined
  const symbolEntries = asEntryList(repaired.symbol)
  const symbolsEntries = asEntryList(repaired.symbols)
  if (symbolEntries || symbolsEntries) {
    const keptSymbol: unknown[] = []
    const keptSymbols: unknown[] = []
    let movedAny = false
    for (const entry of symbolEntries ?? []) {
      const entryRecord = entry as Record<string, unknown>
      if (
        entry &&
        typeof entry === 'object' &&
        entryRecord.name === undefined &&
        entryRecord.occurrence === undefined &&
        isStringArray(entryRecord.names)
      ) {
        keptSymbols.push(entry)
        recordSelectorRepair('symbol_with_names')
        movedAny = true
      } else {
        keptSymbol.push(entry)
      }
    }
    for (const entry of symbolsEntries ?? []) {
      const entryRecord = entry as Record<string, unknown>
      if (
        entry &&
        typeof entry === 'object' &&
        entryRecord.names === undefined &&
        entryRecord.occurrence === undefined &&
        typeof entryRecord.name === 'string'
      ) {
        const { name, ...rest } = entryRecord
        keptSymbols.push({ ...rest, names: [name] })
        recordSelectorRepair('symbols_with_name')
        movedAny = true
      } else {
        keptSymbols.push(entry)
      }
    }
    if (movedAny) {
      if (keptSymbol.length > 0) repaired.symbol = keptSymbol
      else delete repaired.symbol
      repaired.symbols = keptSymbols
      repairedAny = true
    }
  }

  for (const [field, key] of [
    ['windows', 'window'],
    ['around', 'occurrence'],
    ['symbol', 'occurrence'],
  ] as const) {
    const value = repaired[field]
    if (!value || typeof value !== 'object') continue
    if (Array.isArray(value)) {
      let clampedAny = false
      const entries = value.map((entry) => {
        const clamped = withZeroIndexClamped(entry, key)
        if (clamped === entry) return entry
        clampedAny = true
        return clamped
      })
      if (clampedAny) {
        repaired[field] = entries
        repairedAny = true
      }
      continue
    }
    // Single-object selector values reach coerceToArray only later, so the
    // zero-index clamp is applied here too.
    const clamped = withZeroIndexClamped(value, key)
    if (clamped !== value) {
      repaired[field] = clamped
      repairedAny = true
    }
  }

  return repairedAny ? repaired : input
}

const inputSchema = z
  .preprocess(
    (input) =>
      inferSingleSelectorPath(
        repairSelectorEntryShapes(decodeFragmentedSelectors(input)),
      ),
    z.object({
      paths: z
        .preprocess(
          coerceToArray,
          z.array(
            z
              .string()
              .min(1, 'Paths cannot be empty')
              .describe(
                'File path, absolute or relative to the project root; access follows the configured sandbox policy.',
              ),
          ),
        )
        .optional()
        .default([])
        .describe(
          'Non-empty list of whole-file paths to read (for example, ["src/app.ts"]). Omit paths when using only another selector. Complete reads can return an edit capability.',
        ),
      ranges: z
        .array(
          z.object({
            path: z.string().min(1).describe('File path, absolute or relative to the project root; access follows the configured sandbox policy.'),
            startLine: z
              .number()
              .int()
              .min(1)
              .optional()
              .describe('1-indexed inclusive start line. Defaults to 1.'),
            endLine: z
              .number()
              .int()
              .min(1)
              .optional()
              .describe(
                '1-indexed inclusive end line. Defaults to the last line.',
              ),
          }),
        )
        .optional()
        .describe(
          '1-indexed inclusive line ranges. Put the exact file path in each range.',
        ),
      windows: z
        .preprocess(coerceToArray, z.array(readFilesWindowSelectorSchema))
        .optional()
        .describe(
          'Contiguous line windows; each complete window mints a scoped cap.v4 editAnchor.',
        ),
      around: z
        .preprocess(coerceToArray, z.array(readFilesAroundSelectorSchema))
        .optional()
        .describe(
          'Literal-anchored context blocks with a scoped cap.v4 editAnchor per block.',
        ),
      symbol: z
        .preprocess(coerceToArray, z.array(readFilesSymbolSelectorSchema))
        .optional()
        .describe(
          'Nth top-level symbol by name (rewrite_symbol occurrence semantics); prefer batch `symbols` when possible.',
        ),
      symbols: z
        .array(
          z.object({
            path: z.string().min(1).describe('File path, absolute or relative to the project root; access follows the configured sandbox policy.'),
            names: z
              .preprocess(coerceToArray, z.array(z.string().min(1)))
              .describe('Symbol names to slice.'),
          }),
        )
        .optional()
        .describe(
          'Named symbol slices with editAnchors; prefer over full reads when names are known.',
        ),
    }),
  )
  .superRefine((value, ctx) => {
    if (
      value.paths.length === 0 &&
      (value.ranges?.length ?? 0) === 0 &&
      (value.windows?.length ?? 0) === 0 &&
      (value.around?.length ?? 0) === 0 &&
      (value.symbol?.length ?? 0) === 0 &&
      (value.symbols?.length ?? 0) === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['paths'],
        message:
          'read_files requires at least one path, range, window, around, symbol, or symbols selector.',
      })
    }
  })
  .describe(
    `Read multiple files from disk and return their contents. Use this tool to read as many files as would be helpful to answer the user's request.`,
  )
// Per-selector defaults live in the field descriptions, which read_files keeps
// in its provider schema; this text covers only the cross-field contract.
const description = `
Read exact files from disk. Whole file: \`read_files({"paths":["src/app.ts"]})\` with the actual file path. Slice: \`read_files({"ranges":[{"path":"src/app.ts","startLine":20,"endLine":45}]})\`, with the file path in each slice. Supply at least one non-empty selector array and omit unused selectors instead of sending \`[]\`. Selectors combine: \`paths\`, \`ranges\`, \`windows\`, \`around\`, \`symbol\`, \`symbols\` (pair symbols with read_outline; prefer batch \`symbols\`).

- Edit authority: a complete read returns one editAnchor; copy its readCapability verbatim into an edit's basedOnRead/readCapability (its other fields are diagnostics). Only an authenticated, complete \`paths\` read with a whole raw basis authorizes edits anywhere in the file. Ranges, windows, around, and symbols authorize only their own lines, even when they cover the whole file. Partial, truncated, or unverified reads authorize nothing.
- Range results include sourceContent for exact oldString text. For medium/large blocks prefer replace_range with readCapability; for large-file str_replace copy readCapability into basedOnRead.
- Size caps: each window/around/symbol block (decorated content and sourceContent independently), and a whole \`symbols\` batch, is capped at ${MAX_READ_BLOCK_BYTES} bytes. Oversize blocks return \`too_large\` (shrink windowSize/contextLines); a partial \`symbols\` result lists omittedSymbols to request separately.
`.trim()
export const readFilesParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(
    z.union([readFilesResultV1Schema, fileContentsSchema.array()]),
  ),
} satisfies $ToolParams
