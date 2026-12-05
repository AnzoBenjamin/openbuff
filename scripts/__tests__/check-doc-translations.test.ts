import { expect, test } from 'bun:test'
import { documentStructure, sourceDigest } from '../check-doc-translations'

test('translation structure ignores headings and inline names inside fenced examples', () => {
  const source = '# Heading\n\nUse `runId`.\n\n```md\n## Example heading\nUse `other`.\n```\n\n## Details\n'
  expect(documentStructure(source)).toEqual({
    headings: [1, 2],
    fences: ['```md\n## Example heading\nUse `other`.\n```'],
    inlineCode: ['runId'],
  })
})

test('inline contract names retain duplicate occurrences across translated prose', () => {
  const a = documentStructure('Use `runId` and `runId` with `agentId`.')
  const b = documentStructure('使用 `agentId`，并结合 `runId` 和 `runId`。')
  expect(a.inlineCode).toEqual(b.inlineCode)
  expect(documentStructure('使用 `agentId` 和 `runId`。').inlineCode).not.toEqual(a.inlineCode)
})

test('long fences can contain shorter fences and unclosed examples fail', () => {
  const text = '````markdown\n```ts\nconst x = 1\n```\n````'
  expect(documentStructure(text).fences).toEqual([text])
  expect(() => documentStructure('```ts\nconst x = 1')).toThrow('Unclosed Markdown fence')
})

test('multiline inline contracts normalize CommonMark whitespace', () => {
  expect(documentStructure('Use `read_files\nBACKGROUND` here.').inlineCode)
    .toEqual(documentStructure('使用 `read_files BACKGROUND`。').inlineCode)
})

test('source digest changes even when headings and examples are unchanged', () => {
  const a = '# Contract\nA cancelled run is cancelled.\n'
  const b = '# Contract\nA cancelled run is completed.\n'
  expect(documentStructure(a)).toEqual(documentStructure(b))
  expect(sourceDigest(a)).not.toBe(sourceDigest(b))
})
