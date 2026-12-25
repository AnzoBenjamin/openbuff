import {
  launchSearchProcess,
  finishSearchProcess,
  reportSearchDeadline,
  searchExitStatus,
  searchExitError,
} from './search-execution'
import {
  scheduleNodeDeadline,
  refusalForSignal,
} from '../services/execution-launch'
import type { ExecutionAdapterContext } from '@codebuff/common/types/contracts/execution-context'
import * as fs from 'fs'
import * as path from 'path'

import { getBundledRgPath } from '../native/ripgrep'
import { isReadPathBlocked } from './read-policy'
import { hasFilesystemSandbox } from '@codebuff/common/util/filesystem-sandbox'
import { resolveProjectPathForRead } from '@codebuff/common/util/project-path-containment'

import type { CodebuffToolOutput } from '../../../common/src/tools/list'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { FileFilter } from './read-files'

// Hidden directories that are included in the search by default (mirrors
// code-search to keep behavior consistent across the two tools).
const INCLUDED_HIDDEN_DIRS = [
  '.agents',
  '.claude',
  '.github',
  '.gitlab',
  '.circleci',
  '.husky',
]

const DEFAULT_EXCLUDED_GLOBS = [
  '!**/node_modules/**',
  '!**/.bun-install/**',
  '!**/dist/**',
  '!**/build/**',
  '!**/.next/**',
  '!**/.turbo/**',
  '!**/*.generated.*',
  '!**/bundled-agents.generated.ts',
]

// Safety caps to keep memory bounded even when groupBySymbol expands work.
const HARD_MATCH_LIMIT = 5_000
const MAX_FILE_BYTES_FOR_SYMBOLS = 1_000_000 // 1MB per file is plenty
/**
 * Hard cap on any single unprocessed stdout line. Normal ripgrep output is
 * line-oriented, so we stream-complete lines into bounded sets and only keep a
 * small trailing partial line in memory. A huge unterminated line is suspicious
 * or pathological; return partial results instead of growing without bound.
 */
const MAX_PENDING_STDOUT_LINE_BYTES = 1024 * 1024

export async function findFilesMatchingContent({
  projectPath,
  pattern,
  flags,
  cwd,
  maxFiles = 250,
  groupBySymbol = false,
  timeoutSeconds = 15,
  logger,
  signal: requestedSignal,
  executionContext,
  branchId = 'sdk.find-files-matching-content',
  fileFilter,
}: {
  projectPath: string
  pattern: string
  flags?: string | string[]
  cwd?: string
  maxFiles?: number
  groupBySymbol?: boolean
  timeoutSeconds?: number
  logger?: Logger
  /** Optional abort signal. When aborted, the ripgrep child is SIGTERMed
   *  and the promise resolves with the same `{ errorMessage }` shape used for
   *  other find_files_matching_content errors. */
  signal?: AbortSignal
  executionContext?: ExecutionAdapterContext
  branchId?: string
  fileFilter?: FileFilter
}): Promise<CodebuffToolOutput<'find_files_matching_content'>> {
  const signal = requestedSignal

  const projectRoot = path.resolve(projectPath)
  if (
    hasFilesystemSandbox() &&
    !resolveProjectPathForRead(projectRoot, cwd ?? '.')
  ) {
    return [
      {
        type: 'json',
        value: {
          errorMessage: 'Search path is outside the configured sandbox.',
        },
      },
    ]
  }
  const requestedCwd = cwd ?? '.'
  const resolvedCwd = path.isAbsolute(requestedCwd)
    ? path.resolve(requestedCwd)
    : path.resolve(projectRoot, requestedCwd)
  let searchCwd: string
  let searchPaths: string[]
  try {
    const realCwd = fs.realpathSync.native(resolvedCwd)
    if (fs.statSync(realCwd).isDirectory()) {
      searchCwd = realCwd
      const existingHiddenDirs = INCLUDED_HIDDEN_DIRS.filter((dir) => {
        try {
          return fs.statSync(path.join(searchCwd, dir)).isDirectory()
        } catch {
          return false
        }
      })
      searchPaths = ['.', ...existingHiddenDirs]
    } else {
      // File-as-cwd: search only that file; process cwd = project root when
      // the file is under the project, else the file's parent directory.
      searchCwd = isPathInside(projectRoot, realCwd)
        ? projectRoot
        : path.dirname(realCwd)
      searchPaths = [toRgPathArg(searchCwd, realCwd)]
    }
  } catch {
    return [
      {
        type: 'json',
        value: {
          errorMessage: `Invalid cwd: Path '${requestedCwd}' does not exist or cannot be read. find_files_matching_content requires an existing directory or file.`,
        },
      },
    ]
  }

  const parsedFlags = parseSafeRipgrepFlags(flags || [], {
    toolName: 'find_files_matching_content',
  })
  if ('errorMessage' in parsedFlags) {
    return [
      {
        type: 'json',
        value: parsedFlags,
      },
    ]
  }
  const flagsArray = parsedFlags.flags

  // When groupBySymbol is requested, we need line numbers, so we stream JSON
  // matches and aggregate ourselves. Otherwise we can use ripgrep's much
  // cheaper `-l` (--files-with-matches) mode.
  const args = groupBySymbol
    ? [
        '--no-config',
        '-n',
        '--json',
        ...DEFAULT_EXCLUDED_GLOBS.flatMap((glob) => ['-g', glob]),
        ...flagsArray,
        '--',
        pattern,
        ...searchPaths,
      ]
    : [
        '--no-config',
        '-l',
        ...DEFAULT_EXCLUDED_GLOBS.flatMap((glob) => ['-g', glob]),
        ...flagsArray,
        '--',
        pattern,
        ...searchPaths,
      ]

  const rgPath = getBundledRgPath(import.meta.url, {})
  if (logger) {
    logger.info(
      { rgPath, args, searchCwd, groupBySymbol },
      'find-files-matching-content: Spawning ripgrep process',
    )
  }

  if (signal?.aborted)
    return [
      {
        type: 'json',
        value: {
          errorMessage: refusalForSignal(signal).cause,
          executionRefusal: refusalForSignal(signal),
        },
      },
    ]
  const deadline = { label: 'File content search', timeoutSeconds, executionContext, callerSignal: signal }
  const launched = await launchSearchProcess({
    executionContext,
    callerSignal: signal,
    executable: rgPath,
    argv: args,
    cwd: searchCwd,
    branchId,
    timeoutSeconds,
  })
  if (!launched.ok)
    return [
      {
        type: 'json',
        value: reportSearchDeadline({ errorMessage: launched.cause, executionRefusal: launched }, deadline),
      },
    ]
  const node = launched.value
  const childProcess = node.child
  const resourceSignal = node.input.resourceSignal
  return new Promise((resolve) => {
    let isResolved = false
    let removeAbortListener = () => {}
    let stdoutBuf = ''
    let stderrBuf = ''
    // For files-with-matches mode: stream complete path lines into a bounded
    // ordered de-dupe list instead of accumulating all rg output in memory.
    const filesWithoutGroups: string[] = []
    const seenFilesWithoutGroups = new Set<string>()
    // For groupBySymbol: collect per-file (line -> 1) sets
    const matchesByFile = new Map<string, Set<number>>()
    let totalMatches = 0
    let truncatedByLimit = false

    const partialOutput = () => ({
      ...buildSuccessPayload({
        groupBySymbol,
        stdoutBuf: '',
        filesWithoutGroups,
        matchesByFile,
        maxFiles,
        truncatedByLimit: true,
        projectRoot,
        searchCwd,
        pattern,
        timedOut: false,
        timeoutSeconds,
      }),
      message: 'Partial search results after interruption.',
    })

    const settle = (
      payload: Extract<
        CodebuffToolOutput<'find_files_matching_content'>[number],
        { type: 'json' }
      >['value'],
    ) => {
      if (isResolved) return
      isResolved = true
      removeAbortListener()
      cancelTimeout()
      void finishSearchProcess(node, payload, partialOutput).then((value) =>
        resolve([{ type: 'json', value: reportSearchDeadline(value, deadline) }]),
      )
    }

    const stopForOutputLimit = () => {
      void node.scope.requestStop('output-limit')
    }

    const cancelTimeout = scheduleNodeDeadline(node.remainingResourceMs, () => {
      if (isResolved) return
      stopForOutputLimit()
      // Build partial result from whatever we've collected so far.
      const partial = buildSuccessPayload({
        groupBySymbol,
        stdoutBuf,
        filesWithoutGroups,
        matchesByFile,
        maxFiles,
        truncatedByLimit: true,
        projectRoot,
        searchCwd,
        pattern,
        timedOut: true,
        timeoutSeconds,
      })
      settle(partial)
    })

    const onAbort = () => {
      if (isResolved) return
      const refusal = refusalForSignal(resourceSignal)
      settle({
        ...partialOutput(),
        errorMessage: refusal.cause,
        executionRefusal: refusal,
      })
    }
    const onCallerAbort = () => {
      if (isResolved || !signal) return
      const refusal = refusalForSignal(signal)
      void node.scope.requestStop('owner-cancel')
      settle({
        ...partialOutput(),
        errorMessage: refusal.cause,
        executionRefusal: refusal,
      })
    }
    resourceSignal.addEventListener('abort', onAbort, { once: true })
    signal?.addEventListener('abort', onCallerAbort, { once: true })
    removeAbortListener = () => {
      resourceSignal.removeEventListener('abort', onAbort)
      signal?.removeEventListener('abort', onCallerAbort)
    }
    if (resourceSignal.aborted) onAbort()
    else if (signal?.aborted) onCallerAbort()

    childProcess.stdout?.on('data', (chunk: Buffer | string) => {
      if (isResolved) return
      const chunkStr =
        typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stdoutBuf += chunkStr
      const lines = stdoutBuf.split('\n')
      stdoutBuf = lines.pop() || ''

      if (stdoutBuf.length > MAX_PENDING_STDOUT_LINE_BYTES) {
        stdoutBuf = ''
        // Refuse to keep an unterminated stdout line that grows without bound.
        // Complete lines have already been processed into bounded collections.
        truncatedByLimit = true
        stopForOutputLimit()
        settle(
          buildSuccessPayload({
            groupBySymbol,
            stdoutBuf: '',
            filesWithoutGroups,
            matchesByFile,
            maxFiles,
            truncatedByLimit: true,
            projectRoot,
            searchCwd,
            pattern,
            timedOut: false,
            timeoutSeconds,
          }),
        )
        return
      }

      if (!groupBySymbol) {
        for (const line of lines) {
          const file = line.trim()
          if (!file) continue
          const projectRelativeFile = toProjectRelativeFile(
            projectRoot,
            searchCwd,
            file,
          )
          if (isReadPathBlocked(projectRelativeFile, fileFilter)) continue
          if (seenFilesWithoutGroups.has(projectRelativeFile)) continue
          seenFilesWithoutGroups.add(projectRelativeFile)
          filesWithoutGroups.push(projectRelativeFile)
          if (filesWithoutGroups.length >= maxFiles) {
            truncatedByLimit = true
            stopForOutputLimit()
            settle(
              buildSuccessPayload({
                groupBySymbol,
                stdoutBuf: '',
                filesWithoutGroups,
                matchesByFile,
                maxFiles,
                truncatedByLimit: true,
                projectRoot,
                searchCwd,
                pattern,
                timedOut: false,
                timeoutSeconds,
              }),
            )
            return
          }
        }
        return
      }

      for (const line of lines) {
        if (!line) continue
        let evt: any
        try {
          evt = JSON.parse(line)
        } catch {
          continue
        }
        if (evt.type !== 'match') continue

        const filePath = evt.data.path?.text ?? evt.data.path?.bytes ?? ''
        const lineNumber = evt.data.line_number ?? 0
        if (!filePath || !lineNumber) continue
        if (isReadPathBlocked(filePath, fileFilter)) continue

        let fileMatches = matchesByFile.get(filePath)
        if (!fileMatches) {
          if (matchesByFile.size >= maxFiles) {
            truncatedByLimit = true
            stopForOutputLimit()
            settle(
              buildSuccessPayload({
                groupBySymbol,
                stdoutBuf: '',
                filesWithoutGroups,
                matchesByFile,
                maxFiles,
                truncatedByLimit: true,
                projectRoot,
                searchCwd,
                pattern,
                timedOut: false,
                timeoutSeconds,
              }),
            )
            return
          }
          fileMatches = new Set<number>()
          matchesByFile.set(filePath, fileMatches)
        }
        if (!fileMatches.has(lineNumber)) {
          fileMatches.add(lineNumber)
          totalMatches++
          if (totalMatches >= HARD_MATCH_LIMIT) {
            truncatedByLimit = true
            stopForOutputLimit()
            settle(
              buildSuccessPayload({
                groupBySymbol,
                stdoutBuf: '',
                filesWithoutGroups,
                matchesByFile,
                maxFiles,
                truncatedByLimit: true,
                projectRoot,
                searchCwd,
                pattern,
                timedOut: false,
                timeoutSeconds,
              }),
            )
            return
          }
        }
      }
    })

    childProcess.stderr?.on('data', (chunk: Buffer | string) => {
      if (isResolved) return
      const chunkStr =
        typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (stderrBuf.length < 4_000) {
        stderrBuf += chunkStr.slice(0, 4_000 - stderrBuf.length)
      }
    })

    childProcess.once('close', async (code, signal) => {
      const status = await searchExitStatus(node, code, signal)
      if (isResolved) return
      code = status.exitCode
      // Flush any remaining partial line.
      if (stdoutBuf) {
        const trailing = stdoutBuf
        stdoutBuf = ''
        if (groupBySymbol) {
          for (const line of trailing.split('\n')) {
            if (!line) continue
            try {
              const evt = JSON.parse(line)
              if (evt.type !== 'match') continue
              const filePath = evt.data.path?.text ?? evt.data.path?.bytes ?? ''
              const lineNumber = evt.data.line_number ?? 0
              if (!filePath || !lineNumber) continue
              if (isReadPathBlocked(filePath, fileFilter)) continue
              let fileMatches = matchesByFile.get(filePath)
              if (!fileMatches) {
                if (matchesByFile.size >= maxFiles) {
                  truncatedByLimit = true
                  continue
                }
                fileMatches = new Set<number>()
                matchesByFile.set(filePath, fileMatches)
              }
              if (!fileMatches.has(lineNumber)) {
                fileMatches.add(lineNumber)
                totalMatches++
              }
            } catch {}
          }
        } else {
          const file = trailing.trim()
          if (file) {
            const projectRelativeFile = toProjectRelativeFile(
              projectRoot,
              searchCwd,
              file,
            )
            if (
              !isReadPathBlocked(projectRelativeFile, fileFilter) &&
              !seenFilesWithoutGroups.has(projectRelativeFile)
            ) {
              seenFilesWithoutGroups.add(projectRelativeFile)
              filesWithoutGroups.push(projectRelativeFile)
            }
          }
        }
      }

      const errorMessage = searchExitError(status, stderrBuf)
      settle({
        ...buildSuccessPayload({
          groupBySymbol,
          stdoutBuf,
          filesWithoutGroups,
          matchesByFile,
          maxFiles,
          truncatedByLimit,
          projectRoot,
          searchCwd,
          pattern,
          timedOut: false,
          timeoutSeconds,
        }),
        ...(code !== null ? { exitCode: code } : {}),
        ...(stderrBuf ? { stderr: stderrBuf } : {}),
        ...(errorMessage ? { errorMessage, truncated: true } : {}),
      })
    })

    childProcess.once('error', (error) => {
      if (isResolved) return
      settle({
        errorMessage: `Failed to execute ripgrep: ${error.message}. Vendored ripgrep not found; ensure @openbuff/sdk is up-to-date or set CODEBUFF_RG_PATH.`,
      })
    })
  })
}

function buildSuccessPayload(opts: {
  groupBySymbol: boolean
  stdoutBuf: string
  filesWithoutGroups: string[]
  matchesByFile: Map<string, Set<number>>
  maxFiles: number
  truncatedByLimit: boolean
  projectRoot: string
  searchCwd: string
  pattern: string
  timedOut: boolean
  timeoutSeconds: number
}) {
  const {
    groupBySymbol,
    stdoutBuf,
    filesWithoutGroups,
    matchesByFile,
    maxFiles,
    truncatedByLimit,
    projectRoot,
    searchCwd,
    pattern,
    timedOut,
    timeoutSeconds,
  } = opts

  let files: string[]
  let groups:
    | Array<{ file: string; matchCount: number; symbols: string[] }>
    | undefined

  if (groupBySymbol) {
    const entries = Array.from(matchesByFile.entries()).slice(0, maxFiles)
    files = entries.map(([file]) =>
      toProjectRelativeFile(projectRoot, searchCwd, file),
    )
    groups = entries.map(([file, matchLines]) => ({
      file: toProjectRelativeFile(projectRoot, searchCwd, file),
      matchCount: matchLines.size,
      symbols: extractSymbolsForLines(
        path.resolve(searchCwd, file),
        matchLines,
      ),
    }))
  } else {
    files = filesWithoutGroups.slice(0, maxFiles)
  }

  return {
    files,
    count: files.length,
    ...(truncatedByLimit ? { truncated: true } : {}),
    ...(groups ? { groups } : {}),
    message: buildMessage({
      count: files.length,
      pattern,
      truncated: truncatedByLimit,
      timedOut,
      timeoutSeconds,
    }),
  }
}

function toProjectRelativeFile(
  projectRoot: string,
  searchCwd: string,
  file: string,
): string {
  return path
    .relative(projectRoot, path.resolve(searchCwd, file))
    .split(path.sep)
    .join('/')
}

/** True when `child` is `parent` or a path under it (after both are resolved). */
function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  )
}

/** Prefer a path relative to searchCwd when under it; otherwise absolute. */
function toRgPathArg(searchCwd: string, realPath: string): string {
  if (isPathInside(searchCwd, realPath)) {
    const relative = path.relative(searchCwd, realPath)
    return relative === '' ? '.' : relative
  }
  return realPath
}

export function parseSafeRipgrepFlags(
  flags: string | string[],
  options?: {
    /** Additional flags that take a value (e.g. -A/-B/-C context flags for code_search). */
    extraSwitchesWithValue?: string[]
    /** Additional standalone switches that take no value. */
    extraSwitchesWithoutValue?: string[]
    /** Used to keep recovery guidance accurate for the calling tool. */
    toolName?: 'code_search' | 'find_files_matching_content'
  },
): { flags: string[] } | { errorMessage: string } {
  const initialTokens = Array.isArray(flags)
    ? { ok: true as const, tokens: flags }
    : splitFlagTokens(flags)
  if (!initialTokens.ok) return { errorMessage: initialTokens.errorMessage }

  // Recover a stringified argv array, e.g. a model that JSON.stringify'd its
  // flag list and passed the string "[--type-not, ts]" instead of the array
  // ["--type-not", "ts"]. The plain string tokenizer splits on whitespace only,
  // which yields garbage tokens like "[--type-not," and "ts]" that fail the
  // allowlist even though every underlying flag is safe. Detect the bracket
  // pattern across the token list (first token starts with '[', last ends with
  // ']'), strip the brackets, and re-tokenize on commas and whitespace so the
  // individual flags reach the normal allowlist validation.
  if (
    initialTokens.tokens.length > 0 &&
    initialTokens.tokens[0].startsWith('[') &&
    initialTokens.tokens[initialTokens.tokens.length - 1].endsWith(']')
  ) {
    const joined = initialTokens.tokens.join(' ')
    const inner = joined.slice(1, -1)
    const recovered = inner
      .split(/[\s,]+/)
      .map((token) => token.replace(/^["']|["']$/g, '').trim())
      .filter((token) => token.length > 0)
    if (recovered.length > 0) {
      initialTokens.tokens = recovered
    }
  }

  // Tolerate one accidental quote layer around the whole expression, e.g.
  // flags: "'-t ts -g src/**'". Re-tokenize only when the first pass produced
  // one switch-looking token containing whitespace; normal quoted glob values
  // already produce a separate switch + value pair and are left untouched.
  let tokenList = initialTokens.tokens
  if (
    tokenList.length === 1 &&
    /^-/.test(tokenList[0]) &&
    /\s/.test(tokenList[0])
  ) {
    const reparsed = splitFlagTokens(tokenList[0])
    if (!reparsed.ok) return { errorMessage: reparsed.errorMessage }
    tokenList = reparsed.tokens
  }

  // Expand pure single-dash alpha bundles (e.g. -ni -> -n -i). Do not expand
  // --long forms or value-bearing tokens like -g*.ts.
  tokenList = tokenList.flatMap((token) => {
    if (/^-[a-zA-Z]{2,}$/.test(token)) {
      return [...token.slice(1)].map((char) => `-${char}`)
    }
    return [token]
  })

  const result: string[] = []
  // Keep the shared base allowlist free of output-shape changers such as
  // -v/--invert-match and -c/--count/--count-matches. Those break code_search
  // docs (which reject them) and can poison FFC's -l path parsing when count
  // lines replace bare paths. Callers may still opt in via
  // extraSwitchesWithoutValue if a tool intentionally supports them.
  const switchesWithoutValue = new Set([
    '-i',
    '--ignore-case',
    '-S',
    '--smart-case',
    '-s',
    '--case-sensitive',
    '-w',
    '--word-regexp',
    '-F',
    '--fixed-strings',
    '-U',
    '--multiline',
    '--multiline-dotall',
    ...(options?.extraSwitchesWithoutValue ?? []),
  ])
  const switchesWithValue = new Set([
    '-g',
    '--glob',
    '-t',
    '--type',
    '-T',
    '--type-not',
    ...(options?.extraSwitchesWithValue ?? []),
  ])
  const redundantLineNumberSwitches = new Set(['-n', '--line-number'])

  for (let i = 0; i < tokenList.length; i++) {
    const token = tokenList[i]
    // Both search implementations control their own output mode and add line
    // numbers when needed. Models commonly emit the habitual `rg -n` anyway;
    // treating that exact, harmless duplicate as a no-op avoids rejecting an
    // otherwise valid search without weakening the dangerous-flag allowlist.
    if (redundantLineNumberSwitches.has(token)) {
      continue
    }
    const eqIndex = token.indexOf('=')
    if (eqIndex > 0) {
      const name = token.slice(0, eqIndex)
      const value = token.slice(eqIndex + 1)
      if (!switchesWithValue.has(name)) {
        return unsupportedFlag(token, options?.toolName)
      }
      if (!value) {
        return {
          errorMessage: `Invalid ripgrep flag '${token}': missing value.`,
        }
      }
      result.push(name, value)
      continue
    }

    if (switchesWithoutValue.has(token)) {
      result.push(token)
      continue
    }

    // Support standard ripgrep attached numeric context flags like -A3, -B2, -C5
    // when the corresponding short context flag is allowed.
    const attachedContextMatch = /^(-[ABC])(\d+)$/.exec(token)
    if (attachedContextMatch && switchesWithValue.has(attachedContextMatch[1])) {
      result.push(attachedContextMatch[1], attachedContextMatch[2])
      continue
    }

    if (switchesWithValue.has(token)) {
      const value = tokenList[i + 1]
      if (value === undefined) {
        const isContextFlag =
          token === '-A' ||
          token === '-B' ||
          token === '-C' ||
          token === '--after-context' ||
          token === '--before-context' ||
          token === '--context'
        return {
          errorMessage: isContextFlag
            ? `Invalid ripgrep flag '${token}': missing value. Provide a line count, e.g. '${token} 3'.`
            : `Invalid ripgrep flag '${token}': missing value.`,
        }
      }
      result.push(token, value)
      i++
      continue
    }

    return unsupportedFlag(token, options?.toolName)
  }

  return { flags: result }
}

function unsupportedFlag(
  token: string,
  toolName?: 'code_search' | 'find_files_matching_content',
): { errorMessage: string } {
  const recovery =
    toolName === 'find_files_matching_content'
      ? 'Use code_search only when you need its documented context flags.'
      : 'Use only the documented safe flags; line numbers are already enabled automatically.'
  return {
    errorMessage: `Unsupported ripgrep flag '${token}'. Allowed flags: -i/--ignore-case, -S/--smart-case, -s/--case-sensitive, -w/--word-regexp, -F/--fixed-strings, -U/--multiline, --multiline-dotall, -g/--glob, -t/--type, -T/--type-not. ${recovery}`,
  }
}

function splitFlagTokens(
  flags: string,
): { ok: true; tokens: string[] } | { ok: false; errorMessage: string } {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (let i = 0; i < flags.length; i++) {
    const ch = flags[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }

    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }

    current += ch
  }

  if (quote) {
    return {
      ok: false,
      errorMessage:
        `Invalid ripgrep flags: unterminated ${quote} quote. ` +
        `Close quotes around individual values, or pass argv tokens such as ["-g", "*.ts"]. ` +
        `Do not embed an extra quote pair around the entire flags expression.`,
    }
  }
  if (current) tokens.push(current)
  return { ok: true, tokens }
}

function buildMessage(opts: {
  count: number
  pattern: string
  truncated: boolean
  timedOut: boolean
  timeoutSeconds: number
}): string {
  const parts: string[] = []
  parts.push(
    `Found ${opts.count} unique file(s) matching pattern "${opts.pattern}"`,
  )
  if (opts.truncated) {
    parts.push('(results capped; consider narrowing the pattern or flags)')
  }
  if (opts.timedOut) {
    parts.push(
      `(search timed out after ${opts.timeoutSeconds}s and returned partial results)`,
    )
  }
  return parts.join(' ')
}

/**
 * Heuristic, language-agnostic extraction of the names of top-level
 * declarations that contain the supplied match lines. Designed to be cheap and
 * robust enough for typical source files (JS/TS/Python/Go/Rust). It does NOT
 * try to be a real parser — when no declaration is recognized before a match,
 * the match is dropped from the symbol list (it is still counted in matchCount).
 */
function extractSymbolsForLines(
  absolutePath: string,
  matchLines: Set<number>,
): string[] {
  let content: string
  try {
    const stat = fs.statSync(absolutePath)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES_FOR_SYMBOLS) {
      return []
    }
    content = fs.readFileSync(absolutePath, 'utf8')
  } catch {
    return []
  }

  const lines = content.split('\n')
  // Build a per-line "containing symbol" map by scanning declarations and
  // tracking brace/indent-based scope closes.
  const lineSymbol: (string | undefined)[] = new Array(lines.length + 1)
  const stack: { name: string; openBraces: number }[] = []

  const declRegex =
    /^\s*(?:export\s+(?:default\s+)?(?:async\s+)?)?(?:async\s+)?(?:function\*?|class|interface|type|enum|struct|impl|trait|fn|def)\s+([A-Za-z_$][A-Za-z0-9_$]*)/
  const varDeclRegex =
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:=|:)/
  const methodRegex =
    /^\s*(?:public|private|protected|static|async|override|readonly|\s)*\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\s*\{\s*$/

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1
    const rawLine = lines[i]
    const line = rawLine

    // Close any scopes whose braces have been balanced out.
    let opens = countChar(line, '{')
    let closes = countChar(line, '}')
    // First, recognize a new declaration starting here (so the *current* line
    // is attributed to the new symbol).
    let newSymbol: string | undefined
    const varDeclMatch = stack.length === 0 ? line.match(varDeclRegex) : null
    const methodMatch = stack.length > 0 ? line.match(methodRegex) : null
    const declMatch = line.match(declRegex) || varDeclMatch || methodMatch
    if (declMatch) {
      newSymbol = declMatch[1]
    }

    // Apply closing braces from previous scopes *before* attributing this line
    // when the line starts with a closing brace.
    while (stack.length > 0 && closes > 0 && stack[stack.length - 1]) {
      const top = stack[stack.length - 1]
      if (top.openBraces <= closes) {
        closes -= top.openBraces
        stack.pop()
      } else {
        top.openBraces -= closes
        closes = 0
      }
    }

    if (newSymbol) {
      stack.push({ name: newSymbol, openBraces: opens })
      lineSymbol[lineNo] = topName(stack)
    } else {
      // Distribute remaining open braces to the current scope (if any).
      if (stack.length > 0 && opens > 0) {
        stack[stack.length - 1].openBraces += opens
      }
      lineSymbol[lineNo] = topName(stack)
    }
  }

  const symbols = new Set<string>()
  for (const ln of matchLines) {
    const name = lineSymbol[ln]
    if (name) symbols.add(name)
  }
  return Array.from(symbols)
}

function topName(
  stack: { name: string; openBraces: number }[],
): string | undefined {
  return stack.length > 0 ? stack[stack.length - 1].name : undefined
}

function countChar(s: string, ch: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    if (s[i] === ch) n++
  }
  return n
}
