import { decodeGit, PREVIEW_BYTES } from './workspace-git-observe'

import type { WorkspaceDiffSnapshot, WorkspaceGitObject, WorkspaceGitWorktreeBasis } from './workspace-git'

const TEXT_LIMIT = 2 * 1024 * 1024
const LINE_LIMIT = 50_000
const CONTEXT = 3
const EMPTY = Buffer.alloc(0)

/** Render a bounded, read-only unified replacement from captured raw bytes, never from a live Git diff. */
export function combinedPatch(path: string, before: WorkspaceGitObject | null, oldBytes: Buffer | undefined,
  worktree: WorkspaceGitWorktreeBasis, newBytes: Buffer | undefined): WorkspaceDiffSnapshot {
  const old = oldBytes ?? EMPTY
  const next = newBytes ?? EMPTY
  const afterMode = 'mode' in worktree ? worktree.mode : undefined
  const name = (prefix: string) => /[\s"\\\x00-\x1f\x7f]/.test(path) ? JSON.stringify(`${prefix}/${path}`) : `${prefix}/${path}`
  const a = name('a'), b = name('b')
  const pieces: Buffer[] = []
  let left = PREVIEW_BYTES
  let truncated = false
  const append = (value: string) => {
    if (truncated) return
    const bytes = Buffer.from(value)
    pieces.push(bytes.subarray(0, left))
    truncated = bytes.length > left
    left -= Math.min(left, bytes.length)
  }
  const result = (notice?: string): WorkspaceDiffSnapshot => ({
    text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(pieces), { stream: truncated }),
    truncated,
    ...(truncated ? { notice: 'Combined diff truncated at 128 KiB.' } : notice ? { notice } : {}),
  })
  append(`diff --git ${a} ${b}\n`)
  if (!before) append(`new file mode ${afterMode}\n`)
  else if (!afterMode) append(`deleted file mode ${before.mode}\n`)
  else if (before.mode !== afterMode) append(`old mode ${before.mode}\nnew mode ${afterMode}\n`)
  if (old.equals(next)) return result()
  if (old.length > TEXT_LIMIT || next.length > TEXT_LIMIT)
    return result('Combined text preview requires files of at most 2 MiB.')
  const oldText = old.includes(0) ? undefined : decodeGit(old)
  const newText = next.includes(0) ? undefined : decodeGit(next)
  if (oldText === undefined || newText === undefined) return result('Binary or non-UTF-8 change; Combined text preview unavailable.')
  const lines = (value: string) => value.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const prior = lines(oldText), current = lines(newText)
  if (prior.length > LINE_LIMIT || current.length > LINE_LIMIT)
    return result('Combined text preview requires files of at most 50,000 lines.')
  let start = 0, oldEnd = prior.length, newEnd = current.length
  while (start < oldEnd && start < newEnd && prior[start] === current[start]) start++
  while (start < oldEnd && start < newEnd && prior[oldEnd - 1] === current[newEnd - 1]) { oldEnd--; newEnd-- }
  const offset = Math.max(0, start - CONTEXT)
  const tail = Math.min(prior.length - oldEnd, CONTEXT)
  const range = (count: number) => `${offset + (count ? 1 : 0)},${count}`
  const line = (prefix: string, value: string) => append(`${prefix}${value}${value.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'}`)
  append(`--- ${before ? a : '/dev/null'}\n+++ ${afterMode ? b : '/dev/null'}\n`)
  append(`@@ -${range(oldEnd + tail - offset)} +${range(newEnd + tail - offset)} @@\n`)
  for (let i = offset; i < start && !truncated; i++) line(' ', prior[i]!)
  for (let i = start; i < oldEnd && !truncated; i++) line('-', prior[i]!)
  for (let i = start; i < newEnd && !truncated; i++) line('+', current[i]!)
  for (let i = oldEnd; i < oldEnd + tail && !truncated; i++) line(' ', prior[i]!)
  // This is a valid single replacement, not a minimal edit script. Say when
  // shared inner lines have been grouped into its old and new blocks.
  if (!truncated && oldEnd - start > 1 && newEnd - start > 1) {
    const oldLines = new Set(prior.slice(start, oldEnd))
    if (current.slice(start, newEnd).some(value => oldLines.has(value)))
      return result('Combined preview groups the changed region into one replacement block.')
  }
  return result()
}
