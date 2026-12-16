import { createHash } from 'node:crypto'
import { worktreeScope } from '@openbuff/sdk'
import { z } from 'zod/v4'
import { EditorTabs, observeEditorSnapshot, savedEditorSnapshot } from '../editor/editor-tabs'
import { canPersistWorkspaceText, parseWorkspaceAttachments } from './workspace-attachment-codec'
import { readWorkspaceLineWindow } from './workspace-lines'
import type { WorkspaceFilesPort } from './workspace-files'
import type { WorkspaceDraft } from '../utils/workspace-navigation'
import type { EditorRecoverySnapshot } from '../editor/editor-persistence'

const integer = z.number().int().nonnegative().safe()
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const relative = z.string().min(1).max(4096).refine(value => !value.includes('\\') && !value.includes('\0') &&
  !/^[A-Za-z]:/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'))
const schema = z.strictObject({
  version: z.literal(1), scope: hash, chatId: z.string().min(1).max(256).regex(/^[^/\\:\x00-\x1f]+$/).refine(id => id === id.trim() && !['.', '..'].includes(id)),
  savedChat: z.boolean(), at: integer, route: z.enum(['chat', 'files', 'changes', 'workboard']),
  draft: z.strictObject({
    input: z.strictObject({ text: z.string().max(262144).refine(canPersistWorkspaceText), cursorPosition: integer, lastEditDueToNav: z.boolean() }),
    attachments: z.array(z.unknown()).max(64),
  }),
  tabs: z.array(z.strictObject({ path: relative, pinned: z.boolean(), line: integer.min(1), wrap: z.boolean().optional(),
    revision: z.string().max(2048), selection: z.strictObject({ anchor: integer, head: integer }), dirtyId: hash.optional(),
  })).max(32),
  activeTab: relative.optional(),
  split: z.strictObject({
    direction: z.enum(['horizontal', 'vertical']),
    ratio: z.number().positive().max(100),
    secondary: relative,
    line: integer,
    secondFocused: z.boolean().optional(),
    wrap: z.boolean().optional(),
    horizontal: integer.optional(),
  }).optional(),
})
export type WorkspaceView = Omit<z.infer<typeof schema>, 'draft'> & { draft: WorkspaceDraft }

// A pointer identifies the exact recovery bytes, including the saved base. Never
// guess between two drafts for the same path or resurrect a discarded record.
function draftId(state: EditorRecoverySnapshot) {
  return createHash('sha256').update(JSON.stringify([state.path, state.baseHash, state.version, state.text])).digest('hex')
}

function validate(input: unknown, root: string): WorkspaceView {
  const view = schema.parse(input)
  if (worktreeScope(root) !== view.scope || view.draft.input.cursorPosition > view.draft.input.text.length ||
    new Set(view.tabs.map(tab => tab.path)).size !== view.tabs.length) throw new Error('Workspace view scope or coordinates changed.')
  return { ...view, draft: { input: view.draft.input, attachments: parseWorkspaceAttachments(view.draft.attachments, root) } }
}

export function decodeWorkspaceView(content: string, root: string) {
  return validate(JSON.parse(content), root)
}

export function captureWorkspaceView({ root, tabs, ...input }: Pick<WorkspaceView, 'scope' | 'chatId' | 'draft' | 'route' | 'savedChat'> & {
  root: string; tabs: EditorTabs
}) {
  return validate({ ...input, at: Date.now(), version: 1,
    activeTab: tabs.activePath && tabs.entries.has(tabs.activePath) ? tabs.activePath : undefined,
    split: tabs.layout,
    tabs: [...tabs.entries].map(([path, tab]) => {
      const state = tab.buffer.snapshot()
      return { path, pinned: tab.pinned, line: tab.startLine + tab.scroll, wrap: tab.wrap,
        selection: state.selections[0], revision: tab.snapshot.revision, dirtyId: state.dirty ? draftId(state) : undefined }
    }),
  }, root)
}

/** Build a detached set of tabs. Only its live owner may install it after all
 * reads finish. No terminal, command, or mutation capability is deserialized. */
export async function restoreWorkspaceTabs(view: WorkspaceView, files: WorkspaceFilesPort, drafts: readonly EditorRecoverySnapshot[], signal?: AbortSignal) {
  const records = new Map(drafts.map(draft => [draftId(draft), draft]))
  const tabs = new EditorTabs()
  let unavailable = 0
  for (const item of view.tabs) {
    signal?.throwIfAborted()
    const draft = item.dirtyId && records.get(item.dirtyId)
    if (item.dirtyId && (!draft || draft.path !== item.path)) { unavailable++; continue }
    try {
      const disk = await files.readFile(item.path, signal).catch(error => {
        if (!draft || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return undefined
      })
      const snapshot = draft ? savedEditorSnapshot(item.path, draft.baseText, draft.baseHash) : disk!
      if (snapshot.path !== item.path) throw new Error('Unexpected tab path.')
      const tab = tabs.open(snapshot).tab!
      if (draft) {
        tab.buffer.restore(draft)
        if (disk) observeEditorSnapshot(tab, disk)
      } else if (tab.limited && disk?.kind === 'text' && item.line > 1) {
        const window = await readWorkspaceLineWindow(files, item.path, item.line, signal)
        if (window.version !== disk.fileVersion) throw new Error('Source changed during restore.')
        tabs.close(item.path)
        const ranged = tabs.open({ ...disk, text: window.text, revision: `range:${window.version}:${window.offset}` }).tab!
        ranged.startLine = window.startLine
        ranged.nextOffset = window.nextOffset
      }
      const restored = tabs.entries.get(item.path)!
      restored.wrap = item.wrap
      restored.scroll = Math.min(restored.buffer.lineCount - 1, Math.max(0, item.line - restored.startLine))
      if (draft || restored.snapshot.revision === item.revision) restored.buffer.setSelections([item.selection])
    } catch {
      signal?.throwIfAborted()
      tabs.close(item.path)
      unavailable++
    }
  }
  for (const item of view.tabs) {
    const tab = tabs.entries.get(item.path)
    if (tab) tab.pinned = !!item.dirtyId || item.pinned
  }
  if (view.split && tabs.entries.has(view.split.secondary)) tabs.layout = view.split
  tabs.activePath = view.activeTab && tabs.entries.has(view.activeTab) ? view.activeTab : undefined
  return { tabs, unavailable }
}
