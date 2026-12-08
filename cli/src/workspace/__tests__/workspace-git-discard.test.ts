import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { nativeBinary, startNativeRepositoryAuthority } from '../../../../sdk/src/__tests__/fixtures/native-repository-authority'
import { createEditorPersistence } from '../../editor/editor-persistence'
import { createLocalWorkspaceFiles } from '../workspace-files'
import { createLocalWorkspaceGit } from '../workspace-git'
import { createLocalWorkspaceGitDiscard } from '../workspace-git-discard'

import type { WorkspaceGitDiscardOptions, WorkspaceGitDiscardPreview } from '../workspace-git-discard'

const windows = process.platform === 'win32'
const nullConfig = windows ? 'NUL' : '/dev/null'
const selected = windows ? 'nested/a [literal] file.ts' : 'nested/a [literal]* file.ts'
const original = 'at HEAD\r\n'
const staged = '\ufeffat index \u{1f642}\r\nwithout LF'
const local = '\ufeffunsaved on disk \u{1f31f}\r\n'
const roots: string[] = []
let priorSocket: string | undefined
beforeEach(() => {
  priorSocket = process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
})
afterEach(async () => {
  if (priorSocket === undefined) delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  else process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = priorSocket
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullConfig, GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0' })
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv() })

async function fixture(initial: string | Buffer = original) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'openbuff-discard-test-')))
  roots.push(base)
  const root = join(base, 'worktree'), stateDir = join(base, 'state')
  const source = join(root, selected), neighbor = join(root, 'neighbor'), index = join(root, '.git/index')
  await mkdir(join(root, 'nested'), { recursive: true })
  git(root, 'init', '--quiet', '--template=')
  git(root, 'config', 'user.name', 'Fixture')
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(root, 'config', 'core.autocrlf', 'false')
  git(root, 'config', 'core.hooksPath', nullConfig)
  git(root, 'config', 'core.filemode', windows ? 'false' : 'true')
  await writeFile(source, initial)
  await writeFile(neighbor, 'original neighbor\n')
  git(root, 'add', '--', selected, 'neighbor')
  git(root, 'commit', '--quiet', '-m', 'initial')
  const status = createLocalWorkspaceGit(root)
  return {
    root, stateDir, source, neighbor, index,
    create: (overrides: Partial<WorkspaceGitDiscardOptions> = {}) =>
      createLocalWorkspaceGitDiscard(root, { stateDir, hasUnsavedBuffer: () => false, ...overrides }),
    async entry() {
      const snapshot = await status.status()
      const row = snapshot.entries.find(item => item.path === selected && item.group === 'unstaged')
      if (!row) throw new Error(snapshot.notice ?? 'No unstaged selection in fixture.')
      return row
    },
  }
}

function ready(preview: WorkspaceGitDiscardPreview) {
  if (preview.kind !== 'ready') throw new Error(preview.notice)
  return preview
}

async function recoveryDirectory(stateDir: string) {
  const parent = join(stateDir, 'editor-recovery')
  const namespaces = await readdir(parent)
  for (const namespace of namespaces) {
    const candidate = join(parent, namespace)
    if ((await readdir(candidate)).some(name => name.endsWith('.preimage.json'))) return candidate
  }
  throw new Error('Discard recovery fixture did not create a durable preimage.')
}

describe.skipIf(!['linux', 'darwin', 'win32'].includes(process.platform))('local Git discard', () => {
  test('exact whole-file worktree replacement preserves staged blob, HEAD, neighbor, path, mode and BOM/CRLF/EOF', async () => {
    const f = await fixture()
    await writeFile(f.source, staged)
    await writeFile(f.neighbor, 'neighbor staged\n')
    if (!windows) await chmod(f.source, 0o751)
    git(f.root, 'add', '--', selected, 'neighbor')
    // Git-for-Windows must preserve the staged executable bit independently of
    // the physical worktree mode and still admit exact bytes with filemode=false.
    if (windows) git(f.root, 'update-index', '--chmod=+x', '--', selected)
    await writeFile(f.source, local)
    await writeFile(f.neighbor, 'neighbor worktree\n')
    const hooks = join(f.root, '.git/fixture-hooks')
    await mkdir(hooks)
    const hookMarker = join(f.root, 'hook-ran')
    for (const name of ['post-index-change', 'post-checkout', 'pre-commit'])
      await writeFile(join(hooks, name), `#!/bin/sh\ntouch '${hookMarker}'\n`, { mode: 0o700 })
    git(f.root, 'config', 'core.hooksPath', hooks)
    const index = await readFile(f.index), head = git(f.root, 'rev-parse', 'HEAD')
    const permissions = (await lstat(f.source)).mode & 0o777
    if (!windows) expect(permissions).toBe(0o751)
    const row = await f.entry()
    const observed = await createLocalWorkspaceFiles(f.root).readFile(selected)
    expect(observed.text).toBe(local)
    expect(observed.mutationBasis?.cooperative).toBeDefined()
    expect(row.basis).toMatchObject({ worktree: { mode: windows ? '100644' : '100755', generation: observed.fileVersion },
      index: [{ mode: '100755', stage: 0 }] })
    const service = f.create()
    const preview = ready(await service.preview(row))
    expect(preview).toMatchObject({ path: selected, before: local, after: staged })
    expect(await readFile(f.source, 'utf8')).toBe(local)
    expect(await service.listRecovery()).toEqual({ kind: 'available', records: [] })
    const result = await service.apply(preview.token)
    if (result.kind !== 'applied') throw new Error(result.kind === 'restored' ? 'Unexpected recovery' : result.notice)
    expect(await readFile(f.source, 'utf8')).toBe(staged)
    expect((await lstat(f.source)).mode & 0o777).toBe(permissions)
    expect(await readFile(f.index)).toEqual(index)
    expect(git(f.root, 'show', `:${selected}`).toString()).toBe(staged)
    expect(git(f.root, 'show', `HEAD:${selected}`).toString()).toBe(original)
    expect(git(f.root, 'rev-parse', 'HEAD')).toEqual(head)
    expect(await readFile(f.neighbor, 'utf8')).toBe('neighbor worktree\n')
    expect((await service.apply(preview.token)).kind).toBe('refused')
    await expect(readFile(`${f.index}.lock`)).rejects.toThrow(/ENOENT/)
    await expect(readFile(hookMarker)).rejects.toThrow(/ENOENT/)

    // Recovery survives a fresh service instance, and cannot run without a second explicit preview and apply.
    const directory = await recoveryDirectory(f.stateDir)
    if (!windows) {
      expect((await lstat(directory)).mode & 0o777).toBe(0o700)
      for (const name of await readdir(directory)) expect((await lstat(join(directory, name))).mode & 0o777).toBe(0o600)
    }
    const restarted = f.create()
    expect(await restarted.listRecovery()).toEqual({ kind: 'available', records: [{ kind: 'confirmed', id: result.recoveryId, path: selected }] })
    const recovery = ready(await restarted.previewRecovery(result.recoveryId))
    expect(recovery).toMatchObject({ before: staged, after: local })
    expect(await readFile(f.source, 'utf8')).toBe(staged)
    expect(await restarted.apply(recovery.token)).toEqual({ kind: 'restored', path: selected })
    expect((await lstat(f.source)).mode & 0o777).toBe(permissions)
    expect(await readFile(f.source, 'utf8')).toBe(local)
    expect(await readFile(f.index)).toEqual(index)
    expect(await restarted.listRecovery()).toEqual({ kind: 'available', records: [] })
  }, 20_000)

  test('uses effective autocrlf; an overridden true neither converts bytes nor blocks discard', async () => {
    const f = await fixture()
    const home = join(f.root, '..', 'home')
    await mkdir(home)
    await writeFile(join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n')
    const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
    Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home })
    try {
      await writeFile(f.source, local)
      const service = f.create()
      const preview = ready(await service.preview(await f.entry()))
      expect(preview).toMatchObject({ before: local, after: original })
      git(f.root, 'config', '--unset', 'core.autocrlf')
      expect(await service.apply(preview.token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/line-ending/) })
      expect(await readFile(f.source, 'utf8')).toBe(local)
      git(f.root, 'config', 'core.autocrlf', 'false')
      expect(await service.apply(ready(await service.preview(await f.entry())).token)).toMatchObject({ kind: 'applied' })
      expect(await readFile(f.source, 'utf8')).toBe(original)
    } finally {
      for (const [key, value] of Object.entries(old)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }, 20_000)

  test('requires exact live row and fresh single-use confirmation; rejects cancellation and dirty/scope changes', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const row = await f.entry()
    let dirty = false, scoped = true
    const service = f.create({ hasUnsavedBuffer: path => { expect(path).toBe(selected); return dirty }, canMutate: () => scoped })
    expect(await service.preview({ ...row, basis: undefined })).toMatchObject({ kind: 'unavailable' })
    dirty = true
    expect(await service.preview(row)).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/unsaved/) })
    dirty = false
    const old = ready(await service.preview(row))
    const next = ready(await service.preview(row))
    expect(await service.apply(old.token)).toMatchObject({ kind: 'refused' })
    expect(await service.apply(next.token, AbortSignal.abort())).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/cancelled/) })
    const late = ready(await service.preview(row))
    let checks = 0
    expect(await service.apply(late.token, undefined, () => ++checks < 6)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/active/) })
    const changed = ready(await service.preview(row))
    scoped = false
    expect(await service.apply(changed.token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/scope/) })
    expect(await readFile(f.source, 'utf8')).toBe(local)
  }, 20_000)

  test('refuses dirty editor buffer appearing inside the final pre-publication window', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    let dirty = false, checks = 0
    const service = f.create({ hasUnsavedBuffer: () => dirty })
    const preview = ready(await service.preview(await f.entry()))
    const result = await service.apply(preview.token, undefined, () => {
      if (++checks === 7) dirty = true
      return true
    })
    expect(result).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/unsaved/) })
    expect(checks).toBeGreaterThanOrEqual(7)
    expect(await readFile(f.source, 'utf8')).toBe(local)
    expect(await service.listRecovery()).toEqual({ kind: 'available', records: [] })
  }, 15_000)

  test.each(['head', 'index', 'worktree', 'attributes'] as const)('refuses a changed %s without touching disk', async which => {
    const f = await fixture()
    await writeFile(f.source, local)
    const service = f.create()
    const preview = ready(await service.preview(await f.entry()))
    switch (which) {
      case 'head': git(f.root, 'switch', '--quiet', '-c', 'other-branch'); break
      case 'index':
        await writeFile(f.neighbor, 'an unrelated stage invalidates the exact index capture\n')
        git(f.root, 'add', '--', 'neighbor')
        break
      case 'worktree':
        await writeFile(join(f.root, 'same-bytes'), local)
        await rename(join(f.root, 'same-bytes'), f.source)
        break
      case 'attributes': await writeFile(join(f.root, 'nested/.gitattributes'), '*.ts -diff\n'); break
    }
    expect(await service.apply(preview.token)).toMatchObject({ kind: 'refused' })
    expect(await readFile(f.source, 'utf8')).toBe(local)
  })

  test.skipIf(windows)('refuses an unstaged POSIX mode change even with filemode disabled', async () => {
    const f = await fixture()
    const service = f.create()
    await chmod(f.source, 0o755)
    expect(await service.preview(await f.entry())).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/mode/i) })
    git(f.root, 'config', 'core.filemode', 'false')
    await writeFile(f.source, local)
    expect(await service.preview(await f.entry())).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/mode/i) })
  })

  test('refuses renamed, hardlinked, and unsupported text changes', async () => {
    const f = await fixture()
    const service = f.create()
    await writeFile(f.source, Buffer.from([0, 1, 2, 255]))
    expect(await service.preview(await f.entry())).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/UTF-8/) })
    await writeFile(f.source, 't'.repeat(256 * 1024 + 1))
    expect(await service.preview(await f.entry())).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/256 KiB/) })
    await writeFile(f.source, local)
    const row = await f.entry()
    expect(await service.preview({ ...row, previousPath: 'before-rename' })).toMatchObject({ kind: 'unavailable' })
    await link(f.source, join(f.root, 'second-hardlink'))
    expect(await service.preview(row)).toMatchObject({ kind: 'unavailable' })
  })

  test.skipIf(!windows)('refuses a junction spelling of an otherwise eligible Windows checkout', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const row = await f.entry(), index = await readFile(f.index)
    const alias = join(f.root, '..', 'checkout-junction')
    await symlink(f.root, alias, 'junction')
    try {
      const aliased = createLocalWorkspaceGitDiscard(alias, { stateDir: f.stateDir, hasUnsavedBuffer: () => false })
      expect(await aliased.preview(row)).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/reparse/) })
      expect(await aliased.listRecovery()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/reparse/) })
      expect(await readFile(f.source, 'utf8')).toBe(local)
      expect(await readFile(f.index)).toEqual(index)
      expect(existsSync(`${f.index}.lock`)).toBe(false)
    } finally { await rm(alias) }
  })

  test.skipIf(!windows)('refuses both an ADS path and a named NTFS stream attached before publication', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const stream = `${f.source}:fixture-stream`
    const persistence = createEditorPersistence(f.root, f.stateDir)
    const service = f.create({ persistence: { async save(request, signal) {
      // Inject after initial validation and preimage retention. The real
      // writer must invoke our final guard before replacing the default stream.
      await writeFile(stream, 'alternate stream bytes')
      return persistence.save(request, signal)
    } } })
    const row = await f.entry()
    expect(await service.preview({ ...row, path: `${selected}:fixture-stream` })).toMatchObject({
      kind: 'unavailable', notice: expect.stringMatching(/invalid change path/),
    })
    const preview = ready(await service.preview(row))
    expect(await service.apply(preview.token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/named Windows data streams/) })
    expect(await service.preview(await f.entry())).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/named Windows data streams/) })
    expect(await readFile(f.source, 'utf8')).toBe(local)
    expect(await readFile(stream, 'utf8')).toBe('alternate stream bytes')
    expect(await service.listRecovery()).toEqual({ kind: 'available', records: [] })
  }, 15_000)

  test.skipIf(!windows)('refuses NTFS attributes the cooperative replacement cannot preserve', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const service = f.create()
    const preview = ready(await service.preview(await f.entry()))
    const attrib = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'attrib.exe')
    execFileSync(attrib, ['+H', f.source])
    try {
      expect(await service.apply(preview.token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/nonordinary Windows file attributes/) })
      expect(await service.preview(await f.entry())).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/nonordinary Windows file attributes/) })
      expect(await readFile(f.source, 'utf8')).toBe(local)
      expect(await service.listRecovery()).toEqual({ kind: 'available', records: [] })
    } finally { execFileSync(attrib, ['-H', f.source]) }
  }, 15_000)

  test('refuses configured filters and never launches configured hooks or filter commands', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const row = await f.entry()
    const marker = join(f.root, 'unexpected-process')
    git(f.root, 'config', 'filter.would-run.clean', `touch '${marker}'; cat`)
    await writeFile(join(f.root, 'nested/.gitattributes'), '*.ts filter=would-run\n')
    const service = f.create()
    expect(await service.preview(row)).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/filters/) })
    await expect(readFile(marker)).rejects.toThrow(/ENOENT/)
    expect(await readFile(f.source, 'utf8')).toBe(local)
  })

  test('refuses when private recovery or a selected authority is unavailable', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const row = await f.entry()
    const nested = f.create({ stateDir: join(f.root, 'must-not-store-here') })
    expect(await nested.apply(ready(await nested.preview(row)).token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/outside/) })
    process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = windows
      ? `\\\\.\\pipe\\openbuff-authority-discard-absent-${randomUUID()}` : join(f.root, 'absent.sock')
    const service = f.create()
    expect(await service.apply(ready(await service.preview(row)).token)).toMatchObject({ kind: 'refused' })
    expect(await readFile(f.source, 'utf8')).toBe(local)
  }, 15_000)

  test('leaves a competing Git lock untouched, and excludes Git index writers while publishing', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    await writeFile(f.neighbor, 'a competing index update\n')
    const untouched = await readFile(f.index), lock = `${f.index}.lock`
    const service = f.create()
    const first = ready(await service.preview(await f.entry()))
    await writeFile(lock, 'owned by a different Git process')
    expect(await service.apply(first.token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/locked/) })
    expect(await readFile(lock, 'utf8')).toBe('owned by a different Git process')
    expect(await readFile(f.source, 'utf8')).toBe(local)
    await rm(lock)
    const next = ready(await service.preview(await f.entry()))
    let checks = 0, competing: ReturnType<typeof spawnSync> | undefined
    const result = await service.apply(next.token, undefined, () => {
      if (++checks === 6) {
        expect(existsSync(lock)).toBe(true)
        competing = spawnSync('git', ['add', '--', 'neighbor'], { cwd: f.root, env: gitEnv() })
      }
      return true
    })
    if (result.kind !== 'applied') throw new Error(JSON.stringify(result))
    expect(competing?.status).not.toBe(0)
    expect(competing?.stderr?.toString()).toContain('index.lock')
    expect(await readFile(f.index)).toEqual(untouched)
    expect(existsSync(lock)).toBe(false)
  }, 15_000)

  test('holds the index lock from final authorization through the real writer receipt', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const persistence = createEditorPersistence(f.root, f.stateDir)
    const lock = `${f.index}.lock`, untouched = await readFile(f.index)
    let guarded = false
    const service = f.create({ persistence: { async save(request, signal) {
      const result = await persistence.save({ ...request, async beforePublish() {
        expect(existsSync(lock)).toBe(true)
        await request.beforePublish!()
        guarded = true
      } }, signal)
      expect(result.status).toBe('saved')
      expect(existsSync(lock)).toBe(true)
      expect(await readFile(f.index)).toEqual(untouched)
      return result
    } } })
    expect(await service.apply(ready(await service.preview(await f.entry())).token)).toMatchObject({ kind: 'applied' })
    expect(guarded).toBe(true)
    expect(existsSync(lock)).toBe(false)
  }, 15_000)

  test.skipIf(windows)('retains an unconfirmed preimage if its Git lock is replaced before the writer receipt is handled', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const persistence = createEditorPersistence(f.root, f.stateDir)
    const lock = `${f.index}.lock`, originalLock = join(f.root, '.git/original.lock')
    const service = f.create({ persistence: { async save(request, signal) {
      const result = await persistence.save(request, signal)
      expect(result.status).toBe('saved')
      await rename(lock, originalLock)
      await writeFile(lock, 'foreign lock')
      return result
    } } })
    const result = await service.apply(ready(await service.preview(await f.entry())).token)
    expect(result).toMatchObject({ kind: 'uncertain', notice: expect.stringMatching(/lock changed/) })
    expect(await readFile(lock, 'utf8')).toBe('foreign lock')
    expect(await readFile(f.source, 'utf8')).toBe(original)
    expect(await service.listRecovery()).toMatchObject({ kind: 'available', records: [{ path: selected, kind: 'unconfirmed' }] })
  }, 15_000)

  test.skipIf(!nativeBinary || process.platform === 'darwin')('selected real native backend guards discard and exact recovery without switching writers', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const daemon = await startNativeRepositoryAuthority(f.root, join(f.root, '..', 'daemon-state'))
    process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = daemon.socketPath
    try {
      const service = f.create()
      const index = await readFile(f.index)
      const preview = ready(await service.preview(await f.entry()))
      const applied = await service.apply(preview.token)
      if (applied.kind !== 'applied') throw new Error(JSON.stringify(applied))
      expect(await readFile(f.source, 'utf8')).toBe(original)
      expect(await readFile(f.index)).toEqual(index)
      expect(existsSync(`${f.index}.lock`)).toBe(false)
      expect(await service.listRecovery()).toMatchObject({ kind: 'available', records: [{ id: applied.recoveryId, kind: 'confirmed' }] })
      const recovery = ready(await service.previewRecovery(applied.recoveryId))
      expect(await service.apply(recovery.token)).toMatchObject({ kind: 'restored' })
      expect(await readFile(f.source, 'utf8')).toBe(local)
      expect(await readFile(f.index)).toEqual(index)
    } finally { await daemon.stop() }
  }, 20_000)

  test('never offers a write token for a retained preimage without its verified postimage receipt', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const service = f.create()
    const applied = await service.apply(ready(await service.preview(await f.entry())).token)
    if (applied.kind !== 'applied') throw new Error(JSON.stringify(applied))
    const directory = await recoveryDirectory(f.stateDir)
    await rm(join(directory, `discard-${applied.recoveryId}.postimage.json`))
    expect(await service.listRecovery()).toMatchObject({ kind: 'available', records: [{ id: applied.recoveryId, kind: 'unconfirmed' }] })
    expect(await service.previewRecovery(applied.recoveryId)).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/no verified postimage/) })
    expect(await readFile(f.source, 'utf8')).toBe(original)
  }, 15_000)

  test('never applies recovery onto a replaced postimage, including equal-byte replacement', async () => {
    const f = await fixture()
    await writeFile(f.source, local)
    const service = f.create()
    const applied = await service.apply(ready(await service.preview(await f.entry())).token)
    if (applied.kind !== 'applied') throw new Error('Fixture discard failed')
    const recovery = ready(await service.previewRecovery(applied.recoveryId))
    const temp = join(f.root, 'same-after')
    await writeFile(temp, original)
    await rename(temp, f.source)
    expect(await service.apply(recovery.token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    expect(await service.previewRecovery(applied.recoveryId)).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/postimage/) })
    expect(await readFile(f.source, 'utf8')).toBe(original)
    expect(await service.listRecovery()).toMatchObject({ kind: 'available', records: [{ id: applied.recoveryId, kind: 'confirmed' }] })
  }, 15_000)
})
