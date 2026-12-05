import { describe, expect, test } from 'bun:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { initializeThemeStore } from '../../hooks/use-theme'
import { AgentBranchItem } from '../blocks/agent-branch-item'
import { ToolCallItem } from '../tools/tool-call-item'

initializeThemeStore()

const hasWrappedLine = (markup: string, prefix: string): boolean =>
  markup.includes(`${prefix}\n`)

describe('subagent card width containment', () => {
  const renderTool = (
    preview: string,
    availableWidth: number,
    streaming = false,
  ) =>
    renderToStaticMarkup(
      <ToolCallItem
        name="Search"
        content={null}
        isCollapsed
        isStreaming={streaming}
        streamingPreview={preview}
        finishedPreview={preview}
        availableWidth={availableWidth}
      />,
    )

  test('keeps short tool summaries in the header without duplicating them', () => {
    const markup = renderTool('2 files found', 40)
    expect(markup.replace(/<[^>]+>/g, '')).toBe('• Search · 2 files found')
    expect(markup.match(/2 files found/g)).toHaveLength(1)
  })

  test('measures terminal cells when deciding if a summary fits', () => {
    const wide = renderTool('界界界', 17).replace(/<[^>]+>/g, '')
    const narrow = renderTool('界界界', 16).replace(/<[^>]+>/g, '')
    expect(wide).toContain('Search · 界界界')
    expect(narrow).not.toContain('Search ·')
    expect(narrow).toContain('界界界')
  })

  test('preserves multiline output and running status', () => {
    const multiline = renderTool('first line\nFailed: second line', 80).replace(
      /<[^>]+>/g,
      '',
    )
    expect(multiline).not.toContain('Search ·')
    expect(multiline).toContain('first line\nFailed: second line')
    expect(renderTool('Checking files', 80, true).replace(/<[^>]+>/g, '')).toBe(
      '• Search running · Checking files',
    )
  })

  test('a folded agent shows the final report as paragraphs outside the activity preview', () => {
    const report = 'API inspection finished.\n\nThe first finding concerns validation.\nThe second finding concerns retries.'
    const markup = renderToStaticMarkup(<AgentBranchItem
      name="General Agent" isCollapsed isStreaming={false} preview="" finalResult={report} availableWidth={80}
    />).replace(/<[^>]+>/g, '')
    expect(markup).toContain('Result')
    expect(markup).toContain(report)
    expect(markup).not.toContain('...')
  })

  test('long results offer inline expansion and preserve terminal width', () => {
    const report = Array.from({ length: 16 }, (_, i) => `Result line ${i + 1}`).join('\n')
    const markup = renderToStaticMarkup(<AgentBranchItem
      name="General Agent" isCollapsed isStreaming={false} preview="" finalResult={report} availableWidth={40}
    />).replace(/<[^>]+>/g, '')
    expect(markup).toContain('Result line 12')
    expect(markup).not.toContain('Result line 13')
    expect(markup).toContain('Show more result')
  })

  test.skipIf(process.env.NODE_ENV === 'production')('expands the final result inline with the real terminal renderer', async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    const report = Array.from({ length: 16 }, (_, i) => `Report line ${i + 1}`).join('\n')
    const setup = await testRender(<AgentBranchItem
      name="General Agent" isCollapsed isStreaming={false} preview="" finalResult={report} availableWidth={42}
    />, { width: 44, height: 30 })
    try {
      await setup.renderOnce()
      const lines = setup.captureCharFrame().split('\n')
      expect(lines.join('\n')).toContain('Report line 12')
      expect(lines.join('\n')).not.toContain('Report line 16')
      const row = lines.findIndex((line) => line.includes('Show more result'))
      expect(row).toBeGreaterThanOrEqual(0)
      await React.act(async () => setup.mockMouse.click(lines[row].indexOf('Show more result') + 1, row))
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('Report line 16')
      expect(setup.captureCharFrame()).toContain('Show less')
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  })

  test('wraps collapsed agent preview to the card content width', () => {
    const markup = renderToStaticMarkup(
      <AgentBranchItem
        name="Editor"
        isCollapsed={true}
        isStreaming={false}
        preview="abcdefghijklmnopqrst"
        availableWidth={14}
      />,
    )

    expect(hasWrappedLine(markup, 'abcdefghij')).toBe(true)
  })

  test('wraps expanded agent text children to the card content width', () => {
    const markup = renderToStaticMarkup(
      <AgentBranchItem
        name="Editor"
        isCollapsed={false}
        isStreaming={false}
        preview=""
        availableWidth={14}
      >
        abcdefghijklmnopqrst
      </AgentBranchItem>,
    )

    expect(hasWrappedLine(markup, 'abcdefghij')).toBe(true)
  })

  test('contains keyed expanded child components inside the card width', () => {
    const markup = renderToStaticMarkup(
      <AgentBranchItem
        name="Editor"
        isCollapsed={false}
        isStreaming={false}
        preview=""
        availableWidth={14}
      >
        <box key="wide-tool-output" style={{ width: 100 }}>
          <text>abcdefghijklmnopqrstuvwxyz</text>
        </box>
      </AgentBranchItem>,
    )

    expect(markup).toContain(
      'flex-grow:1;flex-shrink:1;min-width:0;width:100%;overflow:hidden;gap:1',
    )
  })

  test('wraps collapsed tool preview inside its available width', () => {
    const markup = renderToStaticMarkup(
      <ToolCallItem
        name="run_terminal_command"
        content={null}
        isCollapsed={true}
        isStreaming={false}
        streamingPreview=""
        finishedPreview="abcdefghijklmnopqrst"
        availableWidth={14}
      />,
    )

    expect(hasWrappedLine(markup, 'abcdefghijkl')).toBe(true)
  })
})
