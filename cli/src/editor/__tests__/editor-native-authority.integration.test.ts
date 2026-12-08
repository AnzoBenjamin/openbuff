import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, readFile, lstat, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { startNativeRepositoryAuthority, nativeBinary } from '../../../../sdk/src/__tests__/fixtures/native-repository-authority'
import { createEditorPersistence } from '../editor-persistence'
import { createLocalWorkspaceFiles } from '../../workspace/workspace-files'
import { NativeRepositoryWriter, withNativeRepositoryAction } from '@openbuff/sdk'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
test.skipIf(!['linux', 'darwin', 'win32'].includes(process.platform) || !nativeBinary)('real native daemon guards human saves and dedicated file operations', async () => {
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
    const files = createLocalWorkspaceFiles(root)
    const opened = await files.readFile('one.ts')
    const saved = await persistence.save({ path: 'one.ts', beforeHash: hash(before), text: after,
      expectedIdentity: opened.mutationBasis })
    expect(saved).toMatchObject({ status: 'saved', mutationBasis: { native: expect.any(Object) } })
    expect(await readFile(path.join(root, 'one.ts'), 'utf8')).toBe(after)
    if (process.platform !== 'win32') expect((await lstat(path.join(root, 'one.ts'))).mode & 0o777).toBe(0o751)
    expect((await persistence.save({ path: 'one.ts', beforeHash: hash(before), text: 'stale' })).status).toBe('conflict')
    expect((await persistence.createFile({ path: 'new.ts', text: 'new\n' })).status).toBe('saved')
    expect((await persistence.createFile({ path: 'new.ts', text: 'clobber' })).status).toBe('conflict')
    const beforeMove = await files.readFile('one.ts')
    expect((await persistence.moveFile({ path: 'one.ts', destination: 'moved.ts', beforeHash: hash(after),
      expectedIdentity: beforeMove.mutationBasis })).status).toBe('saved')
    expect(await readFile(path.join(root, 'moved.ts'), 'utf8')).toBe(after)
    if (process.platform !== 'win32') expect((await lstat(path.join(root, 'moved.ts'))).mode & 0o777).toBe(0o751)
    const moved = await files.readFile('moved.ts')
    expect((await persistence.deleteFile({ path: 'moved.ts', beforeHash: hash(after), expectedIdentity: moved.mutationBasis })).status).toBe('saved')
    expect((await persistence.listRecovery()).some(record => record.path === 'moved.ts')).toBe(true)

    const atLimit = 'x'.repeat(256 * 1024), source = path.join(root, 'boundary.ts')
    await writeFile(source, atLimit)
    const boundary = await files.readFile('boundary.ts')
    const crossed = await persistence.save({ path: 'boundary.ts', beforeHash: hash(atLimit), text: atLimit + '🙂',
      expectedIdentity: boundary.mutationBasis })
    if (crossed.status !== 'saved') throw new Error(crossed.message)
    expect((await files.readFile('boundary.ts')).truncated).toBe(true)
    const secondText = atLimit + '🙂\r\n'
    const second = await persistence.save({ path: 'boundary.ts', beforeHash: crossed.revision, text: secondText,
      expectedIdentity: crossed.mutationBasis })
    if (second.status !== 'saved') throw new Error(second.message)
    expect(await readFile(source, 'utf8')).toBe(secondText)

    const replacement = path.join(root, 'replacement')
    await writeFile(replacement, secondText)
    await rename(replacement, source)
    const stale = second.mutationBasis?.native
    if (!stale) throw new Error('Missing verified native postimage')
    const writer = await NativeRepositoryWriter.select(root, daemon.socketPath)
    if (!writer) throw new Error('Native writer was not selected')
    const id = 'equal-byte-replacement'
    // Send the stale identity straight to the daemon using the editor's relative
    // path contract. Windows TEMP may be a lexical alias of the physical root;
    // a path refusal, including an editor-side read, cannot satisfy this assertion.
    await expect(withNativeRepositoryAction({ sessionId: 'test', runId: id, turnId: id, taskId: id, actionId: id, attemptId: id },
      () => writer.commitTransaction(id, [{ path: 'boundary.ts', basis: `sha256:${second.revision}`, expectedIdentity: stale,
        content: 'never written', requireParent: true }]))).rejects.toMatchObject({ code: 'basis-conflict' })
    expect(await readFile(source, 'utf8')).toBe(secondText)
  } finally {
    await persistence.dispose(); await daemon.stop()
    if (prior === undefined) delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
    else process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = prior
    await rm(temp, { recursive: true, force: true })
  }
}, 20_000)
