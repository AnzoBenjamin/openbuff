import React, { useContext, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'

import type { EditorSelection } from '../../editor/editor-buffer'
import type { EditorTab, EditorTabs } from '../../editor/editor-tabs'
import { TerminalViewport } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells } from '../../utils/text-boundaries'
import { createMarkdownPalette } from '../../utils/theme-system'
import { EditorSourceView } from './editor-source-view'
import { useWorkspaceChrome } from './workspace-chrome'
import { MaximizeWorkspaceContent } from './workspace-shell'

import type { WorkspaceAction } from './workspace-actions'

type Layout = NonNullable<EditorTabs['layout']>
type Mode = 'files' | 'changes'
type Focus = 'list' | 'detail'
interface View {
  tab: EditorTab
  line: number
  wrap: boolean
  horizontal: number
  character: number
  find: string
  range?: { anchor: number; line: number }
  selections?: EditorSelection[]
  generation: WeakRef<EditorTab['buffer']['textView']>
  caret: { line: number; column: number }
}
interface Split {
  direction: Layout['direction']
  ratio: number
  secondFocused: boolean
  other: View
}
interface EditorPort {
  capture(): View | undefined
  activate(view: View): void
}
export interface EditorViewControls {
  port: React.MutableRefObject<EditorPort | undefined>
  actions: WorkspaceAction[]
  handle(key: string): boolean
  refresh?: () => void
  syncRangeWindow?(tab: EditorTab): void
}
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const top = (view: View) => clamp(view.line - view.tab.startLine, 0, view.tab.buffer.lineCount - 1)

/** Selections belong to the displayed text generation. On edits in the other
 * view, keep a logical caret but never replace a stale selected range. */
export function captureEditorView(tab: EditorTab, character: number, horizontal: number, find: string, range?: View['range']): View {
  const { selections } = tab.buffer.snapshot()
  return { tab, line: tab.startLine + tab.scroll, wrap: !!tab.wrap, character, horizontal, find, range,
    selections, generation: new WeakRef(tab.buffer.textView), caret: tab.buffer.positionAt(selections[0]?.head ?? 0) }
}

export function restoreEditorView(view: View) {
  const { tab, selections, caret } = view
  tab.wrap = view.wrap
  tab.scroll = top(view)
  const current = view.generation.deref() === tab.buffer.textView
  if (current && selections) tab.buffer.setSelections(selections)
  else {
    const offset = tab.buffer.offsetAt(caret.line, caret.column)
    tab.buffer.setSelections([{ anchor: offset, head: offset }])
  }
  return { ...view, range: current ? view.range : undefined, character: current ? view.character : 0 }
}

function restoredSplit(tabs: EditorTabs): Split | undefined {
  const saved = tabs.layout
  const tab = saved && tabs.entries.get(saved.secondary)
  if (!saved || !tab) return
  const other = captureEditorView(tab, 0, saved.horizontal ?? 0, '')
  other.wrap = saved.wrap ?? false
  other.line = clamp(saved.line, tab.startLine, tab.startLine + tab.buffer.lineCount - 1)
  other.caret = { line: top(other), column: 0 }
  other.selections = undefined
  return { direction: saved.direction, ratio: clamp(saved.ratio, 25, 75), secondFocused: saved.secondFocused ?? false, other }
}

/** There is only one keyboard, recovery, language and save owner. Focus moves
 * its viewport to the other rectangle and swaps the two sets of coordinates. */
export function useEditorLayout(mode: Mode, tabs: EditorTabs, focused: Focus, suspended: boolean, moveFocus: (focus: Focus) => void, hasDetail = true) {
  const maximize = useContext(MaximizeWorkspaceContent)
  const [maximized, setMaximized] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [rail, setRail] = useState(38)
  const port = useRef<EditorPort | undefined>(undefined)
  const [, refresh] = useReducer(n => n + 1, 0)
  const splitRef = useRef<Split | undefined>(undefined)
  const [split, renderSplit] = useState(() => mode === 'files' ? restoredSplit(tabs) : undefined)
  splitRef.current = split
  const commit = (next?: Split) => {
    splitRef.current = next
    tabs.layout = next && {
      direction: next.direction,
      ratio: next.ratio,
      secondary: next.other.tab.snapshot.path,
      line: next.other.tab.startLine + top(next.other),
      ...(next.secondFocused ? { secondFocused: true } : {}),
      ...(next.other.wrap ? { wrap: true } : {}),
      ...(next.other.horizontal ? { horizontal: next.other.horizontal } : {}),
    }
    renderSplit(next)
    tabs.onViewChange?.()
  }
  useLayoutEffect(() => {
    if (hidden && (!hasDetail || focused === 'list')) setHidden(false)
  }, [hidden, hasDetail, focused])
  useLayoutEffect(() => {
    if (!maximized || suspended || !maximize) return
    maximize(mode)
    return () => maximize(undefined)
  }, [mode, maximized, suspended, maximize])
  useLayoutEffect(() => tabs.onClose((_path, tab) => {
    if (splitRef.current?.other.tab === tab) commit()
  }), [tabs])
  const syncRangeWindow = (tab: EditorTab) => {
    const prior = splitRef.current
    if (!prior || prior.other.tab !== tab) return
    commit({
      ...prior,
      other: {
        ...prior.other,
        line: tab.startLine,
        character: 0,
        range: undefined,
        selections: undefined,
        generation: new WeakRef(tab.buffer.textView),
        caret: { line: 0, column: 0 },
      },
    })
  }
  const toggle = () => {
    const prior = splitRef.current
    const editor = port.current
    const other = editor?.capture()
    if (!prior || !editor || !other || tabs.entries.get(prior.other.tab.snapshot.path) !== prior.other.tab) return
    tabs.pin(other.tab.snapshot.path)
    editor.activate(prior.other)
    commit({ ...prior, secondFocused: !prior.secondFocused, other })
    moveFocus('detail')
  }
  const divide = (direction: Layout['direction']) => {
    const prior = splitRef.current
    const other = prior?.other ?? port.current?.capture()
    if (!other) return
    tabs.pin(other.tab.snapshot.path)
    commit({ direction, ratio: prior?.ratio ?? 50, secondFocused: prior?.secondFocused ?? false, other })
    setMaximized(false)
    moveFocus('detail')
  }
  const adjust = (step: number) => {
    const prior = splitRef.current
    if (prior) commit({ ...prior, ratio: clamp(prior.ratio + step, 25, 75) })
  }
  const reset = () => {
    if (mode === 'files') commit()
    setMaximized(false); setHidden(false); setRail(38)
  }
  const action = (shortcut: string, label: string, invoke: () => void, disabled = false): WorkspaceAction =>
    ({ id: `layout-${shortcut}`, group: 'Layout', label, shortcut, invoke, disabled })
  const actions = [
    action('1', maximized ? 'Restore panes' : 'Maximize pane', () => setMaximized(value => !value)),
    ...(mode === 'files' ? [
      action('2', 'Split vertically', () => divide('vertical'), !tabs.entries.size),
      action('3', 'Split horizontally', () => divide('horizontal'), !tabs.entries.size),
      action('4', 'Focus other view', toggle, !split),
      action('-', 'Shrink first view', () => adjust(-5), !split || split.ratio <= 25),
      action('=', 'Grow first view', () => adjust(5), !split || split.ratio >= 75),
    ] : []),
    action('5', hidden ? 'Show file list' : 'Hide file list', () => {
      if (!hidden && !hasDetail) return
      setHidden(!hidden); setMaximized(false); if (!hidden) moveFocus('detail')
    }, !hidden && !hasDetail),
    action('6', 'Narrow file list', () => setRail(value => Math.max(20, value - 5)), rail <= 20),
    action('7', 'Widen file list', () => setRail(value => Math.min(55, value + 5)), rail >= 55),
    action('0', 'Reset layout', reset),
  ]
  const handle = (key: string) => {
    const item = actions.find(action => action.shortcut === key && !action.disabled)
    if (!item) return false
    item.invoke(); return true
  }
  const controls: EditorViewControls = { port, actions, handle, refresh: split ? refresh : undefined, syncRangeWindow }
  return { controls, split, toggle, maximized, rail, showRail: !maximized && (!hidden || !hasDetail || focused === 'list'),
    needsWidth: focused === 'detail' && split?.direction === 'vertical' ? MIN_COLUMNS * 2 + 3 : 0 }
}

const MIN_COLUMNS = 34
const MIN_ROWS = 9
function rectangles(width: number, height: number, split?: Split) {
  const full = { width, height, left: 0, top: 0 }
  const vertical = split?.direction === 'vertical'
  const available = (vertical ? width : height) - 1
  const min = vertical ? MIN_COLUMNS : MIN_ROWS
  if (!split || available < min * 2 || height < MIN_ROWS || width < MIN_COLUMNS) return { active: full }
  const first = clamp(Math.floor(available * split.ratio / 100), min, available - min)
  const second = available - first
  const a = vertical ? { ...full, width: first } : { ...full, height: first }
  const b = vertical ? { ...full, left: first + 1, width: second } : { ...full, top: first + 1, height: second }
  const divider = vertical ? { ...full, left: first, width: 1 } : { ...full, top: first, height: 1 }
  return { active: split.secondFocused ? b : a, passive: split.secondFocused ? a : b, divider }
}

export function EditorViews({ layout, width, height, children, enabled, focus }: {
  layout: ReturnType<typeof useEditorLayout>; width: number; height: number; children: React.ReactNode
  enabled(): boolean; focus(): void
}) {
  const theme = useTheme()
  const palette = useMemo(() => createMarkdownPalette(theme), [theme])
  const { t, separator } = useWorkspaceChrome()
  const split = layout.split
  const { active, passive, divider } = rectangles(width, height, layout.maximized ? undefined : split)
  const other = split?.other
  const tab = other?.tab
  const path = tab?.snapshot.path ?? ''
  const label = [t('Other view'), `${split?.ratio}%`, cleanActivityText(path).replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')].join(separator)
  return <box width="100%" height="100%" minWidth={0} minHeight={0} position="relative" overflow="hidden">
    <box position="absolute" {...active} overflow="hidden" onMouseDown={event => { if (event.button === 0 && enabled()) focus() }}>
      <TerminalViewport.Provider value={{ width: active.width, height: active.height }}>{children}</TerminalViewport.Provider>
    </box>
    {divider && <box position="absolute" {...divider} backgroundColor={theme.border} />}
    {passive && other && tab && <box position="absolute" {...passive} flexDirection="column" overflow="hidden"
      onMouseDown={event => { if (event.button === 0 && enabled()) layout.toggle() }}>
      <text wrapMode="none" height={1} fg={theme.link}>{sliceTextCells(label, 0, passive.width)}</text>
      <text wrapMode="none" height={1} fg={theme.muted}>{t('4 Focus') + separator + (tab.buffer.snapshot().dirty ? t('Modified') : t('Read-only'))}</text>
      <EditorSourceView source={tab.buffer.textView} path={path} scroll={top(other)} count={passive.height - 2}
        width={passive.width} startLine={tab.startLine} wrap={other.wrap} horizontal={other.horizontal}
        character={other.character} range={other.generation.deref() === tab.buffer.textView ? other.range : undefined}
        theme={theme} palette={palette} />
    </box>}
  </box>
}
