import { useKeyboard } from '@opentui/react'
import { useLayoutEffect, useRef, useState } from 'react'

import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'
import { MultilineInput } from '../multiline-input'
import { useTerminalLayout } from '../../hooks/use-terminal-layout'
import { useTheme } from '../../hooks/use-theme'
import { useChatStore } from '../../state/chat-store'
import { usePermissionsStore } from '../../state/permissions-store'
import { createTextPasteHandler } from '../../utils/strings'
import { sliceTextCells } from '../../utils/text-boundaries'
import { nextWorkboardItem, sameWorkboardItem, selectWorkboardItems, type WorkboardFilter, type WorkboardItem } from '../../workspace/workboard'

type Props = {
  title: string
  rows: readonly WorkboardItem[]
  pins: readonly string[]
  sourceNotice?: string
  suspended?: boolean
  isInputActive?(): boolean
  onOpen(item: WorkboardItem, stillCurrent: () => boolean, next: boolean): Promise<boolean> | boolean
  onDestination?(item: WorkboardItem): boolean
  onPin?(key: string): Promise<void>
  onRefresh(): void
  onChanges?(): void
  onPreferences?(): void
  onDock?(): void
  worktrees?: readonly { scope: string; label: string }[]
  onClose(): void
}

const filters = [
  ['attention', 'Attention'], ['all', 'All'], ['pinned', 'Pinned'], ['running', 'Running'], ['recent', 'Recent'],
] as const satisfies ReadonlyArray<readonly [WorkboardFilter, string]>
const badge = { live: 'live', 'last-seen': 'last seen', retained: 'retained', unavailable: 'unavailable' }

/** A board is a read projection. Sticky selection is separate from a busy, exact inspection. */
export function WorkspaceWorkboardScreen(props: Props) {
  const theme = useTheme()
  const { t, separator, selected: marker, marked } = useWorkspaceChrome()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const cells = Math.max(1, terminalWidth - 2)
  const wide = cells >= 105 && terminalHeight >= 22
  const listWidth = wide ? Math.max(49, Math.floor(cells * .59)) : cells
  const detailWidth = Math.max(1, cells - listWidth - 3)
  const latest = useRef(props); latest.current = props
  const active = () => !latest.current.suspended && latest.current.isInputActive?.() !== false
  const [view, renderView] = useState<{ filter: WorkboardFilter; query: string; selected?: string; search: boolean; scope?: string }>({ filter: 'attention', query: '', search: false })
  const state = useRef(view)
  const change = (patch: Partial<typeof view>) => { state.current = { ...state.current, ...patch }; renderView(state.current) }
  const [input, setInput] = useState({ text: '', cursorPosition: 0 })
  const [notice, setNotice] = useState('')
  const pending = useRef<symbol | undefined>(undefined)
  const disarm = () => { pending.current = undefined }
  useLayoutEffect(() => {
    if (props.suspended) disarm()
    return () => { if (props.suspended) disarm() }
  }, [props.suspended])
  useLayoutEffect(() => {
    const close = [
      useChatStore.subscribe(value => { if (value.askUserState || value.sessionRestore) disarm() }),
      usePermissionsStore.subscribe(value => { if (value.isOpen) disarm() }),
    ]
    return () => { disarm(); close.forEach(unsubscribe => unsubscribe()) }
  }, [])

  const matchingScope = (rows: readonly WorkboardItem[], scope?: string) => scope === undefined ? rows : rows.filter(row => row.scope === scope)
  const filtered = selectWorkboardItems(matchingScope(props.rows, view.scope), view.filter, view.query, props.pins)
  const row = filtered.find(item => item.key === view.selected)
  const index = filtered.indexOf(row!)
  const page = Math.max(1, Math.min(47, terminalHeight - (wide ? 7 : 9)))
  const start = Math.max(0, Math.min(index - Math.floor(page / 2), filtered.length - page))
  const next = nextWorkboardItem(props.rows)
  const visible = () => selectWorkboardItems(matchingScope(latest.current.rows, state.current.scope), state.current.filter, state.current.query, latest.current.pins)
  const cycleScope = () => {
    if (!available()) return
    const choices = [undefined, ...(latest.current.worktrees ?? []).map(item => item.scope)]
    change({ scope: choices[(choices.indexOf(state.current.scope) + 1) % choices.length] })
    setNotice('')
  }
  const selected = () => visible().find(item => item.key === state.current.selected)
  const available = () => active() && !state.current.search && !pending.current
  const pick = (item: WorkboardItem) => {
    if (!available() || !sameWorkboardItem(item, visible().find(value => value.key === item.key))) return
    change({ selected: item.key }); setNotice('')
  }
  const reach = (filter: WorkboardFilter) => { if (available()) { change({ filter }); setNotice('') } }
  const beginSearch = () => {
    if (!available()) return
    setInput({ text: state.current.query, cursorPosition: state.current.query.length })
    change({ search: true })
  }
  const updateInput = (value: typeof input) => { if (active()) setInput({ text: value.text.slice(0, 160), cursorPosition: Math.min(value.cursorPosition, 160) }) }
  const inspect = async (attention: boolean) => {
    if (!available()) return
    const target = attention ? nextWorkboardItem(latest.current.rows) : selected()
    if (!target) { setNotice(attention ? 'No unseen actionable item in these observations.' : 'Choose an exact item first.'); return }
    if (attention) change({ selected: target.key, query: '', filter: 'attention', scope: undefined })
    const token = pending.current = Symbol()
    const stillCurrent = () => pending.current === token && active() && state.current.selected === target.key &&
      sameWorkboardItem(target, latest.current.rows.find(item => item.key === target.key)) &&
      (!attention || sameWorkboardItem(target, nextWorkboardItem(latest.current.rows)))
    setNotice('Checking exact evidence…')
    try {
      const opened = await latest.current.onOpen(target, stillCurrent, attention)
      if (pending.current === token) setNotice(opened ? '' : 'This observation changed or is unavailable. Choose an item again.')
    } catch { if (pending.current === token) setNotice('Could not inspect this exact item.') }
    finally { if (pending.current === token) disarm() }
  }
  const pin = async () => {
    if (!available() || !latest.current.onPin) return
    const exact = selected()
    if (!exact) { setNotice('Choose an exact item to pin.'); return }
    const token = pending.current = Symbol()
    try {
      await latest.current.onPin(exact.key)
      if (pending.current === token && active()) setNotice('Pins updated in this profile.')
    } catch { if (pending.current === token && active()) setNotice('Pin change refused; refresh and try again.') }
    finally { if (pending.current === token) disarm() }
  }
  const navigate = () => {
    if (!available()) return
    const exact = selected()
    if (!exact || !latest.current.onDestination?.(exact)) setNotice('No exact destination is available for this observation.')
  }
  const move = (key: string) => {
    const rows = visible(), current = rows.findIndex(item => item.key === state.current.selected)
    const step = key.startsWith('page') ? page : 1
    const position = key === 'home' ? 0 : key === 'end' ? rows.length - 1 : current < 0 ? 0 : current + (key.endsWith('up') ? -step : step)
    const item = rows[Math.max(0, Math.min(rows.length - 1, position))]
    if (item) pick(item)
  }
  useKeyboard(event => {
    if (!active() || event.defaultPrevented || event.ctrl || event.meta || event.option || state.current.search) return
    const key = event.name
    if (key === 'escape') { disarm(); latest.current.onClose() }
    else if (!available()) return
    else if (key === '/' && !event.shift) beginSearch()
    else if (key === 'return' || key === 'enter') void inspect(false)
    else if (key === 't') void inspect(true)
    else if (key === 'o' && latest.current.onDestination) navigate()
    else if (key === 'p' && latest.current.onPin) void pin()
    else if (key === 'r') { latest.current.onRefresh(); setNotice('Refreshing scoped observations…') }
    else if (key === 'c' && latest.current.onChanges) latest.current.onChanges()
    else if (key === 's' && latest.current.onPreferences) latest.current.onPreferences()
    else if (key === 'd' && latest.current.onDock) latest.current.onDock()
    else if (key === 'w' && latest.current.worktrees?.length) cycleScope()
    else if (/^[1-5]$/.test(key)) reach(filters[Number(key) - 1]![0])
    else if (['up', 'down', 'pageup', 'pagedown', 'home', 'end'].includes(key)) move(key)
    else return
    event.preventDefault(); event.stopPropagation()
  })
  const fit = (value: string, width = cells) => sliceTextCells(value.replace(/[\p{Cc}\p{Cf}]/gu, ' '), 0, Math.max(1, width))
  const label = (value: string, width = cells, emphasis = false) => <text height={1} flexShrink={0} wrapMode="none" fg={emphasis ? theme.primary : theme.muted}>{fit(value, width)}</text>
  const action = (name: string, fn: () => void) => <Button focusable={false} isInputActive={available} onClick={fn}>{label(name, cells, true)}</Button>
  const sourceName = (item: WorkboardItem) => (props.worktrees?.length ?? 0) > 1 ? props.worktrees?.find(root => root.scope === item.scope)?.label : undefined
  const heading = next ? `${t('T Next needs me')}${separator}${sourceName(next) ? sourceName(next) + separator : ''}${t(next.source)}: ${next.title}` : t('Next needs me · none in admitted observations')

  return <box width="100%" height="100%" paddingX={1} flexDirection="column" overflow="hidden" backgroundColor={theme.background}>
    {label(t('Workboard') + separator + props.title, cells, true)}
    {next ? action(heading, () => { void inspect(true) }) : label(heading)}
    <box height={1} flexShrink={0} flexDirection="row" gap={2} overflow="hidden">
      {filters.map(([filter, title], i) => <Button key={filter} focusable={false} isInputActive={available} onClick={() => reach(filter)}>
        <text fg={filter === view.filter ? theme.primary : theme.muted} wrapMode="none">{`${i + 1} ${filter === view.filter ? '[' + t(title) + ']' : t(title)}`}</text>
      </Button>)}
    </box>
    {view.search ? <MultilineInput value={input.text} cursorPosition={input.cursorPosition} minHeight={1} maxHeight={1}
      placeholder={t('Filter workboard (title, state, source)…')} focused={active()} isInputActive={active}
      onChange={updateInput} onPaste={createTextPasteHandler(input.text, input.cursorPosition, updateInput)}
      onSubmit={value => { if (active()) change({ query: (value ?? input).text, search: false }) }}
      onKeyIntercept={key => { if (key.name !== 'escape' || !active()) return false; change({ search: false }); return true }} />
      : label(`${t('/ Filter')}${view.query ? `: ${view.query}` : ''}${separator}${t('{0} results', filtered.length)}${props.sourceNotice ? separator + props.sourceNotice : ''}`)}
    <box flexDirection="row" flexGrow={1} flexBasis={0} minHeight={0} gap={2} overflow="hidden">
      <box flexDirection="column" width={listWidth} minHeight={0} overflow="hidden">
        {!filtered.length && label(t('No results in this tab.'), listWidth)}
        {filtered.slice(start, start + page).map(item => <Button key={item.key} focusable={false} isInputActive={available} onClick={() => pick(item)} height={1}>
          <text fg={row?.key === item.key ? theme.primary : theme.foreground} wrapMode="none">{fit(`${row?.key === item.key ? marker : ' '} ${props.pins.includes(item.key) ? marked + ' ' : ''}${sourceName(item) ? sourceName(item) + separator : ''}${t(item.source)}${separator}${item.title}${separator}${t(item.status)}${item.freshness === 'last-seen' ? ` (${t('last seen')})` : ''}`, listWidth)}</text>
        </Button>)}
      </box>
      {wide && <box flexDirection="column" width={detailWidth} overflow="hidden" paddingX={1} backgroundColor={theme.surface}>
        {label(row ? row.title : t('Select a row'), detailWidth - 2, true)}
        {row && <>{label([t(row.source), t(row.status), t(badge[row.freshness])].join(separator), detailWidth - 2)}
          {row.detail && <text fg={theme.foreground} wrapMode="word" maxHeight={7}>{row.detail}</text>}
          {row.inspected && label(t('Inspected here · outcome unchanged'), detailWidth - 2)}
          {label(t('Inspecting does not accept, resolve or start work.'), detailWidth - 2)}</>}
      </box>}
    </box>
    {!wide && label(row ? `${t(row.status)}${separator}${t(badge[row.freshness])}${row.inspected ? separator + t('inspected here') : ''}` : t('↑↓ Select · Enter Inspect'))}
    {label(t(notice || 'Moving through the board never launches work.'))}
    <box height={1} flexShrink={0} flexDirection="row" gap={2} overflow="hidden">
      {action(t('Enter Inspect'), () => { void inspect(false) })}{props.onPin && action(t('P Pin/unpin'), () => { void pin() })}
      {action(t('R Refresh'), () => { props.onRefresh(); setNotice('Refreshing scoped observations…') })}
      {action(t('Esc Back'), props.onClose)}
    </box>
    <box height={1} flexShrink={0} flexDirection="row" gap={2} overflow="hidden">
      {row?.target.kind === 'session' && props.onDestination && action(t('O Open exact target'), navigate)}
      {props.onChanges && action(t('C Changes'), props.onChanges)}{props.onPreferences && action(t('S Preferences'), props.onPreferences)}
      {props.onDock && action(t('D Dock'), props.onDock)}
      {!!props.worktrees?.length && action(view.scope ? `W ${props.worktrees.find(root => root.scope === view.scope)?.label ?? t('Unavailable')}` : t('W All scopes'), cycleScope)}
    </box>
  </box>
}
