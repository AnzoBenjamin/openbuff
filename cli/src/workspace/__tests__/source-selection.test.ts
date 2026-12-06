import { describe, expect, test } from 'bun:test'

import { createWorkspaceSelectionAttachment, MAX_WORKSPACE_SELECTION_BYTES } from '../source-selection'

const selection = {
  root: '/repo/worktree',
  path: 'src/猫.ts',
  kind: 'files' as const,
  startLine: 8,
  endLine: 9,
  revision: 'sha256:deadbeef:32',
  truncated: false,
  text: 'const cat = "🐈"\nexport { cat }',
}

describe('workspace source selection attachment', () => {
  test('freezes exact selected text with path, line range and capture revision', () => {
    const attachment = createWorkspaceSelectionAttachment(selection, 'selection-1')
    expect(attachment).toEqual({
      kind: 'text',
      id: 'selection-1',
      preview: 'src/猫.ts:8-9',
      charCount: 'Selected workspace context · captured read-only source\nProject: /repo/worktree\nPath: src/猫.ts\nLines: 8–9\nCapture revision: sha256:deadbeef:32\n\nconst cat = "🐈"\nexport { cat }'.length,
      content: [
        'Selected workspace context · captured read-only source',
        'Project: /repo/worktree',
        'Path: src/猫.ts',
        'Lines: 8–9',
        'Capture revision: sha256:deadbeef:32',
        '',
        'const cat = "🐈"\nexport { cat }',
      ].join('\n'),
    })
    expect(attachment && Buffer.byteLength(attachment.content)).toBeLessThanOrEqual(MAX_WORKSPACE_SELECTION_BYTES)
  })

  test('labels bounded source captures without claiming omitted bytes', () => {
    const attachment = createWorkspaceSelectionAttachment({ ...selection, truncated: true }, 'limited')
    expect(attachment?.content).toContain('Capture note: the underlying preview was bounded; more source may exist.')
    expect(attachment?.content).toContain(selection.text)
  })

  test('rejects a selection when provenance plus source would exceed 32 KiB', () => {
    const tooLarge = { ...selection, text: '🐈'.repeat(MAX_WORKSPACE_SELECTION_BYTES) }
    expect(createWorkspaceSelectionAttachment(tooLarge, 'oversized')).toBeUndefined()
  })
})
