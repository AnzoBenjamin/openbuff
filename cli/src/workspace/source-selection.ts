import { createHash } from 'node:crypto'
import path from 'node:path'

import type { PendingTextAttachment, WorkspaceReviewAttachmentProvenance } from '../types/store'

export interface WorkspaceSourceSelection {
  root: string
  path: string
  kind: 'files' | 'changes'
  startLine: number
  endLine: number
  revision?: string
  truncated: boolean
  text: string
}

export const MAX_WORKSPACE_SELECTION_BYTES = 32 * 1024
export const workspaceReviewNoteIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const digestContent = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex')

export type WorkspaceReviewSelectionRef = Omit<WorkspaceReviewAttachmentProvenance, 'contentDigest'>

export function verifiedWorkspaceReviewProvenance(attachment: PendingTextAttachment, root: string) {
  const provenance = attachment.reviewProvenance
  if (!provenance || !workspaceReviewNoteIdPattern.test(provenance.noteId) ||
    !provenance.revision || provenance.revision.length > 1024 || provenance.root !== root ||
    Buffer.byteLength(attachment.content) > MAX_WORKSPACE_SELECTION_BYTES ||
    provenance.contentDigest !== digestContent(attachment.content)) return undefined
  return provenance
}

/** Capture selected bytes. A saved review reference is host-only, not prompt metadata. */
export function createWorkspaceSelectionAttachment(
  selection: WorkspaceSourceSelection,
  id: string,
  review?: WorkspaceReviewSelectionRef,
): PendingTextAttachment | undefined {
  const root = review && path.resolve(review.root)
  if (review && (!workspaceReviewNoteIdPattern.test(review.noteId) ||
    !review.revision || review.revision.length > 1024 || review.revision !== selection.revision ||
    !path.isAbsolute(review.root) || root !== path.resolve(selection.root) ||
    selection.kind !== 'changes' || selection.truncated)) return undefined
  const content = [
    'Selected workspace context · captured read-only source',
    `Project: ${selection.root}`,
    `Path: ${selection.path}`,
    `${selection.kind === 'changes' ? 'Diff lines' : 'Lines'}: ${selection.startLine}–${selection.endLine}`,
    ...(selection.revision ? [`Capture revision: ${selection.revision}`] : []),
    ...(selection.truncated
      ? ['Capture note: the underlying preview was bounded; more source may exist.']
      : []),
    '',
    selection.text,
  ].join('\n')

  if (Buffer.byteLength(content) > MAX_WORKSPACE_SELECTION_BYTES) return undefined

  const attachment: PendingTextAttachment = {
    kind: 'text',
    id,
    content,
    preview: `${selection.path}:${selection.startLine}-${selection.endLine}`,
    charCount: content.length,
    ...(review && root && { reviewProvenance: Object.freeze({
      noteId: review.noteId, revision: review.revision, root, contentDigest: digestContent(content),
    }) }),
  }
  // Queue and composer share immutable saved bytes; their snapshots retain this object.
  return review ? Object.freeze(attachment) : attachment
}
