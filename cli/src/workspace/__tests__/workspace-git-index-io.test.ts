import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'

import {
  captureGitWorktree, fdPath, gitChildDirectoryPath, gitIndexCommand, gitNullDevice, holdGitDirectory, identity,
  publishGitIndexBlob, publishGitIndexLock, readGitIndexFile, unlinkGitIndexOwned, verifyGitDirectory,
} from '../workspace-git-index-io'

async function withFixture(action: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'openbuff-git-io-'))
  try { await action(await realpath(root)) }
  finally { await rm(root, { recursive: true, force: true }) }
}

const fixtureGit = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitNullDevice },
})

test('held Git directories work in-process and across the Git child boundary', () => withFixture(async root => {
  fixtureGit(root, 'init', '--quiet', '--template=')
  if (process.platform === 'win32') await writeFile(join(root, 'git.exe'), 'not an admitted executable')
  const checkout = await holdGitDirectory(root)
  try {
    const git = await holdGitDirectory(join(fdPath(checkout), '.git'))
    try {
      expect((await checkout.stat({ bigint: true })).isDirectory()).toBe(true)
      const childPath = await gitChildDirectoryPath(git)
      if (process.platform === 'linux') {
        expect(fdPath(git)).toMatch(/^\/proc\/self\/fd\/\d+$/)
        expect(childPath).toMatch(new RegExp(`^/proc/${process.pid}/fd/\\d+$`))
      } else {
        expect(fdPath(git)).toBe(join(root, '.git'))
        expect(childPath).toBe(join(root, '.git'))
      }
      const result = await gitIndexCommand(root, ['rev-parse', '--is-inside-work-tree'], { gitDir: childPath })
      expect(result.output.toString().trim()).toBe('true')
    } finally { await git.close() }
    await expect(verifyGitDirectory(git)).rejects.toThrow(/not held/)
  } finally { await checkout.close() }
}))

test('namespace changes are refused or prevented while a Git directory is held', () => withFixture(async root => {
  const original = join(root, 'checkout'), displaced = join(root, 'displaced')
  await mkdir(original)
  const held = await holdGitDirectory(original)
  try {
    // Windows can prevent displacement via sharing rules, or allow a POSIX-style
    // rename while retaining the old handle. In the latter case a separately
    // created replacement must never satisfy the pin or reach a Git child.
    const moved = await rename(original, displaced).then(() => true, error => {
      if (process.platform === 'win32' && ['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) return false
      throw error
    })
    if (!moved) {
      await verifyGitDirectory(held)
      expect(await realpath(original)).toBe(original)
    } else {
      await mkdir(original)
      await expect(verifyGitDirectory(held)).rejects.toThrow(/changed|aliases/i)
      await expect(gitChildDirectoryPath(held)).rejects.toThrow(/changed|aliases/i)
      if (process.platform === 'linux') {
        const reopened = await realpath(fdPath(held))
        expect(reopened).toBe(displaced)
      }
    }
  } finally { await held.close() }
}))

test('worktree capture checks source scope, ancestors, nested checkouts and cancellation', () => withFixture(async root => {
  const source = join(root, 'source'), other = join(root, 'other')
  await Promise.all([mkdir(source), mkdir(other)])
  await Promise.all([writeFile(join(source, 'selected'), 'selected bytes'), writeFile(join(other, 'selected'), 'outside bytes')])
  await mkdir(join(other, 'nested'))
  const linked = join(root, 'redirected')
  await symlink(other, linked, process.platform === 'win32' ? 'junction' : 'dir')
  await link(join(other, 'selected'), join(root, 'hardlinked'))
  const held = await holdGitDirectory(root)
  try {
    expect((await captureGitWorktree(held, 'source/selected'))?.bytes.toString()).toBe('selected bytes')
    expect(await captureGitWorktree(held, 'missing/selected')).toBeNull()
    await expect(captureGitWorktree(held, '../selected')).rejects.toThrow(/invalid change path/)
    await expect(captureGitWorktree(held, 'redirected/selected')).rejects.toThrow(/symlink|reparse/i)
    await expect(holdGitDirectory(join(linked, 'nested'))).rejects.toThrow(/symlink|reparse/i)
    await expect(captureGitWorktree(held, 'source/selected', AbortSignal.abort())).rejects.toThrow(/cancelled/)
    await mkdir(join(source, '.git'))
    await expect(captureGitWorktree(held, 'source/selected')).rejects.toThrow(/Nested Git/)
    await expect(captureGitWorktree(held, 'hardlinked')).rejects.toThrow(/single-link/)
    expect(await readFile(join(other, 'selected'), 'utf8')).toBe('outside bytes')
  } finally { await held.close() }
}))

test('publishes only the matching inert blob and never replaces an existing object', () => withFixture(async root => {
  const objects = join(root, 'objects')
  await mkdir(objects)
  const bytes = Buffer.from('selected exact blob bytes\n')
  const encoded = Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])
  const oid = createHash('sha1').update(encoded).digest('hex')
  const bucket = join(objects, oid.slice(0, 2)), file = join(bucket, oid.slice(2))
  const git = await holdGitDirectory(root)
  try {
    await expect(publishGitIndexBlob(git, oid, bytes, AbortSignal.abort())).rejects.toThrow(/cancelled/)
    await expect(publishGitIndexBlob(git, oid, Buffer.from('incorrect'))).rejects.toThrow(/object ID/)
    expect(await readdir(objects)).toEqual([])
    await publishGitIndexBlob(git, oid, bytes)
    const present = (await readGitIndexFile(file, 4096))!
    expect(inflateSync(present.bytes)).toEqual(encoded)
    await publishGitIndexBlob(git, oid, bytes)
    expect(await readdir(bucket)).toEqual([oid.slice(2)])
    await rm(file)
    await writeFile(file, 'foreign object')
    await expect(publishGitIndexBlob(git, oid, bytes)).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe('foreign object')
    expect(await readdir(bucket)).toEqual([oid.slice(2)])
  } finally { await git.close() }
}))

test('blob publication refuses a redirected object bucket', () => withFixture(async root => {
  const objects = join(root, 'objects'), outside = join(root, 'outside')
  await Promise.all([mkdir(objects), mkdir(outside)])
  const bytes = Buffer.from('bounded object bytes')
  const oid = createHash('sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  await symlink(outside, join(objects, oid.slice(0, 2)), process.platform === 'win32' ? 'junction' : 'dir')
  const git = await holdGitDirectory(root)
  try {
    await expect(publishGitIndexBlob(git, oid, bytes)).rejects.toThrow(/symlink|reparse/i)
    expect(await readdir(outside)).toEqual([])
  } finally { await git.close() }
}))

test('index publication checks consent and ownership and preserves a foreign lock', () => withFixture(async root => {
  const index = join(root, 'index'), lock = join(root, 'index.lock')
  await writeFile(index, 'original index')
  const git = await holdGitDirectory(root)
  try {
    const owned = await open(join(fdPath(git), 'prepared'), 'wx')
    const lockFile = await open(join(fdPath(git), 'index.lock'), 'wx')
    try {
      const unrelated = await owned.stat({ bigint: true })
      const actual = await lockFile.stat({ bigint: true })
      expect(identity(unrelated)).not.toBe(identity(actual))
      await lockFile.writeFile('prepared index')
      await lockFile.sync()
      if (process.platform === 'win32') await lockFile.close()
      await expect(publishGitIndexLock(git, unrelated, () => {})).rejects.toThrow(/Ownership/)
      await unlinkGitIndexOwned(join(fdPath(git), 'index.lock'), unrelated, git)
      await expect(publishGitIndexLock(git, actual, () => { throw new Error('consent expired') })).rejects.toThrow(/consent expired/)
      expect(await readFile(index, 'utf8')).toBe('original index')
      expect(await readFile(lock, 'utf8')).toBe('prepared index')
      await publishGitIndexLock(git, actual, () => {})
      expect(await readFile(index, 'utf8')).toBe('prepared index')
      await expect(readFile(lock)).rejects.toThrow(/ENOENT/)
    } finally { await Promise.all([lockFile.close(), owned.close()]) }
  } finally { await git.close() }
}))

test.skipIf(process.platform !== 'win32')('Windows index publication refuses a reparse destination and leaves its lock intact', () => withFixture(async root => {
  const outside = join(root, 'other'), index = join(root, 'index'), lock = join(root, 'index.lock')
  await mkdir(outside)
  await writeFile(join(outside, 'sentinel'), 'outside bytes')
  await symlink(outside, index, 'junction')
  const staged = await open(lock, 'wx')
  const owned = await (async () => {
    try {
      await staged.writeFile('prepared index')
      await staged.sync()
      return await staged.stat({ bigint: true })
    } finally { await staged.close() }
  })()
  const git = await holdGitDirectory(root)
  try {
    await expect(publishGitIndexLock(git, owned, () => {})).rejects.toThrow(/reparse/i)
    expect(await readFile(join(index, 'sentinel'), 'utf8')).toBe('outside bytes')
    expect(await readFile(lock, 'utf8')).toBe('prepared index')
  } finally { await git.close() }
}))

test.skipIf(process.platform !== 'win32')('Windows Git holds refuse namespaces, streams and noncanonical names', () => withFixture(async root => {
  for (const path of [String.raw`\\server\share\git`, `\\\\?\\${root}`, `${root}:alternate`, `${root}.`])
    await expect(holdGitDirectory(path)).rejects.toThrow()
  await mkdir(join(root, 'ActualName'))
  await expect(holdGitDirectory(join(root, 'actualname'))).rejects.toThrow(/aliases/)
}))
