import { describe, expect, test } from 'bun:test'

import {
  buildReviewPrompt,
  buildReviewPromptFromArgs,
} from '../prompt-builders'

describe('/review workflow', () => {
  test.each([
    ['conversation', 'all changes made in this conversation'],
    ['uncommitted', 'uncommitted changes'],
    ['branch', 'this branch compared to main'],
  ] as const)(
    'preserves the %s scope and requests independent static review',
    (scope, target) => {
      const prompt = buildReviewPrompt(scope)
      expect(prompt).toContain(target)
      expect(prompt).toContain('code-reviewer')
      expect(prompt).toContain('deduplicate')
      expect(prompt).toContain('Do not run tests')
      expect(prompt).not.toContain('@thinker')
    },
  )

  test('treats direct arguments and picker custom scope identically', () => {
    expect(buildReviewPrompt('custom', 'compare HEAD to release')).toBe(
      buildReviewPromptFromArgs(' compare HEAD to release '),
    )
  })
})
