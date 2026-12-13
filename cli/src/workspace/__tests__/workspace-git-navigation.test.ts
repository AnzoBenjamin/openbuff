import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readBlameCapture, readHistoryPage, readRevisionFile } from '../workspace-git-navigation'
import { createGitCheckout } from '../workspace-git-observe'

import type { GitCheckout } from '../workspace-git-observe'

const roots: string[] = []
const command = (cwd: string, ...args: string[]) => runCommand(cwd, args)
const runCommand = (cwd: string, args: string[], input?: string) => {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^git_/i.test(key)) delete env[key]
  return execFileSync('git', args, { cwd, input, encoding: 'utf8', env: {
    ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  } })
}
const oid = (root: string) => command(root, 'rev-parse', 'HEAD').trim()
const commit = (root: string, subject: string) => {
  command(root, 'add', '-Af', '--', '.')
  command(root, '-c', 'core.hooksPath=', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', subject)
  return oid(root)
}
async function fixture(path = 'file.txt', text = 'one\ntwo\nthree\n') {
  const root = await mkdtemp(join(tmpdir(), 'openbuff-navigation-'))
  roots.push(root)
  command(root, 'init', '--quiet', '--template=')
  command(root, 'config', 'user.email', 'private-attribution@example.invalid')
  command(root, 'config', 'user.name', 'Fixture')
  await writeFile(join(root, path), text)
  const initial = commit(root, 'initial')
  return { root, path, initial, git: await createGitCheckout(root)() }
}
async function importHistory(root: string, count: number, subject = 'update') {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`
  const commits = Array.from({ length: count }, (_, i) =>
    `commit refs/heads/bounded\ncommitter Fixture <private@example.invalid> ${1_000_000_000 + i} +0000\n` +
    data(`${subject} ${i}`) + `M 100644 inline file.txt\n` + data(`line ${i}\n`) + '\n').join('')
  runCommand(root, ['fast-import', '--quiet'], commits)
  command(root, 'symbolic-ref', 'HEAD', 'refs/heads/bounded')
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('structured historical Git navigation', () => {
  test('replays rename chains across pages and keeps the old tip after HEAD changes', async () => {
    const { root, initial, git } = await fixture('old name 雪.txt')
    let path = 'old name 雪.txt'
    let content = 'one\ntwo\nthree\n'
    const steps: Array<{ path: string; previousPath: string | undefined }> = []
    const stream: string[] = []
    const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`
    for (let i = 1; i <= 85; i++) {
      let previousPath: string | undefined
      if (i === 5 || i === 45) {
        previousPath = path
        path = i === 5 ? 'middle name é.txt' : 'current name λ.txt'
      } else {
        content = `change ${i}\n`
      }
      steps.push({ path, previousPath })
      stream.push(
        `commit refs/heads/rename-chain\n` +
          `committer Fixture <private-attribution@example.invalid> ${1_000_000_000 + i} +0000\n` +
          data(`change ${i}`) +
          (i === 1 ? `from ${initial}\n` : '') +
          (previousPath ? `D ${previousPath}\n` : '') +
          `M 100644 inline ${path}\n` +
          data(content) +
          '\n',
      )
    }
    runCommand(root, ['fast-import', '--quiet'], stream.join(''))
    command(root, 'symbolic-ref', 'HEAD', 'refs/heads/rename-chain')
    command(root, 'reset', '--hard', '--quiet')
    const importedCommits = command(root, 'log', '--reverse', '--format=%H', `${initial}..HEAD`)
      .trim()
      .split(/\r?\n/)
    expect(importedCommits).toHaveLength(steps.length)
    const expected = [
      { commit: initial, path: 'old name 雪.txt', previousPath: undefined as string | undefined },
      ...steps.map((step, index) => ({ commit: importedCommits[index]!, ...step })),
    ]
    const first = await readHistoryPage(git, path)
    expect(first.entries).toHaveLength(40)
    expect(first.tip).toBe(oid(root))
    expect(first.next).toEqual({ tip: first.tip, path, offset: 40 })
    await writeFile(join(root, path), 'new HEAD\n')
    commit(root, 'HEAD moved')
    const second = await readHistoryPage(git, path, undefined, first.next)
    const third = await readHistoryPage(git, path, undefined, second.next)
    expect(second.tip).toBe(first.tip)
    expect(third.next).toBeUndefined()
    const entries = [...first.entries, ...second.entries, ...third.entries]
    expect(entries.map(({ commit, path, previousPath }) => ({ commit, path, previousPath }))).toEqual(expected.reverse())
    for (const entry of entries) {
      expect(entry.date).toMatch(/^\d{4}-\d\d-\d\d$/)
      expect(entry.parents).toHaveLength(entry.commit === initial ? 0 : 1)
    }
    expect((await readRevisionFile(git, entries[40]!)).location.path).toBe(entries[40]!.path)
    const currentIndex = await readFile(join(root, '.git/index'))
    await readHistoryPage(git, path, undefined, first.next)
    expect(await readFile(join(root, '.git/index'))).toEqual(currentIndex)
  }, 60_000)

  test('enforces the 1000-entry ceiling with a bounded final page', async () => {
    const { root, git, path } = await fixture()
    await importHistory(root, 1002)
    const tip = oid(root)
    const page = await readHistoryPage(git, path, undefined, { tip, path, offset: 960 })
    expect(page.entries).toHaveLength(40)
    expect(page.entries[0]!.subject).toBe('update 41')
    expect(page.entries.at(-1)!.subject).toBe('update 2')
    expect(page.next).toBeUndefined()
    expect(page.notice).toContain('1000')
  }, 30_000)

  test('refuses incomplete history and blame records at their output bounds', async () => {
    const { root, git, path } = await fixture()
    await importHistory(root, 41, 's'.repeat(55_000))
    const page = await readHistoryPage(git, path)
    expect(page.entries).toEqual([])
    expect(page.next).toBeUndefined()
    expect(page.notice).toContain('2 MiB')
    // A large commit subject is repeated in line porcelain and can exceed its cap
    // even when the captured source blob itself is small.
    await writeFile(join(root, path), 'line\n'.repeat(100))
    command(root, 'add', '--', path)
    runCommand(root, ['-c', 'commit.gpgSign=false', 'commit', '--quiet', '--file=-'], 's'.repeat(55_000))
    const blame = await readBlameCapture(git, path)
    expect(blame.lines).toEqual([])
    expect(blame.notice).toContain('2 MiB')
  }, 30_000)

  test('uses literal revision paths, exact regular blobs and immutable captured identities', async () => {
    const path = process.platform === 'win32' ? '[odd] 雪.txt' : ':(glob)*[odd] 雪.txt'
    const { root, initial, git } = await fixture(path, 'captured 雪\n')
    await writeFile(join(root, path), 'worktree bytes\n')
    const location = { commit: initial, path, line: 1 }
    const result = await readRevisionFile(git, location)
    expect(result).toMatchObject({ location, text: 'captured 雪\n', truncated: false })
    expect(result.blob).toBe(command(root, '--literal-pathspecs', 'rev-parse', `${initial}:${path}`).trim())
    location.path = 'changed by caller'
    expect(result.location.path).toBe(path)
    expect(Object.isFrozen(result.location)).toBe(true)
    expect(Object.isFrozen(result)).toBe(true)
    await expect(readRevisionFile(git, { commit: 'HEAD', path })).rejects.toThrow(/full.*commit/i)
    await expect(readRevisionFile(git, { commit: initial.slice(0, 12), path })).rejects.toThrow(/full.*commit/i)
    await expect(readRevisionFile(git, { commit: result.blob, path })).rejects.toThrow(/commit/i)
    await expect(readRevisionFile(git, { commit: initial, path, line: 0 })).rejects.toThrow(/line/i)
  })

  test('returns honest binary, non-UTF-8 and size notices without fabricated text', async () => {
    const { root, git } = await fixture()
    await writeFile(join(root, 'binary'), Buffer.from([65, 0, 66]))
    await writeFile(join(root, 'invalid'), Buffer.from([0xff]))
    await writeFile(join(root, 'large'), '雪'.repeat(100_000))
    const head = commit(root, 'special contents')
    for (const path of ['binary', 'invalid']) {
      expect(await readRevisionFile(git, { commit: head, path })).toMatchObject({
        text: '', truncated: false, notice: expect.stringMatching(/binary|UTF-8/),
      })
      expect(await readBlameCapture(git, path)).toMatchObject({ lines: [], notice: expect.stringMatching(/binary|UTF-8/) })
    }
    const large = await readRevisionFile(git, { commit: head, path: 'large' })
    expect(large.truncated).toBe(true)
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(256 * 1024)
    expect(large.notice).toContain('256 KiB')
  }, 30_000)

  test('keeps a deletion at the deleting commit and refuses a missing file rather than borrowing its parent', async () => {
    const { root, git, initial, path } = await fixture()
    await rm(join(root, path))
    const deleted = commit(root, 'delete file')
    const page = await readHistoryPage(git, path)
    expect(page.entries.map(entry => entry.commit)).toEqual([deleted, initial])
    await expect(readRevisionFile(git, page.entries[0]!)).rejects.toThrow(/regular file.*present|unavailable/i)
    await expect(readBlameCapture(git, path)).rejects.toThrow(/regular file.*present|unavailable/i)
    expect((await readRevisionFile(git, page.entries[1]!)).text).toBe('one\ntwo\nthree\n')
    await expect(readRevisionFile(git, { commit: initial, path: 'missing' })).rejects.toThrow(/present|unavailable/)
    expect(await readHistoryPage(git, 'missing')).toMatchObject({ entries: [], notice: expect.stringContaining('No matching') })
  })

  test('refuses directory, symlink and gitlink tree entries', async () => {
    const { root, initial, git } = await fixture()
    const blob = command(root, 'rev-parse', `${initial}:file.txt`).trim()
    command(root, 'update-index', '--add', '--cacheinfo', `120000,${blob},link`)
    command(root, 'update-index', '--add', '--cacheinfo', `160000,${initial},submodule`)
    command(root, 'update-index', '--add', '--cacheinfo', `100644,${blob},directory/child`)
    command(root, '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'nonregular entries')
    for (const path of ['link', 'submodule', 'directory']) {
      await expect(readRevisionFile(git, { commit: oid(root), path })).rejects.toThrow(/regular file/)
      await expect(readBlameCapture(git, path)).rejects.toThrow(/regular file/)
    }
  })

  test('captures attribution jumps to original filenames and line numbers from the exact committed blob', async () => {
    const old = process.platform === 'win32' ? 'old name 雪.txt' : 'old "quote"\\\t雪\n\x01file.txt'
    const { root, initial, git } = await fixture(old, 'keep\nchange\nlast\n')
    const path = 'renamed é.txt'
    command(root, 'mv', '--', old, path)
    commit(root, 'rename')
    await writeFile(join(root, path), 'insert\nkeep\nchanged\nlast\n')
    const head = commit(root, 'insert and change')
    await writeFile(join(root, path), 'uncaptured working bytes\n')
    const capture = await readBlameCapture(git, path)
    expect(capture.location).toEqual({ commit: head, path })
    expect(capture.lines.map(line => line.text)).toEqual(['insert', 'keep', 'changed', 'last'])
    expect(capture.lines[1]).toMatchObject({ line: 2, origin: { commit: initial, path: old, line: 1 }, boundary: true })
    expect(capture.lines[3]).toMatchObject({ line: 4, origin: { commit: initial, path: old, line: 3 }, boundary: true })
    expect(capture.lines[2]).toMatchObject({ line: 3, origin: { commit: head, path, line: 3 }, boundary: false })
    for (const line of capture.lines) {
      const original = await readRevisionFile(git, line.origin)
      expect(original.text.split('\n')[line.origin.line! - 1]).toBe(line.text)
    }
    expect(JSON.stringify(capture)).not.toContain('private-attribution@example.invalid')
    expect(Object.isFrozen(capture.lines)).toBe(true)
    expect((await readBlameCapture(git, old, undefined, initial)).lines).toHaveLength(3)
  })

  test('handles empty files, CRLF, a missing terminal newline and literal porcelain-looking text', async () => {
    const text = 'filename pretend\r\n\tboundary\nlast'
    const { root, git, path } = await fixture('file.txt', text)
    expect((await readBlameCapture(git, path)).lines.map(line => line.text)).toEqual(text.split('\n'))
    await writeFile(join(root, path), '')
    commit(root, 'empty file')
    expect(await readBlameCapture(git, path)).toMatchObject({ lines: [], notice: expect.stringContaining('empty') })
    expect((await readRevisionFile(git, { commit: oid(root), path })).text).toBe('')
  })

  test('caps blame at 2000 lines and refuses blobs above 2 MiB', async () => {
    const { root, git, path } = await fixture('file.txt', 'line\n'.repeat(2000) + 'unshown\n')
    const capture = await readBlameCapture(git, path)
    expect(capture.lines).toHaveLength(2000)
    expect(capture.notice).toContain('2000')
    expect(capture.lines.at(-1)?.line).toBe(2000)
    await writeFile(join(root, path), 'a'.repeat(2 * 1024 * 1024 + 1))
    commit(root, 'oversized blame')
    expect(await readBlameCapture(git, path)).toMatchObject({ lines: [], notice: expect.stringContaining('2 MiB') })
  })

  test('clearly labels shallow history and shallow attribution without fetching', async () => {
    const { root, initial, path } = await fixture()
    await writeFile(join(root, path), 'changed\n')
    const head = commit(root, 'second')
    const shallow = await mkdtemp(join(tmpdir(), 'openbuff-navigation-shallow-'))
    roots.push(shallow)
    command(shallow, 'clone', '--quiet', '--depth=1', '--no-local', `file://${root}`, '.')
    const checkout = await createGitCheckout(shallow)()
    const page = await readHistoryPage(checkout, path)
    expect(page.entries.map(entry => entry.commit)).toEqual([head])
    expect(page.entries[0]!.parents).toEqual([initial])
    expect(page.notice).toContain('shallow')
    expect((await readBlameCapture(checkout, path)).notice).toContain('shallow')
    await expect(readRevisionFile(checkout, { commit: initial, path })).rejects.toThrow()
  })

  test('rejects invalid cursors and sensitive paths including rename and blame origins', async () => {
    const { root, git, initial, path } = await fixture('.env', 'SECRET_VALUE\n')
    command(root, 'mv', '--', '.env', 'public.txt')
    commit(root, 'rename sensitive origin')
    for (const fn of [
      () => readHistoryPage(git, path),
      () => readRevisionFile(git, { commit: initial, path }),
      () => readBlameCapture(git, path, undefined, initial),
      () => readHistoryPage(git, 'public.txt'),
      () => readBlameCapture(git, 'public.txt'),
    ]) await expect(fn()).rejects.toThrow(/Sensitive/)
    for (const offset of [-1, 1000, 1.5, Number.MAX_SAFE_INTEGER]) {
      await expect(readHistoryPage(git, 'public.txt', undefined, { tip: initial, path: 'public.txt', offset })).rejects.toThrow(/cursor|1000/i)
    }
    await expect(readHistoryPage(git, 'public.txt', undefined, { tip: initial, path: 'different', offset: 0 })).rejects.toThrow(/cursor/i)
    await expect(readHistoryPage(git, 'public.txt', undefined, { tip: 'HEAD', path: 'public.txt', offset: 0 })).rejects.toThrow(/full.*commit/i)
    for (const path of ['../outside', '/absolute', '.git/config']) {
      await expect(readHistoryPage(git, path)).rejects.toThrow(/invalid/)
    }
  })

  test('honors pre-cancellation and checks configuration before and after observations', async () => {
    const { root, git, initial, path } = await fixture()
    const signal = AbortSignal.abort()
    await expect(readHistoryPage(git, path, signal)).rejects.toThrow(/cancelled/)
    await expect(readRevisionFile(git, { commit: initial, path }, signal)).rejects.toThrow(/cancelled/)
    await expect(readBlameCapture(git, path, signal)).rejects.toThrow(/cancelled/)
    const controller = new AbortController()
    const cancelled: GitCheckout = { ...git, run: async (...args) => {
      const result = await git.run(...args)
      controller.abort()
      return result
    } }
    await expect(readBlameCapture(cancelled, path, controller.signal)).rejects.toThrow(/cancelled/)
    command(root, 'config', 'navigation.changed', 'true')
    await expect(readHistoryPage(git, path)).rejects.toThrow(/configuration changed/)
    const fresh = await createGitCheckout(root)()
    let reads = 0
    const changed: GitCheckout = { ...fresh, run: async (...args) => {
      const result = await fresh.run(...args)
      if (++reads === 1) command(root, 'config', 'navigation.changed', 'again')
      return result
    } }
    await expect(readRevisionFile(changed, { commit: initial, path })).rejects.toThrow(/configuration changed/)
  })

  test('keeps all observations local and read-only, and leaves an unborn object store empty', async () => {
    const { root, git, initial, path } = await fixture()
    const index = await readFile(join(root, '.git/index'))
    const objects = (await readdir(join(root, '.git/objects'), { recursive: true })).sort()
    const calls: string[][] = []
    const checked: GitCheckout = { ...git, run: (args, ...rest) => {
      calls.push([...args])
      return git.run(args, ...rest)
    } }
    await readHistoryPage(checked, path)
    await readRevisionFile(checked, { commit: initial, path })
    await readBlameCapture(checked, path)
    expect(calls.flat().some(arg => /^(?:fetch|checkout|update-index|hash-object|write-tree)$/.test(arg))).toBe(false)
    expect(await readFile(join(root, '.git/index'))).toEqual(index)
    expect((await readdir(join(root, '.git/objects'), { recursive: true })).sort()).toEqual(objects)
    const empty = await mkdtemp(join(tmpdir(), 'openbuff-navigation-empty-'))
    roots.push(empty)
    command(empty, 'init', '--quiet', '--template=')
    const before = (await readdir(join(empty, '.git/objects'), { recursive: true })).sort()
    const checkout = await createGitCheckout(empty)()
    await expect(readHistoryPage(checkout, path)).rejects.toThrow(/HEAD|commit/)
    await expect(readBlameCapture(checkout, path)).rejects.toThrow(/HEAD|commit/)
    expect((await readdir(join(empty, '.git/objects'), { recursive: true })).sort()).toEqual(before)
  })
})
