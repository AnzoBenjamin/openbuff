import { afterEach, expect, spyOn, test } from 'bun:test'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createStagedDependencyRunner } from '../services/staged-dependency-runner'
import { WorkspaceMutationBroker } from '../services/workspace-mutation-broker'
import { exactHash } from '../services/workspace-mutation-recovery'
import { createNodeFileSystem } from '../tools/node-filesystem'
import {
  createTransactionIntentLogForWorkspace,
  recoverAndRevertInterruptedTransactions,
} from '../tools/transaction-intent-log'

const MANIFEST = 'package.json'
const LOCK = 'package-lock.json'
const before = '\uFEFF{\r\n  "name": "fixture",\r\n  "private": true\r\n}\r\n'
const manifest =
  '{"name":"fixture","private":true,"dependencies":{"fixture-pkg":"1.0.0"}}\n'
const lockfile = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {
  '': { name: 'fixture', dependencies: { 'fixture-pkg': '1.0.0' } },
  'node_modules/fixture-pkg': {
    version: '1.0.0', resolved: 'https://registry.npmjs.org/fixture-pkg/-/fixture-pkg-1.0.0.tgz',
    integrity: 'sha512-' + Buffer.alloc(64, 42).toString('base64'),
  },
} }) + '\n'
const request = {
  manager: 'npm',
  operation: 'add',
  packages: ['fixture-pkg@1.0.0'],
}
const linux = test.skipIf(process.platform !== 'linux')
const roots: string[] = []
const injectedIo = () =>
  Object.assign(new Error('injected fixture I/O failure'), { code: 'EIO' })

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  )
})

async function fixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(tmpdir(), 'openbuff-staged-deps-')),
  )
  roots.push(root)
  const cwd = path.join(root, 'project')
  const stateDir = path.join(root, 'private')
  await Promise.all([
    fs.mkdir(cwd, { mode: 0o700 }),
    fs.mkdir(stateDir, { mode: 0o700 }),
  ])
  await fs.writeFile(path.join(cwd, MANIFEST), before, { mode: 0o640 })
  const broker = await WorkspaceMutationBroker.create({ cwd, stateDir })
  const intent = createTransactionIntentLogForWorkspace({ cwd, stateDir })
  const compose = (
    overrides: Partial<Parameters<typeof createStagedDependencyRunner>[0]> = {},
  ) =>
    createStagedDependencyRunner({
      broker,
      stateDir,
      produce: ({ stage }) => {
        stage({ manifest, lockfile })
      },
      approve: () => true,
      ...overrides,
    })
  const read = (file: string) => fs.readFile(path.join(cwd, file), 'utf8')
  const write = (file: string, bytes: string) =>
    fs.writeFile(path.join(cwd, file), bytes)
  const replace = async (file: string, bytes: string) => {
    const target = path.join(cwd, file)
    const replacement = path.join(cwd, 'outside-writer.tmp')
    const mode = (await fs.stat(target)).mode & 0o777
    await fs.writeFile(replacement, bytes, { flag: 'wx' })
    await fs.chmod(replacement, mode)
    await fs.rename(replacement, target)
  }
  return { cwd, stateDir, broker, compose, read, write, replace, intent }
}

linux('rejects unpinned or mismatched manifest and lock resolutions before approval', async () => {
  const f = await fixture()
  let decisions = 0
  const approve = () => { decisions++; return true }
  expect((await f.compose({ approve }).run({ ...request, packages: ['fixture-pkg'] })).status).toBe('unsupported')
  for (const images of [
    { manifest: manifest.replace('1.0.0', '2.0.0'), lockfile },
    { manifest, lockfile: lockfile.replace('"version":"1.0.0"', '"version":"2.0.0"') },
    { manifest, lockfile: lockfile.replace('"dependencies"', '"not-dependencies"') },
    { manifest, lockfile: lockfile.replace('registry.npmjs.org', 'example.invalid') },
    { manifest, lockfile: lockfile.replace('sha512-', 'sha256-') },
  ]) {
    const refused = await f.compose({ approve, produce: ({ stage }) => stage(images) }).run(request)
    expect(refused).toMatchObject({ status: 'refused', reason: 'invalid-stage' })
  }
  expect(decisions).toBe(0)
  expect(await f.read(MANIFEST)).toBe(before)
  await expect(f.read(LOCK)).rejects.toMatchObject({ code: 'ENOENT' })
})

linux(
  'only an explicitly approved host publication issues correlated postimages',
  async () => {
    const f = await fixture()
    let retainedStage:
      ((value: { manifest: string; lockfile: string }) => void) | undefined
    let decisions = 0
    const runner = f.compose({
      produce: (input) => {
        expect(input.before).toEqual({ manifest: before, lockfile: null })
        retainedStage = input.stage
        input.stage({ manifest, lockfile })
      },
      approve: async (approval) => {
        decisions++
        expect(Object.isFrozen(approval)).toBe(true)
        expect(approval).toMatchObject({
          workspaceId: f.broker.workspaceId,
          workspaceRoot: f.cwd,
          repositoryId: f.broker.repositoryId,
          command: "npm install 'fixture-pkg@1.0.0'",
          artifacts: [
            {
              path: MANIFEST,
              before: { rawHash: exactHash(Buffer.from(before)), mode: 0o640 },
              after: { rawHash: exactHash(Buffer.from(manifest)) },
            },
            {
              path: LOCK,
              before: null,
              after: { rawHash: exactHash(Buffer.from(lockfile)) },
            },
          ],
        })
        expect(await f.read(MANIFEST)).toBe(before)
        await expect(f.read(LOCK)).rejects.toMatchObject({ code: 'ENOENT' })
        return true
      },
    })
    const result = await runner.run(request)
    expect(result).toMatchObject({
      status: 'success',
      rollback: { status: 'not_needed' },
    })
    expect(decisions).toBe(1)
    expect(await f.read(MANIFEST)).toBe(manifest)
    expect(await f.read(LOCK)).toBe(lockfile)
    expect(() => retainedStage!({ manifest, lockfile })).toThrow()
    const receipts = await f.broker.listReceipts()
    expect(
      receipts.map((receipt) => ({
        action: receipt.action,
        path: receipt.path,
      })),
    ).toEqual([
      { action: 'commit', path: MANIFEST },
      { action: 'create', path: LOCK },
    ])
    for (const receipt of receipts) {
      expect(receipt).toMatchObject({
        state: 'committed',
        correlation: {
          transactionId: result.transactionId,
          actionId: receipt.receiptId,
        },
        resultIdentity: {
          ino: expect.any(String),
          ctimeNs: expect.any(String),
        },
      })
    }
    expect(
      receipts.map(({ path, receiptId, brokerRevision }) => ({
        path,
        receiptId,
        brokerRevision,
      })),
    ).toEqual(result.forwardReceipts)
    expect(await f.intent.recoverInterruptedTransactions()).toEqual({
      ok: true,
      transactions: [],
    })
  },
)

for (const failure of [
  'cancel-after-both',
  'lost-create-reply',
  'before-create',
] as const) {
  linux(`uses real broker inverse CAS on ${failure}`, async () => {
    const f = await fixture()
    const controller = new AbortController()
    const publish = f.broker.conditionalCommit.bind(f.broker)
    const verify = f.broker.verifyTransactionStage.bind(f.broker)
    // Keep the broker real; faults are injected at the acknowledgement boundary.
    spyOn(f.broker, 'conditionalCommit').mockImplementation(async (...args) => {
      const finalAction = String(args[0]) === path.join(f.cwd, LOCK)
      if (finalAction && failure === 'before-create') throw injectedIo()
      const applied = await publish(...args)
      if (finalAction && failure === 'lost-create-reply') throw injectedIo()
      return applied
    })
    spyOn(f.broker, 'verifyTransactionStage').mockImplementation(
      async (proof) => {
        await verify(proof)
        if (
          failure === 'cancel-after-both' &&
          proof.fullPath === path.join(f.cwd, LOCK)
        )
          controller.abort()
      },
    )
    const result = await f.compose().run(request, controller.signal)
    const created = failure !== 'before-create'
    expect(result).toMatchObject({
      status: 'failed',
      rollback: {
        status: 'complete',
        paths: [
          { path: MANIFEST, status: 'restored', action: 'restore' },
          {
            path: LOCK,
            ...(created
              ? { status: 'restored', action: 'delete' }
              : { status: 'missing' }),
          },
        ],
      },
    })
    expect(await f.read(MANIFEST)).toBe(before)
    expect((await fs.stat(path.join(f.cwd, MANIFEST))).mode & 0o777).toBe(0o640)
    await expect(f.read(LOCK)).rejects.toMatchObject({ code: 'ENOENT' })
    const receipts = await f.broker.listReceipts()
    expect(
      receipts
        .filter((r) => r.state === 'committed')
        .map((r) => [r.path, r.action]),
    ).toEqual([
      [MANIFEST, 'commit'],
      ...(created
        ? [
            [LOCK, 'create'],
            [LOCK, 'delete'],
          ]
        : []),
      [MANIFEST, 'commit'],
    ])
    expect(await f.intent.recoverInterruptedTransactions()).toEqual({
      ok: true,
      transactions: [],
    })
  })
}

for (const foreign of ['outside bytes\n', lockfile]) {
  linux(
    `never deletes a concurrent ${foreign === lockfile ? 'identical-byte replacement' : 'write'} at inverse dispatch`,
    async () => {
      const f = await fixture()
      const controller = new AbortController()
      const verify = f.broker.verifyTransactionStage.bind(f.broker)
      const restore = f.broker.restoreTransactionStage.bind(f.broker)
      spyOn(f.broker, 'verifyTransactionStage').mockImplementation(
        async (proof) => {
          await verify(proof)
          if (proof.fullPath === path.join(f.cwd, LOCK)) controller.abort()
        },
      )
      spyOn(f.broker, 'restoreTransactionStage').mockImplementation(
        async (proof) => {
          // Change the file after the service inspected it, before broker CAS.
          if (proof.fullPath === path.join(f.cwd, LOCK))
            await f.replace(LOCK, foreign)
          return restore(proof)
        },
      )
      const result = await f.compose().run(request, controller.signal)
      expect(result).toMatchObject({
        status: 'partial',
        rollback: {
          status: 'incomplete',
          paths: [
            { path: MANIFEST, status: 'restored', action: 'restore' },
            { path: LOCK, status: 'conflicting' },
          ],
        },
      })
      expect(await f.read(MANIFEST)).toBe(before)
      expect(await f.read(LOCK)).toBe(foreign)
      expect(
        (await f.broker.listReceipts()).some((r) => r.action === 'delete'),
      ).toBe(false)
    },
  )
}

linux(
  'a genuine but uncorrelated broker create with the same bytes cannot authorize a delete',
  async () => {
    const f = await fixture()
    const publish = f.broker.conditionalCommit.bind(f.broker)
    spyOn(f.broker, 'conditionalCommit').mockImplementation(async (...args) => {
      if (String(args[0]) === path.join(f.cwd, LOCK)) {
        expect((await publish(args[0], lockfile, null)).applied).toBe(true)
      }
      return publish(...args)
    })
    const result = await f.compose().run(request)
    expect(result).toMatchObject({
      status: 'partial',
      rollback: {
        status: 'incomplete',
        paths: [
          { path: MANIFEST, status: 'restored' },
          { path: LOCK, status: 'conflicting' },
        ],
      },
    })
    expect(await f.read(LOCK)).toBe(lockfile)
    expect(await f.read(MANIFEST)).toBe(before)
    expect(result.forwardReceipts.map((r) => r.path)).toEqual([MANIFEST])
  },
)

linux(
  'a missing original manifest is not recreated; uncertain inverse stays actionable and durable',
  async () => {
    const f = await fixture()
    const controller = new AbortController()
    const verify = f.broker.verifyTransactionStage.bind(f.broker)
    spyOn(f.broker, 'verifyTransactionStage').mockImplementation(
      async (proof) => {
        await verify(proof)
        if (proof.fullPath === path.join(f.cwd, LOCK)) {
          await fs.unlink(path.join(f.cwd, MANIFEST))
          controller.abort()
        }
      },
    )
    spyOn(f.broker, 'restoreTransactionStage').mockImplementation(async () => {
      throw injectedIo()
    })
    const result = await f.compose().run(request, controller.signal)
    expect(result).toMatchObject({
      status: 'partial',
      rollback: {
        status: 'incomplete',
        paths: [
          { path: MANIFEST, status: 'missing' },
          { path: LOCK, status: 'unknown' },
        ],
      },
    })
    await expect(f.read(MANIFEST)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await f.read(LOCK)).toBe(lockfile)
    expect(await f.intent.recoverInterruptedTransactions()).toMatchObject({
      ok: true,
      transactions: [
        {
          transactionId: result.transactionId,
          recovery: { unresolved: [0, 1] },
        },
      ],
    })
  },
)

linux(
  'a lost inverse acknowledgement is not upgraded by bytes; a fresh owner reconciles without replay',
  async () => {
    const f = await fixture()
    const controller = new AbortController()
    const verify = f.broker.verifyTransactionStage.bind(f.broker)
    const restore = f.broker.restoreTransactionStage.bind(f.broker)
    spyOn(f.broker, 'verifyTransactionStage').mockImplementation(
      async (proof) => {
        await verify(proof)
        if (proof.fullPath === path.join(f.cwd, LOCK)) controller.abort()
      },
    )
    spyOn(f.broker, 'restoreTransactionStage').mockImplementation(
      async (proof) => {
        if (proof.fullPath === path.join(f.cwd, LOCK)) await restore(proof)
        throw injectedIo()
      },
    )
    const result = await f.compose().run(request, controller.signal)
    expect(result).toMatchObject({
      status: 'partial',
      rollback: {
        status: 'incomplete',
        paths: [
          { path: MANIFEST, status: 'unknown' },
          { path: LOCK, status: 'unknown' },
        ],
      },
    })
    expect(await f.read(MANIFEST)).toBe(manifest)
    await expect(f.read(LOCK)).rejects.toMatchObject({ code: 'ENOENT' })
    const broker = await WorkspaceMutationBroker.create({
      cwd: f.cwd,
      stateDir: f.stateDir,
    })
    const recover = () =>
      recoverAndRevertInterruptedTransactions({
        intentLog: f.intent,
        cwd: f.cwd,
        fs: createNodeFileSystem({ mutationBroker: broker }),
      })
    expect(await recover()).toMatchObject({
      ok: true,
      revertedPaths: 1,
      recoveredCommittedTransactions: 0,
    })
    expect(await f.read(MANIFEST)).toBe(before)
    expect(await f.intent.recoverInterruptedTransactions()).toEqual({
      ok: true,
      transactions: [],
    })
    expect(
      (await broker.listReceipts()).filter(({ action }) => action === 'delete'),
    ).toHaveLength(1)
    const allReceipts = await broker.listReceipts()
    await recover()
    expect(await broker.listReceipts()).toEqual(allReceipts)
  },
)

linux(
  'approval, captured bytes, and the producer capability are fail-closed',
  async () => {
    const f = await fixture()
    let checks = 0
    const deny = () => {
      checks++
      return false
    }
    expect(await f.compose({ approve: deny }).run(request)).toMatchObject({
      status: 'refused',
      reason: 'approval-denied',
    })
    for (const input of [
      { ...request, manager: 'pnpm' },
      { ...request, workspace: 'member' },
      { ...request, cwd: 'member' },
      { ...request, packages: ['--global'] },
    ])
      expect(await f.compose({ approve: deny }).run(input)).toMatchObject({
        status: 'unsupported',
      })
    const receiptJson = {
      executionStatus: { kind: 'exited', exitCode: 0 },
      command: 'npm install',
      postimages: [manifest, lockfile],
    }
    expect(
      await f
        .compose({ produce: () => receiptJson, approve: deny })
        .run(request),
    ).toMatchObject({ status: 'refused', reason: 'invalid-stage' })
    expect(
      await f
        .compose({
          produce: ({ stage }) => {
            stage({ manifest, lockfile })
            try {
              stage({ manifest, lockfile })
            } catch {
              /* even a caught replay invalidates the draft */
            }
          },
          approve: deny,
        })
        .run(request),
    ).toMatchObject({ status: 'refused', reason: 'invalid-stage' })
    expect(
      await f
        .compose({
          produce: ({ stage }) => {
            stage({ manifest, lockfile: ' '.repeat(1024 * 1024) + lockfile })
          },
          approve: deny,
        })
        .run(request),
    ).toMatchObject({ status: 'refused', reason: 'invalid-stage' })
    expect(
      await f
        .compose({
          approve: async () => {
            await f.replace(MANIFEST, before)
            return true
          },
        })
        .run(request),
    ).toMatchObject({ status: 'refused', reason: 'stale-approval' })
    expect(checks).toBe(1)
    expect(await f.broker.listReceipts()).toEqual([])
    expect(await f.read(MANIFEST)).toBe(before)
    await expect(f.read(LOCK)).rejects.toMatchObject({ code: 'ENOENT' })
  },
)
