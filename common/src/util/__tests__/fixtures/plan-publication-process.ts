import fs from 'node:fs'
import path from 'node:path'

import {
  capturedPlanRoot,
  PlanMutationError,
  withPlanSessionMutation,
} from '../../plan-session-mutation'

const [root, slug, mode, point, marker] = process.argv.slice(2) as string[]
const rename = fs.renameSync
const targets = ['PLAN.md', 'STATE.json', 'EVENTS.jsonl']
let published = 0
fs.renameSync = (from, to) => {
  rename(from, to)
  if (
    !targets.includes(path.basename(String(to))) ||
    ++published !== Number(point)
  )
    return
  if (marker) {
    fs.writeFileSync(marker, 'held')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000)
    throw new Error('Fixture timed out waiting to be killed')
  }
  process.kill(process.pid, 'SIGKILL')
}

try {
  await withPlanSessionMutation(
    capturedPlanRoot(root),
    slug!,
    {},
    (session) => {
      if (mode === 'recover') throw new Error('Recovery replayed the caller')
      if (mode === 'unprepared') process.kill(process.pid, 'SIGKILL')
      session.commit([
        ['PLAN.md', '# Plan\n- [~] P1-T1 In progress\n'],
        ['STATE.json', '{"slug":"demo","revision":2}\n'],
        ['EVENTS.jsonl', '{"seq":1}\n{"seq":2}\n'],
      ])
    },
  )
  throw new Error('The fixture did not interrupt publication')
} catch (error) {
  if (mode === 'recover' && error instanceof PlanMutationError) {
    process.stdout.write(error.code)
  } else throw error
}
