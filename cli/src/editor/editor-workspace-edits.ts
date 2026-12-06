import { EditorBuffer, type EditorEdit, type PreparedEditorEdits } from './editor-buffer'
import type { EditorTrackedState } from './editor-lifecycle'

/** Keep this document slot live until apply: clear/replace buffer on close or
 * replacement, and set readOnly when edit authority changes. Edits and versions
 * are copied at staging; changing those cannot rewrite an existing preview. */
export type WorkspaceEditDocument = {
  path: string
  buffer: EditorBuffer | null | undefined
  readOnly?: boolean
  expectedVersion: number
  edits: readonly EditorEdit[]
}
export type WorkspaceEditSlot = { buffer: EditorBuffer | null | undefined; readOnly?: boolean }
/** Resolve against the live registry at apply, not a copied tab/slot object. */
export type WorkspaceEditSlotSource = { get(path: string): WorkspaceEditSlot | undefined }
export type WorkspaceEditPreview = Readonly<{
  path: string
  buffer: EditorBuffer
  expectedVersion: number
  before: string
  after: string
}>
export type PreparedWorkspaceEdits = Readonly<{
  documents: readonly WorkspaceEditPreview[]
  isCurrent(): boolean
  /** Optional synchronous write-ahead journal: a throw prevents every commit. */
  apply(journal?: (snapshots: readonly EditorTrackedState[]) => void): boolean
}>

const MAX_DOCUMENTS = 32
const MAX_PROPOSAL_BYTES = 1024 * 1024
const MAX_PATH_BYTES = 4096
const RANGE_BYTES = 16 // Two numeric UTF-16 offsets, including empty replacements.
const encoder = new TextEncoder()
// Use the actual buffer implementation; per-instance overrides must not insert
// user callbacks between the final guards and the commits.
const prepareBufferEdits = EditorBuffer.prototype.prepareEdits
const snapshotBuffer = EditorBuffer.prototype.snapshot

/** Stage a bounded in-memory proposal, or refuse without mutation. Paths are
 * exact opaque buffer identities, bounded to 4096 UTF-8 bytes; no disk paths are
 * resolved and no files are read or written. The proposal budget charges UTF-8
 * replacement bytes plus 16 bytes per range, across at most 32 unique buffers.
 * Apply preflights every live slot and every staged buffer, then synchronously
 * commits with no await or user callbacks. Undo remains local to each buffer.
 */
export function prepareWorkspaceEdits(
  input: readonly WorkspaceEditDocument[],
  slots?: WorkspaceEditSlotSource,
): PreparedWorkspaceEdits | undefined {
  if (!Array.isArray(input) || !input.length || input.length > MAX_DOCUMENTS) return undefined
  const paths = new Set<string>()
  const buffers = new Set<EditorBuffer>()
  const staged: { source: WorkspaceEditDocument; plan: PreparedEditorEdits }[] = []
  let bytes = 0
  for (const source of input) {
    if (!source) return undefined
    const { path, buffer, readOnly, expectedVersion, edits } = source
    if (typeof path !== 'string' || !path || path.includes('\0') ||
      path.length > MAX_PATH_BYTES || encoder.encode(path).byteLength > MAX_PATH_BYTES ||
      paths.has(path) || !(buffer instanceof EditorBuffer) || buffers.has(buffer) ||
      (readOnly !== undefined && readOnly !== false) ||
      !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
      !Array.isArray(edits) || !edits.length ||
      edits.length > Math.floor((MAX_PROPOSAL_BYTES - bytes) / RANGE_BYTES)) return undefined
    paths.add(path)
    buffers.add(buffer)
    const copied: EditorEdit[] = []
    for (const edit of edits) {
      if (!edit) return undefined
      const { start, end, text } = edit
      if (typeof text !== 'string' || text.length > MAX_PROPOSAL_BYTES - bytes - RANGE_BYTES) return undefined
      bytes += RANGE_BYTES + encoder.encode(text).byteLength
      if (bytes > MAX_PROPOSAL_BYTES) return undefined
      copied.push({ start, end, text })
    }
    const plan = prepareBufferEdits.call(buffer, copied, expectedVersion)
    if (!plan || plan.path !== path) return undefined
    staged.push({ source, plan })
  }
  const documents = Object.freeze(staged.map(({ plan }) => Object.freeze({
    path: plan.path, buffer: plan.buffer, expectedVersion: plan.expectedVersion,
    before: plan.before, after: plan.after,
  })))
  const isCurrent = () => {
    // Slot reads can belong to caller objects: complete ALL of them before the
    // final private revision checks, so even getters cannot invalidate a buffer
    // after its final guard and cause a partial application.
    for (const { source, plan } of staged) {
      if (source.path !== plan.path || source.buffer !== plan.buffer ||
        (source.readOnly !== undefined && source.readOnly !== false)) return false
      if (slots) {
        const live = slots.get(plan.path)
        if (!live || live.buffer !== plan.buffer ||
          (live.readOnly !== undefined && live.readOnly !== false)) return false
      }
    }
    for (const { plan } of staged) if (!plan.isCurrent()) return false
    return true
  }
  return Object.freeze({
    documents, isCurrent,
    apply: journal => {
      const snapshots = journal && staged.map(({ plan }) => {
        const { path, baseHash, baseText } = snapshotBuffer.call(plan.buffer)
        const text = plan.after
        return { path, baseHash, baseText, text, version: plan.expectedVersion + 1, dirty: text !== baseText }
      })
      if (!isCurrent()) return false
      if (snapshots) journal!(snapshots)
      // Distinct buffers, private immutable plans, synchronous assignment-only
      // commits. The journal port is synchronous I/O only: no editor callbacks.
      for (const { plan } of staged) plan.commit()
      return true
    },
  })
}
