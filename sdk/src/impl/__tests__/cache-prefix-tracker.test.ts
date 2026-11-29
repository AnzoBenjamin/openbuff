import { expect, test } from 'bun:test'

import { createCachePrefixTracker } from '../cache-prefix-tracker'

const root = [{ role: 'user', content: 'private fixture input' }]
const body = (history = root) => ({
  messages: [{ role: 'system', content: 'private policy fixture' }, ...history],
  tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
})

test('detects identical requests and append-only history without returning hashes or text', () => {
  const track = createCachePrefixTracker()
  expect(track('one', 'route', body())).toEqual({
    change: 'baseline',
    sharedHistoryBlocks: 0,
  })
  expect(track('one', 'route', JSON.stringify(body()))).toEqual({
    change: 'unchanged',
    sharedHistoryBlocks: 1,
  })
  expect(
    track(
      'one',
      'route',
      body([...root, { role: 'assistant', content: 'done' }]),
    ),
  ).toEqual({ change: 'appended', sharedHistoryBlocks: 1 })
})

test('labels the first changed section, route switches, and confirmed request trimming', () => {
  const track = createCachePrefixTracker()
  track('one', 'route', body())
  expect(track('one', 'route', { ...body(), tools: [] })).toEqual({
    change: 'changed',
    firstChanged: 'tools',
    sharedHistoryBlocks: 0,
  })
  expect(
    track('one', 'route', {
      ...body(),
      tools: [],
      messages: [{ role: 'system', content: 'changed' }, ...root],
    })?.firstChanged,
  ).toBe('system')
  expect(track('one', 'backup', body())?.firstChanged).toBe('route')
  expect(track('one', 'backup', body([]), true)).toEqual({
    change: 'compacted',
    firstChanged: 'history',
    sharedHistoryBlocks: 0,
  })
})

test('a relocated Anthropic cache hint does not look like new prompt text', () => {
  const track = createCachePrefixTracker()
  const text = { type: 'text', text: 'advisory context' }
  track('one', 'route', {
    messages: [
      {
        role: 'user',
        content: [{ ...text, cache_control: { type: 'ephemeral' } }],
      },
    ],
  })
  expect(
    track('one', 'route', {
      messages: [
        { role: 'user', content: [text] },
        { role: 'assistant', content: 'continue' },
      ],
    }),
  ).toEqual({ change: 'appended', sharedHistoryBlocks: 1 })
})

test('handles Responses input separately and refuses oversized or unknown shapes', () => {
  const track = createCachePrefixTracker()
  const request = { instructions: 'stable', input: root }
  expect(track('one', 'route', request)?.change).toBe('baseline')
  expect(track('two', 'route', request)?.change).toBe('baseline')
  expect(
    track('one', 'route', {
      instructions: 'stable',
      input: Array.from({ length: 1025 }, () => root[0]),
    }),
  ).toBeUndefined()
  expect(
    track('one', 'route', { arbitrary: 'not a known wire format' }),
  ).toBeUndefined()
  expect(track('one', 'route', request)?.change).toBe('unchanged')
})
