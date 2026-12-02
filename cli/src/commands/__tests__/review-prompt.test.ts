import { expect, test } from 'bun:test'

import { buildReviewCommand, parseReviewCommand } from '../prompt-builders'

test('review presets preserve the actual comparison or evidence gap', () => {
  expect(parseReviewCommand(buildReviewCommand('branch'))).toEqual({ kind: 'commits', base: 'main', head: 'HEAD' })
  expect(parseReviewCommand(buildReviewCommand('conversation'))).toEqual({ kind: 'conversation' })
  expect(parseReviewCommand(buildReviewCommand('uncommitted'))).toEqual({ kind: 'uncommitted' })
})

test('direct and picker custom review use the same bounded comparison syntax', () => {
  expect(parseReviewCommand('/review compare HEAD to release')).toEqual(parseReviewCommand('/review release..HEAD'))
  expect(parseReviewCommand('/review --base release --head next -- focus on errors')).toEqual({ kind: 'commits', base: 'release', head: 'next', focus: 'focus on errors' })
  expect(parseReviewCommand('/review inspect changes')).toEqual({ kind: 'custom', request: 'inspect changes' })
  expect(parseReviewCommand('/review --base release --typo head')).toEqual({ kind: 'custom', request: '--base release --typo head' })
})

test('an ambiguous or unsupported range cannot change the requested baseline', () => {
  for (const input of ['release...HEAD', 'release..HEAD..next', '--base release..HEAD', '--base --head', '--uncommitted --base release']) {
    expect(parseReviewCommand(`/review ${input}`)).toEqual({ kind: 'custom', request: input })
  }
  expect(parseReviewCommand('/review HEAD~2..refs/heads/topic')).toEqual({ kind: 'commits', base: 'HEAD~2', head: 'refs/heads/topic' })
})
