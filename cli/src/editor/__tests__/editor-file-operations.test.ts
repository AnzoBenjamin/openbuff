import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, lstat, rename, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createEditorPersistence } from '../editor-persistence'
import { createLocalWorkspaceFiles } from '../../workspace/workspace-files'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function fixture() {
  const temp = await mkdtemp(path.join(tmpdir(), 'ob-editor-files-'))
  const root = path.join(temp, 'project'); await mkdir(root)
  const persistence = createEditorPersistence(root, path.join(temp, 'state'))
  cleanups.push(() => rm(temp, { recursive: true, force: true }))
  cleanups.push(() => persistence.dispose())
  const source = path.join(root, 'file.ts')
  await writeFile(source, 'original\r\n', { mode: 0o751 })
  return { persistence, root, source }
}

test('new and Save As require absent destination and preserve recovery and exact UTF-8 bytes', async () => {
  const f = await fixture(), text = '\ufeffnew\r\n🙂'
  expect((await f.persistence.createFile({ path: 'new.ts', text })).status).toBe('saved')
  expect(await readFile(path.join(f.root, 'new.ts'), 'utf8')).toBe(text)
  expect((await f.persistence.saveAs({ path: 'new.ts', text: 'clobber' })).status).toBe('conflict')
  expect(await readFile(path.join(f.root, 'new.ts'), 'utf8')).toBe(text)
  expect((await f.persistence.listRecovery()).find(record => record.path === 'new.ts')?.text).toBe(text)
  expect((await f.persistence.saveAs({ path: 'missing/parent.ts', text })).status).toBe('unavailable')
})

test('guarded move keeps bytes and mode; existing destinations and stale sources refuse', async () => {
  const f = await fixture()
  await writeFile(path.join(f.root, 'exists.ts'), 'other')
  const request = { path: 'file.ts', destination: 'exists.ts', beforeHash: hash('original\r\n') }
  expect((await f.persistence.moveFile(request)).status).toBe('conflict')
  expect((await f.persistence.moveFile({ ...request, destination: 'moved.ts', beforeHash: hash('stale') })).status).toBe('conflict')
  expect((await f.persistence.moveFile({ ...request, destination: 'moved.ts' })).status).toBe('saved')
  expect(await readFile(path.join(f.root, 'moved.ts'), 'utf8')).toBe('original\r\n')
  expect((await lstat(path.join(f.root, 'moved.ts'))).mode & 0o777).toBe(0o751)
  expect(await f.persistence.readRecovery('file.ts')).toMatchObject({ text: 'original\r\n' })
  expect(await readFile(path.join(f.root, 'exists.ts'), 'utf8')).toBe('other')
})

test('delete retains exact preimage recovery and never removes a stale basis', async () => {
  const f = await fixture()
  expect((await f.persistence.deleteFile({ path: 'file.ts', beforeHash: hash('stale') })).status).toBe('conflict')
  expect((await f.persistence.deleteFile({ path: 'file.ts', beforeHash: hash('original\r\n') })).status).toBe('saved')
  expect(await f.persistence.readRecovery('file.ts')).toMatchObject({ baseText: 'original\r\n', text: 'original\r\n' })
  expect(await lstat(f.source).catch(() => undefined)).toBeUndefined()
})

test('Move and Delete reject an equal-byte replacement of the previewed source', async () => {
  const f = await fixture(), opened = await createLocalWorkspaceFiles(f.root).readFile('file.ts')
  expect(opened.mutationBasis?.cooperative).toBeDefined()
  const replacement = path.join(f.root, 'replacement')
  await writeFile(replacement, opened.text, { mode: 0o751 })
  const inode = (await lstat(replacement, { bigint: true })).ino
  await rename(replacement, f.source)
  const request = { path: opened.path, beforeHash: hash(opened.text), expectedIdentity: opened.mutationBasis }
  expect((await f.persistence.moveFile({ ...request, destination: 'moved.ts' })).status).toBe('conflict')
  expect((await f.persistence.deleteFile(request)).status).toBe('conflict')
  expect(await lstat(path.join(f.root, 'moved.ts')).catch(() => undefined)).toBeUndefined()
  expect((await lstat(f.source, { bigint: true })).ino).toBe(inode)
  expect(await readFile(f.source, 'utf8')).toBe(opened.text)
})

test('selected unavailable native/TS authority never falls back for file operations', async () => {
  const f = await fixture(), previous = process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = path.join(f.root, 'absent.sock')
  const selected = createEditorPersistence(f.root, path.join(path.dirname(f.root), 'state'))
  cleanups.push(() => selected.dispose())
  if (previous === undefined) delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  else process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = previous
  expect((await selected.createFile({ path: 'new.ts', text: 'never written' })).status).toBe('unavailable')
  expect((await selected.moveFile({ path: 'file.ts', destination: 'move.ts', beforeHash: hash('original\r\n') })).status).toBe('unavailable')
  expect((await selected.deleteFile({ path: 'file.ts', beforeHash: hash('original\r\n') })).status).toBe('unavailable')
  expect(await readFile(f.source, 'utf8')).toBe('original\r\n')
})
