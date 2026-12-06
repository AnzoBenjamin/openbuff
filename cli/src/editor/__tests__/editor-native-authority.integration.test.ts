import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, readFile, lstat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { startNativeRepositoryAuthority, nativeBinary } from '../../../../sdk/src/__tests__/fixtures/native-repository-authority'
import { createEditorPersistence } from '../editor-persistence'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
test.skipIf(!['linux', 'win32'].includes(process.platform) || !nativeBinary)('real native daemon guards human saves and dedicated file operations', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'ob-editor-native-'))
  const root = path.join(temp, 'project'), state = path.join(temp, 'private')
  await mkdir(root)
  const before = '\ufeffbase\r\n🙂\n', after = '\ufeffhuman\r\n🙂\n'
  await writeFile(path.join(root, 'one.ts'), before, { mode: 0o751 })
  const prior = process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  const daemon = await startNativeRepositoryAuthority(root, path.join(temp, 'daemon'))
  process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = daemon.socketPath
  const persistence = createEditorPersistence(root, state)
  try {
    const saved = await persistence.save({ path: 'one.ts', beforeHash: hash(before), text: after })
    expect(saved).toMatchObject({ status: 'saved' })
    expect(await readFile(path.join(root, 'one.ts'), 'utf8')).toBe(after)
    if (process.platform !== 'win32') expect((await lstat(path.join(root, 'one.ts'))).mode & 0o777).toBe(0o751)
    expect((await persistence.save({ path: 'one.ts', beforeHash: hash(before), text: 'stale' })).status).toBe('conflict')
    expect((await persistence.createFile({ path: 'new.ts', text: 'new\n' })).status).toBe('saved')
    expect((await persistence.createFile({ path: 'new.ts', text: 'clobber' })).status).toBe('conflict')
    expect((await persistence.moveFile({ path: 'one.ts', destination: 'moved.ts', beforeHash: hash(after) })).status).toBe('saved')
    expect(await readFile(path.join(root, 'moved.ts'), 'utf8')).toBe(after)
    if (process.platform !== 'win32') expect((await lstat(path.join(root, 'moved.ts'))).mode & 0o777).toBe(0o751)
    expect((await persistence.deleteFile({ path: 'moved.ts', beforeHash: hash(after) })).status).toBe('saved')
    expect((await persistence.listRecovery()).some(record => record.path === 'moved.ts')).toBe(true)
  } finally {
    await persistence.dispose(); await daemon.stop()
    if (prior === undefined) delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
    else process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = prior
    await rm(temp, { recursive: true, force: true })
  }
}, 20_000)
