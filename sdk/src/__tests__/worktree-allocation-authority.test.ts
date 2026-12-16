import { expect, test } from 'bun:test'
import { spawnSettledSubagent } from '@codebuff/agent-runtime/supervision/process-supervisor'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { nativeBinary, startNativeRepositoryAuthority } from './fixtures/native-repository-authority'
import { RepositoryAuthorityClient } from '../services/repository-authority-client'
import { openWorktreeAllocationAuthority } from '../services/worktree-allocation-authority'
import { managedWorkspaceWorker } from '../services/workspace-worker-run-policy'
import { getDefaultFilesystemAuthority, hashFileContent } from '../tools/filesystem-authority'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { getFilesStructured } from '../tools/read-files'

import type { run } from '../run'
import type { RunState } from '../run-state'
import type { WorkspaceWorkerEditReview } from '../services/workspace-worker-run-policy'

const linuxTest = test.skipIf(process.platform !== 'linux')
const gitExecutable = '/usr/bin/git'
const leadSessionId = 'same-lead'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-worktree-authority-')))
  const cwd = join(root, 'source')
  const pool = join(root, 'operator')
  mkdirSync(cwd, { mode: 0o700 }); mkdirSync(pool, { mode: 0o700 })
  const git = (...args: string[]) => execFileSync(gitExecutable, [
    '-c', `core.hooksPath=${devNull}`, '-c', 'user.name=Owned Fixture', '-c', 'user.email=owned@invalid', ...args,
  ], { cwd, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ALLOW_PROTOCOL: '' }, encoding: 'utf8' }).trim()
  git('init', '--quiet', '--template=', '--initial-branch=main')
  writeFileSync(join(cwd, 'seed.txt'), 'base content\n')
  writeFileSync(join(cwd, '.gitignore'), '*.ignored\n')
  git('add', '--', '.')
  git('commit', '--quiet', '-m', 'Owned fixture base')
  const approval = {
    approval: 'operator-approved' as const,
    source: { cwd, ref: 'refs/heads/main', commit: git('rev-parse', 'HEAD') },
    worker: { leadSessionId, roster: ['writer'], capUsdMicros: 200, expiresAt: Date.now() + 60_000 },
  }
  const launches = new Map<string, {
    input: Parameters<typeof run>[0]
    finish(termination: NonNullable<RunState['runOutcome']>['termination']): void
    readyFile?: string
  }>()
  let superviseLocal = false
  const runWorker: typeof run = async (input) => {
    if (!superviseLocal) return new Promise((resolve) => {
      launches.set(input.cwd!, { input, finish: (termination) => resolve({ output: { type: 'lastMessage', value: [] }, runOutcome: { termination } }) })
    })
    const completion = join(input.harnessStateDir!, 'supervised-fixture-finish')
    const readyFile = join(input.harnessStateDir!, 'supervised-fixture-ready')
    const receipt = {
      schemaVersion: 1, receiptId: `receipt-${launches.size}`, taskId: 'fixture-validation', role: 'editor', agentId: typeof input.agent === 'string' ? input.agent : input.agent.id,
      status: 'completed', runOutcome: { termination: 'completed' }, changedFiles: [],
      requirementsAddressed: [], acceptanceCriteriaAddressed: [], findingsAddressed: [],
      evidence: [], assumptions: [], unresolved: [], requestedValidation: [], artifacts: [], errors: [],
    }
    const childCode = `
      import { existsSync, writeFileSync } from 'node:fs'
      if (!existsSync('seed.txt')) process.exit(2)
      writeFileSync(${JSON.stringify(readyFile)}, process.cwd())
      while (!existsSync(${JSON.stringify(completion)})) await Bun.sleep(10)
      console.log(${JSON.stringify(JSON.stringify(receipt))})
    `
    const pending = spawnSettledSubagent({
      childModulePath: import.meta.path, cmdOverride: [process.execPath, '--no-env-file', '-e', childCode],
      cwd: input.cwd, env: {}, signal: input.signal, timeoutMs: 30_000,
    })
    launches.set(input.cwd!, { input, readyFile, finish: () => writeFileSync(completion, 'release') })
    const settled = await pending
    return {
      output: { type: 'lastMessage', value: [] },
      runOutcome: { termination: settled.cleanup?.status === 'complete' && settled.receipt ? 'completed' : 'cleanup_failure' },
      executionCleanup: settled.cleanup ? [settled.cleanup] : [],
    }
  }
  const services: ReturnType<typeof openWorktreeAllocationAuthority>[] = []
  return {
    cwd, pool, git, approval, launches,
    open(daemonSocket?: string) {
      superviseLocal ||= daemonSocket !== undefined
      const service = openWorktreeAllocationAuthority(pool, { gitExecutable, runWorker, daemonSocket, validationContract: ['/usr/bin/test', '-f', 'seed.txt'] })
      services.push(service)
      return service
    },
    openWorker(service: ReturnType<typeof openWorktreeAllocationAuthority>, allocation: { id: string; cwd: string }, reviews: WorkspaceWorkerEditReview[]) {
      return service.openWorker(allocation.id, {
        agentDefinitions: [{ id: 'writer', displayName: 'Owned fixture writer' }],
        hostConfiguration: {
          environment: {}, platform: process.platform, invocationCwd: allocation.cwd, projectRoot: allocation.cwd,
          home: { kind: 'none' }, globals: { kind: 'disabled' }, selection: { kind: 'none' },
          trust: { ancestorConfig: false, projectReadableRoots: false },
        },
        async reviewEdit(review) { reviews.push(review); return true },
      })
    },
    async close() {
      for (const entry of launches.values()) entry.finish('cancelled')
      try { for (const service of services.reverse()) await service.close() }
      finally { rmSync(root, { recursive: true, force: true }) }
    },
  }
}

type Authority = ReturnType<typeof openWorktreeAllocationAuthority>
function allocated(result: ReturnType<Authority['allocate']>) {
  if (result.status !== 'allocated') throw new Error(`Worktree not allocated: ${JSON.stringify(result)}`)
  return result.allocation
}
function opened(result: ReturnType<ReturnType<typeof fixture>['openWorker']>) {
  if (result.status !== 'opened') throw new Error('Worker not opened')
  return result.host
}
function started(result: ReturnType<ReturnType<typeof opened>['delegate']>) {
  if (result.status !== 'started') throw new Error(`Worker not started: ${result.status}`)
  return result.reservation
}
function observed(service: Authority, id: string) {
  const result = service.receipt(id)
  if (result.status !== 'observed') throw new Error(`Receipt not observed: ${JSON.stringify(result)}`)
  return result.receipt
}
const request = (grantId: string, taskId: string) => ({
  grantId, leadSessionId, requestId: taskId, taskId, agentId: 'writer', budgetUsdMicros: 20, prompt: taskId,
})
const selection = (receipts: Array<{ allocationId: string; receiptId: string }>) =>
  receipts.map(({ allocationId, receiptId }) => ({ allocationId, receiptId }))

linuxTest('requires explicit operator approval, an exact local ref and commit, and an available selected Git', async () => {
  const f = fixture()
  try {
    expect(() => openWorktreeAllocationAuthority(f.pool, { gitExecutable: join(f.pool, 'no-git') })).toThrow('manual')
    const service = f.open()
    const initial = f.git('worktree', 'list', '--porcelain')
    for (const input of [
      { ...f.approval, approval: undefined },
      { ...f.approval, source: { ...f.approval.source, ref: 'HEAD' } },
      { ...f.approval, source: { ...f.approval.source, ref: 'refs/remotes/origin/main' } },
      { ...f.approval, source: { ...f.approval.source, commit: 'a'.repeat(40) } },
    ]) expect(service.allocate(input)).toMatchObject({ status: 'refused' })
    f.git('config', 'filter.example.required', 'true')
    expect(service.allocate(f.approval)).toMatchObject({ status: 'refused' })
    expect(f.git('worktree', 'list', '--porcelain')).toBe(initial)
  } finally { await f.close() }
})

linuxTest('previews a selected non-HEAD ref without a checkout or grant and consumes the exact preview once', async () => {
  const f = fixture()
  try {
    const service = f.open()
    const ref = 'refs/heads/operator/topic'
    f.git('branch', 'operator/topic')
    const initial = f.git('worktree', 'list', '--porcelain')
    const source = { cwd: f.cwd, ref }
    const { worker } = f.approval
    expect(service.preview({ source: { ...source, ref: 'HEAD' }, worker })).toMatchObject({ status: 'refused' })
    const preview = service.preview({ source, worker })
    if (preview.status !== 'previewed') throw new Error('Expected an exact worktree preview')
    expect(preview.source).toEqual({ ...source, commit: f.approval.source.commit })
    expect(service.list(f.cwd, leadSessionId)).toEqual([])
    expect(f.git('worktree', 'list', '--porcelain')).toBe(initial)
    f.git('commit', '--quiet', '--allow-empty', '-m', 'Advance the selected ref')
    f.git('branch', '-f', 'operator/topic', 'HEAD')
    expect(preview.approve()).toMatchObject({ status: 'refused', reason: 'source-unconfirmed' })
    expect(f.git('worktree', 'list', '--porcelain')).toBe(initial.replace(f.approval.source.commit, f.git('rev-parse', 'HEAD')))
    const refreshed = service.preview({ source, worker })
    if (refreshed.status !== 'previewed') throw new Error('Expected a refreshed worktree preview')
    const row = allocated(refreshed.approve())
    expect(refreshed.approve()).toMatchObject({ status: 'refused', reason: 'preview-consumed' })
    expect(row.source).toEqual({ ...source, commit: f.git('rev-parse', 'HEAD') })
    expect(service.list(f.cwd, leadSessionId)).toEqual([expect.objectContaining({ id: row.id, cwd: row.cwd, phase: 'allocated', grant: expect.objectContaining({
      id: row.grantId, roster: ['writer'], mode: 'write', approvalMode: 'strict', maxConcurrent: 1,
    }) })])
    expect(service.list(f.cwd, 'foreign-lead')[0]?.grant).toBeUndefined()
    expect(service.list(row.cwd, leadSessionId)).toEqual([])
    expect(f.launches.size).toBe(0)
  } finally { await f.close() }
})

linuxTest('two live managed writers stay isolated and exact receipts select the reviewed tree', async () => {
  const f = fixture()
  const daemonDirectory = join(f.pool, 'daemon-landing')
  // Existing workers reconnect to the endpoint they were given at admission.
  const endpointId = randomUUID()
  let daemon = nativeBinary ? await startNativeRepositoryAuthority(f.cwd, daemonDirectory, true, endpointId) : undefined
  try {
    const service = f.open(daemon?.socketPath)
    const refs = f.git('show-ref')
    const sourceFile = join(f.cwd, 'seed.txt')
    writeFileSync(sourceFile, 'operator source dirt\n')
    const a = allocated(service.allocate(f.approval))
    const b = allocated(service.allocate(f.approval))
    const rows = [a, b]
    expect(a.cwd).not.toBe(b.cwd)
    expect(a.grantId).not.toBe(b.grantId)
    for (const row of rows) {
      expect(row.source).toEqual(f.approval.source)
      expect(row.head).toEqual({ kind: 'detached', commit: f.approval.source.commit })
      expect(readFileSync(join(row.cwd, 'seed.txt'), 'utf8')).toBe('base content\n')
      expect(f.git('worktree', 'list', '--porcelain')).toContain(`worktree ${row.cwd}\nHEAD ${row.head.commit}\ndetached`)
    }
    const reviews: WorkspaceWorkerEditReview[] = []
    const hosts = rows.map((row) => opened(f.openWorker(service, row, reviews)))
    const jobs = hosts.map((host, i) => started(host.delegate(request(rows[i]!.grantId, `job-${i}`))))
    const bothReady = () => f.launches.size === rows.length &&
      [...f.launches.values()].every(entry => !entry.readyFile || existsSync(entry.readyFile))
    for (let attempt = 0; attempt < 100 && !bothReady(); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(bothReady()).toBe(true)
    for (const [i, host] of hosts.entries()) {
      const own = rows[i]!
      const foreign = rows[1 - i]!
      const ownJob = jobs[i]!
      const otherJob = jobs[1 - i]!
      const entry = f.launches.get(own.cwd)!
      if (entry.readyFile) expect(readFileSync(entry.readyFile, 'utf8')).toBe(own.cwd)
      expect(entry.input.hostConfiguration).toMatchObject({ invocationCwd: own.cwd, projectRoot: own.cwd })
      expect(host.list(leadSessionId).reservations).toEqual([ownJob])
      expect(host.inspect(leadSessionId, ownJob.sessionId)?.live).toBe(true)
      expect(host.inspect(leadSessionId, otherJob.sessionId)).toBeUndefined()
      expect(await host.wait(leadSessionId, otherJob.sessionId, 1)).toBeUndefined()
      expect(host.cancel(leadSessionId, otherJob.sessionId)).toBe(false)
      expect(host.steer(leadSessionId, otherJob.sessionId, 'foreign')).toMatchObject({ status: 'rejected' })
      expect(host.delegate(request(foreign.grantId, 'cross-grant'))).toEqual({ status: 'denied' })
      expect(service.receipt(own.id)).toMatchObject({ status: 'retained', reason: 'worker-unsettled' })
      const binding = entry.input[managedWorkspaceWorker]!
      expect(binding.owns()).toBe(true)
      expect(binding.runId).toBe(ownJob.runId)
      expect([...binding.allowedTools]).toEqual(['read_files', 'end_turn', 'task_completed', 'edit_transaction'])
      const nativeFs = createNodeFileSystem()
      const fs = getDefaultFilesystemAuthority(own.cwd, nativeFs, entry.input.fileFilter, entry.input.filesystemPolicy)
      const ownSeed = await fs.authorizePath('seed.txt', 'read')
      if (!ownSeed.allowed) throw new Error(ownSeed.code)
      expect(await fs.snapshot(ownSeed.path)).toMatchObject({ state: 'present', hash: hashFileContent('base content\n') })
      const foreignFile = join(foreign.cwd, 'seed.txt')
      const symlink = join(own.cwd, 'sibling-symlink')
      const foreignDirectory = join(own.cwd, 'sibling-directory')
      const hardlink = join(own.cwd, 'sibling-hardlink')
      symlinkSync(foreignFile, symlink); symlinkSync(foreign.cwd, foreignDirectory); linkSync(foreignFile, hardlink)
      const foreignPaths = [foreignFile, relative(own.cwd, foreignFile), 'sibling-symlink', 'sibling-directory/seed.txt', 'sibling-hardlink', '.git']
      for (const path of foreignPaths) {
        expect((await fs.authorizePath(path, 'read')).allowed, path).toBe(false)
        expect((await fs.authorizePath(path, 'overwrite')).allowed, path).toBe(false)
      }
      const denied = await getFilesStructured({ filePaths: foreignPaths, cwd: own.cwd, fs: nativeFs, fileFilter: entry.input.fileFilter })
      expect(denied.results).toHaveLength(foreignPaths.length)
      expect(denied.results.every(({ status }) => status === 'error')).toBe(true)
      unlinkSync(symlink); unlinkSync(foreignDirectory); unlinkSync(hardlink)
      const read = await getFilesStructured({ filePaths: ['seed.txt'], cwd: own.cwd, fs: nativeFs, fileFilter: entry.input.fileFilter })
      expect(read.results[0]).toMatchObject({ status: 'ok' })
      const name = `owned-${i}.txt`
      expect(await binding.reviewEdit!(`edit-${i}`, { path: name }, entry.input.signal!)).toBe(true)
      const create = await fs.authorizePath(name, 'create')
      if (!create.allowed) throw new Error(create.code)
      expect(await fs.createExclusive(create.path, `edit in ${i}\n`)).toEqual({ supported: true })
      expect(existsSync(join(foreign.cwd, name))).toBe(false)
    }
    expect(reviews.map(({ cwd, runId, sessionId }) => ({ cwd, runId, sessionId }))).toEqual(
      rows.map((row, i) => ({ cwd: row.cwd, runId: jobs[i]!.runId, sessionId: jobs[i]!.sessionId })),
    )
    if (daemon) {
      await daemon.stop()
      daemon = await startNativeRepositoryAuthority(f.cwd, daemonDirectory, false, endpointId)
      const { client } = await RepositoryAuthorityClient.connect({ socketPath: daemon.socketPath })
      try {
        expect((await client.childInventory()).children.filter(row => row.kind === 'lane').map(row => row.runId).sort())
          .toEqual(jobs.map(job => job.runId).sort())
      } finally { client.close() }
    }
    for (const row of rows) f.launches.get(row.cwd)!.finish('completed')
    await Promise.all(hosts.map((host, i) => host.wait(leadSessionId, jobs[i]!.sessionId, 1_000)))
    if (daemon) {
      const { client } = await RepositoryAuthorityClient.connect({ socketPath: daemon.socketPath })
      try {
        expect((await client.childInventory()).unresolved).toBe(0)
      } finally { client.close() }
    }
    const receipts = rows.map((row) => observed(service, row.id))
    for (const [i, receipt] of receipts.entries()) {
      expect(receipt).toMatchObject({ allocationId: rows[i]!.id, cwd: rows[i]!.cwd, source: f.approval.source,
        head: { kind: 'detached', commit: f.approval.source.commit }, reviewCredit: 'none',
        jobs: [{ sessionId: jobs[i]!.sessionId, runId: jobs[i]!.runId, outcome: 'completed' }],
        changes: [{ path: `owned-${i}.txt`, before: null,
          after: { mode: '100644', oid: f.git('-C', rows[i]!.cwd, 'hash-object', '--no-filters', `owned-${i}.txt`) } }],
      })
    }
    const choice = { decision: 'review-manual-integration' as const, receipts: selection(receipts) }
    expect(service.decide(choice)).toMatchObject({
      status: 'manual-review-required', reviewCredit: 'none',
      merge: { tree: expect.stringMatching(/^[a-f0-9]{40}$/), baseCommit: f.approval.source.commit, changedPaths: 2 },
    })
    let landingRef: string | undefined
    if (daemon) {
        const preview = service.decide(choice)
        if (preview.status !== 'manual-review-required') throw new Error('Expected the selected tree')
        const selection = { receipts: choice.receipts, expectedTree: preview.merge.tree, socketPath: daemon.socketPath, leadSessionId }
        expect(await service.land({ ...selection, expectedTree: '0'.repeat(40) })).toMatchObject({ status: 'blocked', reason: 'stale-preview' })
        expect(await service.land({ ...selection, leadSessionId: 'outside' })).toMatchObject({ status: 'blocked', reason: 'selection-owner-changed' })
        const landing = await service.land(selection)
        expect(landing).toMatchObject({ status: 'landed', epoch: 2, tree: preview.merge.tree, alreadyPublished: false })
        if (landing.status !== 'landed') throw new Error(JSON.stringify(landing))
        landingRef = landing.ref
        expect(f.git('show', `${landing.ref}:owned-0.txt`)).toBe('edit in 0')
        expect(f.git('show', `${landing.ref}:owned-1.txt`)).toBe('edit in 1')
        expect(f.git('rev-parse', 'HEAD')).toBe(f.approval.source.commit)
        expect(await service.land(selection)).toMatchObject({ status: 'landed', commit: landing.commit, alreadyPublished: true })
      expect(landing.validations).toHaveLength(2)
    }
    const occupied = join(f.cwd, 'owned-0.txt')
    writeFileSync(occupied, 'operator created the same path\n')
    expect(service.decide(choice)).toMatchObject({ status: 'blocked', reason: 'source-worktree-conflict', conflict: { path: 'owned-0.txt' } })
    expect(readFileSync(occupied, 'utf8')).toBe('operator created the same path\n')
    f.git('add', '--', 'owned-0.txt')
    unlinkSync(occupied)
    expect(service.decide(choice)).toMatchObject({ status: 'blocked', reason: 'source-worktree-conflict' })
    f.git('update-index', '--force-remove', '--', 'owned-0.txt')
    expect(service.decide({ ...choice, receipts: [choice.receipts[0]!, choice.receipts[0]!] })).toMatchObject({ status: 'blocked', reason: 'invalid-selection' })
    for (const row of rows) writeFileSync(join(row.cwd, 'seed.txt'), `conflicts in ${row.id}\n`)
    expect(service.decide(choice)).toMatchObject({ status: 'blocked', reason: 'stale-receipt', reviewCredit: 'none' })
    const conflicting = { ...choice, receipts: selection(rows.map((row) => observed(service, row.id))) }
    expect(service.decide(conflicting)).toMatchObject({ status: 'blocked', reason: 'overlap', reviewCredit: 'none' })
    expect(service.decide({ ...conflicting, decision: 'keep-separate' })).toMatchObject({ status: 'kept-separate', reviewCredit: 'none' })
    for (const row of rows) expect(readFileSync(join(row.cwd, 'seed.txt'), 'utf8')).toBe(`conflicts in ${row.id}\n`)
    expect(f.git('show-ref').split('\n').filter(line => !landingRef || !line.endsWith(` ${landingRef}`)).join('\n')).toBe(refs)
    expect(readFileSync(sourceFile, 'utf8')).toBe('operator source dirt\n')
    f.git('commit', '--quiet', '-am', 'Owned fixture advances approved ref')
    expect(service.decide(conflicting)).toMatchObject({ status: 'blocked', reason: 'source-moved', reviewCredit: 'none' })
  } finally { try { await f.close() } finally { await daemon?.stop() } }
})

linuxTest('clean cleanup is exact and non-forced; ignored data and staged divergence are retained', async () => {
  const f = fixture()
  try {
    const service = f.open()
    const row = allocated(service.allocate(f.approval))
    const clean = { allocationId: row.id, receiptId: observed(service, row.id).receiptId }
    const ignored = join(row.cwd, 'operator.ignored')
    writeFileSync(ignored, 'do not remove ignored data\n')
    expect(service.cleanup(clean)).toMatchObject({ status: 'retained', reason: 'stale-receipt' })
    const dirty = observed(service, row.id)
    expect(dirty.changes).toEqual([{ path: 'operator.ignored', before: null, after: { mode: '100644', oid: expect.any(String) } }])
    expect(service.cleanup(selection([dirty])[0])).toMatchObject({ status: 'retained', reason: 'dirty' })
    expect(readFileSync(ignored, 'utf8')).toBe('do not remove ignored data\n')
    unlinkSync(ignored)
    const file = join(row.cwd, 'seed.txt')
    writeFileSync(file, 'staged user data\n')
    f.git('-C', row.cwd, 'add', '--', 'seed.txt')
    writeFileSync(file, 'base content\n')
    expect(service.cleanup(clean)).toMatchObject({ status: 'retained', reason: 'basis-unconfirmed' })
    expect(f.git('-C', row.cwd, 'show', ':seed.txt')).toBe('staged user data')
    f.git('-C', row.cwd, 'restore', '--staged', '--', 'seed.txt')
    const gitDir = f.git('-C', row.cwd, 'rev-parse', '--absolute-git-dir')
    writeFileSync(join(gitDir, 'MERGE_HEAD'), `${row.head.commit}\n`)
    expect(service.cleanup(clean)).toMatchObject({ status: 'retained', reason: 'basis-unconfirmed' })
    expect(existsSync(join(gitDir, 'MERGE_HEAD'))).toBe(true)
    unlinkSync(join(gitDir, 'MERGE_HEAD'))
    expect(service.cleanup(clean)).toEqual({ status: 'removed', ...clean })
    expect(existsSync(row.cwd)).toBe(false)
    expect(f.git('worktree', 'list', '--porcelain')).not.toContain(row.cwd)
    await service.close()
    expect(f.open().cleanup(clean)).toEqual({ status: 'removed', ...clean })
  } finally { await f.close() }
})

linuxTest('cancellation and restart preserve edited bytes and never replay a worker with unconfirmed cleanup', async () => {
  const f = fixture()
  try {
    const service = f.open()
    const a = allocated(service.allocate(f.approval))
    const b = allocated(service.allocate(f.approval))
    const before = selection([observed(service, a.id), observed(service, b.id)])
    const hosts = [a, b].map((row) => opened(f.openWorker(service, row, [])))
    const jobs = hosts.map((host, i) => started(host.delegate(request([a, b][i]!.grantId, `restart-${i}`))))
    await Promise.resolve()
    expect(service.cleanup(before[0]!)).toMatchObject({ status: 'retained', reason: 'worker-unsettled' })
    const first = f.launches.get(a.cwd)!
    const second = f.launches.get(b.cwd)!
    writeFileSync(join(a.cwd, 'seed.txt'), 'cancelled edit\n')
    writeFileSync(join(b.cwd, 'seed.txt'), 'uncertain edit\n')
    expect(hosts[0]!.cancel(leadSessionId, jobs[0]!.sessionId)).toBe(true)
    expect(first.input.signal?.aborted).toBe(true)
    expect(first.input[managedWorkspaceWorker]!.owns()).toBe(false)
    expect(second.input[managedWorkspaceWorker]!.owns()).toBe(true)
    first.finish('cancelled'); second.finish('cleanup_failure')
    await Promise.all(hosts.map((host, i) => host.wait(leadSessionId, jobs[i]!.sessionId, 1_000)))
    const cancelled = observed(service, a.id)
    expect(cancelled.jobs[0]?.outcome).toBe('cancelled')
    await service.close()
    const restarted = f.open()
    expect(observed(restarted, a.id)).toEqual(cancelled)
    expect(restarted.receipt(b.id)).toMatchObject({ status: 'retained', reason: 'worker-unsettled' })
    expect(restarted.cleanup(before[1]!)).toMatchObject({ status: 'retained', reason: 'worker-unsettled' })
    expect(f.openWorker(restarted, b, [])).toMatchObject({ status: 'refused' })
    expect(restarted.cleanup(selection([cancelled])[0])).toMatchObject({ status: 'retained', reason: 'dirty' })
    expect(readFileSync(join(a.cwd, 'seed.txt'), 'utf8')).toBe('cancelled edit\n')
    expect(readFileSync(join(b.cwd, 'seed.txt'), 'utf8')).toBe('uncertain edit\n')
    expect(f.launches.size).toBe(2)
  } finally { await f.close() }
})

linuxTest('rebinding a checkout marker to its sibling fences the original host and leaves both checkouts intact', async () => {
  const f = fixture()
  try {
    const service = f.open()
    const a = allocated(service.allocate(f.approval))
    const b = allocated(service.allocate(f.approval))
    const clean = selection([observed(service, a.id)])[0]!
    const host = opened(f.openWorker(service, a, []))
    const first = started(host.delegate(request(a.grantId, 'before-rebind')))
    await Promise.resolve()
    const live = f.launches.get(a.cwd)!
    const aMarker = join(a.cwd, '.git')
    const bMarker = readFileSync(join(b.cwd, '.git'))
    writeFileSync(aMarker, bMarker) // Rebind in place, preserving the original file inode.
    expect(live.input[managedWorkspaceWorker]!.owns()).toBe(false)
    expect(live.input.fileFilter?.('seed.txt')).toEqual({ status: 'blocked' })
    expect(host.delegate(request(a.grantId, 'after-rebind'))).toEqual({ status: 'denied' })
    live.finish('cancelled')
    await host.wait(leadSessionId, first.sessionId, 1_000)
    expect(service.cleanup(clean)).toMatchObject({ status: 'retained', reason: 'basis-unconfirmed' })
    expect(readFileSync(aMarker)).toEqual(bMarker)
    expect(readFileSync(join(a.cwd, 'seed.txt'), 'utf8')).toBe('base content\n')
    expect(observed(service, b.id).changes).toEqual([])
  } finally { await f.close() }
})

linuxTest('an unconfirmed checkout never gets a worker grant and earlier allocations survive partial allocation and reopen', async () => {
  const f = fixture()
  try {
    const service = f.open()
    const good = allocated(service.allocate(f.approval))
    // An attribute conversion makes Git checkout bytes differ from the exact approval basis.
    writeFileSync(join(f.cwd, '.gitattributes'), '*.txt text eol=crlf\n')
    f.git('add', '--', '.gitattributes')
    f.git('commit', '--quiet', '-m', 'Owned fixture checkout conversion')
    const result = service.allocate({ ...f.approval, source: { ...f.approval.source, commit: f.git('rev-parse', 'HEAD') } })
    if (result.status !== 'unconfirmed') throw new Error(`Expected retained allocation: ${JSON.stringify(result)}`)
    expect(readFileSync(join(result.cwd, 'seed.txt'), 'utf8')).toBe('base content\r\n')
    await service.close()
    const restarted = f.open()
    expect(restarted.receipt(result.allocationId)).toMatchObject({ status: 'retained', reason: 'allocation-unconfirmed' })
    expect(f.openWorker(restarted, { id: result.allocationId, cwd: result.cwd }, [])).toMatchObject({ status: 'refused' })
    expect(observed(restarted, good.id).changes).toEqual([])
    expect(existsSync(result.cwd)).toBe(true)
    expect(f.launches.size).toBe(0)
  } finally { await f.close() }
})
