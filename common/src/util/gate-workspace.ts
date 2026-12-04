import { createHash } from 'node:crypto'
import fs, { type BigIntStats } from 'node:fs'
import path from 'node:path'

import { isMandatorySensitiveReadPath } from './sensitive-paths'

import type { GateLineRange } from './gate-line-spans'

export type GateFileObservation =
  | { kind: 'file'; digest: string; byteLength: number }
  | { kind: 'absent' }
  | { kind: 'unavailable'; reason: 'unsupported' | 'protected' | 'unsafe-path' | 'changed' | 'read-failed' | 'too-large' | 'cancelled' }

export const CHECK_SELECTED_TESTS = 'openbuff_check_selected_tests'

/** Internal generator operation. Inputs identify evidence, never executable or argv. */
export type GateSelectedTestCase = { criterionId: string; path: string; name: string }
export type GateSelectedTestsInput = {
  packageRoot: string
  files: Array<{ path: string; marker: string }>
  cases: GateSelectedTestCase[]
}
export type GateSelectedTestsResult =
  | { status: 'inconclusive' | 'refused' | 'failed'; reason: string }
  | {
      status: 'passed'
      receiptId: string
      cwd: string
      runner: 'bun-junit'
      argv: string[]
      executed: number
      skipped: number
      cases: Array<GateSelectedTestCase & { assertions: number }>
      routingBasis: Array<{ path: string; marker: string }>
      files: GateSelectedTestsInput['files']
    }

/**
 * What changed in a file since a specialist approved exactly `priorMarker`.
 * `regions` are current-document line ranges around every change, already
 * expanded by the requested context and merged; `patch` is a compact unified
 * diff of the change itself. `declarationChanged` is set when a changed line
 * (on either side) looks like a declaration, export or import, where the
 * effect can reach code outside the changed lines.
 */
export type GateChangeDelta =
  | {
      status: 'changed'
      marker: string
      totalLines: number
      changedLines: number
      declarationChanged: boolean
      regions: GateLineRange[]
      patch: string
      patchTruncated: boolean
    }
  | {
      status: 'unchanged' | 'unavailable'
      reason: string
    }

/** Host-owned runtime capability, never part of a model or restored template input. */
export type GateWorkspace = Readonly<{
  identity: string
  observe(path: string): GateFileObservation
  matchesCheckout(canonicalRoot: string): boolean
  observeComparisonBasis?(): string | undefined
  checkSelectedTests?(input: unknown, signal: AbortSignal): Promise<GateSelectedTestsResult>
  /** Live receipts belong to this host/run, not restored session JSON. */
  hasSelectedTestsReceipt?(evidence: GateSelectedTestsResult): boolean
  /** Digest of the input admitted by the host, including a supplied content override. */
  requestFingerprint?: string
  /** Input authority other than the prompt; a bare Continue may keep specialist review work. */
  specialistContinuationContext?: string
  /** Host-captured validation policy and non-prompt authority for delivery-only reuse. */
  deliveryContinuationContext?: string
  /** Complete, host-observed source inputs for a joined direct reviewer, or unavailable for opaque discovery. */
  childReviewDependencies?(input: { agentId: string; agentType: string }): Readonly<Record<string, string>> | undefined
  /** Verify a direct child's completed native read against the gate's snapshot marker. */
  hasChildRead?(input: {
    agentId: string
    agentType: string
    path: string
    marker: string
  }): boolean
  /**
   * Retain the exact current bytes of a file a specialist just approved, for
   * the rest of this run only (never session state), so a later re-review can
   * be limited to what changed. False when the bytes no longer match
   * `marker`, are not text, or exceed the retention bounds.
   */
  retainReviewedContent?(path: string, marker: string): boolean
  /** Changes in the current bytes since retained `priorMarker` bytes. */
  describeChangesSince?(input: {
    path: string
    priorMarker: string
    contextLines: number
    maxPatchChars: number
  }): GateChangeDelta
  /**
   * Verify a direct child's completed native reads of the exact current bytes
   * (`marker`) covered every line in `lines`; a whole-file read also counts.
   */
  hasChildReadLines?(input: {
    agentId: string
    agentType: string
    path: string
    marker: string
    lines: readonly GateLineRange[]
  }): boolean
}>

/** Text of a file approved for review: never exposed to agent code. */
export type GateReviewedText =
  | { kind: 'file'; digest: string; byteLength: number; text: string }
  | GateFileObservation

/** Host-side capture result; `readReviewedText` stays with the host. */
export type CapturedGateWorkspace = GateWorkspace & {
  readReviewedText(path: string): GateReviewedText
}

const MAX_GATE_FILE_BYTES = 128 * 1024 * 1024
const MAX_COMPARISON_TEXT_BYTES = 4 * 1024 * 1024
/** Reviewed text is retained in memory per run; keep each file modest. */
const MAX_REVIEWED_TEXT_BYTES = 1024 * 1024
const procFd = (fd: number) => `/proc/self/fd/${fd}`
const unavailable = (reason: Extract<GateFileObservation, { kind: 'unavailable' }>['reason']): GateFileObservation => ({ kind: 'unavailable', reason })
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameGeneration = (a: BigIntStats, b: BigIntStats) =>
  sameIdentity(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size && a.mode === b.mode

/** Capture the admitted physical worktree once; do not recapture after replacement. */
export function captureGateWorkspace(projectRoot: string, signal?: AbortSignal): CapturedGateWorkspace | undefined {
  if (!path.isAbsolute(projectRoot) || process.platform !== 'linux' ||
      !fs.existsSync('/proc/self/fd') || !fs.constants.O_NOFOLLOW ||
      !fs.constants.O_DIRECTORY || !fs.constants.O_NONBLOCK) return undefined
  let root: string
  let initial: BigIntStats
  try {
    root = fs.realpathSync(projectRoot)
    initial = fs.lstatSync(root, { bigint: true })
    if (!initial.isDirectory()) return undefined
  } catch {
    return undefined
  }
  const identity = createHash('sha256')
    .update(JSON.stringify([root, String(initial.dev), String(initial.ino)]))
    .digest('hex')
  const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  const dirFlags = readFlags | fs.constants.O_DIRECTORY

  type CapturedFile = GateReviewedText
  // 'comparison' reads fixed git metadata (no sensitive-path refusal);
  // 'reviewed' reads a review target's text and keeps every refusal.
  type ObserveMode = 'digest' | 'comparison' | 'reviewed'
  function observe(relativePath: string, mode: ObserveMode = 'digest'): CapturedFile {
      const captureComparisonText = mode !== 'digest'
      if (signal?.aborted) return unavailable('cancelled')
      const parts = relativePath.split('/')
      if (/[\\:\x00-\x1f\x7f]/.test(relativePath) ||
          parts.some(part => !part || part === '.' || part === '..')) return unavailable('unsafe-path')
        if (mode !== 'comparison' && (isMandatorySensitiveReadPath(relativePath) ||
          isMandatorySensitiveReadPath(path.join(root, relativePath)))) return unavailable('protected')
      const held: Array<{ fd: number; entry: string; absolute: string; stat: BigIntStats }> = []
      const open = (entry: string, absolute: string, flags: number) => {
        const fd = fs.openSync(entry, flags)
        try {
          const stat = fs.fstatSync(fd, { bigint: true })
          const target = { fd, entry, absolute, stat }
          held.push(target)
          return target
        } catch (error) {
          fs.closeSync(fd)
          throw error
        }
      }
      const attached = () => held.every(target => {
        const current = fs.lstatSync(target.entry, { bigint: true })
        return fs.realpathSync(procFd(target.fd)) === target.absolute &&
          (target.stat.isDirectory()
            ? current.isDirectory() && sameIdentity(target.stat, current)
            : current.isFile() && current.nlink === 1n && sameGeneration(target.stat, current))
      })
      try {
        let current = open(root, root, dirFlags)
        if (!sameIdentity(current.stat, initial)) return unavailable('changed')
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i]!
          try {
            current = open(path.join(procFd(current.fd), part), path.join(current.absolute, part),
              i < parts.length - 1 ? dirFlags : readFlags)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              return attached() ? { kind: 'absent' } : unavailable('changed')
            }
            return unavailable('unsafe-path')
          }
        }
        if (!current.stat.isFile() || current.stat.nlink !== 1n) return unavailable('unsafe-path')
        const sizeLimit = mode === 'comparison'
          ? MAX_COMPARISON_TEXT_BYTES
          : mode === 'reviewed' ? MAX_REVIEWED_TEXT_BYTES : MAX_GATE_FILE_BYTES
        if (current.stat.size > BigInt(sizeLimit)) return unavailable('too-large')
        if (!attached()) return unavailable('changed')
        const length = Number(current.stat.size)
        const bytes = Buffer.allocUnsafe(64 * 1024)
        const hash = createHash('sha256')
        const content = captureComparisonText ? Buffer.alloc(length) : undefined
        let position = 0
        while (position < length) {
          if (signal?.aborted) return unavailable('cancelled')
          const count = fs.readSync(current.fd, bytes, 0, Math.min(bytes.length, length - position), position)
          if (count < 1) return unavailable('changed')
          hash.update(bytes.subarray(0, count))
          if (content) bytes.copy(content, position, 0, count)
          position += count
        }
        if (fs.readSync(current.fd, bytes, 0, 1, position) !== 0 || !attached() ||
            !sameGeneration(current.stat, fs.fstatSync(current.fd, { bigint: true }))) return unavailable('changed')
        const digest = hash.digest('hex')
        // Reviewed text keeps a leading BOM so line byte offsets match the
        // raw document `read_files` reports.
        return content
          ? { kind: 'file', digest, byteLength: length, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: mode === 'reviewed' }).decode(content) }
          : { kind: 'file', digest, byteLength: length }
      } catch {
        return unavailable('read-failed')
      } finally {
        for (const target of held.reverse()) {
          try { fs.closeSync(target.fd) } catch { /* Refused or settled observation. */ }
        }
      }
  }

  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
  const readHead = (): string | undefined => {
    const head = observe('.git/HEAD', 'comparison')
    if (head.kind !== 'file' || !('text' in head)) return undefined
    const value = head.text.trim()
    if (oid.test(value)) return value
    const ref = value.match(/^ref: (refs\/heads\/[a-zA-Z0-9._/-]+)$/)?.[1]
    if (!ref || ref.split('/').some(part => !part || part === '.' || part === '..')) return undefined
    const loose = observe(`.git/${ref}`, 'comparison')
    if (loose.kind === 'file' && 'text' in loose) return oid.test(loose.text.trim()) ? loose.text.trim() : undefined
    if (loose.kind !== 'absent') return undefined
    const packed = observe('.git/packed-refs', 'comparison')
    if (packed.kind === 'absent') return 'unborn'
    if (packed.kind !== 'file' || !('text' in packed)) return undefined
    const matches = packed.text.split('\n').flatMap(line => {
      const separator = line.indexOf(' ')
      return separator > 0 && line.slice(separator + 1) === ref ? [line.slice(0, separator)] : []
    })
    if (!matches.length) return 'unborn'
    return matches.length === 1 && oid.test(matches[0]!) ? matches[0] : undefined
  }

  return Object.freeze({
    identity,
    matchesCheckout(canonicalRoot: string) {
      if (signal?.aborted || canonicalRoot !== root) return false
      try {
        const current = fs.lstatSync(root, { bigint: true })
        return current.isDirectory() && sameIdentity(current, initial) && fs.realpathSync(root) === root
      } catch {
        return false
      }
    },
    observe: (file: string) => observe(file),
    readReviewedText: (file: string) => observe(file, 'reviewed'),
    // Only fixed HEAD/ref metadata is read here, never config or worktree
    // gitdir redirects. Repeat to catch a concurrent reference replacement.
    observeComparisonBasis() {
      const first = readHead()
      return first && first === readHead() ? first : undefined
    },
  })
}
