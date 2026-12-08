import { stripVTControlCharacters } from 'node:util'
import type { ReaderRequest } from '../state/output-reader-store'
import type { TaskTerminalCapture } from '../components/workspace/workspace-task-terminal-screen'
import { parseJobSourceLocation } from '../utils/job-source-location'
import { createTextDocument } from '../utils/output-document'
import { readWorkspaceLineWindow } from './workspace-lines'
import type { WorkspaceFilesPort } from './workspace-files'

/** This is a retained byte-tail text projection, not a transcript of decoded screen frames. */
export function taskTerminalCaptureText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n|\r/g, '\n').replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\p{Cf}]/gu, '')
}

export function taskTerminalReader(capture: TaskTerminalCapture, root: string, files: WorkspaceFilesPort, isCurrent: () => boolean): ReaderRequest {
  const id = JSON.stringify(['task-terminal-output', capture.id, capture.generation, capture.revision])
  const doc = createTextDocument({ id, title: 'Task terminal · captured output', text: taskTerminalCaptureText(capture.text),
    kind: 'log', availability: capture.truncated ? 'limited' : 'retained',
    notice: capture.truncated ? 'Bounded retained tail · earlier output omitted' : 'Retained terminal stream · not the live screen' })
  return { document: doc, isCurrent, captureControls: {
    context: 'Task terminal · frozen capture', status: 'Enter previews an absolute worktree path:line · Esc returns without stopping',
    openSource: (source, line, signal, complete) => {
      if (source !== doc || !isCurrent() || signal.aborted) return
      if (!line && capture.truncated) { complete('The first retained line may be incomplete.'); return }
      const location = line >= 0 && line < source.lineCount ? parseJobSourceLocation(source.copyLine(line), root) : undefined
      if (!location) { complete('No unique absolute path:line in this worktree.'); return }
      const current = () => !signal.aborted && isCurrent()
      void readWorkspaceLineWindow(files, location.path, location.line, signal).then(window => {
        if (!current()) return
        if (window.kind !== 'text') { complete('Text source unavailable at this location.'); return }
        const detail = createTextDocument({ id: JSON.stringify([id, location.path, location.line]), title: `${location.path}:${location.line}`,
          text: window.text.replace(/\r(?!\n)/g, '\n'), availability: window.truncated ? 'limited' : 'retained',
          notice: `Current source · not terminal-time bytes${window.truncated ? ' · bounded window' : ''}`,
          provenance: { source: 'capture', identity: location.path, version: window.version, freshness: 'captured', exact: !window.lineTruncated, startLine: window.startLine } })
        complete({ ...detail, text: window.text })
      }, () => { if (current()) complete('Current source could not be read at the captured location.') })
    },
  } }
}
