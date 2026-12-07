import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, writeFile, lstat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { renderMergeResult } from '../../editor/editor-merge'
import { createEditorPersistence } from '../../editor/editor-persistence'
import { createLocalWorkspaceFiles } from '../workspace-files'
import { createLocalWorkspaceGit } from '../workspace-git'
import { createLocalWorkspaceGitMerge } from '../workspace-git-merge'
import type { WorkspaceGitMergeOptions } from '../workspace-git-merge'

const windows = process.platform === 'win32', nullConfig = windows ? 'NUL' : '/dev/null'
const selected = 'merge [literal].txt', roots: string[] = []
let oldSocket: string | undefined
beforeEach(() => { oldSocket = process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET; delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET })
afterEach(async () => {
  if (oldSocket === undefined) delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  else process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = oldSocket
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const env = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullConfig, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' })
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: env() })
const defaults = { base: 'prefix\nbase\ntail\n', ours: 'prefix\nours\ntail\n', theirs: 'prefix\ntheirs\ntail\n' }
async function fixture(stages = defaults, style = 'diff3') {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'openbuff-merge-test-')))
  roots.push(temporary)
  const root = join(temporary, 'repo'), state = join(temporary, 'private-state')
  await mkdir(root)
  git(root, 'init', '--quiet', '--template=')
  git(root, 'config', 'user.name', 'Fixture'); git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(root, 'config', 'core.autocrlf', 'false'); git(root, 'config', 'core.hooksPath', nullConfig)
  git(root, 'config', 'merge.conflictStyle', style)
  await writeFile(join(root, selected), stages.base)
  git(root, 'add', '--', selected); git(root, 'commit', '--quiet', '-m', 'base')
  git(root, 'branch', 'theirs')
  await writeFile(join(root, selected), stages.ours)
  git(root, 'add', '--', selected); git(root, 'commit', '--quiet', '-m', 'ours')
  git(root, 'switch', '--quiet', 'theirs')
  await writeFile(join(root, selected), stages.theirs)
  git(root, 'add', '--', selected); git(root, 'commit', '--quiet', '-m', 'theirs')
  git(root, 'switch', '--quiet', '-')
  const merged = spawnSync('git', ['merge', '--no-edit', 'theirs'], { cwd: root, env: env() })
  expect(merged.status).toBe(1)
  const persistence = createEditorPersistence(root, state), files = createLocalWorkspaceFiles(root), status = createLocalWorkspaceGit(root)
  return {
    root, state, persistence, files, status, source: join(root, selected), index: join(root, '.git/index'),
    async entry() {
      const snapshot = await status.status()
      const row = snapshot.entries.find(row => row.path === selected && row.group === 'conflict')
      if (!row) throw new Error(snapshot.notice ?? 'Missing conflict fixture')
      return row
    },
    create(overrides: Partial<WorkspaceGitMergeOptions> = {}) {
      return createLocalWorkspaceGitMerge(root, { git: status, files, persistence, hasUnsavedBuffer: () => false, canMutate: () => true, ...overrides })
    },
  }
}

describe('local Git merge draft service', () => {
  test.each(['merge', 'diff3'])('captures exact stages and saves a %s result without changing index bytes or stages', async style => {
    const f = await fixture(defaults, style), service = f.create()
    const index = await readFile(f.index), stages = git(f.root, 'ls-files', '--stage', '-z'), head = git(f.root, 'rev-parse', 'HEAD')
    const disk = await readFile(f.source, 'utf8'), capture = await service.capture(await f.entry())
    expect(capture.base.text).toBe(defaults.base); expect(capture.ours.text).toBe(defaults.ours); expect(capture.theirs.text).toBe(defaults.theirs)
    expect(capture.result.text).toBe(disk)
    expect(renderMergeResult(capture.document, {})).toBe(disk)
    expect(Object.isFrozen(capture)).toBe(true); expect(Object.isFrozen(capture.entry.basis)).toBe(true)
    expect(Object.isFrozen(capture.result.mutationBasis?.cooperative)).toBe(true)
    const result = await service.save(capture, renderMergeResult(capture.document, { 'conflict-1': 'ours' }))
    expect(result).toMatchObject({ status: 'saved', receiptId: expect.any(String), mutationBasis: expect.any(Object) })
    expect(await readFile(f.source, 'utf8')).toBe(defaults.ours)
    expect(await readFile(f.index)).toEqual(index); expect(git(f.root, 'ls-files', '--stage', '-z')).toEqual(stages)
    expect(git(f.root, 'rev-parse', 'HEAD')).toEqual(head)
    expect((await f.entry()).group).toBe('conflict')
    expect(await f.persistence.readRecovery(selected)).toMatchObject({ baseText: disk, text: defaults.ours })
    expect((await service.save(capture, 'again')).status).toBe('conflict')
    expect(await readdir(f.root)).toEqual(expect.arrayContaining(['.git', selected]))
    if (!windows) expect((await lstat(f.state)).mode & 0o777).toBe(0o700)
  }, 15_000)

  test('ordinary merge style maps Git-hoisted common side edges without losing base choice', async () => {
    const stages = { base: 'head\nold\ntail\n', ours: 'head\nshared\nours\nend\ntail\n', theirs: 'head\nshared\ntheirs\nend\ntail\n' }
    const f = await fixture(stages, 'merge'), capture = await f.create().capture(await f.entry())
    expect(renderMergeResult(capture.document, {})).toBe(await readFile(f.source, 'utf8'))
    expect(renderMergeResult(capture.document, { 'conflict-1': 'base' })).toBe(stages.base)
    expect(renderMergeResult(capture.document, { 'conflict-1': 'ours' })).toBe(stages.ours)
  }, 15_000)

  test('real repeated unequal regions retain ordered independent choices', async () => {
    const gap = Array.from({ length: 9 }, (_, i) => `clean ${i}\n`).join('')
    const stages = { base: `head\nbase\n${gap}base\n${gap}old\ntail\n`,
      ours: `head\nsame\n${gap}same\n${gap}many\nours\nlines\ntail\n`,
      theirs: `head\ntheirs\n${gap}theirs\n${gap}one\ntail\n` }
    const f = await fixture(stages), service = f.create(), capture = await service.capture(await f.entry())
    const conflicts = capture.document.parts.filter(part => part.kind === 'conflict')
    expect(conflicts).toHaveLength(3)
    const text = renderMergeResult(capture.document, { 'conflict-1': 'ours', 'conflict-2': 'theirs', 'conflict-3': 'both' })
    expect(text).toBe(`head\nsame\n${gap}theirs\n${gap}many\nours\nlines\none\ntail\n`)
    expect((await service.save(capture, text)).status).toBe('saved')
    expect(await readFile(f.source, 'utf8')).toBe(text)
  }, 15_000)

  test.each(['base', 'ours', 'theirs', 'both'] as const)('CRLF/BOM/unterminated EOF choice %s uses exact bytes', async choice => {
    const stages = { base: '\ufeffprefix\r\nbase', ours: '\ufeffprefix\r\nours', theirs: '\ufeffprefix\r\ntheirs' }
    const f = await fixture(stages), service = f.create(), capture = await service.capture(await f.entry())
    const text = renderMergeResult(capture.document, { 'conflict-1': choice })
    expect(text).toBe(choice === 'both' ? '\ufeffprefix\r\nourstheirs' : stages[choice])
    expect((await service.save(capture, text)).status).toBe('saved')
    expect(await readFile(f.source)).toEqual(Buffer.from(text))
  }, 15_000)

  test.each(['clean', 'ours', 'base'])('refuses manual %s edits in a fresh current row, preserving disk', async side => {
    const f = await fixture(), disk = await readFile(f.source, 'utf8')
    const altered = disk.replace(side === 'clean' ? 'prefix' : side === 'ours' ? '\nours\n' : '\nbase\n', 'manual changed\n')
    await writeFile(f.source, altered)
    await expect(f.create().capture(await f.entry())).rejects.toThrow(/Manual edits/)
    expect(await readFile(f.source, 'utf8')).toBe(altered)
  }, 15_000)

  test('stale candidate, foreign capture, cloned capture and superseded owner are refused', async () => {
    const f = await fixture(), service = f.create(), row = await f.entry()
    const capture = await service.capture(row)
    expect((await f.create().save(capture, 'foreign')).status).toBe('conflict')
    expect((await service.save(structuredClone(capture), 'cloned')).status).toBe('conflict')
    const next = await service.capture(row)
    expect((await service.save(capture, 'old')).status).toBe('conflict')
    expect((await service.save(next, 'new', undefined, () => false)).status).toBe('conflict')
    await writeFile(f.source, (await readFile(f.source, 'utf8')) + 'changed')
    await expect(service.capture(row)).rejects.toThrow(/stale/)
  }, 15_000)

  test.each(['disk', 'identity', 'stage', 'head', 'config', 'dirty', 'scope', 'owner', 'abort'] as const)('refuses %s change after retaining recovery, including under broker publication', async changed => {
    const f = await fixture(), disk = await readFile(f.source, 'utf8')
    let dirty = false, scoped = true, owner = true, publication = false
    const abort = new AbortController()
    const service = f.create({ hasUnsavedBuffer: () => dirty, canMutate: () => scoped,
      persistence: { writeRecovery: (...args) => f.persistence.writeRecovery(...args), save: async (request, signal) =>
        f.persistence.save({ ...request, beforePublish: async () => {
          publication = true
          expect(await f.persistence.readRecovery(selected)).toMatchObject({ text: 'intended exact draft' })
          if (changed === 'disk') await writeFile(f.source, 'external')
          if (changed === 'identity') { await writeFile(join(f.root, 'replacement'), disk); await rename(join(f.root, 'replacement'), f.source) }
          if (changed === 'stage') git(f.root, 'add', '--', selected)
          if (changed === 'head') {
            git(f.root, 'branch', 'same-head-new-branch', 'HEAD')
            git(f.root, 'symbolic-ref', 'HEAD', 'refs/heads/same-head-new-branch')
            expect(git(f.root, 'symbolic-ref', 'HEAD').toString()).toBe('refs/heads/same-head-new-branch\n')
          }
          if (changed === 'config') git(f.root, 'config', 'merge.conflictStyle', 'merge')
          if (changed === 'dirty') dirty = true
          if (changed === 'scope') scoped = false
          if (changed === 'owner') owner = false
          if (changed === 'abort') abort.abort()
          await request.beforePublish?.()
        } }, signal) } })
    const capture = await service.capture(await f.entry()), result = await service.save(capture, 'intended exact draft', abort.signal, () => owner)
    expect(publication).toBe(true); expect(result.status).not.toBe('saved')
    expect(await readFile(f.source, 'utf8')).toBe(changed === 'disk' ? 'external' : disk)
    expect(await f.persistence.readRecovery(selected)).toMatchObject({ baseText: disk, text: 'intended exact draft' })
  }, 15_000)

  test('aborts capture and save before I/O; a late cancellation returns the committed saved receipt', async () => {
    const f = await fixture(), abort = new AbortController()
    await expect(f.create().capture(await f.entry(), AbortSignal.abort())).rejects.toThrow(/cancelled/)
    const service = f.create({ persistence: { writeRecovery: (...args) => f.persistence.writeRecovery(...args),
      save: async (...args) => { const result = await f.persistence.save(...args); abort.abort(); return result } } })
    const capture = await service.capture(await f.entry())
    expect((await service.save(capture, 'cancelled draft', AbortSignal.abort())).status).toBe('conflict')
    expect(await service.save(capture, 'committed exact draft', abort.signal)).toMatchObject({ status: 'saved' })
    expect(await readFile(f.source, 'utf8')).toBe('committed exact draft')
  }, 15_000)

  test('unavailable selected writer is returned honestly and recovery survives refusal', async () => {
    const f = await fixture(), disk = await readFile(f.source, 'utf8')
    const service = f.create({ persistence: { writeRecovery: (...args) => f.persistence.writeRecovery(...args),
      save: async request => {
        expect(request.expectedIdentity).toBeDefined(); expect(request.beforePublish).toBeFunction()
        return { status: 'unavailable', message: 'The selected native authority does not support additional worktree publication checks.' }
      } } })
    expect(await service.save(await service.capture(await f.entry()), 'private draft')).toMatchObject({ status: 'unavailable', message: expect.stringContaining('native') })
    expect(await readFile(f.source, 'utf8')).toBe(disk)
    expect(await f.persistence.readRecovery(selected)).toMatchObject({ text: 'private draft' })
  }, 15_000)

  test('accepts Git exit 127 for 130 ordered conflicts', async () => {
    const gap = 'gap 1\ngap 2\ngap 3\ngap 4\ngap 5\n'
    const stages = Object.fromEntries(['base', 'ours', 'theirs'].map(side => [side,
      Array.from({ length: 130 }, (_, i) => `${side} ${i}\n${gap}`).join('')])) as typeof defaults
    const f = await fixture(stages), capture = await f.create().capture(await f.entry())
    expect(capture.document.parts.filter(part => part.kind === 'conflict')).toHaveLength(130)
    expect(capture.document.parts.filter(part => part.kind === 'conflict').at(-1)?.id).toBe('conflict-130')
  }, 15_000)

  test.each(['truncated', 'binary', 'identity', 'oversize', 'invalid-utf8', 'dirty', 'scope', 'attributes'] as const)('capture refuses %s without changing disk or the index', async kind => {
    const f = await fixture(), disk = await readFile(f.source), index = await readFile(f.index)
    if (kind === 'attributes') await writeFile(join(f.root, '.gitattributes'), '*.txt merge=custom\n')
    const files = { ...f.files, readFile: async (...args: Parameters<typeof f.files.readFile>) => {
      const result = await f.files.readFile(...args)
      if (kind === 'truncated') return { ...result, truncated: true }
      if (kind === 'binary') return { ...result, kind: 'binary' as const }
      if (kind === 'identity') return { ...result, mutationBasis: undefined }
      if (kind === 'oversize') return { ...result, byteLength: 256 * 1024 + 1 }
      if (kind === 'invalid-utf8') return { ...result, text: '\ud800' }
      return result
    } }
    await expect(f.create({ files, hasUnsavedBuffer: () => kind === 'dirty', canMutate: () => kind !== 'scope' }).capture(await f.entry())).rejects.toThrow()
    expect(await readFile(f.source)).toEqual(disk); expect(await readFile(f.index)).toEqual(index)
  }, 15_000)

  test('refuses oversized stage bytes even when the worktree is small', async () => {
    const f = await fixture(), disk = await readFile(f.source)
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: f.root, env: env(), input: 'x'.repeat(256 * 1024 + 1) }).toString().trim()
    execFileSync('git', ['update-index', '--index-info'], { cwd: f.root, env: env(), input: `100644 ${oid} 1\t${selected}\n` })
    const index = await readFile(f.index)
    await expect(f.create().capture(await f.entry())).rejects.toThrow(/stage exceeds/)
    expect(await readFile(f.source)).toEqual(disk); expect(await readFile(f.index)).toEqual(index)
  }, 15_000)

  test.skipIf(windows)('selected native persistence refuses guarded save without enrolling another writer', async () => {
    const f = await fixture(), disk = await readFile(f.source), operations: string[] = []
    const socket = join(f.root, '..', 'native.sock')
    const server = createServer(connection => {
      let buffered = ''
      connection.on('data', bytes => {
        buffered += bytes.toString()
        let newline: number
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const request = JSON.parse(buffered.slice(0, newline)); buffered = buffered.slice(newline + 1)
          operations.push(request.op)
          const reply = request.op === 'hello' ? { ok: true, root: f.root, backend: 'native', phase: 'native-active', epoch: 1, repositoryId: 'fixture' }
            : request.op === 'register' ? { ok: true, ticket: 'fixture-ticket' }
              : request.op === 'lease-acquire' ? { ok: true, generation: 1 }
                : request.op === 'lease-release' ? { ok: true }
                  : { ok: false, error: 'unknown-operation', message: 'older daemon has no publication checkpoint' }
          connection.write(JSON.stringify(reply) + '\n')
        }
      })
    })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
    try {
      process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = socket
      const persistence = createEditorPersistence(f.root, f.state), service = f.create({ persistence })
      const capture = await service.capture(await f.entry())
      expect(await service.save(capture, 'private native draft')).toMatchObject({ status: 'unavailable', message: expect.stringContaining('unknown-operation') })
      expect(operations).toEqual(['hello', 'hello', 'register', 'lease-acquire', 'commit-transaction-with-publication-check', 'lease-release'])
      expect(await readFile(f.source)).toEqual(disk)
      expect(await persistence.readRecovery(selected)).toMatchObject({ text: 'private native draft' })
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  }, 15_000)

  test('linked worktree capture and save retain its own exact index', async () => {
    const f = await fixture(), linked = join(f.root, '..', 'linked')
    // Move the unresolved worktree aside by finishing only this disposable fixture,
    // then reproduce the same merge on a new linked branch.
    git(f.root, 'merge', '--abort')
    git(f.root, 'worktree', 'add', '--quiet', '-b', 'linked-ours', linked, 'HEAD')
    expect(spawnSync('git', ['merge', '--no-edit', 'theirs'], { cwd: linked, env: env() }).status).toBe(1)
    const status = createLocalWorkspaceGit(linked), files = createLocalWorkspaceFiles(linked)
    const persistence = createEditorPersistence(linked, join(f.root, '..', 'linked-private-state'))
    const service = createLocalWorkspaceGitMerge(linked, { git: status, files, persistence, hasUnsavedBuffer: () => false, canMutate: () => true })
    const row = (await status.status()).entries.find(row => row.group === 'conflict')!
    const indexPath = git(linked, 'rev-parse', '--path-format=absolute', '--git-path', 'index').toString().trim()
    const index = await readFile(indexPath), mainIndex = await readFile(f.index)
    const capture = await service.capture(row)
    expect((await service.save(capture, renderMergeResult(capture.document, { 'conflict-1': 'theirs' }))).status).toBe('saved')
    expect(await readFile(indexPath)).toEqual(index); expect(await readFile(f.index)).toEqual(mainIndex)
    expect(await readFile(join(linked, selected), 'utf8')).toBe(defaults.theirs)
  }, 15_000)
})
