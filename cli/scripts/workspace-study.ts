import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

import { getProjectStorageKey } from '../src/project-files'
import { createWorkspaceReviewStore } from '../src/workspace/workspace-review'

const tasks = ['citation', 'selection', 'review', 'stage', 'draft', 'decision'] as const
const observation = z
  .object({
    participant: z.number().int().min(1).max(5),
    version: z.enum(['baseline', 'candidate']),
    order: z.number().int().min(1).max(2),
    task: z.enum(tasks),
    seconds: z.number().finite().positive(),
    correct: z.boolean(),
    help: z.boolean(),
    wrongTarget: z.boolean(),
    draftLost: z.boolean(),
    attachmentLost: z.boolean(),
  })
  .strict()

export function studyTemplate() {
  return Array.from({ length: 5 }, (_, i) => i + 1).flatMap((participant) => {
    const versions = participant % 2 ? ['baseline', 'candidate'] : ['candidate', 'baseline']
    return versions.flatMap((version, i) =>
      tasks.map((task) => ({
        participant,
        version,
        order: i + 1,
        task,
        seconds: null,
        correct: null,
        help: null,
        wrongTarget: null,
        draftLost: null,
        attachmentLost: null,
      })),
    )
  })
}

export function scoreStudy(data: unknown) {
  const rows = z.array(observation).length(60).parse(data)
  for (const expected of studyTemplate()) {
    if (
      !rows.some(
        (r) =>
          r.participant === expected.participant &&
          r.version === expected.version &&
          r.task === expected.task &&
          r.order === expected.order,
      )
    )
      throw new Error('Incomplete, repeated or incorrectly counterbalanced observation.')
  }
  const scores = ['baseline', 'candidate'].map((version) => {
    const selected = rows.filter((r) => r.version === version)
    const byTask = tasks.map((task) => {
      const results = selected.filter((r) => r.task === task)
      return {
        task,
        unaidedWithin30s: results.filter(
          (r) =>
            r.correct &&
            !r.help &&
            r.seconds <= 30 &&
            !r.wrongTarget &&
            !r.draftLost &&
            !r.attachmentLost,
        ).length,
        medianSeconds: results.map((r) => r.seconds).sort((a, b) => a - b)[2],
      }
    })
    const incidents = selected.filter((r) => r.wrongTarget || r.draftLost || r.attachmentLost).length
    return {
      version,
      byTask,
      incidents,
      passed: incidents === 0 && byTask.every((t) => t.unaidedWithin30s >= 4),
    }
  })
  return { scores, candidatePassed: scores[1]!.passed }
}

export async function makeStudyFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-study-')))
  const root = join(base, 'project'),
    profile = join(base, 'profile')
  mkdirSync(root)
  mkdirSync(profile, { mode: 0o700 })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
      cwd: root,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    })
  git('init', '--quiet', '--template=')
  writeFileSync(
    join(root, 'queue.ts'),
    'export const retries = 1\nexport const delay = 5\nexport const name = "queue"\n',
  )
  writeFileSync(join(root, 'worker.ts'), 'export const workers = 2\n')
  writeFileSync(join(root, 'README.md'), 'Worker queue\n')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial')
  const chat = join(profile, 'projects', getProjectStorageKey(root), 'chats', 'study')
  mkdirSync(chat, { recursive: true })
  writeFileSync(
    join(profile, 'openbuff.json'),
    JSON.stringify({
      indexing: { enabled: false },
      defaultModel: 'fixture/test',
      providers: {
        fixture: { type: 'openai-compatible', models: ['test'], baseURL: 'http://127.0.0.1:1/v1' },
      },
    }),
  )
  writeFileSync(
    join(chat, 'chat-state.json'),
    JSON.stringify({
      version: 1,
      runState: { runOutcome: { termination: 'completed' } },
      messages: [
        {
          id: 'question',
          variant: 'user',
          content: 'Which line sets the delay?',
          timestamp: new Date(0).toISOString(),
        },
        {
          id: 'citation',
          variant: 'ai',
          isComplete: true,
          content: 'See `queue.ts:2` for the delay of 5.',
          timestamp: new Date(0).toISOString(),
        },
      ],
    }),
  )
  writeFileSync(
    join(root, 'queue.ts'),
    'export const retries = 3\nexport const delay = 15\nexport const name = "queue"\n',
  )
  writeFileSync(join(root, 'worker.ts'), 'export const workers = 4\n')
  writeFileSync(join(root, 'README.md'), 'Worker queue with retries\n')
  const notes = createWorkspaceReviewStore(root, join(profile, 'state', 'review-notes'))
  for (const file of ['worker.ts', 'README.md']) {
    await notes.add(
      {
        path: file,
        revision: 'study-' + file,
        startLine: 1,
        endLine: 2,
        patch: git('diff', '--', file).toString(),
      },
      'Review ' + file,
    )
  }
  return { base, root, profile }
}

if (import.meta.main) {
  const [op, file] = process.argv.slice(2)
  if (op === 'fixture') console.log(JSON.stringify(await makeStudyFixture(), null, 2))
  else if (op === 'template' && file)
    writeFileSync(file, JSON.stringify(studyTemplate(), null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  else if (op === 'score' && file) {
    const report = scoreStudy(JSON.parse(readFileSync(file, 'utf8')))
    console.log(JSON.stringify(report, null, 2))
    if (!report.candidatePassed) process.exitCode = 1
  } else throw new Error('Use fixture, template <new-file.json> or score <file.json>.')
}
