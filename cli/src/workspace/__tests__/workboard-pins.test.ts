import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createWorkboardPins } from '../workboard-pins'

const RECORD = 'workboard-pins.v1.json'
const LOCK = 'workboard-pins.v1.lock'
const localTest = test.skipIf(!['linux', 'darwin', 'win32'].includes(process.platform))

async function fixture(run: (f: { tmp: string; root: string; state: string }) => Promise<void>) {
  const tmp = await mkdtemp(path.join(tmpdir(), 'workboard-pins-'))
  try {
    const root = path.join(tmp, 'checkout')
    await mkdir(root)
    await run({ tmp, root, state: path.join(tmp, 'profile-state') })
  } finally { await rm(tmp, { recursive: true, force: true }) }
}

async function recordFor(root: string, state: string) {
  const canonical = await realpath(root)
  const { dev, ino } = await lstat(canonical, { bigint: true })
  const identity = createHash('sha256').update(JSON.stringify([canonical, String(dev), String(ino)])).digest('hex')
  const directory = path.join(state, 'editor-recovery', identity)
  return { identity, directory, filename: path.join(directory, RECORD) }
}

localTest('does not create state on read; reopens only private pin keys in insertion order', () => fixture(async ({ root, state, tmp }) => {
  const pins = createWorkboardPins(root, state)
  expect(await pins.list()).toEqual([])
  expect(await readdir(tmp)).toEqual(['checkout'])

  // Opaque keys are not filenames and are never trimmed or normalized.
  const key = '../ task:\0/e\u0301 🌱 '
  expect(await pins.toggle(key)).toEqual([key])
  expect(await pins.toggle('é')).toEqual([key, 'é'])
  const reopened = createWorkboardPins(root, state)
  expect(await reopened.list()).toEqual([key, 'é'])
  const { directory, filename, identity } = await recordFor(root, state)
  expect(JSON.parse(await readFile(filename, 'utf8'))).toEqual({ version: 1, root: identity, pins: [key, 'é'] })
  if (process.platform !== 'win32') {
    expect((await lstat(directory)).mode & 0o777).toBe(0o700)
    expect((await lstat(filename)).mode & 0o777).toBe(0o600)
  }
  expect(await reopened.toggle(key)).toEqual(['é'])
  expect(await reopened.toggle('é')).toEqual([])
  expect(await pins.list()).toEqual([])
  expect(await readdir(directory)).toEqual([RECORD])
  expect(await readdir(root)).toEqual([])
}))

localTest('bounds stable UTF-8 keys and rejects overflow without evicting existing pins', () => fixture(async ({ root, state, tmp }) => {
  const pins = createWorkboardPins(root, state)
  const maxKey = '🌱'.repeat(256)
  for (const key of ['', maxKey + 'x', '\ud800']) await expect(pins.toggle(key)).rejects.toThrow(/key/i)
  expect(await readdir(tmp)).toEqual(['checkout'])
  expect(await pins.toggle(maxKey)).toEqual([maxKey])

  // The JSON bound must accommodate maximal escaping of otherwise valid keys.
  const escaped = Array.from({ length: 47 }, (_, i) => String.fromCharCode(0x80 + i) + '\0'.repeat(1022))
  const full = [maxKey, ...escaped]
  const { filename, identity } = await recordFor(root, state)
  const before = JSON.stringify({ version: 1, root: identity, pins: full })
  await writeFile(filename, before)
  await expect(pins.toggle('one too many')).rejects.toThrow(/limit/i)
  expect(await readFile(filename, 'utf8')).toBe(before)
  expect(await pins.list()).toEqual(full)
  expect(await pins.toggle(maxKey)).toEqual(escaped)
  expect(await pins.toggle('one fits')).toEqual([...escaped, 'one fits'])
}))

localTest('keeps worktrees separate and refuses a record copied from a different root', () => fixture(async ({ root, state, tmp }) => {
  const otherRoot = path.join(tmp, 'other-checkout')
  await mkdir(otherRoot)
  const pins = createWorkboardPins(root, state)
  const other = createWorkboardPins(otherRoot, state)
  await pins.toggle('ours')
  expect(await other.list()).toEqual([])
  await other.toggle('theirs')
  expect(await pins.list()).toEqual(['ours'])
  expect(await other.list()).toEqual(['theirs'])
  const first = await recordFor(root, state)
  const second = await recordFor(otherRoot, state)
  const foreign = await readFile(first.filename, 'utf8')
  await writeFile(second.filename, foreign)
  await expect(other.list()).rejects.toThrow()
  await expect(other.toggle('new')).rejects.toThrow()
  expect(await readFile(second.filename, 'utf8')).toBe(foreign)
  expect(await pins.list()).toEqual(['ours'])
  expect(await readdir(otherRoot)).toEqual([])
}))

localTest('refuses a replaced checkout and never writes project-local state', () => fixture(async ({ root, state }) => {
  const inProject = createWorkboardPins(root, path.join(root, 'nested', 'state'))
  await expect(inProject.list()).rejects.toThrow()
  await expect(inProject.toggle('no')).rejects.toThrow()
  expect(await readdir(root)).toEqual([])

  const pins = createWorkboardPins(root, state)
  await pins.toggle('retained')
  const { filename } = await recordFor(root, state)
  const before = await readFile(filename, 'utf8')
  await rename(root, `${root}-old`)
  await mkdir(root)
  await expect(pins.list()).rejects.toThrow(/workspace.*changed/i)
  await expect(pins.toggle('new')).rejects.toThrow(/workspace.*changed/i)
  expect(await createWorkboardPins(root, state).list()).toEqual([])
  expect(await readFile(filename, 'utf8')).toBe(before)
  expect(await readdir(root)).toEqual([])
}))

localTest('rejects malformed, oversized, or unstable records without resetting them', () => fixture(async ({ root, state }) => {
  const pins = createWorkboardPins(root, state)
  await pins.toggle('retained')
  const { directory, filename, identity } = await recordFor(root, state)
  const record = { version: 1, root: identity, pins: ['retained'] }
  const invalid = [
    Buffer.from('{"version":1'),
    Buffer.from(JSON.stringify({ ...record, version: 2 })),
    Buffer.from(`{"version":1,"root":"other","root":"${identity}","pins":["retained"]}`),
    Buffer.from(JSON.stringify({ ...record, unexpected: 'metadata' })),
    Buffer.from(JSON.stringify({ ...record, pins: ['same', 'same'] })),
    Buffer.from(JSON.stringify({ ...record, pins: ['\udc00'] })),
    Buffer.from(JSON.stringify({ ...record, pins: ['é'.repeat(513)] })),
    Buffer.from(JSON.stringify({ ...record, pins: Array.from({ length: 49 }, (_, i) => String(i)) })),
    Buffer.concat([Buffer.from(`{"version":1,"root":"${identity}","pins":["`), Buffer.from([0xc0, 0xaf]), Buffer.from('"]}')]),
    Buffer.alloc(512 * 1024, 0x20),
  ]
  for (const bytes of invalid) {
    await writeFile(filename, bytes)
    await expect(pins.list()).rejects.toThrow()
    await expect(pins.toggle('new')).rejects.toThrow()
    expect((await readFile(filename)).equals(bytes)).toBe(true)
  }
  expect(await readdir(directory)).toEqual([RECORD])
}))

localTest('refuses a hard-linked record and does not initialize over a disappeared record', () => fixture(async ({ root, state }) => {
  const pins = createWorkboardPins(root, state)
  await pins.toggle('retained')
  const { directory, filename } = await recordFor(root, state)
  const alias = path.join(directory, 'hardlink')
  await link(filename, alias)
  await expect(pins.list()).rejects.toThrow()
  await expect(pins.toggle('new')).rejects.toThrow()
  await unlink(filename)
  await expect(pins.list()).rejects.toThrow(/changed|missing/i)
  await expect(pins.toggle('new')).rejects.toThrow(/changed|missing/i)
  expect((await readFile(alias, 'utf8'))).toContain('retained')
  expect(await readdir(directory)).toEqual(['hardlink'])
}))

localTest('refuses to follow a substituted checkout storage directory', () => fixture(async ({ root, state }) => {
  const pins = createWorkboardPins(root, state)
  await pins.toggle('retained')
  const { directory } = await recordFor(root, state)
  await rename(directory, `${directory}-old`)
  await mkdir(directory, { mode: 0o700 })
  await expect(pins.list()).rejects.toThrow()
  await expect(pins.toggle('new')).rejects.toThrow()
  expect(await readdir(directory)).toEqual([])
  expect(await readdir(`${directory}-old`)).toEqual([RECORD])
}))

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('refuses symlinks and public files without modifying their targets', () => fixture(async ({ root, state, tmp }) => {
  const pins = createWorkboardPins(root, state)
  const target = path.join(tmp, 'target')
  await mkdir(target, { mode: 0o700 })
  await symlink(target, state)
  await expect(pins.list()).rejects.toThrow()
  await expect(pins.toggle('new')).rejects.toThrow()
  expect(await readdir(target)).toEqual([])
  await unlink(state)

  await pins.toggle('retained')
  const { filename } = await recordFor(root, state)
  const before = await readFile(filename, 'utf8')
  await chmod(filename, 0o644)
  await expect(pins.list()).rejects.toThrow()
  await expect(pins.toggle('new')).rejects.toThrow()
  expect(await readFile(filename, 'utf8')).toBe(before)
  await chmod(filename, 0o600)
  const elsewhere = path.join(target, RECORD)
  await rename(filename, elsewhere)
  await symlink(elsewhere, filename)
  await expect(pins.list()).rejects.toThrow()
  await expect(pins.toggle('new')).rejects.toThrow()
  expect((await lstat(filename)).isSymbolicLink()).toBe(true)
  expect(await readFile(elsewhere, 'utf8')).toBe(before)
}))

localTest('serializes same-process UI toggles, including reopened stores', () => fixture(async ({ root, state }) => {
  const pins = createWorkboardPins(root, state)
  expect(await Promise.all([pins.toggle('first'), pins.toggle('second'), pins.toggle('first')])).toEqual([
    ['first'], ['first', 'second'], ['second'],
  ])
  await Promise.all([pins.toggle('third'), createWorkboardPins(root, state).toggle('fourth')])
  expect(new Set(await pins.list())).toEqual(new Set(['second', 'third', 'fourth']))
}))

localTest('reports a competing process lock, preserves pins, and can retry after release', () => fixture(async ({ root, state }) => {
  const pins = createWorkboardPins(root, state)
  await pins.toggle('retained')
  const { directory } = await recordFor(root, state)
  const lock = path.join(await realpath(directory), LOCK)
  const adapter = new URL('../../editor/editor-private-storage.ts', import.meta.url).href
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
    import { unlink } from 'node:fs/promises'
    import { createEditorPrivateStorage } from ${JSON.stringify(adapter)}
    const lock = ${JSON.stringify(lock)}
    const handle = await createEditorPrivateStorage(${JSON.stringify(root)}, ${JSON.stringify(state)}).createPrivateFile(lock)
    try {
      console.log('held')
      await Bun.stdin.text()
    } finally { await handle.close(); await unlink(lock) }
  `], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
  const stdout = child.stdout.getReader()
  try {
    expect(Buffer.from((await stdout.read()).value ?? []).toString().trim()).toBe('held')
    await expect(pins.toggle('new')).rejects.toThrow(/another writer/i)
    expect(await pins.list()).toEqual(['retained'])
    expect((await readdir(directory)).sort()).toEqual([RECORD, LOCK].sort())
  } finally {
    stdout.releaseLock()
    child.stdin.end()
    expect(await child.exited).toBe(0)
  }
  expect(await pins.toggle('new')).toEqual(['retained', 'new'])
  expect(await readdir(directory)).toEqual([RECORD])
}))
