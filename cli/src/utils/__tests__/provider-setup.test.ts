import { expect, test } from 'bun:test'

import {
  buildRouteEdit,
  describeProviderEditOutcome,
  readProviderEditArgs,
} from '../provider-setup'

test('parses explicit destinations and rejects unknown, repeated or stray flags', () => {
  expect(
    readProviderEditArgs('set default fixture/model --scope project'),
  ).toEqual({
    parts: ['set', 'default', 'fixture/model'],
    scope: 'project',
  })
  for (const value of [
    '--global',
    '--scope invalid',
    '--scope project --scope global',
    '--scope',
  ]) {
    expect(() => readProviderEditArgs(value)).toThrow(/scope|option/i)
  }
})

test('a route and its discovered model use the same scoped patch', () => {
  const option = {
    model: 'gateway/catalog/model#responses',
    providerId: 'gateway',
    providerModelId: 'catalog/model',
    api: 'responses' as const,
    discovered: true,
  }
  const intent = buildRouteEdit(
    { type: 'default' },
    option.model,
    'default',
    option,
  )
  expect(intent.patch).toEqual([
    { op: 'set', path: ['defaultModel'], value: option.model },
    { op: 'unset', path: ['defaultReasoningEffort'] },
  ])
  expect(intent.discoveredModel).toEqual(option)
})

test('distinguishes inactive, shadowed and no-op outcomes from an effective update', () => {
  for (const [status, message] of [
    ['inactive', /inactive/i],
    ['shadowed', /shadowed/i],
    ['no-op', /unchanged/i],
    ['effective', /effective/i],
  ] as const) {
    expect(
      describeProviderEditOutcome({ path: '/fixture/openbuff.json', status }),
    ).toMatch(message)
  }
})
