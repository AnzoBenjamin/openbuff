import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { worktreeScope } from '@openbuff/sdk'

import { createRealExecutionProcessRecorder, createTerminalExecutionFixture } from '../../../../sdk/src/__tests__/fixtures/b19-terminal-execution'
import { killBackgroundJob } from '../../../../sdk/src/tools/background-jobs'
import { runTerminalCommand } from '../../../../sdk/src/tools/run-terminal-command'
import { readUiPreferences, saveReviewedUiPreferences } from '../../utils/settings'
import { inspectDockWorktree, isDockWorktreeCurrent, observeDockWorktree, openWorktreeDock, readDockWorktreeJob } from '../worktree-dock'
import { createWorkspaceReviewStore } from '../workspace-review'

async function fixture(run: (tmp: string, root: string, profile: string) => void | Promise<void>) {
  const tmp = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'openbuff-worktree-dock-'))
  const root = path.join(tmp, 'checkout')
  mkdirSync(root)
  try { await run(tmp, root, path.join(tmp, 'profile')) }
  finally { rmSync(tmp, { recursive: true, force: true }) }
}

const noteAnchor = { path: 'change.ts', revision: 'captured', startLine: 1, endLine: 1, patch: '+ retained' }
const notesPath = (profile: string) => path.join(profile, 'state', 'review-notes')

test('inspect captures the exact physical root, sanitizes short labels and rejects alternate spellings', () => fixture((tmp, root, profile) => {
  const entry = inspectDockWorktree(root, '  \x1b[31mTeam\x1b[0m\n\u202e Blue  ')
  expect(entry).toEqual({ root, identity: worktreeScope(root), label: 'checkout', group: 'Team Blue' })
  expect(isDockWorktreeCurrent(entry)).toBe(true)
  expect(inspectDockWorktree(root, 'x'.repeat(200)).group!.length).toBeLessThanOrEqual(64)
  expect(inspectDockWorktree(root, '\u202e\x1b[0m\n').group).toBeUndefined()
  for (const alias of ['checkout', `${root}${path.sep}`, `${tmp}${path.sep}.${path.sep}checkout`, 'https://example.com/checkout']) {
    expect(() => inspectDockWorktree(alias)).toThrow(/canonical|local/i)
  }
  const missing = path.join(tmp, 'missing\u202e')
  expect(() => inspectDockWorktree(missing)).toThrow(/directory/i)
  try { inspectDockWorktree(missing) } catch (error) { expect(String(error)).not.toContain(missing) }
  const file = path.join(tmp, 'not-a-directory')
  writeFileSync(file, 'contents')
  expect(() => inspectDockWorktree(file)).toThrow(/directory/i)
  // Inspect alone never records or reads sources.
  expect(existsSync(profile)).toBe(false)
}))

test.skipIf(process.platform === 'win32')('refuses symlink leaves and parents; display labels remove terminal and bidi controls', () => fixture((tmp, root) => {
  const real = path.join(root, 'child')
  mkdirSync(real)
  const alias = path.join(tmp, 'alias')
  symlinkSync(root, alias, 'dir')
  expect(() => inspectDockWorktree(alias)).toThrow(/alias|canonical/i)
  expect(() => inspectDockWorktree(path.join(alias, 'child'))).toThrow(/alias|canonical/i)
  expect(isDockWorktreeCurrent({ ...inspectDockWorktree(real), root: path.join(alias, 'child') })).toBe(false)
  const styled = path.join(tmp, 'pro\x1b[31mject\x1b[0m\n\u202e name')
  mkdirSync(styled)
  expect(inspectDockWorktree(styled).label).toBe('project name')
}))

test('keeps missing and replaced roots labelled; only explicit removal and new admission can change identity', () => fixture(async (tmp, root, profile) => {
  const dock = openWorktreeDock(profile)
  const entry = inspectDockWorktree(root, 'Group')
  expect(dock.add(entry)).toEqual([entry])
  renameSync(root, path.join(tmp, 'moved'))
  expect(openWorktreeDock(profile).list()).toEqual([entry])
  expect(isDockWorktreeCurrent(entry)).toBe(false)
  const missing = await observeDockWorktree(entry, profile)
  expect(missing).toEqual({ entry, unavailable: expect.stringMatching(/missing|unavailable/i) })
  mkdirSync(root)
  const replacement = inspectDockWorktree(root)
  expect(replacement.identity).not.toBe(entry.identity)
  expect(replacement.label).toBe(entry.label)
  expect(isDockWorktreeCurrent(entry)).toBe(false)
  expect(await observeDockWorktree(entry, profile)).toEqual({ entry, unavailable: expect.any(String) })
  expect(() => dock.add(entry)).toThrow(/changed|unavailable/i)
  expect(() => dock.add(replacement)).toThrow(/already|remove/i)
  expect(() => dock.remove(replacement)).toThrow(/review|entry/i)
  expect(dock.setGroup(entry, 'New group')).toEqual([{ ...entry, group: 'New group' }])
  expect(dock.remove(entry)).toEqual([])
  expect(dock.add(replacement)).toEqual([replacement])
}))

test('keeps same-name physical roots and profiles separate and returns immutable metadata', () => fixture(async (tmp, root, profile) => {
  const other = path.join(tmp, 'peer', path.basename(root))
  mkdirSync(other, { recursive: true })
  const a = inspectDockWorktree(root)
  const b = inspectDockWorktree(other, 'Peer')
  const dock = openWorktreeDock(profile)
  const peerProfile = path.join(tmp, 'peer-profile')
  const peerDock = openWorktreeDock(peerProfile)
  expect(a.label).toBe(b.label)
  expect(a.identity).not.toBe(b.identity)
  dock.add(a)
  expect(dock.add(b)).toEqual([a, b])
  const rows = openWorktreeDock(profile).list()
  expect(Object.isFrozen(rows)).toBe(true)
  expect(Object.isFrozen(rows[0])).toBe(true)
  expect(await observeDockWorktree(a, peerProfile)).toEqual({ entry: a, unavailable: expect.stringMatching(/not admitted/i) })
  expect(existsSync(peerProfile)).toBe(false)
  expect(peerDock.add(b)).toEqual([b])
  expect(peerDock.setGroup(b)).toEqual([inspectDockWorktree(other)])
  expect(openWorktreeDock(profile).list()).toEqual([a, b])
}))

test('patches only dock metadata; concurrent reviewed UI/dock writers cannot clobber each other', () => fixture((tmp, root, profile) => {
  const prior = process.env.OPENBUFF_CONFIG_DIR
  process.env.OPENBUFF_CONFIG_DIR = profile
  try {
    mkdirSync(profile, { mode: 0o700 })
    const filename = path.join(profile, 'settings.json')
    const keep = '"other" : {"theme":"inside", "precise": 9007199254740993, "string": "\\\"look, }"}'
    writeFileSync(filename, `{\n  ${keep},\n  "th\\u0065me": "dark"\n}\n`, { mode: 0o600 })
    const candidate = inspectDockWorktree(root)
    const reviewedDock = openWorktreeDock(profile)
    saveReviewedUiPreferences(readUiPreferences(), { theme: 'light' })
    const afterUi = readFileSync(filename, 'utf8')
    expect(() => reviewedDock.add(candidate)).toThrow(/changed/i)
    expect(readFileSync(filename, 'utf8')).toBe(afterUi)

    const reviewedUi = readUiPreferences()
    const dock = openWorktreeDock(profile)
    dock.add(candidate)
    expect(() => saveReviewedUiPreferences(reviewedUi, { autoCopySelection: false })).toThrow(/changed/i)
    expect(readFileSync(filename, 'utf8')).toContain(keep)
    expect(readFileSync(filename, 'utf8')).toContain('"th\\u0065me": "light"')
    saveReviewedUiPreferences(readUiPreferences(), { autoCopySelection: false })
    expect(readFileSync(filename, 'utf8')).toContain(`"worktreeDock": ${JSON.stringify([candidate])}`)
    expect(openWorktreeDock(profile).list()).toEqual([candidate])

    // Even an identical-byte settings replacement invalidates the review.
    const captured = openWorktreeDock(profile)
    const raw = readFileSync(filename, 'utf8')
    renameSync(filename, path.join(tmp, 'old-settings.json'))
    writeFileSync(filename, raw)
    expect(() => captured.remove(candidate)).toThrow(/changed/i)
    expect(readFileSync(filename, 'utf8')).toBe(raw)
  } finally {
    if (prior === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = prior
  }
}))

test('a missing profile is not created through an ancestor replaced after review', () => fixture((tmp, root) => {
  const parent = path.join(tmp, 'profiles'), profile = path.join(parent, 'new')
  mkdirSync(parent)
  const dock = openWorktreeDock(profile)
  const entry = inspectDockWorktree(root)
  renameSync(parent, path.join(tmp, 'previous-profiles'))
  mkdirSync(parent)
  expect(() => dock.add(entry)).toThrow(/profile changed/i)
  expect(existsSync(profile)).toBe(false)
  expect(openWorktreeDock(profile).add(entry)).toEqual([entry])
}))

test('opening an empty dock and observing cold state create nothing; cap rejects a thirteenth root', () => fixture(async (tmp, root, profile) => {
  const cwd = process.cwd()
  const dock = openWorktreeDock(profile)
  expect(dock.list()).toEqual([])
  expect(existsSync(profile)).toBe(false)
  const a = inspectDockWorktree(root)
  expect(await observeDockWorktree(a, profile)).toMatchObject({ unavailable: expect.any(String) })
  expect(readdirSync(tmp)).toEqual(['checkout'])
  dock.add(a)
  expect(await observeDockWorktree(a, profile)).toEqual({ entry: a, notes: [], jobs: [] })
  expect(readdirSync(profile)).toEqual(['settings.json'])
  expect(readdirSync(root)).toEqual([])
  expect(process.cwd()).toBe(cwd)
  for (let i = 1; i < 12; i++) {
    const next = path.join(tmp, `checkout-${i}`)
    mkdirSync(next)
    dock.add(inspectDockWorktree(next))
  }
  const overflow = path.join(tmp, 'overflow')
  mkdirSync(overflow)
  const filename = path.join(profile, 'settings.json')
  const raw = readFileSync(filename, 'utf8')
  expect(() => dock.add(inspectDockWorktree(overflow))).toThrow(/12|limit/i)
  expect(readFileSync(filename, 'utf8')).toBe(raw)
  expect(openWorktreeDock(profile).list()).toHaveLength(12)
}))

const noteTest = test.skipIf(!['linux', 'darwin', 'win32'].includes(process.platform))
noteTest('returns only notes for the admitted root within the selected profile, and discards revoked or replaced observations', () => fixture(async (tmp, root, profile) => {
  const peer = path.join(tmp, 'peer-root')
  mkdirSync(peer)
  const anotherProfile = path.join(tmp, 'another-profile')
  const entry = inspectDockWorktree(root)
  const dock = openWorktreeDock(profile)
  dock.add(entry)
  openWorktreeDock(anotherProfile).add(entry)
  const own = await createWorkspaceReviewStore(root, notesPath(profile)).add(noteAnchor, 'Our retained note')
  await createWorkspaceReviewStore(peer, notesPath(profile)).add(noteAnchor, 'Foreign worktree note')
  const other = await createWorkspaceReviewStore(root, notesPath(anotherProfile)).add(noteAnchor, 'Other profile note')
  expect(await observeDockWorktree(entry, profile)).toEqual({ entry, notes: [own], jobs: [] })
  expect(await observeDockWorktree(entry, anotherProfile)).toEqual({ entry, notes: [other], jobs: [] })
  const peerEntry = inspectDockWorktree(peer)
  dock.add(peerEntry)
  const mutable = { ...entry }
  const pending = observeDockWorktree(mutable, profile)
  Object.assign(mutable, peerEntry)
  expect(await pending).toEqual({ entry, notes: [own], jobs: [] })

  const revoked = observeDockWorktree(entry, profile)
  dock.remove(entry)
  expect(await revoked).toEqual({ entry, unavailable: expect.stringMatching(/admission/i) })
  dock.add(entry)
  const replaced = observeDockWorktree(entry, profile)
  renameSync(root, path.join(tmp, 'moved'))
  mkdirSync(root)
  expect(await replaced).toEqual({ entry, unavailable: expect.stringMatching(/changed|unavailable/i) })
}))

test.skipIf(process.platform !== 'linux')('refuses aliased note storage and reports partial data rather than an empty note list', () => fixture(async (tmp, root, profile) => {
  const entry = inspectDockWorktree(root)
  openWorktreeDock(profile).add(entry)
  const foreign = path.join(tmp, 'foreign-profile')
  await createWorkspaceReviewStore(root, notesPath(foreign)).add(noteAnchor, 'Not from this profile')
  symlinkSync(path.join(foreign, 'state'), path.join(profile, 'state'), 'dir')
  expect(await observeDockWorktree(entry, profile)).toEqual({ entry, jobs: [], unavailable: expect.stringMatching(/review notes/i) })
}))

test.skipIf(process.platform !== 'linux')('reads only same-process Jobs for the exact admitted root and rechecks the selected summary', () => fixture(async (tmp, root, profile) => {
  const other = path.join(tmp, 'other-root')
  mkdirSync(other)
  const a = inspectDockWorktree(root), b = inspectDockWorktree(other)
  const dock = openWorktreeDock(profile)
  dock.add(a)
  dock.add(b)
  const recorder = createRealExecutionProcessRecorder()
  const host = createTerminalExecutionFixture({ projectRoot: root, spawn: recorder.spawn })
  let jobId: string | undefined
  try {
    const response = await runTerminalCommand({
      command: 'exec sleep 30', process_type: 'BACKGROUND', cwd: root, projectRoot: root, timeout_seconds: 15,
      executionContext: host.context, terminalShell: { executable: '/bin/bash', args: ['-c'] },
      getTerminalLaunchMetadata: host.getTerminalLaunchMetadata,
    })
    jobId = (response[0]?.value as { jobId?: string } | undefined)?.jobId
    expect(jobId).toBeDefined()
    const launchCalls = recorder.calls.length
    expect(launchCalls).toBeGreaterThan(0)
    const expected = (await observeDockWorktree(a, profile)).jobs?.[0]
    expect(expected).toMatchObject({ jobId, state: 'running', canStop: false })
    expect((await observeDockWorktree(b, profile)).jobs).toEqual([])
    expect(readDockWorktreeJob(a, profile, expected!)).toEqual(expected)
    expect(readDockWorktreeJob(b, profile, expected!)).toBeUndefined()
    expect(readDockWorktreeJob(a, path.join(tmp, 'other-profile'), expected!)).toBeUndefined()
    expect(readDockWorktreeJob(a, profile, { ...expected!, runId: 'wrong' })).toBeUndefined()
    expect(readDockWorktreeJob(a, profile, { ...expected!, state: 'stopped' })).toBeUndefined()
    dock.remove(a)
    expect(readDockWorktreeJob(a, profile, expected!)).toBeUndefined()
    expect(recorder.calls).toHaveLength(launchCalls)
  } finally {
    if (jobId) killBackgroundJob(jobId, 'SIGKILL')
    host.dispose()
  }
}))
