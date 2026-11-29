import { expect, test } from 'bun:test'
import { findArchiveMatchSpan } from '../context-archive-spans'
import {
  createContextArchiveBody,
  pageContextArchiveBody,
} from '../context-archive-body'

test('points at a verified UTF-8 page around a late exact match', () => {
  const body = createContextArchiveBody(
    `${'🦉 λ filler\n'.repeat(1_000)}\nQuartzCutover uses key version Γ3. 🔎`,
  )
  const hit = findArchiveMatchSpan(
    body.text,
    'Please check quartzcutover!',
    83,
  )!
  expect(hit.startByte).toBeGreaterThan(10_000)
  expect(hit.endByte - hit.startByte).toBeLessThanOrEqual(83)
  const page = pageContextArchiveBody(body, {
    offsetBytes: hit.startByte,
    maxBytes: hit.endByte - hit.startByte,
    expectedSha256: body.sha256,
  })
  expect(page).toMatchObject({ startByte: hit.startByte, endByte: hit.endByte })
  expect('text' in page && page.text).toContain(
    'QuartzCutover uses key version Γ3.',
  )
  expect('text' in page && page.text).not.toContain('�')
})

test('prefers a span explaining multiple requested terms', () => {
  const text =
    'format\n' +
    'unrelated filler '.repeat(300) +
    'key version format belongs to QUARTZ migration'
  const hit = findArchiveMatchSpan(text, 'quartz format', 128)!
  expect(
    Buffer.from(text).subarray(hit.startByte, hit.endByte).toString('utf8'),
  ).toContain('format belongs to QUARTZ')
  expect(findArchiveMatchSpan(text, 'missing-fact')).toBeUndefined()
  expect(findArchiveMatchSpan(text, 'format', 0)).toBeUndefined()
})
