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
