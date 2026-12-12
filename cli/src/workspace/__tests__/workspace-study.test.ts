import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { makeStudyFixture, scoreStudy, studyTemplate } from '../../../scripts/workspace-study'
import { createWorkspaceReviewStore } from '../workspace-review'

test('study scorer rejects incomplete, duplicate or unbalanced evidence and counts losses and assistance', () => {
  const template = studyTemplate()
  expect(() => scoreStudy(template)).toThrow()
  const sample = template.map((row) => ({
    ...row,
    seconds: 30,
    correct: true,
    wrongTarget: false,
    help: false,
    draftLost: false,
    attachmentLost: false,
  }))
  expect(scoreStudy(sample).candidatePassed).toBe(true)
  expect(() => scoreStudy([...sample.slice(1), sample[1]])).toThrow()
  expect(() => scoreStudy([{ ...sample[0], order: 2 }, ...sample.slice(1)])).toThrow()
  const candidates = sample.filter((r) => r.version === 'candidate' && r.task === 'citation')
  candidates[0]!.attachmentLost = true
  expect(scoreStudy(sample).candidatePassed).toBe(false)
  candidates[0]!.attachmentLost = false
  candidates[0]!.seconds = 31
  expect(scoreStudy(sample).candidatePassed).toBe(true)
  candidates[1]!.help = true
  expect(scoreStudy(sample).candidatePassed).toBe(false)
})

test('study project includes three changed files and two real pending review notes', async () => {
  const { root, profile, base } = await makeStudyFixture()
  try {
    expect(
      execFileSync('git', ['diff', '--name-only'], { cwd: root, encoding: 'utf8' }).trim().split('\n'),
    ).toEqual(['README.md', 'queue.ts', 'worker.ts'])
    const notes = await createWorkspaceReviewStore(root, join(profile, 'state', 'review-notes')).list()
    expect(notes.filter((n) => !n.resolved)).toHaveLength(2)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
