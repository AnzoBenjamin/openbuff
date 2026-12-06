import React from 'react'

import { detectEngineProfiles } from '@codebuff/common/util/engine-profiles'
import { getGameDevSlashCommands } from '@codebuff/common/util/game-dev-presets'
import type { FileTreeNode } from '@codebuff/common/util/file'

import { BottomBanner } from './bottom-banner'
import { useTheme } from '../hooks/use-theme'
import { useChatStore } from '../state/chat-store'
import { Button } from './button'
import { createTextDocument } from '../utils/output-document'
import { useOutputReaderStore } from '../state/output-reader-store'
import { formatCommandDirectory } from '../data/slash-commands'

/** Help banner showing keyboard shortcuts and tips in an organized layout. */
export const HelpBanner = ({ fileTree }: { fileTree?: FileTreeNode[] }) => {
  const setInputMode = useChatStore((state) => state.setInputMode)
  const theme = useTheme()

  // Detect game engines from the project file tree (optional).
  const engineProfiles = React.useMemo(
    () => (fileTree ? detectEngineProfiles(fileTree) : []),
    [fileTree],
  )
  const gameDevCommands = React.useMemo(
    () =>
      engineProfiles.length > 0
        ? getGameDevSlashCommands(engineProfiles.map((p) => p.id))
        : [],
    [engineProfiles],
  )

  const fullHelp = [
    'Keyboard help',
    '',
    'Composer',
    'Enter: send prompt',
    'Ctrl+J / Shift+Enter / Opt+Enter: insert newline',
    'Up / Down: prompt history',
    'Ctrl+V: paste text or image',
    'Tab / Shift+Tab: navigate suggestions',
    'Ctrl+C / Esc: stop the current response when no local panel owns the key',
    '',
    'Navigation',
    'Ctrl+P: commands, files, output, work queue and session details',
    'F7 or /workspace: see work that needs input, running work, and recent sessions',
    'F2 Files · F3 Changes · F4 Chat · F5 focus docked Chat/document pane',
    '/files: browse, search and edit local source with explicit guarded saves',
    '/changes: review current Git changes · R refresh · I inspect capture',
    '/git-status: print short status · /captured-changes: retained diffs and receipts',
    'Files: Q Quick Open (list) · Ctrl+Shift+F project search · M next directory page',
    'Source: E edit · Ctrl+S save · Ctrl+Z/Y undo/redo · O twice discard local edits',
    'Source: / find · G line · S symbols · F formatting preview · Y apply to buffer',
    'Files preview: V select lines · ↑/↓ extend · A add captured range to composer (not sent)',
    'F8: current-chat activity · C: coordination · Enter: open the selected agent',
    'F10 or /jobs: inspect owned worktree processes and captured logs',
    'Ctrl+R: search prompt history',
    'PgUp / PgDn: scroll output',
    'Ctrl+T: collapse or expand agents',
    '',
    'Output reader',
    '/: find captured text',
    'G: line number, or row <number> for captured tables',
    'O: outline',
    'D: source and availability details',
    'C: copy selected line',
    'E: export retained view as plain text',
    'Esc: close local search/details, then return',
    '',
    'Commands and mentions',
    '/: slash commands',
    '@files: mention captured project files',
    '@agents: choose an agent',
    '!bash: run a shell command',
    ...(gameDevCommands.length
      ? [
          '',
          'Detected game tools',
          ...gameDevCommands.map(
            (command) => `/${command.id}: ${command.description}`,
          ),
        ]
      : []),
  ].join('\n')
  return (
    <BottomBanner borderColorKey="info" onClose={() => setInputMode('default')}>
      <box style={{ flexDirection: 'column', gap: 0, flexGrow: 1 }}>
        <text fg={theme.foreground}>
          <b>Keyboard help</b>
        </text>
        <text fg={theme.muted}>Ctrl+P commands · Ctrl+R history</text>
        <text fg={theme.muted}>Enter send · Shift+Enter newline</text>
        <text fg={theme.muted}>PgUp / PgDn scroll output</text>
        <Button
          onClick={() =>
            useOutputReaderStore.getState().open({
              document: createTextDocument({
                id: 'keyboard-help',
                title: 'Keyboard help',
                text: fullHelp,
                notice:
                  'Local keyboard reference · Back returns to the composer',
              }),
            })
          }
        >
          <text fg={theme.link}>All shortcuts</text>
        </Button>
        <Button
          onClick={() =>
            useOutputReaderStore.getState().open({
              document: createTextDocument({
                id: 'command-directory',
                title: 'Command directory',
                text: formatCommandDirectory(),
                notice:
                  'Local command reference · Back returns to the composer',
              }),
            })
          }
        >
          <text fg={theme.link}>All commands</text>
        </Button>
      </box>
    </BottomBanner>
  )
}
