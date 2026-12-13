import { useKeyboard } from '@opentui/react'
import React, { useEffect, useRef, useState } from 'react'

import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { createTextDocument, type OutputDocument } from '../../utils/output-document'
import type { ExtensionLoadReport } from '../../workspace/extension-loader'
import type { WorkspaceExtensionDiagnostic } from '../../workspace/workspace-extensions'
import { useWorkspaceChrome } from './workspace-chrome'
import { truncateToTerminalCells } from '../../workspace/workspace-release-hardening'

export interface WorkspaceExtensionHost {
  directory: string
  asciiFallback: boolean
  isActive(): boolean
  onInspect(document: OutputDocument): void
  onDiagnostics(id: string, items: readonly WorkspaceExtensionDiagnostic[]): void
}

export function WorkspaceExtensionsScreen({
  report,
  host,
  suspended,
  onClose,
}: {
  host: WorkspaceExtensionHost
  report: ExtensionLoadReport
  suspended?: boolean
  onClose(): void
}) {
  const theme = useTheme()
  const chrome = useWorkspaceChrome(host.asciiFallback)
  const { t } = chrome
  const { terminalWidth, terminalHeight } = useTerminalDimensions()
  const [index, setIndex] = useState(0)
  const [error, setError] = useState('')
  const generation = useRef(0)
  const rows = [...report.loaded, ...report.refused]
  const selected = report.loaded[index]
  const refused = report.refused[index - report.loaded.length]
  const [preview, setPreview] = useState<{ id: string; lines: readonly string[] }>()
  useEffect(() => {
    let cancelled = false
    if (selected?.hasPanel && !suspended) {
      void report.registry.renderPanel(selected.id).then((result) => {
        if (!cancelled && result.ok)
          setPreview({ id: selected.id, lines: [result.title, ...result.lines.slice(0, 2)] })
      })
    }
    return () => {
      cancelled = true
    }
  }, [selected, report, suspended])
  const limit = Math.max(1, terminalHeight - 10)
  const start = Math.max(0, index - limit + 1)
  const clip = (s: string) =>
    truncateToTerminalCells(
      s.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ''),
      Math.max(1, terminalWidth - 4),
      chrome,
    )
  const active = () => !suspended && host.directory === report.directory && host.isActive()
  useEffect(
    () => () => {
      generation.current++
    },
    [report, suspended],
  )
  const select = (n: number) => {
    if (!active() || !rows[n]) return
    generation.current++
    setIndex(n)
    setError('')
  }
  const actions = [
    { key: 'return', label: t('Enter Panel'), action: 'show-panel', available: selected?.hasPanel },
    {
      key: 'd',
      label: t('D Document'),
      action: 'show-document',
      available: selected?.grantedCapabilities.includes('document-provider'),
    },
    {
      key: 'r',
      label: t('R Review'),
      action: 'show-review',
      available: selected?.grantedCapabilities.includes('review-source'),
    },
    {
      key: 'p',
      label: t('P Problems'),
      action: 'show-diagnostics',
      available: selected?.grantedCapabilities.includes('diagnostics'),
    },
    { key: 'c', label: 'C ' + selected?.command, action: 'command', available: !!selected?.command },
  ].filter((a) => a.available)
  const run = async (action: string) => {
    if (!selected || !active()) return
    const ticket = ++generation.current
    const current = () => ticket === generation.current && active()
    const { id } = selected
    const { registry } = report
    if (action === 'command') {
      const command = await registry.command(id, selected.command!)
      if (!current()) return
      if (!command.ok || !command.action || !actions.some((a) => a.action === command.action))
        return setError(t('Command unavailable.'))
      action = command.action
    }
    if (action === 'show-diagnostics') {
      const result = await registry.collectDiagnostics(id)
      if (!current()) return
      if (result.errors.length) return setError(t('Diagnostics unavailable.'))
      return host.onDiagnostics(id, result.diagnostics)
    }
    const result =
      action === 'show-panel'
        ? await registry.renderPanel(id)
        : action === 'show-review'
          ? await registry.readReview(id)
          : await registry.readDocument(id, 'default')
    if (!current()) return
    if (!result.ok) return setError(result.reason)
    host.onInspect(
      createTextDocument({
        id: JSON.stringify(['workspace-extension', id, action]),
        title: id + ' / ' + result.title,
        text: 'lines' in result ? result.lines.join('\n') : result.text,
        notice: 'Read-only extension capture. No review decision or verification recorded.',
        availability: 'truncated' in result && result.truncated ? 'limited' : 'retained',
      }),
    )
  }
  useKeyboard((key) => {
    if (!active() || key.defaultPrevented || key.ctrl || key.meta || key.option) return
    if (key.name === 'escape') {
      generation.current++
      onClose()
      return
    }
    if (key.name === 'up') return select(index - 1)
    if (key.name === 'down') return select(index + 1)
    const item = actions.find((a) => a.key === key.name)
    if (item) void run(item.action)
  })
  return (
    <box flexDirection="column" width="100%" height="100%" overflow="hidden">
      <text fg={theme.foreground}>
        {clip(t('Workspace extensions') + ' / API ' + report.hostApiVersion + ' / ' + t('Esc Back'))}
      </text>
      <text fg={theme.muted}>
        {clip(
          report.notice ??
            t('{0} loaded / {1} refused', report.loaded.length, report.refused.length) +
              (report.truncated ? ' / ' + t('file limit reached') : ''),
        )}
      </text>
      {!rows.length && <text fg={theme.muted}>{clip(t('No manifests in {0}', report.directory))}</text>}
      {rows.slice(start, start + limit).map((item, i) => (
        <text
          key={item.file}
          onMouseDown={() => select(start + i)}
          fg={index === start + i ? theme.foreground : theme.muted}
        >
          {clip(
            (index === start + i ? '> ' : '  ') +
              ('name' in item ? item.name : t('Refused') + ' / ' + item.file),
          )}
        </text>
      ))}
      {refused && <text fg={theme.error}>{clip(refused.code + ' / ' + refused.reason)}</text>}
      {selected && (
        <text fg={theme.muted}>
          {clip(selected.id + ' / ' + selected.grantedCapabilities.join(', '))}
        </text>
      )}
      <box flexDirection="row" flexWrap="wrap" gap={1}>
        {actions.map((a) => (
          <text key={a.key} fg={theme.foreground} onMouseDown={() => void run(a.action)}>
            {clip(a.label)}
          </text>
        ))}
      </box>
      {preview &&
        preview.id === selected?.id &&
        preview.lines.map((s, i) => (
          <text key={i} fg={theme.muted}>
            {clip(s)}
          </text>
        ))}
      {!!error && <text fg={theme.error}>{clip(error)}</text>}
    </box>
  )
}
