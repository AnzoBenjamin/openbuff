import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getProjectRoot, setProjectRoot } from '../../project-files'
import { createCompactionRecoveryPlanReader } from '../plan-compaction-recovery'

function fixture() {
  let previousRoot: string | undefined
  try {
    previousRoot = getProjectRoot()
  } catch {
    /* no current workspace */
  }
  const directory = mkdtempSync(join(tmpdir(), 'plan-recovery-'))
  const root = join(directory, 'workspace')
  mkdirSync(root)
  setProjectRoot(root)
  return {
    root,
    directory,
    write(session: string, name: string, text: string) {
      const dir = join(root, '.agents', 'sessions', session)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, name), text)
    },
    dispose() {
      if (previousRoot) setProjectRoot(previousRoot)
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

const linuxTest = process.platform === 'linux' ? test : test.skip
const state = (status: string, currentTask: string | null) =>
  JSON.stringify({ status, currentTask, updatedAt: '2026-01-01T00:00:00Z' })

linuxTest(
  'recovery reads live linked plan fields without copying plan bodies or using a global pointer',
  () => {
    const project = fixture()
    try {
      const read = createCompactionRecoveryPlanReader(project.root)
      const slug = 'release.md'
      project.write(
        slug,
        'SPEC.md',
        '# Release\n## Requirements\n- Preserve compatibility\n## Details\nNever project this paragraph.\n',
      )
      project.write(
        slug,
        'PLAN.md',
        '# Plan\n<!-- current-task: A.2 -->\n- [x] A.1 Completed task\n- [~] A.2 Active task\n- [!] A.3 Waiting on review\n',
      )
      project.write(
        slug,
        'STATUS.md',
        'Old next action: repeat the completed task.\n',
      )
      project.write(slug, 'STATE.json', state('executing', 'A.1'))
      writeFileSync(join(project.root, '.agents', 'ACTIVE_SESSION'), 'other\n')
      const recovery = read(slug)
      expect(recovery).toEqual({
        session: slug,
        phase: 'executing',
        currentTask: { id: 'A.2', title: 'Active task', status: 'in_progress' },
        requirements: ['Preserve compatibility'],
        blockers: ['A.3: Waiting on review'],
        nextAction: 'Continue A.2: Active task',
        artifactPaths: ['SPEC.md', 'PLAN.md', 'STATUS.md'].map(
          (name) => `.agents/sessions/${slug}/${name}`,
        ),
      })
      project.write(slug, 'STATE.json', state('completed', 'A.2'))
      // Even a PLAN.md that still annotates and marks a task in progress cannot
      // re-open a terminal session or repeat stale STATUS.md instructions.
      expect(read(slug)).toEqual({
        session: slug,
        phase: 'completed',
        artifactPaths: recovery!.artifactPaths,
      })
    } finally {
      project.dispose()
    }
  },
)

linuxTest(
  'omits missing, unknown, and finished work; refuses unsafe artifacts and slugs',
  () => {
    const project = fixture()
    try {
      const read = createCompactionRecoveryPlanReader(project.root)
      project.write(
        'release',
        'PLAN.md',
        '# Plan\n<!-- current-task: A.1 -->\n- [x] A.1 Finished\n- [/] A.2 Cancelled\n',
      )
      project.write('release', 'STATE.json', state('active', 'A.1'))
      expect(read('release')).toEqual({
        session: 'release',
        phase: 'active',
        artifactPaths: ['.agents/sessions/release/PLAN.md'],
      })
      project.write('release', 'STATE.json', 'not a state file')
      expect(read('release')).toEqual({
        session: 'release',
        artifactPaths: ['.agents/sessions/release/PLAN.md'],
      })
      expect(read('../release')).toBeUndefined()
      expect(read('.agents/sessions/release')).toBeUndefined()
      expect(read('release\n')).toBeUndefined()
      expect(read('missing')).toBeUndefined()
      symlinkSync(
        join(project.root, '.agents/sessions/release/PLAN.md'),
        join(project.root, '.agents/sessions/release/SPEC.md'),
      )
      expect(read('release')).toBeUndefined()
    } finally {
      project.dispose()
    }
  },
)

linuxTest(
  'refuses a changed selected workspace and a replacement at the same path',
  () => {
    const project = fixture()
    try {
      project.write('release', 'PLAN.md', '# Original\n')
      const read = createCompactionRecoveryPlanReader(project.root)
      expect(read('release')?.session).toBe('release')
      setProjectRoot(project.directory)
      expect(read('release')).toBeUndefined()
      setProjectRoot(project.root)
      renameSync(project.root, join(project.directory, 'previous-workspace'))
      project.write('release', 'PLAN.md', '# Replacement\n')
      expect(read('release')).toBeUndefined()
    } finally {
      project.dispose()
    }
  },
)
