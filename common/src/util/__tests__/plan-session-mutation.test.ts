import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import {
  capturedPlanRoot,
  withPlanSessionMutation,
} from '../plan-session-mutation'

const fixture = fileURLToPath(
  new URL('./fixtures/plan-publication-process.ts', import.meta.url),
)
const initial = {
  'PLAN.md': '# Plan\n- [ ] P1-T1 Pending\n',
  'STATE.json': '{"slug":"demo","revision":1}\n',
  'EVENTS.jsonl': '{"seq":1}\n',
} as const
const published = {
  'PLAN.md': '# Plan\n- [~] P1-T1 In progress\n',
  'STATE.json': '{"slug":"demo","revision":2}\n',
  'EVENTS.jsonl': '{"seq":1}\n{"seq":2}\n',
} as const
const initials = Object.keys(initial) as Array<keyof typeof initial>
const rootLock = '.plan-mutation.lock'

// This path intentionally has no lexical fallback on other hosts.
if (process.platform === 'linux')
  describe('recoverable plan publication', () => {
    let root: string
    let dir: string
    const children = new Set<ReturnType<typeof Bun.spawn>>()
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-publication-'))
      dir = sessionDir(root, 'demo')
      fs.mkdirSync(dir, { recursive: true })
      for (const name of initials)
        fs.writeFileSync(path.join(dir, name), initial[name])
    })
    afterEach(async () => {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL')
        await child.exited
      }
      children.clear()
      fs.rmSync(root, { recursive: true, force: true })
    })
    const sessionDir = (root: string, slug: string) =>
      path.join(root, '.agents', 'sessions', slug)
    function launch(
      mode: 'publish' | 'recover' | 'unprepared',
      point: number,
      marker?: string,
    ) {
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          '--no-install',
          fixture,
          root,
          'demo',
          mode,
          String(point),
          ...(marker ? [marker] : []),
        ],
        { stderr: 'inherit', stdout: 'inherit' },
      )
      children.add(child)
      return child
    }
    async function awaitDeath(child: ReturnType<typeof launch>) {
      await child.exited
      expect(child.signalCode).toBe('SIGKILL')
    }
    async function awaitMarker(
      marker: string,
      child: ReturnType<typeof launch>,
    ) {
      const deadline = Date.now() + 3000
      while (!fs.existsSync(marker)) {
        if (
          Date.now() >= deadline ||
          child.exitCode !== null ||
          child.signalCode !== null
        )
          throw new Error('Fixture failed to reach publication barrier')
        await Bun.sleep(5)
      }
    }
    function snapshot(where: string) {
      return Object.fromEntries(
        fs
          .readdirSync(where)
          .sort()
          .map((name) => [
            name,
            fs.readFileSync(path.join(where, name), 'utf8'),
          ]),
      )
    }
    function recover(where = root, slug = 'demo') {
      return withPlanSessionMutation(capturedPlanRoot(where), slug, {}, () => {
        throw new Error(
          'Recovery must not execute the caller or replay source effects',
        )
      })
    }

    test.each([1, 2, 3])(
      'reconciles all three files once after SIGKILL following rename %d',
      async (point) => {
        await awaitDeath(launch('publish', point))
        for (const [i, name] of initials.entries()) {
          expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe(
            i < point ? published[name] : initial[name],
          )
        }
        await expect(recover()).rejects.toMatchObject({
          code: 'plan_recovered',
        })
        expect(snapshot(dir)).toEqual(published)
        expect(
          await withPlanSessionMutation(
            capturedPlanRoot(root),
            'demo',
            {},
            (s) => s.readState()?.revision,
          ),
        ).toBe(2)
      },
    )

    test('never takes over a live publisher or live successor, and recovers a dead successor', async () => {
      const firstMarker = path.join(root, 'publisher-held')
      const publisher = launch('publish', 1, firstMarker)
      await awaitMarker(firstMarker, publisher)
      await expect(recover()).rejects.toMatchObject({
        code: 'plan_session_busy',
      })
      expect(fs.readFileSync(path.join(dir, 'STATE.json'), 'utf8')).toBe(
        initial['STATE.json'],
      )
      publisher.kill('SIGKILL')
      await awaitDeath(publisher)
      const secondMarker = path.join(root, 'successor-held')
      const successor = launch('recover', 1, secondMarker)
      await awaitMarker(secondMarker, successor)
      await expect(recover()).rejects.toMatchObject({
        code: 'plan_session_busy',
      })
      expect(fs.readFileSync(path.join(dir, 'EVENTS.jsonl'), 'utf8')).toBe(
        initial['EVENTS.jsonl'],
      )
      successor.kill('SIGKILL')
      await awaitDeath(successor)
      await expect(recover()).rejects.toMatchObject({ code: 'plan_recovered' })
      expect(snapshot(dir)).toEqual(published)
    })

    test('a stale owner alone is not proof that a delegated effect can be replayed', async () => {
      await awaitDeath(launch('unprepared', 0))
      const before = snapshot(dir)
      expect(before[rootLock]).toBeTruthy()
      await expect(recover()).rejects.toMatchObject({
        code: 'plan_recovery_required',
      })
      expect(snapshot(dir)).toEqual(before)
    })

    test('does not take recovery authority from a copied lock or copied prepared state', async () => {
      await awaitDeath(launch('publish', 1))
      const before = snapshot(dir)
      const foreign = fs.mkdtempSync(
        path.join(os.tmpdir(), 'foreign-plan-publication-'),
      )
      try {
        for (const [otherRoot, slug] of [
          [foreign, 'demo'],
          [root, 'sibling'],
        ] as const) {
          const target = sessionDir(otherRoot, slug)
          fs.cpSync(dir, target, { recursive: true })
          const copied = snapshot(target)
          await expect(recover(otherRoot, slug)).rejects.toMatchObject({
            code: 'plan_recovery_required',
          })
          expect(snapshot(target)).toEqual(copied)
        }
        expect(snapshot(dir)).toEqual(before)
      } finally {
        fs.rmSync(foreign, { recursive: true, force: true })
      }
    })

    test('honors the captured revision basis before granting publication authority', async () => {
      const state = path.join(dir, 'STATE.json')
      await expect(
        withPlanSessionMutation(
          capturedPlanRoot(root),
          'demo',
          {},
          (session) => {
            expect(session.readState()?.revision).toBe(1)
            fs.writeFileSync(state, '{"slug":"demo","revision":42}\n')
            session.commit([['STATE.json', published['STATE.json']]])
          },
        ),
      ).rejects.toMatchObject({ code: 'plan_recovery_required' })
      expect(snapshot(dir)).toEqual({
        ...initial,
        'STATE.json': '{"slug":"demo","revision":42}\n',
      })
    })

    test.each(['unknown-version', 'foreign-owner', 'foreign-boot'] as const)(
      'never consumes unauthenticated publication metadata: %s',
      async (attack) => {
        await awaitDeath(launch('publish', 1))
        const preparedName = fs
          .readdirSync(dir)
          .find((name) => name.endsWith('.prepared'))
        expect(preparedName).toBeDefined()
        const preparedPath = path.join(dir, preparedName!)
        if (attack === 'foreign-boot') {
          const lock = path.join(dir, rootLock)
          const value = JSON.parse(fs.readFileSync(lock, 'utf8'))
          value.boot = '00000000-0000-0000-0000-000000000001'
          fs.writeFileSync(lock, JSON.stringify(value))
        } else {
          const value = JSON.parse(fs.readFileSync(preparedPath, 'utf8'))
          if (attack === 'unknown-version') value.version = 99
          else value.owner.token = '00000000-0000-0000-0000-000000000002'
          fs.writeFileSync(preparedPath, JSON.stringify(value))
        }
        const before = snapshot(dir)
        await expect(recover()).rejects.toMatchObject({
          code: 'plan_recovery_required',
        })
        expect(snapshot(dir)).toEqual(before)
      },
    )

    test.each([
      'foreign-bytes',
      'same-bytes-new-inode',
      'out-of-order',
      'missing-stage',
    ] as const)(
      'preserves all files and refuses an incoherent set: %s',
      async (attack) => {
        await awaitDeath(launch('publish', 1))
        const state = path.join(dir, 'STATE.json')
        const events = path.join(dir, 'EVENTS.jsonl')
        const timelineStage = fs
          .readdirSync(dir)
          .find((name) => name.endsWith('-2.stage'))
        expect(timelineStage).toBeDefined()
        if (attack === 'foreign-bytes')
          fs.writeFileSync(state, '{"foreign":true}\n')
        else if (attack === 'same-bytes-new-inode') {
          const replacement = path.join(dir, 'replacement')
          fs.writeFileSync(replacement, initial['STATE.json'])
          fs.renameSync(replacement, state)
        } else if (attack === 'out-of-order')
          fs.renameSync(path.join(dir, timelineStage!), events)
        else fs.unlinkSync(path.join(dir, timelineStage!))
        const before = snapshot(dir)
        await expect(recover()).rejects.toMatchObject({
          code: 'plan_recovery_required',
        })
        expect(snapshot(dir)).toEqual(before)
      },
    )
  })
