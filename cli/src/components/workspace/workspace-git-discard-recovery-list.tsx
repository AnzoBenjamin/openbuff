import { useKeyboard } from '@opentui/react'
import React, { useEffect, useRef, useState } from 'react'

import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { WorkspaceGitDiscardPort, WorkspaceGitDiscardRecoveryList } from '../../workspace/workspace-git-discard'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'

type Record = Extract<WorkspaceGitDiscardRecoveryList, { kind: 'available' }>['records'][number]

/** Select an exact private receipt; Enter only opens a separate restore preview. */
export function WorkspaceGitDiscardRecoveryList({ port, width, height, active, onSelect, onClose }: {
  port: WorkspaceGitDiscardPort; width: number; height: number
  active(): boolean; onSelect(id: string): void; onClose(): void
}) {
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const theme = useTheme()
  const live = useRef({ active, onSelect, onClose }); live.current = { active, onSelect, onClose }
  const request = useRef<AbortController | undefined>(undefined)
  const list = useRef<readonly Record[]>([])
  const selected = useRef<string | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string>()
  const [records, setRecords] = useState<readonly Record[]>([])
  const [notice, setNotice] = useState(t('Loading private discard recovery records…'))
  const page = Math.max(1, height - 8)
  const choose = (id?: string) => { selected.current = id; setSelectedId(id) }
  async function load() {
    if (!live.current.active() || request.current) return
    const controller = new AbortController()
    request.current = controller
    setNotice(t('Loading private discard recovery records…'))
    try {
      const response = await port.listRecovery(controller.signal)
      if (request.current !== controller || controller.signal.aborted) return
      if (response.kind !== 'available') {
        list.current = []; setRecords([]); setNotice(response.notice); return
      }
      list.current = response.records; setRecords(response.records)
      if (selected.current === undefined && response.records[0]) choose(response.records[0].id)
      setNotice(response.records.length ? '' : t('No retained discard recovery records.'))
    } catch (cause) {
      if (request.current === controller && !controller.signal.aborted) {
        list.current = []; setRecords([]); setNotice(cause instanceof Error ? cause.message : String(cause))
      }
    } finally { if (request.current === controller) request.current = undefined }
  }
  useEffect(() => {
    void load()
    return () => { request.current?.abort(); request.current = undefined }
  }, [port])
  const review = () => {
    if (!live.current.active() || request.current) return
    const record = list.current.find(item => item.id === selected.current)
    if (!record) { setNotice('Select a recovery record first.'); return }
    if (record.kind !== 'confirmed') { setNotice('No verified discard postimage. Automatic restore is unavailable for this record.'); return }
    live.current.onSelect(record.id)
  }
  useKeyboard(event => {
    if (!live.current.active() || event.defaultPrevented || event.ctrl || event.meta || event.option) return
    if (event.name === 'escape') live.current.onClose()
    else if (event.name === 'r') void load()
    else if (event.name === 'enter' || event.name === 'return') review()
    else if (['up', 'down', 'pageup', 'pagedown'].includes(event.name) && list.current.length && !request.current) {
      const i = list.current.findIndex(record => record.id === selected.current)
      const delta = (event.name === 'up' || event.name === 'pageup' ? -1 : 1) * (event.name.startsWith('page') ? page : 1)
      choose(list.current[Math.max(0, Math.min(list.current.length - 1, i < 0 ? 0 : i + delta))]?.id)
    } else return
    event.preventDefault()
  })
  const fit = (text: string) => sliceTextCells(cleanActivityText(text).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' '), 0, Math.max(1, width - 2))
  const index = records.findIndex(record => record.id === selectedId)
  const start = Math.max(0, Math.min(index - Math.floor(page / 2), records.length - page))
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text fg={theme.primary}>{t('Discard recovery · private records')}</text>
    <text fg={theme.muted} wrapMode="none">{fit(t('↑↓ Select · Enter Preview restore · R Refresh · Esc Back'))}</text>
    <text fg={theme.muted} wrapMode="none">{fit(t('Restore requires the original verified postimage; nothing is replayed.'))}</text>
    {!!notice && <text fg={theme.warning} wrapMode="word">{fit(notice)}</text>}
    {records.slice(start, start + page).map(record => <text key={record.id} fg={record.id === selectedId ? theme.primary : theme.foreground} wrapMode="none"
      onMouseDown={() => { if (live.current.active() && !request.current) choose(record.id) }}>
      {fit(`${record.id === selectedId ? marker : ' '} ${t(record.kind === 'confirmed' ? 'Verified' : 'Unconfirmed')}${separator}${record.path}${separator}${record.id}`)}
    </text>)}
    <Button focusable={false} onClick={review}><text fg={theme.link}>{t('Preview selected restore')}</text></Button>
  </box>
}
