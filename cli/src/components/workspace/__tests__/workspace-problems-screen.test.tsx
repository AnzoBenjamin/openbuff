import { expect, test } from 'bun:test'
import path from 'node:path'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import { WorkspaceProblems } from '../../../workspace/workspace-problems'
import { WorkspaceProblemsScreen, type WorkspaceProblemsScreenProps } from '../workspace-problems-screen'

import type { WorkspaceFileSnapshot, WorkspaceFilesPort } from '../../../workspace/workspace-files'
import type { OutputDocument } from '../../../utils/output-document'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const root = path.resolve('/fixture')
const capture = (name: string): WorkspaceFileSnapshot => ({ path: name, kind: 'text', text: 'first\r\ncurrent disk line', byteLength: 24, revision: 'disk-42', truncated: false })

async function mount(problems: WorkspaceProblems, files?: WorkspaceFilesPort) {
  const { testRender } = await import('@opentui/react/test-utils')
  const opened: Array<{ path: string; line: number }> = [], inspected: OutputDocument[] = []
  let closed = 0, active = true
  let update!: (value: boolean) => void
  const props: WorkspaceProblemsScreenProps = { problems, files, isInputActive: () => active, onOpenSource: target => opened.push(target),
    onInspect: document => inspected.push(document), onClose: () => { closed++ } }
  function Harness() {
    const [suspended, setSuspended] = React.useState(false)
    update = setSuspended
    return <WorkspaceProblemsScreen {...props} suspended={suspended} />
  }
  const renderer = await React.act(async () => testRender(<Harness />, { width: 100, height: 24 }))
  const frame = async () => { await React.act(async () => renderer.renderOnce()); return renderer.captureCharFrame() }
  return { frame, opened, inspected, closed: () => closed,
    suspend: (value: boolean) => React.act(async () => update(value)), active: (value: boolean) => { active = value },
    press: async (...keys: string[]) => {
      await React.act(async () => {
        for (const key of keys) {
          if (key === 'enter') renderer.mockInput.pressEnter()
          else renderer.mockInput.pressKey(key)
        }
      })
      return frame()
    },
    click: async (text: string) => {
      const lines = (await frame()).split('\n'), y = lines.findIndex(line => line.includes(text))
      expect(y).toBeGreaterThanOrEqual(0)
      await React.act(async () => renderer.mockMouse.click(lines[y]!.indexOf(text), y))
      return frame()
    },
    close: () => React.act(async () => renderer.renderer.destroy()) }
}

renderTest('Problems keyboard and mouse filters show receipt, revision and freshness; only the exact live buffer opens', async () => {
  const problems = new WorkspaceProblems(root)
  let valid = true, reads = 0
  problems.beginEditor({ path: 'src/editor.ts', revision: 13, bufferVersion: 9, isCurrent: () => valid })!.publish([
    { message: 'editor warning', severity: 2, line: 2, character: 0, start: 4, end: 5, expectedVersion: 9 },
  ])
  problems.observeTaskOutput({ id: 'task-1', revision: 2, cwd: root, text: 'src/task.ts:2:1: error: captured compiler error', truncated: false })
  const screen = await mount(problems, { listDirectory: async () => { throw new Error('unexpected list') },
    readFile: async name => { reads++; return capture(name) } })
  try {
    expect(await screen.frame()).toContain('2 matching')
    const errors = await screen.press('s', '\x1b[B')
    expect(errors).toContain('Captured (not live) · Revision: 2')
    expect(errors).toContain('Receipt: task-1')
    expect(errors).not.toContain('editor warning')
    await screen.press('enter')
    expect(screen.opened).toEqual([])
    expect(reads).toBe(0)
    expect((await screen.click('S Severity: Error'))).toContain('editor warning')
    const filtered = await screen.click('F Source: All')
    expect(filtered).toContain('F Source: Editor')
    const editor = await screen.click('editor warning')
    expect(editor).toContain('Live editor buffer · Revision: 13')
    expect(editor).toContain('Receipt: LSP reply · buffer v9')
    await screen.click('Open selected')
    expect(screen.opened).toEqual([{ path: 'src/editor.ts', line: 2 }])
    valid = false
    expect(await screen.press('enter')).toContain('Stale editor evidence')
    await screen.press('d', 'i')
    expect(screen.opened).toHaveLength(1)
    expect(reads).toBe(0)
    expect(screen.inspected[0]?.provenance?.freshness).toBe('stale')
  } finally { await screen.close() }
})

renderTest('explicit disk previews are read-only and preempted pane inputs cannot navigate or inspect', async () => {
  const problems = new WorkspaceProblems(root)
  problems.observeTaskOutput({ id: 'task', revision: 1, cwd: root, text: 'src/task.ts:2:1: error: old issue', truncated: false })
  let finish!: (value: WorkspaceFileSnapshot) => void
  let reads = 0
  const screen = await mount(problems, { listDirectory: async () => { throw new Error('unexpected list') },
    readFile: async name => { reads++; return reads === 1 ? new Promise(resolve => { finish = resolve }) : capture(name) } })
  try {
    await screen.press('\x1b[B')
    screen.active(false)
    await screen.press('d', 'i', 'enter')
    expect(reads).toBe(0)
    expect(screen.inspected).toEqual([])
    screen.active(true)
    await screen.press('d')
    expect(reads).toBe(1)
    await screen.suspend(true)
    await React.act(async () => finish(capture('src/task.ts')))
    expect(screen.inspected).toEqual([])
    await screen.suspend(false)
    await screen.press('d')
    expect(screen.inspected).toHaveLength(1)
    expect(screen.inspected[0]?.title).toBe('Read-only disk · src/task.ts:2')
    expect(screen.inspected[0]?.notice).toContain('not a match or verification')
    expect(screen.inspected[0]?.text).toBe('current disk line')
    expect(screen.opened).toEqual([])
  } finally { await screen.close() }
})

renderTest('a replacement at the same producer and row index does not inherit selection', async () => {
  const problems = new WorkspaceProblems(root)
  const publish = (line: number) => problems.beginEditor({ path: 'file.ts', revision: 1, bufferVersion: 2, isCurrent: () => true })!.publish([
    { message: `warning at line ${line}`, severity: 2, line, character: 0, start: 0, end: 0, expectedVersion: 2 },
  ])
  publish(2)
  const screen = await mount(problems)
  try {
    const frame = await screen.press('\x1b[B')
    expect(frame).toContain('› Warning · Editor · file.ts:2:1')
    await React.act(async () => { publish(3) })
    expect(await screen.press('enter', 'i')).toContain('Selection changed. Choose a diagnostic again.')
    expect(screen.opened).toEqual([])
    expect(screen.inspected).toEqual([])
    await screen.press('\x1b[B', 'enter')
    expect(screen.opened).toEqual([{ path: 'file.ts', line: 3 }])
  } finally { await screen.close() }
})

renderTest('a captured diagnostic can preview an exact line beyond the whole-file budget', async () => {
  const problems = new WorkspaceProblems(root)
  const prefix = 'x\n'.repeat(530_000), text = `${prefix}target line\n`
  const line = 530_001
  problems.observeTaskOutput({ id: 'large', revision: 1, cwd: root, text: `src/task.ts:${line}: error: compiler capture`, truncated: false })
  let reads = 0
  const screen = await mount(problems, { listDirectory: async () => { throw new Error('unexpected list') },
    readFile: async () => { throw new Error('no whole-file fallback') }, readRange: async (name, range) => {
      reads++
      const nextOffset = Math.min(text.length, range.offset + range.length)
      return { path: name, text: text.slice(range.offset, nextOffset), kind: 'text', offset: range.offset, nextOffset,
        byteLength: text.length, version: 'ranged-v1', truncated: nextOffset < text.length }
    } })
  try {
    await screen.press('\x1b[B', 'd')
    expect(reads).toBeGreaterThan(1)
    expect(reads).toBeLessThanOrEqual(64)
    expect(screen.inspected[0]?.text).toBe('target line')
    expect(screen.inspected[0]?.provenance).toMatchObject({ version: 'ranged-v1', startLine: line, freshness: 'captured' })
    expect(screen.opened).toEqual([])
  } finally { await screen.close() }
})
