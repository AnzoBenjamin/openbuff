import { useLayoutEffect, useRef, useState } from 'react'

import { useWorkspaceChrome } from '../components/workspace/workspace-chrome'
import { useChatStore } from '../state/chat-store'
import { useOutputReaderStore } from '../state/output-reader-store'
import { usePermissionsStore } from '../state/permissions-store'
import { subscribeWorkspaceNavigationShortcuts } from '../utils/settings'
import { loadWorkspaceKeymap, subscribeWorkspaceKeymap } from '../utils/workspace-keymap-settings'
import { matchWorkspaceKey, WORKSPACE_COMMANDS, workspaceKeyStroke, type WorkspaceCommandId, type WorkspaceKeymap } from '../utils/workspace-command-keymap'
import type { KeyEvent } from '@opentui/core'

const CHORD_TIMEOUT = 950
const defaultStarters = new Set<string>(Object.values(WORKSPACE_COMMANDS).map(item => item.defaultKey).filter(key => key !== 'off'))

/** Bare-Chat navigation only. A printable key belongs to the composer unless it completes a valid prefix. */
export function useWorkspaceKeyRouter(scope: string) {
  const { t } = useWorkspaceChrome()
  const [bindings, setBindings] = useState(loadWorkspaceKeymap)
  const map = useRef(bindings)
  const [hint, setHint] = useState<string>()
  const pending = useRef<{ prefix: string; expires: number; timer: ReturnType<typeof setTimeout> } | undefined>(undefined)
  const cancel = () => {
    if (!pending.current) return
    clearTimeout(pending.current.timer); pending.current = undefined; setHint(undefined)
  }
  useLayoutEffect(() => {
    setHint(undefined)
    const update = (next: WorkspaceKeymap) => { cancel(); map.current = next; setBindings(next) }
    update(loadWorkspaceKeymap())
    const stops = [
      subscribeWorkspaceKeymap(update), subscribeWorkspaceNavigationShortcuts(() => update(loadWorkspaceKeymap())),
      useChatStore.subscribe(state => {
        if (state.askUserState || state.sessionRestore || state.inputMode !== 'default') cancel()
      }),
      usePermissionsStore.subscribe(state => { if (state.isOpen) cancel() }),
      useOutputReaderStore.subscribe(state => { if (state.request) cancel() }),
    ]
    return () => { if (pending.current) clearTimeout(pending.current.timer); pending.current = undefined; stops.forEach(stop => stop()) }
  }, [scope])
  const dispatch = (event: KeyEvent, active: () => boolean, open: (id: WorkspaceCommandId) => void): boolean => {
    if (!active() || event.defaultPrevented) { cancel(); return false }
    if (pending.current && performance.now() >= pending.current.expires) cancel()
    if (pending.current && event.name === 'escape' && !event.ctrl && !event.meta && !event.option && !event.shift) { cancel(); return true }
    const stroke = workspaceKeyStroke(event)
    const old = pending.current?.prefix
    cancel()
    if (!stroke) return false
    let match = matchWorkspaceKey(map.current, stroke, old)
    if (old && match.kind === 'none') match = matchWorkspaceKey(map.current, stroke)
    if (match.kind === 'prefix') {
      pending.current = { prefix: match.prefix, expires: performance.now() + CHORD_TIMEOUT, timer: setTimeout(cancel, CHORD_TIMEOUT) }
      setHint(t('{0} … finish shortcut or Esc', match.prefix.toUpperCase()))
      return true
    }
    if (match.kind === 'dispatch') {
      if (active()) open(match.id)
      return true // Do not leak a matched printable suffix to the composer.
    }
    // Suppress old bare-Chat fallbacks after remapping or disabling a default.
    return defaultStarters.has(stroke)
  }
  return { bindings, hint, cancel, dispatch }
}
