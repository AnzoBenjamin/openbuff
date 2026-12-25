import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { expect, test } from 'bun:test'

import { captureGateWorkspace } from '../gate-workspace'

const withWorktrees = (run: (left: string, right: string) => void) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-gate-workspace-'))
  try {
    const left = path.join(scratch, 'left')
    const right = path.join(scratch, 'right')
    fs.mkdirSync(left)
    fs.mkdirSync(right)
    run(left, right)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

const linuxTest = process.platform === 'linux' ? test : test.skip

test('captures and observes a regular workspace on every supported editor host', () => withWorktrees((left) => {
  const exact = Buffer.from('portable workspace\n')
  fs.writeFileSync(path.join(left, 'src.ts'), exact)
  const workspace = captureGateWorkspace(left)
  expect(workspace).toBeDefined()
  expect(workspace?.matchesCheckout(left)).toBe(true)
  expect(workspace?.observe('src.ts')).toEqual({
    kind: 'file',
    digest: createHash('sha256').update(exact).digest('hex'),
    byteLength: exact.length,
  })
}))

linuxTest('a linked Git worktree resolves its own HEAD and shared packed refs', () => withWorktrees((left, right) => {
  // A pre-push hook in a linked worktree can export GIT_DIR. Never let a
  // fixture's init, commit or pack-refs address the calling checkout.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git(left, 'init', '-q', '--template=')
  git(left, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Initialize fixture')
  git(left, 'worktree', 'add', '-q', '-b', 'linked-fixturé', right)
  const linked = captureGateWorkspace(right)!
  expect(linked.observeComparisonBasis?.()).toBe(git(right, 'rev-parse', 'HEAD'))
  expect(linked.observeGitHead?.()?.ref).toBe('refs/heads/linked-fixturé')
  git(left, 'pack-refs', '--all')
  expect(linked.observeComparisonBasis?.()).toBe(git(right, 'rev-parse', 'HEAD'))
  git(right, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Advance linked fixture')
  expect(linked.observeComparisonBasis?.()).toBe(git(right, 'rev-parse', 'HEAD'))
  expect(linked.observeComparisonBasis?.()).not.toBe(captureGateWorkspace(left)?.observeComparisonBasis?.())
}))

linuxTest('same relative path and bytes in separate worktrees never share a workspace identity', () => withWorktrees((left, right) => {
  const exact = Buffer.from('line\r\n😀\n')
  for (const root of [left, right]) fs.writeFileSync(path.join(root, 'src.ts'), exact)
  const a = captureGateWorkspace(left)!
  const b = captureGateWorkspace(right)!
  expect(a.identity).not.toBe(b.identity)
  expect(a.matchesCheckout(left)).toBe(true)
  expect(a.matchesCheckout(right)).toBe(false)
  expect(a.identity).toBe(captureGateWorkspace(left)?.identity)
  const observed = a.observe('src.ts')
  expect(observed).toEqual({ kind: 'file', digest: createHash('sha256').update(exact).digest('hex'), byteLength: exact.length })
  fs.writeFileSync(path.join(left, 'src.ts'), Buffer.from('LINE\r\n😀\n'))
  expect(a.observe('src.ts')).not.toEqual(observed)
  expect(b.observe('src.ts')).toEqual(observed)
}))

linuxTest('protected files, hard links, final links, and directory aliases are not read', () => withWorktrees((left, right) => {
  const outside = path.join(right, 'src.ts')
  fs.writeFileSync(outside, 'must not be read')
  fs.writeFileSync(path.join(left, '.env'), 'PRIVATE=secret')
  fs.symlinkSync(outside, path.join(left, 'file.ts'))
  // A present but unreadable final entry must not become deletion evidence.
  fs.symlinkSync(path.join(left, 'absent-target.ts'), path.join(left, 'dangling.ts'))
  fs.symlinkSync(right, path.join(left, 'dir'))
  fs.linkSync(outside, path.join(left, 'hard.ts'))
  const workspace = captureGateWorkspace(left)!
  for (const candidate of ['.env', 'file.ts', 'dangling.ts', 'dir/src.ts', 'hard.ts', '../right/src.ts']) {
    expect(workspace.observe(candidate).kind, candidate).toBe('unavailable')
  }
}))

linuxTest('typed absence is distinct from unavailable and a replaced root never rebinds', () => withWorktrees((left, right) => {
  const workspace = captureGateWorkspace(left)!
  expect(workspace.observe('missing.ts')).toEqual({ kind: 'absent' })
  fs.renameSync(left, path.join(right, 'old-left'))
  fs.mkdirSync(left)
  fs.writeFileSync(path.join(left, 'missing.ts'), 'replacement')
  expect(workspace.observe('missing.ts')).toEqual({ kind: 'unavailable', reason: 'changed' })
  expect(workspace.matchesCheckout(left)).toBe(false)
  expect(workspace.identity).not.toBe(captureGateWorkspace(left)?.identity)
}))

linuxTest('reviewed text keeps refusals, the BOM and its size bound, and rejects non-UTF-8 bytes', () => withWorktrees((left) => {
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('one\r\ntwo\n')])
  fs.writeFileSync(path.join(left, 'bom.ts'), bom)
  fs.writeFileSync(path.join(left, '.env'), 'PRIVATE=secret')
  fs.writeFileSync(path.join(left, 'binary.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x80]))
  fs.writeFileSync(path.join(left, 'large.ts'), Buffer.alloc(1024 * 1024 + 1, 0x61))
  const workspace = captureGateWorkspace(left)!
  expect(workspace.readReviewedText('bom.ts')).toEqual({
    kind: 'file',
    digest: createHash('sha256').update(bom).digest('hex'),
    byteLength: bom.length,
    text: '﻿one\r\ntwo\n',
  })
  expect(workspace.readReviewedText('.env')).toEqual({ kind: 'unavailable', reason: 'protected' })
  expect(workspace.readReviewedText('binary.bin')).toEqual({ kind: 'unavailable', reason: 'read-failed' })
  expect(workspace.readReviewedText('large.ts')).toEqual({ kind: 'unavailable', reason: 'too-large' })
  // The digest-only observation still reads the large file.
  expect(workspace.observe('large.ts').kind).toBe('file')
}))
