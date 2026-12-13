import { useKeyboard } from '@opentui/react'
import React, { useEffect, useMemo, useState } from 'react'

import { ExtensionsManager, createMcpProbe, type ExtensionsState, type SettingsTarget } from '@openbuff/sdk'

import { useWorkspaceChrome } from './workspace/workspace-chrome'
import { WorkspaceExtensionsScreen, type WorkspaceExtensionHost } from './workspace/extensions-screen'
import { loadWorkspaceExtensionsFromDirectory, type ExtensionLoadReport } from '../workspace/extension-loader'
import { SelectableList, type SelectableListItem } from './selectable-list'
import { useTheme } from '../hooks/use-theme'

import type { KeyEvent } from '@opentui/core'

type Tab = 'skills' | 'mcp'
type ExtensionsManagerProbe = NonNullable<ConstructorParameters<typeof ExtensionsManager>[0]>['probe']

export type ExtensionsScreenProps = {
  cwd: string
  trustProject: boolean
  suspended?: boolean
  workspace?: WorkspaceExtensionHost
  /** Called after any saved change so registries reload without restart. */
  onChanged?: () => void
  /** Override the MCP probe (tests); defaults to a real connect + discovery. */
  probe?: ExtensionsManagerProbe
  /** Override home dir (tests). */
  homeDir?: string
  onClose(): void
}

const grantLabel = (t: (key: string) => string, tools: '*' | string[] | undefined, discovered?: number) =>
  tools === '*' ? `${t('all tools')}${discovered !== undefined ? ` (${discovered})` : ''}`
  : tools?.length ? `${tools.length}${discovered !== undefined ? `/${discovered}` : ''} ${t('tools')}`
  : t('grant needed')

export function ExtensionsScreen(props: ExtensionsScreenProps) {
  const theme = useTheme()
  const { t, separator } = useWorkspaceChrome(props.workspace?.asciiFallback)
  const manager = useMemo(
    () => new ExtensionsManager({
      cwd: props.cwd,
      trustProject: props.trustProject,
      ...(props.homeDir ? { homeDir: props.homeDir } : {}),
      probe: props.probe ?? createMcpProbe(),
    }),
    [props.cwd, props.trustProject, props.homeDir, props.probe],
  )
  const [state, setState] = useState<ExtensionsState | null>(null)
  const [tab, setTab] = useState<Tab>('mcp')
  const [focused, setFocused] = useState(0)
  const [report, setReport] = useState<ExtensionLoadReport | null>(null)
  const [detail, setDetail] = useState<string | null>(null)
  const [draft, setDraft] = useState<Set<string> | null>(null)
  const [toolFocus, setToolFocus] = useState(0)
  const [target, setTarget] = useState<SettingsTarget>(props.trustProject ? 'project' : 'global')
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    const onChange = (s: ExtensionsState) => setState(s)
    manager.on('change', onChange)
    void manager.reload().catch((e) => setMessage(String(e?.message ?? e)))
    return () => { manager.off('change', onChange) }
  }, [manager])

  const run = (p: Promise<unknown>, ok?: string) =>
    void p.then(() => { if (ok) setMessage(ok); props.onChanged?.() })
      .catch((e) => setMessage(`Error: ${e instanceof Error ? e.message : String(e)}`))

  const items: SelectableListItem[] = useMemo(() => {
    if (!state) return []
    if (tab === 'skills')
      return state.skills.entries.map((e) => ({
        id: e.id,
        label: `${t(e.enabled ? '●' : '○')} ${e.id}`,
        secondary: `${e.scope}${e.shadows.length ? `${separator}${t('overrides')} ${e.shadows.length}` : ''}${separator}${e.value.description}`,
      }))
    return state.mcp.entries.map((e) => {
      const probe = state.probes[e.id]
      const health = t(!probe ? '·' : probe.ok ? '●' : '✕')
      const grant = grantLabel(t, state.settings.mcpServers[e.id]?.tools, probe?.catalog?.tools.length)
      return {
        id: e.id,
        label: `${health} ${e.id}`,
        secondary: [t(e.enabled ? 'attached' : 'disabled'), e.scope, grant].join(separator),
        accent: e.enabled && state.settings.mcpServers[e.id]?.tools === undefined,
      }
    })
  }, [state, tab, t, separator])

  const selectedId = items[focused]?.id
  const probe = detail ? state?.probes[detail] : undefined
  const discovered = probe?.catalog?.tools ?? []

  const openDetail = (id: string) => {
    setDetail(id)
    setToolFocus(0)
    const current = state?.settings.mcpServers[id]?.tools
    setDraft(current === '*' ? null : new Set(current ?? []))
    run(manager.probe(id))
  }

  useKeyboard((key: KeyEvent) => {
    if (props.suspended || (report && props.workspace)) return
    if (detail) {
      if (key.name === 'escape') { setDetail(null); setDraft(null); return }
      if (key.name === 'tab') { if (props.trustProject) setTarget((t) => (t === 'project' ? 'global' : 'project')); return }
      if (key.name === 'up') setToolFocus((i) => Math.max(0, i - 1))
      else if (key.name === 'down') setToolFocus((i) => Math.min(discovered.length - 1, i + 1))
      else if (key.name === 'a') setDraft(null) // null = '*'
      else if (key.name === 'n') setDraft(new Set())
      else if (key.name === 'r') { run(manager.probe(detail)); return }
      else if (key.name === 'space' && discovered[toolFocus]) {
        const name = discovered[toolFocus].name
        const next = new Set(draft ?? discovered.map((t) => t.name))
        if (next.has(name)) next.delete(name); else next.add(name)
        setDraft(next)
      } else if (key.name === 'return') {
        const id = detail
        const op = draft === null ? manager.grant(id, '*', target)
          : draft.size === 0 ? manager.revoke(id, undefined, target)
          : manager.grant(id, [...draft], target)
        run(op, `${t('Saved')} ${id} ${t('→')} ${manager.settingsPath(target)}`)
        setDetail(null)
      }
      return
    }
    if (key.name === 'w' && !key.ctrl && !key.meta && props.workspace?.isActive()) {
      setReport(loadWorkspaceExtensionsFromDirectory(props.workspace.directory))
      return
    }
    if (key.name === 'escape') { props.onClose(); return }
    if (key.name === 'tab' || key.name === 'left' || key.name === 'right') { setTab((t) => (t === 'mcp' ? 'skills' : 'mcp')); setFocused(0); return }
    if (key.name === 'up') setFocused((i) => Math.max(0, i - 1))
    else if (key.name === 'down') setFocused((i) => Math.min(items.length - 1, i + 1))
    else if (key.name === 'r') run(manager.reload(), t('Reloaded'))
    else if (key.name === 'space' && selectedId && state) {
      const entries = tab === 'skills' ? state.skills.entries : state.mcp.entries
      const entry = entries.find((e) => e.id === selectedId)
      if (!entry) return
      run(tab === 'skills'
        ? manager.setSkillEnabled(selectedId, !entry.enabled, target)
        : manager.setServerEnabled(selectedId, !entry.enabled, target))
    } else if (key.name === 'return' && selectedId && tab === 'mcp') openDetail(selectedId)
  })

  if (report && props.workspace) return <WorkspaceExtensionsScreen host={props.workspace}
    report={report} suspended={props.suspended} onClose={() => setReport(null)} />
  if (!state) return <text fg={theme.muted}>{t('Loading extensions…')}</text>

  const diagnostics = state.diagnostics.filter((d) => d.severity !== 'info')
  const grantNeeded = state.mcp.entries.filter((e) => e.enabled && state.settings.mcpServers[e.id]?.tools === undefined)

  if (detail) {
    const granted = (name: string) => draft === null || draft.has(name)
    const before = state.settings.mcpServers[detail]?.tools
    const after = draft === null ? t('all tools') : `${draft.size} ${t('tools')}`
    return (
      <box flexDirection="column" width="100%" height="100%">
        <text fg={theme.foreground}>{`${t('MCP server')}: ${detail}`}</text>
        <text fg={theme.muted}>
          {!probe ? t('Probing…') : probe.ok ? `${t('●')} ${t('healthy')}${separator}${probe.latencyMs}ms${separator}${discovered.length} ${t('tools')}`
            : `${t('✕')} ${probe.error ?? t('unavailable')}`}
        </text>
        <box flexDirection="column" flexGrow={1} minHeight={0}>
          {discovered.map((tool, i) => (
            <text key={tool.name} fg={i === toolFocus ? theme.link : theme.foreground}>
              {`${granted(tool.name) ? '[x]' : '[ ]'} ${tool.name}${tool.description ? ` ${t('—')} ${tool.description.slice(0, 70)}` : ''}`}
            </text>
          ))}
        </box>
        <text fg={theme.secondary}>{`${grantLabel(t, before)} ${t('→')} ${after}${separator}${t('save to')} ${target} (${manager.settingsPath(target)})`}</text>
        <text fg={theme.muted}>{t('space toggle · a all · n none · r re-discover · tab target · enter save · esc discard')}</text>
      </box>
    )
  }

  const tabTitle = (id: Tab, label: string) => tab === id ? `[${t(label)}]` : ` ${t(label)} `
  return (
    <box flexDirection="column" width="100%" height="100%">
      <text fg={theme.foreground}>
        {`${t('Extensions')}   ${tabTitle('mcp', 'MCP servers')}  ${tabTitle('skills', 'Skills')}${props.workspace ? '  ' + t('W Workspace') : ''}`}
      </text>
      {grantNeeded.length > 0 && (
        <text fg={theme.warning}>{t('{0} MCP server(s) attached with 0 tools exposed — Enter to grant', grantNeeded.length)}</text>
      )}
      <box flexGrow={1} minHeight={0}>
        <SelectableList items={items} focusedIndex={focused} onFocusChange={setFocused}
          onSelect={(item, i) => { setFocused(i); if (tab === 'mcp') openDetail(item.id) }}
          emptyMessage={t(tab === 'mcp' ? 'No MCP servers in mcp.json' : 'No skills found')} />
      </box>
      {diagnostics.slice(0, 4).map((d, i) => (
        <text key={i} fg={d.severity === 'error' ? theme.error : theme.warning}>{`${d.severity}: ${d.message}`}</text>
      ))}
      {message && <text fg={theme.muted}>{message}</text>}
      <text fg={theme.muted}>{t('tab switch · space enable/disable · enter grant tools · r reload · esc close')}</text>
    </box>
  )
}
