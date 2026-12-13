import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'

import { useWorkspaceChrome } from './workspace/workspace-chrome'
import { Button } from './button'
import { useTheme } from '../hooks/use-theme'
import { useChatStore } from '../state/chat-store'
import { useOutputReaderStore } from '../state/output-reader-store'
import { usePermissionsStore } from '../state/permissions-store'
import { cleanActivityText } from '../utils/agent-activity'
import { sliceTextCells } from '../utils/text-boundaries'
import { inspectWorkspaceAttention, nextWorkspaceAttention, projectWorkspaceAttention, type WorkspaceAttentionSource } from '../utils/workspace-attention'

import type { OutputDocument } from '../utils/output-document'

export type WorkspaceAttentionProps = {
  scope: string
  source: WorkspaceAttentionSource
  /** Only completions opened from this control in this scoped Chat mount. */
  viewed: Set<string>
  open(document: OutputDocument): void
}

export function useWorkspaceNextAttention(input: WorkspaceAttentionProps | undefined, active: () => boolean, suspended: boolean, width: number) {
  const theme = useTheme()
  const { t, separator } = useWorkspaceChrome()
  const { scope, source } = input ?? {}
  const { snapshot, canObserve, canLink, error } = source ?? {}
  const items = useMemo(() => scope && snapshot ? projectWorkspaceAttention(scope, { snapshot, canObserve: !!canObserve, canLink: !!canLink, error }) : [],
    [scope, snapshot, canObserve, canLink, error])
  const item = input && nextWorkspaceAttention(items, input.viewed)
  const pending = useRef<symbol | undefined>(undefined)
  const [notice, setNotice] = useState('')
  useLayoutEffect(() => {
    setNotice('')
    return () => { pending.current = undefined }
  }, [scope, item?.key, suspended])
  useLayoutEffect(() => {
    if (!item || suspended) return
    // A decision/reader can arrive AND leave before React paints. It still ends the old jump.
    const disarm = () => {
      if (pending.current) { pending.current = undefined; setNotice('') }
    }
    const stops = [
      useChatStore.subscribe(state => { if (state.askUserState || state.sessionRestore) disarm() }),
      usePermissionsStore.subscribe(state => { if (state.isOpen) disarm() }),
      useOutputReaderStore.subscribe(state => { if (state.request) disarm() }),
    ]
    return () => stops.forEach(stop => stop())
  }, [item?.key, suspended])

  const inspect = async () => {
    if (!input || !item || !active() || pending.current) return
    const request = pending.current = Symbol()
    setNotice('Checking the exact assignment…')
    const opened = await inspectWorkspaceAttention({ ...input, item, isCurrent: () => pending.current === request && active() })
    if (pending.current !== request) return
    pending.current = undefined
    setNotice(!opened && active() ? 'Assignment changed or unavailable. Press T to retry.' : '')
  }
  const empty = !snapshot || !canObserve || error ? 'Live assignment list unavailable'
    : !snapshot.tasks ? 'Host does not report assignments'
    : !canLink ? 'Observer only · no new assignment results' : 'No new assignment results or waiting offers'
  const text = item ? `${t('T Next needs me')}${separator}${notice ? t(notice) : `${t(item.kind === 'offer' ? 'Offer' : 'Result')}: ${item.task.title}`}` : t('Next needs me') + separator + t(empty)
  const line = <text fg={item ? theme.link : theme.muted} wrapMode="none">{sliceTextCells(cleanActivityText(text).replace(/[\p{Cf}\s]+/gu, ' '), 0, Math.max(1, width - 2))}</text>
  // A mouse-down on a vanished target cannot arm its replacement's mouse-up.
  const control = !input ? null : item ? <Button key={item.key} height={1} focusable={false} isInputActive={active} onClick={inspect}>{line}</Button> : line
  return { control, inspect: item ? inspect : undefined, checking: () => !!pending.current }
}
