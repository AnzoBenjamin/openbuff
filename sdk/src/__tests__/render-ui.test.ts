import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { renderUIParams } from '@codebuff/common/tools/params/tool/render-ui'

import { OpenbuffClient } from '../client'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { RenderUIDelivery } from '@codebuff/common/types/contracts/agent-runtime'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { RunOptions } from '../run'

const agent: AgentDefinition = {
  id: 'render-ui-probe',
  displayName: 'Render UI probe',
  model: 'fixture/offline',
  toolNames: ['render_ui', 'set_output'],
  outputMode: 'structured_output',
  handleSteps: function* () {
    const { toolResult } = yield {
      toolName: 'render_ui',
      input: {
        widget: {
          type: 'button',
          text: 'Open preview',
          link: 'https://example.com/preview',
        },
      },
    }
    yield { toolName: 'set_output', input: { widgetResult: toolResult } }
  },
}

async function runProbe(
  options: Omit<RunOptions, 'agent' | 'prompt'> & {
    handleEvent?: (event: PrintModeEvent) => void
  } = {},
) {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'openbuff-render-ui-')),
  )
  try {
    const client = new OpenbuffClient({
      cwd: root,
      projectFiles: {},
      knowledgeFiles: {},
      repositoryIntelligence: false,
      harnessStateDir: path.join(root, 'harness'),
      hostConfiguration: {
        environment: { OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1' },
        platform: process.platform,
        invocationCwd: root,
        projectRoot: root,
        home: { kind: 'none' },
        globals: { kind: 'disabled' },
        selection: { kind: 'none' },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    return await client.run({
      agent,
      prompt: 'Submit the preview widget.',
      ...options,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function widgetResult(result: Awaited<ReturnType<typeof runProbe>>) {
  expect(result.runOutcome?.termination).toBe('completed')
  const output =
    result.output.type === 'structuredOutput'
      ? result.output.value?.widgetResult
      : undefined
  return renderUIParams.outputSchema.parse(output)[0].value
}

test.each([false, true])(
  'headless render_ui returns not_rendered (event observer: %s)',
  async (observeEvents) => {
    const events: PrintModeEvent[] = []
    const result = await runProbe(
      observeEvents
        ? {
            handleEvent: (event) => {
              events.push(event)
              // A return value from an observational callback is not a receipt.
              return { status: 'rendered' }
            },
          }
        : {},
    )
    expect(widgetResult(result)).toMatchObject({ status: 'not_rendered' })
    if (observeEvents) {
      expect(
        events.find(
          (event) =>
            event.type === 'tool_call' && event.toolName === 'render_ui',
        ),
      ).toMatchObject({
        input: {
          widget: { type: 'button', link: 'https://example.com/preview' },
        },
      })
    }
  },
)

test('render_ui requires an explicit one-shot acknowledgement for the live call', async () => {
  let delivery: RenderUIDelivery | undefined
  let observed: PrintModeEvent | undefined
  const receipts: boolean[] = []
  const result = await runProbe({
    presentRenderUI: (request) => {
      delivery = request
    },
    handleEvent: (event) => {
      if (event.type !== 'tool_call' || event.toolName !== 'render_ui') return
      observed = event
      setTimeout(() => {
        if (delivery)
          receipts.push(delivery.acknowledge(), delivery.acknowledge())
      }, 0)
    },
  })
  expect(observed?.type === 'tool_call' && delivery?.call === observed).toBe(
    true,
  )
  expect(Object.getOwnPropertySymbols(observed!)).toEqual([])
  expect(observed).not.toHaveProperty('acknowledge')
  expect(receipts).toEqual([true, false])
  expect(widgetResult(result)).toMatchObject({ status: 'rendered' })
})

test('an unresponsive renderer is bounded and cannot acknowledge after the result', async () => {
  let delivery: RenderUIDelivery | undefined
  const result = await runProbe({
    presentRenderUI: (request) => {
      delivery = request
      return new Promise(() => {})
    },
  })
  expect(widgetResult(result)).toMatchObject({ status: 'not_rendered' })
  expect(delivery?.acknowledge()).toBe(false)
})

test('cancelling a run invalidates a pending render acknowledgement', async () => {
  const controller = new AbortController()
  let delivery: RenderUIDelivery | undefined
  const result = await runProbe({
    signal: controller.signal,
    presentRenderUI: (request) => {
      delivery = request
      queueMicrotask(() => controller.abort())
    },
  })
  expect(result.runOutcome?.termination).toBe('cancelled')
  expect(delivery?.acknowledge()).toBe(false)
})
