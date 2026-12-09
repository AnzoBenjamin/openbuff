import type { EditorBuffer } from './editor-buffer'
import type { EditorTextStore } from './editor-text-store'

export type EditorSelection = { anchor: number; head: number }
export type EditorEdit = { start: number; end: number; text: string }
export type PreparedEditorEdits = Readonly<{
  buffer: EditorBuffer
  path: string
  expectedVersion: number
  before: string
  after: string
  isCurrent(): boolean
  commit(): boolean
}>
export type EditorTransaction = {
  forward: EditorEdit[]
  inverse: EditorEdit[]
  beforeSelections: EditorSelection[]
  afterSelections: EditorSelection[]
  bytes: number
  beforeStore: EditorTextStore
  afterStore: EditorTextStore
}
export const TEXT_LIMIT = 1024 * 1024
export const HISTORY_LIMIT = 8 * 1024 * 1024
export const TRANSACTION_LIMIT = 100

/** Stage a new branch without touching live undo/redo. Keep the longest
 * contiguous suffix that leaves room for the incoming undo transaction. */
export function prepareUndoHistory(
  past: readonly EditorTransaction[], edit: Omit<EditorTransaction, 'bytes' | 'inverse'>,
): EditorTransaction[] | undefined {
  // Roots share unchanged chunks. Charge both changed spans in UTF-16 bytes
  // and both selection snapshots (two offsets per selection).
  const bytes = 2 * edit.forward.reduce((sum, { start, end, text }) => sum + (end - start) + text.length, 0) +
    16 * (edit.beforeSelections.length + edit.afterSelections.length)
  if (bytes > HISTORY_LIMIT) return undefined
  let first = past.length, remaining = HISTORY_LIMIT - bytes
  const earliest = Math.max(0, past.length - (TRANSACTION_LIMIT - 1))
  while (first > earliest && past[first - 1]!.bytes <= remaining) {
    first--
    remaining -= past[first]!.bytes
  }

  let delta = 0
  const inverse = edit.forward.map(({ start, end, text }) => {
    const postStart = start + delta
    delta += text.length - (end - start)
    return { start: postStart, end: postStart + text.length, text: edit.beforeStore.slice(start, end) }
  })
  const retained = past.slice(first)
  retained.push({ ...edit, inverse, bytes })
  return retained
}

const encoder = new TextEncoder()
export const size = (text: string) => encoder.encode(text).byteLength
export const validText = (text: string) => {
  if (typeof text !== 'string' || text.length > TEXT_LIMIT || size(text) > TEXT_LIMIT) return false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (c >= 0xdc00 && c <= 0xdfff) return false
  }
  return true
}
