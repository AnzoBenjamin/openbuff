import React, { useEffect, useMemo, useState } from 'react'
import { TextAttributes } from '@opentui/core'
import { useKeyboard } from '@opentui/react'

import { useTheme } from '../../hooks/use-theme'
import type { ExtensionLoadReport } from '../../workspace/extension-loader'
import { resolveAccessibleThemePolicy, truncateToTerminalCells } from '../../workspace/workspace-release-hardening'

type RowItem =
  | { kind: 'loaded'; id: string; name: string; capabilities: readonly string[]; hasPanel: boolean }
  | { kind: 'refused'; id: string; code: string; reason: string }

export interface WorkspaceExtensionsScreenProps {
  report: ExtensionLoadReport
  width?: number
  asciiFallback?: boolean
  onClose?: () => void
}

/**
 * User-facing Workspace Extension Loader screen.
 * Displays loaded extensions with granted capabilities, refused extensions with reasons,
 * and a bounded panel preview for selected panel-capable extensions.
 */
export function WorkspaceExtensionsScreen({
  report,
  width = 80,
  asciiFallback = false,
  onClose,
}: WorkspaceExtensionsScreenProps) {
  const theme = useTheme()
  const accessible = resolveAccessibleThemePolicy({ asciiFallback })

  const rows = useMemo<readonly RowItem[]>(
    () => [
      ...report.loaded.map((ext) => ({
        kind: 'loaded' as const,
        id: ext.id,
        name: ext.name,
        capabilities: ext.grantedCapabilities,
        hasPanel: ext.hasPanel,
      })),
      ...report.refused.map((ext) => ({
        kind: 'refused' as const,
        id: ext.id,
        code: ext.code,
        reason: ext.reason,
      })),
    ],
    [report],
  )

  const [selectedIndex, setSelectedIndex] = useState(0)
  const [panelPreview, setPanelPreview] = useState<{ title: string; lines: readonly string[] } | null>(null)
  const [panelError, setPanelError] = useState<string | null>(null)

  const selected = rows[selectedIndex]

  useEffect(() => {
    let cancelled = false
    if (!selected || selected.kind !== 'loaded' || !selected.hasPanel) {
      setPanelPreview(null)
      setPanelError(null)
      return
    }
    void report.registry.renderPanel(selected.id).then((res) => {
      if (cancelled) return
      if (res.ok) {
        setPanelPreview({ title: res.title, lines: res.lines })
        setPanelError(null)
      } else {
        setPanelPreview(null)
        setPanelError(res.reason)
      }
    })
    return () => {
      cancelled = true
    }
  }, [report.registry, selected])

  useKeyboard((key) => {
    if (key.name === 'escape' && onClose) {
      onClose()
      return
    }
    if (rows.length === 0) return
    if (key.name === 'up' || key.name === 'k') {
      setSelectedIndex((idx) => (idx > 0 ? idx - 1 : rows.length - 1))
    } else if (key.name === 'down' || key.name === 'j') {
      setSelectedIndex((idx) => (idx + 1) % rows.length)
    }
  })

  const maxLineWidth = Math.max(20, width - 4)
  const headerText = `Extensions (${report.loaded.length} loaded, ${report.refused.length} refused) ${accessible.borders.vertical} API v${report.hostApiVersion}`

  return (
    <box flexDirection="column" width="100%" height="100%" padding={1} gap={1}>
      <text fg={theme.primary} attributes={TextAttributes.BOLD} wrapMode="none">
        {truncateToTerminalCells(headerText, maxLineWidth, { asciiFallback })}
      </text>

      {rows.length === 0 ? (
        <text fg={theme.muted}>No workspace extensions discovered in {report.directory}.</text>
      ) : (
        <box flexDirection="column" gap={0}>
          {rows.map((row, index) => {
            const active = index === selectedIndex
            const prefix = active ? '> ' : '  '
            if (row.kind === 'loaded') {
              const summary = `${prefix}[loaded] ${row.name} (${row.id}) — ${row.capabilities.join(', ') || 'no capabilities'}`
              return (
                <text
                  key={`loaded:${row.id}`}
                  fg={active ? theme.primary : theme.foreground}
                  attributes={active ? TextAttributes.BOLD : undefined}
                  wrapMode="none"
                >
                  {truncateToTerminalCells(summary, maxLineWidth, { asciiFallback })}
                </text>
              )
            }
            const summary = `${prefix}[refused] ${row.id} (${row.code}): ${row.reason}`
            return (
              <text
                key={`refused:${row.id}:${index}`}
                fg={theme.warning}
                attributes={active ? TextAttributes.BOLD : undefined}
                wrapMode="none"
              >
                {truncateToTerminalCells(summary, maxLineWidth, { asciiFallback })}
              </text>
            )
          })}
        </box>
      )}

      {panelPreview && (
        <box flexDirection="column" borderStyle="single" borderColor={theme.border} padding={1}>
          <text fg={theme.primary} attributes={TextAttributes.BOLD} wrapMode="none">
            {truncateToTerminalCells(`Panel: ${panelPreview.title}`, maxLineWidth - 2, { asciiFallback })}
          </text>
          {panelPreview.lines.slice(0, 12).map((line, i) => (
            <text key={i} fg={theme.foreground} wrapMode="none">
              {truncateToTerminalCells(line, maxLineWidth - 2, { asciiFallback })}
            </text>
          ))}
        </box>
      )}

      {panelError && <text fg={theme.warning}>{panelError}</text>}

      <text fg={theme.muted} wrapMode="none">
        {truncateToTerminalCells('Up/Down: select  Esc: back', maxLineWidth, { asciiFallback })}
      </text>
    </box>
  )
}
