import type { PendingTextAttachment } from '../types/store'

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

/** Capture selected bytes with enough provenance to make queued context auditable. */
export function createWorkspaceSelectionAttachment(
  selection: WorkspaceSourceSelection,
  id: string,
): PendingTextAttachment | undefined {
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

  if (new TextEncoder().encode(content).byteLength > MAX_WORKSPACE_SELECTION_BYTES)
    return undefined

  return {
    kind: 'text',
    id,
    content,
    preview: `${selection.path}:${selection.startLine}-${selection.endLine}`,
    charCount: content.length,
  }
}
