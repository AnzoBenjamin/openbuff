import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, realpath } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'

import { startNativeRepositoryAuthority, nativeBinary } from './fixtures/native-repository-authority'
import { NativeRepositoryWriter, withNativeRepositoryAction } from '../services/native-repository-writer'
import { RepositoryAuthorityClient } from '../services/repository-authority-client'

const hash = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const nativeTest = test.skipIf(!nativeBinary || !['linux', 'darwin', 'win32'].includes(process.platform))
function action<T>(operation: () => T): T {
  const id = randomUUID()
  return withNativeRepositoryAction({ sessionId: 'native-platform', runId: id, turnId: id, taskId: 'file-group', actionId: id, attemptId: id }, operation)
}

nativeTest('native daemon transport, fenced groups, duplicate ownership and restart work through the SDK', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'ob-native-platform-'))
  const root = path.join(base, 'repo'), directory = path.join(base, 'authority')
  await mkdir(root)
  await writeFile(path.join(root, 'first.txt'), 'before\r\n🙂')
  await writeFile(path.join(root, 'second.txt'), 'second')
  let daemon: Awaited<ReturnType<typeof startNativeRepositoryAuthority>> | undefined
  let client: RepositoryAuthorityClient | undefined
  try {
    daemon = await startNativeRepositoryAuthority(root, directory)
    const opened = await RepositoryAuthorityClient.connect({ socketPath: daemon.socketPath })
    client = opened.client
    expect(opened.record.backend).toBe('native')
    expect(opened.record.epoch).toBe(2)
    if (process.platform === 'win32') expect(daemon.socketPath).toStartWith('\\\\.\\pipe\\openbuff-authority-')
    await expect(startNativeRepositoryAuthority(root, path.join(base, 'competitor'))).rejects.toThrow()

    const writer = await NativeRepositoryWriter.select(root, daemon.socketPath)
    expect(writer).toBeDefined()
    const result = await action(() => writer!.commitTransaction(randomUUID(), [
      { path: 'first.txt', content: 'after\r\n🙂', basis: hash('before\r\n🙂'), requireParent: true },
      { path: 'created.txt', content: 'created', basis: null, requireParent: true },
      { path: 'second.txt', content: null, basis: hash('second'), requireParent: true },
    ]))
    expect(result.status).toBe('committed')
    expect(await readFile(path.join(root, 'first.txt'), 'utf8')).toBe('after\r\n🙂')
    expect(await readFile(path.join(root, 'created.txt'), 'utf8')).toBe('created')
    await expect(readFile(path.join(root, 'second.txt'))).rejects.toThrow()

    // A stale member refuses the whole group before changing its eligible neighbor.
    await expect(action(() => writer!.commitTransaction(randomUUID(), [
      { path: 'first.txt', content: 'lost', basis: hash('before\r\n🙂'), requireParent: true },
      { path: 'created.txt', content: 'wrong', basis: hash('created'), requireParent: true },
    ]))).rejects.toThrow()
    expect(await readFile(path.join(root, 'created.txt'), 'utf8')).toBe('created')

    await daemon.stop(); daemon = undefined
    await expect(client.status()).rejects.toThrow()
    client.close(); client = undefined
    daemon = await startNativeRepositoryAuthority(root, directory, false)
    const restarted = await RepositoryAuthorityClient.connect({ socketPath: daemon.socketPath })
    client = restarted.client
    expect(restarted.record.epoch).toBe(2)
    expect(restarted.record.repositoryId).toBe(opened.record.repositoryId)
    const recovered = await client.request('recover-transactions', { epoch: 2 })
    expect(recovered.ok).toBe(true)
    expect(await readFile(path.join(root, 'first.txt'), 'utf8')).toBe('after\r\n🙂')
  } finally {
    client?.close(); await daemon?.stop()
    await rm(base, { recursive: true, force: true })
  }
}, 45_000)

nativeTest('daemon death during the publication checkpoint never replays the unapproved replacement', async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'ob-native-checkpoint-crash-')))
  const root = path.join(base, 'repo'), directory = path.join(base, 'authority')
  await mkdir(root); await writeFile(path.join(root, 'source'), 'original\r\n')
  let daemon: Awaited<ReturnType<typeof startNativeRepositoryAuthority>> | undefined
  try {
    daemon = await startNativeRepositoryAuthority(root, directory)
    const writer = await NativeRepositoryWriter.select(root, daemon.socketPath)
    const before = await lstat(path.join(root, 'source'), { bigint: true })
    // On Windows, Node's bigint `dev`/`ino` pair is not the same transport
    // identity as FILE_ID_INFO used by the native writer. Capture the native
    // identity through the guarded workspace reader for the checkpoint.
    const workspaceFiles = await import('../../../cli/src/workspace/workspace-files')
    const nativeIdentity = (await workspaceFiles.createLocalWorkspaceFiles(root).readFile('source')).mutationBasis?.native
    if (!nativeIdentity) throw new Error('Native workspace identity unavailable')
    let checked = false
    await expect(action(() => writer!.commitTransaction(randomUUID(), [{ path: 'source', content: 'unapproved',
      basis: hash('original\r\n'), expectedIdentity: nativeIdentity, requireParent: true,
    }], async () => {
      checked = true
      expect(await readFile(path.join(root, 'source'), 'utf8')).toBe('original\r\n')
      await daemon!.stop(); daemon = undefined
    }))).rejects.toThrow()
    expect(checked).toBe(true)
    daemon = await startNativeRepositoryAuthority(root, directory, false)
    const { client, record } = await RepositoryAuthorityClient.connect({ socketPath: daemon.socketPath })
    try {
      expect(record.backend).toBe('native')
      expect(await client.recoverTransactions(record.epoch)).toMatchObject({ transactions: [] })
      expect(await readFile(path.join(root, 'source'), 'utf8')).toBe('original\r\n')
      expect(await lstat(path.join(root, 'source'), { bigint: true })).toMatchObject({ dev: before.dev, ino: before.ino })
    } finally { client.close() }
  } finally { await daemon?.stop(); await rm(base, { recursive: true, force: true }) }
}, 45_000)

test.skipIf(!nativeBinary || process.platform !== 'darwin')('macOS native replacements, direct commits and moves retain ACL, xattrs, owner and mode', async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'ob-native-mac-metadata-')))
  const root = path.join(base, 'repo'); await mkdir(root)
  const source = path.join(root, 'source'), destination = path.join(root, 'moved')
  await writeFile(source, 'before', { mode: 0o751 })
  const user = execFileSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).trim()
  execFileSync('/bin/chmod', ['+a', `${user} allow read,write,readattr,writeattr,readextattr,writeextattr,readsecurity`, source])
  execFileSync('/usr/bin/xattr', ['-w', 'com.openbuff.fixture', 'exact attribute', source])
  const metadata = async (file: string) => {
    const stat = await lstat(file)
    const acl = execFileSync('/bin/ls', ['-lde', file], { encoding: 'utf8' }).split('\n').slice(1).join('\n')
    return { uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o7777, acl,
      xattr: execFileSync('/usr/bin/xattr', ['-p', 'com.openbuff.fixture', file], { encoding: 'utf8' }) }
  }
  const before = await metadata(source)
  const daemon = await startNativeRepositoryAuthority(root, path.join(base, 'authority'))
  try {
    const writer = await NativeRepositoryWriter.select(root, daemon.socketPath)
    expect((await action(() => writer!.commitTransaction(randomUUID(), [
      { path: 'source', basis: hash('before'), content: 'after', requireParent: true },
    ]))).status).toBe('committed')
    expect(await metadata(source)).toEqual(before)
    expect(await action(() => writer!.commit('source', 'direct', hash('after')))).toMatchObject({ applied: true })
    expect(await metadata(source)).toEqual(before)
    expect((await action(() => writer!.commitTransaction(randomUUID(), [
      { path: 'source', basis: hash('direct'), content: null, requireParent: true },
      { path: 'moved', basis: null, content: 'direct', requireParent: true, securityFrom: 'source', mode: before.mode },
    ]))).status).toBe('committed')
    expect(await metadata(destination)).toEqual(before)
    expect(await readFile(destination, 'utf8')).toBe('direct')
    await expect(lstat(source)).rejects.toThrow()
  } finally { await daemon.stop(); await rm(base, { recursive: true, force: true }) }
}, 45_000)

nativeTest('native transport refuses unknown protocol versions', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'ob-native-protocol-'))
  const root = path.join(base, 'repo'); await mkdir(root)
  const daemon = await startNativeRepositoryAuthority(root, path.join(base, 'authority'), false)
  try {
    await expect(RepositoryAuthorityClient.connect({ socketPath: daemon.socketPath, protocol: 0 })).rejects.toThrow()
    const { client, record } = await RepositoryAuthorityClient.connect({ socketPath: daemon.socketPath })
    expect(record.backend).toBe('ts'); client.close()
  } finally { await daemon.stop(); await rm(base, { recursive: true, force: true }) }
}, 30_000)
