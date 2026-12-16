import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openRepositoryIntelligenceV2Client } from '../../../packages/indexer/src/repository-service-client'
import { resolveWorkload } from '../bench'
import { nativeIdle, runIdleTraffic } from '../bench-idle'

test('qualification requires a real half hour per full corpus and dev has no delay', () => {
  expect(resolveWorkload({}).idleMs).toBe(0)
  expect(resolveWorkload({ profile: 'qualification' }).idleMs).toBe(1_800_000)
})

test('rechecks monotonic time after early wakes and observes the end of the interval', async () => {
  let now = 100
  const ticks: number[] = []
  const traffic = await runIdleTraffic(
    1_800_000,
    async () => {
      ticks.push(now)
      now += 4
    },
    {
      now: () => now,
      sleep: async (delay) => {
        expect(delay).toBeGreaterThan(0)
        expect(delay).toBeLessThan(60_000)
        now += Math.ceil(delay / 2)
      },
    },
  )
  expect(ticks[0]).toBe(100)
  expect(ticks.at(-1)! - ticks[0]!).toBeGreaterThanOrEqual(1_800_000)
  expect(traffic.elapsedMs).toBe(now - 100)
  expect(traffic.ticks).toBe(ticks.length)
  expect(ticks.length).toBeGreaterThan(30)
})

const executable = path.resolve(
  import.meta.dir,
  '../../../rust/target/release/openbuff-intelligence',
)
test.skipIf(process.platform === 'win32' || !fs.existsSync(executable))(
  'SDK actor discovery, status and ignored logs keep the same watch after native handle expiry',
  async () => {
    const temp = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'bench-idle-')),
    )
    const root = path.join(temp, 'root')
    fs.mkdirSync(path.join(root, 'debug'), { recursive: true })
    fs.mkdirSync(path.join(root, 'src'))
    fs.writeFileSync(
      path.join(root, 'src/example.ts'),
      'export function IdleExample() {}\n',
    )
    const connection = {
      executable,
      directory: path.join(temp, 'service'),
      canonicalRoot: root,
      repositoryId: 'idle-probe',
      worktreeId: 'main',
    }
    const client = await openRepositoryIntelligenceV2Client(connection)
    try {
      await client.reconcile({ maxFiles: 10 })
      const before = await client.getStatus()
      expect(before.metrics).toMatchObject({
        hashedFilesTotal: 1,
        vectorRequestsTotal: 0,
      })
      expect(
        Number((before.metrics as Record<string, unknown>).walksTotal),
      ).toBeGreaterThan(0)
      await client.embeddingInputs({ modelFingerprint: 'idle-test', limit: 1 })
      expect((await client.getStatus()).metrics).toMatchObject({
        vectorRequestsTotal: 1,
      })
      const handle = client.handle
      await client.release()
      const idle = await nativeIdle(
        client,
        root,
        { query: 'IdleExample', target: 'src/example.ts' },
        10,
        0,
      )
      expect(client.handle).not.toBe(handle)
      expect(idle).toMatchObject({
        healthy: true,
        noOp: true,
        work: 0,
        actorStarts: 3,
        usefulContexts: 3,
        statusReads: 3,
        logWrites: 3,
        deltas: {
          walks: 0,
          fullGraphHydrations: 0,
          vectorRequests: 0,
          hashes: 0,
          parses: 0,
          publications: 0,
          journalEvents: 0,
          timerSweeps: 0,
        },
      })
      expect(
        fs
          .readFileSync(path.join(root, 'debug/cli.jsonl'), 'utf8')
          .trim()
          .split('\n'),
      ).toHaveLength(3)
      // Include a reload during the interval, excluding two earlier restores.
      let reads = 0
      const observed = await nativeIdle(
        {
          ...client,
          async getStatus() {
            const status = await client.getStatus()
            return {
              ...status,
              metrics: {
                ...(status.metrics as Record<string, unknown>),
                fullGraphHydrations: reads++ < 2 ? 2 : 3,
              },
            }
          },
        },
        root,
        { query: 'IdleExample', target: 'src/example.ts' },
        10,
        0,
      )
      expect(observed).toMatchObject({
        work: 1,
        deltas: { fullGraphHydrations: 1 },
      })
      const wrong = await nativeIdle(
        client,
        root,
        { query: 'IdleExample', target: 'src/missing.ts' },
        10,
        0,
      )
      expect(wrong.usefulContexts).toBe(0)
      expect(wrong.healthy).toBe(false)
    } finally {
      await client.shutdown().finally(() => client.close())
      fs.rmSync(temp, { recursive: true, force: true })
    }
  },
  20_000,
)
