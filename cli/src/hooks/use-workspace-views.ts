import { useEffect, useMemo, useRef, useState } from 'react'
import { join } from 'node:path'
import { worktreeScope } from '@openbuff/sdk'
import { EditorTabs } from '../editor/editor-tabs'
import type { EditorLifecycle } from '../editor/editor-lifecycle'
import type { createEditorPersistence } from '../editor/editor-persistence'
import type { WorkspaceViewRow } from '../editor/editor-recovery-queue'
import { getCurrentChatId, getProjectRoot } from '../project-files'
import { useChatStore } from '../state/chat-store'
import { getConfigDir } from '../utils/auth'
import { getAttachTarget } from '../utils/codebuff-client'
import type { WorkspaceDraftTarget } from '../utils/workspace-navigation'
import { activeWorkspaceHost } from '../commands/workspace-session'
import { createWorkspaceLifecycleStore } from '../workspace/workspace-lifecycle'
import { captureWorkspaceView, decodeWorkspaceView, restoreWorkspaceTabs, type WorkspaceView } from '../workspace/workspace-view'
import type { WorkspaceFilesPort } from '../workspace/workspace-files'
import { useEvent } from './use-event'

type Options = {
  root: string
  profile: string
  scope?: string
  chatId: string
  files?: WorkspaceFilesPort
  editor?: { persistence: ReturnType<typeof createEditorPersistence>; lifecycle: EditorLifecycle }
  target?: WorkspaceDraftTarget
  route: string
  viaWorkspace: boolean
  blocked: boolean
  onDirty(path: string, dirty: boolean): void
  onRestore(route: WorkspaceView['route']): void
  notify(message: string): void
}

export function viewTarget(view: WorkspaceView, row: WorkspaceViewRow): WorkspaceDraftTarget {
  return { scope: view.scope, chatId: view.chatId, view: { id: row.id, revision: row.revision, savedChat: view.savedChat } }
}

/** Chat owns one set of tabs. Changing views never creates another editor or
 * starts a language server, terminal or agent. The destination chat must have
 * completed its normal restoration before any private draft is installed. */
export function useWorkspaceViews(options: Options) {
  const { editor, files, scope, profile, root, chatId, target, route, blocked } = options
  const session = useMemo(() => ({ tabs: new EditorTabs(), route: 'chat' as WorkspaceView['route'],
    restored: false, own: undefined as WorkspaceViewRow | undefined, pending: false }), [editor, scope, profile, chatId])
  const [epoch, redraw] = useState(0)
  const [issue, setIssue] = useState<string>()
  const valid = () => !!editor && !!scope && !getAttachTarget() && getProjectRoot() === root &&
    getConfigDir() === profile && getCurrentChatId() === chatId && worktreeScope(root) === scope
  const current = useEvent(() => session)
  const save = useEvent((forced = false) => {
    const state = useChatStore.getState()
    if (!editor || !scope || !valid() || state.sessionRestore || state.inputMode !== 'default' || session.pending)
      throw new Error('Workspace changed or still loading.')
    const empty = !state.inputValue && !state.pendingAttachments.length && !session.tabs.entries.size
    if (empty && !forced && !activeWorkspaceHost()) {
      if (session.own) editor.persistence.discardWorkspaceView(session.own)
      session.own = undefined
      setIssue(undefined)
      return
    }
    const view = captureWorkspaceView({ root, scope, chatId, savedChat: !!state.runState,
      route: session.route, tabs: session.tabs, draft: {
        input: { text: state.inputValue, cursorPosition: state.cursorPosition, lastEditDueToNav: state.lastEditDueToNav },
        attachments: state.pendingAttachments,
      } })
    const row = editor.persistence.saveWorkspaceView(view)
    session.own = row
    const host = activeWorkspaceHost()
    if (host) {
      const store = createWorkspaceLifecycleStore(join(profile, 'state', 'workspace-sessions'))
      store.checkpointHost(host.name, host.generation, root, {
        activeRoute: view.route, openTabs: view.tabs.map(tab => tab.path), activeTab: view.activeTab, dockOpen: route === 'dock',
      }, view.tabs.flatMap(tab => tab.dirtyId ? [tab.dirtyId] : []))
    }
    setIssue(undefined)
    return viewTarget(view, row)
  })
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancel = () => { clearTimeout(timer.current); timer.current = undefined }
  const schedule = useEvent(() => {
    if (!editor || !scope || blocked || session.pending) return
    cancel()
    timer.current = setTimeout(() => {
      timer.current = undefined
      if (current() !== session || !editor.persistence.capabilities.recovery) return
      try { save() } catch { setIssue('View could not be saved. Check draft contents and recovery limits in F7.') }
    }, 350)
    timer.current.unref?.()
  })
  useEffect(() => {
    if (!editor || !scope || !files || blocked || session.restored || !target?.view ||
      scope !== target.scope || chatId !== target.chatId || useChatStore.getState().sessionRestore) return
    const controller = new AbortController()
    const initial = useChatStore.getState()
    const fresh = () => {
      const live = useChatStore.getState()
      return !controller.signal.aborted && current() === session && valid() && !live.sessionRestore &&
        !live.inputValue && !live.pendingAttachments.length && live.inputRevision === initial.inputRevision &&
        !live.isChainInProgress && !live.askUserState && live.inputMode === 'default' && !session.tabs.entries.size
    }
    session.pending = true
    void (async () => {
      await editor.lifecycle.ready
      if (!fresh()) throw new Error()
      const exact = () => editor.persistence.listWorkspaceViews().find(row =>
        row.id === target.view!.id && row.revision === target.view!.revision)
      const row = exact()
      if (!row) throw new Error()
      const view = decodeWorkspaceView(row.content, root)
      if (view.chatId !== chatId || view.savedChat !== target.view!.savedChat) throw new Error()
      const restored = await restoreWorkspaceTabs(view, files, await editor.lifecycle.listRecovery(), controller.signal)
      if (!fresh() || !exact()) throw new Error()
      const dirty = [...restored.tabs.entries.values()].map(tab => tab.buffer.snapshot()).filter(state => state.dirty)
      // Only the process holding the departure reference can move the old
      // writer's rows. A manual restore (or incomplete read) keeps the original.
      if (target.dockReturn && !restored.unavailable) {
        session.own = editor.persistence.returnWorkspaceView(row, dirty)
      } else if (dirty.length) editor.lifecycle.journalBatch(dirty)
      if (dirty.length) {
        editor.lifecycle.adoptBatch(dirty)
        for (const state of dirty) options.onDirty(state.path, true)
      }
      session.tabs = restored.tabs
      session.restored = true
      session.pending = false
      useChatStore.getState().setInputValue(view.draft.input, view.draft.attachments)
      redraw(n => n + 1)
      options.onRestore(view.route)
      if (restored.unavailable) options.notify(`Restored view with ${restored.unavailable} unavailable tab(s). Check editor recovery.`)
    })().catch(() => {
      if (controller.signal.aborted) return
      session.restored = true
      session.pending = false
      options.notify('View recovery interrupted or unavailable. The original is retained in F7.')
    })
    return () => { controller.abort(); session.pending = false }
  }, [editor, scope, files, target, chatId, blocked, profile, root, session])

  useEffect(() => {
    if (!editor || !scope || blocked) return
    let active = true
    const tabs = session.tabs
    tabs.onViewChange = schedule
    const unsubscribe = useChatStore.subscribe((state, previous) => {
      if (state.inputRevision !== previous.inputRevision || state.pendingAttachments !== previous.pendingAttachments) schedule()
    })
    void editor.lifecycle.ready.then(() => { if (active && (useChatStore.getState().inputValue || tabs.entries.size || activeWorkspaceHost())) schedule() }).catch(() => {})
    return () => { active = false; unsubscribe(); tabs.onViewChange = undefined; cancel() }
  }, [editor, scope, blocked, epoch, session, schedule])
  useEffect(() => {
    if (route === 'chat' || route === 'files' || route === 'changes' || (route === 'workboard' && !options.viaWorkspace)) session.route = route
    if (route !== 'views' && (session.own || useChatStore.getState().inputValue || useChatStore.getState().pendingAttachments.length || session.tabs.entries.size || activeWorkspaceHost())) schedule()
  }, [route, schedule, session, options.viaWorkspace])
  return { tabs: session.tabs, epoch, issue, checkpoint: () => { cancel(); return save(true)! } }
}
