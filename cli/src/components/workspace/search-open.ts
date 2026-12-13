import { createHash } from 'node:crypto'

import { EditorBuffer } from '../../editor/editor-buffer'
import { observeEditorSnapshot, type EditorTabs } from '../../editor/editor-tabs'
import { createWorkspaceDocument, WorkspaceDocumentStaleError, type WorkspaceDocumentWindow } from '../../workspace/workspace-document'
import { sameWorkspaceMutationBasis, type WorkspaceFilesPort, type WorkspaceFileSnapshot } from '../../workspace/workspace-files'
import { workspacePathInScope } from '../../workspace/workspace-scope'
import { assertWorkspaceSearchSnapshot, searchBufferOwner, type WorkspaceSearchMatch } from '../../workspace/workspace-search'

export interface SearchOpen {
  match: WorkspaceSearchMatch
  file: WorkspaceFileSnapshot
  window?: WorkspaceDocumentWindow
}

function validateTarget(tabs: EditorTabs, { match, file, window }: SearchOpen) {
  const tab = tabs.entries.get(match.path)
  const state = tab?.buffer.snapshot()
  if (match.source === 'buffer') {
    if (!tab || tab.limited || !state?.dirty || state.version !== match.version ||
      searchBufferOwner(tab.buffer.textView) !== match.owner || (match.line ?? 1) > tab.buffer.lineCount) throw new WorkspaceDocumentStaleError()
    return
  }
  assertWorkspaceSearchSnapshot(match, file)
  if (state?.dirty || state?.mutationBasis && file.mutationBasis && !sameWorkspaceMutationBasis(state.mutationBasis, file.mutationBasis)) {
    throw new WorkspaceDocumentStaleError()
  }
  if (match.line && !window && match.line > (file.text.match(/\r\n|\r|\n/g)?.length ?? 0) + 1) throw new WorkspaceDocumentStaleError()
}

/** Resolve all I/O while search still owns focus. Failed or cancelled reads
 * cannot replace the current preview or commit a history entry. */
export async function prepareSearchOpen(files: WorkspaceFilesPort, tabs: EditorTabs, match: WorkspaceSearchMatch, signal: AbortSignal): Promise<SearchOpen> {
  signal.throwIfAborted()
  if (!await workspacePathInScope(files, match.path, signal)) throw new WorkspaceDocumentStaleError()
  signal.throwIfAborted()
  const file = match.source === 'buffer' ? tabs.entries.get(match.path)?.snapshot : await files.readFile(match.path, signal)
  signal.throwIfAborted()
  if (!file) throw new WorkspaceDocumentStaleError()
  const target: SearchOpen = { match, file }
  if (match.source === 'disk' && match.line && file.truncated && files.readRange) {
    assertWorkspaceSearchSnapshot(match, file)
    const document = createWorkspaceDocument(files, match.path, { cleanChunkBudgetBytes: 0 })
    try {
      const window = await document.readWindow({ startLine: match.line, version: file.fileVersion }, signal)
      if (window.path !== match.path || window.version !== file.fileVersion) throw new WorkspaceDocumentStaleError()
      target.window = window
    } finally { document.dispose() }
  }
  signal.throwIfAborted()
  validateTarget(tabs, target)
  return target
}

/** Recheck the live slot at the editor's actual activation boundary. Never
 * observe the retained base as fresh disk: it would clear a pending conflict. */
export function activateSearchOpen(tabs: EditorTabs, target: SearchOpen) {
  const { file, match, window } = target
  validateTarget(tabs, target)
  const { tab, reason } = tabs.open(file)
  if (!tab) throw new Error(reason)
  if (window) {
    tab.buffer = new EditorBuffer({ path: match.path, text: window.text, baseHash: createHash('sha256').update(window.text).digest('hex') })
    tab.snapshot = { ...file, text: window.text, revision: `range:${window.version}:${window.offset}` }
    tab.startLine = window.startLine
    tab.nextOffset = window.nextOffset
    tab.scroll = 0
    tab.limited = true
    tab.observedConflict = undefined
  } else if (match.source !== 'buffer') {
    if (observeEditorSnapshot(tab, file) === 'conflict') throw new WorkspaceDocumentStaleError()
    if (tab.limited && match.line) tab.scroll = match.line - 1
  }
}
