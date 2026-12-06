import { expect, test } from 'bun:test'
import { readWorkspaceLineWindow } from '../workspace-lines'
import type { WorkspaceFilesPort } from '../workspace-files'

test('source line seeking uses bounded versioned windows and preserves a line spanning chunks', async () => {
  const chunks = ['first\nvery ', 'long line\n', 'target\nend']
  const calls: { offset: number; length: number; version?: string }[] = []
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', entries: [], truncated: false }), readFile: async () => { throw new Error('No whole reads') },
    readRange: async (path, options) => {
      calls.push(options)
      const index = calls.length - 1
      return { path, text: chunks[index]!, offset: options.offset, nextOffset: options.offset + Buffer.byteLength(chunks[index]!), byteLength: 34, version: 'v1', kind: 'text', truncated: true }
    },
  }
  const result = await readWorkspaceLineWindow(files, 'huge.txt', 3)
  expect(result.text).toBe('target\nend')
  expect(result.startLine).toBe(3)
  expect(calls).toHaveLength(3)
  expect(calls[1]?.version).toBe('v1')
  expect(calls.every(call => call.length <= 128 * 1024)).toBe(true)
})

test('source line seeking rejects invalid coordinates, missing capability, EOF and cancellation', async () => {
  const files: WorkspaceFilesPort = { listDirectory: async () => ({ path: '', entries: [], truncated: false }), readFile: async () => { throw new Error('No reads') } }
  await expect(readWorkspaceLineWindow(files, 'file', 1)).rejects.toThrow('unavailable')
  files.readRange = async path => ({ path, text: 'only', offset: 0, nextOffset: 4, byteLength: 4, version: 'v1', kind: 'text', truncated: false })
  await expect(readWorkspaceLineWindow(files, 'file', 0)).rejects.toThrow('positive')
  await expect(readWorkspaceLineWindow(files, 'file', 2)).rejects.toThrow('ends before')
  await expect(readWorkspaceLineWindow(files, 'file', 1, AbortSignal.abort())).rejects.toThrow()
})
