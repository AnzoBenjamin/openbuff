import { expect, test } from 'bun:test'
import path from 'node:path'

import { createWorkspaceSelectionAttachment } from '../source-selection'
import { canPersistWorkspaceText, parseWorkspaceAttachments } from '../workspace-attachment-codec'

const root = path.resolve('fixture')
const review = createWorkspaceSelectionAttachment({
  root, path: 'source.ts', kind: 'changes', startLine: 1, endLine: 2,
  revision: 'exact', truncated: false, text: '+ captured\r\n- previous\n',
}, 'review', { root, noteId: '01234567-1234-5678-abcd-012345678900', revision: 'exact' })!
const file = {
  kind: 'file', id: 'file', path: 'a.ts', filename: 'a.ts', sourceRoot: root,
  sourcePath: path.join(root, 'a.ts'), content: 'abc', status: 'ready', isDirectory: false,
  provenance: '@file selection', completeness: 'truncated', bytesRead: 3, totalBytes: 8,
} as const
const image = {
  kind: 'image', path: 'clipboard:copy.png', filename: 'copy.png', status: 'ready',
  processedImage: { base64: 'YWJj', mediaType: 'image/png' }, width: 1, height: 1, size: 3,
} as const

test('restores independent captures, retained failures and frozen review metadata in order', () => {
  const captures = [review, file, image, { kind: 'text' as const, id: 'text', content: 'abc', preview: 'abc', charCount: 3 },
    { ...file, id: 'folder', isDirectory: true, status: 'error' as const, note: 'unavailable',
      completeness: 'shallow-directory', entriesIncluded: 3, totalEntries: 12 },
    { ...image, id: 'failed', status: 'error' as const },
    { ...image, id: 'missing', status: 'error' as const, processedImage: undefined }]
  const parsed = parseWorkspaceAttachments(captures, root)
  expect(parsed).toEqual(captures)
  expect(parsed[1]).not.toBe(file)
  expect(Object.isFrozen(parsed[0])).toBe(true)
  expect(Object.isFrozen((parsed[0] as typeof review).reviewProvenance)).toBe(true)
  expect(parseWorkspaceAttachments([], root)).toEqual([])
})

test('refuses malformed, in-flight, duplicated, misdirected or altered captures as a unit', () => {
  for (const bad of [null, {}, [review, review], Array(65).fill(image),
    [{ ...review, content: review.content.replace('previous', 'modified') }],
    [{ ...review, reviewProvenance: { ...review.reviewProvenance, revision: 12 } }],
    [{ ...review, charCount: 0 }], [{ ...file, sourceRoot: path.dirname(root) }],
    [{ ...file, status: 'processing' }], [{ ...image, status: 'processing' }],
    [{ ...image, processedImage: undefined }], [{ ...image, processedImage: { base64: '%', mediaType: 'image/png' } }],
    [{ ...file, bytesRead: -1 }], [{ ...file, credentials: 'unexpected' }],
    [review, { ...file, content: 'API_KEY=private-value' }],
    [review, { ...file, content: '{"apiKey": "secret-literal-value"}' }],
  ]) expect(() => parseWorkspaceAttachments(bad, root)).toThrow()
  expect(() => parseWorkspaceAttachments([review], path.dirname(root))).toThrow()
})

test('allows ordinary TypeScript code annotations and property references while refusing credentials', () => {
  for (const safe of [
    'interface Options { token: string; password?: string; cancelToken: AbortSignal }',
    'return { kind: "ready", token: result.token, secret: config.secret }',
    'const token = preview.token',
  ]) {
    expect(canPersistWorkspaceText(safe)).toBe(true)
    expect(() => parseWorkspaceAttachments([review, { ...file, content: safe }], root)).not.toThrow()
  }
  for (const unsafe of [
    'API_KEY=sk-live-secret',
    '{"token": "super-secret-value"}',
    "const cfg = { 'password': 'my-password' }",
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345',
  ]) {
    expect(canPersistWorkspaceText(unsafe)).toBe(false)
  }
})
