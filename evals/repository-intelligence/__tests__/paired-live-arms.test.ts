import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  checkNativePin,
  prepareArm,
  verifyArmReceipt,
} from '../paired-live-arms'
import {
  freezeTask,
  withFreshSource,
  type LiveTask,
} from '../paired-live-corpus'
import { computeTrainingResult } from '../train'
import { PairedArmSchema, type PairedArm } from '../schemas'

const hash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex')
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-source-'))
  roots.push(root)
  fs.mkdirSync(path.join(root, 'project'))
  const files = ['invoice.ts', 'parcel.ts'].map((file) => {
    const source = `export const ${file.split('.')[0]} = 1\n`
    fs.writeFileSync(path.join(root, 'project', file), source)
    return { path: file, sha256: hash(source) }
  })
  fs.writeFileSync(
    path.join(root, 'project', 'hidden.test.ts'),
    'private check',
  )
  const history = [
    'prior invoice',
    'recent parcel',
    'denied',
    'boundary',
    'future',
  ].map((decision, i) => ({
    repoId: 'r',
    taskId: `past-${i}`,
    id: `event-${i}`,
    at: `2025-01-0${i + 1}T00:00:00Z`,
    permitted: i !== 2,
    decision,
    path: files[i % 2]!.path,
    sha256: files[i % 2]!.sha256,
  }))
  const task: LiveTask = {
    repoId: 'r',
    taskId: 'target',
    taskFamily: 'bug-fix',
    repoPath: 'project',
    prompt: 'invoice',
    history,
    historyBoundary: history[3]!.at,
    files,
    license: 'MIT',
    verifyCommand: 'never-run-on-host',
    seeds: [1, 2, 3],
    arms: [...PairedArmSchema.options],
  }
  return { root, task }
}

const policy = {
  strategyId: 'path-affinity' as const,
  strategyVersion: 'v1' as const,
  taskClass: 'bug-fix' as const,
  matchedTasks: 30,
  distinctRepos: 5,
  verifiedSuccesses: 27,
  verifiedFailures: 3,
  ciLower95: 0.01,
  additionalRegressions: 0,
}
const executable = path.resolve(
  import.meta.dir,
  '../../../rust/target/release/openbuff-intelligence',
)

test('only the permitted prefix and pinned base files enter fresh arm state', async () => {
  const { root, task } = fixture()
  const frozen = freezeTask(root, task)
  expect(frozen.history.map((turn) => turn.decision)).toEqual([
    'prior invoice',
    'recent parcel',
  ])
  task.history[0]!.decision = 'changed after freeze'
  expect(frozen.history[0]!.decision).toBe('prior invoice')
  const seen = new Set<string>()
  for (let n = 0; n < 2; n++) {
    await withFreshSource(frozen, async (cwd) => {
      seen.add(cwd)
      expect(fs.readdirSync(cwd).sort()).toEqual(['invoice.ts', 'parcel.ts'])
      expect(fs.readFileSync(path.join(cwd, 'invoice.ts'), 'utf8')).toContain(
        'invoice',
      )
      fs.writeFileSync(path.join(cwd, 'invoice.ts'), 'candidate mutation')
    })
  }
  expect(seen.size).toBe(2)
  for (const dir of seen) expect(fs.existsSync(dir)).toBeFalse()
  fs.writeFileSync(path.join(root, 'project', 'invoice.ts'), 'unexpected drift')
  await expect(withFreshSource(frozen, async () => 'never')).rejects.toThrow()
})

test('rejects invalid chronology, scope, empty permitted histories, path escapes and symlinks', () => {
  for (const alter of [
    (t: LiveTask) => {
      t.history.reverse()
    },
    (t: LiveTask) => {
      t.history[1]!.id = t.history[0]!.id
    },
    (t: LiveTask) => {
      t.history[0]!.repoId = 'another'
    },
    (t: LiveTask) => {
      t.history[0]!.taskId = t.taskId
    },
    (t: LiveTask) => {
      t.historyBoundary = 'unknown'
    },
    (t: LiveTask) => {
      t.historyBoundary = t.history[0]!.at
    },
    (t: LiveTask) => {
      t.files[0]!.path = '../project/invoice.ts'
    },
    (t: LiveTask) => {
      t.repoPath = '..'
    },
  ]) {
    const { root, task } = fixture()
    alter(task)
    expect(() => freezeTask(root, task)).toThrow()
  }
  const { root, task } = fixture()
  fs.renameSync(path.join(root, 'project'), path.join(root, 'elsewhere'))
  fs.symlinkSync('elsewhere', path.join(root, 'project'))
  expect(() => freezeTask(root, task)).toThrow()
})

test('cached native pins avoid repeated hashing but reject changed file identity', () => {
  const { root } = fixture()
  const executable = path.join(root, 'native-fixture')
  const original = Buffer.from('native-v1')
  fs.writeFileSync(executable, original)
  const pin = { executable, sha256: hash(original) }
  checkNativePin(pin)
  checkNativePin(pin)
  fs.writeFileSync(executable, Buffer.from('native-v2'))
  expect(() => checkNativePin(pin)).toThrow('Unverified native build')
})

test('legacy memory is actually compiled and stale decisions do not enter the context', async () => {
  const { root, task } = fixture()
  task.history[0]!.sha256 = hash('superseded')
  const frozen = freezeTask(root, task)
  await withFreshSource(frozen, async (cwd) => {
    const { context, receipt } = await prepareArm(
      cwd,
      frozen,
      'old-full-system',
      [],
      undefined,
    )
    expect(context.memory).toContain('<task_memory>')
    expect(context.memory).toContain('recent parcel')
    expect(context.memory).not.toContain('prior invoice')
    expect(receipt.excludedStale).toBe(1)
    expect(receipt.index).toBe('ts-embedded')
    expect(context.paths).toContain('invoice.ts')
    expect(JSON.stringify(receipt)).not.toContain('recent parcel')
  })
})

test.skipIf(!fs.existsSync(executable))(
  'all six arms run real retrieval with matched inputs, policy and controls',
  async () => {
    const { root, task } = fixture()
    const frozen = freezeTask(root, task)
    const native = { executable, sha256: hash(fs.readFileSync(executable)) }
    async function arm(name: PairedArm, policies = [policy]) {
      return withFreshSource(frozen, async (cwd) => {
        const result = await prepareArm(cwd, frozen, name, policies, native)
        expect(result.context.paths).toContain('invoice.ts')
        expect(result.context.memory).not.toMatch(/denied|boundary|future/)
        verifyArmReceipt(name, frozen, result, result.receipt)
        for (const change of [
          { contextSha256: hash('wrong') },
          { historySha256: hash('future') },
          { index: 'unavailable' },
          { strategy: 'unknown' },
          { memory: 'wrong' },
        ])
          expect(() =>
            verifyArmReceipt(name, frozen, result, {
              ...result.receipt,
              ...change,
            }),
          ).toThrow()
        return result
      })
    }
    const [old, off, legacy, fixed, full, empty] = await Promise.all(
      PairedArmSchema.options.map((name) => arm(name)),
    )
    expect(old!.receipt.index).toBe('ts-embedded')
    for (const run of [off, legacy, fixed, full, empty])
      expect(run!.receipt.index).toBe('rust-native-v2')
    for (const run of [old, legacy, fixed, full])
      expect(run!.receipt.historyTurns).toBe(2)
    expect(legacy!.context.memory).toContain('<task_memory>')
    expect(off!.receipt.memory).toBe('off')
    expect(empty!.receipt.memory).toBe('six-layer')
    for (const run of [off, empty]) {
      expect(run!.receipt.historyTurns).toBe(0)
      expect(run!.context.memory).not.toMatch(/prior invoice|recent parcel/)
    }
    expect(fixed!.receipt.strategy).toBe('fixed')
    expect(full!.receipt.strategy).toBe('adaptive')
    expect(full!.receipt.rankAdjustment).toBeGreaterThan(0)
    expect(fixed!.context.memory.indexOf('recent parcel')).toBeLessThan(
      fixed!.context.memory.indexOf('prior invoice'),
    )
    expect(full!.context.memory.indexOf('prior invoice')).toBeLessThan(
      full!.context.memory.indexOf('recent parcel'),
    )
    expect(() =>
      verifyArmReceipt('full-system', frozen, full!, fixed!.receipt),
    ).toThrow()
    const ranker = computeTrainingResult(false).payload.trainedModel
    await withFreshSource(frozen, async (cwd) => {
      const run = await prepareArm(cwd, frozen, 'full-system', [policy], native, ranker)
      expect(run.receipt.rankerChecksum).toBe(ranker.checksumSha256)
      expect(run.context.paths).toContain('invoice.ts')
      await expect(prepareArm(cwd, frozen, 'full-system', [policy], native, {
        ...ranker, checksumSha256: hash('changed'),
      })).rejects.toThrow(/ranker/i)
    })
    const weak = await arm('full-system', [{ ...policy, distinctRepos: 4 }])
    expect(weak.receipt.rankAdjustment).toBe(0)
    expect(weak.context.memory).toBe(fixed!.context.memory)
  },
  30000,
)
