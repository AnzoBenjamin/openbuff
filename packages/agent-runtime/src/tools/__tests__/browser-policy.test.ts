import { describe, expect, test } from 'bun:test'

import { checkBrowserActionPolicy } from '@codebuff/common/tools/browser-policy'

const tab = (operation: string) => ({ type: 'tab', operation })
const diagnose = (...actions: unknown[]) => ({
  type: 'diagnose',
  steps: actions.map((action) => ({ action })),
})

const inspectionActions = [
  { type: 'start', url: 'about:blank' },
  { type: 'navigate', url: 'about:blank' },
  { type: 'snapshot' },
  { type: 'screenshot' },
  { type: 'design_tokens', selector: 'main' },
  { type: 'wait_for', selector: 'main' },
  { type: 'scroll', selector: 'main' },
  { type: 'pdf' },
  { type: 'pixel_diff', expectedImagePath: 'expected.png' },
  tab('list'),
  tab('switch'),
  { type: 'stop' },
]

const interactionActions = [
  ...[
    'click',
    'type',
    'key',
    'mouse',
    'hover',
    'drag',
    'select',
    'upload',
    'evaluate',
    'cookie',
    'storage',
    'network',
    'viewport',
    'recording',
  ].map((type) => ({ type })),
  tab('create'),
  tab('close'),
]

describe('checkBrowserActionPolicy', () => {
  test.each([undefined, 'read-only', 'allow_interactions', null, true])(
    'policy %j allows inspection only',
    (interactionPolicy) => {
      for (const action of inspectionActions) {
        expect(
          checkBrowserActionPolicy(action, { interactionPolicy }),
        ).toBeUndefined()
      }
      for (const action of interactionActions) {
        expect(
          checkBrowserActionPolicy(action, { interactionPolicy }),
        ).toContain('read-only')
      }
    },
  )

  test('only an explicit opt-in outside plan lineage permits interactions', () => {
    for (const action of interactionActions) {
      expect(
        checkBrowserActionPolicy(action, {
          interactionPolicy: 'allow-interactions',
        }),
      ).toBeUndefined()
      const refusal = checkBrowserActionPolicy(action, {
        interactionPolicy: 'allow-interactions',
        planOnly: true,
      })
      expect(refusal).toContain('plan-only ancestry')
      expect(refusal).not.toContain('allow-interactions')
    }
  })

  test('diagnose checks every nested action, including steps beyond maxSteps', () => {
    const context = { planOnly: true, interactionPolicy: 'allow-interactions' }
    const inspection = diagnose(
      { type: 'scroll' },
      diagnose(tab('list'), tab('switch')),
    )
    expect(checkBrowserActionPolicy(inspection, context)).toBeUndefined()

    const interaction = {
      ...diagnose({ type: 'snapshot' }, diagnose(tab('close'))),
      maxSteps: 1,
    }
    expect(checkBrowserActionPolicy(interaction, context)).toContain(
      'plan-only ancestry',
    )
    expect(checkBrowserActionPolicy(interaction, {})).toContain(
      'allow-interactions',
    )
    expect(
      checkBrowserActionPolicy(interaction, {
        interactionPolicy: 'allow-interactions',
      }),
    ).toBeUndefined()
  })

  test('unknown and malformed action shapes fail closed for inspection', () => {
    const cyclic = diagnose()
    cyclic.steps.push({ action: cyclic })
    for (const action of [
      'snapshot',
      undefined,
      { type: 'not-a-real-action' },
      { type: 'tab' },
      tab('LIST'),
      { type: 'diagnose', steps: 2 },
      { type: 'diagnose', steps: [null] },
      { type: 'diagnose', steps: [{ action: 'snapshot' }] },
      diagnose(diagnose({ type: 'not-a-real-action' })),
      cyclic,
    ]) {
      expect(checkBrowserActionPolicy(action, {})).toContain('read-only')
    }
  })
})
